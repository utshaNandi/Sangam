import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { googleDriveService } from '../server/services/googleDriveService.js';
import { studyMaterialService } from '../server/services/studyMaterialService.js';

const FORBIDDEN_DIRECTOR_SUBMISSION_KEYS = [
  'driveFileId',
  'historicalDriveFileIds',
  'previousVersions',
  'fileName',
  'originalFileName',
  'fileSizeBytes',
  'mimeType',
  'fileUrl',
  'downloadUrl',
  'folderId',
  'storagePath',
  'uploadSessionId',
  'teacherUid',
  'answerText',
  'thumbnailUrl',
  'accessToken',
  'refreshToken',
  'sessionUri'
];

function createMatrixDb() {
  const store = {
    users: {
      'fac-1': { uid: 'fac-1', email: 'fac1@inst.edu', role: 'faculty', institution: 'INST_A', department: 'CS', status: 'active' },
      'fac-2': { uid: 'fac-2', email: 'fac2@inst.edu', role: 'faculty', institution: 'INST_A', department: 'ME', status: 'active' },
      'dir-a': { uid: 'dir-a', email: 'dira@inst.edu', role: 'director', institution: 'INST_A', status: 'active' },
      'dir-b': { uid: 'dir-b', email: 'dirb@other.edu', role: 'director', institution: 'INST_B', status: 'active' },
      'dir-susp': { uid: 'dir-susp', email: 'dirs@inst.edu', role: 'director', institution: 'INST_A', status: 'suspended' },
      'dir-noinst': { uid: 'dir-noinst', email: 'dirn@inst.edu', role: 'director', institution: '', status: 'active' },
      'stu-1': { uid: 'stu-1', email: 's1@inst.edu', role: 'student', institution: 'INST_A', department: 'CS', year: '2nd Year', section: 'B', status: 'active' },
      'stu-2': { uid: 'stu-2', email: 's2@inst.edu', role: 'student', institution: 'INST_A', department: 'CS', year: '2nd Year', section: 'B', status: 'active' }
    },
    authorized_staff: {
      'fac1@inst.edu': { email: 'fac1@inst.edu', role: 'faculty', active: true, institution: 'INST_A' },
      'fac2@inst.edu': { email: 'fac2@inst.edu', role: 'faculty', active: true, institution: 'INST_A' },
      'dira@inst.edu': { email: 'dira@inst.edu', role: 'director', active: true, institution: 'INST_A' },
      'dirb@other.edu': { email: 'dirb@other.edu', role: 'director', active: true, institution: 'INST_B' },
      'dirs@inst.edu': { email: 'dirs@inst.edu', role: 'director', active: true, institution: 'INST_A' },
      'dirn@inst.edu': { email: 'dirn@inst.edu', role: 'director', active: true, institution: 'INST_A' }
    },
    authorized_roles: {},
    teacher_allocations: {
      'alloc-1': { teacherUid: 'fac-1', teacherEmail: 'fac1@inst.edu', department: 'CS', year: '2nd Year', section: 'B', subjectId: 'cs201', institution: 'INST_A', active: true }
    },
    assignments: {
      'asg-1': {
        id: 'asg-1',
        title: 'DSA Lab 1',
        description: 'Implement BST',
        department: 'CS',
        year: '2nd Year',
        section: 'B',
        institution: 'INST_A',
        dueDate: '2026-12-30',
        teacherUid: 'fac-1',
        driveFileId: 'drv-question-pdf',
        driveFileName: 'Lab1_Question.pdf'
      }
    },
    submissions: {
      'asg-1_stu-1': {
        id: 'asg-1_stu-1',
        assignmentId: 'asg-1',
        assignmentTitle: 'DSA Lab 1',
        studentUid: 'stu-1',
        studentName: 'Priya Sample',
        studentRoll: 'CS2026-06',
        studentEmail: 's1@inst.edu',
        department: 'CS',
        year: '2nd Year',
        section: 'B',
        institution: 'INST_A',
        teacherUid: 'fac-1',
        driveFileId: 'drv-secret-answer-pdf',
        historicalDriveFileIds: ['drv-old-v1-answer'],
        previousVersions: [{ driveFileId: 'drv-old-v1-answer', fileName: 'v1.pdf' }],
        fileName: 'Priya_Answer.pdf',
        originalFileName: 'Priya_Answer.pdf',
        fileSizeBytes: 524288,
        mimeType: 'application/pdf',
        fileUrl: 'https://drive.google.com/secret',
        downloadUrl: 'https://drive.google.com/secret-dl',
        folderId: 'drv-private-sub-folder',
        storagePath: 'private/path/answer.pdf',
        uploadSessionId: 'upl_secret_123',
        answerText: 'Secret answer body',
        thumbnailUrl: 'https://drive.google.com/thumb',
        submittedAt: '2026-12-28T10:00:00.000Z',
        updatedAt: '2026-12-28T10:00:00.000Z',
        status: 'Submitted',
        isLate: false,
        grade: 18,
        maxMarks: 20,
        gradedAt: '2026-12-28T15:00:00.000Z'
      }
    }
  };
  const makeDoc = (col, id) => ({
    id,
    async get() {
      const val = store[col]?.[id];
      return { exists: val !== undefined, id, data: () => (val ? structuredClone(val) : undefined), ref: this };
    }
  });
  return {
    collection(col) {
      const makeQ = (filters = []) => ({
        where(f, op, v) { return makeQ([...filters, { f, op, v }]); },
        async get() {
          const docs = [];
          for (const [id, raw] of Object.entries(store[col] || {})) {
            if (filters.every(({ f, op, v }) => (op === '==' ? raw[f] === v : false))) {
              docs.push({ id, exists: true, data: () => structuredClone(raw), ref: makeDoc(col, id) });
            }
          }
          return { docs, empty: docs.length === 0, size: docs.length, forEach: (cb) => docs.forEach(cb) };
        }
      });
      return { doc: (id) => makeDoc(col, id), where: (f, op, v) => makeQ([{ f, op, v }]), get: () => makeQ([]).get() };
    }
  };
}

