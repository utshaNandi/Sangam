/**
 * Phase 3B-2B-1 Stage 3E — Announcement Attachment Data Integrity & Security Regression Suite
 *
 * Exercises the REAL Express announcementRouter with mocked Firebase Auth (setCustomAuthService),
 * mocked Firestore (setTestDb), and mocked Drive (setCustomDriveService) — never bypassing
 * middleware or manually invoking cleanup instead of hitting the route error handler.
 *
 * Covers:
 * - Successful authenticated JSON & multipart publication + exact Firestore read counts
 * - Pre-upload authorization (zero Drive calls on unauthorized scope/allocation)
 * - Pre-multer active account/role gating (student, pending, disabled, revoked)
 * - Firestore commit succeeds then times out (DEADLINE_EXCEEDED) -> attachment preserved
 * - Ambiguous Firestore write failure -> attachment preserved + sanitized warning
 * - Definite pre-write failure after upload -> recoverable trash strictly of new file
 * - Partial upload failure -> single cleanup pass (no double-cleanup) + sanitized error
 * - Allocation & whitelist revocation occurring during upload -> 403 + pre-write cleanup
 * - Post-persistence exception -> attachment preserved
 * - Missing/contradictory cleanup ownership & provenance -> skipped
 * - Forged prevalidatedContext/validatedProfile ignored
 * - LOCAL_READ_ONLY_MODE, SANGAM_DEMO_MODE, and test mode guards inside cleanupUploadedDriveFiles
 * - Mocked production Drive REST PATCH { trashed: true } cleanup transport (never DELETE)
 * - Interrupted multipart upload & idempotent race-free temp-file cleanup
 * - Multipart field count, field size, and file count limits
 * - Attachment ownership, cross-institution, legacy compatibility, valid PDF preview/download
 */

import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

process.env.NODE_ENV = 'test';
process.env.TEST_MODE = 'true';

import { setCustomAuthService } from '../server/middleware/authMiddleware.js';
import { announcementService } from '../server/services/announcementService.js';
import { MAX_ANNOUNCEMENT_TOTAL_INLINE_BYTES } from '../server/utils/fileValidation.js';
import {
  announcementRouter,
  MAX_ANNOUNCEMENT_MULTIPART_FIELDS,
  MAX_ANNOUNCEMENT_MULTIPART_FIELD_BYTES
} from '../server/routes/announcementRoutes.js';

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
const INST = 'UEMK';
const OTHER_INST = 'OTHER_INST';

const TOKEN_TO_UID = {
  'tok-dir1': 'dir1',
  'tok-fac1': 'fac1',
  'tok-fac2': 'fac2',
  'tok-fac-other': 'fac_other',
  'tok-stu1': 'stu1',
  'tok-pend1': 'pend1',
  'tok-dis1': 'dis1',
  'tok-rev1': 'rev1'
};

setCustomAuthService({
  async verifyIdToken(token) {
    const uid = TOKEN_TO_UID[token];
    if (!uid) {
      const err = new Error('Invalid test token');
      err.code = 'auth/argument-error';
      throw err;
    }
    return { uid, email: `${uid}@sec.example.edu` };
  }
});

function createMockDb(initial = {}) {
  const store = {
    users: structuredClone(initial.users || {}),
    authorized_staff: structuredClone(initial.authorized_staff || {}),
    authorized_roles: structuredClone(initial.authorized_roles || {}),
    teacher_allocations: structuredClone(initial.teacher_allocations || {}),
    announcements: structuredClone(initial.announcements || {})
  };

  let announcementWriteMode = 'ok'; // 'ok' | 'commit_then_timeout' | 'ambiguous_error'
  const readStats = {
    users: 0,
    authorized_staff: 0,
    authorized_roles: 0,
    teacher_allocations_batch_calls: 0,
    teacher_allocations_batch_docs: 0,
    teacher_allocations_query: 0,
    announcements: 0,
    total: 0
  };

  function recordRead(collectionName, isBatch = false) {
    if (collectionName === 'teacher_allocations') {
      if (isBatch) readStats.teacher_allocations_batch_docs++;
      else readStats.teacher_allocations_query++;
    } else if (readStats[collectionName] !== undefined) {
      readStats[collectionName]++;
    }
    readStats.total++;
  }

  function resetReadStats() {
    for (const k of Object.keys(readStats)) readStats[k] = 0;
  }

  const db = {
    store,
    readStats,
    resetReadStats,
    setAnnouncementWriteMode(mode) { announcementWriteMode = mode; },
    async getAll(...refs) {
      if (refs.some((r) => r?._collection === 'teacher_allocations')) {
        readStats.teacher_allocations_batch_calls++;
      }
      return refs.map((ref) => ref._getSync(true));
    },
    collection(name) {
      if (!store[name]) store[name] = {};
      return {
        doc(id) {
          const ref = {
            _collection: name,
            _id: id,
            _getSync(isBatch = false) {
              recordRead(name, isBatch);
              const data = store[name][id];
              return { exists: data !== undefined, id, data: () => (data ? structuredClone(data) : undefined) };
            },
            async get() { return ref._getSync(false); },
            async set(data) {
              if (name === 'announcements') {
                if (announcementWriteMode === 'commit_then_timeout') {
                  // Simulate Firestore committing server-side while client receives DEADLINE_EXCEEDED
                  store[name][id] = structuredClone(data);
                  const err = new Error('DEADLINE_EXCEEDED: secret internal path users/private@example.edu');
                  err.code = 4;
                  throw err;
                }
                if (announcementWriteMode === 'ambiguous_error') {
                  const err = new Error('UNAVAILABLE: network reset secret token ya29.secret');
                  err.code = 14;
                  throw err;
                }
              }
              store[name][id] = structuredClone(data);
            }
          };
          return ref;
        },
        where(field, op, val) {
          const filters = [{ field, op, val }];
          const q = {
            where(f2, o2, v2) { filters.push({ field: f2, op: o2, val: v2 }); return q; },
            async get() {
              const docs = Object.entries(store[name] || {})
                .filter(([, d]) => filters.every((f) => f.op === '==' && d?.[f.field] === f.val))
                .map(([id, d]) => ({ id, data: () => structuredClone(d) }));
              recordRead(name, false);
              return { docs, size: docs.length, forEach: (cb) => docs.forEach(cb) };
            }
          };
          return q;
        },
        async get() {
          const docs = Object.entries(store[name] || {}).map(([id, d]) => ({ id, data: () => structuredClone(d) }));
          recordRead(name, false);
          return { docs, size: docs.length, forEach: (cb) => docs.forEach(cb) };
        }
      };
    }
  };
  return db;
}

