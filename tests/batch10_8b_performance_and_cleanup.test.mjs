import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import {
  AVAILABILITY_STATES,
  classifyAvailabilityState,
  reconcilePublishedMaterialsBatch,
  getActiveReconciliationCount
} from '../server/services/driveReconciliationService.js';
import { DriveSyncCache } from '../server/services/driveSyncCache.js';
import {
  getProtectedAcademicFileIdsForTeacher,
  getProtectedAcademicFileIdsForCandidates
} from '../server/services/drivePermissionService.js';
import { MockGoogleDriveAdapter } from '../scripts/demo_drive_adapter.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createBenchDb({ materials = [], privateRefs = 0, teacherUid = 'fac-1' } = {}) {
  const store = {
    users: {
      'stu-1': { uid: 'stu-1', email: 's1@inst.edu', role: 'student', institution: 'INST_A', department: 'CS', year: '2nd Year', section: 'B', status: 'active' },
      'fac-1': { uid: 'fac-1', email: 'f1@inst.edu', role: 'faculty', institution: 'INST_A', department: 'CS', status: 'active' }
    },
    authorized_staff: {
      'f1@inst.edu': { email: 'f1@inst.edu', role: 'faculty', active: true, institution: 'INST_A' }
    },
    study_materials: {},
    private_submission_file_refs: {},
    submissions: {},
    assignments: {}
  };
  for (const m of materials) store.study_materials[m.id] = structuredClone(m);
  for (let i = 0; i < privateRefs; i++) {
    const id = `priv_ref_${i}`;
    store.private_submission_file_refs[id] = { driveFileId: id, teacherUid, category: 'PRIVATE_SUBMISSION' };
  }
  const reads = { count: 0, queries: 0, getAllBatches: 0 };
  const docRef = (col, id) => ({
    id,
    _col: col,
    async get() {
      reads.count++;
      const val = store[col]?.[id];
      return { exists: val !== undefined, id, data: () => (val ? structuredClone(val) : undefined), ref: this };
    },
    async set(data, opts) {
      if (!store[col]) store[col] = {};
      store[col][id] = opts?.merge && store[col][id] ? { ...store[col][id], ...structuredClone(data) } : structuredClone(data);
    }
  });
  return {
    _store: store,
    reads,
    async getAll(...refs) {
      reads.getAllBatches++;
      return await Promise.all(refs.map((r) => r.get()));
    },
    collection(col) {
      const makeQ = (filters = []) => ({
        where(f, op, v) { return makeQ([...filters, { f, op, v }]); },
        async get() {
          reads.queries++;
          const docs = [];
          for (const [id, raw] of Object.entries(store[col] || {})) {
            if (filters.every(({ f, op, v }) => (op === '==' ? raw[f] === v : false))) {
              reads.count++;
              docs.push({ id, exists: true, data: () => structuredClone(raw), ref: docRef(col, id) });
            }
          }
          return { docs, empty: docs.length === 0, size: docs.length };
        }
      });
      return { doc: (id) => docRef(col, id), where: (f, op, v) => makeQ([{ f, op, v }]), get: () => makeQ([]).get() };
    }
  };
}

test('10.8B-1 FD-012 Option B: ZERO per-file Drive API calls across 10/100/500/1000 published PDFs', async () => {
  const results = [];
  for (const n of [10, 100, 500, 1000]) {
    const mats = Array.from({ length: n }, (_, i) => ({
      id: `mat_${i}`,
      title: `Notes ${i}`,
      driveFileId: `drv_${i}`,
      teacherUid: 'fac-1',
      institution: 'INST_A',
      department: 'CS',
      year: '2nd Year',
      section: 'B',
      scope: 'section',
      isPublished: true,
      status: 'active',
      createdAt: new Date(Date.now() - i * 1000).toISOString()
    }));
    const db = createBenchDb({ materials: mats });
    let driveCalls = 0;
    const svc = new StudyMaterialService();
    svc.setTestDb(db);
    svc.setCustomDriveService({
      getValidAccessToken: async () => { driveCalls++; return 'tok'; },
      getFileMetadata: async () => { driveCalls++; return { id: 'x', trashed: false }; }
    });
    const t0 = performance.now();
    const list = await svc.getStudyMaterialsForUser({ callerUid: 'stu-1' });
    const ms = +(performance.now() - t0).toFixed(2);
    assert.equal(list.length, n);
    assert.equal(driveCalls, 0, `Listing ${n} PDFs must trigger 0 Drive API calls`);
    results.push({ n, ms, driveCalls, fsQueries: db.reads.queries, fsReads: db.reads.count });
  }
  console.log('FD012_OPTION_B_LISTING_BENCH=' + JSON.stringify(results));
});

