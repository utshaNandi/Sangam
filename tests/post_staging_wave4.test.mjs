import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const { DriveUploadSessionService } = await import('../server/services/driveUploadSessionService.js');
const { GoogleDriveService } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { subjectService } = await import('../server/services/subjectService.js');
const { UPLOAD_PURPOSES } = await import('../server/config/uploadLimits.js');
const { downloadStudyMaterialFile } = await import('../src/services/studyMaterialService.js');

class MemoryFirestore {
  constructor(seed = {}) {
    this.cols = new Map();
    for (const [col, docs] of Object.entries(seed)) {
      const m = new Map();
      for (const [id, data] of Object.entries(docs)) {
        m.set(id, structuredClone(data));
      }
      this.cols.set(col, m);
    }
  }
  _col(name) {
    if (!this.cols.has(name)) this.cols.set(name, new Map());
    return this.cols.get(name);
  }
  _ref(col, id) {
    const self = this;
    return {
      id,
      async get() {
        const m = self._col(col);
        if (!m.has(id)) return { exists: false, id, data: () => undefined, ref: this };
        return { exists: true, id, data: () => structuredClone(m.get(id)), ref: this };
      },
      async set(data, opts = {}) {
        const m = self._col(col);
        const next = opts.merge && m.has(id)
          ? { ...structuredClone(m.get(id)), ...structuredClone(data) }
          : structuredClone(data);
        m.set(id, next);
      },
      async delete() {
        self._col(col).delete(id);
      }
    };
  }
  collection(name) {
    const self = this;
    const mkQ = (filters = []) => ({
      where: (f, o, v) => mkQ([...filters, { f, o, v }]),
      limit: () => mkQ(filters),
      async get() {
        const docs = [];
        for (const [id, raw] of self._col(name).entries()) {
          const ok = filters.every(({ f, o, v }) => (
            o === '==' ? raw[f] === v : (o === 'array-contains' ? Array.isArray(raw[f]) && raw[f].includes(v) : false)
          ));
          if (ok) docs.push({ id, exists: true, data: () => structuredClone(raw), ref: self._ref(name, id) });
        }
        return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
      }
    });
    return { doc: (id) => self._ref(name, id), where: (f, o, v) => mkQ([{ f, o, v }]), get: () => mkQ([]).get() };
  }
  async runTransaction(fn) {
    const writes = [];
    const out = await fn({
      get: (r) => r.get(),
      set: (r, d, o) => writes.push(() => r.set(d, o)),
      delete: (r) => writes.push(() => r.delete())
    });
    for (const w of writes) await w();
    return out;
  }
}

