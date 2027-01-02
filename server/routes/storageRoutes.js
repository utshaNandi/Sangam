import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import multer from 'multer';
import { verifyFirebaseToken, assertNoIdentitySpoofing } from '../middleware/authMiddleware.js';
import { googleDriveService, stateManager, isLocalDriveMutationsDisabled, isDemoDriveActive, getDemoDriveAdapter } from '../services/googleDriveService.js';
import { driveSyncCache } from '../services/driveSyncCache.js';
import { subjectService } from '../services/subjectService.js';
import { normalizeInstitution } from '../utils/academicMatchers.js';
import { assertAccountActive, assertValidInstitution, assertStaffPreAuthorized } from '../utils/accountAuthz.js';
import { MAX_UPLOAD_SIZE_BYTES, LEGACY_MULTIPART_LIMITS, UPLOAD_PURPOSES, resolveUploadLimitBytes } from '../config/uploadLimits.js';
import { parseClientRangeHeader, streamDriveResponse } from '../utils/streamResponse.js';
import { validatePdfFile, cleanupTempFiles } from '../utils/fileValidation.js';
import { getSafeErrorMessage } from '../utils/safeErrorResponse.js';
import {
  isStagingEnvironment,
  isExplicitNonProdNonDemoProject,
  hasPositiveProductionIdentity,
  resolveStagingFrontendUrl
} from '../config/stagingIsolation.js';

export const storageRouter = express.Router();
export const assignmentRouter = express.Router();
export const submissionRouter = express.Router();
const router = storageRouter;

/**
 * GET /api/storage/google/auth-url
 * Generates a genuine Google OAuth 2.0 consent screen URL bound to a single-use state token.
 * Protected by verifyFirebaseToken.
 */
router.get('/google/auth-url', verifyFirebaseToken, async (req, res) => {
  try {
    if (isLocalDriveMutationsDisabled()) {
      return res.status(403).json({
        success: false,
        code: 'LOCAL_DRIVE_MUTATIONS_DISABLED',
        error: 'Forbidden: Initiating Google Drive OAuth is disabled in local protected mode.'
      });
    }
    const teacherUid = req.userId;
    if (!teacherUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Teacher identity could not be verified.'
      });
    }

    // Authoritative server-side role, status, and institution validation before initiating OAuth
    const db = googleDriveService.getDb();
    const userSnap = await db.collection('users').doc(teacherUid).get();
    if (!userSnap.exists) {
      return res.status(403).json({
        success: false,
        code: 'USER_NOT_FOUND',
        error: 'Forbidden: User profile not found.'
      });
    }

    const userData = userSnap.data() || {};
    assertAccountActive(userData);

    const role = String(userData.role || '').toLowerCase().trim();
    if (role !== 'faculty' && role !== 'teacher' && role !== 'director') {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN_ROLE',
        error: 'Forbidden: Only active faculty members or directors can connect Google Drive.'
      });
    }

    assertValidInstitution(userData);
    await assertStaffPreAuthorized({
      db,
      email: userData.email || req.userEmail,
      requestedRole: role === 'director' ? 'director' : 'faculty'
    });

    // 1. Create a cryptographically random, single-use state token bound to teacherUid
    const state = await stateManager.createState(teacherUid);

    // Demo mode: return local offline mock callback URL — NEVER contact Google OAuth
    if (isDemoDriveActive()) {
      return res.json({
        success: true,
        url: `/api/storage/google/callback?code=mock_demo_oauth_code&state=${encodeURIComponent(state)}`,
        provider: 'google',
        mockOnly: true
      });
    }

    // 2. Generate Google OAuth authorization URL
    const url = googleDriveService.getAuthorizationUrl(state);

    return res.json({
      success: true,
      url,
      provider: 'google'
    });
  } catch (error) {
    console.error('[StorageRoutes] Failed to generate Google auth URL:', error?.code || error?.name || 'AUTH_URL_FAILED');
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'AUTH_URL_FAILED',
      error: statusCode >= 500
        ? 'Failed to generate Google authorization URL.'
        : (error?.message || 'Forbidden.')
    });
  }
});

/**
 * GET /api/storage/google/callback
 * Handles the OAuth 2.0 authorization code callback from Google.
 * Validates the state token, exchanges code for tokens, retrieves user profile,
 * encrypts tokens with AES-256-GCM, and stores integration in Firestore.
 */
