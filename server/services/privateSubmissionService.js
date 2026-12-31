/**
 * Centralized resolver for the dedicated PRIVATE_SUBMISSION folder hierarchy:
 *
 *   Sangam coursework/
 *     _Sangam Submissions/                 [PRIVATE_SUBMISSION, scopeKey='root']
 *       <Subject> [<subjectKey>]/          [PRIVATE_SUBMISSION, scopeKey='subj:<key>']
 *         <Assignment> [<assignmentId>]/   [PRIVATE_SUBMISSION, scopeKey='asg:<id>']
 *
 * SAFETY:
 * - Zero student PII in folder names or Drive appProperties.
 * - Immediately registers every created folder in `drive_folders` with
 *   `folderCategory: 'PRIVATE_SUBMISSION'`.
 * - Non-colliding keys prevent identically named subjects/assignments from merging.
 * - Never duplicates on retry (checks Firestore registry, then Drive by name).
 */

import crypto from 'node:crypto';
import { FOLDER_CATEGORIES } from './drivePermissionService.js';

export const PRIVATE_SUBMISSIONS_ROOT_NAME = '_Sangam Submissions';

function sanitizeLabel(raw, fallback = 'General', maxLen = 40) {
  const cleaned = String(raw || fallback)
    .replace(/[\\/:*?"<>|\0]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || fallback).slice(0, maxLen);
}

function shortStableKey(raw) {
  return crypto.createHash('sha256').update(String(raw || 'default')).digest('hex').slice(0, 8);
}

/**
 * Ensures a single level of the private submission hierarchy exists and is registered
 * in Firestore `drive_folders` as PRIVATE_SUBMISSION.
 */
async function ensurePrivateLevel({
  db,
  driveService,
  teacherUid,
  googleAccountId,
  institution,
  rootFolderId,
  parentFolderId,
  scopeKey,
  folderName,
  scopeLevel,
  subjectId = null,
  assignmentId = null,
  accessToken
}) {
  // 1. Look up existing registry record for this teacher + scopeKey
  const regSnap = await db.collection('drive_folders')
    .where('ownerTeacherUid', '==', teacherUid)
    .where('folderCategory', '==', FOLDER_CATEGORIES.PRIVATE_SUBMISSION)
    .get();

  const existingDoc = (regSnap.docs || []).find((d) => {
    const data = typeof d.data === 'function' ? d.data() : d;
    return data && data.privateScopeKey === scopeKey && data.rootFolderId === rootFolderId;
  });

  if (existingDoc) {
    const data = existingDoc.data();
    const fid = data.driveFolderId || existingDoc.id;
    // Verify folder is still active if metadata API available
    try {
      const meta = await driveService.getFileMetadata(fid, accessToken);
      if (meta && !meta.trashed) {
        return fid;
      }
      if (meta?.ambiguous) {
        const err = new Error('Private submission folder could not be verified. Preserving existing binding.');
        err.statusCode = 503;
        err.code = 'FOLDER_ACCESS_AMBIGUOUS';
        throw err;
      }
    } catch (verifyErr) {
      if (verifyErr?.code === 'FOLDER_ACCESS_AMBIGUOUS' || verifyErr?.statusCode === 401 || verifyErr?.statusCode === 429 || verifyErr?.statusCode >= 500) {
        throw verifyErr;
      }
    }
  }

  // 2. Discover existing non-trashed folder by exact name under parent (handles prior Drive-ok / DB-fail)
  let folderId = null;
  if (typeof driveService.findFolderByName === 'function') {
    const found = await driveService.findFolderByName(parentFolderId, folderName, accessToken);
    if (found && found.id) {
      folderId = found.id;
    }
  }

  // 3. Create subfolder if still missing (non-PII appProperties only)
  if (!folderId) {
    const created = await driveService.createSubfolder(
      parentFolderId,
      folderName,
      accessToken,
      `Sangam private submissions (${scopeLevel})`,
      {
        appProperties: {
          sangamRole: 'private_submission',
          scopeLevel
        }
      }
    );
    if (!created || !created.id) {
      throw new Error(`Failed to create private submission folder (${scopeLevel}).`);
    }
    folderId = created.id;
  }

  // 4. Register immediately in server-only `drive_folders` collection
  const nowIso = new Date().toISOString();
  const record = {
    driveFolderId: folderId,
    parentFolderId,
    ownerTeacherUid: teacherUid,
    institution: institution || '',
    googleAccountId: googleAccountId || null,
    rootFolderId,
    folderCategory: FOLDER_CATEGORIES.PRIVATE_SUBMISSION,
    privateScopeKey: scopeKey,
    scopeLevel,
    subjectId: subjectId || null,
    assignmentId: assignmentId || null,
    createdBy: 'system_submissions',
    createdAt: nowIso,
    updatedAt: nowIso,
    lifecycleStatus: 'active'
  };
  await db.collection('drive_folders').doc(folderId).set(record, { merge: true });
  return folderId;
}

/**
 * Resolves the protected destination folder for a student submission:
 *   <rootFolderId> / _Sangam Submissions / <Subject> [<key>] / <Title> [<assignmentId>]
 */
export async function resolvePrivateSubmissionFolder({
  db,
  driveService,
  teacherUid,
  googleAccountId,
  institution,
  rootFolderId,
  assignment,
  accessToken
}) {
  const privRootId = await ensurePrivateLevel({
    db,
    driveService,
    teacherUid,
    googleAccountId,
    institution,
    rootFolderId,
    parentFolderId: rootFolderId,
    scopeKey: 'root',
    folderName: PRIVATE_SUBMISSIONS_ROOT_NAME,
    scopeLevel: 'root',
    accessToken
  });

  const subjectLabel = sanitizeLabel(assignment?.subject || assignment?.department || 'General', 'General', 40);
  const stableSubjectIdentity = assignment?.subjectId || `${assignment?.institution || institution}|${assignment?.department || ''}|${assignment?.subject || 'General'}`;
  const subjectKey = shortStableKey(stableSubjectIdentity);
  const subjectFolderName = `${subjectLabel} [${subjectKey}]`;

  const privSubjectId = await ensurePrivateLevel({
    db,
    driveService,
    teacherUid,
    googleAccountId,
    institution,
    rootFolderId,
    parentFolderId: privRootId,
    scopeKey: `subj:${subjectKey}`,
    folderName: subjectFolderName,
    scopeLevel: 'subject',
    subjectId: assignment?.subjectId || null,
    accessToken
  });

  const asgId = String(assignment?.id || '').trim();
  const asgLabel = sanitizeLabel(assignment?.title || 'Assignment', 'Assignment', 40);
  const asgFolderName = `${asgLabel} [${asgId}]`;

  const privAssignmentId = await ensurePrivateLevel({
    db,
    driveService,
    teacherUid,
    googleAccountId,
    institution,
    rootFolderId,
    parentFolderId: privSubjectId,
    scopeKey: `asg:${asgId}`,
    folderName: asgFolderName,
    scopeLevel: 'assignment',
    subjectId: assignment?.subjectId || null,
    assignmentId: asgId,
    accessToken
  });

  return {
    folderId: privAssignmentId,
    privateRootFolderId: privRootId,
    privateSubjectFolderId: privSubjectId
  };
}

/**
 * Single scoped query returning all PRIVATE_SUBMISSION folder IDs owned by a teacher.
 */
export async function getPrivateSubmissionFolderIdsForTeacher(db, teacherUid) {
  const ids = new Set();
  try {
    const snap = await db.collection('drive_folders')
      .where('ownerTeacherUid', '==', teacherUid)
      .where('folderCategory', '==', FOLDER_CATEGORIES.PRIVATE_SUBMISSION)
      .get();
    for (const d of (snap.docs || [])) {
      const data = typeof d.data === 'function' ? d.data() : d;
      if (data?.driveFolderId) ids.add(String(data.driveFolderId));
      else if (d.id) ids.add(String(d.id));
    }
    return ids;
  } catch {
    const err = new Error('Unable to verify private submission folders. Listing aborted safely.');
    err.statusCode = 503;
    err.code = 'PRIVACY_CLASSIFICATION_UNAVAILABLE';
    throw err;
  }
}

export default {
  PRIVATE_SUBMISSIONS_ROOT_NAME,
  resolvePrivateSubmissionFolder,
  getPrivateSubmissionFolderIdsForTeacher
};
