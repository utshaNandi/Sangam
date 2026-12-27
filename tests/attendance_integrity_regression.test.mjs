/**
 * Phase 3B-1A — Attendance Data Integrity Regression Suite (Authenticated Emulator Clients)
 *
 * Covers P3A-01 (bulk save atomicity & non-destructive error handling),
 * P3A-02 (transactional concurrent single-student attendance updates),
 * and P3A-03 (strict numeric period normalization).
 *
 * Run with disposable local Firestore Emulator:
 *   node_modules\.bin\firebase emulators:exec --only firestore --project demo-sangam-3b1a "node tests/attendance_integrity_regression.test.mjs"
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initializeTestEnvironment, assertFails } from '@firebase/rules-unit-testing';
import { doc, setDoc, getDoc, getDocs, collection, query, where } from 'firebase/firestore';
import {
  normalizeTeachingPeriod,
  generateSessionId,
  saveSingleStudentAttendance
} from '../src/services/attendanceService.js';
import { savePeriodAttendanceDirectForRulesTest as savePeriodAttendance } from './helpers/attendanceRulesTestHelper.mjs';

import {
  TEST_FIRESTORE_EMULATOR_HOST,
  TEST_FIRESTORE_EMULATOR_PORT,
  configureIsolatedTestEmulatorEnv
} from './helpers/emulatorTestSafety.mjs';

const TEST_EMU = configureIsolatedTestEmulatorEnv({ projectId: 'demo-sangam-3b1a', requireAuth: false });

const rules = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
const testEnv = await initializeTestEnvironment({
  projectId: TEST_EMU.projectId,
  firestore: { host: '127.0.0.1', port: TEST_FIRESTORE_EMULATOR_PORT, rules }
});

const INST = 'DEMO_INST';
const OTHER_INST = 'OTHER_INST';
const DEPT = 'Computer Science';
const YEAR = '2nd Year';
const SEC = 'Sec A';
const FAC1_UID = 'fac-int-1';
const FAC1_EMAIL = 'fac1@integrity.example.edu';
const FAC2_UID = 'fac-int-2';
const FAC2_EMAIL = 'fac2@integrity.example.edu';
const OTHER_FAC_UID = 'fac-other-1';
const OTHER_FAC_EMAIL = 'otherfac@integrity.example.edu';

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

async function seedFixture({ studentCount = 6 } = {}) {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'authorized_staff', FAC1_EMAIL), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'authorized_staff', FAC2_EMAIL), { role: 'faculty', authorized: true });
    await setDoc(doc(db, 'authorized_staff', OTHER_FAC_EMAIL), { role: 'faculty', authorized: true });

    await setDoc(doc(db, 'users', FAC1_UID), {
      uid: FAC1_UID, email: FAC1_EMAIL, name: 'Faculty One', role: 'faculty',
      status: 'active', department: DEPT, institution: INST, createdAt: '2026-01-01T00:00:00.000Z'
    });
    await setDoc(doc(db, 'users', FAC2_UID), {
      uid: FAC2_UID, email: FAC2_EMAIL, name: 'Faculty Two (Unallocated)', role: 'faculty',
      status: 'active', department: DEPT, institution: INST, createdAt: '2026-01-01T00:00:00.000Z'
    });
    await setDoc(doc(db, 'users', OTHER_FAC_UID), {
      uid: OTHER_FAC_UID, email: OTHER_FAC_EMAIL, name: 'Other Inst Faculty', role: 'faculty',
      status: 'active', department: DEPT, institution: OTHER_INST, createdAt: '2026-01-01T00:00:00.000Z'
    });

    await setDoc(doc(db, 'teacher_allocations', `${FAC1_UID}_${DEPT}_${YEAR}_${SEC}`), {
      teacherUid: FAC1_UID, institution: INST, department: DEPT, year: YEAR, section: SEC,
      authorized: true, createdAt: '2026-01-01T00:00:00.000Z'
    });
    await setDoc(doc(db, 'teacher_allocations', `${OTHER_FAC_UID}_${DEPT}_${YEAR}_${SEC}`), {
      teacherUid: OTHER_FAC_UID, institution: OTHER_INST, department: DEPT, year: YEAR, section: SEC,
      authorized: true, createdAt: '2026-01-01T00:00:00.000Z'
    });

    for (let i = 1; i <= studentCount; i++) {
      const uid = `stu-${String(i).padStart(3, '0')}`;
      await setDoc(doc(db, 'users', uid), {
        uid, email: `${uid}@integrity.example.edu`, name: `Student ${i}`, role: 'student',
        status: 'active', department: DEPT, year: YEAR, section: SEC, institution: INST,
        createdAt: '2026-01-01T00:00:00.000Z'
      });
    }
  });
}

const getFac1Db = () => testEnv.authenticatedContext(FAC1_UID, { email: FAC1_EMAIL }).firestore();
const getFac2Db = () => testEnv.authenticatedContext(FAC2_UID, { email: FAC2_EMAIL }).firestore();
const getOtherFacDb = () => testEnv.authenticatedContext(OTHER_FAC_UID, { email: OTHER_FAC_EMAIL }).firestore();

const baseInfo = (date = '2026-12-20', period = 1) => ({
  institution: INST, department: DEPT, year: YEAR, section: SEC, date, period
});

console.log('\n=== Phase 3B-1A Attendance Integrity Regression Tests ===\n');

try {
  await test('1. Normal bulk attendance creation saves records and matching session totals', async () => {
    await seedFixture({ studentCount: 5 });
    const db = getFac1Db();
    const info = baseInfo('2026-12-20', 1);
    const sid = await savePeriodAttendance({
      sessionInfo: info,
      studentStatuses: {
        'stu-001': { status: 'Present', name: 'Student 1' },
        'stu-002': { status: 'Absent', name: 'Student 2' },
        'stu-003': { status: 'Present', name: 'Student 3' }
      },
      teacherUid: FAC1_UID
    }, db);

    const sSnap = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(sSnap.exists(), true);
    assert.equal(sSnap.data().presentCount, 2);
    assert.equal(sSnap.data().absentCount, 1);
    assert.equal(sSnap.data().totalStudents, 3);
    assert.equal(typeof sSnap.data().period, 'number');
  });

  await test('2. Editing previously saved bulk attendance updates statuses and preserves metadata', async () => {
    await seedFixture({ studentCount: 4 });
    const db = getFac1Db();
    const info = baseInfo('2026-12-20', 2);
    const sid = await savePeriodAttendance({
      sessionInfo: info,
      studentStatuses: {
        'stu-001': { status: 'Present', name: 'Student 1', roll: 'R01' },
        'stu-002': { status: 'Present', name: 'Student 2', roll: 'R02' }
      },
      teacherUid: FAC1_UID
    }, db);

    // Edit omitting name/roll (merge must preserve existing metadata and satisfy affectedKeys)
    await savePeriodAttendance({
      sessionInfo: info,
      studentStatuses: {
        'stu-001': { status: 'Absent' },
        'stu-002': { status: 'Present' }
      },
      teacherUid: FAC1_UID
    }, db);

    const r1 = await getDoc(doc(db, 'attendance_records', `${sid}_stu-001`));
    const sSnap = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(r1.data().status, 'Absent');
    assert.equal(r1.data().studentName, 'Student 1');
    assert.equal(r1.data().studentRoll, 'R01');
    assert.equal(sSnap.data().presentCount, 1);
    assert.equal(sSnap.data().absentCount, 1);
    assert.equal(sSnap.data().totalStudents, 2);
  });

  await test('3. Concurrent single-student updates to different students keep exact totals', async () => {
    await seedFixture({ studentCount: 5 });
    const db = getFac1Db();
    const info = baseInfo('2026-12-21', 1);
    const sid = await savePeriodAttendance({
      sessionInfo: info,
      studentStatuses: {
        'stu-001': { status: 'Absent', name: 'Student 1' },
        'stu-002': { status: 'Absent', name: 'Student 2' },
        'stu-003': { status: 'Absent', name: 'Student 3' }
      },
      teacherUid: FAC1_UID
    }, db);

    await Promise.all([
      saveSingleStudentAttendance({ sessionInfo: info, studentUid: 'stu-001', status: 'Present', teacherUid: FAC1_UID }, db),
      saveSingleStudentAttendance({ sessionInfo: info, studentUid: 'stu-002', status: 'Present', teacherUid: FAC1_UID }, db),
      saveSingleStudentAttendance({ sessionInfo: info, studentUid: 'stu-003', status: 'Present', teacherUid: FAC1_UID }, db)
    ]);

    const sSnap = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(sSnap.data().presentCount, 3);
    assert.equal(sSnap.data().absentCount, 0);
    assert.equal(sSnap.data().totalStudents, 3);
  });

  await test('4. Concurrent single-student updates to the same student converge cleanly', async () => {
    await seedFixture({ studentCount: 2 });
    const db = getFac1Db();
    const info = baseInfo('2026-12-21', 2);
    const sid = await savePeriodAttendance({
      sessionInfo: info,
      studentStatuses: {
        'stu-001': { status: 'Absent', name: 'Student 1' }
      },
      teacherUid: FAC1_UID
    }, db);

    await Promise.all([
      saveSingleStudentAttendance({ sessionInfo: info, studentUid: 'stu-001', status: 'Present', teacherUid: FAC1_UID }, db),
      saveSingleStudentAttendance({ sessionInfo: info, studentUid: 'stu-001', status: 'Present', teacherUid: FAC1_UID }, db)
    ]);

    const rSnap = await getDoc(doc(db, 'attendance_records', `${sid}_stu-001`));
    const sSnap = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(rSnap.data().status, 'Present');
    assert.equal(sSnap.data().presentCount, 1);
    assert.equal(sSnap.data().absentCount, 0);
    assert.equal(sSnap.data().totalStudents, 1);
  });

  await test('5. Duplicate identical single-student and bulk submissions never double count', async () => {
    await seedFixture({ studentCount: 3 });
    const db = getFac1Db();
    const info = baseInfo('2026-12-21', 3);
    const sid = await savePeriodAttendance({
      sessionInfo: info,
      studentStatuses: {
        'stu-001': { status: 'Present', name: 'Student 1' },
        'stu-002': { status: 'Absent', name: 'Student 2' }
      },
      teacherUid: FAC1_UID
    }, db);

    await saveSingleStudentAttendance({ sessionInfo: info, studentUid: 'stu-001', status: 'Present', teacherUid: FAC1_UID }, db);
    await saveSingleStudentAttendance({ sessionInfo: info, studentUid: 'stu-002', status: 'Absent', teacherUid: FAC1_UID }, db);
    await savePeriodAttendance({
      sessionInfo: info,
      studentStatuses: {
        'stu-001': { status: 'Present', name: 'Student 1' },
        'stu-002': { status: 'Absent', name: 'Student 2' }
      },
      teacherUid: FAC1_UID
    }, db);

    const sSnap = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(sSnap.data().presentCount, 1);
    assert.equal(sSnap.data().absentCount, 1);
    assert.equal(sSnap.data().totalStudents, 2);
  });

  await test('6. Single-student update ignores stale caller-supplied allStudentStatuses', async () => {
    await seedFixture({ studentCount: 3 });
    const db = getFac1Db();
    const info = baseInfo('2026-12-21', 4);
    const sid = await savePeriodAttendance({
      sessionInfo: info,
      studentStatuses: {
        'stu-001': { status: 'Present', name: 'Student 1' },
        'stu-002': { status: 'Present', name: 'Student 2' }
      },
      teacherUid: FAC1_UID
    }, db);

    // Caller passes stale/wrong allStudentStatuses; transaction must read authoritative Firestore state
    await saveSingleStudentAttendance({
      sessionInfo: info,
      studentUid: 'stu-001',
      status: 'Absent',
      teacherUid: FAC1_UID,
      allStudentStatuses: { 'stu-001': 'Absent', 'stu-002': 'Absent', 'stu-003': 'Absent' }
    }, db);

    const sSnap = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(sSnap.data().presentCount, 1);
    assert.equal(sSnap.data().absentCount, 1);
    assert.equal(sSnap.data().totalStudents, 2);
  });

  await test('7. Simulated failure during bulk saving fails cleanly without deleting or partially saving', async () => {
    await seedFixture({ studentCount: 4 });
    const db = getFac1Db();
    const info = baseInfo('2026-12-22', 1);
    const sid = generateSessionId(info);

    // Mark stu-003 pending_approval so write fails rule validation
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', 'stu-003'), {
        uid: 'stu-003', email: 'stu-003@integrity.example.edu', name: 'Student 3', role: 'student',
        status: 'pending_approval', department: DEPT, year: YEAR, section: SEC, institution: INST,
        createdAt: '2026-01-01T00:00:00.000Z'
      });
    });

    await assert.rejects(
      () => savePeriodAttendance({
        sessionInfo: info,
        studentStatuses: {
          'stu-001': { status: 'Present', name: 'Student 1' },
          'stu-002': { status: 'Present', name: 'Student 2' },
          'stu-003': { status: 'Present', name: 'Student 3' }
        },
        teacherUid: FAC1_UID
      }, db),
      (err) => {
        assert.equal(err.committedRecordCount, 0);
        assert.equal(err.message.includes('Partial records were reverted'), false);
        return true;
      }
    );

    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const q = query(collection(ctx.firestore(), 'attendance_records'), where('sessionId', '==', sid));
      assert.equal((await getDocs(q)).size, 0);
      assert.equal((await getDoc(doc(ctx.firestore(), 'attendance_sessions', sid))).exists(), false);
    });
  });

  await test('8. Previously saved attendance is preserved untouched when a subsequent bulk save fails', async () => {
    await seedFixture({ studentCount: 3 });
    const db = getFac1Db();
    const info = baseInfo('2026-12-22', 2);
    const sid = await savePeriodAttendance({
      sessionInfo: info,
      studentStatuses: {
        'stu-001': { status: 'Present', name: 'Student 1' },
        'stu-002': { status: 'Absent', name: 'Student 2' }
      },
      teacherUid: FAC1_UID
    }, db);

    // Next save includes an unauthorized student (pending_approval) -> must fail without deleting stu-001/stu-002
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'users', 'stu-003'), {
        uid: 'stu-003', email: 'stu-003@integrity.example.edu', name: 'Student 3', role: 'student',
        status: 'pending_approval', department: DEPT, year: YEAR, section: SEC, institution: INST,
        createdAt: '2026-01-01T00:00:00.000Z'
      });
    });

    await assert.rejects(() => savePeriodAttendance({
      sessionInfo: info,
      studentStatuses: {
        'stu-001': { status: 'Absent', name: 'Student 1' },
        'stu-002': { status: 'Present', name: 'Student 2' },
        'stu-003': { status: 'Present', name: 'Student 3' }
      },
      teacherUid: FAC1_UID
    }, db));

    const r1 = await getDoc(doc(db, 'attendance_records', `${sid}_stu-001`));
    const r2 = await getDoc(doc(db, 'attendance_records', `${sid}_stu-002`));
    const sSnap = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(r1.exists(), true);
    assert.equal(r1.data().status, 'Present');
    assert.equal(r2.exists(), true);
    assert.equal(r2.data().status, 'Absent');
    assert.equal(sSnap.data().presentCount, 1);
    assert.equal(sSnap.data().absentCount, 1);
  });

  await test('9. Large class (>20 direct reads) surfaces Firestore rules limit honestly without truncation', async () => {
    await seedFixture({ studentCount: 25 });
    const db = getFac1Db();
    const info = baseInfo('2026-12-22', 3);
    const sid = generateSessionId(info);
    const statuses = {};
    for (let i = 1; i <= 25; i++) {
      statuses[`stu-${String(i).padStart(3, '0')}`] = { status: 'Present', name: `Student ${i}` };
    }

    await assert.rejects(
      () => savePeriodAttendance({ sessionInfo: info, studentStatuses: statuses, teacherUid: FAC1_UID }, db),
      (err) => {
        assert.equal(err.code, 'permission-denied');
        assert.match(err.originalError?.message || '', /1000 expressions|Service call error/);
        assert.equal(err.committedRecordCount, 0);
        return true;
      }
    );

    // Zero partial records persisted
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const q = query(collection(ctx.firestore(), 'attendance_records'), where('sessionId', '==', sid));
      assert.equal((await getDocs(q)).size, 0);
    });
  });

  await test('10. Numeric and clean numeric-string periods persist as JS numbers', async () => {
    await seedFixture({ studentCount: 2 });
    const db = getFac1Db();
    assert.equal(normalizeTeachingPeriod(2), 2);
    assert.equal(normalizeTeachingPeriod('2'), 2);
    assert.equal(normalizeTeachingPeriod(' 7 '), 7);

    const sid = await savePeriodAttendance({
      sessionInfo: baseInfo('2026-12-22', '6'),
      studentStatuses: { 'stu-001': { status: 'Present', name: 'Student 1' } },
      teacherUid: FAC1_UID
    }, db);
    const r = await getDoc(doc(db, 'attendance_records', `${sid}_stu-001`));
    const s = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.strictEqual(r.data().period, 6);
    assert.strictEqual(s.data().period, 6);

    const sid2 = generateSessionId(baseInfo('2026-12-22', '8'));
    await saveSingleStudentAttendance({
      sessionInfo: baseInfo('2026-12-22', '8'),
      studentUid: 'stu-002', status: 'Absent', studentName: 'Student 2', teacherUid: FAC1_UID
    }, db);
    const r2 = await getDoc(doc(db, 'attendance_records', `${sid2}_stu-002`));
    const s2 = await getDoc(doc(db, 'attendance_sessions', sid2));
    assert.strictEqual(r2.data().period, 8);
    assert.strictEqual(s2.data().period, 8);
  });

  await test('11. Invalid periods (break 5, floats, empty, booleans, junk, out-of-range) are rejected', async () => {
    for (const bad of [5, '5', 0, '0', 10, -1, 1.5, '1.5', '', '   ', null, undefined, true, false, '2a', NaN, Infinity]) {
      assert.throws(() => normalizeTeachingPeriod(bad), /period/i, `Expected rejection for ${String(bad)}`);
    }
    const db = getFac1Db();
    await assert.rejects(() => savePeriodAttendance({
      sessionInfo: baseInfo('2026-12-22', '5'),
      studentStatuses: { 'stu-001': { status: 'Present' } },
      teacherUid: FAC1_UID
    }, db), /lunch\/break/);
    await assert.rejects(() => saveSingleStudentAttendance({
      sessionInfo: baseInfo('2026-12-22', '2.5'),
      studentUid: 'stu-001', status: 'Present', teacherUid: FAC1_UID
    }, db), /Invalid teaching period/);
  });

  await test('12. Missing session with single-student update creates valid session with exact totals', async () => {
    await seedFixture({ studentCount: 2 });
    const db = getFac1Db();
    const info = baseInfo('2026-12-23', 1);
    const sid = generateSessionId(info);
    await saveSingleStudentAttendance({
      sessionInfo: info, studentUid: 'stu-001', status: 'Present', studentName: 'Student 1', teacherUid: FAC1_UID
    }, db);
    const s1 = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(s1.exists(), true);
    assert.equal(s1.data().presentCount, 1);
    assert.equal(s1.data().absentCount, 0);
    assert.equal(s1.data().totalStudents, 1);

    await saveSingleStudentAttendance({
      sessionInfo: info, studentUid: 'stu-002', status: 'Absent', studentName: 'Student 2', teacherUid: FAC1_UID
    }, db);
    const s2 = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(s2.data().presentCount, 1);
    assert.equal(s2.data().absentCount, 1);
    assert.equal(s2.data().totalStudents, 2);
  });

  await test('13. Inconsistent/zero counters fail safely instead of silently clamping with Math.max', async () => {
    await seedFixture({ studentCount: 2 });
    const info = baseInfo('2026-12-23', 2);
    const sid = generateSessionId(info);
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const adm = ctx.firestore();
      await setDoc(doc(adm, 'attendance_records', `${sid}_stu-001`), {
        sessionId: sid, institution: INST, department: DEPT, year: YEAR, section: SEC,
        date: '2026-12-23', period: 2, studentUid: 'stu-001', status: 'Absent',
        markedBy: FAC1_UID, markedAt: '2026-12-23T09:00:00.000Z'
      });
      await setDoc(doc(adm, 'attendance_sessions', sid), {
        sessionId: sid, institution: INST, department: DEPT, year: YEAR, section: SEC,
        date: '2026-12-23', period: 2, markedBy: FAC1_UID, markedAt: '2026-12-23T09:00:00.000Z',
        presentCount: 0, absentCount: 0, totalStudents: 0 // deliberately corrupted
      });
    });

    const db = getFac1Db();
    await assert.rejects(
      () => saveSingleStudentAttendance({ sessionInfo: info, studentUid: 'stu-001', status: 'Present', teacherUid: FAC1_UID }, db),
      (err) => err.code === 'ATTENDANCE_TOTALS_INCONSISTENT'
    );
    // Original record & session remain unmodified (no concealed corruption)
    const r = await getDoc(doc(db, 'attendance_records', `${sid}_stu-001`));
    const s = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(r.data().status, 'Absent');
    assert.equal(s.data().totalStudents, 0);
  });

  await test('14. Cross-institution faculty cannot write attendance for DEMO_INST class', async () => {
    await seedFixture({ studentCount: 2 });
    const otherDb = getOtherFacDb();
    await assertFails(savePeriodAttendance({
      sessionInfo: baseInfo('2026-12-23', 3),
      studentStatuses: { 'stu-001': { status: 'Present', name: 'Student 1' } },
      teacherUid: OTHER_FAC_UID
    }, otherDb));
    await assertFails(saveSingleStudentAttendance({
      sessionInfo: baseInfo('2026-12-23', 3),
      studentUid: 'stu-001', status: 'Present', teacherUid: OTHER_FAC_UID
    }, otherDb));
  });

  await test('15. Unallocated same-institution faculty cannot write attendance', async () => {
    await seedFixture({ studentCount: 2 });
    const fac2Db = getFac2Db();
    await assertFails(savePeriodAttendance({
      sessionInfo: baseInfo('2026-12-23', 4),
      studentStatuses: { 'stu-001': { status: 'Present', name: 'Student 1' } },
      teacherUid: FAC2_UID
    }, fac2Db));
    await assertFails(saveSingleStudentAttendance({
      sessionInfo: baseInfo('2026-12-23', 4),
      studentUid: 'stu-001', status: 'Present', teacherUid: FAC2_UID
    }, fac2Db));
  });

  await test('16. Legacy attendance record without session doc fails safely requiring reconciliation', async () => {
    await seedFixture({ studentCount: 2 });
    const info = baseInfo('2026-12-23', 6);
    const sid = generateSessionId(info);
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'attendance_records', `${sid}_stu-001`), {
        sessionId: sid, institution: INST, department: DEPT, year: YEAR, section: SEC,
        date: '2026-12-23', period: 6, studentUid: 'stu-001', status: 'Absent',
        studentName: 'Legacy Name', markedBy: FAC1_UID, markedAt: '2026-12-23T09:00:00.000Z'
      });
    });

    const db = getFac1Db();
    await assert.rejects(
      () => saveSingleStudentAttendance({ sessionInfo: info, studentUid: 'stu-001', status: 'Present', teacherUid: FAC1_UID }, db),
      (err) => err.code === 'SESSION_MISSING_REQUIRES_RECONCILIATION'
    );
    const r = await getDoc(doc(db, 'attendance_records', `${sid}_stu-001`));
    const s = await getDoc(doc(db, 'attendance_sessions', sid));
    assert.equal(r.data().status, 'Absent');
    assert.equal(r.data().studentName, 'Legacy Name');
    assert.equal(s.exists(), false);
  });
} finally {
  await testEnv.cleanup();
}

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