test('10.8B.1 Director Option B: Oversight allowlist, strict file denial BEFORE Drive token, connected & disconnected Drive', async () => {
  const origDb = googleDriveService.getDb;
  const origTok = googleDriveService.getValidAccessToken;
  const origDl = googleDriveService.downloadFileStream;
  const origMeta = googleDriveService.getFileMetadata;
  const origSmDb = studyMaterialService.getDb;
  const origSmDrive = studyMaterialService.getDriveService;

  const db = createMatrixDb();
  let tokenLookupCount = 0;

  try {
    googleDriveService.getDb = () => db;
    studyMaterialService.getDb = () => db;
    googleDriveService.getValidAccessToken = async () => {
      tokenLookupCount++;
      return 'mock-connected-token';
    };
    googleDriveService.getFileMetadata = async () => ({ id: 'drv-secret-answer-pdf', name: 'Priya_Answer.pdf', mimeType: 'application/pdf', size: 10 });
    googleDriveService.downloadFileStream = async () => ({
      stream: Buffer.from('%PDF-1.7\n'),
      statusCode: 200,
      contentType: 'application/pdf',
      contentLength: 9,
      acceptRanges: 'bytes'
    });

    // 1. Same-institution Director oversight listing: ALLOWED & STRICTLY SANITIZED
    const dirOversight = await googleDriveService.getAssignmentSubmissions('asg-1', 'dir-a');
    assert.equal(dirOversight.success, true);
    assert.equal(dirOversight.oversightOnly, true);
    assert.equal(dirOversight.totalSubmissions, 1);
    assert.equal(dirOversight.assignment.title, 'DSA Lab 1');
    assert.equal(dirOversight.assignment.fileName, 'Lab1_Question.pdf'); // question paper metadata preserved
    assert.equal('teacherUid' in dirOversight.assignment, false);
    const dirSub = dirOversight.submissions[0];
    assert.equal(dirSub.studentName, 'Priya Sample');
    assert.equal(dirSub.studentRoll, 'CS2026-06');
    assert.equal(dirSub.submittedAt, '2026-12-28T10:00:00.000Z');
    assert.equal(dirSub.status, 'Submitted');
    assert.equal(dirSub.grade, 18);
    assert.equal(dirSub.maxMarks, 20);
    assert.equal(dirSub.oversightOnly, true);
    for (const forbidden of FORBIDDEN_DIRECTOR_SUBMISSION_KEYS) {
      assert.equal(forbidden in dirSub, false, `Director oversight response MUST NOT contain '${forbidden}'`);
    }
    const serialized = JSON.stringify(dirOversight);
    assert.doesNotMatch(serialized, /drv-secret-answer-pdf|drv-old-v1-answer|drv-private-sub-folder|upl_secret_123|Priya_Answer\.pdf|Secret answer body/);

    // 2. Assigned faculty listing: PRESERVED FULL CONTRACT
    const facList = await googleDriveService.getAssignmentSubmissions('asg-1', 'fac-1');
    assert.equal(facList.oversightOnly, false);
    assert.equal(facList.submissions[0].driveFileId, 'drv-secret-answer-pdf');
    assert.equal(facList.submissions[0].fileName, 'Priya_Answer.pdf');

    // 3. Cross-institution Director oversight: DENIED 403
    await assert.rejects(() => googleDriveService.getAssignmentSubmissions('asg-1', 'dir-b'), (e) => e.statusCode === 403);
    // 4. Suspended & missing-institution Directors: DENIED 403
    await assert.rejects(() => googleDriveService.getAssignmentSubmissions('asg-1', 'dir-susp'), (e) => e.statusCode === 403);
    await assert.rejects(() => googleDriveService.getAssignmentSubmissions('asg-1', 'dir-noinst'), (e) => e.statusCode === 403);
    // 5. Unassigned faculty & students: DENIED 403
    await assert.rejects(() => googleDriveService.getAssignmentSubmissions('asg-1', 'fac-2'), (e) => e.statusCode === 403);
    await assert.rejects(() => googleDriveService.getAssignmentSubmissions('asg-1', 'stu-1'), (e) => e.statusCode === 403);

    // 6. Director answer PDF access (preview, download, Range): DENIED 403 BEFORE ANY Drive token lookup!
    tokenLookupCount = 0;
    await assert.rejects(
      () => googleDriveService.getSubmissionFile('asg-1_stu-1', 'dir-a', null, { stream: true, rangeHeader: 'bytes=0-100' }),
      (e) => e.statusCode === 403 && e.code === 'FORBIDDEN_DIRECTOR_SUBMISSION_CONTENT'
    );
    assert.equal(tokenLookupCount, 0, 'Director denial MUST happen BEFORE requesting Drive tokens (no 424 masking!)');

    // Even when Drive is disconnected (throws 424), Director STILL receives 403 — never 424!
    googleDriveService.getValidAccessToken = async () => {
      const err = new Error('Drive disconnected');
      err.statusCode = 424;
      err.code = 'DRIVE_NOT_CONNECTED';
      throw err;
    };
    await assert.rejects(
      () => googleDriveService.getSubmissionFile('asg-1_stu-1', 'dir-a', null, { stream: true }),
      (e) => e.statusCode === 403 && e.code === 'FORBIDDEN_DIRECTOR_SUBMISSION_CONTENT'
    );
    await assert.rejects(
      () => googleDriveService.getSubmissionFile('asg-1_stu-1', 'dir-b', null, { stream: true }),
      (e) => e.statusCode === 403
    );

    // Restore connected Drive token and verify faculty & owner student STILL work, others 403/401
    googleDriveService.getValidAccessToken = async () => 'mock-connected-token';
    const facFile = await googleDriveService.getSubmissionFile('asg-1_stu-1', 'fac-1', null, { stream: true });
    assert.equal(facFile.fileName, 'Priya_Answer.pdf');
    const stuFile = await googleDriveService.getSubmissionFile('asg-1_stu-1', 'stu-1', null, { stream: true });
    assert.equal(stuFile.fileName, 'Priya_Answer.pdf');
    await assert.rejects(() => googleDriveService.getSubmissionFile('asg-1_stu-1', 'stu-2', null, { stream: true }), (e) => e.statusCode === 403);
    await assert.rejects(() => googleDriveService.getSubmissionFile('asg-1_stu-1', 'fac-2', null, { stream: true }), (e) => e.statusCode === 403);
    await assert.rejects(() => googleDriveService.getSubmissionFile('asg-1_stu-1', '', null, { stream: true }), (e) => e.statusCode === 401);

    // 7. Director with CONNECTED Drive on private faculty Drive file: DENIED 403
    studyMaterialService.getDriveService = () => ({
      getIntegration: async (uid) => ({ status: 'connected', facultyUid: uid }),
      getOrCreateCourseworkFolder: async (uid) => ({ id: `root_${uid}` }),
      getValidAccessToken: async () => 'mock-connected-token',
      isEntryInFolderSubtree: async (fid, rootId) => fid === 'fac1_priv' && rootId === 'root_fac-1',
      getFileMetadata: async (fid) => ({ id: fid, name: 'Private.pdf', mimeType: 'application/pdf', size: 100 }),
      downloadFileStream: async () => ({ stream: Buffer.from('%PDF-1.7\n'), statusCode: 200, contentType: 'application/pdf', contentLength: 9 })
    });
    const origAssert = studyMaterialService.assertNotPrivateSubmissionFile;
    studyMaterialService.assertNotPrivateSubmissionFile = async () => {};
    try {
      await assert.rejects(
        () => studyMaterialService.getDriveFile({ callerUid: 'dir-a', fileId: 'fac1_priv', stream: true }),
        (e) => e.statusCode === 403 && e.code === 'UNAUTHORIZED_FILE_ACCESS'
      );
      const ownerOk = await studyMaterialService.getDriveFile({ callerUid: 'fac-1', fileId: 'fac1_priv', stream: true });
      assert.equal(ownerOk.fileName, 'Private.pdf');
    } finally {
      studyMaterialService.assertNotPrivateSubmissionFile = origAssert;
    }
  } finally {
    googleDriveService.getDb = origDb;
    googleDriveService.getValidAccessToken = origTok;
    googleDriveService.downloadFileStream = origDl;
    googleDriveService.getFileMetadata = origMeta;
    studyMaterialService.getDb = origSmDb;
    studyMaterialService.getDriveService = origSmDrive;
  }
});