router.get('/google/callback', async (req, res) => {
  if (isLocalDriveMutationsDisabled()) {
    return res.status(403).json({
      success: false,
      code: 'LOCAL_DRIVE_MUTATIONS_DISABLED',
      error: 'Forbidden: Google Drive OAuth callback processing is disabled in local protected mode.'
    });
  }
  const { code, state, error } = req.query;
  let frontendUrl;
  if (isDemoDriveActive()) {
    frontendUrl = 'http://127.0.0.1:5174';
  } else if (isStagingEnvironment(process.env)) {
    frontendUrl = resolveStagingFrontendUrl(process.env);
  } else {
    frontendUrl = process.env.FRONTEND_URL;
    if (!frontendUrl && process.env.VERCEL) {
      if (!String(process.env.VERCEL_PROJECT_PRODUCTION_URL || '').trim() && !hasPositiveProductionIdentity(process.env)) {
        return res.status(500).json({
          success: false,
          code: isExplicitNonProdNonDemoProject(process.env) ? 'STAGING_FRONTEND_URL_REQUIRED' : 'DEPLOYMENT_IDENTITY_REQUIRED',
          error: 'Configuration error: FRONTEND_URL must be explicitly set (refusing fallback to esangam.vercel.app without positive production identity).'
        });
      }
      const prodHost = process.env.VERCEL_PROJECT_PRODUCTION_URL || 'esangam.vercel.app';
      frontendUrl = `https://${prodHost}`;
    } else if (!frontendUrl) {
      frontendUrl = process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:5173';
    }
  }

  // 1. Handle user cancellation or provider denial (FD-028: controlled code only)
  if (error) {
    const safeErrorCode = String(error).toLowerCase() === 'access_denied' ? 'OAUTH_ACCESS_DENIED' : 'OAUTH_PROVIDER_ERROR';
    console.warn('[StorageRoutes] Google OAuth callback returned provider error:', safeErrorCode);
    if (req.accepts('html')) {
      return res.redirect(`${frontendUrl}/teacher?storage_status=error&error=${encodeURIComponent(safeErrorCode)}`);
    }
    return res.status(400).json({
      success: false,
      code: safeErrorCode,
      error: 'Google authorization was denied or could not be completed.'
    });
  }

  // 2. Validate and consume single-use state token
  if (!state) {
    return res.status(400).json({
      success: false,
      error: 'Missing OAuth state parameter.'
    });
  }

  let stateData;
  try {
    stateData = await stateManager.consumeState(state);
  } catch (stateErr) {
    console.error('[StorageRoutes] OAuth state verification failed closed:', stateErr.message);
    return res.status(500).json({
      success: false,
      error: 'OAuth state verification service unavailable. Please try again.'
    });
  }

  if (!stateData || !stateData.teacherUid) {
    return res.status(400).json({
      success: false,
      error: 'Invalid, expired, or already-used OAuth state parameter. Please restart the connection flow.'
    });
  }

  const teacherUid = stateData.teacherUid;

  // 3. Ensure authorization code exists
  if (!code) {
    return res.status(400).json({
      success: false,
      error: 'Missing authorization code from Google.'
    });
  }

  try {
    // Demo mode: complete connection offline via MockGoogleDriveAdapter — never call Google OAuth
    if (isDemoDriveActive()) {
      const db = googleDriveService.getDb();
      const userSnap = await db.collection('users').doc(teacherUid).get();
      const userData = userSnap.exists ? (userSnap.data() || {}) : {};
      const accountEmail = userData.email || `${teacherUid}@sangam-demo.example.edu`;
      const accountName = userData.name || 'Demo Faculty (Mock Drive)';
      getDemoDriveAdapter().connect(teacherUid, {
        accountEmail,
        accountName,
        googleAccountId: `mock_goog_${teacherUid}`
      });
      const nowIso = new Date().toISOString();
      const intRef = db.collection('faculty_storage_integrations').doc(teacherUid);
      const demoBasePayload = {
        facultyUid: teacherUid,
        provider: 'google',
        googleAccountId: `mock_goog_${teacherUid}`,
        accountEmail,
        accountName,
        status: 'connected',
        encryptedAccessToken: 'mock-offline-access-placeholder',
        accessTokenIv: '000000000000000000000000',
        accessTokenAuthTag: '00000000000000000000000000000000',
        encryptedRefreshToken: 'mock-offline-refresh-placeholder',
        refreshTokenIv: '000000000000000000000000',
        refreshTokenAuthTag: '00000000000000000000000000000000',
        scope: 'mock-offline-drive-only',
        tokenExpiresAt: Date.now() + 24 * 60 * 60 * 1000,
        connectedAt: nowIso,
        disconnectedAt: null,
        updatedAt: nowIso,
        refreshLockOwner: null,
        refreshLockGeneration: null,
        refreshLockUntil: null,
        lastError: null
      };
      if (typeof db.runTransaction === 'function') {
        await db.runTransaction(async (transaction) => {
          const existingSnap = await transaction.get(intRef);
          const existing = existingSnap.exists ? (existingSnap.data() || {}) : null;
          transaction.set(
            intRef,
            { ...demoBasePayload, connectionGeneration: (Number(existing?.connectionGeneration) || 0) + 1 },
            { merge: true }
          );
        });
      } else {
        const existingSnap = await intRef.get();
        const existing = existingSnap.exists ? (existingSnap.data() || {}) : null;
        await intRef.set(
          { ...demoBasePayload, connectionGeneration: (Number(existing?.connectionGeneration) || 0) + 1 },
          { merge: true }
        );
      }
      driveSyncCache.invalidateTeacher(teacherUid);

      try {
        await googleDriveService.getOrCreateCourseworkFolder(teacherUid);
        await subjectService.ensureTeacherSubjectFolders(teacherUid);
      } catch (provErr) {
        console.warn('[StorageRoutes] Demo folder provisioning warning:', provErr?.code || provErr?.name || 'PROVISION_FAILED');
      }

      if (req.accepts('html')) {
        return res.redirect(`${frontendUrl}/teacher?storage_status=connected&provider=google`);
      }
      return res.json({
        success: true,
        message: 'Mock Google Drive connected successfully (offline demo mode).',
        accountEmail,
        mockOnly: true
      });
    }

    // 4. Exchange authorization code for tokens (server-side only)
    const tokens = await googleDriveService.exchangeCodeForTokens(code);

    // 4b. Authoritatively verify that the required Google Drive scope was granted
    const grantedScopes = (tokens.scope || '').split(' ');
    const hasDriveScope = grantedScopes.some(
      (s) => s === 'https://www.googleapis.com/auth/drive.file' || s === 'https://www.googleapis.com/auth/drive'
    );
    if (!hasDriveScope) {
      console.warn(`[StorageRoutes] OAuth code exchange for teacher ${teacherUid} lacked Drive scope: "${tokens.scope}"`);
      const scopeError = 'Google Drive permission was not granted. On the Google consent screen, you must check the box to allow Sangam to access and create files in Google Drive.';
      if (req.accepts('html')) {
        return res.redirect(`${frontendUrl}/teacher?storage_status=error&error=${encodeURIComponent(scopeError)}`);
      }
      return res.status(403).json({
        success: false,
        error: scopeError
      });
    }

    // 5. Fetch verified Google user profile directly from Google API
    const profile = await googleDriveService.fetchUserProfile(tokens.access_token);

    // 6. Encrypt tokens and save integration metadata in Firestore (enforces googleAccountId binding)
    await googleDriveService.saveIntegration(teacherUid, { tokens, profile });

    // 6b. Automatically provision canonical 'Sangam coursework' master folder + pre-assigned subject folders
    // (non-fatal retryable state on transient failure; valid credentials remain intact)
    try {
      await googleDriveService.getOrCreateCourseworkFolder(teacherUid);
      try {
        await subjectService.ensureTeacherSubjectFolders(teacherUid);
      } catch (subProvError) {
        console.warn(
          '[StorageRoutes] Subject folder provisioning deferred:',
          subProvError?.code || subProvError?.name || 'SUBJECT_PROVISION_FAILED'
        );
      }
    } catch (provError) {
      console.warn(
        '[StorageRoutes] Master folder provisioning deferred:',
        provError?.code || provError?.name || 'PROVISION_FAILED'
      );
      try {
        const db = googleDriveService.getDb();
        await db.collection('faculty_storage_integrations').doc(teacherUid).set(
          {
            rootFolderStatus: 'pending_retry',
            rootFolderLastError: 'MASTER_FOLDER_PROVISIONING_RETRYABLE',
            updatedAt: new Date().toISOString()
          },
          { merge: true }
        );
      } catch {
        // Ignore retry-flag persistence warning; credentials remain valid
      }
    }

    console.log(`[StorageRoutes] Successfully connected Google Drive for teacher: ${teacherUid}`);

    // 7. Redirect back to Sangam frontend with status flag
    if (req.accepts('html')) {
      return res.redirect(`${frontendUrl}/teacher?storage_status=connected&provider=google`);
    }

    return res.json({
      success: true,
      message: 'Google Drive connected successfully.',
      accountEmail: profile.email
    });
  } catch (exchangeError) {
    const errCode = exchangeError?.code || 'OAUTH_EXCHANGE_FAILED';
    const statusCode = Number.isInteger(exchangeError?.statusCode) ? exchangeError.statusCode : 500;
    const correlationId = crypto.randomBytes(6).toString('hex');
    console.error(`[StorageRoutes] OAuth exchange failed [${correlationId}]:`, errCode);

    // FD-028: Never reflect raw provider errors, emails, IDs, or tokens in redirects or JSON
    const isIdentityError = errCode === 'GOOGLE_ACCOUNT_MISMATCH' || errCode === 'MISSING_GOOGLE_ACCOUNT_ID';
    const safeClientMessage = isIdentityError
      ? exchangeError.message
      : 'Google Drive connection could not be completed. Please try again.';

    if (req.accepts('html')) {
      return res.redirect(
        `${frontendUrl}/teacher?storage_status=error&error=${encodeURIComponent(errCode)}`
      );
    }
    return res.status(statusCode).json({
      success: false,
      code: errCode,
      correlationId,
      error: safeClientMessage
    });
  }
});

