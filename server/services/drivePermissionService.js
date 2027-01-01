/**
 * Centralized Google Drive folder & file classification and permission enforcement.
 *
 * SECURITY INVARIANT:
 * Classification is derived strictly from authoritative server-side Firestore records
 * (never from folder display names, extensions alone, or client-supplied flags).
 */

export const FOLDER_CATEGORIES = Object.freeze({
  MASTER: 'MASTER',
  SYSTEM_SUBJECT: 'SYSTEM_SUBJECT',
  SYSTEM_ASSIGNMENT: 'SYSTEM_ASSIGNMENT',
  SYSTEM_STUDY_MATERIALS: 'SYSTEM_STUDY_MATERIALS',
  USER_CREATED: 'USER_CREATED',
  PRIVATE_SUBMISSION: 'PRIVATE_SUBMISSION',
  LEGACY_UNCLASSIFIED: 'LEGACY_UNCLASSIFIED'
});

export const FILE_CATEGORIES = Object.freeze({
  PRIVATE_SUBMISSION: 'PRIVATE_SUBMISSION',
  ASSIGNMENT_FILE: 'ASSIGNMENT_FILE',
  PUBLISHED_STUDY_MATERIAL: 'PUBLISHED_STUDY_MATERIAL',
  GENERAL_FILE: 'GENERAL_FILE'
});

function createDrivePermError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Classifies a Google Drive folder strictly using trusted Firestore metadata.
 *
 * Precedence:
 * 1. MASTER (`faculty_storage_integrations/{uid}.rootFolderId`)
 * 2. SYSTEM_SUBJECT (`faculty_subject_folders` matching `teacherUid` + `driveFolderId`, even if revoked!)
 * 3. PRIVATE_SUBMISSION (`drive_folders/{folderId}` with category `PRIVATE_SUBMISSION`)
 * 4. USER_CREATED (`drive_folders/{folderId}` with category `USER_CREATED` and matching `ownerTeacherUid`)
 * 5. LEGACY_UNCLASSIFIED (default fail-safe for unknown folders)
 */
export async function classifyFolder({ db, teacherUid, rootFolderId, folderId }) {
  if (!folderId) {
    return FOLDER_CATEGORIES.LEGACY_UNCLASSIFIED;
  }

  // 1. Canonical / legacy master folder check (exact ID, ignores renames/casing)
  if (rootFolderId && folderId === rootFolderId) {
    return FOLDER_CATEGORIES.MASTER;
  }

  try {
    // 2. System-generated subject & managed subfolder checks (protection persists even after status='revoked')
    const subSnap = await db.collection('faculty_subject_folders')
      .where('teacherUid', '==', teacherUid)
      .where('driveFolderId', '==', folderId)
      .get();
    if (subSnap && !subSnap.empty) {
      return FOLDER_CATEGORIES.SYSTEM_SUBJECT;
    }

    const asgSubSnap = await db.collection('faculty_subject_folders')
      .where('teacherUid', '==', teacherUid)
      .where('assignmentFolderId', '==', folderId)
      .get();
    if (asgSubSnap && !asgSubSnap.empty) {
      return FOLDER_CATEGORIES.SYSTEM_ASSIGNMENT;
    }

    const smSubSnap = await db.collection('faculty_subject_folders')
      .where('teacherUid', '==', teacherUid)
      .where('studyMaterialsFolderId', '==', folderId)
      .get();
    if (smSubSnap && !smSubSnap.empty) {
      return FOLDER_CATEGORIES.SYSTEM_STUDY_MATERIALS;
    }

    // 3-4. Explicit server-only drive_folders registry
    const regSnap = await db.collection('drive_folders').doc(folderId).get();
    if (regSnap && regSnap.exists) {
      const reg = regSnap.data() || {};
      if (reg.ownerTeacherUid && reg.ownerTeacherUid !== teacherUid) {
        throw createDrivePermError(403, 'CROSS_FACULTY_ACCESS_DENIED', 'Forbidden: Folder belongs to another faculty member.');
      }
      if (reg.folderCategory === FOLDER_CATEGORIES.PRIVATE_SUBMISSION) {
        return FOLDER_CATEGORIES.PRIVATE_SUBMISSION;
      }
      if (reg.folderCategory === FOLDER_CATEGORIES.MASTER) {
        return FOLDER_CATEGORIES.MASTER;
      }
      if (reg.folderCategory === FOLDER_CATEGORIES.SYSTEM_SUBJECT) {
        return FOLDER_CATEGORIES.SYSTEM_SUBJECT;
      }
      if (reg.folderCategory === FOLDER_CATEGORIES.SYSTEM_ASSIGNMENT) {
        return FOLDER_CATEGORIES.SYSTEM_ASSIGNMENT;
      }
      if (reg.folderCategory === FOLDER_CATEGORIES.SYSTEM_STUDY_MATERIALS) {
        return FOLDER_CATEGORIES.SYSTEM_STUDY_MATERIALS;
      }
      if (reg.folderCategory === FOLDER_CATEGORIES.USER_CREATED && reg.ownerTeacherUid === teacherUid) {
        return FOLDER_CATEGORIES.USER_CREATED;
      }
    }
  } catch (err) {
    if (err?.statusCode) throw err;
    throw createDrivePermError(503, 'CLASSIFICATION_UNAVAILABLE', 'Unable to verify folder classification safely.');
  }

  return FOLDER_CATEGORIES.LEGACY_UNCLASSIFIED;
}

