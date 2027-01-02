import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { subjectService } from '../server/services/subjectService.js';
import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { DriveUploadSessionService } from '../server/services/driveUploadSessionService.js';
import { UPLOAD_PURPOSES } from '../server/config/uploadLimits.js';

const ROOT = process.cwd();
const readSrc = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

function createMemoryDb(seed = {}) {
  const store = new Map();
  for (const [col, docs] of Object.entries(seed)) {
    const m = new Map();
    for (const [id, data] of Object.entries(docs || {})) {
      m.set(id, structuredClone(data));
    }
    store.set(col, m);
  }
  const getCol = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name);
  };
  const makeSnap = (id, data) => ({
    id,
    exists: data !== undefined,
    data: () => (data === undefined ? undefined : structuredClone(data))
  });
  const makeDocRef = (colName, docId) => ({
    id: docId,
    path: `${colName}/${docId}`,
    async get() { return makeSnap(docId, getCol(colName).get(docId)); },
    async set(data, opts) {
      const col = getCol(colName);
      col.set(docId, opts?.merge && col.has(docId) ? { ...col.get(docId), ...structuredClone(data) } : structuredClone(data));
    },
    async delete() { getCol(colName).delete(docId); }
  });
  const makeQuery = (colName, filters = []) => ({
    where(field, op, val) { return makeQuery(colName, [...filters, { field, op, val }]); },
    limit() { return makeQuery(colName, filters); },
    async get() {
      const docs = [];
      for (const [id, data] of getCol(colName).entries()) {
        const ok = filters.every(({ field, op, val }) => {
          if (op === '==') return data?.[field] === val;
          if (op === 'array-contains') return Array.isArray(data?.[field]) && data[field].includes(val);
          return false;
        });
        if (ok) docs.push(makeSnap(id, data));
      }
      return { empty: docs.length === 0, size: docs.length, docs };
    }
  });

  return {
    store,
    collection(name) {
      return {
        doc: (id) => makeDocRef(name, id),
        where: (field, op, val) => makeQuery(name, [{ field, op, val }]),
        async get() { return makeQuery(name).get(); }
      };
    },
    async getAll(...refs) { return Promise.all(refs.map((r) => r.get())); },
    async runTransaction(fn) {
      return await fn({
        get: (ref) => ref.get(),
        set: (ref, data, opts) => ref.set(data, opts),
        delete: (ref) => ref.delete()
      });
    }
  };
}

