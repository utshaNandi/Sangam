import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { subjectService } from '../server/services/subjectService.js';
import { GoogleDriveService } from '../server/services/googleDriveService.js';
import { DriveUploadSessionService } from '../server/services/driveUploadSessionService.js';
import { UPLOAD_PURPOSES } from '../server/config/uploadLimits.js';
import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { DriveImportService } from '../server/services/driveImportService.js';
import {
  FOLDER_CATEGORIES,
  classifyFolder,
  assertFolderMutable
} from '../server/services/drivePermissionService.js';

const ROOT = process.cwd();
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

function createInMemoryDb(seed = {}) {
  const store = new Map();
  for (const [col, docs] of Object.entries(seed)) {
    const colMap = new Map();
    for (const [id, data] of Object.entries(docs || {})) {
      colMap.set(id, structuredClone(data));
    }
    store.set(col, colMap);
  }
  const getCol = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  };
  const makeSnap = (id, data) => ({
    id,
    exists: data !== undefined,
    data: () => (data === undefined ? undefined : structuredClone(data))
  });
  const makeDocRef = (colName, docId) => ({
    id: docId,
    path: `${colName}/${docId}`,
    async get() {
      return makeSnap(docId, getCol(colName).get(docId));
    },
    async set(data, opts) {
      const col = getCol(colName);
      const next = opts?.merge && col.has(docId)
        ? { ...col.get(docId), ...structuredClone(data) }
        : structuredClone(data);
      col.set(docId, next);
    },
    async delete() {
      getCol(colName).delete(docId);
    }
  });
  const makeQuery = (colName, filters = []) => ({
    where(field, op, val) {
      return makeQuery(colName, [...filters, { field, op, val }]);
    },
    limit(n) {
      const q = makeQuery(colName, filters);
      q._limit = n;
      return q;
    },
    async get() {
      const rows = [];
      for (const [id, data] of getCol(colName).entries()) {
        const match = filters.every(({ field, op, val }) => {
          if (op === '==') return data?.[field] === val;
          if (op === 'array-contains') return Array.isArray(data?.[field]) && data[field].includes(val);
          return false;
        });
        if (match) rows.push(makeSnap(id, data));
      }
      return {
        empty: rows.length === 0,
        size: rows.length,
        docs: rows
      };
    }
  });

  const db = {
    store,
    collection(name) {
      return {
        doc: (id) => makeDocRef(name, id),
        where: (field, op, val) => makeQuery(name, [{ field, op, val }]),
        async get() {
          return makeQuery(name).get();
        }
      };
    },
    async getAll(...refs) {
      return Promise.all(refs.map((r) => r.get()));
    },
    async runTransaction(fn) {
      const tx = {
        get: (ref) => ref.get(),
        set: (ref, data, opts) => ref.set(data, opts),
        delete: (ref) => ref.delete()
      };
      return await fn(tx);
    }
  };
  return db;
}

