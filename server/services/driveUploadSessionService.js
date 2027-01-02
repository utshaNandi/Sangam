/**
 * Centralized Server-Managed Google Drive Resumable Upload Session Service
 * (Batch 10.7B.1 / FD-002 — Option C: Server-Proxied Controlled Chunked Uploads).
 *
 * SECURITY & ARCHITECTURE GUARANTEES:
 * - Zero Google OAuth tokens or resumable session URIs ever leave the server.
 * - Provider resumable session URIs are encrypted at rest with AES-256-GCM
 *   using the existing `encryptionService.js` (unique random IV per session).
 * - Session state persists in Firestore `drive_upload_sessions/{sessionId}`
 *   (stateless across independent Vercel serverless instances; zero `/tmp` dependency).
 * - External Google Drive HTTP requests NEVER execute inside Firestore transactions.
 * - Enforces Batch 10.1 fail-closed privacy (`VERIFIED_PRIVATE`), Batch 10.2
 *   `connectionGeneration`, Batch 10.3 `driveFetch()` deadlines, Batch 10.4
 *   `private_submission_file_refs` / `recovery_required`, Batch 10.5 institution-scoped
 *   queries, and Batch 10.6 `driveSyncCache.invalidateTeacher()`.
 * - Incomplete uploads are NEVER visible to academic listing, publication, or grading paths.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { getAdminFirestore } from '../config/firebaseAdmin.js';
import {
  MAX_UPLOAD_SIZE_BYTES,
  DEFAULT_UPLOAD_CHUNK_BYTES,
  DRIVE_RESUMABLE_CHUNK_GRANULARITY_BYTES,
  UPLOAD_SESSION_TTL_MS,
  UPLOAD_SESSION_LOCK_TTL_MS,
  MAX_ACTIVE_SESSIONS_PER_USER,
  UPLOAD_PURPOSES,
  WORKFLOW_UPLOAD_LIMITS,
  isValidResumableChunkSize
} from '../config/uploadLimits.js';
import { encrypt, decrypt, serializeCipher } from './encryptionService.js';
import { driveFetch, readResponseWithTimeout, TIMEOUT_CATEGORIES } from '../utils/driveFetch.js';
import {
  ALLOWED_PDF_MIME_TYPES,
  ALLOWED_STUDY_MATERIAL_TYPES,
  BLOCKED_DANGEROUS_EXTENSIONS,
  matchesMagicBytes,
  sanitizeFileName
} from '../utils/fileValidation.js';
import { normalizeInstitution, isSameInstitution } from '../utils/academicMatchers.js';
import { assertAccountActive, assertStaffPreAuthorized } from '../utils/accountAuthz.js';
import { resolvePrivateSubmissionFolder } from './privateSubmissionService.js';
import { FOLDER_CATEGORIES, classifyFolder } from './drivePermissionService.js';
import { driveSyncCache } from './driveSyncCache.js';
import { subjectService } from './subjectService.js';
import { isDemoDriveActive, getDemoDriveAdapter, isAssignmentPastDue } from './googleDriveService.js';

let _demoEphemeralSessionKey = null;

/**
 * Resolves the encryption key for resumable session URIs.
 * - Production / non-demo: ALWAYS requires TOKEN_ENCRYPTION_KEY (fail-closed; zero fallback).
 * - Verified offline demo mode ONLY (SANGAM_DEMO_MODE=true, demo-sangam-local, loopback emulators):
 *   reuses TOKEN_ENCRYPTION_KEY if set, otherwise a process-local CSPRNG AES-256 key so
 *   session URIs remain encrypted at rest without requiring production secrets.
 */
function resolveSessionEncryptionKey(overrideKey = null) {
  if (overrideKey) return overrideKey;
  if (process.env.TOKEN_ENCRYPTION_KEY) return null; // encryptionService reads env
  if (isDemoDriveActive()) {
    if (!_demoEphemeralSessionKey) {
      _demoEphemeralSessionKey = crypto.randomBytes(32);
    }
    return _demoEphemeralSessionKey;
  }
  return null; // fail-closed in non-demo / production mode
}

const SESSIONS_COLLECTION = 'drive_upload_sessions';
const ACTIVE_STATUSES = new Set(['active', 'uploading', 'uploaded_pending_validation', 'finalizing']);
const PDF_ONLY_PURPOSES = new Set([
  UPLOAD_PURPOSES.ASSIGNMENT,
  UPLOAD_PURPOSES.SUBMISSION,
  UPLOAD_PURPOSES.DRIVE_DRAFT
]);
const ALL_VALID_PURPOSES = new Set(Object.values(UPLOAD_PURPOSES));

function createHttpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function normalizeRole(raw) {
  const r = String(raw || '').toLowerCase().trim();
  if (r === 'admin') return 'director';
  if (r === 'teacher') return 'faculty';
  return r;
}

function parseGoogleRangeHeader(headerValue) {
  if (!headerValue) return 0;
  const match = /^bytes=0-(\d+)$/i.exec(String(headerValue).trim());
  if (!match) return 0;
  const end = Number(match[1]);
  return Number.isSafeInteger(end) && end >= 0 ? end + 1 : 0;
}

export const MAX_RECOVERY_ATTEMPTS = 5;
export const RECOVERY_BACKOFF_BASE_MS = 30 * 1000;

export function computeRecoveryBackoffMs(attempt = 1, baseMs = RECOVERY_BACKOFF_BASE_MS) {
  const exp = Math.min(Math.max(0, Number(attempt) - 1), 7);
  return Math.min(baseMs * (2 ** exp), 60 * 60 * 1000);
}

/**
 * 12-guard fail-closed orphan cleanup safety evaluator (ARCH-03).
 * Never approves cleanup when ownership, lifecycle, or reference state is uncertain.
 */
export async function evaluateOrphanCleanupSafety(db, { driveFileId, session, currentGoogleAccountId = null } = {}) {
  const cleanFileId = typeof driveFileId === 'string' ? driveFileId.trim() : '';
  const reasons = [];

  if (!cleanFileId) return { safeToClean: false, reasons: ['missing_drive_file_id'] };
  if (!session || typeof session !== 'object') return { safeToClean: false, reasons: ['missing_session_record'] };

  // 1. Exclusive ownership by the Sangam upload session
  const sessionOwnsFile = session.driveFileId === cleanFileId || session.pendingCleanupDriveFileId === cleanFileId;
  if (!sessionOwnsFile) reasons.push('not_session_exclusive');
  // 2. Trusted uploader identity
  if (!session.initiatorUid || !session.teacherUid) reasons.push('untrusted_uploader_identity');
  // 3. Matching Google account when known
  if (currentGoogleAccountId && session.googleAccountId && currentGoogleAccountId !== session.googleAccountId) {
    reasons.push('google_account_mismatch');
  }
  // 8. Active/finalizing session must never be cleaned
  if (ACTIVE_STATUSES.has(session.status) || session.status === 'finalizing') {
    reasons.push('session_still_active_or_finalizing');
  }
  // 9. Unresolved recovery process protects the file
  if (session.status === 'recovery_required' || session.completedResource) {
    reasons.push('recovery_or_completed_resource_present');
  }
  // 10. Non-academic user-created / general Drive files are protected unless strictly cancelled uncommitted
  if (session.status !== 'cancelled' && session.status !== 'expired') {
    reasons.push('session_not_cancelled_or_expired');
  }

  if (db && typeof db.collection === 'function') {
    const checkHasMatch = async (colName, field, val) => {
      try {
        const snap = await db.collection(colName).where(field, '==', val).get();
        return Boolean(snap && !snap.empty);
      } catch {
        // Fail closed on read error!
        return true;
      }
    };
    // 4. Not published as study material
    if (await checkHasMatch('study_materials', 'driveFileId', cleanFileId)) {
      reasons.push('referenced_by_study_material');
    }
    // 5. No active assignment references it
    if (await checkHasMatch('assignments', 'driveFileId', cleanFileId)) {
      reasons.push('referenced_by_assignment');
    }
    // 6. No current submission references it
    if (await checkHasMatch('submissions', 'driveFileId', cleanFileId)) {
      reasons.push('referenced_by_current_submission');
    }
    // 7. No historical / private submission reference protects it
    try {
      const refSnap = await db.collection('private_submission_file_refs').doc(cleanFileId).get();
      if (refSnap && refSnap.exists) {
        reasons.push('protected_private_submission_ref');
      }
    } catch {
      reasons.push('private_ref_check_failed');
    }
  } else {
    reasons.push('database_unavailable_fail_closed');
  }

  return { safeToClean: reasons.length === 0, reasons };
}

function toSafeClientSession(session) {
  return {
    sessionId: session.sessionId,
    purpose: session.purpose,
    fileName: session.fileName,
    mimeType: session.mimeType,
    expectedFileSize: session.expectedFileSize,
    confirmedOffset: session.confirmedOffset || 0,
    chunkSize: session.chunkSize || DEFAULT_UPLOAD_CHUNK_BYTES,
    status: session.status,
    retryable: ACTIVE_STATUSES.has(session.status) || session.status === 'recovery_required',
    expiresAt: session.expiresAt,
    completedResource: session.completedResource || null
  };
}

function validateDeclaredFileMeta({ purpose, fileName, mimeType, fileSize }) {
  const cleanSize = Number(fileSize);
  if (!Number.isSafeInteger(cleanSize) || cleanSize <= 0) {
    throw createHttpError(400, 'EMPTY_FILE', 'File size must be a positive integer greater than 0 bytes.');
  }
  const maxBytes = WORKFLOW_UPLOAD_LIMITS[purpose] || MAX_UPLOAD_SIZE_BYTES;
  if (cleanSize > maxBytes) {
    throw createHttpError(
      413,
      'FILE_TOO_LARGE',
      `File size exceeds maximum allowed limit (${Math.round(maxBytes / (1024 * 1024))} MiB).`
    );
  }

  const safeName = sanitizeFileName(fileName || 'document.pdf', 'document.pdf');
  const ext = path.extname(safeName).toLowerCase();
  if (BLOCKED_DANGEROUS_EXTENSIONS.has(ext)) {
    throw createHttpError(400, 'INVALID_FILE_TYPE', `File type '${ext}' is strictly prohibited.`);
  }
  const cleanMime = String(mimeType || '').toLowerCase().trim();

  if (PDF_ONLY_PURPOSES.has(purpose)) {
    if (ext !== '.pdf') {
      throw createHttpError(400, 'INVALID_FILE_EXTENSION', `Invalid file extension '${ext || '(none)'}'. Only .pdf files are accepted.`);
    }
    if (!cleanMime || !ALLOWED_PDF_MIME_TYPES.has(cleanMime)) {
      throw createHttpError(400, 'INVALID_MIME_TYPE', 'Only PDF documents are accepted for this workflow.');
    }
  } else {
    const allowedMimes = ALLOWED_STUDY_MATERIAL_TYPES.get(ext);
    if (!allowedMimes || !allowedMimes.has(cleanMime)) {
      throw createHttpError(400, 'INVALID_FILE_TYPE', `File extension '${ext || '(none)'}' or MIME type is not permitted.`);
    }
  }

  return { safeName, ext, cleanMime, cleanSize, maxBytes };
}

