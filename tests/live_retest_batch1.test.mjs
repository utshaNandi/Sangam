import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = process.cwd();
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

async function loadHelper(rel) {
  const full = path.join(ROOT, rel);
  if (!fs.existsSync(full)) return null;
  return await import(pathToFileURL(full).href);
}

// =============================================================================
// TASK 1 — Student Dashboard Assignment Consistency
// =============================================================================

test('LRB1-1: StudentDashboard uses shared submission-aware summary helper (no hardcoded progress: 0)', () => {
  const dash = readSrc('src/pages/Student/StudentDashboard.jsx');
  assert.ok(
    dash.includes('summarizeStudentAssignments('),
    'StudentDashboard must derive assignment counts via summarizeStudentAssignments() instead of raw studentAssignments.length'
  );
  assert.ok(
    !dash.includes('const pendingAssignmentsCount = studentAssignments.length;'),
    'StudentDashboard must not set pendingAssignmentsCount to raw liveAssignments.length'
  );
  assert.ok(
    !/progress:\s*0\s*\}/.test(dash),
    'StudentDashboard must not hardcode progress: 0 on assignments'
  );
  assert.ok(
    dash.includes('assignmentCount={upcomingAssignmentsCount}'),
    'HeroBox upcoming assignment count must exclude submitted, closed, and expired assignments'
  );
});

test('LRB1-2: Mixed submitted/pending, all submitted, empty, duplicate IDs, and resubmission semantics', async () => {
  const mod = await loadHelper('src/utils/studentAssignmentStats.js');
  assert.ok(mod?.summarizeStudentAssignments, 'Missing src/utils/studentAssignmentStats.js helper');
  const { summarizeStudentAssignments } = mod;

  const nowMs = new Date('2027-01-01T12:00:00Z').getTime();
  const futureDate = '2027-01-20';

  const makeAsg = (id, overrides = {}) => ({
    id,
    title: `Assignment ${id}`,
    subject: 'DSA',
    dueDate: futureDate,
    status: 'Active',
    isSubmitted: false,
    submission: null,
    ...overrides
  });

  // 2 active, 0 submitted = 2 pending, 2 upcoming
  const r0 = summarizeStudentAssignments([makeAsg('a1'), makeAsg('a2')], { nowMs });
  assert.equal(r0.pendingCount, 2);
  assert.equal(r0.upcomingCount, 2);
  assert.equal(r0.submittedCount, 0);
  assert.equal(r0.pendingAssignments.length, 2);

  // 2 active, 1 submitted = 1 pending, 1 upcoming
  const r1 = summarizeStudentAssignments([
    makeAsg('a1', { isSubmitted: true, submission: { id: 'sub_1', version: 1 } }),
    makeAsg('a2')
  ], { nowMs });
  assert.equal(r1.pendingCount, 1);
  assert.equal(r1.upcomingCount, 1);
  assert.equal(r1.submittedCount, 1);
  assert.deepEqual(r1.pendingAssignments.map((a) => a.id), ['a2']);
  assert.equal(r1.pendingAssignments[0].progress, 0);

  // 2 active, 2 submitted = 0 pending, 0 upcoming
  const r2 = summarizeStudentAssignments([
    makeAsg('a1', { isSubmitted: true, submission: { id: 'sub_1', version: 1 } }),
    makeAsg('a2', { isSubmitted: false, submission: { id: 'sub_2', version: 1 } }) // fallback via submission object
  ], { nowMs });
  assert.equal(r2.pendingCount, 0);
  assert.equal(r2.upcomingCount, 0);
  assert.equal(r2.submittedCount, 2);
  assert.equal(r2.pendingAssignments.length, 0);

  // Resubmission (version 2 / updated timestamp) must never increase pending count
  const rResub = summarizeStudentAssignments([
    makeAsg('a1', { isSubmitted: true, submission: { id: 'sub_1', version: 2, isResubmission: true } }),
    makeAsg('a2', { isSubmitted: true, submission: { id: 'sub_2', version: 3, isResubmission: true } })
  ], { nowMs });
  assert.equal(rResub.pendingCount, 0);
  assert.equal(rResub.upcomingCount, 0);
  assert.equal(rResub.submittedCount, 2);

  // Duplicate IDs from backend must not double-count (submitted entry wins safely)
  const rDup = summarizeStudentAssignments([
    makeAsg('a1', { isSubmitted: false }),
    makeAsg('a1', { isSubmitted: true, submission: { id: 'sub_1' } })
  ], { nowMs });
  assert.equal(rDup.totalCount, 1);
  assert.equal(rDup.pendingCount, 0);
  assert.equal(rDup.upcomingCount, 0);

  // Empty / non-array input
  const rEmpty = summarizeStudentAssignments([], { nowMs });
  assert.equal(rEmpty.pendingCount, 0);
  assert.equal(rEmpty.upcomingCount, 0);
  assert.equal(rEmpty.submittedCount, 0);
  assert.deepEqual(rEmpty.pendingAssignments, []);
});

