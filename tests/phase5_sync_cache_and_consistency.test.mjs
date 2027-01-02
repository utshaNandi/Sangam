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
      users: {}, authorized_staff: {}, authorized_roles: {},
      subjects: {}, teacher_allocations: {}, teacher_subject_assignments: {},
      faculty_subject_folders: {}, faculty_storage_integrations: {},
      drive_folders: {}, study_materials: {}, assignments: {}, submissions: {}
    };
  }
  _coll(n) { return this.store[n] || (this.store[n] = {}); }
  _clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  collection(name) {
    const coll = this._coll(name);
    const makeRef = (id) => ({
      id,
      get: async () => ({ exists: Object.prototype.hasOwnProperty.call(coll, id), id, data: () => this._clone(coll[id]) }),
      set: async (d, o = {}) => { coll[id] = o.merge && coll[id] ? { ...coll[id], ...this._clone(d) } : this._clone(d); },
      delete: async () => { delete coll[id]; }
    });
    const mq = (preds = []) => ({
      where: (f, o, v) => mq([...preds, { f, o, v }]),
      get: async () => {
        const docs = Object.entries(coll)
          .filter(([, d]) => preds.every((p) => p.o === '==' && d?.[p.f] === p.v))
          .map(([id, d]) => ({ id, exists: true, ref: makeRef(id), data: () => this._clone(d) }));
        return { empty: docs.length === 0, size: docs.length, docs };
      }
    });
    return { doc: makeRef, where: (f, o, v) => mq([{ f, o, v }]) };
  }
  async runTransaction(fn) {
    const ws = [];
    const out = await fn({
      get: async (r) => r.get(),
      set: (r, d, o = {}) => ws.push({ r, d: this._clone(d), o }),
      delete: (r) => ws.push({ r, del: true })
    });
    for (const w of ws) { if (w.del) await w.r.delete(); else await w.r.set(w.d, w.o); }
    return out;
  }
}

console.log('\n======================================================');
console.log(' SANGAM PHASE 5 â€” SYNC, CACHE INVALIDATION & CONSISTENCY');
console.log('======================================================\n');

// 1-4: driveSyncCache scoping, epoch stale-write guard, truncation guard, bounded eviction
await test('1-4: driveSyncCache isolates scopes, blocks stale in-flight writes, skips truncated/errors, bounds size', async () => {
  const mod = await import('../server/services/driveSyncCache.js');
  const cache = new mod.DriveSyncCache({ ttlMs: 5000, maxEntries: 2 });

  const kA = mod.buildDriveCacheKey({ institution: 'I1', teacherUid: 't1', googleAccountId: 'g1', connectionGeneration: 1, rootFolderId: 'r1', scope: 'browse' });
  const kB = mod.buildDriveCacheKey({ institution: 'I2', teacherUid: 't1', googleAccountId: 'g1', connectionGeneration: 1, rootFolderId: 'r1', scope: 'browse' });
  const kGen2 = mod.buildDriveCacheKey({ institution: 'I1', teacherUid: 't1', googleAccountId: 'g1', connectionGeneration: 2, rootFolderId: 'r1', scope: 'browse' });
  assert.notEqual(kA, kB, 'Different institutions must have different cache keys');
  assert.notEqual(kA, kGen2, 'Different connectionGenerations must have different cache keys');

  // Stale in-flight read CANNOT repopulate after invalidation
  const startEpoch = cache.beginRead('t1');
  cache.invalidateTeacher('t1');
  const stored = cache.set(kA, { files: ['stale'] }, { teacherUid: 't1', startEpoch });
  assert.equal(stored, false, 'Stale in-flight write must be rejected');
  assert.equal(cache.get(kA), null);

  // Truncated listing must NOT be cached
  const ep2 = cache.beginRead('t1');
  assert.equal(cache.set(kA, { files: ['partial'], truncated: true }, { teacherUid: 't1', startEpoch: ep2 }), false);

  // Valid writes + bounded eviction (maxEntries = 2)
  const ep3 = cache.beginRead('t1');
  cache.set(kA, { files: ['a'] }, { teacherUid: 't1', startEpoch: ep3 });
  cache.set(kB, { files: ['b'] }, { teacherUid: 't1', startEpoch: ep3 });
  cache.set(kGen2, { files: ['c'] }, { teacherUid: 't1', startEpoch: ep3 });
  assert.equal(cache.size(), 2, 'Cache size must stay bounded at maxEntries');
  assert.equal(cache.get(kA), null, 'Oldest entry evicted');
});

