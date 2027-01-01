import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';

process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const { GoogleDriveService, isAssignmentPastDue } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService, studyMaterialService } = await import('../server/services/studyMaterialService.js');
const { subjectService } = await import('../server/services/subjectService.js');
const { encrypt } = await import('../server/services/encryptionService.js');
const { setCustomAuthService } = await import('../server/middleware/authMiddleware.js');
const { mapDriveConnectionError } = await import('../src/utils/driveConnectionErrors.js');
const { openOfficialGooglePicker } = await import('../src/services/driveImportService.js');
const { app } = await import('../server.js');

// ---------------------------------------------------------------------------
// In-memory Firestore double with genuine serialized runTransaction support
// ---------------------------------------------------------------------------
class MemoryFirestore {
  constructor(seed = {}) {
    this.cols = new Map();
    this._txChain = Promise.resolve();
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
      _col: col,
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
      limit: (n) => ({
        ...mkQ(filters),
        async get() {
          const all = await mkQ(filters).get();
          const sliced = all.docs.slice(0, n);
          return { empty: sliced.length === 0, size: sliced.length, docs: sliced, forEach: (cb) => sliced.forEach(cb) };
        }
      }),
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
    return {
      doc: (id) => self._ref(name, id),
      where: (f, o, v) => mkQ([{ f, o, v }]),
      limit: (n) => mkQ([]).limit(n),
      get: () => mkQ([]).get()
    };
  }
  async runTransaction(fn) {
    // Serialize transactions just like real Firestore optimistic concurrency
    const run = async () => {
      const writes = [];
      const tx = {
        get: async (target) => {
          if (typeof target?.get === 'function') return await target.get();
          return { empty: true, size: 0, docs: [] };
        },
        set: (r, d, o) => writes.push(() => r.set(d, o)),
        delete: (r) => writes.push(() => r.delete())
      };
      const out = await fn(tx);
      for (const w of writes) await w();
      return out;
    };
    const next = this._txChain.then(run, run);
    this._txChain = next.catch(() => {});
    return await next;
  }
}

function makeEncryptedIntegration(teacherUid, { expired = true, generation = 1, googleAccountId = 'g_t1' } = {}) {
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  const encA = encrypt('old_access_tok', key);
  const encR = encrypt('valid_refresh_tok', key);
  return {
    teacherUid,
    provider: 'google_drive',
    status: 'connected',
    googleAccountId,
    rootFolderId: 'root_t1',
    rootFolderName: 'Sangam coursework',
    connectionGeneration: generation,
    encryptedAccessToken: encA.encryptedData,
    accessTokenIv: encA.iv,
    accessTokenAuthTag: encA.authTag,
    encryptedRefreshToken: encR.encryptedData,
    refreshTokenIv: encR.iv,
    refreshTokenAuthTag: encR.authTag,
    tokenExpiresAt: expired ? Date.now() - 60_000 : Date.now() + 3600_000
  };
}