function createMockDrive({
  failOnUploadNumber = null,
  failTokenError = null,
  failDownloadError = null,
  onUploadHook = null,
  exposeTrash = true,
  exposeDelete = true
} = {}) {
  const preExisting = new Set(['pre_existing_drive_file_1']);
  const files = new Map([['pre_existing_drive_file_1', PDF_BYTES]]);
  const trashed = new Set();
  const calls = { token: 0, folder: 0, upload: 0, download: 0, trash: [], delete: [] };
  let uploadSeq = 0;

  const svc = {
    calls,
    files,
    trashed,
    preExisting,
    async getValidAccessToken() {
      calls.token++;
      if (failTokenError) throw failTokenError;
      return 'mock-drive-access-token';
    },
    async getOrCreateCourseworkFolder() {
      calls.folder++;
      return { id: 'root_folder_1' };
    },
    async findFolderByName() { return { id: 'ann_folder_1' }; },
    async createSubfolder() { return { id: 'ann_folder_1' }; },
    async uploadFileToFolder(_folderId, _name, _mime, buf) {
      calls.upload++;
      uploadSeq++;
      if (failOnUploadNumber && uploadSeq === failOnUploadNumber) {
        throw new Error('DRIVE_INTERNAL_UPLOAD_TOKEN_LEAK=ya29.secret');
      }
      const id = `drive_new_${uploadSeq}`;
      files.set(id, buf);
      if (typeof onUploadHook === 'function') {
        await onUploadHook(uploadSeq, id);
      }
      return { id };
    },
    async downloadFile(id) {
      calls.download++;
      if (failDownloadError) throw failDownloadError;
      if (!files.has(id) || trashed.has(id)) throw new Error('Drive file not found secret');
      return files.get(id);
    }
  };

  if (exposeTrash) {
    svc.trashFile = async (id) => {
      calls.trash.push(id);
      trashed.add(id);
    };
  }
  if (exposeDelete) {
    svc.deleteFile = async (id) => {
      calls.delete.push(id);
      files.delete(id);
    };
  }
  return svc;
}

function seedFixture() {
  return {
    users: {
      dir1: { uid: 'dir1', email: 'dir1@sec.example.edu', name: 'Director One', role: 'director', status: 'active', institution: INST },
      fac1: { uid: 'fac1', email: 'fac1@sec.example.edu', name: 'Faculty One', role: 'faculty', status: 'active', institution: INST, department: 'Computer Science' },
      fac2: { uid: 'fac2', email: 'fac2@sec.example.edu', name: 'Faculty Unallocated', role: 'faculty', status: 'active', institution: INST, department: 'Mechanical Engineering' },
      fac_other: { uid: 'fac_other', email: 'other@sec.example.edu', name: 'Other Inst Fac', role: 'faculty', status: 'active', institution: OTHER_INST, department: 'Computer Science' },
      stu1: { uid: 'stu1', email: 'stu1@sec.example.edu', name: 'Student One', role: 'student', status: 'active', institution: INST, department: 'Computer Science', year: '2nd Year', section: 'Sec A' },
      pend1: { uid: 'pend1', email: 'pend1@sec.example.edu', role: 'faculty', status: 'pending_approval', institution: INST },
      dis1: { uid: 'dis1', email: 'dis1@sec.example.edu', role: 'faculty', status: 'active', disabled: true, institution: INST },
      rev1: { uid: 'rev1', email: 'rev1@sec.example.edu', role: 'faculty', status: 'active', institution: INST }
    },
    authorized_staff: {
      'dir1@sec.example.edu': { role: 'director', authorized: true },
      'fac1@sec.example.edu': { role: 'faculty', authorized: true },
      'fac2@sec.example.edu': { role: 'faculty', authorized: true },
      'other@sec.example.edu': { role: 'faculty', authorized: true },
      'dis1@sec.example.edu': { role: 'faculty', authorized: true },
      'rev1@sec.example.edu': { role: 'faculty', authorized: false }
    },
    authorized_roles: {},
    teacher_allocations: {
      'fac1_Computer Science_2nd Year_Sec A': {
        teacherUid: 'fac1', institution: INST, department: 'Computer Science', year: '2nd Year', section: 'Sec A', authorized: true
      }
    },
    announcements: {}
  };
}

