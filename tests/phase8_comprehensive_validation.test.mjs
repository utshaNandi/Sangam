import './helpers/offlineEnv.mjs';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.TEST_MODE = 'true';
process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'b'.repeat(64);
delete process.env.SANGAM_DEMO_MODE;
delete process.env.LOCAL_DEMO_DRIVE_MODE;

const { GoogleDriveService, MAX_INLINE_PREVIOUS_VERSIONS } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { DriveSyncCache, buildDriveCacheKey, driveSyncCache } = await import('../server/services/driveSyncCache.js');
const { FOLDER_CATEGORIES, FILE_CATEGORIES, classifyFile } = await import('../server/services/drivePermissionService.js');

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
        const copy = structuredClone(m.get(id));
        return { exists: true, id, data: () => copy, ref: this };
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
          if (match) {
            const copy = structuredClone(raw);
            docs.push({ id, exists: true, data: () => copy, ref: self._ref(name, id) });
          }
        }
        return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
      }
    });
    return { doc: (id) => self._ref(name, id), where: (f, o, v) => mkQ([{ field: f, op: o, val: v }]), get: () => mkQ([]).get() };
  }
  async runTransaction(fn) {
    return fn({
      get: (r) => r.get(),
      set: (r, d, o) => r.set(d, o),
      update: (r, d) => r.update(d),
      delete: (r) => r.delete()
    });
  }
}

function makeDrive(seed = {}) {
  const entries = new Map();
  let seq = 1;
  let apiCalls = 0;
  const api = {
    entries,
    get apiCalls() { return apiCalls; },
    resetCalls() { apiCalls = 0; },
    seedFolder(id, name, parents = [], extra = {}) {
      entries.set(id, { id, name, mimeType: 'application/vnd.google-apps.folder', size: 0, trashed: false, parents, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }], createdTime: '2026-01-01T00:00:00Z', modifiedTime: '2026-01-01T00:00:00Z', ...extra });
    },
    seedFile(id, name, parents = [], content = '%PDF-1.4 x', extra = {}) {
      entries.set(id, { id, name, mimeType: 'application/pdf', size: Buffer.byteLength(content), content: Buffer.from(content), trashed: false, parents, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }], createdTime: '2026-01-01T00:00:00Z', modifiedTime: '2026-01-01T00:00:00Z', ...extra });
    },
    async verifyFolder(id) {
      apiCalls++;
      const f = entries.get(id);
      if (!f) return { exists: false, trashed: false, ambiguous: true, statusCode: 404 };
      return { exists: f.mimeType === 'application/vnd.google-apps.folder' && !f.trashed, trashed: Boolean(f.trashed), name: f.name, parents: f.parents || [] };
    },
    async getFileMetadata(id) {
      apiCalls++;
      const f = entries.get(id);
      if (!f) return null;
      return { ...f, exists: !f.trashed };
    },
    async findFolderByName(parentId, name) {
      apiCalls++;
      for (const f of entries.values()) {
        if (f.mimeType === 'application/vnd.google-apps.folder' && !f.trashed && f.name === name && (f.parents || []).includes(parentId)) {
          return { id: f.id, name: f.name, exists: true };
        }
      }
      return null;
    },
    async createFolder(name, _t, opts = {}) {
      apiCalls++;
      const id = `fld_${seq++}`;
      this.seedFolder(id, name, [], { appProperties: opts?.appProperties || {} });
      return { id, name };
    },
    async createSubfolder(parentId, name, _t, _d = '', opts = {}) {
      apiCalls++;
      const id = `sub_${seq++}`;
      this.seedFolder(id, name, [parentId], { appProperties: opts?.appProperties || {} });
      return { id, name, parents: [parentId] };
    },
    async uploadFile(folderId, name, mimeType, buffer) {
      apiCalls++;
      const id = `fil_${seq++}`;
      this.seedFile(id, name, [folderId], buffer.toString(), { mimeType, size: buffer.length });
      return { id, name, mimeType, size: buffer.length, parents: [folderId] };
    },
    async listFilesInFolder(folderId) {
      apiCalls++;
      return [...entries.values()].filter((e) => !e.trashed && (e.parents || []).includes(folderId));
    },
    async checkFolderSharingExposure(id) {
      apiCalls++;
      if (seed.exposureMap && seed.exposureMap.has(id)) return seed.exposureMap.get(id);
      const f = entries.get(id);
      if (!f) return null;
      return { id: f.id, shared: f.shared, permissions: f.permissions, inheritedPermissionsDisabled: f.inheritedPermissionsDisabled };
    }
  };
  return api;
}