// ---------------------------------------------------------------------------
// Task 1: BUG-005 / BE-010 — Drive Reconnection & OAuth Error Catalogue
// ---------------------------------------------------------------------------
test('W3-1: Transient token refresh error preserves credentials and returns 503 DRIVE_TEMPORARY_ERROR; revoked marks error; concurrent refresh deduplicates', async () => {
  // 1a: Transient failure preserves connected state and credentials
  const db = new MemoryFirestore({
    faculty_storage_integrations: {
      t1: makeEncryptedIntegration('t1', { expired: true, generation: 2 })
    }
  });
  const gds = new GoogleDriveService();
  gds.getDb = () => db;
  let refreshMode = 'transient';
  let refreshCalls = 0;
  gds.getOAuth2Client = () => ({
    setCredentials: () => {},
    refreshAccessToken: async () => {
      refreshCalls += 1;
      await new Promise((r) => setTimeout(r, 20));
      if (refreshMode === 'transient') {
        throw new Error('ECONNRESET socket hang up');
      }
      if (refreshMode === 'revoked') {
        const e = new Error('Token has been expired or revoked.');
        e.response = { data: { error: 'invalid_grant' } };
        throw e;
      }
      return { credentials: { access_token: 'fresh_tok_123', expiry_date: Date.now() + 3600_000 } };
    }
  });

  await assert.rejects(
    () => gds.getValidAccessToken('t1'),
    (e) => e.statusCode === 503 && e.code === 'DRIVE_TEMPORARY_ERROR' && e.isTemporary === true
  );
  const afterTransient = (await db.collection('faculty_storage_integrations').doc('t1').get()).data();
  assert.equal(afterTransient.status, 'connected', 'Transient error must preserve connected status');
  assert.equal(afterTransient.rootFolderId, 'root_t1', 'Transient error must preserve rootFolderId');
  assert.ok(afterTransient.encryptedRefreshToken, 'Transient error must preserve refresh token');
  assert.equal(afterTransient.refreshLockOwner, null, 'Lease must be released after transient failure');

  // 1b: Concurrent refresh deduplicates to 1 provider call
  refreshMode = 'success';
  refreshCalls = 0;
  const [tokA, tokB] = await Promise.all([
    gds.getValidAccessToken('t1'),
    gds.getValidAccessToken('t1')
  ]);
  assert.equal(tokA, 'fresh_tok_123');
  assert.equal(tokB, 'fresh_tok_123');
  assert.equal(refreshCalls, 1, 'Concurrent refresh must execute only 1 provider refresh call');

  // 1c: Real revocation (invalid_grant) marks status='error' and throws 401 GOOGLE_AUTH_REVOKED
  await db.collection('faculty_storage_integrations').doc('t1').set({ tokenExpiresAt: Date.now() - 60_000 }, { merge: true });
  refreshMode = 'revoked';
  await assert.rejects(
    () => gds.getValidAccessToken('t1'),
    (e) => e.statusCode === 401 && e.code === 'GOOGLE_AUTH_REVOKED'
  );
  const afterRevoke = (await db.collection('faculty_storage_integrations').doc('t1').get()).data();
  assert.equal(afterRevoke.status, 'error');
  assert.equal(afterRevoke.rootFolderId, 'root_t1', 'Revocation must still preserve existing rootFolderId for reconnect');

  // 1d: OAuth error catalog includes callback error codes
  assert.equal(mapDriveConnectionError('OAUTH_ACCESS_DENIED').code, 'OAUTH_ACCESS_DENIED');
  assert.equal(mapDriveConnectionError('OAUTH_PROVIDER_ERROR').code, 'OAUTH_PROVIDER_ERROR');
  assert.equal(mapDriveConnectionError('OAUTH_EXCHANGE_FAILED').code, 'OAUTH_EXCHANGE_FAILED');
  assert.equal(mapDriveConnectionError('TOKEN_REFRESH_IN_PROGRESS').code, 'TOKEN_REFRESH_IN_PROGRESS');
});