/**
 * GET /api/storage/status
 * Retrieves current cloud storage connection status for the authenticated teacher.
 * Protected by verifyFirebaseToken.
 * Strictly avoids exposing any tokens, ciphertext, or keys.
 */
router.get('/status', verifyFirebaseToken, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    const teacherUid = req.userId;
    const record = await googleDriveService.getIntegration(teacherUid);

    if (!record || record.status === 'disconnected') {
      return res.json({
        success: true,
        connected: false,
        provider: null
      });
    }

    // Validate if the stored integration actually possesses Google Drive scope
    const grantedScopes = (record.scope || '').split(' ');
    const isDemoMockScope = isDemoDriveActive() && record.scope === 'mock-offline-drive-only';
    const hasDriveScope = isDemoMockScope || grantedScopes.some(
      (s) => s === 'https://www.googleapis.com/auth/drive.file' || s === 'https://www.googleapis.com/auth/drive'
    );
    const isConnected = record.status === 'connected' && hasDriveScope;

    // Return safe presentation metadata only
    return res.json({
      success: true,
      connected: isConnected,
      provider: record.provider,
      accountEmail: record.accountEmail,
      accountName: record.accountName || '',
      status: hasDriveScope ? record.status : 'insufficient_scope',
      error: hasDriveScope ? null : 'Google Drive permission was not granted. Please reconnect your account and check the Google Drive permissions box.',
      connectedAt: record.connectedAt,
      updatedAt: record.updatedAt,
      tokenExpiresAt: record.tokenExpiresAt,
      folderReady: Boolean(record.rootFolderId)
    });
  } catch (error) {
    console.error('[StorageRoutes] Failed to fetch storage status:', error?.code || error?.name || 'STATUS_FETCH_FAILED');
    return res.status(500).json({
      success: false,
      code: 'STATUS_FETCH_FAILED',
      error: 'Failed to load storage connection status. Please try again.'
    });
  }
});

