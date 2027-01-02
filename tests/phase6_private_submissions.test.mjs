import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TEST_MODE = 'true';
process.env.NODE_ENV = 'test';
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

import { GoogleDriveService } from '../server/services/googleDriveService.js';
import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { subjectService } from '../server/services/subjectService.js';
import { classifyFile, classifyFolder, FOLDER_CATEGORIES, FILE_CATEGORIES } from '../server/services/drivePermissionService.js';
import { encrypt } from '../server/services/encryptionService.js';
import { MockGoogleDriveAdapter } from '../scripts/demo_drive_adapter.mjs';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    failed++;
  }
}

class MockFirestore {
  constructor() {
    this.store = {
      users: {}, authorized_staff: {}, authorized_roles: {},
      subjects: {}, teacher_allocations: {}, teacher_subject_assignments: {},
      faculty_subject_folders: {}, faculty_storage_integrations: {},
      drive_folders: {}, study_materials: {}, assignments: {},
      submissions: {}, submission_idempotency: {}
    };
    this._txChain = Promise.resolve();
  }
  _coll(n) { return this.store[n] || (this.store[n] = {}); }
  _clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  collection(name) {
    const coll = this._coll(name);
    const makeRef = (id) => ({
      id,
      get: async () => ({ exists: Object.prototype.hasOwnProperty.call(coll, id), id, data: () => this._clone(coll[id]) }),
      set: async (d, o = {}) => { coll[id] = o.merge && coll[id] ? { ...coll[id], ...this._clone(d) } : this._clone(d); },
      delete: async () => { delete coll[id]; }
    });
    const mq = (preds = []) => ({
      where: (f, o, v) => mq([...preds, { f, o, v }]),
      get: async () => {
        const docs = Object.entries(coll)
          .filter(([, d]) => preds.every((p) => {
            if (p.o === '==') return d?.[p.f] === p.v;
            if (p.o === 'array-contains') return Array.isArray(d?.[p.f]) && d[p.f].includes(p.v);
            return false;
          }))
          .map(([id, d]) => ({ id, exists: true, ref: makeRef(id), data: () => this._clone(d) }));
        return { empty: docs.length === 0, size: docs.length, docs };
      }
    });
    return { doc: makeRef, where: (f, o, v) => mq([{ f, o, v }]) };
  }
  async runTransaction(fn) {
    let release;
    const prev = this._txChain;
    this._txChain = new Promise((r) => { release = r; });
    await prev;
    try {
      const ws = [];
      const out = await fn({
        get: async (r) => r.get(),
        set: (r, d, o = {}) => ws.push({ r, d: this._clone(d), o }),
        delete: (r) => ws.push({ r, del: true })
      });
      for (const w of ws) { if (w.del) await w.r.delete(); else await w.r.set(w.d, w.o); }
      return out;
    } finally {
      release();
    }
  }
}

function makeDriveMock() {
  let fSeq = 1;
  let fileSeq = 1;
  const entries = new Map();
  const uploads = [];
  const api = {
    entries,
    uploads,
    failUploadOnce: false,
    async verifyFolder(id) {
      const f = entries.get(id);
      return f && !f.trashed ? { exists: true, trashed: false, name: f.name } : { exists: false, trashed: Boolean(f?.trashed) };
    },
    async getFileMetadata(id) {
      const f = entries.get(id);
      return f ? { ...f, exists: !f.trashed } : null;
    },
    async checkFolderSharingExposure(id) {
      const f = entries.get(id);
      return f ? { id: f.id, shared: false, permissions: [{ id: 'owner_1', type: 'user', role: 'owner' }], inheritedPermissionsDisabled: false } : null;
    },
    async listFilesInFolder(folderId) {
      return [...entries.values()].filter((e) => !e.trashed && (e.parents || []).includes(folderId));
    },
    async findFolderByName(parentId, name) {
      const hit = [...entries.values()].find((e) => !e.trashed && e.mimeType === 'application/vnd.google-apps.folder' && (e.parents || []).includes(parentId) && e.name === name);
      return hit ? { id: hit.id, name: hit.name, exists: true } : null;
    },
    async createSubfolder(parentId, name, _t, _d, options = {}) {
      const id = `pf_${fSeq++}`;
      const f = { id, name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId], trashed: false, appProperties: options?.appProperties || {} };
      entries.set(id, f);
      return { id, name, parents: [parentId], appProperties: f.appProperties };
    },
    async uploadFile(folderId, name, mimeType, buf, _t, extra = {}) {
      if (api.failUploadOnce) {
        api.failUploadOnce = false;
        const e = new Error('Simulated Drive 503');
        e.statusCode = 503;
        throw e;
      }
      const id = `subfile_${fileSeq++}`;
      const e = { id, name, mimeType, size: buf.length, parents: [folderId], trashed: false, description: extra?.description || '' };
      entries.set(id, e);
      uploads.push(e);
      return { id, name, mimeType, size: buf.length };
    }
  };
  return api;
}