// ---------------------------------------------------------------------------
// Task 2: BUG-006 — Safe Interactive Auth Fallback for Google Picker
// ---------------------------------------------------------------------------
test('W3-2: Google Picker falls back from silent auth to interactive prompt=select_account on interaction_required without expanding scope', async () => {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prompts = [];
  const scopes = [];
  let lastPickerCb = null;

  globalThis.document = {
    querySelector: () => null,
    createElement: () => ({ src: '', async: false, defer: false, onload: null, onerror: null, remove() {} }),
    head: { appendChild: (el) => queueMicrotask(() => el.onload?.()) }
  };
  globalThis.window = {
    gapi: { load: (_lib, opts) => queueMicrotask(() => opts.callback?.()) },
    google: {
      accounts: {
        oauth2: {
          initTokenClient: ({ scope, callback }) => {
            scopes.push(scope);
            return {
              requestAccessToken: ({ prompt }) => {
                prompts.push(prompt);
                if (prompt === '') {
                  queueMicrotask(() => callback?.({ error: 'interaction_required' }));
                } else {
                  queueMicrotask(() => callback?.({ access_token: 'interactive_tok' }));
                }
              }
            };
          }
        }
      },
      picker: {
        ViewId: { DOCS: 'DOCS' },
        Feature: { MULTISELECT_ENABLED: 'MULTI' },
        Response: { ACTION: 'action', DOCUMENTS: 'docs' },
        Action: { PICKED: 'picked', CANCEL: 'cancel' },
        Document: { ID: 'id', NAME: 'name', MIME_TYPE: 'mimeType', SIZE_BYTES: 'sizeBytes' },
        DocsView: class { setIncludeFolders() { return this; } setSelectFolderEnabled() { return this; } setMimeTypes() { return this; } },
        PickerBuilder: class {
          setAppId() { return this; }
          setDeveloperKey() { return this; }
          setOAuthToken() { return this; }
          enableFeature() { return this; }
          addView() { return this; }
          setCallback(cb) { lastPickerCb = cb; return this; }
          build() {
            return {
              setVisible: (v) => {
                if (v) {
                  queueMicrotask(() => lastPickerCb?.({ action: 'picked', docs: [{ id: 'p1', name: 'A.pdf', mimeType: 'application/pdf', sizeBytes: 10 }] }));
                }
              },
              dispose: () => {}
            };
          }
        }
      }
    }
  };

  try {
    let overlayHidden = false;
    const res = await openOfficialGooglePicker({
      mode: 'google_picker',
      configured: true,
      isMockDemo: false,
      clientId: 'cid',
      appId: '123456',
      apiKey: 'key',
      expectedAccountEmail: 't1@example.edu'
    }, { onPickerShown: () => { overlayHidden = true; } });
    assert.equal(overlayHidden, true);
    assert.equal(res.files[0].id, 'p1');
    assert.deepEqual(prompts, ['', 'select_account']);
    assert.ok(scopes.every((s) => s === 'https://www.googleapis.com/auth/drive.file'), 'Must never widen OAuth scope');
  } finally {
    globalThis.window = prevWindow;
    globalThis.document = prevDocument;
  }
});

// ---------------------------------------------------------------------------
// Task 3: SEC-002 / SEC-003 — Reconcile Authz & Safe Production 500 Responses
// ---------------------------------------------------------------------------
test('W3-3: POST /api/study-materials/reconcile blocks inactive/revoked callers and masks internal 500 errors in production', async () => {
  const prevNodeEnv = process.env.NODE_ENV;
  const db = new MemoryFirestore({
    users: {
      inactive_dir: { uid: 'inactive_dir', email: 'inact@uem.edu', role: 'director', status: 'suspended', authorized: false, institution: 'UEMK' },
      unauth_fac: { uid: 'unauth_fac', email: 'unauth@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' }
    },
    authorized_staff: {
      'unauth@uem.edu': { email: 'unauth@uem.edu', role: 'faculty', status: 'revoked', authorized: false, institution: 'UEMK' }
    },
    study_materials: {}
  });
  studyMaterialService.setTestDb(db);
  setCustomAuthService({
    verifyIdToken: async (tok) => {
      if (tok === 'tok_inactive') return { uid: 'inactive_dir', email: 'inact@uem.edu' };
      if (tok === 'tok_revoked_staff') return { uid: 'unauth_fac', email: 'unauth@uem.edu' };
      throw new Error('bad token');
    }
  });

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const postJson = async (urlPath, token) => {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    return { status: res.status, body: await res.json() };
  };

  try {
    const r1 = await postJson('/api/study-materials/reconcile', 'tok_inactive');
    assert.equal(r1.status, 403, 'Suspended director must be rejected from reconcile');

    const r2 = await postJson('/api/study-materials/reconcile', 'tok_revoked_staff');
    assert.equal(r2.status, 403, 'Revoked staff must be rejected from reconcile');

    // SEC-003: Verify 500 error masking in production mode on studyMaterialRoutes
    process.env.NODE_ENV = 'production';
    const origGetUserMats = studyMaterialService.getStudyMaterialsForUser;
    studyMaterialService.getStudyMaterialsForUser = async () => {
      throw new Error('INTERNAL_FIRESTORE_SECRET_PATH_LEAK');
    };
    try {
      const r500 = await fetch(`http://127.0.0.1:${port}/api/study-materials`, {
        headers: { Authorization: 'Bearer tok_revoked_staff' }
      });
      const body500 = await r500.json();
      assert.equal(r500.status, 500);
      assert.equal(String(body500.error || '').includes('INTERNAL_FIRESTORE_SECRET_PATH_LEAK'), false, 'Production 500 must not leak raw internal error.message');
    } finally {
      studyMaterialService.getStudyMaterialsForUser = origGetUserMats;
      process.env.NODE_ENV = prevNodeEnv;
    }
  } finally {
    server.closeAllConnections?.();
    server.close();
    setCustomAuthService(null);
    studyMaterialService.setTestDb(null);
  }
});

