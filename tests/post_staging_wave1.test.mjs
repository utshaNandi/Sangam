import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  DriveImportService,
  IMPORT_MAX_BYTES
} from '../server/services/driveImportService.js';
import { driveSyncCache } from '../server/services/driveSyncCache.js';
import { corsOptions, allowedOrigins } from '../server.js';
import cors from 'cors';

/**
 * Minimal in-memory Firestore double supporting doc/set/get and where('==', 'array-contains').
 */
function createMemoryDb(seed = {}, { failCollections = new Set() } = {}) {
  const cols = new Map();
  for (const [name, docs] of Object.entries(seed)) {
    const m = new Map();
    for (const [id, data] of Object.entries(docs)) {
      m.set(id, structuredClone(data));
    }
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
    where(field, op, val) {
      return makeQuery(name, [...filters, { field, op, val }]);
    },
    async get() {
      if (failCollections.has(name)) {
        throw new Error(`Injected Firestore failure on ${name}`);
      }
      const m = getCol(name);
      const docs = [];
      for (const [id, data] of m.entries()) {
        const ok = filters.every(({ field, op, val }) => {
          const fv = data?.[field];
          if (op === '==') return fv === val;
          if (op === 'array-contains') return Array.isArray(fv) && fv.includes(val);
          return false;
        });
        if (ok) docs.push(makeSnap(id, data));
      }
      return { empty: docs.length === 0, size: docs.length, docs };
    }
  });
  return {
    collection(name) {
      return {
        where(field, op, val) {
          return makeQuery(name, [{ field, op, val }]);
        },
        doc(id) {
          return {
            id,
            async get() {
              if (failCollections.has(name)) {
                throw new Error(`Injected Firestore failure on ${name}`);
              }
              return makeSnap(id, getCol(name).get(id));
            },
            async set(data, opts = {}) {
              if (failCollections.has(name)) {
                throw new Error(`Injected Firestore failure on ${name}`);
              }
              const m = getCol(name);
              if (opts.merge && m.has(id)) {
                m.set(id, { ...m.get(id), ...structuredClone(data) });
              } else {
                m.set(id, structuredClone(data));
              }
            }
          };
        }
      };
    }
  };
}

/**
 * Creates a fake Drive service with NO customDriveApi so driveImportService executes
 * its real driveFetch() + readResponseWithTimeout() HTTP transport code paths.
 */
function createTransportBackedDriveService({
  folders = new Map(),
  files = new Map(),
  exposureByFolder = new Map(),
  failSubtreeCheck = false
} = {}) {
  return {
    // Intentionally omit customDriveApi so real HTTP parsing paths execute!
    async getIntegration(uid) {
      if (uid === 't1') {
        return {
          status: 'connected',
          googleAccountId: 'goog-t1',
          accountEmail: 't1@example.edu',
          connectionGeneration: 5,
          rootFolderId: 'root_t1'
        };
      }
      if (uid === 't2') {
        return {
          status: 'connected',
          googleAccountId: 'goog-t2',
          accountEmail: 't2@example.edu',
          connectionGeneration: 2,
          rootFolderId: 'root_t2'
        };
      }
      return null;
    },
    async getValidAccessToken(uid) {
      return `tok-${uid}`;
    },
    async getOrCreateCourseworkFolder(uid) {
      return { id: uid === 't1' ? 'root_t1' : 'root_t2', name: 'Sangam coursework' };
    },
    async isEntryInFolderSubtree(entryId, ancId) {
      if (failSubtreeCheck) {
        throw new Error('Transient Drive subtree verification error');
      }
      let cur = folders.get(entryId) || files.get(entryId);
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (cur.id === ancId) return true;
        const p = cur.parents?.[0];
        cur = p ? folders.get(p) : null;
      }
      return false;
    },
    async getFileMetadata(id) {
      return folders.get(id) || files.get(id) || null;
    },
    async checkFolderSharingExposure(folderId) {
      if (exposureByFolder.has(folderId)) {
        return exposureByFolder.get(folderId);
      }
      return { exposed: false, verifiedPrivate: true, privacyState: 'VERIFIED_PRIVATE' };
    }
  };
}

