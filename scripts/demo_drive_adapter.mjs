/**
 * Isolated Offline Mock Google Drive Adapter for Frontend Demo Mode (`demo-sangam-local`).
 *
 * SECURITY:
 * - Strictly offline: NEVER imports or calls Google APIs, OAuth endpoints, or network fetch.
 * - Strictly gated to verified demo mode (or isolated unit-test sandbox in NODE_ENV=test).
 * - Confines all filesystem operations to a dedicated sandbox directory (`.emulator-data/mock-drive`).
 * - Rejects path traversal (`..`, encoded separators, null bytes, absolute paths, drive letters, symlink escapes).
 * - Preserves the real production `server/services/googleDriveService.js` untouched.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_UPLOAD_SIZE_BYTES } from '../server/config/uploadLimits.js';
import { assertValidDemoBackendConfig } from '../server/config/firebaseAdmin.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_MOCK_DRIVE_ROOT = path.resolve(__dirname, '..', '.emulator-data', 'mock-drive');
export const DEMO_SAMPLE_PDF_PATH = path.resolve(__dirname, 'fixtures', 'demo_sample.pdf');
const INDEX_FILE_NAME = 'metadata.json';
const MAX_MOCK_FILE_BYTES = MAX_UPLOAD_SIZE_BYTES; // Centralized 50 MiB cap

function assertDemoOrTestRuntime(env = process.env) {
  const isTest = env.NODE_ENV === 'test' || env.TEST_MODE === 'true';
  if (isTest && env.NODE_ENV !== 'production' && !env.VERCEL) {
    return;
  }
  assertValidDemoBackendConfig(env);
}

/**
 * Validates that a single identifier/segment contains no traversal characters or path separators.
 */
function assertSafeIdentifier(value, label) {
  const raw = String(value || '');
  if (!raw || raw.trim() !== raw) {
    throw new Error(`MOCK DRIVE SECURITY ERROR: Invalid empty or padded ${label}.`);
  }
  let decoded;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new Error(`MOCK DRIVE SECURITY ERROR: Malformed encoding in ${label}.`);
  }
  if (
    raw.includes('\0') ||
    decoded.includes('\0') ||
    raw.includes('..') ||
    decoded.includes('..') ||
    raw.includes('/') ||
    raw.includes('\\') ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    /^[a-zA-Z]:/.test(raw) ||
    /^[a-zA-Z]:/.test(decoded) ||
    !/^[a-zA-Z0-9._-]+$/.test(raw)
  ) {
    throw new Error(`MOCK DRIVE SECURITY ERROR: Unsafe ${label} rejected ('${raw}').`);
  }
  return raw;
}

/**
 * Validates a user-visible Mock Drive display name while preserving legitimate characters
 * (square brackets, parentheses, ampersands, Unicode, spaces, hyphens, underscores).
 * Physical binary blobs on disk are strictly stored by validated opaque ID (`${id}.bin`),
 * never by display name.
 */
export function validateMockDisplayName(rawName) {
  const value = String(rawName || '').trim();
  if (!value) {
    throw new Error('MOCK DRIVE SECURITY ERROR: File name is required.');
  }
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new Error('MOCK DRIVE SECURITY ERROR: Malformed file name encoding.');
  }
  if (
    /[\u0000-\u001f\u007f]/.test(value) ||
    /[\u0000-\u001f\u007f]/.test(decoded) ||
    value.includes('..') ||
    decoded.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    /^[a-zA-Z]:/.test(value) ||
    /^[a-zA-Z]:/.test(decoded)
  ) {
    throw new Error(`MOCK DRIVE SECURITY ERROR: Unsafe file name rejected ('${value}').`);
  }
  const cleaned = value.slice(0, 255).trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('MOCK DRIVE SECURITY ERROR: Invalid display file name.');
  }
  return cleaned;
}

/**
 * Sanitizes a user-supplied display filename into a safe ASCII basename with no path separators or traversal.
 * Retained for filesystem-safe identifier callers and strict backward compatibility.
 */
export function sanitizeMockFileName(rawName) {
  const value = String(rawName || '').trim();
  if (!value) {
    throw new Error('MOCK DRIVE SECURITY ERROR: File name is required.');
  }
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new Error('MOCK DRIVE SECURITY ERROR: Malformed file name encoding.');
  }
  if (
    value.includes('\0') ||
    decoded.includes('\0') ||
    value.includes('..') ||
    decoded.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    /^[a-zA-Z]:/.test(value) ||
    /^[a-zA-Z]:/.test(decoded)
  ) {
    throw new Error(`MOCK DRIVE SECURITY ERROR: Unsafe file name rejected ('${value}').`);
  }
  const cleaned = path.basename(value).replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 120);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('MOCK DRIVE SECURITY ERROR: Invalid sanitized file name.');
  }
  return cleaned;
}

/**
 * Validates that `rootDir` is strictly within the allowed demo storage root (or os.tmpdir in tests),
 * and resolves a child path while blocking symlink escapes and prefix collisions.
 */