/**
 * POST /api/storage/google/init-folder
 * Idempotently initializes the private 'Sangam Coursework' root folder in Google Drive.
 * Protected by verifyFirebaseToken and validates teacher/faculty role.
 * Never accepts arbitrary folder IDs or exposes credentials.
 */
router.post('/google/init-folder', verifyFirebaseToken, async (req, res) => {
  try {
    const teacherUid = req.userId;
    if (!teacherUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    // Role check: Authoritative server-side validation against users collection
    const db = googleDriveService.getDb();
    const userSnap = await db.collection('users').doc(teacherUid).get();
    if (!userSnap.exists) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: User profile not found.'
      });
    }

    const userData = userSnap.data() || {};
    assertAccountActive(userData);

    const role = String(userData.role || '').toLowerCase().trim();
    if (role !== 'faculty' && role !== 'teacher' && role !== 'director') {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN_ROLE',
        error: 'Forbidden: Only faculty members can manage coursework folders.'
      });
    }

    assertValidInstitution(userData);
    await assertStaffPreAuthorized({
      db,
      email: userData.email || req.userEmail,
      requestedRole: role === 'director' ? 'director' : 'faculty'
    });

    // Idempotently get or create Sangam Coursework folder
    const folder = await googleDriveService.getOrCreateCourseworkFolder(teacherUid);

    return res.json({
      success: true,
      ready: true,
      folderName: folder.name || 'Sangam Coursework',
      message: 'Sangam Coursework folder is ready.'
    });
  } catch (error) {
    console.error('[StorageRoutes] Failed to initialize coursework folder:', error?.code || error?.name || 'INIT_FOLDER_FAILED');
    if (Number.isInteger(error?.statusCode)) {
      return res.status(error.statusCode).json({
        success: false,
        code: error.code || 'INIT_FOLDER_FORBIDDEN',
        error: error.statusCode >= 500
          ? 'Failed to initialize coursework folder. Please try again.'
          : error.message
      });
    }
    const msg = error?.message || 'Failed to initialize coursework folder.';
    const isAuth = msg.includes('revoked') || msg.includes('expired') || msg.includes('not active') || msg.includes('No Google Drive integration');
    return res.status(isAuth ? 400 : 500).json({
      success: false,
      code: isAuth ? 'DRIVE_AUTH_REQUIRED' : 'INIT_FOLDER_FAILED',
      error: isAuth ? msg : 'Failed to initialize coursework folder. Please try again.'
    });
  }
});

/**
 * POST /api/storage/disconnect
 * Disconnects cloud storage integration, revokes token grant, and deletes stored credentials.
 * Protected by verifyFirebaseToken.
 */
router.post('/disconnect', verifyFirebaseToken, async (req, res) => {
  try {
    const teacherUid = req.userId;
    const result = await googleDriveService.disconnect(teacherUid);

    return res.json({
      success: true,
      revoked: result.revoked,
      message: result.message
    });
  } catch (error) {
    console.error('[StorageRoutes] Failed to disconnect storage:', error?.code || error?.name || 'DISCONNECT_FAILED');
    return res.status(500).json({
      success: false,
      code: 'DISCONNECT_FAILED',
      error: 'Failed to disconnect Google Drive. Please try again.'
    });
  }
});

/**
 * Temporary upload directory and multer configuration for assignment PDFs.
 * Enforces configurable file size limit (default 15MB) and single-file constraint.
 */
const ASSIGNMENTS_TEMP_DIR = process.env.VERCEL
  ? path.join(os.tmpdir(), 'uploads', 'assignments')
  : path.join(process.cwd(), 'uploads', 'assignments');
try {
  if (!fs.existsSync(ASSIGNMENTS_TEMP_DIR)) {
    fs.mkdirSync(ASSIGNMENTS_TEMP_DIR, { recursive: true });
  }
} catch {
  // Gracefully handle read-only environments
}

export const MAX_ASSIGNMENT_FILE_SIZE = resolveUploadLimitBytes(
  'MAX_ASSIGNMENT_FILE_SIZE',
  LEGACY_MULTIPART_LIMITS[UPLOAD_PURPOSES.ASSIGNMENT],
  MAX_UPLOAD_SIZE_BYTES
);

const assignmentMulter = multer({
  dest: ASSIGNMENTS_TEMP_DIR,
  limits: {
    fileSize: MAX_ASSIGNMENT_FILE_SIZE,
    files: 1
  }
});

/**
 * Middleware handling assignment file upload errors (e.g. LIMIT_FILE_SIZE -> 413).
 */
export function handleAssignmentFileUpload(req, res, next) {
  assignmentMulter.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          code: 'FILE_TOO_LARGE',
          error: `File size exceeds maximum allowed limit (${Math.round(MAX_ASSIGNMENT_FILE_SIZE / (1024 * 1024))}MB).`
        });
      }
      return res.status(400).json({
        success: false,
        code: 'UPLOAD_ERROR',
        error: `File upload error: ${err.message}`
      });
    }
    next();
  });
}

/**
 * Upload assignment PDF handler.
 * Validates declared MIME type and '%PDF-' magic bytes, enforces class allocation authorization,
 * uploads privately to teacher's Google Drive, persists assignment metadata in Firestore,
 * and guarantees temporary file deletion in a finally block on every path.
 */