function createBaseUsersAndFolders() {
  return {
    users: {
      t1: { role: 'faculty', status: 'active', authorized: true, institution: 'DEMO_INST', email: 't1@example.edu' },
      t2: { role: 'faculty', status: 'active', authorized: true, institution: 'DEMO_INST', email: 't2@example.edu' },
      stu1: { role: 'student', status: 'active', authorized: true, institution: 'DEMO_INST', email: 'stu1@example.edu' }
    },
    // Real production schema uses `ownerTeacherUid` (NOT `teacherUid`)!
    drive_folders: {
      priv_root_t1: {
        driveFolderId: 'priv_root_t1',
        ownerTeacherUid: 't1',
        folderCategory: 'PRIVATE_SUBMISSION',
        rootFolderId: 'root_t1'
      },
      priv_asg_t1: {
        driveFolderId: 'priv_asg_t1',
        parentFolderId: 'priv_root_t1',
        ownerTeacherUid: 't1',
        folderCategory: 'PRIVATE_SUBMISSION',
        rootFolderId: 'root_t1'
      },
      custom_t1: {
        driveFolderId: 'custom_t1',
        parentFolderId: 'root_t1',
        ownerTeacherUid: 't1',
        folderCategory: 'USER_CREATED',
        rootFolderId: 'root_t1'
      },
      custom_t2: {
        driveFolderId: 'custom_t2',
        parentFolderId: 'root_t2',
        ownerTeacherUid: 't2',
        folderCategory: 'USER_CREATED',
        rootFolderId: 'root_t2'
      }
    }
  };
}

function createBaseFoldersMap() {
  return new Map([
    ['root_t1', { id: 'root_t1', name: 'Sangam coursework', parents: [], trashed: false }],
    ['custom_t1', { id: 'custom_t1', name: 'Lecture Notes', parents: ['root_t1'], trashed: false }],
    ['priv_root_t1', { id: 'priv_root_t1', name: '_Sangam Submissions', parents: ['root_t1'], trashed: false }],
    ['priv_asg_t1', { id: 'priv_asg_t1', name: 'Lab 1 [asg_1]', parents: ['priv_root_t1'], trashed: false }],
    ['priv_nested_desc', { id: 'priv_nested_desc', name: 'Subdir', parents: ['priv_asg_t1'], trashed: false }],
    ['root_t2', { id: 'root_t2', name: 'Sangam coursework', parents: [], trashed: false }],
    ['custom_t2', { id: 'custom_t2', name: 'Other', parents: ['root_t2'], trashed: false }]
  ]);
}

async function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

