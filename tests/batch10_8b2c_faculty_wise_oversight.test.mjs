import './helpers/offlineEnv.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  googleDriveService,
  parseMaxMarks,
  resolveCanonicalRollNumber,
  stripHonorific
} from '../server/services/googleDriveService.js';

function createMockDb(seed = {}) {
  const cols = new Map();
  let queryCount = 0;
  let getAllCalls = 0;
  let getAllDocs = 0;

  for (const [colName, docs] of Object.entries(seed)) {
    const m = new Map();
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, structuredClone(data));
    }
    cols.set(colName, m);
  }

  const getColMap = (name) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name);
  };

  const makeSnap = (colName, id) => {
    const data = getColMap(colName).get(id);
    return {
      id,
      exists: data !== undefined,
      data: () => (data !== undefined ? structuredClone(data) : undefined)
    };
  };

  const makeQuery = (colName, filters = []) => ({
    where(field, op, value) {
      return makeQuery(colName, [...filters, { field, op, value }]);
    },
    async get() {
      queryCount++;
      const matched = [];
      for (const [id, data] of getColMap(colName).entries()) {
        const ok = filters.every(({ field, op, value }) => {
          const v = data[field];
          if (op === '==') return v === value;
          if (op === 'in') return Array.isArray(value) && value.includes(v);
          return false;
        });
        if (ok) matched.push(makeSnap(colName, id));
      }
      return {
        empty: matched.length === 0,
        size: matched.length,
        docs: matched,
        forEach(cb) { matched.forEach(cb); }
      };
    }
  });

  return {
    stats: () => ({ queryCount, getAllCalls, getAllDocs }),
    resetStats: () => { queryCount = 0; getAllCalls = 0; getAllDocs = 0; },
    collection(colName) {
      const q = makeQuery(colName);
      q.doc = (id) => ({
        _col: colName,
        _id: id,
        async get() { queryCount++; return makeSnap(colName, id); },
        async set(data, opts) {
          const m = getColMap(colName);
          if (opts?.merge && m.has(id)) {
            m.set(id, { ...m.get(id), ...structuredClone(data) });
          } else {
            m.set(id, structuredClone(data));
          }
        }
      });
      return q;
    },
    async getAll(...refs) {
      getAllCalls++;
      getAllDocs += refs.length;
      return refs.map((r) => makeSnap(r._col, r._id));
    }
  };
}

const FORBIDDEN_KEYS = [
  'driveFileId', 'originalFileName', 'fileSizeBytes', 'mimeType',
  'historicalDriveFileIds', 'previousVersions', 'fileUrl', 'downloadUrl',
  'folderId', 'storagePath', 'uploadSessionId', 'answerText', 'thumbnailUrl',
  'accessToken', 'refreshToken', 'sessionUri'
];

test('Batch 10.8B.2C: helper invariants (parseMaxMarks, roll number, honorific sort)', () => {
  assert.strictEqual(parseMaxMarks(0), 0, 'Valid 0 maxMarks must be preserved');
  assert.strictEqual(parseMaxMarks('0'), 0);
  assert.strictEqual(parseMaxMarks(25), 25);
  assert.strictEqual(parseMaxMarks('30'), 30);
  assert.strictEqual(parseMaxMarks(null), null);
  assert.strictEqual(parseMaxMarks(''), null);
  assert.strictEqual(parseMaxMarks(-5), null);
  assert.strictEqual(parseMaxMarks('abc'), null);

  // Legacy polluted section strings rejected; real roll numbers accepted
  assert.strictEqual(resolveCanonicalRollNumber({ studentRoll: 'Sec B' }, { section: 'Sec B' }), '');
  assert.strictEqual(resolveCanonicalRollNumber({ studentRoll: 'Section A' }), '');
  assert.strictEqual(resolveCanonicalRollNumber({ studentRoll: 'No roll no.' }), '');
  assert.strictEqual(resolveCanonicalRollNumber({ studentRoll: 'Sec B' }, { enrollmentNo: '24CSEB01' }), '24CSEB01');
  assert.strictEqual(resolveCanonicalRollNumber({ rollNumber: 'DEMO-005' }), 'DEMO-005');
  assert.strictEqual(resolveCanonicalRollNumber({ roll: 'CS24-12' }), 'CS24-12');

  // Honorific stripping
  assert.strictEqual(stripHonorific('Prof. Ananya Sen'), 'Ananya Sen');
  assert.strictEqual(stripHonorific('Dr. Arvind Subramanian'), 'Arvind Subramanian');
});

