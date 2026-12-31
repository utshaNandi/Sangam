import crypto from 'node:crypto';
import fs from 'node:fs';
import { getAdminFirestore } from '../config/firebaseAdmin.js';
import { googleDriveService } from './googleDriveService.js';
import {
  CANONICAL_DEPARTMENT_MAP,
  normalizeDeptStr,
  getCanonicalDepartment,
  getDepartmentAliases,
  isSameInstitution,
  normalizeInstitution,
  isMatchingDepartment,
  isMatchingSection,
  isMatchingYear
} from '../utils/academicMatchers.js';
import { MAX_UPLOAD_SIZE_BYTES, LEGACY_MULTIPART_LIMITS, UPLOAD_PURPOSES, resolveUploadLimitBytes } from '../config/uploadLimits.js';
import {
  ALLOWED_ANNOUNCEMENT_INLINE_MIMES,
  validateAnnouncementAttachmentUrl,
  validateStudyMaterialFile,
  sanitizeFileName,
  MAX_ANNOUNCEMENT_INLINE_BYTES,
  MAX_ANNOUNCEMENT_TOTAL_INLINE_BYTES,
  MAX_ANNOUNCEMENT_EXTERNAL_SIZE_BYTES
} from '../utils/fileValidation.js';
import {
  assertAccountActive,
  assertStaffPreAuthorized,
  isAllocationActive,
  isAllocationAuthorizedForScope
} from '../utils/accountAuthz.js';

export const MAX_ANNOUNCEMENT_UPLOAD_FILE_BYTES = resolveUploadLimitBytes(
  'MAX_ANNOUNCEMENT_FILE_SIZE',
  LEGACY_MULTIPART_LIMITS[UPLOAD_PURPOSES.ANNOUNCEMENT],
  MAX_UPLOAD_SIZE_BYTES
);
export const MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT = 10;
const ANNOUNCEMENTS_DRIVE_SUBFOLDER = 'Sangam Announcements';

// Module-private provenance registries so untrusted/client-provided objects
// can never masquerade as server-validated profiles or publish contexts.
const trustedValidatedProfiles = new WeakMap();
const trustedPublishContexts = new WeakMap();

function tagPreWriteError(err) {
  if (err && typeof err === 'object') {
    err.persistenceAttempted = false;
  }
  return err;
}

const ALLOWED_ANNOUNCEMENT_CATEGORIES = new Set([
  'general', 'academic', 'routine', 'exam', 'event', 'administrative', 'notice'
]);

export {
  CANONICAL_DEPARTMENT_MAP,
  normalizeDeptStr,
  getCanonicalDepartment,
  getDepartmentAliases
};

export { isMatchingDepartment, isMatchingYear, isMatchingSection };

/**
 * Normalizes an announcement timestamp into epoch milliseconds.
 * Strictly rejects non-finite values (NaN, Infinity, -Infinity) and malformed objects.
 * Accurately handles:
 * - ISO strings / date strings
 * - Epoch millisecond numbers / numeric strings
 * - Firestore Timestamp instances (with .toMillis() or .toDate())
 * - Serialized Firestore Timestamp JSON ({ _seconds, _nanoseconds } or { seconds, nanoseconds })
 * - Missing or invalid timestamps (safely returns 0 to prevent NaN comparison)
 *
 * @param {any} val
 * @returns {number} Epoch milliseconds (integer >= 0)
 */
export function normalizeAnnouncementTimestamp(val) {
  if (val === null || val === undefined) return 0;

  // Direct number: reject NaN, Infinity, -Infinity, negative numbers
  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
  }

  // Date instance
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
  }

  // Firestore Timestamp instance with toMillis()
  if (typeof val.toMillis === 'function') {
    try {
      const ms = val.toMillis();
      return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
    } catch {
      // Fallback
    }
  }

  // Firestore Timestamp instance with toDate()
  if (typeof val.toDate === 'function') {
    try {
      const d = val.toDate();
      const ms = d instanceof Date ? d.getTime() : new Date(d).getTime();
      return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
    } catch {
      // Fallback
    }
  }

  // Serialized Firestore Timestamp objects: { _seconds, _nanoseconds } or { seconds, nanoseconds }
  if (typeof val === 'object') {
    const secs = val._seconds !== undefined ? val._seconds : val.seconds;
    const nanos = val._nanoseconds !== undefined ? val._nanoseconds : val.nanoseconds;
    if (typeof secs === 'number' && Number.isFinite(secs) && secs > 0) {
      const nanosMs = typeof nanos === 'number' && Number.isFinite(nanos) && nanos > 0 ? Math.floor(nanos / 1e6) : 0;
      const ms = secs * 1000 + nanosMs;
      return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
    }
    return 0;
  }

  // String handling
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return 0;

    // Check for stringified non-finite tokens
    const lower = trimmed.toLowerCase();
    if (lower === 'nan' || lower === 'infinity' || lower === '+infinity' || lower === '-infinity') {
      return 0;
    }

    // Pure numeric digit string (e.g. "1712345678000")
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
    }

    // Parse ISO / Date string
    const parsed = new Date(trimmed).getTime();
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
  }

  return 0;
}

/**
 * Authoritatively validates whether an allocation record is active and authorized.
 * Rejects stale, revoked, inactive, expired, or mismatched allocations.
 *
 * @param {object} data - Allocation record.
 * @param {string} [teacherUid=null] - Expected teacher UID.
 * @param {string} [institution=null] - Expected institution ID.
 * @returns {boolean}
 */
export function isValidActiveAllocation(data, teacherUid = null, institution = null) {
  if (!isAllocationActive(data)) {
    return false;
  }

  // 2. Expiration / validity timestamp checks
  const expField = data.expiresAt || data.validUntil;
  if (expField) {
    const expMs = normalizeAnnouncementTimestamp(expField);
    if (expMs > 0 && expMs < Date.now()) {
      return false;
    }
  }

  // 3. Teacher UID matching: fail closed if expected teacherUid is supplied and doc omits/mismatches it
  if (teacherUid) {
    const allocTeacherUid = data.teacherUid || data.facultyUid || data.uid || data.teacherId || data.userId;
    if (!allocTeacherUid || String(allocTeacherUid).trim() !== String(teacherUid).trim()) {
      return false;
    }
  }

  // 4. Institution matching (fail-closed when expected institution is supplied)
  if (institution) {
    if (!isSameInstitution(institution, data.institution)) {
      return false;
    }
  }

  // 5. Academic scope presence: allocation must have non-empty year and section
  if (!data.year || typeof data.year !== 'string' || !data.year.trim()) {
    return false;
  }
  if (!data.section || typeof data.section !== 'string' || !data.section.trim()) {
    return false;
  }

  return true;
}

/**
 * AnnouncementService
 *
 * Implements authoritative backend storage and role-based scoping for Sangam announcements.
 *
 * Enforces:
 * 1. Trusted Server-Side Profiles: Caller role, status, and institution are taken
 *    exclusively from the verified Firestore user profile, never client-supplied body.
 * 2. Active Account Check: Pending or inactive accounts are rejected with 403 Forbidden.
 * 3. Director Scope: May publish institution-wide, department-wide, department+year,
 *    or exact department+year+section announcements strictly within their authorized institution.
 * 4. Teacher Scope: May publish ONLY to sections with an active authorized allocation
 *    in teacher_allocations (supporting canonical department and section aliases).
 * 5. Student Scope: Strictly blocked from publishing. Reads are scoped strictly to their
 *    institution, department, year, and section, plus applicable institution-wide and department-wide announcements.
 * 6. Teacher Reads: Scoped to their institution, department, and authorized sections,
 *    plus applicable institution-wide announcements.
 * 7. Director Reads: Scoped to all announcements within their authorized institution.
 * 8. Pagination & Limit: Safe pagination metadata prevents unbounded memory consumption.
 */
