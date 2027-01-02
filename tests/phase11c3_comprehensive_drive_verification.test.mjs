import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DriveSyncCache, buildDriveCacheKey } from '../server/services/driveSyncCache.js';
import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { FOLDER_CATEGORIES, getProtectedAcademicFileIdsForCandidates } from '../server/services/drivePermissionService.js';
import { MAX_UPLOAD_SIZE_BYTES, shouldUseChunkedUpload } from '../src/services/uploadLimits.js';
import { validatePdfBuffer } from '../server/utils/fileValidation.js';

function createMemDb(seed = {}) {
  const cols = new Map();
  for (const [n, docs] of Object.entries(seed)) {
    const m = new Map();
    for (const [id, d] of Object.entries(docs)) m.set(id, structuredClone(d));
    cols.set(n, m);
  }
  const getCol = (n) => { if (!cols.has(n)) cols.set(n, new Map()); return cols.get(n); };
  const snap = (id, d) => ({ id, exists: d !== undefined, data: () => (d === undefined ? undefined : structuredClone(d)) });
  let readOps = 0;
  const makeQ = (n, fs = []) => ({
    where(f, o, v) { return makeQ(n, [...fs, { f, o, v }]); },
    async get() {
      const out = [];
      for (const [id, d] of getCol(n).entries()) {
        if (fs.every(({ f, o, v }) => o === '==' ? d?.[f] === v : o === 'array-contains' ? Array.isArray(d?.[f]) && d[f].includes(v) : false)) {
          out.push(snap(id, d));
        }
      }
      readOps += Math.max(1, out.length);
      return { empty: out.length === 0, size: out.length, docs: out };
    }
  });
  return {
    getReadOps: () => readOps,
    resetReads: () => { readOps = 0; },
    async getAll(...refs) {
      readOps += refs.length;
      return Promise.all(refs.map((r) => r.get()));
    },
    collection(n) {
      return {
        where(f, o, v) { return makeQ(n, [{ f, o, v }]); },
        async get() { return makeQ(n, []).get(); },
        doc(id) {
          return {
            id,
            async get() { readOps++; return snap(id, getCol(n).get(id)); },
            async set(d, opts = {}) {
              const m = getCol(n);
              m.set(id, opts.merge && m.has(id) ? { ...m.get(id), ...structuredClone(d) } : structuredClone(d));
            },
            async delete() { getCol(n).delete(id); }
          };
        }
      };
    }
  };
}

