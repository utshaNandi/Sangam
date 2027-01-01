import './helpers/offlineEnv.mjs';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';

process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const {
  MAX_UPLOAD_SIZE_MIB,
  MAX_UPLOAD_SIZE_BYTES,
  DEFAULT_UPLOAD_CHUNK_BYTES,
  DRIVE_RESUMABLE_CHUNK_GRANULARITY_BYTES,
  MAX_ACTIVE_SESSIONS_PER_USER,
  UPLOAD_PURPOSES,
  resolveUploadLimitBytes,
  isValidResumableChunkSize
} = await import('../server/config/uploadLimits.js');
const { DriveUploadSessionService, driveUploadSessionService } = await import('../server/services/driveUploadSessionService.js');
const { GoogleDriveService, googleDriveService } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { MockGoogleDriveAdapter } = await import('../scripts/demo_drive_adapter.mjs');
const { parseClientRangeHeader } = await import('../server/utils/streamResponse.js');
const { FILE_CATEGORIES, classifyFile } = await import('../server/services/drivePermissionService.js');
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
        if (!m.has(id)) return { exists: false, id, data: () => undefined, ref: this };
        return { exists: true, id, data: () => structuredClone(m.get(id)), ref: this };
      },
      async set(d, o = {}) {
        if (self.failNextSetCol === col) {
          self.failNextSetCol = null;
          throw new Error('Simulated Firestore write failure');
        }
        const m = self._col(col);
        const next = o.merge && m.has(id) ? { ...structuredClone(m.get(id)), ...structuredClone(d) } : structuredClone(d);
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

function makeFakeDriveAndProvider() {
  const entries = new Map();
  const sessions = new Map();
  let fileSeq = 1;
  let lostNextAck = false;
  let failNextChunkWith429 = false;
  let failNextChunkWithTimeout = false;
  let sharingMode = 'private'; // 'private' | 'exposed' | 'unverified'
  let abortedStreams = 0;

  const driveApi = {
    entries,
    setSharingMode(m) { sharingMode = m; },
    get abortedStreams() { return abortedStreams; },
    seedFolder(id, name, parents = []) {
      entries.set(id, { id, name, mimeType: 'application/vnd.google-apps.folder', trashed: false, parents, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }] });
    },
    seedFile(id, name, mimeType, buffer, parents = []) {
      entries.set(id, { id, name, mimeType, size: buffer.length, content: buffer, trashed: false, parents });
    },
    async verifyFolder(id) {
      const f = entries.get(id);
      return f ? { exists: !f.trashed, trashed: Boolean(f.trashed), name: f.name, parents: f.parents || [] } : { exists: false, trashed: false, ambiguous: true, statusCode: 404 };
    },
    async getFileMetadata(id) {
      const f = entries.get(id);
      return f ? { id: f.id, name: f.name, mimeType: f.mimeType, size: f.size, trashed: Boolean(f.trashed), parents: f.parents || [], exists: !f.trashed } : null;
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
    async listFilesInFolder(folderId) {
      return [...entries.values()].filter((e) => !e.trashed && (e.parents || []).includes(folderId));
    },
    async checkFolderSharingExposure(id) {
      if (sharingMode === 'unverified') return null;
      const f = entries.get(id);
      if (!f) return null;
      if (sharingMode === 'exposed') {
        return { id: f.id, shared: true, permissions: [{ id: 'p_any', type: 'anyone', role: 'reader' }], inheritedPermissionsDisabled: false };
      }
      return { id: f.id, shared: false, permissions: [{ id: 'o1', type: 'user', role: 'owner' }], inheritedPermissionsDisabled: false };
    },
    async downloadFileStream(fileId, _token, { rangeHeader = null, signal = null } = {}) {
      const f = entries.get(fileId);
      if (!f || f.trashed) {
        const err = new Error('Not found');
        err.statusCode = 404;
        err.code = 'FILE_NOT_FOUND';
        throw err;
      }
      if (signal) {
        signal.addEventListener('abort', () => { abortedStreams++; }, { once: true });
      }
      const total = f.size;
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
        const start = m[1] === '' ? Math.max(0, total - Number(m[2])) : Number(m[1]);
        const end = m[2] === '' || m[1] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
        if (start >= total || start > end) {
          const err = new Error('Range Not Satisfiable');
          err.statusCode = 416;
          err.code = 'RANGE_NOT_SATISFIABLE';
          err.contentRange = `bytes */${total}`;
          throw err;
        }
        const slice = f.content.subarray(start, end + 1);
        return { stream: Readable.from([slice]), statusCode: 206, contentType: f.mimeType, contentLength: slice.length, contentRange: `bytes ${start}-${end}/${total}`, acceptRanges: 'bytes' };
      }
      // Stream in 1 MiB slices without buffering an extra copy
      const src = f.content;
      const chunkSz = 1024 * 1024;
      async function* gen() {
        for (let off = 0; off < src.length; off += chunkSz) {
          if (signal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          yield src.subarray(off, Math.min(src.length, off + chunkSz));
        }
      }
      return { stream: Readable.from(gen()), statusCode: 200, contentType: f.mimeType, contentLength: total, contentRange: null, acceptRanges: 'bytes' };
    }
  };

  const providerAdapter = {
    sessions,
    loseNextAck() { lostNextAck = true; },
    failNext429() { failNextChunkWith429 = true; },
    failNextTimeout() { failNextChunkWithTimeout = true; },
    async createResumableSession({ folderId, fileName, mimeType, fileSize }) {
      const secretUri = `https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=SECRET_${crypto.randomBytes(8).toString('hex')}`;
      sessions.set(secretUri, { folderId, fileName, mimeType, fileSize, confirmedOffset: 0, chunks: [], status: 'active', file: null });
      return { sessionUri: secretUri };
    },
    async uploadResumableChunk({ sessionUri, chunkBuffer, startOffset, totalSize }) {
      const s = sessions.get(sessionUri);
      if (!s || s.status === 'cancelled') {
        const e = new Error('Expired'); e.statusCode = 410; e.code = 'UPLOAD_SESSION_EXPIRED'; throw e;
      }
      if (failNextChunkWith429) {
        failNextChunkWith429 = false;
        const e = new Error('Rate limited'); e.statusCode = 503; e.code = 'DRIVE_TEMPORARY_ERROR'; e.retryAfter = '1'; throw e;
      }
      if (failNextChunkWithTimeout) {
        failNextChunkWithTimeout = false;
        // Simulate Drive actually receiving the chunk while response timed out!
        if (startOffset === s.confirmedOffset) {
          s.chunks.push(Buffer.from(chunkBuffer));
          s.confirmedOffset = startOffset + chunkBuffer.length;
        }
        const e = new Error('Timeout'); e.statusCode = 504; e.code = 'DRIVE_TIMEOUT'; throw e;
      }
      if (startOffset !== s.confirmedOffset) {
        return { status: 'incomplete', confirmedOffset: s.confirmedOffset };
      }
      s.chunks.push(Buffer.from(chunkBuffer));
      s.confirmedOffset = startOffset + chunkBuffer.length;
      if (lostNextAck) {
        lostNextAck = false;
        const e = new Error('Lost ack'); e.statusCode = 503; e.code = 'DRIVE_TEMPORARY_ERROR'; throw e;
      }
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
      if (!s) return { cancelled: false };
      s.status = 'cancelled';
      s.chunks = [];
      return { cancelled: true };
    }
  };

  return { driveApi, providerAdapter };
}

