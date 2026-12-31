import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockGoogleDriveAdapter } from '../scripts/demo_drive_adapter.mjs';
import { driveSyncCache } from '../server/services/driveSyncCache.js';
import {
  DriveImportService,
  DRIVE_FILE_SCOPE,
  IMPORT_MAX_BYTES,
  resolveUniqueImportName
} from '../server/services/driveImportService.js';

function createMemoryDb(seed = {}) {
  const cols = new Map();
  for (const [name, docs] of Object.entries(seed)) {
    const m = new Map();
    for (const [id, data] of Object.entries(docs)) m.set(id, structuredClone(data));
    cols.set(name, m);
  }
  const getCol = (name) => {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name);
  };
  const makeSnap = (id, data) => ({
    id,
    exists: data !== undefined,
    data: () => (data === undefined ? undefined : structuredClone(data))
  });
  const makeQuery = (name, filters = []) => ({
    where(field, op, val) { return makeQuery(name, [...filters, { field, op, val }]); },
    async get() {
      const m = getCol(name);
      const docs = [];
      for (const [id, data] of m.entries()) {
        if (filters.every(({ field, op, val }) => (op === '==' ? data?.[field] === val : false))) {
          docs.push(makeSnap(id, data));
        }
      }
      return { empty: docs.length === 0, size: docs.length, docs };
    }
  });
  return {
    _cols: cols,
    _failNextJobComplete: false,
    collection(name) {
      return {
        where(field, op, val) { return makeQuery(name, [{ field, op, val }]); },
        doc(id) {
          return {
            id,
            async get() { return makeSnap(id, getCol(name).get(id)); },
            async set(data, opts = {}) {
              if (name === 'drive_import_jobs' && data?.status === 'completed' && this._shouldFail) {
                throw new Error('Injected Firestore failure');
              }
              const m = getCol(name);
              if (opts.merge && m.has(id)) m.set(id, { ...m.get(id), ...structuredClone(data) });
              else m.set(id, structuredClone(data));
            }
          };
        }
      };
    }
  };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createBaseDb() {
  return createMemoryDb({
    users: {
      t1: { role: 'faculty', status: 'active', authorized: true, institution: 'DEMO_INST', email: 't1@example.edu' },
      t2: { role: 'faculty', status: 'active', authorized: true, institution: 'DEMO_INST', email: 't2@example.edu' },
      stu1: { role: 'student', status: 'active', authorized: true, institution: 'DEMO_INST', email: 'stu1@example.edu' },
      disc: { role: 'faculty', status: 'active', authorized: true, institution: 'DEMO_INST', email: 'disc@example.edu' }
    },
    drive_folders: {
      cs201: { teacherUid: 't1', folderCategory: 'SYSTEM_SUBJECT' },
      custom_1: { teacherUid: 't1', folderCategory: 'USER_CREATED' },
      priv_subs: { teacherUid: 't1', folderCategory: 'PRIVATE_SUBMISSION' }
    },
    private_submission_file_refs: {
      priv_file_999: { teacherUid: 't1', assignmentId: 'asg_1', studentUid: 'stu1' }
    }
  });
}