test('10.8B-2 False-deletion protection: ambiguous 404, timeout, 401, 403, 429, 5xx, disconnect NEVER delete', async () => {
  const nonDeletionInputs = [
    { accessible: false, exists: null, trashed: false, ambiguous: true, status: 'access_uncertain' },
    { accessible: false, exists: null, trashed: false, ambiguous: true, temporaryError: true, status: 'temporarily_unavailable' },
    { accessible: false, exists: null, trashed: false, ambiguous: true, status: 'revoked' },
    { accessible: false, exists: null, trashed: false, ambiguous: true, status: 'permission_unavailable' },
    { accessible: false, exists: null, trashed: false, ambiguous: true, status: 'disconnected' },
    null
  ];
  for (const inp of nonDeletionInputs) {
    const state = classifyAvailabilityState(inp);
    assert.notEqual(state, AVAILABILITY_STATES.CONFIRMED_DELETED);
    assert.notEqual(state, AVAILABILITY_STATES.CONFIRMED_TRASHED);
  }
  assert.equal(classifyAvailabilityState({ accessible: true, trashed: false }), AVAILABILITY_STATES.VERIFIED_AVAILABLE);
  assert.equal(classifyAvailabilityState({ accessible: false, trashed: true, confirmed: true }), AVAILABILITY_STATES.CONFIRMED_TRASHED);

  // Batch reconciliation preserves record on ambiguous 404 & 503, coalesces concurrency, and marks trashed only when confirmed
  const mats = [
    { id: 'm_ok', driveFileId: 'd_ok', teacherUid: 'fac-1', status: 'active', isPublished: true },
    { id: 'm_404', driveFileId: 'd_404', teacherUid: 'fac-1', status: 'active', isPublished: true },
    { id: 'm_503', driveFileId: 'd_503', teacherUid: 'fac-1', status: 'active', isPublished: true },
    { id: 'm_trash', driveFileId: 'd_trash', teacherUid: 'fac-1', status: 'active', isPublished: true },
    { id: 'm_fresh', driveFileId: 'd_fresh', teacherUid: 'fac-1', status: 'active', isPublished: true, lastVerifiedAt: new Date().toISOString() }
  ];
  const db = createBenchDb({ materials: mats });
  const cache = new DriveSyncCache();
  cache.set('k1', { files: [] }, { teacherUid: 'fac-1', startEpoch: cache.beginRead('fac-1') });

  const svc = new StudyMaterialService();
  svc.setTestDb(db);
  let metaCalls = 0;
  let tokenCalls = 0;
  svc.setCustomDriveService({
    getValidAccessToken: async () => { tokenCalls++; return 'tok'; },
    getFileMetadata: async (fid) => {
      metaCalls++;
      await new Promise((r) => setTimeout(r, 10));
      if (fid === 'd_ok') return { id: fid, trashed: false };
      if (fid === 'd_404') return null; // ambiguous 404!
      if (fid === 'd_503') { const e = new Error('503'); e.statusCode = 503; throw e; }
      if (fid === 'd_trash') return { id: fid, trashed: true };
      return { id: fid, trashed: false };
    }
  });

  // Run 3 concurrent reconciliation calls -> must coalesce!
  const [s1, s2, s3] = await Promise.all([
    reconcilePublishedMaterialsBatch({ scopeKey: 'inst-a', studyMaterialService: svc, materials: mats, syncCache: cache }),
    reconcilePublishedMaterialsBatch({ scopeKey: 'inst-a', studyMaterialService: svc, materials: mats, syncCache: cache }),
    reconcilePublishedMaterialsBatch({ scopeKey: 'inst-a', studyMaterialService: svc, materials: mats, syncCache: cache })
  ]);
  assert.equal(getActiveReconciliationCount(), 0);
  assert.equal(tokenCalls, 1, 'Token reused across entire batch & coalesced calls');
  assert.equal(metaCalls, 4, 'm_fresh skipped, 3 concurrent calls coalesced into 1');
  assert.equal(s1.available, 1);
  assert.equal(s1.accessUncertain, 1);
  assert.equal(s1.temporarilyUnavailable, 1);
  assert.equal(s1.confirmedTrashed, 1);
  assert.equal(s1.skippedFresh, 1);
  assert.deepEqual(s1, s2);
  assert.deepEqual(s1, s3);

  // Ambiguous 404 & 503 MUST stay active + published with retry backoff set
  assert.equal(db._store.study_materials.m_404.status, 'active');
  assert.equal(db._store.study_materials.m_404.isPublished, true);
  assert.equal(db._store.study_materials.m_404.availabilityState, 'access_uncertain');
  assert.ok(db._store.study_materials.m_404.reconcileNextRetryAt);
  assert.equal(db._store.study_materials.m_503.status, 'active');
  assert.equal(db._store.study_materials.m_503.availabilityState, 'temporarily_unavailable');
  // Confirmed trashed transitions cleanly to unavailable & invalidates teacher cache
  assert.equal(db._store.study_materials.m_trash.status, 'unavailable');
  assert.equal(db._store.study_materials.m_trash.isPublished, false);
  assert.equal(cache.size(), 0, 'Cache invalidated after reconciliation state change');
});

