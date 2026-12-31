import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.TEST_MODE = 'true';
process.env.NODE_ENV = 'test';
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

import { GoogleDriveService } from '../server/services/googleDriveService.js';
import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { subjectService } from '../server/services/subjectService.js';
import { encrypt } from '../server/services/encryptionService.js';
import { MockGoogleDriveAdapter } from '../scripts/demo_drive_adapter.mjs';
import { app } from '../server.js';
import { setCustomAuthService } from '../server/middleware/authMiddleware.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    failed++;
  }
}

class MockFirestore {
  constructor() {
    this.store = {
      users: {},
      authorized_staff: {},
      authorized_roles: {},
      subjects: {},
      teacher_allocations: {},
      teacher_subject_assignments: {},
      faculty_subject_folders: {},
      faculty_storage_integrations: {},
      drive_folders: {},
      study_materials: {},
      assignments: {},
      submissions: {}
    };
  }
  _coll(name) {
    if (!this.store[name]) this.store[name] = {};
    return this.store[name];
  }
  _clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }
  collection(name) {
    const coll = this._coll(name);
    const makeDocRef = (id) => ({
      id,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(coll, id),
        id,
        data: () => this._clone(coll[id])
      }),
      set: async (data, opts = {}) => {
        coll[id] = opts.merge && coll[id] ? { ...coll[id], ...this._clone(data) } : this._clone(data);
      },
      delete: async () => { delete coll[id]; }
    });
    const makeQuery = (preds = []) => ({
      where: (field, op, val) => makeQuery([...preds, { field, op, val }]),
      get: async () => {
        if (this.failQueryOn && this.failQueryOn(name)) throw new Error('DB_QUERY_FAIL');
        const docs = Object.entries(coll)
          .filter(([, d]) => preds.every((p) => p.op === '==' && d?.[p.field] === p.val))
          .map(([id, d]) => ({ id, exists: true, ref: makeDocRef(id), data: () => this._clone(d) }));
        return { empty: docs.length === 0, size: docs.length, docs };
      }
    });
    return { doc: makeDocRef, where: (f, o, v) => makeQuery([{ field: f, op: o, val: v }]) };
  }
  async runTransaction(fn) {
    const writes = [];
    const tx = {
      get: async (r) => r.get(),
      set: (r, d, o = {}) => writes.push({ r, d: this._clone(d), o }),
      delete: (r) => writes.push({ r, del: true })
    };
    const out = await fn(tx);
    for (const w of writes) {
      if (w.del) await w.r.delete();
      else await w.r.set(w.d, w.o);
    }
    return out;
  }
}

function seedTeacher(db, uid, inst, rootId, subjectId, subFolderId, { subStatus = 'active' } = {}) {
  const email = `${uid}@example.edu`;
  db.store.users[uid] = { uid, email, name: `Prof ${uid}`, role: 'faculty', status: 'active', institution: inst, department: 'Computer Science' };
  db.store.authorized_staff[email] = { role: 'faculty', authorized: true };
  db.store.subjects[subjectId] = { id: subjectId, name: 'DSA', code: 'CS201', institution: inst, department: 'Computer Science', year: '2nd Year' };
  db.store.teacher_subject_assignments[`tsa_${uid}_${subjectId}`] = {
    id: `tsa_${uid}_${subjectId}`, teacherUid: uid, subjectId, status: subStatus, institution: inst, driveFolderId: subFolderId
  };
  db.store.faculty_subject_folders[`${uid}_${subjectId}`] = {
    id: `${uid}_${subjectId}`, teacherUid: uid, subjectId, institution: inst,
    driveFolderId: subFolderId, driveFolderName: '[CS201] DSA', rootFolderId: rootId,
    folderCategory: 'SYSTEM_SUBJECT', status: subStatus
  };
  const a = encrypt('ya29.tok');
  const r = encrypt('1//ref');
  db.store.faculty_storage_integrations[uid] = {
    facultyUid: uid, provider: 'google', googleAccountId: `goog_${uid}`, accountEmail: email,
    status: 'connected', rootFolderId: rootId, rootFolderName: 'Sangam Coursework',
    encryptedAccessToken: a.encryptedData, accessTokenIv: a.iv, accessTokenAuthTag: a.authTag,
    encryptedRefreshToken: r.encryptedData, refreshTokenIv: r.iv, refreshTokenAuthTag: r.authTag,
    tokenExpiresAt: Date.now() + 3600 * 1000, connectionGeneration: 1
  };
}

