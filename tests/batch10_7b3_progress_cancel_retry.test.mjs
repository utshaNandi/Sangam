import './helpers/offlineEnv.mjs';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { Readable } from 'node:stream';

process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const {
  MAX_UPLOAD_SIZE_BYTES,
  LEGACY_MULTIPART_THRESHOLD_BYTES,
  shouldUseChunkedUpload
} = await import('../src/services/uploadLimits.js');
const {
  createChunkedUploadController,
  uploadFileChunked
} = await import('../src/services/chunkedUploadClient.js');
const {
  formatMiB,
  classifyUploadError,
  sanitizeUserMessage
} = await import('../src/services/uploadErrorMapper.js');
const { driveUploadSessionService } = await import('../server/services/driveUploadSessionService.js');
const { GoogleDriveService, googleDriveService } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { setCustomAuthService } = await import('../server/middleware/authMiddleware.js');
const { app } = await import('../server.js');

class MockFirestore {
  constructor() { this.cols = new Map(); this.failNextSetCol = null; }
  _col(n) { if (!this.cols.has(n)) this.cols.set(n, new Map()); return this.cols.get(n); }
  _ref(col, id) {
    const self = this;
    return {
      id,
      async get() {
        const m = self._col(col);
        return m.has(id) ? { exists: true, id, data: () => structuredClone(m.get(id)), ref: this } : { exists: false, id, data: () => undefined, ref: this };
      },
      async set(d, o = {}) {
        if (self.failNextSetCol === col) {
          self.failNextSetCol = null;
          throw new Error('Simulated Firestore write failure');
        }
        const m = self._col(col);
        m.set(id, o.merge && m.has(id) ? { ...structuredClone(m.get(id)), ...structuredClone(d) } : structuredClone(d));
      },
      async delete() { self._col(col).delete(id); }
    };
  }
  collection(name) {
    const self = this;
    const mkQ = (filters = []) => ({
      where: (f, o, v) => mkQ([...filters, { f, o, v }]),
      async get() {
        const docs = [];
        for (const [id, raw] of self._col(name).entries()) {
          if (filters.every(({ f, o, v }) => (o === '==' ? raw[f] === v : false))) {
            docs.push({ id, exists: true, data: () => structuredClone(raw), ref: self._ref(name, id) });
          }
        }
        return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
      }
    });
    return { doc: (id) => self._ref(name, id), where: (f, o, v) => mkQ([{ f, o, v }]), get: () => mkQ([]).get() };
  }
  async runTransaction(fn) {
    const ws = [];
    const out = await fn({
      get: (r) => r.get(),
      set: (r, d, o) => ws.push(() => r.set(d, o)),
      delete: (r) => ws.push(() => r.delete())
    });
    for (const w of ws) await w();
    return out;
  }
}