function createFakeDrive(rootId = 'root_t1', { seedManagedSm = true } = {}) {
  let seq = 1;
  const folders = new Map([
    [rootId, { id: rootId, name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', trashed: false, parents: [], appProperties: { sangamRole: 'master' } }],
    ['fld_sub_dsa', { id: 'fld_sub_dsa', name: '[CS01] DSA', mimeType: 'application/vnd.google-apps.folder', trashed: false, parents: [rootId], appProperties: { sangamRole: 'system_subject', subjectId: 'sub_dsa' } }],
    ['fld_custom_1', { id: 'fld_custom_1', name: 'My Custom Folder', mimeType: 'application/vnd.google-apps.folder', trashed: false, parents: [rootId], appProperties: {} }],
    ['fld_priv_t1', { id: 'fld_priv_t1', name: '_Sangam Submissions', mimeType: 'application/vnd.google-apps.folder', trashed: false, parents: [rootId], appProperties: { sangamRole: 'private_submission' } }]
  ]);
  if (seedManagedSm) {
    folders.set('fld_sm_dsa', {
      id: 'fld_sm_dsa',
      name: 'Study Materials',
      mimeType: 'application/vnd.google-apps.folder',
      trashed: false,
      parents: ['fld_sub_dsa'],
      appProperties: { sangamRole: 'system_study_materials', subjectId: 'sub_dsa' }
    });
  }
  const files = new Map();
  const uploads = [];
  let failNextCreate = null;

  return {
    folders,
    files,
    uploads,
    setFailNextCreate(err) { failNextCreate = err; },
    async getIntegration() {
      return { status: 'connected', encryptedAccessToken: 'enc_tok', googleAccountId: 'ga_1', connectionGeneration: 1 };
    },
    async getValidAccessToken() { return 'tok_valid'; },
    async getOrCreateCourseworkFolder() { return { id: rootId, name: 'Sangam coursework' }; },
    async getFileMetadata(id) {
      const e = folders.get(id) || files.get(id);
      return e ? structuredClone(e) : null;
    },
    async findFolderByName(parentId, name) {
      for (const f of folders.values()) {
        if (!f.trashed && f.name === name && (f.parents || []).includes(parentId)) {
          return { ...structuredClone(f), exists: true };
        }
      }
      return null;
    },
    async createSubfolder(parentId, name, _token, _desc, opts = {}) {
      if (failNextCreate) {
        const err = failNextCreate;
        failNextCreate = null;
        throw err;
      }
      const id = `fld_created_${seq++}`;
      const rec = {
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        trashed: false,
        parents: [parentId],
        appProperties: opts?.appProperties || {}
      };
      folders.set(id, rec);
      return structuredClone(rec);
    },
    async uploadFileToFolder(parentId, name, mimeType, buf) {
      const id = `file_${seq++}`;
      const rec = { id, name, mimeType, size: buf.length, parents: [parentId], trashed: false };
      files.set(id, rec);
      uploads.push({ id, parentId, name, mimeType });
      return rec;
    },
    async listFilesInFolder(folderId) {
      return [...files.values(), ...folders.values()]
        .filter((e) => !e.trashed && (e.parents || []).includes(folderId))
        .map((e) => structuredClone(e));
    },
    async isEntryInFolderSubtree(entryId, ancestorId) {
      if (entryId === ancestorId) return true;
      let curr = folders.get(entryId) || files.get(entryId);
      const seen = new Set();
      while (curr && !seen.has(curr.id)) {
        seen.add(curr.id);
        const parents = curr.parents || [];
        if (parents.includes(ancestorId)) return true;
        curr = parents.length ? folders.get(parents[0]) : null;
      }
      return false;
    },
    async checkFolderSharingExposure() {
      return { exposed: false, verifiedPrivate: true, privacyState: 'PRIVATE' };
    },
    async verifyParentOwnership() { return true; }
  };
}

function seedDb({ seedManagedSm = true } = {}) {
  return createMemoryDb({
    users: {
      t1: { uid: 't1', role: 'faculty', name: 'Dr. T1', email: 't1@inst.edu', institution: 'UEMK', department: 'CSE', status: 'active', active: true }
    },
    authorized_staff: {
      't1@inst.edu': { email: 't1@inst.edu', role: 'faculty', status: 'active', active: true, institution: 'UEMK' }
    },
    teacher_allocations: {
      alloc_t1: { teacherUid: 't1', institution: 'UEMK', department: 'CSE', year: '2nd Year', section: 'Sec A', authorized: true, status: 'active' }
    },
    subjects: {
      sub_dsa: { id: 'sub_dsa', name: 'DSA', code: 'CS01', institution: 'UEMK', department: 'CSE', year: '2nd Year' }
    },
    teacher_subject_assignments: {
      tsa_t1_dsa: { teacherUid: 't1', subjectId: 'sub_dsa', institution: 'UEMK', department: 'CSE', year: '2nd Year', section: 'Sec A', status: 'active' }
    },
    faculty_subject_folders: {
      t1_sub_dsa: {
        teacherUid: 't1',
        subjectId: 'sub_dsa',
        driveFolderId: 'fld_sub_dsa',
        ...(seedManagedSm ? { studyMaterialsFolderId: 'fld_sm_dsa' } : {}),
        rootFolderId: 'root_t1',
        subjectName: 'DSA',
        subjectCode: 'CS01',
        institution: 'UEMK',
        department: 'CSE',
        year: '2nd Year',
        folderCategory: 'SYSTEM_SUBJECT',
        status: 'active'
      }
    },
    drive_folders: {
      ...(seedManagedSm ? {
        fld_sm_dsa: { id: 'fld_sm_dsa', driveFolderId: 'fld_sm_dsa', ownerTeacherUid: 't1', subjectId: 'sub_dsa', parentFolderId: 'fld_sub_dsa', folderCategory: 'SYSTEM_STUDY_MATERIALS', name: 'Study Materials' }
      } : {}),
      fld_custom_1: { id: 'fld_custom_1', driveFolderId: 'fld_custom_1', ownerTeacherUid: 't1', parentFolderId: 'root_t1', folderCategory: 'USER_CREATED', name: 'My Custom Folder' },
      fld_priv_t1: { id: 'fld_priv_t1', driveFolderId: 'fld_priv_t1', ownerTeacherUid: 't1', parentFolderId: 'root_t1', folderCategory: 'PRIVATE_SUBMISSION', name: '_Sangam Submissions' }
    }
  });
}

// =============================================================================
// ISSUE 1 — My Classes -> Study Materials -> Black + -> Attach material -> Publish
// =============================================================================

test('FIN-1: StudyMaterialRef modal attachment upload MUST use repo.uploadMaterialFile (not left-pane here || null)', () => {
  const refSrc = readSrc('src/pages/Teacher/StudyMaterial/StudyMaterialRef.jsx');
  const repoSrc = readSrc('src/pages/Teacher/StudyMaterial/sangamRepository.js');
  const svcSrc = readSrc('src/services/studyMaterialService.js');
  const routeSrc = readSrc('server/routes/studyMaterialRoutes.js');

  assert.ok(
    repoSrc.includes('async uploadMaterialFile('),
    'sangamRepository.js must expose uploadMaterialFile() bound to canonical subjectId'
  );
  assert.ok(
    refSrc.includes('repo.uploadMaterialFile('),
    'StudyMaterialRef.handleUploadSingleForModal must route modal attachments through repo.uploadMaterialFile(), ignoring left-pane root state'
  );
  assert.ok(
    !(/handleUploadSingleForModal[\s\S]{0,200}repo\.uploadFiles\(\[file\],\s*here\s*\|\|\s*null/.test(refSrc)),
    'handleUploadSingleForModal must NOT pass left-pane here || null to repo.uploadFiles()'
  );
  assert.ok(
    svcSrc.includes("formData.append('subjectId',"),
    'uploadDriveFile must forward subjectId in multipart FormData when provided'
  );
  assert.ok(
    routeSrc.includes("studyMaterialService.uploadDriveFile({") &&
    /uploadDriveFile\(\{[\s\S]{0,300}subjectId/.test(routeSrc),
    'POST /api/study-materials/drive/files/upload must extract and pass subjectId to studyMaterialService.uploadDriveFile'
  );
});

test('FIN-2: My Classes subject attachment (multipart & chunked) routes to managed Study Materials even when browsing root or custom folder', async () => {
  const db = seedDb({ seedManagedSm: true });
  const fakeDrive = createFakeDrive('root_t1', { seedManagedSm: true });
  const origDb = subjectService.getDb;
  const origDrive = subjectService.getDriveService;
  const origEnc = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = '0'.repeat(64);
  subjectService.getDb = () => db;
  subjectService.getDriveService = () => fakeDrive;
  subjectService.managedSubfolderLocks?.clear?.();

  try {
    const smSvc = new StudyMaterialService();
    smSvc.setTestDb(db);
    smSvc.setCustomDriveService(fakeDrive);
    const pdfBuf = Buffer.from('%PDF-1.5\n%PCC391\n%%EOF');

    // 1. Multipart uploadDriveFile with subjectId and parentId=null (exact root-browsing live repro) -> MUST land in Study Materials!
    const rootBrowsingRes = await smSvc.uploadDriveFile({
      callerUid: 't1',
      fileBuffer: pdfBuf,
      originalFileName: 'PCC391-Data Structure & Algorithm.pdf',
      fileSize: pdfBuf.length,
      mimeType: 'application/pdf',
      parentId: null,
      subjectId: 'sub_dsa'
    });
    assert.equal(rootBrowsingRes.parent, 'fld_sm_dsa', 'Modal upload with left-pane at root (parentId=null) must land in Study Materials, NOT coursework root');

    // 2. Existing custom folder upload WITHOUT subjectId (left-pane My Drive browser) -> stays in custom folder!
    const customRes = await smSvc.uploadDriveFile({
      callerUid: 't1',
      fileBuffer: pdfBuf,
      originalFileName: 'CustomNote.pdf',
      fileSize: pdfBuf.length,
      mimeType: 'application/pdf',
      parentId: 'fld_custom_1'
    });
    assert.equal(customRes.parent, 'fld_custom_1', 'Explicit custom-folder upload without subjectId must remain in custom folder');

    // 3. Publication of the uploaded Study Materials PDF preserves exact file ID & location (zero move/dup)
    const pub = await smSvc.publishFromDriveFile({
      callerUid: 't1',
      subjectId: 'sub_dsa',
      driveFileId: rootBrowsingRes.id,
      title: 'PCC391 Notes',
      department: 'CSE',
      year: '2nd Year',
      section: 'Sec A',
      scope: 'section',
      allowCourseworkSubtree: true
    });
    assert.equal(pub.driveFileId, rootBrowsingRes.id);
    assert.deepEqual(fakeDrive.files.get(rootBrowsingRes.id).parents, ['fld_sm_dsa']);

    // 4. Chunked DRIVE_GENERAL with subjectId and no parentId -> lands in Study Materials!
    const chunkedDests = [];
    const sessionSvc = new DriveUploadSessionService({
      customDb: db,
      driveService: fakeDrive,
      providerAdapter: {
        createResumableSession: async ({ folderId }) => {
          chunkedDests.push(folderId);
          return { sessionUri: `https://example.invalid/s/${chunkedDests.length}` };
        }
      }
    });
    await sessionSvc.initSession({
      callerUid: 't1',
      callerEmail: 't1@inst.edu',
      purpose: UPLOAD_PURPOSES.DRIVE_GENERAL,
      fileName: '1000158557 (1).pdf',
      mimeType: 'application/pdf',
      fileSize: 4 * 1024 * 1024,
      metadata: { subjectId: 'sub_dsa' }
    });
    assert.equal(chunkedDests[0], 'fld_sm_dsa', 'Chunked modal attachment with subjectId must land in Study Materials');

    // 5. Explicit empty/whitespace subjectId rejected before Drive upload
    await assert.rejects(
      () => smSvc.uploadDriveFile({
        callerUid: 't1',
        fileBuffer: pdfBuf,
        originalFileName: 'bad.pdf',
        fileSize: pdfBuf.length,
        mimeType: 'application/pdf',
        parentId: null,
        subjectId: '   '
      }),
      (err) => err.statusCode === 400 && err.code === 'MISSING_SUBJECT'
    );
  } finally {
    if (origEnc === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = origEnc;
    subjectService.getDb = origDb;
    subjectService.getDriveService = origDrive;
  }
});

test('FIN-3: Missing managed Study Materials folder is provisioned automatically, and provisioning failure NEVER falls back to root', async () => {
  const db = seedDb({ seedManagedSm: false });
  const fakeDrive = createFakeDrive('root_t1', { seedManagedSm: false });
  const origDb = subjectService.getDb;
  const origDrive = subjectService.getDriveService;
  subjectService.getDb = () => db;
  subjectService.getDriveService = () => fakeDrive;
  subjectService.managedSubfolderLocks?.clear?.();

  try {
    const smSvc = new StudyMaterialService();
    smSvc.setTestDb(db);
    smSvc.setCustomDriveService(fakeDrive);
    const pdfBuf = Buffer.from('%PDF-1.5\n%auto\n%%EOF');

    // First failure -> MUST reject (never fall back to coursework root!)
    fakeDrive.setFailNextCreate(Object.assign(new Error('Drive 503'), { statusCode: 503, code: 'DRIVE_TEMPORARY_ERROR' }));
    await assert.rejects(
      () => smSvc.uploadDriveFile({
        callerUid: 't1',
        fileBuffer: pdfBuf,
        originalFileName: 'FailNoFallback.pdf',
        fileSize: pdfBuf.length,
        mimeType: 'application/pdf',
        parentId: null,
        subjectId: 'sub_dsa'
      }),
      (err) => err.statusCode === 503
    );
    assert.equal(fakeDrive.uploads.length, 0, 'Must upload ZERO files when managed folder provisioning fails');

    // Next attempt succeeds -> auto-provisions "Study Materials" inside [CS01] DSA and uploads there
    const res = await smSvc.uploadDriveFile({
      callerUid: 't1',
      fileBuffer: pdfBuf,
      originalFileName: 'AutoProvisioned.pdf',
      fileSize: pdfBuf.length,
      mimeType: 'application/pdf',
      parentId: null,
      subjectId: 'sub_dsa'
    });
    const createdFolder = fakeDrive.folders.get(res.parent);
    assert.ok(createdFolder, 'Must create managed Study Materials folder');
    assert.equal(createdFolder.name, 'Study Materials');
    assert.deepEqual(createdFolder.parents, ['fld_sub_dsa']);
  } finally {
    subjectService.getDb = origDb;
    subjectService.getDriveService = origDrive;
  }
});

test('FIN-4: End-to-end sangamRepository.uploadMaterialFile routes PDFs to /drive/upload (or drive_draft) with canonical subjectId even when left pane is at root', async () => {
  const { registerHooks } = await import('node:module');
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('.svg')) {
        return { format: 'module', shortCircuit: true, source: 'export default "data:image/svg+xml,";' };
      }
      return nextLoad(url, context);
    }
  });
  const { createSangamStudyRepository } = await import('../src/pages/Teacher/StudyMaterial/sangamRepository.js');
  const origFetch = globalThis.fetch;
  const origLocalStorage = globalThis.localStorage;
  const calls = [];

  // Mock authenticated fetch calls (offline only)
  const { auth } = await import('../src/firebase/config.js');
  const origCurrentUser = auth?.currentUser;
  Object.defineProperty(auth, 'currentUser', {
    configurable: true,
    value: { uid: 't1', getIdToken: async () => 'fake_offline_id_token' }
  });

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, method: init.method || 'GET', body: init.body });
    if (u.includes('/api/subjects/my-assigned')) {
      return { ok: true, status: 200, json: async () => ({ subjects: [{ subjectId: 'sub_dsa', name: 'DSA', department: 'CSE', year: '2nd Year' }] }) };
    }
    if (u.includes('/api/study-materials/drive/upload')) {
      return {
        ok: true,
        status: 201,
        json: async () => ({
          success: true,
          file: { id: 'drv_sm_1', name: 'PCC391.pdf', mimeType: 'application/pdf', size: 16, folderId: 'fld_sm_dsa' }
        })
      };
    }
    if (u.includes('/api/study-materials/drive/files/upload')) {
      return {
        ok: true,
        status: 201,
        json: async () => ({
          success: true,
          file: { id: 'drv_sm_img_1', name: 'diagram.png', type: 'image/png', size: 12, parent: 'fld_sm_dsa', inDrive: true }
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, folders: [], files: [], materials: [] }) };
  };

  try {
    const repo = createSangamStudyRepository({
      teacher: { id: 't1', name: 'Dr. T1', email: 't1@inst.edu', avatar: '' },
      group: { id: 'UEMK|CSE|2nd Year|Sec A', department: 'CSE', year: '2nd Year', section: 'Sec A', isYearWide: false },
      explicitSubjectId: 'sub_dsa'
    });
    assert.equal(typeof repo.uploadMaterialFile, 'function', 'repo.uploadMaterialFile must exist');

    const pdfFile = new File([Buffer.from('%PDF-1.5\n%x\n%%EOF')], 'PCC391.pdf', { type: 'application/pdf' });
    const uploadedPdf = await repo.uploadMaterialFile(pdfFile);
    assert.equal(uploadedPdf.id, 'drv_sm_1');
    assert.equal(uploadedPdf.parent, 'fld_sm_dsa');
    assert.equal(uploadedPdf.inDrive, true);

    const pdfCall = calls.find((c) => c.url.includes('/api/study-materials/drive/upload'));
    assert.ok(pdfCall, 'PDF modal attachment must call POST /api/study-materials/drive/upload (NOT /drive/files/upload at root)');
    assert.equal(pdfCall.body.get('subjectId'), 'sub_dsa');

    const imgFile = new File([Buffer.from('fake-png')], 'diagram.png', { type: 'image/png' });
    const uploadedImg = await repo.uploadMaterialFile(imgFile);
    assert.equal(uploadedImg.id, 'drv_sm_img_1');
    assert.equal(uploadedImg.parent, 'fld_sm_dsa');

    const imgCall = calls.find((c) => c.url.includes('/api/study-materials/drive/files/upload'));
    assert.ok(imgCall, 'Non-PDF modal attachment must call /drive/files/upload with subjectId');
    assert.equal(imgCall.body.get('subjectId'), 'sub_dsa');
  } finally {
    hooks.deregister();
    globalThis.fetch = origFetch;
    if (origLocalStorage === undefined) delete globalThis.localStorage;
    Object.defineProperty(auth, 'currentUser', { configurable: true, value: origCurrentUser });
  }
});

// =============================================================================
// ISSUE 2 — Google Picker parameter check (no OAuth scope expansion)
// =============================================================================

test('FIN-5: Google Picker uses strict drive.file scope, exact origin, and GIS login_hint', () => {
  const src = readSrc('src/services/driveImportService.js');
  assert.ok(src.includes("scope: 'https://www.googleapis.com/auth/drive.file'"));
  assert.ok(!/googleapis\.com\/auth\/drive['"`]/.test(src) && !src.includes('drive.readonly'));
  assert.ok(src.includes('builder.setOrigin(window.location.origin)'));
  assert.ok(src.includes('login_hint:'), 'GIS initTokenClient must use documented login_hint (not deprecated hint)');
});
