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

import { SubjectService, subjectService } from '../server/services/subjectService.js';
import { GoogleDriveService, googleDriveService, stateManager } from '../server/services/googleDriveService.js';
import { encrypt } from '../server/services/encryptionService.js';
import { MockGoogleDriveAdapter } from '../scripts/demo_drive_adapter.mjs';
import { app } from '../server.js';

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

class TransactionalMockFirestore {
  constructor() {
    this.store = {
      users: {},
      authorized_staff: {},
      authorized_roles: {},
      subjects: {},
      teacher_allocations: {},
      teacher_subject_assignments: {},
      faculty_subject_folders: {},
      faculty_storage_integrations: {}
    };
    this._txChain = Promise.resolve();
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
      _collName: name,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(coll, id),
        id,
        data: () => this._clone(coll[id])
      }),
      set: async (data, opts = {}) => {
        if (opts.merge && coll[id]) {
          coll[id] = { ...coll[id], ...this._clone(data) };
        } else {
          coll[id] = this._clone(data);
        }
      },
      delete: async () => {
        delete coll[id];
      }
    });

    const makeQuery = (preds = []) => ({
      where: (field, op, val) => makeQuery([...preds, { field, op, val }]),
      get: async () => {
        const docs = Object.entries(coll)
          .filter(([, d]) => preds.every((p) => p.op === '==' && d?.[p.field] === p.val))
          .map(([id, d]) => ({
            id,
            exists: true,
            ref: makeDocRef(id),
            data: () => this._clone(d)
          }));
        return { empty: docs.length === 0, size: docs.length, docs };
      }
    });

    return { doc: makeDocRef, where: (f, o, v) => makeQuery([{ field: f, op: o, val: v }]) };
  }

  async runTransaction(fn) {
    let release;
    const prev = this._txChain;
    this._txChain = new Promise((res) => { release = res; });
    await prev;
    try {
      const writes = [];
      const tx = {
        get: async (docRef) => docRef.get(),
        set: (docRef, data, opts = {}) => writes.push({ type: 'set', docRef, data: this._clone(data), opts }),
        delete: (docRef) => writes.push({ type: 'delete', docRef })
      };
      const result = await fn(tx);
      for (const w of writes) {
        if (w.type === 'set') await w.docRef.set(w.data, w.opts);
        else await w.docRef.delete();
      }
      return result;
    } finally {
      release();
    }
  }
}

function seedConnectedFaculty(db, uid, { googleAccountId = `goog_${uid}`, email = `${uid}@example.edu`, rootFolderId = `root_${uid}` } = {}) {
  db.store.users[uid] = {
    uid,
    email,
    name: `Prof ${uid}`,
    role: 'faculty',
    status: 'active',
    institution: 'TEST_INST',
    department: 'Computer Science'
  };
  db.store.authorized_staff[email.toLowerCase()] = { role: 'faculty', authorized: true };
  const a = encrypt('ya29.valid');
  const r = encrypt('1//valid');
  db.store.faculty_storage_integrations[uid] = {
    facultyUid: uid,
    provider: 'google',
    googleAccountId,
    accountEmail: email,
    status: 'connected',
    rootFolderId,
    rootFolderName: 'Sangam coursework',
    encryptedAccessToken: a.encryptedData,
    accessTokenIv: a.iv,
    accessTokenAuthTag: a.authTag,
    encryptedRefreshToken: r.encryptedData,
    refreshTokenIv: r.iv,
    refreshTokenAuthTag: r.authTag,
    tokenExpiresAt: Date.now() + 3600 * 1000,
    connectionGeneration: 1
  };
}

function seedDirector(db, uid = 'dir_1', email = 'dir@example.edu') {
  db.store.users[uid] = {
    uid,
    email,
    name: 'Director One',
    role: 'director',
    status: 'active',
    institution: 'TEST_INST'
  };
  db.store.authorized_staff[email.toLowerCase()] = { role: 'director', authorized: true };
}