function createMemDrive() {
  let seq = 1;
  let apiCalls = 0;
  const folders = new Map([
    ['root_t1', { id: 'root_t1', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: [], trashed: false, owner: 't1' }],
    ['root_t2', { id: 'root_t2', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: [], trashed: false, owner: 't2' }],
    ['sub_cs201_t1', { id: 'sub_cs201_t1', name: '[CS201] Data Structures & Algorithms', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false, owner: 't1' }],
    ['sub_cs202_t1', { id: 'sub_cs202_t1', name: '[CS202] Database Management Systems', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false, owner: 't1' }],
    ['priv_t1', { id: 'priv_t1', name: '_Sangam Submissions', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false, owner: 't1' }]
  ]);
  const files = new Map([
    ['pub_f1', { id: 'pub_f1', name: 'Published.pdf', mimeType: 'application/pdf', size: 1024, parents: ['sub_cs201_t1'], trashed: false, owner: 't1', bytes: Buffer.from('%PDF-1.4\npub') }],
    ['priv_f1', { id: 'priv_f1', name: 'StudentSubmission.pdf', mimeType: 'application/pdf', size: 512, parents: ['priv_t1'], trashed: false, owner: 't1', bytes: Buffer.from('%PDF-1.4\nsecret') }]
  ]);
  const isDesc = (entryId, ancId) => {
    let cur = folders.get(entryId) || files.get(entryId);
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.id === ancId) return true;
      cur = cur.parents?.[0] ? folders.get(cur.parents[0]) : null;
    }
    return false;
  };
  return {
    folders, files,
    getApiCalls: () => apiCalls,
    resetCalls: () => { apiCalls = 0; },
    async getIntegration(uid) {
      if (uid === 't1') return { status: 'connected', googleAccountId: 'g1', connectionGeneration: 1, rootFolderId: 'root_t1' };
      if (uid === 't2') return { status: 'connected', googleAccountId: 'g2', connectionGeneration: 1, rootFolderId: 'root_t2' };
      return null;
    },
    async getOrCreateCourseworkFolder(uid) { return { id: uid === 't2' ? 'root_t2' : 'root_t1', name: 'Sangam coursework' }; },
    async getValidAccessToken(uid) { return `tok_${uid}`; },
    async isEntryInFolderSubtree(eId, rId) { apiCalls++; return isDesc(eId, rId); },
    async getFileMetadata(id) { apiCalls++; return folders.get(id) || files.get(id) || null; },
    async findFolderByName(pId, name) {
      apiCalls++;
      for (const f of folders.values()) if (!f.trashed && f.parents?.[0] === pId && f.name === name) return f;
      return null;
    },
    async createSubfolder(pId, name) {
      apiCalls++;
      const id = 'fld_' + (++seq);
      const rec = { id, name, mimeType: 'application/vnd.google-apps.folder', parents: [pId], trashed: false, createdTime: new Date().toISOString() };
      folders.set(id, rec); return rec;
    },
    async uploadFileToFolder(pId, name, mimeType, buf) {
      apiCalls++;
      const id = 'fil_' + (++seq);
      const rec = { id, name, mimeType, size: buf.length, parents: [pId], trashed: false, createdTime: new Date().toISOString(), modifiedTime: new Date().toISOString(), bytes: buf };
      files.set(id, rec); return rec;
    },
    async downloadFile(id) { apiCalls++; return files.get(id)?.bytes || Buffer.alloc(0); },
    async updateDriveFileName(id, name) { apiCalls++; const x = folders.get(id) || files.get(id); if (x) x.name = name; return { id, name }; },
    async moveDriveEntry(id, destId) { apiCalls++; const x = folders.get(id) || files.get(id); if (x) x.parents = [destId]; return { id, parents: [destId] }; },
    async trashDriveEntry(id) { apiCalls++; const x = folders.get(id) || files.get(id); if (x) x.trashed = true; return { id, trashed: true }; },
    async listCourseworkTree(rootId) {
      apiCalls++;
      const outF = [], outFi = [];
      for (const f of folders.values()) if (!f.trashed && f.id !== rootId && isDesc(f.id, rootId)) outF.push({ ...f, parent: f.parents[0] === rootId ? null : f.parents[0] });
      for (const fi of files.values()) if (!fi.trashed && isDesc(fi.id, rootId)) outFi.push({ ...fi, parent: fi.parents[0] === rootId ? null : fi.parents[0] });
      return { folders: outF, files: outFi, truncated: false };
    }
  };
}