// 5: Ambiguous 404 never marks study material as permanently deleted
await test('5: verifyDriveFileAvailability treats ambiguous 404 as ambiguous (never deleted) and reconcile ignores it', async () => {
  const db = new MockFirestore();
  const a = encrypt('ya29.tok');
  const r = encrypt('1//ref');
  db.store.faculty_storage_integrations['t1'] = {
    facultyUid: 't1', status: 'connected', googleAccountId: 'g1',
    encryptedAccessToken: a.encryptedData, accessTokenIv: a.iv, accessTokenAuthTag: a.authTag,
    encryptedRefreshToken: r.encryptedData, refreshTokenIv: r.iv, refreshTokenAuthTag: r.authTag,
    tokenExpiresAt: Date.now() + 3600 * 1000, connectionGeneration: 1
  };
  db.store.study_materials['m1'] = { id: 'm1', teacherUid: 't1', driveFileId: 'f_ambig', status: 'active', isPublished: true };

  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi({
    getFileMetadata: async () => {
      const e = new Error('ambiguous 404');
      e.code = 'FOLDER_ACCESS_AMBIGUOUS';
      e.statusCode = 404;
      throw e;
    }
  });
  const sms = new StudyMaterialService();
  sms.setTestDb(db);
  sms.setCustomDriveService(gds);

  const avail = await sms.verifyDriveFileAvailability('f_ambig', 't1');
  assert.equal(avail.status, 'ambiguous', 'Ambiguous 404 must return status=ambiguous, not deleted');
  assert.equal(avail.accessible, false);

  const count = await sms.reconcileStaleDrivePublications('f_ambig', 'ambiguous', 'ambiguous 404');
  assert.equal(count, 0, 'reconcileStaleDrivePublications must NOT touch record on ambiguous status');
  assert.equal(await sms.reconcileStaleDrivePublications('f_ambig', 'truncated', 'cap'), 0);
  assert.equal(await sms.reconcileStaleDrivePublications('f_ambig', 'incomplete_listing', 'partial'), 0);
  assert.equal(db.store.study_materials['m1'].status, 'active');
});

// 6: Bounded parallel BFS in listCourseworkTree (FD-048)
await test('6 (FD-048): listCourseworkTree fetches sibling folders with bounded concurrency', async () => {
  const gds = new GoogleDriveService({ customDb: new MockFirestore() });
  let inFlight = 0;
  let maxConcurrent = 0;
  gds.setTestDriveApi({
    listFilesInFolder: async (folderId) => {
      inFlight++;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      await new Promise((res) => setTimeout(res, 25));
      inFlight--;
      if (folderId === 'root') {
        return ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => ({
          id, name: id, mimeType: 'application/vnd.google-apps.folder'
        }));
      }
      return [{ id: `file_${folderId}`, name: `${folderId}.pdf`, mimeType: 'application/pdf', size: 100 }];
    }
  });
  const tree = await gds.listCourseworkTree('root', 'ya29.tok');
  assert.equal(tree.folders.length, 6);
  assert.equal(tree.files.length, 6);
  assert.ok(maxConcurrent > 1 && maxConcurrent <= 4, `Expected bounded concurrency 2..4, got ${maxConcurrent}`);
});

// 7: GET /api/storage/status sends Cache-Control: private, no-store
await test('7: GET /api/storage/status sends Cache-Control: private, no-store', async () => {
  setCustomAuthService({ verifyIdToken: async () => ({ uid: 't_hdr', email: 'thdr@example.edu' }) });
  const origDb = GoogleDriveService.prototype.getDb;
  const mockDb = new MockFirestore();
  GoogleDriveService.prototype.getDb = () => mockDb;
  let server;
  try {
    server = http.createServer(app);
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const port = server.address().port;
    const resp = await fetch(`http://127.0.0.1:${port}/api/storage/status`, {
      headers: { Authorization: 'Bearer fake' }
    });
    assert.ok(String(resp.headers.get('cache-control') || '').includes('no-store'), 'Status endpoint must include no-store');
  } finally {
    if (server) server.close();
    GoogleDriveService.prototype.getDb = origDb;
    setCustomAuthService(null);
  }
});

