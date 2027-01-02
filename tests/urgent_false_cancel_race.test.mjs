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

const { MAX_UPLOAD_SIZE_BYTES, DEFAULT_UPLOAD_CHUNK_BYTES } = await import('../src/services/uploadLimits.js');
const { createChunkedUploadController, uploadFileChunked } = await import('../src/services/chunkedUploadClient.js');
const { classifyUploadError } = await import('../src/services/uploadErrorMapper.js');
const { driveUploadSessionService } = await import('../server/services/driveUploadSessionService.js');
const { GoogleDriveService, googleDriveService } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { MockGoogleDriveAdapter } = await import('../scripts/demo_drive_adapter.mjs');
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

function makePdf(totalBytes, name = 'test.pdf') {
  const buf = Buffer.alloc(totalBytes, 0x44);
  Buffer.from('%PDF-1.4\n').copy(buf, 0);
  Buffer.from('\n%%EOF\n').copy(buf, Math.max(9, totalBytes - 7));
  const blob = new Blob([buf], { type: 'application/pdf' });
  Object.defineProperty(blob, 'name', { value: name });
  return { buf, blob };
}

describe('Urgent Bug Fix — Authoritative Cancellation & Atomic Cancel/Complete Race Matrix', () => {
  let db, server, baseUrl, entries, sessions, fileSeq, deletedOrphans, onFinalChunkHook;
  let origDb, origDriveSvc, origProvider, origCustomDriveApi;

  beforeEach(async () => {
    db = new MockFirestore();
    entries = new Map();
    sessions = new Map();
    fileSeq = 1;
    deletedOrphans = [];
    onFinalChunkHook = null;

    const driveApi = {
      seedFolder(id, name, parents = []) {
        entries.set(id, { id, name, mimeType: 'application/vnd.google-apps.folder', trashed: false, parents });
      },
      seedFile(id, name, mimeType, content, parents = []) {
        entries.set(id, { id, name, mimeType, size: content.length, content, trashed: false, parents });
      },
      async verifyFolder(id) {
        const f = entries.get(id);
        return f ? { exists: !f.trashed, trashed: false, name: f.name, parents: f.parents || [] } : { exists: false, ambiguous: true, statusCode: 404 };
      },
      async getFileMetadata(id) {
        const f = entries.get(id);
        return f ? { id: f.id, name: f.name, mimeType: f.mimeType, size: f.size, trashed: false, parents: f.parents || [], exists: true } : null;
      },
      async findFolderByName() { return null; },
      async createSubfolder(parentId, name) {
        const id = `fld_${fileSeq++}`;
        this.seedFolder(id, name, [parentId]);
        return { id, name, parents: [parentId] };
      },
      async downloadFileStream(fileId, _t, { rangeHeader } = {}) {
        const f = entries.get(fileId);
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader || ''));
        const slice = m ? f.content.subarray(Number(m[1]), Number(m[2]) + 1) : f.content;
        return { stream: Readable.from([slice]), statusCode: m ? 206 : 200, contentType: f.mimeType, contentLength: slice.length, acceptRanges: 'bytes' };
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
          if (onFinalChunkHook) await onFinalChunkHook(sessionUri);
          const merged = Buffer.concat(s.chunks);
          s.chunks = [];
          const id = `drv_new_${fileSeq++}`;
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
        const createdOrphanId = s.status === 'complete' ? (s.file?.id || null) : null;
        s.status = 'cancelled';
        s.chunks = [];
        return { cancelled: true, createdOrphanId };
      },
      async deleteUncommittedFile({ driveFileId }) {
        deletedOrphans.push(driveFileId);
        entries.delete(driveFileId);
        return { deleted: true };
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
    await db.collection('faculty_storage_integrations').doc('fac_a').set({ teacherUid: 'fac_a', status: 'connected', googleAccountId: 'ga_1', rootFolderId: 'root_a', rootFolderName: 'Sangam coursework', connectionGeneration: 1 });
    driveApi.seedFolder('root_a', 'Sangam coursework');
    driveApi.seedFile('pre_existing_file', 'keep_me.pdf', 'application/pdf', makePdf(1024).buf, ['root_a']);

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

  it('1. EXACT USER BUG: cancel wins while FINAL chunk commits at provider -> orphan cleaned immediately, zero assignment created, pre-existing file preserved', async () => {
    let createdSid = null;
    const init = await driveUploadSessionService.initSession({
      callerUid: 'fac_a',
      purpose: 'assignment',
      fileName: 'Sangam-50MiB.pdf',
      mimeType: 'application/pdf',
      fileSize: 6 * 1024 * 1024,
      metadata: { title: 'Race Cancel', department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' }
    });
    createdSid = init.sessionId;
    const { buf } = makePdf(6 * 1024 * 1024, 'Sangam-50MiB.pdf');

    // Upload chunk 0
    await driveUploadSessionService.uploadChunk({
      callerUid: 'fac_a', sessionId: createdSid, startOffset: 0, chunkBuffer: buf.subarray(0, DEFAULT_UPLOAD_CHUNK_BYTES)
    });

    // While FINAL chunk is committing inside provider, cancelSession() wins!
    onFinalChunkHook = async () => {
      await driveUploadSessionService.cancelSession({ callerUid: 'fac_a', sessionId: createdSid });
    };

    await assert.rejects(() => driveUploadSessionService.uploadChunk({
      callerUid: 'fac_a', sessionId: createdSid, startOffset: DEFAULT_UPLOAD_CHUNK_BYTES, chunkBuffer: buf.subarray(DEFAULT_UPLOAD_CHUNK_BYTES)
    }), (e) => e.statusCode === 409 && e.code === 'SESSION_CANCELLED');

    // Orphan Drive file was cleaned immediately!
    assert.equal(deletedOrphans.length, 1);
    assert.equal(entries.has(deletedOrphans[0]), false);
    // Pre-existing file completely untouched!
    assert.equal(entries.has('pre_existing_file'), true);
    // Session is cancelled with null driveFileId, and zero assignments created!
    const stored = (await db.collection('drive_upload_sessions').doc(createdSid).get()).data();
    assert.equal(stored.status, 'cancelled');
    assert.equal(stored.driveFileId, null);
    assert.equal((await db.collection('assignments').get()).size, 0);
  });

  it('2. Cancel after provider acceptance (before Firestore finalization) cleans orphan and blocks completeSession()', async () => {
    const init = await driveUploadSessionService.initSession({
      callerUid: 'fac_a', purpose: 'assignment', fileName: 'pre_fin.pdf', mimeType: 'application/pdf', fileSize: 1024,
      metadata: { title: 'PreFin', department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' }
    });
    await driveUploadSessionService.uploadChunk({
      callerUid: 'fac_a', sessionId: init.sessionId, startOffset: 0, chunkBuffer: makePdf(1024).buf
    });
    const cancelRes = await driveUploadSessionService.cancelSession({ callerUid: 'fac_a', sessionId: init.sessionId });
    assert.equal(cancelRes.status, 'cancelled');
    assert.equal(cancelRes.orphanCleaned, true);
    assert.equal(deletedOrphans.length, 1);
    await assert.rejects(() => driveUploadSessionService.completeSession({
      callerUid: 'fac_a', sessionId: init.sessionId
    }), (e) => e.statusCode === 409 && e.code === 'SESSION_CANCELLED');
    assert.equal((await db.collection('assignments').get()).size, 0);
  });

  it('3. Mutual exclusion: cancel during active finalizing lock returns 409 FINALIZATION_IN_PROGRESS & completion wins safely', async () => {
    const init = await driveUploadSessionService.initSession({
      callerUid: 'fac_a', purpose: 'assignment', fileName: 'fin_lock.pdf', mimeType: 'application/pdf', fileSize: 1024,
      metadata: { title: 'FinLock', department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' }
    });
    await driveUploadSessionService.uploadChunk({
      callerUid: 'fac_a', sessionId: init.sessionId, startOffset: 0, chunkBuffer: makePdf(1024).buf
    });
    // Simulate completeSession holding the atomic finalizing lock
    await db.collection('drive_upload_sessions').doc(init.sessionId).set({
      status: 'finalizing',
      finalizingOwner: 'worker_1',
      finalizingUntilMs: Date.now() + 30000
    }, { merge: true });

    await assert.rejects(() => driveUploadSessionService.cancelSession({
      callerUid: 'fac_a', sessionId: init.sessionId
    }), (e) => e.statusCode === 409 && e.code === 'FINALIZATION_IN_PROGRESS');
    assert.equal(deletedOrphans.length, 0);
  });

  it('4. Client NEVER displays false Cancelled when completion wins on /cancel (returns completedBeforeCancel: true)', async () => {
    const ctrl = createChunkedUploadController();
    const { blob } = makePdf(6 * 1024 * 1024, 'race_win.pdf');
    const statuses = [];
    let completedFirst = false;

    const raceFetch = async (url, init) => {
      if (String(url).endsWith('/chunk') && init?.headers?.['X-Upload-Offset'] === String(DEFAULT_UPLOAD_CHUNK_BYTES)) {
        // Upload final chunk + finish completeSession right BEFORE cancel hits server!
        const chunkRes = await fetch(url, { ...init, signal: undefined });
        const chunkJson = await chunkRes.json();
        const sid = chunkJson.session.sessionId;
        const compRes = await fetch(`${baseUrl}/api/drive/uploads/${sid}/complete`, {
          method: 'POST', headers: { Authorization: 'Bearer tok_fac_a' }
        });
        assert.equal(compRes.status, 201);
        completedFirst = true;
        ctrl.cancel();
        throw Object.assign(new Error('Aborted after complete'), { name: 'AbortError' });
      }
      return fetch(url, init);
    };

    const result = await uploadFileChunked({
      file: blob,
      purpose: 'assignment',
      metadata: { title: 'RaceWin', department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' },
      apiBase: baseUrl,
      fetchImpl: raceFetch,
      signal: ctrl.signal,
      getAuthToken: async () => 'tok_fac_a',
      getCurrentUid: () => 'fac_a',
      onStatusChange: (s) => statuses.push(s)
    });

    assert.equal(completedFirst, true);
    assert.equal(result.completedBeforeCancel, true);
    assert.equal(result.session.status, 'completed');
    assert.equal(statuses.includes('cancelled'), false, 'MUST NEVER emit cancelled when completion won!');
    assert.equal(statuses[statuses.length - 1], 'completed_before_cancel');
    assert.equal((await db.collection('assignments').get()).size, 1);
  });

  it('5. Client NEVER displays false Cancelled when /cancel AND status check both fail (throws UPLOAD_STATUS_UNCERTAIN)', async () => {
    const ctrl = createChunkedUploadController();
    const statuses = [];
    const flakyFetch = async (url, init) => {
      if (String(url).endsWith('/cancel') || String(url).includes('?sync=1')) {
        throw new TypeError('Network lost during cancel reconciliation');
      }
      return fetch(url, init);
    };
    await assert.rejects(() => uploadFileChunked({
      file: makePdf(9 * 1024 * 1024).blob,
      purpose: 'assignment',
      metadata: { title: 'Uncertain', department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' },
      apiBase: baseUrl,
      fetchImpl: flakyFetch,
      signal: ctrl.signal,
      getAuthToken: async () => 'tok_fac_a',
      getCurrentUid: () => 'fac_a',
      onStatusChange: (s) => statuses.push(s),
      onProgress: (p) => { if (p.confirmedBytes >= DEFAULT_UPLOAD_CHUNK_BYTES) ctrl.cancel(); }
    }), (e) => e.code === 'UPLOAD_STATUS_UNCERTAIN' && e.serverConfirmedCancelled === false);
    assert.equal(statuses.includes('cancelled'), false, 'Must NEVER falsely claim cancelled when uncertain!');
    assert.equal(statuses.includes('uncertain'), true);
    assert.equal(classifyUploadError({ code: 'UPLOAD_STATUS_UNCERTAIN' }).isCancelled, false);
  });

  it('6. Cancel immediately after /init resolves on wire cancels newly created session (zero orphan active session)', async () => {
    const ctrl = createChunkedUploadController();
    const initLateCancelFetch = async (url, init) => {
      const res = await fetch(url, { ...init, signal: undefined });
      if (String(url).endsWith('/init')) {
        ctrl.cancel(); // user pressed Cancel while /init was in flight!
      }
      return res;
    };
    await assert.rejects(() => uploadFileChunked({
      file: makePdf(6 * 1024 * 1024).blob,
      purpose: 'assignment',
      metadata: { title: 'InitRace', department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' },
      apiBase: baseUrl,
      fetchImpl: initLateCancelFetch,
      signal: ctrl.signal,
      getAuthToken: async () => 'tok_fac_a',
      getCurrentUid: () => 'fac_a'
    }), (e) => e.code === 'UPLOAD_CANCELLED' && e.serverConfirmedCancelled === true);

    const allSessions = (await db.collection('drive_upload_sessions').get()).docs;
    assert.equal(allSessions.length, 1);
    assert.equal(allSessions[0].data().status, 'cancelled');
  });

  it('7. Cancel matrix across progress positions (~0%, ~10%, ~25%, ~50%, ~75%, ~95%) & double-click cancel idempotency', async () => {
    const total = MAX_UPLOAD_SIZE_BYTES; // 50 MiB (17 chunks)
    const { blob } = makePdf(total, 'matrix.pdf');
    for (const frac of [0.05, 0.1, 0.25, 0.5, 0.75, 0.95]) {
      const targetBytes = Math.floor(total * frac);
      const ctrl = createChunkedUploadController();
      let sid = null;
      await assert.rejects(() => uploadFileChunked({
        file: blob,
        purpose: 'assignment',
        metadata: { title: `Matrix_${frac}`, department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' },
        apiBase: baseUrl,
        signal: ctrl.signal,
        getAuthToken: async () => 'tok_fac_a',
        getCurrentUid: () => 'fac_a',
        onSessionCreated: (s) => { sid = s; },
        onProgress: (p) => { if (p.confirmedBytes >= targetBytes) ctrl.cancel(); }
      }), (e) => e.code === 'UPLOAD_CANCELLED' && e.serverConfirmedCancelled === true);

      assert.ok(sid);
      const doubleCancel = await driveUploadSessionService.cancelSession({ callerUid: 'fac_a', sessionId: sid });
      assert.equal(doubleCancel.status, 'cancelled');
      assert.equal(doubleCancel.alreadyCancelled, true);
    }
    assert.equal((await db.collection('assignments').get()).size, 0);
    assert.equal(entries.has('pre_existing_file'), true);
    assert.equal(entries.size, 2); // root_a + pre_existing_file ONLY!
  });

  it('8. Cancel during automatic retry backoff stops immediately with zero further chunks', async () => {
    const ctrl = createChunkedUploadController();
    let chunkAttempts = 0;
    const retryCancelFetch = async (url, init) => {
      if (String(url).endsWith('/chunk')) {
        chunkAttempts++;
        // Trigger 503 to enter retry backoff, then cancel during sleep!
        setTimeout(() => ctrl.cancel(), 40);
        return new Response(JSON.stringify({ success: false, code: 'DRIVE_TEMPORARY_ERROR', error: 'Temp' }), {
          status: 503, headers: { 'Content-Type': 'application/json' }
        });
      }
      return fetch(url, init);
    };
    await assert.rejects(() => uploadFileChunked({
      file: makePdf(6 * 1024 * 1024).blob,
      purpose: 'assignment',
      metadata: { title: 'RetryCancel', department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' },
      apiBase: baseUrl,
      fetchImpl: retryCancelFetch,
      signal: ctrl.signal,
      getAuthToken: async () => 'tok_fac_a',
      getCurrentUid: () => 'fac_a'
    }), (e) => e.code === 'UPLOAD_CANCELLED' && e.serverConfirmedCancelled === true);
    assert.equal(chunkAttempts, 1, 'Retry backoff must abort immediately with zero extra chunk uploads!');
  });

  it('9. MockGoogleDriveAdapter deleteUncommittedFile cleans orphan without touching existing files', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-mock-cancel-'));
    try {
      const adapter = new MockGoogleDriveAdapter({ rootDir: tmpRoot });
      const keep = adapter.uploadFile('fac_a', { fileName: 'keep.pdf', mimeType: 'application/pdf', buffer: makePdf(512).buf });
      const { sessionUri } = adapter.createResumableSession('fac_a', { folderId: null, fileName: 'tmp.pdf', mimeType: 'application/pdf', fileSize: 1024 });
      const out = adapter.uploadResumableChunk({ sessionUri, chunkBuffer: makePdf(1024).buf, startOffset: 0, totalSize: 1024 });
      assert.equal(out.status, 'complete');
      const canc = adapter.cancelResumableSession({ sessionUri });
      assert.equal(canc.createdOrphanId, out.file.id);
      assert.equal(adapter.deleteUncommittedFile(canc.createdOrphanId).deleted, true);
      assert.equal(adapter.getEntryMetadata(keep.id)?.id, keep.id);
      assert.equal(adapter.getEntryMetadata(out.file.id), null);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('10. Failed provider/orphan cleanup preserves server-only recovery refs (never untracked, never exposed to client)', async () => {
    const origDelete = driveUploadSessionService.providerAdapter.deleteUncommittedFile;
    const origCancel = driveUploadSessionService.providerAdapter.cancelResumableSession;
    driveUploadSessionService.providerAdapter.deleteUncommittedFile = async () => { throw new Error('Simulated Drive trash 503'); };
    driveUploadSessionService.providerAdapter.cancelResumableSession = async () => { throw new Error('Simulated provider cancel 503'); };
    try {
      const init = await driveUploadSessionService.initSession({
        callerUid: 'fac_a', purpose: 'assignment', fileName: 'fail_clean.pdf', mimeType: 'application/pdf', fileSize: 1024,
        metadata: { title: 'FailClean', department: 'CSE', year: '2nd', section: 'A', dueDate: '2099-12-31' }
      });
      await driveUploadSessionService.uploadChunk({
        callerUid: 'fac_a', sessionId: init.sessionId, startOffset: 0, chunkBuffer: makePdf(1024).buf
      });
      const cancelRes = await driveUploadSessionService.cancelSession({ callerUid: 'fac_a', sessionId: init.sessionId });
      assert.equal(cancelRes.status, 'cancelled');
      assert.equal(cancelRes.cleanupStatus, 'cleanup_failed');
      // Client response MUST NOT leak server-only pending cleanup URI or secret IDs!
      assert.doesNotMatch(JSON.stringify(cancelRes), /SECRET_|googleapis\.com|pendingCleanupEncryptedUri/);

      // Firestore session MUST preserve pending cleanup refs for recovery worker!
      const stored = (await db.collection('drive_upload_sessions').doc(init.sessionId).get()).data();
      assert.equal(stored.status, 'cancelled');
      assert.equal(stored.driveFileId, null);
      assert.equal(stored.encryptedResumableSessionUri, null);
      assert.equal(stored.cleanupStatus, 'cleanup_failed');
      assert.ok(stored.pendingCleanupDriveFileId, 'Must retain orphan driveFileId when cleanup fails');
      assert.ok(stored.pendingCleanupEncryptedUri, 'Must retain encrypted URI when provider cancel fails');

      // Completion still strictly blocked!
      await assert.rejects(() => driveUploadSessionService.completeSession({
        callerUid: 'fac_a', sessionId: init.sessionId
      }), (e) => e.statusCode === 409 && e.code === 'SESSION_CANCELLED');
    } finally {
      driveUploadSessionService.providerAdapter.deleteUncommittedFile = origDelete;
      driveUploadSessionService.providerAdapter.cancelResumableSession = origCancel;
    }
  });
});