test('LRB1-3: Closed and expired assignments excluded from upcoming (preserving StudentAssignments deadline semantics)', async () => {
  const mod = await loadHelper('src/utils/studentAssignmentStats.js');
  assert.ok(mod?.summarizeStudentAssignments && mod?.isAssignmentDeadlinePassed, 'Missing deadline helpers');
  const { summarizeStudentAssignments, isAssignmentDeadlinePassed } = mod;

  // Date-only deadline stays active through local end-of-day 23:59:59.999
  const sameDayEarly = new Date('2027-01-10T10:00:00').getTime();
  const sameDayLate = new Date('2027-01-10T23:59:58').getTime();
  const nextDay = new Date('2027-01-11T00:00:01').getTime();
  assert.equal(isAssignmentDeadlinePassed('2027-01-10', sameDayEarly), false);
  assert.equal(isAssignmentDeadlinePassed('2027-01-10', sameDayLate), false);
  assert.equal(isAssignmentDeadlinePassed('2027-01-10', nextDay), true);
  assert.equal(isAssignmentDeadlinePassed('invalid-date', nextDay), false);
  assert.equal(isAssignmentDeadlinePassed('', nextDay), false);

  const nowMs = new Date('2027-01-15T12:00:00Z').getTime();
  const result = summarizeStudentAssignments([
    { id: 'active_future', title: 'Active', dueDate: '2027-01-20', status: 'Active', isSubmitted: false },
    { id: 'expired_open', title: 'Expired Open', dueDate: '2027-01-10', status: 'Active', isSubmitted: false },
    { id: 'closed_future', title: 'Closed', dueDate: '2027-01-25', status: 'closed', isSubmitted: false },
    { id: 'submitted_past', title: 'Submitted Past', dueDate: '2027-01-05', status: 'Active', isSubmitted: true }
  ], { nowMs });

  // Only active_future is upcoming; closed and expired are excluded from upcoming.
  assert.equal(result.upcomingCount, 1);
  // Closed and submitted are excluded from pending; expired-but-open remains pending with isPastDue=true.
  assert.equal(result.pendingCount, 2);
  assert.equal(result.submittedCount, 1);
  assert.equal(result.pendingAssignments.find((a) => a.id === 'expired_open')?.status, 'Past Due');
  assert.equal(result.pendingAssignments.find((a) => a.id === 'active_future')?.status, 'Pending');
});

// =============================================================================
// TASK 2 — Publication Status Synchronization (StudyMaterialHost -> FacultyDriveView)
// =============================================================================

test('LRB1-4: TeacherApp, StudyMaterialHost, StudyMaterialRef, and FacultyDriveView wire mutation-aware refresh without reload/polling', () => {
  const teacherApp = readSrc('src/pages/Teacher/TeacherApp.jsx');
  const host = readSrc('src/pages/Teacher/StudyMaterial/StudyMaterialHost.jsx');
  const ref = readSrc('src/pages/Teacher/StudyMaterial/StudyMaterialRef.jsx');
  const driveView = readSrc('src/pages/Teacher/FacultyDriveView.jsx');

  // TeacherApp tracks dirty state and passes refreshVersion to FacultyDriveView
  assert.ok(teacherApp.includes('driveRefreshVersion'), 'TeacherApp must track driveRefreshVersion');
  assert.ok(teacherApp.includes('onDriveMutated='), 'TeacherApp must pass onDriveMutated to StudyMaterialHost');
  assert.ok(teacherApp.includes('refreshVersion={driveRefreshVersion}'), 'TeacherApp must pass refreshVersion to FacultyDriveView');
  assert.ok(!teacherApp.includes('window.location.reload'), 'Must not use window.location.reload');

  // StudyMaterialHost forwards onDriveMutated
  assert.ok(host.includes('onDriveMutated'), 'StudyMaterialHost must accept and forward onDriveMutated');

  // StudyMaterialRef notifies on successful publish, update, remove, upload, createFolder
  assert.ok(ref.includes('onDriveMutated'), 'StudyMaterialRef must accept onDriveMutated');
  const mutateCalls = ref.match(/onDriveMutated\?\.\(\)/g) || [];
  assert.ok(mutateCalls.length >= 5, `Expected >=5 onDriveMutated?.() calls across publish/update/remove/upload/createFolder, found ${mutateCalls.length}`);

  // FacultyDriveView refreshes on refreshVersion and guards against stale async responses
  assert.ok(driveView.includes('refreshVersion'), 'FacultyDriveView must accept refreshVersion prop');
  assert.ok(driveView.includes('isLatestDriveRequest'), 'FacultyDriveView must reject stale async browseDriveTree responses');
  assert.ok(!driveView.includes('setInterval('), 'Must not use setInterval polling');
  assert.ok(!driveView.includes('window.location.reload'), 'Must not use window.location.reload');
});

