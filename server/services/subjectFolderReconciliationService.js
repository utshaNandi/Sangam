/**
 * Non-Destructive Google Drive Subject Folder Reconciliation & Legacy Migration Service.
 *
 * Hardened against independent review findings F-01, F-02, F-03, F-04, and F-10:
 * - F-01: ZERO unbounded full-collection scans on `faculty_subject_folders`.
 *         Uses single-teacher scoped query + targeted per-`driveFolderId` collision queries.
 * - F-02: Fail-closed permission & sharing verification for BOTH source folder (including
 *         bounded child file/subfolder inspection) AND destination root. Missing checker,
 *         missing `shared` boolean, missing `canMoveItemWithinDrive` capability, `UNVERIFIED`,
 *         `UNKNOWN`, `EXPOSED`, or truncated inspection ALL block migration.
 * - F-03: Physical migration requires an explicit server-verified `approval` object bound
 *         to `approvedByUid` (verified active whitelisted Director/Admin in matching institution),
 *         `teacherUid`, `subjectId`, `sourceFolderId`, `destinationRootId`, unique unused `opId`,
 *         and future `expiresAt`. Blocks legacy integrations missing `connectionGeneration` or
 *         `googleAccountId`. Revalidates identity, active account, institution, and active
 *         assignment both BEFORE and AFTER the Drive PATCH.
 * - F-04: Transaction-safe compare-and-set partial recovery checking recoverable `op.status`,
 *         exact `driveFolderId`, `expectedOpId`, `expectedLockToken`, `connectionGeneration`,
 *         `googleAccountId`, active assignment, and no foreign live lease.
 * - F-10: Strict post-move commit transaction rejecting missing, cleared, expired, or changed
 *         `folderLockToken`, changed `driveFolderId`, or superseded `migrationOperation.opId`.
 *
 * Preserves drive.file least-privilege scope, never modifies/revokes permissions, never copies
 * and deletes as a migration strategy, and never holds a Firestore transaction open during Drive I/O.
 */

import crypto from 'node:crypto';
import { driveSyncCache } from './driveSyncCache.js';
import { isSameInstitution } from '../utils/academicMatchers.js';
import { isAccountActive, assertStaffPreAuthorized } from '../utils/accountAuthz.js';

export const SUBJECT_FOLDER_STATES = Object.freeze({
  VALID_CURRENT_ROOT: 'VALID_CURRENT_ROOT',
  VALID_LEGACY_ROOT: 'VALID_LEGACY_ROOT',
  OUTDATED_METADATA_CURRENT_ROOT: 'OUTDATED_METADATA_CURRENT_ROOT',
  MISSING_MAPPING_VERIFIED_FOLDER: 'MISSING_MAPPING_VERIFIED_FOLDER',
  MISSING_MAPPING_NO_FOLDER: 'MISSING_MAPPING_NO_FOLDER',
  MISSING_PHYSICAL_FOLDER: 'MISSING_PHYSICAL_FOLDER',
  TRASHED_FOLDER: 'TRASHED_FOLDER',
  INACCESSIBLE_FOLDER: 'INACCESSIBLE_FOLDER',
  WRONG_GOOGLE_ACCOUNT: 'WRONG_GOOGLE_ACCOUNT',
  CONFLICTING_OWNERSHIP: 'CONFLICTING_OWNERSHIP',
  AMBIGUOUS_DUPLICATE_CANDIDATES: 'AMBIGUOUS_DUPLICATE_CANDIDATES',
  TEMPORARY_API_FAILURE: 'TEMPORARY_API_FAILURE'
});

export const RECONCILE_ACTIONS = Object.freeze({
  REUSE: 'REUSE',
  REPAIR_METADATA: 'REPAIR_METADATA',
  ADOPT_VERIFIED_FOLDER: 'ADOPT_VERIFIED_FOLDER',
  PROVISION_NEW: 'PROVISION_NEW',
  PROPOSE_MIGRATION: 'PROPOSE_MIGRATION',
  BLOCKED: 'BLOCKED',
  RETRY_LATER: 'RETRY_LATER'
});

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const MAX_CHILD_INSPECTION_ENTRIES = 100;
const MAX_CHILD_INSPECTION_DEPTH = 5;
const MIGRATION_LEASE_TTL_MS = 30000;
const RECOVERABLE_OP_STATUSES = new Set(['moving', 'recovery_required', 'failed_drive_move']);
const NON_SUBJECT_ROLES = new Set([
  'master',
  'user_created',
  'private_submission',
  'system_assignment',
  'system_study_materials'
]);

/**
 * Pure local formatter matching `subjectService.formatSubjectFolderName` without
 * introducing module coupling (resolves F-14).
 */
export function formatSubjectFolderName(subject) {
  if (!subject) return '';
  const name = (subject.name || '').trim();
  const code = (subject.code || '').trim().toUpperCase();
  if (code) {
    return `[${code}] ${name}`.trim();
  }
  return name;
}

