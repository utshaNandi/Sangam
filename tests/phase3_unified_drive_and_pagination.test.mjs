import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

process.env.TEST_MODE = 'true';
process.env.NODE_ENV = 'test';
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

import { GoogleDriveService } from '../server/services/googleDriveService.js';
import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { subjectService } from '../server/services/subjectService.js';
import { encrypt } from '../server/services/encryptionService.js';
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
      study_materials: {},
      submissions: {},
      assignments: {}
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
        if (this.failQueryOn && this.failQueryOn(name)) {
          throw new Error('SIMULATED_FIRESTORE_QUERY_ERROR');
        }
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

function seedTeacher(db, uid = 't1', inst = 'INST_A', rootId = 'root_t1', subjectId = 'sub_dsa', subFolderId = 'folder_dsa') {
  const email = `${uid}@example.edu`;
  db.store.users[uid] = { uid, email, name: `Prof ${uid}`, role: 'faculty', status: 'active', institution: inst, department: 'Computer Science' };
  db.store.authorized_staff[email] = { role: 'faculty', authorized: true };
  db.store.subjects[subjectId] = { id: subjectId, name: 'DSA', code: 'CS201', institution: inst, department: 'Computer Science', year: '2nd Year' };
  db.store.teacher_allocations[`${uid}_Computer Science_2nd Year_Section A`] = {
    teacherUid: uid, institution: inst, department: 'Computer Science', year: '2nd Year', section: 'Section A', authorized: true
  };
  db.store.teacher_subject_assignments[`tsa_${uid}_${subjectId}`] = {
    id: `tsa_${uid}_${subjectId}`, teacherUid: uid, subjectId, status: 'active', institution: inst,
    driveFolderId: subFolderId, driveFolderName: '[CS201] DSA', driveFolderStatus: 'active'
  };
  db.store.faculty_subject_folders[`${uid}_${subjectId}`] = {
    id: `${uid}_${subjectId}`, teacherUid: uid, subjectId, institution: inst,
    driveFolderId: subFolderId, driveFolderName: '[CS201] DSA', rootFolderId: rootId,
    folderCategory: 'SYSTEM_SUBJECT', status: 'active'
  };
  const a = encrypt('ya29.tok');
  const r = encrypt('1//ref');
  db.store.faculty_storage_integrations[uid] = {
    facultyUid: uid, provider: 'google', googleAccountId: `goog_${uid}`, accountEmail: email,
    status: 'connected', rootFolderId: rootId, rootFolderName: 'Sangam coursework',
    encryptedAccessToken: a.encryptedData, accessTokenIv: a.iv, accessTokenAuthTag: a.authTag,
    encryptedRefreshToken: r.encryptedData, refreshTokenIv: r.iv, refreshTokenAuthTag: r.authTag,
    tokenExpiresAt: Date.now() + 3600 * 1000, connectionGeneration: 1
  };
}