export async function handleUploadAssignment(req, res) {
  const file = req.file;
  if (!file) {
    return res.status(400).json({
      success: false,
      code: 'MISSING_FILE',
      error: 'Missing file: PDF assignment document is required in form-data field "file".'
    });
  }

  try {
    // Centralized strict PDF validation: non-empty, size cap, .pdf ext AND PDF MIME AND %PDF- magic bytes
    const validated = await validatePdfFile(file, {
      maxSizeBytes: MAX_ASSIGNMENT_FILE_SIZE,
      label: 'assignment'
    });

    // Read complete file buffer for Google Drive upload
    const fileBuffer = await fs.promises.readFile(file.path);

    // Derive teacher identity exclusively from the verified Firebase ID token
    const teacherUid = req.userId;
    const teacherEmail = req.userEmail;

    const {
      title,
      department,
      year,
      section,
      dueDate,
      description,
      subject,
      subjectId,
      checkSimilarity
    } = req.body || {};

    const idempotencyKey = req.headers['x-idempotency-key'] || (req.body && req.body.idempotencyKey) || null;

    const result = await googleDriveService.uploadAssignmentPdf({
      teacherUid,
      teacherEmail,
      fileBuffer,
      originalFileName: validated.originalFileName,
      fileSize: validated.fileSize,
      assignmentData: {
        title,
        department,
        year,
        section,
        dueDate,
        description,
        subject,
        ...(subjectId !== undefined && subjectId !== null ? { subjectId: String(subjectId).trim() } : {}),
        checkSimilarity: checkSimilarity === true || checkSimilarity === 'true'
      },
      idempotencyKey
    });

    if (result.isReplay) {
      res.setHeader('X-Idempotent-Replay', 'true');
    }

    return res.status(result.isReplay ? 200 : 201).json({
      success: true,
      message: result.isReplay
        ? 'Assignment already recorded (idempotent replay).'
        : 'Assignment PDF uploaded and recorded successfully.',
      assignment: result.assignment
    });

  } catch (error) {
    console.error('[StorageRoutes] Assignment upload failed:', error.message);
    const statusCode = error.statusCode || (error.message.includes('revoked') || error.message.includes('expired') ? 401 : 500);

    return res.status(statusCode).json({
      success: false,
      code: error.code || 'UPLOAD_FAILED',
      error: getSafeErrorMessage(error, 'Assignment upload failed.', statusCode)
    });
  } finally {
    // Guaranteed temporary file cleanup on every success and failure path
    cleanupTempFiles(file);
  }
}

export const SUBMISSIONS_TEMP_DIR = process.env.VERCEL
  ? path.resolve(os.tmpdir(), 'uploads/submissions')
  : path.resolve(process.cwd(), 'uploads/submissions');
try {
  if (!fs.existsSync(SUBMISSIONS_TEMP_DIR)) {
    fs.mkdirSync(SUBMISSIONS_TEMP_DIR, { recursive: true });
  }
} catch {
  // Gracefully handle read-only environments
}

export const MAX_SUBMISSION_FILE_SIZE = resolveUploadLimitBytes(
  'MAX_SUBMISSION_FILE_SIZE',
  resolveUploadLimitBytes('MAX_ASSIGNMENT_FILE_SIZE', LEGACY_MULTIPART_LIMITS[UPLOAD_PURPOSES.SUBMISSION], MAX_UPLOAD_SIZE_BYTES),
  MAX_UPLOAD_SIZE_BYTES
);

const submissionMulter = multer({
  dest: SUBMISSIONS_TEMP_DIR,
  limits: {
    fileSize: MAX_SUBMISSION_FILE_SIZE,
    files: 1
  }
});

/**
 * Middleware handling student submission file upload errors (e.g. LIMIT_FILE_SIZE -> 413).
 */
export function handleSubmissionFileUpload(req, res, next) {
  submissionMulter.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          code: 'FILE_TOO_LARGE',
          error: `File size exceeds maximum allowed limit (${Math.round(MAX_SUBMISSION_FILE_SIZE / (1024 * 1024))}MB).`
        });
      }
      return res.status(400).json({
        success: false,
        code: 'UPLOAD_ERROR',
        error: `File upload error: ${err.message}`
      });
    }
    next();
  });
}

/**
 * Student assignment PDF submission handler.
 * Validates declared MIME type, .pdf extension, non-empty file, and '%PDF-' magic bytes signature.
 * Verifies student role, class scope, due-date, and teacher Google Drive integration.
 * Performs private upload to teacher's Google Drive and persists submission metadata in Firestore.
 * Always guarantees temporary file cleanup in a finally block on every path.
 */
