import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { driveSyncCache } from '../server/services/driveSyncCache.js';
import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { FOLDER_CATEGORIES } from '../server/services/drivePermissionService.js';

function createMemoryDb(seed = {}) {
  const cols = new Map();
  for (const [name, docs] of Object.entries(seed)) {
    const m = new Map();
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, structuredClone(data));
    }
    cols.set(name, m);
  }
  const getCol = (name) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name);
  };
  const makeSnap = (id, data) => ({
    id,
    exists: data !== undefined,
    data: () => (data === undefined ? undefined : structuredClone(data))
  });
  const makeQuery = (name, filters = []) => ({
    where(field, op, val) {
      return makeQuery(name, [...filters, { field, op, val }]);
    },
    async get() {
      const m = getCol(name);
      const docs = [];
      for (const [id, data] of m.entries()) {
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
    _cols: cols,
    collection(name) {
      return {
        where(field, op, val) {
          return makeQuery(name, [{ field, op, val }]);
        },
        async get() {
          return makeQuery(name, []).get();
        },
        doc(id) {
          return {
            id,
            async get() {
              const m = getCol(name);
              return makeSnap(id, m.get(id));
            },
            async set(data, opts = {}) {
              const m = getCol(name);
              if (opts.merge && m.has(id)) {
                m.set(id, { ...m.get(id), ...structuredClone(data) });
              } else {
                m.set(id, structuredClone(data));
              }
            },
            async delete() {
              getCol(name).delete(id);
            }
          };
        }
      };
    }
  };
}

function createFakeDrive() {
  let seq = 10;
  const folders = new Map([
    ['root_t1', { id: 'root_t1', name: 'Sangam Coursework', mimeType: 'application/vnd.google-apps.folder', parents: [], trashed: false }],
    ['sub_cs201', { id: 'sub_cs201', name: '[CS201] Data Structures', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false }]
  ]);
  const files = new Map([
    ['file_pub_1', { id: 'file_pub_1', name: 'Notes.pdf', mimeType: 'application/pdf', size: 1024, parents: ['sub_cs201'], trashed: false }],
    ['file_priv_sub', { id: 'file_priv_sub', name: 'StudentAns.pdf', mimeType: 'application/pdf', size: 2048, parents: ['priv_dir'], trashed: false }]
  ]);
  folders.set('priv_dir', { id: 'priv_dir', name: '_Sangam Submissions', mimeType: 'application/vnd.google-apps.folder', parents: ['sub_cs201'], trashed: false });

  const isDesc = (entryId, ancestorId) => {
    let cur = folders.get(entryId) || files.get(entryId);
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.id === ancestorId) return true;
      const p = cur.parents?.[0];
      cur = p ? folders.get(p) : null;
    }
    return false;
  };

  return {
    _folders: folders,
    _files: files,
    async getIntegration(uid) {
      if (uid === 't1') return { status: 'connected', googleAccountId: 'g-t1', connectionGeneration: 1, rootFolderId: 'root_t1' };
      return null;
    },
    async getOrCreateCourseworkFolder() {
      return { id: 'root_t1', name: 'Sangam Coursework' };
    },
    async getValidAccessToken() {
      return 'tok-t1';
    },
    async isEntryInFolderSubtree(entryId, rootId) {
      return isDesc(entryId, rootId);
    },
    async getFileMetadata(id) {
      return folders.get(id) || files.get(id) || null;
    },
    async findFolderByName(parentId, name) {
      for (const f of folders.values()) {
        if (!f.trashed && f.parents?.[0] === parentId && f.name === name) return f;
      }
      return null;
    },
    async createSubfolder(parentId, name) {
      const id = 'fld_' + (++seq);
      const rec = { id, name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId], trashed: false, createdTime: new Date().toISOString() };
      folders.set(id, rec);
      return rec;
    },
    async uploadFileToFolder(parentId, name, mimeType, buf) {
      const id = 'fil_' + (++seq);
      const rec = { id, name, mimeType, size: buf.length, parents: [parentId], trashed: false, createdTime: new Date().toISOString(), modifiedTime: new Date().toISOString() };
      files.set(id, rec);
      return rec;
    },
    async updateDriveFileName(id, name) {
      const target = folders.get(id) || files.get(id);
      if (target) target.name = name;
      return { id, name };
    },
    async moveDriveEntry(id, destId) {
      const target = folders.get(id) || files.get(id);
      if (target) target.parents = [destId];
      return { id, parents: [destId] };
    },
    async trashDriveEntry(id) {
      const target = folders.get(id) || files.get(id);
      if (target) target.trashed = true;
      return { id, trashed: true };
    },
    async listCourseworkTree(rootId) {
      const outFolders = [];
      const outFiles = [];
      for (const f of folders.values()) {
        if (f.trashed || f.id === rootId) continue;
        if (isDesc(f.id, rootId)) outFolders.push({ ...f, parent: f.parents[0] === rootId ? null : f.parents[0] });
      }
      for (const fi of files.values()) {
        if (fi.trashed) continue;
        if (isDesc(fi.id, rootId)) outFiles.push({ ...fi, parent: fi.parents[0] === rootId ? null : fi.parents[0] });
      }
      return { folders: outFolders, files: outFiles, truncated: false };
    }
  };
}