function makeErr(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function sanitizeReason(codeOrErr) {
  if (!codeOrErr) return 'UNKNOWN';
  if (typeof codeOrErr === 'string') return codeOrErr.slice(0, 80);
  return String(codeOrErr.code || codeOrErr.name || 'ERROR').slice(0, 80);
}

function isTemporaryDriveError(err) {
  if (!err) return false;
  return Boolean(
    err.isTemporary ||
    err.code === 'DRIVE_TEMPORARY_ERROR' ||
    err.code === 'DRIVE_TIMEOUT' ||
    err.code === 'DRIVE_MALFORMED_RESPONSE' ||
    err.code === 'FOLDER_ACCESS_AMBIGUOUS' ||
    err.statusCode === 429 ||
    err.statusCode === 502 ||
    err.statusCode === 503 ||
    err.statusCode === 504
  );
}

function isAuthError(err) {
  if (!err) return false;
  return Boolean(
    err.code === 'GOOGLE_AUTH_REVOKED' ||
    err.code === 'GOOGLE_ACCOUNT_MISMATCH' ||
    err.statusCode === 401
  );
}

function isAccessDeniedError(err) {
  if (!err) return false;
  return Boolean(
    err.code === 'DRIVE_ACCESS_DENIED' ||
    err.code === 'DRIVE_RESOURCE_GONE_UNCONFIRMED' ||
    err.ambiguous === true ||
    err.statusCode === 403 ||
    err.statusCode === 410
  );
}

function normalizeParents(meta) {
  return Array.isArray(meta?.parents) ? meta.parents.filter((p) => typeof p === 'string' && p.trim()) : null;
}

function isAuthoritativeSubjectFolder(meta, subjectId) {
  const props = meta?.appProperties || {};
  const role = String(props.sangamRole || '').trim();
  const markerSubId = String(props.subjectId || '').trim();
  if (NON_SUBJECT_ROLES.has(role)) return false;
  return role === 'system_subject' && (!markerSubId || markerSubId === String(subjectId));
}

function hasConflictingAppProperties(meta, subjectId) {
  const props = meta?.appProperties || {};
  const role = String(props.sangamRole || '').trim();
  const markerSubId = String(props.subjectId || '').trim();
  if (role && role !== 'system_subject') return true;
  if (markerSubId && markerSubId !== String(subjectId)) return true;
  return false;
}

/**
 * Targeted, non-enumerating collision check for a single Drive folder ID (F-01).
 * NEVER performs a full-collection scan and never exposes other faculty metadata.
 * Fails closed on database errors.
 */
export async function checkCrossOwnerFolderCollision({
  db,
  driveFolderId,
  teacherUid,
  subjectId,
  cache = null
}) {
  const cleanFolderId = String(driveFolderId || '').trim();
  if (!cleanFolderId || !db) {
    return { ok: true, conflict: false };
  }
  const cacheKey = cleanFolderId;
  let owners;
  if (cache && cache.has(cacheKey)) {
    owners = cache.get(cacheKey);
  } else {
    try {
      const snap = await db.collection('faculty_subject_folders')
        .where('driveFolderId', '==', cleanFolderId)
        .get();
      owners = (snap?.docs || []).map((d) => {
        const data = d.data() || {};
        return {
          teacherUid: data.teacherUid || null,
          subjectId: data.subjectId || null
        };
      });
      if (cache) cache.set(cacheKey, owners);
    } catch (err) {
      return { ok: false, conflict: true, reason: sanitizeReason(err) || 'COLLISION_CHECK_FAILED' };
    }
  }
  const hasForeign = owners.some(
    (o) => o.teacherUid !== teacherUid || o.subjectId !== subjectId
  );
  if (hasForeign) {
    return { ok: true, conflict: true, reason: 'FOLDER_REFERENCED_BY_OTHER_MAPPING' };
  }
  return { ok: true, conflict: false };
}

/**
 * Lists matching non-trashed subfolders directly inside `parentFolderId` using exact name.
 * Never scans Drive globally and never treats incomplete pagination as proof of absence.
 */
async function findCandidateFoldersInParent(driveService, parentFolderId, folderName, accessToken) {
  if (typeof driveService.listFilesInFolder === 'function') {
    const entries = await driveService.listFilesInFolder(parentFolderId, accessToken);
    if (!Array.isArray(entries)) {
      throw makeErr(502, 'DRIVE_MALFORMED_RESPONSE', 'Incomplete folder listing response.');
    }
    if (entries.truncated === true) {
      throw makeErr(503, 'LISTING_INCOMPLETE', 'Folder listing was truncated; cannot assume absence.');
    }
    return entries.filter(
      (e) => e && e.mimeType === FOLDER_MIME && !e.trashed && String(e.name || '').trim() === folderName
    );
  }
  if (typeof driveService.findFolderByName === 'function') {
    const single = await driveService.findFolderByName(parentFolderId, folderName, accessToken);
    return single && single.id ? [single] : [];
  }
  return [];
}

/**
 * Verifies the teacher's canonical current coursework root folder from `faculty_storage_integrations`.
 * Never selects an alternate root by display name and never creates a new root during reconciliation.
 * Tolerates legacy connections lacking `connectionGeneration` for READ-ONLY inspection
 * (while flagging `hasLegacyMissingGeneration: true` so physical migrations fail closed under F-03).
 */
export async function verifyCanonicalCourseworkRoot({
  driveService,
  teacherUid,
  encryptionKey = null,
  expectedGoogleAccountId = null
}) {
  if (!driveService || !teacherUid) {
    return { ok: false, state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP, reason: 'INVALID_ARGS' };
  }

  let integration = null;
  try {
    integration = typeof driveService.getIntegration === 'function'
      ? await driveService.getIntegration(teacherUid)
      : null;
  } catch (err) {
    return { ok: false, state: SUBJECT_FOLDER_STATES.TEMPORARY_API_FAILURE, reason: sanitizeReason(err) };
  }

  if (!integration || integration.status !== 'connected') {
    return { ok: false, state: SUBJECT_FOLDER_STATES.INACCESSIBLE_FOLDER, reason: 'DRIVE_NOT_CONNECTED' };
  }

  const storedGoogleId = typeof integration.googleAccountId === 'string'
    ? integration.googleAccountId.trim()
    : '';
  if (expectedGoogleAccountId && storedGoogleId && storedGoogleId !== String(expectedGoogleAccountId).trim()) {
    return { ok: false, state: SUBJECT_FOLDER_STATES.WRONG_GOOGLE_ACCOUNT, reason: 'GOOGLE_ACCOUNT_MISMATCH' };
  }

  const currentRootId = integration.rootFolderId || integration.courseworkFolderId || null;
  if (!currentRootId || typeof currentRootId !== 'string') {
    return { ok: false, state: SUBJECT_FOLDER_STATES.MISSING_PHYSICAL_FOLDER, reason: 'ROOT_FOLDER_ID_MISSING' };
  }

  let accessToken;
  try {
    accessToken = await driveService.getValidAccessToken(teacherUid, encryptionKey);
  } catch (err) {
    if (isAuthError(err)) {
      return { ok: false, state: SUBJECT_FOLDER_STATES.WRONG_GOOGLE_ACCOUNT, reason: sanitizeReason(err) };
    }
    return { ok: false, state: SUBJECT_FOLDER_STATES.TEMPORARY_API_FAILURE, reason: sanitizeReason(err) };
  }

  let rootMeta;
  try {
    rootMeta = await driveService.getFileMetadata(currentRootId, accessToken);
  } catch (err) {
    if (isAuthError(err)) {
      return { ok: false, state: SUBJECT_FOLDER_STATES.WRONG_GOOGLE_ACCOUNT, reason: sanitizeReason(err) };
    }
    if (isAccessDeniedError(err)) {
      return { ok: false, state: SUBJECT_FOLDER_STATES.INACCESSIBLE_FOLDER, reason: sanitizeReason(err) };
    }
    if (isTemporaryDriveError(err)) {
      return { ok: false, state: SUBJECT_FOLDER_STATES.TEMPORARY_API_FAILURE, reason: sanitizeReason(err) };
    }
    return { ok: false, state: SUBJECT_FOLDER_STATES.INACCESSIBLE_FOLDER, reason: sanitizeReason(err) };
  }

  if (!rootMeta) {
    return { ok: false, state: SUBJECT_FOLDER_STATES.INACCESSIBLE_FOLDER, reason: 'ROOT_FOLDER_NOT_FOUND_OR_INACCESSIBLE' };
  }
  if (rootMeta.trashed) {
    return { ok: false, state: SUBJECT_FOLDER_STATES.TRASHED_FOLDER, reason: 'ROOT_FOLDER_TRASHED' };
  }
  if (rootMeta.mimeType && rootMeta.mimeType !== FOLDER_MIME) {
    return { ok: false, state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP, reason: 'ROOT_NOT_A_FOLDER' };
  }

  const hasLegacyMissingGeneration =
    integration.connectionGeneration === undefined || integration.connectionGeneration === null;

  return {
    ok: true,
    rootFolderId: currentRootId,
    rootFolderName: rootMeta.name || integration.rootFolderName || 'Sangam coursework',
    googleAccountId: storedGoogleId || null,
    connectionGeneration: hasLegacyMissingGeneration ? 0 : Number(integration.connectionGeneration),
    hasLegacyMissingGeneration,
    accessToken,
    integration
  };
}

/**
 * Strictly read-only, fail-closed evaluation of whether a verified legacy-root folder
 * can be safely relocated under `currentRootId` without altering permissions (F-02).
 */
export async function evaluateLegacyFolderMigrationSafety({
  db,
  driveService,
  teacherUid,
  subjectId,
  folderId,
  meta,
  currentRootId,
  expectedFolderName,
  accessToken
}) {
  const parents = normalizeParents(meta) || [];
  if (parents.length !== 1) {
    return { safe: false, reason: 'MULTI_OR_EMPTY_PARENT_UNSUPPORTED' };
  }
  const sourceParentId = parents[0];
  if (sourceParentId === currentRootId) {
    return { safe: false, reason: 'ALREADY_IN_CURRENT_ROOT' };
  }

  // Require positive capability proof
  if (!meta?.capabilities || meta.capabilities.canMoveItemWithinDrive !== true) {
    return { safe: false, reason: 'MOVE_CAPABILITY_MISSING_OR_DENIED' };
  }

  // Require explicit non-shared boolean (never assume missing boolean means private)
  if (typeof meta.shared !== 'boolean') {
    return { safe: false, reason: 'SHARING_METADATA_MISSING' };
  }
  if (meta.shared === true) {
    return { safe: false, reason: 'FOLDER_IS_SHARED_PERMISSION_CHANGE_RISK' };
  }

  // Fail closed if sharing exposure inspection is unavailable
  if (typeof driveService.checkFolderSharingExposure !== 'function') {
    return { safe: false, reason: 'PERMISSION_INSPECTION_UNSUPPORTED' };
  }

  // Verify source folder sharing exposure (must be positively VERIFIED_PRIVATE — supports real privacyState & test state)
  const isVerifiedPrivate = (exp) => Boolean(
    exp &&
    exp.checked === true &&
    exp.exposed !== true &&
    exp.verifiedPrivate !== false &&
    (exp.privacyState === 'VERIFIED_PRIVATE' || exp.state === 'VERIFIED_PRIVATE')
  );
  const isExposed = (exp) => Boolean(
    exp && (exp.exposed === true || exp.privacyState === 'EXPOSED' || exp.state === 'EXPOSED')
  );

  try {
    const exposure = await driveService.checkFolderSharingExposure(folderId, accessToken);
    if (!isVerifiedPrivate(exposure)) {
      return {
        safe: false,
        reason: isExposed(exposure)
          ? 'FOLDER_EXTERNALLY_SHARED'
          : 'PERMISSION_PRESERVATION_UNVERIFIED'
      };
    }
  } catch {
    return { safe: false, reason: 'PERMISSION_CHECK_FAILED' };
  }

  // Verify destination root sharing exposure (prevent moving private folder into shared root)
  try {
    const destExposure = await driveService.checkFolderSharingExposure(currentRootId, accessToken);
    if (!isVerifiedPrivate(destExposure)) {
      return {
        safe: false,
        reason: isExposed(destExposure)
          ? 'DESTINATION_ROOT_EXTERNALLY_SHARED'
          : 'DESTINATION_PERMISSION_UNVERIFIED'
      };
    }
  } catch {
    return { safe: false, reason: 'DESTINATION_PERMISSION_CHECK_FAILED' };
  }

  // Verify destination does not already contain a folder with the same exact name
  try {
    const destCandidates = await findCandidateFoldersInParent(driveService, currentRootId, expectedFolderName, accessToken);
    if (destCandidates.some((c) => c.id !== folderId)) {
      return { safe: false, reason: 'DESTINATION_ALREADY_HAS_MATCHING_FOLDER' };
    }
  } catch (err) {
    return { safe: false, reason: isTemporaryDriveError(err) ? 'DESTINATION_CHECK_TEMPORARY_ERROR' : 'DESTINATION_CHECK_FAILED' };
  }

  // Bounded child file/subfolder exposure inspection (never assumes inaccessible children are safe)
  let childFilesInspected = 0;
  let childFoldersInspected = 0;
  if (typeof driveService.listFilesInFolder === 'function') {
    const queue = [{ id: folderId, depth: 0 }];
    const visited = new Set([folderId]);
    let totalEntries = 0;

    while (queue.length > 0) {
      const current = queue.shift();
      if (current.depth > MAX_CHILD_INSPECTION_DEPTH) {
        return { safe: false, reason: 'CHILD_INSPECTION_DEPTH_EXCEEDED' };
      }

      let entries;
      try {
        entries = await driveService.listFilesInFolder(current.id, accessToken);
      } catch {
        return { safe: false, reason: 'CHILD_INSPECTION_FAILED' };
      }
      if (!Array.isArray(entries) || entries.truncated === true) {
        return { safe: false, reason: 'CHILD_LISTING_INCOMPLETE' };
      }

      for (const entry of entries) {
        if (!entry || !entry.id) {
          return { safe: false, reason: 'CHILD_METADATA_INCOMPLETE' };
        }
        totalEntries += 1;
        if (totalEntries > MAX_CHILD_INSPECTION_ENTRIES) {
          return { safe: false, reason: 'CHILD_INSPECTION_BUDGET_EXCEEDED' };
        }
        if (entry.shared === true) {
          return { safe: false, reason: 'CHILD_EXTERNALLY_SHARED' };
        }
        // Inspect child folder sharing explicitly
        if (entry.mimeType === FOLDER_MIME) {
          if (visited.has(entry.id)) continue;
          visited.add(entry.id);
          childFoldersInspected += 1;
          try {
            const childExp = await driveService.checkFolderSharingExposure(entry.id, accessToken);
            if (!isVerifiedPrivate(childExp)) {
              return { safe: false, reason: 'CHILD_PERMISSION_UNVERIFIED' };
            }
          } catch {
            return { safe: false, reason: 'CHILD_PERMISSION_CHECK_FAILED' };
          }
          queue.push({ id: entry.id, depth: current.depth + 1 });
        } else {
          childFilesInspected += 1;
          // For child files, verify explicit non-shared flag when inspecting metadata
          if (entry.shared === undefined && typeof driveService.getFileMetadata === 'function') {
            try {
              const childMeta = await driveService.getFileMetadata(entry.id, accessToken);
              if (!childMeta || childMeta.shared === true || typeof childMeta.shared !== 'boolean') {
                return { safe: false, reason: 'CHILD_FILE_SHARING_UNVERIFIED' };
              }
            } catch {
              return { safe: false, reason: 'CHILD_FILE_PERMISSION_CHECK_FAILED' };
            }
          }
        }
      }
    }
  } else {
    return { safe: false, reason: 'CHILD_INSPECTION_UNSUPPORTED' };
  }

  // Informational counts of referenced materials/assignments (scoped to teacher)
  let referencedMaterialsCount = 0;
  let referencedAssignmentsCount = 0;
  if (db) {
    try {
      const matSnap = await db.collection('study_materials')
        .where('teacherUid', '==', teacherUid)
        .where('subjectId', '==', subjectId)
        .get();
      referencedMaterialsCount = matSnap?.docs?.length || 0;
      const asgSnap = await db.collection('assignments')
        .where('teacherUid', '==', teacherUid)
        .get();
      referencedAssignmentsCount = (asgSnap?.docs || []).filter(
        (d) => d.data()?.subjectId === subjectId
      ).length;
    } catch {
      // Informational only; does not alter safety verdict
    }
  }

  return {
    safe: true,
    folderId,
    sourceParentId,
    destinationParentId: currentRootId,
    preservesFolderId: true,
    preservesFileIds: true,
    renamesFolder: false,
    childFilesInspected,
    childFoldersInspected,
    referencedMaterialsCount,
    referencedAssignmentsCount
  };
}

/**
 * Strictly read-only classifier for a single (teacherUid, subject) folder mapping.
 * Performs ZERO Drive or Firestore mutations and ZERO full-collection scans.
 */
export async function classifySubjectFolderMapping({
  db,
  driveService,
  teacherUid,
  teacherProfile = null,
  subject,
  mappingDoc = null,
  currentRootId,
  accessToken,
  allFolderMappingsByDriveId = null,
  collisionCache = null
}) {
  const cleanTeacherUid = String(teacherUid || '').trim();
  const cleanSubjectId = String(subject?.id || '').trim();
  const expectedFolderName = formatSubjectFolderName(subject);

  if (!cleanTeacherUid || !cleanSubjectId) {
    return {
      subjectId: cleanSubjectId || null,
      state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
      action: RECONCILE_ACTIONS.BLOCKED,
      reason: 'INVALID_SUBJECT_OR_TEACHER'
    };
  }

  if (teacherProfile?.institution && subject?.institution && !isSameInstitution(teacherProfile.institution, subject.institution)) {
    return {
      subjectId: cleanSubjectId,
      expectedFolderName,
      state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
      action: RECONCILE_ACTIONS.BLOCKED,
      reason: 'CROSS_INSTITUTION_CONFLICT'
    };
  }

  if (mappingDoc && mappingDoc.teacherUid && mappingDoc.teacherUid !== cleanTeacherUid) {
    return {
      subjectId: cleanSubjectId,
      expectedFolderName,
      driveFolderId: mappingDoc.driveFolderId || null,
      state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
      action: RECONCILE_ACTIONS.BLOCKED,
      reason: 'CROSS_FACULTY_MAPPING'
    };
  }

  const storedDriveFolderId = mappingDoc?.driveFolderId ? String(mappingDoc.driveFolderId).trim() : null;
  const storedRootFolderId = mappingDoc?.rootFolderId ? String(mappingDoc.rootFolderId).trim() : null;

  // Targeted cross-faculty / cross-subject collision check (F-01)
  if (storedDriveFolderId) {
    if (allFolderMappingsByDriveId) {
      const owners = allFolderMappingsByDriveId.get(storedDriveFolderId) || [];
      if (owners.some((o) => o.teacherUid !== cleanTeacherUid || o.subjectId !== cleanSubjectId)) {
        return {
          subjectId: cleanSubjectId,
          expectedFolderName,
          driveFolderId: storedDriveFolderId,
          state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
          action: RECONCILE_ACTIONS.BLOCKED,
          reason: 'FOLDER_REFERENCED_BY_OTHER_MAPPING'
        };
      }
    } else if (db) {
      const collision = await checkCrossOwnerFolderCollision({
        db,
        driveFolderId: storedDriveFolderId,
        teacherUid: cleanTeacherUid,
        subjectId: cleanSubjectId,
        cache: collisionCache
      });
      if (!collision.ok || collision.conflict) {
        return {
          subjectId: cleanSubjectId,
          expectedFolderName,
          driveFolderId: storedDriveFolderId,
          state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
          action: RECONCILE_ACTIONS.BLOCKED,
          reason: collision.reason || 'FOLDER_REFERENCED_BY_OTHER_MAPPING'
        };
      }
    }
  }

  if (storedDriveFolderId) {
    if (mappingDoc?.status === 'revoked') {
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        driveFolderId: storedDriveFolderId,
        storedRootFolderId,
        state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
        action: RECONCILE_ACTIONS.BLOCKED,
        reason: 'MAPPING_REVOKED'
      };
    }

    let meta;
    try {
      meta = await driveService.getFileMetadata(storedDriveFolderId, accessToken);
    } catch (err) {
      if (isAuthError(err)) {
        return {
          subjectId: cleanSubjectId,
          expectedFolderName,
          driveFolderId: storedDriveFolderId,
          storedRootFolderId,
          state: SUBJECT_FOLDER_STATES.WRONG_GOOGLE_ACCOUNT,
          action: RECONCILE_ACTIONS.BLOCKED,
          reason: sanitizeReason(err)
        };
      }
      if (isTemporaryDriveError(err)) {
        return {
          subjectId: cleanSubjectId,
          expectedFolderName,
          driveFolderId: storedDriveFolderId,
          storedRootFolderId,
          state: SUBJECT_FOLDER_STATES.TEMPORARY_API_FAILURE,
          action: RECONCILE_ACTIONS.RETRY_LATER,
          reason: sanitizeReason(err)
        };
      }
      if (isAccessDeniedError(err)) {
        return {
          subjectId: cleanSubjectId,
          expectedFolderName,
          driveFolderId: storedDriveFolderId,
          storedRootFolderId,
          state: SUBJECT_FOLDER_STATES.INACCESSIBLE_FOLDER,
          action: RECONCILE_ACTIONS.BLOCKED,
          reason: sanitizeReason(err)
        };
      }
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        driveFolderId: storedDriveFolderId,
        storedRootFolderId,
        state: SUBJECT_FOLDER_STATES.TEMPORARY_API_FAILURE,
        action: RECONCILE_ACTIONS.RETRY_LATER,
        reason: sanitizeReason(err)
      };
    }

    if (!meta) {
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        driveFolderId: storedDriveFolderId,
        storedRootFolderId,
        currentRootFolderId: currentRootId,
        state: SUBJECT_FOLDER_STATES.INACCESSIBLE_FOLDER,
        action: RECONCILE_ACTIONS.BLOCKED,
        reason: 'FOLDER_NOT_VISIBLE_OR_MISSING'
      };
    }

    if (meta.trashed) {
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        driveFolderId: storedDriveFolderId,
        storedRootFolderId,
        currentRootFolderId: currentRootId,
        driveFolderName: meta.name || expectedFolderName,
        state: SUBJECT_FOLDER_STATES.TRASHED_FOLDER,
        action: RECONCILE_ACTIONS.BLOCKED,
        reason: 'FOLDER_TRASHED'
      };
    }

    if (meta.mimeType && meta.mimeType !== FOLDER_MIME) {
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        driveFolderId: storedDriveFolderId,
        state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
        action: RECONCILE_ACTIONS.BLOCKED,
        reason: 'MAPPED_ID_NOT_A_FOLDER'
      };
    }

    if (hasConflictingAppProperties(meta, cleanSubjectId)) {
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        driveFolderId: storedDriveFolderId,
        state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
        action: RECONCILE_ACTIONS.BLOCKED,
        reason: 'APP_PROPERTIES_CONFLICT'
      };
    }

    const parents = normalizeParents(meta);
    const inCurrentRoot = parents !== null && parents.includes(currentRootId);
    const missingLegacyCategory = mappingDoc?.folderCategory !== 'SYSTEM_SUBJECT';
    const rootMetadataMismatch = !storedRootFolderId || storedRootFolderId !== currentRootId;

    if (inCurrentRoot) {
      if (missingLegacyCategory || rootMetadataMismatch) {
        return {
          subjectId: cleanSubjectId,
          expectedFolderName,
          driveFolderId: storedDriveFolderId,
          driveFolderName: meta.name || expectedFolderName,
          storedRootFolderId,
          currentRootFolderId: currentRootId,
          actualParents: parents,
          missingLegacyCategory,
          rootMetadataMismatch,
          state: SUBJECT_FOLDER_STATES.OUTDATED_METADATA_CURRENT_ROOT,
          action: RECONCILE_ACTIONS.REPAIR_METADATA,
          reason: rootMetadataMismatch ? 'OUTDATED_ROOT_METADATA' : 'MISSING_FOLDER_CATEGORY'
        };
      }
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        driveFolderId: storedDriveFolderId,
        driveFolderName: meta.name || expectedFolderName,
        storedRootFolderId,
        currentRootFolderId: currentRootId,
        actualParents: parents,
        state: SUBJECT_FOLDER_STATES.VALID_CURRENT_ROOT,
        action: RECONCILE_ACTIONS.REUSE,
        reason: 'OK'
      };
    }

    if (parents !== null && !inCurrentRoot) {
      const migrationCheck = await evaluateLegacyFolderMigrationSafety({
        db,
        driveService,
        teacherUid: cleanTeacherUid,
        subjectId: cleanSubjectId,
        folderId: storedDriveFolderId,
        meta,
        currentRootId,
        expectedFolderName,
        accessToken
      });
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        driveFolderId: storedDriveFolderId,
        driveFolderName: meta.name || expectedFolderName,
        storedRootFolderId,
        currentRootFolderId: currentRootId,
        actualParents: parents,
        missingLegacyCategory,
        state: SUBJECT_FOLDER_STATES.VALID_LEGACY_ROOT,
        action: migrationCheck.safe ? RECONCILE_ACTIONS.PROPOSE_MIGRATION : RECONCILE_ACTIONS.BLOCKED,
        reason: migrationCheck.safe ? 'LEGACY_ROOT_RELOCATION_CANDIDATE' : migrationCheck.reason,
        migrationPlan: migrationCheck
      };
    }

    return {
      subjectId: cleanSubjectId,
      expectedFolderName,
      driveFolderId: storedDriveFolderId,
      storedRootFolderId,
      currentRootFolderId: currentRootId,
      state: SUBJECT_FOLDER_STATES.INACCESSIBLE_FOLDER,
      action: RECONCILE_ACTIONS.BLOCKED,
      reason: 'PARENTS_METADATA_MISSING'
    };
  }

  let candidates = [];
  try {
    candidates = await findCandidateFoldersInParent(driveService, currentRootId, expectedFolderName, accessToken);
  } catch (err) {
    if (isAuthError(err)) {
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        currentRootFolderId: currentRootId,
        state: SUBJECT_FOLDER_STATES.WRONG_GOOGLE_ACCOUNT,
        action: RECONCILE_ACTIONS.BLOCKED,
        reason: sanitizeReason(err)
      };
    }
    if (isTemporaryDriveError(err)) {
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        currentRootFolderId: currentRootId,
        state: SUBJECT_FOLDER_STATES.TEMPORARY_API_FAILURE,
        action: RECONCILE_ACTIONS.RETRY_LATER,
        reason: sanitizeReason(err)
      };
    }
    return {
      subjectId: cleanSubjectId,
      expectedFolderName,
      currentRootFolderId: currentRootId,
      state: SUBJECT_FOLDER_STATES.INACCESSIBLE_FOLDER,
      action: RECONCILE_ACTIONS.BLOCKED,
      reason: sanitizeReason(err)
    };
  }

  if (candidates.length > 1) {
    return {
      subjectId: cleanSubjectId,
      expectedFolderName,
      currentRootFolderId: currentRootId,
      candidateCount: candidates.length,
      candidateIds: candidates.map((c) => c.id),
      state: SUBJECT_FOLDER_STATES.AMBIGUOUS_DUPLICATE_CANDIDATES,
      action: RECONCILE_ACTIONS.BLOCKED,
      reason: 'MULTIPLE_MATCHING_FOLDERS_IN_ROOT'
    };
  }

  if (candidates.length === 1) {
    const candidate = candidates[0];
    if (allFolderMappingsByDriveId) {
      const owners = allFolderMappingsByDriveId.get(candidate.id) || [];
      if (owners.some((o) => o.teacherUid !== cleanTeacherUid || o.subjectId !== cleanSubjectId)) {
        return {
          subjectId: cleanSubjectId,
          expectedFolderName,
          driveFolderId: candidate.id,
          currentRootFolderId: currentRootId,
          state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
          action: RECONCILE_ACTIONS.BLOCKED,
          reason: 'CANDIDATE_CLAIMED_BY_OTHER_MAPPING'
        };
      }
    } else if (db) {
      const collision = await checkCrossOwnerFolderCollision({
        db,
        driveFolderId: candidate.id,
        teacherUid: cleanTeacherUid,
        subjectId: cleanSubjectId,
        cache: collisionCache
      });
      if (!collision.ok || collision.conflict) {
        return {
          subjectId: cleanSubjectId,
          expectedFolderName,
          driveFolderId: candidate.id,
          currentRootFolderId: currentRootId,
          state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
          action: RECONCILE_ACTIONS.BLOCKED,
          reason: collision.reason || 'CANDIDATE_CLAIMED_BY_OTHER_MAPPING'
        };
      }
    }

    if (isAuthoritativeSubjectFolder(candidate, cleanSubjectId)) {
      return {
        subjectId: cleanSubjectId,
        expectedFolderName,
        driveFolderId: candidate.id,
        driveFolderName: candidate.name || expectedFolderName,
        currentRootFolderId: currentRootId,
        state: SUBJECT_FOLDER_STATES.MISSING_MAPPING_VERIFIED_FOLDER,
        action: RECONCILE_ACTIONS.ADOPT_VERIFIED_FOLDER,
        reason: 'VERIFIED_APP_PROPERTIES_MATCH'
      };
    }

    return {
      subjectId: cleanSubjectId,
      expectedFolderName,
      driveFolderId: candidate.id,
      driveFolderName: candidate.name || expectedFolderName,
      currentRootFolderId: currentRootId,
      state: SUBJECT_FOLDER_STATES.AMBIGUOUS_DUPLICATE_CANDIDATES,
      action: RECONCILE_ACTIONS.BLOCKED,
      reason: 'UNVERIFIED_NAME_ONLY_CANDIDATE'
    };
  }

  return {
    subjectId: cleanSubjectId,
    expectedFolderName,
    currentRootFolderId: currentRootId,
    state: SUBJECT_FOLDER_STATES.MISSING_MAPPING_NO_FOLDER,
    action: RECONCILE_ACTIONS.PROVISION_NEW,
    reason: 'NO_MAPPING_AND_NO_FOLDER_IN_ROOT'
  };
}