describe('Phase 8 â€” Complete Validation, Provider Privacy, Scalability & Failure Recovery', () => {
  let db, driveApi, driveService, matService;

  beforeEach(async () => {
    driveSyncCache.clear();
    db = new MockFirestore();
    driveApi = makeDrive();
    driveService = new GoogleDriveService();
    driveService.setTestDb(db);
    driveService.setCustomDriveApi(driveApi);
    driveService.getValidAccessToken = async () => 'fake-token-never-logged';

    matService = new StudyMaterialService();
    matService.setTestDb(db);
    matService.setCustomDriveService(driveService);

    await db.collection('users').doc('fac_a').set({ uid: 'fac_a', role: 'faculty', status: 'active', institution: 'UEMK', department: 'CSE', email: 'fa@uem.edu', name: 'Fac A' });
    await db.collection('authorized_staff').doc('fa@uem.edu').set({ email: 'fa@uem.edu', role: 'faculty', status: 'active' });
    await db.collection('authorized_roles').doc('fa@uem.edu').set({ email: 'fa@uem.edu', role: 'faculty', status: 'active' });
    await db.collection('users').doc('fac_pending').set({ uid: 'fac_pending', role: 'faculty', status: 'pending_approval', institution: 'UEMK', email: 'fp@uem.edu' });
    await db.collection('users').doc('fac_disabled').set({ uid: 'fac_disabled', role: 'faculty', status: 'disabled', institution: 'UEMK', email: 'fd@uem.edu' });
    await db.collection('users').doc('stu_a').set({ uid: 'stu_a', role: 'student', status: 'active', institution: 'UEMK', department: 'CSE', year: '2nd', section: 'A', email: 'sa@uem.edu', name: 'Stu A' });
    await db.collection('users').doc('stu_b').set({ uid: 'stu_b', role: 'student', status: 'active', institution: 'UEMK', department: 'CSE', year: '2nd', section: 'A', email: 'sb@uem.edu', name: 'Stu B' });
    await db.collection('users').doc('stu_other_inst').set({ uid: 'stu_other_inst', role: 'student', status: 'active', institution: 'OTHER', department: 'CSE', year: '2nd', section: 'A', email: 'so@other.edu', name: 'Stu O' });
    await db.collection('faculty_storage_integrations').doc('fac_a').set({ teacherUid: 'fac_a', status: 'connected', googleAccountId: 'ga_a', rootFolderId: 'root_a', rootFolderName: 'Sangam coursework', connectionGeneration: 1 });
    await db.collection('assignments').doc('asg_a').set({ id: 'asg_a', teacherUid: 'fac_a', institution: 'UEMK', department: 'CSE', year: '2nd', section: 'A', title: 'HW1', subject: 'DSA', subjectId: 'sub_dsa', dueDate: '2099-12-31' });
    driveApi.seedFolder('root_a', 'Sangam coursework');
  });

  // --- Step 6: Provider Privacy & Official Field Mask Verification ---
  it('8.1 missing both shared and permissions is NEVER falsely classified as verifiedPrivate', async () => {
    const mock = makeDrive({ exposureMap: new Map([['f_empty', { id: 'f_empty' }]]) });
    driveService.setCustomDriveApi(mock);
    const res = await driveService.checkFolderSharingExposure('f_empty', 'tok');
    assert.equal(res.checked, false);
    assert.equal(res.verifiedPrivate, false);
    assert.equal(res.status, 'incomplete_permission_metadata');
  });

  it('8.2 deleted permissions ignored; group/domain/anyone/missing-role user flagged exposed', async () => {
    const map = new Map([
      ['f_deleted_only', { id: 'f_deleted_only', shared: false, permissions: [{ id: 'o', type: 'user', role: 'owner' }, { id: 'old', type: 'anyone', role: 'reader', deleted: true }] }],
      ['f_group', { id: 'f_group', shared: true, permissions: [{ id: 'o', type: 'user', role: 'owner' }, { id: 'g', type: 'group', role: 'reader' }] }],
      ['f_user_no_role', { id: 'f_user_no_role', shared: true, permissions: [{ id: 'o', type: 'user', role: 'owner' }, { id: 'u', type: 'user' }] }],
      ['f_file_level_lim', { id: 'f_file_level_lim', shared: false, inheritedPermissionsDisabled: true, permissions: [{ id: 'o', type: 'user', role: 'owner' }] }],
      ['f_perm_level_lim', { id: 'f_perm_level_lim', shared: false, permissions: [{ id: 'o', type: 'user', role: 'owner', inheritedPermissionsDisabled: true }] }]
    ]);
    driveService.setCustomDriveApi(makeDrive({ exposureMap: map }));

    const rDel = await driveService.checkFolderSharingExposure('f_deleted_only', 'tok');
    assert.equal(rDel.exposed, false);
    assert.equal(rDel.verifiedPrivate, true);

    const rGrp = await driveService.checkFolderSharingExposure('f_group', 'tok');
    assert.equal(rGrp.exposed, true);
    assert.ok(rGrp.reasons.includes('group_shared'));

    const rNoRole = await driveService.checkFolderSharingExposure('f_user_no_role', 'tok');
    assert.equal(rNoRole.exposed, true);
    assert.ok(rNoRole.reasons.includes('external_user_shared'));

    const rFileLim = await driveService.checkFolderSharingExposure('f_file_level_lim', 'tok');
    assert.equal(rFileLim.limitedAccessEnabled, true);
    assert.equal(rFileLim.verifiedPrivate, true);

    const rPermLim = await driveService.checkFolderSharingExposure('f_perm_level_lim', 'tok');
    assert.equal(rPermLim.limitedAccessEnabled, true);
    assert.equal(rPermLim.verifiedPrivate, true);
  });

  it('8.3 live REST field mask requests top-level inheritedPermissionsDisabled and permissionDetails', async () => {
    driveService.setCustomDriveApi(null);
    let capturedUrl = '';
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      capturedUrl = String(url);
      return { ok: true, status: 200, json: async () => ({ id: 'f1', shared: false, inheritedPermissionsDisabled: false, permissions: [{ id: 'o', type: 'user', role: 'owner' }] }) };
    };
    try {
      const res = await driveService.checkFolderSharingExposure('f1', 'tok');
      assert.equal(res.verifiedPrivate, true);
      assert.ok(capturedUrl.includes('inheritedPermissionsDisabled'));
      assert.ok(capturedUrl.includes('permissionDetails(inherited,inheritedFrom)'));
      assert.ok(capturedUrl.includes('shared'));
    } finally {
      globalThis.fetch = origFetch;
      driveService.setCustomDriveApi(driveApi);
    }
  });

  // --- Step 7: Submission History Scalability (1, 10, 50, 51, 100 versions) ---
  it('8.4 submission history 1->10->50->51->100 keeps inline capped at 50 and v1 permanently private', async () => {
    assert.equal(MAX_INLINE_PREVIOUS_VERSIONS, 50);
    let firstFileId = null;
    let last;
    for (let v = 1; v <= 100; v++) {
      last = await driveService.uploadStudentSubmission({
        studentUid: 'stu_a',
        assignmentId: 'asg_a',
        fileBuffer: Buffer.from(`%PDF-1.4 v${v}`),
        originalFileName: `work_v${v}.pdf`
      });
      if (v === 1) firstFileId = last.submission.driveFileId;
      if (v === 10) assert.equal(last.submission.previousVersions.length, 9);
      if (v === 50) {
        assert.equal(last.submission.previousVersions.length, 49);
        assert.equal(last.submission.previousVersionsOverflowCount, 0);
      }
      if (v === 51) {
        assert.equal(last.submission.previousVersions.length, 50);
        assert.equal(last.submission.previousVersionsOverflowCount, 0);
      }
    }
    assert.equal(last.submission.version, 100);
    assert.equal(last.submission.previousVersions.length, 50);
    assert.equal(last.submission.previousVersionsOverflowCount, 49);
    assert.equal(last.submission.hasArchivedVersionHistory, true);
    assert.equal(last.submission.historicalDriveFileIds.length, 50);
    assert.equal(last.submission.historicalDriveFileIdsOverflowCount, 49);
    assert.equal(last.submission.hasArchivedPrivateFileRefs, true);

    const archived = await db.collection('submissions').doc('asg_a_stu_a').collection('version_history').get();
    assert.equal(archived.size, 49);

    // Measure serialized submission doc size (far under 1 MiB Firestore limit)
    const docBytes = Buffer.byteLength(JSON.stringify(last.submission));
    assert.ok(docBytes < 64 * 1024, `expected compact doc <64KB, got ${docBytes}B`);

    // Oldest archived v1 Drive file MUST stay classified PRIVATE_SUBMISSION & hidden from browse
    const cat = await classifyFile({ db, driveFileId: firstFileId });
    assert.equal(cat, FILE_CATEGORIES.PRIVATE_SUBMISSION);
    const browse = await matService.browseDriveTree({ callerUid: 'fac_a' });
    assert.equal(browse.files.some((f) => f.id === firstFileId), false);
  });

  // --- Step 8: Multi-instance cache TTL & stale in-flight protection ---
  it('8.5 two independent DriveSyncCache instances enforce mutation invalidation, 15s TTL & epoch guard', () => {
    const instA = new DriveSyncCache({ ttlMs: 15000 });
    const instB = new DriveSyncCache({ ttlMs: 15000 });
    const key = buildDriveCacheKey({ institution: 'UEMK', teacherUid: 'fac_a', googleAccountId: 'ga_a', connectionGeneration: 1, rootFolderId: 'root_a', scope: 'browse' });
    const realNow = Date.now;
    let fakeNow = 1_000_000;
    Date.now = () => fakeNow;
    try {
      const epochA0 = instA.beginRead('fac_a');
      instA.set(key, { files: ['v1'] }, { teacherUid: 'fac_a', startEpoch: epochA0 });
      instB.set(key, { files: ['v1'] }, { teacherUid: 'fac_a', startEpoch: instB.beginRead('fac_a') });

      // Mutation invalidates instA immediately; stale write with epochA0 dropped
      instA.invalidateTeacher('fac_a');
      assert.equal(instA.get(key), null);
      assert.equal(instA.set(key, { files: ['stale'] }, { teacherUid: 'fac_a', startEpoch: epochA0 }), false);
      assert.equal(instA.get(key), null);

      // instB holds bounded stale entry until >15s TTL elapses
      assert.deepEqual(instB.get(key), { files: ['v1'] });
      fakeNow += 15001;
      assert.equal(instB.get(key), null);

      // Generation bump yields a distinct key
      const keyGen2 = buildDriveCacheKey({ institution: 'UEMK', teacherUid: 'fac_a', googleAccountId: 'ga_a', connectionGeneration: 2, rootFolderId: 'root_a', scope: 'browse' });
      assert.notEqual(key, keyGen2);
    } finally {
      Date.now = realNow;
    }
  });

  // --- Step 9: Authz roles & Failure/Recovery conditions ---
  it('8.6 pending, disabled, cross-institution, and cross-student accounts are strictly blocked', async () => {
    await driveService.uploadStudentSubmission({ studentUid: 'stu_a', assignmentId: 'asg_a', fileBuffer: Buffer.from('%PDF-1.4 mine'), originalFileName: 'mine.pdf' });
    await assert.rejects(() => matService.browseDriveTree({ callerUid: 'fac_pending' }), (e) => e.statusCode === 403);
    await assert.rejects(() => matService.browseDriveTree({ callerUid: 'fac_disabled' }), (e) => e.statusCode === 403);
    await assert.rejects(
      () => driveService.uploadStudentSubmission({ studentUid: 'stu_other_inst', assignmentId: 'asg_a', fileBuffer: Buffer.from('%PDF-1.4 x'), originalFileName: 'x.pdf' }),
      (e) => e.statusCode === 403
    );
    await assert.rejects(
      () => driveService.getSubmissionFile('asg_a_stu_a', 'stu_b'),
      (e) => e.statusCode === 403
    );
  });

  it('8.7 listFilesInFolder handles 401/403/404/429/500/503/timeout/malformed JSON/repeated token cleanly', async () => {
    driveService.setCustomDriveApi(null);
    const origFetch = globalThis.fetch;
    try {
      const cases = [
        [401, 'GOOGLE_AUTH_REVOKED'],
        [403, 'DRIVE_ACCESS_DENIED'],
        [404, 'FOLDER_ACCESS_AMBIGUOUS'],
        [429, 'DRIVE_TEMPORARY_ERROR'],
        [500, 'DRIVE_TEMPORARY_ERROR'],
        [503, 'DRIVE_TEMPORARY_ERROR']
      ];
      for (const [status, code] of cases) {
        globalThis.fetch = async () => ({ ok: false, status, text: async () => 'err' });
        await assert.rejects(() => driveService.listFilesInFolder('root_a', 'secret-tok'), (e) => e.code === code && !e.message.includes('secret-tok'));
      }
      // Timeout
      globalThis.fetch = async () => { const err = new Error('timed out'); err.name = 'TimeoutError'; throw err; };
      await assert.rejects(() => driveService.listFilesInFolder('root_a', 'tok'), (e) => e.code === 'DRIVE_TIMEOUT');
      // Malformed JSON
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ notFiles: true }) });
      await assert.rejects(() => driveService.listFilesInFolder('root_a', 'tok'), (e) => e.code === 'INVALID_DRIVE_RESPONSE');
      // Repeated nextPageToken loop guard
      globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ files: [], nextPageToken: 'loop_tok' }) });
      await assert.rejects(() => driveService.listFilesInFolder('root_a', 'tok'), (e) => e.code === 'INVALID_PAGINATION_TOKEN');
    } finally {
      globalThis.fetch = origFetch;
      driveService.setCustomDriveApi(driveApi);
    }
  });

  it('8.8 disconnect during submission upload fails with 409 INTEGRATION_SUPERSEDED', async () => {
    const origUpload = driveApi.uploadFile.bind(driveApi);
    driveApi.uploadFile = async (...args) => {
      const r = await origUpload(...args);
      await db.collection('faculty_storage_integrations').doc('fac_a').set({ status: 'disconnected', connectionGeneration: 2 }, { merge: true });
      return r;
    };
    await assert.rejects(
      () => driveService.uploadStudentSubmission({ studentUid: 'stu_a', assignmentId: 'asg_a', fileBuffer: Buffer.from('%PDF-1.4 x'), originalFileName: 'x.pdf' }),
      (e) => e.statusCode === 409 && e.code === 'INTEGRATION_SUPERSEDED'
    );
  });

  // --- Step 10: Synthetic Scale & Resource Benchmarks (0, 10, 100, 1000, 5000, 5100 files) ---
  it('8.9 synthetic BFS scale benchmark (0, 10, 100, 1000, 5000, 5100 files) verifies completeness & truncation', async () => {
    const sizes = [0, 10, 100, 1000, 5000, 5100];
    const metrics = [];
    for (const total of sizes) {
      const benchApi = makeDrive();
      benchApi.seedFolder('root_b', 'Sangam coursework');
      const folderCount = Math.min(25, Math.max(1, Math.ceil(total / 250)));
      for (let i = 0; i < folderCount; i++) {
        benchApi.seedFolder(`f_${i}`, `Folder ${i}`, ['root_b']);
      }
      for (let i = 0; i < total; i++) {
        const parent = total === 0 ? 'root_b' : `f_${i % folderCount}`;
        benchApi.seedFile(`fl_${i}`, `File_${i}.pdf`, [parent], 'x');
      }
      driveService.setCustomDriveApi(benchApi);
      benchApi.resetCalls();
      const memBefore = process.memoryUsage().heapUsed;
      const t0 = performance.now();
      const tree = await driveService.listCourseworkTree('root_b', 'tok');
      const dtMs = Number((performance.now() - t0).toFixed(2));
      const heapDeltaMb = Number(((process.memoryUsage().heapUsed - memBefore) / (1024 * 1024)).toFixed(2));
      assert.equal(tree.files.length, total);
      assert.equal(tree.truncated, false);
      metrics.push({ total, folders: tree.folders.length, apiCalls: benchApi.apiCalls, dtMs, heapDeltaMb });
    }
    // Verify maxFolders=200 truncation flag accurately reports incomplete trees
    const bigApi = makeDrive();
    bigApi.seedFolder('root_trunc', 'Sangam coursework');
    for (let i = 0; i < 205; i++) bigApi.seedFolder(`tf_${i}`, `TF_${i}`, ['root_trunc']);
    driveService.setCustomDriveApi(bigApi);
    const truncTree = await driveService.listCourseworkTree('root_trunc', 'tok', { maxFolders: 200 });
    assert.equal(truncTree.truncated, true);
    assert.equal(truncTree.folders.length, 200);
    console.log('PHASE8_BENCHMARK=' + JSON.stringify(metrics));
    driveService.setCustomDriveApi(driveApi);
  });
});
