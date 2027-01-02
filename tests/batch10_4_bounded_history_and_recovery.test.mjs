import './helpers/offlineEnv.mjs';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.TEST_MODE = 'true';
process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'e'.repeat(64);
delete process.env.SANGAM_DEMO_MODE;
delete process.env.LOCAL_DEMO_DRIVE_MODE;

const { GoogleDriveService, MAX_INLINE_PREVIOUS_VERSIONS, MAX_INLINE_HISTORICAL_IDS } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { FILE_CATEGORIES, classifyFile, getProtectedAcademicFileIdsForTeacher } = await import('../server/services/drivePermissionService.js');
const { driveSyncCache } = await import('../server/services/driveSyncCache.js');

class MockFirestore {
  constructor() { this.cols = new Map(); this.failNextSetCol = null; }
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
        if (self.failNextSetCol === col) {
          self.failNextSetCol = null;
          throw new Error('Simulated Firestore write failure');
        }
        const m = self._col(col);
        const next = opts.merge && m.has(id)
          ? { ...structuredClone(m.get(id)), ...structuredClone(data) }
          : structuredClone(data);
        m.set(id, next);
      },
      async delete() { self._col(col).delete(id); },
      collection(sub) { return self.collection(`${col}/${id}/${sub}`); }
    };
  }
  collection(name) {
    const self = this;
    const mkQ = (filters = []) => ({
      where: (f, o, v) => mkQ([...filters, { f, o, v }]),
      async get() {
        const docs = [];
        for (const [id, raw] of self._col(name).entries()) {
          const ok = filters.every(({ f, o, v }) => {
            if (o === '==') return raw[f] === v;
            if (o === 'array-contains') return Array.isArray(raw[f]) && raw[f].includes(v);
            return false;
          });
          if (ok) docs.push({ id, exists: true, data: () => structuredClone(raw), ref: self._ref(name, id) });
        }
        return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
      }
    });
    return { doc: (id) => self._ref(name, id), where: (f, o, v) => mkQ([{ f, o, v }]), get: () => mkQ([]).get() };
  }
  async runTransaction(fn) {
    const writes = [];
    const result = await fn({
      get: (r) => r.get(),
      set: (r, d, o) => { writes.push(() => r.set(d, o)); },
      delete: (r) => { writes.push(() => r.delete()); }
    });
    for (const w of writes) await w();
    return result;
  }
}

function makeDrive() {
  const entries = new Map();
  let seq = 1;
  let uploads = 0;
  return {
    entries,
    get uploads() { return uploads; },
    seedFolder(id, name, parents = []) {
      entries.set(id, { id, name, mimeType: 'application/vnd.google-apps.folder', trashed: false, parents, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }] });
    },
    async verifyFolder(id) {
      const f = entries.get(id);
      return f ? { exists: !f.trashed, trashed: Boolean(f.trashed), name: f.name, parents: f.parents || [] } : { exists: false, trashed: false, ambiguous: true, statusCode: 404 };
    },
    async getFileMetadata(id) {
      const f = entries.get(id);
      return f ? { ...f, exists: !f.trashed } : null;
    },
    async findFolderByName(parentId, name) {
      for (const f of entries.values()) {
        if (!f.trashed && f.mimeType === 'application/vnd.google-apps.folder' && f.name === name && (f.parents || []).includes(parentId)) {
          return { id: f.id, name: f.name, exists: true };
        }
      }
      return null;
    },
    async createSubfolder(parentId, name) {
      const id = `sub_${seq++}`;
      this.seedFolder(id, name, [parentId]);
      return { id, name, parents: [parentId] };
    },
    async uploadFile(folderId, name, mimeType, buffer) {
      uploads++;
      const id = `fil_${seq++}`;
      entries.set(id, { id, name, mimeType, size: buffer.length, content: Buffer.from(buffer), trashed: false, parents: [folderId] });
      return { id, name, mimeType, size: buffer.length, parents: [folderId] };
    },
    async listFilesInFolder(folderId) {
      return [...entries.values()].filter((e) => !e.trashed && (e.parents || []).includes(folderId));
    },
    async checkFolderSharingExposure(id) {
      const f = entries.get(id);
      return f ? { id: f.id, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }], inheritedPermissionsDisabled: false } : null;
    }
  };
}