/**
 * Generates a read-only reconciliation plan for all active subjects of a teacher.
 * Scoped strictly to `teacherUid` + targeted collision lookups (ZERO full scans — F-01).
 * Defaults strictly to `dryRun: true` — performs ZERO mutations.
 */
export async function planTeacherSubjectFolderReconciliation({
  db,
  driveService,
  teacherUid,
  encryptionKey = null,
  expectedGoogleAccountId = null,
  dryRun = true
}) {
  if (!db || !driveService || !teacherUid) {
    throw makeErr(400, 'INVALID_ARGUMENTS', 'db, driveService, and teacherUid are required.');
  }
  if (dryRun !== true) {
    throw makeErr(403, 'DRY_RUN_REQUIRED', 'planTeacherSubjectFolderReconciliation is strictly read-only.');
  }

  const cleanTeacherUid = String(teacherUid).trim();
  const rootCheck = await verifyCanonicalCourseworkRoot({
    driveService,
    teacherUid: cleanTeacherUid,
    encryptionKey,
    expectedGoogleAccountId
  });

  if (!rootCheck.ok) {
    return {
      dryRun: true,
      teacherUid: cleanTeacherUid,
      rootValid: false,
      rootState: rootCheck.state,
      rootReason: rootCheck.reason,
      currentRootFolderId: null,
      items: [],
      summary: {
        total: 0,
        validCurrentRoot: 0,
        validLegacyRoot: 0,
        outdatedMetadata: 0,
        missingMappingVerified: 0,
        missingNoFolder: 0,
        blocked: 0,
        retryLater: 0
      }
    };
  }

  const teacherSnap = await db.collection('users').doc(cleanTeacherUid).get();
  const teacherProfile = teacherSnap?.exists ? (teacherSnap.data() || {}) : null;

  const assignmentsSnap = await db.collection('teacher_subject_assignments')
    .where('teacherUid', '==', cleanTeacherUid)
    .where('status', '==', 'active')
    .get();

  const distinctSubjectIds = [
    ...new Set((assignmentsSnap?.docs || []).map((d) => d.data()?.subjectId).filter(Boolean))
  ];

  // Scoped strictly to THIS teacher (eliminates F-01 full-collection scan!)
  const myMappingsSnap = await db.collection('faculty_subject_folders')
    .where('teacherUid', '==', cleanTeacherUid)
    .get();
  const myMappingsBySubjectId = new Map();
  for (const d of (myMappingsSnap?.docs || [])) {
    const data = d.data() || {};
    if (data.subjectId) {
      myMappingsBySubjectId.set(data.subjectId, { id: d.id, ...data });
    }
  }
  const collisionCache = new Map();

  const items = [];
  const summary = {
    total: 0,
    validCurrentRoot: 0,
    validLegacyRoot: 0,
    outdatedMetadata: 0,
    missingMappingVerified: 0,
    missingNoFolder: 0,
    blocked: 0,
    retryLater: 0
  };

  for (const subjectId of distinctSubjectIds) {
    summary.total += 1;
    const subSnap = await db.collection('subjects').doc(subjectId).get();
    if (!subSnap?.exists) {
      items.push({
        subjectId,
        state: SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP,
        action: RECONCILE_ACTIONS.BLOCKED,
        reason: 'SUBJECT_NOT_FOUND'
      });
      summary.blocked += 1;
      continue;
    }
    const subject = { id: subSnap.id, ...subSnap.data() };
    const mappingDoc = myMappingsBySubjectId.get(subjectId) || null;
    const item = await classifySubjectFolderMapping({
      db,
      driveService,
      teacherUid: cleanTeacherUid,
      teacherProfile,
      subject,
      mappingDoc,
      currentRootId: rootCheck.rootFolderId,
      accessToken: rootCheck.accessToken,
      collisionCache
    });
    items.push(item);

    if (item.state === SUBJECT_FOLDER_STATES.VALID_CURRENT_ROOT) summary.validCurrentRoot += 1;
    else if (item.state === SUBJECT_FOLDER_STATES.VALID_LEGACY_ROOT) summary.validLegacyRoot += 1;
    else if (item.state === SUBJECT_FOLDER_STATES.OUTDATED_METADATA_CURRENT_ROOT) summary.outdatedMetadata += 1;
    else if (item.state === SUBJECT_FOLDER_STATES.MISSING_MAPPING_VERIFIED_FOLDER) summary.missingMappingVerified += 1;
    else if (item.state === SUBJECT_FOLDER_STATES.MISSING_MAPPING_NO_FOLDER) summary.missingNoFolder += 1;
    else if (item.action === RECONCILE_ACTIONS.RETRY_LATER) summary.retryLater += 1;
    else summary.blocked += 1;
  }

  return {
    dryRun: true,
    teacherUid: cleanTeacherUid,
    rootValid: true,
    currentRootFolderId: rootCheck.rootFolderId,
    googleAccountId: rootCheck.googleAccountId,
    connectionGeneration: rootCheck.connectionGeneration,
    hasLegacyMissingGeneration: rootCheck.hasLegacyMissingGeneration,
    items,
    summary
  };
}