function seedSubject(db, id, name, code = '', extra = {}) {
  db.store.subjects[id] = {
    id,
    name,
    code,
    institution: 'TEST_INST',
    department: 'Computer Science',
    year: '2nd Year',
    ...extra
  };
}

function seedAllocation(db, teacherUid, section = 'Section A', dept = 'Computer Science', year = '2nd Year') {
  const id = `${teacherUid}_${dept}_${year}_${section}`;
  db.store.teacher_allocations[id] = {
    teacherUid,
    institution: 'TEST_INST',
    department: dept,
    year,
    section,
    authorized: true
  };
}

function makeDriveApi() {
  let seq = 1;
  const folders = new Map();
  const subfolderCreates = [];
  const api = {
    folders,
    subfolderCreates,
    metaOverride: null,
    createSubfolderOverride: null,
    async verifyFolder(folderId) {
      const f = folders.get(folderId);
      if (!f) return { exists: false, trashed: false, ambiguous: true, statusCode: 404 };
      return { exists: !f.trashed, trashed: Boolean(f.trashed), name: f.name };
    },
    async createFolder(name, _token, extra = {}) {
      const id = `master_${seq++}`;
      const f = { id, name, trashed: false, mimeType: 'application/vnd.google-apps.folder', appProperties: extra.appProperties || {} };
      folders.set(id, f);
      return { id, name };
    },
    async createSubfolder(parentId, name, _token, desc = '', options = {}) {
      if (api.createSubfolderOverride) return await api.createSubfolderOverride(parentId, name, _token, desc, options);
      const id = `sub_${seq++}`;
      const f = {
        id,
        name,
        parents: [parentId],
        trashed: false,
        mimeType: 'application/vnd.google-apps.folder',
        appProperties: options?.appProperties || {}
      };
      folders.set(id, f);
      subfolderCreates.push(f);
      return { id, name, parents: [parentId], appProperties: f.appProperties };
    },
    async findFolderByName(parentId, name) {
      for (const f of folders.values()) {
        if (!f.trashed && (f.parents || []).includes(parentId) && f.name === name) {
          return { id: f.id, name: f.name, exists: true };
        }
      }
      return null;
    },
    async getFileMetadata(fileId) {
      if (api.metaOverride) return await api.metaOverride(fileId);
      const f = folders.get(fileId);
      return f ? { ...f, exists: !f.trashed } : null;
    },
    async updateDriveFileName(fileId, newName) {
      const f = folders.get(fileId);
      if (f) f.name = newName;
      return f;
    }
  };
  return api;
}

console.log('\n======================================================');
console.log(' SANGAM PHASE 2 â€” AUTOMATIC SUBJECT FOLDER PROVISIONING');
console.log('======================================================\n');

// 1. TEST-03: Director assigns DSA & Digital Electronics -> SYSTEM_SUBJECT + non-PII appProperties
await test('1 (TEST-03): Director assigning DSA & Digital Electronics creates SYSTEM_SUBJECT folders with non-PII appProperties', async () => {
  const db = new TransactionalMockFirestore();
  seedDirector(db);
  seedConnectedFaculty(db, 't1');
  seedAllocation(db, 't1', 'Section A');
  seedSubject(db, 'sub_dsa', 'DSA', 'CS201');
  seedSubject(db, 'sub_de', 'Digital Electronics', 'EC201');

  const driveApi = makeDriveApi();
  driveApi.folders.set('root_t1', { id: 'root_t1', name: 'Sangam coursework', trashed: false, mimeType: 'application/vnd.google-apps.folder' });
  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(driveApi);
  const svc = new SubjectService();
  svc.setTestDb(db);
  svc.setTestDriveService(gds);

  const r1 = await svc.assignTeacherToSubject({ callerUid: 'dir_1', teacherUid: 't1', subjectId: 'sub_dsa', section: 'Section A' });
  const r2 = await svc.assignTeacherToSubject({ callerUid: 'dir_1', teacherUid: 't1', subjectId: 'sub_de', section: 'Section A' });

  assert.equal(r1.assignment.driveFolderStatus, 'active');
  assert.equal(r2.assignment.driveFolderStatus, 'active');
  assert.equal(driveApi.subfolderCreates.length, 2);

  const m1 = db.store.faculty_subject_folders['t1_sub_dsa'];
  assert.equal(m1.folderCategory, 'SYSTEM_SUBJECT', 'Mapping must record folderCategory=SYSTEM_SUBJECT');
  assert.equal(driveApi.subfolderCreates[0].appProperties?.sangamRole, 'system_subject');
  assert.equal(driveApi.subfolderCreates[0].appProperties?.subjectId, 'sub_dsa');
  assert.equal(driveApi.subfolderCreates[0].appProperties?.email, undefined, 'No PII in appProperties');
});