function createFakeProdDrive() {
  const files = new Map([
    ['src_pdf_1', { id: 'src_pdf_1', name: 'Notes.pdf', mimeType: 'application/pdf', size: 64, trashed: false, parents: ['personal_dir'], capabilities: { canCopy: true }, content: Buffer.from('%PDF-1.4\nnotes body\n%%EOF\n') }],
    ['src_empty', { id: 'src_empty', name: 'Empty.pdf', mimeType: 'application/pdf', size: 0, trashed: false, parents: [], capabilities: { canCopy: true }, content: Buffer.alloc(0) }],
    ['src_trashed', { id: 'src_trashed', name: 'Old.pdf', mimeType: 'application/pdf', size: 64, trashed: true, parents: [], capabilities: { canCopy: true }, content: Buffer.from('%PDF-1.4\n%%EOF\n') }],
    ['src_shortcut', { id: 'src_shortcut', name: 'Link.pdf', mimeType: 'application/vnd.google-apps.shortcut', size: 64, trashed: false, parents: [], capabilities: { canCopy: true }, shortcutDetails: { targetId: 'priv_file_999' } }],
    ['src_bad_sig', { id: 'src_bad_sig', name: 'Fake.pdf', mimeType: 'application/pdf', size: 32, trashed: false, parents: [], capabilities: { canCopy: true }, content: Buffer.from('NOT_A_REAL_PDF_FILE_HEADER') }],
    ['src_xlsx', { id: 'src_xlsx', name: 'Sheet.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', size: 100, trashed: false, parents: [], capabilities: { canCopy: true } }],
    ['src_nocopy', { id: 'src_nocopy', name: 'Locked.pdf', mimeType: 'application/pdf', size: 64, trashed: false, parents: [], capabilities: { canCopy: false }, content: Buffer.from('%PDF-1.4\n%%EOF\n') }],
    ['src_big', { id: 'src_big', name: 'Huge.pdf', mimeType: 'application/pdf', size: IMPORT_MAX_BYTES + 1, trashed: false, parents: [], capabilities: { canCopy: true }, content: Buffer.from('%PDF-1.4\n%%EOF\n') }],
    ['priv_file_999', { id: 'priv_file_999', name: 'StudentAns.pdf', mimeType: 'application/pdf', size: 64, trashed: false, parents: ['priv_subs'], capabilities: { canCopy: true }, content: Buffer.from('%PDF-1.4\n%%EOF\n') }],
    ['src_50mib', { id: 'src_50mib', name: 'Exact50.pdf', mimeType: 'application/pdf', size: IMPORT_MAX_BYTES, trashed: false, parents: [], capabilities: { canCopy: true }, content: Buffer.from('%PDF-1.4\n50mib\n%%EOF\n') }]
  ]);
  const folders = new Map([
    ['root_t1', { id: 'root_t1', name: 'Sangam coursework', parents: [], trashed: false }],
    ['cs201', { id: 'cs201', name: '[CS201] Data Structures & Algorithms', parents: ['root_t1'], trashed: false }],
    ['custom_1', { id: 'custom_1', name: 'Module 1', parents: ['cs201'], trashed: false }],
    ['priv_subs', { id: 'priv_subs', name: '_Sangam Submissions', parents: ['root_t1'], trashed: false }],
    ['other_dir', { id: 'other_dir', name: 'Foreign', parents: [], trashed: false }]
  ]);
  const folderNames = new Map();
  const jobMap = new Map();
  let copyCalls = 0;
  let seq = 1;

  const isDesc = (entryId, ancId) => {
    let cur = folders.get(entryId) || files.get(entryId);
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.id === ancId) return true;
      const p = cur.parents?.[0];
      cur = p ? folders.get(p) : null;
    }
    return false;
  };

  return {
    get copyCalls() { return copyCalls; },
    _jobMap: jobMap,
    _files: files,
    async getIntegration(uid) {
      if (uid === 't1') return { status: 'connected', googleAccountId: 'g-t1', accountEmail: 't1@example.edu', connectionGeneration: 3, rootFolderId: 'root_t1' };
      if (uid === 't2') return { status: 'connected', googleAccountId: 'g-t2', accountEmail: 't2@example.edu', connectionGeneration: 1, rootFolderId: 'other_dir' };
      return null;
    },
    async getValidAccessToken(uid) {
      if (uid === 'disc') throw new Error('DRIVE_NOT_CONNECTED');
      return `tok-${uid}`;
    },
    async getOrCreateCourseworkFolder(uid) {
      return { id: uid === 't1' ? 'root_t1' : 'other_dir', name: 'Sangam coursework' };
    },
    async isEntryInFolderSubtree(entryId, rootId) { return isDesc(entryId, rootId); },
    async getFileMetadata(id) { return folders.get(id) || files.get(id) || null; },
    async checkFolderSharingExposure(folderId) {
      if (folderId === 'exposed_dir') return { exposed: true };
      return { exposed: false, verifiedPrivate: true };
    },
    customDriveApi: {
      async getImportSourceMetadata(id) { return files.get(id) || null; },
      async readFilePrefixBytes(id) { return files.get(id)?.content?.subarray(0, 16) || null; },
      async listFolderFileNames(destId) { return folderNames.get(destId) || []; },
      async findFileByImportJobId(jobId) { return jobMap.get(jobId) || null; },
      async copyFile({ sourceFileId, destinationFolderId, name, jobId }) {
        copyCalls++;
        const src = files.get(sourceFileId);
        const newId = `copy_${seq++}`;
        const copied = { id: newId, name, mimeType: src.mimeType, size: src.size, parents: [destinationFolderId], modifiedTime: new Date().toISOString() };
        files.set(newId, { ...copied, content: src.content ? Buffer.from(src.content) : Buffer.alloc(0) });
        const names = folderNames.get(destinationFolderId) || [];
        names.push(name);
        folderNames.set(destinationFolderId, names);
        jobMap.set(jobId, copied);
        return copied;
      }
    }
  };
}