function assertSandboxRoot(rootDir, env = process.env) {
  const resolvedRoot = path.resolve(rootDir);
  const allowedBase = path.resolve(DEFAULT_MOCK_DRIVE_ROOT);
  const isTest = (env.NODE_ENV === 'test' || env.TEST_MODE === 'true') && env.NODE_ENV !== 'production' && !env.VERCEL;
  const tmpBase = path.resolve(os.tmpdir());

  const insideDefault = resolvedRoot === allowedBase || resolvedRoot.startsWith(allowedBase + path.sep);
  const insideTestTmp = isTest && resolvedRoot.startsWith(tmpBase + path.sep);

  if (!insideDefault && !insideTestTmp) {
    throw new Error(
      `MOCK DRIVE SECURITY ERROR: Sandbox root '${resolvedRoot}' is outside the permitted demo storage directory.`
    );
  }
  return resolvedRoot;
}

function resolveInsideSandbox(rootDir, env = process.env, ...segments) {
  const safeRoot = assertSandboxRoot(rootDir, env);
  fs.mkdirSync(safeRoot, { recursive: true });
  const realRoot = fs.realpathSync(safeRoot);
  const candidate = path.resolve(realRoot, ...segments);

  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    throw new Error('MOCK DRIVE SECURITY ERROR: Resolved path escapes mock Drive sandbox.');
  }

  // If target already exists, verify its canonical real path stays inside sandbox (blocks symlinks).
  if (fs.existsSync(candidate)) {
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + path.sep)) {
      throw new Error('MOCK DRIVE SECURITY ERROR: Symlink target escapes mock Drive sandbox.');
    }
  }
  return candidate;
}

export class MockGoogleDriveAdapter {
  constructor({ rootDir = DEFAULT_MOCK_DRIVE_ROOT, env = process.env } = {}) {
    assertDemoOrTestRuntime(env);
    this.env = env;
    this.rootDir = assertSandboxRoot(rootDir, env);
    this.filesDir = resolveInsideSandbox(this.rootDir, this.env, 'files');
    fs.mkdirSync(this.filesDir, { recursive: true });
    this.indexPath = resolveInsideSandbox(this.rootDir, this.env, INDEX_FILE_NAME);
  }

  _loadIndex() {
    if (!fs.existsSync(this.indexPath)) {
      return { connections: {}, folders: {}, files: {} };
    }
    const raw = fs.readFileSync(this.indexPath, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      connections: parsed?.connections || {},
      folders: parsed?.folders || {},
      files: parsed?.files || {},
      personalFiles: parsed?.personalFiles || {}
    };
  }