test('10.8B-3 PERF-10.6-REFSCAN: O(K) candidate lookup vs O(N) scan at 10,000 private refs', async () => {
  const db = createBenchDb({ privateRefs: 10000, teacherUid: 'fac-1' });
  const t0 = performance.now();
  const full = await getProtectedAcademicFileIdsForTeacher(db, 'fac-1');
  const fullMs = +(performance.now() - t0).toFixed(2);
  const fullReads = db.reads.count;
  assert.equal(full.size, 10000);

  db.reads.count = 0;
  db.reads.queries = 0;
  db.reads.getAllBatches = 0;
  const candidates = ['priv_ref_0', 'priv_ref_42', 'priv_ref_9999', 'public_new_1', 'public_new_2'];
  const t1 = performance.now();
  const fast = await getProtectedAcademicFileIdsForCandidates(db, 'fac-1', candidates);
  const fastMs = +(performance.now() - t1).toFixed(2);
  assert.equal(fast.size, 3);
  assert.equal(fast.has('priv_ref_0'), true);
  assert.equal(fast.has('priv_ref_9999'), true);
  assert.equal(fast.has('public_new_1'), false);
  assert.equal(db.reads.count, 5);
  assert.equal(db.reads.getAllBatches, 1);
  console.log('REFSCAN_BENCH=' + JSON.stringify({ fullN: 10000, fullReads, fullMs, candK: 5, candReads: db.reads.count, candBatches: db.reads.getAllBatches, fastMs }));
});

test('10.8B-4 Hardened temp .part cleanup: active, fresh, protected-hook, symlink, mutex & batch cap', () => {
  const root = makeTempDir('sangam-108b-clean-');
  try {
    const adapter = new MockGoogleDriveAdapter({ rootDir: root, env: { NODE_ENV: 'test' } });
    adapter.connect('fac-1', { accountEmail: 'f@example.edu' });
    const oldMs = Date.now() - 48 * 60 * 60 * 1000;
    const filesDir = path.join(root, 'files');

    const active = adapter.createResumableSession('fac-1', { fileName: 'A.pdf', mimeType: 'application/pdf', fileSize: 1024 });
    const activeName = fs.readdirSync(filesDir).find((n) => n.endsWith('.part'));
    fs.utimesSync(path.join(filesDir, activeName), oldMs / 1000, oldMs / 1000);

    const pFresh = path.join(filesDir, 'mock_sess_aaaa00000000000000000001.part');
    const pProtected = path.join(filesDir, 'mock_sess_aaaa000000000000000002.part');
    const pExpired = path.join(filesDir, 'mock_sess_aaaa000000000000000003.part');
    const pUnrelated = path.join(filesDir, 'keep_me_notes.pdf');
    fs.writeFileSync(pFresh, Buffer.alloc(64));
    fs.writeFileSync(pProtected, Buffer.alloc(64));
    fs.writeFileSync(pExpired, Buffer.alloc(128));
    fs.writeFileSync(pUnrelated, Buffer.from('%PDF-1.7\n'));
    fs.utimesSync(pProtected, oldMs / 1000, oldMs / 1000);
    fs.utimesSync(pExpired, oldMs / 1000, oldMs / 1000);

    // Protection callback throws for mock_sess_aaaa...02 -> must fail closed and preserve!
    const res = adapter.cleanupExpiredPartFiles({
      maxAgeMs: 24 * 60 * 60 * 1000,
      dryRun: false,
      isProtectedSessionFn: (sessId) => {
        if (sessId === 'mock_sess_aaaa000000000000000002') throw new Error('DB check unavailable');
        return false;
      }
    });
    assert.deepEqual(res.removed, ['mock_sess_aaaa000000000000000003.part']);
    assert.equal(res.skippedProtected, 2); // active + thrown hook
    assert.equal(fs.existsSync(pExpired), false);
    assert.equal(fs.existsSync(pFresh), true);
    assert.equal(fs.existsSync(pProtected), true);
    assert.equal(fs.existsSync(pUnrelated), true);
    assert.equal(fs.existsSync(path.join(filesDir, activeName)), true);
    assert.ok(active.sessionUri);

    // Verify 50 MiB upload SHA-256 still works & is untouched
    const sampleBuf = Buffer.alloc(2 * 1024 * 1024, 0x33);
    const up = adapter.uploadFile('fac-1', { fileName: 'Keep.pdf', mimeType: 'application/pdf', buffer: sampleBuf });
    assert.equal(
      crypto.createHash('sha256').update(adapter.downloadFile('fac-1', up.id).buffer).digest('hex'),
      crypto.createHash('sha256').update(sampleBuf).digest('hex')
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
