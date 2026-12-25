/**
 * Phase 3B-1A Final Verification — Atomic Backend Bulk Attendance Regression Suite
 *
 * Tests POST /api/attendance/bulk against REAL local Auth + Firestore Emulators
 * with authenticated HTTP requests and persisted database verification.
 *
 * Run:
 *   node_modules\.bin\firebase emulators:exec --only auth,firestore --project demo-sangam-local "node tests/attendance_bulk_backend.test.mjs"
 */

process.env.NODE_ENV = 'test';
process.env.SANGAM_DEMO_MODE = 'true';
process.env.FIREBASE_PROJECT_ID = 'demo-sangam-local';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';

const { getAdminAuth, getAdminFirestore } = await import('../server/config/firebaseAdmin.js');
const { app } = await import('../server.js');
const {
  savePeriodAttendance,
  savePeriodAttendanceWithResult,
  fetchAttendanceSessionMeta,
  saveSingleStudentAttendance,
  generateSessionId
} = await import('../src/services/attendanceService.js');

const auth = getAdminAuth();
const adminDb = getAdminFirestore();

const server = app.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const BASE_URL = `http://127.0.0.1:${server.address().port}`;

const rules = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
const testEnv = await initializeTestEnvironment({
  projectId: 'demo-sangam-local',
  firestore: { host: '127.0.0.1', port: 8080, rules }
});

const INST = 'DEMO_INST';
const OTHER_INST = 'OTHER_INST';
const DEPT = 'Computer Science';
const YEAR = '2nd Year';
const SEC = 'Sec A';
const SEC_C = 'Sec C';
const PASS = 'DemoBulk#2026!';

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

async function ensureUser({ uid, email, role, status = 'active', institution = INST, department = DEPT, whitelist = false, whitelistAuthorized = true }) {
  try {
    await auth.deleteUser(uid);
  } catch { /* ignore */ }
  await auth.createUser({ uid, email, password: PASS, displayName: uid, emailVerified: true });
  await adminDb.collection('users').doc(uid).set({
    uid, email, name: `User ${uid}`, role, status, institution, department,
    createdAt: '2026-01-01T00:00:00.000Z'
  });
  if (whitelist) {
    await adminDb.collection('authorized_staff').doc(email.toLowerCase()).set({
      role, authorized: whitelistAuthorized
    });
  }
}

async function getIdToken(email) {
  const res = await fetch(
    'http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-api-key',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: PASS, returnSecureToken: true })
    }
  );
  const b = await res.json();
  assert.equal(res.ok, true, `Login failed for ${email}: ${JSON.stringify(b)}`);
  return b.idToken;
}