function buildTestApp({ readOnly = false, throwOnResJsonAfterPublish = false } = {}) {
  const app = express();
  app.use((req, res, next) => {
    if (readOnly && !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())) {
      return res.status(403).json({ success: false, code: 'LOCAL_READ_ONLY_MODE', error: 'Forbidden' });
    }
    if (throwOnResJsonAfterPublish) {
      const origJson = res.json.bind(res);
      res.json = (body) => {
        if (body?.success === true && body?.announcement?.id) {
          throw new Error('POST_PERSIST_SERIALIZATION_BOOM');
        }
        return origJson(body);
      };
    }
    next();
  });
  app.use('/api/announcements', express.json({ limit: '1mb' }), announcementRouter);
  return app;
}

async function withServer(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`, port);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function buildMultipartForm(fields = {}, files = []) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
  for (const f of files) {
    fd.append('files', new Blob([f.buf], { type: f.mime || 'application/pdf' }), f.name || 'notice.pdf');
  }
  return fd;
}

function listAnnouncementTempFiles() {
  const dir = path.join(process.cwd(), 'uploads', 'announcements');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}\n        ${err.stack || err.message}`);
  }
}

console.log('\n=== Announcement Attachment Security & Integrity Suite (Stage 3E) ===\n');

// Test 1: Successful authenticated JSON & multipart publication + read-count verification
await test('1. Successful authenticated JSON and multipart publication with reduced Firestore reads', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive();
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);

  await withServer(buildTestApp(), async (base) => {
    // JSON publish (no upload): reuses WeakMap-verified profile & prevalidated context
    db.resetReadStats();
    const jsonResp = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-fac1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'JSON Notice',
        content: 'Schedule update',
        scopeType: 'section',
        department: 'Computer Science',
        year: '2nd Year',
        section: 'Sec A'
      })
    });
    assert.equal(jsonResp.status, 201);
    const jsonBody = await jsonResp.json();
    assert.equal(jsonBody.success, true);
    // Exactly 1 profile lookup (1 users + 1 authorized_staff + 1 authorized_roles = 3)
    assert.equal(db.readStats.users, 1, `Expected 1 users read for JSON POST, got ${db.readStats.users}`);
    assert.equal(db.readStats.authorized_staff, 1);
    assert.equal(db.readStats.authorized_roles, 1);
    assert.equal(db.readStats.teacher_allocations_batch_calls, 1, 'Expected 1 allocation getAll batch call for JSON POST');
    const jsonStats = { ...db.readStats };
    assert.equal(drive.calls.upload, 0);

    // Multipart publish (with PDF): saves pre-upload profile read, preserves fresh post-upload revalidation!
    db.resetReadStats();
    const fd = buildMultipartForm(
      {
        title: 'Multipart Notice',
        content: 'Please read attached PDF',
        scopeType: 'section',
        department: 'Computer Science',
        year: '2nd Year',
        section: 'Sec A'
      },
      [{ name: 'syllabus.pdf', buf: PDF_BYTES }]
    );
    const mpResp = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-fac1' },
      body: fd
    });
    assert.equal(mpResp.status, 201);
    const mpBody = await mpResp.json();
    assert.equal(mpBody.announcement.attachments.length, 1);
    assert.equal(mpBody.announcement.attachments[0].ownerUid, 'fac1');
    assert.equal(mpBody.announcement.attachments[0].createdInCurrentRequest, undefined, 'Internal provenance flag must never persist to Firestore');
    // Exactly 2 profile lookups (pre-multer + fresh post-upload TOCTOU check; saved 1 redundant pre-upload lookup!)
    assert.equal(db.readStats.users, 2, `Expected 2 users reads for multipart POST, got ${db.readStats.users}`);
    assert.equal(db.readStats.authorized_staff, 2);
    assert.equal(db.readStats.authorized_roles, 2);
    assert.equal(db.readStats.teacher_allocations_batch_calls, 2, 'Expected 2 allocation getAll batch calls (pre + post upload)');
    assert.equal(drive.calls.upload, 1);
    console.log(`        [ReadStats JSON] users=${jsonStats.users} staff=${jsonStats.authorized_staff} roles=${jsonStats.authorized_roles} allocBatches=${jsonStats.teacher_allocations_batch_calls} allocDocs=${jsonStats.teacher_allocations_batch_docs} total=${jsonStats.total}`);
    console.log(`        [ReadStats MP]   users=${db.readStats.users} staff=${db.readStats.authorized_staff} roles=${db.readStats.authorized_roles} allocBatches=${db.readStats.teacher_allocations_batch_calls} allocDocs=${db.readStats.teacher_allocations_batch_docs} total=${db.readStats.total}`);
  });
  assert.equal(listAnnouncementTempFiles().length, 0);
});

