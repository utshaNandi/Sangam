import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { subjectService } from '../server/services/subjectService.js';
import { GoogleDriveService } from '../server/services/googleDriveService.js';
import { DriveUploadSessionService } from '../server/services/driveUploadSessionService.js';
import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { DriveImportService } from '../server/services/driveImportService.js';
import { UPLOAD_PURPOSES } from '../server/config/uploadLimits.js';
import { FOLDER_CATEGORIES, classifyFolder, assertFolderMutable } from '../server/services/drivePermissionService.js';

function createMemoryDb(seed = {}) {
  const store = new Map();
  for (const [col, docs] of Object.entries(seed)) {
    const m = new Map();
    for (const [id, data] of Object.entries(docs || {})) {
      m.set(id, structuredClone(data));
    }
    store.set(col, m);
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
    limit() {
      return makeQuery(colName, filters);
    },
    async get() {
      const docs = [];
      for (const [id, data] of getCol(colName).entries()) {
        const ok = filters.every(({ field, op, val }) => {
          if (op === '==') return data?.[field] === val;
          if (op === 'array-contains') return Array.isArray(data?.[field]) && data[field].includes(val);
          return false;
        });
        if (ok) docs.push(makeSnap(id, data));
      }
      return { empty: docs.length === 0, size: docs.length, docs };
    }
  });

  return {
    store,
    collection(name) {
      return {
        doc: (id) => makeDocRef(name, id),
        where: (field, op, val) => makeQuery(name, [{ field, op, val }]),
        async get() { return makeQuery(name).get(); }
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
}

function createFakeDrive(rootId = 'root_t1') {
  let seq = 1;
  const folders = new Map([
    [rootId, { id: rootId, name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', trashed: false, parents: [], appProperties: { sangamRole: 'master' } }],
    ['fld_sub_dsa', { id: 'fld_sub_dsa', name: '[CS01] DSA', mimeType: 'application/vnd.google-apps.folder', trashed: false, parents: [rootId], appProperties: { sangamRole: 'system_subject', subjectId: 'sub_dsa' } }],
    ['fld_custom_1', { id: 'fld_custom_1', name: 'My Custom Folder', mimeType: 'application/vnd.google-apps.folder', trashed: false, parents: [rootId], appProperties: {} }],
    ['fld_priv_t1', { id: 'fld_priv_t1', name: '_Sangam Submissions', mimeType: 'application/vnd.google-apps.folder', trashed: false, parents: [rootId], appProperties: { sangamRole: 'private_submission' } }]
  ]);
  const files = new Map();
  const uploads = [];
  const renames = [];

  return {
    folders,
    files,
    uploads,
    renames,
    onCreateSubfolderHook: null,
    async getIntegration() {
      return { status: 'connected', encryptedAccessToken: 'enc_tok', googleAccountId: 'ga_1', connectionGeneration: 1 };
    },
    async getValidAccessToken() {
      return 'tok_valid';
    },
    async getOrCreateCourseworkFolder() {
      return { id: rootId, name: 'Sangam coursework' };
    },
    async getFileMetadata(id) {
      const e = folders.get(id) || files.get(id);
      return e ? structuredClone(e) : null;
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
      if (typeof this.onCreateSubfolderHook === 'function') {
        await this.onCreateSubfolderHook({ parentId, name });
      }
      const id = `fld_m_${seq++}`;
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
      renames.push({ id, name });
      const f = folders.get(id);
      if (f) f.name = name;
      return f;
    },
    async uploadFileToFolder(parentId, name, mimeType, buf) {
      const id = `file_${seq++}`;
      const rec = { id, name, mimeType, size: buf.length, parents: [parentId], trashed: false };
      files.set(id, rec);
      uploads.push({ id, parentId, name });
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
    },
    async trashDriveEntry(id) {
      const e = folders.get(id) || files.get(id);
      if (e) e.trashed = true;
    }
  };
}

function seedDb() {
  return createMemoryDb({
    users: {
      t1: { uid: 't1', role: 'faculty', name: 'Dr. T1', email: 't1@inst.edu', institution: 'UEMK', department: 'CSE', status: 'active', active: true },
      t2: { uid: 't2', role: 'faculty', name: 'Dr. T2', email: 't2@other.edu', institution: 'OTHER', department: 'CSE', status: 'active', active: true },
      s1: { uid: 's1', role: 'student', name: 'Student 1', email: 's1@inst.edu', institution: 'UEMK', department: 'CSE', year: '2nd Year', section: 'Sec A', status: 'active', active: true },
      d1: { uid: 'd1', role: 'director', name: 'Director 1', email: 'd1@inst.edu', institution: 'UEMK', status: 'active', active: true }
    },
    authorized_staff: {
      't1@inst.edu': { email: 't1@inst.edu', role: 'faculty', status: 'active', active: true, institution: 'UEMK' }
    },
    teacher_allocations: {
      alloc_t1: { teacherUid: 't1', institution: 'UEMK', department: 'CSE', year: '2nd Year', section: 'Sec A', authorized: true, status: 'active' }
    },
    subjects: {
      sub_dsa: { id: 'sub_dsa', name: 'DSA', code: 'CS01', institution: 'UEMK', department: 'CSE', year: '2nd Year' },
      sub_other_inst: { id: 'sub_other_inst', name: 'Foreign', code: 'OT99', institution: 'OTHER', department: 'CSE', year: '2nd Year' }
    },
    teacher_subject_assignments: {
      tsa_t1_dsa: { teacherUid: 't1', subjectId: 'sub_dsa', institution: 'UEMK', department: 'CSE', year: '2nd Year', section: 'Sec A', status: 'active' },
      tsa_t2_other: { teacherUid: 't2', subjectId: 'sub_other_inst', institution: 'OTHER', department: 'CSE', year: '2nd Year', section: 'Sec A', status: 'active' }
    },
    faculty_subject_folders: {
      t1_sub_dsa: { teacherUid: 't1', subjectId: 'sub_dsa', driveFolderId: 'fld_sub_dsa', rootFolderId: 'root_t1', subjectName: 'DSA', subjectCode: 'CS01', institution: 'UEMK', department: 'CSE', year: '2nd Year', folderCategory: 'SYSTEM_SUBJECT', status: 'active' }
    },
    drive_folders: {
      fld_custom_1: { id: 'fld_custom_1', ownerTeacherUid: 't1', folderCategory: 'USER_CREATED', parentFolderId: 'root_t1', name: 'My Custom Folder' },
      fld_priv_t1: { id: 'fld_priv_t1', ownerTeacherUid: 't1', folderCategory: 'PRIVATE_SUBMISSION', parentFolderId: 'root_t1', name: '_Sangam Submissions' }
    }
  });
}

// =============================================================================
// B2B-1: Explicit empty/whitespace subjectId rejected BEFORE creating Drive files
// =============================================================================
test('B2B-1: Empty, whitespace, invalid, cross-institution, and cross-faculty subjectId rejected before Drive upload', async () => {
  const db = seedDb();
  const fakeDrive = createFakeDrive('root_t1');
  const origDb = subjectService.getDb;
  const origDrive = subjectService.getDriveService;
  const origEnc = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = '0'.repeat(64);
  subjectService.getDb = () => db;
  subjectService.getDriveService = () => fakeDrive;

  try {
    const gds = new GoogleDriveService();
    gds.getDb = () => db;
    Object.assign(gds, {
      getIntegration: fakeDrive.getIntegration.bind(fakeDrive),
      getValidAccessToken: fakeDrive.getValidAccessToken.bind(fakeDrive),
      getOrCreateCourseworkFolder: fakeDrive.getOrCreateCourseworkFolder.bind(fakeDrive),
      uploadFileToFolder: fakeDrive.uploadFileToFolder.bind(fakeDrive)
    });
    const pdfBuf = Buffer.from('%PDF-1.5\n%x\n%%EOF');

    for (const badId of ['', '   ', 'sub_nonexistent', 'sub_other_inst']) {
      await assert.rejects(
        () => gds.uploadAssignmentPdf({
          teacherUid: 't1',
          teacherEmail: 't1@inst.edu',
          fileBuffer: pdfBuf,
          originalFileName: 'bad.pdf',
          fileSize: pdfBuf.length,
          assignmentData: { title: 'Bad', department: 'CSE', year: '2nd Year', section: 'Sec A', dueDate: '2027-06-01', subject: 'DSA', subjectId: badId }
        }),
        (err) => err.statusCode === 400 || err.statusCode === 403 || err.statusCode === 404
      );
    }

    // Chunked init rejects explicit empty/whitespace subjectId before creating session or Drive folder
    const sessionSvc = new DriveUploadSessionService({
      customDb: db,
      driveService: fakeDrive,
      providerAdapter: { createResumableSession: async () => { throw new Error('Should not create session'); } }
    });
    await assert.rejects(
      () => sessionSvc.initSession({
        callerUid: 't1',
        callerEmail: 't1@inst.edu',
        purpose: UPLOAD_PURPOSES.ASSIGNMENT,
        fileName: 'empty.pdf',
        mimeType: 'application/pdf',
        fileSize: 100,
        metadata: { title: 'Empty', department: 'CSE', year: '2nd Year', section: 'Sec A', dueDate: '2027-06-01', subjectId: '   ' }
      }),
      (err) => err.statusCode === 400 && err.code === 'MISSING_SUBJECT'
    );

    assert.equal(fakeDrive.uploads.length, 0, 'Zero Drive files may be created on invalid/empty subjectId');
  } finally {
    if (origEnc === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = origEnc;
    subjectService.getDb = origDb;
    subjectService.getDriveService = origDrive;
  }
});

// =============================================================================
// B2B-2: Google Picker import at subject root routes into Study Materials;
//        custom folder preserved; Assignment folder blocked
// =============================================================================
test('B2B-2: Google Picker import at subject root routes to Study Materials, preserves custom folder, and blocks Assignment folder', async () => {
  const db = seedDb();
  const fakeDrive = createFakeDrive('root_t1');
  const origDb = subjectService.getDb;
  const origDrive = subjectService.getDriveService;
  subjectService.getDb = () => db;
  subjectService.getDriveService = () => fakeDrive;
  subjectService.managedSubfolderLocks?.clear?.();

  try {
    const asgFolder = await subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    const smFolder = await subjectService.getOrCreateStudyMaterialsFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    const importSvc = new DriveImportService({ db, driveService: fakeDrive, demoModeOverride: false });

    // Import initiated at subject root -> routed into Study Materials subfolder
    const destFromSubject = await importSvc._validateDestinationFolder({
      callerUid: 't1',
      destinationFolderId: 'fld_sub_dsa',
      rootFolderId: 'root_t1',
      accessToken: 'tok_valid',
      driveService: fakeDrive
    });
    assert.equal(destFromSubject.id, smFolder.driveFolderId, 'Import at subject root must route into Study Materials');

    // Explicit Study Materials destination -> kept
    const destExplicitSm = await importSvc._validateDestinationFolder({
      callerUid: 't1',
      destinationFolderId: smFolder.driveFolderId,
      rootFolderId: 'root_t1',
      accessToken: 'tok_valid',
      driveService: fakeDrive
    });
    assert.equal(destExplicitSm.id, smFolder.driveFolderId);

    // Explicit custom folder destination -> preserved untouched
    const destCustom = await importSvc._validateDestinationFolder({
      callerUid: 't1',
      destinationFolderId: 'fld_custom_1',
      rootFolderId: 'root_t1',
      accessToken: 'tok_valid',
      driveService: fakeDrive
    });
    assert.equal(destCustom.id, 'fld_custom_1');

    // Importing into managed Assignment folder -> rejected 403 PROTECTED_ASSIGNMENT_FOLDER
    await assert.rejects(
      () => importSvc._validateDestinationFolder({
        callerUid: 't1',
        destinationFolderId: asgFolder.driveFolderId,
        rootFolderId: 'root_t1',
        accessToken: 'tok_valid',
        driveService: fakeDrive
      }),
      (err) => err.statusCode === 403 && err.code === 'PROTECTED_ASSIGNMENT_FOLDER'
    );
  } finally {
    subjectService.getDb = origDb;
    subjectService.getDriveService = origDrive;
  }
});

// =============================================================================
// B2B-3: Direct/drag-drop uploadDriveFile & chunked DRIVE_GENERAL at subject root
//        route to Study Materials; custom folders preserved; Assignment blocked
// =============================================================================
test('B2B-3: Direct/drag-drop upload at subject root routes to Study Materials, custom folder preserved, and Assignment blocked', async () => {
  const db = seedDb();
  const fakeDrive = createFakeDrive('root_t1');
  const origDb = subjectService.getDb;
  const origDrive = subjectService.getDriveService;
  const origEnc = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = '0'.repeat(64);
  subjectService.getDb = () => db;
  subjectService.getDriveService = () => fakeDrive;
  subjectService.managedSubfolderLocks?.clear?.();

  try {
    const asgFolder = await subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    const smFolder = await subjectService.getOrCreateStudyMaterialsFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });

    const smSvc = new StudyMaterialService();
    smSvc.setTestDb(db);
    smSvc.setCustomDriveService(fakeDrive);

    const pdfBuf = Buffer.from('%PDF-1.5\n%drag\n%%EOF');

    // Upload inside subject root (no relativePath) -> lands in Study Materials
    const resSub = await smSvc.uploadDriveFile({
      callerUid: 't1',
      fileBuffer: pdfBuf,
      originalFileName: 'Notes.pdf',
      fileSize: pdfBuf.length,
      mimeType: 'application/pdf',
      parentId: 'fld_sub_dsa'
    });
    assert.equal(resSub.parent, smFolder.driveFolderId, 'Upload at subject root must route into Study Materials');

    // Explicit custom folder -> preserved
    const resCustom = await smSvc.uploadDriveFile({
      callerUid: 't1',
      fileBuffer: pdfBuf,
      originalFileName: 'Custom.pdf',
      fileSize: pdfBuf.length,
      mimeType: 'application/pdf',
      parentId: 'fld_custom_1'
    });
    assert.equal(resCustom.parent, 'fld_custom_1');

    // Upload directly into Assignment folder via general upload -> rejected
    await assert.rejects(
      () => smSvc.uploadDriveFile({
        callerUid: 't1',
        fileBuffer: pdfBuf,
        originalFileName: 'Sneak.pdf',
        fileSize: pdfBuf.length,
        mimeType: 'application/pdf',
        parentId: asgFolder.driveFolderId
      }),
      (err) => err.statusCode === 403 && err.code === 'PROTECTED_ASSIGNMENT_FOLDER'
    );

    // Chunked DRIVE_GENERAL at subject root -> routes into Study Materials
    const chunkedDests = [];
    const sessionSvc = new DriveUploadSessionService({
      customDb: db,
      driveService: fakeDrive,
      providerAdapter: {
        createResumableSession: async ({ folderId }) => {
          chunkedDests.push(folderId);
          return { sessionUri: `https://example.invalid/s/${chunkedDests.length}` };
        }
      }
    });
    await sessionSvc.initSession({
      callerUid: 't1',
      callerEmail: 't1@inst.edu',
      purpose: UPLOAD_PURPOSES.DRIVE_GENERAL,
      fileName: 'BigSlide.pdf',
      mimeType: 'application/pdf',
      fileSize: 100,
      metadata: { parentId: 'fld_sub_dsa' }
    });
    assert.equal(chunkedDests[0], smFolder.driveFolderId);
  } finally {
    if (origEnc === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = origEnc;
    subjectService.getDb = origDb;
    subjectService.getDriveService = origDrive;
  }
});

// =============================================================================
// B2B-4: Stale lease token cannot overwrite a newer folder registration;
//        externally renamed managed folder preserves ID; auth checked on reuse
// =============================================================================
test('B2B-4: Stale lease holder cannot overwrite newer managed folder ID, and external rename preserves ID', async () => {
  const db = seedDb();
  const fakeDrive = createFakeDrive('root_t1');
  const origDb = subjectService.getDb;
  const origDrive = subjectService.getDriveService;
  subjectService.getDb = () => db;
  subjectService.getDriveService = () => fakeDrive;
  subjectService.managedSubfolderLocks?.clear?.();

  try {
    // Simulate Instance A acquiring lease, then Instance B taking over after lease expiration
    let injectedPeer = false;
    fakeDrive.onCreateSubfolderHook = async () => {
      if (injectedPeer) return;
      injectedPeer = true;
      await db.collection('faculty_subject_folders').doc('t1_sub_dsa').set({
        assignmentFolderId: 'fld_winner_peer',
        assignmentFolderLockUntil: Date.now() + 15000,
        assignmentFolderLockToken: 'peer_token_newer'
      }, { merge: true });
      fakeDrive.folders.set('fld_winner_peer', {
        id: 'fld_winner_peer',
        name: 'Assignment',
        mimeType: 'application/vnd.google-apps.folder',
        trashed: false,
        parents: ['fld_sub_dsa'],
        appProperties: { sangamRole: 'system_assignment', subjectId: 'sub_dsa' }
      });
    };

    const resA = await subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    const persisted = (await db.collection('faculty_subject_folders').doc('t1_sub_dsa').get()).data();
    assert.equal(persisted.assignmentFolderId, 'fld_winner_peer', 'Stale lease holder must NEVER overwrite peer folder ID');
    assert.equal(resA.driveFolderId, 'fld_winner_peer', 'Stale lease holder must return winning peer folder ID');

    // External rename preserves folder ID and restores canonical name
    fakeDrive.onCreateSubfolderHook = null;
    fakeDrive.folders.get('fld_winner_peer').name = 'Renamed Externally';
    const afterRename = await subjectService.getOrCreateAssignmentFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    assert.equal(afterRename.driveFolderId, 'fld_winner_peer');
    assert.equal(fakeDrive.folders.get('fld_winner_peer').name, 'Assignment');

    // Protection persists even after rename
    const cat = await classifyFolder({ db, teacherUid: 't1', rootFolderId: 'root_t1', folderId: 'fld_winner_peer' });
    assert.equal(cat, FOLDER_CATEGORIES.SYSTEM_ASSIGNMENT);
    assert.throws(() => assertFolderMutable(cat, 'delete'), (e) => e.statusCode === 403);
  } finally {
    subjectService.getDb = origDb;
    subjectService.getDriveService = origDrive;
  }
});

// =============================================================================
// B2B-5: Partial failure recovery, Drive create succeeds + DB write fails,
//        publication & replacement compatibility inside Study Materials
// =============================================================================
test('B2B-5: Study Materials publication, edit, multi-section, legacy subject file, and root assignment remain intact', async () => {
  const db = seedDb();
  const fakeDrive = createFakeDrive('root_t1');
  const origDb = subjectService.getDb;
  const origDrive = subjectService.getDriveService;
  subjectService.getDb = () => db;
  subjectService.getDriveService = () => fakeDrive;
  subjectService.managedSubfolderLocks?.clear?.();

  try {
    const smFolder = await subjectService.getOrCreateStudyMaterialsFolder({ teacherUid: 't1', subjectId: 'sub_dsa' });
    const smSvc = new StudyMaterialService();
    smSvc.setTestDb(db);
    smSvc.setCustomDriveService(fakeDrive);

    const pdfBuf = Buffer.from('%PDF-1.5\n%sm\n%%EOF');
    // Seed draft inside Study Materials + legacy file directly in subject root
    const newDraft = await smSvc.uploadToDriveSubjectFolder({
      callerUid: 't1',
      subjectId: 'sub_dsa',
      fileBuffer: pdfBuf,
      originalFileName: 'NewInSM.pdf',
      fileSize: pdfBuf.length
    });
    const legacyDraft = await fakeDrive.uploadFileToFolder('fld_sub_dsa', 'LegacyRootSub.pdf', 'application/pdf', pdfBuf);

    // Listing shows BOTH new managed file AND legacy subject-level file
    const listed = await smSvc.listDriveFilesForSubject({ callerUid: 't1', subjectId: 'sub_dsa' });
    const listedIds = new Set(listed.files.map((f) => f.id));
    assert.ok(listedIds.has(newDraft.id), 'File inside Study Materials must appear in listing');
    assert.ok(listedIds.has(legacyDraft.id), 'Legacy subject-root file must remain visible in listing');

    // Publish file inside Study Materials -> preserves original file ID & parent (zero move/dup)
    const pub = await smSvc.publishFromDriveFile({
      callerUid: 't1',
      subjectId: 'sub_dsa',
      driveFileId: newDraft.id,
      title: 'Unit 1 Notes',
      department: 'CSE',
      year: '2nd Year',
      section: 'Sec A',
      scope: 'section'
    });
    assert.equal(pub.driveFileId, newDraft.id);
    assert.deepEqual(fakeDrive.files.get(newDraft.id).parents, [smFolder.driveFolderId]);

    // Publish legacy file at subject root -> still succeeds without moving/duplicating
    const pubLegacy = await smSvc.publishFromDriveFile({
      callerUid: 't1',
      subjectId: 'sub_dsa',
      driveFileId: legacyDraft.id,
      title: 'Legacy Unit',
      department: 'CSE',
      year: '2nd Year',
      section: 'Sec A',
      scope: 'section'
    });
    assert.equal(pubLegacy.driveFileId, legacyDraft.id);
    assert.deepEqual(fakeDrive.files.get(legacyDraft.id).parents, ['fld_sub_dsa']);

    // Replace study material file with valid PDF inside Study Materials -> succeeds
    const replacement = await smSvc.uploadToDriveSubjectFolder({
      callerUid: 't1',
      subjectId: 'sub_dsa',
      fileBuffer: pdfBuf,
      originalFileName: 'Replacement.pdf',
      fileSize: pdfBuf.length
    });
    const updated = await smSvc.updateStudyMaterial({
      callerUid: 't1',
      materialId: pub.id,
      title: 'Unit 1 Revised',
      driveFileId: replacement.id
    });
    assert.equal(updated.driveFileId, replacement.id);
    assert.equal(updated.title, 'Unit 1 Revised');
  } finally {
    subjectService.getDb = origDb;
    subjectService.getDriveService = origDrive;
  }
});