test('LRB1-5: Mutation-aware refresh coordinator handles publish, unpublish, multi-section, cancel/fail, folder preservation, and stale responses', async () => {
  const mod = await loadHelper('src/utils/driveRefreshCoordinator.js');
  assert.ok(
    mod?.createDriveDirtyTracker && mod?.createLatestRequestGuard,
    'Missing src/utils/driveRefreshCoordinator.js helper'
  );
  const { createDriveDirtyTracker, createLatestRequestGuard } = mod;

  // 1. Read-only open + Back -> zero refresh triggered
  const tracker = createDriveDirtyTracker();
  tracker.beginSession();
  assert.equal(tracker.consumeDirtyOnExit(), false);

  // 2. Failed or cancelled publish -> mutation never marked -> zero refresh
  tracker.beginSession();
  assert.equal(tracker.consumeDirtyOnExit(), false);

  // 3. Successful publish -> dirty consumed once (no reload loop)
  tracker.beginSession();
  tracker.markMutated();
  assert.equal(tracker.consumeDirtyOnExit(), true);
  assert.equal(tracker.consumeDirtyOnExit(), false);

  // 4. Multi-section publish / unpublish calls markMutated repeatedly -> coalesces to 1 refresh on Back
  tracker.beginSession();
  tracker.markMutated(); // Section A published
  tracker.markMutated(); // Section B published
  tracker.markMutated(); // Section A unpublished
  assert.equal(tracker.consumeDirtyOnExit(), true);
  assert.equal(tracker.consumeDirtyOnExit(), false);

  // 5. Monotonic latest-request guard discards stale out-of-order async responses
  const guard = createLatestRequestGuard();
  const req1 = guard.nextId();
  const req2 = guard.nextId();
  assert.equal(guard.isLatest(req1), false, 'Stale request #1 must be rejected after request #2 begins');
  assert.equal(guard.isLatest(req2), true, 'Newest request #2 must be accepted');

  // 6. Simulated publish -> return -> unpublish -> return state sync preserving currentFolderId
  let activeFolder = 'folder_subject_cs01';
  let browseCalls = 0;
  let treeState = [{ id: 'file_1', isPublished: false, publications: [] }];
  const serverResponses = [
    // After publish to Sec A & Sec B
    [{ id: 'file_1', isPublished: true, publications: [{ id: 'm1', section: 'Sec A' }, { id: 'm2', section: 'Sec B' }] }],
    // After unpublish both -> reverts to draft
    [{ id: 'file_1', isPublished: false, publications: [] }]
  ];

  const simulateBack = () => {
    if (!tracker.consumeDirtyOnExit()) return;
    const reqId = guard.nextId();
    const next = serverResponses[browseCalls++];
    if (!guard.isLatest(reqId)) return;
    treeState = next;
    // Preserve folder if still valid (matches FacultyDriveView.jsx:408)
    const validFolders = new Set(['folder_subject_cs01']);
    activeFolder = validFolders.has(activeFolder) ? activeFolder : null;
  };

  // Publish flow
  tracker.beginSession();
  tracker.markMutated();
  simulateBack();
  assert.equal(browseCalls, 1);
  assert.equal(treeState[0].isPublished, true);
  assert.equal(treeState[0].publications.length, 2);
  assert.equal(activeFolder, 'folder_subject_cs01');

  // Cancelled flow -> no extra call
  tracker.beginSession();
  simulateBack();
  assert.equal(browseCalls, 1);

  // Unpublish flow -> reverts to draft, preserves folder
  tracker.beginSession();
  tracker.markMutated();
  simulateBack();
  assert.equal(browseCalls, 2);
  assert.equal(treeState[0].isPublished, false);
  assert.equal(treeState[0].publications.length, 0);
  assert.equal(activeFolder, 'folder_subject_cs01');
});
