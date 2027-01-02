import './helpers/offlineEnv.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  CANONICAL_AVAILABILITY_STATES,
  AVAILABILITY_STATES,
  classifyCanonicalAvailability,
  classifyAvailabilityState,
  isNonDeletionStatus,
  computeReconcileBackoffMs,
  reconcilePublishedMaterialsBatch
} from '../server/services/driveReconciliationService.js';
import { classifyDriveHttpStatus } from '../server/services/googleDriveService.js';
import {
  MAX_RECOVERY_ATTEMPTS,
  evaluateOrphanCleanupSafety,
  computeRecoveryBackoffMs,
  DriveUploadSessionService
} from '../server/services/driveUploadSessionService.js';
import { driveSyncCache } from '../server/services/driveSyncCache.js';

function createMemDb(seed = {}) {
  const cols = new Map();
  let reads = 0;
  let writes = 0;
  for (const [c, docs] of Object.entries(seed)) {
    const m = new Map();
    for (const [id, data] of Object.entries(docs)) m.set(id, structuredClone(data));
    cols.set(c, m);
  }
  const col = (name) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name);
  };
  const snap = (name, id) => {
    const d = col(name).get(id);
    return { id, exists: d !== undefined, data: () => (d !== undefined ? structuredClone(d) : undefined) };
  };
  const makeRef = (name, id) => ({
    _col: name,
    _id: id,
    _db: db,
    async get() { reads++; return snap(name, id); },
    async set(data, opts) {
      writes++;
      const m = col(name);
      m.set(id, opts?.merge && m.has(id) ? { ...m.get(id), ...structuredClone(data) } : structuredClone(data));
    }
  });
  const makeQuery = (name, filters = []) => ({
    where(f, op, v) { return makeQuery(name, [...filters, { f, op, v }]); },
    limit(n) {
      const q = makeQuery(name, filters);
      const origGet = q.get;
      q.get = async () => {
        const res = await origGet();
        const sliced = res.docs.slice(0, n);
        return { docs: sliced, empty: sliced.length === 0, size: sliced.length, forEach: (cb) => sliced.forEach(cb) };
      };
      return q;
    },
    async get() {
      const docs = [];
      for (const [id, d] of col(name).entries()) {
        if (filters.every(({ f, op, v }) => (op === '==' ? d[f] === v : (op === 'in' && Array.isArray(v) && v.includes(d[f]))))) {
          reads++;
          docs.push(snap(name, id));
        }
      }
      return { docs, empty: docs.length === 0, size: docs.length, forEach: (cb) => docs.forEach(cb) };
    }
  });
  const db = {
    stats: () => ({ reads, writes }),
    resetStats: () => { reads = 0; writes = 0; },
    peek: (name, id) => col(name).get(id),
    collection(name) {
      const q = makeQuery(name);
      q.doc = (id) => makeRef(name, id);
      return q;
    },
    async runTransaction(fn) {
      const tx = {
        get: async (ref) => ref.get(),
        set: (ref, data, opts) => {
          writes++;
          const m = col(ref._col);
          m.set(ref._id, opts?.merge && m.has(ref._id) ? { ...m.get(ref._id), ...structuredClone(data) } : structuredClone(data));
        }
      };
      return await fn(tx);
    }
  };
  return db;
}