test('resolveUniqueImportName prevents overwriting existing files', () => {
  assert.deepEqual(resolveUniqueImportName('Notes.pdf', ['Other.pdf']), { name: 'Notes.pdf', renamedDueToConflict: false });
  assert.deepEqual(resolveUniqueImportName('Notes.pdf', ['notes.pdf']), { name: 'Notes (Copy 1).pdf', renamedDueToConflict: true });
  assert.deepEqual(resolveUniqueImportName('Notes.pdf', ['Notes.pdf', 'Notes (Copy 1).pdf']), { name: 'Notes (Copy 2).pdf', renamedDueToConflict: true });
  assert.throws(() => resolveUniqueImportName('Notes.pdf', ['Notes.pdf'], 'error'), (e) => e.code === 'NAME_CONFLICT' && e.statusCode === 409);
});

test('getPickerConfig preserves drive.file scope and NEVER falls back to mock outside demo mode', async () => {
  const db = createBaseDb();
  const drive = createFakeProdDrive();
  const prodSvc = new DriveImportService({ db, driveService: drive, demoModeOverride: false });

  const oldKey = process.env.GOOGLE_PICKER_API_KEY;
  const oldApp = process.env.GOOGLE_PICKER_APP_ID;
  delete process.env.GOOGLE_PICKER_API_KEY;
  delete process.env.GOOGLE_PICKER_APP_ID;
  try {
    const cfg = await prodSvc.getPickerConfig({ callerUid: 't1' });
    assert.equal(cfg.scope, DRIVE_FILE_SCOPE);
    assert.equal(cfg.isMockDemo, false);
    assert.equal(cfg.configured, false);
    assert.equal(cfg.code, 'GOOGLE_PICKER_NOT_CONFIGURED');
    await assert.rejects(() => prodSvc.listMockPersonalFiles({ callerUid: 't1' }), (e) => e.code === 'MOCK_PICKER_DISABLED' && e.statusCode === 403);
  } finally {
    if (oldKey !== undefined) process.env.GOOGLE_PICKER_API_KEY = oldKey;
    if (oldApp !== undefined) process.env.GOOGLE_PICKER_APP_ID = oldApp;
  }
});