function makeHarness() {
  process.env.TEST_MODE = 'true';
  const db = createMemoryDb({
    users: {
      t1: { uid: 't1', role: 'faculty', status: 'active', institution: 'DEMO_INST', name: 'Prof. One', email: 't1@demo.edu' },
      t2: { uid: 't2', role: 'faculty', status: 'active', institution: 'DEMO_INST', name: 'Prof. Two', email: 't2@demo.edu' }
    },
    authorized_staff: {
      't1@demo.edu': { email: 't1@demo.edu', role: 'faculty', status: 'active', institution: 'DEMO_INST' },
      't2@demo.edu': { email: 't2@demo.edu', role: 'faculty', status: 'active', institution: 'DEMO_INST' }
    },
    authorized_roles: {
      't1@demo.edu': { email: 't1@demo.edu', role: 'faculty', status: 'active', institution: 'DEMO_INST' },
      't2@demo.edu': { email: 't2@demo.edu', role: 'faculty', status: 'active', institution: 'DEMO_INST' }
    },
    faculty_subject_folders: {
      t1_sub1: { teacherUid: 't1', subjectId: 'sub1', subjectCode: 'CS201', subjectName: 'DSA', department: 'CS', year: '2nd Year', driveFolderId: 'sub_cs201', status: 'active' }
    },
    drive_folders: {
      priv_dir: { driveFolderId: 'priv_dir', ownerTeacherUid: 't1', folderCategory: FOLDER_CATEGORIES.PRIVATE_SUBMISSION }
    },
    study_materials: {
      mat_1: { teacherUid: 't1', driveFileId: 'file_pub_1', title: 'Unit 1 Notes', subjectId: 'sub1', isPublished: true, isYearWide: true, scope: 'year', status: 'published' }
    },
    private_submission_file_refs: {
      file_priv_sub: { driveFileId: 'file_priv_sub', teacherUid: 't1' }
    }
  });
  const drive = createFakeDrive();
  const svc = new StudyMaterialService();
  svc.customDb = db;
  svc.customDriveService = drive;
  return { db, drive, svc };
}

test('createDriveFolder invalidates teacher cache and registers USER_CREATED folder', async () => {
  const { svc, db } = makeHarness();
  const epochBefore = driveSyncCache.getEpoch('t1');
  const created = await svc.createDriveFolder({ callerUid: 't1', name: 'Module 1', parentId: 'sub_cs201' });
  assert.equal(created.folderCategory, FOLDER_CATEGORIES.USER_CREATED);
  assert.ok(driveSyncCache.getEpoch('t1') > epochBefore, 'createDriveFolder must bump teacher cache epoch');
  const reg = await db.collection('drive_folders').doc(created.id).get();
  assert.equal(reg.exists, true);
  assert.equal(reg.data().folderCategory, FOLDER_CATEGORIES.USER_CREATED);
});

test('browseDriveTree enriches folder/file policies while hiding private submissions and preserving legacy fields', async () => {
  const { svc } = makeHarness();
  const created = await svc.createDriveFolder({ callerUid: 't1', name: 'Module 1', parentId: 'sub_cs201' });
  const tree = await svc.browseDriveTree({ callerUid: 't1' });

  const sub = tree.folders.find((f) => f.id === 'sub_cs201');
  assert.equal(sub.folderCategory, FOLDER_CATEGORIES.SYSTEM_SUBJECT);
  assert.equal(sub.isProtected, true);
  assert.equal(sub.subjectCode, 'CS201');

  const usr = tree.folders.find((f) => f.id === created.id);
  assert.equal(usr.folderCategory, FOLDER_CATEGORIES.USER_CREATED);
  assert.equal(usr.isProtected, false);

  assert.equal(tree.folders.some((f) => f.id === 'priv_dir'), false, 'private submission folder must stay hidden');
  assert.equal(tree.files.some((f) => f.id === 'file_priv_sub'), false, 'private submission file must stay hidden');

  const pub = tree.files.find((f) => f.id === 'file_pub_1');
  assert.equal(pub.publicationStatus, 'published');
  assert.equal(pub.isPublished, true);
  assert.equal(pub.isProtected, true);
  assert.equal(pub.scope, 'year');
  // Legacy StudyMaterialRef fields preserved
  assert.ok('storageRef' in pub && 'inDrive' in pub && 'resourceEligibility' in pub);
});