function pdfResponse(bytes, status = 206) {
  return new Response(bytes, {
    status,
    headers: { 'Content-Type': 'application/pdf' }
  });
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

test('W1-1..2 & 7..8 & 13: Real HTTP transport handles PDF binary bytes, JSON metadata, independent copy, original preservation, and duplicate prevention', async () => {
  const pdfBytes = Buffer.from('%PDF-1.5\n%real binary payload\n1 0 obj <<>> endobj\n%%EOF\n');
  const folders = createBaseFoldersMap();
  const files = new Map([
    ['personal_pdf_1', {
      id: 'personal_pdf_1',
      name: 'Algorithms.pdf',
      mimeType: 'application/pdf',
      size: pdfBytes.length,
      trashed: false,
      parents: ['my_personal_folder'],
      capabilities: { canCopy: true },
      content: Buffer.from(pdfBytes)
    }]
  ]);

  const db = createMemoryDb(createBaseUsersAndFolders());
  const drive = createTransportBackedDriveService({ folders, files });
  const svc = new DriveImportService({ db, driveService: drive, demoModeOverride: false });
  driveSyncCache.clear();

  let copyCalls = 0;
  let listCalls = 0;
  let metaCalls = 0;
  let rangeCalls = 0;
  const folderFiles = new Map([['custom_t1', ['Existing.pdf']]]);
  const originalSnapshot = Buffer.from(files.get('personal_pdf_1').content);

  await withMockFetch(async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();

    // 1. POST /files/{id}/copy
    if (method === 'POST' && u.includes('/copy?')) {
      copyCalls++;
      const body = JSON.parse(init.body || '{}');
      const srcId = decodeURIComponent(u.split('/files/')[1].split('/copy')[0]);
      const src = files.get(srcId);
      const newId = `copied_${copyCalls}`;
      const copied = {
        id: newId,
        name: body.name,
        mimeType: src.mimeType,
        size: String(src.size),
        parents: body.parents,
        createdTime: '2027-01-01T10:00:00.000Z',
        modifiedTime: '2027-01-01T10:00:00.000Z'
      };
      files.set(newId, { ...copied, size: src.size, content: Buffer.from(src.content) });
      folderFiles.set(body.parents[0], [...(folderFiles.get(body.parents[0]) || []), body.name]);
      return jsonResponse(copied, 200);
    }

    // 2. GET /files/{id}?alt=media (Range prefix read)
    if (method === 'GET' && u.includes('alt=media')) {
      rangeCalls++;
      assert.equal(init.headers?.Range, 'bytes=0-15');
      const srcId = decodeURIComponent(u.split('/files/')[1].split('?')[0]);
      const src = files.get(srcId);
      return pdfResponse(src.content.subarray(0, 16), 206);
    }

    // 3. GET /files?q=... (list existing names or reconcile by jobId)
    if (method === 'GET' && u.includes('/drive/v3/files?q=')) {
      listCalls++;
      if (u.includes('sangamImportJobId')) {
        return jsonResponse({ files: [] }, 200);
      }
      const names = folderFiles.get('custom_t1') || [];
      return jsonResponse({ files: names.map((name) => ({ name })) }, 200);
    }

    // 4. GET /files/{id}?fields=... (source metadata)
    if (method === 'GET' && u.includes('/drive/v3/files/')) {
      metaCalls++;
      const srcId = decodeURIComponent(u.split('/files/')[1].split('?')[0]);
      const src = files.get(srcId);
      if (!src) return jsonResponse({ error: { message: 'Not Found' } }, 404);
      return jsonResponse({
        id: src.id,
        name: src.name,
        mimeType: src.mimeType,
        size: String(src.size),
        trashed: src.trashed,
        parents: src.parents,
        capabilities: src.capabilities,
        appProperties: src.appProperties || {}
      }, 200);
    }

    throw new Error(`Unexpected fetch URL in Wave 1 test: ${method} ${u}`);
  }, async () => {
    const val = await svc.validateSelection({
      callerUid: 't1',
      sourceFileIds: ['personal_pdf_1'],
      destinationFolderId: 'custom_t1'
    });
    assert.equal(val.valid.length, 1);
    assert.equal(val.rejected.length, 0);
    assert.equal(val.valid[0].name, 'Algorithms.pdf');

    const imported = await svc.importFile({
      callerUid: 't1',
      sourceFileId: 'personal_pdf_1',
      destinationFolderId: 'custom_t1',
      operationId: 'w1_op_1',
      expectedGoogleAccountId: 'goog-t1',
      expectedConnectionGeneration: 5
    });
    assert.equal(imported.success, true);
    assert.equal(imported.isReplay, false);
    assert.notEqual(imported.file.id, 'personal_pdf_1');
    assert.equal(imported.file.isPublished, false);
    assert.equal(imported.file.publicationStatus, 'draft');
    assert.equal(copyCalls, 1);
    assert.ok(metaCalls >= 2);
    assert.ok(rangeCalls >= 2);
    assert.ok(listCalls >= 1);

    // Original personal file untouched
    assert.deepEqual(files.get('personal_pdf_1').content, originalSnapshot);
    assert.equal(files.get('personal_pdf_1').name, 'Algorithms.pdf');
    assert.equal(files.get('personal_pdf_1').trashed, false);

    // Duplicate prevention via same operationId
    const replay = await svc.importFile({
      callerUid: 't1',
      sourceFileId: 'personal_pdf_1',
      destinationFolderId: 'custom_t1',
      operationId: 'w1_op_1'
    });
    assert.equal(replay.isReplay, true);
    assert.equal(replay.duplicatePrevented, true);
    assert.equal(replay.file.id, imported.file.id);
    assert.equal(copyCalls, 1);
  });
});