test('ARCH-02: 9-state classification & HTTP status mapping never prove deletion falsely', () => {
  // 1-10: All HTTP/network/malformed/auth states
  assert.strictEqual(classifyDriveHttpStatus(401).status, 'authorization_expired');
  assert.strictEqual(classifyDriveHttpStatus(403, 'forbidden').status, 'permission_unavailable');
  assert.strictEqual(classifyDriveHttpStatus(403, 'userRateLimitExceeded').status, 'temporarily_unavailable');
  assert.strictEqual(classifyDriveHttpStatus(404).status, 'ambiguous');
  assert.strictEqual(classifyDriveHttpStatus(410).status, 'access_uncertain');
  assert.strictEqual(classifyDriveHttpStatus(429).status, 'temporarily_unavailable');
  assert.strictEqual(classifyDriveHttpStatus(500).status, 'temporarily_unavailable');
  assert.strictEqual(classifyDriveHttpStatus(502).status, 'temporarily_unavailable');
  assert.strictEqual(classifyDriveHttpStatus(503).status, 'temporarily_unavailable');

  // 9 canonical states
  assert.strictEqual(classifyCanonicalAvailability({ accessible: true, trashed: false, status: 'available' }), CANONICAL_AVAILABILITY_STATES.AVAILABLE);
  assert.strictEqual(classifyCanonicalAvailability({ accessible: false, trashed: true, confirmed: true, status: 'trashed' }), CANONICAL_AVAILABILITY_STATES.TRASHED_CONFIRMED);
  assert.strictEqual(classifyCanonicalAvailability({ accessible: false, confirmed: true, ambiguous: false, status: 'confirmed_deleted' }), CANONICAL_AVAILABILITY_STATES.DELETED_CONFIRMED);
  assert.strictEqual(classifyCanonicalAvailability({ accessible: false, ambiguous: true, status: 'ambiguous' }), CANONICAL_AVAILABILITY_STATES.ACCESS_UNCERTAIN);
  assert.strictEqual(classifyCanonicalAvailability({ accessible: false, status: 'permission_unavailable' }), CANONICAL_AVAILABILITY_STATES.PERMISSION_UNAVAILABLE);
  assert.strictEqual(classifyCanonicalAvailability({ accessible: false, status: 'revoked' }), CANONICAL_AVAILABILITY_STATES.AUTHORIZATION_EXPIRED);
  assert.strictEqual(classifyCanonicalAvailability({ accessible: false, status: 'generation_mismatch' }), CANONICAL_AVAILABILITY_STATES.AUTHORIZATION_EXPIRED);
  assert.strictEqual(classifyCanonicalAvailability({ accessible: false, status: 'disconnected' }), CANONICAL_AVAILABILITY_STATES.DISCONNECTED);
  assert.strictEqual(classifyCanonicalAvailability({ accessible: false, temporaryError: true, status: 'temporarily_unavailable' }), CANONICAL_AVAILABILITY_STATES.TEMPORARILY_UNAVAILABLE);
  assert.strictEqual(classifyCanonicalAvailability({ accessible: false, incomplete: true, status: 'verification_incomplete' }), CANONICAL_AVAILABILITY_STATES.VERIFICATION_INCOMPLETE);
  assert.strictEqual(classifyCanonicalAvailability(null), CANONICAL_AVAILABILITY_STATES.VERIFICATION_INCOMPLETE);

  // Backward compat with Batch 10.8B 6-state classifier
  assert.strictEqual(classifyAvailabilityState({ accessible: false, status: 'disconnected' }), AVAILABILITY_STATES.PERMISSION_UNAVAILABLE);
  assert.strictEqual(classifyAvailabilityState({ accessible: false, status: 'verification_incomplete' }), AVAILABILITY_STATES.ACCESS_UNCERTAIN);
  assert.strictEqual(isNonDeletionStatus('http_404_ambiguous'), true);
  assert.strictEqual(isNonDeletionStatus('http_410_unconfirmed'), true);
  assert.strictEqual(isNonDeletionStatus('incomplete_pagination'), true);
  assert.ok(computeReconcileBackoffMs(5) > computeReconcileBackoffMs(1));
  assert.ok(computeReconcileBackoffMs(50) <= 60 * 60 * 1000);
});

