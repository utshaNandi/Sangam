/**
 * Phase 3B-1B — Attendance Validation, Filtering, Academic Consistency & Roster Correctness
 *
 * Covers P3A-12, P3A-13, P3A-14, and P3A-15 against REAL local Auth + Firestore Emulators
 * using purely synthetic data (zero production access).
 *
 * Run:
 *   node_modules\.bin\firebase emulators:exec --only auth,firestore --project demo-sangam-local "node tests/phase_3b1b_attendance_validation.test.mjs"
 */

process.env.NODE_ENV = 'test';
process.env.SANGAM_DEMO_MODE = 'true';
process.env.FIREBASE_PROJECT_ID = 'demo-sangam-local';
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { initializeTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, query, where, getDocs } from 'firebase/firestore';

import * as frontendMatchers from '../src/utils/academicMatchers.js';
import * as backendMatchers from '../server/utils/academicMatchers.js';

const { getAdminAuth, getAdminFirestore } = await import('../server/config/firebaseAdmin.js');
const { selectEligibleClassStudents } = await import('../server/services/attendanceService.js');
const { app } = await import('../server.js');
const {
  fetchStudentsForSection,
  fetchAttendanceRoster,
  fetchSessionAttendanceRecords,
  fetchTeacherAllocations,
  subscribeTeacherAllocations,
  fetchAttendanceSessionMeta,
  savePeriodAttendanceWithResult,
  saveSingleStudentAttendance,
  buildAcademicHierarchyTree,
  getCurrentPeriod,
  getInstitutionTimezone,
  getDayAttendanceStatus,
  getTodayDateString,
  parseLocalDate,
  calculateAttendanceMetrics,
  generateSessionId,
  normalizeTeachingPeriod,
  TEACHING_PERIODS,
  BREAK_PERIOD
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

const PASS = 'Demo3b1b#2026!';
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

async function ensureUser({ uid, email, role, status = 'active', institution, department, year, section, whitelist = false }) {
  try { await auth.deleteUser(uid); } catch { /* ignore */ }
  await auth.createUser({ uid, email, password: PASS, displayName: uid, emailVerified: true });
  const docData = {
    uid, email, name: `User ${uid}`, role, status,
    createdAt: '2026-01-01T00:00:00.000Z'
  };
  if (institution !== undefined) docData.institution = institution;
  if (department !== undefined) docData.department = department;
  if (year !== undefined) docData.year = year;
  if (section !== undefined) docData.section = section;
  await adminDb.collection('users').doc(uid).set(docData);
  if (whitelist) {
    await adminDb.collection('authorized_staff').doc(email.toLowerCase()).set({ role, authorized: true });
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

try {
  await fetch('http://127.0.0.1:9099/emulator/v1/projects/demo-sangam-local/accounts', { method: 'DELETE' });
  await fetch('http://127.0.0.1:8080/emulator/v1/projects/demo-sangam-local/databases/(default)/documents', { method: 'DELETE' });

  console.log('\n=== Phase 3B-1B — Attendance Validation, Filtering & Consistency Tests ===\n');

  // Seed synthetic UEMK + DEMO_INST + OTHER_INST records (zero real data)
  await ensureUser({ uid: 'fac-uemk-cs', email: 'fac.uemk.cs@3b1b.example.edu', role: 'faculty', institution: 'UEMK', department: 'Computer Science', whitelist: true });
  await ensureUser({ uid: 'fac-demo-cs', email: 'fac.demo.cs@3b1b.example.edu', role: 'faculty', institution: 'DEMO_INST', department: 'Computer Science', whitelist: true });
  await ensureUser({ uid: 'fac-uemk-ece', email: 'fac.uemk.ece@3b1b.example.edu', role: 'faculty', institution: 'UEMK', department: 'Electronics & Communication', whitelist: true });

  await adminDb.collection('teacher_allocations').doc('fac-uemk-cs_Computer Science_2nd Year_Sec A').set({
    teacherUid: 'fac-uemk-cs', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', authorized: true
  });
  await adminDb.collection('teacher_allocations').doc('fac-demo-cs_Computer Science_2nd Year_Sec A').set({
    teacherUid: 'fac-demo-cs', institution: 'DEMO_INST', department: 'Computer Science', year: '2nd Year', section: 'Sec A', authorized: true
  });
  await adminDb.collection('teacher_allocations').doc('fac-uemk-ece_Electronics & Communication_2nd Year_Sec A').set({
    teacherUid: 'fac-uemk-ece', institution: 'UEMK', department: 'Electronics & Communication', year: '2nd Year', section: 'Sec A', authorized: true
  });

  // Students across valid variations, missing year/section, inactive, duplicate email, distinct dept, cross-inst
  await ensureUser({ uid: 'stu-u-a1', email: 'a1@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A' });
  await ensureUser({ uid: 'stu-u-a2', email: 'a2@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Computer Science', year: 'Year 2', section: 'Section A' });
  await ensureUser({ uid: 'stu-u-a3', email: 'a3@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Computer Science', year: '2', section: 'CSE-A' });
  // Simulate legacy duplicate Firestore profile sharing email with stu-u-a1 (Auth enforces uniqueness)
  await adminDb.collection('users').doc('stu-u-a-dup').set({
    uid: 'stu-u-a-dup', email: 'A1@3B1B.EXAMPLE.EDU', name: 'User stu-u-a-dup',
    role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science',
    year: '2nd Year', section: 'Sec A', createdAt: '2026-01-01T00:00:00.000Z'
  });
  await ensureUser({ uid: 'stu-u-ab', email: 'ab@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec AB' });
  await ensureUser({ uid: 'stu-u-a10', email: 'a10@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Computer Science', year: '10th Year', section: 'Sec A' });
  await ensureUser({ uid: 'stu-u-1st', email: 'y1@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Computer Science', year: '1st Year', section: 'Sec A' });
  await ensureUser({ uid: 'stu-u-noyear', email: 'noyr@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Computer Science', section: 'Sec A' });
  await ensureUser({ uid: 'stu-u-nosec', email: 'nosec@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Computer Science', year: '2nd Year' });
  await ensureUser({ uid: 'stu-u-inact', email: 'inact@3b1b.example.edu', role: 'student', status: 'inactive', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A' });
  await ensureUser({ uid: 'stu-u-it', email: 'it@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Information Technology', year: '2nd Year', section: 'Sec A' });
  await ensureUser({ uid: 'stu-u-ece', email: 'ece@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Electronics & Communication', year: '2nd Year', section: 'Sec A' });
  await ensureUser({ uid: 'stu-u-ee', email: 'ee@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Electrical Engineering', year: '2nd Year', section: 'Sec A' });
  await ensureUser({ uid: 'stu-d-a1', email: 'da1@3b1b.example.edu', role: 'student', institution: 'DEMO_INST', department: 'Computer Science', year: '2nd Year', section: 'Sec A' });
  await ensureUser({ uid: 'stu-o-a1', email: 'oa1@3b1b.example.edu', role: 'student', institution: 'OTHER_INST', department: 'Computer Science', year: '2nd Year', section: 'Sec A' });

  const uemkCsDb = testEnv.authenticatedContext('fac-uemk-cs', { email: 'fac.uemk.cs@3b1b.example.edu' }).firestore();
  const demoCsDb = testEnv.authenticatedContext('fac-demo-cs', { email: 'fac.demo.cs@3b1b.example.edu' }).firestore();
  const uemkEceDb = testEnv.authenticatedContext('fac-uemk-ece', { email: 'fac.uemk.ece@3b1b.example.edu' }).firestore();
  const uemkToken = await getIdToken('fac.uemk.cs@3b1b.example.edu');
  const demoToken = await getIdToken('fac.demo.cs@3b1b.example.edu');

  // --- Matcher Parity (src vs server) ---
  await test('P3A-12: frontend and backend academicMatchers are 100% identical across all vectors', async () => {
    const depts = [
      'CSE AI', 'CSE', 'cse-ai', 'Computer Science', 'Computer Science & Engineering',
      'Computer Science and Engineering', 'IT', 'Information Technology', 'Information Tech',
      'ECE', 'Electronics & Communication', 'Electronics and Communication Engineering',
      'EE', 'Electrical Engineering', 'ME', 'MECH', 'Mechanical Engineering',
      'CE', 'Civil', 'Civil Engineering', 'BT', 'Biotech', 'Biotechnology', 'Management', 'Custom Dept'
    ];
    for (const d of depts) {
      assert.equal(frontendMatchers.getCanonicalDepartment(d), backendMatchers.getCanonicalDepartment(d), `Canonical mismatch for ${d}`);
      for (const d2 of depts) {
        assert.equal(frontendMatchers.isMatchingDepartment(d, d2), backendMatchers.isMatchingDepartment(d, d2), `Dept match mismatch: ${d} vs ${d2}`);
      }
    }
    const years = ['1st Year', '2nd Year', 'Year 2', '2', '3rd Year', '10th Year', '1', '', null];
    for (const y1 of years) {
      for (const y2 of years) {
        assert.equal(frontendMatchers.isMatchingYear(y1, y2), backendMatchers.isMatchingYear(y1, y2), `Year match mismatch: ${y1} vs ${y2}`);
      }
    }
    const secs = ['Sec A', 'Section A', 'CSE-A', 'A', 'Sec AB', 'Sec B', 'Section 1A', 'ECE C', 'Sec C', '', null];
    for (const s1 of secs) {
      for (const s2 of secs) {
        assert.equal(frontendMatchers.isMatchingSection(s1, s2), backendMatchers.isMatchingSection(s1, s2), `Section match mismatch: ${s1} vs ${s2}`);
      }
    }
  });

  await test('P3A-12: distinct departments are never conflated (CS≠IT, EE≠ECE, ME≠CE)', async () => {
    assert.equal(frontendMatchers.isMatchingDepartment('Computer Science', 'Information Technology'), false);
    assert.equal(frontendMatchers.isMatchingDepartment('CSE', 'IT'), false);
    assert.equal(frontendMatchers.isMatchingDepartment('Electrical Engineering', 'Electronics & Communication'), false);
    assert.equal(frontendMatchers.isMatchingDepartment('EE', 'ECE'), false);
    assert.equal(frontendMatchers.isMatchingDepartment('Mechanical Engineering', 'Civil Engineering'), false);
    assert.equal(frontendMatchers.isMatchingDepartment('ME', 'CE'), false);
  });

  await test('P3A-12: active duplicate-email UIDs fail closed across roster, bulk (complete & partial), and single-student paths with zero writes or PII leaks', async () => {
    // Active stu-u-a1 and stu-u-a-dup share normalized email a1@3b1b.example.edu (different casing)
    await assert.rejects(
      () => fetchStudentsForSection({
        institution: 'UEMK', department: 'Computer Science & Engineering', year: '2nd Year', section: 'Sec A'
      }, uemkCsDb),
      (err) => err.code === 'ROSTER_IDENTITY_CONFLICT' && !err.message.toLowerCase().includes('a1@3b1b')
    );

    await assert.rejects(
      () => fetchAttendanceRoster({
        institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A',
        authToken: uemkToken, apiBaseUrl: BASE_URL
      }),
      (err) => err.statusCode === 409 && err.code === 'ROSTER_IDENTITY_CONFLICT' && err.conflictGroupCount === 1 && err.affectedUidCount === 2 && !err.message.toLowerCase().includes('a1@3b1b')
    );

    // Complete bulk save fails closed with 0 partial writes
    const cInfo = { institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', date: '2026-12-24', period: 1 };
    await assert.rejects(
      () => savePeriodAttendanceWithResult({
        sessionInfo: cInfo,
        studentStatuses: { 'stu-u-a1': 'Present', 'stu-u-a2': 'Present', 'stu-u-a3': 'Present' },
        teacherUid: 'fac-uemk-cs', expectedExists: false, expectedUpdatedAt: null, rosterMode: 'complete',
        authToken: uemkToken, apiBaseUrl: BASE_URL
      }),
      (err) => err.statusCode === 409 && err.code === 'ROSTER_IDENTITY_CONFLICT' && !err.message.toLowerCase().includes('a1@3b1b')
    );
    assert.equal((await adminDb.collection('attendance_sessions').doc(generateSessionId(cInfo)).get()).exists, false);

    // Partial bulk save targeting the ambiguous UID ALSO fails closed with 0 partial writes
    await assert.rejects(
      () => savePeriodAttendanceWithResult({
        sessionInfo: cInfo,
        studentStatuses: { 'stu-u-a-dup': 'Absent', 'stu-u-a2': 'Present' },
        teacherUid: 'fac-uemk-cs', expectedExists: false, expectedUpdatedAt: null, rosterMode: 'partial',
        authToken: uemkToken, apiBaseUrl: BASE_URL
      }),
      (err) => err.statusCode === 409 && err.code === 'ROSTER_IDENTITY_CONFLICT'
    );
    assert.equal((await adminDb.collection('attendance_sessions').doc(generateSessionId(cInfo)).get()).exists, false);

    // Individual saveSingleStudentAttendance fails closed on ambiguous email UID
    await assert.rejects(
      () => saveSingleStudentAttendance({
        sessionInfo: cInfo, studentUid: 'stu-u-a1', status: 'Present', teacherUid: 'fac-uemk-cs'
      }, uemkCsDb),
      (err) => err.code === 'ROSTER_IDENTITY_CONFLICT' && !err.message.toLowerCase().includes('a1@3b1b')
    );

    // Once orphan stu-u-a-dup is inactive, stu-u-a1 is unambiguous and fetchStudentsForSection works normally
    await adminDb.collection('users').doc('stu-u-a-dup').update({ status: 'inactive' });
    try {
      const roster = await fetchStudentsForSection({
        institution: 'UEMK',
        department: 'Computer Science & Engineering',
        year: '2nd Year',
        section: 'Sec A'
      }, uemkCsDb);
      const uids = roster.map((s) => s.uid).sort();
      assert.deepEqual(uids, ['stu-u-a1', 'stu-u-a2', 'stu-u-a3']);
      for (const excluded of ['stu-u-ab', 'stu-u-a10', 'stu-u-1st', 'stu-u-noyear', 'stu-u-nosec', 'stu-u-inact', 'stu-u-it', 'stu-u-ece', 'stu-u-ee', 'stu-d-a1', 'stu-o-a1']) {
        assert.equal(uids.includes(excluded), false, `Must exclude ${excluded}`);
      }
    } finally {
      await adminDb.collection('users').doc('stu-u-a-dup').update({ status: 'active' });
    }
  });

  await test('Duplicate-email policy: cross-institution same email allowed, missing/empty/whitespace emails preserved, identical UID deduped', async () => {
    // Seed DEMO_INST student with same email as active UEMK stu-u-a1 -> MUST NOT conflict across institutions!
    await adminDb.collection('users').doc('stu-d-sameemail').set({
      uid: 'stu-d-sameemail', email: 'a1@3b1b.example.edu', name: 'Demo Same Email',
      role: 'student', status: 'active', institution: 'DEMO_INST', department: 'Computer Science',
      year: '2nd Year', section: 'Sec A', createdAt: '2026-01-01T00:00:00.000Z'
    });
    const demoCross = await fetchAttendanceRoster({
      institution: 'DEMO_INST', department: 'Computer Science', year: '2nd Year', section: 'Sec A',
      authToken: demoToken, apiBaseUrl: BASE_URL
    });
    assert.deepEqual(demoCross.map((s) => s.uid).sort(), ['stu-d-a1', 'stu-d-sameemail']);

    // Identical UID duplicated across two snapshot entries + missing/empty/whitespace/null emails on distinct UIDs
    const fakeSnap = [
      { id: 'u1', data: () => ({ uid: 'u1', name: 'One', email: '', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec Z' }) },
      { id: 'u1-mirror', data: () => ({ uid: 'u1', name: 'One Mirror', email: '', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec Z' }) },
      { id: 'u2', data: () => ({ uid: 'u2', name: 'Two', email: '   ', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec Z' }) },
      { id: 'u3', data: () => ({ uid: 'u3', name: 'Three', email: null, role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec Z' }) },
      { id: 'u4', data: () => ({ uid: 'u4', name: 'Four', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec Z' }) }
    ];
    const selected = selectEligibleClassStudents(fakeSnap, { institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec Z' });
    assert.deepEqual(selected.map((s) => s.uid).sort(), ['u1', 'u2', 'u3', 'u4']);

    // Clean up temporary DEMO_INST doc
    await adminDb.collection('users').doc('stu-d-sameemail').delete();
  });

  await test('P3A-12: year substring bug fixed (1st Year does NOT match missing year or 10th Year)', async () => {
    const y1Roster = await fetchStudentsForSection({
      institution: 'UEMK',
      department: 'CSE AI',
      year: '1st Year',
      section: 'Sec A'
    }, uemkCsDb);
    const uids = y1Roster.map((s) => s.uid);
    assert.deepEqual(uids, ['stu-u-1st']);
  });

  await test('P3A-12: frontend roster matches backend complete-roster validation (UEMK & DEMO_INST)', async () => {
    // UEMK: temporarily mark stu-u-a-dup inactive so roster has 3 distinct active UIDs matching backend
    await adminDb.collection('users').doc('stu-u-a-dup').update({ status: 'inactive' });
    try {
      const feUemk = await fetchStudentsForSection({
        institution: 'UEMK', department: 'CSE AI', year: '2nd Year', section: 'Sec A'
      }, uemkCsDb);
      const mapUemk = Object.fromEntries(feUemk.map((s) => [s.uid, { status: 'Present', name: s.name, roll: s.roll }]));
      const infoUemk = { institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', date: '2026-12-20', period: 1 };
      const saveUemk = await savePeriodAttendanceWithResult({
        sessionInfo: infoUemk, studentStatuses: mapUemk, teacherUid: 'fac-uemk-cs',
        expectedExists: false, expectedUpdatedAt: null, rosterMode: 'complete',
        authToken: uemkToken, apiBaseUrl: BASE_URL
      });
      assert.equal(saveUemk.summary.activeClassCount, feUemk.length);
      assert.equal(saveUemk.summary.missingActiveCount, 0);

      // DEMO_INST parity
      const feDemo = await fetchStudentsForSection({
        institution: 'DEMO_INST', department: 'Computer Science', year: '2nd Year', section: 'Sec A'
      }, demoCsDb);
      assert.deepEqual(feDemo.map((s) => s.uid), ['stu-d-a1']);
      const infoDemo = { institution: 'DEMO_INST', department: 'Computer Science', year: '2nd Year', section: 'Sec A', date: '2026-12-20', period: 1 };
      const saveDemo = await savePeriodAttendanceWithResult({
        sessionInfo: infoDemo, studentStatuses: { 'stu-d-a1': 'Present' }, teacherUid: 'fac-demo-cs',
        expectedExists: false, expectedUpdatedAt: null, rosterMode: 'complete',
        authToken: demoToken, apiBaseUrl: BASE_URL
      });
      assert.equal(saveDemo.summary.activeClassCount, 1);
      assert.equal(saveDemo.summary.missingActiveCount, 0);
    } finally {
      await adminDb.collection('users').doc('stu-u-a-dup').update({ status: 'active' });
    }
  });

  // --- P3A-13: Unsafe attendance query fallbacks ---
  await test('P3A-13: fetchStudentsForSection rejects missing/empty/whitespace institution (fail closed)', async () => {
    for (const badInst of [undefined, null, '', '   ']) {
      await assert.rejects(
        () => fetchStudentsForSection({ institution: badInst, department: 'Computer Science', year: '2nd Year', section: 'Sec A' }, uemkCsDb),
        (err) => err.code === 'invalid-argument'
      );
    }
    const emptyDept = await fetchStudentsForSection({ institution: 'UEMK', department: '   ', year: '2nd Year', section: 'Sec A' }, uemkCsDb);
    assert.deepEqual(emptyDept, []);
  });

  await test('P3A-13: fetchSessionAttendanceRecords rejects missing params and resolves full department aliases (ECE)', async () => {
    for (const [sid, inst, dept] of [
      ['', 'UEMK', 'Computer Science'],
      ['sess1', '', 'Computer Science'],
      ['sess1', '   ', 'Computer Science'],
      ['sess1', 'UEMK', ''],
      ['sess1', 'UEMK', '   '],
      [null, 'UEMK', 'Computer Science']
    ]) {
      await assert.rejects(
        () => fetchSessionAttendanceRecords(sid, inst, dept, uemkCsDb),
        (err) => err.code === 'invalid-argument'
      );
    }

    // Seed ECE attendance record and fetch using 'ECE' alias (previously broken — only CSE/CSE AI were mapped!)
    const eceInfo = { institution: 'UEMK', department: 'Electronics & Communication', year: '2nd Year', section: 'Sec A', date: '2026-12-21', period: 2 };
    const eceSid = generateSessionId(eceInfo);
    await adminDb.collection('attendance_records').doc(`${eceSid}_stu-u-ece`).set({
      sessionId: eceSid, institution: 'UEMK', department: 'Electronics & Communication',
      year: '2nd Year', section: 'Sec A', date: '2026-12-21', period: 2,
      studentUid: 'stu-u-ece', status: 'Absent', markedBy: 'fac-uemk-ece', markedAt: '2026-12-21T05:00:00.000Z'
    });
    const recs = await fetchSessionAttendanceRecords(eceSid, 'UEMK', 'ECE', uemkEceDb);
    assert.deepEqual(recs, { 'stu-u-ece': 'Absent' });
  });

  await test('P3A-13: fetchTeacherAllocations & subscribeTeacherAllocations forbid full-collection / unscoped queries', async () => {
    await assert.rejects(() => fetchTeacherAllocations({}, uemkCsDb), (err) => err.code === 'invalid-argument');
    await assert.rejects(() => fetchTeacherAllocations({ teacherUid: 'fac-uemk-cs' }, uemkCsDb), (err) => err.code === 'invalid-argument');
    await assert.rejects(() => fetchTeacherAllocations({ institution: '   ' }, uemkCsDb), (err) => err.code === 'invalid-argument');

    let subErr = null;
    const unsub1 = subscribeTeacherAllocations({ teacherUid: 'fac-uemk-cs' }, () => { throw new Error('Should not fire'); }, (e) => { subErr = e; }, uemkCsDb);
    assert.equal(typeof unsub1, 'function');
    assert.equal(subErr?.code, 'invalid-argument');

    let subErr2 = null;
    const unsub2 = subscribeTeacherAllocations(undefined, () => {}, (e) => { subErr2 = e; }, uemkCsDb);
    assert.equal(typeof unsub2, 'function');
    assert.equal(subErr2?.code, 'invalid-argument');

    const metaBlank = await fetchAttendanceSessionMeta('   ', uemkCsDb);
    assert.deepEqual(metaBlank, { exists: false, markedAt: null });

    // Valid tenant-scoped query works cleanly
    const allocs = await fetchTeacherAllocations({ institution: 'UEMK', teacherUid: 'fac-uemk-cs' }, uemkCsDb);
    assert.equal(allocs.length, 1);
    assert.equal(allocs[0].institution, 'UEMK');
  });

  // --- P3A-14: Date, timezone, leap-year, month/year-end, and period behavior ---
  await test('P3A-14: parseLocalDate rejects invalid/rollover dates and handles leap-year, month-end, year-end', async () => {
    for (const bad of ['2026-02-30', '2026-02-29', '2026-13-01', '2026-00-10', '2026-04-31', 'invalid', '', null, undefined]) {
      assert.equal(Number.isNaN(parseLocalDate(bad).getTime()), true, `Expected Invalid Date for '${bad}'`);
    }
    const leap = parseLocalDate('2024-02-29');
    assert.equal(leap.getFullYear(), 2024);
    assert.equal(leap.getMonth(), 1);
    assert.equal(leap.getDate(), 29);

    const yearEnd = parseLocalDate('2026-12-31');
    assert.equal(getTodayDateString(yearEnd), '2026-12-31');
    const jan1 = parseLocalDate('2027-01-01');
    assert.equal(getTodayDateString(jan1), '2027-01-01');

    assert.throws(() => getTodayDateString(new Date('invalid')), RangeError);
    assert.throws(() => getTodayDateString('2026-12-25'), RangeError);
  });

  await test('P3A-14: calculateAttendanceMetrics ignores invalid dates and preserves historical/break-period policy', async () => {
    const fullPresent = Object.fromEntries(TEACHING_PERIODS.map((p) => [p, 'Present']));
    const metrics = calculateAttendanceMetrics({
      '2026-02-30': fullPresent, // invalid rollover date — MUST be ignored
      'not-a-date': fullPresent, // malformed key — MUST be ignored
      '2026-10-01': { ...fullPresent, [BREAK_PERIOD]: 'Absent' }, // break period ignored
      '2026-10-02': { 1: 'Absent' } // any absent teaching period => Absent
    }, { includeFuture: false });
    assert.equal(metrics.total, 2);
    assert.equal(metrics.attended, 1);
    assert.equal(metrics.percentage, 50);
    assert.equal(getDayAttendanceStatus({ [BREAK_PERIOD]: 'Absent' }), 'Unrecorded');
  });

  await test('P3A-14: minute-accurate getCurrentPeriod boundaries from DEFAULT_PERIOD_TIMINGS (incl. Break P5 & after-hours)', async () => {
    const at = (h, m) => new Date(2026, 9, 15, h, m, 0);
    const cases = [
      [0, 0, null], [9, 29, null],
      [9, 30, 1], [10, 14, 1],
      [10, 15, 2], [10, 59, 2],
      [11, 0, 3], [11, 44, 3],
      [11, 45, 4], [12, 29, 4],
      [12, 30, null], [13, 0, null], [13, 14, null], // Break Period 5
      [13, 15, 6], [13, 59, 6],
      [14, 0, 7], [14, 44, 7],
      [14, 45, 8], [15, 29, 8],
      [15, 30, 9], [16, 14, 9],
      [16, 15, null], [17, 0, null], [23, 59, null]
    ];
    for (const [h, m, expected] of cases) {
      assert.equal(getCurrentPeriod(at(h, m)), expected, `At ${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} expected ${expected}`);
    }
    assert.throws(() => getCurrentPeriod(new Date('invalid')), RangeError);
    assert.throws(() => normalizeTeachingPeriod(5), /Period 5/);
    assert.throws(() => normalizeTeachingPeriod('5'), /Period 5/);
  });

  await test('P3A-14: UEMK uses Asia/Kolkata identically across TZ=Asia/Kolkata, TZ=UTC, TZ=America/New_York; DEMO_INST not defaulted', async () => {
    assert.equal(getInstitutionTimezone('UEMK'), 'Asia/Kolkata');
    assert.equal(getInstitutionTimezone('DEMO_INST'), null);
    assert.equal(getInstitutionTimezone('OTHER_INST'), null);
    assert.equal(getInstitutionTimezone(null), null);

    // Instants spanning IST midnight, month-end, year-end, leap-year, and period boundaries:
    // - 2026-12-31T18:29:59Z == 2026-12-31 23:59:59 IST
    // - 2026-12-31T18:30:00Z == 2027-01-01 00:00:00 IST (year-end transition!)
    // - 2024-02-28T18:30:00Z == 2024-02-29 00:00:00 IST (leap day!)
    // - 2026-10-15T04:00:00Z == 2026-10-15 09:30:00 IST (P1 start)
    // - 2026-10-15T07:00:00Z == 2026-10-15 12:30:00 IST (Break P5 start -> null)
    // - 2026-10-15T07:45:00Z == 2026-10-15 13:15:00 IST (P6 start)
    // - 2026-10-15T10:45:00Z == 2026-10-15 16:15:00 IST (After class -> null)
    const probeScript = `
      import { getTodayDateString, getCurrentPeriod } from './src/services/attendanceService.js';
      const instants = [
        '2026-12-31T18:29:59Z',
        '2026-12-31T18:30:00Z',
        '2024-02-28T18:30:00Z',
        '2026-04-30T18:30:00Z',
        '2026-10-15T04:00:00Z',
        '2026-10-15T07:00:00Z',
        '2026-10-15T07:45:00Z',
        '2026-10-15T10:45:00Z'
      ];
      console.log(JSON.stringify(instants.map(iso => ({
        iso,
        date: getTodayDateString(new Date(iso), { institution: 'UEMK' }),
        period: getCurrentPeriod(new Date(iso), { institution: 'UEMK' })
      }))));
    `;
    const expected = [
      { iso: '2026-12-31T18:29:59Z', date: '2026-12-31', period: null },
      { iso: '2026-12-31T18:30:00Z', date: '2027-01-01', period: null },
      { iso: '2024-02-28T18:30:00Z', date: '2024-02-29', period: null },
      { iso: '2026-04-30T18:30:00Z', date: '2026-05-01', period: null },
      { iso: '2026-10-15T04:00:00Z', date: '2026-10-15', period: 1 },
      { iso: '2026-10-15T07:00:00Z', date: '2026-10-15', period: null },
      { iso: '2026-10-15T07:45:00Z', date: '2026-10-15', period: 6 },
      { iso: '2026-10-15T10:45:00Z', date: '2026-10-15', period: null }
    ];
    for (const tz of ['Asia/Kolkata', 'UTC', 'America/New_York']) {
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
        env: { ...process.env, TZ: tz },
        encoding: 'utf8'
      });
      const actual = JSON.parse(out.trim());
      assert.deepEqual(actual, expected, `Timezone mismatch under TZ=${tz}`);
    }
  });

  await test('P3A-14: Period 5 rejected by backend POST /api/attendance/bulk (400)', async () => {
    const res = await fetch(`${BASE_URL}/api/attendance/bulk`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${uemkToken}` },
      body: JSON.stringify({
        sessionInfo: { institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', date: '2026-12-22', period: 5 },
        studentStatuses: { 'stu-u-a1': 'Present' },
        expectedExists: false, expectedUpdatedAt: null
      })
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.code, 'BREAK_PERIOD_FORBIDDEN');
  });

  await test('P3A-12 (Option A fixed): GET /api/attendance/roster returns canonical + stored legacy "CSE AI" alias together, bulk save succeeds, rules stay strict', async () => {
    // Seed an isolated Sec B with 1 canonical student + 1 stored legacy alias ('CSE AI') student
    await adminDb.collection('teacher_allocations').doc('fac-uemk-cs_Computer Science_2nd Year_Sec B').set({
      teacherUid: 'fac-uemk-cs', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec B', authorized: true
    });
    await ensureUser({ uid: 'stu-b-canon', email: 'bcanon@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec B' });
    await ensureUser({ uid: 'stu-b-alias', email: 'balias@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'CSE AI', year: '2nd Year', section: 'Sec B' });

    // 1. Direct client Firestore 'in' query across aliases stays DENIED by firestore.rules
    let inQueryDenied = false;
    try {
      await getDocs(query(
        collection(uemkCsDb, 'users'),
        where('role', '==', 'student'),
        where('status', '==', 'active'),
        where('institution', '==', 'UEMK'),
        where('department', 'in', ['Computer Science', 'CSE AI', 'CSE'])
      ));
    } catch (err) {
      inQueryDenied = err?.code === 'permission-denied' || String(err?.message || '').includes('permission');
    }
    assert.equal(inQueryDenied, true, 'firestore.rules must continue denying alias IN queries on users for faculty');

    // 2. Authenticated GET /api/attendance/roster returns BOTH canonical and legacy alias students!
    const apiRoster = await fetchAttendanceRoster({
      institution: 'UEMK',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Sec B',
      authToken: uemkToken,
      apiBaseUrl: BASE_URL
    });
    const uids = apiRoster.map((s) => s.uid).sort();
    assert.deepEqual(uids, ['stu-b-alias', 'stu-b-canon']);

    // 3. Complete bulk attendance save succeeds (200) for both together
    const statuses = Object.fromEntries(apiRoster.map((s) => [s.uid, { status: 'Present', name: s.name, roll: s.roll }]));
    const saved = await savePeriodAttendanceWithResult({
      sessionInfo: { institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec B', date: '2026-12-22', period: 1 },
      studentStatuses: statuses,
      teacherUid: 'fac-uemk-cs',
      expectedExists: false, expectedUpdatedAt: null,
      rosterMode: 'complete',
      authToken: uemkToken, apiBaseUrl: BASE_URL
    });
    assert.equal(saved.summary.activeClassCount, 2);
    assert.equal(saved.summary.missingActiveCount, 0);
    assert.equal(saved.summary.totalStudents, 2);

    // 4. Roster changes between loading and saving (new student approved) -> 409 ROSTER_OUTDATED, 0 writes
    await ensureUser({ uid: 'stu-b-late', email: 'blate@3b1b.example.edu', role: 'student', institution: 'UEMK', department: 'CSE AI', year: '2nd Year', section: 'Sec B' });
    const p2Info = { institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec B', date: '2026-12-22', period: 2 };
    await assert.rejects(
      () => savePeriodAttendanceWithResult({
        sessionInfo: p2Info,
        studentStatuses: statuses,
        teacherUid: 'fac-uemk-cs',
        expectedExists: false, expectedUpdatedAt: null,
        rosterMode: 'complete',
        authToken: uemkToken, apiBaseUrl: BASE_URL
      }),
      (err) => err.statusCode === 409 && err.code === 'ROSTER_OUTDATED' && err.missingActiveCount === 1 && err.activeClassCount === 3
    );
    const p2Sid = generateSessionId(p2Info);
    assert.equal((await adminDb.collection('attendance_sessions').doc(p2Sid).get()).exists, false);
  });

  await test('GET /api/attendance/roster: auth, RBAC, spoofing, validation, minimal PII, cache headers, dedup, DEMO_INST, and LOCAL_READ_ONLY_MODE', async () => {
    const qs = 'institution=UEMK&department=Computer%20Science&year=2nd%20Year&section=Sec%20A';
    const getRosterRaw = async (token, queryStr = qs) => {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(`${BASE_URL}/api/attendance/roster?${queryStr}`, { headers });
      return { status: res.status, headers: res.headers, body: await res.json() };
    };

    // Missing & invalid tokens -> 401
    assert.equal((await getRosterRaw(null)).status, 401);
    assert.equal((await getRosterRaw('bad-jwt-token')).status, 401);

    // Revoked token -> 401
    await ensureUser({ uid: 'fac-rev-roster', email: 'rev.roster@3b1b.example.edu', role: 'faculty', institution: 'UEMK', department: 'Computer Science', whitelist: true });
    await adminDb.collection('teacher_allocations').doc('fac-rev-roster_Computer Science_2nd Year_Sec A').set({
      teacherUid: 'fac-rev-roster', institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', authorized: true
    });
    const revTok = await getIdToken('rev.roster@3b1b.example.edu');
    await new Promise((r) => setTimeout(r, 1200));
    await auth.revokeRefreshTokens('fac-rev-roster');
    assert.equal((await getRosterRaw(revTok)).status, 401);

    // Student, unallocated faculty, non-whitelisted faculty, inactive faculty -> 403
    const stuTok = await getIdToken('a1@3b1b.example.edu');
    assert.equal((await getRosterRaw(stuTok)).status, 403);

    await ensureUser({ uid: 'fac-unalloc-r', email: 'unalloc.r@3b1b.example.edu', role: 'faculty', institution: 'UEMK', department: 'Computer Science', whitelist: true });
    assert.equal((await getRosterRaw(await getIdToken('unalloc.r@3b1b.example.edu'))).status, 403);

    await ensureUser({ uid: 'fac-nowl-r', email: 'nowl.r@3b1b.example.edu', role: 'faculty', institution: 'UEMK', department: 'Computer Science', whitelist: false });
    assert.equal((await getRosterRaw(await getIdToken('nowl.r@3b1b.example.edu'))).status, 403);

    await ensureUser({ uid: 'fac-pend-r', email: 'pend.r@3b1b.example.edu', role: 'faculty', status: 'pending_approval', institution: 'UEMK', department: 'Computer Science', whitelist: true });
    assert.equal((await getRosterRaw(await getIdToken('pend.r@3b1b.example.edu'))).status, 403);

    // Cross-institution & forged identity -> 403
    assert.equal((await getRosterRaw(uemkToken, 'institution=DEMO_INST&department=Computer%20Science&year=2nd%20Year&section=Sec%20A')).status, 403);
    assert.equal((await getRosterRaw(uemkToken, `${qs}&teacherUid=fac-demo-cs`)).status, 403);
    assert.equal((await getRosterRaw(uemkToken, `${qs}&uid=fac-demo-cs`)).status, 403);

    // Missing / malformed / duplicate query params -> 400
    assert.equal((await getRosterRaw(uemkToken, 'department=Computer%20Science&year=2nd%20Year')).status, 400);
    assert.equal((await getRosterRaw(uemkToken, 'department=&year=2nd%20Year&section=Sec%20A')).status, 400);
    assert.equal((await getRosterRaw(uemkToken, 'department=Computer%20Science&department=IT&year=2nd%20Year&section=Sec%20A')).status, 400);

    // Valid authorized response (with orphaned duplicate stu-u-a-dup inactive): exclusion, minimal PII, no-store headers
    await adminDb.collection('users').doc('stu-u-a-dup').update({ status: 'inactive' });
    try {
      const okRes = await getRosterRaw(uemkToken);
      assert.equal(okRes.status, 200);
      assert.match(okRes.headers.get('cache-control') || '', /no-store/);
      const okUids = okRes.body.students.map((s) => s.uid);
      assert.equal(okRes.body.count, 3, `Expected 3 unique students, got ${okRes.body.count}: ${JSON.stringify(okUids)}`);
      for (const excluded of ['stu-u-ab', 'stu-u-a10', 'stu-u-1st', 'stu-u-noyear', 'stu-u-nosec', 'stu-u-inact', 'stu-u-it', 'stu-u-ece', 'stu-u-ee', 'stu-d-a1', 'stu-o-a1']) {
        assert.equal(okUids.includes(excluded), false, `Must exclude ${excluded}`);
      }
      const allowedKeys = ['department', 'id', 'institution', 'name', 'roll', 'section', 'uid', 'year'];
      for (const st of okRes.body.students) {
        assert.deepEqual(Object.keys(st).sort(), allowedKeys, `Unexpected fields leaked: ${Object.keys(st).join(',')}`);
        assert.equal('email' in st, false, 'Private email must not be exposed on roster API');
        assert.equal('createdAt' in st, false, 'Extra profile fields must not be exposed');
      }

      // Complete bulk save agrees identically with GET roster
      const statuses = Object.fromEntries(okRes.body.students.map((s) => [s.uid, 'Present']));
      const bulkOk = await savePeriodAttendanceWithResult({
        sessionInfo: { institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A', date: '2026-12-23', period: 1 },
        studentStatuses: statuses,
        teacherUid: 'fac-uemk-cs',
        expectedExists: false, expectedUpdatedAt: null,
        rosterMode: 'complete',
        authToken: uemkToken, apiBaseUrl: BASE_URL
      });
      assert.equal(bulkOk.summary.activeClassCount, 3);
      assert.equal(bulkOk.summary.missingActiveCount, 0);
    } finally {
      await adminDb.collection('users').doc('stu-u-a-dup').update({ status: 'active' });
    }

    // DEMO_INST compatibility
    const demoRes = await getRosterRaw(demoToken, 'institution=DEMO_INST&department=Computer%20Science&year=2nd%20Year&section=Sec%20A');
    assert.equal(demoRes.status, 200);
    assert.deepEqual(demoRes.body.students.map((s) => s.uid), ['stu-d-a1']);

    // LOCAL_READ_ONLY_MODE permits GET /api/attendance/roster (200) and blocks POST /api/attendance/bulk (403)
    const prevNodeEnv = process.env.NODE_ENV;
    const prevRo = process.env.LOCAL_READ_ONLY_MODE;
    process.env.NODE_ENV = 'development';
    process.env.LOCAL_READ_ONLY_MODE = 'true';
    try {
      const roGet = await getRosterRaw(demoToken, 'institution=DEMO_INST&department=Computer%20Science&year=2nd%20Year&section=Sec%20A');
      assert.equal(roGet.status, 200, 'LOCAL_READ_ONLY_MODE must allow authorized GET roster');
      await assert.rejects(
        () => savePeriodAttendanceWithResult({
          sessionInfo: { institution: 'DEMO_INST', department: 'Computer Science', year: '2nd Year', section: 'Sec A', date: '2026-12-23', period: 2 },
          studentStatuses: { 'stu-d-a1': 'Present' },
          teacherUid: 'fac-demo-cs',
          expectedExists: false, expectedUpdatedAt: null,
          authToken: demoToken, apiBaseUrl: BASE_URL
        }),
        (err) => err.statusCode === 403 && err.code === 'LOCAL_READ_ONLY_MODE'
      );
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevRo === undefined) delete process.env.LOCAL_READ_ONLY_MODE;
      else process.env.LOCAL_READ_ONLY_MODE = prevRo;
    }

    // Unreachable backend fails cleanly (no unrestricted Firestore fallback)
    await assert.rejects(
      () => fetchAttendanceRoster({
        institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A',
        authToken: uemkToken, apiBaseUrl: 'http://127.0.0.1:1'
      }),
      /Failed to reach attendance server/
    );
  });

  // --- P3A-15: Hardcoded defaultInstitution = 'UEMK' removal ---
  await test('P3A-15: buildAcademicHierarchyTree has no UEMK fallback and drops allocations missing institution', async () => {
    const sample = [
      { institution: 'UEMK', department: 'Computer Science', year: '2nd Year', section: 'Sec A' },
      { institution: 'DEMO_INST', department: 'Computer Science', year: '2nd Year', section: 'Sec A' },
      { department: 'Information Technology', year: '3rd Year', section: 'Sec B' }, // missing institution
      { institution: '   ', department: 'Civil Engineering', year: '1st Year', section: 'Sec A' } // whitespace institution
    ];
    const treeNoDefault = buildAcademicHierarchyTree(sample);
    assert.deepEqual(Object.keys(treeNoDefault).sort(), ['DEMO_INST', 'UEMK']);
    assert.equal('Information Technology' in treeNoDefault.UEMK, false);
    assert.equal('Civil Engineering' in treeNoDefault.UEMK, false);

    // Explicit default still works when caller provides a validated institution
    const treeExplicit = buildAcademicHierarchyTree(
      [{ department: 'Information Technology', year: '3rd Year', section: 'Sec B' }],
      'EXPLICIT_INST'
    );
    assert.deepEqual(Object.keys(treeExplicit), ['EXPLICIT_INST']);
  });
} finally {
  await testEnv.cleanup();
  await new Promise((r) => server.close(r));
}

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