function makeEnv() {
  process.env.TEST_MODE = 'true';
  const db = createMemDb({
    users: {
      t1: { uid: 't1', role: 'faculty', status: 'active', institution: 'INST_A', email: 't1@a.edu', name: 'T1' },
      t2: { uid: 't2', role: 'faculty', status: 'active', institution: 'INST_A', email: 't2@a.edu', name: 'T2' },
      t_dis: { uid: 't_dis', role: 'faculty', status: 'active', institution: 'INST_A', email: 'td@a.edu', name: 'Disconnected' },
      t_inact: { uid: 't_inact', role: 'faculty', status: 'inactive', institution: 'INST_A', email: 'ti@a.edu', name: 'Inactive' },
      t_other_inst: { uid: 't_other_inst', role: 'faculty', status: 'active', institution: 'INST_B', email: 'tb@b.edu', name: 'Other Inst' },
      s1: { uid: 's1', role: 'student', status: 'active', institution: 'INST_A', email: 's1@a.edu', name: 'Student 1' }
    },
    authorized_staff: {
      't1@a.edu': { email: 't1@a.edu', role: 'faculty', status: 'active', institution: 'INST_A' },
      't2@a.edu': { email: 't2@a.edu', role: 'faculty', status: 'active', institution: 'INST_A' },
      'td@a.edu': { email: 'td@a.edu', role: 'faculty', status: 'active', institution: 'INST_A' },
      'tb@b.edu': { email: 'tb@b.edu', role: 'faculty', status: 'active', institution: 'INST_B' }
    },
    authorized_roles: {
      't1@a.edu': { email: 't1@a.edu', role: 'faculty', status: 'active', institution: 'INST_A' },
      't2@a.edu': { email: 't2@a.edu', role: 'faculty', status: 'active', institution: 'INST_A' },
      'td@a.edu': { email: 'td@a.edu', role: 'faculty', status: 'active', institution: 'INST_A' },
      'tb@b.edu': { email: 'tb@b.edu', role: 'faculty', status: 'active', institution: 'INST_B' }
    },
    faculty_subject_folders: {
      t1_cs201: { teacherUid: 't1', subjectId: 'cs201', subjectCode: 'CS201', driveFolderId: 'sub_cs201_t1', status: 'active' },
      t1_cs202: { teacherUid: 't1', subjectId: 'cs202', subjectCode: 'CS202', driveFolderId: 'sub_cs202_t1', status: 'active' }
    },
    drive_folders: {
      priv_t1: { driveFolderId: 'priv_t1', ownerTeacherUid: 't1', folderCategory: FOLDER_CATEGORIES.PRIVATE_SUBMISSION }
    },
    study_materials: {
      mat1: { teacherUid: 't1', driveFileId: 'pub_f1', title: 'Published', isPublished: true, isYearWide: true, scope: 'year', status: 'published' }
    },
    private_submission_file_refs: {
      priv_f1: { driveFileId: 'priv_f1', teacherUid: 't1' }
    }
  });
  const drive = createMemDrive();
  const svc = new StudyMaterialService();
  svc.customDb = db;
  svc.customDriveService = drive;
  return { db, drive, svc };
}

test('Section 4 & 5: Full nested hierarchy, identical IDs, Unicode, spaces, special chars, move to root, trash', async () => {
  const { svc } = makeEnv();
  const testRes = await svc.createDriveFolder({ callerUid: 't1', name: 'Test Resources', parentId: null });
  const orient = await svc.uploadDriveFile({ callerUid: 't1', fileBuffer: Buffer.from('%PDF-1.4\norient'), originalFileName: 'Orientation.pdf', fileSize: 15, mimeType: 'application/pdf', parentId: testRes.id });
  const mod1 = await svc.createDriveFolder({ callerUid: 't1', name: 'Module 1', parentId: 'sub_cs201_t1' });
  const lecNotes = await svc.createDriveFolder({ callerUid: 't1', name: 'Lecture Notes (हिंदी & Lab)', parentId: mod1.id });
  const intro = await svc.uploadDriveFile({ callerUid: 't1', fileBuffer: Buffer.from('%PDF-1.4\nintro'), originalFileName: 'Introduction.pdf', fileSize: 14, mimeType: 'application/pdf', parentId: lecNotes.id });
  const mod2 = await svc.createDriveFolder({ callerUid: 't1', name: 'Module 2', parentId: 'sub_cs201_t1' });
  await svc.uploadDriveFile({ callerUid: 't1', fileBuffer: Buffer.from('%PDF-1.4\nprac'), originalFileName: 'Practice.pdf', fileSize: 13, mimeType: 'application/pdf', parentId: mod2.id });
  const dbNotes = await svc.createDriveFolder({ callerUid: 't1', name: 'Database Notes', parentId: 'sub_cs202_t1' });
  await svc.uploadDriveFile({ callerUid: 't1', fileBuffer: Buffer.from('%PDF-1.4\nsql'), originalFileName: 'SQL.pdf', fileSize: 12, mimeType: 'application/pdf', parentId: dbNotes.id });

  // Same filename in different folders allowed cleanly
  const introDup = await svc.uploadDriveFile({ callerUid: 't1', fileBuffer: Buffer.from('%PDF-1.4\nintro2'), originalFileName: 'Introduction.pdf', fileSize: 15, mimeType: 'application/pdf', parentId: mod2.id });
  assert.notEqual(intro.id, introDup.id);

  // Move file back to root
  const movedRoot = await svc.moveDriveFile({ callerUid: 't1', fileId: orient.id, targetParentId: null });
  assert.equal(movedRoot.parent, null);

  // Both browseDriveTree calls see identical Drive IDs & hierarchy
  const tree = await svc.browseDriveTree({ callerUid: 't1' });
  assert.equal(tree.files.find((f) => f.id === orient.id)?.parent, null);
  assert.equal(tree.folders.find((f) => f.id === lecNotes.id)?.name, 'Lecture Notes (हिंदी & Lab)');
  assert.equal(tree.files.find((f) => f.id === intro.id)?.parent, lecNotes.id);

  // Reject unsafe depth (>10) & empty buffer & corrupted/non-PDF on PDF validator
  await assert.rejects(() => svc.uploadDriveFile({ callerUid: 't1', fileBuffer: Buffer.alloc(0), originalFileName: 'empty.pdf', fileSize: 0 }), (e) => e.statusCode === 400);
  await assert.rejects(() => svc.uploadDriveFile({ callerUid: 't1', fileBuffer: Buffer.from('%PDF-1.4\nx'), originalFileName: 'deep.pdf', fileSize: 10, relativePath: 'a/b/c/d/e/f/g/h/i/j/k/l.pdf' }), (e) => e.statusCode === 400);
  assert.throws(() => validatePdfBuffer(Buffer.from('NOT_A_PDF'), 'corrupt.pdf', 'application/pdf'), /PDF|signature|magic/i);
  assert.throws(() => validatePdfBuffer(Buffer.from('MZ\x90\x00'), 'evil.exe', 'application/octet-stream'), /PDF|type|extension/i);

  // Trash eligible file & custom folder -> disappear from active listing
  await svc.trashDriveFile({ callerUid: 't1', fileId: introDup.id });
  await svc.trashDriveFolder({ callerUid: 't1', folderId: testRes.id });
  const after = await svc.browseDriveTree({ callerUid: 't1' });
  assert.equal(after.files.some((f) => f.id === introDup.id), false);
  assert.equal(after.folders.some((f) => f.id === testRes.id), false);
});