test('External Drive changes: rename, move inside, move outside, trash, restore (no auto-republish), backoff, lease & cache invalidation', async () => {
  const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
  const staleIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
  const db = createMemDb({
    study_materials: {
      'm-rename': { id: 'm-rename', teacherUid: 't1', driveFileId: 'f-rename', driveFileName: 'OldName.pdf', status: 'published', isPublished: true, lastVerifiedAt: staleIso },
      'm-move-ok': { id: 'm-move-ok', teacherUid: 't1', driveFileId: 'f-move-ok', lastObservedParentId: 'folder-a', status: 'published', isPublished: true, lastVerifiedAt: staleIso },
      'm-move-out': { id: 'm-move-out', teacherUid: 't1', driveFileId: 'f-move-out', expectedFolderId: 'folder-a', status: 'published', isPublished: true, lastVerifiedAt: staleIso },
      'm-trash': { id: 'm-trash', teacherUid: 't1', driveFileId: 'f-trash', status: 'published', isPublished: true, lastVerifiedAt: staleIso },
      'm-restore': { id: 'm-restore', teacherUid: 't1', driveFileId: 'f-restore', status: 'unavailable', availabilityStatus: 'trashed', isPublished: false, lastReconcileAttemptAt: staleIso },
      'm-404': { id: 'm-404', teacherUid: 't1', driveFileId: 'f-404', status: 'published', isPublished: true, lastVerifiedAt: staleIso },
      'm-fresh': { id: 'm-fresh', teacherUid: 't1', driveFileId: 'f-fresh', status: 'published', isPublished: true, lastVerifiedAt: new Date(nowMs - 60_000).toISOString() },
      'm-backoff': { id: 'm-backoff', teacherUid: 't1', driveFileId: 'f-backoff', status: 'published', isPublished: true, reconcileNextRetryAt: new Date(nowMs + 600_000).toISOString() }
    }
  });

  const invalidated = [];
  const fakeCache = { invalidateTeacher: (uid) => invalidated.push(uid) };
  const reconciledCalls = [];
  const responses = {
    'f-rename': { accessible: true, exists: true, trashed: false, status: 'available', metadata: { id: 'f-rename', name: 'RenamedByFaculty.pdf', parents: ['folder-a'] } },
    'f-move-ok': { accessible: true, exists: true, trashed: false, status: 'available', metadata: { id: 'f-move-ok', name: 'Moved.pdf', parents: ['folder-b'] } },
    'f-move-out': { accessible: false, exists: true, trashed: false, ambiguous: false, status: 'unauthorized_folder', reason: 'Outside folder' },
    'f-trash': { accessible: false, exists: true, trashed: true, confirmed: true, status: 'trashed', reason: 'In trash' },
    'f-restore': { accessible: true, exists: true, trashed: false, status: 'available', metadata: { id: 'f-restore', name: 'Restored.pdf', parents: ['folder-a'] } },
    'f-404': { accessible: false, exists: null, trashed: false, ambiguous: true, status: 'ambiguous', reason: 'Ambiguous 404' }
  };

  const fakeStudySvc = {
    getDb: () => db,
    verifyDriveFileAvailability: async (fid) => responses[fid],
    reconcileStaleDrivePublications: async (fid, st) => {
      reconciledCalls.push({ fid, st });
      await db.collection('study_materials').doc('m-trash').set({ status: 'unavailable', availabilityStatus: st, isPublished: false }, { merge: true });
      return 1;
    }
  };

  const materials = Object.values({
    a: db.peek('study_materials', 'm-rename'),
    b: db.peek('study_materials', 'm-move-ok'),
    c: db.peek('study_materials', 'm-move-out'),
    d: db.peek('study_materials', 'm-trash'),
    e: db.peek('study_materials', 'm-restore'),
    f: db.peek('study_materials', 'm-404'),
    g: db.peek('study_materials', 'm-fresh'),
    h: db.peek('study_materials', 'm-backoff')
  });

  const sum = await reconcilePublishedMaterialsBatch({
    scopeKey: 'test-10-8c',
    studyMaterialService: fakeStudySvc,
    materials,
    nowMs,
    syncCache: fakeCache,
    useDistributedLease: true
  });

  assert.strictEqual(sum.skippedFresh, 1);
  assert.strictEqual(sum.skippedBackoff, 1);
  assert.strictEqual(sum.renamedCount, 1);
  assert.strictEqual(sum.movedCount, 1);
  assert.strictEqual(sum.outsideHierarchyCount, 1);
  assert.strictEqual(sum.confirmedTrashed, 1);
  assert.strictEqual(sum.restorationDetectedCount, 1);
  assert.strictEqual(sum.accessUncertain, 2, 'Both unauthorized_folder and ambiguous 404 classify as ACCESS_UNCERTAIN');
  assert.strictEqual(reconciledCalls.length, 1, 'Only confirmed trash reconciles; ambiguous 404 MUST NOT');
  assert.strictEqual(db.peek('study_materials', 'm-rename').driveFileName, 'RenamedByFaculty.pdf');
  assert.strictEqual(db.peek('study_materials', 'm-rename').driveFileId, 'f-rename', 'Stable Drive ID preserved');
  assert.strictEqual(db.peek('study_materials', 'm-move-ok').lastObservedParentId, 'folder-b');
  assert.strictEqual(db.peek('study_materials', 'm-move-out').folderStatus, 'outside_authorized_hierarchy');
  assert.strictEqual(db.peek('study_materials', 'm-restore').restorationPendingReview, true);
  assert.strictEqual(db.peek('study_materials', 'm-restore').isPublished, false, 'NEVER auto-republish restored file!');
  assert.strictEqual(db.peek('study_materials', 'm-404').status, 'published', 'Ambiguous 404 preserves published record');
  assert.ok(invalidated.includes('t1'), 'Cache invalidated after reconciliation changes');

  // Distributed lease blocks competing worker while held
  await db.collection('reconciliation_locks').doc('locked-scope').set({ ownerId: 'other-worker', leaseUntilMs: nowMs + 60_000 });
  const lockedSum = await reconcilePublishedMaterialsBatch({
    scopeKey: 'locked-scope',
    studyMaterialService: fakeStudySvc,
    materials,
    nowMs,
    useDistributedLease: true
  });
  assert.strictEqual(lockedSum.skippedLocked, true);
  assert.strictEqual(lockedSum.driveApiCalls, 0);
});

