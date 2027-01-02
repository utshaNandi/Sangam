import './helpers/offlineEnv.mjs';
/**
 * Phase 3B-2B-1 (Batch 1) — Backend Account-Status & Faculty Allocation Authorization
 *
 * Verifies strict fail-closed account-status enforcement (`status === 'active'`),
 * valid institution isolation, allocation status checks across canonical / alias /
 * legacy / query paths, Drive/assignment/submission ownership hardening, legitimate
 * exceptions (identity verification & OAuth disconnect), and zero protected Drive
 * or DB operations on denied requests.
 *
 * Uses strictly isolated in-memory mocks, synthetic fixtures, and ephemeral HTTP ports.
 */

import {
  TEST_EMULATOR_PROJECT_ID,
  configureIsolatedTestEmulatorEnv
} from './helpers/emulatorTestSafety.mjs';

configureIsolatedTestEmulatorEnv({
  projectId: TEST_EMULATOR_PROJECT_ID,
  requireAuth: true
});

import assert from 'node:assert/strict';

const { app } = await import('../server.js');
const { setCustomAuthService } = await import('../server/middleware/authMiddleware.js');
const { googleDriveService } = await import('../server/services/googleDriveService.js');
const { studyMaterialService } = await import('../server/services/studyMaterialService.js');
const { subjectService } = await import('../server/services/subjectService.js');
const { attendanceBulkService } = await import('../server/services/attendanceService.js');
const {
  normalizeAccountStatus,
  isAccountActive,
  assertAccountActive,
  isAllocationActive
} = await import('../server/utils/accountAuthz.js');

const INST = 'TEST_INST';
const OTHER_INST = 'OTHER_INST';
const DEPT = 'Computer Science';
const YEAR = '2nd Year';
const SEC = 'Sec A';
const FUTURE_DUE = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
const PDF_BUFFER = Buffer.from('%PDF-1.4\n%synthetic-test-pdf\n%%EOF\n');

const INVALID_STATUSES = [
  ['pending_approval', 'pending_approval'],
  ['inactive', 'inactive'],
  ['revoked', 'revoked'],
  ['suspended', 'suspended'],
  ['missing', undefined],
  ['null', null],
  ['empty', ''],
  ['whitespace', '   '],
  ['unknown', 'archived']
];

const INVALID_ALLOC_STATUSES = [
  'revoked',
  'inactive',
  'deleted',
  'suspended',
  'stale',
  'pending_approval',
  'unknown_state'
];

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

function createMockDb(initial = {}) {
  const store = new Map(
    Object.entries(initial).map(([k, v]) => [k, structuredClone(v)])
  );
  const ops = {
    reads: [],
    writes: [],
    deletes: [],
    fullScans: []
  };

  const makeSnap = (path, data) => ({
    id: path.split('/').pop(),
    exists: data !== undefined && data !== null,
    data: () => (data ? structuredClone(data) : undefined)
  });

  const makeQuery = (coll, filters = []) => ({
    where(field, op, value) {
      return makeQuery(coll, [...filters, { field, op, value }]);
    },
    limit() {
      return this;
    },
    orderBy() {
      return this;
    },
    async get() {
      if (filters.length === 0) {
        ops.fullScans.push(coll);
      }
      const prefix = `${coll}/`;
      const docs = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(prefix)) continue;
        const match = filters.every(({ field, op, value }) => {
          const val = v?.[field];
          if (op === '==') return val === value;
          if (op === 'in') return Array.isArray(value) && value.includes(val);
          return false;
        });
        if (match) docs.push(makeSnap(k, v));
      }
      return {
        docs,
        empty: docs.length === 0,
        size: docs.length,
        forEach: (cb) => docs.forEach(cb)
      };
    }
  });

  const db = {
    _store: store,
    _ops: ops,
    collection(coll) {
      return {
        doc(id) {
          const fullPath = `${coll}/${id}`;
          return {
            _path: fullPath,
            async get() {
              ops.reads.push(fullPath);
              return makeSnap(fullPath, store.get(fullPath));
            },
            async set(data, opts) {
              ops.writes.push({ op: 'set', path: fullPath });
              const prev = opts?.merge ? (store.get(fullPath) || {}) : {};
              store.set(fullPath, { ...prev, ...structuredClone(data) });
            },
            async update(data) {
              ops.writes.push({ op: 'update', path: fullPath });
              const prev = store.get(fullPath) || {};
              store.set(fullPath, { ...prev, ...structuredClone(data) });
            },
            async delete() {
              ops.deletes.push(fullPath);
              store.delete(fullPath);
            }
          };
        },
        where(field, op, value) {
          return makeQuery(coll, [{ field, op, value }]);
        },
        async get() {
          return makeQuery(coll, []).get();
        }
      };
    },
    async getAll(...refs) {
      const snaps = [];
      for (const ref of refs) {
        const p = ref._path;
        ops.reads.push(p);
        snaps.push(makeSnap(p, store.get(p)));
      }
      return snaps;
    },
    async runTransaction(fn) {
      const tx = {
        async get(refOrQuery) {
          return await refOrQuery.get();
        },
        set(ref, data, opts) {
          ops.writes.push({ op: 'tx.set', path: ref._path });
          const prev = opts?.merge ? (store.get(ref._path) || {}) : {};
          store.set(ref._path, { ...prev, ...structuredClone(data) });
        },
        update(ref, data) {
          ops.writes.push({ op: 'tx.update', path: ref._path });
          const prev = store.get(ref._path) || {};
          store.set(ref._path, { ...prev, ...structuredClone(data) });
        }
      };
      return await fn(tx);
    }
  };

  return db;
}