  _saveIndex(state) {
    fs.mkdirSync(this.rootDir, { recursive: true });
    const tmpPath = `${this.indexPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.indexPath);
  }

  connect(teacherUid, { accountEmail, accountName = '', googleAccountId = null } = {}) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const state = this._loadIndex();
    const existing = state.connections[uid] || null;
    const incomingGoogleId = googleAccountId ? assertSafeIdentifier(googleAccountId, 'googleAccountId') : `mock_goog_${uid}`;

    if (existing?.googleAccountId && existing.googleAccountId !== incomingGoogleId) {
      const err = new Error('GOOGLE_ACCOUNT_MISMATCH: A different Google account is already bound to this faculty profile.');
      err.statusCode = 409;
      err.code = 'GOOGLE_ACCOUNT_MISMATCH';
      throw err;
    }

    const nowIso = new Date().toISOString();
    const record = {
      facultyUid: uid,
      provider: 'google',
      googleAccountId: incomingGoogleId,
      accountEmail: String(accountEmail || existing?.accountEmail || `${uid}@sangam-demo.example.edu`),
      accountName: String(accountName || existing?.accountName || 'Demo Faculty (Mock Drive)'),
      status: 'connected',
      rootFolderId: existing?.rootFolderId || null,
      mockOnly: true,
      connectedAt: existing?.connectedAt || nowIso,
      disconnectedAt: null,
      updatedAt: nowIso
    };
    state.connections[uid] = record;
    this._saveIndex(state);
    return record;
  }

  disconnect(teacherUid) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const state = this._loadIndex();
    const existing = state.connections[uid];
    if (existing) {
      state.connections[uid] = {
        ...existing,
        status: 'disconnected',
        disconnectedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      this._saveIndex(state);
    }
    return { disconnected: true, facultyUid: uid, status: 'disconnected', mockOnly: true };
  }

  getStatus(teacherUid) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const state = this._loadIndex();
    const conn = state.connections[uid];
    if (!conn || conn.status !== 'connected') {
      return { connected: false, status: 'disconnected', provider: 'google', mockOnly: true };
    }
    return {
      connected: true,
      status: 'connected',
      provider: 'google',
      accountEmail: conn.accountEmail,
      accountName: conn.accountName,
      connectedAt: conn.connectedAt,
      updatedAt: conn.updatedAt,
      mockOnly: true
    };
  }

  createFolder(teacherUid, folderName, { folderId = null, parentFolderId = null, appProperties = null } = {}) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const displayName = validateMockDisplayName(folderName);
    const id = folderId
      ? assertSafeIdentifier(folderId, 'folderId')
      : `mock_folder_${crypto.randomBytes(6).toString('hex')}`;
    const parentId = parentFolderId ? assertSafeIdentifier(parentFolderId, 'parentFolderId') : null;

    const state = this._loadIndex();
    const nowIso = new Date().toISOString();
    const folder = {
      id,
      name: displayName,
      teacherUid: uid,
      parentFolderId: parentId,
      mimeType: 'application/vnd.google-apps.folder',
      appProperties: appProperties && typeof appProperties === 'object' ? { ...appProperties } : (state.folders[id]?.appProperties || {}),
      createdAt: state.folders[id]?.createdAt || nowIso,
      updatedAt: nowIso,
      mockOnly: true
    };
    state.folders[id] = folder;
    if (folder.appProperties?.sangamRole === 'master' && state.connections[uid]) {
      state.connections[uid].rootFolderId = id;
    }
    this._saveIndex(state);
    return folder;
  }

  uploadFile(teacherUid, { fileId = null, fileName, mimeType = 'application/pdf', buffer, folderId = null, description = '' } = {}) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const displayName = validateMockDisplayName(fileName);
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new Error('MOCK DRIVE ERROR: Non-empty Buffer is required for upload.');
    }
    if (buffer.length > MAX_MOCK_FILE_BYTES) {
      throw new Error(`MOCK DRIVE ERROR: File exceeds maximum size of ${MAX_MOCK_FILE_BYTES} bytes.`);
    }
    const id = fileId
      ? assertSafeIdentifier(fileId, 'fileId')
      : `mock_file_${crypto.randomBytes(6).toString('hex')}`;
    const safeFolderId = folderId ? assertSafeIdentifier(folderId, 'folderId') : null;

    const storedRelName = `${id}.bin`;
    const targetPath = resolveInsideSandbox(this.filesDir, this.env, storedRelName);
    fs.writeFileSync(targetPath, buffer);

    const state = this._loadIndex();
    const nowIso = new Date().toISOString();
    const record = {
      id,
      name: displayName,
      teacherUid: uid,
      folderId: safeFolderId,
      mimeType: String(mimeType || 'application/octet-stream'),
      size: buffer.length,
      description: String(description || ''),
      storedFile: storedRelName,
      createdTime: state.files[id]?.createdTime || nowIso,
      updatedTime: nowIso,
      mockOnly: true
    };
    state.files[id] = record;
    this._saveIndex(state);
    return { ...record };
  }

  downloadFile(teacherUid, fileId) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const id = assertSafeIdentifier(fileId, 'fileId');
    const state = this._loadIndex();
    const meta = state.files[id];
    if (!meta || meta.teacherUid !== uid) {
      const err = new Error(`Mock Drive file '${id}' not found.`);
      err.statusCode = 404;
      throw err;
    }
    const safeStored = assertSafeIdentifier(meta.storedFile, 'storedFile');
    const targetPath = resolveInsideSandbox(this.filesDir, this.env, safeStored);
    if (!fs.existsSync(targetPath)) {
      const err = new Error(`Mock Drive binary for '${id}' is missing.`);
      err.statusCode = 404;
      throw err;
    }
    const buffer = fs.readFileSync(targetPath);
    return { metadata: { ...meta }, buffer };
  }

  listFiles(teacherUid, { folderId = null } = {}) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const safeFolderId = folderId ? assertSafeIdentifier(folderId, 'folderId') : null;
    const state = this._loadIndex();
    return Object.values(state.files).filter((f) => {
      if (f.teacherUid !== uid) return false;
      if (safeFolderId && f.folderId !== safeFolderId) return false;
      return true;
    });
  }

  listFolders(teacherUid) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const state = this._loadIndex();
    return Object.values(state.folders)
      .filter((f) => f.teacherUid === uid && !f.trashed)
      .map((f) => ({ ...f }));
  }

  listAllFiles(teacherUid) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const state = this._loadIndex();
    return Object.values(state.files)
      .filter((f) => f.teacherUid === uid && !f.trashed)
      .map((f) => ({ ...f }));
  }

  deleteFile(teacherUid, fileId) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const id = assertSafeIdentifier(fileId, 'fileId');
    const state = this._loadIndex();
    const meta = state.files[id];
    if (!meta || meta.teacherUid !== uid) {
      return { deleted: false, id };
    }
    const safeStored = assertSafeIdentifier(meta.storedFile, 'storedFile');
    const targetPath = resolveInsideSandbox(this.filesDir, this.env, safeStored);
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    delete state.files[id];
    this._saveIndex(state);
    return { deleted: true, id };
  }

  findFolderByName(parentFolderId, folderName, teacherUid = null) {
    assertDemoOrTestRuntime(this.env);
    const parentId = parentFolderId ? assertSafeIdentifier(parentFolderId, 'parentFolderId') : null;
    const displayName = validateMockDisplayName(folderName);
    const state = this._loadIndex();
    const match = Object.values(state.folders).find((f) => {
      if (teacherUid && f.teacherUid !== teacherUid) return false;
      if (parentId && f.parentFolderId && f.parentFolderId !== parentId) return false;
      return f.name === displayName;
    });
    return match ? { ...match } : null;
  }

  getEntryMetadata(entryId) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(entryId, 'entryId');
    const state = this._loadIndex();
    if (state.folders[id]) {
      return { ...state.folders[id], trashed: Boolean(state.folders[id].trashed) };
    }
    if (state.files[id]) {
      return { ...state.files[id], trashed: Boolean(state.files[id].trashed) };
    }
    return null;
  }

  moveEntry(entryId, newParentId) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(entryId, 'entryId');
    const targetParent = assertSafeIdentifier(newParentId, 'newParentId');
    const state = this._loadIndex();
    const nowIso = new Date().toISOString();
    if (state.folders[id]) {
      state.folders[id] = { ...state.folders[id], parentFolderId: targetParent, updatedAt: nowIso };
      this._saveIndex(state);
      return { ...state.folders[id] };
    }
    if (state.files[id]) {
      state.files[id] = { ...state.files[id], folderId: targetParent, updatedTime: nowIso };
      this._saveIndex(state);
      return { ...state.files[id] };
    }
    const err = new Error(`Mock Drive entry '${id}' not found.`);
    err.statusCode = 404;
    throw err;
  }

  trashEntry(entryId) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(entryId, 'entryId');
    const state = this._loadIndex();
    const nowIso = new Date().toISOString();
    if (state.folders[id]) {
      state.folders[id] = { ...state.folders[id], trashed: true, updatedAt: nowIso };
      this._saveIndex(state);
      return { ...state.folders[id] };
    }
    if (state.files[id]) {
      state.files[id] = { ...state.files[id], trashed: true, updatedTime: nowIso };
      this._saveIndex(state);
      return { ...state.files[id] };
    }
    const err = new Error(`Mock Drive entry '${id}' not found.`);
    err.statusCode = 404;
    throw err;
  }

  renameEntry(entryId, newName) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(entryId, 'entryId');
    const displayName = validateMockDisplayName(newName);
    const state = this._loadIndex();
    const nowIso = new Date().toISOString();
    if (state.folders[id]) {
      state.folders[id] = { ...state.folders[id], name: displayName, updatedAt: nowIso };
      this._saveIndex(state);
      return { ...state.folders[id] };
    }
    if (state.files[id]) {
      state.files[id] = { ...state.files[id], name: displayName, updatedTime: nowIso };
      this._saveIndex(state);
      return { ...state.files[id] };
    }
    const err = new Error(`Mock Drive entry '${id}' not found.`);
    err.statusCode = 404;
    throw err;
  }

  downloadByFileId(fileId) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(fileId, 'fileId');
    const state = this._loadIndex();
    const meta = state.files[id];
    if (!meta) {
      const err = new Error(`Mock Drive file '${id}' not found.`);
      err.statusCode = 404;
      throw err;
    }
    const safeStored = assertSafeIdentifier(meta.storedFile, 'storedFile');
    const targetPath = resolveInsideSandbox(this.filesDir, this.env, safeStored);
    if (!fs.existsSync(targetPath)) {
      const err = new Error(`Mock Drive binary for '${id}' is missing.`);
      err.statusCode = 404;
      throw err;
    }
    return { metadata: { ...meta }, buffer: fs.readFileSync(targetPath) };
  }

  listFolderEntries(folderId) {
    assertDemoOrTestRuntime(this.env);
    const safeFolderId = assertSafeIdentifier(folderId, 'folderId');
    const state = this._loadIndex();
    return Object.values(state.files)
      .filter((f) => f.folderId === safeFolderId && !f.trashed)
      .map((f) => ({ ...f }));
  }

  seedSamplePdf(teacherUid, { fileId, fileName, folderId = null, description = 'Synthetic demo sample PDF' } = {}) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(fileId, 'fileId');
    const state = this._loadIndex();
    if (state.files[id]) {
      return { created: false, file: state.files[id] };
    }
    const pdfBuffer = fs.readFileSync(DEMO_SAMPLE_PDF_PATH);
    const file = this.uploadFile(teacherUid, {
      fileId: id,
      fileName: fileName || 'demo_sample.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
      folderId,
      description
    });
    return { created: true, file };
  }

  /**
   * Isolated offline resumable upload session simulation (Batch 10.7B.1).
   * Stores partial chunks strictly inside sandbox tmp directory; never calls network.
   */
  createResumableSession(teacherUid, { folderId, fileName, mimeType, fileSize } = {}) {
    assertDemoOrTestRuntime(this.env);
    const cleanSize = Number(fileSize);
    if (!Number.isSafeInteger(cleanSize) || cleanSize <= 0 || cleanSize > MAX_MOCK_FILE_BYTES) {
      const err = new Error(`Mock Drive session size invalid (${cleanSize}).`);
      err.statusCode = 400;
      throw err;
    }
    if (!this._resumableSessions) this._resumableSessions = new Map();
    const sessionId = `mock_sess_${crypto.randomBytes(12).toString('hex')}`;
    const sessionUri = `mock-resumable://sessions/${sessionId}`;
    const safeStored = assertSafeIdentifier(`${sessionId}.part`, 'sessionPart');
    const partPath = resolveInsideSandbox(this.filesDir, this.env, safeStored);
    fs.writeFileSync(partPath, Buffer.alloc(0));
    this._resumableSessions.set(sessionUri, {
      sessionId,
      sessionUri,
      teacherUid,
      folderId: folderId || null,
      fileName: validateMockDisplayName(fileName || 'upload.pdf'),
      mimeType: mimeType || 'application/pdf',
      totalSize: cleanSize,
      confirmedOffset: 0,
      partPath,
      status: 'active',
      file: null
    });
    return { sessionUri };
  }