// ---------------------------------------------------------------------------
// Task 2: OBS-003 — Assignment Question PDF Routing to Subject Folder
// ---------------------------------------------------------------------------
test('W4-1: New assignment question PDFs route to managed Assignment subfolder when subjectId is provided, with legacy root fallback when omitted', async () => {
  const db = new MemoryFirestore({
    users: {
      t1: { uid: 't1', name: 'Prof T1', email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK', department: 'Computer Science' }
    },
    authorized_staff: {
      't1@uem.edu': { email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' }
    },
    teacher_allocations: {
      alloc_t1: { teacherUid: 't1', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A', authorized: true }
    },
    faculty_storage_integrations: {
      t1: { teacherUid: 't1', status: 'connected', rootFolderId: 'root_t1', googleAccountId: 'g_t1', connectionGeneration: 1 }
    },
    subjects: {
      sub_cs302: { id: 'sub_cs302', name: 'Algorithms', code: 'CS302', institution: 'UEMK', department: 'Computer Science', year: '3rd Year' }
    }
  });

  const uploadedFolders = [];
  const origVerify = subjectService.verifyTeacherSubjectAuthorization;
  const origGetAsgFolder = subjectService.getOrCreateAssignmentFolder;
  subjectService.verifyTeacherSubjectAuthorization = async (_uid, sid) => sid === 'sub_cs302';
  subjectService.getOrCreateAssignmentFolder = async () => ({
    status: 'active',
    driveFolderId: 'fld_asg_cs302',
    driveFolderName: 'Assignment',
    subjectFolderId: 'fld_sub_cs302'
  });

  const driveService = {
    getIntegration: async () => (await db.collection('faculty_storage_integrations').doc('t1').get()).data(),
    getValidAccessToken: async () => 'tok',
    getOrCreateCourseworkFolder: async () => ({ id: 'root_t1', name: 'Sangam coursework' })
  };

  const uploadSvc = new DriveUploadSessionService({
    customDb: db,
    driveService,
    providerAdapter: {
      createResumableSession: async ({ folderId }) => {
        uploadedFolders.push(folderId);
        return { sessionUri: `https://example.invalid/upl/${uploadedFolders.length}` };
      }
    }
  });

  const gds = new GoogleDriveService();
  gds.getDb = () => db;
  gds.getIntegration = driveService.getIntegration;
  gds.getValidAccessToken = driveService.getValidAccessToken;
  gds.getOrCreateCourseworkFolder = driveService.getOrCreateCourseworkFolder;
  gds.uploadFileToFolder = async (folderId, fileName) => {
    uploadedFolders.push(folderId);
    return { id: `drv_${uploadedFolders.length}`, name: fileName, mimeType: 'application/pdf', size: 100 };
  };

  try {
    // Chunked assignment WITH subjectId -> managed Assignment subfolder
    await uploadSvc.initSession({
      callerUid: 't1',
      callerEmail: 't1@uem.edu',
      purpose: UPLOAD_PURPOSES.ASSIGNMENT,
      fileName: 'q1.pdf',
      mimeType: 'application/pdf',
      fileSize: 100,
      metadata: { title: 'Q1', department: 'Computer Science', year: '3rd Year', section: 'Section A', dueDate: '2027-06-15', subjectId: 'sub_cs302' }
    });
    assert.equal(uploadedFolders[0], 'fld_asg_cs302', 'Chunked assignment with subjectId must land in managed Assignment subfolder');

    // Legacy chunked assignment WITHOUT subjectId -> root fallback preserved
    await uploadSvc.initSession({
      callerUid: 't1',
      callerEmail: 't1@uem.edu',
      purpose: UPLOAD_PURPOSES.ASSIGNMENT,
      fileName: 'q2.pdf',
      mimeType: 'application/pdf',
      fileSize: 100,
      metadata: { title: 'Q2', department: 'Computer Science', year: '3rd Year', section: 'Section A', dueDate: '2027-06-15' }
    });
    assert.equal(uploadedFolders[1], 'root_t1', 'Assignment without subjectId must preserve root folder fallback');

    // Normal multipart assignment WITH subjectId -> managed Assignment subfolder
    await gds.uploadAssignmentPdf({
      teacherUid: 't1',
      teacherEmail: 't1@uem.edu',
      fileBuffer: Buffer.from('%PDF-1.5\nq3\n%%EOF\n'),
      originalFileName: 'q3.pdf',
      fileSize: 18,
      assignmentData: {
        title: 'Q3',
        department: 'Computer Science',
        year: '3rd Year',
        section: 'Section A',
        dueDate: '2027-06-15',
        subject: 'Algorithms',
        subjectId: 'sub_cs302'
      }
    });
    assert.equal(uploadedFolders[2], 'fld_asg_cs302', 'Multipart assignment with subjectId must land in managed Assignment subfolder');

    // Unauthorized subjectId rejected cleanly
    await assert.rejects(
      () => uploadSvc.initSession({
        callerUid: 't1',
        callerEmail: 't1@uem.edu',
        purpose: UPLOAD_PURPOSES.ASSIGNMENT,
        fileName: 'unauth.pdf',
        mimeType: 'application/pdf',
        fileSize: 100,
        metadata: { title: 'Bad', department: 'Computer Science', year: '3rd Year', section: 'Section A', dueDate: '2027-06-15', subjectId: 'sub_foreign' }
      }),
      (e) => e.statusCode === 403 && e.code === 'FORBIDDEN_SUBJECT'
    );
  } finally {
    subjectService.verifyTeacherSubjectAuthorization = origVerify;
    subjectService.getOrCreateAssignmentFolder = origGetAsgFolder;
  }
});

// ---------------------------------------------------------------------------
// Task 4: OBS-005 — Canonical Roll Number Propagation in getStudentsForSection
// ---------------------------------------------------------------------------
test('W4-2: getStudentsForSection resolves canonical roll numbers across schema variants without fabricating or substituting UIDs', async () => {
  const db = new MemoryFirestore({
    users: {
      t1: { uid: 't1', email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' },
      s1: { uid: 's1', name: 'One', email: 's1@uem.edu', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A', rollNumber: 'CS2024-001' },
      s2: { uid: 's2', name: 'Two', email: 's2@uem.edu', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A', studentRoll: 'CS2024-002' },
      s3: { uid: 's3', name: 'Three', email: 's3@uem.edu', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A', rollNo: 'CS2024-003' },
      s4: { uid: 's4', name: 'Four', email: 's4@uem.edu', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A', roll: 'Section A' },
      s5: { uid: 's5', name: 'Five', email: 's5@uem.edu', role: 'student', status: 'active', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A' }
    },
    authorized_staff: {
      't1@uem.edu': { email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' }
    },
    teacher_allocations: {
      alloc_t1: { teacherUid: 't1', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A', authorized: true }
    }
  });
  const gds = new GoogleDriveService();
  gds.getDb = () => db;

  const res = await gds.getStudentsForSection({
    requestingUserId: 't1',
    department: 'Computer Science',
    year: '3rd Year',
    section: 'Section A'
  });
  const byUid = new Map(res.students.map((s) => [s.uid, s.roll]));
  assert.equal(byUid.get('s1'), 'CS2024-001');
  assert.equal(byUid.get('s2'), 'CS2024-002');
  assert.equal(byUid.get('s3'), 'CS2024-003');
  assert.equal(byUid.get('s4'), '', 'Section string mistakenly stored as roll must be rejected');
  assert.equal(byUid.get('s5'), '', 'Missing roll must stay empty string — never substitute Firebase UID');
});

// ---------------------------------------------------------------------------
// Task 5: OBS-006 — Deferred revokeObjectURL & Honest Download Start Messaging
// ---------------------------------------------------------------------------
test('W4-3: downloadStudyMaterialFile defers revokeObjectURL, rejects empty blob, and StudentStudyMaterialsView reports "Download started"', async () => {
  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevSetTimeout = globalThis.setTimeout;
  const revoked = [];
  const scheduledDelays = [];
  const authMod = await import('../src/firebase/config.js');
  const prevUser = authMod.auth.currentUser;

  globalThis.window = {
    URL: {
      createObjectURL: () => 'blob:test-pdf',
      revokeObjectURL: (u) => revoked.push(u)
    }
  };
  globalThis.document = {
    createElement: () => ({ href: '', download: '', click() {} }),
    body: { appendChild() {}, removeChild() {} }
  };
  globalThis.setTimeout = (fn, ms) => {
    scheduledDelays.push(ms);
    return 1;
  };
  authMod.auth.currentUser = { getIdToken: async () => 'fake_tok' };

  try {
    // Valid PDF download defers revokeObjectURL instead of synchronous revoke
    globalThis.fetch = async () => new Response(Buffer.from('%PDF-1.5\ncontent\n%%EOF\n'), {
      status: 200,
      headers: { 'Content-Type': 'application/pdf' }
    });
    await downloadStudyMaterialFile({ materialId: 'mat_1', fileName: 'Notes.pdf' });
    assert.deepEqual(revoked, [], 'Must NOT revoke object URL synchronously right after link.click()');
    assert.ok(scheduledDelays.some((d) => d >= 10000), 'Must schedule deferred revokeObjectURL (>=10s)');

    // Empty blob rejected cleanly (never reports success)
    globalThis.fetch = async () => new Response(Buffer.alloc(0), {
      status: 200,
      headers: { 'Content-Type': 'application/pdf' }
    });
    await assert.rejects(
      () => downloadStudyMaterialFile({ materialId: 'mat_empty', fileName: 'Empty.pdf' }),
      (e) => e.code === 'EMPTY_FILE'
    );

    // Honest notification wording in StudentStudyMaterialsView
    const ssmv = fs.readFileSync(path.resolve('src/pages/Student/StudentStudyMaterialsView.jsx'), 'utf8');
    assert.ok(ssmv.includes('Download started for'), 'Must report "Download started" instead of claiming local save completed');
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    globalThis.window = prevWindow;
    globalThis.document = prevDoc;
    globalThis.fetch = prevFetch;
    authMod.auth.currentUser = prevUser;
  }
});

// ---------------------------------------------------------------------------
// Task 3: OBS-004 — Dashboards Must Not Use Mock Assignments or Fabricated Counts
// ---------------------------------------------------------------------------
test('W4-4: Student, Teacher, and Director dashboards avoid hardcoded mock assignment/stat fabrication', () => {
  const studentSrc = fs.readFileSync(path.resolve('src/pages/Student/StudentDashboard.jsx'), 'utf8');
  assert.equal(/from '\.\.\/Teacher\/mockData'/.test(studentSrc), false, 'StudentDashboard must not import mock assignments');
  assert.ok(studentSrc.includes('getStudentAssignments'), 'StudentDashboard must fetch live assignments via getStudentAssignments');

  const teacherSrc = fs.readFileSync(path.resolve('src/pages/Teacher/DashboardHome.jsx'), 'utf8');
  assert.equal(/\bgetAssignmentsForSection\s*\(/.test(teacherSrc), false, 'DashboardHome must not call mock getAssignmentsForSection');
  assert.ok(teacherSrc.includes('getStudentAssignments'), 'DashboardHome must fetch live assignments via getStudentAssignments');

  const directorSrc = fs.readFileSync(path.resolve('src/pages/Director/DirectorDashboard.jsx'), 'utf8');
  assert.equal(directorSrc.includes("'1,240'"), false, 'DirectorDashboard must not hardcode fabricated student count 1,240');
  assert.equal(directorSrc.includes('87.2%'), false, 'DirectorDashboard must not hardcode fabricated attendance 87.2%');
});

// ---------------------------------------------------------------------------
// Task 8: Wave 3 Follow-Up — Production Refuses Non-Transactional Publish Fallback
// ---------------------------------------------------------------------------
test('W4-5: publishFromDriveFile fails closed outside test mode when db lacks runTransaction', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const prevTestMode = process.env.TEST_MODE;
  const dbNoTx = new MemoryFirestore({
    users: { t1: { uid: 't1', name: 'Prof T1', email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' } },
    authorized_staff: { 't1@uem.edu': { email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' } },
    subjects: { sub_1: { id: 'sub_1', name: 'Algo', institution: 'UEMK', department: 'Computer Science', year: '3rd Year' } },
    teacher_allocations: { a1: { teacherUid: 't1', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A', authorized: true } }
  });
  dbNoTx.runTransaction = undefined;

  const origVerify = subjectService.verifyTeacherSubjectAuthorization;
  const origGetFolder = subjectService.getOrCreateSubjectFolder;
  subjectService.verifyTeacherSubjectAuthorization = async () => true;
  subjectService.getOrCreateSubjectFolder = async () => ({ status: 'ready', driveFolderId: 'fld_1' });

  const driveService = {
    getValidAccessToken: async () => 'tok',
    getFileMetadata: async () => ({ id: 'drv_1', name: 'L.pdf', mimeType: 'application/pdf', size: 100, trashed: false, parents: ['fld_1'] })
  };
  const svc = new StudyMaterialService({ db: dbNoTx, driveService });
  svc.getDb = () => dbNoTx;
  svc.getDriveService = () => driveService;
  svc.assertNotPrivateSubmissionFile = async () => {};

  process.env.NODE_ENV = 'production';
  process.env.TEST_MODE = 'false';
  try {
    await assert.rejects(
      () => svc.publishFromDriveFile({
        callerUid: 't1',
        callerEmail: 't1@uem.edu',
        subjectId: 'sub_1',
        driveFileId: 'drv_1',
        title: 'L1',
        scope: 'section',
        section: 'Section A'
      }),
      (e) => e.statusCode === 503 && e.code === 'TRANSACTION_REQUIRED'
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
    process.env.TEST_MODE = prevTestMode;
    subjectService.verifyTeacherSubjectAuthorization = origVerify;
    subjectService.getOrCreateSubjectFolder = origGetFolder;
  }
});
