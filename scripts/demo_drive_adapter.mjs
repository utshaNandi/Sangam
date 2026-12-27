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
import { assertValidDemoBackendConfig } from '../server/config/firebaseAdmin.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_MOCK_DRIVE_ROOT = path.resolve(__dirname, '..', '.emulator-data', 'mock-drive');
export const DEMO_SAMPLE_PDF_PATH = path.resolve(__dirname, 'fixtures', 'demo_sample.pdf');
const INDEX_FILE_NAME = 'metadata.json';
const MAX_MOCK_FILE_BYTES = 15 * 1024 * 1024; // 15 MB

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
  let decoded = raw;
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
 * Sanitizes a user-supplied display filename into a safe basename with no path separators or traversal.
 */
export function sanitizeMockFileName(rawName) {
  const value = String(rawName || '').trim();
  if (!value) {
    throw new Error('MOCK DRIVE SECURITY ERROR: File name is required.');
  }
  let decoded = value;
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
      files: parsed?.files || {}
    };
  }

  _saveIndex(state) {
    fs.mkdirSync(this.rootDir, { recursive: true });
    fs.writeFileSync(this.indexPath, JSON.stringify(state, null, 2), 'utf8');
  }

  connect(teacherUid, { accountEmail, accountName = '' } = {}) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const state = this._loadIndex();
    const nowIso = new Date().toISOString();
    const record = {
      facultyUid: uid,
      provider: 'google',
      accountEmail: String(accountEmail || `${uid}@sangam-demo.example.edu`),
      accountName: String(accountName || 'Demo Faculty (Mock Drive)'),
      status: 'connected',
      mockOnly: true,
      connectedAt: state.connections[uid]?.connectedAt || nowIso,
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
    delete state.connections[uid];
    this._saveIndex(state);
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

  createFolder(teacherUid, folderName, { folderId = null, parentFolderId = null } = {}) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const safeName = sanitizeMockFileName(folderName);
    const id = folderId
      ? assertSafeIdentifier(folderId, 'folderId')
      : `mock_folder_${crypto.randomBytes(6).toString('hex')}`;
    const parentId = parentFolderId ? assertSafeIdentifier(parentFolderId, 'parentFolderId') : null;

    const state = this._loadIndex();
    const nowIso = new Date().toISOString();
    const folder = {
      id,
      name: safeName,
      teacherUid: uid,
      parentFolderId: parentId,
      mimeType: 'application/vnd.google-apps.folder',
      createdAt: state.folders[id]?.createdAt || nowIso,
      updatedAt: nowIso,
      mockOnly: true
    };
    state.folders[id] = folder;
    this._saveIndex(state);
    return folder;
  }

  uploadFile(teacherUid, { fileId = null, fileName, mimeType = 'application/pdf', buffer, folderId = null, description = '' } = {}) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const safeName = sanitizeMockFileName(fileName);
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
      name: safeName,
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
      .filter((f) => f.teacherUid === uid)
      .map((f) => ({ ...f }));
  }

  listAllFiles(teacherUid) {
    assertDemoOrTestRuntime(this.env);
    const uid = assertSafeIdentifier(teacherUid, 'teacherUid');
    const state = this._loadIndex();
    return Object.values(state.files)
      .filter((f) => f.teacherUid === uid)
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
    const safeName = sanitizeMockFileName(folderName);
    const state = this._loadIndex();
    const match = Object.values(state.folders).find((f) => {
      if (teacherUid && f.teacherUid !== teacherUid) return false;
      if (parentId && f.parentFolderId && f.parentFolderId !== parentId) return false;
      return f.name === safeName;
    });
    return match ? { ...match } : null;
  }

  getEntryMetadata(entryId) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(entryId, 'entryId');
    const state = this._loadIndex();
    if (state.folders[id]) {
      return { ...state.folders[id], trashed: false };
    }
    if (state.files[id]) {
      return { ...state.files[id], trashed: false };
    }
    return null;
  }

  renameEntry(entryId, newName) {
    assertDemoOrTestRuntime(this.env);
    const id = assertSafeIdentifier(entryId, 'entryId');
    const safeName = sanitizeMockFileName(newName);
    const state = this._loadIndex();
    const nowIso = new Date().toISOString();
    if (state.folders[id]) {
      state.folders[id] = { ...state.folders[id], name: safeName, updatedAt: nowIso };
      this._saveIndex(state);
      return { ...state.folders[id] };
    }
    if (state.files[id]) {
      state.files[id] = { ...state.files[id], name: safeName, updatedTime: nowIso };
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
      .filter((f) => f.folderId === safeFolderId)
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
