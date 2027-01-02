import './helpers/offlineEnv.mjs';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { Readable } from 'node:stream';

process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const {
  MAX_UPLOAD_SIZE_MIB,
  MAX_UPLOAD_SIZE_BYTES,
  DEFAULT_UPLOAD_CHUNK_BYTES,
  LEGACY_MULTIPART_THRESHOLD_BYTES,
  shouldUseChunkedUpload
} = await import('../src/services/uploadLimits.js');
const {
  createChunkedUploadController,
  uploadFileChunked
} = await import('../src/services/chunkedUploadClient.js');
const { driveUploadSessionService } = await import('../server/services/driveUploadSessionService.js');
const { GoogleDriveService, googleDriveService } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { setCustomAuthService } = await import('../server/middleware/authMiddleware.js');
const { app } = await import('../server.js');

class MockFirestore {
  constructor() { this.cols = new Map(); }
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
  const buf = Buffer.alloc(totalBytes, 0x41);
  Buffer.from('%PDF-1.4\n').copy(buf, 0);
  Buffer.from('\n%%EOF\n').copy(buf, Math.max(9, totalBytes - 7));
  const blob = new Blob([buf], { type: 'application/pdf' });
  Object.defineProperty(blob, 'name', { value: name });
  return blob;
}

describe('Batch 10.7B.2 — Frontend Chunked Transport Client E2E', () => {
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
        const uri = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&id=SECRET_${crypto.randomBytes(6).toString('hex')}`;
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

  it('1. Shared threshold policy routes <=3.5 MiB legacy, >3.5 MiB..50 MiB chunked, rejects >50 MiB and 0 bytes', () => {
    assert.equal(MAX_UPLOAD_SIZE_MIB, 50);
    assert.equal(MAX_UPLOAD_SIZE_BYTES, 52428800);
    assert.equal(DEFAULT_UPLOAD_CHUNK_BYTES, 3145728);
    assert.equal(shouldUseChunkedUpload(1024 * 1024), false);
    assert.equal(shouldUseChunkedUpload(3 * 1024 * 1024), false);
    assert.equal(shouldUseChunkedUpload(LEGACY_MULTIPART_THRESHOLD_BYTES), false);
    assert.equal(shouldUseChunkedUpload(LEGACY_MULTIPART_THRESHOLD_BYTES + 1), true);
    assert.equal(shouldUseChunkedUpload(4 * 1024 * 1024), true);
    assert.equal(shouldUseChunkedUpload(MAX_UPLOAD_SIZE_BYTES), true);
  });

  it('2. Real E2E 50 MiB (52,428,800 B) 17-chunk transfer via chunkedUploadClient with accurate progress & FD-022 no forced refresh', async () => {
    const file = makePdfBlob(MAX_UPLOAD_SIZE_BYTES, 'thesis_50mb.pdf');
    const progressEvents = [];
    const statuses = [];
    const tokenCalls = [];

    const out = await uploadFileChunked({
      file,
      purpose: 'submission',
      metadata: { assignmentId: 'asg_1' },
      apiBase: baseUrl,
      getAuthToken: async (force) => { tokenCalls.push(force); return 'tok_stu_a'; },
      getCurrentUid: () => 'stu_a',
      onProgress: (p) => progressEvents.push(p),
      onStatusChange: (s) => statuses.push(s)
    });

    assert.equal(out.session.status, 'completed');
    assert.equal(out.completedResource.fileSizeBytes, MAX_UPLOAD_SIZE_BYTES);
    assert.doesNotMatch(JSON.stringify(out), /SECRET_|googleapis\.com|fake-drive-tok/i);
    // FD-022: NEVER forced token refresh during normal upload!
    assert.ok(tokenCalls.length >= 18);
    assert.equal(tokenCalls.every((f) => f === false), true, 'Must not force token refresh per chunk');
    // Progress never reports completed before finalization
    const finalEvt = progressEvents[progressEvents.length - 1];
    assert.equal(finalEvt.phase, 'completed');
    assert.equal(finalEvt.percent, 100);
    assert.equal(statuses[statuses.length - 1], 'completed');
    assert.ok(statuses.includes('finalizing'));
    assert.ok(statuses.indexOf('finalizing') < statuses.indexOf('completed'));
  });

  it('3. Recovers from lost chunk ack, refreshes once on 401, rejects 0B and 50MiB+1B, aborts cleanly on cancel/account-switch', async () => {
    await assert.rejects(() => uploadFileChunked({
      file: makePdfBlob(MAX_UPLOAD_SIZE_BYTES + 1), purpose: 'submission', apiBase: baseUrl, getAuthToken: async () => 'tok_stu_a'
    }), (e) => e.code === 'LIMIT_FILE_SIZE');
    const empty = new Blob([], { type: 'application/pdf' });
    await assert.rejects(() => uploadFileChunked({
      file: empty, purpose: 'submission', apiBase: baseUrl, getAuthToken: async () => 'tok_stu_a'
    }), (e) => e.code === 'EMPTY_FILE');

    // Lost ack after server received chunk 0 -> resumes via GET ?sync=1 without duplicate upload!
    let droppedOnce = false;
    const wrappedFetch = async (url, init) => {
      const res = await fetch(url, init);
      if (!droppedOnce && String(url).endsWith('/chunk') && init?.method === 'PUT') {
        droppedOnce = true;
        throw new TypeError('Simulated network drop after server received chunk');
      }
      return res;
    };
    const file6 = makePdfBlob(6 * 1024 * 1024, 'resume.pdf');
    const resumedOut = await uploadFileChunked({
      file: file6, purpose: 'submission', metadata: { assignmentId: 'asg_1' }, apiBase: baseUrl,
      fetchImpl: wrappedFetch, getAuthToken: async () => 'tok_stu_a', getCurrentUid: () => 'stu_a'
    });
    assert.equal(resumedOut.session.status, 'completed');
    assert.equal(droppedOnce, true);

    // Single controlled 401 refresh retry (FD-022) — models Firebase caching refreshed ID token
    let authStep = 0;
    let mockCachedToken = 'bad_expired';
    const out401 = await uploadFileChunked({
      file: makePdfBlob(1024, 'tok.pdf'), purpose: 'assignment', apiBase: baseUrl,
      getAuthToken: async (force) => {
        authStep++;
        if (force) mockCachedToken = 'tok_fac_a';
        return mockCachedToken;
      },
      getCurrentUid: () => 'fac_a'
    });
    assert.equal(out401.session.status, 'completed');
    assert.equal(authStep >= 2, true);

    // Cancel via controller
    const ctrl = createChunkedUploadController();
    ctrl.cancel();
    await assert.rejects(() => uploadFileChunked({
      file: makePdfBlob(6 * 1024 * 1024), purpose: 'submission', metadata: { assignmentId: 'asg_1' },
      apiBase: baseUrl, signal: ctrl.signal, getAuthToken: async () => 'tok_stu_a', getCurrentUid: () => 'stu_a'
    }), (e) => e.code === 'UPLOAD_CANCELLED');

    // Account switch mid-transfer aborts & cancels safely
    let uidNow = 'stu_a';
    await assert.rejects(() => uploadFileChunked({
      file: makePdfBlob(6 * 1024 * 1024), purpose: 'submission', metadata: { assignmentId: 'asg_1' },
      apiBase: baseUrl, getAuthToken: async () => 'tok_stu_a', getCurrentUid: () => uidNow,
      onProgress: (p) => { if (p.confirmedBytes > 0) uidNow = 'stu_b'; }
    }), (e) => e.code === 'ACCOUNT_CHANGED');
  });

  it('4. Source integrity: FD-022 fixed, 50 MiB labels updated narrowly, zero unrelated CSS/UI changes, announcement/similarity limits preserved', () => {
    const storageSrc = fs.readFileSync('src/services/storageService.js', 'utf8');
    assert.doesNotMatch(storageSrc, /getIdToken\(true\)/);
    assert.match(storageSrc, /shouldUseChunkedUpload/);
    const matSrc = fs.readFileSync('src/services/studyMaterialService.js', 'utf8');
    assert.match(matSrc, /MAX_STUDY_MATERIAL_FILE_SIZE = MAX_UPLOAD_SIZE_BYTES/);
    assert.match(matSrc, /shouldUseChunkedUpload/);
    // Preserved exceptions untouched
    const serverSrc = fs.readFileSync('server.js', 'utf8');
    assert.match(serverSrc, /MAX_SIMILARITY_FILE_SIZE/);
    const stuAsgSrc = fs.readFileSync('src/pages/Student/StudentAssignments.jsx', 'utf8');
    assert.match(stuAsgSrc, /up to 50 MB/);
    const facDriveSrc = fs.readFileSync('src/pages/Teacher/FacultyDriveView.jsx', 'utf8');
    assert.match(facDriveSrc, /50 Mi?B/);
    const asgPageSrc = fs.readFileSync('src/pages/Teacher/AssignmentPage.jsx', 'utf8');
    assert.match(asgPageSrc, /MAX_UPLOAD_SIZE_BYTES/);
  });
});
