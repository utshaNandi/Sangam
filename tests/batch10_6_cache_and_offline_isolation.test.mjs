import './helpers/offlineEnv.mjs';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  OFFLINE_TEST_PROJECT_ID,
  withOfflineEnv,
  installOfflineFetchGuard,
  restoreOfflineFetchGuard
} from './helpers/offlineEnv.mjs';

process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'f'.repeat(64);

const { DriveSyncCache, buildDriveCacheKey, driveSyncCache } = await import('../server/services/driveSyncCache.js');
const { GoogleDriveService, MAX_INLINE_PREVIOUS_VERSIONS, MAX_INLINE_HISTORICAL_IDS } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { FILE_CATEGORIES, classifyFile, getProtectedAcademicFileIdsForTeacher } = await import('../server/services/drivePermissionService.js');
const { getProjectId, getFirebaseAdminMetadata } = await import('../server/config/firebaseAdmin.js');

class MockFirestore {
  constructor() { this.cols = new Map(); this.reads = 0; }
  _col(name) {
    if (!this.cols.has(name)) this.cols.set(name, new Map());
    return this.cols.get(name);
  }
  _ref(col, id) {
    const self = this;
    return {
      id,
      async get() {
        self.reads++;
        const m = self._col(col);
        if (!m.has(id)) return { exists: false, id, data: () => undefined, ref: this };
        return { exists: true, id, data: () => structuredClone(m.get(id)), ref: this };
      },
      async set(data, opts = {}) {
        const m = self._col(col);
        const next = opts.merge && m.has(id)
          ? { ...structuredClone(m.get(id)), ...structuredClone(data) }
          : structuredClone(data);
        m.set(id, next);
      },
      async delete() { self._col(col).delete(id); },
      collection(sub) { return self.collection(`${col}/${id}/${sub}`); }
    };
  }
  collection(name) {
    const self = this;
    const mkQ = (filters = []) => ({
      where: (f, o, v) => mkQ([...filters, { f, o, v }]),
      async get() {
        const docs = [];
        for (const [id, raw] of self._col(name).entries()) {
          const ok = filters.every(({ f, o, v }) => {
            if (o === '==') return raw[f] === v;
            if (o === 'array-contains') return Array.isArray(raw[f]) && raw[f].includes(v);
            return false;
          });
          if (ok) {
            self.reads++;
            docs.push({ id, exists: true, data: () => structuredClone(raw), ref: self._ref(name, id) });
          }
        }
        return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
      }
    });
    return { doc: (id) => self._ref(name, id), where: (f, o, v) => mkQ([{ f, o, v }]), get: () => mkQ([]).get() };
  }
  async runTransaction(fn) {
    const writes = [];
    const result = await fn({
      get: (r) => r.get(),
      set: (r, d, o) => { writes.push(() => r.set(d, o)); },
      delete: (r) => { writes.push(() => r.delete()); }
    });
    for (const w of writes) await w();
    return result;
  }
}

function makeDrive() {
  const entries = new Map();
  let seq = 1;
  return {
    entries,
    seedFolder(id, name, parents = []) {
      entries.set(id, { id, name, mimeType: 'application/vnd.google-apps.folder', trashed: false, parents, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }] });
    },
    async verifyFolder(id) {
      const f = entries.get(id);
      return f ? { exists: !f.trashed, trashed: Boolean(f.trashed), name: f.name, parents: f.parents || [] } : { exists: false, trashed: false, ambiguous: true, statusCode: 404 };
    },
    async getFileMetadata(id) {
      const f = entries.get(id);
      return f ? { ...f, exists: !f.trashed } : null;
    },
    async findFolderByName(parentId, name) {
      for (const f of entries.values()) {
        if (!f.trashed && f.mimeType === 'application/vnd.google-apps.folder' && f.name === name && (f.parents || []).includes(parentId)) {
          return { id: f.id, name: f.name, exists: true };
        }
      }
      return null;
    },
    async createSubfolder(parentId, name) {
      const id = `sub_${seq++}`;
      this.seedFolder(id, name, [parentId]);
      return { id, name, parents: [parentId] };
    },
    async uploadFile(folderId, name, mimeType, buffer) {
      const id = `fil_${seq++}`;
      entries.set(id, { id, name, mimeType, size: buffer.length, content: Buffer.from(buffer), trashed: false, parents: [folderId] });
      return { id, name, mimeType, size: buffer.length, parents: [folderId] };
    },
    async listFilesInFolder(folderId) {
      return [...entries.values()].filter((e) => !e.trashed && (e.parents || []).includes(folderId));
    },
    async checkFolderSharingExposure(id) {
      const f = entries.get(id);
      return f ? { id: f.id, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }], inheritedPermissionsDisabled: false } : null;
    }
  };
}