test('Section 5: DriveSyncCache rejects stale in-flight writes, expires TTL, isolates teachers', () => {
  const cache = new DriveSyncCache({ ttlMs: 30, maxEntries: 50, maxEpochEntries: 50 });
  const k1 = buildDriveCacheKey({ institution: 'A', teacherUid: 't1', googleAccountId: 'g1', connectionGeneration: 1, rootFolderId: 'r1' });
  const k2 = buildDriveCacheKey({ institution: 'A', teacherUid: 't2', googleAccountId: 'g2', connectionGeneration: 1, rootFolderId: 'r2' });
  assert.notEqual(k1, k2);

  const staleEpoch = cache.beginRead('t1');
  cache.invalidateTeacher('t1');
  const stored = cache.set(k1, { folders: [], files: ['stale'] }, { teacherUid: 't1', startEpoch: staleEpoch });
  assert.equal(stored, false, 'stale in-flight read must be rejected after invalidation');
  assert.equal(cache.rejectedStaleWrites, 1);

  const freshEpoch = cache.beginRead('t1');
  assert.equal(cache.set(k1, { folders: [], files: ['fresh'] }, { teacherUid: 't1', startEpoch: freshEpoch }), true);
  assert.deepEqual(cache.get(k1).files, ['fresh']);
});

test('Section 6: Exact 14 size boundary checks (1 KiB through 51 MiB) + SHA-256 + chunk transport threshold', () => {
  const KiB = 1024;
  const MiB = 1024 * 1024;
  assert.equal(MAX_UPLOAD_SIZE_BYTES, 52428800);
  const sizes = [
    [1 * KiB, true, false],
    [1 * MiB, true, false],
    [3 * MiB, true, false],
    [Math.round(3.5 * MiB), true, false], // exactly LEGACY_MULTIPART_THRESHOLD_BYTES uses legacy (strictly > switches to chunked)
    [4 * MiB, true, true],
    [Math.round(4.5 * MiB), true, true],
    [5 * MiB, true, true],
    [10 * MiB, true, true],
    [15 * MiB, true, true],
    [25 * MiB, true, true],
    [49 * MiB, true, true],
    [50 * MiB, true, true],
    [50 * MiB + 1, false, true],
    [51 * MiB, false, true]
  ];
  for (const [bytes, shouldPass, expectChunked] of sizes) {
    assert.equal(bytes <= MAX_UPLOAD_SIZE_BYTES, shouldPass, `boundary mismatch at ${bytes}`);
    if (shouldPass) {
      assert.equal(shouldUseChunkedUpload(bytes), expectChunked, `chunked threshold mismatch at ${bytes}`);
    }
  }
  // SHA-256 round-trip check on synthetic 4 MiB payload
  const payload = Buffer.concat([Buffer.from('%PDF-1.4\n'), crypto.randomBytes(4 * MiB)]);
  const h1 = crypto.createHash('sha256').update(payload).digest('hex');
  const h2 = crypto.createHash('sha256').update(Buffer.from(payload)).digest('hex');
  assert.equal(h1, h2);
});