// Test 2: Unauthorized scope & unallocated faculty rejected via real Express route (zero Drive calls)
await test('2. Unauthorized scope and unallocated faculty rejected via Express route with zero Drive calls', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive();
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);

  await withServer(buildTestApp(), async (base) => {
    const r1 = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-fac1' },
      body: buildMultipartForm({ title: 'Bad Scope', content: 'Body', scopeType: 'institution' }, [{ name: 'a.pdf', buf: PDF_BYTES }])
    });
    assert.equal(r1.status, 403);
    assert.equal((await r1.json()).code, 'TEACHER_SCOPE_FORBIDDEN');

    const r2 = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-fac2' },
      body: buildMultipartForm(
        { title: 'Unalloc', content: 'Body', scopeType: 'section', department: 'Computer Science', year: '2nd Year', section: 'Sec A' },
        [{ name: 'b.pdf', buf: PDF_BYTES }]
      )
    });
    assert.equal(r2.status, 403);
    assert.equal((await r2.json()).code, 'UNAUTHORIZED_ALLOCATION');
  });

  assert.equal(drive.calls.token, 0);
  assert.equal(drive.calls.folder, 0);
  assert.equal(drive.calls.upload, 0);
  assert.equal(listAnnouncementTempFiles().length, 0);
});

// Test 3: Pre-multer active account & role gating via real Express route
await test('3. Pre-multer check blocks student, pending, disabled, and revoked accounts via Express route', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive();
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);

  const postLayer = announcementRouter.stack.find(
    (layer) => layer.route && layer.route.path === '/' && layer.route.methods.post
  );
  const handlerNames = postLayer.route.stack.map((s) => s.name);
  assert.ok(handlerNames.indexOf('verifyFirebaseToken') < handlerNames.indexOf('requireActiveAnnouncementPublisher'));
  assert.ok(handlerNames.indexOf('requireActiveAnnouncementPublisher') < handlerNames.indexOf('handleOptionalAnnouncementUpload'));

  await withServer(buildTestApp(), async (base) => {
    for (const token of ['tok-stu1', 'tok-pend1', 'tok-dis1', 'tok-rev1']) {
      const resp = await fetch(`${base}/api/announcements`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: buildMultipartForm({ title: 'Blocked', content: 'Body', scopeType: 'institution' }, [{ name: 'x.pdf', buf: PDF_BYTES }])
      });
      assert.equal(resp.status, 403, `Expected 403 for ${token}`);
    }
  });
  assert.equal(drive.calls.token, 0);
  assert.equal(drive.calls.upload, 0);
  assert.equal(listAnnouncementTempFiles().length, 0);
});

// Test 4: Firestore commit succeeds, response times out -> Drive file MUST be preserved
await test('4. Firestore commit succeeds then times out (DEADLINE_EXCEEDED): Drive attachment is preserved', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive();
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);
  db.setAnnouncementWriteMode('commit_then_timeout');

  await withServer(buildTestApp(), async (base) => {
    const resp = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-dir1' },
      body: buildMultipartForm({ title: 'Timeout Test', content: 'Body', scopeType: 'institution' }, [{ name: 'keep.pdf', buf: PDF_BYTES }])
    });
    assert.equal(resp.status, 500);
    const body = await resp.json();
    assert.equal(body.error.includes('secret internal path'), false);
  });

  // Announcement IS in Firestore and Drive attachment MUST NOT be trashed or deleted!
  assert.equal(Object.keys(db.store.announcements).length, 1);
  assert.deepEqual(drive.calls.trash, []);
  assert.deepEqual(drive.calls.delete, []);
  assert.equal(drive.files.has('drive_new_1'), true);
  assert.equal(drive.trashed.has('drive_new_1'), false);
  assert.equal(drive.files.has('pre_existing_drive_file_1'), true);
});

// Test 5: Ambiguous Firestore write failure -> Drive file MUST be preserved
await test('5. Ambiguous Firestore write failure (UNAVAILABLE): Drive attachment is preserved and error sanitized', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive();
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);
  db.setAnnouncementWriteMode('ambiguous_error');

  await withServer(buildTestApp(), async (base) => {
    const resp = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-dir1' },
      body: buildMultipartForm({ title: 'Ambiguous Fail', content: 'Body', scopeType: 'institution' }, [{ name: 'keep2.pdf', buf: PDF_BYTES }])
    });
    assert.equal(resp.status, 500);
    const body = await resp.json();
    assert.equal(body.error.includes('ya29.'), false);
  });

  assert.deepEqual(drive.calls.trash, []);
  assert.deepEqual(drive.calls.delete, []);
  assert.equal(drive.files.has('drive_new_1'), true);
  assert.equal(drive.trashed.has('drive_new_1'), false);
});