/**
 * Authoritatively verifies a migration approval object against Firestore (F-03).
 * Never trusts a bare boolean `approved: true` or unverified `approvedBy` string.
 */
async function verifyMigrationApproval({
  db,
  approval,
  teacherUid,
  subjectId,
  teacherInstitution,
  subjectInstitution
}) {
  if (!approval || typeof approval !== 'object' || approval.approved !== true) {
    throw makeErr(403, 'MIGRATION_APPROVAL_REQUIRED', 'Physical folder migration requires an explicit server-verified approval object.');
  }
  const opId = typeof approval.opId === 'string' ? approval.opId.trim() : '';
  const approvedByUid = typeof approval.approvedByUid === 'string' ? approval.approvedByUid.trim() : '';
  const expiresAtMs = approval.expiresAt ? Date.parse(String(approval.expiresAt)) : NaN;

  if (!opId || !approvedByUid) {
    throw makeErr(403, 'MIGRATION_APPROVAL_INVALID', 'Approval must include opId and approvedByUid.');
  }
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw makeErr(403, 'MIGRATION_APPROVAL_EXPIRED', 'Migration approval has expired or lacks a valid expiresAt.');
  }
  if (approval.teacherUid !== teacherUid || approval.subjectId !== subjectId) {
    throw makeErr(403, 'MIGRATION_APPROVAL_SCOPE_MISMATCH', 'Approval does not match target teacher and subject.');
  }

  const opSnap = await db.collection('users').doc(approvedByUid).get();
  if (!opSnap?.exists) {
    throw makeErr(403, 'MIGRATION_OPERATOR_NOT_FOUND', 'Approving operator account not found.');
  }
  const opUser = opSnap.data() || {};
  if (!isAccountActive(opUser)) {
    throw makeErr(403, 'MIGRATION_OPERATOR_INACTIVE', 'Approving operator account is not active.');
  }
  const opRole = String(opUser.role || '').toLowerCase().trim();
  if (opRole !== 'director' && opRole !== 'admin') {
    throw makeErr(403, 'MIGRATION_OPERATOR_FORBIDDEN', 'Only active Directors or Admins may approve physical folder migration.');
  }
  if (!isSameInstitution(opUser.institution, teacherInstitution) || !isSameInstitution(opUser.institution, subjectInstitution)) {
    throw makeErr(403, 'MIGRATION_CROSS_INSTITUTION', 'Approving operator belongs to another institution.');
  }

  await assertStaffPreAuthorized({
    db,
    email: opUser.email,
    requestedRole: 'director',
    message: 'Forbidden: Approving operator is not pre-authorized in staff whitelist.'
  });

  return {
    opId,
    approvedByUid,
    approvedByRole: opRole === 'admin' ? 'director' : opRole,
    expiresAt: new Date(expiresAtMs).toISOString()
  };
}