// 8: Cross-endpoint read-after-write consistency (move updates source & destination, rename & trash reflect immediately)
await test('8: Mutations invalidate cache immediately so source/destination/rename/trash reflect fresh state', async () => {
  const db = new MockFirestore();
  const uid = 't_sync';
  const email = 'tsync@example.edu';
  db.store.users[uid] = { uid, email, name: 'Sync Prof', role: 'faculty', status: 'active', institution: 'INST_S', department: 'CSE' };
  db.store.authorized_staff[email] = { role: 'faculty', authorized: true };
  db.store.subjects['sub_1'] = { id: 'sub_1', name: 'DSA', code: 'CS201', institution: 'INST_S', department: 'CSE', year: '2nd Year' };
  db.store.teacher_subject_assignments['tsa_1'] = { id: 'tsa_1', teacherUid: uid, subjectId: 'sub_1', status: 'active', institution: 'INST_S', driveFolderId: 'subj_1' };
  db.store.faculty_subject_folders[`${uid}_sub_1`] = { id: `${uid}_sub_1`, teacherUid: uid, subjectId: 'sub_1', driveFolderId: 'subj_1', rootFolderId: 'root_s', folderCategory: 'SYSTEM_SUBJECT', status: 'active' };
  const a = encrypt('ya29.s');
  const r = encrypt('1//s');
  db.store.faculty_storage_integrations[uid] = {
    facultyUid: uid, provider: 'google', googleAccountId: 'g_sync', accountEmail: email, status: 'connected',
    rootFolderId: 'root_s', rootFolderName: 'Sangam coursework',
    encryptedAccessToken: a.encryptedData, accessTokenIv: a.iv, accessTokenAuthTag: a.authTag,
    encryptedRefreshToken: r.encryptedData, refreshTokenIv: r.iv, refreshTokenAuthTag: r.authTag,
    tokenExpiresAt: Date.now() + 3600 * 1000, connectionGeneration: 1
  };

  const entries = new Map([
    ['root_s', { id: 'root_s', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: ['drive_root'], trashed: false }],
    ['subj_1', { id: 'subj_1', name: '[CS201] DSA', mimeType: 'application/vnd.google-apps.folder', parents: ['root_s'], trashed: false }],
    ['gen_1', { id: 'gen_1', name: 'Syllabus.pdf', mimeType: 'application/pdf', size: 500, parents: ['root_s'], trashed: false }]
  ]);

  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi({
    verifyFolder: async (id) => ({ exists: entries.has(id) && !entries.get(id).trashed, trashed: Boolean(entries.get(id)?.trashed), name: entries.get(id)?.name }),
    getFileMetadata: async (id) => (entries.has(id) ? { ...entries.get(id), exists: !entries.get(id).trashed } : null),
    listFilesInFolder: async (fid) => [...entries.values()].filter((e) => !e.trashed && (e.parents || []).includes(fid)),
    updateFileName: async (id, name) => { entries.get(id).name = name; return { id, name }; },
    moveEntry: async (id, newParentId) => { entries.get(id).parents = [newParentId]; return { id, parents: [newParentId] }; },
    trashEntry: async (id) => { entries.get(id).trashed = true; return { id, trashed: true }; }
  });

  const origSubDb = subjectService.customDb;
  const origSubDrive = subjectService.customDriveService;
  try {
    subjectService.setTestDb(db);
    subjectService.setTestDriveService(gds);
    const sms = new StudyMaterialService();
    sms.setTestDb(db);
    sms.setCustomDriveService(gds);

    // Populate browse cache before move
    const b1 = await sms.browseDriveTree({ callerUid: uid });
    assert.equal(b1.files.find((f) => f.id === 'gen_1').parent, null);

    // Move gen_1 into subj_1 -> must invalidate immediately and show in subject list + browse!
    await sms.moveDriveFile({ callerUid: uid, fileId: 'gen_1', targetParentId: 'subj_1' });
    const b2 = await sms.browseDriveTree({ callerUid: uid });
    const s2 = await sms.listDriveFilesForSubject({ callerUid: uid, subjectId: 'sub_1' });
    assert.equal(b2.files.find((f) => f.id === 'gen_1').parent, 'subj_1');
    assert.ok(s2.files.some((f) => f.id === 'gen_1'));

    // External rename reflected on subsequent read after invalidation/fresh read
    await sms.renameDriveFile({ callerUid: uid, fileId: 'gen_1', name: 'Renamed.pdf' });
    const b3 = await sms.browseDriveTree({ callerUid: uid });
    assert.equal(b3.files.find((f) => f.id === 'gen_1').name, 'Renamed.pdf');

    // Trash removes from both browse and subject listing
    await sms.trashDriveFile({ callerUid: uid, fileId: 'gen_1' });
    const b4 = await sms.browseDriveTree({ callerUid: uid });
    const s4 = await sms.listDriveFilesForSubject({ callerUid: uid, subjectId: 'sub_1' });
    assert.equal(b4.files.some((f) => f.id === 'gen_1'), false);
    assert.equal(s4.files.some((f) => f.id === 'gen_1'), false);
  } finally {
    subjectService.customDb = origSubDb;
    subjectService.customDriveService = origSubDrive;
  }
});

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