test('ARCH-03: 12-guard orphan safety evaluator fails closed on every protected case', async () => {
  const db = createMemDb({
    study_materials: { 'sm-1': { driveFileId: 'f-pub' } },
    assignments: { 'asg-1': { driveFileId: 'f-asg' } },
    submissions: { 'sub-1': { driveFileId: 'f-sub' } },
    private_submission_file_refs: { 'f-hist': { driveFileId: 'f-hist', lifecycleStatus: 'historical' } }
  });

  const baseSession = {
    status: 'cancelled',
    initiatorUid: 't1',
    teacherUid: 't1',
    googleAccountId: 'ga-1',
    pendingCleanupDriveFileId: 'f-orphan',
    completedResource: null
  };

  assert.strictEqual((await evaluateOrphanCleanupSafety(db, { driveFileId: 'f-orphan', session: baseSession, currentGoogleAccountId: 'ga-1' })).safeToClean, true);
  assert.strictEqual((await evaluateOrphanCleanupSafety(db, { driveFileId: 'f-other', session: baseSession, currentGoogleAccountId: 'ga-1' })).safeToClean, false, 'Not session exclusive');
  assert.strictEqual((await evaluateOrphanCleanupSafety(db, { driveFileId: 'f-orphan', session: baseSession, currentGoogleAccountId: 'ga-2' })).safeToClean, false, 'Account mismatch');
  assert.strictEqual((await evaluateOrphanCleanupSafety(db, { driveFileId: 'f-orphan', session: { ...baseSession, status: 'recovery_required' }, currentGoogleAccountId: 'ga-1' })).safeToClean, false, 'Recovery protects file');
  assert.strictEqual((await evaluateOrphanCleanupSafety(db, { driveFileId: 'f-orphan', session: { ...baseSession, status: 'finalizing' }, currentGoogleAccountId: 'ga-1' })).safeToClean, false, 'Finalizing protects file');
  assert.strictEqual((await evaluateOrphanCleanupSafety(db, { driveFileId: 'f-pub', session: { ...baseSession, pendingCleanupDriveFileId: 'f-pub' } })).safeToClean, false, 'Published material protected');
  assert.strictEqual((await evaluateOrphanCleanupSafety(db, { driveFileId: 'f-asg', session: { ...baseSession, pendingCleanupDriveFileId: 'f-asg' } })).safeToClean, false, 'Assignment protected');
  assert.strictEqual((await evaluateOrphanCleanupSafety(db, { driveFileId: 'f-sub', session: { ...baseSession, pendingCleanupDriveFileId: 'f-sub' } })).safeToClean, false, 'Current submission protected');
  assert.strictEqual((await evaluateOrphanCleanupSafety(db, { driveFileId: 'f-hist', session: { ...baseSession, pendingCleanupDriveFileId: 'f-hist' } })).safeToClean, false, 'Historical submission protected');
});

