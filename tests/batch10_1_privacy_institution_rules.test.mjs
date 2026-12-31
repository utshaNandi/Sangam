import './helpers/offlineEnv.mjs';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.TEST_MODE = 'true';
process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'c'.repeat(64);
delete process.env.SANGAM_DEMO_MODE;
delete process.env.LOCAL_DEMO_DRIVE_MODE;

const { GoogleDriveService, PRIVACY_STATES } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { subjectService } = await import('../server/services/subjectService.js');
const { FOLDER_CATEGORIES } = await import('../server/services/drivePermissionService.js');
const { driveSyncCache } = await import('../server/services/driveSyncCache.js');

class MockFirestore {
  constructor() { this.collections = new Map(); }
  _col(name) {
    if (!this.collections.has(name)) this.collections.set(name, new Map());
    return this.collections.get(name);
  }
  _ref(colName, id) {
    const self = this;
    return {
      id,
      async get() {
        const m = self._col(colName);
        if (!m.has(id)) return { exists: false, id, data: () => undefined, ref: this };
        return { exists: true, id, data: () => structuredClone(m.get(id)), ref: this };
      },
      async set(data, opts = {}) {
        const m = self._col(colName);
        const next = opts.merge && m.has(id)
          ? { ...structuredClone(m.get(id)), ...structuredClone(data) }
          : structuredClone(data);
        m.set(id, next);
      },
      async update(data) {
        const m = self._col(colName);
        if (!m.has(id)) throw new Error(`Missing ${colName}/${id}`);
        m.set(id, { ...structuredClone(m.get(id)), ...structuredClone(data) });
      },
      async delete() { self._col(colName).delete(id); },
      collection(sub) { return self.collection(`${colName}/${id}/${sub}`); }
    };
  }
  collection(name) {
    const self = this;
    const mkQ = (filters = []) => ({
      where: (field, op, val) => mkQ([...filters, { field, op, val }]),
      async get() {
        const docs = [];
        for (const [id, raw] of self._col(name).entries()) {
          const match = filters.every(({ field, op, val }) => {
            if (op === '==') return raw[field] === val;
            if (op === 'array-contains') return Array.isArray(raw[field]) && raw[field].includes(val);
            return false;
          });
          if (match) docs.push({ id, exists: true, data: () => structuredClone(raw), ref: self._ref(name, id) });
        }
        return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
      }
    });
    return { doc: (id) => self._ref(name, id), where: (f, o, v) => mkQ([{ field: f, op: o, val: v }]), get: () => mkQ([]).get() };
  }
  async runTransaction(fn) {
    return fn({ get: (r) => r.get(), set: (r, d, o) => r.set(d, o), update: (r, d) => r.update(d), delete: (r) => r.delete() });
  }
}

function makeDrive(exposureFn) {
  const entries = new Map();
  let seq = 1;
  let uploads = 0;
  return {
    entries,
    get uploads() { return uploads; },
    seedFolder(id, name, parents = [], extra = {}) {
      entries.set(id, { id, name, mimeType: 'application/vnd.google-apps.folder', trashed: false, parents, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }], ...extra });
    },
    seedFile(id, name, parents = [], content = '%PDF-1.4 ok', extra = {}) {
      entries.set(id, { id, name, mimeType: 'application/pdf', size: content.length, content: Buffer.from(content), trashed: false, parents, ...extra });
    },
    async verifyFolder(id) {
      const f = entries.get(id);
      if (!f) return { exists: false, trashed: false, ambiguous: true, statusCode: 404 };
      return { exists: !f.trashed, trashed: Boolean(f.trashed), name: f.name, parents: f.parents || [] };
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
      this.seedFile(id, name, [folderId], buffer.toString(), { mimeType, size: buffer.length });
      return { id, name, mimeType, size: buffer.length, parents: [folderId] };
    },
    async listFilesInFolder(folderId) {
      return [...entries.values()].filter((e) => !e.trashed && (e.parents || []).includes(folderId));
    },
    ...(exposureFn ? { checkFolderSharingExposure: exposureFn } : {})
  };
}