/**
 * Throws a typed 403 error if a folder category is protected from rename/move/trash.
 */
export function assertFolderMutable(category, actionLabel = 'modify') {
  if (category === FOLDER_CATEGORIES.USER_CREATED) {
    return;
  }
  if (category === FOLDER_CATEGORIES.MASTER) {
    throw createDrivePermError(403, 'PROTECTED_MASTER_FOLDER', `Forbidden: Cannot ${actionLabel} the Sangam coursework master folder.`);
  }
  if (category === FOLDER_CATEGORIES.SYSTEM_SUBJECT) {
    throw createDrivePermError(403, 'PROTECTED_SUBJECT_FOLDER', `Forbidden: Cannot ${actionLabel} an automatically generated subject folder.`);
  }
  if (category === FOLDER_CATEGORIES.SYSTEM_ASSIGNMENT) {
    throw createDrivePermError(403, 'PROTECTED_ASSIGNMENT_FOLDER', `Forbidden: Cannot ${actionLabel} the managed Assignment folder.`);
  }
  if (category === FOLDER_CATEGORIES.SYSTEM_STUDY_MATERIALS) {
    throw createDrivePermError(403, 'PROTECTED_STUDY_MATERIALS_FOLDER', `Forbidden: Cannot ${actionLabel} the managed Study Materials folder.`);
  }
  if (category === FOLDER_CATEGORIES.PRIVATE_SUBMISSION) {
    throw createDrivePermError(403, 'PROTECTED_PRIVATE_SUBMISSION', `Forbidden: Cannot ${actionLabel} a private student submission folder.`);
  }
  throw createDrivePermError(403, 'UNKNOWN_RESOURCE_CLASSIFICATION', `Forbidden: Cannot ${actionLabel} an unclassified legacy folder.`);
}

/**
 * Classifies a Google Drive file strictly using trusted academic reference collections.
 * Fails closed (503) if any classification lookup fails.
 */
export async function classifyFile({ db, driveFileId }) {
  if (!driveFileId) {
    throw createDrivePermError(400, 'MISSING_FILE_ID', 'driveFileId is required.');
  }
  const cleanId = String(driveFileId).trim();

  try {
    // 1. O(1) indexed lookup in private_submission_file_refs (ARCH-01: bounded, zero array-contains)
    const refSnap = await db.collection('private_submission_file_refs').doc(cleanId).get();
    if (refSnap && refSnap.exists) {
      return FILE_CATEGORIES.PRIVATE_SUBMISSION;
    }

    const subSnap = await db.collection('submissions')
      .where('driveFileId', '==', cleanId)
      .get();
    if (subSnap && !subSnap.empty) {
      return FILE_CATEGORIES.PRIVATE_SUBMISSION;
    }

    const histSubSnap = await db.collection('submissions')
      .where('historicalDriveFileIds', 'array-contains', cleanId)
      .get();
    if (histSubSnap && !histSubSnap.empty) {
      return FILE_CATEGORIES.PRIVATE_SUBMISSION;
    }

    const asgSnap = await db.collection('assignments')
      .where('driveFileId', '==', cleanId)
      .get();
    if (asgSnap && !asgSnap.empty) {
      return FILE_CATEGORIES.ASSIGNMENT_FILE;
    }

    const matSnap = await db.collection('study_materials')
      .where('driveFileId', '==', cleanId)
      .get();
    if (matSnap && !matSnap.empty) {
      return FILE_CATEGORIES.PUBLISHED_STUDY_MATERIAL;
    }
  } catch (err) {
    if (err?.statusCode) throw err;
    throw createDrivePermError(503, 'PRIVACY_CLASSIFICATION_UNAVAILABLE', 'Unable to verify file academic references. Operation blocked safely.');
  }

  return FILE_CATEGORIES.GENERAL_FILE;
}