async function postBulk(token, payload) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}/api/attendance/bulk`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  const body = await res.json();
  return { status: res.status, body };
}

async function postRawBulk(token, rawBody) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}/api/attendance/bulk`, {
    method: 'POST',
    headers,
    body: rawBody
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

async function seedStudents(count, { inst = INST, dept = DEPT, year = YEAR, sec = SEC, prefix = 'bulk-stu' } = {}) {
  const BATCH = 400;
  for (let i = 1; i <= count; i += BATCH) {
    const b = adminDb.batch();
    for (let j = i; j < Math.min(i + BATCH, count + 1); j++) {
      const uid = `${prefix}-${String(j).padStart(4, '0')}`;
      b.set(adminDb.collection('users').doc(uid), {
        uid, email: `${uid}@bulk.example.edu`, name: `Student ${j}`,
        role: 'student', status: 'active', institution: inst, department: dept, year, section: sec,
        createdAt: '2026-01-01T00:00:00.000Z'
      });
    }
    await b.commit();
  }
}

function makeStatuses(count, prefix = 'bulk-stu', everyNthAbsent = 3) {
  const map = {};
  for (let i = 1; i <= count; i++) {
    const uid = `${prefix}-${String(i).padStart(4, '0')}`;
    map[uid] = {
      status: i % everyNthAbsent === 0 ? 'Absent' : 'Present',
      name: `Student ${i}`,
      roll: `R${String(i).padStart(4, '0')}`
    };
  }
  return map;
}

const FAC1 = { uid: 'bulk-fac-1', email: 'fac1@bulk.example.edu' };
const FAC2 = { uid: 'bulk-fac-2', email: 'fac2@bulk.example.edu' };
const FAC_NOWL = { uid: 'bulk-fac-nowl', email: 'nowl@bulk.example.edu' };
const FAC_INACTIVE = { uid: 'bulk-fac-inact', email: 'inact@bulk.example.edu' };
const FAC_OTHER = { uid: 'bulk-fac-other', email: 'other@bulk.example.edu' };
const STU_CALLER = { uid: 'bulk-stu-caller', email: 'stucaller@bulk.example.edu' };

const S1 = 'bulk-stu-0001';
const S2 = 'bulk-stu-0002';
const S3 = 'bulk-stu-0003';
const S4 = 'bulk-stu-0004';

let tokens = {};

try {
  // Wipe demo-sangam-local completely inside emulator before seeding
  await fetch('http://127.0.0.1:9099/emulator/v1/projects/demo-sangam-local/accounts', { method: 'DELETE' });
  await fetch('http://127.0.0.1:8080/emulator/v1/projects/demo-sangam-local/databases/(default)/documents', { method: 'DELETE' });

  await ensureUser({ ...FAC1, role: 'faculty', whitelist: true });
  await ensureUser({ ...FAC2, role: 'faculty', whitelist: true });
  await ensureUser({ ...FAC_NOWL, role: 'faculty', whitelist: false });
  await ensureUser({ ...FAC_INACTIVE, role: 'faculty', status: 'pending_approval', whitelist: true });
  await ensureUser({ ...FAC_OTHER, role: 'faculty', institution: OTHER_INST, whitelist: true });
  await ensureUser({ ...STU_CALLER, role: 'student', whitelist: false });

  await adminDb.collection('teacher_allocations').doc(`${FAC1.uid}_${DEPT}_${YEAR}_${SEC}`).set({
    teacherUid: FAC1.uid, institution: INST, department: DEPT, year: YEAR, section: SEC,
    authorized: true, createdAt: '2026-01-01T00:00:00.000Z'
  });
  await adminDb.collection('teacher_allocations').doc(`${FAC1.uid}_${DEPT}_${YEAR}_${SEC_C}`).set({
    teacherUid: FAC1.uid, institution: INST, department: DEPT, year: YEAR, section: SEC_C,
    authorized: true, createdAt: '2026-01-01T00:00:00.000Z'
  });
  await adminDb.collection('teacher_allocations').doc(`${FAC_OTHER.uid}_${DEPT}_${YEAR}_${SEC}`).set({
    teacherUid: FAC_OTHER.uid, institution: OTHER_INST, department: DEPT, year: YEAR, section: SEC,
    authorized: true, createdAt: '2026-01-01T00:00:00.000Z'
  });

  // Subjects for subject-authorization matrix
  await adminDb.collection('subjects').doc('sub_other_fac').set({
    id: 'sub_other_fac', name: 'Restricted Subject', code: 'CS999',
    institution: INST, department: DEPT, year: YEAR
  });
  await adminDb.collection('teacher_subject_assignments').doc('tsa_other_fac').set({
    id: 'tsa_other_fac', teacherUid: FAC2.uid, subjectId: 'sub_other_fac',
    institution: INST, department: DEPT, year: YEAR, status: 'active'
  });
  await adminDb.collection('subjects').doc('sub_fac1').set({
    id: 'sub_fac1', name: 'Algorithms', code: 'CS201',
    institution: INST, department: DEPT, year: YEAR
  });
  await adminDb.collection('teacher_subject_assignments').doc('tsa_fac1').set({
    id: 'tsa_fac1', teacherUid: FAC1.uid, subjectId: 'sub_fac1',
    institution: INST, department: DEPT, year: YEAR, status: 'active'
  });
  await adminDb.collection('subjects').doc('sub_wrong_dept').set({
    id: 'sub_wrong_dept', name: 'Thermodynamics', code: 'ME101',
    institution: INST, department: 'Mechanical Engineering', year: YEAR
  });

  // Seed 1,001 students in CS 2nd Yr Sec A (for 1..500, 1000, and 1001 rejection tests)
  await seedStudents(1001);
  // Seed 60 students in isolated Sec C (for complete roster validation tests)
  await seedStudents(60, { sec: SEC_C, prefix: 'secc-stu' });

  await adminDb.collection('users').doc('stu-sec-b').set({
    uid: 'stu-sec-b', email: 'secb@bulk.example.edu', name: 'Sec B Student',
    role: 'student', status: 'active', institution: INST, department: DEPT, year: YEAR, section: 'Sec B',
    createdAt: '2026-01-01T00:00:00.000Z'
  });
  await adminDb.collection('users').doc('stu-other-inst').set({
    uid: 'stu-other-inst', email: 'otherinst@bulk.example.edu', name: 'Other Inst Student',
    role: 'student', status: 'active', institution: OTHER_INST, department: DEPT, year: YEAR, section: SEC,
    createdAt: '2026-01-01T00:00:00.000Z'
  });

  tokens.fac1 = await getIdToken(FAC1.email);
  tokens.fac2 = await getIdToken(FAC2.email);
  tokens.nowl = await getIdToken(FAC_NOWL.email);
  tokens.inactive = await getIdToken(FAC_INACTIVE.email);
  tokens.other = await getIdToken(FAC_OTHER.email);
  tokens.student = await getIdToken(STU_CALLER.email);

  const infoFor = (date, period = 1, extra = {}) => ({
    institution: INST, department: DEPT, year: YEAR, section: SEC, date, period, ...extra
  });

  console.log('\n=== Phase 3B-1A Final — Backend Bulk Attendance & Concurrency Tests ===\n');

  // 1. Class-size tests: 1, 7, 8, 30, 60, 100, 200, 250, 500, 1000
  const sizes = [1, 7, 8, 30, 60, 100, 200, 250, 500, 1000];
  for (let idx = 0; idx < sizes.length; idx++) {
    const size = sizes[idx];
    const date = `2026-11-${String(idx + 1).padStart(2, '0')}`;
    await test(`Size ${size}: atomic bulk save persists exact records & session totals`, async () => {
      const statuses = makeStatuses(size);
      const expectedAbsent = Math.floor(size / 3);
      const expectedPresent = size - expectedAbsent;

      const t0 = Date.now();
      const { status, body } = await postBulk(tokens.fac1, {
        sessionInfo: infoFor(date, 1),
        studentStatuses: statuses,
        expectedExists: false,
        expectedUpdatedAt: null,
        rosterMode: 'partial'
      });
      const elapsed = Date.now() - t0;
      assert.equal(status, 200, `size ${size} failed: ${JSON.stringify(body)}`);
      assert.equal(body.summary.presentCount, expectedPresent);
      assert.equal(body.summary.absentCount, expectedAbsent);
      assert.equal(body.summary.totalStudents, size);

      const sSnap = await adminDb.collection('attendance_sessions').doc(body.sessionId).get();
      assert.equal(sSnap.exists, true);
      assert.equal(sSnap.data().presentCount, expectedPresent);
      assert.equal(sSnap.data().absentCount, expectedAbsent);
      assert.equal(sSnap.data().totalStudents, size);
      assert.strictEqual(sSnap.data().period, 1);
      assert.equal(sSnap.data().markedAt, body.summary.markedAt);

      const rSnap = await adminDb.collection('attendance_records').where('sessionId', '==', body.sessionId).get();
      assert.equal(rSnap.size, size);
      console.log(`        (size=${size} committed & verified in ${elapsed}ms)`);
    });
  }

  // 2. Limit & payload-size rejection tests
  await test('Size 1001 rejected with 413 ROSTER_TOO_LARGE and zero DB writes (no silent truncation)', async () => {
    const info = infoFor('2026-11-20', 1);
    const sid = generateSessionId(info);
    const { status, body } = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: makeStatuses(1001),
      expectedExists: false,
      expectedUpdatedAt: null
    });
    assert.equal(status, 413, `Expected 413, got ${status}: ${JSON.stringify(body)}`);
    assert.equal(body.code, 'ROSTER_TOO_LARGE');
    assert.equal((await adminDb.collection('attendance_sessions').doc(sid).get()).exists, false);
    assert.equal((await adminDb.collection('attendance_records').where('sessionId', '==', sid).get()).size, 0);
  });

  await test('Oversized HTTP JSON payload (>1 MB) rejected with 413', async () => {
    const hugePadding = 'A'.repeat(1_200_000);
    const raw = JSON.stringify({
      sessionInfo: infoFor('2026-11-21', 1),
      studentStatuses: { [S1]: { status: 'Present', name: hugePadding } }
    });
    const { status, body } = await postRawBulk(tokens.fac1, raw);
    assert.equal(status, 413, `Expected 413 for >1MB body, got ${status}: ${JSON.stringify(body)}`);
  });

  // 3. Auth & authorization tests
  await test('Missing, invalid, and revoked tokens rejected with 401', async () => {
    const rMissing = await postBulk(null, { sessionInfo: infoFor('2026-12-01', 1), studentStatuses: makeStatuses(1) });
    assert.equal(rMissing.status, 401);

    const rInvalid = await postBulk('not-a-valid-jwt', { sessionInfo: infoFor('2026-12-01', 1), studentStatuses: makeStatuses(1) });
    assert.equal(rInvalid.status, 401);

    const rev = { uid: 'bulk-fac-rev', email: 'rev@bulk.example.edu' };
    await ensureUser({ ...rev, role: 'faculty', whitelist: true });
    await adminDb.collection('teacher_allocations').doc(`${rev.uid}_${DEPT}_${YEAR}_${SEC}`).set({
      teacherUid: rev.uid, institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true
    });
    const revTok = await getIdToken(rev.email);
    await new Promise((r) => setTimeout(r, 1200));
    await auth.revokeRefreshTokens(rev.uid);
    const rRev = await postBulk(revTok, { sessionInfo: infoFor('2026-12-01', 1), studentStatuses: makeStatuses(1) });
    assert.equal(rRev.status, 401, `Expected 401 for revoked token, got ${rRev.status}: ${JSON.stringify(rRev.body)}`);
  });

  await test('Student, unallocated, non-whitelisted, inactive, cross-inst, forged identity, and unauthorized subjects rejected (403)', async () => {
    const base = { sessionInfo: infoFor('2026-12-02', 1), studentStatuses: makeStatuses(2) };
    assert.equal((await postBulk(tokens.student, base)).status, 403);
    assert.equal((await postBulk(tokens.fac2, base)).status, 403);
    assert.equal((await postBulk(tokens.nowl, base)).status, 403);
    assert.equal((await postBulk(tokens.inactive, base)).status, 403);
    assert.equal((await postBulk(tokens.other, base)).status, 403);
    assert.equal((await postBulk(tokens.fac1, { ...base, sessionInfo: infoFor('2026-12-02', 1, { institution: OTHER_INST }) })).status, 403);
    assert.equal((await postBulk(tokens.fac1, { ...base, teacherUid: FAC2.uid })).status, 403);

    const rOtherSub = await postBulk(tokens.fac1, { ...base, sessionInfo: infoFor('2026-12-02', 1, { subject: 'Restricted Subject' }) });
    assert.equal(rOtherSub.status, 403);
    assert.equal(rOtherSub.body.code, 'UNAUTHORIZED_SUBJECT');

    const rWrongDeptSub = await postBulk(tokens.fac1, { ...base, sessionInfo: infoFor('2026-12-02', 1, { subject: 'Thermodynamics' }) });
    assert.equal(rWrongDeptSub.status, 403);
    assert.equal(rWrongDeptSub.body.code, 'UNAUTHORIZED_SUBJECT');

    // Assigned subject succeeds
    const rAssigned = await postBulk(tokens.fac1, {
      sessionInfo: infoFor('2026-12-02', 2, { subject: 'Algorithms' }),
      studentStatuses: makeStatuses(2),
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(rAssigned.status, 200);

    // Free-text legacy subject not in subjects collection succeeds when teacher holds valid class allocation
    const rLegacySub = await postBulk(tokens.fac1, {
      sessionInfo: infoFor('2026-12-02', 3, { subject: 'Special Seminar (Legacy)' }),
      studentStatuses: makeStatuses(2),
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(rLegacySub.status, 200);
  });

  await test('Mid-save allocation revocation blocks save with 403 UNAUTHORIZED_ALLOCATION and zero writes', async () => {
    const revFac = { uid: 'bulk-fac-realloc', email: 'realloc@bulk.example.edu' };
    await ensureUser({ ...revFac, role: 'faculty', whitelist: true });
    const allocRef = adminDb.collection('teacher_allocations').doc(`${revFac.uid}_${DEPT}_${YEAR}_${SEC}`);
    await allocRef.set({
      teacherUid: revFac.uid, institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true
    });
    const tok = await getIdToken(revFac.email);
    await allocRef.update({ authorized: false });

    const info = infoFor('2026-12-02', 6);
    const sid = generateSessionId(info);
    const res = await postBulk(tok, {
      sessionInfo: info,
      studentStatuses: makeStatuses(2),
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'UNAUTHORIZED_ALLOCATION');
    assert.equal((await adminDb.collection('attendance_sessions').doc(sid).get()).exists, false);
  });

  await test('Forged aggregate counts ignored; server derives exact totals', async () => {
    const { status, body } = await postBulk(tokens.fac1, {
      sessionInfo: infoFor('2026-12-03', 1),
      studentStatuses: { [S1]: 'Present', [S2]: 'Absent' },
      presentCount: 999,
      absentCount: 0,
      totalStudents: 999,
      expectedExists: false,
      expectedUpdatedAt: null
    });
    assert.equal(status, 200);
    assert.equal(body.summary.presentCount, 1);
    assert.equal(body.summary.absentCount, 1);
    assert.equal(body.summary.totalStudents, 2);
  });

  await test('Student outside roster (incl. 500-student batch with 1 bad student) aborts whole tx with zero partial writes', async () => {
    const infoA = infoFor('2026-12-04', 1);
    const sidA = generateSessionId(infoA);
    const bad500 = { ...makeStatuses(499), 'stu-sec-b': 'Present' };
    const badSec = await postBulk(tokens.fac1, {
      sessionInfo: infoA,
      studentStatuses: bad500,
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(badSec.status, 403);
    assert.equal(badSec.body.code, 'STUDENT_OUT_OF_SCOPE');
    assert.equal((await adminDb.collection('attendance_records').where('sessionId', '==', sidA).get()).size, 0);
    assert.equal((await adminDb.collection('attendance_sessions').doc(sidA).get()).exists, false);

    const badInst = await postBulk(tokens.fac1, {
      sessionInfo: infoA,
      studentStatuses: { ...makeStatuses(10), 'stu-other-inst': 'Present' },
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(badInst.status, 403);
    assert.equal((await adminDb.collection('attendance_records').where('sessionId', '==', sidA).get()).size, 0);
  });

  await test('Input validation: duplicate IDs, invalid status, periods, dates, rosterMode, expectedUpdatedAt, empty roster (400)', async () => {
    assert.equal((await postBulk(tokens.fac1, {
      sessionInfo: infoFor('2026-12-05', 1),
      records: [{ studentUid: S1, status: 'Present' }, { studentUid: S1, status: 'Absent' }]
    })).status, 400);

    assert.equal((await postBulk(tokens.fac1, {
      sessionInfo: infoFor('2026-12-05', 1),
      studentStatuses: { [S1]: 'Present', [` ${S1} `]: 'Absent' }
    })).status, 400);

    assert.equal((await postBulk(tokens.fac1, {
      sessionInfo: infoFor('2026-12-05', 1),
      studentStatuses: { [S1]: 'Late' }
    })).status, 400);

    for (const badPeriod of [5, '5', 0, 10, 1.5, 'bad', true]) {
      assert.equal((await postBulk(tokens.fac1, {
        sessionInfo: infoFor('2026-12-05', badPeriod),
        studentStatuses: { [S1]: 'Present' }
      })).status, 400, `Expected 400 for period=${badPeriod}`);
    }

    for (const badDate of ['2026-02-30', '2026-13-01', 'invalid', '2026/12/05']) {
      assert.equal((await postBulk(tokens.fac1, {
        sessionInfo: infoFor(badDate, 1),
        studentStatuses: { [S1]: 'Present' }
      })).status, 400, `Expected 400 for date=${badDate}`);
    }

    assert.equal((await postBulk(tokens.fac1, {
      sessionInfo: infoFor('2026-12-05', 1),
      studentStatuses: { [S1]: 'Present' },
      rosterMode: 'invalid'
    })).status, 400);

    assert.equal((await postBulk(tokens.fac1, {
      sessionInfo: infoFor('2026-12-05', 1),
      studentStatuses: { [S1]: 'Present' },
      expectedUpdatedAt: 'not-a-timestamp'
    })).status, 400);

    assert.equal((await postBulk(tokens.fac1, {
      sessionInfo: infoFor('2026-12-05', 1),
      studentStatuses: {}
    })).status, 400);
  });

  // 4. Strict Optimistic Concurrency & Conflict Protection tests
  await test('Existing session edit requires concurrency token; omitting it returns 409 MISSING_CONCURRENCY_TOKEN', async () => {
    const info = infoFor('2026-12-06', '4');
    const r1 = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: {
        [S1]: { status: 'Present', name: 'Student 1', roll: 'R0001' },
        [S2]: { status: 'Absent', name: 'Student 2', roll: 'R0002' }
      },
      expectedExists: false,
      expectedUpdatedAt: null
    });
    assert.equal(r1.status, 200);
    assert.strictEqual(r1.body.summary.period, 4);

    const rNoToken = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S1]: 'Absent' }
    });
    assert.equal(rNoToken.status, 409);
    assert.equal(rNoToken.body.code, 'MISSING_CONCURRENCY_TOKEN');

    // Original record untouched
    const recCheck = await adminDb.collection('attendance_records').doc(`${r1.body.sessionId}_${S1}`).get();
    assert.equal(recCheck.data().status, 'Present');

    // Edit WITH exact markedAt succeeds and preserves existing studentName/studentRoll
    const r3 = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S1]: { status: 'Absent' } },
      expectedExists: true,
      expectedUpdatedAt: r1.body.summary.markedAt
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.body.summary.presentCount, 0);
    assert.equal(r3.body.summary.absentCount, 2);
    assert.equal(r3.body.summary.totalStudents, 2);
    assert.notEqual(r3.body.summary.markedAt, r1.body.summary.markedAt);
    const rec1 = await adminDb.collection('attendance_records').doc(`${r1.body.sessionId}_${S1}`).get();
    assert.equal(rec1.data().studentName, 'Student 1');
    assert.equal(rec1.data().studentRoll, 'R0001');
  });

  await test('Simultaneous first-time creation: exactly one 200 and one 409 ATTENDANCE_CONFLICT', async () => {
    const info = infoFor('2026-12-07', 1);
    const [a, b] = await Promise.all([
      postBulk(tokens.fac1, {
        sessionInfo: info,
        studentStatuses: { [S1]: 'Present', [S2]: 'Present' },
        expectedExists: false, expectedUpdatedAt: null
      }),
      postBulk(tokens.fac1, {
        sessionInfo: info,
        studentStatuses: { [S1]: 'Absent', [S2]: 'Absent' },
        expectedExists: false, expectedUpdatedAt: null
      })
    ]);
    const codes = [a.status, b.status].sort();
    assert.deepEqual(codes, [200, 409], `Expected [200, 409], got ${JSON.stringify(codes)}`);
    const loser = a.status === 409 ? a : b;
    const winner = a.status === 200 ? a : b;
    assert.equal(loser.body.code, 'ATTENDANCE_CONFLICT');
    const sSnap = await adminDb.collection('attendance_sessions').doc(winner.body.sessionId).get();
    assert.equal(sSnap.data().presentCount, winner.body.summary.presentCount);
    assert.equal(sSnap.data().absentCount, winner.body.summary.absentCount);
  });

  await test('Duplicate network replay & bulk-vs-bulk race: exactly one 200 and one 409, zero lost updates', async () => {
    const info = infoFor('2026-12-07', 2);
    const init = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S1]: 'Present', [S2]: 'Present', [S3]: 'Absent' },
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(init.status, 200);
    const loadedAt = init.body.summary.markedAt;

    // Simulate two independent tabs submitting conflicting updates against same loadedAt
    const [t1, t2] = await Promise.all([
      postBulk(tokens.fac1, {
        sessionInfo: info,
        studentStatuses: { [S1]: 'Absent' },
        expectedExists: true, expectedUpdatedAt: loadedAt
      }),
      postBulk(tokens.fac1, {
        sessionInfo: info,
        studentStatuses: { [S2]: 'Absent' },
        expectedExists: true, expectedUpdatedAt: loadedAt
      })
    ]);
    assert.deepEqual([t1.status, t2.status].sort(), [200, 409]);
    const winner = t1.status === 200 ? t1 : t2;
    assert.equal(winner.body.summary.presentCount, 1);
    assert.equal(winner.body.summary.absentCount, 2);

    // Duplicate replay of winner's exact request also gets 409 (idempotent rejection, zero double-count)
    const replay = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S1]: 'Absent' },
      expectedExists: true, expectedUpdatedAt: loadedAt
    });
    assert.equal(replay.status, 409);
    assert.equal(replay.body.code, 'ATTENDANCE_CONFLICT');
    const sSnap = await adminDb.collection('attendance_sessions').doc(init.body.sessionId).get();
    assert.equal(sSnap.data().presentCount, 1);
    assert.equal(sSnap.data().absentCount, 2);
    assert.equal(sSnap.data().totalStudents, 3);
  });

  await test('Individual saveSingleStudentAttendance advances markedAt and blocks stale bulk save (409)', async () => {
    const info = infoFor('2026-12-08', 1);
    const init = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S1]: 'Present', [S2]: 'Present', [S3]: 'Present', [S4]: 'Absent' },
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(init.status, 200);
    const versionBeforeIndividual = init.body.summary.markedAt;

    // Immediately edit one student via direct client Firestore transaction (same millisecond safe!)
    const fac1ClientDb = testEnv.authenticatedContext(FAC1.uid, { email: FAC1.email }).firestore();
    await saveSingleStudentAttendance(
      { sessionInfo: info, studentUid: S1, status: 'Absent', teacherUid: FAC1.uid },
      fac1ClientDb
    );

    const afterSingleSnap = await adminDb.collection('attendance_sessions').doc(init.body.sessionId).get();
    assert.notEqual(afterSingleSnap.data().markedAt, versionBeforeIndividual, 'Individual tx must advance markedAt');
    assert.equal(afterSingleSnap.data().presentCount, 2);
    assert.equal(afterSingleSnap.data().absentCount, 2);

    // Stale bulk save carrying versionBeforeIndividual MUST fail 409 and preserve S1=Absent!
    const staleBulk = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S1]: 'Present', [S2]: 'Present', [S3]: 'Present', [S4]: 'Absent' },
      expectedExists: true, expectedUpdatedAt: versionBeforeIndividual
    });
    assert.equal(staleBulk.status, 409);
    assert.equal(staleBulk.body.code, 'ATTENDANCE_CONFLICT');
    const s1Rec = await adminDb.collection('attendance_records').doc(`${init.body.sessionId}_${S1}`).get();
    assert.equal(s1Rec.data().status, 'Absent', 'Newer individual edit must NOT be overwritten');

    // Retry with fresh metadata succeeds cleanly
    const freshMeta = await fetchAttendanceSessionMeta(init.body.sessionId, fac1ClientDb);
    assert.equal(freshMeta.exists, true);
    assert.equal(freshMeta.markedAt, afterSingleSnap.data().markedAt);
    const retryOk = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S4]: 'Present' },
      expectedExists: freshMeta.exists,
      expectedUpdatedAt: freshMeta.markedAt
    });
    assert.equal(retryOk.status, 200);
    assert.equal(retryOk.body.summary.presentCount, 3);
    assert.equal(retryOk.body.summary.absentCount, 1);
  });

  await test('Timeout followed by retry safely reconciles without duplicates', async () => {
    const info = infoFor('2026-12-08', 2);
    // Simulate client dispatching save that commits on server, then client retrying original request
    const committed = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S1]: 'Present', [S2]: 'Absent' },
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(committed.status, 200);

    // Blind retry with original expectedExists:false returns 409 instead of duplicating or clobbering
    const blindRetry = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S1]: 'Present', [S2]: 'Absent' },
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(blindRetry.status, 409);
    assert.equal((await adminDb.collection('attendance_records').where('sessionId', '==', committed.body.sessionId).get()).size, 2);
  });

  // 5. Complete Roster Validation tests (isolated Sec C with 60 active students)
  await test('rosterMode=complete: rejects 40/60, accepts 60/60, rejects after new student joins, rejects deactivated/moved student', async () => {
    const cInfo = (date, period) => ({ institution: INST, department: DEPT, year: YEAR, section: SEC_C, date, period });

    // 40 of 60 active -> 409 ROSTER_OUTDATED, 0 writes
    const incomplete = await postBulk(tokens.fac1, {
      sessionInfo: cInfo('2026-12-13', 1),
      studentStatuses: makeStatuses(40, 'secc-stu'),
      expectedExists: false, expectedUpdatedAt: null,
      rosterMode: 'complete'
    });
    assert.equal(incomplete.status, 409);
    assert.equal(incomplete.body.code, 'ROSTER_OUTDATED');
    assert.equal(incomplete.body.missingActiveCount, 20);
    assert.equal(incomplete.body.activeClassCount, 60);
    assert.equal((await adminDb.collection('attendance_sessions').doc(generateSessionId(cInfo('2026-12-13', 1))).get()).exists, false);

    // All 60 -> 200
    const completeOk = await postBulk(tokens.fac1, {
      sessionInfo: cInfo('2026-12-13', 1),
      studentStatuses: makeStatuses(60, 'secc-stu'),
      expectedExists: false, expectedUpdatedAt: null,
      rosterMode: 'complete'
    });
    assert.equal(completeOk.status, 200);
    assert.equal(completeOk.body.summary.totalStudents, 60);
    assert.equal(completeOk.body.summary.activeClassCount, 60);
    assert.equal(completeOk.body.summary.missingActiveCount, 0);

    // New student joins Sec C (61st active student) -> submitting 60 fails 409 ROSTER_OUTDATED
    await adminDb.collection('users').doc('secc-stu-0061').set({
      uid: 'secc-stu-0061', email: 'secc-0061@bulk.example.edu', name: 'Student 61',
      role: 'student', status: 'active', institution: INST, department: DEPT, year: YEAR, section: SEC_C,
      createdAt: '2026-12-13T08:00:00.000Z'
    });
    const staleAfterJoin = await postBulk(tokens.fac1, {
      sessionInfo: cInfo('2026-12-13', 2),
      studentStatuses: makeStatuses(60, 'secc-stu'),
      expectedExists: false, expectedUpdatedAt: null,
      rosterMode: 'complete'
    });
    assert.equal(staleAfterJoin.status, 409);
    assert.equal(staleAfterJoin.body.code, 'ROSTER_OUTDATED');
    assert.equal(staleAfterJoin.body.missingActiveCount, 1);
    assert.equal(staleAfterJoin.body.activeClassCount, 61);

    // Student #60 deactivated -> submitting #60 fails 403 STUDENT_OUT_OF_SCOPE
    await adminDb.collection('users').doc('secc-stu-0060').update({ status: 'inactive' });
    const afterDeact = await postBulk(tokens.fac1, {
      sessionInfo: cInfo('2026-12-13', 2),
      studentStatuses: makeStatuses(61, 'secc-stu'),
      expectedExists: false, expectedUpdatedAt: null,
      rosterMode: 'complete'
    });
    assert.equal(afterDeact.status, 403);
    assert.equal(afterDeact.body.code, 'STUDENT_OUT_OF_SCOPE');

    // Student #59 moved to Sec D -> submitting #59 fails 403 STUDENT_OUT_OF_SCOPE
    await adminDb.collection('users').doc('secc-stu-0059').update({ section: 'Sec D' });
    const movedMap = makeStatuses(61, 'secc-stu');
    delete movedMap['secc-stu-0060'];
    const afterMove = await postBulk(tokens.fac1, {
      sessionInfo: cInfo('2026-12-13', 2),
      studentStatuses: movedMap,
      expectedExists: false, expectedUpdatedAt: null,
      rosterMode: 'complete'
    });
    assert.equal(afterMove.status, 403);
    assert.equal(afterMove.body.code, 'STUDENT_OUT_OF_SCOPE');

    // Historical record in existing session is preserved on partial update
    const partialKeep = await postBulk(tokens.fac1, {
      sessionInfo: cInfo('2026-12-13', 1),
      studentStatuses: { 'secc-stu-0001': 'Absent' },
      expectedExists: true,
      expectedUpdatedAt: completeOk.body.summary.markedAt,
      rosterMode: 'partial'
    });
    assert.equal(partialKeep.status, 200);
    assert.equal(partialKeep.body.summary.totalStudents, 60, 'Historical records must not be deleted on partial update');
  });

  // 6. Legacy missing session & corrupted counters reconciliation
  await test('Multiple legacy records with missing session & corrupted counters reconcile accurately', async () => {
    const info = infoFor('2026-12-09', 3);
    const sid = generateSessionId(info);
    await adminDb.collection('attendance_records').doc(`${sid}_${S1}`).set({
      sessionId: sid, institution: INST, department: DEPT, year: YEAR, section: SEC,
      date: '2026-12-09', period: 3, studentUid: S1, status: 'Present',
      markedBy: FAC1.uid, markedAt: '2026-12-09T09:00:00.000Z'
    });
    await adminDb.collection('attendance_records').doc(`${sid}_${S2}`).set({
      sessionId: sid, institution: INST, department: DEPT, year: YEAR, section: SEC,
      date: '2026-12-09', period: 3, studentUid: S2, status: 'Absent',
      markedBy: FAC1.uid, markedAt: '2026-12-09T09:00:00.000Z'
    });

    const recon = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S3]: 'Present' },
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(recon.status, 200);
    assert.equal(recon.body.summary.presentCount, 2);
    assert.equal(recon.body.summary.absentCount, 1);
    assert.equal(recon.body.summary.totalStudents, 3);

    await adminDb.collection('attendance_sessions').doc(sid).update({ presentCount: 99, absentCount: 0, totalStudents: 99 });
    const fixed = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S2]: 'Present' },
      expectedExists: true, expectedUpdatedAt: recon.body.summary.markedAt
    });
    assert.equal(fixed.status, 200);
    assert.equal(fixed.body.summary.previousTotalsConsistent, false);
    assert.equal(fixed.body.summary.presentCount, 3);
    assert.equal(fixed.body.summary.absentCount, 0);
    assert.equal(fixed.body.summary.totalStudents, 3);
  });

  await test('Existing attendance is preserved untouched when subsequent bulk save fails', async () => {
    const info = infoFor('2026-12-10', 2);
    const ok = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S1]: 'Present', [S2]: 'Absent' },
      expectedExists: false, expectedUpdatedAt: null
    });
    assert.equal(ok.status, 200);

    const fail = await postBulk(tokens.fac1, {
      sessionInfo: info,
      studentStatuses: { [S1]: 'Absent', 'stu-sec-b': 'Present' },
      expectedExists: true, expectedUpdatedAt: ok.body.summary.markedAt
    });
    assert.equal(fail.status, 403);

    const r1 = await adminDb.collection('attendance_records').doc(`${ok.body.sessionId}_${S1}`).get();
    const s = await adminDb.collection('attendance_sessions').doc(ok.body.sessionId).get();
    assert.equal(r1.data().status, 'Present');
    assert.equal(s.data().presentCount, 1);
    assert.equal(s.data().absentCount, 1);
  });

  await test('Frontend savePeriodAttendanceWithResult + fetchAttendanceSessionMeta E2E & no direct fallback', async () => {
    const info = infoFor('2026-12-11', 1);
    const fac1ClientDb = testEnv.authenticatedContext(FAC1.uid, { email: FAC1.email }).firestore();
    const initialMeta = await fetchAttendanceSessionMeta(generateSessionId(info), fac1ClientDb);
    assert.equal(initialMeta.exists, false);

    const saved = await savePeriodAttendanceWithResult({
      sessionInfo: info,
      studentStatuses: makeStatuses(12),
      teacherUid: FAC1.uid,
      expectedExists: initialMeta.exists,
      expectedUpdatedAt: initialMeta.markedAt,
      rosterMode: 'partial',
      authToken: tokens.fac1,
      apiBaseUrl: BASE_URL
    });
    assert.equal(saved.summary.totalStudents, 12);

    // Backward-compat savePeriodAttendance rejects stale omitted token on existing session
    await assert.rejects(
      () => savePeriodAttendance({
        sessionInfo: info,
        studentStatuses: makeStatuses(2),
        teacherUid: FAC1.uid,
        authToken: tokens.fac1,
        apiBaseUrl: BASE_URL
      }),
      (err) => err.statusCode === 409 && err.code === 'MISSING_CONCURRENCY_TOKEN'
    );

    // Unreachable backend fails cleanly without touching Firestore
    const failInfo = infoFor('2026-12-11', 2);
    const failSid = generateSessionId(failInfo);
    await assert.rejects(
      () => savePeriodAttendanceWithResult({
        sessionInfo: failInfo,
        studentStatuses: makeStatuses(2),
        teacherUid: FAC1.uid,
        expectedExists: false,
        expectedUpdatedAt: null,
        authToken: tokens.fac1,
        apiBaseUrl: 'http://127.0.0.1:1'
      }),
      /Failed to reach attendance server/
    );
    assert.equal((await adminDb.collection('attendance_sessions').doc(failSid).get()).exists, false);
  });

  await test('LOCAL_READ_ONLY_MODE blocks POST /api/attendance/bulk with 403', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevRo = process.env.LOCAL_READ_ONLY_MODE;
    process.env.NODE_ENV = 'development';
    process.env.LOCAL_READ_ONLY_MODE = 'true';
    try {
      const r = await postBulk(tokens.fac1, {
        sessionInfo: infoFor('2026-12-12', 1),
        studentStatuses: makeStatuses(1),
        expectedExists: false, expectedUpdatedAt: null
      });
      assert.equal(r.status, 403);
      assert.equal(r.body.code, 'LOCAL_READ_ONLY_MODE');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevRo === undefined) delete process.env.LOCAL_READ_ONLY_MODE;
      else process.env.LOCAL_READ_ONLY_MODE = prevRo;
    }
  });
} finally {
  await testEnv.cleanup();
  await new Promise((r) => server.close(r));
}

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