describe('Batch 10.1 â€” P9-005 Fail-Closed Privacy, FD-025 Institution Isolation & FD-039 Rules', () => {
  let db, driveApi, driveService, matService;

  beforeEach(async () => {
    driveSyncCache.clear();
    db = new MockFirestore();
    driveApi = makeDrive(async (id) => {
      const f = driveApi.entries.get(id);
      return f ? { id: f.id, shared: f.shared, permissions: f.permissions, inheritedPermissionsDisabled: f.inheritedPermissionsDisabled } : null;
    });
    driveService = new GoogleDriveService();
    driveService.setTestDb(db);
    driveService.setCustomDriveApi(driveApi);
    driveService.getValidAccessToken = async () => 'fake-secret-token-xyz';

    matService = new StudyMaterialService();
    matService.setTestDb(db);
    matService.setCustomDriveService(driveService);
    subjectService.setTestDb(db);
    subjectService.setTestDriveService(driveService);

    await db.collection('users').doc('fac_a').set({ uid: 'fac_a', role: 'faculty', status: 'active', institution: 'TEST_INST', department: 'CSE', email: 'fa@inst.edu', name: 'Fac A' });
    await db.collection('authorized_staff').doc('fa@inst.edu').set({ email: 'fa@inst.edu', role: 'faculty', status: 'active' });
    await db.collection('authorized_roles').doc('fa@inst.edu').set({ email: 'fa@inst.edu', role: 'faculty', status: 'active' });
    await db.collection('users').doc('stu_a').set({ uid: 'stu_a', role: 'student', status: 'active', institution: 'TEST_INST', department: 'CSE', year: '2nd', section: 'A', email: 'sa@inst.edu', name: 'Stu A' });
    await db.collection('faculty_storage_integrations').doc('fac_a').set({ teacherUid: 'fac_a', status: 'connected', googleAccountId: 'ga_a', rootFolderId: 'root_a', rootFolderName: 'Sangam coursework', encryptedAccessToken: 'mock-enc', connectionGeneration: 1 });
    await db.collection('assignments').doc('asg_a').set({ id: 'asg_a', teacherUid: 'fac_a', institution: 'TEST_INST', department: 'CSE', year: '2nd', section: 'A', title: 'HW1', subject: 'DSA', subjectId: 'sub_dsa', dueDate: '2099-12-31' });
    driveApi.seedFolder('root_a', 'Sangam coursework');
  });

  it('10.1.1 three-state PRIVACY_STATES exposes VERIFIED_PRIVATE, EXPOSED, UNVERIFIED', () => {
    assert.equal(PRIVACY_STATES.VERIFIED_PRIVATE, 'VERIFIED_PRIVATE');
    assert.equal(PRIVACY_STATES.EXPOSED, 'EXPOSED');
    assert.equal(PRIVACY_STATES.UNVERIFIED, 'UNVERIFIED');
  });

  it('10.1.2 missing checkFolderSharingExposure (unverifiable mock) FAILS CLOSED with 503', async () => {
    const bareDrive = makeDrive(null);
    bareDrive.seedFolder('root_a', 'Sangam coursework');
    driveService.setCustomDriveApi(bareDrive);
    await assert.rejects(
      () => driveService.uploadStudentSubmission({
        studentUid: 'stu_a', assignmentId: 'asg_a', fileBuffer: Buffer.from('%PDF-1.4 x'), originalFileName: 'hw.pdf'
      }),
      (e) => e.statusCode === 503 && e.code === 'PRIVATE_FOLDER_VERIFICATION_UNAVAILABLE'
    );
    assert.equal(bareDrive.uploads, 0, 'must NOT upload file when privacy is unverified');
  });

  it('10.1.3 incomplete/null/empty permissions metadata fails closed with 503 and preserves prior submission', async () => {
    // Seed valid v1 first
    const v1 = await driveService.uploadStudentSubmission({
      studentUid: 'stu_a', assignmentId: 'asg_a', fileBuffer: Buffer.from('%PDF-1.4 v1'), originalFileName: 'v1.pdf', idempotencyKey: 'k1'
    });
    assert.equal(v1.submission.version, 1);
    const uploadsAfterV1 = driveApi.uploads;

    // Now break metadata -> incomplete
    driveApi.checkFolderSharingExposure = async (id) => ({ id });
    await assert.rejects(
      () => driveService.uploadStudentSubmission({
        studentUid: 'stu_a', assignmentId: 'asg_a', fileBuffer: Buffer.from('%PDF-1.4 v2'), originalFileName: 'v2.pdf', idempotencyKey: 'k2'
      }),
      (e) => e.statusCode === 503 && e.code === 'PRIVATE_FOLDER_VERIFICATION_UNAVAILABLE' && !e.message.includes('fake-secret-token-xyz')
    );

    // Ensure v1 preserved, version unchanged, idempotency k2 cleared, zero extra upload
    const stored = (await db.collection('submissions').doc('asg_a_stu_a').get()).data();
    assert.equal(stored.version, 1);
    assert.equal(stored.driveFileId, v1.submission.driveFileId);
    assert.equal(driveApi.uploads, uploadsAfterV1);
    assert.equal((await db.collection('submission_idempotency').doc('stu_a_asg_a_k2').get()).exists, false);

    // Recovery: restore valid private metadata -> retry with SAME key k2 succeeds!
    driveApi.checkFolderSharingExposure = async (id) => ({ id, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }] });
    const v2 = await driveService.uploadStudentSubmission({
      studentUid: 'stu_a', assignmentId: 'asg_a', fileBuffer: Buffer.from('%PDF-1.4 v2'), originalFileName: 'v2.pdf', idempotencyKey: 'k2'
    });
    assert.equal(v2.submission.version, 2);
  });

  it('10.1.4 HTTP 403 / 404 / 429 / 503 / timeout / malformed JSON on permission fetch all fail closed (503)', async () => {
    driveService.setCustomDriveApi(null);
    const origFetch = globalThis.fetch;
    try {
      for (const status of [403, 404, 429, 503]) {
        globalThis.fetch = async () => ({ ok: false, status, text: async () => 'err' });
        const rep = await driveService.checkFolderSharingExposure('root_a', 'fake-secret-token-xyz');
        assert.equal(rep.privacyState, 'UNVERIFIED');
        assert.equal(rep.verifiedPrivate, false);
        await assert.rejects(
          () => driveService.assertPrivateHierarchyUnexposed(['root_a'], 'fake-secret-token-xyz'),
          (e) => e.statusCode === 503 && e.code === 'PRIVATE_FOLDER_VERIFICATION_UNAVAILABLE'
        );
      }
      // Timeout
      globalThis.fetch = async () => { const err = new Error('timeout'); err.name = 'TimeoutError'; throw err; };
      await assert.rejects(
        () => driveService.assertPrivateHierarchyUnexposed(['root_a'], 'fake-secret-token-xyz'),
        (e) => e.statusCode === 503 && e.code === 'PRIVATE_FOLDER_VERIFICATION_UNAVAILABLE'
      );
      // Malformed JSON
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } });
      await assert.rejects(
        () => driveService.assertPrivateHierarchyUnexposed(['root_a'], 'fake-secret-token-xyz'),
        (e) => e.statusCode === 503 && e.code === 'PRIVATE_FOLDER_VERIFICATION_UNAVAILABLE'
      );
    } finally {
      globalThis.fetch = origFetch;
      driveService.setCustomDriveApi(driveApi);
    }
  });

  it('10.1.5 FD-025 publishFromDriveFile never falls back to hardcoded UEMK and preserves caller institution', async () => {
    driveApi.seedFolder('sub_dsa_f', 'DSA', ['root_a']);
    driveApi.seedFile('drv_mat_1', 'Notes.pdf', ['sub_dsa_f']);
    await db.collection('subjects').doc('sub_dsa').set({ id: 'sub_dsa', name: 'DSA', code: 'CS201', institution: 'TEST_INST', department: 'CSE', year: '2nd' });
    await db.collection('teacher_subject_assignments').doc('tsa_1').set({ teacherUid: 'fac_a', subjectId: 'sub_dsa', status: 'active' });
    await db.collection('faculty_subject_folders').doc('fac_a_sub_dsa').set({ teacherUid: 'fac_a', subjectId: 'sub_dsa', driveFolderId: 'sub_dsa_f', driveFolderName: 'DSA', status: 'active', folderCategory: FOLDER_CATEGORIES.SYSTEM_SUBJECT });
    await db.collection('teacher_allocations').doc('ta_1').set({ teacherUid: 'fac_a', institution: 'TEST_INST', department: 'CSE', year: '2nd', section: 'A', authorized: true });

    const pub = await matService.publishFromDriveFile({
      callerUid: 'fac_a', subjectId: 'sub_dsa', driveFileId: 'drv_mat_1', title: 'DSA Notes', scope: 'year', isYearWide: true
    });
    assert.equal(pub.institution, 'TEST_INST', 'must use trusted user institution, never UEMK');

    // Missing user institution MUST fail closed
    await db.collection('users').doc('fac_a').set({ institution: '' }, { merge: true });
    await assert.rejects(
      () => matService.publishFromDriveFile({
        callerUid: 'fac_a', subjectId: 'sub_dsa', driveFileId: 'drv_mat_1', title: 'DSA Notes 2', scope: 'year', isYearWide: true
      }),
      (e) => e.statusCode === 403 && e.code === 'MISSING_INSTITUTION'
    );
  });

  it('10.1.6 FD-039 firestore.rules explicitly locks study_materials, drive_folders, and version_history', async () => {
    const fsMod = await import('node:fs');
    const rules = fsMod.readFileSync('firestore.rules', 'utf8');
    assert.match(rules, /match \/study_materials\/\{materialId\}\s*\{\s*allow read, write: if false;\s*\}/);
    assert.match(rules, /match \/drive_folders\/\{folderId\}\s*\{\s*allow read, write: if false;\s*\}/);
    assert.match(rules, /match \/submissions\/\{submissionId\}\/version_history\/\{versionId\}\s*\{\s*allow read, write: if false;\s*\}/);
  });
});