test('Batch 10.8B.2C: real allocations, deduplication, multi-subject, zero-assignment, historical faculty & privacy', async () => {
  const prevDb = googleDriveService.customDb;
  const mockDb = createMockDb({
    users: {
      'dir-a': { role: 'director', status: 'active', institution: 'INST_A', email: 'dir@a.edu', name: 'Dir A' },
      'dir-b': { role: 'director', status: 'active', institution: 'INST_B', email: 'dir@b.edu', name: 'Dir B' },
      'fac-1': { role: 'faculty', status: 'active', institution: 'INST_A', email: 'ananya@a.edu', name: 'Prof. Ananya Sen', designation: 'Assistant Professor' },
      'fac-2': { role: 'faculty', status: 'active', institution: 'INST_A', email: 'arvind@a.edu', name: 'Dr. Arvind Rao', designation: 'Professor' },
      'fac-hist': { role: 'faculty', status: 'active', institution: 'INST_A', email: 'old@a.edu', name: 'Dr. Former Teacher', designation: 'Visiting Faculty' },
      'fac-other-sec': { role: 'faculty', status: 'active', institution: 'INST_A', email: 'other@a.edu', name: 'Prof. Sec C Only' },
      'stu-1': { role: 'student', status: 'active', institution: 'INST_A', email: 's1@a.edu', name: 'Priya Sample', department: 'Computer Science', year: '2nd Year', section: 'Sec B', rollNumber: '24CSEB01' },
      'stu-2': { role: 'student', status: 'active', institution: 'INST_A', email: 's2@a.edu', name: 'Rohan Sample', department: 'Computer Science', year: '2nd Year', section: 'Sec B' },
      'stu-b': { role: 'student', status: 'active', institution: 'INST_B', email: 'sb@b.edu', name: 'Other Inst Stu', department: 'Computer Science', year: '2nd Year', section: 'Sec B' }
    },
    authorized_staff: {
      'dir@a.edu': { email: 'dir@a.edu', role: 'director', active: true, institution: 'INST_A' },
      'dir@b.edu': { email: 'dir@b.edu', role: 'director', active: true, institution: 'INST_B' }
    },
    subjects: {
      'sub-201': { code: 'CS201', name: 'Data Structures & Algorithms', institution: 'INST_A', department: 'Computer Science' },
      'sub-202': { code: 'CS202', name: 'Database Management Systems', institution: 'INST_A', department: 'Computer Science' }
    },
    teacher_subject_assignments: {
      'tsa-1': { teacherUid: 'fac-1', subjectId: 'sub-201', subjectCode: 'CS201', subjectName: 'Data Structures & Algorithms', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', scope: 'section', status: 'active' },
      'tsa-2': { teacherUid: 'fac-1', subjectId: 'sub-202', subjectCode: 'CS202', subjectName: 'Database Management Systems', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: '', scope: 'year', status: 'active' },
      'tsa-3': { teacherUid: 'fac-2', subjectId: 'sub-201', subjectCode: 'CS201', subjectName: 'Data Structures & Algorithms', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', scope: 'section', status: 'active' },
      'tsa-revoked': { teacherUid: 'fac-hist', subjectId: 'sub-202', subjectCode: 'CS202', subjectName: 'Database Management Systems', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', scope: 'section', status: 'revoked' },
      'tsa-other': { teacherUid: 'fac-other-sec', subjectId: 'sub-201', subjectCode: 'CS201', subjectName: 'Data Structures & Algorithms', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec C', scope: 'section', status: 'active' }
    },
    assignments: {
      // Missing teacherName and subjectId -> resolved from batched user profile + subject catalog!
      'asg-1': { title: 'DSA Trees', teacherUid: 'fac-1', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', subject: 'Data Structures & Algorithms', dueDate: '2027-01-10', maxMarks: 0, createdAt: '2026-12-20T00:00:00Z' },
      'asg-2': { title: 'DBMS Year-Wide', teacherUid: 'fac-1', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: '', scope: 'year', isYearWide: true, subjectId: 'sub-202', subject: 'Database Management Systems', dueDate: '2026-11-01', createdAt: '2026-11-01T00:00:00Z' },
      // Historical faculty assignment (unassigned teacher!)
      'asg-hist': { title: 'Legacy Assignment', teacherUid: 'fac-hist', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', subjectId: 'sub-202', subject: 'Database Management Systems', dueDate: '2026-10-01', createdAt: '2026-10-01T00:00:00Z' },
      // Unrelated Sec C assignment (must NOT appear!)
      'asg-c': { title: 'Sec C Only', teacherUid: 'fac-other-sec', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec C', subjectId: 'sub-201', subject: 'Data Structures & Algorithms', dueDate: '2027-01-15', createdAt: '2026-12-25T00:00:00Z' }
    },
    submissions: {
      'sub-1': { assignmentId: 'asg-1', studentUid: 'stu-1', institution: 'INST_A', studentRoll: 'Sec B', driveFileId: 'secret-drive-1', fileName: 'secret.pdf', submittedAt: '2026-12-21T10:00:00Z' },
      'sub-2': { assignmentId: 'asg-1', studentUid: 'stu-2', institution: 'INST_A', studentRoll: 'Sec B', driveFileId: 'secret-drive-2', fileName: 'secret2.pdf', submittedAt: '2026-12-22T10:00:00Z' }
    }
  });

  googleDriveService.setTestDb(mockDb);
  try {
    const res = await googleDriveService.getDirectorOversightSummary({
      requestingUserId: 'dir-a',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Sec B'
    });

    assert.strictEqual(res.oversightOnly, true);
    assert.strictEqual(res.totalEligibleStudents, 2);

    // fac-other-sec must NOT appear; fac-1 deduplicated once with 2 subjects; fac-2 has 0 assignments; fac-hist preserved as historical
    const uids = res.faculty.map((f) => f.teacherUid);
    assert.deepStrictEqual(uids, ['fac-1', 'fac-2', 'fac-hist'], 'Honorific-stripped A-Z order + exact faculty scope');

    const f1 = res.faculty.find((f) => f.teacherUid === 'fac-1');
    assert.strictEqual(f1.subjects.length, 2);
    assert.strictEqual(f1.activeCount, 1);
    assert.strictEqual(f1.closedCount, 1);
    assert.strictEqual(f1.totalCount, 2);
    assert.strictEqual(f1.isHistorical, false);

    const f2 = res.faculty.find((f) => f.teacherUid === 'fac-2');
    assert.strictEqual(f2.totalCount, 0);
    assert.strictEqual(f2.isHistorical, false);

    const fh = res.faculty.find((f) => f.teacherUid === 'fac-hist');
    assert.strictEqual(fh.isHistorical, true);
    assert.strictEqual(fh.totalCount, 1);

    // Check teacherName, subjectCode, and valid 0 maxMarks resolution on asg-1
    const a1 = res.assignments.find((a) => a.id === 'asg-1');
    assert.strictEqual(a1.teacherName, 'Prof. Ananya Sen');
    assert.strictEqual(a1.subjectCode, 'CS201');
    assert.strictEqual(a1.maxMarks, 0, 'Valid 0 marks must be preserved');
    assert.strictEqual(a1.completionPercent, 100);

    // Historical assignment stays attributed to fac-hist, NOT replacement fac-1
    const ah = res.assignments.find((a) => a.id === 'asg-hist');
    assert.strictEqual(ah.teacherUid, 'fac-hist');
    assert.strictEqual(ah.isHistoricalTeacher, true);

    // Check teacherUid filtering
    const f1Only = await googleDriveService.getDirectorOversightSummary({
      requestingUserId: 'dir-a',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Sec B',
      teacherUid: 'fac-1'
    });
    assert.ok(f1Only.assignments.every((a) => a.teacherUid === 'fac-1'));
    assert.strictEqual(f1Only.assignments.length, 2);

    // Check submission detail: roll pollution rejected; forbidden keys absent
    const detail = await googleDriveService.getAssignmentSubmissions('asg-1', 'dir-a', { section: 'Sec B' });
    assert.strictEqual(detail.oversightOnly, true);
    assert.strictEqual(detail.assignment.teacherName, 'Prof. Ananya Sen');
    assert.strictEqual(detail.assignment.subjectCode, 'CS201');
    assert.strictEqual(detail.assignment.maxMarks, 0);
    const s1 = detail.submissions.find((s) => s.studentUid === 'stu-1');
    const s2 = detail.submissions.find((s) => s.studentUid === 'stu-2');
    assert.strictEqual(s1.studentRoll, '24CSEB01', 'Real profile roll resolves even when submission had Sec B');
    assert.strictEqual(s2.studentRoll, '', 'Polluted Sec B with no real roll returns empty string -> UI Roll unavailable');
    for (const row of detail.submissions) {
      for (const k of FORBIDDEN_KEYS) {
        assert.strictEqual(k in row, false, `Director must NEVER receive forbidden key: ${k}`);
      }
    }

    // Cross-institution isolation
    const dirBRes = await googleDriveService.getDirectorOversightSummary({
      requestingUserId: 'dir-b',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Sec B'
    });
    assert.strictEqual(dirBRes.assignments.length, 0);
    assert.strictEqual(dirBRes.faculty.length, 0);
    assert.strictEqual(dirBRes.totalEligibleStudents, 1);

    // Non-Director blocked
    await assert.rejects(
      () => googleDriveService.getDirectorOversightSummary({ requestingUserId: 'fac-1', department: 'Computer Science', year: '2nd Year', section: 'Sec B' }),
      (err) => err.statusCode === 403
    );
  } finally {
    googleDriveService.customDb = prevDb;
  }
});

test('Batch 10.8B.2C: scalability query counts (10/20, 10/200, 25/500)', async () => {
  const prevDb = googleDriveService.customDb;
  const runScale = async (teachers, asgCount) => {
    const users = {
      'dir-a': { role: 'director', status: 'active', institution: 'INST_A', email: 'dir@a.edu', name: 'Dir' }
    };
    const tsa = {};
    const assignments = {};
    const submissions = {};
    for (let t = 0; t < teachers; t++) {
      const uid = `fac-${t}`;
      users[uid] = { role: 'faculty', status: 'active', institution: 'INST_A', email: `f${t}@a.edu`, name: `Prof. Teacher ${t}` };
      tsa[`tsa-${t}`] = { teacherUid: uid, subjectId: `sub-${t}`, subjectCode: `CS${200 + t}`, subjectName: `Subject ${t}`, institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', scope: 'section', status: 'active' };
    }
    for (let s = 0; s < 5; s++) {
      users[`stu-${s}`] = { role: 'student', status: 'active', institution: 'INST_A', email: `s${s}@a.edu`, name: `Student ${s}`, department: 'Computer Science', year: '2nd Year', section: 'Sec B', rollNumber: `24CSEB0${s}` };
    }
    for (let i = 0; i < asgCount; i++) {
      const id = `asg-${i}`;
      assignments[id] = { title: `Asg ${i}`, teacherUid: `fac-${i % teachers}`, institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', subjectCode: `CS${200 + (i % teachers)}`, dueDate: '2027-01-15', maxMarks: 20, createdAt: '2026-12-20T00:00:00Z' };
      submissions[`sub-${i}`] = { assignmentId: id, studentUid: 'stu-0', institution: 'INST_A' };
    }
    const db = createMockDb({
      users,
      authorized_staff: { 'dir@a.edu': { email: 'dir@a.edu', role: 'director', active: true, institution: 'INST_A' } },
      teacher_subject_assignments: tsa,
      assignments,
      submissions
    });
    googleDriveService.setTestDb(db);
    db.resetStats();
    const start = performance.now();
    const out = await googleDriveService.getDirectorOversightSummary({
      requestingUserId: 'dir-a',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Sec B'
    });
    const elapsedMs = Math.round((performance.now() - start) * 100) / 100;
    const st = db.stats();
    const bytes = Buffer.byteLength(JSON.stringify(out), 'utf8');
    const expectedSubChunks = Math.ceil(asgCount / 30);
    // 1 dir user + 1 staff allowlist + 5 parallel scoped + ceil(asg/30) submission chunks
    assert.ok(st.queryCount <= 7 + expectedSubChunks, `Expected <= ${7 + expectedSubChunks} queries, got ${st.queryCount}`);
    assert.ok(st.getAllCalls <= 2, `Expected <= 2 batched getAll() calls (auth allowlist + faculty profiles), got ${st.getAllCalls}`);
    assert.strictEqual(out.faculty.length, teachers);
    assert.strictEqual(out.assignments.length, asgCount);
    console.log(`SCALE_${teachers}T_${asgCount}A: queries=${st.queryCount} getAllCalls=${st.getAllCalls} getAllDocs=${st.getAllDocs} bytes=${bytes} elapsedMs=${elapsedMs}`);
  };

  try {
    await runScale(10, 20);
    await runScale(10, 200);
    await runScale(25, 500);
  } finally {
    googleDriveService.customDb = prevDb;
  }
});

test('Batch 10.8B.2C: role-specific browser title contract & no hardcoded 20-marks fallback', () => {
  const root = path.resolve(process.cwd());
  const appSrc = fs.readFileSync(path.join(root, 'src/App.jsx'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  const asgPageSrc = fs.readFileSync(path.join(root, 'src/pages/Teacher/AssignmentPage.jsx'), 'utf8');

  assert.match(htmlSrc, /<title>Sangam<\/title>/);
  assert.match(appSrc, /Sangam - Director Dashboard/);
  assert.match(appSrc, /Sangam - Faculty Dashboard/);
  assert.match(appSrc, /Sangam - Student Dashboard/);
  assert.doesNotMatch(asgPageSrc, /viewingAssignment\.total\s*\|\|\s*20/);
});