  uploadResumableChunk({ sessionUri, chunkBuffer, startOffset, totalSize }) {
    assertDemoOrTestRuntime(this.env);
    const sess = this._resumableSessions?.get(sessionUri);
    if (!sess || sess.status === 'cancelled' || sess.status === 'expired') {
      const err = new Error('Mock resumable session expired or cancelled.');
      err.statusCode = 410;
      throw err;
    }
    if (Number(startOffset) !== sess.confirmedOffset) {
      return { status: 'incomplete', confirmedOffset: sess.confirmedOffset };
    }
    const endOffset = startOffset + chunkBuffer.length;
    if (endOffset > Number(totalSize)) {
      const err = new Error('Chunk exceeds declared mock session total size.');
      err.statusCode = 400;
      throw err;
    }
    fs.appendFileSync(sess.partPath, chunkBuffer);
    // Re-check cancellation AFTER disk append before updating offset or committing file
    if (sess.status === 'cancelled' || sess.status === 'expired') {
      try { if (fs.existsSync(sess.partPath)) fs.unlinkSync(sess.partPath); } catch { /* ignore */ }
      const err = new Error('Mock resumable session cancelled.');
      err.statusCode = 410;
      throw err;
    }
    sess.confirmedOffset = endOffset;
    if (endOffset === sess.totalSize) {
      const finalBuf = fs.readFileSync(sess.partPath);
      // Final atomic guard: NEVER commit file to metadata.json if cancelled concurrently
      if (sess.status === 'cancelled' || sess.status === 'expired') {
        try { if (fs.existsSync(sess.partPath)) fs.unlinkSync(sess.partPath); } catch { /* ignore */ }
        const err = new Error('Mock resumable session cancelled before file commit.');
        err.statusCode = 410;
        throw err;
      }
      const uploaded = this.uploadFile(sess.teacherUid, {
        fileName: sess.fileName,
        mimeType: sess.mimeType,
        buffer: finalBuf,
        folderId: sess.folderId
      });
      try { fs.unlinkSync(sess.partPath); } catch { /* ignore */ }
      if (sess.status === 'cancelled' || sess.status === 'expired') {
        // Cancelled during uploadFile — immediately remove this session-exclusive uncommitted file!
        this.deleteUncommittedFile(uploaded.id);
        const err = new Error('Mock resumable session cancelled during file commit.');
        err.statusCode = 410;
        throw err;
      }
      sess.status = 'complete';
      sess.file = { id: uploaded.id, name: uploaded.name, mimeType: uploaded.mimeType, size: uploaded.size };
      return { status: 'complete', confirmedOffset: sess.totalSize, file: sess.file };
    }
    return { status: 'incomplete', confirmedOffset: sess.confirmedOffset };
  }

