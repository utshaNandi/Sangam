import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { googleDriveService } from '../server/services/googleDriveService.js';

const FORBIDDEN_KEYS = [
  'driveFileId', 'historicalDriveFileIds', 'previousVersions',
  'fileUrl', 'downloadUrl', 'folderId', 'storagePath',
  'uploadSessionId', 'answerText', 'thumbnailUrl'
];

function createOversightDb({ extraAssignments = 0 } = {}) {
  const store = {
    users: {
      'dir-a': { uid: 'dir-a', email: 'dira@inst.edu', role: 'director', institution: 'INST_A', status: 'active' },
      'dir-b': { uid: 'dir-b', email: 'dirb@other.edu', role: 'director', institution: 'INST_B', status: 'active' },
      'fac-1': { uid: 'fac-1', email: 'fac1@inst.edu', role: 'faculty', institution: 'INST_A', department: 'Computer Science', status: 'active' },
      'stu-1': { uid: 'stu-1', name: 'Priya', email: 's1@inst.edu', roll: 'CS01', role: 'student', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Section B', status: 'active' },
      'stu-2': { uid: 'stu-2', name: 'Aarav', email: 's2@inst.edu', roll: 'CS02', role: 'student', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'B', status: 'active' },
      'stu-3': { uid: 'stu-3', name: 'Diya', email: 's3@inst.edu', roll: 'CS03', role: 'student', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', status: 'active' },
      // Must be excluded from Sec B eligible counts:
      'stu-sec-a': { uid: 'stu-sec-a', name: 'Rohan', email: 'sa@inst.edu', role: 'student', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'A', status: 'active' },
      'stu-inactive': { uid: 'stu-inactive', name: 'Old', email: 'old@inst.edu', role: 'student', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'B', status: 'suspended' },
      'stu-pending': { uid: 'stu-pending', name: 'Pend', email: 'pend@inst.edu', role: 'student', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'B', status: 'pending' },
      'stu-other-inst': { uid: 'stu-other-inst', name: 'Other', email: 'ot@other.edu', role: 'student', institution: 'INST_B', department: 'Computer Science', year: '2nd Year', section: 'B', status: 'active' }
    },
    authorized_staff: {
      'dira@inst.edu': { email: 'dira@inst.edu', role: 'director', active: true, institution: 'INST_A' },
      'dirb@other.edu': { email: 'dirb@other.edu', role: 'director', active: true, institution: 'INST_B' },
      'fac1@inst.edu': { email: 'fac1@inst.edu', role: 'faculty', active: true, institution: 'INST_A' }
    },
    assignments: {
      'asg-sec-b': {
        id: 'asg-sec-b', title: 'DSA Lab B', description: 'Trees', subject: 'Data Structures', subjectCode: 'CS201',
        department: 'Computer Science', year: '2nd Year', section: 'B', institution: 'INST_A',
        dueDate: new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10), maxMarks: 25, teacherUid: 'fac-1', teacherName: 'Prof. Ananya',
        driveFileId: 'drv-q1', driveFileName: 'Q1.pdf', createdAt: '2026-12-20T10:00:00.000Z'
      },
      'asg-year': {
        id: 'asg-year', title: 'Year-Wide Quiz', subject: 'DSA', subjectCode: 'CS201',
        department: 'Computer Science', year: '2nd Year', section: '', isYearWide: true, scope: 'year',
        institution: 'INST_A', dueDate: '2020-01-01', maxMarks: 10, teacherUid: 'fac-1', teacherName: 'Prof. Ananya',
        driveFileId: 'drv-q2', driveFileName: 'Q2.pdf', createdAt: '2026-12-19T10:00:00.000Z'
      }
    },
    submissions: {
      // Duplicate submission docs for stu-1 on asg-sec-b -> must count ONCE!
      'asg-sec-b_stu-1': {
        id: 'asg-sec-b_stu-1', assignmentId: 'asg-sec-b', studentUid: 'stu-1', studentName: 'Priya',
        institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'B',
        driveFileId: 'drv-ans-secret', historicalDriveFileIds: ['drv-old-ans'], fileName: 'secret.pdf',
        submittedAt: '2026-12-22T10:00:00.000Z', status: 'Submitted'
      },
      'asg-sec-b_stu-1_dup': {
        id: 'asg-sec-b_stu-1_dup', assignmentId: 'asg-sec-b', studentUid: 'stu-1', studentName: 'Priya',
        institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'B',
        driveFileId: 'drv-ans-secret-2', submittedAt: '2026-12-23T10:00:00.000Z', status: 'Submitted'
      },
      // Year-wide assignment: 1 submission from Sec A (excluded when viewing Sec B) + 1 from Sec B
      'asg-year_stu-a': {
        id: 'asg-year_stu-a', assignmentId: 'asg-year', studentUid: 'stu-sec-a', studentName: 'Rohan',
        institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'A',
        driveFileId: 'drv-ans-a', submittedAt: '2026-12-21T10:00:00.000Z'
      },
      'asg-year_stu-2': {
        id: 'asg-year_stu-2', assignmentId: 'asg-year', studentUid: 'stu-2', studentName: 'Aarav',
        institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'B',
        driveFileId: 'drv-ans-2', submittedAt: '2026-12-21T11:00:00.000Z'
      }
    }
  };
  for (let i = 0; i < extraAssignments; i++) {
    const id = `asg_bulk_${i}`;
    store.assignments[id] = {
      id, title: `Bulk ${i}`, department: 'Computer Science', year: '2nd Year', section: 'B',
      institution: 'INST_A', dueDate: '2026-12-31', maxMarks: 20, teacherUid: 'fac-1', createdAt: new Date(Date.now() - i * 1000).toISOString()
    };
  }
  let queryCount = 0;
  const makeDoc = (col, id) => ({
    id,
    async get() {
      const val = store[col]?.[id];
      return { exists: val !== undefined, id, data: () => (val ? structuredClone(val) : undefined), ref: this };
    }
  });
  return {
    getQueryCount: () => queryCount,
    resetQueryCount: () => { queryCount = 0; },
    collection(col) {
      const makeQ = (filters = []) => ({
        where(f, op, v) { return makeQ([...filters, { f, op, v }]); },
        async get() {
          queryCount++;
          const docs = [];
          for (const [id, raw] of Object.entries(store[col] || {})) {
            const ok = filters.every(({ f, op, v }) => {
              if (op === '==') return raw[f] === v;
              if (op === 'in') return Array.isArray(v) && v.includes(raw[f]);
              return false;
            });
            if (ok) docs.push({ id, exists: true, data: () => structuredClone(raw), ref: makeDoc(col, id) });
          }
          return { docs, empty: docs.length === 0, size: docs.length, forEach: (cb) => docs.forEach(cb) };
        }
      });
      return { doc: (id) => makeDoc(col, id), where: (f, op, v) => makeQ([{ f, op, v }]), get: () => makeQ([]).get() };
    }
  };
}

test('10.8B.2B Director oversight summary: exact eligibility, dedup, year-wide scoping, zero N+1, zero leakage', async () => {
  const origDb = googleDriveService.getDb;
  const db = createOversightDb({ extraAssignments: 65 });
  try {
    googleDriveService.getDb = () => db;
    db.resetQueryCount();

    const summary = await googleDriveService.getDirectorOversightSummary({
      requestingUserId: 'dir-a',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Section B'
    });
    assert.equal(summary.success, true);
    assert.equal(summary.oversightOnly, true);
    assert.equal(summary.totalEligibleStudents, 3, 'Only active Sec B students in INST_A count (excludes Sec A, suspended, pending, INST_B, faculty, director)');
    assert.equal(summary.assignments.length, 67);
    // Zero N+1: 1 assignments + 1 teacher_subject_assignments + 1 teacher_allocations + 1 subjects + 1 users + ceil(67/30)=3 batched submission queries = 8 total (constant + batched, NOT 67+!)
    assert.ok(db.getQueryCount() <= 8, `Expected <= 8 queries for 67 assignments, got ${db.getQueryCount()}`);

    const secB = summary.assignments.find((a) => a.id === 'asg-sec-b');
    assert.equal(secB.maxMarks, 25);
    assert.equal(secB.submittedCount, 1, 'Duplicate submission docs for stu-1 must count ONCE');
    assert.equal(secB.pendingCount, 2);
    assert.equal(secB.completionPercent, 33);
    assert.equal(secB.isClosed, false);

    const yearWide = summary.assignments.find((a) => a.id === 'asg-year');
    assert.equal(yearWide.isYearWide, true);
    assert.equal(yearWide.submittedCount, 1, 'Sec A submission must NOT inflate Sec B count on year-wide assignment');
    assert.equal(yearWide.pendingCount, 2);
    assert.equal(yearWide.isClosed, true);

    for (const a of summary.assignments) {
      for (const fk of FORBIDDEN_KEYS) {
        assert.equal(fk in a, false, `Summary assignment MUST NOT leak ${fk}`);
      }
    }

    // Detail modal: deduped submitted + accurate pendingStudents[] + zero private keys
    const detail = await googleDriveService.getAssignmentSubmissions('asg-sec-b', 'dir-a', { section: 'Section B' });
    assert.equal(detail.oversightOnly, true);
    assert.equal(detail.totalEligibleStudents, 3);
    assert.equal(detail.submittedCount, 1);
    assert.equal(detail.pendingCount, 2);
    assert.equal(detail.completionPercent, 33);
    assert.deepEqual(detail.pendingStudents.map((s) => s.studentUid).sort(), ['stu-2', 'stu-3']);
    const rawDetail = JSON.stringify(detail);
    assert.doesNotMatch(rawDetail, /drv-ans-secret|drv-old-ans|secret\.pdf/);

    // Zero eligible section (Section C): 0%, never NaN
    const emptySec = await googleDriveService.getDirectorOversightSummary({
      requestingUserId: 'dir-a',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Section C'
    });
    assert.equal(emptySec.totalEligibleStudents, 0);
    assert.equal(emptySec.assignments.every((a) => a.completionPercent === 0 && !Number.isNaN(a.completionPercent)), true);

    // Authorization: faculty & student & cross-inst director denied 403
    await assert.rejects(() => googleDriveService.getDirectorOversightSummary({ requestingUserId: 'fac-1', department: 'Computer Science', year: '2nd Year', section: 'B' }), (e) => e.statusCode === 403);
    await assert.rejects(() => googleDriveService.getDirectorOversightSummary({ requestingUserId: 'stu-1', department: 'Computer Science', year: '2nd Year', section: 'B' }), (e) => e.statusCode === 403);
    // Cross-institution director receives strictly their own institution's scope (1 INST_B student, zero INST_A assignments!)
    const crossInst = await googleDriveService.getDirectorOversightSummary({ requestingUserId: 'dir-b', department: 'Computer Science', year: '2nd Year', section: 'B' });
    assert.equal(crossInst.totalEligibleStudents, 1);
    assert.equal(crossInst.assignments.length, 0);
  } finally {
    googleDriveService.getDb = origDb;
  }
});