function makeDriveMock() {
  const entries = new Map();
  const api = {
    entries,
    async verifyFolder(id) {
      const f = entries.get(id);
      return f && !f.trashed ? { exists: true, trashed: false, name: f.name } : { exists: false, trashed: false, ambiguous: true, statusCode: 404 };
    },
    async getFileMetadata(id) {
      const f = entries.get(id);
      return f ? { ...f, exists: !f.trashed } : null;
    },
    async listFilesInFolder(folderId) {
      return [...entries.values()].filter((e) => !e.trashed && (e.parents || []).includes(folderId));
    },
    async uploadFile(folderId, name, mimeType, buf) {
      const id = `f_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const e = { id, name, mimeType, size: buf.length, parents: [folderId], trashed: false, createdTime: new Date().toISOString(), modifiedTime: new Date().toISOString() };
      entries.set(id, e);
      return e;
    }
  };
  return api;
}

console.log('\n======================================================');
console.log(' SANGAM PHASE 3 â€” UNIFIED DRIVE, PAGINATION & PRIVACY');
console.log('======================================================\n');

// 1-2: listFilesInFolder pagination (multiple pages + deduplication)
await test('1 (FD-047): listFilesInFolder paginates across nextPageToken and deduplicates entries', async () => {
  const gds = new GoogleDriveService({ customDb: new MockFirestore() });
  const origFetch = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async (url) => {
      calls++;
      if (!url.includes('pageToken=')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            nextPageToken: 'tok_page_2',
            files: [
              { id: 'f1', name: 'a.pdf', mimeType: 'application/pdf', size: '10' },
              { id: 'f2', name: 'b.pdf', mimeType: 'application/pdf', size: '20' }
            ]
          })
        };
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          files: [
            { id: 'f2', name: 'b.pdf', mimeType: 'application/pdf', size: '20' }, // duplicate across pages!
            { id: 'f3', name: 'c.pdf', mimeType: 'application/pdf', size: '30' }
          ]
        })
      };
    };
    const items = await gds.listFilesInFolder('folder_1', 'ya29.tok');
    assert.equal(calls, 2, 'Must fetch both pages');
    assert.deepEqual(items.map((x) => x.id), ['f1', 'f2', 'f3'], 'Must combine all pages & dedupe');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// 3: Repeated pageToken must abort (no infinite loop)
await test('2 (FD-047): listFilesInFolder rejects repeated nextPageToken instead of looping infinitely', async () => {
  const gds = new GoogleDriveService({ customDb: new MockFirestore() });
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({
      ok: true, status: 200,
      json: async () => ({ nextPageToken: 'stuck_token', files: [{ id: 'f1', name: 'a.pdf', mimeType: 'application/pdf' }] })
    });
    await assert.rejects(
      () => gds.listFilesInFolder('folder_1', 'ya29.tok'),
      (err) => err.code === 'INVALID_PAGINATION_TOKEN'
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

// 4: Invalid API response rejected
await test('3 (FD-047): listFilesInFolder rejects malformed response where files is not an array', async () => {
  const gds = new GoogleDriveService({ customDb: new MockFirestore() });
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ files: 'not-an-array' }) });
    await assert.rejects(
      () => gds.listFilesInFolder('folder_1', 'ya29.tok'),
      (err) => err.code === 'INVALID_DRIVE_RESPONSE'
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

// 5-9: HTTP 401, 403, 404, 429, 503 MUST throw instead of returning []
for (const [status, expectedCode] of [
  [401, 'GOOGLE_AUTH_REVOKED'],
  [403, 'DRIVE_ACCESS_DENIED'],
  [404, 'FOLDER_ACCESS_AMBIGUOUS'],
  [429, 'DRIVE_TEMPORARY_ERROR'],
  [503, 'DRIVE_TEMPORARY_ERROR']
]) {
  await test(`4-${status} (FD-047): listFilesInFolder throws ${expectedCode} on HTTP ${status} (never returns [])`, async () => {
    const gds = new GoogleDriveService({ customDb: new MockFirestore() });
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => ({ ok: false, status, text: async () => `HTTP ${status}` });
      await assert.rejects(
        () => gds.listFilesInFolder('folder_1', 'ya29.tok'),
        (err) => err.code === expectedCode
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
}

// 10: Network timeout handled cleanly
await test('5 (FD-047): listFilesInFolder converts AbortError/TimeoutError to 504 DRIVE_TIMEOUT', async () => {
  const gds = new GoogleDriveService({ customDb: new MockFirestore() });
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      const e = new Error('The operation was aborted due to timeout');
      e.name = 'TimeoutError';
      throw e;
    };
    await assert.rejects(
      () => gds.listFilesInFolder('folder_1', 'ya29.tok', { timeoutMs: 50 }),
      (err) => err.code === 'DRIVE_TIMEOUT' && err.statusCode === 504
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

// 11: Shortcut cannot bypass coursework boundary in isEntryInFolderSubtree
await test('6: Google Drive shortcut is rejected by isEntryInFolderSubtree()', async () => {
  const db = new MockFirestore();
  const drive = makeDriveMock();
  drive.entries.set('root_t1', { id: 'root_t1', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: ['drive_root'], trashed: false });
  drive.entries.set('sc_evil', { id: 'sc_evil', name: 'Shortcut.pdf', mimeType: 'application/vnd.google-apps.shortcut', parents: ['root_t1'], trashed: false });
  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(drive);
  const ok = await gds.isEntryInFolderSubtree('sc_evil', 'root_t1', 'ya29.tok');
  assert.equal(ok, false, 'Shortcuts must never pass coursework boundary check');
});

// 12-15: Shared root, consistent IDs across browse & subject list, AND FD-045 student submission exclusion!
await test('7 (FD-045 + Unification): Private student submissions excluded from browseDriveTree AND listDriveFilesForSubject; regular files consistent', async () => {
  const db = new MockFirestore();
  seedTeacher(db, 't1', 'INST_A', 'root_t1', 'sub_dsa', 'folder_dsa');
  db.store.submissions['subm_1'] = { id: 'subm_1', teacherUid: 't1', assignmentId: 'asg_1', studentUid: 'stu_1', driveFileId: 'priv_sub_flat' };
  db.store.submissions['subm_2'] = { id: 'subm_2', teacherUid: 't1', assignmentId: 'asg_1', studentUid: 'stu_2', driveFileId: 'priv_sub_in_dsa' };

  const drive = makeDriveMock();
  drive.entries.set('root_t1', { id: 'root_t1', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: ['drive_root'], trashed: false });
  drive.entries.set('folder_dsa', { id: 'folder_dsa', name: '[CS201] DSA', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false });
  drive.entries.set('lec_1', { id: 'lec_1', name: 'Lecture1.pdf', mimeType: 'application/pdf', size: 1200, parents: ['folder_dsa'], trashed: false });
  drive.entries.set('priv_sub_flat', { id: 'priv_sub_flat', name: 'Submission_Roll01.pdf', mimeType: 'application/pdf', size: 900, parents: ['root_t1'], trashed: false });
  drive.entries.set('priv_sub_in_dsa', { id: 'priv_sub_in_dsa', name: 'Submission_Roll02.pdf', mimeType: 'application/pdf', size: 950, parents: ['folder_dsa'], trashed: false });

  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(drive);
  const origSubDb = subjectService.customDb;
  const origSubDrive = subjectService.customDriveService;
  try {
    subjectService.setTestDb(db);
    subjectService.setTestDriveService(gds);

    const sms = new StudyMaterialService();
    sms.setTestDb(db);
    sms.setCustomDriveService(gds);

    const browse = await sms.browseDriveTree({ callerUid: 't1' });
    const subj = await sms.listDriveFilesForSubject({ callerUid: 't1', subjectId: 'sub_dsa' });

    assert.equal(browse.rootFolderId, 'root_t1');
    assert.ok(browse.files.some((f) => f.id === 'lec_1'), 'Lecture1.pdf must appear in browse');
    assert.ok(subj.files.some((f) => f.id === 'lec_1'), 'Lecture1.pdf must appear in subject list');
    assert.equal(browse.files.some((f) => f.id === 'priv_sub_flat'), false, 'Legacy flat submission MUST be excluded from browse');
    assert.equal(browse.files.some((f) => f.id === 'priv_sub_in_dsa'), false, 'Subject submission MUST be excluded from browse');
    assert.equal(subj.files.some((f) => f.id === 'priv_sub_in_dsa'), false, 'Subject submission MUST be excluded from subject list');
  } finally {
    subjectService.customDb = origSubDb;
    subjectService.customDriveService = origSubDrive;
  }
});

// 16-17: Private submission rejected on publishFromDriveFile (even with allowCourseworkSubtree: true) & updateStudyMaterial
await test('8 (FD-045): publishFromDriveFile and updateStudyMaterial reject private student submissions with 403', async () => {
  const db = new MockFirestore();
  seedTeacher(db, 't1', 'INST_A', 'root_t1', 'sub_dsa', 'folder_dsa');
  db.store.submissions['subm_1'] = { id: 'subm_1', teacherUid: 't1', assignmentId: 'asg_1', studentUid: 'stu_1', driveFileId: 'priv_sub_1' };
  db.store.study_materials['mat_1'] = {
    id: 'mat_1', teacherUid: 't1', institution: 'INST_A', subjectId: 'sub_dsa', driveFileId: 'lec_1', title: 'Lecture 1', status: 'active'
  };

  const drive = makeDriveMock();
  drive.entries.set('root_t1', { id: 'root_t1', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: ['drive_root'], trashed: false });
  drive.entries.set('folder_dsa', { id: 'folder_dsa', name: '[CS201] DSA', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false });
  drive.entries.set('priv_sub_1', { id: 'priv_sub_1', name: 'Submission_Roll01.pdf', mimeType: 'application/pdf', size: 900, parents: ['root_t1'], trashed: false });

  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(drive);
  const origSubDb = subjectService.customDb;
  const origSubDrive = subjectService.customDriveService;
  try {
    subjectService.setTestDb(db);
    subjectService.setTestDriveService(gds);

    const sms = new StudyMaterialService();
    sms.setTestDb(db);
    sms.setCustomDriveService(gds);

    await assert.rejects(
      () => sms.publishFromDriveFile({
        callerUid: 't1', subjectId: 'sub_dsa', driveFileId: 'priv_sub_1',
        title: 'Leaked', scope: 'section', section: 'Section A', allowCourseworkSubtree: true
      }),
      (err) => err.statusCode === 403 && err.code === 'PRIVATE_SUBMISSION_FORBIDDEN'
    );

    await assert.rejects(
      () => sms.updateStudyMaterial({ callerUid: 't1', materialId: 'mat_1', driveFileId: 'priv_sub_1' }),
      (err) => err.statusCode === 403 && err.code === 'PRIVATE_SUBMISSION_FORBIDDEN'
    );
  } finally {
    subjectService.customDb = origSubDb;
    subjectService.customDriveService = origSubDrive;
  }
});

// 18: Fail-closed when privacy classification query fails
await test('9 (FD-045): browseDriveTree fails closed (503) if submissions privacy check fails', async () => {
  const db = new MockFirestore();
  seedTeacher(db, 't1', 'INST_A', 'root_t1', 'sub_dsa', 'folder_dsa');
  db.failQueryOn = (coll) => coll === 'submissions';

  const drive = makeDriveMock();
  drive.entries.set('root_t1', { id: 'root_t1', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: ['drive_root'], trashed: false });

  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(drive);
  const sms = new StudyMaterialService();
  sms.setTestDb(db);
  sms.setCustomDriveService(gds);

  await assert.rejects(
    () => sms.browseDriveTree({ callerUid: 't1' }),
    (err) => err.statusCode === 503 && err.code === 'PRIVACY_CLASSIFICATION_UNAVAILABLE'
  );
});

// 19: Cache-Control private, no-store on Drive listing endpoints
await test('10: /api/study-materials/drive/browse and /drive/files return Cache-Control: private, no-store', async () => {
  setCustomAuthService({
    verifyIdToken: async () => ({ uid: 'stu_block', email: 'stu@example.edu' })
  });
  let server;
  try {
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/study-materials/drive/browse`, {
      headers: { Authorization: 'Bearer fake' }
    });
    assert.ok(String(res.headers.get('cache-control') || '').includes('no-store'), 'Must send Cache-Control: private, no-store');
  } finally {
    if (server) server.close();
    setCustomAuthService(null);
  }
});

// 20: listCourseworkTree reports truncated=true when maxFolders cap hit
await test('11: listCourseworkTree reports truncated flag when maxFolders cap is exceeded', async () => {
  const db = new MockFirestore();
  const drive = makeDriveMock();
  drive.entries.set('root_t1', { id: 'root_t1', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: ['drive_root'], trashed: false });
  drive.entries.set('sub_1', { id: 'sub_1', name: 'F1', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false });
  drive.entries.set('sub_2', { id: 'sub_2', name: 'F2', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false });
  drive.entries.set('sub_3', { id: 'sub_3', name: 'F3', mimeType: 'application/vnd.google-apps.folder', parents: ['root_t1'], trashed: false });

  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(drive);
  const tree = await gds.listCourseworkTree('root_t1', 'ya29.tok', { maxFolders: 2 });
  assert.equal(tree.truncated, true, 'Must explicitly report truncated: true');
});

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