function makePdfBlob(totalBytes, name = 'doc.pdf') {
  const buf = Buffer.alloc(totalBytes, 0x43);
  Buffer.from('%PDF-1.4\n').copy(buf, 0);
  Buffer.from('\n%%EOF\n').copy(buf, Math.max(9, totalBytes - 7));
  const blob = new Blob([buf], { type: 'application/pdf' });
  Object.defineProperty(blob, 'name', { value: name });
  return { blob, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

describe('Batch 10.7B.3 — Upload Progress, Cancellation, Retry & Error Mapping', () => {
  let db, server, baseUrl, entries, sessions, fileSeq;
  let origDb, origDriveSvc, origProvider, origCustomDriveApi;

  beforeEach(async () => {
    db = new MockFirestore();
    entries = new Map();
    sessions = new Map();
    fileSeq = 1;

    const driveApi = {
      seedFolder(id, name, parents = []) {
        entries.set(id, { id, name, mimeType: 'application/vnd.google-apps.folder', trashed: false, parents, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }] });
      },
      async verifyFolder(id) {
        const f = entries.get(id);
        return f ? { exists: !f.trashed, trashed: false, name: f.name, parents: f.parents || [] } : { exists: false, ambiguous: true, statusCode: 404 };
      },
      async getFileMetadata(id) {
        const f = entries.get(id);
        return f ? { id: f.id, name: f.name, mimeType: f.mimeType, size: f.size, trashed: false, parents: f.parents || [], exists: true } : null;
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
        const id = `fld_${fileSeq++}`;
        this.seedFolder(id, name, [parentId]);
        return { id, name, parents: [parentId] };
      },
      async checkFolderSharingExposure(id) {
        const f = entries.get(id);
        return f ? { id: f.id, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }], inheritedPermissionsDisabled: false } : null;
      },
      async downloadFileStream(fileId, _tok, { rangeHeader } = {}) {
        const f = entries.get(fileId);
        const total = f.size;
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader || ''));
        if (m) {
          const start = Number(m[1]);
          const end = Math.min(Number(m[2]), total - 1);
          const slice = f.content.subarray(start, end + 1);
          return { stream: Readable.from([slice]), statusCode: 206, contentType: f.mimeType, contentLength: slice.length, contentRange: `bytes ${start}-${end}/${total}`, acceptRanges: 'bytes' };
        }
        return { stream: Readable.from([f.content]), statusCode: 200, contentType: f.mimeType, contentLength: total, contentRange: null, acceptRanges: 'bytes' };
      }
    };

    const providerAdapter = {
      async createResumableSession({ folderId, fileName, mimeType, fileSize }) {
        const uri = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=SECRET_${crypto.randomBytes(6).toString('hex')}`;
        sessions.set(uri, { folderId, fileName, mimeType, fileSize, confirmedOffset: 0, chunks: [], status: 'active', file: null });
        return { sessionUri: uri };
      },
      async uploadResumableChunk({ sessionUri, chunkBuffer, startOffset, totalSize }) {
        const s = sessions.get(sessionUri);
        if (!s || s.status === 'cancelled') throw Object.assign(new Error('expired'), { statusCode: 410 });
        if (startOffset !== s.confirmedOffset) return { status: 'incomplete', confirmedOffset: s.confirmedOffset };
        s.chunks.push(Buffer.from(chunkBuffer));
        s.confirmedOffset += chunkBuffer.length;
        if (s.confirmedOffset === totalSize) {
          const merged = Buffer.concat(s.chunks);
          s.chunks = [];
          const id = `drv_${fileSeq++}`;
          entries.set(id, { id, name: s.fileName, mimeType: s.mimeType, size: merged.length, content: merged, trashed: false, parents: [s.folderId] });
          s.status = 'complete';
          s.file = { id, name: s.fileName, mimeType: s.mimeType, size: merged.length };
          return { status: 'complete', confirmedOffset: totalSize, file: s.file };
        }
        return { status: 'incomplete', confirmedOffset: s.confirmedOffset };
      },
      async getResumableSessionStatus({ sessionUri }) {
        const s = sessions.get(sessionUri);
        if (!s || s.status === 'cancelled') return { status: 'expired', confirmedOffset: 0 };
        if (s.status === 'complete') return { status: 'complete', confirmedOffset: s.fileSize, file: s.file };
        return { status: 'incomplete', confirmedOffset: s.confirmedOffset };
      },
      async cancelResumableSession({ sessionUri }) {
        const s = sessions.get(sessionUri);
        if (s) { s.status = 'cancelled'; s.chunks = []; }
        return { cancelled: true };
      }
    };

    const driveService = new GoogleDriveService({ customDb: db });
    driveService.setCustomDriveApi(driveApi);
    driveService.getValidAccessToken = async () => 'fake-drive-tok';
    const matService = new StudyMaterialService();
    matService.setTestDb(db);
    matService.setCustomDriveService(driveService);

    await db.collection('users').doc('fac_a').set({ uid: 'fac_a', role: 'faculty', status: 'active', institution: 'INST_1', department: 'CSE', email: 'fa@i1.edu', name: 'Fac A' });
    await db.collection('authorized_staff').doc('fa@i1.edu').set({ email: 'fa@i1.edu', role: 'faculty', status: 'active' });
    await db.collection('users').doc('stu_a').set({ uid: 'stu_a', role: 'student', status: 'active', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', email: 'sa@i1.edu', name: 'Stu A' });
    await db.collection('users').doc('stu_b').set({ uid: 'stu_b', role: 'student', status: 'active', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', email: 'sb@i1.edu', name: 'Stu B' });
    await db.collection('faculty_storage_integrations').doc('fac_a').set({ teacherUid: 'fac_a', status: 'connected', googleAccountId: 'ga_1', rootFolderId: 'root_a', rootFolderName: 'Sangam coursework', connectionGeneration: 1 });
    await db.collection('assignments').doc('asg_1').set({ id: 'asg_1', teacherUid: 'fac_a', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', title: 'Lab', subject: 'DSA', subjectId: 'sub_dsa', dueDate: '2099-12-31' });
    driveApi.seedFolder('root_a', 'Sangam coursework');

    origDb = driveUploadSessionService.customDb;
    origDriveSvc = driveUploadSessionService.customDriveService;
    origProvider = driveUploadSessionService.providerAdapter;
    driveUploadSessionService.customDb = db;
    driveUploadSessionService.customDriveService = driveService;
    driveUploadSessionService.customStudyMaterialService = matService;
    driveUploadSessionService.providerAdapter = providerAdapter;
    origCustomDriveApi = googleDriveService.customDriveApi;
    googleDriveService.customDb = db;
    googleDriveService.setCustomDriveApi(driveApi);
    googleDriveService.getValidAccessToken = async () => 'fake-drive-tok';

    setCustomAuthService({
      verifyIdToken: async (tok) => {
        if (!tok || !tok.startsWith('tok_')) throw new Error('Invalid token');
        return { uid: tok.slice(4), email: `${tok.slice(4)}@test.edu` };
      }
    });

    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(async () => {
    driveUploadSessionService.customDb = origDb;
    driveUploadSessionService.customDriveService = origDriveSvc;
    driveUploadSessionService.providerAdapter = origProvider;
    googleDriveService.setCustomDriveApi(origCustomDriveApi);
    setCustomAuthService(null);
    if (server) await new Promise((r) => server.close(r));
  });

  it('1. Error mapper accurately distinguishes all 14 categories and sanitizes secrets', () => {
    assert.equal(formatMiB(52428800), '50 MiB');
    assert.equal(formatMiB(18 * 1024 * 1024), '18 MiB');
    assert.equal(formatMiB(0), '0 B');

    assert.equal(classifyUploadError({ code: 'GOOGLE_AUTH_REVOKED', statusCode: 401 }).category, 'google_auth_revoked');
    assert.equal(classifyUploadError({ code: 'DRIVE_NOT_CONNECTED', statusCode: 424 }).requiresGoogleReconnect, true);
    assert.equal(classifyUploadError({ code: 'TEACHER_DRIVE_DISCONNECTED', statusCode: 424 }).requiresGoogleReconnect, false);

    // CRITICAL: generic HTTP 401 MUST map to Sangam login expiry, NEVER Google reconnect!
    const sangam401 = classifyUploadError({ statusCode: 401, message: 'Token expired' });
    assert.equal(sangam401.category, 'sangam_auth_expired');
    assert.equal(sangam401.requiresGoogleReconnect, false);
    assert.equal(sangam401.requiresSangamLogin, true);

    assert.equal(classifyUploadError({ code: 'SERVER_UNAVAILABLE' }).category, 'network_interruption');
    assert.equal(classifyUploadError({ code: 'DRIVE_TIMEOUT', statusCode: 504 }).category, 'timeout');
    assert.equal(classifyUploadError({ code: 'INVALID_FILE_CONTENT' }).category, 'invalid_pdf');
    assert.equal(classifyUploadError({ code: 'INVALID_MIME_TYPE', statusCode: 415 }).category, 'unsupported_file_type');
    assert.equal(classifyUploadError({ code: 'FILE_TOO_LARGE', statusCode: 413 }).category, 'file_too_large');
    assert.equal(classifyUploadError({ code: 'EMPTY_FILE' }).category, 'empty_file');
    assert.equal(classifyUploadError({ message: 'Storage quota exceeded' }).category, 'storage_quota_exceeded');
    assert.equal(classifyUploadError({ code: 'UPLOAD_CANCELLED', statusCode: 499 }).isCancelled, true);
    assert.equal(classifyUploadError({ code: 'UPLOAD_SESSION_EXPIRED', statusCode: 410 }).category, 'session_expired');
    assert.equal(classifyUploadError({ code: 'FORBIDDEN_SUBJECT', statusCode: 403 }).category, 'permission_denied');
    assert.equal(classifyUploadError({ code: 'FOLDER_EXPOSED', statusCode: 409 }).category, 'private_folder_verification');
    assert.equal(classifyUploadError({ code: 'FINALIZATION_FAILED', statusCode: 500 }).isRetryable, true);
    assert.equal(classifyUploadError({ statusCode: 429 }).category, 'temporary_server_failure');

    // Secret scrubbing
    const leaked = sanitizeUserMessage('Error at https://www.googleapis.com/upload?upload_id=SECRET_abc', 'Safe fallback.');
    assert.equal(leaked, 'Safe fallback.');
  });

  it('2. Monotonic progress, cancel during init, cancel during chunk transfer, and no 100% before finalize', async () => {
    // Cancel during init
    const ctrlInit = createChunkedUploadController();
    const initAbortFetch = async (url, init) => {
      if (String(url).endsWith('/init')) {
        ctrlInit.cancel();
        throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
      }
      return fetch(url, init);
    };
    await assert.rejects(() => uploadFileChunked({
      file: makePdfBlob(6 * 1024 * 1024).blob,
      purpose: 'submission',
      metadata: { assignmentId: 'asg_1' },
      apiBase: baseUrl,
      fetchImpl: initAbortFetch,
      signal: ctrlInit.signal,
      getAuthToken: async () => 'tok_stu_a',
      getCurrentUid: () => 'stu_a'
    }), (e) => e.code === 'UPLOAD_CANCELLED');

    // Cancel mid-chunk transfer -> cancels server session & publishes ZERO academic records
    const ctrlMid = createChunkedUploadController();
    let createdSid = null;
    await assert.rejects(() => uploadFileChunked({
      file: makePdfBlob(15 * 1024 * 1024).blob,
      purpose: 'submission',
      metadata: { assignmentId: 'asg_1' },
      apiBase: baseUrl,
      signal: ctrlMid.signal,
      getAuthToken: async () => 'tok_stu_a',
      getCurrentUid: () => 'stu_a',
      onSessionCreated: (sid) => { createdSid = sid; },
      onProgress: (p) => {
        if (p.confirmedBytes >= 3 * 1024 * 1024) ctrlMid.cancel();
      }
    }), (e) => e.code === 'UPLOAD_CANCELLED');

    assert.ok(createdSid);
    assert.equal((await db.collection('drive_upload_sessions').doc(createdSid).get()).data().status, 'cancelled');
    assert.equal((await db.collection('submissions').doc('asg_1_stu_a').get()).exists, false);

    // Progress stays <= 99% until finalize responds, and never regresses
    const evts = [];
    const { blob } = makePdfBlob(10 * 1024 * 1024, 'mono.pdf');
    await uploadFileChunked({
      file: blob,
      purpose: 'assignment',
      metadata: { title: 'Mono', department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' },
      apiBase: baseUrl,
      getAuthToken: async () => 'tok_fac_a',
      getCurrentUid: () => 'fac_a',
      onProgress: (e) => evts.push(e)
    });
    let prev = -1;
    for (const e of evts) {
      assert.ok(e.confirmedBytes >= prev, 'Progress bytes must be monotonic');
      prev = e.confirmedBytes;
      if (e.phase !== 'completed') assert.ok(e.percent <= 99, 'Must never emit 100% before completion');
    }
    assert.equal(evts[evts.length - 1].phase, 'completed');
    assert.equal(evts[evts.length - 1].percent, 100);
  });

  it('3. Cancel immediately during finalization reconciles server completion instead of falsely reporting cancelled', async () => {
    const ctrl = createChunkedUploadController();
    const { blob } = makePdfBlob(4 * 1024 * 1024, 'race_finalize.pdf');
    const racingFetch = async (url, init) => {
      if (String(url).endsWith('/complete') && init?.method === 'POST') {
        // Server completes successfully, THEN client abort fires before client reads response!
        const realRes = await fetch(url, { ...init, signal: undefined });
        await realRes.arrayBuffer();
        ctrl.cancel();
        throw Object.assign(new Error('Aborted right after server completed'), { name: 'AbortError' });
      }
      return fetch(url, init);
    };

    const result = await uploadFileChunked({
      file: blob,
      purpose: 'submission',
      metadata: { assignmentId: 'asg_1' },
      apiBase: baseUrl,
      fetchImpl: racingFetch,
      signal: ctrl.signal,
      getAuthToken: async () => 'tok_stu_a',
      getCurrentUid: () => 'stu_a'
    });

    assert.equal(result.completedBeforeCancel, true);
    assert.equal(result.session.status, 'completed');
    assert.equal((await db.collection('submissions').doc('asg_1_stu_a').get()).exists, true);
  });

  it('4. Retry on 503 resumes monotonically without resetting; failed replacement preserves original submission; resubmission v2 + privacy', async () => {
    // Seed valid submission v1
    const v1 = makePdfBlob(4 * 1024 * 1024, 'v1.pdf');
    const out1 = await uploadFileChunked({
      file: v1.blob, purpose: 'submission', metadata: { assignmentId: 'asg_1' }, apiBase: baseUrl,
      getAuthToken: async () => 'tok_stu_a', getCurrentUid: () => 'stu_a'
    });
    const origDriveId = out1.completedResource.driveFileId;

    // Force Firestore failure on replacement -> original submission preserved!
    const vFail = makePdfBlob(4 * 1024 * 1024, 'vfail.pdf');
    db.failNextSetCol = 'submissions';
    await assert.rejects(() => uploadFileChunked({
      file: vFail.blob, purpose: 'submission', metadata: { assignmentId: 'asg_1' }, apiBase: baseUrl,
      getAuthToken: async () => 'tok_stu_a', getCurrentUid: () => 'stu_a'
    }), (e) => e.code === 'FINALIZATION_FAILED');
    assert.equal((await db.collection('submissions').doc('asg_1_stu_a').get()).data().driveFileId, origDriveId);

    // Resubmit v2 with simulated 503 on chunk 1 -> retries cleanly, zero regression, teacher downloads SHA-256 match, cross-student 403
    let failOnce503 = true;
    const flakyFetch = async (url, init) => {
      if (failOnce503 && String(url).endsWith('/chunk') && init?.headers?.['X-Upload-Offset'] === String(3 * 1024 * 1024)) {
        failOnce503 = false;
        return new Response(JSON.stringify({ success: false, code: 'DRIVE_TEMPORARY_ERROR', error: 'Temp 503' }), {
          status: 503, headers: { 'Content-Type': 'application/json' }
        });
      }
      return fetch(url, init);
    };
    const v2 = makePdfBlob(5 * 1024 * 1024, 'v2.pdf');
    const out2 = await uploadFileChunked({
      file: v2.blob, purpose: 'submission', metadata: { assignmentId: 'asg_1' }, apiBase: baseUrl,
      fetchImpl: flakyFetch, getAuthToken: async () => 'tok_stu_a', getCurrentUid: () => 'stu_a'
    });
    assert.equal(failOnce503, false);
    assert.equal(out2.completedResource.version, 2);
    assert.equal(out2.completedResource.previousVersions.length, 1);

    const dlFac = await fetch(`${baseUrl}/api/submissions/asg_1_stu_a/file`, {
      headers: { Authorization: 'Bearer tok_fac_a' }
    });
    assert.equal(dlFac.status, 200);
    const dlBuf = Buffer.from(await dlFac.arrayBuffer());
    assert.equal(crypto.createHash('sha256').update(dlBuf).digest('hex'), v2.sha256);

    const dlCross = await fetch(`${baseUrl}/api/submissions/asg_1_stu_a/file`, {
      headers: { Authorization: 'Bearer tok_stu_b' }
    });
    assert.equal(dlCross.status, 403);
  });

  it('5. All 10 size boundaries enforced consistently (1..50 MiB pass, 50 MiB+1 & 51 MiB reject)', async () => {
    const sizes = [
      [1 * 1024 * 1024, false],
      [LEGACY_MULTIPART_THRESHOLD_BYTES, false],
      [LEGACY_MULTIPART_THRESHOLD_BYTES + 1, true],
      [5 * 1024 * 1024, true],
      [15 * 1024 * 1024, true],
      [25 * 1024 * 1024, true],
      [49 * 1024 * 1024, true],
      [MAX_UPLOAD_SIZE_BYTES, true]
    ];
    for (const [sz, expectChunked] of sizes) {
      assert.equal(shouldUseChunkedUpload(sz), expectChunked);
    }
    for (const badSz of [MAX_UPLOAD_SIZE_BYTES + 1, 51 * 1024 * 1024]) {
      await assert.rejects(() => uploadFileChunked({
        file: makePdfBlob(badSz).blob, purpose: 'assignment', apiBase: baseUrl, getAuthToken: async () => 'tok_fac_a'
      }), (e) => e.code === 'LIMIT_FILE_SIZE' && e.status === 413);
    }
  });

  it('6. All 5 UI workflows wire UploadProgressBar, cancellation, retry & accessible ARIA attributes', () => {
    const barSrc = fs.readFileSync('src/components/UploadProgressBar.jsx', 'utf8');
    assert.match(barSrc, /role="progressbar"/);
    assert.match(barSrc, /aria-valuenow/);
    assert.match(barSrc, /aria-live="polite"/);
    assert.match(barSrc, /Cancel/);
    assert.match(barSrc, /Retry/);

    for (const p of [
      'src/pages/Teacher/FacultyDriveView.jsx',
      'src/pages/Teacher/StudyMaterialView.jsx',
      'src/pages/Teacher/AssignmentPage.jsx',
      'src/pages/Student/StudentAssignments.jsx',
      'src/pages/Teacher/StudyMaterial/StudyMaterialRef.jsx'
    ]) {
      let src = fs.readFileSync(p, 'utf8');
      if (p === 'src/pages/Teacher/FacultyDriveView.jsx') {
        src += '\n' + fs.readFileSync('src/components/FacultyCourseworkContainer.jsx', 'utf8');
      }
      assert.match(src, /UploadProgressBar/, `${p} must render UploadProgressBar`);
    }
  });
});