test('importFile enforces full validation matrix, idempotency, conflict naming, and reconciliation', async () => {
  const db = createBaseDb();
  const drive = createFakeProdDrive();
  const svc = new DriveImportService({ db, driveService: drive, demoModeOverride: false });
  driveSyncCache.clear();

  // Rejections
  await assert.rejects(() => svc.importFile({ callerUid: 'stu1', sourceFileId: 'src_pdf_1', operationId: 'op_s' }), (e) => e.statusCode === 403);
  await assert.rejects(() => svc.importFile({ callerUid: 'disc', sourceFileId: 'src_pdf_1', operationId: 'op_d' }), (e) => e.code === 'DRIVE_NOT_CONNECTED');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_pdf_1', operationId: 'op_g', expectedGoogleAccountId: 'wrong-acct' }), (e) => e.code === 'GOOGLE_ACCOUNT_MISMATCH');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_pdf_1', operationId: 'op_gen', expectedConnectionGeneration: 99 }), (e) => e.code === 'CONNECTION_STALE');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_empty', operationId: 'op_1' }), (e) => e.code === 'EMPTY_FILE');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_trashed', operationId: 'op_2' }), (e) => e.code === 'SOURCE_TRASHED');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_shortcut', operationId: 'op_3' }), (e) => e.code === 'SHORTCUT_IMPORT_BLOCKED');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_bad_sig', operationId: 'op_4' }), (e) => e.code === 'INVALID_PDF_SIGNATURE');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_xlsx', operationId: 'op_5' }), (e) => e.code === 'UNSUPPORTED_FILE_TYPE');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_nocopy', operationId: 'op_6' }), (e) => e.code === 'FILE_COPY_RESTRICTED');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_big', operationId: 'op_7' }), (e) => e.code === 'FILE_TOO_LARGE' && e.statusCode === 413);
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'priv_file_999', operationId: 'op_8' }), (e) => e.code === 'PRIVATE_SUBMISSION_FORBIDDEN');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_pdf_1', destinationFolderId: 'priv_subs', operationId: 'op_9' }), (e) => e.code === 'PRIVATE_DESTINATION_FORBIDDEN');
  await assert.rejects(() => svc.importFile({ callerUid: 't1', sourceFileId: 'src_pdf_1', destinationFolderId: 'other_dir', operationId: 'op_10' }), (e) => e.code === 'UNAUTHORIZED_DESTINATION');

  // Valid import into nested custom folder
  const res1 = await svc.importFile({
    callerUid: 't1',
    sourceFileId: 'src_pdf_1',
    destinationFolderId: 'custom_1',
    operationId: 'op_ok_1',
    expectedGoogleAccountId: 'g-t1',
    expectedConnectionGeneration: 3
  });
  assert.equal(res1.success, true);
  assert.equal(res1.isReplay, false);
  assert.notEqual(res1.file.id, 'src_pdf_1');
  assert.equal(res1.file.publicationStatus, 'draft');
  assert.equal(res1.file.isPublished, false);
  assert.equal(drive.copyCalls, 1);

  // Retry same operationId -> idempotent replay, ZERO duplicate copy!
  const replay = await svc.importFile({
    callerUid: 't1',
    sourceFileId: 'src_pdf_1',
    destinationFolderId: 'custom_1',
    operationId: 'op_ok_1'
  });
  assert.equal(replay.isReplay, true);
  assert.equal(replay.duplicatePrevented, true);
  assert.equal(replay.file.id, res1.file.id);
  assert.equal(drive.copyCalls, 1);

  // Intentional re-import with NEW operationId -> conflict-safe "(Copy 1)" rename!
  const reimport = await svc.importFile({
    callerUid: 't1',
    sourceFileId: 'src_pdf_1',
    destinationFolderId: 'custom_1',
    operationId: 'op_ok_2'
  });
  assert.equal(reimport.isReplay, false);
  assert.equal(reimport.renamedDueToConflict, true);
  assert.equal(reimport.file.name, 'Notes (Copy 1).pdf');
  assert.notEqual(reimport.file.id, res1.file.id);

  // 50 MiB import succeeds
  const res50 = await svc.importFile({ callerUid: 't1', sourceFileId: 'src_50mib', destinationFolderId: 'cs201', operationId: 'op_50' });
  assert.equal(res50.file.size, IMPORT_MAX_BYTES);
  assert.notEqual(res50.file.id, 'src_50mib');

  // Ambiguous prior job reconciles via Drive appProperty lookup without calling copy again
  const ambigJobId = `imp_${crypto.createHash('sha256').update('t1|op_ambig|src_pdf_1|root_t1').digest('hex').slice(0, 32)}`;
  await db.collection('drive_import_jobs').doc(ambigJobId).set({
    jobId: ambigJobId, teacherUid: 't1', status: 'ambiguous', lockExpiresAt: 0
  });
  drive._jobMap.set(ambigJobId, { id: 'reconciled_99', name: 'Notes.pdf', mimeType: 'application/pdf', size: 64, parents: ['root_t1'] });
  const beforeCalls = drive.copyCalls;
  const recRes = await svc.importFile({ callerUid: 't1', sourceFileId: 'src_pdf_1', destinationFolderId: 'root_t1', operationId: 'op_ambig' });
  assert.equal(recRes.reconciled, true);
  assert.equal(recRes.file.id, 'reconciled_99');
  assert.equal(drive.copyCalls, beforeCalls);
});