test('uploadDriveFile creates nested USER_CREATED folders, invalidates cache, and blocks traversal paths', async () => {
  const { svc, db } = makeHarness();
  await assert.rejects(
    () => svc.uploadDriveFile({
      callerUid: 't1',
      fileBuffer: Buffer.from('%PDF-1.4\nhello'),
      originalFileName: 'bad.pdf',
      fileSize: 14,
      mimeType: 'application/pdf',
      parentId: 'sub_cs201',
      relativePath: '../escape/bad.pdf'
    }),
    (err) => err.statusCode === 400 && err.code === 'INVALID_FOLDER_NAME'
  );

  const epochBefore = driveSyncCache.getEpoch('t1');
  const uploaded = await svc.uploadDriveFile({
    callerUid: 't1',
    fileBuffer: Buffer.from('%PDF-1.4\nhello'),
    originalFileName: 'intro.pdf',
    fileSize: 14,
    mimeType: 'application/pdf',
    parentId: 'sub_cs201',
    relativePath: 'Module 1/Lecture Notes/intro.pdf'
  });
  assert.ok(uploaded.parent, 'nested upload must place file inside created subfolder');
  assert.ok(driveSyncCache.getEpoch('t1') > epochBefore, 'uploadDriveFile must bump teacher cache epoch');

  const reg = await db.collection('drive_folders').doc(uploaded.parent).get();
  assert.equal(reg.exists, true);
  assert.equal(reg.data().folderCategory, FOLDER_CATEGORIES.USER_CREATED);
});

test('protected root, subject folder, and published file block rename/move/trash with 403/409', async () => {
  const { svc } = makeHarness();
  await assert.rejects(() => svc.renameDriveFolder({ callerUid: 't1', folderId: 'root_t1', name: 'X' }), (e) => e.statusCode === 403);
  await assert.rejects(() => svc.renameDriveFolder({ callerUid: 't1', folderId: 'sub_cs201', name: 'X' }), (e) => e.statusCode === 403);
  await assert.rejects(() => svc.moveDriveFolder({ callerUid: 't1', folderId: 'sub_cs201', targetParentId: 'root_t1' }), (e) => e.statusCode === 403);
  await assert.rejects(() => svc.trashDriveFolder({ callerUid: 't1', folderId: 'sub_cs201' }), (e) => e.statusCode === 403);
  await assert.rejects(() => svc.trashDriveFile({ callerUid: 't1', fileId: 'file_pub_1' }), (e) => e.statusCode === 409);
});

test('custom folder cycle move is blocked and valid rename/move/trash invalidate cache', async () => {
  const { svc } = makeHarness();
  const a = await svc.createDriveFolder({ callerUid: 't1', name: 'A', parentId: 'sub_cs201' });
  const b = await svc.createDriveFolder({ callerUid: 't1', name: 'B', parentId: a.id });

  await assert.rejects(
    () => svc.moveDriveFolder({ callerUid: 't1', folderId: a.id, targetParentId: b.id }),
    (e) => e.statusCode === 400 && e.code === 'CIRCULAR_FOLDER_HIERARCHY'
  );

  const e1 = driveSyncCache.getEpoch('t1');
  await svc.renameDriveFolder({ callerUid: 't1', folderId: b.id, name: 'B Renamed' });
  assert.ok(driveSyncCache.getEpoch('t1') > e1);

  const e2 = driveSyncCache.getEpoch('t1');
  await svc.trashDriveFolder({ callerUid: 't1', folderId: b.id });
  assert.ok(driveSyncCache.getEpoch('t1') > e2);
});

test('cache invalidation helper exists in source for uploadToDriveSubjectFolder, publishFromDriveFile, and deleteStudyMaterial', () => {
  const src = fs.readFileSync(new URL('../server/services/studyMaterialService.js', import.meta.url), 'utf8');
  assert.ok(src.includes('maxSizeBytes: MAX_UPLOAD_SIZE_BYTES'), 'uploadToDriveSubjectFolder must use 50 MiB limit');
  const count = (src.match(/driveSyncCache\.invalidateTeacher\(/g) || []).length;
  assert.ok(count >= 11, `Expected >=11 invalidateTeacher calls in studyMaterialService.js, got ${count}`);
});