test('ARCH-03: durable recovery, generation check, retry exhaustion to manual_review & confidentiality', async () => {
  const key = crypto.randomBytes(32).toString('hex');
  const db = createMemDb({
    faculty_storage_integrations: {
      't1': { status: 'connected', googleAccountId: 'ga-1', connectionGeneration: 2 }
    },
    drive_upload_sessions: {
      'sess-gen': {
        sessionId: 'sess-gen', status: 'recovery_required', initiatorUid: 't1', teacherUid: 't1',
        googleAccountId: 'ga-1', connectionGeneration: 1, driveFileId: 'f-1', recoveryAttempts: 1,
        fileName: 'a.pdf', mimeType: 'application/pdf', expectedFileSize: 100, purpose: 'assignment'
      },
      'sess-exhaust': {
        sessionId: 'sess-exhaust', status: 'recovery_required', initiatorUid: 't1', teacherUid: 't1',
        googleAccountId: 'ga-1', connectionGeneration: 2, driveFileId: 'f-2', recoveryAttempts: MAX_RECOVERY_ATTEMPTS,
        recoveryState: 'manual_review', fileName: 'b.pdf', mimeType: 'application/pdf', expectedFileSize: 100, purpose: 'assignment'
      },
      'sess-clean-fail': {
        sessionId: 'sess-clean-fail', status: 'cancelled', initiatorUid: 't1', teacherUid: 't1',
        googleAccountId: 'ga-1', connectionGeneration: 2, pendingCleanupDriveFileId: 'f-clean-ok',
        cleanupStatus: 'cleanup_failed', cleanupAttempts: 1, cleanupNextRetryAt: null
      },
      'sess-clean-exh': {
        sessionId: 'sess-clean-exh', status: 'cancelled', initiatorUid: 't1', teacherUid: 't1',
        googleAccountId: 'ga-1', connectionGeneration: 2, pendingCleanupDriveFileId: 'f-clean-exh',
        cleanupStatus: 'cleanup_failed', cleanupAttempts: MAX_RECOVERY_ATTEMPTS
      }
    }
  });

  const svc = new DriveUploadSessionService({
    customDb: db,
    driveService: {},
    providerAdapter: { deleteUncommittedFile: async ({ driveFileId }) => ({ deleted: driveFileId === 'f-clean-ok' }) }
  });

  // Generation mismatch defers safely (never runs recovery on superseded account!)
  const genRes = await svc.recoverUploadSession({ sessionId: 'sess-gen', callerUid: 't1', encryptionKey: key });
  assert.strictEqual(genRes.recovered, false);
  assert.strictEqual(genRes.deferredReason, 'generation_mismatch');
  // Recovery metadata confidentiality: NO internal recovery fields or URIs in client session!
  assert.strictEqual('recoveryReason' in genRes.session, false);
  assert.strictEqual('pendingCleanupDriveFileId' in genRes.session, false);
  assert.strictEqual('encryptedResumableSessionUri' in genRes.session, false);

  // Exhausted session moves to manual_review without dropping evidence
  const exhRes = await svc.recoverUploadSession({ sessionId: 'sess-exhaust', callerUid: 't1', encryptionKey: key });
  assert.strictEqual(exhRes.manualReviewRequired, true);
  assert.strictEqual(db.peek('drive_upload_sessions', 'sess-exhaust').driveFileId, 'f-2', 'Evidence retained');

  // Pending cleanup batch: cleans safe orphan, marks exhausted as manual_review
  const prevEpoch = driveSyncCache.getEpoch('t1');
  const cleanSummary = await svc.retryPendingCleanupBatch({ maxItems: 10, encryptionKey: key });
  assert.strictEqual(cleanSummary.cleaned, 1);
  assert.strictEqual(cleanSummary.manualReview, 1);
  assert.strictEqual(db.peek('drive_upload_sessions', 'sess-clean-fail').cleanupStatus, 'cleaned');
  assert.strictEqual(db.peek('drive_upload_sessions', 'sess-clean-exh').cleanupStatus, 'manual_review');
  assert.ok(driveSyncCache.getEpoch('t1') > prevEpoch, 'Cache invalidated after cleanup');
  assert.ok(computeRecoveryBackoffMs(4) > computeRecoveryBackoffMs(1));
});

test('Reconciliation performance benchmarks (100, 1000, 10000 resources)', async () => {
  for (const count of [100, 1000, 10000]) {
    const materials = [];
    const studyDocs = {};
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const staleIso = new Date(nowMs - 3600_000).toISOString();
    for (let i = 0; i < count; i++) {
      const m = { id: `m-${i}`, teacherUid: 't-bench', driveFileId: `f-${i}`, status: 'published', isPublished: true, lastVerifiedAt: staleIso };
      materials.push(m);
      studyDocs[m.id] = m;
    }
    const db = createMemDb({ study_materials: studyDocs });
    let driveCalls = 0;
    const svc = {
      getDb: () => db,
      verifyDriveFileAvailability: async (fid) => {
        driveCalls++;
        return { accessible: true, exists: true, trashed: false, status: 'available', metadata: { id: fid, name: 'x.pdf', parents: ['p1'] } };
      },
      reconcileStaleDrivePublications: async () => 0
    };
    const start = performance.now();
    const res = await reconcilePublishedMaterialsBatch({
      scopeKey: `bench-${count}`,
      studyMaterialService: svc,
      materials,
      maxItems: 25,
      nowMs
    });
    const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
    assert.strictEqual(res.verified, 25, 'Batch MUST stay bounded at maxItems=25 even at 10,000 resources');
    assert.strictEqual(driveCalls, 25);
    console.log(`RECON_BENCH_${count}: verified=${res.verified} driveCalls=${driveCalls} reads=${db.stats().reads} writes=${db.stats().writes} elapsedMs=${elapsedMs}`);
  }
});
