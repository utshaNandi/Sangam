/**
 * Phase 11D — Independent Google Drive File Copy Import Service (Option B).
 *
 * SECURITY & ARCHITECTURE:
 * - Preserves the existing `https://www.googleapis.com/auth/drive.file` OAuth scope.
 * - Creates an independent copy inside the faculty's authorized Sangam coursework folder
 *   using Google Drive API v3 `files.copy` (zero PDF bytes routed through Vercel).
 * - Never modifies, moves, or deletes the original personal Drive file.
 * - Never stores shortcuts or permanent references to personal files as academic IDs.
 * - Never auto-publishes imported files; copies stay private drafts until explicitly published.
 * - Strictly blocks private student submissions, historical submission files, shortcuts,
 *   restricted files (`canCopy: false`), trashed files, non-PDFs, empty files, and >50 MiB files.
 * - Offline demo mode uses isolated Mock Drive `personalFiles` fixtures; production NEVER
 *   falls back to mock selection or fixtures.
 */

import crypto from 'node:crypto';
import { getAdminFirestore, isVerifiedDemoMode } from '../config/firebaseAdmin.js';
import { MAX_UPLOAD_SIZE_BYTES } from '../config/uploadLimits.js';
import { driveFetch, readResponseWithTimeout, TIMEOUT_CATEGORIES } from '../utils/driveFetch.js';
import { isAccountActive } from '../utils/accountAuthz.js';
import { normalizeInstitution } from '../utils/academicMatchers.js';
import { driveSyncCache } from './driveSyncCache.js';
import {
  FILE_CATEGORIES,
  FOLDER_CATEGORIES,
  classifyFile,
  classifyFolder
} from './drivePermissionService.js';
import { getPrivateSubmissionFolderIdsForTeacher } from './privateSubmissionService.js';
import { getDemoDriveAdapter, isDemoDriveActive } from './googleDriveService.js';

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const IMPORT_MAX_BYTES = MAX_UPLOAD_SIZE_BYTES; // 52,428,800 bytes (exact 50 MiB)
const GOOGLE_SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const PDF_MIME = 'application/pdf';
const PDF_MAGIC = '%PDF-';
const IMPORT_LOCK_TTL_MS = 60_000;

function makeError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function sanitizeClientErrorMessage(err, fallback = 'File cannot be imported.') {
  const msg = String(err?.message || '').trim();
  if (!msg) return fallback;
  if (err instanceof SyntaxError || /%PDF-|Unexpected token|Bearer\s+[A-Za-z0-9._-]+/i.test(msg)) {
    return fallback;
  }
  return msg;
}

async function readJsonSafely(res, timeoutMs, errorCode, errorMessage) {
  try {
    return await readResponseWithTimeout(res, 'json', timeoutMs);
  } catch (err) {
    if (err?.code === 'DRIVE_TIMEOUT' || err?.statusCode === 504) {
      throw err;
    }
    throw makeError(502, errorCode, errorMessage);
  }
}

function isSafeDriveId(raw) {
  const v = String(raw || '').trim();
  if (!v || v.length > 200) return false;
  if (v.includes('..') || v.includes('/') || v.includes('\\') || v.includes('\0')) return false;
  return /^[a-zA-Z0-9._-]+$/.test(v);
}

function hasPdfExtension(fileName) {
  return /\.pdf$/i.test(String(fileName || '').trim());
}

/**
 * Computes a deterministic conflict-safe filename inside the destination folder
 * without ever overwriting existing academic files.
 */
export function resolveUniqueImportName(desiredName, existingNames, conflictStrategy = 'suffix') {
  const clean = String(desiredName || 'Imported Document.pdf').trim() || 'Imported Document.pdf';
  const normalizedExisting = new Set(
    Array.from(existingNames || []).map((n) => String(n || '').trim().toLowerCase())
  );
  if (!normalizedExisting.has(clean.toLowerCase())) {
    return { name: clean, renamedDueToConflict: false };
  }
  if (conflictStrategy === 'error') {
    throw makeError(409, 'NAME_CONFLICT', `A file named "${clean}" already exists in this folder.`);
  }
  const dot = clean.lastIndexOf('.');
  const base = dot > 0 ? clean.slice(0, dot) : clean;
  const ext = dot > 0 ? clean.slice(dot) : '.pdf';
  for (let i = 1; i <= 999; i++) {
    const candidate = `${base} (Copy ${i})${ext}`;
    if (!normalizedExisting.has(candidate.toLowerCase())) {
      return { name: candidate, renamedDueToConflict: true };
    }
  }
  return { name: `${base} (${Date.now()})${ext}`, renamedDueToConflict: true };
}

function computeJobId({ callerUid, operationId, sourceFileId, destinationFolderId }) {
  return `imp_${crypto
    .createHash('sha256')
    .update(`${callerUid}|${operationId}|${sourceFileId}|${destinationFolderId || 'ROOT'}`)
    .digest('hex')
    .slice(0, 32)}`;
}