function baseUsers() {
  const users = {
    'users/fac_active': {
      uid: 'fac_active', email: 'fac.active@3b2b1.example.edu', name: 'Active Faculty',
      role: 'faculty', status: 'active', institution: INST, department: DEPT
    },
    'users/fac_other_inst': {
      uid: 'fac_other_inst', email: 'fac.other@3b2b1.example.edu', name: 'Other Inst Faculty',
      role: 'faculty', status: 'active', institution: OTHER_INST, department: DEPT
    },
    'users/fac_no_inst': {
      uid: 'fac_no_inst', email: 'fac.noinst@3b2b1.example.edu', name: 'No Inst Faculty',
      role: 'faculty', status: 'active', institution: '   ', department: DEPT
    },
    'users/fac_bad_role': {
      uid: 'fac_bad_role', email: 'fac.badrole@3b2b1.example.edu', name: 'Bad Role User',
      role: 'guest', status: 'active', institution: INST, department: DEPT
    },
    'users/fac_deactivated': {
      uid: 'fac_deactivated', email: 'fac.deact@3b2b1.example.edu', name: 'Deactivated Faculty',
      role: 'faculty', status: 'inactive', institution: INST, department: DEPT
    },
    'users/dir_active': {
      uid: 'dir_active', email: 'dir.active@3b2b1.example.edu', name: 'Active Director',
      role: 'director', status: 'active', institution: INST
    },
    'users/dir_pending': {
      uid: 'dir_pending', email: 'dir.pend@3b2b1.example.edu', name: 'Pending Director',
      role: 'director', status: 'pending_approval', institution: INST
    },
    'users/dir_other_inst': {
      uid: 'dir_other_inst', email: 'dir.other@3b2b1.example.edu', name: 'Other Director',
      role: 'director', status: 'active', institution: OTHER_INST
    },
    'users/stu_active': {
      uid: 'stu_active', email: 'stu.active@3b2b1.example.edu', name: 'Active Student',
      role: 'student', status: 'active', institution: INST, department: DEPT, year: YEAR, section: SEC
    },
    'users/stu_other_inst': {
      uid: 'stu_other_inst', email: 'stu.other@3b2b1.example.edu', name: 'Other Student',
      role: 'student', status: 'active', institution: OTHER_INST, department: DEPT, year: YEAR, section: SEC
    },
    'users/stu_pending': {
      uid: 'stu_pending', email: 'stu.pend@3b2b1.example.edu', name: 'Pending Student',
      role: 'student', status: 'pending_approval', institution: INST, department: DEPT, year: YEAR, section: SEC
    },
    'users/stu_missing_status': {
      uid: 'stu_missing_status', email: 'stu.nostat@3b2b1.example.edu', name: 'No Status Student',
      role: 'student', institution: INST, department: DEPT, year: YEAR, section: SEC
    },
    'authorized_staff/fac.active@3b2b1.example.edu': { role: 'faculty', authorized: true },
    'authorized_staff/fac.deact@3b2b1.example.edu': { role: 'faculty', authorized: true },
    'authorized_staff/fac.other@3b2b1.example.edu': { role: 'faculty', authorized: true },
    'authorized_staff/dir.active@3b2b1.example.edu': { role: 'director', authorized: true },
    'authorized_staff/dir.other@3b2b1.example.edu': { role: 'director', authorized: true }
  };

  for (const [label, status] of INVALID_STATUSES) {
    const rec = {
      uid: `fac_${label}`,
      email: `fac.${label}@3b2b1.example.edu`,
      name: `Faculty ${label}`,
      role: 'faculty',
      institution: INST,
      department: DEPT
    };
    if (status !== undefined) rec.status = status;
    users[`users/fac_${label}`] = rec;
    users[`authorized_staff/fac.${label}@3b2b1.example.edu`] = { role: 'faculty', authorized: true };
  }

  return users;
}

function baseSeed() {
  return {
    ...baseUsers(),
    [`teacher_allocations/fac_active_${DEPT}_${YEAR}_${SEC}`]: {
      teacherUid: 'fac_active', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true
    },
    [`teacher_allocations/fac_deactivated_${DEPT}_${YEAR}_${SEC}`]: {
      teacherUid: 'fac_deactivated', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true
    },
    'assignments/asg_1': {
      id: 'asg_1',
      title: 'Test Assignment',
      teacherUid: 'fac_active',
      institution: INST,
      department: DEPT,
      year: YEAR,
      section: SEC,
      dueDate: FUTURE_DUE,
      driveFileId: 'drive_asg_1',
      driveFileName: 'asg_1.pdf'
    },
    'assignments/asg_owned_by_deact': {
      id: 'asg_owned_by_deact',
      title: 'Owned By Deactivated Teacher',
      teacherUid: 'fac_deactivated',
      institution: INST,
      department: DEPT,
      year: YEAR,
      section: SEC,
      dueDate: FUTURE_DUE,
      driveFileId: 'drive_asg_deact',
      driveFileName: 'deact.pdf'
    },
    'submissions/asg_1_stu_active': {
      id: 'asg_1_stu_active',
      assignmentId: 'asg_1',
      studentUid: 'stu_active',
      teacherUid: 'fac_active',
      institution: INST,
      department: DEPT,
      year: YEAR,
      section: SEC,
      driveFileId: 'drive_sub_1',
      originalFileName: 'sub.pdf'
    },
    'submissions/asg_owned_by_deact_stu_active': {
      id: 'asg_owned_by_deact_stu_active',
      assignmentId: 'asg_owned_by_deact',
      studentUid: 'stu_active',
      teacherUid: 'fac_deactivated',
      institution: INST,
      department: DEPT,
      year: YEAR,
      section: SEC,
      driveFileId: 'drive_sub_deact',
      originalFileName: 'sub_deact.pdf'
    },
    'submissions/asg_1_stu_pending': {
      id: 'asg_1_stu_pending',
      assignmentId: 'asg_1',
      studentUid: 'stu_pending',
      teacherUid: 'fac_active',
      institution: INST,
      department: DEPT,
      year: YEAR,
      section: SEC,
      driveFileId: 'drive_sub_pend',
      originalFileName: 'sub_pend.pdf'
    },
    'subjects/sub_cs201': {
      id: 'sub_cs201',
      name: 'Data Structures',
      code: 'CS201',
      institution: INST,
      department: DEPT,
      year: YEAR,
      status: 'active'
    }
  };
}