function createFakeDriveService(rootFolderId = 'root_t1') {
  let seq = 1;
  const folders = new Map([
    [rootFolderId, { id: rootFolderId, name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', trashed: false, parents: [], appProperties: { sangamRole: 'master' } }]
  ]);
  const files = new Map();
  const uploads = [];
  let createCalls = 0;

  return {
    folders,
    files,
    uploads,
    getCreateCalls: () => createCalls,
    failNextCreate: null,
    async getIntegration() {
      return { status: 'connected', encryptedAccessToken: 'enc_tok', googleAccountId: 'ga_1', connectionGeneration: 1 };
    },
    async getValidAccessToken() {
      return 'tok_valid';
    },
    async getOrCreateCourseworkFolder() {
      return { id: rootFolderId, name: 'Sangam coursework' };
    },
    async getFileMetadata(id) {
      const entry = folders.get(id) || files.get(id);
      return entry ? structuredClone(entry) : null;
    },
    async findFolderByName(parentId, name) {
      for (const f of folders.values()) {
        if (!f.trashed && f.name === name && (f.parents || []).includes(parentId)) {
          return { ...structuredClone(f), exists: true };
        }
      }
      return null;
    },
    async createSubfolder(parentId, name, _token, _desc, opts = {}) {
      if (this.failNextCreate) {
        const err = this.failNextCreate;
        this.failNextCreate = null;
        throw err;
      }
      createCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      const id = `fld_${seq++}`;
      const rec = {
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        trashed: false,
        parents: [parentId],
        appProperties: opts?.appProperties || {}
      };
      folders.set(id, rec);
      return structuredClone(rec);
    },
    async updateDriveFileName(id, name) {
      const f = folders.get(id);
      if (f) f.name = name;
      return f;
    },
    async uploadFileToFolder(parentId, name, mimeType, buf) {
      const id = `file_${seq++}`;
      const rec = {
        id,
        name,
        mimeType,
        size: Buffer.isBuffer(buf) ? buf.length : Number(buf?.length || 0),
        parents: [parentId],
        trashed: false
      };
      files.set(id, rec);
      uploads.push({ id, parentId, name, mimeType });
      return rec;
    },
    async listFilesInFolder(folderId) {
      const out = [];
      for (const f of files.values()) {
        if (!f.trashed && (f.parents || []).includes(folderId)) out.push(structuredClone(f));
      }
      for (const d of folders.values()) {
        if (!d.trashed && (d.parents || []).includes(folderId)) out.push(structuredClone(d));
      }
      return out;
    },
    async isEntryInFolderSubtree(entryId, ancestorId) {
      if (entryId === ancestorId) return true;
      let curr = folders.get(entryId) || files.get(entryId);
      const seen = new Set();
      while (curr && !seen.has(curr.id)) {
        seen.add(curr.id);
        const parents = curr.parents || [];
        if (parents.includes(ancestorId)) return true;
        curr = parents.length ? folders.get(parents[0]) : null;
      }
      return false;
    },
    async checkFolderSharingExposure() {
      return { exposed: false, verifiedPrivate: true, privacyState: 'PRIVATE' };
    },
    async verifyParentOwnership() {
      return true;
    }
  };
}

function seedFixtureDb() {
  return createInMemoryDb({
    users: {
      t1: { uid: 't1', role: 'faculty', name: 'Dr. Test', email: 't1@inst.edu', institution: 'UEMK', department: 'CSE', status: 'active', active: true },
      t2: { uid: 't2', role: 'faculty', name: 'Dr. Other', email: 't2@other.edu', institution: 'OTHER', department: 'CSE', status: 'active', active: true },
      s1: { uid: 's1', role: 'student', name: 'Student One', email: 's1@inst.edu', institution: 'UEMK', department: 'CSE', year: '2nd Year', section: 'Sec A', status: 'active', active: true }
    },
    authorized_staff: {
      't1@inst.edu': { email: 't1@inst.edu', role: 'faculty', status: 'active', active: true, institution: 'UEMK' }
    },
    teacher_allocations: {
      alloc_t1: { teacherUid: 't1', institution: 'UEMK', department: 'CSE', year: '2nd Year', section: 'Sec A', authorized: true, status: 'active' }
    },
    subjects: {
      sub_dsa: { id: 'sub_dsa', name: 'Data Structures and Algorithms (DSA)', code: 'CS01', institution: 'UEMK', department: 'CSE', year: '2nd Year' },
      sub_dbms: { id: 'sub_dbms', name: 'Database Management Systems', code: 'CS02', institution: 'UEMK', department: 'CSE', year: '2nd Year' },
      sub_other_inst: { id: 'sub_other_inst', name: 'Foreign Subject', code: 'OT99', institution: 'OTHER', department: 'CSE', year: '2nd Year' }
    },
    teacher_subject_assignments: {
      tsa_t1_dsa: { teacherUid: 't1', subjectId: 'sub_dsa', institution: 'UEMK', department: 'CSE', year: '2nd Year', section: 'Sec A', status: 'active' },
      tsa_t1_dbms: { teacherUid: 't1', subjectId: 'sub_dbms', institution: 'UEMK', department: 'CSE', year: '2nd Year', section: 'Sec A', status: 'active' },
      tsa_t2_other: { teacherUid: 't2', subjectId: 'sub_other_inst', institution: 'OTHER', department: 'CSE', year: '2nd Year', section: 'Sec A', status: 'active' }
    },
    drive_folders: {
      fld_priv_t1: { id: 'fld_priv_t1', ownerTeacherUid: 't1', folderCategory: 'PRIVATE_SUBMISSION', name: '_Sangam Submissions' }
    }
  });
}

// =============================================================================
// 1. FRONTEND subjectId PROPAGATION
// =============================================================================

test('LRB2-1: AssignmentPage and storageService propagate canonical subjectId through multipart and chunked uploads', () => {
  const asgPage = readSrc('src/pages/Teacher/AssignmentPage.jsx');
  const storageSvc = readSrc('src/services/storageService.js');

  assert.ok(
    asgPage.includes('subjectId: effectiveSelectedSubjectId') || asgPage.includes('subjectId: selectedSubjectOption'),
    'AssignmentPage must pass canonical subjectId to uploadAssignmentPdf'
  );
  assert.ok(
    /async function uploadAssignmentPdf\(\{[\s\S]*subjectId\s*=/.test(storageSvc),
    'storageService.uploadAssignmentPdf must accept subjectId'
  );
  assert.ok(
    storageSvc.includes("formData.append('subjectId'"),
    'storageService multipart FormData must append subjectId'
  );
  assert.ok(
    storageSvc.includes('subjectId: subjectId.trim()'),
    'storageService chunked upload metadata must include subjectId'
  );
});

// =============================================================================
// 2. MANAGED FOLDER CATEGORIES & PROTECTION
// =============================================================================

test('LRB2-2: drivePermissionService classifies and protects Assignment and Study Materials folders', async () => {
  assert.equal(FOLDER_CATEGORIES.SYSTEM_ASSIGNMENT, 'SYSTEM_ASSIGNMENT');
  assert.equal(FOLDER_CATEGORIES.SYSTEM_STUDY_MATERIALS, 'SYSTEM_STUDY_MATERIALS');

  const db = seedFixtureDb();
  await db.collection('faculty_subject_folders').doc('t1_sub_dsa').set({
    teacherUid: 't1',
    subjectId: 'sub_dsa',
    driveFolderId: 'fld_sub_dsa',
    assignmentFolderId: 'fld_asg_dsa',
    studyMaterialsFolderId: 'fld_sm_dsa',
    status: 'active'
  });

  const asgCat = await classifyFolder({ db, teacherUid: 't1', rootFolderId: 'root_t1', folderId: 'fld_asg_dsa' });
  const smCat = await classifyFolder({ db, teacherUid: 't1', rootFolderId: 'root_t1', folderId: 'fld_sm_dsa' });
  assert.equal(asgCat, FOLDER_CATEGORIES.SYSTEM_ASSIGNMENT);
  assert.equal(smCat, FOLDER_CATEGORIES.SYSTEM_STUDY_MATERIALS);

  assert.throws(
    () => assertFolderMutable(asgCat, 'rename'),
    (err) => err.statusCode === 403 && err.code === 'PROTECTED_ASSIGNMENT_FOLDER'
  );
  assert.throws(
    () => assertFolderMutable(smCat, 'trash'),
    (err) => err.statusCode === 403 && err.code === 'PROTECTED_STUDY_MATERIALS_FOLDER'
  );
});

// =============================================================================
// 3. SHARED PROVISIONING, EXACT NAMES, CONCURRENCY, RECOVERY, ANTI-ADOPTION
// =============================================================================

test('LRB2-3: getOrCreateAssignmentFolder & getOrCreateStudyMaterialsFolder create exact names, reuse, deduplicate concurrently, and separate subjects', async () => {
  assert.equal(typeof subjectService.getOrCreateAssignmentFolder, 'function', 'Missing subjectService.getOrCreateAssignmentFolder');
  assert.equal(typeof subjectService.getOrCreateStudyMaterialsFolder, 'function', 'Missing subjectService.getOrCreateStudyMaterialsFolder');

  const db = seedFixtureDb();
  const fakeDrive = createFakeDriveService('root_t1');
  const origGetDb = subjectService.getDb;
  const origGetDrive = subjectService.getDriveService;
  subjectService.getDb = () => db;
  subjectService.getDriveService = () => fakeDrive;
  subjectService.subjectFolderLocks.clear();
  subjectService.managedSubfolderLocks?.clear?.();

  const origEncKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = '0'.repeat(64);
  try {
    // Concurrent Assignment folder creation for sub_dsa -> exactly 1 folder named "Assignment"
    const [a1, a2, a3] = await Promise.all([
      subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' }),
      subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' }),
      subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' })
    ]);
    assert.equal(a1.driveFolderId, a2.driveFolderId);
    assert.equal(a2.driveFolderId, a3.driveFolderId);
    assert.equal(a1.driveFolderName, 'Assignment');

    const asgFolder = fakeDrive.folders.get(a1.driveFolderId);
    const subDsaFolder = fakeDrive.folders.get(asgFolder.parents[0]);
    assert.equal(subDsaFolder.name, '[CS01] Data Structures and Algorithms (DSA)');
    assert.deepEqual(subDsaFolder.parents, ['root_t1']);

    // Concurrent Study Materials folder creation for sub_dsa -> exactly 1 folder named "Study Materials"
    const [m1, m2] = await Promise.all([
      subjectService.getOrCreateStudyMaterialsFolder({ teacherUid: 't1', subjectId: 'sub_dsa' }),
      subjectService.getOrCreateStudyMaterialsFolder({ teacherUid: 't1', subjectId: 'sub_dsa' })
    ]);
    assert.equal(m1.driveFolderId, m2.driveFolderId);
    assert.equal(m1.driveFolderName, 'Study Materials');
    assert.notEqual(m1.driveFolderId, a1.driveFolderId);
    assert.deepEqual(fakeDrive.folders.get(m1.driveFolderId).parents, [subDsaFolder.id]);

    // Subsequent call reuses existing IDs without creating new folders
    const beforeCreates = fakeDrive.getCreateCalls();
    const aAgain = await subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    const mAgain = await subjectService.getOrCreateStudyMaterialsFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    assert.equal(aAgain.driveFolderId, a1.driveFolderId);
    assert.equal(mAgain.driveFolderId, m1.driveFolderId);
    assert.equal(fakeDrive.getCreateCalls(), beforeCreates);

    // Different subject uses separate Assignment & Study Materials folders
    const dbmsAsg = await subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dbms' });
    assert.notEqual(dbmsAsg.driveFolderId, a1.driveFolderId);

    // Externally trashed Assignment folder recovers cleanly without corrupting subject folder
    fakeDrive.folders.get(a1.driveFolderId).trashed = true;
    const aRecovered = await subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    assert.notEqual(aRecovered.driveFolderId, a1.driveFolderId);
    assert.deepEqual(fakeDrive.folders.get(aRecovered.driveFolderId).parents, [subDsaFolder.id]);

    // Wrong-parent folder is rejected/recovered rather than reused
    fakeDrive.folders.get(m1.driveFolderId).parents = ['root_t1'];
    const mRecovered = await subjectService.getOrCreateStudyMaterialsFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    assert.notEqual(mRecovered.driveFolderId, m1.driveFolderId);
    assert.deepEqual(fakeDrive.folders.get(mRecovered.driveFolderId).parents, [subDsaFolder.id]);

    // Never adopt an unrelated user folder solely by name
    const unrelatedId = 'fld_unrelated_assignment';
    fakeDrive.folders.set(unrelatedId, {
      id: unrelatedId,
      name: 'Assignment',
      mimeType: 'application/vnd.google-apps.folder',
      trashed: false,
      parents: [subDsaFolder.id],
      appProperties: {} // no sangamRole marker, no drive_folders record
    });
    fakeDrive.folders.get(aRecovered.driveFolderId).trashed = true;
    await assert.rejects(
      () => subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' }),
      (err) => err.statusCode === 409 && err.code === 'MANAGED_FOLDER_NAME_CONFLICT'
    );

    // Unauthorized subject rejected (cross-teacher/cross-institution)
    await assert.rejects(
      () => subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_other_inst' }),
      (err) => err.statusCode === 403 && err.code === 'ASSIGNMENT_NOT_ACTIVE'
    );
  } finally {
    if (origEncKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = origEncKey;
    subjectService.getDb = origGetDb;
    subjectService.getDriveService = origGetDrive;
    subjectService.subjectFolderLocks.clear();
    subjectService.managedSubfolderLocks?.clear?.();
  }
});

// =============================================================================
// 4. ASSIGNMENT & STUDY MATERIAL UPLOAD ROUTING (ZERO SILENT ROOT FALLBACK)
// =============================================================================

test('LRB2-4: Multipart & chunked uploads route Assignments to Assignment and Study Materials to Study Materials, with zero silent fallback', async () => {
  assert.equal(typeof subjectService.getOrCreateAssignmentFolder, 'function', 'Missing getOrCreateAssignmentFolder');
  assert.equal(typeof subjectService.getOrCreateStudyMaterialsFolder, 'function', 'Missing getOrCreateStudyMaterialsFolder');

  const db = seedFixtureDb();
  const fakeDrive = createFakeDriveService('root_t1');
  const origGetDb = subjectService.getDb;
  const origGetDrive = subjectService.getDriveService;
  subjectService.getDb = () => db;
  subjectService.getDriveService = () => fakeDrive;
  subjectService.subjectFolderLocks.clear();
  subjectService.managedSubfolderLocks?.clear?.();

  const origEncKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = '0'.repeat(64);
  try {
    const asgFolder = await subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    const smFolder = await subjectService.getOrCreateStudyMaterialsFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });

    // Multipart assignment upload -> lands inside Assignment subfolder
    const gds = new GoogleDriveService();
    gds.getDb = () => db;
    Object.assign(gds, {
      getIntegration: fakeDrive.getIntegration.bind(fakeDrive),
      getValidAccessToken: fakeDrive.getValidAccessToken.bind(fakeDrive),
      getOrCreateCourseworkFolder: fakeDrive.getOrCreateCourseworkFolder.bind(fakeDrive),
      uploadFileToFolder: fakeDrive.uploadFileToFolder.bind(fakeDrive)
    });
    const pdfBuf = Buffer.from('%PDF-1.5\n%test\n%%EOF');
    const mpRes = await gds.uploadAssignmentPdf({
      teacherUid: 't1',
      teacherEmail: 't1@inst.edu',
      fileBuffer: pdfBuf,
      originalFileName: 'HW1.pdf',
      fileSize: pdfBuf.length,
      assignmentData: {
        title: 'HW1',
        department: 'CSE',
        year: '2nd Year',
        section: 'Sec A',
        dueDate: '2027-06-01',
        subject: 'Data Structures and Algorithms (DSA)',
        subjectId: 'sub_dsa'
      }
    });
    assert.equal(fakeDrive.uploads[0].parentId, asgFolder.driveFolderId, 'Multipart assignment must land in Assignment subfolder');
    assert.equal(mpRes.assignment.subjectId, 'sub_dsa');

    // Study material direct upload -> lands inside Study Materials subfolder
    const smSvc = new StudyMaterialService();
    smSvc.setTestDb(db);
    smSvc.setCustomDriveService(fakeDrive);
    await smSvc.uploadStudyMaterial({
      callerUid: 't1',
      fileBuffer: pdfBuf,
      originalFileName: 'Lecture1.pdf',
      mimeType: 'application/pdf',
      fileSize: pdfBuf.length,
      metadata: {
        title: 'Lecture 1',
        subjectId: 'sub_dsa',
        department: 'CSE',
        year: '2nd Year',
        section: 'Sec A',
        scope: 'section'
      }
    });
    assert.equal(fakeDrive.uploads[1].parentId, smFolder.driveFolderId, 'Direct study material upload must land in Study Materials subfolder');

    // Subject Drive draft upload -> lands inside Study Materials subfolder
    const draftRes = await smSvc.uploadToDriveSubjectFolder({
      callerUid: 't1',
      subjectId: 'sub_dsa',
      fileBuffer: pdfBuf,
      originalFileName: 'Draft1.pdf',
      fileSize: pdfBuf.length
    });
    assert.equal(draftRes.folderId, smFolder.driveFolderId, 'Draft subject upload must land in Study Materials subfolder');

    // Chunked assignment & study material destination resolution via initSession
    const chunkedDestinations = [];
    const sessionSvc = new DriveUploadSessionService({
      customDb: db,
      driveService: fakeDrive,
      providerAdapter: {
        createResumableSession: async ({ folderId }) => {
          chunkedDestinations.push(folderId);
          return { sessionUri: `https://example.invalid/upl/${chunkedDestinations.length}` };
        }
      }
    });
    await sessionSvc.initSession({
      callerUid: 't1',
      callerEmail: 't1@inst.edu',
      purpose: UPLOAD_PURPOSES.ASSIGNMENT,
      fileName: 'BigHW.pdf',
      mimeType: 'application/pdf',
      fileSize: 100,
      metadata: { title: 'Big HW', department: 'CSE', year: '2nd Year', section: 'Sec A', dueDate: '2027-06-01', subjectId: 'sub_dsa' }
    });
    assert.equal(chunkedDestinations[0], asgFolder.driveFolderId, 'Chunked assignment must land in Assignment subfolder');

    await sessionSvc.initSession({
      callerUid: 't1',
      callerEmail: 't1@inst.edu',
      purpose: UPLOAD_PURPOSES.STUDY_MATERIAL,
      fileName: 'BigNotes.pdf',
      mimeType: 'application/pdf',
      fileSize: 100,
      metadata: { title: 'Big Notes', subjectId: 'sub_dsa', department: 'CSE', year: '2nd Year', section: 'Sec A', scope: 'section' }
    });
    assert.equal(chunkedDestinations[1], smFolder.driveFolderId, 'Chunked study material must land in Study Materials subfolder');

    // Zero silent fallback when Assignment folder creation fails
    fakeDrive.folders.get(asgFolder.driveFolderId).trashed = true;
    fakeDrive.failNextCreate = Object.assign(new Error('Drive 503'), { statusCode: 503, code: 'DRIVE_TEMPORARY_ERROR' });
    await assert.rejects(
      () => gds.uploadAssignmentPdf({
        teacherUid: 't1',
        teacherEmail: 't1@inst.edu',
        fileBuffer: pdfBuf,
        originalFileName: 'Fail.pdf',
        fileSize: pdfBuf.length,
        assignmentData: {
          title: 'Fail Test',
          department: 'CSE',
          year: '2nd Year',
          section: 'Sec A',
          dueDate: '2027-06-01',
          subject: 'Data Structures and Algorithms (DSA)',
          subjectId: 'sub_dsa'
        }
      }),
      (err) => err.statusCode === 503
    );

    // Private submission folder cannot be used as import destination
    const importSvc = new DriveImportService({ db, driveService: fakeDrive, demoModeOverride: false });
    await assert.rejects(
      () => importSvc._validateDestinationFolder({
        callerUid: 't1',
        destinationFolderId: 'fld_priv_t1',
        rootFolderId: 'root_t1',
        accessToken: 'tok_valid',
        driveService: fakeDrive
      }),
      (err) => err.statusCode === 403 && err.code === 'PRIVATE_DESTINATION_FORBIDDEN'
    );
  } finally {
    if (origEncKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = origEncKey;
    subjectService.getDb = origGetDb;
    subjectService.getDriveService = origGetDrive;
    subjectService.subjectFolderLocks.clear();
    subjectService.managedSubfolderLocks?.clear?.();
  }
});