/**
 * Throws a typed error if a file is protected from general-purpose mutation.
 */
export function assertFileMutable(fileCategory, actionLabel = 'modify') {
  if (fileCategory === FILE_CATEGORIES.GENERAL_FILE) {
    return;
  }
  if (fileCategory === FILE_CATEGORIES.PRIVATE_SUBMISSION) {
    throw createDrivePermError(403, 'PROTECTED_PRIVATE_SUBMISSION', `Forbidden: Cannot ${actionLabel} a private student submission.`);
  }
  throw createDrivePermError(409, 'RESOURCE_IN_ACADEMIC_USE', `Conflict: Cannot ${actionLabel} a file currently referenced by an assignment or study material.`);
}

/**
 * Builds a single-batch map of all protected academic file IDs for a teacher
 * (used when verifying a custom folder subtree contains zero protected descendants).
 */
export async function getProtectedAcademicFileIdsForTeacher(db, teacherUid) {
  const ids = new Set();
  try {
    for (const coll of ['private_submission_file_refs', 'submissions', 'assignments', 'study_materials']) {
      const snap = await db.collection(coll)
        .where('teacherUid', '==', teacherUid)
        .get();
      for (const doc of (snap.docs || [])) {
        const data = typeof doc.data === 'function' ? doc.data() : doc;
        if (data && data.driveFileId) {
          ids.add(String(data.driveFileId));
        }
        if (data && Array.isArray(data.historicalDriveFileIds)) {
          for (const hid of data.historicalDriveFileIds) {
            if (hid) ids.add(String(hid));
          }
        }
      }
    }
    return ids;
  } catch {
    throw createDrivePermError(503, 'PRIVACY_CLASSIFICATION_UNAVAILABLE', 'Unable to verify descendant academic references. Deletion aborted safely.');
  }
}

/**
 * Candidate-specific O(K) lookup of protected private submission file references
 * (addresses PERF-10.6-REFSCAN without scanning all N historical refs for a teacher).
 * Uses bounded `db.getAll()` batches of up to 100 deterministic IDs.
 */
export async function getProtectedAcademicFileIdsForCandidates(db, teacherUid, candidateFileIds = [], { batchSize = 100 } = {}) {
  const uniqueIds = [...new Set(
    (candidateFileIds || []).map((id) => String(id || '').trim()).filter(Boolean)
  )];
  const protectedIds = new Set();
  if (uniqueIds.length === 0) return protectedIds;

  const size = Math.max(1, Math.min(Number(batchSize) || 100, 200));
  const refsCol = db.collection('private_submission_file_refs');

  try {
    for (let i = 0; i < uniqueIds.length; i += size) {
      const slice = uniqueIds.slice(i, i + size);
      const docRefs = slice.map((fid) => refsCol.doc(fid));
      let snaps;
      if (typeof db.getAll === 'function') {
        snaps = await db.getAll(...docRefs);
      } else {
        snaps = await Promise.all(docRefs.map((ref) => ref.get()));
      }
      for (const snap of (snaps || [])) {
        if (!snap?.exists) continue;
        const data = typeof snap.data === 'function' ? snap.data() : snap;
        // Fail-closed: protect if owned by this teacher OR if ownerTeacherUid/teacherUid is absent/mismatched
        if (!teacherUid || !data?.teacherUid || data.teacherUid === teacherUid || data.ownerTeacherUid === teacherUid) {
          protectedIds.add(String(snap.id || data?.driveFileId));
        }
      }
    }
    return protectedIds;
  } catch {
    throw createDrivePermError(503, 'PRIVACY_CLASSIFICATION_UNAVAILABLE', 'Unable to verify candidate academic references. Operation aborted safely.');
  }
}

export default {
  FOLDER_CATEGORIES,
  FILE_CATEGORIES,
  classifyFolder,
  assertFolderMutable,
  classifyFile,
  assertFileMutable,
  getProtectedAcademicFileIdsForTeacher,
  getProtectedAcademicFileIdsForCandidates
};