// ---------------------------------------------------------------------------
// Task 4: BE-006 — Deadline Semantics & Explicit ISO Timestamp Verification
// ---------------------------------------------------------------------------
test('W3-4: Explicit ISO timestamp deadlines and date-only boundaries remain consistent', () => {
  const isoDeadline = '2027-06-15T18:30:00.000Z';
  assert.equal(isAssignmentPastDue(isoDeadline, Date.parse('2027-06-15T18:29:59.999Z')), false);
  assert.equal(isAssignmentPastDue(isoDeadline, Date.parse('2027-06-15T18:30:00.001Z')), true);

  // Explicit IST offset timestamp
  const istDeadline = '2027-06-15T23:59:59.999+05:30';
  assert.equal(isAssignmentPastDue(istDeadline, Date.parse('2027-06-15T18:29:58.000Z')), false);
  assert.equal(isAssignmentPastDue(istDeadline, Date.parse('2027-06-15T18:30:01.000Z')), true);

  // Date-only string uses server runtime local end-of-day consistently (policy documented, unchanged)
  const localEnd = new Date(2027, 5, 15, 23, 59, 59, 999).getTime();
  assert.equal(isAssignmentPastDue('2027-06-15', localEnd - 1), false);
  assert.equal(isAssignmentPastDue('2027-06-15', localEnd + 1), true);
});