  /**
   * Removes a session-exclusive uncommitted mock Drive file (.bin + index entry).
   * ONLY called by cancelSession/uploadChunk orphan reconciliation — NEVER for
   * pre-existing files or completed academic resources.
   */
  deleteUncommittedFile(fileId) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(fileId, 'fileId');
    const state = this._loadIndex();
    const meta = state.files[id];
    if (!meta) return { deleted: false };
    try {
      const safeStored = assertSafeIdentifier(meta.storedFile, 'storedFile');
      const targetPath = resolveInsideSandbox(this.filesDir, this.env, safeStored);
      if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
    } catch {
      // ignore missing binary
    }
    delete state.files[id];
    this._saveIndex(state);
    return { deleted: true, id };
  }

  getResumableSessionStatus({ sessionUri }) {
    assertDemoOrTestRuntime(this.env);
    const sess = this._resumableSessions?.get(sessionUri);
    if (!sess || sess.status === 'cancelled' || sess.status === 'expired') {
      return { status: 'expired', confirmedOffset: 0 };
    }
    if (sess.status === 'complete') {
      return { status: 'complete', confirmedOffset: sess.totalSize, file: sess.file };
    }
    return { status: 'incomplete', confirmedOffset: sess.confirmedOffset };
  }

  cancelResumableSession({ sessionUri }) {
    assertDemoOrTestRuntime(this.env);
    const sess = this._resumableSessions?.get(sessionUri);
    if (!sess) return { cancelled: false };
    const createdOrphanId = sess.status === 'complete' ? (sess.file?.id || null) : null;
    sess.status = 'cancelled';
    if (fs.existsSync(sess.partPath)) {
      try { fs.unlinkSync(sess.partPath); } catch { /* ignore */ }
    }
    return { cancelled: true, createdOrphanId };
  }

  openDownloadStream(driveFileId, { rangeHeader = null } = {}) {
    assertDemoOrTestRuntime(this.env);
    const { metadata, buffer } = this.downloadByFileId(driveFileId);
    const total = buffer.length;
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
      if (!m) {
        const err = new Error('Range Not Satisfiable');
        err.statusCode = 416;
        err.code = 'RANGE_NOT_SATISFIABLE';
        throw err;
      }
      const start = m[1] === '' ? Math.max(0, total - Number(m[2])) : Number(m[1]);
      const end = m[2] === '' || m[1] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
      if (start >= total || start > end) {
        const err = new Error('Range Not Satisfiable');
        err.statusCode = 416;
        err.code = 'RANGE_NOT_SATISFIABLE';
        err.contentRange = `bytes */${total}`;
        throw err;
      }
      const slice = buffer.subarray(start, end + 1);
      return {
        buffer: slice,
        statusCode: 206,
        contentType: metadata.mimeType || 'application/octet-stream',
        contentLength: slice.length,
        contentRange: `bytes ${start}-${end}/${total}`,
        acceptRanges: 'bytes'
      };
    }
    return {
      buffer,
      statusCode: 200,
      contentType: metadata.mimeType || 'application/octet-stream',
      contentLength: total,
      contentRange: null,
      acceptRanges: 'bytes'
    };
  }

  /**
   * Safely cleans expired, abandoned resumable upload `.part` files inside the sandbox.
   * Never touches committed files in metadata.json, active in-memory sessions,
   * or `.part` files newer than `maxAgeMs`.
   */
  cleanupExpiredPartFiles({
    maxAgeMs = 24 * 60 * 60 * 1000,
    nowMs = Date.now(),
    dryRun = false,
    maxDelete = 50,
    isProtectedSessionFn = null
  } = {}) {
    assertDemoOrTestRuntime(this.env);
    if (this._cleanupInFlight) {
      return {
        dryRun,
        skippedBusy: true,
        scanned: 0,
        eligibleCount: 0,
        removedCount: 0,
        skippedProtected: 0,
        candidates: [],
        removed: []
      };
    }
    this._cleanupInFlight = true;
    try {
      const safeMaxAge = Math.max(0, Number(maxAgeMs) || 0);
      const safeMaxDelete = Math.max(1, Math.min(Number(maxDelete) || 50, 500));
      const activePartNames = new Set();
      if (this._resumableSessions) {
        for (const sess of this._resumableSessions.values()) {
          if (sess?.partPath && (sess.status === 'active' || sess.status === 'finalizing' || sess.status === 'recovery_required')) {
            activePartNames.add(path.basename(sess.partPath));
          }
        }
      }
      const state = this._loadIndex();
      const committedFiles = new Set(Object.values(state.files).map((f) => f?.storedFile).filter(Boolean));
      const entries = fs.existsSync(this.filesDir) ? fs.readdirSync(this.filesDir) : [];
      const candidates = [];
      const removed = [];
      let skippedProtected = 0;

      for (const name of entries) {
        if (!/^mock_sess_[a-f0-9]+\.part$/.test(name)) continue;
        const sessionId = name.replace(/\.part$/, '');
        if (activePartNames.has(name) || committedFiles.has(name)) {
          skippedProtected++;
          continue;
        }
        if (typeof isProtectedSessionFn === 'function') {
          try {
            if (isProtectedSessionFn(sessionId, name)) {
              skippedProtected++;
              continue;
            }
          } catch {
            // Fail closed: preserve file if eligibility check throws
            skippedProtected++;
            continue;
          }
        }
        const full = resolveInsideSandbox(this.filesDir, this.env, name);
        let lstat;
        try {
          lstat = fs.lstatSync(full);
        } catch {
          continue;
        }
        // Reject symlinks and non-regular files
        if (!lstat.isFile() || lstat.isSymbolicLink()) {
          skippedProtected++;
          continue;
        }
        if (nowMs - lstat.mtimeMs < safeMaxAge) continue;
        candidates.push({ name, size: lstat.size, ageMs: nowMs - lstat.mtimeMs });
        if (candidates.length > safeMaxDelete) break;
        if (!dryRun && removed.length < safeMaxDelete) {
          // Revalidate right before unlink (active session guard)
          if (this._resumableSessions) {
            let becameActive = false;
            for (const sess of this._resumableSessions.values()) {
              if (sess?.partPath && path.basename(sess.partPath) === name && sess.status !== 'cancelled' && sess.status !== 'expired') {
                becameActive = true;
                break;
              }
            }
            if (becameActive) {
              skippedProtected++;
              continue;
            }
          }
          fs.unlinkSync(full);
          removed.push(name);
        }
      }
      return {
        dryRun,
        skippedBusy: false,
        scanned: entries.length,
        eligibleCount: candidates.length,
        removedCount: removed.length,
        skippedProtected,
        candidates,
        removed
      };
    } finally {
      this._cleanupInFlight = false;
    }
  }

  /**
   * Ensures realistic, isolated synthetic "Personal Google Drive" fixtures exist
   * separately from the Sangam coursework hierarchy for the offline demo Picker.
   * Never alters existing coursework folders or files.
   */
  ensurePersonalDriveFixtures(teacherUid) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const state = this._loadIndex();
    if (!state.personalFiles) state.personalFiles = {};

    const buildSamplePdf = (title, body) => Buffer.from(
      `%PDF-1.4\n` +
      `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n` +
      `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n` +
      `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n` +
      `4 0 obj << /Length ${String(60 + title.length + body.length)} >> stream\n` +
      `BT /F1 18 Tf 60 720 Td (${title}) Tj 0 -32 Td /F1 12 Tf (${body}) Tj ET\n` +
      `endstream endobj\n` +
      `5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n` +
      `trailer << /Root 1 0 R >>\n%%EOF\n`,
      'utf8'
    );

    const fixtureDefs = [
      {
        id: 'mock_personal_dsa_notes_001',
        name: 'Data Structures Notes.pdf',
        mimeType: 'application/pdf',
        canCopy: true,
        location: 'Personal Documents',
        makeBuffer: () => buildSamplePdf('Data Structures Notes', 'Synthetic Personal Drive PDF - Trees, Heaps, Graphs.')
      },
      {
        id: 'mock_personal_dbms_ref_002',
        name: 'Database Reference Guide.pdf',
        mimeType: 'application/pdf',
        canCopy: true,
        location: 'Personal Documents',
        makeBuffer: () => buildSamplePdf('Database Reference Guide', 'Synthetic Personal Drive PDF - Normalization & Indexing.')
      },
      {
        id: 'mock_personal_algo_prac_003',
        name: 'Algorithms Practice.pdf',
        mimeType: 'application/pdf',
        canCopy: true,
        location: 'Personal Documents',
        makeBuffer: () => buildSamplePdf('Algorithms Practice', 'Synthetic Personal Drive PDF - Dynamic Programming Problems.')
      },
      {
        id: 'mock_personal_sem_qbank_004',
        name: 'Semester Question Bank.pdf',
        mimeType: 'application/pdf',
        canCopy: true,
        location: 'Personal Documents',
        makeBuffer: () => buildSamplePdf('Semester Question Bank', 'Synthetic Personal Drive PDF - Past Exam Questions.')
      },
      {
        id: 'mock_personal_50mib_005',
        name: 'Large Lecture Archive 50MiB.pdf',
        mimeType: 'application/pdf',
        canCopy: true,
        location: 'Personal Documents',
        sizeOverride: MAX_MOCK_FILE_BYTES,
        makeBuffer: () => {
          const head = buildSamplePdf('Large Lecture Archive 50 MiB', 'Exact 52,428,800 byte synthetic personal Drive PDF.');
          const eof = Buffer.from('\n%%EOF\n', 'utf8');
          const out = Buffer.alloc(MAX_MOCK_FILE_BYTES, 0x20);
          const headWithoutEof = head.subarray(0, head.length - 7);
          headWithoutEof.copy(out, 0);
          out.write('\n% SANGAM-DEMO-50MIB-PADDING\n', headWithoutEof.length, 'utf8');
          eof.copy(out, MAX_MOCK_FILE_BYTES - eof.length);
          return out;
        }
      },
      {
        id: 'mock_personal_oversized_006',
        name: 'Oversized Research Volume.pdf',
        mimeType: 'application/pdf',
        canCopy: true,
        location: 'Personal Documents',
        sizeOverride: MAX_MOCK_FILE_BYTES + 1,
        metadataOnly: true
      },
      {
        id: 'mock_personal_unsupported_007',
        name: 'Lab Dataset.xlsx',
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        canCopy: true,
        location: 'Personal Documents',
        sizeOverride: 48_120,
        metadataOnly: true
      },
      {
        id: 'mock_personal_restricted_008',
        name: 'Restricted Department Memo.pdf',
        mimeType: 'application/pdf',
        canCopy: false,
        location: 'Shared with me',
        makeBuffer: () => buildSamplePdf('Restricted Department Memo', 'Synthetic PDF with canCopy=false restriction.')
      }
    ];

    const nowIso = new Date().toISOString();
    let changed = false;
    for (const def of fixtureDefs) {
      if (state.personalFiles[def.id]) continue;
      let storedFile = null;
      let size = def.sizeOverride || 0;
      if (!def.metadataOnly && typeof def.makeBuffer === 'function') {
        const buf = def.makeBuffer();
        storedFile = `${def.id}.bin`;
        const targetPath = resolveInsideSandbox(this.filesDir, this.env, storedFile);
        fs.writeFileSync(targetPath, buf);
        size = buf.length;
      }
      state.personalFiles[def.id] = {
        id: def.id,
        name: def.name,
        teacherUid: uid,
        location: def.location || 'Personal Documents',
        mimeType: def.mimeType,
        size,
        canCopy: def.canCopy !== false,
        storedFile,
        trashed: false,
        isPersonalFixture: true,
        createdTime: nowIso,
        updatedTime: nowIso,
        mockOnly: true
      };
      changed = true;
    }

    if (changed) {
      this._saveIndex(state);
    }
    return this.listPersonalDriveFiles(uid);
  }

  listPersonalDriveFiles(teacherUid) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const state = this._loadIndex();
    return Object.values(state.personalFiles || {})
      .filter((f) => f.teacherUid === uid && !f.trashed)
      .map((f) => ({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        size: Number(f.size || 0),
        location: f.location || 'Personal Documents',
        capabilities: { canCopy: f.canCopy !== false },
        trashed: Boolean(f.trashed),
        isPersonalFixture: true,
        modifiedTime: f.updatedTime || f.createdTime,
        mockOnly: true
      }));
  }

  getImportSourceMetadata(fileId) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(fileId, 'fileId');
    const state = this._loadIndex();
    const p = state.personalFiles?.[id];
    if (p) {
      return {
        id: p.id,
        name: p.name,
        mimeType: p.mimeType,
        size: Number(p.size || 0),
        trashed: Boolean(p.trashed),
        exists: true,
        parents: [],
        capabilities: { canCopy: p.canCopy !== false },
        isPersonalFixture: true,
        teacherUid: p.teacherUid,
        ownerEmail: state.connections?.[p.teacherUid]?.accountEmail || null,
        storedFile: p.storedFile || null,
        createdTime: p.createdTime,
        modifiedTime: p.updatedTime || p.createdTime
      };
    }
    const f = state.files?.[id];
    if (f) {
      return {
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        size: Number(f.size || 0),
        trashed: Boolean(f.trashed),
        exists: true,
        parents: f.folderId ? [f.folderId] : [],
        capabilities: { canCopy: true },
        isPersonalFixture: false,
        teacherUid: f.teacherUid,
        ownerEmail: state.connections?.[f.teacherUid]?.accountEmail || null,
        storedFile: f.storedFile || null,
        createdTime: f.createdTime,
        modifiedTime: f.updatedTime || f.createdTime
      };
    }
    return null;
  }

  readFilePrefixBytes(fileId, maxBytes = 16) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(fileId, 'fileId');
    const state = this._loadIndex();
    const meta = state.personalFiles?.[id] || state.files?.[id];
    if (!meta || !meta.storedFile) return null;
    const safeStored = assertSafeIdentifier(meta.storedFile, 'storedFile');
    const targetPath = resolveInsideSandbox(this.filesDir, this.env, safeStored);
    if (!fs.existsSync(targetPath)) return null;
    const fd = fs.openSync(targetPath, 'r');
    try {
      const len = Math.max(1, Math.min(Number(maxBytes) || 16, 1024));
      const buf = Buffer.alloc(len);
      const read = fs.readSync(fd, buf, 0, len, 0);
      return buf.subarray(0, read);
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Performs a true independent file copy within Mock Drive.
   * Source file remains untouched; copy gets a brand-new ID and independent `.bin` blob.
   */
  copyFile({ teacherUid, sourceFileId, destinationFolderId = null, newName = null, description = '' }) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const srcId = assertSafeIdentifier(sourceFileId, 'sourceFileId');
    const destFolder = destinationFolderId ? assertSafeIdentifier(destinationFolderId, 'destinationFolderId') : null;
    const state = this._loadIndex();
    const src = state.personalFiles?.[srcId] || state.files?.[srcId];
    if (!src || src.trashed) {
      const err = new Error(`Mock Drive source file '${srcId}' not found or trashed.`);
      err.statusCode = 404;
      err.code = 'SOURCE_NOT_FOUND';
      throw err;
    }
    if (src.teacherUid && src.teacherUid !== uid) {
      const err = new Error('Forbidden: Source file belongs to another account.');
      err.statusCode = 403;
      err.code = 'CROSS_ACCOUNT_FORBIDDEN';
      throw err;
    }
    if (src.canCopy === false) {
      const err = new Error('Forbidden: Source file cannot be copied.');
      err.statusCode = 403;
      err.code = 'FILE_COPY_RESTRICTED';
      throw err;
    }
    if (!src.storedFile) {
      const err = new Error('Mock Drive source file content is unavailable.');
      err.statusCode = 404;
      err.code = 'SOURCE_CONTENT_MISSING';
      throw err;
    }
    const safeSrcStored = assertSafeIdentifier(src.storedFile, 'storedFile');
    const srcPath = resolveInsideSandbox(this.filesDir, this.env, safeSrcStored);
    if (!fs.existsSync(srcPath)) {
      const err = new Error(`Mock Drive binary for '${srcId}' is missing.`);
      err.statusCode = 404;
      err.code = 'SOURCE_CONTENT_MISSING';
      throw err;
    }
    const displayName = validateMockDisplayName(newName || src.name);
    const newId = `mock_file_${crypto.randomBytes(6).toString('hex')}`;
    const newStored = `${newId}.bin`;
    const destPath = resolveInsideSandbox(this.filesDir, this.env, newStored);
    fs.copyFileSync(srcPath, destPath);
    const stat = fs.statSync(destPath);
    const nowIso = new Date().toISOString();
    const record = {
      id: newId,
      name: displayName,
      teacherUid: uid,
      folderId: destFolder,
      mimeType: String(src.mimeType || 'application/pdf'),
      size: stat.size,
      description: String(description || `Sangam independent copy: ${displayName}`),
      storedFile: newStored,
      createdTime: nowIso,
      updatedTime: nowIso,
      mockOnly: true
    };
    state.files[newId] = record;
    this._saveIndex(state);
    return { ...record, parents: destFolder ? [destFolder] : [] };
  }

  editPersonalFile(teacherUid, fileId, { name = null, appendText = null } = {}) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const id = assertSafeIdentifier(fileId, 'fileId');
    const state = this._loadIndex();
    const item = state.personalFiles?.[id];
    if (!item || item.teacherUid !== uid) {
      const err = new Error(`Personal fixture '${id}' not found.`);
      err.statusCode = 404;
      throw err;
    }
    if (name) item.name = validateMockDisplayName(name);
    if (appendText && item.storedFile) {
      const targetPath = resolveInsideSandbox(this.filesDir, this.env, assertSafeIdentifier(item.storedFile, 'storedFile'));
      if (fs.existsSync(targetPath)) {
        fs.appendFileSync(targetPath, Buffer.from(String(appendText), 'utf8'));
        item.size = fs.statSync(targetPath).size;
      }
    }
    item.updatedTime = new Date().toISOString();
    this._saveIndex(state);
    return { ...item };
  }

  trashPersonalFile(teacherUid, fileId) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const id = assertSafeIdentifier(fileId, 'fileId');
    const state = this._loadIndex();
    const item = state.personalFiles?.[id];
    if (!item || item.teacherUid !== uid) return { trashed: false };
    item.trashed = true;
    item.updatedTime = new Date().toISOString();
    this._saveIndex(state);
    return { trashed: true, id };
  }

  clearAll() {
    assertDemoOrTestRuntime(this.env);
    const safeRoot = assertSandboxRoot(this.rootDir, this.env);
    if (fs.existsSync(safeRoot)) {
      fs.rmSync(safeRoot, { recursive: true, force: true });
    }
    fs.mkdirSync(this.filesDir, { recursive: true });
  }
}

export default MockGoogleDriveAdapter;