function makeDriveMock() {
  let seq = 1;
  const entries = new Map();
  const mutations = [];
  const api = {
    entries,
    mutations,
    async verifyFolder(id) {
      const f = entries.get(id);
      return f && !f.trashed ? { exists: true, trashed: false, name: f.name } : { exists: false, trashed: Boolean(f?.trashed) };
    },
    async getFileMetadata(id) {
      const f = entries.get(id);
      return f ? { ...f, exists: !f.trashed } : null;
    },
    async listFilesInFolder(folderId) {
      return [...entries.values()].filter((e) => !e.trashed && (e.parents || []).includes(folderId));
    },
    async createSubfolder(parentId, name, _token, _desc, options = {}) {
      const id = `cf_${seq++}`;
      const e = { id, name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId], trashed: false, appProperties: options?.appProperties || {} };
      entries.set(id, e);
      return { id, name, parents: [parentId] };
    },
    async findFolderByName(parentId, name) {
      const hit = [...entries.values()].find((e) => !e.trashed && e.mimeType === 'application/vnd.google-apps.folder' && (e.parents || []).includes(parentId) && e.name === name);
      return hit ? { id: hit.id, name: hit.name, exists: true } : null;
    },
    async updateFileName(id, newName) {
      mutations.push({ op: 'rename', id, newName });
      const e = entries.get(id);
      if (!e) throw Object.assign(new Error('notFound'), { statusCode: 404 });
      e.name = newName;
      return { id, name: newName };
    },
    async moveEntry(id, newParentId) {
      mutations.push({ op: 'move', id, newParentId });
      const e = entries.get(id);
      if (!e) throw Object.assign(new Error('notFound'), { statusCode: 404 });
      e.parents = [newParentId];
      return { id, parents: [newParentId] };
    },
    async trashEntry(id) {
      mutations.push({ op: 'trash', id });
      const e = entries.get(id);
      if (!e) throw Object.assign(new Error('notFound'), { statusCode: 404 });
      e.trashed = true;
      return { id, trashed: true };
    }
  };
  return api;
}