test('MockGoogleDriveAdapter Option B independent copy isolates original and copy lifecycle (incl. 50 MiB SHA-256)', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-11d-mockcopy-'));
  try {
    const adapter = new MockGoogleDriveAdapter({ rootDir: sandbox, env: { NODE_ENV: 'test', TEST_MODE: 'true' } });
    adapter.connect('t_demo', { accountEmail: 'd@example.edu' });
    const root = adapter.createFolder('t_demo', 'Sangam coursework', { appProperties: { sangamRole: 'master' } });
    const fixtures = adapter.ensurePersonalDriveFixtures('t_demo');
    assert.equal(fixtures.length, 8);

    // Copy Data Structures Notes.pdf
    const srcMeta = adapter.getImportSourceMetadata('mock_personal_dsa_notes_001');
    const srcBufBefore = fs.readFileSync(path.join(sandbox, 'files', srcMeta.storedFile));
    const srcHashBefore = sha256(srcBufBefore);

    const copy = adapter.copyFile({
      teacherUid: 't_demo',
      sourceFileId: 'mock_personal_dsa_notes_001',
      destinationFolderId: root.id
    });
    assert.notEqual(copy.id, 'mock_personal_dsa_notes_001');
    const copyBufBefore = adapter.downloadByFileId(copy.id).buffer;
    assert.equal(sha256(copyBufBefore), srcHashBefore);

    // Editing & trashing original leaves copy 100% intact
    adapter.editPersonalFile('t_demo', 'mock_personal_dsa_notes_001', { name: 'Renamed Personal.pdf', appendText: '\n% edited' });
    adapter.trashPersonalFile('t_demo', 'mock_personal_dsa_notes_001');
    assert.equal(sha256(adapter.downloadByFileId(copy.id).buffer), srcHashBefore);
    assert.equal(adapter.getEntryMetadata(copy.id).name, 'Data Structures Notes.pdf');

    // Trashing copy leaves another personal file untouched
    const copy2 = adapter.copyFile({ teacherUid: 't_demo', sourceFileId: 'mock_personal_dbms_ref_002', destinationFolderId: root.id });
    adapter.trashEntry(copy2.id);
    assert.equal(adapter.getImportSourceMetadata('mock_personal_dbms_ref_002').trashed, false);

    // Exact 50 MiB personal fixture independent copy SHA-256 equality
    const p50 = adapter.getImportSourceMetadata('mock_personal_50mib_005');
    assert.equal(p50.size, IMPORT_MAX_BYTES);
    const p50Hash = sha256(fs.readFileSync(path.join(sandbox, 'files', p50.storedFile)));
    const copy50 = adapter.copyFile({ teacherUid: 't_demo', sourceFileId: 'mock_personal_50mib_005', destinationFolderId: root.id });
    assert.notEqual(copy50.id, 'mock_personal_50mib_005');
    assert.equal(copy50.size, IMPORT_MAX_BYTES);
    assert.equal(sha256(adapter.downloadByFileId(copy50.id).buffer), p50Hash);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