// 2. EDGE-08: Multi-section assignment reuses exact single folder
await test('2 (EDGE-08): Assigning same subject to Section A & Section B reuses one folder', async () => {
  const db = new TransactionalMockFirestore();
  seedDirector(db);
  seedConnectedFaculty(db, 't_ms');
  seedAllocation(db, 't_ms', 'Section A');
  seedAllocation(db, 't_ms', 'Section B');
  seedSubject(db, 'sub_dsa', 'DSA', 'CS201');

  const driveApi = makeDriveApi();
  driveApi.folders.set('root_t_ms', { id: 'root_t_ms', name: 'Sangam coursework', trashed: false, mimeType: 'application/vnd.google-apps.folder' });
  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(driveApi);
  const svc = new SubjectService();
  svc.setTestDb(db);
  svc.setTestDriveService(gds);

  const a1 = await svc.assignTeacherToSubject({ callerUid: 'dir_1', teacherUid: 't_ms', subjectId: 'sub_dsa', section: 'Section A' });
  const a2 = await svc.assignTeacherToSubject({ callerUid: 'dir_1', teacherUid: 't_ms', subjectId: 'sub_dsa', section: 'Section B' });
  assert.equal(a1.assignment.driveFolderId, a2.assignment.driveFolderId);
  assert.equal(driveApi.subfolderCreates.length, 1);
});

// 3. EDGE-10: Re-assigning a previously FAILED subject retries provisioning cleanly
await test('3 (EDGE-10): Re-assigning a previously failed assignment retries and activates folder without duplicating', async () => {
  const db = new TransactionalMockFirestore();
  seedDirector(db);
  seedConnectedFaculty(db, 't_fail');
  seedAllocation(db, 't_fail', 'Section A');
  seedSubject(db, 'sub_cn', 'Computer Networks', 'CS301');

  const driveApi = makeDriveApi();
  driveApi.folders.set('root_t_fail', { id: 'root_t_fail', name: 'Sangam coursework', trashed: false, mimeType: 'application/vnd.google-apps.folder' });
  driveApi.createSubfolderOverride = async () => {
    const e = new Error('Drive 503 transient');
    e.statusCode = 503;
    throw e;
  };
  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(driveApi);
  const svc = new SubjectService();
  svc.setTestDb(db);
  svc.setTestDriveService(gds);

  const first = await svc.assignTeacherToSubject({ callerUid: 'dir_1', teacherUid: 't_fail', subjectId: 'sub_cn', section: 'Section A' });
  assert.equal(first.assignment.driveFolderStatus, 'failed');

  // Now Drive recovers -> retry via re-assignment
  driveApi.createSubfolderOverride = null;
  const second = await svc.assignTeacherToSubject({ callerUid: 'dir_1', teacherUid: 't_fail', subjectId: 'sub_cn', section: 'Section A' });
  assert.equal(second.assignment.driveFolderStatus, 'active', 'Failed assignment must retry and succeed');
  assert.ok(second.assignment.driveFolderId);
  assert.equal(driveApi.subfolderCreates.length, 1);
});