describe('Batch 10.4 â€” ARCH-01 Bounded Refs & ARCH-03 Recovery', () => {
  let db, driveApi, driveService, matService;

  beforeEach(async () => {
    driveSyncCache.clear();
    db = new MockFirestore();
    driveApi = makeDrive();
    driveService = new GoogleDriveService({ customDb: db });
    driveService.setCustomDriveApi(driveApi);
    driveService.getValidAccessToken = async () => 'fake-token';
    matService = new StudyMaterialService();
    matService.setTestDb(db);
    matService.setCustomDriveService(driveService);

    await db.collection('users').doc('fac_a').set({ uid: 'fac_a', role: 'faculty', status: 'active', institution: 'INST_1', department: 'CSE', email: 'fa@i1.edu', name: 'Fac A' });
    await db.collection('authorized_staff').doc('fa@i1.edu').set({ email: 'fa@i1.edu', role: 'faculty', status: 'active' });
    await db.collection('users').doc('stu_a').set({ uid: 'stu_a', role: 'student', status: 'active', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', email: 'sa@i1.edu', name: 'Stu A' });
    await db.collection('faculty_storage_integrations').doc('fac_a').set({ teacherUid: 'fac_a', status: 'connected', googleAccountId: 'ga_1', rootFolderId: 'root_a', rootFolderName: 'Sangam coursework', connectionGeneration: 1 });
    await db.collection('assignments').doc('asg_1').set({ id: 'asg_1', teacherUid: 'fac_a', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', title: 'Lab', subject: 'DSA', subjectId: 'sub_dsa', dueDate: '2099-12-31' });
    driveApi.seedFolder('root_a', 'Sangam coursework');
  });

  it('10.4.1 ARCH-01 bounds BOTH previousVersions and historicalDriveFileIds at 50 and writes O(1) private_submission_file_refs', async () => {
    assert.equal(MAX_INLINE_PREVIOUS_VERSIONS, 50);
    assert.equal(MAX_INLINE_HISTORICAL_IDS, 50);
    let firstId = null;
    let last;
    for (let v = 1; v <= 120; v++) {
      last = await driveService.uploadStudentSubmission({
        studentUid: 'stu_a', assignmentId: 'asg_1', fileBuffer: Buffer.from(`%PDF-1.4 v${v}`), originalFileName: `v${v}.pdf`
      });
      if (v === 1) firstId = last.submission.driveFileId;
    }
    assert.equal(last.submission.version, 120);
    assert.equal(last.submission.previousVersions.length, 50);
    assert.equal(last.submission.historicalDriveFileIds.length, 50);
    assert.equal(last.submission.historicalDriveFileIdsOverflowCount, 69);
    assert.equal(last.submission.hasArchivedPrivateFileRefs, true);

    // Verify O(1) private_submission_file_refs doc exists for v1 (historical) AND v120 (active)
    const ref1 = (await db.collection('private_submission_file_refs').doc(firstId).get()).data();
    assert.equal(ref1.lifecycleStatus, 'historical');
    assert.equal(ref1.teacherUid, 'fac_a');
    assert.equal(ref1.institution, 'INST_1');
    const ref120 = (await db.collection('private_submission_file_refs').doc(last.submission.driveFileId).get()).data();
    assert.equal(ref120.lifecycleStatus, 'active');

    // Oldest v1 MUST stay protected in classifyFile, getProtectedAcademicFileIdsForTeacher, assertNotPrivateSubmissionFile, browseDriveTree
    assert.equal(await classifyFile({ db, driveFileId: firstId }), FILE_CATEGORIES.PRIVATE_SUBMISSION);
    const protectedSet = await getProtectedAcademicFileIdsForTeacher(db, 'fac_a');
    assert.ok(protectedSet.has(firstId));
    await assert.rejects(() => matService.assertNotPrivateSubmissionFile(firstId, 'fac_a'), (e) => e.statusCode === 403 && e.code === 'PRIVATE_SUBMISSION_FORBIDDEN');
    const browse = await matService.browseDriveTree({ callerUid: 'fac_a' });
    assert.equal(browse.files.some((f) => f.id === firstId), false);
  });

  it('10.4.2 backward compatibility: legacy submission with historicalDriveFileIds (no ref doc) remains protected', async () => {
    await db.collection('submissions').doc('legacy_sub').set({
      id: 'legacy_sub', teacherUid: 'fac_a', studentUid: 'stu_a', driveFileId: 'leg_curr', historicalDriveFileIds: ['leg_old_1']
    });
    assert.equal(await classifyFile({ db, driveFileId: 'leg_old_1' }), FILE_CATEGORIES.PRIVATE_SUBMISSION);
    await assert.rejects(() => matService.assertNotPrivateSubmissionFile('leg_old_1', 'fac_a'), (e) => e.statusCode === 403);
  });

  it('10.4.3 ARCH-03 upload succeeds + Firestore submission write fails -> marks recovery_required ref & reuses driveFileId on retry', async () => {
    db.failNextSetCol = 'submissions';
    let failedErr = null;
    try {
      await driveService.uploadStudentSubmission({
        studentUid: 'stu_a', assignmentId: 'asg_1', fileBuffer: Buffer.from('%PDF-1.4 retry'), originalFileName: 'hw.pdf', idempotencyKey: 'idem_rec_1'
      });
    } catch (e) {
      failedErr = e;
    }
    assert.ok(failedErr && failedErr.statusCode === 500 && failedErr.driveFileId);
    assert.equal(driveApi.uploads, 1);

    // Uploaded file MUST be marked recovery_required & protected from general browse/publish!
    const recRef = (await db.collection('private_submission_file_refs').doc(failedErr.driveFileId).get()).data();
    assert.equal(recRef.lifecycleStatus, 'recovery_required');
    assert.equal(await classifyFile({ db, driveFileId: failedErr.driveFileId }), FILE_CATEGORIES.PRIVATE_SUBMISSION);

    // Retry with SAME idempotency key reuses exact same driveFileId (ZERO duplicate upload!)
    const recovered = await driveService.uploadStudentSubmission({
      studentUid: 'stu_a', assignmentId: 'asg_1', fileBuffer: Buffer.from('%PDF-1.4 retry'), originalFileName: 'hw.pdf', idempotencyKey: 'idem_rec_1'
    });
    assert.equal(recovered.submission.driveFileId, failedErr.driveFileId);
    assert.equal(driveApi.uploads, 1, 'retry MUST reuse already-uploaded Drive file ID');
    const finalRef = (await db.collection('private_submission_file_refs').doc(failedErr.driveFileId).get()).data();
    assert.equal(finalRef.lifecycleStatus, 'active');
  });
});