function seedFixture() {
  const db = new MockFirestore();
  const drive = makeDriveMock();

  const facEmail = 'prof@example.edu';
  db.store.users['t1'] = { uid: 't1', email: facEmail, name: 'Prof T1', role: 'faculty', status: 'active', institution: 'INST_A', department: 'Computer Science' };
  db.store.authorized_staff[facEmail] = { role: 'faculty', authorized: true };
  db.store.users['stu_1'] = { uid: 'stu_1', email: 'secret.student@example.edu', name: 'Secret Student', roll: 'ROLL-998877', role: 'student', status: 'active', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Section A' };
  db.store.users['stu_2'] = { uid: 'stu_2', email: 'other.student@example.edu', name: 'Other Student', roll: 'ROLL-112233', role: 'student', status: 'active', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Section A' };

  const a = encrypt('ya29.t1');
  const r = encrypt('1//t1');
  db.store.faculty_storage_integrations['t1'] = {
    facultyUid: 't1', provider: 'google', googleAccountId: 'goog_t1', accountEmail: facEmail,
    status: 'connected', rootFolderId: 'root_t1', rootFolderName: 'Sangam coursework',
    encryptedAccessToken: a.encryptedData, accessTokenIv: a.iv, accessTokenAuthTag: a.authTag,
    encryptedRefreshToken: r.encryptedData, refreshTokenIv: r.iv, refreshTokenAuthTag: r.authTag,
    tokenExpiresAt: Date.now() + 3600 * 1000, connectionGeneration: 1
  };
  drive.entries.set('root_t1', { id: 'root_t1', name: 'Sangam coursework', mimeType: 'application/vnd.google-apps.folder', parents: ['drive_root'], trashed: false });

  const futureDue = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  db.store.assignments['asg_1'] = {
    id: 'asg_1', teacherUid: 't1', title: 'Same Title', subject: 'DSA', subjectId: 'sub_dsa',
    institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Section A', dueDate: futureDue
  };
  db.store.assignments['asg_2'] = {
    id: 'asg_2', teacherUid: 't1', title: 'Same Title', subject: 'DSA', subjectId: 'sub_dsa',
    institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Section A', dueDate: futureDue
  };

  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(drive);
  const sms = new StudyMaterialService();
  sms.setTestDb(db);
  sms.setCustomDriveService(gds);

  return { db, drive, gds, sms };
}

console.log('\n======================================================');
console.log(' SANGAM PHASE 6 â€” PRIVATE STUDENT SUBMISSION HIERARCHY');
console.log('======================================================\n');

// 1-7: Hierarchy creation, reuse, no PII in Drive filename, identical assignment titles separated
await test('1-7: New submissions land inside _Sangam Submissions/<Subject>/<Assignment> with no student PII & distinct folders for identical titles', async () => {
  const { db, drive, gds } = seedFixture();
  const pdf = Buffer.from('%PDF-1.4\nhello\n');

  const r1 = await gds.uploadStudentSubmission({
    studentUid: 'stu_1', studentEmail: 'secret.student@example.edu', assignmentId: 'asg_1',
    fileBuffer: pdf, originalFileName: 'hw1.pdf', fileSize: pdf.length
  });
  const r2 = await gds.uploadStudentSubmission({
    studentUid: 'stu_2', studentEmail: 'other.student@example.edu', assignmentId: 'asg_1',
    fileBuffer: pdf, originalFileName: 'hw1.pdf', fileSize: pdf.length
  });
  const r3 = await gds.uploadStudentSubmission({
    studentUid: 'stu_1', studentEmail: 'secret.student@example.edu', assignmentId: 'asg_2',
    fileBuffer: pdf, originalFileName: 'hw2.pdf', fileSize: pdf.length
  });

  const f1 = drive.entries.get(r1.submission.driveFileId);
  const f2 = drive.entries.get(r2.submission.driveFileId);
  const f3 = drive.entries.get(r3.submission.driveFileId);

  assert.notEqual(f1.parents[0], 'root_t1', 'Submission must NOT be uploaded flat into master root!');
  assert.equal(f1.parents[0], f2.parents[0], 'Same assignment submissions must share assignment folder');
  assert.notEqual(f1.parents[0], f3.parents[0], 'Different assignments with identical titles must get separate folders');

  // Verify NO student PII leaked in generated Drive filename or description
  assert.equal(f1.name.includes('ROLL-998877'), false, 'Filename must not contain student roll number');
  assert.equal(f1.name.includes('Secret'), false, 'Filename must not contain student name');
  assert.equal(f1.description.includes('Secret'), false, 'Description must not contain student name');
  assert.equal(f1.description.includes('secret.student@'), false, 'Description must not contain student email');

  // Verify folder registered as PRIVATE_SUBMISSION
  const cat = await classifyFolder({ db, teacherUid: 't1', rootFolderId: 'root_t1', folderId: f1.parents[0] });
  assert.equal(cat, FOLDER_CATEGORIES.PRIVATE_SUBMISSION);
});

// 8-13: Resubmission version tracking, historical version privacy, failed replacement preserves old submission (FD-015)
await test('8-13 (FD-015): Resubmission preserves version history & historical privacy; failed replacement keeps prior valid submission', async () => {
  const { db, drive, gds } = seedFixture();
  const pdf = Buffer.from('%PDF-1.4\nv1\n');

  const v1 = await gds.uploadStudentSubmission({
    studentUid: 'stu_1', studentEmail: 'secret.student@example.edu', assignmentId: 'asg_1',
    fileBuffer: pdf, originalFileName: 'hw_v1.pdf', fileSize: pdf.length
  });
  assert.equal(v1.submission.version, 1);

  // Failed replacement must preserve v1!
  drive.failUploadOnce = true;
  await assert.rejects(() => gds.uploadStudentSubmission({
    studentUid: 'stu_1', studentEmail: 'secret.student@example.edu', assignmentId: 'asg_1',
    fileBuffer: pdf, originalFileName: 'hw_v2_fail.pdf', fileSize: pdf.length
  }));
  const stillV1 = db.store.submissions['asg_1_stu_1'];
  assert.equal(stillV1.driveFileId, v1.submission.driveFileId, 'Failed replacement must preserve previous submission');

  // Successful resubmission increments version and retains historical privacy classification!
  const v2 = await gds.uploadStudentSubmission({
    studentUid: 'stu_1', studentEmail: 'secret.student@example.edu', assignmentId: 'asg_1',
    fileBuffer: Buffer.from('%PDF-1.4\nv2\n'), originalFileName: 'hw_v2.pdf', fileSize: 12
  });
  assert.equal(v2.submission.version, 2);
  assert.ok(v2.submission.historicalDriveFileIds.includes(v1.submission.driveFileId));
  assert.equal(await classifyFile({ db, driveFileId: v1.submission.driveFileId }), FILE_CATEGORIES.PRIVATE_SUBMISSION, 'Historical version MUST stay PRIVATE_SUBMISSION');
  assert.equal(await classifyFile({ db, driveFileId: v2.submission.driveFileId }), FILE_CATEGORIES.PRIVATE_SUBMISSION);
});

// 20-28: Private submission folders & files hidden from browseDriveTree AND blocked from generic getDriveFile preview/download!
await test('20-28 (FD-045): Private submission folders/files hidden from browseDriveTree and blocked from generic getDriveFile', async () => {
  const { db, drive, gds, sms } = seedFixture();
  const pdf = Buffer.from('%PDF-1.4\nprivate\n');
  const origSubDb = subjectService.customDb;
  const origSubDrive = subjectService.customDriveService;
  try {
    subjectService.setTestDb(db);
    subjectService.setTestDriveService(gds);

    const sub = await gds.uploadStudentSubmission({
      studentUid: 'stu_1', studentEmail: 'secret.student@example.edu', assignmentId: 'asg_1',
      fileBuffer: pdf, originalFileName: 'secret.pdf', fileSize: pdf.length
    });
    // Also add a normal file in master root to confirm normal files still show
    drive.entries.set('pub_doc', { id: 'pub_doc', name: 'Syllabus.pdf', mimeType: 'application/pdf', size: 100, parents: ['root_t1'], trashed: false });

    const browse = await sms.browseDriveTree({ callerUid: 't1' });
    assert.ok(browse.files.some((f) => f.id === 'pub_doc'));
    assert.equal(browse.files.some((f) => f.id === sub.submission.driveFileId), false, 'Submission file must not appear in browse');
    assert.equal(browse.folders.some((f) => f.name === '_Sangam Submissions'), false, 'Private submission root folder must be hidden from browse');

    // Generic getDriveFile preview/download MUST reject private submission with 403!
    await assert.rejects(
      () => sms.getDriveFile({ callerUid: 't1', fileId: sub.submission.driveFileId }),
      (e) => e.statusCode === 403 && e.code === 'PRIVATE_SUBMISSION_FORBIDDEN'
    );
  } finally {
    subjectService.customDb = origSubDb;
    subjectService.customDriveService = origSubDrive;
  }
});

// 32-33: Legacy flat submission stays classified PRIVATE_SUBMISSION & excluded from browse/publish
await test('32-33: Legacy flat submissions remain private and excluded from browse/getDriveFile', async () => {
  const { db, drive, sms } = seedFixture();
  drive.entries.set('leg_sub', { id: 'leg_sub', name: 'OldSubmission.pdf', mimeType: 'application/pdf', size: 500, parents: ['root_t1'], trashed: false });
  db.store.submissions['asg_old_stu_1'] = { id: 'asg_old_stu_1', teacherUid: 't1', studentUid: 'stu_1', assignmentId: 'asg_old', driveFileId: 'leg_sub' };

  const browse = await sms.browseDriveTree({ callerUid: 't1' });
  assert.equal(browse.files.some((f) => f.id === 'leg_sub'), false);
  await assert.rejects(
    () => sms.getDriveFile({ callerUid: 't1', fileId: 'leg_sub' }),
    (e) => e.statusCode === 403 && e.code === 'PRIVATE_SUBMISSION_FORBIDDEN'
  );
});

// 34: Upload/create into PRIVATE_SUBMISSION folder blocked
await test('34: createDriveFolder rejects PRIVATE_SUBMISSION parent folder with 403 INVALID_DESTINATION', async () => {
  const { db, drive, gds, sms } = seedFixture();
  const pdf = Buffer.from('%PDF-1.4\npriv\n');
  const sub = await gds.uploadStudentSubmission({
    studentUid: 'stu_1', studentEmail: 'secret.student@example.edu', assignmentId: 'asg_1',
    fileBuffer: pdf, originalFileName: 'priv.pdf', fileSize: pdf.length
  });
  const privFolderId = drive.entries.get(sub.submission.driveFileId).parents[0];
  await assert.rejects(
    () => sms.createDriveFolder({ callerUid: 't1', name: 'Evil', parentId: privFolderId }),
    (e) => e.statusCode === 403 && e.code === 'INVALID_DESTINATION'
  );
});

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