export async function handleUploadSubmission(req, res) {
  const file = req.file;
  if (!file) {
    return res.status(400).json({
      success: false,
      code: 'MISSING_FILE',
      error: 'Missing file: PDF assignment submission document is required in form-data field "file".'
    });
  }

  try {
    // Centralized strict PDF validation: non-empty, size cap, .pdf ext AND PDF MIME AND %PDF- magic bytes
    const validated = await validatePdfFile(file, {
      maxSizeBytes: MAX_SUBMISSION_FILE_SIZE,
      label: 'submission'
    });

    // Read complete file buffer
    const fileBuffer = await fs.promises.readFile(file.path);

    // Derive student identity exclusively from verified Firebase ID token
    const studentUid = req.userId;
    const studentEmail = req.userEmail;

    const { assignmentId } = req.body || {};
    if (!assignmentId || typeof assignmentId !== 'string' || !assignmentId.trim()) {
      return res.status(400).json({
        success: false,
        code: 'MISSING_ASSIGNMENT_ID',
        error: 'Missing required field: assignmentId is required in form body.'
      });
    }

    const idempotencyKey = req.headers['x-idempotency-key'] || (req.body && req.body.idempotencyKey) || null;

    const result = await googleDriveService.uploadStudentSubmission({
      studentUid,
      studentEmail,
      assignmentId: assignmentId.trim(),
      fileBuffer,
      originalFileName: validated.originalFileName,
      fileSize: validated.fileSize,
      idempotencyKey
    });

    if (result.isReplay) {
      res.setHeader('X-Idempotent-Replay', 'true');
    }

    return res.status(result.isReplay ? 200 : 201).json({
      success: true,
      message: result.isReplay
        ? 'Submission already recorded (idempotent replay).'
        : 'Assignment submission uploaded and recorded successfully.',
      submission: result.submission
    });

  } catch (error) {
    console.error('[StorageRoutes] Student submission upload failed:', error.message);
    const statusCode = error.statusCode || (error.message.includes('revoked') || error.message.includes('expired') ? 401 : 500);

    return res.status(statusCode).json({
      success: false,
      code: error.code || 'SUBMISSION_FAILED',
      error: getSafeErrorMessage(error, 'Submission upload failed.', statusCode)
    });
  } finally {
    // Guaranteed temporary file cleanup on every success and failure path
    cleanupTempFiles(file);
  }
}

/**
 * GET /api/submissions/my-submissions
 * GET /api/submissions
 * Retrieves all submissions created by the authenticated student.
 */
export async function handleGetStudentSubmissions(req, res) {
  if (typeof res?.setHeader === 'function') {
    res.setHeader('Cache-Control', 'private, no-store');
  }
  try {
    const studentUid = req.userId;
    if (!studentUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: Student identity could not be verified.'
      });
    }

    const submissions = await googleDriveService.getStudentSubmissions(studentUid);
    return res.json({
      success: true,
      submissions
    });
  } catch (error) {
    console.error('[StorageRoutes] Failed to fetch student submissions:', error?.code || error?.name || 'QUERY_FAILED');
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'SUBMISSIONS_FETCH_FAILED',
      error: statusCode >= 500 ? 'Failed to load student submissions. Please try again.' : (error?.message || 'Failed to load student submissions.')
    });
  }
}

/**
 * GET /api/submissions/assignment/:assignmentId
 * Retrieves the submission for a specific assignment for the authenticated student.
 */
export async function handleGetAssignmentSubmission(req, res) {
  try {
    const studentUid = req.userId;
    const { assignmentId } = req.params;
    if (!studentUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized'
      });
    }

    const submission = await googleDriveService.getAssignmentSubmission(assignmentId, studentUid);
    return res.json({
      success: true,
      submission: submission || null
    });
  } catch (error) {
    console.error('[StorageRoutes] Failed to get assignment submission:', error?.code || error?.name || 'SUBMISSION_FETCH_FAILED');
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'SUBMISSION_FETCH_FAILED',
      error: statusCode >= 500 ? 'Failed to load assignment submission. Please try again.' : (error?.message || 'Failed to load assignment submission.')
    });
  }
}

/**
 * GET /api/assignments
 * GET /api/assignments/my-assignments
 * Retrieves all assignments accessible to the authenticated user.
 * - For students: returns assignments matching the student's department, year, and section with submission status.
 * - For teachers: returns assignments created by the teacher.
 */
export async function handleGetAssignments(req, res) {
  try {
    const userId = req.userId;
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const assignments = await googleDriveService.getAssignmentsForUser(userId);
    return res.json({
      success: true,
      assignments
    });
  } catch (error) {
    console.error('[StorageRoutes] Failed to fetch assignments:', error?.code || error?.name || 'ASSIGNMENTS_FETCH_FAILED');
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'ASSIGNMENTS_FETCH_FAILED',
      error: statusCode >= 500 ? 'Failed to load assignments. Please try again.' : (error?.message || 'Failed to load assignments.')
    });
  }
}

/**
 * GET /api/assignments/:assignmentId/file
 * GET /api/assignments/:assignmentId/download
 * Downloads the original teacher-uploaded assignment PDF from Google Drive.
 * Securely enforces role and class scope authorization on the backend,
 * retrieves the file using the owning teacher's credentials,
 * and streams the binary to the client without exposing tokens.
 */
export async function handleDownloadAssignmentFile(req, res) {
  const abortController = new AbortController();
  try {
    const userId = req.userId;
    const { assignmentId } = req.params;

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    if (!assignmentId) {
      return res.status(400).json({
        success: false,
        error: 'assignmentId is required.'
      });
    }

    const parsedRange = parseClientRangeHeader(req.headers?.range);
    if (!parsedRange.valid) {
      return res.status(416).json({
        success: false,
        code: 'RANGE_NOT_SATISFIABLE',
        error: 'Requested Range header is invalid.'
      });
    }

    const { streamResult, fileBuffer, fileName, mimeType } = await googleDriveService.getAssignmentFile(
      assignmentId,
      userId,
      null,
      { stream: true, rangeHeader: parsedRange.header, signal: abortController.signal }
    );

    const wantsInline = req.query?.inline === '1' || req.query?.inline === 'true';
    return await streamDriveResponse({
      req,
      res,
      streamResult,
      fileBuffer,
      fileName,
      mimeType: mimeType || 'application/pdf',
      disposition: wantsInline ? 'inline' : 'attachment',
      fallbackName: 'assignment.pdf',
      abortController
    });
  } catch (error) {
    if (res.headersSent) {
      if (!res.destroyed && !res.writableEnded) res.destroy();
      return;
    }
    if (error?.statusCode === 416 && error?.contentRange) {
      res.setHeader('Content-Range', String(error.contentRange));
    }
    console.error('[StorageRoutes] Failed to download assignment file:', error?.code || error?.name || 'DOWNLOAD_FAILED');
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'DOWNLOAD_FAILED',
      error: statusCode >= 500 ? 'Failed to download assignment file. Please try again.' : (error?.message || 'Download failed.')
    });
  }
}