// ---------------------------------------------------------------------------
// Task 5: BE-007 — Atomic Concurrent Duplicate Publication Prevention
// ---------------------------------------------------------------------------
test('W3-5: Concurrent publishFromDriveFile allows exactly 1 success for same section while allowing distinct sections and republish after delete', async () => {
  const db = new MemoryFirestore({
    users: {
      t1: { uid: 't1', name: 'Prof T1', email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' }
    },
    authorized_staff: {
      't1@uem.edu': { email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' }
    },
    subjects: {
      sub_1: { id: 'sub_1', name: 'Algo', code: 'CS302', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', active: true }
    },
    teacher_subject_assignments: {
      tsa_1: { teacherUid: 't1', subjectId: 'sub_1', status: 'active', active: true }
    },
    teacher_allocations: {
      a1: { teacherUid: 't1', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A', authorized: true },
      a2: { teacherUid: 't1', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section B', authorized: true }
    },
    faculty_storage_integrations: {
      t1: makeEncryptedIntegration('t1', { expired: false })
    },
    faculty_subject_folders: {
      fsf_1: { teacherUid: 't1', subjectId: 'sub_1', driveFolderId: 'fld_sub_1', status: 'active' }
    }
  });

  const driveService = {
    getIntegration: async () => (await db.collection('faculty_storage_integrations').doc('t1').get()).data(),
    getValidAccessToken: async () => 'tok',
    getOrCreateCourseworkFolder: async () => ({ id: 'root_t1' }),
    isEntryInFolderSubtree: async () => true,
    getFileMetadata: async (id) => ({ id, name: 'Lecture1.pdf', mimeType: 'application/pdf', size: 120, trashed: false, parents: ['fld_sub_1'] })
  };

  const origSubDb = subjectService.getDb;
  const origVerify = subjectService.verifyTeacherSubjectAuthorization;
  const origGetFolder = subjectService.getOrCreateSubjectFolder;
  subjectService.getDb = () => db;
  subjectService.verifyTeacherSubjectAuthorization = async () => true;
  subjectService.getOrCreateSubjectFolder = async () => ({ status: 'ready', driveFolderId: 'fld_sub_1' });
  const svc = new StudyMaterialService({ db, driveService });
  svc.getDb = () => db;
  svc.getDriveService = () => driveService;
  svc.assertNotPrivateSubmissionFile = async () => {};

  try {
    const results = await Promise.allSettled([
      svc.publishFromDriveFile({ callerUid: 't1', callerEmail: 't1@uem.edu', subjectId: 'sub_1', driveFileId: 'drv_1', title: 'L1', scope: 'section', section: 'Section A' }),
      svc.publishFromDriveFile({ callerUid: 't1', callerEmail: 't1@uem.edu', subjectId: 'sub_1', driveFileId: 'drv_1', title: 'L1', scope: 'section', section: 'Section A' })
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const dup = results.filter((r) => r.status === 'rejected' && r.reason?.code === 'ALREADY_PUBLISHED');
    assert.equal(ok.length, 1, 'Exactly one concurrent publish for same section must succeed');
    assert.equal(dup.length, 1, 'Concurrent duplicate must be rejected with 409 ALREADY_PUBLISHED');

    // Same file to DIFFERENT section succeeds!
    const secB = await svc.publishFromDriveFile({ callerUid: 't1', callerEmail: 't1@uem.edu', subjectId: 'sub_1', driveFileId: 'drv_1', title: 'L1 Sec B', scope: 'section', section: 'Section B' });
    assert.equal(secB.section, 'Section B');

    // Delete Section A material -> republishing Section A succeeds!
    await svc.deleteStudyMaterial({ callerUid: 't1', materialId: ok[0].value.id });
    const repub = await svc.publishFromDriveFile({ callerUid: 't1', callerEmail: 't1@uem.edu', subjectId: 'sub_1', driveFileId: 'drv_1', title: 'L1 Repub', scope: 'section', section: 'Section A' });
    assert.ok(repub.id);
  } finally {
    subjectService.getDb = origSubDb;
    subjectService.verifyTeacherSubjectAuthorization = origVerify;
    subjectService.getOrCreateSubjectFolder = origGetFolder;
  }
});

// ---------------------------------------------------------------------------
// Task 6: BE-008 / SEC-005 — Replacement File Validation in updateStudyMaterial
// ---------------------------------------------------------------------------
test('W3-6: updateStudyMaterial rejects shortcuts, dangerous extensions, and invalid MIME types while preserving existing metadata', async () => {
  const db = new MemoryFirestore({
    users: { t1: { uid: 't1', name: 'Prof T1', email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' } },
    authorized_staff: { 't1@uem.edu': { email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' } },
    study_materials: {
      mat_1: { id: 'mat_1', title: 'Original', teacherUid: 't1', institution: 'UEMK', driveFileId: 'drv_orig', driveFileName: 'orig.pdf', fileName: 'orig.pdf', mimeType: 'application/pdf', isPublished: true, status: 'active' }
    }
  });
  const metas = {
    drv_shortcut: { id: 'drv_shortcut', name: 'link.pdf', mimeType: 'application/vnd.google-apps.shortcut', shortcutDetails: { targetId: 'x' }, trashed: false },
    drv_exe: { id: 'drv_exe', name: 'malware.exe', mimeType: 'application/x-msdownload', trashed: false },
    drv_html: { id: 'drv_html', name: 'xss.html', mimeType: 'text/html', trashed: false },
    drv_good: { id: 'drv_good', name: 'updated.pdf', mimeType: 'application/pdf', size: 512, trashed: false }
  };
  const driveService = {
    getIntegration: async () => ({ status: 'connected' }),
    getOrCreateCourseworkFolder: async () => ({ id: 'root_t1' }),
    getValidAccessToken: async () => 'tok',
    isEntryInFolderSubtree: async () => true,
    getFileMetadata: async (id) => metas[id] || null
  };
  const svc = new StudyMaterialService({ db, driveService });
  svc.getDb = () => db;
  svc.getDriveService = () => driveService;

  await assert.rejects(
    () => svc.updateStudyMaterial({ callerUid: 't1', materialId: 'mat_1', driveFileId: 'drv_shortcut' }),
    (e) => e.statusCode === 400 && e.code === 'SHORTCUT_NOT_ALLOWED'
  );
  await assert.rejects(
    () => svc.updateStudyMaterial({ callerUid: 't1', materialId: 'mat_1', driveFileId: 'drv_exe' }),
    (e) => e.statusCode === 400 && e.code === 'INVALID_FILE_TYPE'
  );
  await assert.rejects(
    () => svc.updateStudyMaterial({ callerUid: 't1', materialId: 'mat_1', driveFileId: 'drv_html' }),
    (e) => e.statusCode === 400 && e.code === 'INVALID_FILE_TYPE'
  );

  // Confirm existing material metadata untouched after rejections
  const unchanged = (await db.collection('study_materials').doc('mat_1').get()).data();
  assert.equal(unchanged.driveFileId, 'drv_orig');

  // Valid replacement succeeds
  const updated = await svc.updateStudyMaterial({ callerUid: 't1', materialId: 'mat_1', driveFileId: 'drv_good' });
  assert.equal(updated.driveFileId, 'drv_good');
});

// ---------------------------------------------------------------------------
// Task 7: BE-009 — Bounded Study Material History Live Drive Verification
// ---------------------------------------------------------------------------
test('W3-7: getStudyMaterialHistory bounds live Drive API calls and preserves all historical records', async () => {
  const studyMats = {};
  const freshIso = new Date().toISOString();
  const staleIso = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  for (let i = 0; i < 30; i++) {
    studyMats[`mat_${i}`] = {
      id: `mat_${i}`,
      title: `Material ${i}`,
      teacherUid: 't1',
      subjectId: 'sub_1',
      institution: 'UEMK',
      department: 'Computer Science',
      year: '3rd Year',
      section: 'Section A',
      scope: 'section',
      driveFileId: `drv_${i}`,
      isPublished: true,
      status: 'active',
      // First 20 stale, last 10 freshly verified
      lastVerifiedAt: i < 20 ? staleIso : freshIso,
      updatedAt: staleIso,
      createdAt: staleIso
    };
  }
  const db = new MemoryFirestore({
    users: { t1: { uid: 't1', name: 'Prof T1', email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' } },
    authorized_staff: { 't1@uem.edu': { email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' } },
    teacher_subject_assignments: { tsa_1: { teacherUid: 't1', subjectId: 'sub_1', status: 'active' } },
    study_materials: studyMats
  });
  let verifyCalls = 0;
  const svc = new StudyMaterialService({ db });
  svc.getDb = () => db;
  svc.verifyDriveFileAvailability = async () => {
    verifyCalls += 1;
    return { accessible: true, status: 'available' };
  };

  const all = await svc.getStudyMaterialHistory({ callerUid: 't1' });
  assert.equal(all.length, 30, 'Must never silently drop historical records');
  assert.ok(verifyCalls <= 5, `Expected bounded live Drive verification (<=5), got ${verifyCalls}`);

  // Optional pagination works without breaking default
  const page = await svc.getStudyMaterialHistory({ callerUid: 't1', limit: 10, offset: 5 });
  assert.equal(page.length, 10);
});
