/**
 * Phase 3B-2B — Firestore Query Efficiency, Fallback Removal & Batched Lookups
 *
 * Tests against BOTH instrumented spy mocks (proving zero full-collection fallback scans,
 * exact RPC counts, and getAll batching) AND real local Auth + Firestore Emulators (100 &
 * 1,000 synthetic record measurements).
 *
 * Run:
 *   npm run test:emulators
 */

import {
  TEST_EMULATOR_PROJECT_ID,
  configureIsolatedTestEmulatorEnv,
  clearIsolatedTestEmulators
} from './helpers/emulatorTestSafety.mjs';

const TEST_EMU = configureIsolatedTestEmulatorEnv({
  projectId: TEST_EMULATOR_PROJECT_ID,
  requireAuth: false
});

import assert from 'node:assert/strict';

const { getAdminFirestore } = await import('../server/config/firebaseAdmin.js');
const { app } = await import('../server.js');
const { setCustomAuthService } = await import('../server/middleware/authMiddleware.js');
const { announcementService } = await import('../server/services/announcementService.js');
const { googleDriveService } = await import('../server/services/googleDriveService.js');

const adminDb = getAdminFirestore();

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.stack || err.message}`);
  }
}

/**
 * Creates a spied in-memory Firestore mock that records every collection.get() (full scan),
 * doc.get(), where().get(), and db.getAll() call, and can inject query failures on demand.
 */
function createSpyDb(seed = {}, { failWhereFor = new Set() } = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, { ...v }]));
  const stats = {
    fullScans: [],
    whereQueries: [],
    singleDocGets: 0,
    getAllCalls: [],
    totalDocReads: 0
  };

  const makeSnap = (coll, id, data) => ({
    id,
    exists: data !== undefined && data !== null,
    data: () => (data ? { ...data } : undefined),
    _coll: coll
  });

  const makeQuery = (coll, filters = []) => ({
    where: (field, op, val) => makeQuery(coll, [...filters, { field, op, val }]),
    get: async () => {
      stats.whereQueries.push({ coll, filters });
      if (failWhereFor.has(coll)) {
        throw new Error(`SIMULATED_QUERY_ERROR:${coll}`);
      }
      const prefix = `${coll}/`;
      const docs = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(prefix)) continue;
        const ok = filters.every((f) => (f.op === '==' ? v?.[f.field] === f.val : true));
        if (ok) docs.push(makeSnap(coll, k.slice(prefix.length), v));
      }
      stats.totalDocReads += docs.length;
      return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
    }
  });

  return {
    stats,
    store,
    getAll: async (...refs) => {
      stats.getAllCalls.push(refs.length);
      const snaps = refs.map((r) => makeSnap(r._coll, r.id, store.get(`${r._coll}/${r.id}`)));
      stats.totalDocReads += snaps.length;
      return snaps;
    },
    collection: (coll) => ({
      doc: (id) => ({
        id,
        _coll: coll,
        get: async () => {
          stats.singleDocGets++;
          stats.totalDocReads++;
          return makeSnap(coll, id, store.get(`${coll}/${id}`));
        }
      }),
      where: (field, op, val) => makeQuery(coll, [{ field, op, val }]),
      get: async () => {
        stats.fullScans.push(coll);
        throw new Error(`FORBIDDEN_FULL_COLLECTION_SCAN:${coll}`);
      }
    })
  };
}

console.log('\n=== Phase 3B-2B — Query Efficiency & Fallback Removal Tests ===\n');

const baseSeed = {
  'authorized_staff/fac.alloc@3b2b.example.edu': { role: 'faculty', authorized: true },
  'authorized_staff/fac.zero@3b2b.example.edu': { role: 'faculty', authorized: true },
  'authorized_staff/fac.other@3b2b.example.edu': { role: 'faculty', authorized: true },
  'users/fac_alloc': { uid: 'fac_alloc', email: 'fac.alloc@3b2b.example.edu', role: 'faculty', status: 'active', institution: 'UEMK', department: 'Computer Science', name: 'Prof Alloc' },
  'users/fac_zero': { uid: 'fac_zero', email: 'fac.zero@3b2b.example.edu', role: 'faculty', status: 'active', institution: 'UEMK', department: 'Computer Science', name: 'Prof Zero' },
  'users/fac_no_inst': { uid: 'fac_no_inst', email: 'fac.noinst@3b2b.example.edu', role: 'faculty', status: 'active', department: 'Computer Science', name: 'Prof NoInst' },
  'users/fac_other': { uid: 'fac_other', email: 'fac.other@3b2b.example.edu', role: 'faculty', status: 'active', institution: 'OTHER_INST', department: 'Computer Science', name: 'Prof Other' },
  'users/stu_1': { uid: 'stu_1', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', name: 'Alice', roll: 'R01', email: 'alice@3b2b.example.edu' },
  'users/stu_2': { uid: 'stu_2', role: 'student', status: 'active', institution: 'UEMK', department: 'CSE AI', year: '2nd Year', section: 'Section A', name: 'Bob', roll: 'R02', email: 'bob@3b2b.example.edu' },
  'users/stu_inact': { uid: 'stu_inact', role: 'student', status: 'inactive', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', name: 'Inactive', roll: 'R99', email: 'inact@3b2b.example.edu' },
  'users/stu_other_inst': { uid: 'stu_other_inst', role: 'student', status: 'active', institution: 'OTHER_INST', department: 'Computer Science', year: '2nd Year', section: 'Sec A', name: 'CrossInst', roll: 'R03', email: 'alice@3b2b.example.edu' },
  'teacher_allocations/fac_alloc_CSE AI_2nd Year_Sec A': { teacherUid: 'fac_alloc', institution: 'UEMK', department: 'CSE AI', year: '2nd Year', section: 'Sec A', authorized: true },
  'announcements/ann_inst': { id: 'ann_inst', title: 'Holiday', content: 'Closed', institution: 'UEMK', scopeType: 'institution', authorRole: 'director', authorUid: 'dir_1', createdAt: '2026-12-20T10:00:00.000Z' },
  'announcements/ann_sec': { id: 'ann_sec', title: 'Lab Quiz', content: 'Tomorrow', institution: 'UEMK', scopeType: 'section', department: 'Computer Science', year: '2nd Year', section: 'Sec A', authorRole: 'faculty', authorUid: 'fac_alloc', createdAt: '2026-12-21T10:00:00.000Z' },
  'announcements/ann_other': { id: 'ann_other', title: 'Other Inst', content: 'Secret', institution: 'OTHER_INST', scopeType: 'institution', authorRole: 'director', authorUid: 'dir_2', createdAt: '2026-12-22T10:00:00.000Z' },
  'assignments/asg_1': { id: 'asg_1', title: 'HW1', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', teacherUid: 'fac_alloc', createdAt: '2026-12-10T00:00:00.000Z' },
  'submissions/asg_1_stu_1': { id: 'asg_1_stu_1', assignmentId: 'asg_1', studentUid: 'stu_1', studentName: 'Student', studentRoll: '', submittedAt: '2026-12-15T10:00:00.000Z' },
  'submissions/asg_1_stu_1_v2': { id: 'asg_1_stu_1_v2', assignmentId: 'asg_1', studentUid: 'stu_1', studentName: 'Student', studentRoll: '', submittedAt: '2026-12-16T10:00:00.000Z' },
  'submissions/asg_1_stu_missing': { id: 'asg_1_stu_missing', assignmentId: 'asg_1', studentUid: 'stu_deleted', studentName: 'Student', studentRoll: '', submittedAt: '2026-12-14T10:00:00.000Z' },
  'submissions/asg_1_stu_cross': { id: 'asg_1_stu_cross', assignmentId: 'asg_1', studentUid: 'stu_other_inst', studentName: 'Student', studentRoll: '', submittedAt: '2026-12-13T10:00:00.000Z' }
};

try {
  // 1. Zero full-collection fallbacks on simulated query failures
  await test('Failed scoped queries never trigger collection.get() and return controlled 503 errors', async () => {
    const annDb = createSpyDb(baseSeed, { failWhereFor: new Set(['announcements', 'teacher_allocations']) });
    announcementService.setTestDb(annDb);
    try {
      await assert.rejects(
        () => announcementService.getAnnouncementsForUser({ callerUid: 'fac_alloc' }),
        (err) => err.statusCode === 503 && err.code === 'QUERY_FAILED' && !err.message.includes('SIMULATED_QUERY_ERROR')
      );
      await assert.rejects(
        () => announcementService.getTeacherActiveAllocations('fac_alloc', 'UEMK'),
        (err) => err.statusCode === 503 && err.code === 'QUERY_FAILED'
      );
      await assert.rejects(
        () => announcementService.verifyTeacherAllocation('fac_alloc', 'Mechanical Engineering', '4th Year', 'Sec Z', 'UEMK'),
        (err) => err.statusCode === 503 && err.code === 'QUERY_FAILED'
      );
      assert.deepEqual(annDb.stats.fullScans, []);
    } finally {
      announcementService.setTestDb(null);
    }

    const driveDb = createSpyDb(baseSeed, { failWhereFor: new Set(['submissions', 'users']) });
    googleDriveService.setTestDb(driveDb);
    try {
      await assert.rejects(
        () => googleDriveService.getStudentSubmissions('stu_1'),
        (err) => err.statusCode === 503 && err.code === 'QUERY_FAILED' && !err.message.includes('SIMULATED_QUERY_ERROR')
      );
      await assert.rejects(
        () => googleDriveService.getAssignmentSubmissions('asg_1', 'fac_alloc'),
        (err) => err.statusCode === 503 && err.code === 'QUERY_FAILED'
      );
      await assert.rejects(
        () => googleDriveService.getStudentsForSection({ department: 'Computer Science', year: '2nd Year', section: 'Sec A', requestingUserId: 'fac_alloc' }),
        (err) => err.statusCode === 503 && err.code === 'QUERY_FAILED'
      );
      assert.deepEqual(driveDb.stats.fullScans, []);
    } finally {
      googleDriveService.setTestDb(null);
    }
  });

  // 2. Unallocated faculty sees institution-wide announcements with ZERO teacher_allocations full scan
  await test('Unallocated faculty retrieves institution-wide announcements without scanning teacher_allocations', async () => {
    const spyDb = createSpyDb(baseSeed);
    announcementService.setTestDb(spyDb);
    try {
      const allocs = await announcementService.getTeacherActiveAllocations('fac_zero');
      assert.deepEqual(allocs, []);
      const res = await announcementService.getAnnouncementsForUser({ callerUid: 'fac_zero' });
      assert.deepEqual(res.announcements.map((a) => a.id), ['ann_inst']);
      assert.deepEqual(spyDb.stats.fullScans, []);
    } finally {
      announcementService.setTestDb(null);
    }
  });

  // 3. verifyTeacherAllocation batches canonical + alias + legacy docs in ONE getAll() call
  await test('announcementService.verifyTeacherAllocation uses single batched getAll() and resolves legacy aliases', async () => {
    const spyDb = createSpyDb(baseSeed);
    announcementService.setTestDb(spyDb);
    try {
      const ok = await announcementService.verifyTeacherAllocation('fac_alloc', 'Computer Science', '2nd Year', 'Sec A', 'UEMK');
      assert.equal(ok, true);
      assert.equal(spyDb.stats.getAllCalls.length, 1, 'Expected single batched getAll() call');
      assert.equal(spyDb.stats.singleDocGets, 0, 'Expected zero sequential doc.get() calls');
      assert.deepEqual(spyDb.stats.fullScans, []);

      // Missing allocation returns false cleanly without full scan
      const miss = await announcementService.verifyTeacherAllocation('fac_zero', 'Computer Science', '2nd Year', 'Sec A', 'UEMK');
      assert.equal(miss, false);
      assert.deepEqual(spyDb.stats.fullScans, []);

      // Legacy {uid}_{year}_{section} allocation doc authorized cleanly
      spyDb.store.set('teacher_allocations/fac_legacy_2nd Year_Sec C', {
        teacherUid: 'fac_legacy', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec C', authorized: true
      });
      const legOk = await announcementService.verifyTeacherAllocation('fac_legacy', 'Computer Science', '2nd Year', 'Sec C', 'UEMK');
      assert.equal(legOk, true);

      // Inactive, revoked, unauthorized, and wrong-institution allocations MUST be rejected by batched getAll()
      spyDb.store.set('teacher_allocations/fac_bad1_Computer Science_2nd Year_Sec A', {
        teacherUid: 'fac_bad1', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', authorized: false
      });
      spyDb.store.set('teacher_allocations/fac_bad2_Computer Science_2nd Year_Sec A', {
        teacherUid: 'fac_bad2', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', authorized: true, status: 'revoked'
      });
      spyDb.store.set('teacher_allocations/fac_bad3_Computer Science_2nd Year_Sec A', {
        teacherUid: 'fac_bad3', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', authorized: true, status: 'inactive'
      });
      spyDb.store.set('teacher_allocations/fac_bad4_Computer Science_2nd Year_Sec A', {
        teacherUid: 'fac_bad4', institution: 'OTHER_INST', department: 'Computer Science', year: '2nd Year', section: 'Sec A', authorized: true
      });
      for (const badUid of ['fac_bad1', 'fac_bad2', 'fac_bad3', 'fac_bad4']) {
        assert.equal(
          await announcementService.verifyTeacherAllocation(badUid, 'Computer Science', '2nd Year', 'Sec A', 'UEMK'),
          false,
          `${badUid} must NOT be authorized`
        );
      }

      // Missing announcement target doc returns 404 (not empty/crash)
      await assert.rejects(
        () => announcementService.getAnnouncementById({ announcementId: 'nonexistent_ann', callerUid: 'fac_alloc' }),
        (err) => err.statusCode === 404
      );
      assert.deepEqual(spyDb.stats.fullScans, []);
    } finally {
      announcementService.setTestDb(null);
    }
  });

  // 3b. HTTP route error propagation (403, 409, 503) + LOCAL_READ_ONLY_MODE
  await test('HTTP routes propagate 403/409/503 without leaking internals/PII and allow GETs under LOCAL_READ_ONLY_MODE', async () => {
    const httpServer = app.listen(0, '127.0.0.1');
    await new Promise((r) => httpServer.once('listening', r));
    const urlBase = `http://127.0.0.1:${httpServer.address().port}`;
    setCustomAuthService({
      verifyIdToken: async (tok) => {
        if (tok === 'tok_fac') return { uid: 'fac_alloc', email: 'fac@3b2b.example.edu' };
        if (tok === 'tok_stu') return { uid: 'stu_1', email: 'alice@3b2b.example.edu' };
        throw new Error('Invalid token');
      }
    });
    const getJson = async (p, tok) => {
      const res = await fetch(`${urlBase}${p}`, { headers: { Authorization: `Bearer ${tok}` } });
      return { status: res.status, body: await res.json() };
    };
    const prevNodeEnv = process.env.NODE_ENV;
    const prevTestMode = process.env.TEST_MODE;
    const prevRo = process.env.LOCAL_READ_ONLY_MODE;
    try {
      // 503 propagation with zero leaked DB details
      const failDrive = createSpyDb(baseSeed, { failWhereFor: new Set(['submissions', 'users']) });
      const failAnn = createSpyDb(baseSeed, { failWhereFor: new Set(['announcements']) });
      googleDriveService.setTestDb(failDrive);
      announcementService.setTestDb(failAnn);

      const s1 = await getJson('/api/submissions/my-submissions', 'tok_stu');
      assert.equal(s1.status, 503);
      assert.equal(s1.body.code, 'QUERY_FAILED');
      assert.equal(s1.body.error.includes('SIMULATED_QUERY_ERROR'), false);

      const s2 = await getJson('/api/assignments/asg_1/submissions', 'tok_fac');
      assert.equal(s2.status, 503);
      assert.equal(s2.body.code, 'QUERY_FAILED');
      assert.equal(s2.body.error.includes('SIMULATED_QUERY_ERROR'), false);

      const s3 = await getJson('/api/students/section?department=Computer%20Science&year=2nd%20Year&section=Sec%20A', 'tok_fac');
      assert.equal(s3.status, 503);
      assert.equal(s3.body.code, 'QUERY_FAILED');

      const s4 = await getJson('/api/announcements', 'tok_fac');
      assert.equal(s4.status, 503);
      assert.equal(s4.body.code, 'QUERY_FAILED');

      // 409 ROSTER_IDENTITY_CONFLICT propagation with counts & zero email
      const dupDrive = createSpyDb({
        ...baseSeed,
        'users/stu_1_dup': { uid: 'stu_1_dup', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', name: 'Alice Dup', email: 'ALICE@3B2B.EXAMPLE.EDU' }
      });
      googleDriveService.setTestDb(dupDrive);
      const cRes = await getJson('/api/students/section?department=Computer%20Science&year=2nd%20Year&section=Sec%20A', 'tok_fac');
      assert.equal(cRes.status, 409);
      assert.equal(cRes.body.code, 'ROSTER_IDENTITY_CONFLICT');
      assert.equal(cRes.body.conflictGroupCount, 1);
      assert.equal(cRes.body.affectedUidCount, 2);
      assert.equal(JSON.stringify(cRes.body).toLowerCase().includes('alice@3b2b'), false);

      // 403 propagation
      const fRes = await getJson('/api/students/section?department=Computer%20Science&year=2nd%20Year&section=Sec%20A', 'tok_stu');
      assert.equal(fRes.status, 403);

      // LOCAL_READ_ONLY_MODE allows authorized GETs and blocks POST
      const okDrive = createSpyDb(baseSeed);
      const okAnn = createSpyDb(baseSeed);
      googleDriveService.setTestDb(okDrive);
      announcementService.setTestDb(okAnn);
      process.env.NODE_ENV = 'development';
      process.env.TEST_MODE = 'false';
      process.env.LOCAL_READ_ONLY_MODE = 'true';
      assert.equal((await getJson('/api/students/section?department=Computer%20Science&year=2nd%20Year&section=Sec%20A', 'tok_fac')).status, 200);
      assert.equal((await getJson('/api/submissions/my-submissions', 'tok_stu')).status, 200);
      assert.equal((await getJson('/api/announcements', 'tok_fac')).status, 200);
      const roPost = await fetch(`${urlBase}/api/announcements`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_fac', 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Blocked', content: 'Blocked', scopeType: 'section', department: 'Computer Science', year: '2nd Year', section: 'Sec A' })
      });
      assert.equal(roPost.status, 403);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      process.env.TEST_MODE = prevTestMode;
      if (prevRo === undefined) delete process.env.LOCAL_READ_ONLY_MODE;
      else process.env.LOCAL_READ_ONLY_MODE = prevRo;
      setCustomAuthService(null);
      googleDriveService.setTestDb(null);
      announcementService.setTestDb(null);
      await new Promise((r) => httpServer.close(r));
    }
  });

  // 4. getAssignmentSubmissions batches & deduplicates student profile lookups, checks institution isolation, handles missing docs, bounds chunks to 100
  await test('getAssignmentSubmissions batches/deduplicates user lookups via getAll(), blocks cross-inst profile leakage, handles missing docs, preserves order', async () => {
    const spyDb = createSpyDb(baseSeed);
    googleDriveService.setTestDb(spyDb);
    try {
      const res = await googleDriveService.getAssignmentSubmissions('asg_1', 'fac_alloc');
      assert.equal(res.totalSubmissions, 4);
      assert.deepEqual(res.submissions.map((s) => s.id), ['asg_1_stu_1_v2', 'asg_1_stu_1', 'asg_1_stu_missing', 'asg_1_stu_cross']);
      assert.equal(res.submissions[0].studentName, 'Alice');
      assert.equal(res.submissions[0].studentRoll, 'R01');
      assert.equal(res.submissions[1].studentName, 'Alice');
      assert.equal(res.submissions[2].studentName, 'Student'); // missing user doc handled safely
      assert.equal(res.submissions[3].studentName, 'Student'); // cross-inst profile NOT enriched!
      assert.equal(res.submissions[3].studentEmail, '');
      // Batch 4: 1x assertStaffPreAuthorized getAll([authorized_staff, authorized_roles]) = 2 docs,
      // followed by 3 unique student UIDs (stu_1 deduplicated from 2 submissions, stu_deleted, stu_other_inst) in 1 getAll call
      assert.deepEqual(spyDb.stats.getAllCalls, [2, 3]);
      assert.deepEqual(spyDb.stats.fullScans, []);
    } finally {
      googleDriveService.setTestDb(null);
    }

    // Bounded chunking check: 125 unique missing-profile submissions -> 2 getAll batches [100, 25]
    const bigSeed = { ...baseSeed };
    for (let i = 1; i <= 125; i++) {
      bigSeed[`users/bs_${i}`] = { uid: `bs_${i}`, role: 'student', status: 'active', institution: 'UEMK', name: `Student ${i}`, roll: `B${i}` };
      bigSeed[`submissions/asg_1_bs_${i}`] = { id: `asg_1_bs_${i}`, assignmentId: 'asg_1', studentUid: `bs_${i}`, studentName: 'Student', studentRoll: '', submittedAt: `2026-12-01T00:${String(i % 60).padStart(2, '0')}:00.000Z` };
    }
    const bigSpy = createSpyDb(bigSeed);
    googleDriveService.setTestDb(bigSpy);
    try {
      const bigRes = await googleDriveService.getAssignmentSubmissions('asg_1', 'fac_alloc');
      assert.equal(bigRes.totalSubmissions, 129);
      // Batch 4: 1x assertStaffPreAuthorized getAll(2) + 128 deduplicated student UIDs in [100, 28]
      assert.deepEqual(bigSpy.stats.getAllCalls, [2, 100, 28]); // 2 staff WL + 125 + 3 unique UIDs
      assert.deepEqual(bigSpy.stats.fullScans, []);
    } finally {
      googleDriveService.setTestDb(null);
    }
  });

  // 5. getStudentsForSection enforces trusted institution, alias matching, cross-inst isolation, and 409 ROSTER_IDENTITY_CONFLICT
  await test('getStudentsForSection scopes query to institution, allows cross-inst duplicate email, fails closed on same-inst conflict', async () => {
    const spyDb = createSpyDb(baseSeed);
    googleDriveService.setTestDb(spyDb);
    try {
      const res = await googleDriveService.getStudentsForSection({
        department: 'Computer Science',
        year: '2nd Year',
        section: 'Sec A',
        requestingUserId: 'fac_alloc'
      });
      assert.deepEqual(res.students.map((s) => s.uid).sort(), ['stu_1', 'stu_2']);
      assert.deepEqual(spyDb.stats.fullScans, []);
      // Verify scoped query included role, status, AND institution predicates
      const userQuery = spyDb.stats.whereQueries.find((q) => q.coll === 'users');
      assert.equal(userQuery.filters.some((f) => f.field === 'institution' && f.val === 'UEMK'), true);
      assert.equal(userQuery.filters.some((f) => f.field === 'status' && f.val === 'active'), true);

      // Missing institution fails 403
      await assert.rejects(
        () => googleDriveService.getStudentsForSection({ department: 'Computer Science', year: '2nd Year', section: 'Sec A', requestingUserId: 'fac_no_inst' }),
        (err) => err.statusCode === 403 && err.code === 'MISSING_INSTITUTION'
      );

      // Same-inst duplicate active email -> 409 ROSTER_IDENTITY_CONFLICT (zero email leaked)
      spyDb.store.set('users/stu_1_dup', {
        uid: 'stu_1_dup', role: 'student', status: 'active', institution: 'UEMK',
        department: 'Computer Science', year: '2nd Year', section: 'Sec A',
        name: 'Alice Dup', roll: 'R01B', email: '  ALICE@3B2B.EXAMPLE.EDU '
      });
      await assert.rejects(
        () => googleDriveService.getStudentsForSection({ department: 'Computer Science', year: '2nd Year', section: 'Sec A', requestingUserId: 'fac_alloc' }),
        (err) => err.statusCode === 409 && err.code === 'ROSTER_IDENTITY_CONFLICT' && !err.message.toLowerCase().includes('alice@3b2b')
      );
    } finally {
      googleDriveService.setTestDb(null);
    }
  });

  // 6. Unauthorized assignment submissions & empty results
  await test('Empty query results handled cleanly; unauthorized access denied', async () => {
    const spyDb = createSpyDb(baseSeed);
    googleDriveService.setTestDb(spyDb);
    try {
      const emptySubs = await googleDriveService.getStudentSubmissions('stu_2');
      assert.deepEqual(emptySubs, []);
      await assert.rejects(
        () => googleDriveService.getAssignmentSubmissions('asg_1', 'stu_1'),
        (err) => err.statusCode === 403
      );
      await assert.rejects(
        () => googleDriveService.getAssignmentSubmissions('asg_1', 'fac_other'),
        (err) => err.statusCode === 403
      );
      assert.deepEqual(spyDb.stats.fullScans, []);
    } finally {
      googleDriveService.setTestDb(null);
    }
  });

  // 7. Local Emulator Benchmarks (100 & 1,000 synthetic records)
  await test('Emulator benchmark: getAssignmentSubmissions (100 & 1,000 docs) and getStudentsForSection (100 & 1,000 docs)', async () => {
    await clearIsolatedTestEmulators({ projectId: TEST_EMU.projectId, clearAuth: false, clearFirestore: true });

    const seedBatch = async (count) => {
      await adminDb.collection('authorized_staff').doc('bench.fac@3b2b.example.edu').set({
        role: 'faculty', authorized: true
      });
      await adminDb.collection('users').doc('bench_fac').set({
        uid: 'bench_fac', email: 'bench.fac@3b2b.example.edu', role: 'faculty', status: 'active', institution: 'UEMK', department: 'Computer Science', name: 'Bench Fac'
      });
      await adminDb.collection('teacher_allocations').doc('bench_fac_Computer Science_2nd Year_Sec A').set({
        teacherUid: 'bench_fac', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', authorized: true
      });
      await adminDb.collection('assignments').doc('bench_asg').set({
        id: 'bench_asg', title: 'Bench HW', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', teacherUid: 'bench_fac'
      });
      const CHUNK = 400;
      for (let i = 1; i <= count; i += CHUNK) {
        const b = adminDb.batch();
        for (let j = i; j < Math.min(i + CHUNK, count + 1); j++) {
          const uid = `bench_stu_${String(j).padStart(4, '0')}`;
          b.set(adminDb.collection('users').doc(uid), {
            uid, role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science',
            year: '2nd Year', section: 'Sec A', name: `Student ${j}`, roll: `B${j}`, email: `${uid}@bench.example.edu`
          });
          b.set(adminDb.collection('submissions').doc(`bench_asg_${uid}`), {
            id: `bench_asg_${uid}`, assignmentId: 'bench_asg', studentUid: uid, studentName: 'Student', studentRoll: '', submittedAt: '2026-12-20T10:00:00.000Z'
          });
        }
        await b.commit();
      }
      // Add cross-institution students that must NOT be read by UEMK queries
      await adminDb.collection('users').doc('bench_other_inst').set({
        uid: 'bench_other_inst', role: 'student', status: 'active', institution: 'OTHER_INST', department: 'Computer Science',
        year: '2nd Year', section: 'Sec A', name: 'Other', roll: 'O1', email: 'other@bench.example.edu'
      });
    };

    for (const size of [100, 1000]) {
      await clearIsolatedTestEmulators({ projectId: TEST_EMU.projectId, clearAuth: false, clearFirestore: true });
      await seedBatch(size);

      googleDriveService.setTestDb(adminDb);
      try {
        const t0 = Date.now();
        const subs = await googleDriveService.getAssignmentSubmissions('bench_asg', 'bench_fac');
        const subsMs = Date.now() - t0;
        assert.equal(subs.totalSubmissions, size);
        assert.equal(subs.submissions[0].studentRoll.startsWith('B'), true);

        const t1 = Date.now();
        const roster = await googleDriveService.getStudentsForSection({
          department: 'Computer Science', year: '2nd Year', section: 'Sec A', requestingUserId: 'bench_fac'
        });
        const rosterMs = Date.now() - t1;
        assert.equal(roster.totalStudents, size);

        console.log(`        (emulator size=${size}: getAssignmentSubmissions=${subsMs}ms, getStudentsForSection=${rosterMs}ms, getAll batches=${Math.ceil(size / 100)} vs ${size} sequential)`);
      } finally {
        googleDriveService.setTestDb(null);
      }
    }
  });
} finally {
  // clean
}

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