/**
 * GET /api/assignments/:assignmentId/submissions
 * Retrieves all submissions for an assignment for an authorized teacher/director.
 * Students and unauthorized faculty are rejected with 403 Forbidden.
 */
export async function handleGetDirectorOversightSummary(req, res) {
  if (typeof res?.setHeader === 'function') {
    res.setHeader('Cache-Control', 'private, no-store');
  }
  try {
    const userId = req.userId;
    if (!userId) {
      return res.status(401).json({ success: false, error: 'Unauthorized: User identity could not be verified.' });
    }
    const { department = '', year = '', section = '', teacherUid = '' } = req.query || {};
    const result = await googleDriveService.getDirectorOversightSummary({
      requestingUserId: userId,
      department: String(department || '').trim(),
      year: String(year || '').trim(),
      section: String(section || '').trim(),
      teacherUid: String(teacherUid || '').trim()
    });
    return res.json(result);
  } catch (error) {
    console.error('[StorageRoutes] Failed to load director oversight summary:', error?.code || error?.name || 'OVERSIGHT_FAILED');
    const statusCode = error?.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'OVERSIGHT_FAILED',
      error: statusCode >= 500 ? 'Failed to load assignment oversight summary. Please try again.' : (error?.message || 'Request denied.')
    });
  }
}

export async function handleGetAssignmentSubmissions(req, res) {
  if (typeof res?.setHeader === 'function') {
    res.setHeader('Cache-Control', 'private, no-store');
  }
  try {
    const userId = req.userId;
    const { assignmentId } = req.params;
    const section = req.query?.section ? String(req.query.section).trim() : '';

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    if (!assignmentId) {
      return res.status(400).json({
        success: false,
        error: 'assignmentId is required.'
      });
    }

    const result = await googleDriveService.getAssignmentSubmissions(assignmentId, userId, section ? { section } : {});
    return res.json(result);
  } catch (error) {
    console.error('[StorageRoutes] Failed to get assignment submissions:', error.message);
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      code: error.code || 'SUBMISSIONS_FETCH_FAILED',
      error: statusCode >= 500
        ? 'Failed to load assignment submissions. Please try again.'
        : error.message
    });
  }
}

/**
 * GET /api/submissions/:submissionId/file
 * GET /api/submissions/:submissionId/download
 * Downloads a student submission PDF from Google Drive.
 * Authorized for the student who submitted or the authorized teacher/director.
 */
export async function handleDownloadSubmissionFile(req, res) {
  const abortController = new AbortController();
  try {
    const userId = req.userId;
    const { submissionId } = req.params;

    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    if (!submissionId) {
      return res.status(400).json({
        success: false,
        error: 'submissionId is required.'
      });
    }

    const parsedRange = parseClientRangeHeader(req.headers?.range);
    if (!parsedRange.valid) {
      return res.status(416).json({
        success: false,
        code: 'RANGE_NOT_SATISFIABLE',
        error: 'Requested Range header is invalid.'
      });
    }

    const { streamResult, fileBuffer, fileName, mimeType } = await googleDriveService.getSubmissionFile(
      submissionId,
      userId,
      null,
      { stream: true, rangeHeader: parsedRange.header, signal: abortController.signal }
    );

    const wantsInline = req.query?.inline === '1' || req.query?.inline === 'true';
    return await streamDriveResponse({
      req,
      res,
      streamResult,
      fileBuffer,
      fileName,
      mimeType: mimeType || 'application/pdf',
      disposition: wantsInline ? 'inline' : 'attachment',
      fallbackName: 'assignment.pdf',
      abortController
    });
  } catch (error) {
    if (res.headersSent) {
      if (!res.destroyed && !res.writableEnded) res.destroy();
      return;
    }
    if (error?.statusCode === 416 && error?.contentRange) {
      res.setHeader('Content-Range', String(error.contentRange));
    }
    console.error('[StorageRoutes] Failed to download submission file:', error?.code || error?.name || 'DOWNLOAD_FAILED');
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'DOWNLOAD_FAILED',
      error: statusCode >= 500 ? 'Failed to download submission file. Please try again.' : (error?.message || 'Download failed.')
    });
  }
}

/**
 * GET /api/students
 * GET /api/students/section
 * Retrieves real active student profiles in a class section for authorized faculty/director.
 * Students cannot access section rosters.
 */
