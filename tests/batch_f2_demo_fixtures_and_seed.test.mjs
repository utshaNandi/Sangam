/**
 * Batch F2 — Synthetic Fixtures, Mock Google Drive, Seeding, Reset & Rules Tests
 *
 * Run standalone for unit/safety tests:
 *   node tests/batch_f2_demo_fixtures_and_seed.test.mjs
 *
 * Run with isolated disposable test emulators (127.0.0.1:19099 / 127.0.0.1:18080, demo-sangam-test):
 *   npm run test:emulators
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  DEMO_INSTITUTION,
  DEMO_DEFAULT_PASSWORD,
  DEMO_ACCOUNTS,
  buildDemoDataset
} from '../scripts/fixtures/demoAcademicData.mjs';

import {
  MockGoogleDriveAdapter,
  DEMO_SAMPLE_PDF_PATH,
  sanitizeMockFileName
} from '../scripts/demo_drive_adapter.mjs';

import {
  assertSafeDemoScriptEnv,
  seedDemoData,
  seedDemoDatasetIntoTargets
} from '../scripts/seed_demo_data.mjs';

import {
  resetDemoData,
  resetDemoDatasetForTargets
} from '../scripts/reset_demo_data.mjs';
import { validatePdfFile } from '../server/utils/fileValidation.js';

const WITH_EMULATORS = process.argv.includes('--with-emulators');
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

const VALID_DEMO_ENV = {
  NODE_ENV: 'development',
  SANGAM_DEMO_MODE: 'true',
  FIREBASE_PROJECT_ID: 'demo-sangam-local',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
};

console.log(`\n=== Batch F2 Demo Fixtures, Mock Drive & Seed Tests (${WITH_EMULATORS ? 'with emulators' : 'unit/safety'}) ===\n`);

await test('1. Synthetic accounts cover required roles with fictional reserved-domain emails', () => {
  const directors = DEMO_ACCOUNTS.filter((a) => a.role === 'director' && a.status === 'active');
  const faculty = DEMO_ACCOUNTS.filter((a) => a.role === 'faculty' && a.status === 'active');
  const students = DEMO_ACCOUNTS.filter((a) => a.role === 'student' && a.status === 'active');
  const pendingStudents = DEMO_ACCOUNTS.filter((a) => a.role === 'student' && a.status === 'pending_approval');
  const pendingFaculty = DEMO_ACCOUNTS.filter((a) => a.role === 'faculty' && a.status === 'pending_approval');

  assert.equal(directors.length, 1);
  assert.equal(faculty.length, 3);
  assert.equal(students.length, 12);
  assert.equal(pendingStudents.length, 1);
  assert.equal(pendingFaculty.length, 1);
  assert.equal(DEMO_ACCOUNTS.length, 18);

  const uidSet = new Set();
  const emailSet = new Set();
  for (const a of DEMO_ACCOUNTS) {
    assert.equal(a.institution, DEMO_INSTITUTION);
    assert.ok(a.email.endsWith('@sangam-demo.example.edu'), `Expected reserved domain for ${a.email}`);
    assert.equal(uidSet.has(a.uid), false, `Duplicate uid ${a.uid}`);
    assert.equal(emailSet.has(a.email), false, `Duplicate email ${a.email}`);
    uidSet.add(a.uid);
    emailSet.add(a.email);
  }
  assert.equal(DEMO_INSTITUTION, 'DEMO_INST');
});

await test('2. Synthetic academic dataset maintains valid cross-collection relationships and invariants', () => {
  const { collections } = buildDemoDataset({ now: new Date('2026-12-25T09:00:00.000Z') });
  const userIds = new Set(collections.users.map((u) => u.id));
  const subjectIds = new Set(collections.subjects.map((s) => s.id));
  const assignmentIds = new Set(collections.assignments.map((a) => a.id));
  const sessionMap = new Map(collections.attendance_sessions.map((s) => [s.id, s.data]));

  // Pending faculty MUST NOT be in authorized_staff or authorized_roles
  const staffIds = new Set(collections.authorized_staff.map((d) => d.id));
  assert.equal(staffIds.has('pending.faculty@sangam-demo.example.edu'), false);
  assert.equal(staffIds.has('director@sangam-demo.example.edu'), true);

  // Every allocation points to an active faculty user and matches doc ID convention
  for (const alloc of collections.teacher_allocations) {
    assert.ok(userIds.has(alloc.data.teacherUid));
    assert.equal(alloc.data.institution, DEMO_INSTITUTION);
    assert.equal(alloc.id, `${alloc.data.teacherUid}_${alloc.data.department}_${alloc.data.year}_${alloc.data.section}`);
  }

  // Empty/unallocated faculty demo-fac-003 has zero allocations
  assert.equal(
    collections.teacher_allocations.some((a) => a.data.teacherUid === 'demo-fac-003'),
    false
  );

  // Every attendance session satisfies present + absent == total, valid period
  const validPeriods = new Set([1, 2, 3, 4, 6, 7, 8, 9]);
  for (const sess of collections.attendance_sessions) {
    assert.equal(sess.data.presentCount + sess.data.absentCount, sess.data.totalStudents);
    assert.ok(validPeriods.has(sess.data.period));
    assert.ok(userIds.has(sess.data.markedBy));
  }

  // Every attendance record matches its session and student
  for (const rec of collections.attendance_records) {
    assert.ok(sessionMap.has(rec.data.sessionId));
    assert.ok(userIds.has(rec.data.studentUid));
    assert.equal(rec.id, `${rec.data.sessionId}_${rec.data.studentUid}`);
  }

  // Timetables follow exact ID schema and valid teacher references (or intentionally empty)
  for (const slot of collections.timetables) {
    const d = slot.data;
    assert.equal(slot.id, `${d.institution}_${d.department}_${d.year}_${d.section}_${d.day}_P${d.period}`);
    if (d.teacherUid) assert.ok(userIds.has(d.teacherUid));
  }

  // Submissions link to valid assignment & student
  for (const sub of collections.submissions) {
    assert.ok(assignmentIds.has(sub.data.assignmentId));
    assert.ok(userIds.has(sub.data.studentUid));
    assert.equal(sub.id, `${sub.data.assignmentId}_${sub.data.studentUid}`);
  }

  // Study materials link to valid subject & teacher; includes at least 1 draft
  assert.ok(collections.study_materials.some((m) => m.data.isPublished === false));
  for (const mat of collections.study_materials) {
    assert.ok(subjectIds.has(mat.data.subjectId));
    assert.ok(userIds.has(mat.data.teacherUid));
  }

  // Announcements cover all 4 scope types
  const scopes = new Set(collections.announcements.map((a) => a.data.scopeType));
  assert.deepEqual([...scopes].sort(), ['branch', 'institution', 'section', 'year']);

  // Drive connected for demo-fac-001, disconnected for demo-fac-002
  const driveIds = new Set(collections.faculty_storage_integrations.map((d) => d.id));
  assert.equal(driveIds.has('demo-fac-001'), true);
  assert.equal(driveIds.has('demo-fac-002'), false);
});

await test('3. Synthetic demo_sample.pdf passes validatePdfFile()', async () => {
  const stat = fs.statSync(DEMO_SAMPLE_PDF_PATH);
  assert.ok(stat.size > 100);
  const res = await validatePdfFile({
    path: DEMO_SAMPLE_PDF_PATH,
    originalname: 'demo_sample.pdf',
    mimetype: 'application/pdf',
    size: stat.size
  });
  assert.ok(res);
});

await test('4. MockGoogleDriveAdapter supports full lifecycle offline and blocks traversal/escapes', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-mock-drive-'));
  try {
    const adapter = new MockGoogleDriveAdapter({
      rootDir: sandbox,
      env: { NODE_ENV: 'test' }
    });

    assert.equal(adapter.getStatus('demo-fac-001').connected, false);
    const conn = adapter.connect('demo-fac-001', { accountEmail: 'ananya.demo@sangam-demo.example.edu' });
    assert.equal(conn.status, 'connected');
    assert.equal(adapter.getStatus('demo-fac-001').connected, true);

    const folder = adapter.createFolder('demo-fac-001', 'CS201 Notes', { folderId: 'folder_cs201' });
    assert.equal(folder.id, 'folder_cs201');

    const pdfBuf = fs.readFileSync(DEMO_SAMPLE_PDF_PATH);
    const uploaded = adapter.uploadFile('demo-fac-001', {
      fileName: 'lecture1.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuf,
      folderId: folder.id
    });
    assert.ok(uploaded.id.startsWith('mock_file_'));

    const listed = adapter.listFiles('demo-fac-001', { folderId: folder.id });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, 'lecture1.pdf');

    const dl = adapter.downloadFile('demo-fac-001', uploaded.id);
    assert.equal(Buffer.compare(dl.buffer, pdfBuf), 0);

    // Other teacher cannot access demo-fac-001's file
    assert.throws(() => adapter.downloadFile('demo-fac-002', uploaded.id), /not found/);

    const del = adapter.deleteFile('demo-fac-001', uploaded.id);
    assert.equal(del.deleted, true);
    assert.equal(adapter.listFiles('demo-fac-001').length, 0);

    const disc = adapter.disconnect('demo-fac-001');
    assert.equal(disc.disconnected, true);
    assert.equal(adapter.getStatus('demo-fac-001').connected, false);

    // Seed sample PDF idempotently
    const s1 = adapter.seedSamplePdf('demo-fac-001', { fileId: 'mock_sample_1', fileName: 'sample.pdf' });
    const s2 = adapter.seedSamplePdf('demo-fac-001', { fileId: 'mock_sample_1', fileName: 'sample.pdf' });
    assert.equal(s1.created, true);
    assert.equal(s2.created, false);

    // Path traversal & unsafe filenames blocked
    for (const bad of ['../secret.pdf', '..\\secret.pdf', '%2e%2e/secret.pdf', 'C:\\Windows\\win.ini', 'a/b.pdf', 'bad\0.pdf']) {
      assert.throws(() => sanitizeMockFileName(bad), /MOCK DRIVE SECURITY ERROR/);
    }
    assert.throws(() => adapter.downloadFile('../evil', 'mock_sample_1'), /MOCK DRIVE SECURITY ERROR/);
    assert.throws(() => adapter.downloadFile('demo-fac-001', '../../etc/passwd'), /MOCK DRIVE SECURITY ERROR/);

    // Sandbox root outside permitted demo dir rejected in non-test mode
    assert.throws(
      () => new MockGoogleDriveAdapter({ rootDir: os.tmpdir(), env: { ...VALID_DEMO_ENV } }),
      /MOCK DRIVE SECURITY ERROR/
    );
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

await test('5. seed/reset safety gate rejects prod configs, wrong ports, and ADC creds', async () => {
  const validated = assertSafeDemoScriptEnv(VALID_DEMO_ENV);
  assert.equal(validated.projectId, 'demo-sangam-local');

  const badEnvs = [
    { ...VALID_DEMO_ENV, SANGAM_DEMO_MODE: 'false' },
    { ...VALID_DEMO_ENV, NODE_ENV: 'production' },
    { ...VALID_DEMO_ENV, VERCEL: '1' },
    { ...VALID_DEMO_ENV, FIREBASE_PROJECT_ID: 'sangam-30ac8' },
    { ...VALID_DEMO_ENV, FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9999' },
    { ...VALID_DEMO_ENV, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8888' },
    { ...VALID_DEMO_ENV, FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' },
    { ...VALID_DEMO_ENV, USE_LOCAL_ADC: 'true' },
    { ...VALID_DEMO_ENV, GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json' },
    { ...VALID_DEMO_ENV, GOOGLE_CLOUD_PROJECT: 'sangam-30ac8' }
  ];
  for (const env of badEnvs) {
    assert.throws(() => assertSafeDemoScriptEnv(env), /DEMO ISOLATION ERROR/);
  }

  // Unreachable emulator fails closed before writing or clearing
  const failingFetch = async () => { throw new Error('ECONNREFUSED'); };
  await assert.rejects(
    () => seedDemoData({ env: VALID_DEMO_ENV, fetchImpl: failingFetch }),
    /not reachable/
  );
  await assert.rejects(
    () => resetDemoData({ env: VALID_DEMO_ENV, fetchImpl: failingFetch }),
    /not reachable/
  );
});

await test('6. SimilarityEngine hard-disables external AI in demo mode even with stray Gemini env vars', () => {
  const serverUrl = pathToFileURL(path.join(process.cwd(), 'server.js')).href;
  const pdfPath = path.resolve(DEMO_SAMPLE_PDF_PATH);
  const script = `
    import { SimilarityEngine } from '${serverUrl}';
    const engine = new SimilarityEngine();
    try {
      await engine.analyze(${JSON.stringify(pdfPath)}, ${JSON.stringify(pdfPath)});
      console.log('UNEXPECTED_SUCCESS');
      process.exit(1);
    } catch (err) {
      console.log(JSON.stringify({ statusCode: err.statusCode, code: err.code }));
    }
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      NODE_ENV: 'test',
      SANGAM_DEMO_MODE: 'true',
      FIREBASE_PROJECT_ID: 'demo-sangam-local',
      FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      ENABLE_EXTERNAL_AI_SIMILARITY: 'true',
      GEMINI_API_KEY: 'fake-key-should-be-ignored',
      GEMINI_MODEL: 'gemini-fake'
    },
    encoding: 'utf8'
  });
  const parsed = JSON.parse(out.trim().split(/\r?\n/).pop());
  assert.equal(parsed.statusCode, 503);
  assert.equal(parsed.code, 'AI_DEMO_DISABLED');
});

if (WITH_EMULATORS) {
  const {
    TEST_EMULATOR_PROJECT_ID,
    TEST_AUTH_EMULATOR_HOST,
    TEST_FIRESTORE_EMULATOR_PORT,
    configureIsolatedTestEmulatorEnv,
    clearIsolatedTestEmulators,
    assertSafeTempSandboxDir
  } = await import('./helpers/emulatorTestSafety.mjs');
  const { initializeTestEnvironment, assertSucceeds, assertFails } = await import('@firebase/rules-unit-testing');
  const { doc, getDoc, setDoc } = await import('firebase/firestore');

  // Strict isolation: ALWAYS runs on disposable demo-sangam-test (19099/18080), NEVER demo-sangam-local (9099/8080)
  const TEST_EMU = configureIsolatedTestEmulatorEnv({
    projectId: TEST_EMULATOR_PROJECT_ID,
    requireAuth: true
  });
  const sandboxDrive = assertSafeTempSandboxDir(
    fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-f2-emu-drive-'))
  );

  // Import Admin SDK strictly AFTER isolated test env validation
  const { getAdminAuth, getAdminFirestore } = await import('../server/config/firebaseAdmin.js');
  const auth = getAdminAuth();
  const db = getAdminFirestore();

  try {
    await clearIsolatedTestEmulators({ projectId: TEST_EMU.projectId, clearAuth: true, clearFirestore: true });

    await test('7. First seed creates all 18 Auth users, Firestore docs, and Mock Drive PDFs', async () => {
      const res = await seedDemoDatasetIntoTargets({
        auth,
        db,
        projectId: TEST_EMU.projectId,
        env: process.env,
        mockDriveRoot: sandboxDrive
      });
      assert.equal(res.auth.created, 18);
      assert.equal(res.auth.skipped, 0);
      assert.ok(res.firestore.created > 70);
      assert.equal(res.mockDrive.filesCreated, 7);
    });

    await test('8. All 18 dummy Auth accounts authenticate successfully on isolated Auth Emulator (19099)', async () => {
      for (const acct of DEMO_ACCOUNTS) {
        const res = await fetch(
          `http://${TEST_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-api-key`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: acct.email,
              password: DEMO_DEFAULT_PASSWORD,
              returnSecureToken: true
            })
          }
        );
        const body = await res.json();
        assert.equal(res.ok, true, `Login failed for ${acct.email}: ${JSON.stringify(body)}`);
        assert.equal(body.localId, acct.uid);
      }
    });

    await test('9. Repeated seeding is idempotent and preserves developer edits (isolated test emulator)', async () => {
      await db.collection('announcements').doc('ann_demo_inst_001').update({ title: 'DEV CUSTOM TITLE' });

      const res = await seedDemoDatasetIntoTargets({
        auth,
        db,
        projectId: TEST_EMU.projectId,
        env: process.env,
        mockDriveRoot: sandboxDrive
      });
      assert.equal(res.auth.created, 0);
      assert.equal(res.auth.skipped, 18);
      assert.equal(res.firestore.created, 0);
      assert.ok(res.firestore.skipped > 70);
      assert.equal(res.mockDrive.filesCreated, 0);
      assert.equal(res.mockDrive.filesSkipped, 7);

      const snap = await db.collection('announcements').doc('ann_demo_inst_001').get();
      assert.equal(snap.data().title, 'DEV CUSTOM TITLE');
    });

    await test('10. Existing Firestore rules enforce RBAC, pending restrictions, and server-only lockdowns', async () => {
      const rules = fs.readFileSync(path.join(process.cwd(), 'firestore.rules'), 'utf8');
      const testEnv = await initializeTestEnvironment({
        projectId: TEST_EMU.projectId,
        firestore: { host: '127.0.0.1', port: TEST_FIRESTORE_EMULATOR_PORT, rules }
      });

      const dirDb = testEnv.authenticatedContext('demo-dir-001', { email: 'director@sangam-demo.example.edu' }).firestore();
      const fac1Db = testEnv.authenticatedContext('demo-fac-001', { email: 'ananya.demo@sangam-demo.example.edu' }).firestore();
      const stu1Db = testEnv.authenticatedContext('demo-stu-001', { email: 'student01@sangam-demo.example.edu' }).firestore();
      const pendStuDb = testEnv.authenticatedContext('demo-pend-stu-001', { email: 'pending.student@sangam-demo.example.edu' }).firestore();
      const pendFacDb = testEnv.authenticatedContext('demo-pend-fac-001', { email: 'pending.faculty@sangam-demo.example.edu' }).firestore();

      // Director reads users & timetables in DEMO_INST
      await assertSucceeds(getDoc(doc(dirDb, 'users', 'demo-stu-001')));
      await assertSucceeds(getDoc(doc(dirDb, 'timetables', 'DEMO_INST_Computer Science_2nd Year_Sec A_Monday_P1')));

      // Faculty reads own allocation and scoped timetable; blocked from other faculty's allocation & server-only collections
      await assertSucceeds(getDoc(doc(fac1Db, 'teacher_allocations', 'demo-fac-001_Computer Science_2nd Year_Sec A')));
      await assertSucceeds(getDoc(doc(fac1Db, 'timetables', 'DEMO_INST_Computer Science_2nd Year_Sec A_Monday_P1')));
      await assertFails(getDoc(doc(fac1Db, 'teacher_allocations', 'demo-fac-002_Computer Science_3rd Year_Sec A')));
      await assertFails(getDoc(doc(fac1Db, 'faculty_storage_integrations', 'demo-fac-001')));

      // Student reads own profile, own attendance, own class timetable; blocked from peer attendance, other section timetable & server-only collections
      await assertSucceeds(getDoc(doc(stu1Db, 'users', 'demo-stu-001')));
      await assertSucceeds(getDoc(doc(stu1Db, 'attendance_records', 'sess_demo_cs2a_d1_p1_demo-stu-001')));
      await assertSucceeds(getDoc(doc(stu1Db, 'timetables', 'DEMO_INST_Computer Science_2nd Year_Sec A_Monday_P1')));
      await assertFails(getDoc(doc(stu1Db, 'attendance_records', 'sess_demo_cs2a_d1_p1_demo-stu-002')));
      await assertFails(getDoc(doc(stu1Db, 'timetables', 'DEMO_INST_Computer Science_2nd Year_Sec B_Monday_P3')));
      await assertFails(getDoc(doc(stu1Db, 'assignments', 'asg_demo_cs2a_001')));
      await assertFails(getDoc(doc(stu1Db, 'announcements', 'ann_demo_inst_001')));
      await assertFails(getDoc(doc(stu1Db, 'study_materials', 'mat_demo_cs201_notes_001')));
      await assertFails(setDoc(doc(stu1Db, 'subjects', 'hack_sub'), { name: 'Nope' }));

      // Pending accounts can read ONLY their own profile
      await assertSucceeds(getDoc(doc(pendStuDb, 'users', 'demo-pend-stu-001')));
      await assertFails(getDoc(doc(pendStuDb, 'users', 'demo-stu-001')));
      await assertFails(getDoc(doc(pendStuDb, 'timetables', 'DEMO_INST_Computer Science_2nd Year_Sec A_Monday_P1')));
      await assertSucceeds(getDoc(doc(pendFacDb, 'users', 'demo-pend-fac-001')));
      await assertFails(getDoc(doc(pendFacDb, 'users', 'demo-stu-001')));
      await assertFails(getDoc(doc(pendFacDb, 'teacher_allocations', 'demo-fac-001_Computer Science_2nd Year_Sec A')));

      await testEnv.cleanup();
    });

    await test('11. Reset restores clean baseline and NEVER clears unrelated emulator projects (isolated 19099/18080)', async () => {
      // Seed a sentinel doc in an unrelated project inside the isolated test emulator on port 18080
      const sentinelUrl = `http://127.0.0.1:${TEST_FIRESTORE_EMULATOR_PORT}/v1/projects/other-project-sentinel/databases/(default)/documents/sentinel/keepme`;
      const createRes = await fetch(sentinelUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
        body: JSON.stringify({ fields: { intact: { booleanValue: true } } })
      });
      assert.equal(createRes.ok, true);

      const resetRes = await resetDemoDatasetForTargets({
        projectId: TEST_EMU.projectId,
        authEmulatorHost: TEST_AUTH_EMULATOR_HOST,
        firestoreEmulatorHost: `127.0.0.1:${TEST_FIRESTORE_EMULATOR_PORT}`,
        auth,
        db,
        env: process.env,
        mockDriveRoot: sandboxDrive,
        allowDefaultExportDelete: false
      });
      assert.equal(resetRes.reset, true);
      assert.equal(resetRes.seedResult.auth.created, 18);
      assert.equal(resetRes.seedResult.mockDrive.filesCreated, 7);

      // Verify developer edit from Test #9 is restored to original synthetic title
      const snap = await db.collection('announcements').doc('ann_demo_inst_001').get();
      assert.equal(snap.data().title, 'Welcome to Sangam Demo Semester');

      // Verify unrelated project sentinel doc is 100% untouched
      const checkRes = await fetch(sentinelUrl, {
        headers: { Authorization: 'Bearer owner' }
      });
      assert.equal(checkRes.ok, true);
      const sentinelBody = await checkRes.json();
      assert.equal(sentinelBody.fields?.intact?.booleanValue, true);

      // Clean up sentinel project strictly on isolated test port 18080
      await fetch(`http://127.0.0.1:${TEST_FIRESTORE_EMULATOR_PORT}/emulator/v1/projects/other-project-sentinel/databases/(default)/documents`, { method: 'DELETE' });
    });
  } finally {
    fs.rmSync(sandboxDrive, { recursive: true, force: true });
  }
}

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