// Test 6: Partial upload failure triggers single recoverable trash pass (no double-cleanup)
await test('6. Partial upload failure trashes only current-request file once and sanitizes Drive error', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive({ failOnUploadNumber: 2 });
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);

  await withServer(buildTestApp(), async (base) => {
    const resp = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-dir1' },
      body: buildMultipartForm(
        { title: 'Partial Fail', content: 'Body', scopeType: 'institution' },
        [
          { name: 'first.pdf', buf: PDF_BYTES },
          { name: 'second.pdf', buf: PDF_BYTES }
        ]
      )
    });
    assert.equal(resp.status, 502);
    const body = await resp.json();
    assert.equal(body.code, 'ATTACHMENT_UPLOAD_FAILED');
    assert.equal(body.error.includes('ya29.'), false);
  });

  // Trashed ONCE (not double-cleaned by route catch block!), never permanently deleted!
  assert.deepEqual(drive.calls.trash, ['drive_new_1']);
  assert.deepEqual(drive.calls.delete, []);
  assert.equal(drive.trashed.has('drive_new_1'), true);
  assert.equal(drive.trashed.has('pre_existing_drive_file_1'), false);
  assert.equal(Object.keys(db.store.announcements).length, 0);
  assert.equal(listAnnouncementTempFiles().length, 0);
});

// Test 7: Allocation revocation DURING upload -> definite pre-write 403 + recoverable trash
await test('7. Allocation revocation during upload returns 403 and trashes only newly uploaded Drive file', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive({
    onUploadHook: async () => {
      db.store.teacher_allocations['fac1_Computer Science_2nd Year_Sec A'].authorized = false;
    }
  });
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);

  await withServer(buildTestApp(), async (base) => {
    const resp = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-fac1' },
      body: buildMultipartForm(
        { title: 'Revoked Mid Upload', content: 'Body', scopeType: 'section', department: 'Computer Science', year: '2nd Year', section: 'Sec A' },
        [{ name: 'mid.pdf', buf: PDF_BYTES }]
      )
    });
    assert.equal(resp.status, 403);
    assert.equal((await resp.json()).code, 'UNAUTHORIZED_ALLOCATION');
  });

  assert.equal(Object.keys(db.store.announcements).length, 0);
  assert.deepEqual(drive.calls.trash, ['drive_new_1']);
  assert.deepEqual(drive.calls.delete, []);
  assert.equal(drive.trashed.has('pre_existing_drive_file_1'), false);
});

// Test 8: Whitelist revocation DURING upload -> definite pre-write 403 + recoverable trash
await test('8. Staff whitelist revocation during upload returns 403 and trashes newly uploaded Drive file', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive({
    onUploadHook: async () => {
      db.store.authorized_staff['fac1@sec.example.edu'].authorized = false;
    }
  });
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);

  await withServer(buildTestApp(), async (base) => {
    const resp = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-fac1' },
      body: buildMultipartForm(
        { title: 'Whitelist Revoked', content: 'Body', scopeType: 'section', department: 'Computer Science', year: '2nd Year', section: 'Sec A' },
        [{ name: 'wl.pdf', buf: PDF_BYTES }]
      )
    });
    assert.equal(resp.status, 403);
  });

  assert.equal(Object.keys(db.store.announcements).length, 0);
  assert.deepEqual(drive.calls.trash, ['drive_new_1']);
  assert.deepEqual(drive.calls.delete, []);
});

// Test 9: Post-persistence exception MUST NOT trash or delete Drive attachments
await test('9. Post-persistence exception after Firestore write preserves Drive attachment', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive();
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);

  await withServer(buildTestApp({ throwOnResJsonAfterPublish: true }), async (base) => {
    const resp = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-dir1' },
      body: buildMultipartForm({ title: 'Post Persist Err', content: 'Body', scopeType: 'institution' }, [{ name: 'ok.pdf', buf: PDF_BYTES }])
    });
    assert.equal(resp.status, 500);
  });

  assert.equal(Object.keys(db.store.announcements).length, 1);
  assert.deepEqual(drive.calls.trash, []);
  assert.deepEqual(drive.calls.delete, []);
  assert.equal(drive.trashed.size, 0);
});