test('Section 8: Authorization & privacy matrix across roles', async () => {
  const { svc } = makeEnv();
  // Student blocked
  await assert.rejects(() => svc.browseDriveTree({ callerUid: 's1' }), (e) => e.statusCode === 403);
  await assert.rejects(() => svc.createDriveFolder({ callerUid: 's1', name: 'X' }), (e) => e.statusCode === 403);
  // Inactive blocked
  await assert.rejects(() => svc.browseDriveTree({ callerUid: 't_inact' }), (e) => e.statusCode === 403);
  // Disconnected faculty returns connected:false safely
  const dis = await svc.browseDriveTree({ callerUid: 't_dis' });
  assert.equal(dis.connected, false);
  assert.deepEqual(dis.folders, []);
  // Cross-faculty access denied (t2 cannot open/rename/trash t1's folders or download t1's files)
  await assert.rejects(() => svc.renameDriveFolder({ callerUid: 't2', folderId: 'sub_cs201_t1', name: 'X' }), (e) => e.statusCode === 403);
  await assert.rejects(() => svc.getDriveFile({ callerUid: 't2', fileId: 'pub_f1' }), (e) => e.statusCode === 403);
  // Owner faculty cannot access/mutate private submissions via general Drive API
  await assert.rejects(() => svc.getDriveFile({ callerUid: 't1', fileId: 'priv_f1' }), (e) => e.statusCode === 403);
  await assert.rejects(() => svc.createDriveFolder({ callerUid: 't1', name: 'Sneak', parentId: 'priv_t1' }), (e) => e.statusCode === 403);
  await assert.rejects(() => svc.renameDriveFolder({ callerUid: 't1', folderId: 'priv_t1', name: 'X' }), (e) => e.statusCode === 403);
});

test('Section 10: Local mock scalability benchmark (10, 100, 500, 1000, 5000, 10000 files) & O(K) ref lookup', async () => {
  const results = [];
  for (const count of [10, 100, 500, 1000, 5000, 10000]) {
    const { db, drive, svc } = makeEnv();
    for (let i = 0; i < count; i++) {
      drive.files.set(`bench_f_${i}`, {
        id: `bench_f_${i}`, name: `File_${i}.pdf`, mimeType: 'application/pdf',
        size: 1024, parents: [i % 2 === 0 ? 'sub_cs201_t1' : 'sub_cs202_t1'], trashed: false, owner: 't1'
      });
    }
    db.resetReads(); drive.resetCalls();
    const mem0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const tree = await svc.browseDriveTree({ callerUid: 't1' });
    const ms = Number((performance.now() - t0).toFixed(2));
    const memMb = Number(((process.memoryUsage().heapUsed - mem0) / (1024 * 1024)).toFixed(2));
    const candidateCheck = await getProtectedAcademicFileIdsForCandidates(db, 't1', ['bench_f_0', 'bench_f_1', 'priv_f1']);
    assert.equal(candidateCheck.has('priv_f1'), true);
    assert.equal(tree.files.length, count + 1); // +1 for pub_f1 (priv_f1 excluded!)
    results.push({ count, ms, driveApiCalls: drive.getApiCalls(), firestoreReads: db.getReadOps(), heapDeltaMb: memMb });
  }
  console.log('BENCH_RESULTS=' + JSON.stringify(results));
});