export class AnnouncementService {
  constructor() {
    this.customDb = null;
    this.customDriveService = null;
  }

  getDriveService() {
    return this.customDriveService || googleDriveService;
  }

  /**
   * Test-only helper to inject a mock Drive service.
   * Strictly forbidden and fails closed in production.
   */
  setCustomDriveService(mockDrive) {
    const isTestEnv = (process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true');
    if (!isTestEnv) {
      throw new Error('SECURITY VIOLATION: setCustomDriveService can only be called in test environment.');
    }
    this.customDriveService = mockDrive;
  }

  /**
   * Resolves (or creates) the publisher's `Sangam Announcements` subfolder inside
   * their connected Google Drive coursework folder.
   */
  async getOrCreateAnnouncementsFolder(ownerUid) {
    const driveService = this.getDriveService();
    const accessToken = await driveService.getValidAccessToken(ownerUid);
    const rootFolder = await driveService.getOrCreateCourseworkFolder(ownerUid);
    let subfolder = await driveService.findFolderByName(rootFolder.id, ANNOUNCEMENTS_DRIVE_SUBFOLDER, accessToken);
    if (!subfolder) {
      subfolder = await driveService.createSubfolder(
        rootFolder.id,
        ANNOUNCEMENTS_DRIVE_SUBFOLDER,
        accessToken,
        'Sangam Official Announcement Attachments'
      );
    }
    return { folder: subfolder, accessToken };
  }

  /**
   * Best-effort cleanup strictly for Google Drive files created by the CURRENT
   * request when failure is positively confirmed before Firestore persistence.
   *
   * Safety invariants:
   * - Enforces LOCAL_READ_ONLY_MODE directly (blocks all cleanup mutations).
   * - Prevents external Google Drive HTTP mutations in demo/test modes.
   * - Requires explicit `createdInCurrentRequest === true` provenance and exact
   *   `ownerUid` match against the authenticated uploader identity.
   * - Uses ONLY recoverable Drive trash (`trashFile()` or REST `PATCH { trashed: true }`).
   *   Never invokes `deleteFile()` or permanent HTTP `DELETE`.
   * - Never deletes pre-existing, shared, or unrelated Drive files.
   */
  async cleanupUploadedDriveFiles({
    createdFiles = [],
    driveService = null,
    accessToken = null,
    ownerUid = null
  } = {}) {
    if (!Array.isArray(createdFiles) || createdFiles.length === 0) {
      return { trashedCount: 0, deletedCount: 0, skippedCount: 0, failedCount: 0, skippedReason: null };
    }

    const isReadOnlyMode = process.env.LOCAL_READ_ONLY_MODE === 'true';
    if (isReadOnlyMode) {
      console.warn('[AnnouncementService] Skipping attachment cleanup because LOCAL_READ_ONLY_MODE is enabled.');
      return {
        trashedCount: 0,
        deletedCount: 0,
        skippedCount: createdFiles.length,
        failedCount: 0,
        skippedReason: 'LOCAL_READ_ONLY_MODE'
      };
    }

    const expectedOwnerUid = typeof ownerUid === 'string' ? ownerUid.trim() : '';
    if (!expectedOwnerUid) {
      console.warn('[AnnouncementService] Skipping attachment cleanup due to missing authenticated owner identity.');
      return {
        trashedCount: 0,
        deletedCount: 0,
        skippedCount: createdFiles.length,
        failedCount: 0,
        skippedReason: 'MISSING_OWNER_UID'
      };
    }

    const svc = driveService || this.getDriveService();
    const isOfflineOrTest =
      process.env.SANGAM_DEMO_MODE === 'true' ||
      process.env.NODE_ENV === 'test' ||
      process.env.TEST_MODE === 'true';

    let trashedCount = 0;
    const deletedCount = 0; // Permanent deletion is strictly disallowed in cleanup.
    let skippedCount = 0;
    let failedCount = 0;
    let skippedReason = null;
    const seenIds = new Set();

    for (const item of createdFiles) {
      const fileId = typeof item?.driveFileId === 'string' ? item.driveFileId.trim() : '';
      const itemOwnerUid = typeof item?.ownerUid === 'string' ? item.ownerUid.trim() : '';
      const hasCurrentRequestProvenance = item?.createdInCurrentRequest === true;

      if (!fileId || !hasCurrentRequestProvenance || !itemOwnerUid || itemOwnerUid !== expectedOwnerUid) {
        skippedCount++;
        if (!skippedReason) {
          skippedReason = !hasCurrentRequestProvenance
            ? 'MISSING_CURRENT_REQUEST_PROVENANCE'
            : (!itemOwnerUid ? 'MISSING_ITEM_OWNER_UID' : 'OWNER_UID_MISMATCH');
        }
        continue;
      }

      if (seenIds.has(fileId)) {
        continue;
      }
      seenIds.add(fileId);

      try {
        if (typeof svc?.trashFile === 'function') {
          await svc.trashFile(fileId, accessToken);
          trashedCount++;
        } else if (!isOfflineOrTest && accessToken && typeof fetch === 'function') {
          const resp = await fetch(
            `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`,
            {
              method: 'PATCH',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({ trashed: true })
            }
          );
          if (resp.ok || resp.status === 404) {
            trashedCount++;
          } else {
            failedCount++;
            console.warn('[AnnouncementService] Best-effort Drive trash failed with status:', resp.status);
          }
        } else {
          skippedCount++;
          if (!skippedReason) {
            skippedReason = isOfflineOrTest ? 'OFFLINE_OR_TEST_MODE' : 'NO_RECOVERABLE_TRASH_TRANSPORT';
          }
        }
      } catch {
        failedCount++;
        console.warn('[AnnouncementService] Best-effort cleanup failed for a newly uploaded attachment.');
      }
    }

    return { trashedCount, deletedCount, skippedCount, failedCount, skippedReason };
  }

  /**
   * Validates and stores uploaded multipart announcement files.
   * Callers MUST run `validateAnnouncementPublishRequest` before invoking this
   * method so unauthorized requests never trigger Drive folder creation or uploads.
   * Cleans up any files created during the current call if a later file fails.
   */
  async prepareUploadedAttachments({
    callerUid,
    files = [],
    existingInlineBytes = 0,
    existingCount = 0,
    publishContext = null,
    onDriveCreated = null
  }) {
    if (!Array.isArray(files) || files.length === 0) {
      return [];
    }

    if (existingCount + files.length > MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT) {
      const err = new Error(`attachments cannot exceed ${MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT} files.`);
      err.statusCode = 400;
      err.code = 'TOO_MANY_ATTACHMENTS';
      throw err;
    }

    const profile = publishContext?.profile || await this.getValidatedUserProfile(callerUid);
    if (profile.role === 'student') {
      const err = new Error('Forbidden: Students cannot publish official announcements.');
      err.statusCode = 403;
      err.code = 'STUDENT_CANNOT_PUBLISH';
      throw err;
    }

    // Validate all files (type, extension, size, magic bytes) BEFORE storing anything
    const validatedFiles = [];
    for (const file of files) {
      const checked = await validateStudyMaterialFile(file, {
        maxSizeBytes: MAX_ANNOUNCEMENT_UPLOAD_FILE_BYTES
      });
      if (!ALLOWED_ANNOUNCEMENT_INLINE_MIMES.has(checked.mimeType)) {
        const err = new Error(
          `Attachment '${checked.originalFileName}' type '${checked.mimeType}' is not supported. Allowed formats: PDF, PNG, JPEG, WebP.`
        );
        err.statusCode = 400;
        err.code = 'UNSUPPORTED_ATTACHMENT_TYPE';
        throw err;
      }
      const buffer = await fs.promises.readFile(file.path);
      validatedFiles.push({ ...checked, buffer });
    }

    // Attempt Google Drive storage first (ADR-4 permanent path)
    const driveService = this.getDriveService();
    let driveTarget = null;
    try {
      driveTarget = await this.getOrCreateAnnouncementsFolder(callerUid);
    } catch (err) {
      const msg = String(err?.message || '');
      const isNotConnected =
        err?.code === 'DRIVE_NOT_CONNECTED' ||
        err?.statusCode === 424 ||
        /No Google Drive integration|not connected|not active/i.test(msg);
      if (!isNotConnected) {
        const safeErr = new Error('Attachment storage is currently unavailable. Please try again.');
        safeErr.statusCode = err?.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 503;
        safeErr.code = err?.code || 'ATTACHMENT_STORAGE_UNAVAILABLE';
        throw safeErr;
      }
    }

    if (driveTarget) {
      const uploaded = [];
      const createdInThisCall = [];
      try {
        for (const item of validatedFiles) {
          const attId = `att_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
          const result = await driveService.uploadFileToFolder(
            driveTarget.folder.id,
            item.originalFileName,
            item.mimeType,
            item.buffer,
            driveTarget.accessToken,
            { description: `Sangam Announcement Attachment (${item.originalFileName})` }
          );
          const created = {
            id: attId,
            name: item.originalFileName,
            size: item.fileSize,
            type: item.mimeType,
            storageProvider: 'drive',
            driveFileId: result.id,
            ownerUid: callerUid,
            createdInCurrentRequest: true
          };
          createdInThisCall.push(created);
          if (typeof onDriveCreated === 'function') {
            onDriveCreated({ ...created, _accessToken: driveTarget.accessToken });
          }
          uploaded.push(created);
        }
        return uploaded;
      } catch {
        await this.cleanupUploadedDriveFiles({
          createdFiles: createdInThisCall,
          driveService,
          accessToken: driveTarget.accessToken,
          ownerUid: callerUid
        });
        const safeErr = new Error('Failed to upload announcement attachment. No files were retained.');
        safeErr.statusCode = 502;
        safeErr.code = 'ATTACHMENT_UPLOAD_FAILED';
        safeErr.persistenceAttempted = false;
        safeErr.driveCleanupAlreadyAttempted = true;
        throw safeErr;
      }
    }

    // Publisher has no connected Drive — allow safe validated inline fallback ONLY up to 500 KB/700 KB
    let totalInlineDecodedBytes = existingInlineBytes;
    const inlineAttachments = [];
    for (const item of validatedFiles) {
      if (item.buffer.length > MAX_ANNOUNCEMENT_INLINE_BYTES) {
        const err = new Error(
          `Google Drive is not connected. Connect Google Drive in Settings to attach '${item.originalFileName}' (files over 500 KB require Drive storage).`
        );
        err.statusCode = 424;
        err.code = 'DRIVE_NOT_CONNECTED';
        throw err;
      }
      totalInlineDecodedBytes += item.buffer.length;
      if (totalInlineDecodedBytes > MAX_ANNOUNCEMENT_TOTAL_INLINE_BYTES) {
        const err = new Error(
          'Google Drive is not connected. Total inline attachment payload exceeds 700 KB; connect Google Drive in Settings for larger attachments.'
        );
        err.statusCode = 424;
        err.code = 'DRIVE_NOT_CONNECTED';
        throw err;
      }
      const attId = `att_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      inlineAttachments.push({
        id: attId,
        name: item.originalFileName,
        size: item.fileSize,
        type: item.mimeType,
        storageProvider: 'inline',
        url: `data:${item.mimeType};base64,${item.buffer.toString('base64')}`
      });
    }
    return inlineAttachments;
  }

  getDb() {
    if (this.customDb) {
      return this.customDb;
    }
    const db = getAdminFirestore();
    if (!db) {
      throw new Error('Database is unavailable. Announcement operation failed closed.');
    }
    return db;
  }

  /**
   * Test-only helper to inject a mock Firestore database.
   * Strictly forbidden and fails closed in production.
   */
  setTestDb(mockDb) {
    const isTestEnv = (process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true');
    if (!isTestEnv) {
      throw new Error('SECURITY VIOLATION: setTestDb can only be called in test environment.');
    }
    this.customDb = mockDb;
  }

  /**
   * Loads and validates user profile from Firestore.
   * Enforces that the account exists and is active.
   *
   * @param {string} userId - Authenticated Firebase UID.
   * @returns {Promise<object>} Validated user profile.
   */
  async getValidatedUserProfile(userId) {
    if (!userId || typeof userId !== 'string' || !userId.trim()) {
      const err = new Error('Unauthorized: User identity could not be verified.');
      err.statusCode = 401;
      err.code = 'UNAUTHORIZED';
      throw err;
    }

    const db = this.getDb();
    const userSnap = await db.collection('users').doc(userId.trim()).get();

    if (!userSnap.exists) {
      const err = new Error('Forbidden: User profile not found.');
      err.statusCode = 403;
      err.code = 'USER_NOT_FOUND';
      throw err;
    }

    const userData = typeof userSnap.data === 'function' ? userSnap.data() : userSnap;
    const uid = userData.uid || userSnap.id;
    const rawRole = (userData.role || '').toLowerCase().trim();

    // 1. Enforce explicit active status and absence of disqualifying flags
    assertAccountActive(userData);

    // 2. Validate known role
    const normalizedRole = (rawRole === 'admin')
      ? 'director'
      : (rawRole === 'teacher'
        ? 'faculty'
        : (rawRole === 'head_of_department' || rawRole === 'head of department' || rawRole === 'hod')
          ? 'hod'
          : rawRole);
    if (!['director', 'hod', 'faculty', 'student'].includes(normalizedRole)) {
      const err = new Error(`Forbidden: Unrecognized account role '${userData.role}'.`);
      err.statusCode = 403;
      err.code = 'INVALID_ROLE';
      throw err;
    }

    // 3. Enforce staff preauthorization parity with attendance and firestore.rules
    if (normalizedRole === 'faculty' || normalizedRole === 'director') {
      await assertStaffPreAuthorized({
        db,
        email: userData.email,
        requestedRole: normalizedRole
      });
    }

    const validatedProfile = {
      ...userData,
      uid,
      role: normalizedRole
    };
    trustedValidatedProfiles.set(validatedProfile, String(uid));
    return validatedProfile;
  }

  /**
   * Authoritatively verifies whether a teacher has an active, authorized allocation
   * in teacher_allocations for the specified department, year, and section.
   *
   * @param {string} teacherUid
   * @param {string} department
   * @param {string} year
   * @param {string} section
   * @param {string} [institution=null]
   * @returns {Promise<boolean>}
   */
  async verifyTeacherAllocation(teacherUid, department, year, section, institution = null, fallbackDepartment = '') {
    if (!teacherUid || !department || !year || !section) {
      return false;
    }

    const cleanTeacherUid = String(teacherUid).trim();
    const cleanDept = String(department).trim();
    const cleanYear = String(year).trim();
    const cleanSec = String(section).trim();

    const db = this.getDb();
    const coll = db.collection('teacher_allocations');

    const checkAllocationDoc = (data) => {
      if (!isValidActiveAllocation(data, cleanTeacherUid, institution)) {
        return false;
      }
      return isAllocationAuthorizedForScope(data, {
        teacherUid: cleanTeacherUid,
        institution,
        department: cleanDept,
        year: cleanYear,
        section: cleanSec,
        fallbackDepartment,
        requireSection: true
      });
    };

    // 1-3. Batch lookup canonical, alias, and legacy allocation docs in parallel (single round trip via getAll)
    const candidateIds = new Set([
      `${cleanTeacherUid}_${cleanDept}_${cleanYear}_${cleanSec}`,
      ...getDepartmentAliases(cleanDept).map((aliasDept) => `${cleanTeacherUid}_${aliasDept}_${cleanYear}_${cleanSec}`),
      `${cleanTeacherUid}_${cleanYear}_${cleanSec}`
    ]);
    const docRefs = [...candidateIds].map((id) => coll.doc(id));

    try {
      const snaps = typeof db.getAll === 'function'
        ? await db.getAll(...docRefs)
        : await Promise.all(docRefs.map((ref) => ref.get()));
      for (const snap of snaps) {
        if (snap && snap.exists) {
          const data = typeof snap.data === 'function' ? snap.data() : snap;
          if (checkAllocationDoc(data)) {
            return true;
          }
        }
      }
    } catch {
      // Fall through to scoped teacherUid query (never full-collection scan)
    }

    // 4. Scoped query fallback: query teacher_allocations where teacherUid matches ONLY.
    //    Never falls back to an unrestricted collection.get() scan.
    if (typeof coll.where !== 'function') {
      const err = new Error('Database query interface unavailable. Allocation verification failed closed.');
      err.statusCode = 503;
      err.code = 'QUERY_UNAVAILABLE';
      throw err;
    }

    try {
      const qSnap = await coll.where('teacherUid', '==', cleanTeacherUid).get();
      const docs = qSnap?.docs || [];
      for (const docSnap of docs) {
        const data = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;
        if (checkAllocationDoc(data)) {
          return true;
        }
      }
    } catch {
      const err = new Error('Failed to verify teacher allocation. Please try again.');
      err.statusCode = 503;
      err.code = 'QUERY_FAILED';
      throw err;
    }

    return false;
  }

  /**
   * Loads all active, authorized allocations for a teacher using a strictly scoped query.
   * Empty result is valid for unallocated faculty (institution-wide announcements remain accessible).
   * Never falls back to a full teacher_allocations collection scan.
   *
   * @param {string} teacherUid
   * @returns {Promise<Array<object>>}
   */
  async getTeacherActiveAllocations(teacherUid, institution = null) {
    if (!teacherUid) return [];
    const cleanTeacherUid = String(teacherUid).trim();
    const cleanInstitution = normalizeInstitution(institution);
    if (!cleanTeacherUid || !cleanInstitution) return [];
    const db = this.getDb();
    const coll = db.collection('teacher_allocations');

    if (typeof coll.where !== 'function') {
      const err = new Error('Database query interface unavailable. Cannot load teacher allocations.');
      err.statusCode = 503;
      err.code = 'QUERY_UNAVAILABLE';
      throw err;
    }

    const allocations = [];
    try {
      const snap = await coll.where('teacherUid', '==', cleanTeacherUid).get();
      if (snap && snap.forEach) {
        snap.forEach(docSnap => {
          const data = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;
          if (isValidActiveAllocation(data, cleanTeacherUid, cleanInstitution)) {
            allocations.push(data);
          }
        });
      }
    } catch (err) {
      console.warn('[AnnouncementService] Scoped teacher_allocations query failed:', err?.code || err?.name || 'QUERY_FAILED');
      const wrapped = new Error('Failed to load teacher allocations. Please try again.');
      wrapped.statusCode = 503;
      wrapped.code = 'QUERY_FAILED';
      throw wrapped;
    }
    return allocations;
  }

  /**
   * Publishes a new announcement with server-enforced role and scope validation.
   *
   * @param {object} params
   * @param {string} params.callerUid - Authenticated user ID.
   * @param {string} params.title - Announcement title (1-200 chars).
   * @param {string} params.content - Announcement body (1-5000 chars).
   * @param {string} params.scopeType - 'institution' | 'branch' | 'year' | 'section'.
   * @param {string} [params.department] - Target department (required for branch, year, and section).
   * @param {string} [params.year] - Target year (required for year and section).
   * @param {string} [params.section] - Target section (required for section).
   * @param {string} [params.priority='normal'] - 'normal' | 'urgent'.
   * @param {string} [params.category='general'] - Announcement category.
   * @param {Array<object>} [params.attachments=[]] - Attached files (PDFs, images).
   * @returns {Promise<object>} The stored announcement record.
   */
  /**
   * Validates announcement fields, attachments, caller account/role/institution,
   * scope permissions, and faculty allocations WITHOUT creating any Drive resources
   * or persisting to Firestore. Reused both before multipart upload and immediately
   * before final Firestore persistence.
   */
  async validateAnnouncementPublishRequest({
    callerUid,
    title,
    content,
    scopeType,
    department,
    year,
    section,
    category = 'general',
    attachments = [],
    validatedProfile = null
  }) {
    // 1. Basic field presence and length validation
    if (!title || typeof title !== 'string' || !title.trim()) {
      const err = new Error('title is required and cannot be empty.');
      err.statusCode = 400;
      err.code = 'INVALID_TITLE';
      throw err;
    }
    const cleanTitle = title.trim();
    if (cleanTitle.length > 200) {
      const err = new Error('title exceeds maximum allowed length of 200 characters.');
      err.statusCode = 400;
      err.code = 'TITLE_TOO_LONG';
      throw err;
    }

    // Strict transitional attachment validation (ADR-4)
    let sanitizedAttachments = [];
    let totalInlineDecodedBytes = 0;
    if (attachments !== undefined && attachments !== null) {
      if (!Array.isArray(attachments)) {
        const err = new Error('attachments must be an array.');
        err.statusCode = 400;
        err.code = 'INVALID_ATTACHMENTS';
        throw err;
      }
      if (attachments.length > MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT) {
        const err = new Error(`attachments cannot exceed ${MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT} files.`);
        err.statusCode = 400;
        err.code = 'TOO_MANY_ATTACHMENTS';
        throw err;
      }
      for (const att of attachments) {
        if (!att || typeof att !== 'object') {
          const err = new Error('Each attachment must be an object.');
          err.statusCode = 400;
          err.code = 'INVALID_ATTACHMENT';
          throw err;
        }
        const name = sanitizeFileName(typeof att.name === 'string' ? att.name.trim().slice(0, 255) : 'attachment', 'attachment');
        const declaredType = typeof att.type === 'string' ? att.type.trim().toLowerCase() : 'application/octet-stream';
        const size = Number.isFinite(att.size) && att.size >= 0 ? Math.floor(att.size) : 0;
        const rawUrl = typeof att.url === 'string' ? att.url.trim() : typeof att.dataUrl === 'string' ? att.dataUrl.trim() : '';

        if (size > MAX_ANNOUNCEMENT_EXTERNAL_SIZE_BYTES) {
          const err = new Error(`Attachment '${name}' exceeds maximum allowed size of 10MB.`);
          err.statusCode = 400;
          err.code = 'ATTACHMENT_TOO_LARGE';
          throw err;
        }

        const validated = validateAnnouncementAttachmentUrl(rawUrl, declaredType);
        if (validated.isInline) {
          totalInlineDecodedBytes += validated.decodedBytes;
          if (totalInlineDecodedBytes > MAX_ANNOUNCEMENT_TOTAL_INLINE_BYTES) {
            const err = new Error('Total inline attachment payload exceeds maximum allowed limit (700 KB decoded).');
            err.statusCode = 400;
            err.code = 'ATTACHMENT_PAYLOAD_TOO_LARGE';
            throw err;
          }
        }

        if (!validated.url) {
          const err = new Error(`Attachment '${name}' is missing file content or a valid URL.`);
          err.statusCode = 400;
          err.code = 'INVALID_ATTACHMENT_URL';
          throw err;
        }

        sanitizedAttachments.push({
          id: String(att.id || `att_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`).trim(),
          name,
          size,
          type: validated.isInline ? validated.type : declaredType,
          url: validated.url
        });
      }
    }

    const normalizedCategory = typeof category === 'string' && category.trim()
      ? category.trim().toLowerCase()
      : 'general';
    if (!ALLOWED_ANNOUNCEMENT_CATEGORIES.has(normalizedCategory)) {
      const err = new Error(`Invalid announcement category '${category}'.`);
      err.statusCode = 400;
      err.code = 'INVALID_CATEGORY';
      throw err;
    }

    if (!content || typeof content !== 'string' || !content.trim()) {
      const err = new Error('content is required and cannot be empty.');
      err.statusCode = 400;
      err.code = 'INVALID_CONTENT';
      throw err;
    }
    const cleanContent = content.trim();
    if (cleanContent.length > 5000) {
      const err = new Error('content exceeds maximum allowed length of 5000 characters.');
      err.statusCode = 400;
      err.code = 'CONTENT_TOO_LONG';
      throw err;
    }

    const rawScope = String(scopeType || '').trim().toLowerCase();
    const normalizedScope = rawScope === 'department' ? 'branch' : rawScope;
    if (!['institution', 'branch', 'year', 'section'].includes(normalizedScope)) {
      const err = new Error(`Invalid scopeType '${scopeType}'. Must be 'institution', 'branch', 'year', or 'section'.`);
      err.statusCode = 400;
      err.code = 'INVALID_SCOPE_TYPE';
      throw err;
    }

    const canReuseProfile =
      validatedProfile &&
      typeof validatedProfile === 'object' &&
      trustedValidatedProfiles.get(validatedProfile) === String(callerUid || '').trim();
    const profile = canReuseProfile
      ? validatedProfile
      : await this.getValidatedUserProfile(callerUid);
    const role = profile.role;
    const trustedInstitution = profile.institution || null;
    if (!trustedInstitution) {
      const err = new Error('Forbidden: User profile is not assigned to an authorized institution.');
      err.statusCode = 403;
      err.code = 'MISSING_INSTITUTION';
      throw err;
    }

    let targetDepartment = null;
    let targetYear = null;
    let targetSection = null;

    if (role === 'student') {
      const err = new Error('Forbidden: Students cannot publish official announcements.');
      err.statusCode = 403;
      err.code = 'STUDENT_CANNOT_PUBLISH';
      throw err;
    }

    if (role === 'director') {
      if (normalizedScope === 'branch') {
        if (!department || typeof department !== 'string' || !department.trim()) {
          const err = new Error('department is required when publishing a department-wide announcement.');
          err.statusCode = 400;
          err.code = 'MISSING_DEPARTMENT';
          throw err;
        }
        targetDepartment = getCanonicalDepartment(department.trim()) || department.trim();
      } else if (normalizedScope === 'year') {
        if (!department || typeof department !== 'string' || !department.trim()) {
          const err = new Error('department is required when publishing a department+year announcement.');
          err.statusCode = 400;
          err.code = 'MISSING_DEPARTMENT';
          throw err;
        }
        if (!year || typeof year !== 'string' || !year.trim()) {
          const err = new Error('year is required when publishing a department+year announcement.');
          err.statusCode = 400;
          err.code = 'MISSING_YEAR';
          throw err;
        }
        targetDepartment = getCanonicalDepartment(department.trim()) || department.trim();
        targetYear = year.trim();
      } else if (normalizedScope === 'section') {
        if (!department || typeof department !== 'string' || !department.trim()) {
          const err = new Error('department is required for section announcements.');
          err.statusCode = 400;
          err.code = 'MISSING_DEPARTMENT';
          throw err;
        }
        if (!year || typeof year !== 'string' || !year.trim()) {
          const err = new Error('year is required for section announcements.');
          err.statusCode = 400;
          err.code = 'MISSING_YEAR';
          throw err;
        }
        if (!section || typeof section !== 'string' || !section.trim()) {
          const err = new Error('section is required for section announcements.');
          err.statusCode = 400;
          err.code = 'MISSING_SECTION';
          throw err;
        }
        targetDepartment = getCanonicalDepartment(department.trim()) || department.trim();
        targetYear = year.trim();
        targetSection = section.trim();
      }
    } else if (role === 'hod') {
      if (normalizedScope === 'institution') {
        const err = new Error('Forbidden: Heads of Department cannot publish institution-wide announcements.');
        err.statusCode = 403;
        err.code = 'HOD_SCOPE_FORBIDDEN';
        throw err;
      }
      const hodDept = profile.department;
      if (!hodDept) {
        const err = new Error('Forbidden: HOD profile is missing an assigned department.');
        err.statusCode = 403;
        err.code = 'MISSING_HOD_DEPARTMENT';
        throw err;
      }
      if (department && !isMatchingDepartment(department, hodDept)) {
        const err = new Error(`Forbidden: You cannot publish to department '${department}'. You are HOD of '${hodDept}'.`);
        err.statusCode = 403;
        err.code = 'UNAUTHORIZED_DEPARTMENT';
        throw err;
      }
      targetDepartment = getCanonicalDepartment(hodDept) || hodDept;
      if (normalizedScope === 'year') {
        if (!year || typeof year !== 'string' || !year.trim()) {
          const err = new Error('year is required when publishing a department+year announcement.');
          err.statusCode = 400;
          err.code = 'MISSING_YEAR';
          throw err;
        }
        targetYear = year.trim();
      } else if (normalizedScope === 'section') {
        if (!year || typeof year !== 'string' || !year.trim()) {
          const err = new Error('year is required for section announcements.');
          err.statusCode = 400;
          err.code = 'MISSING_YEAR';
          throw err;
        }
        if (!section || typeof section !== 'string' || !section.trim()) {
          const err = new Error('section is required for section announcements.');
          err.statusCode = 400;
          err.code = 'MISSING_SECTION';
          throw err;
        }
        targetYear = year.trim();
        targetSection = section.trim();
      }
    } else if (role === 'faculty') {
      if (normalizedScope !== 'section') {
        const err = new Error('Forbidden: Teachers can publish only to sections listed in their authorized allocations.');
        err.statusCode = 403;
        err.code = 'TEACHER_SCOPE_FORBIDDEN';
        throw err;
      }
      if (!department || typeof department !== 'string' || !department.trim()) {
        const err = new Error('department is required for section announcements.');
        err.statusCode = 400;
        err.code = 'MISSING_DEPARTMENT';
        throw err;
      }
      if (!year || typeof year !== 'string' || !year.trim()) {
        const err = new Error('year is required for section announcements.');
        err.statusCode = 400;
        err.code = 'MISSING_YEAR';
        throw err;
      }
      if (!section || typeof section !== 'string' || !section.trim()) {
        const err = new Error('section is required for section announcements.');
        err.statusCode = 400;
        err.code = 'MISSING_SECTION';
        throw err;
      }

      const cleanDept = department.trim();
      const cleanYear = year.trim();
      const cleanSec = section.trim();
      const isAllocated = await this.verifyTeacherAllocation(
        callerUid,
        cleanDept,
        cleanYear,
        cleanSec,
        trustedInstitution,
        profile.department || ''
      );
      if (!isAllocated) {
        const err = new Error(`Forbidden: You do not have an active authorized allocation for ${cleanDept} • ${cleanYear} • ${cleanSec}.`);
        err.statusCode = 403;
        err.code = 'UNAUTHORIZED_ALLOCATION';
        throw err;
      }
      targetDepartment = getCanonicalDepartment(cleanDept) || cleanDept;
      targetYear = cleanYear;
      targetSection = cleanSec;
    }

    const context = {
      cleanTitle,
      cleanContent,
      normalizedCategory,
      normalizedScope,
      trustedInstitution,
      targetDepartment,
      targetYear,
      targetSection,
      profile,
      role,
      sanitizedAttachments,
      totalInlineDecodedBytes
    };
    trustedPublishContexts.set(context, String(callerUid || '').trim());
    return context;
  }

  async createAnnouncement({
    callerUid,
    title,
    content,
    scopeType,
    department,
    year,
    section,
    priority = 'normal',
    category = 'general',
    attachments = [],
    serverUploadedAttachments = [],
    prevalidatedContext = null
  }) {
    const cleanCallerUid = String(callerUid || '').trim();
    const hasUploadedAttachments = Array.isArray(serverUploadedAttachments) && serverUploadedAttachments.length > 0;
    const canReusePrevalidatedContext =
      !hasUploadedAttachments &&
      prevalidatedContext &&
      typeof prevalidatedContext === 'object' &&
      trustedPublishContexts.get(prevalidatedContext) === cleanCallerUid;

    let writeAttempted = false;
    try {
      // Always perform fresh authorization and allocation revalidation immediately
      // before persistence whenever files were uploaded (prevents TOCTOU drift).
      // Only trust a WeakMap-verified server-generated context when no upload occurred.
      const ctx = canReusePrevalidatedContext
        ? prevalidatedContext
        : await this.validateAnnouncementPublishRequest({
            callerUid,
            title,
            content,
            scopeType,
            department,
            year,
            section,
            category,
            attachments
          });

      const mergedAttachments = [...ctx.sanitizedAttachments];
      let combinedInlineDecodedBytes = ctx.totalInlineDecodedBytes;

      // Merge server-validated multipart attachments enforcing combined count, inline limit, and ownership
      if (hasUploadedAttachments) {
        if (mergedAttachments.length + serverUploadedAttachments.length > MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT) {
          const err = new Error(`attachments cannot exceed ${MAX_ANNOUNCEMENT_ATTACHMENTS_COUNT} files.`);
          err.statusCode = 400;
          err.code = 'TOO_MANY_ATTACHMENTS';
          throw err;
        }
        for (const srvAtt of serverUploadedAttachments) {
          if (!srvAtt || typeof srvAtt !== 'object') continue;
          if (srvAtt.storageProvider === 'drive' && srvAtt.driveFileId) {
            const attOwner = typeof srvAtt.ownerUid === 'string' && srvAtt.ownerUid.trim()
              ? srvAtt.ownerUid.trim()
              : callerUid;
            if (attOwner !== callerUid) {
              const err = new Error('Forbidden: Attachment ownership does not match the announcement author.');
              err.statusCode = 403;
              err.code = 'ATTACHMENT_OWNERSHIP_MISMATCH';
              throw err;
            }
            mergedAttachments.push({
              id: String(srvAtt.id || `att_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`).trim(),
              name: sanitizeFileName(srvAtt.name || 'attachment', 'attachment'),
              size: Number.isFinite(srvAtt.size) && srvAtt.size >= 0 ? Math.floor(srvAtt.size) : 0,
              type: String(srvAtt.type || 'application/octet-stream').trim().toLowerCase(),
              storageProvider: 'drive',
              driveFileId: String(srvAtt.driveFileId).trim(),
              ownerUid: callerUid
            });
          } else if (srvAtt.storageProvider === 'inline' && typeof srvAtt.url === 'string') {
            const validated = validateAnnouncementAttachmentUrl(srvAtt.url, srvAtt.type);
            if (validated.isInline) {
              combinedInlineDecodedBytes += validated.decodedBytes;
              if (combinedInlineDecodedBytes > MAX_ANNOUNCEMENT_TOTAL_INLINE_BYTES) {
                const err = new Error('Total inline attachment payload exceeds maximum allowed limit (700 KB decoded).');
                err.statusCode = 400;
                err.code = 'ATTACHMENT_PAYLOAD_TOO_LARGE';
                throw err;
              }
            }
            mergedAttachments.push({
              id: String(srvAtt.id || `att_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`).trim(),
              name: sanitizeFileName(srvAtt.name || 'attachment', 'attachment'),
              size: Number.isFinite(srvAtt.size) && srvAtt.size >= 0 ? Math.floor(srvAtt.size) : 0,
              type: validated.type,
              storageProvider: 'inline',
              url: validated.url
            });
          }
        }
      }

      const announcementId = `ann_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const nowIso = new Date().toISOString();

      const finalizedAttachments = mergedAttachments.map((att) => {
        if (att.storageProvider === 'drive' && att.driveFileId) {
          return {
            ...att,
            url: `/api/announcements/${encodeURIComponent(announcementId)}/attachments/${encodeURIComponent(att.id)}/download`
          };
        }
        return att;
      });

      const announcement = {
        id: announcementId,
        title: ctx.cleanTitle,
        content: ctx.cleanContent,
        scopeType: ctx.normalizedScope,
        institution: ctx.trustedInstitution,
        department: ctx.targetDepartment,
        year: ctx.targetYear,
        section: ctx.targetSection,
        authorUid: callerUid,
        authorName: ctx.profile.name || (ctx.profile.email ? ctx.profile.email.split('@')[0] : 'Staff'),
        authorRole: ctx.role,
        authorEmail: ctx.profile.email || '',
        priority: priority === 'urgent' ? 'urgent' : 'normal',
        category: ctx.normalizedCategory,
        attachments: finalizedAttachments,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      const db = this.getDb();
      writeAttempted = true;
      await db.collection('announcements').doc(announcementId).set(announcement);

      return announcement;
    } catch (err) {
      if (!writeAttempted) {
        tagPreWriteError(err);
      } else if (err && typeof err === 'object') {
        err.persistenceAttempted = true;
        err.writeOutcomeAmbiguous = true;
      }
      throw err;
    }
  }

  /**
   * Checks whether an announcement is applicable to a specific academic scope
   * (e.g. when viewing a specific section in the academic hierarchy).
   *
   * Rules:
   * - If no academic scope parameters are supplied, all authorized announcements match.
   * - 'institution' scope announcements apply universally to all departments, years, and sections.
   * - 'branch' / 'department' announcements apply if the department matches (canonical-aware).
   * - 'year' announcements apply if department and year match.
   * - 'section' announcements apply if department, year, and section all match.
   *
   * @param {object} ann - Announcement document.
   * @param {object} [scope={}] - Target scope.
   * @param {string} [scope.department] - Department filter.
   * @param {string} [scope.year] - Year filter.
   * @param {string} [scope.section] - Section filter.
   * @returns {boolean}
   */
  isAnnouncementApplicableToScope(ann, { department, year, section } = {}) {
    if (!department && !year && !section) {
      return true;
    }
    const scopeType = ann?.scopeType;

    // Institution-wide announcements apply universally
    if (scopeType === 'institution') {
      return true;
    }

    // Branch / Department announcements
    if (scopeType === 'branch' || scopeType === 'department') {
      if (!department || !ann.department) return false;
      return isMatchingDepartment(ann.department, department);
    }

    // Department + Year announcements
    if (scopeType === 'year') {
      if (!department || !ann.department || !year || !ann.year) return false;
      return isMatchingDepartment(ann.department, department) && isMatchingYear(ann.year, year);
    }

    // Exact Section announcements
    if (scopeType === 'section') {
      if (!department || !ann.department || !year || !ann.year || !section || !ann.section) return false;
      return (
        isMatchingDepartment(ann.department, department) &&
        isMatchingYear(ann.year, year) &&
        isMatchingSection(ann.section, section)
      );
    }

    return false;
  }

  /**
   * Retrieves announcements accessible to the caller with authoritative server-side scoping
   * and pagination.
   *
   * Query parameters like department or section CANNOT expand scope beyond what the server profile permits.
   *
   * @param {object} params
   * @param {string} params.callerUid - Authenticated user ID.
   * @param {number|string} [params.page=1] - 1-indexed page number.
   * @param {number|string} [params.limit=50] - Number of items per page (max 100).
   * @param {string|Array<string>} [params.authorRole] - Optional filter for author role(s).
   * @param {string|Array<string>} [params.authorRoles] - Optional filter for author role(s).
   * @param {string} [params.department] - Optional target department filter for section views.
   * @param {string} [params.year] - Optional target year filter for section views.
   * @param {string} [params.section] - Optional target section filter for section views.
   * @returns {Promise<{ announcements: Array<object>, pagination: object }>}
   */
  async getAnnouncementsForUser({ callerUid, page = 1, limit = 50, authorRole, authorRoles, department, year, section }) {
    // 1. Load and validate server profile
    const profile = await this.getValidatedUserProfile(callerUid);
    const role = profile.role;
    const userInstitution = profile.institution;

    if (!userInstitution) {
      return {
        announcements: [],
        pagination: { page: 1, limit: 50, total: 0, totalPages: 0, hasMore: false }
      };
    }

    // 2. Sanitize pagination parameters
    const parsedPage = Math.max(1, parseInt(page, 10) || 1);
    const parsedLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
    const offset = (parsedPage - 1) * parsedLimit;

    // 3. For faculty, load active authorized allocations scoped strictly to trusted institution
    let teacherAllocations = [];
    if (role === 'faculty') {
      teacherAllocations = await this.getTeacherActiveAllocations(callerUid, userInstitution);
    }

    // Parse authorRoles filter if specified (e.g. 'director,hod' or ['director', 'hod'])
    const rawFilter = authorRole || authorRoles;
    let allowedRoles = null;
    if (rawFilter) {
      if (Array.isArray(rawFilter)) {
        allowedRoles = rawFilter.map(r => String(r).toLowerCase().trim()).filter(Boolean);
      } else if (typeof rawFilter === 'string') {
        allowedRoles = rawFilter.split(',').map(r => r.toLowerCase().trim()).filter(Boolean);
      }
    }

    // 4. Query announcements from Firestore strictly scoped to user's institution.
    //    Never falls back to an unrestricted collection.get() scan.
    const db = this.getDb();
    const coll = db.collection('announcements');
    if (typeof coll.where !== 'function') {
      const err = new Error('Database query interface unavailable. Announcements cannot be loaded safely.');
      err.statusCode = 503;
      err.code = 'QUERY_UNAVAILABLE';
      throw err;
    }

    let snap;
    try {
      snap = await coll.where('institution', '==', userInstitution).get();
    } catch (err) {
      console.error('[AnnouncementService] Scoped announcements query failed:', err?.code || err?.name || 'QUERY_FAILED');
      const wrapped = new Error('Failed to load announcements. Please try again.');
      wrapped.statusCode = 503;
      wrapped.code = 'QUERY_FAILED';
      throw wrapped;
    }

    const matched = [];

    if (snap && snap.forEach) {
      snap.forEach(docSnap => {
        const ann = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;
        if (!ann) return;
        ann.id = docSnap.id || ann.id;

        // Institution boundary is strictly enforced
        if (ann.institution !== userInstitution) return;

        // Scope check based on role
        if (this.isUserAuthorizedToRead(profile, ann, teacherAllocations)) {
          // If author role filter is specified, enforce trusted authorRole matching
          if (allowedRoles && allowedRoles.length > 0) {
            const annAuthorRole = String(ann.authorRole || '').toLowerCase().trim();
            const matchesRole = allowedRoles.some(filterRole => {
              if (filterRole === 'director' || filterRole === 'admin') {
                return annAuthorRole === 'director' || annAuthorRole === 'admin';
              }
              if (filterRole === 'hod' || filterRole === 'head_of_department') {
                return annAuthorRole === 'hod' || annAuthorRole === 'head_of_department' || annAuthorRole === 'head of department';
              }
              return annAuthorRole === filterRole;
            });
            if (!matchesRole) {
              return;
            }
          }

          // If academic scope is requested (e.g. hierarchy section view), filter to applicable scope
          if (!this.isAnnouncementApplicableToScope(ann, { department, year, section })) {
            return;
          }

          matched.push(ann);
        }
      });
    }

    // 5. Sort newest first with deterministic tie-breaker
    matched.sort((a, b) => {
      const timeA = normalizeAnnouncementTimestamp(a.createdAt);
      const timeB = normalizeAnnouncementTimestamp(b.createdAt);
      const timeDiff = timeB - timeA;
      if (timeDiff !== 0) return timeDiff;
      return String(b.id || '').localeCompare(String(a.id || ''));
    });

    // 6. Paginate results
    const total = matched.length;
    const paginated = matched.slice(offset, offset + parsedLimit);

    return {
      announcements: paginated,
      pagination: {
        page: parsedPage,
        limit: parsedLimit,
        total,
        totalPages: Math.ceil(total / parsedLimit) || 1,
        hasMore: offset + parsedLimit < total
      }
    };
  }

  /**
   * Specifically retrieves Director and HOD announcements for the dashboard,
   * enforcing server-side scoping and returning up to limit (default 4).
   *
   * @param {object} params
   * @param {string} params.callerUid - Authenticated user ID.
   * @param {number} [params.limit=4] - Max items to return.
   * @returns {Promise<{ announcements: Array<object>, pagination: object }>}
   */
  async getDashboardAnnouncements({ callerUid, limit = 4 }) {
    return this.getAnnouncementsForUser({
      callerUid,
      page: 1,
      limit,
      authorRoles: ['director', 'hod']
    });
  }

  /**
   * Retrieves a single announcement by ID, strictly enforcing that the caller
   * has authorized scope to view it.
   *
   * @param {object} params
   * @param {string} params.announcementId - Announcement doc ID.
   * @param {string} params.callerUid - Authenticated user ID.
   * @returns {Promise<object>} The announcement if in-scope.
   */
  async getAnnouncementById({ announcementId, callerUid }) {
    if (!announcementId || typeof announcementId !== 'string' || !announcementId.trim()) {
      const err = new Error('announcementId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }

    const profile = await this.getValidatedUserProfile(callerUid);
    const db = this.getDb();
    const docSnap = await db.collection('announcements').doc(announcementId.trim()).get();

    if (!docSnap.exists) {
      const err = new Error(`Announcement '${announcementId}' not found.`);
      err.statusCode = 404;
      err.code = 'ANNOUNCEMENT_NOT_FOUND';
      throw err;
    }

    const announcement = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;
    announcement.id = docSnap.id;

    let allocations = [];
    if (profile.role === 'faculty') {
      allocations = await this.getTeacherActiveAllocations(callerUid, profile.institution);
    }

    const isAuthorized = this.isUserAuthorizedToRead(profile, announcement, allocations);
    if (!isAuthorized) {
      const err = new Error('Forbidden: You are not authorized to view this announcement.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_SCOPE';
      throw err;
    }

    return announcement;
  }

  /**
   * Securely retrieves an announcement attachment binary (or safe external HTTPS redirect)
   * after enforcing the exact same authoritative read permissions as the announcement itself.
   */
  async getAnnouncementAttachment({ announcementId, attachmentId, callerUid }) {
    if (!attachmentId || typeof attachmentId !== 'string' || !attachmentId.trim()) {
      const err = new Error('attachmentId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }

    const announcement = await this.getAnnouncementById({ announcementId, callerUid });
    const list = Array.isArray(announcement.attachments) ? announcement.attachments : [];
    const targetId = attachmentId.trim();
    const att = list.find((a) => a && String(a.id) === targetId);
    if (!att) {
      const err = new Error(`Attachment '${attachmentId}' not found on announcement '${announcementId}'.`);
      err.statusCode = 404;
      err.code = 'ATTACHMENT_NOT_FOUND';
      throw err;
    }

    const safeName = sanitizeFileName(att.name || 'document.pdf', 'document.pdf');
    const mimeType = String(att.type || 'application/octet-stream').trim().toLowerCase();

    // 1. Drive-backed persistent attachment (ADR-4 Option B)
    if (att.storageProvider === 'drive' && att.driveFileId) {
      const announcementAuthorUid = typeof announcement.authorUid === 'string'
        ? announcement.authorUid.trim()
        : '';
      if (!announcementAuthorUid) {
        const err = new Error('Forbidden: Announcement attachment owner could not be verified.');
        err.statusCode = 403;
        err.code = 'INVALID_ATTACHMENT_OWNER';
        throw err;
      }

      const explicitAttOwner = typeof att.ownerUid === 'string' ? att.ownerUid.trim() : '';
      if (explicitAttOwner && explicitAttOwner !== announcementAuthorUid) {
        const err = new Error('Forbidden: Attachment ownership does not match the announcement author.');
        err.statusCode = 403;
        err.code = 'ATTACHMENT_OWNERSHIP_MISMATCH';
        throw err;
      }

      if (att.institution !== undefined && att.institution !== null && !isSameInstitution(announcement.institution, att.institution)) {
        const err = new Error('Forbidden: Attachment institution mismatch.');
        err.statusCode = 403;
        err.code = 'FORBIDDEN_INSTITUTION';
        throw err;
      }

      const ownerUid = explicitAttOwner || announcementAuthorUid;
      const db = this.getDb();
      const ownerSnap = await db.collection('users').doc(ownerUid).get();
      if (ownerSnap && ownerSnap.exists) {
        const ownerData = typeof ownerSnap.data === 'function' ? ownerSnap.data() : ownerSnap;
        if (!isSameInstitution(ownerData?.institution, announcement.institution)) {
          const err = new Error('Forbidden: Attachment publisher institution mismatch.');
          err.statusCode = 403;
          err.code = 'FORBIDDEN_INSTITUTION';
          throw err;
        }
      }

      const driveService = this.getDriveService();
      let accessToken;
      try {
        accessToken = await driveService.getValidAccessToken(ownerUid);
      } catch (authErr) {
        const err = new Error('Attachment storage is currently unavailable.');
        err.statusCode = authErr?.statusCode && authErr.statusCode >= 400 && authErr.statusCode < 500 ? authErr.statusCode : 424;
        err.code = authErr?.code === 'DRIVE_NOT_CONNECTED' ? 'DRIVE_NOT_CONNECTED' : 'ATTACHMENT_STORAGE_UNAVAILABLE';
        throw err;
      }

      let fileBuffer;
      try {
        fileBuffer = await driveService.downloadFile(att.driveFileId, accessToken);
      } catch {
        const err = new Error('Failed to retrieve announcement attachment.');
        err.statusCode = 502;
        err.code = 'ATTACHMENT_DOWNLOAD_FAILED';
        throw err;
      }

      return {
        fileBuffer,
        fileName: safeName,
        mimeType,
        size: fileBuffer.length
      };
    }

    // 2. Transitional inline base64 data URI attachment
    const rawUrl = typeof att.url === 'string' ? att.url.trim() : '';
    if (rawUrl.toLowerCase().startsWith('data:')) {
      const validated = validateAnnouncementAttachmentUrl(rawUrl, mimeType);
      const base64Part = validated.url.slice(validated.url.indexOf(',') + 1);
      const fileBuffer = Buffer.from(base64Part, 'base64');
      return {
        fileBuffer,
        fileName: safeName,
        mimeType: validated.type,
        size: fileBuffer.length
      };
    }

    // 3. Safe external HTTPS attachment URL (redirect instead of server-side fetch to prevent SSRF)
    if (rawUrl) {
      const validated = validateAnnouncementAttachmentUrl(rawUrl, mimeType);
      return {
        redirectUrl: validated.url,
        fileName: safeName,
        mimeType: validated.type
      };
    }

    const err = new Error(`Attachment '${attachmentId}' has no retrievable file content.`);
    err.statusCode = 404;
    err.code = 'ATTACHMENT_MISSING_CONTENT';
    throw err;
  }

  /**
   * Evaluates if a caller is authorized to read a specific announcement document.
   *
   * @param {object} profile - Caller's verified user profile.
   * @param {object} announcement - Stored announcement document.
   * @param {Array<object>} [teacherAllocations=[]] - Active allocations if caller is faculty.
   * @returns {boolean}
   */
  isUserAuthorizedToRead(profile, announcement, teacherAllocations = []) {
    if (!profile || !announcement) return false;

    // 1. Institution boundary: user and announcement must both have matching non-empty institution
    if (!isSameInstitution(profile.institution, announcement.institution)) {
      return false;
    }

    const role = profile.role;
    const scopeType = announcement.scopeType;

    // 2. Director: sees all announcements within their authorized institution
    if (role === 'director') {
      return true;
    }

    // 2b. HOD: sees all announcements within their authorized institution and department
    if (role === 'hod') {
      if (scopeType === 'institution') return true;
      if (announcement.department && profile.department && isMatchingDepartment(profile.department, announcement.department)) {
        return true;
      }
      return false;
    }

    // 3. Institution-wide announcement: visible to all active users in that institution
    if (scopeType === 'institution') {
      return true;
    }

    // 4. Department-wide / Branch announcement:
    // Visible if user's department matches via canonical department alias (or teacher has active allocation in dept)
    if (scopeType === 'branch' || scopeType === 'department') {
      if (profile.department && announcement.department && isMatchingDepartment(profile.department, announcement.department)) {
        return true;
      }
      if (role === 'faculty' && teacherAllocations.length > 0) {
        return teacherAllocations.some(alloc => {
          if (!isValidActiveAllocation(alloc, profile.uid, profile.institution)) return false;
          return alloc.department && announcement.department && isMatchingDepartment(alloc.department, announcement.department);
        });
      }
      return false;
    }

    // 5. Department + Year announcement:
    // Reaches all sections within that department and year
    if (scopeType === 'year') {
      if (role === 'student') {
        if (!profile.department || !announcement.department) return false;
        if (!isMatchingDepartment(profile.department, announcement.department)) return false;
        return isMatchingYear(profile.year, announcement.year);
      }

      if (role === 'faculty') {
        if (announcement.authorUid && announcement.authorUid === profile.uid) {
          return true;
        }
        if (profile.department && announcement.department && isMatchingDepartment(profile.department, announcement.department)) {
          if (profile.year && isMatchingYear(profile.year, announcement.year)) {
            return true;
          }
        }
        return teacherAllocations.some(alloc => {
          if (!isValidActiveAllocation(alloc, profile.uid, profile.institution)) return false;
          return isAllocationAuthorizedForScope(alloc, {
            teacherUid: profile.uid,
            institution: profile.institution,
            department: announcement.department,
            year: announcement.year,
            section: '',
            fallbackDepartment: profile.department || '',
            requireSection: false
          });
        });
      }

      return false;
    }

    // 6. Section announcement:
    // Reaches only that exact section
    if (scopeType === 'section') {
      if (role === 'student') {
        // Students can ONLY read announcements matching their exact institution, branch, year, and section
        if (!profile.department || !announcement.department) return false;
        if (!isMatchingDepartment(profile.department, announcement.department)) return false;

        if (!isMatchingYear(profile.year, announcement.year)) return false;

        return isMatchingSection(profile.section, announcement.section);
      }

      if (role === 'faculty') {
        // Teachers see section announcements if they are the author OR allocated to that section
        if (announcement.authorUid && announcement.authorUid === profile.uid) {
          return true;
        }

        return teacherAllocations.some(alloc => {
          if (!isValidActiveAllocation(alloc, profile.uid, profile.institution)) return false;
          return isAllocationAuthorizedForScope(alloc, {
            teacherUid: profile.uid,
            institution: profile.institution,
            department: announcement.department,
            year: announcement.year,
            section: announcement.section,
            fallbackDepartment: profile.department || '',
            requireSection: true
          });
        });
      }
    }

    return false;
  }
}

/**
 * Evaluates whether a role string represents a Director or HOD.
 *
 * @param {string} role - User or author role string.
 * @returns {boolean}
 */
export function isDirectorOrHodRole(role) {
  if (!role || typeof role !== 'string') return false;
  const r = role.toLowerCase().trim();
  return r === 'director' || r === 'admin' || r === 'hod' || r === 'head_of_department' || r === 'head of department';
}

/**
 * Evaluates whether an announcement document was published by a Director or HOD.
 *
 * @param {object} announcement
 * @returns {boolean}
 */
export function isDirectorOrHodAnnouncement(announcement) {
  if (!announcement) return false;
  return isDirectorOrHodRole(announcement.authorRole);
}

export const announcementService = new AnnouncementService();
export default announcementService;