function setupEnv() {
  const db = new MockFirestore();
  seedTeacher(db, 't1', 'INST_A', 'root_t1', 'sub_dsa', 'subj_dsa');
  seedTeacher(db, 't2', 'INST_B', 'root_t2', 'sub_os', 'subj_os');
  db.store.users['stu_1'] = { uid: 'stu_1', email: 'stu@example.edu', name: 'Stu', role: 'student', status: 'active', institution: 'INST_A' };
  db.store.users['dir_1'] = { uid: 'dir_1', email: 'dir@example.edu', name: 'Dir', role: 'director', status: 'active', institution: 'INST_A' };
  db.store.authorized_staff['dir@example.edu'] = { role: 'director', authorized: true };

  const drive = makeDriveMock();
  drive.entries.set('root_t1', { id: 'root_t1', name: 'Renamed Legacy Master', mimeType: 'application/vnd.google-apps.folder', parents: ['drive_root'], trashed: false });
  drive.entries.set('subj_dsa', { id: 'subj_dsa', name: '[CS201] DSA', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false });
  drive.entries.set('legacy_unclass', { id: 'legacy_unclass', name: 'Old Manual Folder', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false });
  drive.entries.set('priv_dir', { id: 'priv_dir', name: '_Sangam Submissions', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false });
  db.store.drive_folders['priv_dir'] = {
    driveFolderId: 'priv_dir', ownerTeacherUid: 't1', institution: 'INST_A', rootFolderId: 'root_t1',
    folderCategory: 'PRIVATE_SUBMISSION', lifecycleStatus: 'active'
  };
  drive.entries.set('root_t2', { id: 'root_t2', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: ['drive_root'], trashed: false });
  drive.entries.set('subj_os', { id: 'subj_os', name: '[CS302] OS', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t2'], trashed: false });

  // General file, published material, assignment paper, student submission
  drive.entries.set('file_gen', { id: 'file_gen', name: 'Notes.pdf', mimeType: 'application/pdf', parents: ['root_t1'], trashed: false });
  drive.entries.set('file_pub', { id: 'file_pub', name: 'Published.pdf', mimeType: 'application/pdf', parents: ['subj_dsa'], trashed: false });
  drive.entries.set('file_asg', { id: 'file_asg', name: 'QuestionPaper.pdf', mimeType: 'application/pdf', parents: ['root_t1'], trashed: false });
  drive.entries.set('file_sub', { id: 'file_sub', name: 'Submission.pdf', mimeType: 'application/pdf', parents: ['root_t1'], trashed: false });
  db.store.study_materials['mat_1'] = { id: 'mat_1', teacherUid: 't1', institution: 'INST_A', driveFileId: 'file_pub', status: 'active', isPublished: true };
  db.store.assignments['asg_1'] = { id: 'asg_1', teacherUid: 't1', institution: 'INST_A', driveFileId: 'file_asg' };
  db.store.submissions['subm_1'] = { id: 'subm_1', teacherUid: 't1', institution: 'INST_A', assignmentId: 'asg_1', driveFileId: 'file_sub' };

  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(drive);
  const sms = new StudyMaterialService();
  sms.setTestDb(db);
  sms.setCustomDriveService(gds);

  return { db, drive, gds, sms };
}

console.log('\n======================================================');
console.log(' SANGAM PHASE 4 â€” FILE MANAGEMENT & FOLDER PERMISSIONS');
console.log('======================================================\n');

// 1-4: Master & legacy master folder protection
await test('1-4: Master (including legacy renamed master) rejects rename, move, and trash with 403 PROTECTED_MASTER_FOLDER', async () => {
  const { sms, drive } = setupEnv();
  assert.equal(typeof sms.renameDriveFolder, 'function', 'renameDriveFolder must exist');
  await assert.rejects(() => sms.renameDriveFolder({ callerUid: 't1', folderId: 'root_t1', name: 'Hacked' }), (e) => e.statusCode === 403 && e.code === 'PROTECTED_MASTER_FOLDER');
  await assert.rejects(() => sms.moveDriveFolder({ callerUid: 't1', folderId: 'root_t1', targetParentId: 'subj_dsa' }), (e) => e.statusCode === 403 && e.code === 'PROTECTED_MASTER_FOLDER');
  await assert.rejects(() => sms.trashDriveFolder({ callerUid: 't1', folderId: 'root_t1' }), (e) => e.statusCode === 403 && e.code === 'PROTECTED_MASTER_FOLDER');
  assert.equal(drive.mutations.length, 0);
});

// 5-8: System subject folder (including revoked!) protection
await test('5-8: SYSTEM_SUBJECT folder (active and revoked) rejects rename, move, and trash with 403 PROTECTED_SUBJECT_FOLDER', async () => {
  const { sms, db, drive } = setupEnv();
  await assert.rejects(() => sms.renameDriveFolder({ callerUid: 't1', folderId: 'subj_dsa', name: 'Other' }), (e) => e.statusCode === 403 && e.code === 'PROTECTED_SUBJECT_FOLDER');
  await assert.rejects(() => sms.moveDriveFolder({ callerUid: 't1', folderId: 'subj_dsa', targetParentId: 'legacy_unclass' }), (e) => e.statusCode === 403 && e.code === 'PROTECTED_SUBJECT_FOLDER');
  await assert.rejects(() => sms.trashDriveFolder({ callerUid: 't1', folderId: 'subj_dsa' }), (e) => e.statusCode === 403 && e.code === 'PROTECTED_SUBJECT_FOLDER');

  // Even after subject unassignment (status='revoked'), protection persists!
  db.store.faculty_subject_folders['t1_sub_dsa'].status = 'revoked';
  await assert.rejects(() => sms.trashDriveFolder({ callerUid: 't1', folderId: 'subj_dsa' }), (e) => e.statusCode === 403 && e.code === 'PROTECTED_SUBJECT_FOLDER');
  assert.equal(drive.mutations.length, 0);
});

// 9-13: Custom folder full lifecycle (create, nested, rename, move, recoverable trash)
await test('9-13: USER_CREATED custom folder supports create, nested create, rename, move, and recoverable trash', async () => {
  const { sms, db, drive } = setupEnv();
  const f1 = await sms.createDriveFolder({ callerUid: 't1', name: 'Personal Notes', parentId: null });
  assert.equal(db.store.drive_folders[f1.id].folderCategory, 'USER_CREATED');

  const f2 = await sms.createDriveFolder({ callerUid: 't1', name: 'Week 1', parentId: f1.id });
  assert.equal(db.store.drive_folders[f2.id].parentFolderId, f1.id);

  const renamed = await sms.renameDriveFolder({ callerUid: 't1', folderId: f2.id, name: 'Week 01' });
  assert.equal(renamed.name, 'Week 01');

  const moved = await sms.moveDriveFolder({ callerUid: 't1', folderId: f2.id, targetParentId: 'subj_dsa' });
  assert.equal(moved.parent, 'subj_dsa');

  const trashed = await sms.trashDriveFolder({ callerUid: 't1', folderId: f1.id });
  assert.equal(trashed.trashed, true);
  assert.equal(drive.entries.get(f1.id).trashed, true, 'Must use recoverable trash, not permanent delete');
  assert.equal(db.store.drive_folders[f1.id].lifecycleStatus, 'trashed');
});

// 17-19: General file rename, move, recoverable trash
await test('17-19: General file supports rename, move, and recoverable trash without duplicating ID', async () => {
  const { sms, drive } = setupEnv();
  const r = await sms.renameDriveFile({ callerUid: 't1', fileId: 'file_gen', name: 'UpdatedNotes.pdf' });
  assert.equal(r.id, 'file_gen');
  assert.equal(r.name, 'UpdatedNotes.pdf');

  const m = await sms.moveDriveFile({ callerUid: 't1', fileId: 'file_gen', targetParentId: 'subj_dsa' });
  assert.equal(m.parent, 'subj_dsa');

  const t = await sms.trashDriveFile({ callerUid: 't1', fileId: 'file_gen' });
  assert.equal(t.trashed, true);
  assert.equal(drive.entries.get('file_gen').trashed, true);
});

// 20-23: Protected academic files & legacy unclassified folder protection
await test('20-23: Published materials, assignment papers, student submissions, and LEGACY_UNCLASSIFIED folders are protected', async () => {
  const { sms } = setupEnv();
  await assert.rejects(() => sms.trashDriveFile({ callerUid: 't1', fileId: 'file_pub' }), (e) => e.statusCode === 409 && e.code === 'RESOURCE_IN_ACADEMIC_USE');
  await assert.rejects(() => sms.trashDriveFile({ callerUid: 't1', fileId: 'file_asg' }), (e) => e.statusCode === 409 && e.code === 'RESOURCE_IN_ACADEMIC_USE');
  await assert.rejects(() => sms.trashDriveFile({ callerUid: 't1', fileId: 'file_sub' }), (e) => e.statusCode === 403 && e.code === 'PROTECTED_PRIVATE_SUBMISSION');
  await assert.rejects(() => sms.renameDriveFile({ callerUid: 't1', fileId: 'file_sub', name: 'Sneak.pdf' }), (e) => e.statusCode === 403 && e.code === 'PROTECTED_PRIVATE_SUBMISSION');
  await assert.rejects(() => sms.renameDriveFolder({ callerUid: 't1', folderId: 'legacy_unclass', name: 'X' }), (e) => e.statusCode === 403 && e.code === 'UNKNOWN_RESOURCE_CLASSIFICATION');
  await assert.rejects(() => sms.trashDriveFolder({ callerUid: 't1', folderId: 'legacy_unclass' }), (e) => e.statusCode === 403 && e.code === 'UNKNOWN_RESOURCE_CLASSIFICATION');
});

// 24-27: Cross-faculty, student, and Director isolation
await test('24-27: Cross-faculty, student, and unauthorized Director access rejected (zero access)', async () => {
  const { sms, db, drive } = setupEnv();
  await assert.rejects(() => sms.renameDriveFile({ callerUid: 't2', fileId: 'file_gen', name: 'Steal.pdf' }), (e) => e.statusCode === 403);
  await assert.rejects(() => sms.trashDriveFile({ callerUid: 'stu_1', fileId: 'file_gen' }), (e) => e.statusCode === 403 && e.code === 'FORBIDDEN_ROLE');
  // Disconnected Director -> fail closed (424)
  await assert.rejects(() => sms.renameDriveFolder({ callerUid: 'dir_1', folderId: 'subj_dsa', name: 'Dir' }), (e) => e.statusCode === 424 || e.statusCode === 403);
  // Connected Director with own Drive -> still strictly blocked (403) from teacher's folder!
  const a = encrypt('ya29.dir');
  const r = encrypt('1//dir');
  db.store.faculty_storage_integrations['dir_1'] = {
    facultyUid: 'dir_1', provider: 'google', googleAccountId: 'goog_dir', accountEmail: 'dir@example.edu',
    status: 'connected', rootFolderId: 'root_dir', rootFolderName: 'Sangam coursework',
    encryptedAccessToken: a.encryptedData, accessTokenIv: a.iv, accessTokenAuthTag: a.authTag,
    encryptedRefreshToken: r.encryptedData, refreshTokenIv: r.iv, refreshTokenAuthTag: r.authTag,
    tokenExpiresAt: Date.now() + 3600 * 1000, connectionGeneration: 1
  };
  drive.entries.set('root_dir', { id: 'root_dir', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: ['drive_root'], trashed: false });
  await assert.rejects(() => sms.renameDriveFolder({ callerUid: 'dir_1', folderId: 'subj_dsa', name: 'Dir' }), (e) => e.statusCode === 403);
});

// 28-30: Circular hierarchy, move into PRIVATE_SUBMISSION, protected descendant block
await test('28-30: Blocks circular moves, moving into PRIVATE_SUBMISSION, and trashing folder containing protected descendant', async () => {
  const { sms, db, drive } = setupEnv();
  const parent = await sms.createDriveFolder({ callerUid: 't1', name: 'Parent', parentId: null });
  const child = await sms.createDriveFolder({ callerUid: 't1', name: 'Child', parentId: parent.id });

  // Move into self
  await assert.rejects(() => sms.moveDriveFolder({ callerUid: 't1', folderId: parent.id, targetParentId: parent.id }), (e) => e.statusCode === 400 && e.code === 'CIRCULAR_FOLDER_HIERARCHY');
  // Move into descendant
  await assert.rejects(() => sms.moveDriveFolder({ callerUid: 't1', folderId: parent.id, targetParentId: child.id }), (e) => e.statusCode === 400 && e.code === 'CIRCULAR_FOLDER_HIERARCHY');
  // Move into PRIVATE_SUBMISSION
  await assert.rejects(() => sms.moveDriveFolder({ callerUid: 't1', folderId: child.id, targetParentId: 'priv_dir' }), (e) => e.statusCode === 403 && e.code === 'INVALID_DESTINATION');

  // Place a published material file inside child -> trash parent must be blocked!
  drive.entries.set('pub_inside', { id: 'pub_inside', name: 'KeepMe.pdf', mimeType: 'application/pdf', parents: [child.id], trashed: false });
  db.store.study_materials['mat_inside'] = { id: 'mat_inside', teacherUid: 't1', institution: 'INST_A', driveFileId: 'pub_inside', status: 'active', isPublished: true };
  await assert.rejects(() => sms.trashDriveFolder({ callerUid: 't1', folderId: parent.id }), (e) => e.statusCode === 403 && e.code === 'PROTECTED_DESCENDANT_PRESENT');
});

// 31: Incomplete descendant enumeration blocks destructive trash
await test('31: Incomplete descendant enumeration (truncated=true) rejects folder trash with 503', async () => {
  const { sms, gds } = setupEnv();
  const f = await sms.createDriveFolder({ callerUid: 't1', name: 'Huge', parentId: null });
  const origList = gds.listCourseworkTree.bind(gds);
  gds.listCourseworkTree = async (...args) => ({ ...(await origList(...args)), truncated: true });
  await assert.rejects(
    () => sms.trashDriveFolder({ callerUid: 't1', folderId: f.id }),
    (e) => e.statusCode === 503 && e.code === 'INCOMPLETE_DESCENDANT_ENUMERATION'
  );
});

// 32-34: Demo adapter moveEntry & trashEntry parity
await test('32-34: Demo adapter supports moveEntry & recoverable trashEntry', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-p4-demo-'));
  try {
    const adapter = new MockGoogleDriveAdapter({ rootDir: tmpRoot, env: process.env });
    adapter.connect('demo-t1', { googleAccountId: 'mock_t1' });
    const root = adapter.createFolder('demo-t1', 'Sangam coursework', { folderId: 'r1', appProperties: { sangamRole: 'master' } });
    const f1 = adapter.createFolder('demo-t1', 'Custom', { parentFolderId: root.id });
    const file = adapter.uploadFile('demo-t1', { fileName: 'a.pdf', buffer: Buffer.from('%PDF-1.4\n'), folderId: root.id });
    adapter.moveEntry(file.id, f1.id);
    assert.equal(adapter.getEntryMetadata(file.id).folderId, f1.id);
    adapter.trashEntry(file.id);
    assert.equal(adapter.listAllFiles('demo-t1').length, 0, 'Trashed file excluded from active list');
    assert.equal(adapter.getEntryMetadata(file.id).trashed, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// 35: Auth-gated new REST routes exist
await test('35: New Phase 4 REST endpoints require auth (401 without token)', async () => {
  let server;
  try {
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}/api/study-materials/drive`;
    for (const [method, p] of [
      ['PATCH', '/folders/f1/rename'],
      ['PATCH', '/folders/f1/move'],
      ['DELETE', '/folders/f1'],
      ['PATCH', '/files/file1/rename'],
      ['PATCH', '/files/file1/move'],
      ['DELETE', '/files/file1']
    ]) {
      const res = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' } });
      assert.equal(res.status, 401, `${method} ${p} must return 401 without auth`);
    }
  } finally {
    if (server) server.close();
  }
});

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