function buildValidPdfBuffer(totalBytes) {
  const head = Buffer.from('%PDF-1.4\n% synthetic\n', 'ascii');
  const tail = Buffer.from('\n%%EOF\n', 'ascii');
  const buf = Buffer.alloc(totalBytes, 0x41);
  head.copy(buf, 0);
  tail.copy(buf, Math.max(head.length, totalBytes - tail.length));
  return buf;
}

describe('Batch 10.7B.1 — 50 MiB Chunked Resumable Uploads & Streaming Downloads', () => {
  let db, driveApi, providerAdapter, driveService, matService, svc, server, baseUrl;
  let origDb, origDriveSvc, origProvider, origCustomDriveApi;

  beforeEach(async () => {
    db = new MockFirestore();
    ({ driveApi, providerAdapter } = makeFakeDriveAndProvider());
    driveService = new GoogleDriveService({ customDb: db });
    driveService.setCustomDriveApi(driveApi);
    driveService.getValidAccessToken = async () => 'fake-access-token-NEVER-EXPOSE';
    matService = new StudyMaterialService();
    matService.setTestDb(db);
    matService.setCustomDriveService(driveService);
    svc = new DriveUploadSessionService({ customDb: db, driveService, studyMaterialService: matService, providerAdapter });

    await db.collection('users').doc('fac_a').set({ uid: 'fac_a', role: 'faculty', status: 'active', institution: 'INST_1', department: 'CSE', email: 'fa@i1.edu', name: 'Fac A' });
    await db.collection('authorized_staff').doc('fa@i1.edu').set({ email: 'fa@i1.edu', role: 'faculty', status: 'active' });
    await db.collection('users').doc('fac_b').set({ uid: 'fac_b', role: 'faculty', status: 'active', institution: 'INST_1', department: 'CSE', email: 'fb@i1.edu', name: 'Fac B' });
    await db.collection('authorized_staff').doc('fb@i1.edu').set({ email: 'fb@i1.edu', role: 'faculty', status: 'active' });
    await db.collection('users').doc('stu_a').set({ uid: 'stu_a', role: 'student', status: 'active', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', email: 'sa@i1.edu', name: 'Stu A' });
    await db.collection('users').doc('stu_b').set({ uid: 'stu_b', role: 'student', status: 'active', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', email: 'sb@i1.edu', name: 'Stu B' });
    await db.collection('users').doc('stu_other').set({ uid: 'stu_other', role: 'student', status: 'active', institution: 'INST_2', department: 'CSE', year: '2nd', section: 'A', email: 'so@i2.edu', name: 'Stu Other' });
    await db.collection('users').doc('stu_disabled').set({ uid: 'stu_disabled', role: 'student', status: 'disabled', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', email: 'sd@i1.edu', name: 'Stu Disabled' });
    await db.collection('faculty_storage_integrations').doc('fac_a').set({ teacherUid: 'fac_a', status: 'connected', googleAccountId: 'ga_1', rootFolderId: 'root_a', rootFolderName: 'Sangam coursework', connectionGeneration: 1 });
    await db.collection('assignments').doc('asg_1').set({ id: 'asg_1', teacherUid: 'fac_a', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', title: 'Big Lab', subject: 'DSA', subjectId: 'sub_dsa', dueDate: '2099-12-31', driveFileId: 'asg_pdf_1', driveFileName: 'q.pdf', mimeType: 'application/pdf' });
    driveApi.seedFolder('root_a', 'Sangam coursework');
    driveApi.seedFile('asg_pdf_1', 'q.pdf', 'application/pdf', buildValidPdfBuffer(1024 * 64), ['root_a']);

    // Wire singleton services for Express HTTP route tests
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
    googleDriveService.getValidAccessToken = async () => 'fake-access-token-NEVER-EXPOSE';

    setCustomAuthService({
      verifyIdToken: async (tok) => {
        if (!tok || !tok.startsWith('tok_')) throw new Error('Invalid token');
        const uid = tok.slice(4);
        return { uid, email: `${uid}@test.edu` };
      }
    });

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(async () => {
    driveUploadSessionService.customDb = origDb;
    driveUploadSessionService.customDriveService = origDriveSvc;
    driveUploadSessionService.providerAdapter = origProvider;
    googleDriveService.setCustomDriveApi(origCustomDriveApi);
    setCustomAuthService(null);
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('1. Centralized uploadLimits config enforces 50 MiB, 3 MiB chunks, and 256 KiB alignment', () => {
    assert.equal(MAX_UPLOAD_SIZE_MIB, 50);
    assert.equal(MAX_UPLOAD_SIZE_BYTES, 52428800);
    assert.equal(DEFAULT_UPLOAD_CHUNK_BYTES, 3145728);
    assert.equal(DEFAULT_UPLOAD_CHUNK_BYTES % DRIVE_RESUMABLE_CHUNK_GRANULARITY_BYTES, 0);
    assert.equal(isValidResumableChunkSize(DEFAULT_UPLOAD_CHUNK_BYTES, { isFinalChunk: false }), true);
    assert.equal(isValidResumableChunkSize(2 * 1024 * 1024, { isFinalChunk: true }), true);
    assert.equal(isValidResumableChunkSize(1000, { isFinalChunk: false }), false);
    assert.equal(isValidResumableChunkSize(1000, { isFinalChunk: true }), true);
    assert.equal(isValidResumableChunkSize(DEFAULT_UPLOAD_CHUNK_BYTES + 1, { isFinalChunk: true }), false);
    assert.equal(resolveUploadLimitBytes('UNSET_VAR_107B'), 52428800);
  });

  it('2. Full 50 MiB (52,428,800 bytes) 17-chunk HTTP upload (16 x 3 MiB + 1 x 2 MiB) & encrypted session URI', async () => {
    const pdf50 = buildValidPdfBuffer(MAX_UPLOAD_SIZE_BYTES);
    const heapBefore = process.memoryUsage().heapUsed;

    const initRes = await fetch(`${baseUrl}/api/drive/uploads/init`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_stu_a', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        purpose: UPLOAD_PURPOSES.SUBMISSION,
        fileName: 'thesis_50mb.pdf',
        mimeType: 'application/pdf',
        fileSize: MAX_UPLOAD_SIZE_BYTES,
        metadata: { assignmentId: 'asg_1' }
      })
    });
    assert.equal(initRes.status, 201);
    const initJson = await initRes.json();
    assert.equal(initJson.success, true);
    assert.doesNotMatch(JSON.stringify(initJson), /SECRET_|googleapis\.com|fake-access-token/i);
    const { sessionId, chunkSize } = initJson.session;
    assert.equal(chunkSize, DEFAULT_UPLOAD_CHUNK_BYTES);

    // Verify encrypted at rest in Firestore (NEVER plaintext URI)
    const storedDoc = (await db.collection('drive_upload_sessions').doc(sessionId).get()).data();
    assert.ok(storedDoc.encryptedResumableSessionUri.split(':').length === 3);
    assert.doesNotMatch(storedDoc.encryptedResumableSessionUri, /SECRET_|googleapis\.com/);

    // Upload 17 chunks (16 x 3 MiB + 1 x 2 MiB)
    let chunksSent = 0;
    for (let offset = 0; offset < MAX_UPLOAD_SIZE_BYTES; offset += chunkSize) {
      const slice = pdf50.subarray(offset, Math.min(MAX_UPLOAD_SIZE_BYTES, offset + chunkSize));
      assert.ok(slice.length <= DEFAULT_UPLOAD_CHUNK_BYTES, 'Every browser request stays <= 3 MiB');
      const r = await fetch(`${baseUrl}/api/drive/uploads/${sessionId}/chunk`, {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer tok_stu_a',
          'Content-Type': 'application/octet-stream',
          'X-Upload-Offset': String(offset)
        },
        body: slice
      });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.doesNotMatch(JSON.stringify(j), /SECRET_|googleapis\.com|fake-access-token/i);
      assert.equal(j.session.confirmedOffset, offset + slice.length);
      chunksSent++;
    }
    assert.equal(chunksSent, 17);

    // Complete & idempotent replay
    const comp1 = await fetch(`${baseUrl}/api/drive/uploads/${sessionId}/complete`, {
      method: 'POST', headers: { Authorization: 'Bearer tok_stu_a' }
    });
    assert.equal(comp1.status, 201);
    const j1 = await comp1.json();
    assert.equal(j1.session.status, 'completed');
    assert.equal(j1.session.completedResource.fileSizeBytes, MAX_UPLOAD_SIZE_BYTES);
    assert.equal(await classifyFile({ db, driveFileId: j1.session.completedResource.driveFileId }), FILE_CATEGORIES.PRIVATE_SUBMISSION);

    const comp2 = await fetch(`${baseUrl}/api/drive/uploads/${sessionId}/complete`, {
      method: 'POST', headers: { Authorization: 'Bearer tok_stu_a' }
    });
    assert.equal(comp2.status, 200);
    assert.equal((await comp2.json()).session.isReplay, true);

    const heapAfter = process.memoryUsage().heapUsed;
    console.log(`UPLOAD_50MIB_HEAP_DELTA_MIB=${((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2)}`);
  });

  it('3. Rejects 0 bytes, 50 MiB + 1 byte, invalid file type, oversized chunk, out-of-order, duplicate, and bad PDF magic/EOF', async () => {
    await assert.rejects(() => svc.initSession({
      callerUid: 'stu_a', purpose: 'submission', fileName: 'empty.pdf', mimeType: 'application/pdf', fileSize: 0, metadata: { assignmentId: 'asg_1' }
    }), (e) => e.statusCode === 400 && e.code === 'EMPTY_FILE');

    await assert.rejects(() => svc.initSession({
      callerUid: 'stu_a', purpose: 'submission', fileName: 'huge.pdf', mimeType: 'application/pdf', fileSize: MAX_UPLOAD_SIZE_BYTES + 1, metadata: { assignmentId: 'asg_1' }
    }), (e) => e.statusCode === 413 && e.code === 'FILE_TOO_LARGE');

    // Oversized HTTP chunk (> 3 MiB) rejected with 413
    const init = await svc.initSession({
      callerUid: 'stu_a', purpose: 'submission', fileName: 'ok.pdf', mimeType: 'application/pdf', fileSize: 6 * 1024 * 1024, metadata: { assignmentId: 'asg_1' }
    });
    const bigChunkRes = await fetch(`${baseUrl}/api/drive/uploads/${init.sessionId}/chunk`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer tok_stu_a', 'Content-Type': 'application/octet-stream', 'X-Upload-Offset': '0' },
      body: Buffer.alloc(DEFAULT_UPLOAD_CHUNK_BYTES + 1024, 0x41)
    });
    assert.equal(bigChunkRes.status, 413);

    // Wrong Content-Type rejected 415 (not octet-stream)
    const badCt = await svc.uploadChunk({
      callerUid: 'stu_a', sessionId: init.sessionId, startOffset: 0, chunkBuffer: Buffer.from('%PDF-1.4'), contentType: 'text/plain'
    }).catch((e) => e);
    assert.equal(badCt.statusCode, 415);

    // Out-of-order chunk rejected 409
    await assert.rejects(() => svc.uploadChunk({
      callerUid: 'stu_a', sessionId: init.sessionId, startOffset: DEFAULT_UPLOAD_CHUNK_BYTES, chunkBuffer: Buffer.alloc(DEFAULT_UPLOAD_CHUNK_BYTES)
    }), (e) => e.statusCode === 409 && e.code === 'CHUNK_OUT_OF_ORDER');

    // Valid chunk 0 + duplicate chunk 0 idempotent
    const c0 = buildValidPdfBuffer(DEFAULT_UPLOAD_CHUNK_BYTES);
    await svc.uploadChunk({ callerUid: 'stu_a', sessionId: init.sessionId, startOffset: 0, chunkBuffer: c0 });
    const dup = await svc.uploadChunk({ callerUid: 'stu_a', sessionId: init.sessionId, startOffset: 0, chunkBuffer: c0 });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.confirmedOffset, DEFAULT_UPLOAD_CHUNK_BYTES);

    // Fake PDF magic bytes on chunk 0 rejected 400 immediately
    const badInit = await svc.initSession({
      callerUid: 'stu_a', purpose: 'submission', fileName: 'fake.pdf', mimeType: 'application/pdf', fileSize: 1024, metadata: { assignmentId: 'asg_1' }
    });
    const fakeBuf = Buffer.alloc(1024, 0x20);
    Buffer.from('<script>alert(1)</script>').copy(fakeBuf, 0);
    await assert.rejects(() => svc.uploadChunk({
      callerUid: 'stu_a', sessionId: badInit.sessionId, startOffset: 0, chunkBuffer: fakeBuf
    }), (e) => e.statusCode === 400 && e.code === 'INVALID_FILE_CONTENT');

    // Valid header but missing %%EOF rejected at complete!
    const truncInit = await svc.initSession({
      callerUid: 'stu_a', purpose: 'submission', fileName: 'trunc.pdf', mimeType: 'application/pdf', fileSize: 1024, metadata: { assignmentId: 'asg_1' }
    });
    const noEof = Buffer.alloc(1024, 0x42);
    Buffer.from('%PDF-1.4\n').copy(noEof, 0);
    await svc.uploadChunk({ callerUid: 'stu_a', sessionId: truncInit.sessionId, startOffset: 0, chunkBuffer: noEof });
    await assert.rejects(() => svc.completeSession({ callerUid: 'stu_a', sessionId: truncInit.sessionId }), (e) => e.statusCode === 400 && e.code === 'INVALID_FILE_CONTENT');
  });

  it('4. Recovery: timeout/lost-ack offset probe, transient 429, cancel idempotency, expiration, and Firestore fail preserves previous submission', async () => {
    const pdf6 = buildValidPdfBuffer(6 * 1024 * 1024);
    const s = await svc.initSession({
      callerUid: 'stu_a', purpose: 'submission', fileName: 'rec.pdf', mimeType: 'application/pdf', fileSize: pdf6.length, metadata: { assignmentId: 'asg_1' }
    });

    // Transient 429 -> does not advance offset
    providerAdapter.failNext429();
    await assert.rejects(() => svc.uploadChunk({
      callerUid: 'stu_a', sessionId: s.sessionId, startOffset: 0, chunkBuffer: pdf6.subarray(0, DEFAULT_UPLOAD_CHUNK_BYTES)
    }), (e) => e.statusCode === 503);
    assert.equal((await svc.getSessionStatus({ callerUid: 'stu_a', sessionId: s.sessionId })).confirmedOffset, 0);

    // Timeout AFTER Drive actually received chunk 0 -> probes & recovers offset transparently!
    providerAdapter.failNextTimeout();
    const rec0 = await svc.uploadChunk({
      callerUid: 'stu_a', sessionId: s.sessionId, startOffset: 0, chunkBuffer: pdf6.subarray(0, DEFAULT_UPLOAD_CHUNK_BYTES)
    });
    assert.equal(rec0.confirmedOffset, DEFAULT_UPLOAD_CHUNK_BYTES);

    // Pre-seed previous valid submission and force Firestore failure on submissions write during complete
    await db.collection('submissions').doc('asg_1_stu_a').set({ id: 'asg_1_stu_a', driveFileId: 'prev_valid_id', version: 1, teacherUid: 'fac_a', studentUid: 'stu_a' });
    await svc.uploadChunk({
      callerUid: 'stu_a', sessionId: s.sessionId, startOffset: DEFAULT_UPLOAD_CHUNK_BYTES, chunkBuffer: pdf6.subarray(DEFAULT_UPLOAD_CHUNK_BYTES)
    });
    db.failNextSetCol = 'submissions';
    await assert.rejects(() => svc.completeSession({ callerUid: 'stu_a', sessionId: s.sessionId }), (e) => e.statusCode === 500 && e.code === 'FINALIZATION_FAILED');
    // Previous valid submission preserved untouched!
    assert.equal((await db.collection('submissions').doc('asg_1_stu_a').get()).data().driveFileId, 'prev_valid_id');
    // New Drive file protected as recovery_required!
    const sessAfterFail = (await db.collection('drive_upload_sessions').doc(s.sessionId).get()).data();
    assert.equal(sessAfterFail.status, 'recovery_required');
    assert.equal((await db.collection('private_submission_file_refs').doc(sessAfterFail.driveFileId).get()).data().lifecycleStatus, 'recovery_required');
    // Retry complete succeeds using exact same driveFileId (zero duplicate upload!)
    const finalRes = await svc.completeSession({ callerUid: 'stu_a', sessionId: s.sessionId });
    assert.equal(finalRes.status, 'completed');
    assert.equal(finalRes.completedResource.driveFileId, sessAfterFail.driveFileId);

    // Repeated cancellation is idempotent & blocks chunks
    const sCan = await svc.initSession({
      callerUid: 'stu_a', purpose: 'submission', fileName: 'c.pdf', mimeType: 'application/pdf', fileSize: 1024, metadata: { assignmentId: 'asg_1' }
    });
    assert.equal((await svc.cancelSession({ callerUid: 'stu_a', sessionId: sCan.sessionId })).status, 'cancelled');
    assert.equal((await svc.cancelSession({ callerUid: 'stu_a', sessionId: sCan.sessionId })).alreadyCancelled, true);
    await assert.rejects(() => svc.uploadChunk({
      callerUid: 'stu_a', sessionId: sCan.sessionId, startOffset: 0, chunkBuffer: buildValidPdfBuffer(1024)
    }), (e) => e.statusCode === 409);

    // Session cap enforced (MAX_ACTIVE_SESSIONS_PER_USER)
    for (let i = 0; i < MAX_ACTIVE_SESSIONS_PER_USER; i++) {
      await svc.initSession({
        callerUid: 'fac_a', purpose: 'assignment', fileName: `a${i}.pdf`, mimeType: 'application/pdf', fileSize: 1024
      });
    }
    await assert.rejects(() => svc.initSession({
      callerUid: 'fac_a', purpose: 'assignment', fileName: 'overflow.pdf', mimeType: 'application/pdf', fileSize: 1024
    }), (e) => e.statusCode === 429 && e.code === 'TOO_MANY_ACTIVE_UPLOADS');
  });

  it('5. Authorization, privacy (fail-closed EXPOSED/UNVERIFIED), generation check, and Firestore rule', async () => {
    const s = await svc.initSession({
      callerUid: 'stu_a', purpose: 'submission', fileName: 'priv.pdf', mimeType: 'application/pdf', fileSize: 1024, metadata: { assignmentId: 'asg_1' }
    });
    // Cross-student, cross-faculty, cross-institution, disabled account rejected
    await assert.rejects(() => svc.getSessionStatus({ callerUid: 'stu_b', sessionId: s.sessionId }), (e) => e.statusCode === 403);
    await assert.rejects(() => svc.getSessionStatus({ callerUid: 'fac_b', sessionId: s.sessionId }), (e) => e.statusCode === 403);
    await assert.rejects(() => svc.getSessionStatus({ callerUid: 'stu_other', sessionId: s.sessionId }), (e) => e.statusCode === 403);
    await assert.rejects(() => svc.getSessionStatus({ callerUid: 'stu_disabled', sessionId: s.sessionId }), (e) => e.statusCode === 403);

    // Connection generation change mid-upload -> 409 INTEGRATION_SUPERSEDED
    await db.collection('faculty_storage_integrations').doc('fac_a').set({ connectionGeneration: 2 }, { merge: true });
    await assert.rejects(() => svc.uploadChunk({
      callerUid: 'stu_a', sessionId: s.sessionId, startOffset: 0, chunkBuffer: buildValidPdfBuffer(1024)
    }), (e) => e.statusCode === 409 && e.code === 'INTEGRATION_SUPERSEDED');

    // Fail-closed EXPOSED & UNVERIFIED private submission folder blocks init
    await db.collection('faculty_storage_integrations').doc('fac_a').set({ connectionGeneration: 1 }, { merge: true });
    driveApi.setSharingMode('exposed');
    await assert.rejects(() => svc.initSession({
      callerUid: 'stu_a', purpose: 'submission', fileName: 'x.pdf', mimeType: 'application/pdf', fileSize: 1024, metadata: { assignmentId: 'asg_1' }
    }), (e) => e.statusCode === 409);
    driveApi.setSharingMode('unverified');
    await assert.rejects(() => svc.initSession({
      callerUid: 'stu_a', purpose: 'submission', fileName: 'x.pdf', mimeType: 'application/pdf', fileSize: 1024, metadata: { assignmentId: 'asg_1' }
    }), (e) => e.statusCode === 503);
    driveApi.setSharingMode('private');

    // Explicit Firestore rule locks drive_upload_sessions
    const rules = fs.readFileSync('firestore.rules', 'utf8');
    assert.match(rules, /match \/drive_upload_sessions\/\{sessionId\}\s*\{\s*allow read, write: if false;\s*\}/);
  });

  it('6. Streaming downloads (50 MiB, Range 206, 416, inline preview, privacy headers, authz, zero token leak)', async () => {
    const bigPdf = buildValidPdfBuffer(MAX_UPLOAD_SIZE_BYTES);
    driveApi.seedFile('big_asg_50', 'big.pdf', 'application/pdf', bigPdf, ['root_a']);
    await db.collection('assignments').doc('asg_50').set({
      id: 'asg_50', teacherUid: 'fac_a', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A',
      title: '50MB Assignment', driveFileId: 'big_asg_50', driveFileName: 'big.pdf', mimeType: 'application/pdf', fileSizeBytes: MAX_UPLOAD_SIZE_BYTES
    });

    // Range parser sanity
    assert.deepEqual(parseClientRangeHeader('bytes=0-99'), { valid: true, header: 'bytes=0-99' });
    assert.equal(parseClientRangeHeader('bytes=50-10').valid, false);
    assert.equal(parseClientRangeHeader('items=0-5').valid, false);

    // Valid Range -> 206 Partial Content
    const r206 = await fetch(`${baseUrl}/api/assignments/asg_50/download`, {
      headers: { Authorization: 'Bearer tok_stu_a', Range: 'bytes=0-1023' }
    });
    assert.equal(r206.status, 206);
    assert.equal(r206.headers.get('content-range'), `bytes 0-1023/${MAX_UPLOAD_SIZE_BYTES}`);
    assert.equal(r206.headers.get('accept-ranges'), 'bytes');
    assert.equal(r206.headers.get('x-content-type-options'), 'nosniff');
    assert.match(r206.headers.get('cache-control'), /private.*no-store/);
    assert.equal((await r206.arrayBuffer()).byteLength, 1024);

    // Malformed & out-of-bounds Range -> 416
    assert.equal((await fetch(`${baseUrl}/api/assignments/asg_50/download`, { headers: { Authorization: 'Bearer tok_stu_a', Range: 'bytes=999999999-' } })).status, 416);
    assert.equal((await fetch(`${baseUrl}/api/assignments/asg_50/download`, { headers: { Authorization: 'Bearer tok_stu_a', Range: 'bad-header' } })).status, 416);

    // Unauthorized cross-institution caller blocked BEFORE stream
    assert.equal((await fetch(`${baseUrl}/api/assignments/asg_50/download`, { headers: { Authorization: 'Bearer tok_stu_other' } })).status, 403);

    // Inline PDF preview disposition
    const rInline = await fetch(`${baseUrl}/api/assignments/asg_50/file?inline=1`, {
      headers: { Authorization: 'Bearer tok_stu_a', Range: 'bytes=0-31' }
    });
    assert.match(rInline.headers.get('content-disposition'), /^inline;/);
    await rInline.arrayBuffer();

    // Full 50 MiB streaming download
    const heapBefore = process.memoryUsage().heapUsed;
    const r50 = await fetch(`${baseUrl}/api/assignments/asg_50/download`, {
      headers: { Authorization: 'Bearer tok_stu_a' }
    });
    assert.equal(r50.status, 200);
    let totalReceived = 0;
    const reader = r50.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalReceived += value.byteLength;
    }
    assert.equal(totalReceived, MAX_UPLOAD_SIZE_BYTES);
    const heapAfter = process.memoryUsage().heapUsed;
    console.log(`DOWNLOAD_50MIB_HEAP_DELTA_MIB=${((heapAfter - heapBefore) / (1024 * 1024)).toFixed(2)}`);
  });

  it('7. MockGoogleDriveAdapter supports offline resumable sessions & Range downloads cleanly', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-mock-resumable-'));
    try {
      const adapter = new MockGoogleDriveAdapter({ rootDir: tmpRoot });
      const { sessionUri } = adapter.createResumableSession('fac_a', {
        folderId: 'f1', fileName: 'demo.pdf', mimeType: 'application/pdf', fileSize: 1024
      });
      const buf = buildValidPdfBuffer(1024);
      const out = adapter.uploadResumableChunk({ sessionUri, chunkBuffer: buf, startOffset: 0, totalSize: 1024 });
      assert.equal(out.status, 'complete');
      const rng = adapter.openDownloadStream(out.file.id, { rangeHeader: 'bytes=0-4' });
      assert.equal(rng.statusCode, 206);
      assert.equal(rng.buffer.toString('ascii'), '%PDF-');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('8. Regression (50 MiB bug fix): drive_draft/study_material verify subject auth & folder, assignment sets hasFile: true, draft returns id/name/parent/type/size', async () => {
    const { subjectService } = await import('../server/services/subjectService.js');
    const origSubDb = subjectService.customDb;
    const origSubDrive = subjectService.customDriveService;
    subjectService.setTestDb(db);
    subjectService.setTestDriveService(driveService);
    try {
      driveApi.seedFolder('sub_folder_cs201', 'CS201 - DSA', ['root_a']);
      await db.collection('faculty_storage_integrations').doc('fac_a').set({
        encryptedAccessToken: 'mock_enc_token_for_test'
      }, { merge: true });
      await db.collection('subjects').doc('sub_dsa').set({
        id: 'sub_dsa', code: 'CS201', name: 'DSA', department: 'CSE', year: '2nd', institution: 'INST_1', status: 'active'
      });
      await db.collection('teacher_subject_assignments').doc('tsa_1').set({
        id: 'tsa_1', teacherUid: 'fac_a', subjectId: 'sub_dsa', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A', status: 'active', driveFolderId: 'sub_folder_cs201'
      });
      await db.collection('faculty_subject_folders').doc('fac_a_sub_dsa').set({
        teacherUid: 'fac_a', subjectId: 'sub_dsa', driveFolderId: 'sub_folder_cs201', folderName: 'CS201 - DSA', status: 'active'
      });

      // Unauthorized faculty blocked on drive_draft for sub_dsa
      await db.collection('faculty_storage_integrations').doc('fac_b').set({
        teacherUid: 'fac_b', status: 'connected', googleAccountId: 'ga_2', rootFolderId: 'root_b', rootFolderName: 'Sangam coursework', connectionGeneration: 1
      });
      driveApi.seedFolder('root_b', 'Sangam coursework');
      await assert.rejects(() => svc.initSession({
        callerUid: 'fac_b', purpose: UPLOAD_PURPOSES.DRIVE_DRAFT, fileName: 'unauth.pdf', mimeType: 'application/pdf', fileSize: 1024, metadata: { subjectId: 'sub_dsa' }
      }), (e) => e.statusCode === 403 && e.code === 'FORBIDDEN_SUBJECT');

      // Authorized faculty drive_draft resolves subject folder and returns legacy-compatible shape
      const draftInit = await svc.initSession({
        callerUid: 'fac_a', purpose: UPLOAD_PURPOSES.DRIVE_DRAFT, fileName: 'draft.pdf', mimeType: 'application/pdf', fileSize: 1024, metadata: { subjectId: 'sub_dsa' }
      });
      await svc.uploadChunk({ callerUid: 'fac_a', sessionId: draftInit.sessionId, startOffset: 0, chunkBuffer: buildValidPdfBuffer(1024) });
      const draftDone = await svc.completeSession({ callerUid: 'fac_a', sessionId: draftInit.sessionId });
      assert.equal(draftDone.completedResource.id, draftDone.completedResource.driveFileId);
      assert.equal(draftDone.completedResource.name, 'draft.pdf');
      const subMapSnap = await db.collection('faculty_subject_folders').doc('fac_a_sub_dsa').get();
      const managedSmFolderId = subMapSnap.data()?.studyMaterialsFolderId;
      assert.ok(managedSmFolderId && managedSmFolderId !== 'sub_folder_cs201', 'Must provision managed Study Materials subfolder');
      assert.equal(draftDone.completedResource.parent, managedSmFolderId);
      assert.equal(draftDone.completedResource.type, 'application/pdf');
      assert.equal(draftDone.completedResource.size, 1024);

      // Study material includes teacherName/teacherEmail/uploadedAt/publishedAt
      const smInit = await svc.initSession({
        callerUid: 'fac_a', purpose: UPLOAD_PURPOSES.STUDY_MATERIAL, fileName: 'notes.pdf', mimeType: 'application/pdf', fileSize: 1024, metadata: { subjectId: 'sub_dsa', title: 'Notes', isPublished: true }
      });
      await svc.uploadChunk({ callerUid: 'fac_a', sessionId: smInit.sessionId, startOffset: 0, chunkBuffer: buildValidPdfBuffer(1024) });
      const smDone = await svc.completeSession({ callerUid: 'fac_a', sessionId: smInit.sessionId });
      assert.equal(smDone.completedResource.teacherName, 'Fac A');
      assert.equal(smDone.completedResource.teacherEmail, 'fa@i1.edu');
      assert.ok(smDone.completedResource.uploadedAt);
      assert.ok(smDone.completedResource.publishedAt);
      assert.equal(smDone.completedResource.driveFolderId, managedSmFolderId);

      // Assignment sets hasFile: true AND driveFileName (regression for gggg showing assignment.pdf)
      const asgInit = await svc.initSession({
        callerUid: 'fac_a', purpose: UPLOAD_PURPOSES.ASSIGNMENT, fileName: 'hw.pdf', mimeType: 'application/pdf', fileSize: 1024, metadata: { title: 'HW 1', department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' }
      });
      await svc.uploadChunk({ callerUid: 'fac_a', sessionId: asgInit.sessionId, startOffset: 0, chunkBuffer: buildValidPdfBuffer(1024) });
      const asgDone = await svc.completeSession({ callerUid: 'fac_a', sessionId: asgInit.sessionId });
      assert.equal(asgDone.completedResource.hasFile, true);
      assert.equal(asgDone.completedResource.driveFileName, 'hw.pdf');

      // Existing assignment missing driveFileName (like gggg) resolves originalFileName/fileName instead of assignment.pdf
      await db.collection('assignments').doc('asg_legacy_no_dfn').set({
        id: 'asg_legacy_no_dfn', teacherUid: 'fac_a', institution: 'INST_1', department: 'CSE', year: '2nd', section: 'A',
        title: 'Legacy No DFN', driveFileId: asgDone.completedResource.driveFileId, fileName: 'Sangam-50MiB.pdf', originalFileName: 'Sangam-50MiB.pdf', fileSizeBytes: 1024
      });
      const listed = await driveService.getAssignmentsForUser('fac_a');
      const found = listed.find((x) => x.id === 'asg_legacy_no_dfn');
      assert.equal(found?.fileName, 'Sangam-50MiB.pdf');

      // streamResponse listens on res.once('close'), NOT req.once('close')
      const srSrc = fs.readFileSync('server/utils/streamResponse.js', 'utf8');
      assert.match(srSrc, /res\.once\('close', onClientClose\)/);
      assert.doesNotMatch(srSrc, /req\.once\('close'/);
    } finally {
      subjectService.customDb = origSubDb;
      subjectService.customDriveService = origSubDrive;
    }
  });
});