// 4. Cross-instance concurrency lease lock on getOrCreateSubjectFolder
await test('4: Cross-instance concurrent getOrCreateSubjectFolder uses Firestore lease and creates exactly one folder', async () => {
  const db = new TransactionalMockFirestore();
  seedConnectedFaculty(db, 't_conc');
  seedSubject(db, 'sub_os', 'Operating Systems', 'CS302');
  db.store.teacher_subject_assignments['tsa_1'] = {
    id: 'tsa_1',
    teacherUid: 't_conc',
    subjectId: 'sub_os',
    status: 'active',
    driveFolderStatus: 'deferred'
  };

  const driveApi = makeDriveApi();
  driveApi.folders.set('root_t_conc', { id: 'root_t_conc', name: 'Sangam coursework', trashed: false, mimeType: 'application/vnd.google-apps.folder' });
  driveApi.createSubfolderOverride = async (parentId, name, _t, _d, options) => {
    await new Promise((r) => setTimeout(r, 40));
    const id = `sub_conc_${driveApi.subfolderCreates.length + 1}`;
    const f = { id, name, parents: [parentId], trashed: false, mimeType: 'application/vnd.google-apps.folder', appProperties: options?.appProperties || {} };
    driveApi.folders.set(id, f);
    driveApi.subfolderCreates.push(f);
    return { id, name, parents: [parentId] };
  };

  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(driveApi);
  const svcA = new SubjectService();
  svcA.setTestDb(db);
  svcA.setTestDriveService(gds);
  const svcB = new SubjectService();
  svcB.setTestDb(db);
  svcB.setTestDriveService(gds);

  const [rA, rB] = await Promise.all([
    svcA.getOrCreateSubjectFolder({ teacherUid: 't_conc', subjectId: 'sub_os' }),
    svcB.getOrCreateSubjectFolder({ teacherUid: 't_conc', subjectId: 'sub_os' })
  ]);
  assert.equal(rA.driveFolderId, rB.driveFolderId);
  assert.equal(driveApi.subfolderCreates.length, 1, 'Cross-instance calls must create exactly one folder');
});

// 5. Temporary 429/503 or 401 during metadata check preserves existing driveFolderId
await test('5: Temporary 429/503 or 401 during subject folder verify preserves binding (no duplicate)', async () => {
  const db = new TransactionalMockFirestore();
  seedConnectedFaculty(db, 't_tmp');
  seedSubject(db, 'sub_db', 'DBMS', 'CS303');
  db.store.teacher_subject_assignments['tsa_db'] = {
    id: 'tsa_db', teacherUid: 't_tmp', subjectId: 'sub_db', status: 'active'
  };
  db.store.faculty_subject_folders['t_tmp_sub_db'] = {
    id: 't_tmp_sub_db', teacherUid: 't_tmp', subjectId: 'sub_db', driveFolderId: 'existing_db_folder',
    driveFolderName: '[CS303] DBMS', rootFolderId: 'root_t_tmp', status: 'active', folderCategory: 'SYSTEM_SUBJECT'
  };

  const driveApi = makeDriveApi();
  driveApi.folders.set('root_t_tmp', { id: 'root_t_tmp', name: 'Sangam coursework', trashed: false, mimeType: 'application/vnd.google-apps.folder' });
  driveApi.metaOverride = async () => {
    const e = new Error('Too Many Requests');
    e.statusCode = 429;
    e.code = 'DRIVE_TEMPORARY_ERROR';
    throw e;
  };
  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(driveApi);
  const svc = new SubjectService();
  svc.setTestDb(db);
  svc.setTestDriveService(gds);

  await assert.rejects(
    () => svc.getOrCreateSubjectFolder({ teacherUid: 't_tmp', subjectId: 'sub_db' }),
    /429|Too Many Requests/i
  );
  assert.equal(driveApi.subfolderCreates.length, 0, 'Must NEVER create duplicate folder on transient 429/503');
  assert.equal(db.store.faculty_subject_folders['t_tmp_sub_db'].driveFolderId, 'existing_db_folder');
});