export class DriveImportService {
  constructor({ db = null, driveService = null, demoModeOverride = null } = {}) {
    this._customDb = db;
    this._customDriveService = driveService;
    this._demoModeOverride = demoModeOverride;
  }

  getDb() {
    return this._customDb || getAdminFirestore();
  }

  getDriveService() {
    if (this._customDriveService) return this._customDriveService;
    // Lazy import to avoid circular dependency with googleDriveService
    if (!this._defaultDriveServicePromise) {
      this._defaultDriveServicePromise = import('./googleDriveService.js').then((m) => m.googleDriveService);
    }
    return this._defaultDriveServicePromise;
  }

  async resolveDriveService() {
    const svc = this.getDriveService();
    return svc instanceof Promise ? await svc : svc;
  }

  isDemoMode() {
    if (typeof this._demoModeOverride === 'boolean') return this._demoModeOverride;
    return isDemoDriveActive() && isVerifiedDemoMode(process.env);
  }

  async requireAuthorizedFaculty(callerUid) {
    if (!callerUid || typeof callerUid !== 'string' || !callerUid.trim()) {
      throw makeError(401, 'UNAUTHORIZED', 'Authentication is required.');
    }
    const db = this.getDb();
    const userSnap = await db.collection('users').doc(callerUid).get();
    if (!userSnap.exists) {
      throw makeError(403, 'PROFILE_NOT_FOUND', 'User profile not found.');
    }
    const profile = userSnap.data() || {};
    if (!isAccountActive(profile)) {
      throw makeError(403, 'ACCOUNT_INACTIVE', 'Your account is not active.');
    }
    const role = String(profile.role || '').trim().toLowerCase();
    if (role !== 'faculty' && role !== 'teacher' && role !== 'director') {
      throw makeError(403, 'FORBIDDEN_ROLE', 'Only authorized faculty members can import Drive files.');
    }
    const institution = normalizeInstitution(profile.institution);
    if (!institution) {
      throw makeError(403, 'MISSING_INSTITUTION', 'A valid institution is required.');
    }
    return { uid: callerUid, role, institution, email: String(profile.email || '').trim().toLowerCase() };
  }