async function expectAuthError(fn, expectedStatus, expectedCode, label) {
  let threw = false;
  try {
    await fn();
  } catch (err) {
    threw = true;
    assert.equal(err.statusCode, expectedStatus, `${label}: expected status ${expectedStatus}, got ${err.statusCode} (${err.message})`);
    if (expectedCode) {
      assert.equal(err.code, expectedCode, `${label}: expected code ${expectedCode}, got ${err.code} (${err.message})`);
    }
    assert.ok(!String(err.message).includes('@'), `${label}: error message must not leak email addresses`);
    assert.ok(!String(err.message).includes('stack'), `${label}: error message must not leak stack details`);
  }
  assert.equal(threw, true, `${label}: expected rejection with HTTP ${expectedStatus}`);
}

console.log('\nPhase 3B-2B-1 (Batch 1) — Backend Account-Status & Allocation Auth Tests');
console.log('------------------------------------------------------------------------');

const origDriveDb = googleDriveService.customDb;
const origDriveToken = googleDriveService.getValidAccessToken;
const origDriveDownload = googleDriveService.downloadFile;
const origDriveUpload = googleDriveService.uploadFileToFolder;
const origDriveCoursework = googleDriveService.getOrCreateCourseworkFolder;
const origDriveDisconnect = googleDriveService.disconnect;
const origMatDb = studyMaterialService.customDb;
const origSubjDb = subjectService.customDb;
const origAttDb = attendanceBulkService.customDb;

let driveCalls = [];

function resetDriveSpies() {
  driveCalls = [];
  googleDriveService.getValidAccessToken = async (uid) => {
    driveCalls.push(`getValidAccessToken:${uid}`);
    return 'mock-token';
  };
  googleDriveService.downloadFile = async (fileId) => {
    driveCalls.push(`downloadFile:${fileId}`);
    return PDF_BUFFER;
  };
  googleDriveService.uploadFileToFolder = async (_folder, name) => {
    driveCalls.push(`uploadFileToFolder:${name}`);
    return { id: 'new_drive_file', name };
  };
  googleDriveService.getOrCreateCourseworkFolder = async (uid) => {
    driveCalls.push(`getOrCreateCourseworkFolder:${uid}`);
    return { id: 'mock_folder', name: 'Sangam Coursework' };
  };
  googleDriveService.disconnect = async (uid) => {
    driveCalls.push(`disconnect:${uid}`);
    return { revoked: true, message: 'Disconnected' };
  };
}