/**
 * Executes an EXPLICITLY APPROVED, SERVER-VERIFIED physical parent relocation for a single
 * legacy-root subject folder, preserving its Drive folder ID, child file IDs, and name.
 *
 * Strictly NOT exposed on any public or faculty HTTP endpoint.
 */
export async function executeApprovedSubjectFolderMigration({
  db,
  driveService,
  teacherUid,
  subjectId,
  approval = null,
  encryptionKey = null
}) {
  if (!db || !driveService || !teacherUid || !subjectId) {
    throw makeErr(400, 'INVALID_ARGUMENTS', 'db, driveService, teacherUid, and subjectId are required.');
  }
  if (typeof db.runTransaction !== 'function') {
    throw makeErr(503, 'TRANSACTION_REQUIRED', 'Transactional Firestore support is required for physical migration.');
  }

  const cleanTeacherUid = String(teacherUid).trim();
  const cleanSubjectId = String(subjectId).trim();
  const mappingDocId = `${cleanTeacherUid}_${cleanSubjectId}`;
  const mappingRef = db.collection('faculty_subject_folders').doc(mappingDocId);

  // 1. Validate target faculty & subject & active assignment
  const teacherSnap = await db.collection('users').doc(cleanTeacherUid).get();
  if (!teacherSnap?.exists) {
    throw makeErr(404, 'TEACHER_NOT_FOUND', 'Target faculty account not found.');
  }
  const teacherProfile = teacherSnap.data() || {};
  if (!isAccountActive(teacherProfile)) {
    throw makeErr(403, 'TEACHER_INACTIVE', 'Target faculty account is not active.');
  }

  const subSnap = await db.collection('subjects').doc(cleanSubjectId).get();
  if (!subSnap?.exists) {
    throw makeErr(404, 'SUBJECT_NOT_FOUND', `Subject '${cleanSubjectId}' not found.`);
  }
  const subject = { id: subSnap.id, ...subSnap.data() };
  if (!isSameInstitution(teacherProfile.institution, subject.institution)) {
    throw makeErr(403, 'CROSS_INSTITUTION_ACCESS', 'Faculty and subject belong to different institutions.');
  }

  // 2. Authoritatively verify operator approval (F-03)
  const verifiedApproval = await verifyMigrationApproval({
    db,
    approval,
    teacherUid: cleanTeacherUid,
    subjectId: cleanSubjectId,
    teacherInstitution: teacherProfile.institution,
    subjectInstitution: subject.institution
  });

  const activeAssignSnap = await db.collection('teacher_subject_assignments')
    .where('teacherUid', '==', cleanTeacherUid)
    .where('subjectId', '==', cleanSubjectId)
    .where('status', '==', 'active')
    .get();
  if (activeAssignSnap.empty) {
    throw makeErr(403, 'ASSIGNMENT_NOT_ACTIVE', 'Cannot migrate folder for an inactive or revoked assignment.');
  }

  // 3. Verify canonical root + strict non-legacy identity requirements (F-03)
  const rootCheck = await verifyCanonicalCourseworkRoot({
    driveService,
    teacherUid: cleanTeacherUid,
    encryptionKey
  });
  if (!rootCheck.ok) {
    throw makeErr(503, rootCheck.reason || 'ROOT_UNVERIFIED', 'Cannot migrate: current coursework root could not be verified.');
  }
  if (!rootCheck.googleAccountId || rootCheck.hasLegacyMissingGeneration) {
    throw makeErr(
      409,
      'LEGACY_IDENTITY_UNVERIFIED',
      'Cannot execute physical migration on a legacy connection missing googleAccountId or connectionGeneration.'
    );
  }
  if (approval.destinationRootId !== rootCheck.rootFolderId) {
    throw makeErr(403, 'MIGRATION_APPROVAL_SCOPE_MISMATCH', 'Approval destinationRootId does not match current authoritative root.');
  }

  // 4. Scoped single-mapping read + targeted collision check (ZERO full scan — F-01)
  const mappingSnap = await mappingRef.get();
  const mappingDoc = mappingSnap?.exists ? { id: mappingSnap.id, ...mappingSnap.data() } : null;
  if (!mappingDoc || !mappingDoc.driveFolderId) {
    throw makeErr(409, 'MIGRATION_BLOCKED', 'No existing subject folder mapping found to migrate.');
  }
  if (approval.sourceFolderId !== mappingDoc.driveFolderId) {
    throw makeErr(403, 'MIGRATION_APPROVAL_SCOPE_MISMATCH', 'Approval sourceFolderId does not match current mapped folder.');
  }
  const usedOpIds = Array.isArray(mappingDoc.usedMigrationOpIds) ? mappingDoc.usedMigrationOpIds : [];
  if (usedOpIds.includes(verifiedApproval.opId) || mappingDoc.migrationOperation?.opId === verifiedApproval.opId) {
    throw makeErr(409, 'MIGRATION_APPROVAL_REUSED', 'This migration approval opId has already been used.');
  }

  const collisionCache = new Map();
  const classification = await classifySubjectFolderMapping({
    db,
    driveService,
    teacherUid: cleanTeacherUid,
    teacherProfile,
    subject,
    mappingDoc,
    currentRootId: rootCheck.rootFolderId,
    accessToken: rootCheck.accessToken,
    collisionCache
  });

  if (classification.state === SUBJECT_FOLDER_STATES.VALID_CURRENT_ROOT) {
    return {
      status: 'already_migrated',
      driveFolderId: classification.driveFolderId,
      rootFolderId: rootCheck.rootFolderId,
      moved: false
    };
  }

  if (
    classification.state !== SUBJECT_FOLDER_STATES.VALID_LEGACY_ROOT ||
    classification.action !== RECONCILE_ACTIONS.PROPOSE_MIGRATION ||
    !classification.migrationPlan?.safe
  ) {
    throw makeErr(
      409,
      'MIGRATION_BLOCKED',
      `Migration blocked: ${classification.reason || classification.state}`
    );
  }

  const plan = classification.migrationPlan;
  const opId = verifiedApproval.opId;
  const lockToken = crypto.randomUUID();
  const startIso = new Date().toISOString();

  // 5. Acquire durable lease (no Drive network call inside transaction)
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(mappingRef);
    if (!snap.exists) {
      throw makeErr(409, 'MAPPING_CHANGED', 'Folder mapping disappeared before migration started.');
    }
    const curr = snap.data() || {};
    if (curr.driveFolderId !== plan.folderId) {
      throw makeErr(409, 'MAPPING_CHANGED', 'Folder mapping changed concurrently.');
    }
    if (curr.folderLockUntil && curr.folderLockUntil > Date.now()) {
      throw makeErr(409, 'MIGRATION_IN_PROGRESS', 'Another folder operation holds the lease.');
    }
    const currUsed = Array.isArray(curr.usedMigrationOpIds) ? curr.usedMigrationOpIds : [];
    if (currUsed.includes(opId) || curr.migrationOperation?.opId === opId) {
      throw makeErr(409, 'MIGRATION_APPROVAL_REUSED', 'This migration approval opId has already been used.');
    }
    tx.set(
      mappingRef,
      {
        folderLockUntil: Date.now() + MIGRATION_LEASE_TTL_MS,
        folderLockToken: lockToken,
        usedMigrationOpIds: [...currUsed.slice(-19), opId],
        migrationOperation: {
          opId,
          status: 'moving',
          approvedByUid: verifiedApproval.approvedByUid,
          teacherUid: cleanTeacherUid,
          subjectId: cleanSubjectId,
          institution: subject.institution,
          folderId: plan.folderId,
          previousParentId: plan.sourceParentId,
          previousRootFolderId: curr.rootFolderId || plan.sourceParentId,
          targetParentId: plan.destinationParentId,
          googleAccountId: rootCheck.googleAccountId,
          connectionGeneration: rootCheck.connectionGeneration,
          startedAt: startIso
        },
        updatedAt: startIso
      },
      { merge: true }
    );
  });

  // 6. Execute external Google Drive parent relocation (NO copy/delete, NO rename)
  try {
    await driveService.moveDriveEntry(
      plan.folderId,
      plan.destinationParentId,
      [plan.sourceParentId],
      rootCheck.accessToken
    );
  } catch (moveErr) {
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(mappingRef);
        const curr = snap.exists ? (snap.data() || {}) : {};
        if (curr.folderLockToken !== lockToken) return; // never wipe another worker's lock
        tx.set(
          mappingRef,
          {
            folderLockUntil: null,
            folderLockToken: null,
            migrationOperation: {
              ...(curr.migrationOperation || {}),
              opId,
              status: 'failed_drive_move',
              errorCode: sanitizeReason(moveErr),
              failedAt: new Date().toISOString()
            },
            updatedAt: new Date().toISOString()
          },
          { merge: true }
        );
      });
    } catch {
      // Preserve durable state safely
    }
    throw moveErr;
  }

  // 7. Post-move revalidation of identity, connection, active account, institution & assignment (F-03)
  const postIntegration = await driveService.getIntegration(cleanTeacherUid);
  const postGen = postIntegration?.connectionGeneration;
  const postGoogleId = typeof postIntegration?.googleAccountId === 'string' ? postIntegration.googleAccountId.trim() : '';
  const postRootId = postIntegration?.rootFolderId || postIntegration?.courseworkFolderId || null;
  const postTeacherSnap = await db.collection('users').doc(cleanTeacherUid).get();
  const postTeacher = postTeacherSnap?.exists ? (postTeacherSnap.data() || {}) : null;
  const postAssignSnap = await db.collection('teacher_subject_assignments')
    .where('teacherUid', '==', cleanTeacherUid)
    .where('subjectId', '==', cleanSubjectId)
    .where('status', '==', 'active')
    .get();

  let postMismatchReason = null;
  if (postIntegration?.status !== 'connected') postMismatchReason = 'CONNECTION_DISCONNECTED_DURING_MIGRATION';
  else if (postGen === undefined || postGen === null || Number(postGen) !== rootCheck.connectionGeneration) {
    postMismatchReason = 'CONNECTION_CHANGED_DURING_MIGRATION';
  } else if (!postGoogleId || postGoogleId !== rootCheck.googleAccountId) {
    postMismatchReason = 'GOOGLE_ACCOUNT_CHANGED_DURING_MIGRATION';
  } else if (postRootId !== rootCheck.rootFolderId) {
    postMismatchReason = 'ROOT_CHANGED_DURING_MIGRATION';
  } else if (!postTeacher || !isAccountActive(postTeacher) || !isSameInstitution(postTeacher.institution, subject.institution)) {
    postMismatchReason = 'FACULTY_AUTH_CHANGED_DURING_MIGRATION';
  } else if (postAssignSnap.empty) {
    postMismatchReason = 'ASSIGNMENT_REVOKED_DURING_MIGRATION';
  }

  if (postMismatchReason) {
    try {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(mappingRef);
        const curr = snap.exists ? (snap.data() || {}) : {};
        if (curr.folderLockToken !== lockToken) return;
        tx.set(
          mappingRef,
          {
            folderLockUntil: null,
            folderLockToken: null,
            migrationOperation: {
              ...(curr.migrationOperation || {}),
              opId,
              status: 'recovery_required',
              reason: postMismatchReason,
              updatedAt: new Date().toISOString()
            }
          },
          { merge: true }
        );
      });
    } catch {
      // Preserve durable state
    }
    throw makeErr(409, postMismatchReason, `Migration stopped after Drive move (${postMismatchReason}); recovery required.`, {
      recoveryContext: { opId, folderId: plan.folderId, previousParentId: plan.sourceParentId, targetParentId: plan.destinationParentId }
    });
  }

  // 8. Strict post-move commit transaction with exact token, expiry, opId & driveFolderId guards (F-10)
  const doneIso = new Date().toISOString();
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(mappingRef);
      if (!snap.exists) {
        throw makeErr(409, 'MAPPING_CHANGED', 'Folder mapping disappeared before commit.');
      }
      const curr = snap.data() || {};
      if (!curr.folderLockToken || curr.folderLockToken !== lockToken) {
        throw makeErr(409, 'LOCK_LOST', 'Migration lease token is missing or owned by another worker.');
      }
      if (!curr.folderLockUntil || curr.folderLockUntil <= Date.now()) {
        throw makeErr(409, 'LOCK_EXPIRED', 'Migration lease expired before Firestore commit.');
      }
      if (curr.migrationOperation?.opId !== opId || curr.migrationOperation?.status !== 'moving') {
        throw makeErr(409, 'OPERATION_SUPERSEDED', 'Migration operation was superseded before commit.');
      }
      if (curr.driveFolderId !== plan.folderId) {
        throw makeErr(409, 'MAPPING_CHANGED', 'Mapped driveFolderId changed concurrently.');
      }
      tx.set(
        mappingRef,
        {
          rootFolderId: plan.destinationParentId,
          folderCategory: 'SYSTEM_SUBJECT',
          status: 'active',
          folderLockUntil: null,
          folderLockToken: null,
          lastSyncAttemptAt: doneIso,
          lastSyncError: null,
          migrationOperation: {
            ...(curr.migrationOperation || {}),
            opId,
            status: 'completed',
            folderId: plan.folderId,
            previousParentId: plan.sourceParentId,
            targetParentId: plan.destinationParentId,
            completedAt: doneIso
          },
          updatedAt: doneIso
        },
        { merge: true }
      );
    });
  } catch (fsErr) {
    if (['LOCK_LOST', 'LOCK_EXPIRED', 'OPERATION_SUPERSEDED', 'MAPPING_CHANGED'].includes(fsErr?.code)) {
      throw fsErr;
    }
    throw makeErr(503, 'MIGRATION_FIRESTORE_COMMIT_FAILED', 'Drive relocation succeeded, but Firestore metadata update failed. Run recoverPartialSubjectFolderMigration().', {
      recoveryContext: { opId, folderId: plan.folderId, previousParentId: plan.sourceParentId, targetParentId: plan.destinationParentId }
    });
  }

  driveSyncCache.invalidateTeacher(cleanTeacherUid);
  return {
    status: 'migrated',
    opId,
    driveFolderId: plan.folderId,
    previousParentId: plan.sourceParentId,
    rootFolderId: plan.destinationParentId,
    moved: true,
    preservesFileIds: true
  };
}