test('W1-3 & 4: Invalid PDF signature and oversized file are rejected cleanly without exposing raw bytes', async () => {
  const db = createMemoryDb(createBaseUsersAndFolders());
  const folders = createBaseFoldersMap();
  const files = new Map([
    ['fake_pdf', {
      id: 'fake_pdf',
      name: 'Spoof.pdf',
      mimeType: 'application/pdf',
      size: 64,
      trashed: false,
      parents: ['personal_dir'],
      capabilities: { canCopy: true },
      content: Buffer.from('<html>NOT_A_PDF_SECRET_PAYLOAD</html>')
    }],
    ['huge_pdf', {
      id: 'huge_pdf',
      name: 'TooBig.pdf',
      mimeType: 'application/pdf',
      size: IMPORT_MAX_BYTES + 1024,
      trashed: false,
      parents: ['personal_dir'],
      capabilities: { canCopy: true },
      content: Buffer.from('%PDF-1.7\n')
    }]
  ]);
  const drive = createTransportBackedDriveService({ folders, files });
  const svc = new DriveImportService({ db, driveService: drive, demoModeOverride: false });

  await withMockFetch(async (url) => {
    const u = String(url);
    if (u.includes('alt=media')) {
      return pdfResponse(files.get('fake_pdf').content.subarray(0, 16), 206);
    }
    const id = decodeURIComponent(u.split('/files/')[1].split('?')[0]);
    const f = files.get(id);
    return jsonResponse({ ...f, size: String(f.size) }, 200);
  }, async () => {
    const val = await svc.validateSelection({
      callerUid: 't1',
      sourceFileIds: ['fake_pdf', 'huge_pdf'],
      destinationFolderId: 'custom_t1'
    });
    assert.equal(val.valid.length, 0);
    assert.equal(val.rejected.length, 2);
    const byId = new Map(val.rejected.map((r) => [r.sourceFileId, r]));
    assert.equal(byId.get('fake_pdf').code, 'INVALID_PDF_SIGNATURE');
    assert.ok(!byId.get('fake_pdf').error.includes('SECRET_PAYLOAD'));
    assert.equal(byId.get('huge_pdf').code, 'FILE_TOO_LARGE');
  });
});