// Test 10: Cleanup ownership, provenance, read-only, demo, and test guards + mocked production PATCH transport
await test('10. Cleanup guards enforce ownership, provenance, LOCAL_READ_ONLY_MODE, demo/test isolation, and REST PATCH trash', async () => {
  const drive = createMockDrive();

  // Missing ownerUid
  const r1 = await announcementService.cleanupUploadedDriveFiles({
    createdFiles: [{ driveFileId: 'drive_new_1', ownerUid: 'dir1', createdInCurrentRequest: true }],
    driveService: drive,
    accessToken: 'tok'
  });
  assert.equal(r1.skippedReason, 'MISSING_OWNER_UID');
  assert.equal(drive.calls.trash.length, 0);

  // Mismatched ownerUid & missing createdInCurrentRequest provenance
  const r2 = await announcementService.cleanupUploadedDriveFiles({
    createdFiles: [
      { driveFileId: 'pre_existing_drive_file_1', ownerUid: 'dir1', createdInCurrentRequest: false },
      { driveFileId: 'drive_other_owner', ownerUid: 'fac1', createdInCurrentRequest: true },
      { driveFileId: 'drive_no_owner', createdInCurrentRequest: true }
    ],
    driveService: drive,
    accessToken: 'tok',
    ownerUid: 'dir1'
  });
  assert.equal(r2.trashedCount, 0);
  assert.equal(r2.deletedCount, 0);
  assert.equal(r2.skippedCount, 3);
  assert.equal(drive.calls.trash.length, 0);

  // LOCAL_READ_ONLY_MODE blocks cleanup directly at service level (even with mock trashFile!)
  const prevReadOnly = process.env.LOCAL_READ_ONLY_MODE;
  process.env.LOCAL_READ_ONLY_MODE = 'true';
  try {
    const r3 = await announcementService.cleanupUploadedDriveFiles({
      createdFiles: [{ driveFileId: 'drive_new_1', ownerUid: 'dir1', createdInCurrentRequest: true }],
      driveService: drive,
      accessToken: 'tok',
      ownerUid: 'dir1'
    });
    assert.equal(r3.skippedReason, 'LOCAL_READ_ONLY_MODE');
    assert.equal(drive.calls.trash.length, 0);
  } finally {
    if (prevReadOnly === undefined) delete process.env.LOCAL_READ_ONLY_MODE;
    else process.env.LOCAL_READ_ONLY_MODE = prevReadOnly;
  }

  // Demo & test mode block external fetch fallback when driveService has no trashFile
  // AND permanent deleteFile() fallback is NEVER called in any mode!
  const deleteOnlyDrive = createMockDrive({ exposeTrash: false, exposeDelete: true });
  const rDeleteOnlyTest = await announcementService.cleanupUploadedDriveFiles({
    createdFiles: [{ driveFileId: 'drive_new_9', ownerUid: 'dir1', createdInCurrentRequest: true }],
    driveService: deleteOnlyDrive,
    accessToken: 'ya29.mock',
    ownerUid: 'dir1'
  });
  assert.equal(rDeleteOnlyTest.deletedCount, 0);
  assert.equal(rDeleteOnlyTest.trashedCount, 0);
  assert.equal(rDeleteOnlyTest.skippedReason, 'OFFLINE_OR_TEST_MODE');
  assert.deepEqual(deleteOnlyDrive.calls.delete, [], 'cleanupUploadedDriveFiles must NEVER invoke deleteFile()');

  const noMethodDrive = createMockDrive({ exposeTrash: false, exposeDelete: false });
  const origFetch = globalThis.fetch;
  const fetchCalls = [];
  globalThis.fetch = async (url, opts) => {
    fetchCalls.push({ url: String(url), method: opts?.method, body: opts?.body, auth: opts?.headers?.Authorization });
    return { ok: true, status: 200 };
  };

  const savedEnv = {
    NODE_ENV: process.env.NODE_ENV,
    TEST_MODE: process.env.TEST_MODE,
    SANGAM_DEMO_MODE: process.env.SANGAM_DEMO_MODE,
    LOCAL_READ_ONLY_MODE: process.env.LOCAL_READ_ONLY_MODE
  };
  try {
    // Test mode blocks REST fetch
    const rTest = await announcementService.cleanupUploadedDriveFiles({
      createdFiles: [{ driveFileId: 'drive_new_9', ownerUid: 'dir1', createdInCurrentRequest: true }],
      driveService: noMethodDrive,
      accessToken: 'ya29.mock',
      ownerUid: 'dir1'
    });
    assert.equal(rTest.skippedReason, 'OFFLINE_OR_TEST_MODE');
    assert.equal(fetchCalls.length, 0);

    // Demo mode blocks REST fetch
    process.env.NODE_ENV = 'development';
    process.env.TEST_MODE = 'false';
    process.env.SANGAM_DEMO_MODE = 'true';
    const rDemo = await announcementService.cleanupUploadedDriveFiles({
      createdFiles: [{ driveFileId: 'drive_new_9', ownerUid: 'dir1', createdInCurrentRequest: true }],
      driveService: noMethodDrive,
      accessToken: 'ya29.mock',
      ownerUid: 'dir1'
    });
    assert.equal(rDemo.skippedReason, 'OFFLINE_OR_TEST_MODE');
    assert.equal(fetchCalls.length, 0);

    // Production-like env with deleteFile-only service + MOCKED fetch -> skips deleteFile(), issues PATCH { trashed: true }!
    process.env.SANGAM_DEMO_MODE = 'false';
    process.env.LOCAL_READ_ONLY_MODE = 'false';
    const rProd = await announcementService.cleanupUploadedDriveFiles({
      createdFiles: [
        { driveFileId: 'drive_new_9', ownerUid: 'dir1', createdInCurrentRequest: true },
        { driveFileId: 'drive_new_9', ownerUid: 'dir1', createdInCurrentRequest: true } // duplicate deduped
      ],
      driveService: deleteOnlyDrive,
      accessToken: 'ya29.mock',
      ownerUid: 'dir1'
    });
    assert.equal(rProd.trashedCount, 1);
    assert.equal(rProd.deletedCount, 0);
    assert.deepEqual(deleteOnlyDrive.calls.delete, [], 'Production cleanup must NEVER invoke deleteFile()');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].method, 'PATCH');
    assert.equal(fetchCalls[0].url, 'https://www.googleapis.com/drive/v3/files/drive_new_9');
    assert.deepEqual(JSON.parse(fetchCalls[0].body), { trashed: true });
    assert.equal(fetchCalls[0].auth, 'Bearer ya29.mock');
  } finally {
    globalThis.fetch = origFetch;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// Test 11: Forged prevalidatedContext / validatedProfile ignored + combined limits
await test('11. Forged prevalidated context ignored; combined attachment & inline limits enforced', async () => {
  const db = createMockDb(seedFixture());
  announcementService.setTestDb(db);

  // Forged prevalidatedContext must NOT bypass allocation check
  await assert.rejects(
    () => announcementService.createAnnouncement({
      callerUid: 'fac2',
      title: 'Forged',
      content: 'Body',
      scopeType: 'section',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Sec A',
      prevalidatedContext: {
        cleanTitle: 'Forged',
        cleanContent: 'Body',
        normalizedCategory: 'general',
        normalizedScope: 'section',
        trustedInstitution: INST,
        targetDepartment: 'Computer Science',
        targetYear: '2nd Year',
        targetSection: 'Sec A',
        profile: { uid: 'fac2', role: 'director', institution: INST },
        role: 'director',
        sanitizedAttachments: [],
        totalInlineDecodedBytes: 0
      }
    }),
    (err) => err.statusCode === 403 && err.code === 'UNAUTHORIZED_ALLOCATION' && err.persistenceAttempted === false
  );

  const clientLinks = Array.from({ length: 8 }, (_, i) => ({
    id: `c${i}`, name: `l${i}.pdf`, type: 'application/pdf', size: 100, url: `https://example.com/f${i}.pdf`
  }));
  const serverLinks = Array.from({ length: 3 }, (_, i) => ({
    id: `s${i}`, name: `u${i}.pdf`, type: 'application/pdf', size: 100, storageProvider: 'drive', driveFileId: `d${i}`, ownerUid: 'dir1'
  }));
  await assert.rejects(
    () => announcementService.createAnnouncement({
      callerUid: 'dir1', title: 'Too Many', content: 'Body', scopeType: 'institution',
      attachments: clientLinks, serverUploadedAttachments: serverLinks
    }),
    (err) => err.statusCode === 400 && err.code === 'TOO_MANY_ATTACHMENTS' && err.persistenceAttempted === false
  );

  const halfPayload = Buffer.concat([PDF_BYTES, Buffer.alloc(400 * 1024 - PDF_BYTES.length, 0x20)]);
  const halfUri = `data:application/pdf;base64,${halfPayload.toString('base64')}`;
  await assert.rejects(
    () => announcementService.createAnnouncement({
      callerUid: 'dir1', title: 'Too Big Inline', content: 'Body', scopeType: 'institution',
      attachments: [{ id: 'ci', name: 'c.pdf', type: 'application/pdf', size: halfPayload.length, url: halfUri }],
      serverUploadedAttachments: [{ id: 'si', name: 's.pdf', type: 'application/pdf', size: halfPayload.length, storageProvider: 'inline', url: halfUri }]
    }),
    (err) => err.statusCode === 400 && err.code === 'ATTACHMENT_PAYLOAD_TOO_LARGE' && err.persistenceAttempted === false
  );
  assert.ok(halfPayload.length * 2 > MAX_ANNOUNCEMENT_TOTAL_INLINE_BYTES);
});

// Test 12: Interrupted multipart upload cleans up temp files with zero Drive/Firestore operations
await test('12. Interrupted multipart upload leaves zero temp files and performs zero Drive/Firestore writes', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive();
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);

  await withServer(buildTestApp(), async (_base, port) => {
    const boundary = '----SangamAbortBoundary';
    const partialBody =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="title"\r\n\r\nAborted\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="files"; filename="partial.pdf"\r\n` +
      `Content-Type: application/pdf\r\n\r\n%PDF-1.4\npartial-content-no-closing-boundary`;

    await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/api/announcements',
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok-dir1',
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': Buffer.byteLength(partialBody) + 5000
        }
      });
      req.on('error', () => resolve());
      req.write(partialBody);
      setTimeout(() => {
        req.destroy();
        setTimeout(resolve, 150);
      }, 50);
    });
  });

  // Allow Windows fs write-stream close + unlink callback to settle after socket destroy
  const deadline = Date.now() + 2000;
  while (listAnnouncementTempFiles().length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(listAnnouncementTempFiles().length, 0, 'Interrupted multipart upload must not leave orphaned temp files');
  assert.equal(drive.calls.upload, 0);
  assert.equal(Object.keys(db.store.announcements).length, 0);
});

// Test 13: Multipart field count, field size, and attachment count limits
await test('13. Multipart field count, field size, and file count limits enforced cleanly', async () => {
  const db = createMockDb(seedFixture());
  const drive = createMockDrive();
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);

  await withServer(buildTestApp(), async (base) => {
    // Too many fields
    const fdFields = new FormData();
    for (let i = 0; i < MAX_ANNOUNCEMENT_MULTIPART_FIELDS + 2; i++) {
      fdFields.append(`extra_${i}`, 'v');
    }
    const rFields = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-dir1' },
      body: fdFields
    });
    assert.equal(rFields.status, 400);
    assert.equal((await rFields.json()).code, 'TOO_MANY_FORM_FIELDS');

    // Field value exceeding 1 MB
    const fdBigField = new FormData();
    fdBigField.append('title', 'Big');
    fdBigField.append('content', 'x'.repeat(MAX_ANNOUNCEMENT_MULTIPART_FIELD_BYTES + 1024));
    const rBig = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-dir1' },
      body: fdBigField
    });
    assert.equal(rBig.status, 413);
    assert.equal((await rBig.json()).code, 'FIELD_TOO_LARGE');

    // Too many files (>10)
    const fdFiles = buildMultipartForm(
      { title: 'Many', content: 'Body', scopeType: 'institution' },
      Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.pdf`, buf: PDF_BYTES }))
    );
    const rFiles = await fetch(`${base}/api/announcements`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-dir1' },
      body: fdFiles
    });
    assert.equal(rFiles.status, 400);
    assert.equal((await rFiles.json()).code, 'TOO_MANY_ATTACHMENTS');
  });

  assert.equal(drive.calls.upload, 0);
  assert.equal(listAnnouncementTempFiles().length, 0);
});