export async function handleGetSectionStudents(req, res) {
  try {
    const userId = req.userId;
    if (!userId) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { department, year, section, institution } = req.query;
    const result = await googleDriveService.getStudentsForSection({
      department,
      year,
      section,
      institution,
      requestingUserId: userId
    });

    return res.json(result);
  } catch (error) {
    console.error('[StorageRoutes] Failed to fetch section students:', error.message);
    const statusCode = error.statusCode || 500;
    const payload = {
      success: false,
      code: error.code || 'STUDENTS_FETCH_FAILED',
      error: statusCode >= 500
        ? 'Failed to load section students. Please try again.'
        : error.message
    };
    if (error?.conflictGroupCount !== undefined) payload.conflictGroupCount = error.conflictGroupCount;
    if (error?.affectedUidCount !== undefined) payload.affectedUidCount = error.affectedUidCount;
    return res.status(statusCode).json(payload);
  }
}

// -----------------------------------------------------------------------------
// Student Directory Routes (mounted at /api/students)
// -----------------------------------------------------------------------------
export const studentRouter = express.Router();
studentRouter.get('/', verifyFirebaseToken, handleGetSectionStudents);
studentRouter.get('/section', verifyFirebaseToken, handleGetSectionStudents);

// -----------------------------------------------------------------------------
// Teacher Assignment Routes (mounted at /api/assignments)
// -----------------------------------------------------------------------------
assignmentRouter.get('/', verifyFirebaseToken, handleGetAssignments);
assignmentRouter.get('/my-assignments', verifyFirebaseToken, handleGetAssignments);
assignmentRouter.get('/oversight-summary', verifyFirebaseToken, handleGetDirectorOversightSummary);
assignmentRouter.get('/:assignmentId/submissions', verifyFirebaseToken, handleGetAssignmentSubmissions);
assignmentRouter.get('/:assignmentId/submissions/:submissionId/file', verifyFirebaseToken, handleDownloadSubmissionFile);
assignmentRouter.get('/:assignmentId/submissions/:submissionId/download', verifyFirebaseToken, handleDownloadSubmissionFile);
assignmentRouter.get('/:assignmentId/file', verifyFirebaseToken, handleDownloadAssignmentFile);
assignmentRouter.get('/:assignmentId/download', verifyFirebaseToken, handleDownloadAssignmentFile);
assignmentRouter.post('/upload', verifyFirebaseToken, handleAssignmentFileUpload, assertNoIdentitySpoofing, handleUploadAssignment);
assignmentRouter.post('/upload-assignment', verifyFirebaseToken, handleAssignmentFileUpload, assertNoIdentitySpoofing, handleUploadAssignment);
assignmentRouter.post('/google/upload-assignment', verifyFirebaseToken, handleAssignmentFileUpload, assertNoIdentitySpoofing, handleUploadAssignment);

// -----------------------------------------------------------------------------
// Student Submission Routes (mounted at /api/submissions)
// -----------------------------------------------------------------------------
submissionRouter.post('/upload', verifyFirebaseToken, handleSubmissionFileUpload, assertNoIdentitySpoofing, handleUploadSubmission);
submissionRouter.post('/upload-submission', verifyFirebaseToken, handleSubmissionFileUpload, assertNoIdentitySpoofing, handleUploadSubmission);
submissionRouter.post('/submissions/upload', verifyFirebaseToken, handleSubmissionFileUpload, assertNoIdentitySpoofing, handleUploadSubmission);
submissionRouter.get('/my-submissions', verifyFirebaseToken, handleGetStudentSubmissions);
submissionRouter.get('/submissions/my-submissions', verifyFirebaseToken, handleGetStudentSubmissions);
submissionRouter.get('/', verifyFirebaseToken, handleGetStudentSubmissions);
submissionRouter.get('/assignment/:assignmentId', verifyFirebaseToken, handleGetAssignmentSubmission);
submissionRouter.get('/submissions/assignment/:assignmentId', verifyFirebaseToken, handleGetAssignmentSubmission);
submissionRouter.get('/:submissionId/file', verifyFirebaseToken, handleDownloadSubmissionFile);
submissionRouter.get('/:submissionId/download', verifyFirebaseToken, handleDownloadSubmissionFile);

// -----------------------------------------------------------------------------
// Storage Router Compatibility & Aliases (mounted at /api/storage)
// -----------------------------------------------------------------------------
storageRouter.get('/assignments', verifyFirebaseToken, handleGetAssignments);
storageRouter.get('/assignments/:assignmentId/submissions', verifyFirebaseToken, handleGetAssignmentSubmissions);
storageRouter.get('/assignments/:assignmentId/file', verifyFirebaseToken, handleDownloadAssignmentFile);
storageRouter.get('/assignments/:assignmentId/download', verifyFirebaseToken, handleDownloadAssignmentFile);
storageRouter.get('/submissions/:submissionId/file', verifyFirebaseToken, handleDownloadSubmissionFile);
storageRouter.get('/submissions/:submissionId/download', verifyFirebaseToken, handleDownloadSubmissionFile);
storageRouter.get('/students', verifyFirebaseToken, handleGetSectionStudents);
storageRouter.get('/students/section', verifyFirebaseToken, handleGetSectionStudents);
storageRouter.post('/google/upload-assignment', verifyFirebaseToken, handleAssignmentFileUpload, assertNoIdentitySpoofing, handleUploadAssignment);
storageRouter.post('/upload-assignment', verifyFirebaseToken, handleAssignmentFileUpload, assertNoIdentitySpoofing, handleUploadAssignment);
storageRouter.use('/assignments', assignmentRouter);
storageRouter.use('/submissions', submissionRouter);
storageRouter.use('/students', studentRouter);

export {
  assignmentRouter as assignmentRoutes,
  submissionRouter as submissionRoutes,
  studentRouter as studentRoutes
};

export default storageRouter;



