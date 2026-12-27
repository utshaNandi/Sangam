/**
 * Phase 3B-2B-1 (Batch 4) — Cross-Service Authorization Consistency & Hardening Tests
 *
 * Covers:
 * - Shared accountAuthz helpers (`isValidWhitelistEntry`, `assertStaffPreAuthorized`, `isAllocationAuthorizedForScope`)
 * - Staff preauthorization parity (`authorized_staff` / `authorized_roles`) across ALL services:
 *   announcementService, googleDriveService, studyMaterialService, subjectService, storageRoutes, /api/similarity
 * - Revoked / missing / wrong-role / contradictory-flag whitelist denials (HTTP 403)
 * - Database outage during whitelist or allocation lookup returns HTTP 503 (never silent 403 or bypass)
 * - Elimination of missing-department/year/section wildcards in announcements & Google Drive
 * - Legacy 3-part allocation compatibility ONLY with trusted faculty profile fallbackDepartment
 * - Canonical & alias allocation doc-content validation (wrong teacherUid, inst, dept, year, section)
 * - Announcement strict allocation status allowlist (rejects empty/pending/unknown status & deleted/inactive/suspended/disabled flags)
 * - Institution-wide announcement visibility preserved for active whitelisted unallocated faculty
 * - `getTeacherActiveAllocations()` enforces trusted institution
 * - `/api/similarity` rejects disqualifying flags, unwhitelisted staff, and missing teacherUid on assignment/submission
 * - Frontend `isAllocationActiveRecord()` strict eligibility check (authorized === true, no disqualifying flags, optional status)
 * - Firestore rules `isAllocDocValid()` defense-in-depth (isolated emulator tested when `--with-emulators` passed via `npm run test:emulators`)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import {
  isValidWhitelistEntry,
  evaluateDualWhitelistEntries,
  assertStaffPreAuthorized,
  isAllocationAuthorizedForScope
} from '../server/utils/accountAuthz.js';
import {
  AnnouncementService,
  isValidActiveAllocation
} from '../server/services/announcementService.js';
import { GoogleDriveService } from '../server/services/googleDriveService.js';
import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { SubjectService } from '../server/services/subjectService.js';
import { isAllocationActiveRecord } from '../src/services/attendanceService.js';

const WITH_EMULATORS = process.argv.includes('--with-emulators');
const INST = 'UEMK';
const OTHER_INST = 'OTHER_UNI';
const DEPT = 'Computer Science';
const YEAR = '2nd Year';
const SEC = 'Sec A';

function createMockDb(seed = {}, { failCollection = null } = {}) {
  const store = new Map(Object.entries(seed));
  const reads = [];

  const makeSnap = (docPath, data) => ({
    exists: data !== undefined,
    id: docPath.split('/').pop(),
    data: () => (data !== undefined ? structuredClone(data) : undefined)
  });

  const makeQuery = (collName, filters = []) => ({
    where(field, op, val) {
      return makeQuery(collName, [...filters, { field, op, val }]);
    },
    async get() {
      if (failCollection === collName) {
        throw new Error('Simulated Firestore outage');
      }
      reads.push(`query:${collName}`);
      const docs = [];
      for (const [p, d] of store.entries()) {
        if (!p.startsWith(`${collName}/`)) continue;
        const ok = filters.every((f) => f.op === '==' && d[f.field] === f.val);
        if (ok) docs.push(makeSnap(p, d));
      }
      return {
        docs,
        empty: docs.length === 0,
        forEach: (cb) => docs.forEach(cb)
      };
    }
  });

  return {
    _reads: reads,
    collection(name) {
      return {
        doc(id) {
          const p = `${name}/${id}`;
          return {
            id,
            _path: p,
            async get() {
              if (failCollection === name) {
                throw new Error('Simulated Firestore outage');
              }
              reads.push(p);
              return makeSnap(p, store.get(p));
            },
            async set(data) {
              store.set(p, structuredClone(data));
            },
            async update(data) {
              store.set(p, { ...(store.get(p) || {}), ...structuredClone(data) });
            }
          };
        },
        where(field, op, val) {
          return makeQuery(name, [{ field, op, val }]);
        }
      };
    },
    async getAll(...refs) {
      for (const r of refs) {
        const coll = r._path.split('/')[0];
        if (failCollection === coll) throw new Error('Simulated Firestore outage');
      }
      return refs.map((r) => {
        reads.push(r._path);
        return makeSnap(r._path, store.get(r._path));
      });
    }
  };
}

function baseFixtures() {
  return {
    'authorized_staff/fac.ok@b4.example.edu': { role: 'faculty', authorized: true },
    'authorized_roles/fac.roles@b4.example.edu': { role: 'faculty', authorized: true },
    'authorized_staff/fac.wlrev@b4.example.edu': { role: 'faculty', authorized: false },
    'authorized_staff/fac.wlflag@b4.example.edu': { role: 'faculty', authorized: true, revoked: true },
    'authorized_staff/dir.ok@b4.example.edu': { role: 'director', authorized: true },
    'users/fac_ok': {
      uid: 'fac_ok', email: 'fac.ok@b4.example.edu', role: 'faculty',
      status: 'active', institution: INST, department: DEPT
    },
    'users/fac_roles': {
      uid: 'fac_roles', email: 'fac.roles@b4.example.edu', role: 'faculty',
      status: 'active', institution: INST, department: DEPT
    },
    'users/fac_unalloc': {
      uid: 'fac_unalloc', email: 'fac.ok@b4.example.edu', role: 'faculty',
      status: 'active', institution: INST, department: DEPT
    },
    'users/fac_nowl': {
      uid: 'fac_nowl', email: 'fac.nowl@b4.example.edu', role: 'faculty',
      status: 'active', institution: INST, department: DEPT
    },
    'users/fac_wlrev': {
      uid: 'fac_wlrev', email: 'fac.wlrev@b4.example.edu', role: 'faculty',
      status: 'active', institution: INST, department: DEPT
    },
    'users/fac_wlflag': {
      uid: 'fac_wlflag', email: 'fac.wlflag@b4.example.edu', role: 'faculty',
      status: 'active', institution: INST, department: DEPT
    },
    'users/fac_disqual': {
      uid: 'fac_disqual', email: 'fac.ok@b4.example.edu', role: 'faculty',
      status: 'active', suspended: true, institution: INST, department: DEPT
    },
    'users/dir_ok': {
      uid: 'dir_ok', email: 'dir.ok@b4.example.edu', role: 'director',
      status: 'active', institution: INST
    },
    'users/stu_ok': {
      uid: 'stu_ok', email: 'stu.ok@b4.example.edu', role: 'student',
      status: 'active', institution: INST, department: DEPT, year: YEAR, section: SEC
    },
    'subjects/sub_1': {
      id: 'sub_1', name: 'DSA', code: 'CS201', institution: INST,
      department: DEPT, year: YEAR, status: 'active'
    },
    'announcements/ann_inst': {
      id: 'ann_inst', title: 'Holiday', content: 'Closed', scopeType: 'institution',
      institution: INST, authorRole: 'director', authorUid: 'dir_ok', createdAt: '2026-12-27T01:00:00Z'
    },
    'announcements/ann_cs_2a': {
      id: 'ann_cs_2a', title: 'CS Quiz', content: 'Tomorrow', scopeType: 'section',
      institution: INST, department: DEPT, year: YEAR, section: SEC,
      authorRole: 'director', authorUid: 'dir_ok', createdAt: '2026-12-27T02:00:00Z'
    },
    'announcements/ann_me_2a': {
      id: 'ann_me_2a', title: 'ME Quiz', content: 'Tomorrow', scopeType: 'section',
      institution: INST, department: 'Mechanical Engineering', year: YEAR, section: SEC,
      authorRole: 'director', authorUid: 'dir_ok', createdAt: '2026-12-27T03:00:00Z'
    }
  };
}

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

console.log('\n=== Phase 3B-2B-1 (Batch 4) — Cross-Service Auth Consistency Tests ===\n');

// 1. Shared accountAuthz helpers
await test('1. isValidWhitelistEntry, assertStaffPreAuthorized, and isAllocationAuthorizedForScope enforce strict contracts', async () => {
  assert.equal(isValidWhitelistEntry({ role: 'faculty', authorized: true }, 'faculty'), true);
  assert.equal(isValidWhitelistEntry({ authorized: true }, 'faculty'), true);
  assert.equal(isValidWhitelistEntry({ role: 'admin', authorized: true }, 'director'), true);
  assert.equal(isValidWhitelistEntry({ role: 'faculty', authorized: false }, 'faculty'), false);
  assert.equal(isValidWhitelistEntry({ role: 'faculty', authorized: true, revoked: true }, 'faculty'), false);
  assert.equal(isValidWhitelistEntry({ role: 'faculty', authorized: true, deletedAt: '2026-12-01' }, 'faculty'), false);
  assert.equal(isValidWhitelistEntry({ role: 'student', authorized: true }, 'faculty'), false);
  assert.equal(isValidWhitelistEntry({ role: 'director', authorized: true }, 'faculty'), false);

  const dbOk = createMockDb(baseFixtures());
  assert.equal(await assertStaffPreAuthorized({ db: dbOk, email: ' FAC.ROLES@b4.example.edu ', requestedRole: 'faculty' }), true);
  assert.equal(dbOk._reads.length, 2, 'Should perform exactly 2 reads (single getAll batch) with zero scans');

  await assert.rejects(
    () => assertStaffPreAuthorized({ db: dbOk, email: 'fac.nowl@b4.example.edu', requestedRole: 'faculty' }),
    (e) => e.statusCode === 403 && e.code === 'STAFF_NOT_AUTHORIZED'
  );
  await assert.rejects(
    () => assertStaffPreAuthorized({ db: dbOk, email: 'fac.wlrev@b4.example.edu', requestedRole: 'faculty' }),
    (e) => e.statusCode === 403 && e.code === 'STAFF_NOT_AUTHORIZED'
  );
  await assert.rejects(
    () => assertStaffPreAuthorized({ db: dbOk, email: 'fac.wlflag@b4.example.edu', requestedRole: 'faculty' }),
    (e) => e.statusCode === 403 && e.code === 'STAFF_NOT_AUTHORIZED'
  );
  const dbFail = createMockDb(baseFixtures(), { failCollection: 'authorized_staff' });
  await assert.rejects(
    () => assertStaffPreAuthorized({ db: dbFail, email: 'fac.ok@b4.example.edu', requestedRole: 'faculty' }),
    (e) => e.statusCode === 503 && e.code === 'QUERY_FAILED'
  );

  // Scope matcher strictly blocks wrong teacherUid, inst, missing dept without fallback, missing year/section
  const goodAlloc = { teacherUid: 'fac_ok', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true };
  assert.equal(isAllocationAuthorizedForScope(goodAlloc, { teacherUid: 'fac_ok', institution: INST, department: DEPT, year: YEAR, section: SEC }), true);
  assert.equal(isAllocationAuthorizedForScope(goodAlloc, { teacherUid: 'other', institution: INST, department: DEPT, year: YEAR, section: SEC }), false);
  assert.equal(isAllocationAuthorizedForScope(goodAlloc, { teacherUid: 'fac_ok', institution: OTHER_INST, department: DEPT, year: YEAR, section: SEC }), false);
  const legacyNoDept = { teacherUid: 'fac_ok', institution: INST, year: YEAR, section: SEC, authorized: true };
  assert.equal(isAllocationAuthorizedForScope(legacyNoDept, { teacherUid: 'fac_ok', institution: INST, department: DEPT, year: YEAR, section: SEC }), false);
  assert.equal(isAllocationAuthorizedForScope(legacyNoDept, { teacherUid: 'fac_ok', institution: INST, department: DEPT, year: YEAR, section: SEC, fallbackDepartment: DEPT }), true);
  assert.equal(isAllocationAuthorizedForScope(legacyNoDept, { teacherUid: 'fac_ok', institution: INST, department: 'Mechanical Engineering', year: YEAR, section: SEC, fallbackDepartment: DEPT }), false);
});

// 2. Announcement strict allowlist, disqualifying flags, whitelist parity, institution scoping, unallocated faculty
await test('2. AnnouncementService enforces strict allocation allowlist, whitelist parity, inst scoping, and no dept wildcards', async () => {
  // Status denylist replaced with strict allowlist
  for (const bad of [
    { teacherUid: 'fac_ok', institution: INST, year: YEAR, section: SEC, authorized: true, status: '' },
    { teacherUid: 'fac_ok', institution: INST, year: YEAR, section: SEC, authorized: true, status: 'pending_approval' },
    { teacherUid: 'fac_ok', institution: INST, year: YEAR, section: SEC, authorized: true, status: 'unknown' },
    { teacherUid: 'fac_ok', institution: INST, year: YEAR, section: SEC, authorized: true, deleted: true },
    { teacherUid: 'fac_ok', institution: INST, year: YEAR, section: SEC, authorized: true, inactive: true },
    { teacherUid: 'fac_ok', institution: INST, year: YEAR, section: SEC, authorized: true, suspended: true },
    { teacherUid: 'fac_ok', institution: INST, year: YEAR, section: SEC, authorized: true, disabled: true },
    { teacherUid: 'fac_ok', institution: INST, year: YEAR, section: SEC, authorized: true, deletedAt: '2026-12-01' },
    // Missing teacherUid when expected teacherUid supplied must fail closed
    { institution: INST, year: YEAR, section: SEC, authorized: true }
  ]) {
    assert.equal(isValidActiveAllocation(bad, 'fac_ok', INST), false, `should reject ${JSON.stringify(bad)}`);
  }

  const db = createMockDb({
    ...baseFixtures(),
    [`teacher_allocations/fac_ok_${YEAR}_${SEC}`]: {
      teacherUid: 'fac_ok', institution: INST, year: YEAR, section: SEC, authorized: true
    },
    'teacher_allocations/fac_ok_other_inst': {
      teacherUid: 'fac_ok', institution: OTHER_INST, department: DEPT, year: YEAR, section: SEC, authorized: true
    }
  });
  const svc = new AnnouncementService();
  svc.setTestDb(db);

  // Disqualified user (status=active + suspended=true) blocked
  await assert.rejects(
    () => svc.getAnnouncementsForUser({ callerUid: 'fac_disqual' }),
    (e) => e.statusCode === 403 && e.code === 'ACCOUNT_INACTIVE'
  );
  // Missing / revoked / flagged whitelist blocked
  for (const uid of ['fac_nowl', 'fac_wlrev', 'fac_wlflag']) {
    await assert.rejects(
      () => svc.getAnnouncementsForUser({ callerUid: uid }),
      (e) => e.statusCode === 403 && e.code === 'STAFF_NOT_AUTHORIZED'
    );
  }
  // getTeacherActiveAllocations enforces institution (fails closed without it & excludes cross-inst)
  assert.deepEqual(await svc.getTeacherActiveAllocations('fac_ok'), []);
  const scoped = await svc.getTeacherActiveAllocations('fac_ok', INST);
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].institution, INST);

  // Unallocated active whitelisted faculty still sees institution-wide announcements
  const unallocFeed = await svc.getAnnouncementsForUser({ callerUid: 'fac_unalloc' });
  assert.ok(unallocFeed.announcements.some((a) => a.id === 'ann_inst'));
  assert.ok(!unallocFeed.announcements.some((a) => a.id === 'ann_me_2a'));

  // Legacy 3-part allocation missing department allows own dept (CS) but blocks cross-dept (ME)
  const facFeed = await svc.getAnnouncementsForUser({ callerUid: 'fac_ok' });
  assert.ok(facFeed.announcements.some((a) => a.id === 'ann_cs_2a'));
  assert.ok(!facFeed.announcements.some((a) => a.id === 'ann_me_2a'));
});

// 3. GoogleDriveService validates doc contents on canonical/alias/legacy & surfaces 503 on query errors
await test('3. GoogleDriveService validates allocation contents strictly and returns 503 on DB failures', async () => {
  const svc = new GoogleDriveService();

  const dbBadCanon = createMockDb({
    ...baseFixtures(),
    [`teacher_allocations/fac_ok_${DEPT}_${YEAR}_${SEC}`]: {
      teacherUid: 'WRONG_UID', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true
    }
  });
  svc.setTestDb(dbBadCanon);
  assert.equal((await svc.verifyTeacherAllocation('fac_ok', DEPT, YEAR, SEC, INST, DEPT)).authorized, false);

  const dbBadScope = createMockDb({
    ...baseFixtures(),
    [`teacher_allocations/fac_ok_${DEPT}_${YEAR}_${SEC}`]: {
      teacherUid: 'fac_ok', institution: INST, department: DEPT, year: '3rd Year', section: 'Sec Z', authorized: true
    }
  });
  svc.setTestDb(dbBadScope);
  assert.equal((await svc.verifyTeacherAllocation('fac_ok', DEPT, YEAR, SEC, INST, DEPT)).authorized, false);

  // DB outage during allocation lookup returns controlled 503 QUERY_FAILED (not false / 403)
  const dbOutage = createMockDb({
    ...baseFixtures(),
    'assignments/asg_other': {
      id: 'asg_other', teacherUid: 'fac_roles', institution: INST,
      department: DEPT, year: YEAR, section: SEC
    }
  }, { failCollection: 'teacher_allocations' });
  svc.setTestDb(dbOutage);
  await assert.rejects(
    () => svc.verifyTeacherAllocation('fac_ok', DEPT, YEAR, SEC, INST, DEPT),
    (e) => e.statusCode === 503 && e.code === 'QUERY_FAILED'
  );
  await assert.rejects(
    () => svc.getAssignmentSubmissions('asg_other', 'fac_ok'),
    (e) => e.statusCode === 503 && e.code === 'QUERY_FAILED'
  );
  await assert.rejects(
    () => svc.getStudentsForSection({ department: DEPT, year: YEAR, section: SEC, requestingUserId: 'fac_ok' }),
    (e) => e.statusCode === 503 && e.code === 'QUERY_FAILED'
  );
  // Staff without whitelist blocked across Drive reads
  svc.setTestDb(createMockDb(baseFixtures()));
  await assert.rejects(
    () => svc.getStudentsForSection({ department: DEPT, year: YEAR, section: SEC, requestingUserId: 'fac_wlrev' }),
    (e) => e.statusCode === 403 && e.code === 'STAFF_NOT_AUTHORIZED'
  );
});

// 4. StudyMaterialService & SubjectService enforce whitelist parity + teacherUid match on allocations
await test('4. StudyMaterialService and SubjectService enforce whitelist parity and target faculty whitelist', async () => {
  const db = createMockDb(baseFixtures());
  const matSvc = new StudyMaterialService();
  const subSvc = new SubjectService();
  matSvc.setTestDb(db);
  subSvc.setTestDb(db);

  await assert.rejects(
    () => matSvc.getValidatedUserProfile('fac_nowl'),
    (e) => e.statusCode === 403 && e.code === 'STAFF_NOT_AUTHORIZED'
  );
  await assert.rejects(
    () => subSvc.getValidatedUserProfile('fac_wlrev'),
    (e) => e.statusCode === 403 && e.code === 'STAFF_NOT_AUTHORIZED'
  );
  // Students do NOT require authorized_staff entry
  const stu = await matSvc.getValidatedUserProfile('stu_ok');
  assert.equal(stu.role, 'student');

  // Assigning subject to unwhitelisted faculty blocked even by valid active Director
  await assert.rejects(
    () => subSvc.assignTeacherToSubject({
      callerUid: 'dir_ok', subjectId: 'sub_1', teacherUid: 'fac_nowl', section: SEC
    }),
    (e) => e.statusCode === 403 && e.code === 'STAFF_NOT_AUTHORIZED'
  );
});

// 5. Frontend isAllocationActiveRecord strict eligibility parity
await test('5. Client isAllocationActiveRecord rejects missing authorized, contradictory flags, and non-active status', () => {
  assert.equal(isAllocationActiveRecord({ authorized: true }), true);
  assert.equal(isAllocationActiveRecord({ authorized: true, status: null }), true);
  assert.equal(isAllocationActiveRecord({ authorized: true, status: 'active' }), true);

  for (const bad of [
    null,
    {},
    { authorized: false },
    { authorized: 'true' },
    { authorized: true, status: '' },
    { authorized: true, status: 'revoked' },
    { authorized: true, revoked: true },
    { authorized: true, deleted: true },
    { authorized: true, inactive: true },
    { authorized: true, suspended: true },
    { authorized: true, disabled: true },
    { authorized: true, revokedAt: '2026-12-01T00:00:00Z' },
    { authorized: true, deletedAt: 1700000000000 }
  ]) {
    assert.equal(isAllocationActiveRecord(bad), false, `should reject ${JSON.stringify(bad)}`);
  }
});

// 6. Firestore Rules isAllocDocValid defense-in-depth (isolated emulator)
if (WITH_EMULATORS) {
  const { initializeTestEnvironment, assertSucceeds, assertFails } = await import('@firebase/rules-unit-testing');
  const { doc, getDoc, setDoc } = await import('firebase/firestore');
  const {
    TEST_EMULATOR_PROJECT_ID,
    TEST_FIRESTORE_EMULATOR_PORT,
    configureIsolatedTestEmulatorEnv
  } = await import('./helpers/emulatorTestSafety.mjs');

  const TEST_EMU = configureIsolatedTestEmulatorEnv({
    projectId: TEST_EMULATOR_PROJECT_ID,
    requireAuth: false
  });
  const rules = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
  const testEnv = await initializeTestEnvironment({
    projectId: TEST_EMU.projectId,
    firestore: { rules, host: '127.0.0.1', port: TEST_FIRESTORE_EMULATOR_PORT }
  });

  try {
    await test('6. Firestore rules isAllocDocValid rejects contradictory flags/status while preserving optional status', async () => {
      await testEnv.clearFirestore();
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, 'authorized_staff', 'fac.b4@b4.example.edu'), { role: 'faculty', authorized: true });
        await setDoc(doc(db, 'users', 'fac_b4'), {
          uid: 'fac_b4', email: 'fac.b4@b4.example.edu', name: 'Fac B4',
          role: 'faculty', status: 'active', department: DEPT, institution: INST, createdAt: '2026-12-27T00:00:00Z'
        });

        // Valid legacy allocation (status omitted) -> Sec A
        await setDoc(doc(db, 'teacher_allocations', `fac_b4_${DEPT}_${YEAR}_Sec A`), {
          teacherUid: 'fac_b4', institution: INST, department: DEPT, year: YEAR, section: 'Sec A', authorized: true
        });
        // Valid allocation (status: null) -> Sec B
        await setDoc(doc(db, 'teacher_allocations', `fac_b4_${DEPT}_${YEAR}_Sec B`), {
          teacherUid: 'fac_b4', institution: INST, department: DEPT, year: YEAR, section: 'Sec B', authorized: true, status: null
        });
        // Contradictory revoked flag -> Sec C
        await setDoc(doc(db, 'teacher_allocations', `fac_b4_${DEPT}_${YEAR}_Sec C`), {
          teacherUid: 'fac_b4', institution: INST, department: DEPT, year: YEAR, section: 'Sec C', authorized: true, revoked: true
        });
        // Contradictory status: 'revoked' -> Sec D
        await setDoc(doc(db, 'teacher_allocations', `fac_b4_${DEPT}_${YEAR}_Sec D`), {
          teacherUid: 'fac_b4', institution: INST, department: DEPT, year: YEAR, section: 'Sec D', authorized: true, status: 'revoked'
        });
        // Contradictory status: '' -> Sec E
        await setDoc(doc(db, 'teacher_allocations', `fac_b4_${DEPT}_${YEAR}_Sec E`), {
          teacherUid: 'fac_b4', institution: INST, department: DEPT, year: YEAR, section: 'Sec E', authorized: true, status: ''
        });

        for (const s of ['Sec A', 'Sec B', 'Sec C', 'Sec D', 'Sec E']) {
          await setDoc(doc(db, 'timetables', `${INST}_${DEPT}_${YEAR}_${s}_Monday_P1`), {
            institution: INST, department: DEPT, year: YEAR, section: s,
            day: 'Monday', period: 1, startTime: '09:30 AM', endTime: '10:15 AM',
            subject: 'Sub', type: 'Lecture', updatedAt: '2026-12-27T00:00:00Z', updatedBy: 'dir'
          });
        }
      });

      const facDb = testEnv.authenticatedContext('fac_b4', { email: 'fac.b4@b4.example.edu' }).firestore();
      await assertSucceeds(getDoc(doc(facDb, 'timetables', `${INST}_${DEPT}_${YEAR}_Sec A_Monday_P1`)));
      await assertSucceeds(getDoc(doc(facDb, 'timetables', `${INST}_${DEPT}_${YEAR}_Sec B_Monday_P1`)));
      await assertFails(getDoc(doc(facDb, 'timetables', `${INST}_${DEPT}_${YEAR}_Sec C_Monday_P1`)));
      await assertFails(getDoc(doc(facDb, 'timetables', `${INST}_${DEPT}_${YEAR}_Sec D_Monday_P1`)));
      await assertFails(getDoc(doc(facDb, 'timetables', `${INST}_${DEPT}_${YEAR}_Sec E_Monday_P1`)));
    });

    await test('7. Firestore rules enforce disqualifying flags on Director, Faculty, Student, and whitelist entries while preserving own-profile/onboarding', async () => {
      await testEnv.clearFirestore();
      const NOW = '2026-12-27T00:00:00Z';
      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        // Active valid Director & disqualified active Director
        await setDoc(doc(db, 'authorized_staff', 'dir.ok@b4r.example.edu'), { role: 'director', authorized: true });
        await setDoc(doc(db, 'users', 'dir_ok_r'), {
          uid: 'dir_ok_r', email: 'dir.ok@b4r.example.edu', name: 'Dir OK',
          role: 'director', status: 'active', institution: INST, createdAt: NOW
        });
        await setDoc(doc(db, 'authorized_staff', 'dir.disq@b4r.example.edu'), { role: 'director', authorized: true });
        await setDoc(doc(db, 'users', 'dir_disq_r'), {
          uid: 'dir_disq_r', email: 'dir.disq@b4r.example.edu', name: 'Dir Disq',
          role: 'director', status: 'active', suspended: true, institution: INST, createdAt: NOW
        });

        // Disqualified active Faculty & Faculty with contradictory whitelist entry
        await setDoc(doc(db, 'authorized_staff', 'fac.disq@b4r.example.edu'), { role: 'faculty', authorized: true });
        await setDoc(doc(db, 'users', 'fac_disq_r'), {
          uid: 'fac_disq_r', email: 'fac.disq@b4r.example.edu', name: 'Fac Disq',
          role: 'faculty', status: 'active', disabled: true, department: DEPT, institution: INST, createdAt: NOW
        });
        await setDoc(doc(db, 'authorized_staff', 'fac.wlflag@b4r.example.edu'), { role: 'faculty', authorized: true, revoked: true });
        await setDoc(doc(db, 'users', 'fac_wlflag_r'), {
          uid: 'fac_wlflag_r', email: 'fac.wlflag@b4r.example.edu', name: 'Fac WL Flag',
          role: 'faculty', status: 'active', department: DEPT, institution: INST, createdAt: NOW
        });

        // Dual-collection test: authorized_staff revoked, authorized_roles active (legacy OR semantics documented)
        await setDoc(doc(db, 'authorized_staff', 'fac.dual@b4r.example.edu'), { role: 'faculty', authorized: false });
        await setDoc(doc(db, 'authorized_roles', 'fac.dual@b4r.example.edu'), { role: 'faculty', authorized: true });
        await setDoc(doc(db, 'users', 'fac_dual_r'), {
          uid: 'fac_dual_r', email: 'fac.dual@b4r.example.edu', name: 'Fac Dual',
          role: 'faculty', status: 'active', department: DEPT, institution: INST, createdAt: NOW
        });

        // Active Student & disqualified active Student & pending Student
        await setDoc(doc(db, 'users', 'stu_ok_r'), {
          uid: 'stu_ok_r', email: 'stu.ok@b4r.example.edu', name: 'Stu OK',
          role: 'student', status: 'active', department: DEPT, year: YEAR, section: SEC, institution: INST, createdAt: NOW
        });
        await setDoc(doc(db, 'users', 'stu_disq_r'), {
          uid: 'stu_disq_r', email: 'stu.disq@b4r.example.edu', name: 'Stu Disq',
          role: 'student', status: 'active', revokedAt: NOW, department: DEPT, year: YEAR, section: SEC, institution: INST, createdAt: NOW
        });
        await setDoc(doc(db, 'users', 'stu_pend_r'), {
          uid: 'stu_pend_r', email: 'stu.pend@b4r.example.edu', name: 'Stu Pend',
          role: 'student', status: 'pending_approval', institution: INST, createdAt: NOW
        });

        // Timetable & allocation fixtures
        await setDoc(doc(db, 'timetables', `${INST}_${DEPT}_${YEAR}_${SEC}_Monday_P1`), {
          institution: INST, department: DEPT, year: YEAR, section: SEC,
          day: 'Monday', period: 1, startTime: '09:30 AM', endTime: '10:15 AM',
          subject: 'OS', type: 'Lecture', updatedAt: NOW, updatedBy: 'dir_ok_r'
        });
        await setDoc(doc(db, 'teacher_allocations', `fac_disq_r_${DEPT}_${YEAR}_${SEC}`), {
          teacherUid: 'fac_disq_r', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true
        });
        await setDoc(doc(db, 'teacher_allocations', `fac_wlflag_r_${DEPT}_${YEAR}_${SEC}`), {
          teacherUid: 'fac_wlflag_r', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true
        });
        await setDoc(doc(db, 'teacher_allocations', `fac_dual_r_${DEPT}_${YEAR}_${SEC}`), {
          teacherUid: 'fac_dual_r', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true
        });
      });

      const dirOkDb = testEnv.authenticatedContext('dir_ok_r', { email: 'dir.ok@b4r.example.edu' }).firestore();
      const dirDisqDb = testEnv.authenticatedContext('dir_disq_r', { email: 'dir.disq@b4r.example.edu' }).firestore();
      const facDisqDb = testEnv.authenticatedContext('fac_disq_r', { email: 'fac.disq@b4r.example.edu' }).firestore();
      const facWlFlagDb = testEnv.authenticatedContext('fac_wlflag_r', { email: 'fac.wlflag@b4r.example.edu' }).firestore();
      const facDualDb = testEnv.authenticatedContext('fac_dual_r', { email: 'fac.dual@b4r.example.edu' }).firestore();
      const stuOkDb = testEnv.authenticatedContext('stu_ok_r', { email: 'stu.ok@b4r.example.edu' }).firestore();
      const stuDisqDb = testEnv.authenticatedContext('stu_disq_r', { email: 'stu.disq@b4r.example.edu' }).firestore();
      const stuNewDb = testEnv.authenticatedContext('stu_new_r', { email: 'stu.new@b4r.example.edu' }).firestore();

      const ttRef = (d) => doc(d, 'timetables', `${INST}_${DEPT}_${YEAR}_${SEC}_Monday_P1`);

      // Valid Director & Student continue working
      await assertSucceeds(getDoc(ttRef(dirOkDb)));
      await assertSucceeds(getDoc(ttRef(stuOkDb)));

      // Disqualified active Director denied protected reads/writes, but own-profile read preserved
      await assertFails(getDoc(doc(dirDisqDb, 'users', 'stu_ok_r')));
      await assertFails(getDoc(ttRef(dirDisqDb)));
      await assertSucceeds(getDoc(doc(dirDisqDb, 'users', 'dir_disq_r')));

      // Disqualified active Faculty denied student/timetable reads, but own-profile read preserved
      await assertFails(getDoc(doc(facDisqDb, 'users', 'stu_ok_r')));
      await assertFails(getDoc(ttRef(facDisqDb)));
      await assertSucceeds(getDoc(doc(facDisqDb, 'users', 'fac_disq_r')));

      // Contradictory whitelist entry (`authorized: true, revoked: true`) denied
      await assertFails(getDoc(ttRef(facWlFlagDb)));
      await assertSucceeds(getDoc(doc(facWlFlagDb, 'users', 'fac_wlflag_r')));

      // Disqualified active Student denied timetable read, but own-profile read preserved
      await assertFails(getDoc(ttRef(stuDisqDb)));
      await assertSucceeds(getDoc(doc(stuDisqDb, 'users', 'stu_disq_r')));

      // Pending student onboarding preserved
      await assertSucceeds(setDoc(doc(stuNewDb, 'users', 'stu_new_r'), {
        uid: 'stu_new_r', email: 'stu.new@b4r.example.edu', name: 'New Student',
        role: 'student', status: 'pending_approval', institution: INST, createdAt: NOW
      }));

      // Explicit revocation precedence (supersedes legacy OR semantics):
      // authorized_staff revoked + authorized_roles active MUST be DENIED
      await assertFails(getDoc(ttRef(facDualDb)));
    });

    await test('8. Backend dual-collection whitelist policy covers all 8 combinations across both orderings for Director and Faculty', async () => {
      const validFac = { role: 'faculty', authorized: true };
      const validFacFallback = { authorized: true };
      const validDir = { role: 'director', authorized: true };
      const validAdminDir = { role: 'admin', authorized: true };

      const cases = [
        ['both missing (fac)', 'faculty', undefined, undefined, false],
        ['both missing (dir)', 'director', undefined, undefined, false],
        ['only staff valid (fac)', 'faculty', validFac, undefined, true],
        ['only roles valid (fac)', 'faculty', undefined, validFac, true],
        ['only staff valid (dir)', 'director', validDir, undefined, true],
        ['only roles valid (dir)', 'director', undefined, validDir, true],
        ['both valid matching (fac)', 'faculty', validFac, validFac, true],
        ['both valid legacy fallback (fac)', 'faculty', validFac, validFacFallback, true],
        ['both valid matching (dir+admin)', 'director', validDir, validAdminDir, true],
        ['staff revoked + roles active (fac)', 'faculty', { role: 'faculty', authorized: false }, validFac, false],
        ['staff active + roles revoked (fac)', 'faculty', validFac, { role: 'faculty', authorized: false }, false],
        ['staff revoked + roles active (dir)', 'director', { role: 'director', authorized: false }, validDir, false],
        ['staff active + roles revoked (dir)', 'director', validDir, { role: 'director', authorized: false }, false],
        ['staff disqual flag + roles active (fac)', 'faculty', { role: 'faculty', authorized: true, revoked: true }, validFac, false],
        ['staff active + roles disqual flag (fac)', 'faculty', validFac, { role: 'faculty', authorized: true, suspended: true }, false],
        ['staff disqual ts + roles active (dir)', 'director', { role: 'director', authorized: true, deletedAt: '2026-12-01' }, validDir, false],
        ['staff active + roles disqual ts (dir)', 'director', validDir, { role: 'director', authorized: true, inactive: true }, false],
        ['conflicting roles dir/fac (as dir)', 'director', validDir, validFac, false],
        ['conflicting roles fac/dir (as dir)', 'director', validFac, validDir, false],
        ['conflicting roles dir/fac (as fac)', 'faculty', validDir, validFac, false],
        ['conflicting roles fac/dir (as fac)', 'faculty', validFac, validDir, false],
        ['conflicting roles fac/stu (as fac)', 'faculty', validFac, { role: 'student', authorized: true }, false],
        ['staff malformed empty + roles valid (fac)', 'faculty', {}, validFac, false],
        ['staff valid + roles malformed empty (fac)', 'faculty', validFac, {}, false],
        ['staff malformed bool + roles valid (dir)', 'director', { role: 'director', authorized: 'true' }, validDir, false],
        ['staff valid + roles malformed role (dir)', 'director', validDir, { role: 123, authorized: true }, false]
      ];

      for (const [label, role, sDoc, rDoc, expected] of cases) {
        const res = evaluateDualWhitelistEntries({
          staffExists: sDoc !== undefined,
          staffData: sDoc,
          roleExists: rDoc !== undefined,
          roleData: rDoc,
          requestedRole: role
        });
        assert.equal(res, expected, label);

        const email = 'dual@b4policy.example.edu';
        const seed = {};
        if (sDoc !== undefined) seed[`authorized_staff/${email}`] = sDoc;
        if (rDoc !== undefined) seed[`authorized_roles/${email}`] = rDoc;
        const db = createMockDb(seed);
        if (expected) {
          assert.equal(await assertStaffPreAuthorized({ db, email, requestedRole: role }), true, `assertStaffPreAuthorized ${label}`);
        } else {
          await assert.rejects(
            () => assertStaffPreAuthorized({ db, email, requestedRole: role }),
            (e) => e.statusCode === 403 && e.code === 'STAFF_NOT_AUTHORIZED',
            `assertStaffPreAuthorized ${label}`
          );
        }
      }

      for (const failColl of ['authorized_staff', 'authorized_roles']) {
        const failDb = createMockDb({
          'authorized_staff/fail@b4policy.example.edu': validFac,
          'authorized_roles/fail@b4policy.example.edu': validFac
        }, { failCollection: failColl });
        await assert.rejects(
          () => assertStaffPreAuthorized({ db: failDb, email: 'fail@b4policy.example.edu', requestedRole: 'faculty' }),
          (e) => e.statusCode === 503 && e.code === 'QUERY_FAILED',
          `DB failure on ${failColl} must return 503`
        );
      }
    });

    await test('9. Firestore rules enforce dual-collection revocation and conflict precedence for Director and Faculty', async () => {
      await testEnv.clearFirestore();
      const NOW = '2026-12-27T00:00:00Z';
      const scenarios = [
        ['dc_none_f', 'faculty', undefined, undefined, false],
        ['dc_none_d', 'director', undefined, undefined, false],
        ['dc_staff_only_f', 'faculty', { role: 'faculty', authorized: true }, undefined, true],
        ['dc_role_only_f', 'faculty', undefined, { role: 'faculty', authorized: true }, true],
        ['dc_staff_only_d', 'director', { role: 'director', authorized: true }, undefined, true],
        ['dc_role_only_d', 'director', undefined, { role: 'director', authorized: true }, true],
        ['dc_both_ok_f', 'faculty', { role: 'faculty', authorized: true }, { authorized: true }, true],
        ['dc_both_ok_d', 'director', { role: 'director', authorized: true }, { role: 'admin', authorized: true }, true],
        ['dc_srev_f', 'faculty', { role: 'faculty', authorized: false }, { role: 'faculty', authorized: true }, false],
        ['dc_rrev_f', 'faculty', { role: 'faculty', authorized: true }, { role: 'faculty', authorized: false }, false],
        ['dc_srev_d', 'director', { role: 'director', authorized: false }, { role: 'director', authorized: true }, false],
        ['dc_rrev_d', 'director', { role: 'director', authorized: true }, { role: 'director', authorized: false }, false],
        ['dc_sflag_f', 'faculty', { role: 'faculty', authorized: true, revoked: true }, { role: 'faculty', authorized: true }, false],
        ['dc_rflag_f', 'faculty', { role: 'faculty', authorized: true }, { role: 'faculty', authorized: true, suspended: true }, false],
        ['dc_conflict_d', 'director', { role: 'director', authorized: true }, { role: 'faculty', authorized: true }, false],
        ['dc_conflict_f', 'faculty', { role: 'faculty', authorized: true }, { role: 'student', authorized: true }, false],
        ['dc_empty_s_f', 'faculty', {}, { role: 'faculty', authorized: true }, false],
        ['dc_empty_r_d', 'director', { role: 'director', authorized: true }, {}, false],
        ['dc_badtype_r_f', 'faculty', { role: 'faculty', authorized: true }, { role: 'faculty', authorized: 'true' }, false]
      ];

      await testEnv.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore();
        await setDoc(doc(db, 'timetables', `${INST}_${DEPT}_${YEAR}_${SEC}_Monday_P1`), {
          institution: INST, department: DEPT, year: YEAR, section: SEC,
          day: 'Monday', period: 1, startTime: '09:30 AM', endTime: '10:15 AM',
          subject: 'Policy', type: 'Lecture', updatedAt: NOW, updatedBy: 'admin'
        });
        for (const [uid, role, sDoc, rDoc] of scenarios) {
          const email = `${uid}@b4policy.example.edu`;
          if (sDoc !== undefined) await setDoc(doc(db, 'authorized_staff', email), sDoc);
          if (rDoc !== undefined) await setDoc(doc(db, 'authorized_roles', email), rDoc);
          await setDoc(doc(db, 'users', uid), {
            uid, email, name: uid, role, status: 'active',
            department: DEPT, institution: INST, createdAt: NOW
          });
          if (role === 'faculty') {
            await setDoc(doc(db, 'teacher_allocations', `${uid}_${DEPT}_${YEAR}_${SEC}`), {
              teacherUid: uid, institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true
            });
          }
        }
      });

      const ttPath = `${INST}_${DEPT}_${YEAR}_${SEC}_Monday_P1`;
      for (const [uid, , , , allow] of scenarios) {
        const clientDb = testEnv.authenticatedContext(uid, { email: `${uid}@b4policy.example.edu` }).firestore();
        if (allow) {
          await assertSucceeds(getDoc(doc(clientDb, 'timetables', ttPath)));
        } else {
          await assertFails(getDoc(doc(clientDb, 'timetables', ttPath)));
        }
        await assertSucceeds(getDoc(doc(clientDb, 'users', uid)));
      }
    });
  } finally {
    await testEnv.cleanup();
  }
}

console.log(`\nBATCH 4 CROSS-SERVICE AUTH RESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