/**
 * Transaction-safe compare-and-set recovery for an interrupted or partially committed
 * migration (F-04). Checks Drive `parents` OUTSIDE the Firestore transaction, then
 * commits atomically ONLY if recoverable preconditions remain satisfied.
 */
export async function recoverPartialSubjectFolderMigration({
  db,
  driveService,
  teacherUid,
  subjectId,
  expectedOpId = null,
  expectedLockToken = null,
  operatorUid = null,
  encryptionKey = null
}) {
  if (!db || !driveService || !teacherUid || !subjectId) {
    throw makeErr(400, 'INVALID_ARGUMENTS', 'db, driveService, teacherUid, and subjectId are required.');
  }
  if (typeof db.runTransaction !== 'function') {
    throw makeErr(503, 'TRANSACTION_REQUIRED', 'Transactional Firestore support is required for migration recovery.');
  }

  const cleanTeacherUid = String(teacherUid).trim();
  const cleanSubjectId = String(subjectId).trim();
  const mappingRef = db.collection('faculty_subject_folders').doc(`${cleanTeacherUid}_${cleanSubjectId}`);

  // Optional operator verification when called by a Director/Admin
  if (operatorUid) {
    const opSnap = await db.collection('users').doc(String(operatorUid).trim()).get();
    const opUser = opSnap?.exists ? (opSnap.data() || {}) : null;
    const opRole = String(opUser?.role || '').toLowerCase().trim();
    if (!opUser || !isAccountActive(opUser) || (opRole !== 'director' && opRole !== 'admin')) {
      return { status: 'blocked', recovered: false, reason: 'OPERATOR_UNAUTHORIZED' };
    }
    await assertStaffPreAuthorized({ db, email: opUser.email, requestedRole: 'director' });
  }

  const preSnap = await mappingRef.get();
  if (!preSnap?.exists) {
    return { status: 'no_mapping', recovered: false };
  }
  const preData = preSnap.data() || {};
  const preOp = preData.migrationOperation;
  if (!preOp || !preOp.folderId) {
    return { status: 'no_pending_operation', recovered: false };
  }
  if (preOp.status === 'completed' || preOp.status === 'completed_recovered' || preOp.status === 'aborted_at_source') {
    return { status: 'already_completed', recovered: false, opId: preOp.opId };
  }
  if (!RECOVERABLE_OP_STATUSES.has(preOp.status)) {
    return { status: 'blocked', recovered: false, reason: 'OPERATION_NOT_RECOVERABLE' };
  }
  if (expectedOpId && preOp.opId !== expectedOpId) {
    return { status: 'blocked', recovered: false, reason: 'OPERATION_SUPERSEDED' };
  }
  if (preData.driveFolderId !== preOp.folderId) {
    return { status: 'blocked', recovered: false, reason: 'MAPPING_FOLDER_ID_CHANGED' };
  }

  const rootCheck = await verifyCanonicalCourseworkRoot({ driveService, teacherUid: cleanTeacherUid, encryptionKey });
  if (!rootCheck.ok) {
    return { status: 'root_unverified', recovered: false, reason: rootCheck.reason };
  }
  if (preOp.googleAccountId && rootCheck.googleAccountId !== preOp.googleAccountId) {
    return { status: 'blocked', recovered: false, reason: 'GOOGLE_ACCOUNT_MISMATCH' };
  }
  if (preOp.connectionGeneration !== undefined && Number(preOp.connectionGeneration) !== rootCheck.connectionGeneration) {
    return { status: 'blocked', recovered: false, reason: 'CONNECTION_GENERATION_CHANGED' };
  }

  const activeAssignSnap = await db.collection('teacher_subject_assignments')
    .where('teacherUid', '==', cleanTeacherUid)
    .where('subjectId', '==', cleanSubjectId)
    .where('status', '==', 'active')
    .get();
  if (activeAssignSnap.empty) {
    return { status: 'blocked', recovered: false, reason: 'ASSIGNMENT_NOT_ACTIVE' };
  }

  // External Drive metadata inspection occurs strictly OUTSIDE the transaction
  const meta = await driveService.getFileMetadata(preOp.folderId, rootCheck.accessToken);
  if (!meta || meta.trashed) {
    return { status: 'folder_missing_or_trashed', recovered: false };
  }
  const parents = normalizeParents(meta) || [];
  const inTarget = parents.includes(preOp.targetParentId) && preOp.targetParentId === rootCheck.rootFolderId;
  const inSource = Boolean(preOp.previousParentId) && parents.includes(preOp.previousParentId);
  if (!inTarget && !inSource) {
    return { status: 'manual_review_required', recovered: false, actualParents: parents };
  }

  const nowIso = new Date().toISOString();
  const txResult = await db.runTransaction(async (tx) => {
    const snap = await tx.get(mappingRef);
    if (!snap.exists) {
      return { status: 'blocked', recovered: false, reason: 'MAPPING_DISAPPEARED' };
    }
    const curr = snap.data() || {};
    const currOp = curr.migrationOperation;
    if (!currOp || currOp.opId !== preOp.opId) {
      return { status: 'blocked', recovered: false, reason: 'OPERATION_SUPERSEDED' };
    }
    if (currOp.status === 'completed' || currOp.status === 'completed_recovered' || currOp.status === 'aborted_at_source') {
      return { status: 'already_completed', recovered: false, opId: currOp.opId };
    }
    if (!RECOVERABLE_OP_STATUSES.has(currOp.status)) {
      return { status: 'blocked', recovered: false, reason: 'OPERATION_NOT_RECOVERABLE' };
    }
    if (curr.teacherUid !== cleanTeacherUid || curr.subjectId !== cleanSubjectId) {
      return { status: 'blocked', recovered: false, reason: 'OWNERSHIP_CHANGED' };
    }
    if (curr.driveFolderId !== currOp.folderId) {
      return { status: 'blocked', recovered: false, reason: 'MAPPING_FOLDER_ID_CHANGED' };
    }
    if (expectedLockToken) {
      if (curr.folderLockToken !== expectedLockToken) {
        return { status: 'blocked', recovered: false, reason: 'LOCK_TOKEN_MISMATCH' };
      }
    } else if (curr.folderLockUntil && curr.folderLockUntil > Date.now() && curr.folderLockToken) {
      return { status: 'blocked', recovered: false, reason: 'LOCK_HELD_BY_OTHER' };
    }

    if (inTarget) {
      tx.set(
        mappingRef,
        {
          rootFolderId: currOp.targetParentId,
          folderCategory: 'SYSTEM_SUBJECT',
          status: 'active',
          folderLockUntil: null,
          folderLockToken: null,
          migrationOperation: { ...currOp, status: 'completed_recovered', recoveredAt: nowIso },
          updatedAt: nowIso
        },
        { merge: true }
      );
      return { status: 'recovered_to_target', recovered: true, driveFolderId: currOp.folderId, rootFolderId: currOp.targetParentId };
    }

    tx.set(
      mappingRef,
      {
        rootFolderId: currOp.previousRootFolderId || currOp.previousParentId,
        folderLockUntil: null,
        folderLockToken: null,
        migrationOperation: { ...currOp, status: 'aborted_at_source', recoveredAt: nowIso },
        updatedAt: nowIso
      },
      { merge: true }
    );
    return { status: 'recovered_at_source', recovered: true, driveFolderId: currOp.folderId, rootFolderId: currOp.previousParentId };
  });

  if (txResult.recovered && txResult.status === 'recovered_to_target') {
    driveSyncCache.invalidateTeacher(cleanTeacherUid);
  }
  return txResult;
}

export default {
  SUBJECT_FOLDER_STATES,
  RECONCILE_ACTIONS,
  formatSubjectFolderName,
  checkCrossOwnerFolderCollision,
  verifyCanonicalCourseworkRoot,
  evaluateLegacyFolderMigrationSafety,
  classifySubjectFolderMapping,
  planTeacherSubjectFolderReconciliation,
  executeApprovedSubjectFolderMigration,
  recoverPartialSubjectFolderMigration
};