// 6. TEST-04: ensureTeacherSubjectFolders updates teacher_subject_assignments records too
await test('6 (TEST-04): ensureTeacherSubjectFolders syncs newly provisioned folder IDs back to teacher_subject_assignments', async () => {
  const db = new TransactionalMockFirestore();
  seedConnectedFaculty(db, 't_pre');
  seedSubject(db, 'sub_dsa', 'DSA', 'CS201');
  db.store.teacher_subject_assignments['tsa_pre_a'] = {
    id: 'tsa_pre_a', teacherUid: 't_pre', subjectId: 'sub_dsa', section: 'Section A', status: 'active',
    driveFolderId: null, driveFolderStatus: 'deferred'
  };
  db.store.teacher_subject_assignments['tsa_pre_b'] = {
    id: 'tsa_pre_b', teacherUid: 't_pre', subjectId: 'sub_dsa', section: 'Section B', status: 'active',
    driveFolderId: null, driveFolderStatus: 'failed', driveFolderError: 'old transient error'
  };

  const driveApi = makeDriveApi();
  driveApi.folders.set('root_t_pre', { id: 'root_t_pre', name: 'Sangam coursework', trashed: false, mimeType: 'application/vnd.google-apps.folder' });
  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(driveApi);
  const svc = new SubjectService();
  svc.setTestDb(db);
  svc.setTestDriveService(gds);

  const summary = await svc.ensureTeacherSubjectFolders('t_pre');
  assert.equal(summary.provisioned.length, 1);
  assert.equal(summary.errors.length, 0);

  const a = db.store.teacher_subject_assignments['tsa_pre_a'];
  const b = db.store.teacher_subject_assignments['tsa_pre_b'];
  assert.equal(a.driveFolderStatus, 'active', 'Assignment A must be updated to active');
  assert.equal(b.driveFolderStatus, 'active', 'Assignment B must be updated to active');
  assert.equal(a.driveFolderId, b.driveFolderId, 'Both sections share same subject folder ID');
  assert.equal(b.driveFolderError, null, 'Previous error must be cleared on success');
});

// 7. TEST-04 OAuth callback integration: connecting Drive auto-provisions master + pre-assigned subjects (non-fatal)
await test('7 (TEST-04 Callback): OAuth callback calls ensureTeacherSubjectFolders and preserves tokens on partial failure', async () => {
  const db = new TransactionalMockFirestore();
  seedSubject(db, 'sub_ok', 'DSA', 'CS201');
  seedSubject(db, 'sub_bad', 'Broken Subject', 'CS999');
  db.store.users['t_cb'] = { uid: 't_cb', email: 'cb@example.edu', name: 'CB', role: 'faculty', status: 'active', institution: 'TEST_INST' };
  db.store.teacher_subject_assignments['tsa_ok'] = {
    id: 'tsa_ok', teacherUid: 't_cb', subjectId: 'sub_ok', status: 'active', driveFolderStatus: 'deferred', driveFolderId: null
  };
  db.store.teacher_subject_assignments['tsa_bad'] = {
    id: 'tsa_bad', teacherUid: 't_cb', subjectId: 'sub_bad', status: 'active', driveFolderStatus: 'deferred', driveFolderId: null
  };

  const origGdsDb = googleDriveService.customDb;
  const origGdsApi = googleDriveService.customDriveApi;
  const origSubDb = subjectService.customDb;
  const origSubDrive = subjectService.customDriveService;
  const origExchange = googleDriveService.exchangeCodeForTokens;
  const origProfile = googleDriveService.fetchUserProfile;
  const origState = stateManager.consumeState;

  const driveApi = makeDriveApi();
  driveApi.createSubfolderOverride = async (parentId, name, _t, _d, options) => {
    if (name.includes('Broken')) {
      const e = new Error('Drive 503');
      e.statusCode = 503;
      throw e;
    }
    const id = `cb_sub_${driveApi.subfolderCreates.length + 1}`;
    const f = { id, name, parents: [parentId], trashed: false, appProperties: options?.appProperties || {} };
    driveApi.folders.set(id, f);
    driveApi.subfolderCreates.push(f);
    return { id, name, parents: [parentId] };
  };

  let server;
  try {
    googleDriveService.customDb = db;
    googleDriveService.setTestDriveApi(driveApi);
    subjectService.setTestDb(db);
    subjectService.setTestDriveService(googleDriveService);
    stateManager.consumeState = async () => ({ teacherUid: 't_cb' });
    googleDriveService.exchangeCodeForTokens = async () => ({
      access_token: 'ya29.cb', refresh_token: '1//cb',
      scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email',
      expiry_date: Date.now() + 3600 * 1000
    });
    googleDriveService.fetchUserProfile = async () => ({ id: 'goog_cb_p2', email: 'cb@example.edu', name: 'CB' });

    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;

    const res = await fetch(`http://127.0.0.1:${port}/api/storage/google/callback?code=ok&state=s2`, {
      redirect: 'manual',
      headers: { Accept: 'application/json' }
    });
    assert.equal(res.status, 200);
    assert.equal(db.store.faculty_storage_integrations['t_cb'].status, 'connected');
    assert.equal(db.store.teacher_subject_assignments['tsa_ok'].driveFolderStatus, 'active', 'Pre-assigned OK subject must provision on callback');
    assert.equal(db.store.teacher_subject_assignments['tsa_bad'].driveFolderStatus, 'failed', 'Failed subject must record failed for retry');
  } finally {
    if (server) server.close();
    googleDriveService.customDb = origGdsDb;
    googleDriveService.customDriveApi = origGdsApi;
    subjectService.customDb = origSubDb;
    subjectService.customDriveService = origSubDrive;
    googleDriveService.exchangeCodeForTokens = origExchange;
    googleDriveService.fetchUserProfile = origProfile;
    stateManager.consumeState = origState;
  }
});