try {
  // 1. Pure helper tests
  await test('1. accountAuthz helpers enforce explicit active status and safe allocation checks', () => {
    assert.equal(normalizeAccountStatus(' Active '), 'active');
    assert.equal(normalizeAccountStatus(null), '');
    assert.equal(normalizeAccountStatus(undefined), '');
    assert.equal(isAccountActive({ status: 'active' }), true);
    assert.equal(isAccountActive({ status: ' ACTIVE ' }), true);
    for (const [label, status] of INVALID_STATUSES) {
      assert.equal(isAccountActive(status === undefined ? {} : { status }), false, `status=${label}`);
      assert.throws(() => assertAccountActive(status === undefined ? {} : { status }), (e) => e.statusCode === 403 && e.code === 'ACCOUNT_INACTIVE');
    }

    assert.equal(isAllocationActive({ authorized: true }), true); // canonical schema omits status
    assert.equal(isAllocationActive({ authorized: true, status: 'active' }), true);
    assert.equal(isAllocationActive({ authorized: false }), false);
    assert.equal(isAllocationActive({ authorized: false, status: 'active' }), false);
    for (const bad of INVALID_ALLOC_STATUSES) {
      assert.equal(isAllocationActive({ authorized: true, status: bad }), false, `alloc status=${bad}`);
    }
  });

  // 2. verifyTeacherAllocation across canonical, alias, legacy, query paths + institution enforcement
  await test('2. verifyTeacherAllocation rejects missing/mismatched institution and invalid allocation statuses across all paths', async () => {
    const db = createMockDb({
      ...baseUsers(),
      // Canonical active
      [`teacher_allocations/fac_canon_${DEPT}_${YEAR}_${SEC}`]: {
        teacherUid: 'fac_canon', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true
      },
      // Alias active (CSE AI matching Computer Science)
      [`teacher_allocations/fac_alias_CSE AI_${YEAR}_${SEC}`]: {
        teacherUid: 'fac_alias', institution: INST, department: 'CSE AI', year: YEAR, section: SEC, authorized: true
      },
      // Legacy active (no status field, no dept field)
      [`teacher_allocations/fac_legacy_${YEAR}_${SEC}`]: {
        teacherUid: 'fac_legacy', institution: INST, year: YEAR, section: SEC, authorized: true
      },
      // Canonical with revoked status
      [`teacher_allocations/fac_revoked_alloc_${DEPT}_${YEAR}_${SEC}`]: {
        teacherUid: 'fac_revoked_alloc', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true, status: 'revoked'
      },
      // Alias with inactive status
      [`teacher_allocations/fac_inact_alias_CSE AI_${YEAR}_${SEC}`]: {
        teacherUid: 'fac_inact_alias', institution: INST, department: 'CSE AI', year: YEAR, section: SEC, authorized: true, status: 'inactive'
      },
      // Legacy with suspended status
      [`teacher_allocations/fac_susp_legacy_${YEAR}_${SEC}`]: {
        teacherUid: 'fac_susp_legacy', institution: INST, year: YEAR, section: SEC, authorized: true, status: 'suspended'
      },
      // Canonical missing institution
      [`teacher_allocations/fac_no_inst_alloc_${DEPT}_${YEAR}_${SEC}`]: {
        teacherUid: 'fac_no_inst_alloc', department: DEPT, year: YEAR, section: SEC, authorized: true
      },
      // Canonical cross institution
      [`teacher_allocations/fac_cross_${DEPT}_${YEAR}_${SEC}`]: {
        teacherUid: 'fac_cross', institution: OTHER_INST, department: DEPT, year: YEAR, section: SEC, authorized: true
      },
      // Query-only active allocation (different section formatting)
      'teacher_allocations/custom_query_doc': {
        teacherUid: 'fac_query', institution: INST, department: DEPT, year: YEAR, section: 'Section A', authorized: true
      }
    });
    googleDriveService.setTestDb(db);

    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_canon', DEPT, YEAR, SEC, INST)).authorized, true);
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_alias', DEPT, YEAR, SEC, INST)).authorized, true);
    // Batch 4 hardening: legacy 3-part allocation missing `department` fails closed without trusted fallbackDepartment
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_legacy', DEPT, YEAR, SEC, INST)).authorized, false);
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_legacy', DEPT, YEAR, SEC, INST, DEPT)).authorized, true);
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_legacy', 'Mechanical Engineering', YEAR, SEC, INST, DEPT)).authorized, false);
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_query', DEPT, YEAR, SEC, INST)).authorized, true);

    // Missing institution scope must fail closed
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_canon', DEPT, YEAR, SEC)).authorized, false);
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_canon', DEPT, YEAR, SEC, '  ')).authorized, false);

    // Invalid statuses & institution mismatches across canonical, alias, legacy
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_revoked_alloc', DEPT, YEAR, SEC, INST)).authorized, false);
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_inact_alias', DEPT, YEAR, SEC, INST)).authorized, false);
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_susp_legacy', DEPT, YEAR, SEC, INST)).authorized, false);
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_no_inst_alloc', DEPT, YEAR, SEC, INST)).authorized, false);
    assert.equal((await googleDriveService.verifyTeacherAllocation('fac_cross', DEPT, YEAR, SEC, INST)).authorized, false);
    assert.equal(db._ops.fullScans.length, 0, 'Must never perform full collection scan');
  });

  // 3. isTeacherAuthorizedForAssignment blocks ownership bypass on invalid status / cross-inst / bad role
  await test('3. isTeacherAuthorizedForAssignment blocks ownership bypass for non-active, bad-role, or cross-inst owners', () => {
    const asg = { teacherUid: 'fac_x', institution: INST, department: DEPT, year: YEAR, section: SEC };

    assert.equal(googleDriveService.isTeacherAuthorizedForAssignment(
      { uid: 'fac_x', role: 'faculty', status: 'active', institution: INST }, asg
    ), true);
    assert.equal(googleDriveService.isTeacherAuthorizedForAssignment(
      { uid: 'dir_1', role: 'director', status: 'active', institution: INST }, asg
    ), true);

    for (const [label, status] of INVALID_STATUSES) {
      const u = { uid: 'fac_x', role: 'faculty', institution: INST };
      if (status !== undefined) u.status = status;
      assert.equal(googleDriveService.isTeacherAuthorizedForAssignment(u, asg), false, `owner status=${label}`);
    }

    // Cross-institution owner and bad role owner blocked
    assert.equal(googleDriveService.isTeacherAuthorizedForAssignment(
      { uid: 'fac_x', role: 'faculty', status: 'active', institution: OTHER_INST }, asg
    ), false);
    assert.equal(googleDriveService.isTeacherAuthorizedForAssignment(
      { uid: 'fac_x', role: 'student', status: 'active', institution: INST }, asg
    ), false);

    // Invalid allocation statuses blocked for non-owner faculty
    for (const bad of INVALID_ALLOC_STATUSES) {
      assert.equal(googleDriveService.isTeacherAuthorizedForAssignment(
        { uid: 'fac_other', role: 'faculty', status: 'active', institution: INST },
        asg,
        [{ teacherUid: 'fac_other', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true, status: bad }]
      ), false, `alloc status=${bad}`);
    }
  });

  // 4. uploadAssignment & uploadStudentSubmission reject invalid account statuses with zero Drive writes
  await test('4. uploadAssignment and uploadStudentSubmission fail closed with zero Drive/DB writes', async () => {
    const db = createMockDb(baseSeed());
    googleDriveService.setTestDb(db);
    resetDriveSpies();

    for (const [label] of INVALID_STATUSES) {
      await expectAuthError(
        () => googleDriveService.uploadAssignmentPdf({
          teacherUid: `fac_${label}`,
          fileBuffer: PDF_BUFFER,
          assignmentData: { title: 'Blocked', department: DEPT, year: YEAR, section: SEC, dueDate: FUTURE_DUE }
        }),
        403,
        'ACCOUNT_INACTIVE',
        `uploadAssignmentPdf fac_${label}`
      );
    }

    await expectAuthError(
      () => googleDriveService.uploadAssignmentPdf({
        teacherUid: 'nonexistent_uid',
        fileBuffer: PDF_BUFFER,
        assignmentData: { title: 'Blocked', department: DEPT, year: YEAR, section: SEC, dueDate: FUTURE_DUE }
      }),
      403,
      null,
      'uploadAssignmentPdf nonexistent'
    );

    await expectAuthError(
      () => googleDriveService.uploadAssignmentPdf({
        teacherUid: 'fac_no_inst',
        fileBuffer: PDF_BUFFER,
        assignmentData: { title: 'Blocked', department: DEPT, year: YEAR, section: SEC, dueDate: FUTURE_DUE }
      }),
      403,
      'MISSING_INSTITUTION',
      'uploadAssignmentPdf missing institution'
    );

    // Student submission with pending / missing status
    for (const stuId of ['stu_pending', 'stu_missing_status']) {
      await expectAuthError(
        () => googleDriveService.uploadStudentSubmission({
          studentUid: stuId,
          assignmentId: 'asg_1',
          fileBuffer: PDF_BUFFER,
          originalFileName: 'sub.pdf',
          fileSize: PDF_BUFFER.length
        }),
        403,
        'ACCOUNT_INACTIVE',
        `uploadStudentSubmission ${stuId}`
      );
    }

    assert.equal(driveCalls.length, 0, 'No Drive calls allowed after denial');
    assert.equal(db._ops.writes.length, 0, 'No DB writes allowed after denial');
  });

  // 5. getAssignmentsForUser enforces active status, valid inst, role, and zero scans on denial
  await test('5. getAssignmentsForUser enforces active status across all roles and avoids scanning assignments on denial', async () => {
    const db = createMockDb(baseSeed());
    googleDriveService.setTestDb(db);

    // Legitimate active callers succeed
    const facList = await googleDriveService.getAssignmentsForUser('fac_active');
    assert.equal(facList.length, 1);
    assert.equal(facList[0].id, 'asg_1');

    const dirList = await googleDriveService.getAssignmentsForUser('dir_active');
    assert.equal(dirList.length, 2);

    const stuList = await googleDriveService.getAssignmentsForUser('stu_active');
    assert.equal(stuList.length, 2);

    // Denied callers trigger zero assignments collection scans
    const scansBefore = db._ops.fullScans.length;
    await expectAuthError(() => googleDriveService.getAssignmentsForUser('nonexistent'), 403, 'USER_NOT_FOUND', 'getAssignments nonexistent');
    await expectAuthError(() => googleDriveService.getAssignmentsForUser('fac_deactivated'), 403, 'ACCOUNT_INACTIVE', 'getAssignments fac_deactivated');
    await expectAuthError(() => googleDriveService.getAssignmentsForUser('dir_pending'), 403, 'ACCOUNT_INACTIVE', 'getAssignments dir_pending');
    await expectAuthError(() => googleDriveService.getAssignmentsForUser('stu_pending'), 403, 'ACCOUNT_INACTIVE', 'getAssignments stu_pending');
    await expectAuthError(() => googleDriveService.getAssignmentsForUser('stu_missing_status'), 403, 'ACCOUNT_INACTIVE', 'getAssignments stu_missing_status');
    await expectAuthError(() => googleDriveService.getAssignmentsForUser('fac_no_inst'), 403, 'MISSING_INSTITUTION', 'getAssignments fac_no_inst');
    await expectAuthError(() => googleDriveService.getAssignmentsForUser('fac_bad_role'), 403, 'FORBIDDEN_ROLE', 'getAssignments fac_bad_role');
    assert.equal(db._ops.fullScans.length, scansBefore, 'Denied requests must not scan assignments collection');
  });

  // 6. getAssignmentFile, getAssignmentSubmissions, getSubmissionFile, getStudentsForSection
  await test('6. File downloads, submissions listing, and rosters block deactivated owners, pending users, and cross-inst access with zero Drive calls', async () => {
    const db = createMockDb(baseSeed());
    googleDriveService.setTestDb(db);
    resetDriveSpies();

    // Legitimate active access works
    const ownerPdf = await googleDriveService.getAssignmentFile('asg_1', 'fac_active');
    assert.ok(Buffer.isBuffer(ownerPdf.fileBuffer));
    const stuPdf = await googleDriveService.getAssignmentFile('asg_1', 'stu_active');
    assert.ok(Buffer.isBuffer(stuPdf.fileBuffer));
    const dirPdf = await googleDriveService.getAssignmentFile('asg_1', 'dir_active');
    assert.ok(Buffer.isBuffer(dirPdf.fileBuffer));
    const subs = await googleDriveService.getAssignmentSubmissions('asg_1', 'fac_active');
    assert.equal(subs.submissions.length, 2);
    const subPdf = await googleDriveService.getSubmissionFile('asg_1_stu_active', 'stu_active');
    assert.ok(Buffer.isBuffer(subPdf.fileBuffer));

    resetDriveSpies();

    // Deactivated OWNER cannot bypass auth on own assignment / submissions
    await expectAuthError(() => googleDriveService.getAssignmentFile('asg_owned_by_deact', 'fac_deactivated'), 403, 'ACCOUNT_INACTIVE', 'getAssignmentFile deactivated owner');
    await expectAuthError(() => googleDriveService.getAssignmentSubmissions('asg_owned_by_deact', 'fac_deactivated'), 403, 'ACCOUNT_INACTIVE', 'getAssignmentSubmissions deactivated owner');
    await expectAuthError(() => googleDriveService.getSubmissionFile('asg_owned_by_deact_stu_active', 'fac_deactivated'), 403, 'ACCOUNT_INACTIVE', 'getSubmissionFile deactivated owner');
    await expectAuthError(() => googleDriveService.getStudentsForSection({ department: DEPT, year: YEAR, section: SEC, requestingUserId: 'fac_deactivated' }), 403, 'ACCOUNT_INACTIVE', 'getStudentsForSection deactivated faculty');

    // Pending Director & cross-institution Director blocked
    await expectAuthError(() => googleDriveService.getAssignmentFile('asg_1', 'dir_pending'), 403, 'ACCOUNT_INACTIVE', 'getAssignmentFile pending director');
    await expectAuthError(() => googleDriveService.getAssignmentSubmissions('asg_1', 'dir_pending'), 403, 'ACCOUNT_INACTIVE', 'getAssignmentSubmissions pending director');
    await expectAuthError(() => googleDriveService.getSubmissionFile('asg_1_stu_active', 'dir_pending'), 403, 'ACCOUNT_INACTIVE', 'getSubmissionFile pending director');
    await expectAuthError(() => googleDriveService.getStudentsForSection({ department: DEPT, year: YEAR, section: SEC, requestingUserId: 'dir_pending' }), 403, 'ACCOUNT_INACTIVE', 'getStudentsForSection pending director');
    await expectAuthError(() => googleDriveService.getAssignmentFile('asg_1', 'dir_other_inst'), 403, null, 'getAssignmentFile cross-inst director');
    await expectAuthError(() => googleDriveService.getSubmissionFile('asg_1_stu_active', 'dir_other_inst'), 403, null, 'getSubmissionFile cross-inst director');

    // Pending/missing-status students cannot download own submission
    await expectAuthError(() => googleDriveService.getSubmissionFile('asg_1_stu_pending', 'stu_pending'), 403, 'ACCOUNT_INACTIVE', 'getSubmissionFile pending student');
    await expectAuthError(() => googleDriveService.getAssignmentFile('asg_1', 'stu_other_inst'), 403, 'FORBIDDEN_SCOPE', 'getAssignmentFile cross-inst student');

    assert.equal(driveCalls.length, 0, 'Zero Drive token/download calls permitted on denied requests');
  });

  // 7. StudyMaterialService & SubjectService fail closed on suspended/revoked/missing statuses & target validation
  await test('7. studyMaterialService and subjectService enforce strict active status and allocation status checks', async () => {
    const db = createMockDb(baseSeed());
    studyMaterialService.setTestDb(db);
    subjectService.setTestDb(db);

    const activeProfile = await studyMaterialService.getValidatedUserProfile('fac_active');
    assert.equal(activeProfile.uid, 'fac_active');
    const activeDir = await subjectService.getValidatedUserProfile('dir_active');
    assert.equal(activeDir.uid, 'dir_active');

    for (const [label] of INVALID_STATUSES) {
      await expectAuthError(() => studyMaterialService.getValidatedUserProfile(`fac_${label}`), 403, 'ACCOUNT_INACTIVE', `studyMaterial ${label}`);
      await expectAuthError(() => subjectService.getValidatedUserProfile(`fac_${label}`), 403, 'ACCOUNT_INACTIVE', `subjectService ${label}`);
    }

    // assignTeacherToSubject must reject missing-status and suspended target faculty
    for (const [label] of INVALID_STATUSES) {
      await expectAuthError(
        () => subjectService.assignTeacherToSubject({
          callerUid: 'dir_active',
          teacherUid: `fac_${label}`,
          subjectId: 'sub_cs201'
        }),
        400,
        'ACCOUNT_INACTIVE',
        `assignTeacherToSubject target ${label}`
      );
    }
    assert.equal(db._ops.writes.length, 0, 'No subject assignment writes allowed for invalid targets');
  });

  // 8. attendanceBulkService rejects deactivated faculty & revoked/inactive allocation status
  await test('8. attendanceBulkService rejects invalidated allocation status and deactivated faculty with active allocation', async () => {
    const db = createMockDb({
      ...baseSeed(),
      [`teacher_allocations/fac_rev_att_${DEPT}_${YEAR}_${SEC}`]: {
        teacherUid: 'fac_rev_att', institution: INST, department: DEPT, year: YEAR, section: SEC, authorized: true, status: 'revoked'
      },
      'users/fac_rev_att': {
        uid: 'fac_rev_att', email: 'fac.revatt@3b2b1.example.edu', name: 'Revoked Alloc Faculty',
        role: 'faculty', status: 'active', institution: INST, department: DEPT
      },
      'authorized_staff/fac.revatt@3b2b1.example.edu': { role: 'faculty', authorized: true }
    });
    attendanceBulkService.setTestDb(db);

    await expectAuthError(
      () => attendanceBulkService.getAttendanceRoster({
        callerUid: 'fac_deactivated',
        callerEmail: 'fac.deact@3b2b1.example.edu',
        department: DEPT,
        year: YEAR,
        section: SEC
      }),
      403,
      'ACCOUNT_INACTIVE',
      'attendance roster deactivated faculty'
    );

    await expectAuthError(
      () => attendanceBulkService.getAttendanceRoster({
        callerUid: 'fac_rev_att',
        callerEmail: 'fac.revatt@3b2b1.example.edu',
        department: DEPT,
        year: YEAR,
        section: SEC
      }),
      403,
      'UNAUTHORIZED_ALLOCATION',
      'attendance roster revoked allocation'
    );
  });

  // 9. HTTP routes: POST /api/storage/google/init-folder blocked for invalid statuses,
  //    while legitimate exceptions (GET /api/auth/verify, POST /api/storage/disconnect) still work
  await test('9. HTTP routes enforce init-folder authorization and preserve verify + disconnect exceptions', async () => {
    const db = createMockDb(baseSeed());
    googleDriveService.setTestDb(db);
    resetDriveSpies();

    const tokenUsers = {
      tok_fac_active: { uid: 'fac_active', email: 'fac.active@3b2b1.example.edu' },
      tok_fac_deact: { uid: 'fac_deactivated', email: 'fac.deact@3b2b1.example.edu' },
      tok_fac_pend: { uid: 'fac_pending_approval', email: 'fac.pending_approval@3b2b1.example.edu' },
      tok_fac_susp: { uid: 'fac_suspended', email: 'fac.suspended@3b2b1.example.edu' },
      tok_fac_miss: { uid: 'fac_missing', email: 'fac.missing@3b2b1.example.edu' },
      tok_fac_noinst: { uid: 'fac_no_inst', email: 'fac.noinst@3b2b1.example.edu' },
      tok_stu: { uid: 'stu_active', email: 'stu.active@3b2b1.example.edu' },
      tok_none: { uid: 'ghost_user', email: 'ghost@3b2b1.example.edu' }
    };

    setCustomAuthService({
      async verifyIdToken(tok) {
        const u = tokenUsers[tok];
        if (!u) {
          const e = new Error('Invalid token');
          e.code = 'auth/invalid-id-token';
          throw e;
        }
        return u;
      }
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // Active faculty init-folder succeeds
      const okRes = await fetch(`${base}/api/storage/google/init-folder`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_fac_active' }
      });
      assert.equal(okRes.status, 200);
      assert.equal(driveCalls.filter((c) => c.startsWith('getOrCreateCourseworkFolder:')).length, 1);

      resetDriveSpies();

      // Denied init-folder cases -> 403 + ZERO Drive calls
      const deniedCases = [
        ['tok_fac_deact', 'ACCOUNT_INACTIVE'],
        ['tok_fac_pend', 'ACCOUNT_INACTIVE'],
        ['tok_fac_susp', 'ACCOUNT_INACTIVE'],
        ['tok_fac_miss', 'ACCOUNT_INACTIVE'],
        ['tok_fac_noinst', 'MISSING_INSTITUTION'],
        ['tok_stu', 'FORBIDDEN_ROLE'],
        ['tok_none', null]
      ];
      for (const [tok, expectedCode] of deniedCases) {
        const r = await fetch(`${base}/api/storage/google/init-folder`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}` }
        });
        assert.equal(r.status, 403, `init-folder ${tok} expected 403, got ${r.status}`);
        const body = await r.json();
        assert.equal(body.success, false);
        if (expectedCode) assert.equal(body.code, expectedCode, `init-folder ${tok} code`);
        assert.ok(!String(body.error || '').includes('@'), 'No email leak in HTTP error');
      }
      assert.equal(driveCalls.length, 0, 'No Drive folder calls on denied init-folder requests');

      // Legitimate exception 1: GET /api/auth/verify works for pending/deactivated token identity
      const verifyRes = await fetch(`${base}/api/auth/verify`, {
        headers: { Authorization: 'Bearer tok_fac_pend' }
      });
      assert.equal(verifyRes.status, 200);
      const verifyBody = await verifyRes.json();
      assert.equal(verifyBody.uid, 'fac_pending_approval');

      // Legitimate exception 2: POST /api/storage/disconnect works for deactivated user to revoke OAuth grant
      const discRes = await fetch(`${base}/api/storage/disconnect`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_fac_deact' }
      });
      assert.equal(discRes.status, 200);
      assert.equal(driveCalls.includes('disconnect:fac_deactivated'), true);
    } finally {
      server.close();
      setCustomAuthService(null);
    }
  });

  // 10. accountAuthz edge cases: malformed profiles, contradictory flags, revokedAt, empty allocation status
  await test('10. accountAuthz rejects malformed profiles, contradictory flags, revokedAt, and empty/non-string allocation status', () => {
    for (const badProfile of [null, undefined, 'active', 42, [], ['active'], true]) {
      assert.equal(isAccountActive(badProfile), false);
      assert.throws(() => assertAccountActive(badProfile), (e) => e.statusCode === 403 && e.code === 'ACCOUNT_INACTIVE');
    }

    // Contradictory flags on user profile even when status === 'active'
    const contradictoryUserFlags = [
      { status: 'active', revoked: true },
      { status: 'active', deleted: true },
      { status: 'active', inactive: true },
      { status: 'active', suspended: true },
      { status: 'active', disabled: true },
      { status: 'active', revokedAt: '2026-12-01T00:00:00Z' },
      { status: 'active', deletedAt: '2026-12-01T00:00:00Z' }
    ];
    for (const u of contradictoryUserFlags) {
      assert.equal(isAccountActive(u), false, `contradictory user flags ${JSON.stringify(u)}`);
    }

    // Non-contradictory metadata allowed on active account
    assert.equal(isAccountActive({ status: 'active', revoked: false, revokedAt: null }), true);
    assert.equal(isAccountActive({ status: 'active', revokedAt: '' }), true);

    // Contradictory / malformed allocation records
    const badAllocs = [
      null,
      undefined,
      [],
      'authorized',
      { authorized: true, revoked: true },
      { authorized: true, deleted: true },
      { authorized: true, inactive: true },
      { authorized: true, suspended: true },
      { authorized: true, disabled: true },
      { authorized: true, revokedAt: '2026-12-01T00:00:00Z' },
      { authorized: true, deletedAt: 1700000000000 },
      { authorized: true, status: '' },
      { authorized: true, status: '   ' },
      { authorized: true, status: 123 },
      { authorized: true, status: 'revoked' },
      { authorized: false, status: 'active' }
    ];
    for (const a of badAllocs) {
      assert.equal(isAllocationActive(a), false, `bad alloc ${JSON.stringify(a)}`);
    }
    // Legacy canonical allocations omitting status (undefined or null) stay valid
    assert.equal(isAllocationActive({ authorized: true }), true);
    assert.equal(isAllocationActive({ authorized: true, status: undefined }), true);
    assert.equal(isAllocationActive({ authorized: true, status: null }), true);
    assert.equal(isAllocationActive({ authorized: true, status: 'active', revoked: false, revokedAt: null }), true);
  });

  // 11. getStudentSubmissions & getAssignmentSubmission enforce active status, role, ownership, and institution
  await test('11. getStudentSubmissions and getAssignmentSubmission enforce active status, student role, ownership, and institution isolation', async () => {
    const db = createMockDb({
      ...baseSeed(),
      'users/stu_inactive': { uid: 'stu_inactive', role: 'student', status: 'inactive', institution: INST, email: 'si@3b2b1.example.edu' },
      'users/stu_revoked': { uid: 'stu_revoked', role: 'student', status: 'revoked', institution: INST, email: 'sr@3b2b1.example.edu' },
      'users/stu_suspended': { uid: 'stu_suspended', role: 'student', status: 'suspended', institution: INST, email: 'ss@3b2b1.example.edu' },
      'users/stu_no_inst': { uid: 'stu_no_inst', role: 'student', status: 'active', institution: '  ', email: 'sn@3b2b1.example.edu' },
      'submissions/asg_cross_stu_active': {
        id: 'asg_cross_stu_active',
        assignmentId: 'asg_cross',
        studentUid: 'stu_active',
        teacherUid: 'fac_other_inst',
        institution: OTHER_INST,
        department: DEPT,
        year: YEAR,
        section: SEC
      },
      'submissions/asg_no_inst_stu_active': {
        id: 'asg_no_inst_stu_active',
        assignmentId: 'asg_no_inst',
        studentUid: 'stu_active',
        teacherUid: 'fac_active'
      }
    });
    googleDriveService.setTestDb(db);

    // Active student sees ONLY same-institution own submissions (excludes cross-inst & missing-inst)
    const activeSubs = await googleDriveService.getStudentSubmissions('stu_active');
    assert.ok(activeSubs.length >= 2);
    assert.ok(activeSubs.every((s) => s.studentUid === 'stu_active' && s.institution === INST));
    assert.ok(!activeSubs.some((s) => s.id === 'asg_cross_stu_active'));
    assert.ok(!activeSubs.some((s) => s.id === 'asg_no_inst_stu_active'));

    // Single submission fetch succeeds for active owner within same institution
    const oneSub = await googleDriveService.getAssignmentSubmission('asg_1', 'stu_active');
    assert.equal(oneSub.id, 'asg_1_stu_active');
    assert.equal(oneSub.institution, INST);

    // Cross-institution & missing-institution submission rejected
    await expectAuthError(() => googleDriveService.getAssignmentSubmission('asg_cross', 'stu_active'), 403, null, 'getAssignmentSubmission cross-inst');
    await expectAuthError(() => googleDriveService.getAssignmentSubmission('asg_no_inst', 'stu_active'), 403, null, 'getAssignmentSubmission missing-inst');

    // Nonexistent, non-active, bad-role, missing-inst callers blocked
    for (const [uid, code] of [
      ['ghost_student', 'USER_NOT_FOUND'],
      ['stu_pending', 'ACCOUNT_INACTIVE'],
      ['stu_inactive', 'ACCOUNT_INACTIVE'],
      ['stu_revoked', 'ACCOUNT_INACTIVE'],
      ['stu_suspended', 'ACCOUNT_INACTIVE'],
      ['stu_missing_status', 'ACCOUNT_INACTIVE'],
      ['fac_active', 'FORBIDDEN_ROLE'],
      ['stu_no_inst', 'MISSING_INSTITUTION']
    ]) {
      await expectAuthError(() => googleDriveService.getStudentSubmissions(uid), 403, code, `getStudentSubmissions ${uid}`);
      await expectAuthError(() => googleDriveService.getAssignmentSubmission('asg_1', uid), 403, code, `getAssignmentSubmission ${uid}`);
    }

    // HTTP route check: GET /api/submissions/my-submissions and /api/submissions/assignment/:id
    const tokenUsers = {
      tok_stu_ok: { uid: 'stu_active', email: 'stu.active@3b2b1.example.edu' },
      tok_stu_pend: { uid: 'stu_pending', email: 'stu.pend@3b2b1.example.edu' },
      tok_fac: { uid: 'fac_active', email: 'fac.active@3b2b1.example.edu' }
    };
    setCustomAuthService({
      async verifyIdToken(tok) {
        if (!tokenUsers[tok]) throw Object.assign(new Error('bad'), { code: 'auth/invalid-id-token' });
        return tokenUsers[tok];
      }
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const ok1 = await fetch(`${base}/api/submissions/my-submissions`, { headers: { Authorization: 'Bearer tok_stu_ok' } });
      assert.equal(ok1.status, 200);
      const ok1Body = await ok1.json();
      assert.ok(ok1Body.submissions.every((s) => s.institution === INST));

      const ok2 = await fetch(`${base}/api/submissions/assignment/asg_1`, { headers: { Authorization: 'Bearer tok_stu_ok' } });
      assert.equal(ok2.status, 200);

      const d1 = await fetch(`${base}/api/submissions/my-submissions`, { headers: { Authorization: 'Bearer tok_stu_pend' } });
      assert.equal(d1.status, 403);
      assert.equal((await d1.json()).code, 'ACCOUNT_INACTIVE');

      const d2 = await fetch(`${base}/api/submissions/assignment/asg_1`, { headers: { Authorization: 'Bearer tok_stu_pend' } });
      assert.equal(d2.status, 403);
      assert.equal((await d2.json()).code, 'ACCOUNT_INACTIVE');

      const d3 = await fetch(`${base}/api/submissions/assignment/asg_cross`, { headers: { Authorization: 'Bearer tok_stu_ok' } });
      assert.equal(d3.status, 403);

      const d4 = await fetch(`${base}/api/submissions/my-submissions`, { headers: { Authorization: 'Bearer tok_fac' } });
      assert.equal(d4.status, 403);
      assert.equal((await d4.json()).code, 'FORBIDDEN_ROLE');
    } finally {
      server.close();
      setCustomAuthService(null);
    }
  });

  // 12. Legacy compatibility evaluation (synthetic fixtures only)
  await test('12. Legacy compatibility evaluation documents exact fail-closed behavior', async () => {
    const db = createMockDb({
      ...baseSeed(),
      'users/legacy_fac_no_status': {
        uid: 'legacy_fac_no_status', email: 'leg.fac@3b2b1.example.edu',
        role: 'faculty', institution: INST, department: DEPT
      },
      'assignments/legacy_asg_no_inst': {
        id: 'legacy_asg_no_inst', title: 'Legacy Asg', teacherUid: 'fac_active',
        department: DEPT, year: YEAR, section: SEC, driveFileId: 'drive_leg'
      },
      'submissions/legacy_sub_no_inst': {
        id: 'legacy_sub_no_inst', assignmentId: 'asg_1', studentUid: 'stu_active',
        teacherUid: 'fac_active', driveFileId: 'drive_leg_sub'
      },
      [`teacher_allocations/fac_active_${YEAR}_Sec B`]: {
        teacherUid: 'fac_active', institution: INST, year: YEAR, section: 'Sec B', authorized: true
      }
    });
    googleDriveService.setTestDb(db);
    resetDriveSpies();

    // Missing status user fails closed
    await expectAuthError(() => googleDriveService.getAssignmentsForUser('legacy_fac_no_status'), 403, 'ACCOUNT_INACTIVE', 'legacy user missing status');
    // Missing institution assignment fails closed on owner download
    await expectAuthError(() => googleDriveService.getAssignmentFile('legacy_asg_no_inst', 'fac_active'), 403, null, 'legacy assignment missing institution');
    // Missing institution submission fails closed on owner download
    await expectAuthError(() => googleDriveService.getSubmissionFile('legacy_sub_no_inst', 'fac_active'), 403, null, 'legacy submission missing institution');
    // Batch 4 hardening: legacy 3-part allocation missing `department` requires trusted fallbackDepartment from faculty profile
    const legacyNoFallback = await googleDriveService.verifyTeacherAllocation('fac_active', DEPT, YEAR, 'Sec B', INST);
    assert.equal(legacyNoFallback.authorized, false);
    const legacyAllocCheck = await googleDriveService.verifyTeacherAllocation('fac_active', DEPT, YEAR, 'Sec B', INST, DEPT);
    assert.equal(legacyAllocCheck.authorized, true);
    assert.equal(legacyAllocCheck.allocationId, `fac_active_${YEAR}_Sec B`);
  });
} finally {
  googleDriveService.customDb = origDriveDb;
  googleDriveService.getValidAccessToken = origDriveToken;
  googleDriveService.downloadFile = origDriveDownload;
  googleDriveService.uploadFileToFolder = origDriveUpload;
  googleDriveService.getOrCreateCourseworkFolder = origDriveCoursework;
  googleDriveService.disconnect = origDriveDisconnect;
  studyMaterialService.customDb = origMatDb;
  subjectService.customDb = origSubjDb;
  attendanceBulkService.customDb = origAttDb;
}

console.log('------------------------------------------------------------------------');
console.log(`Batch 1 Results: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