export class DriveUploadSessionService {
  constructor({ customDb = null, driveService = null, studyMaterialService = null, providerAdapter = null } = {}) {
    this.customDb = customDb;
    this.customDriveService = driveService;
    this.customStudyMaterialService = studyMaterialService;
    this.providerAdapter = providerAdapter;
  }

  getDb() {
    return this.customDb || getAdminFirestore();
  }

  async getDriveService() {
    if (this.customDriveService) return this.customDriveService;
    const mod = await import('./googleDriveService.js');
    return mod.googleDriveService;
  }

  async getStudyMaterialService() {
    if (this.customStudyMaterialService) return this.customStudyMaterialService;
    const mod = await import('./studyMaterialService.js');
    return mod.studyMaterialService;
  }

  /**
   * Authorizes a caller initiating an upload session and resolves the trusted
   * server-side Google Drive destination folder (NEVER client-chosen arbitrarily).
   */
  async _authorizeAndResolveTarget({ db, driveService, callerUid, callerEmail, purpose, fileMeta, metadata = {}, encryptionKey = null }) {
    const userSnap = await db.collection('users').doc(callerUid).get();
    if (!userSnap.exists) {
      throw createHttpError(403, 'USER_NOT_FOUND', 'Forbidden: User profile not found.');
    }
    const userData = { ...(userSnap.data() || {}), uid: callerUid };
    assertAccountActive(userData);
    const institution = normalizeInstitution(userData.institution);
    if (!institution) {
      throw createHttpError(403, 'MISSING_INSTITUTION', 'Forbidden: User profile is missing a valid institution assignment.');
    }
    const role = normalizeRole(userData.role);

    // STUDENT SUBMISSION (and resubmission)
    if (purpose === UPLOAD_PURPOSES.SUBMISSION) {
      if (role !== 'student') {
        throw createHttpError(403, 'FORBIDDEN_ROLE', 'Forbidden: Only active students can submit assignments.');
      }
      const assignmentId = String(metadata.assignmentId || '').trim();
      if (!assignmentId) {
        throw createHttpError(400, 'MISSING_ASSIGNMENT_ID', 'assignmentId is required for submission uploads.');
      }
      const asgSnap = await db.collection('assignments').doc(assignmentId).get();
      if (!asgSnap.exists) {
        throw createHttpError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment was not found.');
      }
      const assignment = { ...(asgSnap.data() || {}), id: asgSnap.id };
      if (!isSameInstitution(institution, assignment.institution)) {
        throw createHttpError(403, 'CROSS_INSTITUTION_ACCESS', 'Forbidden: Cannot submit to an assignment from another institution.');
      }
      if (!driveService.isStudentAuthorizedForAssignment(userData, assignment)) {
        throw createHttpError(403, 'NOT_ELIGIBLE', 'Forbidden: You are not enrolled in this assignment section.');
      }
      if (String(assignment.status || '').toLowerCase() === 'closed') {
        throw createHttpError(403, 'ASSIGNMENT_CLOSED', 'This assignment is closed and no longer accepts submissions.');
      }
      if (isAssignmentPastDue(assignment.dueDate)) {
        throw createHttpError(403, 'DEADLINE_PASSED', 'Submission deadline has passed for this assignment.');
      }
      const teacherUid = assignment.teacherUid;
      if (!teacherUid) {
        throw createHttpError(500, 'CORRUPTED_ASSIGNMENT', 'Assignment record is missing owning faculty identification.');
      }
      const integration = await driveService.getIntegration(teacherUid);
      if (!integration || integration.status !== 'connected') {
        throw createHttpError(424, 'DRIVE_NOT_CONNECTED', 'Faculty Google Drive is not currently connected.');
      }
      const capturedGeneration = Number(integration.connectionGeneration) || 0;
      const rootFolder = await driveService.getOrCreateCourseworkFolder(teacherUid, encryptionKey);
      const accessToken = await driveService.getValidAccessToken(teacherUid, encryptionKey);
      const destInfo = await resolvePrivateSubmissionFolder({
        db,
        driveService,
        teacherUid,
        googleAccountId: integration.googleAccountId || null,
        institution: assignment.institution || institution,
        rootFolderId: rootFolder.id,
        assignment: { ...assignment, id: assignmentId },
        accessToken
      });
      if (typeof driveService.assertPrivateHierarchyUnexposed === 'function') {
        await driveService.assertPrivateHierarchyUnexposed(
          [destInfo.folderId, destInfo.privateSubjectFolderId, destInfo.privateRootFolderId, rootFolder.id],
          accessToken
        );
      }
      const targetFileName = sanitizeFileName(`sub_${assignmentId}_${callerUid.slice(0, 8)}_${fileMeta.safeName}`, 'submission.pdf');
      return {
        role,
        institution,
        teacherUid,
        googleAccountId: integration.googleAccountId || null,
        connectionGeneration: capturedGeneration,
        destinationFolderId: destInfo.folderId,
        targetFileName,
        assignmentId,
        subjectId: assignment.subjectId || null,
        normalizedMetadata: { assignmentId },
        accessToken
      };
    }

    // FACULTY / DIRECTOR UPLOADS
    if (role !== 'faculty' && role !== 'director') {
      throw createHttpError(403, 'FORBIDDEN_ROLE', 'Forbidden: Only active faculty members or directors can upload this resource.');
    }
    await assertStaffPreAuthorized({
      db,
      email: userData.email || callerEmail,
      requestedRole: role
    });

    const integration = await driveService.getIntegration(callerUid);
    if (!integration || integration.status !== 'connected') {
      throw createHttpError(424, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected. Please connect your account in Settings.');
    }
    const capturedGeneration = Number(integration.connectionGeneration) || 0;
    const accessToken = await driveService.getValidAccessToken(callerUid, encryptionKey);
    const rootFolder = await driveService.getOrCreateCourseworkFolder(callerUid, encryptionKey);

    let destinationFolderId = rootFolder.id;
    const hasExplicitSubjectId =
      Object.prototype.hasOwnProperty.call(metadata, 'subjectId') &&
      metadata.subjectId !== undefined &&
      metadata.subjectId !== null;
    let subjectId = hasExplicitSubjectId ? String(metadata.subjectId).trim() : null;
    if (purpose === UPLOAD_PURPOSES.ASSIGNMENT && hasExplicitSubjectId && !subjectId) {
      throw createHttpError(400, 'MISSING_SUBJECT', 'A valid canonical subjectId is required for subject-based assignment uploads.');
    }

    if (purpose === UPLOAD_PURPOSES.STUDY_MATERIAL || purpose === UPLOAD_PURPOSES.DRIVE_DRAFT) {
      if (!subjectId) {
        throw createHttpError(400, 'MISSING_SUBJECT', 'subjectId is required for study material uploads.');
      }
      const isAuthorized = await subjectService.verifyTeacherSubjectAuthorization(callerUid, subjectId);
      if (!isAuthorized) {
        throw createHttpError(403, 'FORBIDDEN_SUBJECT', 'Forbidden: You are not actively assigned to teach this subject.');
      }
      const folderRes = await subjectService.getOrCreateStudyMaterialsFolder({
        teacherUid: callerUid,
        subjectId,
        encryptionKey
      });
      if (folderRes?.status === 'deferred') {
        throw createHttpError(424, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected. Please connect your account in Settings.');
      }
      const resolvedSmFolderId = folderRes?.driveFolderId || folderRes?.folderId || folderRes?.id || '';
      if (!resolvedSmFolderId) {
        throw createHttpError(500, 'FOLDER_UNAVAILABLE', 'Managed Study Materials folder could not be provisioned in Google Drive.');
      }
      destinationFolderId = resolvedSmFolderId;
    } else if (purpose === UPLOAD_PURPOSES.ASSIGNMENT && subjectId) {
      // Route newly uploaded assignment question PDFs into the managed `Assignment`
      // subfolder under the teacher's authorized subject folder. Never fall back silently
      // to root or subject folder when provisioning fails.
      const isAuthorized = await subjectService.verifyTeacherSubjectAuthorization(callerUid, subjectId);
      if (!isAuthorized) {
        throw createHttpError(403, 'FORBIDDEN_SUBJECT', 'Forbidden: You are not actively assigned to teach this subject.');
      }
      const folderRes = await subjectService.getOrCreateAssignmentFolder({
        teacherUid: callerUid,
        subjectId,
        encryptionKey
      });
      if (folderRes?.status === 'deferred') {
        throw createHttpError(424, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected. Please connect your account in Settings.');
      }
      const resolvedAsgFolderId = folderRes?.driveFolderId || folderRes?.folderId || folderRes?.id || '';
      if (!resolvedAsgFolderId) {
        throw createHttpError(500, 'FOLDER_UNAVAILABLE', 'Managed Assignment folder could not be provisioned in Google Drive.');
      }
      destinationFolderId = resolvedAsgFolderId;
    } else if (purpose === UPLOAD_PURPOSES.DRIVE_GENERAL) {
      if (hasExplicitSubjectId && !subjectId) {
        throw createHttpError(400, 'MISSING_SUBJECT', 'A valid canonical subjectId is required for subject-scoped study material uploads.');
      }
      const hasNestedRelPath = String(metadata.relativePath || '').replace(/\\/g, '/').trim().split('/').filter(Boolean).length > 1;
      if (metadata.parentId && String(metadata.parentId).trim() && String(metadata.parentId).trim() !== rootFolder.id) {
        const requestedParent = String(metadata.parentId).trim();
        const inSubtree = await driveService.isEntryInFolderSubtree(requestedParent, rootFolder.id, accessToken);
        if (!inSubtree) {
          throw createHttpError(403, 'UNAUTHORIZED_DESTINATION', 'Forbidden: Destination folder is outside your coursework root.');
        }
        const destCat = await classifyFolder({ db: this.getDb(), teacherUid: callerUid, rootFolderId: rootFolder.id, folderId: requestedParent });
        if (destCat === FOLDER_CATEGORIES.PRIVATE_SUBMISSION) {
          throw createHttpError(403, 'INVALID_DESTINATION', 'Forbidden: Cannot upload general files into a private student submission folder.');
        }
        if (destCat === FOLDER_CATEGORIES.SYSTEM_ASSIGNMENT) {
          throw createHttpError(403, 'PROTECTED_ASSIGNMENT_FOLDER', 'Forbidden: Cannot upload study material drafts into the managed Assignment folder.');
        }
        if (destCat === FOLDER_CATEGORIES.SYSTEM_SUBJECT && !hasNestedRelPath) {
          const subSnap = await this.getDb().collection('faculty_subject_folders')
            .where('teacherUid', '==', callerUid)
            .where('driveFolderId', '==', requestedParent)
            .get();
          const resolvedSubId = !subSnap?.empty ? (subSnap.docs[0]?.data?.()?.subjectId || null) : subjectId || null;
          if (!resolvedSubId) {
            throw createHttpError(403, 'UNAUTHORIZED_DESTINATION', 'Could not resolve authorized subject for this destination folder.');
          }
          const isAuth = await subjectService.verifyTeacherSubjectAuthorization(callerUid, resolvedSubId);
          if (!isAuth) {
            throw createHttpError(403, 'FORBIDDEN_SUBJECT', 'Forbidden: You are not actively assigned to teach this subject.');
          }
          const smRes = await subjectService.getOrCreateStudyMaterialsFolder({
            teacherUid: callerUid,
            subjectId: resolvedSubId,
            encryptionKey
          });
          if (smRes?.status === 'deferred') {
            throw createHttpError(424, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected. Please connect your account in Settings.');
          }
          const smFolderId = smRes?.driveFolderId || smRes?.folderId || smRes?.id || '';
          if (!smFolderId) {
            throw createHttpError(500, 'FOLDER_UNAVAILABLE', 'Managed Study Materials folder could not be provisioned.');
          }
          destinationFolderId = smFolderId;
        } else {
          destinationFolderId = requestedParent;
        }
      } else if (subjectId && !hasNestedRelPath) {
        const isAuth = await subjectService.verifyTeacherSubjectAuthorization(callerUid, subjectId);
        if (!isAuth) {
          throw createHttpError(403, 'FORBIDDEN_SUBJECT', 'Forbidden: You are not actively assigned to teach this subject.');
        }
        const smRes = await subjectService.getOrCreateStudyMaterialsFolder({
          teacherUid: callerUid,
          subjectId,
          encryptionKey
        });
        if (smRes?.status === 'deferred') {
          throw createHttpError(424, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected. Please connect your account in Settings.');
        }
        const smFolderId = smRes?.driveFolderId || smRes?.folderId || smRes?.id || '';
        if (!smFolderId) {
          throw createHttpError(500, 'FOLDER_UNAVAILABLE', 'Managed Study Materials folder could not be provisioned.');
        }
        destinationFolderId = smFolderId;
      }
      const rawRel = String(metadata.relativePath || '').replace(/\\/g, '/').trim();
      if (rawRel) {
        const parts = rawRel.split('/').filter((s) => s !== '');
        if (parts.length > 11) {
          throw createHttpError(400, 'INVALID_FOLDER_PATH', 'Folder nesting exceeds the maximum allowed depth (10 levels).');
        }
        const dirParts = parts.slice(0, -1);
        for (const seg of dirParts) {
          const cleanSeg = String(seg || '').trim();
          if (!cleanSeg || cleanSeg === '.' || cleanSeg === '..' || cleanSeg.includes('\0') || /^[a-zA-Z]:/.test(cleanSeg) || cleanSeg.length > 160) {
            throw createHttpError(400, 'INVALID_FOLDER_NAME', 'Invalid folder segment in relative path.');
          }
          let existing = await driveService.findFolderByName(destinationFolderId, cleanSeg, accessToken);
          if (!existing) {
            existing = await driveService.createSubfolder(destinationFolderId, cleanSeg, accessToken);
            const nowIso = new Date().toISOString();
            await this.getDb().collection('drive_folders').doc(existing.id).set({
              driveFolderId: existing.id,
              parentFolderId: destinationFolderId,
              ownerTeacherUid: callerUid,
              institution,
              googleAccountId: integration.googleAccountId || null,
              rootFolderId: rootFolder.id,
              folderCategory: FOLDER_CATEGORIES.USER_CREATED,
              createdBy: callerUid,
              createdAt: nowIso,
              updatedAt: nowIso,
              lifecycleStatus: 'active'
            }, { merge: true });
            driveSyncCache.invalidateTeacher(callerUid);
          }
          destinationFolderId = existing.id;
        }
      }
    } else if (purpose === UPLOAD_PURPOSES.ANNOUNCEMENT) {
      destinationFolderId = rootFolder.id;
      if (typeof driveService.findFolderByName === 'function' && typeof driveService.createSubfolder === 'function') {
        const existingAnn = await driveService.findFolderByName(rootFolder.id, 'Sangam Announcements', accessToken);
        if (existingAnn?.id) {
          destinationFolderId = existingAnn.id;
        } else {
          const createdAnn = await driveService.createSubfolder(rootFolder.id, 'Sangam Announcements', accessToken);
          destinationFolderId = createdAnn.id;
        }
      }
    }

    return {
      role,
      institution,
      teacherUid: callerUid,
      googleAccountId: integration.googleAccountId || null,
      connectionGeneration: capturedGeneration,
      destinationFolderId,
      targetFileName: fileMeta.safeName,
      assignmentId: null,
      subjectId,
      normalizedMetadata: {
        title: metadata.title ? String(metadata.title).trim().slice(0, 200) : fileMeta.safeName,
        department: metadata.department ? String(metadata.department).trim() : (userData.department || ''),
        year: metadata.year ? String(metadata.year).trim() : '',
        section: metadata.section ? String(metadata.section).trim() : '',
        dueDate: metadata.dueDate ? String(metadata.dueDate).trim() : '',
        description: metadata.description ? String(metadata.description).trim().slice(0, 2000) : '',
        subject: metadata.subject ? String(metadata.subject).trim() : '',
        subjectCode: metadata.subjectCode ? String(metadata.subjectCode).trim() : '',
        subjectId: subjectId || '',
        teacherName: userData.name || userData.displayName || '',
        teacherEmail: userData.email || callerEmail || '',
        maxMarks: (metadata.maxMarks !== undefined && metadata.maxMarks !== null && metadata.maxMarks !== '' && Number.isFinite(Number(metadata.maxMarks)) && Number(metadata.maxMarks) >= 0)
          ? Number(metadata.maxMarks)
          : (metadata.totalMarks !== undefined && metadata.totalMarks !== null && metadata.totalMarks !== '' && Number.isFinite(Number(metadata.totalMarks)) && Number(metadata.totalMarks) >= 0)
            ? Number(metadata.totalMarks)
            : null,
        scope: metadata.scope ? String(metadata.scope).trim() : 'section',
        category: metadata.category ? String(metadata.category).trim() : 'Notes',
        isPublished: metadata.isPublished === undefined ? true : Boolean(metadata.isPublished),
        parentId: metadata.parentId ? String(metadata.parentId).trim() : null,
        relativePath: metadata.relativePath ? String(metadata.relativePath).trim().slice(0, 300) : ''
      },
      accessToken
    };
  }

  async _createProviderResumableSession({ teacherUid, destinationFolderId, fileName, mimeType, fileSize, accessToken }) {
    if (this.providerAdapter?.createResumableSession) {
      return await this.providerAdapter.createResumableSession({
        teacherUid,
        folderId: destinationFolderId,
        fileName,
        mimeType,
        fileSize,
        accessToken
      });
    }

    if (isDemoDriveActive()) {
      return getDemoDriveAdapter().createResumableSession(teacherUid, {
        folderId: destinationFolderId,
        fileName,
        mimeType,
        fileSize
      });
    }

    const url = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,webViewLink,createdTime';
    const res = await driveFetch(
      url,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': mimeType,
          'X-Upload-Content-Length': String(fileSize)
        },
        body: JSON.stringify({
          name: fileName,
          parents: [destinationFolderId],
          mimeType
        })
      },
      { timeoutMs: TIMEOUT_CATEGORIES.UPLOAD, retries: 0 }
    );

    if (!res.ok) {
      const status = res.status === 401 ? 401 : (res.status === 429 || res.status >= 500 ? 503 : 502);
      throw createHttpError(
        status,
        status === 401 ? 'GOOGLE_AUTH_REVOKED' : 'DRIVE_SESSION_INIT_FAILED',
        status === 401
          ? 'Google authorization has been revoked or expired. Please reconnect your account.'
          : 'Failed to initialize Google Drive resumable upload session.',
        { isTemporary: status === 503 }
      );
    }

    const sessionUri = res.headers?.get?.('location') || res.headers?.get?.('Location') || '';
    if (!sessionUri) {
      throw createHttpError(502, 'DRIVE_SESSION_MISSING_URI', 'Google Drive did not return a resumable upload session URI.');
    }
    return { sessionUri };
  }

  async _putProviderChunk({ sessionUri, chunkBuffer, startOffset, totalSize, mimeType }) {
    if (this.providerAdapter?.uploadResumableChunk) {
      return await this.providerAdapter.uploadResumableChunk({
        sessionUri,
        chunkBuffer,
        startOffset,
        totalSize,
        mimeType
      });
    }

    if (isDemoDriveActive()) {
      return getDemoDriveAdapter().uploadResumableChunk({
        sessionUri,
        chunkBuffer,
        startOffset,
        totalSize
      });
    }

    const endOffset = startOffset + chunkBuffer.length - 1;
    const res = await driveFetch(
      sessionUri,
      {
        method: 'PUT',
        headers: {
          'Content-Type': mimeType,
          'Content-Length': String(chunkBuffer.length),
          'Content-Range': `bytes ${startOffset}-${endOffset}/${totalSize}`
        },
        body: chunkBuffer
      },
      { timeoutMs: TIMEOUT_CATEGORIES.UPLOAD, retries: 0 }
    );

    if (res.status === 308) {
      const rangeHeader = res.headers?.get?.('range') || res.headers?.get?.('Range') || '';
      return { status: 'incomplete', confirmedOffset: parseGoogleRangeHeader(rangeHeader) };
    }
    if (res.status === 200 || res.status === 201) {
      let data;
      try {
        data = await readResponseWithTimeout(res, 'json', TIMEOUT_CATEGORIES.METADATA);
      } catch (readErr) {
        if (readErr?.code === 'DRIVE_TIMEOUT' || readErr?.statusCode === 504) throw readErr;
        throw createHttpError(502, 'DRIVE_INVALID_RESPONSE', 'Storage provider returned an invalid upload completion response.');
      }
      if (!data?.id) {
        throw createHttpError(502, 'DRIVE_UPLOAD_MISSING_ID', 'Google Drive completed upload without returning a file ID.');
      }
      return {
        status: 'complete',
        confirmedOffset: totalSize,
        file: {
          id: data.id,
          name: data.name,
          mimeType: data.mimeType || mimeType,
          size: Number(data.size || totalSize)
        }
      };
    }
    if (res.status === 404 || res.status === 410) {
      throw createHttpError(410, 'UPLOAD_SESSION_EXPIRED', 'Upload session has expired at the storage provider. Please restart.');
    }
    if (res.status === 429 || res.status >= 500) {
      const retryAfter = res.headers?.get?.('retry-after') || null;
      throw createHttpError(503, 'DRIVE_TEMPORARY_ERROR', 'Temporary storage error while uploading chunk. Please retry.', {
        isTemporary: true,
        retryAfter
      });
    }
    throw createHttpError(502, 'DRIVE_CHUNK_FAILED', 'Storage provider rejected upload chunk.');
  }

  async _queryProviderStatus({ sessionUri, totalSize }) {
    if (this.providerAdapter?.getResumableSessionStatus) {
      return await this.providerAdapter.getResumableSessionStatus({ sessionUri, totalSize });
    }

    if (isDemoDriveActive()) {
      return getDemoDriveAdapter().getResumableSessionStatus({ sessionUri });
    }

    const res = await driveFetch(
      sessionUri,
      {
        method: 'PUT',
        headers: {
          'Content-Length': '0',
          'Content-Range': `bytes */${totalSize}`
        }
      },
      { timeoutMs: TIMEOUT_CATEGORIES.METADATA, retries: 1 }
    );
    if (res.status === 308) {
      const rangeHeader = res.headers?.get?.('range') || res.headers?.get?.('Range') || '';
      return { status: 'incomplete', confirmedOffset: parseGoogleRangeHeader(rangeHeader) };
    }
    if (res.status === 200 || res.status === 201) {
      let data;
      try {
        data = await readResponseWithTimeout(res, 'json', TIMEOUT_CATEGORIES.METADATA);
      } catch (readErr) {
        if (readErr?.code === 'DRIVE_TIMEOUT' || readErr?.statusCode === 504) throw readErr;
        throw createHttpError(502, 'DRIVE_INVALID_RESPONSE', 'Storage provider returned an invalid upload status response.');
      }
      if (!data?.id) {
        throw createHttpError(502, 'DRIVE_UPLOAD_MISSING_ID', 'Google Drive reported upload completion without a file ID.');
      }
      return {
        status: 'complete',
        confirmedOffset: totalSize,
        file: { id: data.id, name: data.name, mimeType: data.mimeType, size: Number(data.size || totalSize) }
      };
    }
    if (res.status === 404 || res.status === 410) {
      return { status: 'expired', confirmedOffset: 0 };
    }
    throw createHttpError(503, 'DRIVE_STATUS_UNAVAILABLE', 'Unable to verify upload offset with storage provider.', { isTemporary: true });
  }

  async _cancelProviderSession({ sessionUri }) {
    if (this.providerAdapter?.cancelResumableSession) {
      return await this.providerAdapter.cancelResumableSession({ sessionUri });
    }
    if (isDemoDriveActive()) {
      return getDemoDriveAdapter().cancelResumableSession({ sessionUri });
    }
    try {
      await driveFetch(sessionUri, { method: 'DELETE' }, { timeoutMs: TIMEOUT_CATEGORIES.FILE_MUTATION, retries: 0 });
      return { cancelled: true };
    } catch {
      // Best-effort cancellation; local session invalidation still prevents further uploads.
      return { cancelled: false };
    }
  }

  async _cleanupUncommittedOrphan({ driveService, driveFileId, teacherUid, encryptionKey = null }) {
    if (!driveFileId) return { cleaned: false };
    try {
      if (this.providerAdapter?.deleteUncommittedFile) {
        await this.providerAdapter.deleteUncommittedFile({ driveFileId });
        return { cleaned: true, mode: 'adapter' };
      }
      if (isDemoDriveActive()) {
        const res = getDemoDriveAdapter().deleteUncommittedFile(driveFileId);
        return { cleaned: Boolean(res?.deleted), mode: 'mock_delete' };
      }
      if (typeof driveService?.trashDriveEntry === 'function' && teacherUid) {
        const accessToken = await driveService.getValidAccessToken(teacherUid, encryptionKey);
        await driveService.trashDriveEntry(driveFileId, accessToken);
        return { cleaned: true, mode: 'drive_trash' };
      }
      return { cleaned: false, mode: 'unsupported' };
    } catch {
      return { cleaned: false, mode: 'error' };
    }
  }

  async _verifyPdfTrailerIfSupported({ driveService, driveFileId, fileSize, accessToken }) {
    if (typeof driveService.downloadFileStream !== 'function' || fileSize <= 0) {
      return { checked: false, valid: true };
    }
    const tailStart = Math.max(0, fileSize - 1024);
    try {
      const res = await driveService.downloadFileStream(driveFileId, accessToken, {
        rangeHeader: `bytes=${tailStart}-${fileSize - 1}`
      });
      const chunks = [];
      for await (const chunk of res.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const tailText = Buffer.concat(chunks).toString('latin1');
      return { checked: true, valid: tailText.includes('%%EOF') };
    } catch {
      return { checked: false, valid: true };
    }
  }

  /**
   * Initializes a server-managed resumable upload session.
   */
  async initSession({ callerUid, callerEmail = '', purpose, fileName, mimeType, fileSize, metadata = {}, idempotencyKey = '', encryptionKey = null }) {
    if (!callerUid) {
      throw createHttpError(401, 'UNAUTHORIZED', 'Unauthorized: User identity could not be verified.');
    }
    const cleanPurpose = String(purpose || '').trim().toLowerCase();
    if (!ALL_VALID_PURPOSES.has(cleanPurpose)) {
      throw createHttpError(400, 'INVALID_UPLOAD_PURPOSE', `Unsupported upload purpose '${purpose || ''}'.`);
    }
    const fileMeta = validateDeclaredFileMeta({ purpose: cleanPurpose, fileName, mimeType, fileSize });
    const db = this.getDb();
    const driveService = await this.getDriveService();

    // Enforce bounded active session reservation per user (prevents exhaustion)
    const activeSnap = await db.collection(SESSIONS_COLLECTION)
      .where('initiatorUid', '==', callerUid)
      .get();
    const nowMs = Date.now();
    let activeCount = 0;
    const docs = activeSnap?.docs || [];
    for (const d of docs) {
      const data = typeof d.data === 'function' ? d.data() : d;
      if (ACTIVE_STATUSES.has(data?.status) && Number(data?.expiresAtMs || 0) > nowMs) {
        activeCount++;
      }
    }
    if (activeCount >= MAX_ACTIVE_SESSIONS_PER_USER) {
      throw createHttpError(429, 'TOO_MANY_ACTIVE_UPLOADS', 'Too many active upload sessions. Please finish or cancel an existing upload.');
    }

    const authz = await this._authorizeAndResolveTarget({
      db,
      driveService,
      callerUid,
      callerEmail,
      purpose: cleanPurpose,
      fileMeta,
      metadata,
      encryptionKey
    });

    const effectiveKey = resolveSessionEncryptionKey(encryptionKey);
    const { sessionUri } = await this._createProviderResumableSession({
      teacherUid: authz.teacherUid,
      destinationFolderId: authz.destinationFolderId,
      fileName: authz.targetFileName,
      mimeType: fileMeta.cleanMime,
      fileSize: fileMeta.cleanSize,
      accessToken: authz.accessToken
    });

    // Encrypt provider resumable session URI with AES-256-GCM before persisting
    const encryptedSessionUri = serializeCipher(encrypt(sessionUri, effectiveKey));
    const sessionId = `upl_${crypto.randomBytes(16).toString('hex')}`;
    const createdAtIso = new Date(nowMs).toISOString();
    const expiresAtMs = nowMs + UPLOAD_SESSION_TTL_MS;
    const safeIdemKey = idempotencyKey ? String(idempotencyKey).trim().slice(0, 128) : sessionId;

    const doc = {
      sessionId,
      initiatorUid: callerUid,
      initiatorRole: authz.role,
      teacherUid: authz.teacherUid,
      institution: authz.institution,
      googleAccountId: authz.googleAccountId,
      connectionGeneration: authz.connectionGeneration,
      purpose: cleanPurpose,
      assignmentId: authz.assignmentId,
      subjectId: authz.subjectId,
      destinationFolderId: authz.destinationFolderId,
      fileName: authz.targetFileName,
      originalFileName: fileMeta.safeName,
      mimeType: fileMeta.cleanMime,
      expectedFileSize: fileMeta.cleanSize,
      chunkSize: DEFAULT_UPLOAD_CHUNK_BYTES,
      confirmedOffset: 0,
      status: 'active',
      firstChunkValidated: false,
      driveFileId: null,
      idempotencyKey: safeIdemKey,
      metadata: authz.normalizedMetadata,
      encryptedResumableSessionUri: encryptedSessionUri,
      completedResource: null,
      lockOwner: null,
      lockUntilMs: 0,
      createdAt: createdAtIso,
      updatedAt: createdAtIso,
      expiresAtMs,
      expiresAt: new Date(expiresAtMs).toISOString()
    };

    await db.collection(SESSIONS_COLLECTION).doc(sessionId).set(doc);
    return toSafeClientSession(doc);
  }

  async _loadOwnedSession({ db, callerUid, sessionId }) {
    const cleanId = String(sessionId || '').trim();
    if (!cleanId) {
      throw createHttpError(400, 'MISSING_SESSION_ID', 'sessionId is required.');
    }
    const ref = db.collection(SESSIONS_COLLECTION).doc(cleanId);
    const snap = await ref.get();
    if (!snap.exists) {
      throw createHttpError(404, 'UPLOAD_SESSION_NOT_FOUND', 'Upload session not found.');
    }
    const session = { ...(snap.data() || {}), sessionId: snap.id };
    if (session.initiatorUid !== callerUid) {
      throw createHttpError(403, 'FORBIDDEN_SESSION', 'Forbidden: You do not have access to this upload session.');
    }
    const userSnap = await db.collection('users').doc(callerUid).get();
    if (!userSnap.exists) {
      throw createHttpError(403, 'USER_NOT_FOUND', 'Forbidden: User profile not found.');
    }
    const userData = userSnap.data() || {};
    assertAccountActive(userData);
    const callerInstitution = normalizeInstitution(userData.institution);
    if (!callerInstitution || !isSameInstitution(callerInstitution, session.institution)) {
      throw createHttpError(403, 'CROSS_INSTITUTION_ACCESS', 'Forbidden: Institution mismatch.');
    }
    return { ref, session, userData };
  }

  async getSessionStatus({ callerUid, sessionId, syncWithProvider = false, encryptionKey = null }) {
    if (!callerUid) {
      throw createHttpError(401, 'UNAUTHORIZED', 'Unauthorized: User identity could not be verified.');
    }
    const db = this.getDb();
    const { ref, session } = await this._loadOwnedSession({ db, callerUid, sessionId });

    if (Date.now() > Number(session.expiresAtMs || 0) && ACTIVE_STATUSES.has(session.status)) {
      const expired = { ...session, status: 'expired', updatedAt: new Date().toISOString() };
      await ref.set({ status: 'expired', updatedAt: expired.updatedAt }, { merge: true });
      return toSafeClientSession(expired);
    }

    if (syncWithProvider && (session.status === 'active' || session.status === 'uploading') && session.encryptedResumableSessionUri) {
      const sessionUri = decrypt(session.encryptedResumableSessionUri, resolveSessionEncryptionKey(encryptionKey));
      const provStatus = await this._queryProviderStatus({ sessionUri, totalSize: session.expectedFileSize });
      if (provStatus.status === 'expired') {
        const updated = { ...session, status: 'expired', updatedAt: new Date().toISOString() };
        await ref.set({ status: 'expired', updatedAt: updated.updatedAt }, { merge: true });
        return toSafeClientSession(updated);
      }
      if (provStatus.status === 'complete' && provStatus.file?.id) {
        const updated = {
          ...session,
          confirmedOffset: session.expectedFileSize,
          driveFileId: provStatus.file.id,
          status: 'uploaded_pending_validation',
          updatedAt: new Date().toISOString()
        };
        await ref.set({
          confirmedOffset: updated.confirmedOffset,
          driveFileId: updated.driveFileId,
          status: updated.status,
          updatedAt: updated.updatedAt
        }, { merge: true });
        return toSafeClientSession(updated);
      }
      if (provStatus.confirmedOffset !== session.confirmedOffset) {
        const updated = { ...session, confirmedOffset: provStatus.confirmedOffset, updatedAt: new Date().toISOString() };
        await ref.set({ confirmedOffset: updated.confirmedOffset, updatedAt: updated.updatedAt }, { merge: true });
        return toSafeClientSession(updated);
      }
    }

    return toSafeClientSession(session);
  }

  /**
   * Accepts a single raw binary chunk (<= 3 MiB), validates offset/alignment/magic bytes,
   * acquires a short Firestore lease (never held during Drive HTTP I/O), and forwards
   * the chunk to Google Drive's encrypted resumable session URI.
   */
  async uploadChunk({ callerUid, sessionId, startOffset, chunkBuffer, contentType = 'application/octet-stream', encryptionKey = null }) {
    if (!callerUid) {
      throw createHttpError(401, 'UNAUTHORIZED', 'Unauthorized: User identity could not be verified.');
    }
    if (!Buffer.isBuffer(chunkBuffer) || chunkBuffer.length === 0) {
      throw createHttpError(400, 'EMPTY_CHUNK', 'Chunk payload must be non-empty binary data.');
    }
    if (String(contentType || '').toLowerCase().indexOf('application/octet-stream') === -1) {
      throw createHttpError(415, 'UNSUPPORTED_CHUNK_TYPE', 'Chunks must be sent as raw application/octet-stream binary.');
    }
    const offset = Number(startOffset);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw createHttpError(400, 'INVALID_CHUNK_OFFSET', 'Invalid chunk byte offset.');
    }

    const db = this.getDb();
    const { ref, session } = await this._loadOwnedSession({ db, callerUid, sessionId });

    if (Date.now() > Number(session.expiresAtMs || 0)) {
      await ref.set({ status: 'expired', updatedAt: new Date().toISOString() }, { merge: true });
      throw createHttpError(410, 'UPLOAD_SESSION_EXPIRED', 'Upload session has expired. Please start a new upload.');
    }
    if (session.status === 'cancelled' || session.status === 'expired' || session.status === 'completed') {
      throw createHttpError(409, 'INVALID_SESSION_STATE', `Cannot upload chunk while session is '${session.status}'.`);
    }

    // Check faculty Drive connection generation BEFORE sending chunk to Google
    const driveService = await this.getDriveService();
    const integration = await driveService.getIntegration(session.teacherUid);
    if (!integration || integration.status !== 'connected') {
      throw createHttpError(424, 'DRIVE_NOT_CONNECTED', 'Faculty Google Drive is no longer connected.');
    }
    if ((Number(integration.connectionGeneration) || 0) !== (Number(session.connectionGeneration) || 0)) {
      throw createHttpError(409, 'INTEGRATION_SUPERSEDED', 'Google Drive connection changed during upload. Please restart.');
    }

    const endOffset = offset + chunkBuffer.length;
    if (endOffset > session.expectedFileSize) {
      throw createHttpError(413, 'CHUNK_EXCEEDS_FILE_SIZE', 'Chunk byte range exceeds declared total file size.');
    }
    const isFinalChunk = endOffset === session.expectedFileSize;
    if (!isValidResumableChunkSize(chunkBuffer.length, { isFinalChunk, maxChunkBytes: session.chunkSize || DEFAULT_UPLOAD_CHUNK_BYTES })) {
      throw createHttpError(
        400,
        'INVALID_CHUNK_SIZE',
        isFinalChunk
          ? `Chunk exceeds maximum allowed chunk size (${session.chunkSize || DEFAULT_UPLOAD_CHUNK_BYTES} bytes).`
          : `Non-final chunks must be multiples of ${DRIVE_RESUMABLE_CHUNK_GRANULARITY_BYTES} bytes (256 KiB).`
      );
    }

    // Acquire short transactional chunk lock (NO external HTTP call inside transaction!)
    const lockOwner = crypto.randomUUID();
    const nowMs = Date.now();
    const lockOutcome = await (async () => {
      if (typeof db.runTransaction === 'function') {
        return await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap.exists) throw createHttpError(404, 'UPLOAD_SESSION_NOT_FOUND', 'Upload session not found.');
          const cur = snap.data() || {};
          if (cur.status === 'cancelled' || cur.status === 'expired' || cur.status === 'completed') {
            throw createHttpError(409, 'INVALID_SESSION_STATE', `Cannot upload chunk while session is '${cur.status}'.`);
          }
          // Idempotent duplicate chunk handling
          if (endOffset <= (Number(cur.confirmedOffset) || 0)) {
            return { duplicate: true, confirmedOffset: Number(cur.confirmedOffset) || 0, session: cur };
          }
          if (offset !== (Number(cur.confirmedOffset) || 0)) {
            throw createHttpError(
              409,
              offset > (Number(cur.confirmedOffset) || 0) ? 'CHUNK_OUT_OF_ORDER' : 'CHUNK_OVERLAP',
              `Expected byte offset ${Number(cur.confirmedOffset) || 0}, got ${offset}.`,
              { confirmedOffset: Number(cur.confirmedOffset) || 0 }
            );
          }
          if (cur.lockOwner && Number(cur.lockUntilMs || 0) > nowMs) {
            throw createHttpError(409, 'CHUNK_UPLOAD_IN_PROGRESS', 'Another chunk upload is currently in progress for this session.');
          }
          tx.set(ref, {
            lockOwner,
            lockUntilMs: nowMs + UPLOAD_SESSION_LOCK_TTL_MS,
            status: 'uploading',
            updatedAt: new Date(nowMs).toISOString()
          }, { merge: true });
          return { duplicate: false, session: cur };
        });
      }
      // Fallback for simple mocks without runTransaction
      if (endOffset <= (Number(session.confirmedOffset) || 0)) {
        return { duplicate: true, confirmedOffset: Number(session.confirmedOffset) || 0, session };
      }
      if (offset !== (Number(session.confirmedOffset) || 0)) {
        throw createHttpError(409, 'CHUNK_OUT_OF_ORDER', `Expected byte offset ${Number(session.confirmedOffset) || 0}, got ${offset}.`);
      }
      await ref.set({ lockOwner, lockUntilMs: nowMs + UPLOAD_SESSION_LOCK_TTL_MS, status: 'uploading' }, { merge: true });
      return { duplicate: false, session };
    })();

    if (lockOutcome.duplicate) {
      return {
        ...toSafeClientSession({ ...lockOutcome.session, sessionId: session.sessionId }),
        duplicate: true
      };
    }

    const releaseLock = async (extraUpdates = null) => {
      let abortedByCancel = false;
      if (typeof db.runTransaction === 'function') {
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap.exists) return;
          const cur = snap.data() || {};
          if (cur.status === 'cancelled' || cur.status === 'cancelling') {
            abortedByCancel = true;
            if (cur.lockOwner === lockOwner) {
              tx.set(ref, { lockOwner: null, lockUntilMs: 0, updatedAt: new Date().toISOString() }, { merge: true });
            }
            return;
          }
          if (cur.lockOwner !== lockOwner) return; // Never overwrite a newer owner's state
          const patch = { lockOwner: null, lockUntilMs: 0, updatedAt: new Date().toISOString() };
          if (extraUpdates && cur.status !== 'completed') {
            Object.assign(patch, extraUpdates);
          }
          tx.set(ref, patch, { merge: true });
        });
      } else {
        const latestSnap = await ref.get();
        const latest = latestSnap.exists ? (latestSnap.data() || {}) : {};
        if (latest.status === 'cancelled' || latest.status === 'cancelling') {
          return { abortedByCancel: true };
        }
        const patch = { lockOwner: null, lockUntilMs: 0, updatedAt: new Date().toISOString(), ...(extraUpdates || {}) };
        await ref.set(patch, { merge: true });
      }
      return { abortedByCancel };
    };

    try {
      // First chunk strict magic-byte validation BEFORE forwarding anything to Google Drive!
      const effectiveKey = resolveSessionEncryptionKey(encryptionKey);
      if (offset === 0) {
        const validMagic = matchesMagicBytes(chunkBuffer, session.mimeType);
        if (!validMagic) {
          const sessionUri = decrypt(session.encryptedResumableSessionUri, effectiveKey);
          await this._cancelProviderSession({ sessionUri });
          await releaseLock({ status: 'failed_validation' });
          throw createHttpError(400, 'INVALID_FILE_CONTENT', 'Uploaded file content does not match the declared file type.');
        }
      }

      const sessionUri = decrypt(session.encryptedResumableSessionUri, effectiveKey);
      let putResult;
      try {
        putResult = await this._putProviderChunk({
          sessionUri,
          chunkBuffer,
          startOffset: offset,
          totalSize: session.expectedFileSize,
          mimeType: session.mimeType
        });
      } catch (putErr) {
        // On timeout / lost ack, probe authoritative Drive offset before failing
        if (putErr?.code === 'DRIVE_TIMEOUT' || putErr?.statusCode === 503 || putErr?.statusCode === 504) {
          try {
            const probed = await this._queryProviderStatus({ sessionUri, totalSize: session.expectedFileSize });
            if (probed.status === 'complete' && probed.file?.id) {
              putResult = probed;
            } else if (probed.status === 'incomplete' && probed.confirmedOffset >= endOffset) {
              putResult = probed;
            } else if (probed.status === 'incomplete') {
              await releaseLock({ confirmedOffset: probed.confirmedOffset, status: 'uploading' });
              putErr.confirmedOffset = probed.confirmedOffset;
              throw putErr;
            } else if (probed.status === 'expired') {
              await releaseLock({ status: 'expired' });
              throw createHttpError(410, 'UPLOAD_SESSION_EXPIRED', 'Upload session expired at storage provider.');
            } else {
              throw putErr;
            }
          } catch (probeErr) {
            if (probeErr === putErr) throw putErr;
            if (probeErr?.statusCode === 410) throw probeErr;
            await releaseLock(null);
            throw putErr;
          }
        } else if (putErr?.statusCode === 410) {
          await releaseLock({ status: 'expired' });
          throw putErr;
        } else {
          await releaseLock(null);
          throw putErr;
        }
      }

      const updates = {
        confirmedOffset: putResult.confirmedOffset,
        firstChunkValidated: offset === 0 ? true : Boolean(session.firstChunkValidated)
      };
      if (putResult.status === 'complete' && putResult.file?.id) {
        updates.status = 'uploaded_pending_validation';
        updates.driveFileId = putResult.file.id;
      } else {
        updates.status = 'uploading';
      }

      const releaseOutcome = await releaseLock(updates);
      if (releaseOutcome?.abortedByCancel) {
        // Cancellation won while this chunk was in flight! Clean up any session-exclusive orphan immediately.
        if (putResult.status === 'complete' && putResult.file?.id) {
          const cleanRes = await this._cleanupUncommittedOrphan({
            driveService,
            driveFileId: putResult.file.id,
            teacherUid: session.teacherUid,
            encryptionKey
          });
          if (!cleanRes?.cleaned) {
            // Preserve server-only orphan tracking metadata so failed cleanup is NEVER untracked!
            await ref.set({
              pendingCleanupDriveFileId: putResult.file.id,
              cleanupStatus: 'cleanup_failed',
              cleanupError: cleanRes?.mode || 'CLEANUP_FAILED',
              updatedAt: new Date().toISOString()
            }, { merge: true });
          } else {
            await ref.set({
              pendingCleanupDriveFileId: null,
              cleanupStatus: 'cleaned',
              updatedAt: new Date().toISOString()
            }, { merge: true });
          }
        }
        throw createHttpError(409, 'SESSION_CANCELLED', 'Upload session was cancelled before this chunk could be committed.', {
          outcome: 'cancelled'
        });
      }
      return toSafeClientSession({ ...session, ...updates });
    } catch (err) {
      if (!err?.statusCode) {
        await releaseLock(null);
      }
      throw err;
    }
  }

  /**
   * Finalizes a completely uploaded session: validates metadata & PDF EOF trailer,
   * re-verifies authorization & connectionGeneration, writes academic record atomically,
   * and protects uploaded submission files with `recovery_required` on Firestore failure.
   */
  async completeSession({ callerUid, sessionId, encryptionKey = null }) {
    if (!callerUid) {
      throw createHttpError(401, 'UNAUTHORIZED', 'Unauthorized: User identity could not be verified.');
    }
    const db = this.getDb();
    const { ref, session: loadedSession, userData } = await this._loadOwnedSession({ db, callerUid, sessionId });

    // Atomically claim finalization (mutually exclusive with cancelSession!)
    const finalizingOwner = crypto.randomUUID();
    const nowClaimMs = Date.now();
    let session = loadedSession;
    let alreadyCompleted = false;

    const claimFinalization = (cur) => {
      if (cur.status === 'completed' && cur.completedResource) {
        alreadyCompleted = true;
        session = { ...cur, sessionId };
        return null;
      }
      if (cur.status === 'cancelled' || cur.status === 'cancelling') {
        throw createHttpError(409, 'SESSION_CANCELLED', 'Upload session has been cancelled.', {
          outcome: 'cancelled',
          session: toSafeClientSession({ ...cur, sessionId })
        });
      }
      if (cur.status === 'expired' || (nowClaimMs > Number(cur.expiresAtMs || 0) && cur.status !== 'recovery_required')) {
        throw createHttpError(410, 'UPLOAD_SESSION_EXPIRED', 'Upload session has expired.');
      }
      if (cur.status === 'finalizing' && cur.finalizingOwner && Number(cur.finalizingUntilMs || 0) > nowClaimMs) {
        throw createHttpError(409, 'FINALIZATION_IN_PROGRESS', 'Upload finalization is already in progress.', {
          outcome: 'finalizing',
          session: toSafeClientSession({ ...cur, sessionId })
        });
      }
      session = { ...cur, sessionId, status: 'finalizing' };
      return {
        status: 'finalizing',
        finalizingOwner,
        finalizingUntilMs: nowClaimMs + UPLOAD_SESSION_LOCK_TTL_MS,
        updatedAt: new Date(nowClaimMs).toISOString()
      };
    };

    if (typeof db.runTransaction === 'function') {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) throw createHttpError(404, 'UPLOAD_SESSION_NOT_FOUND', 'Upload session not found.');
        const cur = snap.data() || {};
        const patch = claimFinalization(cur);
        if (patch) tx.set(ref, patch, { merge: true });
      });
    } else {
      const patch = claimFinalization(loadedSession);
      if (patch) await ref.set(patch, { merge: true });
    }

    if (alreadyCompleted) {
      return { ...toSafeClientSession(session), isReplay: true };
    }

    const releaseFinalizingOnError = async (nextStatus = 'uploaded_pending_validation') => {
      if (typeof db.runTransaction === 'function') {
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap.exists) return;
          const cur = snap.data() || {};
          if (cur.finalizingOwner !== finalizingOwner || cur.status === 'completed' || cur.status === 'cancelled') return;
          tx.set(ref, {
            status: nextStatus,
            finalizingOwner: null,
            finalizingUntilMs: 0,
            updatedAt: new Date().toISOString()
          }, { merge: true });
        });
      } else {
        await ref.set({ status: nextStatus, finalizingOwner: null, finalizingUntilMs: 0, updatedAt: new Date().toISOString() }, { merge: true });
      }
    };

    const driveService = await this.getDriveService();
    let driveFileId = session.driveFileId;

    // Ensure provider upload finished and byte count matches exactly
    if (!driveFileId) {
      let probed;
      try {
        const sessionUri = decrypt(session.encryptedResumableSessionUri, resolveSessionEncryptionKey(encryptionKey));
        probed = await this._queryProviderStatus({ sessionUri, totalSize: session.expectedFileSize });
      } catch (probeErr) {
        await releaseFinalizingOnError(session.driveFileId ? 'uploaded_pending_validation' : 'uploading');
        throw probeErr;
      }
      if (probed.status !== 'complete' || !probed.file?.id) {
        await releaseFinalizingOnError('uploading');
        throw createHttpError(409, 'UPLOAD_INCOMPLETE', 'Upload is incomplete. Please upload all remaining chunks before completing.', {
          confirmedOffset: probed.confirmedOffset || session.confirmedOffset || 0
        });
      }
      driveFileId = probed.file.id;
      await ref.set({
        driveFileId,
        confirmedOffset: session.expectedFileSize,
        updatedAt: new Date().toISOString()
      }, { merge: true });
    }

    // Re-verify live Drive integration and connectionGeneration
    const integration = await driveService.getIntegration(session.teacherUid);
    if (!integration || integration.status !== 'connected') {
      await releaseFinalizingOnError('uploaded_pending_validation');
      throw createHttpError(424, 'DRIVE_NOT_CONNECTED', 'Faculty Google Drive is disconnected.');
    }
    if ((Number(integration.connectionGeneration) || 0) !== (Number(session.connectionGeneration) || 0)) {
      await releaseFinalizingOnError('uploaded_pending_validation');
      throw createHttpError(409, 'INTEGRATION_SUPERSEDED', 'Faculty Google Drive connection changed during upload. Please retry.');
    }

    const accessToken = await driveService.getValidAccessToken(session.teacherUid, encryptionKey);
    const meta = await driveService.getFileMetadata(driveFileId, accessToken);
    if (!meta || meta.trashed) {
      await releaseFinalizingOnError('failed_validation');
      throw createHttpError(404, 'FILE_NOT_FOUND', 'Uploaded file could not be verified in Google Drive.');
    }
    if (meta.size !== undefined && Number(meta.size) !== Number(session.expectedFileSize)) {
      await releaseFinalizingOnError('failed_validation');
      throw createHttpError(400, 'FILE_SIZE_MISMATCH', 'Uploaded file size does not match declared file size.');
    }

    // Re-verify PDF EOF trailer via bounded 1 KB Range tail read (zero 50 MiB buffering!)
    if (session.mimeType === 'application/pdf' || session.mimeType === 'application/x-pdf') {
      const pdfTail = await this._verifyPdfTrailerIfSupported({
        driveService,
        driveFileId,
        fileSize: session.expectedFileSize,
        accessToken
      });
      if (pdfTail.checked && !pdfTail.valid) {
        await releaseFinalizingOnError('failed_validation');
        throw createHttpError(400, 'INVALID_FILE_CONTENT', 'Uploaded PDF file appears truncated or corrupted (missing %%EOF marker).');
      }
    }

    const nowIso = new Date().toISOString();
    const refsCol = db.collection('private_submission_file_refs');
    let completedResource;

    try {
      if (session.purpose === UPLOAD_PURPOSES.SUBMISSION) {
        const asgSnap = await db.collection('assignments').doc(session.assignmentId).get();
        if (!asgSnap.exists) {
          throw createHttpError(404, 'ASSIGNMENT_NOT_FOUND', 'Assignment no longer exists.');
        }
        const assignment = { ...(asgSnap.data() || {}), id: asgSnap.id };
        if (!driveService.isStudentAuthorizedForAssignment({ ...userData, uid: callerUid }, assignment)) {
          await releaseFinalizingOnError('failed_validation');
          throw createHttpError(403, 'NOT_ELIGIBLE', 'Forbidden: Student is no longer eligible for this assignment.');
        }
        if (String(assignment.status || '').toLowerCase() === 'closed') {
          await releaseFinalizingOnError('failed_validation');
          throw createHttpError(403, 'ASSIGNMENT_CLOSED', 'This assignment is closed and no longer accepts submissions.');
        }
        if (isAssignmentPastDue(assignment.dueDate)) {
          await releaseFinalizingOnError('failed_validation');
          throw createHttpError(403, 'DEADLINE_PASSED', 'Submission deadline has passed for this assignment.');
        }

        const submissionId = `${session.assignmentId}_${callerUid}`;
        const subRef = db.collection('submissions').doc(submissionId);
        const persistSub = async (tx) => {
          const existingSnap = tx ? await tx.get(subRef) : await subRef.get();
          const existing = existingSnap.exists ? existingSnap.data() : null;
          const prevVersions = Array.isArray(existing?.previousVersions) ? [...existing.previousVersions] : [];
          const histIds = new Set(Array.isArray(existing?.historicalDriveFileIds) ? existing.historicalDriveFileIds : []);
          let replacedId = null;
          let replacedVer = null;
          if (existing?.driveFileId && existing.driveFileId !== driveFileId) {
            replacedId = existing.driveFileId;
            replacedVer = Number(existing.version) || 1;
            prevVersions.push({
              driveFileId: replacedId,
              fileName: existing.fileName || 'submission.pdf',
              version: replacedVer,
              replacedAt: nowIso
            });
            histIds.add(replacedId);
          }
          const rec = {
            id: submissionId,
            assignmentId: session.assignmentId,
            assignmentTitle: assignment.title || '',
            studentUid: callerUid,
            studentName: userData.name || 'Student',
            studentEmail: userData.email || '',
            teacherUid: session.teacherUid,
            institution: session.institution,
            department: assignment.department || userData.department || '',
            year: assignment.year || userData.year || '',
            section: assignment.section || userData.section || '',
            storageProvider: 'google_drive',
            driveFileId,
            driveFolderId: session.destinationFolderId,
            fileName: session.fileName,
            originalFileName: session.originalFileName,
            fileSizeBytes: session.expectedFileSize,
            mimeType: session.mimeType,
            version: existing ? ((Number(existing.version) || 1) + 1) : 1,
            previousVersions: prevVersions.slice(-50),
            historicalDriveFileIds: [...histIds].slice(-50),
            idempotencyKey: session.idempotencyKey,
            submittedAt: nowIso,
            updatedAt: nowIso
          };
          const writeSet = (r, d, o) => (tx ? tx.set(r, d, o) : r.set(d, o));
          await writeSet(subRef, rec);
          await writeSet(refsCol.doc(driveFileId), {
            driveFileId,
            submissionId,
            assignmentId: session.assignmentId,
            teacherUid: session.teacherUid,
            institution: session.institution,
            googleAccountId: session.googleAccountId || null,
            connectionGeneration: session.connectionGeneration,
            version: rec.version,
            lifecycleStatus: 'active',
            createdAt: nowIso,
            updatedAt: nowIso
          }, { merge: true });
          if (replacedId) {
            await writeSet(refsCol.doc(replacedId), {
              driveFileId: replacedId,
              submissionId,
              assignmentId: session.assignmentId,
              teacherUid: session.teacherUid,
              institution: session.institution,
              googleAccountId: session.googleAccountId || null,
              version: replacedVer,
              lifecycleStatus: 'historical',
              updatedAt: nowIso
            }, { merge: true });
          }
          return rec;
        };

        completedResource = typeof db.runTransaction === 'function'
          ? await db.runTransaction(persistSub)
          : await persistSub(null);
      } else if (session.purpose === UPLOAD_PURPOSES.ASSIGNMENT) {
        const assignmentId = `asg_${crypto.randomBytes(12).toString('hex')}`;
        const m = session.metadata || {};
        const rec = {
          id: assignmentId,
          title: m.title || session.fileName,
          department: m.department || '',
          year: m.year || '',
          section: m.section || '',
          dueDate: m.dueDate || '',
          description: m.description || '',
          subject: m.subject || '',
          subjectCode: m.subjectCode || '',
          subjectId: session.subjectId || '',
          teacherUid: session.teacherUid,
          teacherName: m.teacherName || '',
          teacherEmail: m.teacherEmail || '',
          maxMarks: (m.maxMarks !== undefined && m.maxMarks !== null && Number.isFinite(Number(m.maxMarks)) && Number(m.maxMarks) >= 0)
            ? Number(m.maxMarks)
            : null,
          institution: session.institution,
          storageProvider: 'google_drive',
          hasFile: true,
          driveFileId,
          driveFileName: session.fileName,
          driveFolderId: session.destinationFolderId,
          fileName: session.fileName,
          originalFileName: session.originalFileName,
          fileSizeBytes: session.expectedFileSize,
          mimeType: session.mimeType,
          createdAt: nowIso,
          updatedAt: nowIso
        };
        await db.collection('assignments').doc(assignmentId).set(rec);
        completedResource = rec;
      } else if (session.purpose === UPLOAD_PURPOSES.STUDY_MATERIAL) {
        const materialId = `mat_${crypto.randomBytes(12).toString('hex')}`;
        const m = session.metadata || {};
        const rec = {
          id: materialId,
          title: m.title || session.fileName,
          subjectId: session.subjectId || '',
          department: m.department || '',
          year: m.year || '',
          section: m.section || '',
          scope: m.scope || 'section',
          category: m.category || 'Notes',
          description: m.description || '',
          isPublished: m.isPublished !== false,
          status: 'active',
          teacherUid: session.teacherUid,
          teacherName: userData.name || 'Faculty',
          teacherEmail: userData.email || '',
          institution: session.institution,
          storageProvider: 'google_drive',
          driveFileId,
          driveFolderId: session.destinationFolderId,
          fileName: session.fileName,
          originalFileName: session.originalFileName,
          fileSizeBytes: session.expectedFileSize,
          mimeType: session.mimeType,
          uploadedAt: nowIso,
          publishedAt: m.isPublished !== false ? nowIso : null,
          createdAt: nowIso,
          updatedAt: nowIso
        };
        await db.collection('study_materials').doc(materialId).set(rec);
        completedResource = rec;
      } else {
        completedResource = {
          id: driveFileId,
          name: session.fileName,
          parent: session.destinationFolderId,
          type: session.mimeType,
          size: session.expectedFileSize,
          driveFileId,
          folderId: session.destinationFolderId,
          fileName: session.fileName,
          mimeType: session.mimeType,
          fileSizeBytes: session.expectedFileSize,
          purpose: session.purpose
        };
      }
    } catch (persistErr) {
      if (persistErr?.statusCode && persistErr.statusCode < 500) {
        throw persistErr;
      }
      // ARCH-03 recovery: preserve privacy & file ID so retry NEVER duplicates upload!
      if (session.purpose === UPLOAD_PURPOSES.SUBMISSION && driveFileId) {
        try {
          await refsCol.doc(driveFileId).set({
            driveFileId,
            submissionId: `${session.assignmentId}_${callerUid}`,
            assignmentId: session.assignmentId,
            teacherUid: session.teacherUid,
            institution: session.institution,
            googleAccountId: session.googleAccountId || null,
            connectionGeneration: session.connectionGeneration,
            lifecycleStatus: 'recovery_required',
            createdAt: nowIso,
            updatedAt: nowIso
          }, { merge: true });
        } catch {
          // Non-blocking fallback
        }
      }
      const prevRecoveryAttempts = Number(session.recoveryAttempts || 0);
      const nextRecoveryAttempts = prevRecoveryAttempts + 1;
      const exhausted = nextRecoveryAttempts >= MAX_RECOVERY_ATTEMPTS;
      const nextRecoveryAt = exhausted
        ? null
        : new Date(Date.now() + computeRecoveryBackoffMs(nextRecoveryAttempts)).toISOString();
      await ref.set({
        status: 'recovery_required',
        driveFileId,
        recoveryReason: persistErr?.code || 'FINALIZATION_WRITE_FAILED',
        recoveryAttempts: nextRecoveryAttempts,
        lastRecoveryAttemptAt: nowIso,
        nextRecoveryAt,
        recoveryState: exhausted ? 'manual_review' : 'pending',
        finalizingOwner: null,
        finalizingUntilMs: 0,
        updatedAt: nowIso
      }, { merge: true });
      throw createHttpError(500, 'FINALIZATION_FAILED', 'Upload reached storage, but saving the academic record failed. Retry completion safely.', {
        retryable: true
      });
    }

    await ref.set({
      status: 'completed',
      confirmedOffset: session.expectedFileSize,
      driveFileId,
      completedResource,
      encryptedResumableSessionUri: null,
      finalizingOwner: null,
      finalizingUntilMs: 0,
      updatedAt: nowIso
    }, { merge: true });

    driveSyncCache.invalidateTeacher(session.teacherUid);

    return toSafeClientSession({
      ...session,
      status: 'completed',
      confirmedOffset: session.expectedFileSize,
      driveFileId,
      completedResource
    });
  }

  /**
   * Atomically cancels an uncommitted upload session (mutually exclusive with completeSession).
   * - If completion already committed: throws 409 ALREADY_COMPLETED with completedResource.
   * - If finalization holds the commit lock: throws 409 FINALIZATION_IN_PROGRESS.
   * - If cancellation wins: atomically marks `cancelled`, cancels provider session, AND
   *   cleans up any session-exclusive uncommitted orphan Drive file.
   * Never deletes pre-existing files or completed academic records.
   */
  async cancelSession({ callerUid, sessionId, encryptionKey = null }) {
    if (!callerUid) {
      throw createHttpError(401, 'UNAUTHORIZED', 'Unauthorized: User identity could not be verified.');
    }
    const db = this.getDb();
    const { ref, session: loadedSession } = await this._loadOwnedSession({ db, callerUid, sessionId });

    let savedEncryptedUri = null;
    let orphanDriveFileId = null;
    let alreadyCancelled = false;
    let cancelledState = null;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const applyCancel = (cur) => {
      if (cur.status === 'completed' && cur.completedResource) {
        throw createHttpError(409, 'ALREADY_COMPLETED', 'Upload already completed before cancellation reached the server.', {
          outcome: 'already_completed',
          session: toSafeClientSession({ ...cur, sessionId })
        });
      }
      if (cur.status === 'finalizing' && cur.finalizingOwner && Number(cur.finalizingUntilMs || 0) > nowMs) {
        throw createHttpError(409, 'FINALIZATION_IN_PROGRESS', 'Upload is currently finalizing. Checking final upload status.', {
          outcome: 'finalizing',
          session: toSafeClientSession({ ...cur, sessionId })
        });
      }
      if (cur.status === 'cancelled') {
        alreadyCancelled = true;
        cancelledState = { ...cur, sessionId };
        return null;
      }
      // Preserve recovery_required submission files per ARCH-03; never auto-purge them here!
      if (cur.status === 'recovery_required') {
        throw createHttpError(409, 'FINALIZATION_IN_PROGRESS', 'Upload reached storage and requires recovery check before cancelling.', {
          outcome: 'recovery_required',
          session: toSafeClientSession({ ...cur, sessionId })
        });
      }

      savedEncryptedUri = cur.encryptedResumableSessionUri || null;
      orphanDriveFileId = !cur.completedResource ? (cur.driveFileId || null) : null;
      const needsCleanup = Boolean(savedEncryptedUri || orphanDriveFileId);
      cancelledState = {
        ...cur,
        sessionId,
        status: 'cancelled',
        driveFileId: null,
        lockOwner: null,
        lockUntilMs: 0,
        finalizingOwner: null,
        finalizingUntilMs: 0,
        encryptedResumableSessionUri: null,
        // Retain server-only recovery references UNTIL provider/orphan cleanup confirms success!
        pendingCleanupDriveFileId: orphanDriveFileId || cur.pendingCleanupDriveFileId || null,
        pendingCleanupEncryptedUri: savedEncryptedUri || cur.pendingCleanupEncryptedUri || null,
        cleanupStatus: needsCleanup ? 'pending' : 'none',
        cleanupAttempts: Number(cur.cleanupAttempts || 0) + (needsCleanup ? 1 : 0),
        updatedAt: nowIso
      };
      return {
        status: 'cancelled',
        driveFileId: null,
        lockOwner: null,
        lockUntilMs: 0,
        finalizingOwner: null,
        finalizingUntilMs: 0,
        encryptedResumableSessionUri: null,
        pendingCleanupDriveFileId: orphanDriveFileId || cur.pendingCleanupDriveFileId || null,
        pendingCleanupEncryptedUri: savedEncryptedUri || cur.pendingCleanupEncryptedUri || null,
        cleanupStatus: needsCleanup ? 'pending' : 'none',
        cleanupAttempts: Number(cur.cleanupAttempts || 0) + (needsCleanup ? 1 : 0),
        updatedAt: nowIso
      };
    };

    if (typeof db.runTransaction === 'function') {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) throw createHttpError(404, 'UPLOAD_SESSION_NOT_FOUND', 'Upload session not found.');
        const patch = applyCancel(snap.data() || {});
        if (patch) tx.set(ref, patch, { merge: true });
      });
    } else {
      const patch = applyCancel(loadedSession);
      if (patch) await ref.set(patch, { merge: true });
    }

    if (alreadyCancelled) {
      return { ...toSafeClientSession(cancelledState), outcome: 'cancelled', providerCancelled: false, orphanCleaned: false, alreadyCancelled: true };
    }

    // Outside transaction: cancel provider resumable session & clean up any uncommitted orphan
    let providerCancelled = false;
    let orphanFromProvider = null;
    if (savedEncryptedUri) {
      try {
        const sessionUri = decrypt(savedEncryptedUri, resolveSessionEncryptionKey(encryptionKey));
        const out = await this._cancelProviderSession({ sessionUri });
        providerCancelled = Boolean(out?.cancelled);
        if (out?.createdOrphanId) orphanFromProvider = out.createdOrphanId;
      } catch {
        providerCancelled = false;
      }
    }

    const driveService = await this.getDriveService();
    const targetOrphanId = orphanDriveFileId || orphanFromProvider;
    let orphanCleaned = false;
    if (targetOrphanId && !cancelledState.completedResource) {
      const cleanRes = await this._cleanupUncommittedOrphan({
        driveService,
        driveFileId: targetOrphanId,
        teacherUid: cancelledState.teacherUid,
        encryptionKey
      });
      orphanCleaned = Boolean(cleanRes?.cleaned);
    }

    // Update server-only cleanup tracking: clear pending refs ONLY when confirmed cleaned!
    const uriStillPending = Boolean(savedEncryptedUri && !providerCancelled);
    const orphanStillPending = Boolean(targetOrphanId && !orphanCleaned);
    const cleanupAttempts = Number(cancelledState.cleanupAttempts || 0);
    const cleanupExhausted = (uriStillPending || orphanStillPending) && cleanupAttempts >= MAX_RECOVERY_ATTEMPTS;
    const finalCleanupStatus = (uriStillPending || orphanStillPending)
      ? (cleanupExhausted ? 'manual_review' : 'cleanup_failed')
      : (savedEncryptedUri || targetOrphanId ? 'cleaned' : 'none');
    const cleanupNowIso = new Date().toISOString();

    await ref.set({
      pendingCleanupDriveFileId: orphanStillPending ? targetOrphanId : null,
      pendingCleanupEncryptedUri: uriStillPending ? savedEncryptedUri : null,
      cleanupStatus: finalCleanupStatus,
      cleanupState: finalCleanupStatus,
      cleanupLastAttemptAt: cleanupNowIso,
      cleanupNextRetryAt: (uriStillPending || orphanStillPending) && !cleanupExhausted
        ? new Date(Date.now() + computeRecoveryBackoffMs(cleanupAttempts)).toISOString()
        : null,
      cleanupError: (uriStillPending || orphanStillPending) ? 'PROVIDER_CLEANUP_INCOMPLETE' : null,
      updatedAt: cleanupNowIso
    }, { merge: true });

    if (orphanCleaned && cancelledState?.teacherUid) {
      driveSyncCache.invalidateTeacher(cancelledState.teacherUid);
    }

    return {
      ...toSafeClientSession(cancelledState),
      outcome: 'cancelled',
      providerCancelled,
      orphanCleaned,
      cleanupStatus: finalCleanupStatus
    };
  }

  /**
   * Bounded, idempotent recovery for a `recovery_required` session (ARCH-03).
   * Reuses the existing `driveFileId` (never re-uploads), honors connectionGeneration
   * & googleAccountId, prevents concurrent workers via finalization lease, and moves
   * permanently failing sessions to `manual_review` while retaining full evidence.
   */
  async recoverUploadSession({ sessionId, callerUid = null, allowSystem = false, encryptionKey = null } = {}) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw createHttpError(400, 'INVALID_SESSION_ID', 'sessionId is required.');
    }
    const db = this.getDb();
    const ref = db.collection(SESSIONS_COLLECTION).doc(sessionId.trim());
    const snap = await ref.get();
    if (!snap.exists) {
      throw createHttpError(404, 'UPLOAD_SESSION_NOT_FOUND', 'Upload session not found.');
    }
    const session = { ...(snap.data() || {}), sessionId: snap.id };
    if (!allowSystem && (!callerUid || session.initiatorUid !== callerUid)) {
      throw createHttpError(403, 'FORBIDDEN_SESSION', 'Forbidden: You do not own this upload session.');
    }
    if (session.status === 'completed' && session.completedResource) {
      return { recovered: false, alreadyCompleted: true, session: toSafeClientSession(session) };
    }
    if (session.status !== 'recovery_required') {
      return { recovered: false, skippedStatus: session.status, session: toSafeClientSession(session) };
    }
    if (session.recoveryState === 'manual_review' || Number(session.recoveryAttempts || 0) >= MAX_RECOVERY_ATTEMPTS) {
      return { recovered: false, manualReviewRequired: true, session: toSafeClientSession(session) };
    }

    // Verify account identity & connectionGeneration match before touching storage
    if (session.teacherUid) {
      try {
        const intSnap = await db.collection('faculty_storage_integrations').doc(session.teacherUid).get();
        if (intSnap && intSnap.exists) {
          const intData = intSnap.data() || {};
          if (intData.status !== 'connected') {
            return { recovered: false, deferredReason: 'disconnected', session: toSafeClientSession(session) };
          }
          if (session.googleAccountId && intData.googleAccountId && intData.googleAccountId !== session.googleAccountId) {
            return { recovered: false, deferredReason: 'account_mismatch', session: toSafeClientSession(session) };
          }
          if (session.connectionGeneration !== undefined && session.connectionGeneration !== null) {
            const curGen = Number(intData.connectionGeneration) || 0;
            if (curGen !== Number(session.connectionGeneration)) {
              return { recovered: false, deferredReason: 'generation_mismatch', session: toSafeClientSession(session) };
            }
          }
        }
      } catch {
        return { recovered: false, deferredReason: 'integration_check_failed', session: toSafeClientSession(session) };
      }
    }

    const effectiveCaller = session.initiatorUid || callerUid;
    const completed = await this.completeSession({
      callerUid: effectiveCaller,
      sessionId: session.sessionId,
      encryptionKey
    });
    driveSyncCache.invalidateTeacher(session.teacherUid);
    return { recovered: true, session: completed };
  }

  /**
   * Retries durable `cleanup_failed` / `pending` provider cleanup records on cancelled
   * sessions ONLY after passing all 12 fail-closed guards in `evaluateOrphanCleanupSafety()`.
   */
  async retryPendingCleanupBatch({ db: injectedDb = null, driveService: injectedDriveService = null, maxItems = 15, nowMs = Date.now(), encryptionKey = null } = {}) {
    const db = injectedDb || this.getDb();
    const driveService = injectedDriveService || await this.getDriveService();
    const limit = Math.max(1, Math.min(Number(maxItems) || 15, 50));
    const snap = await db.collection(SESSIONS_COLLECTION)
      .where('cleanupStatus', '==', 'cleanup_failed')
      .get();

    const summary = { scanned: 0, cleaned: 0, skippedSafety: 0, skippedBackoff: 0, manualReview: 0, failed: 0 };
    const docs = snap?.docs || [];
    for (const d of docs) {
      if (summary.cleaned + summary.failed + summary.manualReview >= limit) break;
      summary.scanned++;
      const cur = { ...(typeof d.data === 'function' ? d.data() : d), sessionId: d.id };
      const attempts = Number(cur.cleanupAttempts || 0);
      if (attempts >= MAX_RECOVERY_ATTEMPTS) {
        await db.collection(SESSIONS_COLLECTION).doc(cur.sessionId).set({
          cleanupStatus: 'manual_review',
          cleanupState: 'manual_review',
          updatedAt: new Date(nowMs).toISOString()
        }, { merge: true });
        summary.manualReview++;
        continue;
      }
      const nextRetryMs = cur.cleanupNextRetryAt ? new Date(cur.cleanupNextRetryAt).getTime() : 0;
      if (nextRetryMs > 0 && nowMs < nextRetryMs) {
        summary.skippedBackoff++;
        continue;
      }

      // Check Google account match + 12-guard fail-closed safety before cleaning any Drive file
      let currentGoogleAccountId = null;
      if (cur.teacherUid) {
        try {
          const intSnap = await db.collection('faculty_storage_integrations').doc(cur.teacherUid).get();
          if (intSnap && intSnap.exists) {
            const intData = intSnap.data() || {};
            if (intData.status !== 'connected') {
              summary.skippedSafety++;
              continue;
            }
            currentGoogleAccountId = intData.googleAccountId || null;
          }
        } catch {
          summary.skippedSafety++;
          continue;
        }
      }

      let orphanStillPending = Boolean(cur.pendingCleanupDriveFileId);
      if (cur.pendingCleanupDriveFileId) {
        const safety = await evaluateOrphanCleanupSafety(db, {
          driveFileId: cur.pendingCleanupDriveFileId,
          session: cur,
          currentGoogleAccountId
        });
        if (!safety.safeToClean) {
          summary.skippedSafety++;
          continue;
        }
        const cleanRes = await this._cleanupUncommittedOrphan({
          driveService,
          driveFileId: cur.pendingCleanupDriveFileId,
          teacherUid: cur.teacherUid,
          encryptionKey
        });
        orphanStillPending = !cleanRes?.cleaned;
      }

      let uriStillPending = Boolean(cur.pendingCleanupEncryptedUri);
      if (cur.pendingCleanupEncryptedUri) {
        try {
          const sessionUri = decrypt(cur.pendingCleanupEncryptedUri, resolveSessionEncryptionKey(encryptionKey));
          const out = await this._cancelProviderSession({ sessionUri });
          uriStillPending = !out?.cancelled;
        } catch {
          uriStillPending = true;
        }
      }

      const nextAttempts = attempts + 1;
      const exhausted = (orphanStillPending || uriStillPending) && nextAttempts >= MAX_RECOVERY_ATTEMPTS;
      const newStatus = (orphanStillPending || uriStillPending)
        ? (exhausted ? 'manual_review' : 'cleanup_failed')
        : 'cleaned';
      const nowIso = new Date(nowMs).toISOString();

      await db.collection(SESSIONS_COLLECTION).doc(cur.sessionId).set({
        pendingCleanupDriveFileId: orphanStillPending ? cur.pendingCleanupDriveFileId : null,
        pendingCleanupEncryptedUri: uriStillPending ? cur.pendingCleanupEncryptedUri : null,
        cleanupStatus: newStatus,
        cleanupState: newStatus,
        cleanupAttempts: nextAttempts,
        cleanupLastAttemptAt: nowIso,
        cleanupNextRetryAt: (orphanStillPending || uriStillPending) && !exhausted
          ? new Date(nowMs + computeRecoveryBackoffMs(nextAttempts)).toISOString()
          : null,
        updatedAt: nowIso
      }, { merge: true });

      if (newStatus === 'cleaned') {
        summary.cleaned++;
        if (cur.teacherUid) driveSyncCache.invalidateTeacher(cur.teacherUid);
      } else if (newStatus === 'manual_review') {
        summary.manualReview++;
      } else {
        summary.failed++;
      }
    }
    return summary;
  }
}

export const driveUploadSessionService = new DriveUploadSessionService();
export default driveUploadSessionService;
