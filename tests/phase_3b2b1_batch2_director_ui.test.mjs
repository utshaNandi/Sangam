/**
 * Phase 3B-2B-1 (Batch 2) — Director Faculty Status & Allocation Eligibility Tests
 *
 * Covers pure frontend helpers used by DirectorViews.jsx and DirectorSubjectsView.jsx:
 * - Accurate status badge labels for active, pending_approval, inactive, suspended,
 *   revoked, disabled, deleted, missing, malformed, and unknown statuses
 * - Contradictory inactive/revoked/deleted/suspended/disabled flags & timestamps
 * - Missing UID, invalid role, missing/mismatched institution boundaries
 * - Allocation eligibility (canonical omitted status vs invalid/contradictory status)
 * - Subject teacher assignment filtering & stale selection rejection
 * - Duplicate faculty UID deduplication preserving status & flags
 * - Demo fixture compatibility (demo-fac-001..003 active vs demo-pend-fac-001 pending)
 * - Static hygiene check verifying zero backend/admin imports in frontend helper
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  normalizeFacultyStatus,
  getContradictoryFlag,
  getFacultyStatusMeta,
  isAllocationEligible,
  evaluateFacultyAllocationEligibility,
  filterEligibleSubjectTeachers
} from '../src/pages/Director/facultyEligibility.js';
import {
  deduplicateFacultyRecords,
  partitionStudentRecords
} from '../src/pages/Director/studentPartition.js';
import { DEMO_ACCOUNTS, DEMO_INSTITUTION } from '../scripts/fixtures/demoAcademicData.mjs';

const INST = 'TEST_INST';
const OTHER_INST = 'OTHER_INST';
const DEPT = 'Computer Science';
const YEAR = '2nd Year';

const matchDept = (a, b) => {
  const norm = (v) => String(v || '').trim().toLowerCase();
  if (norm(a) === norm(b)) return true;
  const pair = new Set([norm(a), norm(b)]);
  return pair.has('computer science') && pair.has('cse ai');
};
const matchYear = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.stack || err.message}`);
  }
}

console.log('\nPhase 3B-2B-1 (Batch 2) — Director Faculty Status & Eligibility Tests');
console.log('---------------------------------------------------------------------');

test('1. Status badge mapping accurately reflects all supported and unknown statuses', () => {
  const expected = [
    [{ status: 'active' }, 'active', 'Active', true],
    [{ status: ' ACTIVE ' }, 'active', 'Active', true],
    [{ status: 'pending_approval' }, 'pending_approval', 'Pending Approval', false],
    [{ status: 'inactive' }, 'inactive', 'Inactive', false],
    [{ status: 'suspended' }, 'suspended', 'Suspended', false],
    [{ status: 'revoked' }, 'revoked', 'Revoked', false],
    [{ status: 'disabled' }, 'disabled', 'Disabled', false],
    [{ status: 'deleted' }, 'deleted', 'Deleted', false],
    [{}, 'unknown', 'Status Unknown', false],
    [{ status: null }, 'unknown', 'Status Unknown', false],
    [{ status: '' }, 'unknown', 'Status Unknown', false],
    [{ status: '   ' }, 'unknown', 'Status Unknown', false],
    [{ status: 123 }, 'unknown', 'Status Unknown', false],
    [{ status: 'archived' }, 'unknown', 'Status Unknown', false],
    [null, 'unknown', 'Status Unknown', false],
    [[], 'unknown', 'Status Unknown', false]
  ];

  for (const [rec, key, label, eligible] of expected) {
    const meta = getFacultyStatusMeta(rec);
    assert.equal(meta.statusKey, key, `statusKey for ${JSON.stringify(rec)}`);
    assert.equal(meta.label, label, `label for ${JSON.stringify(rec)}`);
    assert.equal(meta.isEligibleStatus, eligible, `isEligibleStatus for ${JSON.stringify(rec)}`);
    if (!eligible) {
      assert.ok(meta.reason.length > 0, `reason must explain why ${label} is ineligible`);
    }
  }
  assert.equal(normalizeFacultyStatus('  Pending_Approval '), 'pending_approval');
  assert.equal(normalizeFacultyStatus(undefined), '');
});

test('2. Contradictory inactive/revoked/deleted/suspended/disabled flags override status=active', () => {
  const cases = [
    [{ status: 'active', revoked: true }, 'revoked', 'Revoked'],
    [{ status: 'active', revokedAt: '2026-12-01T00:00:00Z' }, 'revoked', 'Revoked'],
    [{ status: 'active', deleted: true }, 'deleted', 'Deleted'],
    [{ status: 'active', deletedAt: 1700000000000 }, 'deleted', 'Deleted'],
    [{ status: 'active', suspended: true }, 'suspended', 'Suspended'],
    [{ status: 'active', disabled: true }, 'disabled', 'Disabled'],
    [{ status: 'active', inactive: true }, 'inactive', 'Inactive']
  ];
  for (const [rec, flag, label] of cases) {
    assert.equal(getContradictoryFlag(rec), flag);
    const meta = getFacultyStatusMeta(rec);
    assert.equal(meta.label, label);
    assert.equal(meta.isEligibleStatus, false);
  }
  // Benign false/null/empty flags do not block active accounts
  assert.equal(getContradictoryFlag({ status: 'active', revoked: false, revokedAt: null, deletedAt: '' }), null);
  assert.equal(getFacultyStatusMeta({ status: 'active', revoked: false, revokedAt: null }).isEligibleStatus, true);
});

test('3. evaluateFacultyAllocationEligibility enforces UID, role, institution, and active status', () => {
  const valid = { uid: 'fac_1', role: 'faculty', status: 'active', institution: INST, email: 'f1@b2.example.edu' };
  const okRes = evaluateFacultyAllocationEligibility(valid, INST);
  assert.equal(okRes.eligible, true);
  assert.equal(okRes.uid, 'fac_1');

  // Canonical contract: only 'faculty' is eligible for allocations (aligned with firestore.rules, InteractiveBook, and Director queries)
  assert.equal(evaluateFacultyAllocationEligibility({ ...valid, role: 'teacher' }, INST).eligible, false);
  // Active canonical faculty remains eligible (case/whitespace normalized)
  assert.equal(evaluateFacultyAllocationEligibility({ ...valid, role: ' Faculty ' }, INST).eligible, true);

  // Missing / invalid UID
  assert.equal(evaluateFacultyAllocationEligibility({ ...valid, uid: '   ', id: '' }, INST).eligible, false);
  assert.equal(evaluateFacultyAllocationEligibility({ role: 'faculty', status: 'active', institution: INST }, INST).eligible, false);

  // Invalid role
  for (const badRole of ['student', 'director', 'admin', 'guest', '', null]) {
    assert.equal(evaluateFacultyAllocationEligibility({ ...valid, role: badRole }, INST).eligible, false, `role=${badRole}`);
  }

  // Missing or mismatched institution
  assert.equal(evaluateFacultyAllocationEligibility({ ...valid, institution: '' }, INST).eligible, false);
  assert.equal(evaluateFacultyAllocationEligibility({ ...valid, institution: OTHER_INST }, INST).eligible, false);
  assert.equal(evaluateFacultyAllocationEligibility(valid, '').eligible, false);

  // Non-active statuses and contradictory flags
  for (const bad of ['pending_approval', 'inactive', 'suspended', 'revoked', 'disabled', 'deleted', 'unknown', '', null]) {
    assert.equal(evaluateFacultyAllocationEligibility({ ...valid, status: bad }, INST).eligible, false, `status=${bad}`);
  }
  assert.equal(evaluateFacultyAllocationEligibility({ ...valid, revoked: true }, INST).eligible, false);
  assert.equal(evaluateFacultyAllocationEligibility(null, INST).eligible, false);
});

test('4. isAllocationEligible supports canonical omitted status and blocks revoked/contradictory allocations', () => {
  assert.equal(isAllocationEligible({ authorized: true }), true);
  assert.equal(isAllocationEligible({ authorized: true, status: undefined }), true);
  assert.equal(isAllocationEligible({ authorized: true, status: null }), true);
  assert.equal(isAllocationEligible({ authorized: true, status: 'active' }), true);

  for (const bad of [
    null,
    undefined,
    [],
    { authorized: false },
    { authorized: false, status: 'active' },
    { authorized: true, status: '' },
    { authorized: true, status: '   ' },
    { authorized: true, status: 'revoked' },
    { authorized: true, status: 'inactive' },
    { authorized: true, status: 'suspended' },
    { authorized: true, status: 'deleted' },
    { authorized: true, revoked: true },
    { authorized: true, revokedAt: '2026-12-10T00:00:00Z' },
    { authorized: true, deleted: true },
    { authorized: true, disabled: true },
    { authorized: true, inactive: true }
  ]) {
    assert.equal(isAllocationEligible(bad), false, `bad alloc ${JSON.stringify(bad)}`);
  }
});

test('5. filterEligibleSubjectTeachers excludes ineligible, cross-inst, and revoked-allocation faculty', () => {
  const subject = { id: 'sub_1', name: 'DSA', department: DEPT, year: YEAR, institution: INST };
  const facultyList = [
    { uid: 'fac_ok', role: 'faculty', status: 'active', institution: INST, name: 'Active Eligible' },
    { uid: 'fac_pend', role: 'faculty', status: 'pending_approval', institution: INST, name: 'Pending' },
    { uid: 'fac_inact', role: 'faculty', status: 'inactive', institution: INST, name: 'Inactive' },
    { uid: 'fac_susp', role: 'faculty', status: 'suspended', institution: INST, name: 'Suspended' },
    { uid: 'fac_rev', role: 'faculty', status: 'active', revoked: true, institution: INST, name: 'Contradictory' },
    { uid: 'fac_nostat', role: 'faculty', institution: INST, name: 'Missing Status' },
    { uid: 'fac_other', role: 'faculty', status: 'active', institution: OTHER_INST, name: 'Cross Inst' },
    { uid: 'fac_noalloc', role: 'faculty', status: 'active', institution: INST, name: 'No Alloc' }
  ];
  const allocationsList = [
    { id: 'a1', teacherUid: 'fac_ok', institution: INST, department: 'CSE AI', year: YEAR, section: 'Sec A', authorized: true },
    { id: 'a2', teacherUid: 'fac_ok', institution: INST, department: DEPT, year: YEAR, section: 'Sec B', authorized: true, status: 'revoked' },
    { id: 'a3', teacherUid: 'fac_pend', institution: INST, department: DEPT, year: YEAR, section: 'Sec A', authorized: true },
    { id: 'a4', teacherUid: 'fac_inact', institution: INST, department: DEPT, year: YEAR, section: 'Sec A', authorized: true },
    { id: 'a5', teacherUid: 'fac_susp', institution: INST, department: DEPT, year: YEAR, section: 'Sec A', authorized: true },
    { id: 'a6', teacherUid: 'fac_rev', institution: INST, department: DEPT, year: YEAR, section: 'Sec A', authorized: true },
    { id: 'a7', teacherUid: 'fac_nostat', institution: INST, department: DEPT, year: YEAR, section: 'Sec A', authorized: true },
    { id: 'a8', teacherUid: 'fac_other', institution: OTHER_INST, department: DEPT, year: YEAR, section: 'Sec A', authorized: true }
  ];

  const eligible = filterEligibleSubjectTeachers({
    facultyList,
    allocationsList,
    subject,
    assignmentsBySubject: new Map([['sub_1', [{ teacherUid: 'fac_ok', section: 'Sec A' }]]]),
    directorInstitution: INST,
    isMatchingDepartment: matchDept,
    isMatchingYear: matchYear
  });

  assert.equal(eligible.length, 1);
  assert.equal(eligible[0].uid, 'fac_ok');
  assert.deepEqual(eligible[0].allocatedSections, ['Sec A'], 'Revoked Sec B allocation must be excluded');
  assert.deepEqual(eligible[0].assignedSections, ['Sec A']);

  // Cross-institution subject returns empty list
  assert.equal(filterEligibleSubjectTeachers({
    facultyList,
    allocationsList,
    subject: { ...subject, institution: OTHER_INST },
    directorInstitution: INST,
    isMatchingDepartment: matchDept,
    isMatchingYear: matchYear
  }).length, 0);
});

test('6. Duplicate faculty record deduplication preserves canonical status and flags', () => {
  const deduped = deduplicateFacultyRecords([
    { id: 'email_doc_uid', uid: 'fac_dup', email: 'dup@b2.example.edu', role: 'faculty', status: 'active', institution: INST },
    { id: 'fac_dup', uid: 'fac_dup', email: 'dup@b2.example.edu', role: 'faculty', status: 'pending_approval', institution: INST }
  ]);
  assert.equal(deduped.length, 1);
  assert.equal(deduped[0].id, 'fac_dup');
  assert.equal(deduped[0].status, 'pending_approval', 'Canonical doc status must win');
  assert.equal(evaluateFacultyAllocationEligibility(deduped[0], INST).eligible, false);
});

test('7. Demo fixtures compatibility: active demo faculty eligible, pending demo faculty blocked', () => {
  const demoFaculty = DEMO_ACCOUNTS.filter((a) => a.role === 'faculty');
  const eligible = demoFaculty.filter((f) => evaluateFacultyAllocationEligibility(f, DEMO_INSTITUTION).eligible);
  const blocked = demoFaculty.filter((f) => !evaluateFacultyAllocationEligibility(f, DEMO_INSTITUTION).eligible);

  assert.equal(eligible.length, 3, 'Expected 3 active demo faculty');
  assert.equal(blocked.length, 1, 'Expected 1 pending demo faculty');
  assert.equal(blocked[0].uid, 'demo-pend-fac-001');
  assert.equal(getFacultyStatusMeta(blocked[0]).label, 'Pending Approval');
});

test('8. Approved/pending student partitioning and search behavior remain intact', () => {
  const { pendingList, activeList } = partitionStudentRecords([
    { id: 's1', uid: 's1', email: 's1@b2.example.edu', status: 'active', createdAt: '2026-10-01T00:00:00Z' },
    { id: 's2', uid: 's2', email: 's2@b2.example.edu', status: 'pending_approval', createdAt: '2026-10-02T00:00:00Z' }
  ]);
  assert.equal(activeList.length, 1);
  assert.equal(pendingList.length, 1);
});

test('9. Frontend UI source guards: no server imports, stale-selection protection, revoke preserved', () => {
  const helperSrc = fs.readFileSync(path.resolve('src/pages/Director/facultyEligibility.js'), 'utf8');
  assert.ok(!helperSrc.includes('firebase-admin'), 'Must not import firebase-admin');
  assert.ok(!helperSrc.includes('server/'), 'Must not import server/ modules');
  assert.ok(!helperSrc.includes('authorized_staff'), 'Must not expose staff allowlist collections');

  const viewsSrc = fs.readFileSync(path.resolve('src/pages/Director/DirectorViews.jsx'), 'utf8');
  assert.ok(viewsSrc.includes('disabled={!eligibility.eligible}'), 'Assign Class must disable for ineligible faculty');
  assert.ok(viewsSrc.includes('handleRevokeAllocation'), 'Revoke action must remain preserved for ineligible faculty');
  assert.ok(viewsSrc.includes('evaluateFacultyAllocationEligibility(latestFaculty, institution)'), 'Handler must recheck latest faculty list');

  const subjSrc = fs.readFileSync(path.resolve('src/pages/Director/DirectorSubjectsView.jsx'), 'utf8');
  assert.ok(subjSrc.includes('filterEligibleSubjectTeachers'), 'Subject view must reuse strict eligibility helper');
  assert.ok(subjSrc.includes('Previously selected faculty member is no longer eligible'), 'Modal must clear stale teacher selection');
  assert.ok(subjSrc.includes('handleRevokeAssignment'), 'Subject assignment revocation must remain preserved');
});

console.log('---------------------------------------------------------------------');
console.log(`Batch 2 Results: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