// 8. Unassign preserves Drive folder & files (EDGE-09)
await test('8 (EDGE-09): Revoking subject assignment marks mapping revoked without deleting folder', async () => {
  const db = new TransactionalMockFirestore();
  seedDirector(db);
  seedConnectedFaculty(db, 't_rev');
  seedAllocation(db, 't_rev', 'Section A');
  seedSubject(db, 'sub_rev', 'Compilers', 'CS401');

  const driveApi = makeDriveApi();
  driveApi.folders.set('root_t_rev', { id: 'root_t_rev', name: 'Sangam coursework', trashed: false, mimeType: 'application/vnd.google-apps.folder' });
  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(driveApi);
  const svc = new SubjectService();
  svc.setTestDb(db);
  svc.setTestDriveService(gds);

  const created = await svc.assignTeacherToSubject({ callerUid: 'dir_1', teacherUid: 't_rev', subjectId: 'sub_rev', section: 'Section A' });
  const fid = created.assignment.driveFolderId;

  await svc.deleteTeacherSubjectAssignment({ callerUid: 'dir_1', assignmentId: created.assignment.id });
  assert.equal(db.store.faculty_subject_folders['t_rev_sub_rev'].status, 'revoked');
  assert.equal(driveApi.folders.has(fid), true, 'Drive folder must NEVER be deleted on unassign');
});

// 9. Demo adapter supports appProperties on subject subfolders
await test('9: Demo adapter preserves appProperties for SYSTEM_SUBJECT subfolders', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-p2-demo-'));
  try {
    const adapter = new MockGoogleDriveAdapter({ rootDir: tmpRoot, env: process.env });
    adapter.connect('demo-fac-p2', { googleAccountId: 'mock_p2' });
    const root = adapter.createFolder('demo-fac-p2', 'Sangam coursework', {
      folderId: 'mock_root_p2', appProperties: { sangamRole: 'master' }
    });
    const sub = adapter.createFolder('demo-fac-p2', '[CS201] DSA', {
      parentFolderId: root.id, appProperties: { sangamRole: 'system_subject', subjectId: 'sub_dsa' }
    });
    assert.equal(sub.appProperties.sangamRole, 'system_subject');
    assert.equal(sub.appProperties.subjectId, 'sub_dsa');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