  async requireConnectedDrive(callerUid, { expectedGoogleAccountId = null, expectedConnectionGeneration = null } = {}) {
    const driveService = await this.resolveDriveService();
    const integration = await driveService.getIntegration(callerUid);
    if (!integration || integration.status !== 'connected') {
      throw makeError(409, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected. Connect your account in Settings first.');
    }
    const googleAccountId = String(integration.googleAccountId || '').trim() || null;
    const connectionGeneration = Number(integration.connectionGeneration) || 0;
    if (expectedGoogleAccountId && googleAccountId && expectedGoogleAccountId !== googleAccountId) {
      throw makeError(409, 'GOOGLE_ACCOUNT_MISMATCH', 'The selected Google account does not match your connected faculty Drive account.');
    }
    if (
      expectedConnectionGeneration !== null &&
      expectedConnectionGeneration !== undefined &&
      Number.isFinite(Number(expectedConnectionGeneration)) &&
      Number(expectedConnectionGeneration) !== connectionGeneration
    ) {
      throw makeError(409, 'CONNECTION_STALE', 'Your Google Drive connection changed during this import. Please retry.');
    }
    const accessToken = await driveService.getValidAccessToken(callerUid);
    const rootFolder = await driveService.getOrCreateCourseworkFolder(callerUid);
    if (!rootFolder?.id) {
      throw makeError(500, 'ROOT_FOLDER_UNAVAILABLE', 'Could not resolve Sangam coursework root folder.');
    }
    return { driveService, integration, googleAccountId, connectionGeneration, accessToken, rootFolder };
  }

  /**
   * Returns public, non-secret Google Picker configuration.
   * Production NEVER falls back to mock Picker if env vars are absent.
   */
  async getPickerConfig({ callerUid }) {
    const user = await this.requireAuthorizedFaculty(callerUid);
    const driveService = await this.resolveDriveService();
    let integration;
    try {
      integration = await driveService.getIntegration(callerUid);
    } catch {
      integration = null;
    }
    const isConnected = integration?.status === 'connected';
    const base = {
      scope: DRIVE_FILE_SCOPE,
      maxFileSizeBytes: IMPORT_MAX_BYTES,
      allowedMimeTypes: [PDF_MIME],
      driveConnected: Boolean(isConnected),
      expectedAccountEmail: integration?.accountEmail || user.email || null,
      googleAccountId: integration?.googleAccountId || null,
      connectionGeneration: Number(integration?.connectionGeneration) || 0
    };

    if (this.isDemoMode()) {
      return {
        ...base,
        mode: 'mock_demo',
        configured: true,
        isMockDemo: true,
        simulatedNotice: 'Simulated Google Drive Picker (Offline Demo Mode)'
      };
    }

    const apiKey = String(process.env.GOOGLE_PICKER_API_KEY || '').trim();
    const clientId = String(process.env.GOOGLE_OAUTH_CLIENT_ID || process.env.GOOGLE_CLIENT_ID || '').trim();
    const appId = String(process.env.GOOGLE_PICKER_APP_ID || '').trim();
    const configured = Boolean(apiKey && clientId && appId && /^\d+$/.test(appId));

    if (!configured) {
      return {
        ...base,
        mode: 'google_picker',
        configured: false,
        isMockDemo: false,
        code: 'GOOGLE_PICKER_NOT_CONFIGURED',
        message: 'Google Picker is not configured in this environment. Set GOOGLE_PICKER_API_KEY, GOOGLE_OAUTH_CLIENT_ID, and numeric GOOGLE_PICKER_APP_ID.'
      };
    }

    return {
      ...base,
      mode: 'google_picker',
      configured: true,
      isMockDemo: false,
      apiKey,
      clientId,
      appId
    };
  }

  /**
   * Lists synthetic Personal Drive fixtures strictly in verified offline demo mode.
   */
  async listMockPersonalFiles({ callerUid }) {
    if (!this.isDemoMode()) {
      throw makeError(403, 'MOCK_PICKER_DISABLED', 'Simulated Google Picker is strictly disabled outside offline demo mode.');
    }
    await this.requireAuthorizedFaculty(callerUid);
    const adapter = getDemoDriveAdapter();
    const files = adapter.ensurePersonalDriveFixtures(callerUid);
    return {
      isMockDemo: true,
      files
    };
  }

  async _fetchSourceMetadata({ sourceFileId, accessToken }) {
    if (this.isDemoMode()) {
      const adapter = getDemoDriveAdapter();
      const meta = adapter.getImportSourceMetadata(sourceFileId);
      if (!meta) return null;
      return {
        id: meta.id,
        name: meta.name,
        mimeType: meta.mimeType,
        size: Number(meta.size || 0),
        trashed: Boolean(meta.trashed),
        parents: meta.parents || [],
        capabilities: meta.capabilities || { canCopy: true },
        shortcutDetails: null,
        teacherUid: meta.teacherUid || null,
        isPersonalFixture: Boolean(meta.isPersonalFixture)
      };
    }

    const driveService = await this.resolveDriveService();
    if (driveService.customDriveApi && typeof driveService.customDriveApi.getImportSourceMetadata === 'function') {
      return await driveService.customDriveApi.getImportSourceMetadata(sourceFileId, accessToken);
    }

    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(sourceFileId)}?fields=id,name,mimeType,size,trashed,capabilities(canCopy),shortcutDetails,parents,appProperties&supportsAllDrives=true`;
    const res = await driveFetch(
      url,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` }
      },
      {
        timeoutMs: TIMEOUT_CATEGORIES.METADATA,
        retries: 1
      }
    );
    if (res.status === 404) return null;
    if (!res.ok) {
      throw makeError(res.status === 403 ? 403 : 502, 'SOURCE_METADATA_FAILED', 'Could not verify source file metadata from Google Drive.');
    }
    const raw = await readJsonSafely(
      res,
      TIMEOUT_CATEGORIES.METADATA,
      'INVALID_DRIVE_RESPONSE',
      'Invalid metadata response received from Google Drive.'
    );
    return {
      id: raw.id,
      name: raw.name,
      mimeType: raw.mimeType,
      size: Number(raw.size || 0),
      trashed: Boolean(raw.trashed),
      parents: Array.isArray(raw.parents) ? raw.parents : [],
      capabilities: raw.capabilities || { canCopy: true },
      shortcutDetails: raw.shortcutDetails || null,
      appProperties: raw.appProperties || {}
    };
  }

  async _readSourcePrefixBytes({ sourceFileId, accessToken }) {
    if (this.isDemoMode()) {
      return getDemoDriveAdapter().readFilePrefixBytes(sourceFileId, 16);
    }
    const driveService = await this.resolveDriveService();
    if (driveService.customDriveApi && typeof driveService.customDriveApi.readFilePrefixBytes === 'function') {
      return await driveService.customDriveApi.readFilePrefixBytes(sourceFileId, accessToken, 16);
    }
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(sourceFileId)}?alt=media&supportsAllDrives=true`;
    const res = await driveFetch(
      url,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Range: 'bytes=0-15'
        }
      },
      {
        timeoutMs: TIMEOUT_CATEGORIES.DOWNLOAD,
        retries: 1
      }
    );
    if (!res.ok && res.status !== 206) {
      throw makeError(502, 'SOURCE_READ_FAILED', 'Could not verify PDF signature from Google Drive.');
    }
    const ab = await readResponseWithTimeout(res, 'arrayBuffer', TIMEOUT_CATEGORIES.DOWNLOAD);
    return Buffer.from(ab).subarray(0, 16);
  }

  async _assertSourceNotProtectedAcademicFile({ callerUid, sourceFileId, meta, rootFolderId, accessToken, driveService }) {
    const db = this.getDb();
    // 1. Authoritative classification covering private_submission_file_refs,
    //    submissions.driveFileId, submissions.historicalDriveFileIds, assignments, and study_materials.
    //    Fails closed (503 PRIVACY_CLASSIFICATION_UNAVAILABLE) on lookup errors.
    const fileCategory = await classifyFile({ db, driveFileId: sourceFileId });
    if (fileCategory === FILE_CATEGORIES.PRIVATE_SUBMISSION) {
      throw makeError(403, 'PRIVATE_SUBMISSION_FORBIDDEN', 'Private student submission files cannot be imported.');
    }
    // 2. Check appProperties marker
    if (meta?.appProperties?.sangamRole === 'private_submission') {
      throw makeError(403, 'PRIVATE_SUBMISSION_FORBIDDEN', 'Private student submission files cannot be imported.');
    }
    // 3. Check if source is or lives inside a known PRIVATE_SUBMISSION folder
    //    (authoritative ownerTeacherUid schema via privateSubmissionService + legacy teacherUid fallback).
    const privIds = await getPrivateSubmissionFolderIdsForTeacher(db, callerUid);
    try {
      const legacyPrivSnap = await db.collection('drive_folders')
        .where('teacherUid', '==', callerUid)
        .where('folderCategory', '==', FOLDER_CATEGORIES.PRIVATE_SUBMISSION)
        .get();
      for (const d of (legacyPrivSnap?.docs || [])) {
        const data = typeof d.data === 'function' ? d.data() : d;
        if (data?.driveFolderId) privIds.add(String(data.driveFolderId));
        else if (d.id) privIds.add(String(d.id));
      }
    } catch {
      throw makeError(503, 'PRIVACY_CLASSIFICATION_UNAVAILABLE', 'Unable to verify private submission folders. Operation blocked safely.');
    }
    if (privIds.has(sourceFileId) || (Array.isArray(meta?.parents) && meta.parents.some((p) => privIds.has(p)))) {
      throw makeError(403, 'PRIVATE_SUBMISSION_FORBIDDEN', 'Private student submission files cannot be imported.');
    }
    // 4. Check cross-account ownership in demo fixture metadata
    if (meta?.teacherUid && meta.teacherUid !== callerUid) {
      throw makeError(403, 'CROSS_ACCOUNT_FORBIDDEN', 'Source file belongs to another account.');
    }
    // 5. Block importing an existing assignment owned by someone else
    if (fileCategory === FILE_CATEGORIES.ASSIGNMENT_FILE) {
      const asgSnap = await db.collection('assignments').where('driveFileId', '==', sourceFileId).get();
      if (!asgSnap.empty) {
        const foreign = asgSnap.docs.some((d) => d.data()?.teacherUid !== callerUid);
        if (foreign) {
          throw makeError(403, 'RESTRICTED_ACADEMIC_FILE', 'This academic file cannot be imported across accounts.');
        }
      }
    }
    // 6. If the file lives inside Sangam's own private submission subtree (live Drive check).
    //    Fail closed on uncertainty instead of silently treating errors as non-private.
    if (rootFolderId && driveService && typeof driveService.isEntryInFolderSubtree === 'function' && !meta?.isPersonalFixture) {
      for (const privId of privIds) {
        let insidePriv = false;
        try {
          insidePriv = await driveService.isEntryInFolderSubtree(sourceFileId, privId, accessToken);
        } catch {
          throw makeError(503, 'PRIVACY_CLASSIFICATION_UNAVAILABLE', 'Unable to verify whether source file belongs to a protected submission folder.');
        }
        if (insidePriv) {
          throw makeError(403, 'PRIVATE_SUBMISSION_FORBIDDEN', 'Private student submission files cannot be imported.');
        }
      }
    }
  }

  async _validateDestinationFolder({ callerUid, destinationFolderId, rootFolderId, accessToken, driveService }) {
    if (!destinationFolderId || destinationFolderId === rootFolderId) {
      return { id: rootFolderId, isRoot: true };
    }
    if (!isSafeDriveId(destinationFolderId)) {
      throw makeError(400, 'INVALID_DESTINATION', 'Destination folder ID is invalid.');
    }
    const db = this.getDb();
    // Authoritative classification checks ownerTeacherUid (throws 403 CROSS_FACULTY_ACCESS_DENIED)
    // and fails closed (503 CLASSIFICATION_UNAVAILABLE) on Firestore errors.
    const destCategory = await classifyFolder({
      db,
      teacherUid: callerUid,
      rootFolderId,
      folderId: destinationFolderId
    });
    if (destCategory === FOLDER_CATEGORIES.PRIVATE_SUBMISSION) {
      throw makeError(403, 'PRIVATE_DESTINATION_FORBIDDEN', 'Files cannot be imported directly into private submission folders.');
    }
    if (destCategory === FOLDER_CATEGORIES.SYSTEM_ASSIGNMENT) {
      throw makeError(403, 'PROTECTED_ASSIGNMENT_FOLDER', 'Imported study material drafts cannot be placed inside the managed Assignment folder.');
    }
    // Imports initiated at a subject folder root route automatically into its managed `Study Materials` subfolder.
    // Explicit custom folders (USER_CREATED), explicit Study Materials folders, and root remain preserved.
    let effectiveDestId = destinationFolderId;
    if (destCategory === FOLDER_CATEGORIES.SYSTEM_SUBJECT) {
      const subSnap = await db.collection('faculty_subject_folders')
        .where('teacherUid', '==', callerUid)
        .where('driveFolderId', '==', destinationFolderId)
        .get();
      let subjectId = !subSnap?.empty ? (subSnap.docs[0]?.data?.()?.subjectId || null) : null;
      let ownedLegacySubjectDoc = false;
      if (!subjectId) {
        const regDoc = await db.collection('drive_folders').doc(destinationFolderId).get();
        if (regDoc?.exists) {
          const rData = regDoc.data() || {};
          if (rData.subjectId) {
            subjectId = String(rData.subjectId).trim();
          } else if (
            (rData.ownerTeacherUid === callerUid || (!rData.ownerTeacherUid && rData.teacherUid === callerUid)) &&
            rData.folderCategory === FOLDER_CATEGORIES.SYSTEM_SUBJECT
          ) {
            ownedLegacySubjectDoc = true;
          }
        }
      }
      if (subjectId) {
        const { subjectService } = await import('./subjectService.js');
        const smRes = await subjectService.getOrCreateStudyMaterialsFolder({
          teacherUid: callerUid,
          subjectId
        });
        if (smRes?.status === 'deferred') {
          throw makeError(424, 'DRIVE_NOT_CONNECTED', 'Google Drive is not connected.');
        }
        const smFolderId = smRes?.driveFolderId || smRes?.folderId || smRes?.id || '';
        if (!smFolderId) {
          throw makeError(500, 'FOLDER_UNAVAILABLE', 'Managed Study Materials folder could not be provisioned.');
        }
        effectiveDestId = smFolderId;
      } else if (!ownedLegacySubjectDoc) {
        throw makeError(403, 'UNAUTHORIZED_DESTINATION', 'Could not resolve authorized subject for this destination folder.');
      }
    }
    // Defense-in-depth fallback for legacy drive_folders docs keyed by teacherUid instead of ownerTeacherUid
    try {
      const folderDoc = await db.collection('drive_folders').doc(effectiveDestId).get();
      if (folderDoc?.exists) {
        const fData = folderDoc.data() || {};
        if (!fData.ownerTeacherUid && fData.teacherUid && fData.teacherUid !== callerUid) {
          throw makeError(403, 'UNAUTHORIZED_DESTINATION', 'You do not own this destination folder.');
        }
      }
    } catch (err) {
      if (err?.statusCode) throw err;
      throw makeError(503, 'CLASSIFICATION_UNAVAILABLE', 'Unable to verify destination folder ownership safely.');
    }
    const inSubtree = await driveService.isEntryInFolderSubtree(effectiveDestId, rootFolderId, accessToken);
    if (!inSubtree) {
      throw makeError(403, 'UNAUTHORIZED_DESTINATION', 'Destination folder must be inside your authorized Sangam coursework folder.');
    }
    const destMeta = await driveService.getFileMetadata(effectiveDestId, accessToken);
    if (!destMeta || destMeta.trashed) {
      throw makeError(404, 'DESTINATION_NOT_FOUND', 'Destination folder does not exist or has been trashed.');
    }
    if (typeof driveService.checkFolderSharingExposure === 'function') {
      const exposure = await driveService.checkFolderSharingExposure(effectiveDestId, accessToken);
      if (exposure?.exposed || exposure?.privacyState === 'EXPOSED') {
        throw makeError(403, 'DESTINATION_SHARING_EXPOSED', 'Destination folder has shared exposure permissions; cannot guarantee imported file privacy.');
      }
      if (exposure?.verifiedPrivate === false || exposure?.privacyState === 'UNVERIFIED') {
        throw makeError(503, 'DESTINATION_PRIVACY_UNVERIFIED', 'Destination folder privacy could not be verified safely.');
      }
    }
    return { id: effectiveDestId, name: destMeta.name || 'Folder', isRoot: false };
  }

  async _validateSource({ callerUid, sourceFileId, rootFolderId, accessToken, driveService, checkSignature = true }) {
    if (!isSafeDriveId(sourceFileId)) {
      throw makeError(400, 'INVALID_SOURCE_ID', 'Invalid Google Drive source file ID.');
    }
    const meta = await this._fetchSourceMetadata({ sourceFileId, accessToken });
    if (!meta) {
      throw makeError(404, 'SOURCE_NOT_FOUND', 'Source file not found or inaccessible.');
    }
    if (meta.trashed) {
      throw makeError(410, 'SOURCE_TRASHED', 'Trashed files cannot be imported.');
    }
    if (meta.mimeType === GOOGLE_SHORTCUT_MIME || meta.shortcutDetails) {
      throw makeError(400, 'SHORTCUT_IMPORT_BLOCKED', 'Google Drive shortcuts cannot be imported. Select the original PDF file instead.');
    }
    if (meta.capabilities && meta.capabilities.canCopy === false) {
      throw makeError(403, 'FILE_COPY_RESTRICTED', 'This file cannot be copied due to Google Drive sharing restrictions.');
    }
    await this._assertSourceNotProtectedAcademicFile({ callerUid, sourceFileId, meta, rootFolderId, accessToken, driveService });

    const mime = String(meta.mimeType || '').toLowerCase();
    if (mime !== PDF_MIME || !hasPdfExtension(meta.name)) {
      throw makeError(400, 'UNSUPPORTED_FILE_TYPE', `Only PDF files can be imported (received "${meta.name}").`);
    }
    const size = Number(meta.size || 0);
    if (!Number.isFinite(size) || size <= 0) {
      throw makeError(400, 'EMPTY_FILE', 'Empty files cannot be imported.');
    }
    if (size > IMPORT_MAX_BYTES) {
      throw makeError(413, 'FILE_TOO_LARGE', `File exceeds the maximum allowed size of 50 MiB (${IMPORT_MAX_BYTES} bytes).`);
    }
    if (checkSignature) {
      const prefix = await this._readSourcePrefixBytes({ sourceFileId, accessToken });
      if (!prefix || prefix.length < PDF_MAGIC.length || prefix.subarray(0, 5).toString('utf8') !== PDF_MAGIC) {
        throw makeError(400, 'INVALID_PDF_SIGNATURE', 'The selected file does not contain a valid PDF header.');
      }
    }
    return meta;
  }

  /**
   * Pre-confirmation metadata validation for one or more selected Picker files.
   */
  async validateSelection({ callerUid, sourceFileIds = [], destinationFolderId = null }) {
    await this.requireAuthorizedFaculty(callerUid);
    const { driveService, accessToken, rootFolder } = await this.requireConnectedDrive(callerUid);
    const dest = await this._validateDestinationFolder({
      callerUid,
      destinationFolderId: destinationFolderId || rootFolder.id,
      rootFolderId: rootFolder.id,
      accessToken,
      driveService
    });

    const ids = Array.isArray(sourceFileIds) ? sourceFileIds.slice(0, 25) : [];
    const valid = [];
    const rejected = [];
    for (const rawId of ids) {
      try {
        const meta = await this._validateSource({
          callerUid,
          sourceFileId: rawId,
          rootFolderId: rootFolder.id,
          accessToken,
          driveService,
          checkSignature: true
        });
        valid.push({
          sourceFileId: meta.id,
          name: meta.name,
          size: Number(meta.size || 0),
          mimeType: meta.mimeType
        });
      } catch (err) {
        const isJsonParseErr = err instanceof SyntaxError || /%PDF-|Unexpected token/i.test(String(err?.message || ''));
        rejected.push({
          sourceFileId: String(rawId || ''),
          code: isJsonParseErr ? 'INVALID_DRIVE_RESPONSE' : (err?.code || 'VALIDATION_FAILED'),
          error: isJsonParseErr
            ? 'Invalid response received from Google Drive while validating file.'
            : sanitizeClientErrorMessage(err, 'File cannot be imported.')
        });
      }
    }
    return {
      destinationFolderId: dest.id,
      valid,
      rejected
    };
  }

  async _listExistingDestinationNames({ destinationFolderId, accessToken, driveService }) {
    if (this.isDemoMode()) {
      const files = getDemoDriveAdapter().listFolderEntries(destinationFolderId);
      return files.map((f) => f.name);
    }
    if (driveService.customDriveApi && typeof driveService.customDriveApi.listFolderFileNames === 'function') {
      return await driveService.customDriveApi.listFolderFileNames(destinationFolderId, accessToken);
    }
    const q = `'${destinationFolderId.replace(/'/g, "\\'")}' in parents and trashed = false`;
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(name)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true`;
    const res = await driveFetch(
      url,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` }
      },
      {
        timeoutMs: TIMEOUT_CATEGORIES.LIST,
        retries: 1
      }
    );
    if (!res.ok) return [];
    const data = await readJsonSafely(
      res,
      TIMEOUT_CATEGORIES.LIST,
      'INVALID_DRIVE_RESPONSE',
      'Invalid folder listing response received from Google Drive.'
    );
    return (data.files || []).map((f) => f.name);
  }

  async _findReconciledCopyByJobId({ jobId, accessToken, driveService }) {
    if (this.isDemoMode()) {
      return null;
    }
    if (driveService.customDriveApi && typeof driveService.customDriveApi.findFileByImportJobId === 'function') {
      return await driveService.customDriveApi.findFileByImportJobId(jobId, accessToken);
    }
    const q = `appProperties has { key='sangamImportJobId' and value='${jobId}' } and trashed = false`;
    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,size,parents,modifiedTime)&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true`;
    const res = await driveFetch(
      url,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` }
      },
      {
        timeoutMs: TIMEOUT_CATEGORIES.METADATA,
        retries: 1
      }
    );
    if (!res.ok) return null;
    const data = await readJsonSafely(
      res,
      TIMEOUT_CATEGORIES.METADATA,
      'INVALID_DRIVE_RESPONSE',
      'Invalid reconciliation response received from Google Drive.'
    );
    const hit = (data.files || [])[0];
    return hit ? {
      id: hit.id,
      name: hit.name,
      mimeType: hit.mimeType,
      size: Number(hit.size || 0),
      parents: hit.parents || [],
      modifiedTime: hit.modifiedTime || new Date().toISOString()
    } : null;
  }

  async _executeProviderCopy({ callerUid, sourceFileId, destinationFolderId, targetName, jobId, accessToken, driveService }) {
    if (this.isDemoMode()) {
      return getDemoDriveAdapter().copyFile({
        teacherUid: callerUid,
        sourceFileId,
        destinationFolderId,
        newName: targetName,
        description: `Sangam independent copy: ${targetName}`
      });
    }
    if (driveService.customDriveApi && typeof driveService.customDriveApi.copyFile === 'function') {
      return await driveService.customDriveApi.copyFile({
        sourceFileId,
        destinationFolderId,
        name: targetName,
        jobId,
        accessToken
      });
    }
    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(sourceFileId)}/copy?fields=id,name,mimeType,size,parents,createdTime,modifiedTime&supportsAllDrives=true`;
    const res = await driveFetch(
      url,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: targetName,
          parents: [destinationFolderId],
          appProperties: {
            sangamRole: 'imported_copy',
            sangamImportJobId: jobId
          }
        })
      },
      {
        timeoutMs: TIMEOUT_CATEGORIES.FILE_MUTATION,
        retries: 0
      }
    );
    if (!res.ok) {
      if (res.status === 403) {
        throw makeError(403, 'COPY_FORBIDDEN_OR_QUOTA', 'Google Drive denied copying this file (check permissions or storage quota).');
      }
      if (res.status === 404) {
        throw makeError(404, 'SOURCE_NOT_FOUND', 'Source file not found during copy.');
      }
      throw makeError(res.status >= 500 ? 502 : res.status, 'COPY_FAILED', 'Google Drive failed to create an independent copy.');
    }
    const raw = await readJsonSafely(
      res,
      TIMEOUT_CATEGORIES.FILE_MUTATION,
      'INVALID_DRIVE_RESPONSE',
      'Invalid copy response received from Google Drive.'
    );
    return {
      id: raw.id,
      name: raw.name,
      mimeType: raw.mimeType || PDF_MIME,
      size: Number(raw.size || 0),
      parents: Array.isArray(raw.parents) ? raw.parents : [destinationFolderId],
      createdTime: raw.createdTime || new Date().toISOString(),
      modifiedTime: raw.modifiedTime || new Date().toISOString()
    };
  }

  /**
   * Creates ONE independent PDF copy inside the authorized Sangam coursework folder
   * with full idempotency, conflict-safe naming, privacy validation, and cache invalidation.
   */
  async importFile({
    callerUid,
    sourceFileId,
    destinationFolderId = null,
    operationId,
    conflictStrategy = 'suffix',
    expectedGoogleAccountId = null,
    expectedConnectionGeneration = null
  }) {
    const user = await this.requireAuthorizedFaculty(callerUid);
    const cleanOpId = String(operationId || '').trim();
    if (!cleanOpId || cleanOpId.length > 128) {
      throw makeError(400, 'INVALID_OPERATION_ID', 'A valid operationId is required for import idempotency.');
    }
    const {
      driveService,
      googleAccountId,
      connectionGeneration,
      accessToken,
      rootFolder
    } = await this.requireConnectedDrive(callerUid, {
      expectedGoogleAccountId,
      expectedConnectionGeneration
    });

    const dest = await this._validateDestinationFolder({
      callerUid,
      destinationFolderId: destinationFolderId || rootFolder.id,
      rootFolderId: rootFolder.id,
      accessToken,
      driveService
    });

    const jobId = computeJobId({
      callerUid,
      operationId: cleanOpId,
      sourceFileId: String(sourceFileId || '').trim(),
      destinationFolderId: dest.id
    });
    const db = this.getDb();
    const jobRef = db.collection('drive_import_jobs').doc(jobId);

    // Atomic idempotency / duplicate-request check
    const nowMs = Date.now();
    const existingSnap = await jobRef.get();
    if (existingSnap.exists) {
      const job = existingSnap.data() || {};
      if (job.teacherUid !== callerUid) {
        throw makeError(403, 'FORBIDDEN', 'Import job belongs to another user.');
      }
      if (job.status === 'completed' && job.copiedFile?.id) {
        return {
          success: true,
          isReplay: true,
          duplicatePrevented: true,
          jobId,
          file: job.copiedFile,
          renamedDueToConflict: Boolean(job.renamedDueToConflict)
        };
      }
      if (job.status === 'in_progress' && (job.lockExpiresAt || 0) > nowMs) {
        throw makeError(409, 'IMPORT_IN_PROGRESS', 'This import is already in progress. Please wait.');
      }
      // Ambiguous or stale prior attempt: reconcile with Drive before creating another copy
      const reconciled = await this._findReconciledCopyByJobId({ jobId, accessToken, driveService });
      if (reconciled?.id && reconciled.id !== sourceFileId) {
        const finalized = {
          id: reconciled.id,
          name: reconciled.name,
          parent: dest.id === rootFolder.id ? null : dest.id,
          folderId: dest.id,
          mimeType: reconciled.mimeType || PDF_MIME,
          size: Number(reconciled.size || 0),
          publicationStatus: 'draft',
          isPublished: false,
          isProtected: false
        };
        await jobRef.set({
          status: 'completed',
          copiedFile: finalized,
          reconciled: true,
          updatedAt: new Date().toISOString()
        }, { merge: true }).catch(() => {});
        driveSyncCache.invalidateTeacher(callerUid);
        return {
          success: true,
          isReplay: true,
          reconciled: true,
          duplicatePrevented: true,
          jobId,
          file: finalized
        };
      }
    }

    // Validate source metadata & PDF signature BEFORE reserving/copying
    const srcMeta = await this._validateSource({
      callerUid,
      sourceFileId,
      rootFolderId: rootFolder.id,
      accessToken,
      driveService,
      checkSignature: true
    });

    const existingNames = await this._listExistingDestinationNames({
      destinationFolderId: dest.id,
      accessToken,
      driveService
    });
    const { name: targetName, renamedDueToConflict } = resolveUniqueImportName(
      srcMeta.name,
      existingNames,
      conflictStrategy
    );

    const nowIso = new Date().toISOString();
    await jobRef.set({
      jobId,
      teacherUid: callerUid,
      institution: user.institution,
      operationId: cleanOpId,
      destinationFolderId: dest.id,
      targetName,
      status: 'in_progress',
      lockExpiresAt: nowMs + IMPORT_LOCK_TTL_MS,
      connectionGeneration,
      googleAccountId,
      createdAt: nowIso,
      updatedAt: nowIso
    });

    let copied;
    try {
      copied = await this._executeProviderCopy({
        callerUid,
        sourceFileId,
        destinationFolderId: dest.id,
        targetName,
        jobId,
        accessToken,
        driveService
      });
    } catch (copyErr) {
      await jobRef.set({
        status: copyErr?.isTemporary ? 'ambiguous' : 'failed',
        errorCode: copyErr?.code || 'COPY_FAILED',
        updatedAt: new Date().toISOString()
      }, { merge: true }).catch(() => {});
      throw copyErr;
    }

    if (!copied?.id || copied.id === sourceFileId) {
      await jobRef.set({
        status: 'ambiguous',
        errorCode: 'INVALID_COPY_RESULT',
        updatedAt: new Date().toISOString()
      }, { merge: true }).catch(() => {});
      throw makeError(502, 'INVALID_COPY_RESULT', 'Provider did not return an independent file ID.');
    }

    const copiedFile = {
      id: copied.id,
      name: copied.name || targetName,
      parent: dest.id === rootFolder.id ? null : dest.id,
      folderId: dest.id,
      mimeType: copied.mimeType || PDF_MIME,
      type: copied.mimeType || PDF_MIME,
      size: Number(copied.size || srcMeta.size || 0),
      modifiedTime: copied.modifiedTime || copied.updatedTime || nowIso,
      publicationStatus: 'draft',
      isPublished: false,
      isProtected: false
    };

    let persistenceWarning = null;
    try {
      await jobRef.set({
        status: 'completed',
        copiedFile,
        renamedDueToConflict,
        lockExpiresAt: null,
        completedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      }, { merge: true });
    } catch {
      // Never delete the valid copied file or original on transient Firestore failure
      persistenceWarning = 'COPY_SUCCEEDED_JOB_PERSISTENCE_FAILED';
    }

    driveSyncCache.invalidateTeacher(callerUid);

    return {
      success: true,
      isReplay: false,
      duplicatePrevented: false,
      renamedDueToConflict,
      persistenceWarning,
      jobId,
      file: copiedFile
    };
  }

  async getJobStatus({ callerUid, jobId }) {
    await this.requireAuthorizedFaculty(callerUid);
    if (!isSafeDriveId(jobId)) {
      throw makeError(400, 'INVALID_JOB_ID', 'Invalid import job ID.');
    }
    const db = this.getDb();
    const snap = await db.collection('drive_import_jobs').doc(jobId).get();
    if (!snap.exists) {
      throw makeError(404, 'JOB_NOT_FOUND', 'Import job not found.');
    }
    const data = snap.data() || {};
    if (data.teacherUid !== callerUid) {
      throw makeError(403, 'FORBIDDEN', 'Import job belongs to another user.');
    }
    return {
      jobId: data.jobId || jobId,
      status: data.status,
      file: data.copiedFile || null,
      renamedDueToConflict: Boolean(data.renamedDueToConflict),
      updatedAt: data.updatedAt || null
    };
  }
}

export const driveImportService = new DriveImportService();
export default driveImportService;