describe('Batch 10.6 — P9-003 Bounded Cache, ARCH-04 Offline Isolation & 10.4/10.5 Gap Checks', () => {
  beforeEach(() => {
    driveSyncCache.clear();
  });

  afterEach(() => {
    restoreOfflineFetchGuard();
  });

  it('10.6.1 P9-003 bounds BOTH entries and teacherEpochs across 100, 1,000, and 10,000 unique teachers', () => {
    const cache = new DriveSyncCache({ ttlMs: 15000, maxEntries: 50, maxEpochEntries: 50 });
    for (const count of [100, 1000, 10000]) {
      for (let i = 0; i < count; i++) {
        const uid = `teacher_${count}_${i}`;
        const key = buildDriveCacheKey({
          institution: 'INST_A', teacherUid: uid, googleAccountId: `ga_${i}`,
          connectionGeneration: 1, rootFolderId: `r_${i}`, scope: 'browse'
        });
        const ep = cache.beginRead(uid);
        cache.set(key, { files: [uid] }, { teacherUid: uid, startEpoch: ep });
        cache.invalidateTeacher(uid);
      }
      assert.ok(cache.size() <= 50, `entries exceeded bound at ${count}: ${cache.size()}`);
      assert.equal(typeof cache.epochSize, 'function', 'DriveSyncCache must expose epochSize()');
      assert.ok(cache.epochSize() <= 50, `teacherEpochs exceeded bound at ${count}: ${cache.epochSize()}`);
      assert.ok(cache.teacherEpochs.size <= 50, `raw teacherEpochs Map exceeded bound at ${count}: ${cache.teacherEpochs.size}`);
    }
    const st = cache.stats();
    assert.equal(st.maxEntries, 50);
    assert.equal(st.maxEpochEntries, 50);
    assert.ok(st.evictedEpochs > 0);
  });

  it('10.6.2 P9-003 handles 100,000 repeated invalidations with bounded memory and monotonic epochs', () => {
    const cache = new DriveSyncCache({ ttlMs: 15000, maxEntries: 200, maxEpochEntries: 200 });
    let prev = cache.getEpoch('t_0');
    for (let i = 0; i < 100000; i++) {
      const uid = `t_${i % 500}`;
      cache.invalidateTeacher(uid);
      if (uid === 't_0') {
        const cur = cache.getEpoch('t_0');
        assert.ok(cur > prev);
        prev = cur;
      }
    }
    assert.ok(cache.teacherEpochs.size <= 200);
    assert.ok(cache.entries.size <= 200);
    assert.equal(cache.stats().globalRevision, 100000);
    assert.ok(prev >= 99500);
  });

  it('10.6.3 P9-003 ABA safety: stale in-flight read completing AFTER teacher epoch eviction is REJECTED', () => {
    const cache = new DriveSyncCache({ ttlMs: 15000, maxEntries: 5, maxEpochEntries: 5 });
    const kT1 = buildDriveCacheKey({
      institution: 'INST_A', teacherUid: 't1', googleAccountId: 'g1',
      connectionGeneration: 1, rootFolderId: 'r1', scope: 'browse'
    });

    // t1 starts read at initial epoch, then invalidates (e.g. disconnect/upload)
    const staleStartEpoch = cache.beginRead('t1');
    cache.invalidateTeacher('t1');

    // Evict t1 from teacherEpochs by invalidating 20 other teachers
    for (let i = 0; i < 20; i++) {
      cache.invalidateTeacher(`other_${i}`);
    }
    assert.equal(cache.teacherEpochs.has('t1'), false, 't1 should have been evicted from bounded Map');
    assert.ok(cache.teacherEpochs.size <= 5);

    // Late stale read from t1 MUST be rejected (no ABA reset back to epoch 0!)
    const stored = cache.set(kT1, { files: ['STALE_PRIVATE_OR_OLD'] }, { teacherUid: 't1', startEpoch: staleStartEpoch });
    assert.equal(stored, false, 'ABA stale write after epoch eviction MUST be rejected');
    assert.equal(cache.get(kT1), null);

    // Fresh read for t1 after eviction succeeds normally
    const freshEpoch = cache.beginRead('t1');
    assert.equal(cache.set(kT1, { files: ['fresh'] }, { teacherUid: 't1', startEpoch: freshEpoch }), true);
    assert.deepEqual(cache.get(kT1), { files: ['fresh'] });
  });

  it('10.6.4 P9-003 normal cross-teacher isolation: unrelated teacher invalidation does NOT reject tracked teacher read', () => {
    const cache = new DriveSyncCache({ ttlMs: 15000, maxEntries: 10, maxEpochEntries: 10 });
    const kA = buildDriveCacheKey({ institution: 'I1', teacherUid: 'ta', googleAccountId: 'ga', connectionGeneration: 1, rootFolderId: 'ra', scope: 'browse' });
    const kB = buildDriveCacheKey({ institution: 'I2', teacherUid: 'tb', googleAccountId: 'gb', connectionGeneration: 1, rootFolderId: 'rb', scope: 'browse' });

    const epA = cache.beginRead('ta');
    cache.invalidateTeacher('tb'); // tb invalidated once (far below eviction bound)
    assert.equal(cache.set(kA, { files: ['ok-a'] }, { teacherUid: 'ta', startEpoch: epA }), true);
    assert.equal(cache.set(kB, { files: ['ok-b'] }, { teacherUid: 'tb', startEpoch: cache.beginRead('tb') }), true);
    assert.deepEqual(cache.get(kA), { files: ['ok-a'] });

    // Truncated / error / missing-key writes stay rejected & never touch epochs
    assert.equal(cache.set(kA, { files: ['partial'], truncated: true }, { teacherUid: 'ta', startEpoch: epA }), false);
    assert.equal(cache.set(kA, { error: 'boom' }, { teacherUid: 'ta', startEpoch: epA }), false);
  });

  it('10.6.5 ARCH-04 offlineEnv isolates firebaseAdmin.js from .env.local and blocks synthetic ADC/prod vars', async () => {
    assert.equal(getProjectId(), OFFLINE_TEST_PROJECT_ID);
    assert.equal(getFirebaseAdminMetadata().projectId, OFFLINE_TEST_PROJECT_ID);

    // Subprocess importing offlineEnv.mjs + firebaseAdmin.js MUST emit zero dotenv injection messages
    const helperUrl = pathToFileURL(path.join(process.cwd(), 'tests', 'helpers', 'offlineEnv.mjs')).href;
    const adminUrl = pathToFileURL(path.join(process.cwd(), 'server', 'config', 'firebaseAdmin.js')).href;
    const out = execFileSync(process.execPath, [
      '--input-type=module', '-e',
      `import '${helperUrl}'; const m = await import('${adminUrl}'); console.log(JSON.stringify({ projectId: m.getProjectId() }));`
    ], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        GOOGLE_APPLICATION_CREDENTIALS: '/tmp/synthetic-sa.json',
        USE_LOCAL_ADC: 'true',
        FIREBASE_PROJECT_ID: 'sangam-30ac8'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    assert.doesNotMatch(out, /injected env|from \.env/i);
    assert.equal(JSON.parse(out.trim()).projectId, OFFLINE_TEST_PROJECT_ID);

    // withOfflineEnv restores process.env cleanly even when callback throws
    process.env.SYNTHETIC_SENTINEL_10_6 = 'keep-me';
    await assert.rejects(() => withOfflineEnv({ SYNTHETIC_SENTINEL_10_6: 'override', TEMP_10_6: 'temp' }, async () => {
      assert.equal(process.env.SYNTHETIC_SENTINEL_10_6, 'override');
      throw new Error('boom');
    }), /boom/);
    assert.equal(process.env.SYNTHETIC_SENTINEL_10_6, 'keep-me');
    assert.equal(process.env.TEMP_10_6, undefined);
    delete process.env.SYNTHETIC_SENTINEL_10_6;

    // Opt-in offline fetch guard blocks external URLs loudly
    installOfflineFetchGuard({ allowLoopback: true });
    await assert.rejects(() => fetch('https://www.googleapis.com/drive/v3/files'), (e) => e.code === 'OFFLINE_FETCH_BLOCKED');
    restoreOfflineFetchGuard();
  });

  it('10.6.6 Evidence gap: 1,000-version synthetic submission keeps arrays bounded at 50 & earliest v1 protected', async () => {
    const db = new MockFirestore();
    const driveApi = makeDrive();
    const driveService = new GoogleDriveService({ customDb: db });
    driveService.setCustomDriveApi(driveApi);
    driveService.getValidAccessToken = async () => 'fake-token';
    const matService = new StudyMaterialService();
    matService.setTestDb(db);
    matService.setCustomDriveService(driveService);

    await db.collection('users').doc('fac_a').set({ uid: 'fac_a', role: 'faculty', status: 'active', institution: 'INST_1', department: 'CSE', email: 'fa@i1.edu', name: 'Fac A' });
    await db.collection('authorized_staff').doc('fa@i1.edu').set({ email: 'fa@i1.edu', role: 'faculty', status: 'active' });
    await db.collection('users').doc('stu_a').set({ uid: 'stu_a', role: 'student', status: 'active', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', email: 'sa@i1.edu', name: 'Stu A' });
    await db.collection('faculty_storage_integrations').doc('fac_a').set({ teacherUid: 'fac_a', status: 'connected', googleAccountId: 'ga_1', rootFolderId: 'root_a', rootFolderName: 'Sangam coursework', connectionGeneration: 1 });
    await db.collection('assignments').doc('asg_1k').set({ id: 'asg_1k', teacherUid: 'fac_a', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', title: 'Lab 1K', subject: 'DSA', subjectId: 'sub_dsa', dueDate: '2099-12-31' });
    driveApi.seedFolder('root_a', 'Sangam coursework');

    let firstId = null;
    let last = null;
    for (let v = 1; v <= 1000; v++) {
      last = await driveService.uploadStudentSubmission({
        studentUid: 'stu_a', assignmentId: 'asg_1k', fileBuffer: Buffer.from(`%PDF-1.4 v${v}`), originalFileName: `v${v}.pdf`
      });
      if (v === 1) firstId = last.submission.driveFileId;
    }

    assert.equal(MAX_INLINE_PREVIOUS_VERSIONS, 50);
    assert.equal(MAX_INLINE_HISTORICAL_IDS, 50);
    assert.equal(last.submission.version, 1000);
    assert.equal(last.submission.previousVersions.length, 50);
    assert.equal(last.submission.historicalDriveFileIds.length, 50);
    assert.equal(last.submission.historicalDriveFileIdsOverflowCount, 949);
    assert.equal(await classifyFile({ db, driveFileId: firstId }), FILE_CATEGORIES.PRIVATE_SUBMISSION);
    await assert.rejects(() => matService.assertNotPrivateSubmissionFile(firstId, 'fac_a'), (e) => e.statusCode === 403);
    const browse = await matService.browseDriveTree({ callerUid: 'fac_a' });
    assert.equal(browse.files.some((f) => f.id === firstId), false);
  });

  it('10.6.7 Evidence gap: legacy submission with >50 historicalDriveFileIds (no ref docs) NEVER loses private classification on trim', async () => {
    const db = new MockFirestore();
    const driveApi = makeDrive();
    const driveService = new GoogleDriveService({ customDb: db });
    driveService.setCustomDriveApi(driveApi);
    driveService.getValidAccessToken = async () => 'fake-token';

    await db.collection('users').doc('fac_a').set({ uid: 'fac_a', role: 'faculty', status: 'active', institution: 'INST_1', department: 'CSE', email: 'fa@i1.edu', name: 'Fac A' });
    await db.collection('users').doc('stu_a').set({ uid: 'stu_a', role: 'student', status: 'active', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', email: 'sa@i1.edu', name: 'Stu A' });
    await db.collection('faculty_storage_integrations').doc('fac_a').set({ teacherUid: 'fac_a', status: 'connected', googleAccountId: 'ga_1', rootFolderId: 'root_a', rootFolderName: 'Sangam coursework', connectionGeneration: 1 });
    await db.collection('assignments').doc('asg_leg').set({ id: 'asg_leg', teacherUid: 'fac_a', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', title: 'Legacy', subject: 'DSA', subjectId: 'sub_dsa', dueDate: '2099-12-31' });
    driveApi.seedFolder('root_a', 'Sangam coursework');

    // Seed legacy submission with 60 inline historical IDs and ZERO private_submission_file_refs docs
    const legacyIds = Array.from({ length: 60 }, (_, i) => `legacy_hist_${i + 1}`);
    await db.collection('submissions').doc('asg_leg_stu_a').set({
      id: 'asg_leg_stu_a', assignmentId: 'asg_leg', teacherUid: 'fac_a', studentUid: 'stu_a', institution: 'INST_1',
      driveFileId: 'legacy_curr_61', version: 61, historicalDriveFileIds: legacyIds
    });

    const out = await driveService.uploadStudentSubmission({
      studentUid: 'stu_a', assignmentId: 'asg_leg', fileBuffer: Buffer.from('%PDF-1.4 v62'), originalFileName: 'v62.pdf'
    });
    assert.equal(out.submission.historicalDriveFileIds.length, 50);

    // Every single spilled legacy ID (especially legacy_hist_1..legacy_hist_11) MUST stay PRIVATE_SUBMISSION!
    for (let i = 1; i <= 15; i++) {
      const lid = `legacy_hist_${i}`;
      assert.equal(
        await classifyFile({ db, driveFileId: lid }),
        FILE_CATEGORIES.PRIVATE_SUBMISSION,
        `Spilled legacy ID ${lid} LOST private classification!`
      );
    }
    const refSnap = await db.collection('private_submission_file_refs').doc('legacy_hist_1').get();
    assert.equal(refSnap.exists, true);
    assert.equal(refSnap.data().lifecycleStatus, 'historical');
  });

  it('10.6.8 Evidence gap: private_submission_file_refs lookup cost at 100, 1,000, and 10,000 refs', async () => {
    const results = [];
    for (const n of [100, 1000, 10000]) {
      const db = new MockFirestore();
      const col = db._col('private_submission_file_refs');
      for (let i = 0; i < n; i++) {
        col.set(`f_${n}_${i}`, { driveFileId: `f_${n}_${i}`, teacherUid: 'fac_bench', lifecycleStatus: 'historical' });
      }
      db.reads = 0;
      const t0 = performance.now();
      const cat = await classifyFile({ db, driveFileId: `f_${n}_0` });
      const singleMs = performance.now() - t0;
      const singleReads = db.reads;
      assert.equal(cat, FILE_CATEGORIES.PRIVATE_SUBMISSION);
      assert.equal(singleReads, 1, `classifyFile MUST be O(1) single doc read even at N=${n}`);

      db.reads = 0;
      const t1 = performance.now();
      const set = await getProtectedAcademicFileIdsForTeacher(db, 'fac_bench');
      const batchMs = performance.now() - t1;
      const batchReads = db.reads;
      assert.equal(set.size, n);
      results.push({ n, singleReads, singleMs: Number(singleMs.toFixed(3)), batchReads, batchMs: Number(batchMs.toFixed(3)) });
    }
    console.log('REF_LOOKUP_BENCHMARK=' + JSON.stringify(results));
  });

  it('10.6.9 Evidence gap: firestore.indexes.json contains valid non-duplicated composite indexes', () => {
    const idx = JSON.parse(fs.readFileSync('firestore.indexes.json', 'utf8'));
    assert.equal(idx.indexes.length, 9);
    const sigs = new Set();
    for (const entry of idx.indexes) {
      assert.ok(entry.collectionGroup && Array.isArray(entry.fields) && entry.fields.length >= 2);
      const sig = `${entry.collectionGroup}:${entry.fields.map((f) => `${f.fieldPath}:${f.order}`).join(',')}`;
      assert.equal(sigs.has(sig), false, `Duplicate index detected: ${sig}`);
      sigs.add(sig);
    }
  });
});