test('W1-5 & 6: Google API error handling, transient retry on idempotent GET, no retry on non-idempotent POST copy, and timeout handling', async () => {
  const db = createMemoryDb(createBaseUsersAndFolders());
  const folders = createBaseFoldersMap();
  const drive = createTransportBackedDriveService({ folders, files: new Map() });
  const svc = new DriveImportService({ db, driveService: drive, demoModeOverride: false });

  // 5a: Idempotent metadata GET retries transient 503 and succeeds (proves policy arg is wired!)
  let getAttempts = 0;
  await withMockFetch(async (url) => {
    const u = String(url);
    if (u.includes('alt=media')) {
      return pdfResponse(Buffer.from('%PDF-1.5\n1234567'), 206);
    }
    getAttempts++;
    if (getAttempts === 1) {
      return jsonResponse({ error: { message: 'Backend Error' } }, 503);
    }
    return jsonResponse({
      id: 'retry_pdf',
      name: 'Retry.pdf',
      mimeType: 'application/pdf',
      size: '100',
      trashed: false,
      parents: ['personal_dir'],
      capabilities: { canCopy: true }
    }, 200);
  }, async () => {
    const res = await svc.validateSelection({
      callerUid: 't1',
      sourceFileIds: ['retry_pdf'],
      destinationFolderId: 'custom_t1'
    });
    assert.equal(getAttempts, 2, 'Idempotent metadata GET must retry transient 503 via driveFetch policy arg');
    assert.equal(res.valid.length, 1);
  });

  // 5b: Non-idempotent POST /copy does NOT retry 503 (prevents duplicate copies)
  let copyAttempts = 0;
  await withMockFetch(async (url, init = {}) => {
    const u = String(url);
    const method = (init.method || 'GET').toUpperCase();
    if (method === 'POST' && u.includes('/copy?')) {
      copyAttempts++;
      return jsonResponse({ error: { message: 'Temporary error' } }, 503);
    }
    if (u.includes('alt=media')) {
      return pdfResponse(Buffer.from('%PDF-1.5\n1234567'), 206);
    }
    if (u.includes('files?q=')) {
      return jsonResponse({ files: [] }, 200);
    }
    return jsonResponse({
      id: 'noretry_pdf',
      name: 'NoRetry.pdf',
      mimeType: 'application/pdf',
      size: '100',
      trashed: false,
      parents: ['personal_dir'],
      capabilities: { canCopy: true }
    }, 200);
  }, async () => {
    await assert.rejects(
      () => svc.importFile({
        callerUid: 't1',
        sourceFileId: 'noretry_pdf',
        destinationFolderId: 'custom_t1',
        operationId: 'op_noretry_post'
      }),
      (e) => e.code === 'COPY_FAILED'
    );
    assert.equal(copyAttempts, 1, 'Non-idempotent POST /copy must NEVER auto-retry');
  });

  // 6: Malformed JSON from Google metadata API never leaks raw content
  await withMockFetch(async (url) => {
    const u = String(url);
    if (u.includes('alt=media')) {
      return pdfResponse(Buffer.from('%PDF-1.5\n'), 206);
    }
    return new Response('%PDF-1.5 RAW_SECRET_BYTES', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }, async () => {
    const res = await svc.validateSelection({
      callerUid: 't1',
      sourceFileIds: ['bad_json_meta'],
      destinationFolderId: 'custom_t1'
    });
    assert.equal(res.valid.length, 0);
    assert.equal(res.rejected.length, 1);
    assert.ok(!res.rejected[0].error.includes('RAW_SECRET_BYTES'));
    assert.ok(!res.rejected[0].error.includes('%PDF-1.5'));
  });

  // 6b: Stalled body read times out cleanly via readResponseWithTimeout (proves mode/timeout order!)
  await withMockFetch(async (url) => {
    const u = String(url);
    if (u.includes('alt=media')) {
      // Simulate stalled binary body with immediate abort rejection once timed out
      return new Response(new ReadableStream({
        start() { /* intentionally never closes */ }
      }), { status: 206, headers: { 'Content-Type': 'application/pdf' } });
    }
    return jsonResponse({
      id: 'timeout_pdf',
      name: 'Slow.pdf',
      mimeType: 'application/pdf',
      size: '100',
      trashed: false,
      parents: ['personal_dir'],
      capabilities: { canCopy: true }
    }, 200);
  }, async () => {
    // Directly verify readResponseWithTimeout accepts (res, 'arrayBuffer', 25) and rejects with 504 DRIVE_TIMEOUT
    const { readResponseWithTimeout } = await import('../server/utils/driveFetch.js');
    const stalled = new Response(new ReadableStream({ start() {} }), { status: 206 });
    await assert.rejects(
      () => readResponseWithTimeout(stalled, 'arrayBuffer', 25),
      (e) => e.code === 'DRIVE_TIMEOUT' && e.statusCode === 504
    );
  });
});

test('W1-9..12: Private submission protection (ownerTeacherUid), historical submissions, descendants, protected destination, and fail-closed uncertainty', async () => {
  const seed = createBaseUsersAndFolders();
  // Legacy submission WITHOUT private_submission_file_refs doc!
  seed.submissions = {
    sub_cur: {
      assignmentId: 'asg_1',
      studentUid: 'stu1',
      teacherUid: 't1',
      driveFileId: 'legacy_cur_sub',
      historicalDriveFileIds: ['legacy_hist_sub']
    }
  };
  const db = createMemoryDb(seed);
  const folders = createBaseFoldersMap();
  const files = new Map([
    // Direct child of PRIVATE_SUBMISSION folder (no private_submission_file_refs, no appProperties!)
    ['in_priv_folder', { id: 'in_priv_folder', name: 'StudentAns.pdf', mimeType: 'application/pdf', size: 64, trashed: false, parents: ['priv_asg_t1'], capabilities: { canCopy: true } }],
    // Descendant inside nested folder beneath PRIVATE_SUBMISSION folder
    ['in_priv_desc', { id: 'in_priv_desc', name: 'NestedAns.pdf', mimeType: 'application/pdf', size: 64, trashed: false, parents: ['priv_nested_desc'], capabilities: { canCopy: true } }],
    // Legacy current submission (no refs doc, no appProperties, outside known parent)
    ['legacy_cur_sub', { id: 'legacy_cur_sub', name: 'LegacyCur.pdf', mimeType: 'application/pdf', size: 64, trashed: false, parents: ['old_flat_dir'], capabilities: { canCopy: true } }],
    // Legacy historical submission (only in historicalDriveFileIds!)
    ['legacy_hist_sub', { id: 'legacy_hist_sub', name: 'LegacyOld.pdf', mimeType: 'application/pdf', size: 64, trashed: false, parents: ['old_flat_dir'], capabilities: { canCopy: true } }],
    // Legitimate external personal PDF
    ['legit_pdf', { id: 'legit_pdf', name: 'Syllabus.pdf', mimeType: 'application/pdf', size: 64, trashed: false, parents: ['personal_dir'], capabilities: { canCopy: true } }]
  ]);

  const drive = createTransportBackedDriveService({ folders, files });
  const svc = new DriveImportService({ db, driveService: drive, demoModeOverride: false });

  await withMockFetch(async (url) => {
    const u = String(url);
    if (u.includes('alt=media')) return pdfResponse(Buffer.from('%PDF-1.5\n1234567'), 206);
    const id = decodeURIComponent(u.split('/files/')[1].split('?')[0]);
    const f = files.get(id);
    if (!f) return jsonResponse({}, 404);
    return jsonResponse({ ...f, size: String(f.size), appProperties: {} }, 200);
  }, async () => {
    // 9 & 10: All four private submission cases blocked during validation AND import!
    const val = await svc.validateSelection({
      callerUid: 't1',
      sourceFileIds: ['in_priv_folder', 'in_priv_desc', 'legacy_cur_sub', 'legacy_hist_sub', 'legit_pdf'],
      destinationFolderId: 'custom_t1'
    });
    assert.deepEqual(val.valid.map((v) => v.sourceFileId), ['legit_pdf']);
    assert.equal(val.rejected.length, 4);
    for (const r of val.rejected) {
      assert.equal(r.code, 'PRIVATE_SUBMISSION_FORBIDDEN', `Expected PRIVATE_SUBMISSION_FORBIDDEN for ${r.sourceFileId}, got ${r.code}`);
    }

    // 11: Protected private submission destination rejected
    await assert.rejects(
      () => svc.importFile({
        callerUid: 't1',
        sourceFileId: 'legit_pdf',
        destinationFolderId: 'priv_asg_t1',
        operationId: 'op_dest_priv'
      }),
      (e) => e.code === 'PRIVATE_DESTINATION_FORBIDDEN' && e.statusCode === 403
    );

    // 12: Cross-faculty destination ownership rejected
    await assert.rejects(
      () => svc.importFile({
        callerUid: 't1',
        sourceFileId: 'legit_pdf',
        destinationFolderId: 'custom_t2',
        operationId: 'op_dest_foreign'
      }),
      (e) => (e.code === 'CROSS_FACULTY_ACCESS_DENIED' || e.code === 'UNAUTHORIZED_DESTINATION') && e.statusCode === 403
    );

    // 12b: Uncertain destination privacy fails closed
    const unverifiedDrive = createTransportBackedDriveService({
      folders,
      files,
      exposureByFolder: new Map([['custom_t1', { exposed: false, verifiedPrivate: false, privacyState: 'UNVERIFIED' }]])
    });
    const unverifiedSvc = new DriveImportService({ db, driveService: unverifiedDrive, demoModeOverride: false });
    await assert.rejects(
      () => unverifiedSvc.validateSelection({ callerUid: 't1', sourceFileIds: ['legit_pdf'], destinationFolderId: 'custom_t1' }),
      (e) => e.statusCode === 503 && e.code === 'DESTINATION_PRIVACY_UNVERIFIED'
    );

    // 12c: Uncertain subtree verification fails closed (never silently returns false!)
    const failSubtreeDrive = createTransportBackedDriveService({ folders, files, failSubtreeCheck: true });
    const failSubtreeSvc = new DriveImportService({ db, driveService: failSubtreeDrive, demoModeOverride: false });
    const failVal = await failSubtreeSvc.validateSelection({
      callerUid: 't1',
      sourceFileIds: ['legit_pdf'],
      destinationFolderId: 'root_t1'
    });
    assert.equal(failVal.valid.length, 0);
    assert.equal(failVal.rejected.length, 1);
    assert.equal(failVal.rejected[0].code, 'PRIVACY_CLASSIFICATION_UNAVAILABLE');

    // 12d: Uncertain Firestore classification fails closed
    const failDb = createMemoryDb(seed, { failCollections: new Set(['submissions']) });
    const failDbSvc = new DriveImportService({ db: failDb, driveService: drive, demoModeOverride: false });
    const failDbVal = await failDbSvc.validateSelection({
      callerUid: 't1',
      sourceFileIds: ['legit_pdf'],
      destinationFolderId: 'custom_t1'
    });
    assert.equal(failDbVal.valid.length, 0);
    assert.equal(failDbVal.rejected[0].code, 'PRIVACY_CLASSIFICATION_UNAVAILABLE');
  });
});

test('W1-14: CORS allowedHeaders permits X-Operation-Id while preserving origin restrictions', async () => {
  assert.ok(
    corsOptions.allowedHeaders.some((h) => h.toLowerCase() === 'x-operation-id'),
    'corsOptions.allowedHeaders must include X-Operation-Id'
  );
  assert.ok(!allowedOrigins.includes('*'), 'CORS must NEVER allow wildcard origin');

  const mini = express();
  mini.use(cors(corsOptions));
  mini.post('/api/drive/import/copy', (_req, res) => res.json({ ok: true }));

  const srv = await new Promise((resolve) => {
    const s = http.createServer(mini).listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const { port } = srv.address();
    const okOrigin = allowedOrigins[0];

    // Authorized origin preflight with x-operation-id -> 204
    const resOk = await fetch(`http://127.0.0.1:${port}/api/drive/import/copy`, {
      method: 'OPTIONS',
      headers: {
        Origin: okOrigin,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type,x-operation-id'
      }
    });
    assert.equal(resOk.status, 204);
    assert.equal(resOk.headers.get('access-control-allow-origin'), okOrigin);
    assert.match(resOk.headers.get('access-control-allow-headers') || '', /x-operation-id/i);

    // Unauthorized origin preflight -> rejected (no allow-origin header)
    const resBad = await fetch(`http://127.0.0.1:${port}/api/drive/import/copy`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.example.com',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization,content-type,x-operation-id'
      }
    });
    assert.equal(resBad.headers.get('access-control-allow-origin'), null);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});