// Test 14: Attachment ownership, cross-institution, legacy compatibility, valid PDF preview/download & sanitized errors
await test('14. Valid PDF preview/download, ownership checks, cross-institution rejection, and legacy compatibility', async () => {
  const fixture = seedFixture();
  fixture.announcements.ann_bad_owner = {
    id: 'ann_bad_owner', title: 'Mismatch', content: 'Body', scopeType: 'institution', institution: INST, authorUid: 'dir1',
    attachments: [{ id: 'att1', name: 'secret.pdf', type: 'application/pdf', storageProvider: 'drive', driveFileId: 'pre_existing_drive_file_1', ownerUid: 'fac1' }]
  };
  fixture.announcements.ann_cross_att = {
    id: 'ann_cross_att', title: 'Cross', content: 'Body', scopeType: 'institution', institution: INST, authorUid: 'dir1',
    attachments: [{ id: 'att1', name: 'cross.pdf', type: 'application/pdf', storageProvider: 'drive', driveFileId: 'pre_existing_drive_file_1', ownerUid: 'dir1', institution: OTHER_INST }]
  };
  fixture.announcements.ann_legacy = {
    id: 'ann_legacy', title: 'Legacy', content: 'Body', scopeType: 'institution', institution: INST, authorUid: 'dir1',
    attachments: [{ id: 'att_leg', name: 'legacy.pdf', type: 'application/pdf', storageProvider: 'drive', driveFileId: 'pre_existing_drive_file_1' }]
  };
  const db = createMockDb(fixture);
  const drive = createMockDrive();
  announcementService.setTestDb(db);
  announcementService.setCustomDriveService(drive);

  await withServer(buildTestApp(), async (base) => {
    // Ownership mismatch -> 403
    const rBadOwner = await fetch(`${base}/api/announcements/ann_bad_owner/attachments/att1/download`, {
      headers: { Authorization: 'Bearer tok-stu1' }
    });
    assert.equal(rBadOwner.status, 403);
    assert.equal((await rBadOwner.json()).code, 'ATTACHMENT_OWNERSHIP_MISMATCH');

    // Cross-institution -> 403
    const rCross = await fetch(`${base}/api/announcements/ann_cross_att/attachments/att1/download`, {
      headers: { Authorization: 'Bearer tok-stu1' }
    });
    assert.equal(rCross.status, 403);
    assert.equal((await rCross.json()).code, 'FORBIDDEN_INSTITUTION');

    // Legacy inline PDF preview
    const rPreview = await fetch(`${base}/api/announcements/ann_legacy/attachments/att_leg/download?inline=1`, {
      headers: { Authorization: 'Bearer tok-stu1' }
    });
    assert.equal(rPreview.status, 200);
    assert.equal(rPreview.headers.get('content-type'), 'application/pdf');
    assert.equal(rPreview.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((rPreview.headers.get('content-disposition') || '').startsWith('inline;'));
    const previewBytes = Buffer.from(await rPreview.arrayBuffer());
    assert.deepEqual(previewBytes, PDF_BYTES);

    // Legacy attachment download
    const rDl = await fetch(`${base}/api/announcements/ann_legacy/attachments/att_leg/download`, {
      headers: { Authorization: 'Bearer tok-stu1' }
    });
    assert.equal(rDl.status, 200);
    assert.ok((rDl.headers.get('content-disposition') || '').startsWith('attachment;'));

    // Cross-institution user blocked from downloading
    const rOtherInst = await fetch(`${base}/api/announcements/ann_legacy/attachments/att_leg/download`, {
      headers: { Authorization: 'Bearer tok-fac-other' }
    });
    assert.equal(rOtherInst.status, 403);

    // Sanitized Drive download error
    announcementService.setCustomDriveService(createMockDrive({ failDownloadError: new Error('token ya29.secret leaked') }));
    const rErr = await fetch(`${base}/api/announcements/ann_legacy/attachments/att_leg/download`, {
      headers: { Authorization: 'Bearer tok-stu1' }
    });
    assert.equal(rErr.status, 502);
    const errBody = await rErr.json();
    assert.equal(errBody.error.includes('ya29.'), false);
  });
});

// Cleanup test hooks
setCustomAuthService(null);
announcementService.setCustomDriveService(null);
announcementService.setTestDb(null);

console.log(`\nANNOUNCEMENT ATTACHMENT SECURITY RESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
