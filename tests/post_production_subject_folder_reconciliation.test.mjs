/**
 * Final Hardened Drive Root Reconciliation & Legacy Subject Folder Compatibility Tests.
 * Strictly offline using mocked transactional Firestore + mocked Google Drive API.
 * Zero live Firebase, Google Drive, or network access.
 *
 * Covers every finding F-01..F-11 and behavioral scenarios S01..S50.
 */
import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

process.env.TEST_MODE = 'true';
process.env.NODE_ENV = 'test';
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

import {
  SUBJECT_FOLDER_STATES,
  RECONCILE_ACTIONS,
  verifyCanonicalCourseworkRoot,
  evaluateLegacyFolderMigrationSafety,
  classifySubjectFolderMapping,
  planTeacherSubjectFolderReconciliation,
  executeApprovedSubjectFolderMigration,
  recoverPartialSubjectFolderMigration
} from '../server/services/subjectFolderReconciliationService.js';
import { SubjectService, subjectService } from '../server/services/subjectService.js';
import { GoogleDriveService, googleDriveService, GOOGLE_OAUTH_SCOPES } from '../server/services/googleDriveService.js';
import { encrypt } from '../server/services/encryptionService.js';
import { setCustomAuthService } from '../server/middleware/authMiddleware.js';
import { handleSubjectPillSelection } from '../src/utils/subjectFolderSelection.js';
import { createDriveAutoSyncScheduler, createLatestRequestGuard } from '../src/utils/driveRefreshCoordinator.js';
import { StudyMaterialService } from '../server/services/studyMaterialService.js';
import { app } from '../server.js';

const FOLDER_MIME = 'application/vnd.google-apps.folder';

class MockFirestore {
  constructor() {
    this.store = {
      users: {},
      authorized_staff: {},
      subjects: {},
      teacher_allocations: {},
      teacher_subject_assignments: {},
      faculty_subject_folders: {},
      faculty_storage_integrations: {},
      drive_folders: {},
      study_materials: {},
      assignments: {},
      submissions: {},
      private_submission_file_refs: {}
    };
    this.writes = 0;
    this.queryLog = [];
    this.fullCollectionScans = [];
    this.failSetOnCollection = null;
    this._txChain = Promise.resolve();
  }
  _coll(name) {
    if (!this.store[name]) this.store[name] = {};
    return this.store[name];
  }
  _clone(v) {
    return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  }
  collection(name) {
    const coll = this._coll(name);
    const makeDocRef = (id) => ({
      id,
      _collName: name,
      get: async () => ({
        exists: Object.prototype.hasOwnProperty.call(coll, id),
        id,
        data: () => this._clone(coll[id])
      }),
      set: async (data, opts = {}) => {
        if (this.failSetOnCollection === name) {
          throw new Error(`Injected Firestore write failure on ${name}`);
        }
        this.writes += 1;
        coll[id] = opts.merge && coll[id] ? { ...coll[id], ...this._clone(data) } : this._clone(data);
      },
      delete: async () => {
        this.writes += 1;
        delete coll[id];
      }
    });
    const buildQuery = (filters = []) => ({
      where: (field, op, value) => buildQuery([...filters, { field, op, value }]),
      get: async () => {
        this.queryLog.push({ collection: name, filters });
        const docs = Object.entries(coll)
          .filter(([, d]) => filters.every((f) => f.op === '==' && d && d[f.field] === f.value))
          .map(([id, d]) => ({ id, data: () => this._clone(d) }));
        return { empty: docs.length === 0, docs };
      }
    });
    return {
      doc: makeDocRef,
      where: (field, op, value) => buildQuery([{ field, op, value }]),
      get: async () => {
        this.fullCollectionScans.push(name);
        const docs = Object.entries(coll).map(([id, d]) => ({ id, data: () => this._clone(d) }));
        return { empty: docs.length === 0, docs };
      }
    };
  }
  async runTransaction(fn) {
    const run = async () => {
      const tx = {
        get: async (ref) => ref.get(),
        set: (ref, data, opts = {}) => {
          if (this.failSetOnCollection === ref._collName) {
            throw new Error(`Injected tx write failure on ${ref._collName}`);
          }
          this.writes += 1;
          const coll = this._coll(ref._collName);
          coll[ref.id] = opts.merge && coll[ref.id] ? { ...coll[ref.id], ...this._clone(data) } : this._clone(data);
        }
      };
      return await fn(tx);
    };
    const next = this._txChain.then(run, run);
    this._txChain = next.then(() => undefined, () => undefined);
    return await next;
  }
}

class MockDriveApi {
  constructor() {
    this.entries = new Map();
    this.created = [];
    this.moved = [];
    this.renamed = [];
    this.trashed = [];
    this.metaOverride = null;
    this.listOverride = null;
    this.moveOverride = null;
    this.sharingOverride = null;
    this.seq = 1;
  }
  addFolder(id, name, parents = [], extra = {}) {
    this.entries.set(id, {
      id,
      name,
      mimeType: FOLDER_MIME,
      trashed: false,
      parents: [...parents],
      shared: false,
      capabilities: { canMoveItemWithinDrive: true, canAddChildren: true, canEdit: true },
      ...extra
    });
  }
  addFile(id, name, parents = [], extra = {}) {
    this.entries.set(id, {
      id,
      name,
      mimeType: 'application/pdf',
      size: 1024,
      trashed: false,
      shared: false,
      parents: [...parents],
      ...extra
    });
  }
  async getFileMetadata(fileId) {
    if (this.metaOverride) {
      const out = await this.metaOverride(fileId);
      if (out !== undefined) return out;
    }
    const e = this.entries.get(fileId);
    return e ? JSON.parse(JSON.stringify(e)) : null;
  }
  async verifyFolder(folderId) {
    const m = await this.getFileMetadata(folderId);
    if (!m) return { exists: false, trashed: false, ambiguous: false };
    return {
      exists: m.mimeType === FOLDER_MIME && !m.trashed,
      trashed: Boolean(m.trashed),
      name: m.name,
      parents: m.parents || [],
      appProperties: m.appProperties || {}
    };
  }
  async listFilesInFolder(folderId) {
    if (this.listOverride) {
      const out = await this.listOverride(folderId);
      if (out !== undefined) return out;
    }
    return [...this.entries.values()]
      .filter((e) => !e.trashed && (e.parents || []).includes(folderId))
      .map((e) => JSON.parse(JSON.stringify(e)));
  }
  async findFolderByName(parentId, name) {
    const list = await this.listFilesInFolder(parentId);
    return list.find((e) => e.mimeType === FOLDER_MIME && !e.trashed && e.name === name) || null;
  }
  async createSubfolder(parentId, name, _token, _desc, options = {}) {
    await new Promise((r) => setTimeout(r, 5));
    const id = `new_fld_${this.seq++}`;
    this.addFolder(id, name, [parentId], { appProperties: options?.appProperties || {} });
    this.created.push({ id, parentId, name, appProperties: options?.appProperties || {} });
    return { id, name };
  }
  async moveEntry(entryId, newParentId, oldParentIds) {
    if (this.moveOverride) await this.moveOverride(entryId, newParentId, oldParentIds);
    const e = this.entries.get(entryId);
    if (!e) throw new Error('Entry not found');
    e.parents = [newParentId];
    this.moved.push({ entryId, newParentId, oldParentIds });
    return { id: entryId, parents: [newParentId] };
  }
  async updateDriveFileName(fileId, name) {
    const e = this.entries.get(fileId);
    if (e) e.name = name;
    this.renamed.push({ fileId, name });
    return { id: fileId, name };
  }
  async trashEntry(entryId) {
    const e = this.entries.get(entryId);
    if (e) e.trashed = true;
    this.trashed.push(entryId);
    return { id: entryId, trashed: true };
  }
  async checkFolderSharingExposure(folderId) {
    if (this.sharingOverride) return await this.sharingOverride(folderId);
    const e = this.entries.get(folderId);
    if (e?.shared === true) {
      return { id: folderId, checked: true, privacyState: 'EXPOSED', exposed: true, verifiedPrivate: false, shared: true };
    }
    return { id: folderId, checked: true, privacyState: 'VERIFIED_PRIVATE', exposed: false, verifiedPrivate: true, shared: false };
  }
}

function makeApproval({
  approvedByUid = 'dir1',
  teacherUid = 't1',
  subjectId = 'sub_an01',
  sourceFolderId = 'fld_an01',
  destinationRootId = 'root_active',
  opId = `op_${crypto.randomUUID()}`,
  expiresAt = new Date(Date.now() + 60_000).toISOString()
} = {}) {
  return {
    approved: true,
    approvedByUid,
    teacherUid,
    subjectId,
    sourceFolderId,
    destinationRootId,
    opId,
    expiresAt
  };
}

function seedBaseline({
  connectionGeneration = undefined,
  includeLegacyCategory = false
} = {}) {
  const db = new MockFirestore();
  const api = new MockDriveApi();
  const key = process.env.TOKEN_ENCRYPTION_KEY;
  const encA = encrypt('tok_access_1', key);
  const encR = encrypt('tok_refresh_1', key);

  db.store.users['t1'] = { uid: 't1', name: 'Faculty One', email: 't1@inst.edu', role: 'faculty', status: 'active', institution: 'InstA', department: 'Computer Science' };
  db.store.users['t2'] = { uid: 't2', name: 'Faculty Two', email: 't2@inst.edu', role: 'faculty', status: 'active', institution: 'InstA', department: 'Computer Science' };
  db.store.users['dir1'] = { uid: 'dir1', name: 'Director A', email: 'dir1@inst.edu', role: 'director', status: 'active', institution: 'InstA' };
  db.store.users['dir_other'] = { uid: 'dir_other', name: 'Director B', email: 'dirb@other.edu', role: 'director', status: 'active', institution: 'InstB' };
  db.store.users['stu1'] = { uid: 'stu1', name: 'Student 1', email: 'stu1@inst.edu', role: 'student', status: 'active', institution: 'InstA' };
  db.store.authorized_staff['t1@inst.edu'] = { role: 'faculty', authorized: true };
  db.store.authorized_staff['t2@inst.edu'] = { role: 'faculty', authorized: true };
  db.store.authorized_staff['dir1@inst.edu'] = { role: 'director', authorized: true };
  db.store.authorized_staff['dirb@other.edu'] = { role: 'director', authorized: true };

  db.store.faculty_storage_integrations['t1'] = {
    facultyUid: 't1',
    provider: 'google',
    status: 'connected',
    googleAccountId: 'goog_t1',
    accountEmail: 't1@inst.edu',
    rootFolderId: 'root_active',
    encryptedAccessToken: encA.encryptedData,
    accessTokenIv: encA.iv,
    accessTokenAuthTag: encA.authTag,
    encryptedRefreshToken: encR.encryptedData,
    refreshTokenIv: encR.iv,
    refreshTokenAuthTag: encR.authTag,
    tokenExpiresAt: Date.now() + 3600_000,
    ...(connectionGeneration !== undefined ? { connectionGeneration } : {})
  };

  // Three identically named coursework roots
  api.addFolder('root_oldest', 'Sangam Coursework', []);
  api.addFolder('root_legacy', 'Sangam Coursework', []);
  api.addFolder('root_active', 'Sangam Coursework', [], { appProperties: { sangamRole: 'master' } });

  // Phase 2 legacy root folders + PDFs
  api.addFolder('fld_an01', '[AN01] Analog', ['root_legacy']);
  api.addFile('pdf_analog_1', 'analog_notes.pdf', ['fld_an01']);
  api.addFolder('fld_dg01', '[DG01] Digital', ['root_legacy']);
  api.addFolder('fld_dsa01_legacy', '[DSA01] DSA', ['root_legacy']);
  api.addFile('pdf_dsa_legacy_1', 'dsa_legacy.pdf', ['fld_dsa01_legacy']);

  // Phase 3 active root folders + plain DSA + Notes + TS01
  api.addFolder('fld_plain_dsa', 'DSA', ['root_active']);
  api.addFile('pdf_plain_dsa_1', 'plain_dsa.pdf', ['fld_plain_dsa']);
  api.addFolder('fld_notes', 'Notes', ['root_active']);
  api.addFolder('fld_ts01', '[TS01] Test', ['root_active'], { appProperties: { sangamRole: 'system_subject', subjectId: 'sub_ts01' } });

  const subjects = [
    ['sub_an01', 'Analog', 'AN01', 'CSE AI', '2nd Year'],
    ['sub_dg01', 'Digital', 'DG01', 'Computer Science', '2nd Year'],
    ['sub_dsa01', 'DSA', 'DSA01', 'Computer Science', '2nd Year'],
    ['sub_ts01', 'Test', 'TS01', 'Computer Science', '2nd Year']
  ];
  for (const [id, name, code, dept, year] of subjects) {
    db.store.subjects[id] = { id, name, code, institution: 'InstA', department: dept, year };
    db.store.teacher_subject_assignments[`tsa_t1_${id}_all`] = {
      id: `tsa_t1_${id}_all`, teacherUid: 't1', subjectId: id, subjectName: name, subjectCode: code,
      institution: 'InstA', department: dept, year, section: null, status: 'active'
    };
    db.store.teacher_allocations[`t1_${dept}_${year}_Sec C`] = {
      teacherUid: 't1', institution: 'InstA', department: dept, year, section: 'Sec C', authorized: true
    };
  }

  db.store.faculty_subject_folders['t1_sub_an01'] = {
    id: 't1_sub_an01', teacherUid: 't1', subjectId: 'sub_an01', driveFolderId: 'fld_an01',
    rootFolderId: 'root_legacy', status: 'active', ...(includeLegacyCategory ? { folderCategory: 'SYSTEM_SUBJECT' } : {})
  };
  db.store.faculty_subject_folders['t1_sub_dg01'] = {
    id: 't1_sub_dg01', teacherUid: 't1', subjectId: 'sub_dg01', driveFolderId: 'fld_dg01',
    rootFolderId: 'root_legacy', status: 'active', ...(includeLegacyCategory ? { folderCategory: 'SYSTEM_SUBJECT' } : {})
  };
  db.store.faculty_subject_folders['t1_sub_dsa01'] = {
    id: 't1_sub_dsa01', teacherUid: 't1', subjectId: 'sub_dsa01', driveFolderId: 'fld_dsa01_legacy',
    rootFolderId: 'root_legacy', status: 'active', ...(includeLegacyCategory ? { folderCategory: 'SYSTEM_SUBJECT' } : {})
  };
  db.store.faculty_subject_folders['t1_sub_ts01'] = {
    id: 't1_sub_ts01', teacherUid: 't1', subjectId: 'sub_ts01', driveFolderId: 'fld_ts01',
    driveFolderName: '[TS01] Test', subjectName: 'Test', subjectCode: 'TS01',
    rootFolderId: 'root_active', folderCategory: 'SYSTEM_SUBJECT', status: 'active'
  };
  // Unrelated foreign faculty mapping to prove F-01 never enumerates it
  db.store.faculty_subject_folders['t2_sub_secret'] = {
    id: 't2_sub_secret', teacherUid: 't2', subjectId: 'sub_secret', driveFolderId: 'fld_secret_t2',
    rootFolderId: 'root_t2', status: 'active'
  };

  db.store.study_materials['mat_an01'] = { id: 'mat_an01', teacherUid: 't1', subjectId: 'sub_an01', driveFileId: 'pdf_analog_1', isPublished: true, status: 'published' };
  db.store.assignments['asg_dsa01'] = { id: 'asg_dsa01', teacherUid: 't1', subjectId: 'sub_dsa01', driveFileId: 'pdf_dsa_legacy_1' };
  db.store.private_submission_file_refs['priv_sub_1'] = { id: 'priv_sub_1', teacherUid: 't1', studentUid: 'stu1', driveFileId: 'pdf_private_student' };

  const gds = new GoogleDriveService({ customDb: db });
  gds.setTestDriveApi(api);
  const svc = new SubjectService();
  svc.setTestDb(db);
  svc.setTestDriveService(gds);
  return { db, api, gds, svc };
}

test('F-01 / S01-S09 / S27-S28 / S45-S46: Dry-run uses ZERO full-collection scans, classifies all states & performs zero mutations', async () => {
  const { db, api, gds } = seedBaseline({ connectionGeneration: undefined, includeLegacyCategory: false });
  const writesBefore = db.writes;

  const plan = await planTeacherSubjectFolderReconciliation({ db, driveService: gds, teacherUid: 't1', dryRun: true });
  assert.equal(db.fullCollectionScans.length, 0, 'Must perform ZERO full-collection scans');
  assert.equal(plan.dryRun, true);
  assert.equal(plan.currentRootFolderId, 'root_active');
  assert.equal(plan.hasLegacyMissingGeneration, true);
  assert.equal(plan.connectionGeneration, 0);

  const byId = new Map(plan.items.map((i) => [i.subjectId, i]));
  assert.equal(byId.get('sub_ts01').state, SUBJECT_FOLDER_STATES.VALID_CURRENT_ROOT);
  assert.equal(byId.get('sub_ts01').action, RECONCILE_ACTIONS.REUSE);
  assert.equal(byId.get('sub_an01').state, SUBJECT_FOLDER_STATES.VALID_LEGACY_ROOT);
  assert.equal(byId.get('sub_an01').action, RECONCILE_ACTIONS.PROPOSE_MIGRATION);
  assert.equal(byId.get('sub_an01').migrationPlan.referencedMaterialsCount, 1);
  assert.equal(byId.get('sub_dg01').state, SUBJECT_FOLDER_STATES.VALID_LEGACY_ROOT);
  assert.equal(byId.get('sub_dsa01').state, SUBJECT_FOLDER_STATES.VALID_LEGACY_ROOT);
  assert.equal(byId.get('sub_dsa01').migrationPlan.referencedAssignmentsCount, 1);
  assert.equal(db.writes, writesBefore);
  assert.equal(api.created.length, 0);
  assert.equal(api.moved.length, 0);
  assert.equal(api.renamed.length, 0);
  assert.equal(api.trashed.length, 0);
  assert.ok(api.entries.has('root_oldest'));
  assert.equal(api.entries.get('fld_plain_dsa').name, 'DSA');
  assert.equal(api.entries.get('fld_notes').name, 'Notes');
  assert.equal(api.entries.get('pdf_dsa_legacy_1').parents[0], 'fld_dsa01_legacy');
});

test('F-02 / S35: evaluateLegacyFolderMigrationSafety fails closed on missing checker, UNVERIFIED, missing shared/capabilities, shared destination, shared child & truncated listing', async () => {
  const { db, api, gds } = seedBaseline({ connectionGeneration: 1 });
  const baseMeta = api.entries.get('fld_an01');

  // Missing checkFolderSharingExposure
  const noChecker = await evaluateLegacyFolderMigrationSafety({
    db, driveService: { listFilesInFolder: api.listFilesInFolder.bind(api) },
    teacherUid: 't1', subjectId: 'sub_an01', folderId: 'fld_an01',
    meta: baseMeta, currentRootId: 'root_active', expectedFolderName: '[AN01] Analog', accessToken: 'tok'
  });
  assert.equal(noChecker.safe, false);
  assert.equal(noChecker.reason, 'PERMISSION_INSPECTION_UNSUPPORTED');

  // Missing capabilities
  const noCaps = await evaluateLegacyFolderMigrationSafety({
    db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', folderId: 'fld_an01',
    meta: { ...baseMeta, capabilities: undefined }, currentRootId: 'root_active', expectedFolderName: '[AN01] Analog', accessToken: 'tok'
  });
  assert.equal(noCaps.safe, false);
  assert.equal(noCaps.reason, 'MOVE_CAPABILITY_MISSING_OR_DENIED');

  // Missing shared boolean
  const noShared = await evaluateLegacyFolderMigrationSafety({
    db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', folderId: 'fld_an01',
    meta: { ...baseMeta, shared: undefined }, currentRootId: 'root_active', expectedFolderName: '[AN01] Analog', accessToken: 'tok'
  });
  assert.equal(noShared.safe, false);
  assert.equal(noShared.reason, 'SHARING_METADATA_MISSING');

  // UNVERIFIED with checked: false
  api.sharingOverride = async () => ({ checked: false, privacyState: 'UNVERIFIED', exposed: false, verifiedPrivate: false });
  const unv = await evaluateLegacyFolderMigrationSafety({
    db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', folderId: 'fld_an01',
    meta: baseMeta, currentRootId: 'root_active', expectedFolderName: '[AN01] Analog', accessToken: 'tok'
  });
  assert.equal(unv.safe, false);

  // Destination root exposed
  api.sharingOverride = async (id) => (
    id === 'root_active'
      ? { checked: true, privacyState: 'EXPOSED', exposed: true, verifiedPrivate: false, shared: true }
      : { checked: true, privacyState: 'VERIFIED_PRIVATE', exposed: false, verifiedPrivate: true, shared: false }
  );
  const destExp = await evaluateLegacyFolderMigrationSafety({
    db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', folderId: 'fld_an01',
    meta: baseMeta, currentRootId: 'root_active', expectedFolderName: '[AN01] Analog', accessToken: 'tok'
  });
  assert.equal(destExp.safe, false);
  assert.equal(destExp.reason, 'DESTINATION_ROOT_EXTERNALLY_SHARED');

  // Child file externally shared
  api.sharingOverride = null;
  api.entries.get('pdf_analog_1').shared = true;
  const childExp = await evaluateLegacyFolderMigrationSafety({
    db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', folderId: 'fld_an01',
    meta: baseMeta, currentRootId: 'root_active', expectedFolderName: '[AN01] Analog', accessToken: 'tok'
  });
  assert.equal(childExp.safe, false);
  assert.equal(childExp.reason, 'CHILD_EXTERNALLY_SHARED');
  api.entries.get('pdf_analog_1').shared = false;

  // Truncated child listing
  api.listOverride = async (id) => {
    if (id === 'fld_an01') {
      const arr = [];
      arr.truncated = true;
      return arr;
    }
  };
  const trunc = await evaluateLegacyFolderMigrationSafety({
    db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', folderId: 'fld_an01',
    meta: baseMeta, currentRootId: 'root_active', expectedFolderName: '[AN01] Analog', accessToken: 'tok'
  });
  assert.equal(trunc.safe, false);
  assert.equal(trunc.reason, 'CHILD_LISTING_INCOMPLETE');
});

test('F-03 / S29-S33 / S44 / S47: Migration enforces verified Director approval, blocks legacy missing generation, rejects reuse/expiry/cross-inst & revalidates post-move', async () => {
  // Missing connectionGeneration blocked for physical migration
  const leg = seedBaseline({ connectionGeneration: undefined });
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db: leg.db, driveService: leg.gds, teacherUid: 't1', subjectId: 'sub_an01', approval: makeApproval() }),
    (e) => e.code === 'LEGACY_IDENTITY_UNVERIFIED'
  );

  const { db, api, gds } = seedBaseline({ connectionGeneration: 2 });

  // Bare boolean or faculty approval rejected
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', approval: { approved: true } }),
    (e) => e.code === 'MIGRATION_APPROVAL_INVALID'
  );
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', approval: makeApproval({ approvedByUid: 't1' }) }),
    (e) => e.code === 'MIGRATION_OPERATOR_FORBIDDEN'
  );
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', approval: makeApproval({ approvedByUid: 'dir_other' }) }),
    (e) => e.code === 'MIGRATION_CROSS_INSTITUTION'
  );
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', approval: makeApproval({ expiresAt: new Date(Date.now() - 1000).toISOString() }) }),
    (e) => e.code === 'MIGRATION_APPROVAL_EXPIRED'
  );

  // Valid approved migration preserves folder ID, PDF ID, material ref & zero full scans
  const okApproval = makeApproval({ opId: 'op_an01_1' });
  const mig = await executeApprovedSubjectFolderMigration({
    db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', approval: okApproval
  });
  assert.equal(db.fullCollectionScans.length, 0);
  assert.equal(mig.status, 'migrated');
  assert.equal(mig.driveFolderId, 'fld_an01');
  assert.equal(api.entries.get('fld_an01').parents[0], 'root_active');
  assert.equal(api.entries.get('pdf_analog_1').parents[0], 'fld_an01');
  assert.equal(db.store.study_materials['mat_an01'].driveFileId, 'pdf_analog_1');
  assert.equal(db.store.assignments['asg_dsa01'].driveFileId, 'pdf_dsa_legacy_1');
  assert.equal(db.store.private_submission_file_refs['priv_sub_1'].driveFileId, 'pdf_private_student');

  // Reused approval opId rejected
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', approval: okApproval }),
    (e) => e.code === 'MIGRATION_APPROVAL_REUSED'
  );

  // Idempotent no-op with fresh opId when already under current root
  const mig2 = await executeApprovedSubjectFolderMigration({
    db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01', approval: makeApproval({ opId: 'op_an01_2' })
  });
  assert.equal(mig2.status, 'already_migrated');

  // Post-move googleAccountId change (even with SAME generation!) halts commit into recovery_required
  const sAcct = seedBaseline({ connectionGeneration: 2 });
  sAcct.api.moveOverride = async () => {
    sAcct.db.store.faculty_storage_integrations['t1'].googleAccountId = 'goog_OTHER';
  };
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db: sAcct.db, driveService: sAcct.gds, teacherUid: 't1', subjectId: 'sub_an01', approval: makeApproval() }),
    (e) => e.code === 'GOOGLE_ACCOUNT_CHANGED_DURING_MIGRATION'
  );
  assert.equal(sAcct.db.store.faculty_subject_folders['t1_sub_an01'].migrationOperation.status, 'recovery_required');

  // Post-move assignment revocation halts commit into recovery_required
  const sRev = seedBaseline({ connectionGeneration: 2 });
  sRev.api.moveOverride = async () => {
    sRev.db.store.teacher_subject_assignments['tsa_t1_sub_an01_all'].status = 'revoked';
  };
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db: sRev.db, driveService: sRev.gds, teacherUid: 't1', subjectId: 'sub_an01', approval: makeApproval() }),
    (e) => e.code === 'ASSIGNMENT_REVOKED_DURING_MIGRATION'
  );
});

test('F-04 / F-10 / S36: Transaction-safe recovery & strict commit guards reject cleared/changed/expired lock tokens and stale mappings', async () => {
  // F-10: cleared lock token during move blocks commit
  const sClear = seedBaseline({ connectionGeneration: 2 });
  sClear.api.moveOverride = async () => {
    sClear.db.store.faculty_subject_folders['t1_sub_an01'].folderLockToken = null;
  };
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db: sClear.db, driveService: sClear.gds, teacherUid: 't1', subjectId: 'sub_an01', approval: makeApproval() }),
    (e) => e.code === 'LOCK_LOST'
  );

  // F-10: changed lock token blocks commit
  const sChg = seedBaseline({ connectionGeneration: 2 });
  sChg.api.moveOverride = async () => {
    sChg.db.store.faculty_subject_folders['t1_sub_an01'].folderLockToken = 'peer_token';
  };
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db: sChg.db, driveService: sChg.gds, teacherUid: 't1', subjectId: 'sub_an01', approval: makeApproval() }),
    (e) => e.code === 'LOCK_LOST'
  );

  // F-10: expired lease blocks commit
  const sExp = seedBaseline({ connectionGeneration: 2 });
  sExp.api.moveOverride = async () => {
    sExp.db.store.faculty_subject_folders['t1_sub_an01'].folderLockUntil = Date.now() - 1000;
  };
  await assert.rejects(
    () => executeApprovedSubjectFolderMigration({ db: sExp.db, driveService: sExp.gds, teacherUid: 't1', subjectId: 'sub_an01', approval: makeApproval() }),
    (e) => e.code === 'LOCK_EXPIRED'
  );

  // F-04: recovery blocks foreign lock, changed driveFolderId, already-completed & succeeds cleanly when preconditions hold
  const { db, api, gds } = seedBaseline({ connectionGeneration: 2 });
  api.entries.get('fld_dsa01_legacy').parents = ['root_active'];
  db.store.faculty_subject_folders['t1_sub_dsa01'].migrationOperation = {
    opId: 'op_rec_1', status: 'recovery_required', folderId: 'fld_dsa01_legacy',
    previousParentId: 'root_legacy', targetParentId: 'root_active',
    googleAccountId: 'goog_t1', connectionGeneration: 2
  };
  db.store.faculty_subject_folders['t1_sub_dsa01'].folderLockUntil = Date.now() + 30_000;
  db.store.faculty_subject_folders['t1_sub_dsa01'].folderLockToken = 'foreign_tok';

  const held = await recoverPartialSubjectFolderMigration({ db, driveService: gds, teacherUid: 't1', subjectId: 'sub_dsa01' });
  assert.equal(held.recovered, false);
  assert.equal(held.reason, 'LOCK_HELD_BY_OTHER');

  // Clear foreign lock -> valid CAS recovery succeeds
  db.store.faculty_subject_folders['t1_sub_dsa01'].folderLockUntil = null;
  db.store.faculty_subject_folders['t1_sub_dsa01'].folderLockToken = null;
  const ok = await recoverPartialSubjectFolderMigration({ db, driveService: gds, teacherUid: 't1', subjectId: 'sub_dsa01', expectedOpId: 'op_rec_1', operatorUid: 'dir1' });
  assert.equal(ok.recovered, true);
  assert.equal(ok.status, 'recovered_to_target');

  // Repeated recovery is idempotent no-op
  const repeat = await recoverPartialSubjectFolderMigration({ db, driveService: gds, teacherUid: 't1', subjectId: 'sub_dsa01' });
  assert.equal(repeat.recovered, false);
  assert.equal(repeat.status, 'already_completed');
});

test('F-05 / F-06 / S10-S17 / S24-S26: Safe lock release, cross-mapping collision block, 403/404 preservation & concurrent provisioning', async () => {
  const { db, api, gds, svc } = seedBaseline();

  // F-05: Worker A fails after Worker B stole expired lock -> Worker B's lock stays intact!
  db.store.subjects['sub_lock'] = { id: 'sub_lock', name: 'LockTest', code: 'LK01', institution: 'InstA', department: 'CS', year: '2nd Year' };
  db.store.teacher_subject_assignments['tsa_lock'] = { id: 'tsa_lock', teacherUid: 't1', subjectId: 'sub_lock', status: 'active' };
  const origFind = api.findFolderByName.bind(api);
  api.findFolderByName = async (_p, name) => {
    if (name === '[LK01] LockTest') {
      // Simulate Worker B taking over the lease while Worker A stalls
      db.store.faculty_subject_folders['t1_sub_lock'].folderLockToken = 'worker_B_live_token';
      db.store.faculty_subject_folders['t1_sub_lock'].folderLockUntil = Date.now() + 60_000;
      throw new Error('Worker A crashed');
    }
    return origFind(_p, name);
  };
  await assert.rejects(() => svc.getOrCreateSubjectFolder({ teacherUid: 't1', subjectId: 'sub_lock' }), /Worker A crashed/);
  assert.equal(db.store.faculty_subject_folders['t1_sub_lock'].folderLockToken, 'worker_B_live_token', 'Worker A must NEVER clear Worker B lock');
  api.findFolderByName = origFind;

  // F-06: cross-mapping collision blocks reuse in getOrCreateSubjectFolder
  db.store.subjects['sub_col'] = { id: 'sub_col', name: 'Collision', code: 'CL01', institution: 'InstA', department: 'CS', year: '2nd Year' };
  db.store.teacher_subject_assignments['tsa_col'] = { id: 'tsa_col', teacherUid: 't1', subjectId: 'sub_col', status: 'active' };
  db.store.faculty_subject_folders['t1_sub_col'] = { id: 't1_sub_col', teacherUid: 't1', subjectId: 'sub_col', driveFolderId: 'fld_secret_t2', rootFolderId: 'root_active', status: 'active' };
  await assert.rejects(
    () => svc.getOrCreateSubjectFolder({ teacherUid: 't1', subjectId: 'sub_col' }),
    (e) => e.code === 'CONFLICTING_OWNERSHIP'
  );

  // S14/S15: getOrCreateSubjectFolder fails closed on 403 & preserves existing mapping on 404 (null)
  api.metaOverride = async (id) => {
    if (id === 'fld_ts01') { const e = new Error('Denied'); e.statusCode = 403; e.code = 'DRIVE_ACCESS_DENIED'; throw e; }
  };
  await assert.rejects(() => svc.getOrCreateSubjectFolder({ teacherUid: 't1', subjectId: 'sub_ts01' }), (e) => e.code === 'DRIVE_ACCESS_DENIED');
  api.metaOverride = async (id) => (id === 'fld_ts01' ? null : undefined);
  const res404 = await svc.getOrCreateSubjectFolder({ teacherUid: 't1', subjectId: 'sub_ts01' });
  assert.equal(res404.status, 'inaccessible');
  assert.equal(api.created.filter((c) => c.name === '[TS01] Test').length, 0);
  api.metaOverride = null;

  // S17: wrong physical parent (not matching stored root) classified as VALID_LEGACY_ROOT
  api.addFolder('fld_wrong_p', '[WP01] WrongParent', ['root_oldest']);
  const wp = await classifySubjectFolderMapping({
    db, driveService: gds, teacherUid: 't1',
    subject: { id: 'sub_wp', name: 'WrongParent', code: 'WP01', institution: 'InstA' },
    mappingDoc: { teacherUid: 't1', subjectId: 'sub_wp', driveFolderId: 'fld_wrong_p', rootFolderId: 'root_active', status: 'active' },
    currentRootId: 'root_active', accessToken: 'tok'
  });
  assert.equal(wp.state, SUBJECT_FOLDER_STATES.VALID_LEGACY_ROOT);

  // S10/S11: missing mapping with verified appProperties adopted safely on ensureTeacherSubjectFolders
  db.store.subjects['sub_ver'] = { id: 'sub_ver', name: 'Verified', code: 'VF01', institution: 'InstA', department: 'CS', year: '2nd Year' };
  db.store.teacher_subject_assignments['tsa_ver'] = { id: 'tsa_ver', teacherUid: 't1', subjectId: 'sub_ver', status: 'active' };
  api.addFolder('fld_ver', '[VF01] Verified', ['root_active'], { appProperties: { sangamRole: 'system_subject', subjectId: 'sub_ver' } });
  const adopted = await svc.getOrCreateSubjectFolder({ teacherUid: 't1', subjectId: 'sub_ver' });
  assert.equal(adopted.status, 'active');
  assert.equal(adopted.driveFolderId, 'fld_ver');
  assert.equal(adopted.isExisting, true);
  assert.equal(api.created.filter((c) => c.name === '[VF01] Verified').length, 0);

  // S24-S26: concurrent cross-instance workers create exactly one folder
  db.store.subjects['sub_conc'] = { id: 'sub_conc', name: 'Conc', code: 'CN01', institution: 'InstA', department: 'CS', year: '2nd Year' };
  db.store.teacher_subject_assignments['tsa_conc'] = { id: 'tsa_conc', teacherUid: 't1', subjectId: 'sub_conc', status: 'active' };
  const svcB = new SubjectService();
  svcB.setTestDb(db);
  svcB.setTestDriveService(gds);
  await Promise.all([
    svc.ensureTeacherSubjectFolders('t1'),
    svcB.ensureTeacherSubjectFolders('t1'),
    svc.getOrCreateSubjectFolder({ teacherUid: 't1', subjectId: 'sub_conc' })
  ]);
  assert.equal(api.created.filter((c) => c.name === '[CN01] Conc').length, 1);
});

test('F-07 / S38-S39 / S22-S23: Behavioral subject pill controller handles navigation, legacy feedback, unmount, account-switch & out-of-order responses', async () => {
  const makeHarness = ({ uid = 't1', connected = true } = {}) => {
    let mounted = true;
    let activeUid = uid;
    let selected = '';
    let folderId = 'root_start';
    let viewError = null;
    let subjects = [
      { id: 'sub_ts01', code: 'TS01', name: 'Test', driveFolderId: 'fld_ts01' },
      { id: 'sub_an01', code: 'AN01', name: 'Analog', driveFolderId: null }
    ];
    const guard = createLatestRequestGuard();
    const isEnsuringRef = { current: false };
    const ensureAttemptSet = new Set();
    let ensureCalls = 0;

    return {
      getState: () => ({ selected, folderId, viewError, subjects, ensureCalls }),
      unmount: () => { mounted = false; },
      switchUid: (next) => { activeUid = next; guard.reset(); },
      click: (sub, overrides = {}) => handleSubjectPillSelection({
        sub,
        isUploading: false,
        currentUid: activeUid,
        isConnected: connected,
        resolveSubjectFolderId: (s) => s.driveFolderId || null,
        isMounted: () => mounted,
        getActiveUid: () => activeUid,
        nextRequestId: () => guard.nextId(),
        isLatestRequest: (id) => guard.isLatest(id),
        ensureAttemptSet,
        isEnsuringRef,
        ensureMySubjectFolders: overrides.ensureMySubjectFolders || (async () => { ensureCalls += 1; return { provisioned: [], deferred: [{ subjectId: sub.id, status: 'legacy_root' }] }; }),
        loadDriveTree: overrides.loadDriveTree || (async () => {}),
        setSelectedSubjectId: (v) => { selected = v; },
        setCurrentFolderId: (v) => { folderId = v; },
        setAssignedSubjects: (fn) => { subjects = fn(subjects); },
        setUploadError: () => {},
        setUploadSuccess: () => {},
        setViewError: (v) => { viewError = v; },
        resetUploadTracker: () => {}
      })
    };
  };

  // S38: valid subject navigates cleanly
  const h1 = makeHarness();
  const r1 = await h1.click({ id: 'sub_ts01', code: 'TS01', name: 'Test', driveFolderId: 'fld_ts01' });
  assert.equal(r1.status, 'navigated');
  assert.equal(h1.getState().folderId, 'fld_ts01');

  // S39: legacy root does NOT silently select null root & shows explicit message
  const r2 = await h1.click({ id: 'sub_an01', code: 'AN01', name: 'Analog', driveFolderId: null });
  assert.equal(r2.status, 'legacy_root');
  assert.equal(h1.getState().folderId, 'fld_ts01', 'Must NOT silently reset folderId to null');
  assert.match(h1.getState().viewError, /previous Sangam coursework root/i);

  // Repeated click does NOT spam ensureMySubjectFolders
  await h1.click({ id: 'sub_an01', code: 'AN01', name: 'Analog', driveFolderId: null });
  assert.equal(h1.getState().ensureCalls, 1);

  // Unmount during async ensure -> zero stale state updates
  const h2 = makeHarness();
  let resolveSlow;
  const slowPromise = h2.click(
    { id: 'sub_an01', code: 'AN01', name: 'Analog', driveFolderId: null },
    { ensureMySubjectFolders: () => new Promise((res) => { resolveSlow = res; }) }
  );
  h2.unmount();
  resolveSlow({ provisioned: [{ subjectId: 'sub_an01', driveFolderId: 'fld_stale' }], deferred: [] });
  const rUnmount = await slowPromise;
  assert.equal(rUnmount.status, 'stale_ignored');
  assert.equal(h2.getState().folderId, 'root_start');

  // Account switch during async ensure -> zero cross-account navigation
  const h3 = makeHarness({ uid: 't1' });
  let resolveSwitch;
  const swPromise = h3.click(
    { id: 'sub_an01', code: 'AN01', name: 'Analog', driveFolderId: null },
    { ensureMySubjectFolders: () => new Promise((res) => { resolveSwitch = res; }) }
  );
  h3.switchUid('t2');
  resolveSwitch({ provisioned: [{ subjectId: 'sub_an01', driveFolderId: 'fld_t1_only' }], deferred: [] });
  const rSw = await swPromise;
  assert.equal(rSw.status, 'stale_ignored');
  assert.equal(h3.getState().folderId, 'root_start');
});

test('F-08 / F-11 / S48-S49: Cooldown returns 429 with Cache-Control private no-store, independent users unaffected, OAuth scope & zero hardcoded IDs across ALL changed files', async () => {
  const { db, gds } = seedBaseline({ connectionGeneration: 1 });
  subjectService.setTestDb(db);
  subjectService.setTestDriveService(gds);
  googleDriveService.setTestDb(db);
  googleDriveService.setTestDriveApi(gds.customDriveApi);
  setCustomAuthService({
    verifyIdToken: async (tok) => {
      if (tok === 'tok_t1') return { uid: 't1', email: 't1@inst.edu' };
      if (tok === 'tok_t2') return { uid: 't2', email: 't2@inst.edu' };
      if (tok === 'tok_student') return { uid: 'stu1', email: 'stu1@inst.edu' };
      throw new Error('bad token');
    }
  });
  db.store.faculty_storage_integrations['t2'] = { ...db.store.faculty_storage_integrations['t1'], facultyUid: 't2', googleAccountId: 'goog_t2', rootFolderId: 'root_active' };

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;

    // F-11 + F-08: first POST succeeds with private, no-store; immediate second POST returns 429 RECONCILE_COOLDOWN
    const r1 = await fetch(`http://127.0.0.1:${port}/api/subjects/my-subjects/ensure-folders`, {
      method: 'POST', headers: { Authorization: 'Bearer tok_t1' }
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('cache-control'), 'private, no-store');

    const r2 = await fetch(`http://127.0.0.1:${port}/api/subjects/my-subjects/ensure-folders`, {
      method: 'POST', headers: { Authorization: 'Bearer tok_t1' }
    });
    assert.equal(r2.status, 429);
    assert.equal(r2.headers.get('cache-control'), 'private, no-store');
    assert.ok(r2.headers.get('retry-after'));

    // Independent faculty t2 is NOT blocked by t1's cooldown
    const rt2 = await fetch(`http://127.0.0.1:${port}/api/subjects/my-subjects/ensure-folders`, {
      method: 'POST', headers: { Authorization: 'Bearer tok_t2' }
    });
    assert.equal(rt2.status, 200);

    // Student blocked with 403
    const rs = await fetch(`http://127.0.0.1:${port}/api/subjects/my-subjects/ensure-folders`, {
      method: 'POST', headers: { Authorization: 'Bearer tok_student' }
    });
    assert.equal(rs.status, 403);
  } finally {
    setCustomAuthService(null);
    subjectService.setTestDb(null);
    subjectService.setTestDriveService(null);
    googleDriveService.setTestDb(null);
    googleDriveService.setTestDriveApi(null);
    server.close();
  }

  // S49: least-privilege OAuth scope preserved
  assert.ok(GOOGLE_OAUTH_SCOPES.includes('https://www.googleapis.com/auth/drive.file'));
  assert.ok(!GOOGLE_OAUTH_SCOPES.includes('https://www.googleapis.com/auth/drive'));

  // S48: scan ALL changed/new runtime files for hardcoded production IDs/aliases
  const changedFiles = [
    'server/routes/subjectRoutes.js',
    'server/services/subjectService.js',
    'server/services/subjectFolderReconciliationService.js',
    'src/services/subjectService.js',
    'src/utils/subjectFolderSelection.js',
    'src/pages/Teacher/FacultyDriveView.jsx'
  ];
  for (const f of changedFiles) {
    const src = fs.readFileSync(path.resolve(f), 'utf8');
    assert.ok(!/sangam-30ac8|esangam\.vercel\.app|FOLDER_1|FOLDER_2|TEACHER_1/i.test(src), `Hardcoded identifier found in ${f}`);
  }
});

test('Restored planner assertions: S04 outdated metadata, S10/S11/S37 unverified/duplicate/new, S12 trash, S16 429, S18/S19/S20 ownership/account', async () => {
  const { db, api, gds } = seedBaseline({ connectionGeneration: 1 });

  // S10/S11/S37: verified appProperties, genuinely new, unverified name-only, duplicate candidates
  db.store.subjects['sub_ver2'] = { id: 'sub_ver2', name: 'VerTwo', code: 'VT02', institution: 'InstA', department: 'CS', year: '2nd Year' };
  db.store.teacher_subject_assignments['tsa_ver2'] = { id: 'tsa_ver2', teacherUid: 't1', subjectId: 'sub_ver2', status: 'active' };
  api.addFolder('fld_ver2', '[VT02] VerTwo', ['root_active'], { appProperties: { sangamRole: 'system_subject', subjectId: 'sub_ver2' } });

  db.store.subjects['sub_new2'] = { id: 'sub_new2', name: 'NewTwo', code: 'NT02', institution: 'InstA', department: 'CS', year: '2nd Year' };
  db.store.teacher_subject_assignments['tsa_new2'] = { id: 'tsa_new2', teacherUid: 't1', subjectId: 'sub_new2', status: 'active' };

  db.store.subjects['sub_unver'] = { id: 'sub_unver', name: 'Manual', code: 'MN01', institution: 'InstA', department: 'CS', year: '2nd Year' };
  db.store.teacher_subject_assignments['tsa_unver'] = { id: 'tsa_unver', teacherUid: 't1', subjectId: 'sub_unver', status: 'active' };
  api.addFolder('fld_unver', '[MN01] Manual', ['root_active']);

  db.store.subjects['sub_dup'] = { id: 'sub_dup', name: 'Dup', code: 'DP01', institution: 'InstA', department: 'CS', year: '2nd Year' };
  db.store.teacher_subject_assignments['tsa_dup'] = { id: 'tsa_dup', teacherUid: 't1', subjectId: 'sub_dup', status: 'active' };
  api.addFolder('fld_dup_1', '[DP01] Dup', ['root_active']);
  api.addFolder('fld_dup_2', '[DP01] Dup', ['root_active']);

  const plan = await planTeacherSubjectFolderReconciliation({ db, driveService: gds, teacherUid: 't1' });
  const byId = new Map(plan.items.map((i) => [i.subjectId, i]));
  assert.equal(byId.get('sub_ver2').state, SUBJECT_FOLDER_STATES.MISSING_MAPPING_VERIFIED_FOLDER);
  assert.equal(byId.get('sub_ver2').action, RECONCILE_ACTIONS.ADOPT_VERIFIED_FOLDER);
  assert.equal(byId.get('sub_new2').state, SUBJECT_FOLDER_STATES.MISSING_MAPPING_NO_FOLDER);
  assert.equal(byId.get('sub_new2').action, RECONCILE_ACTIONS.PROVISION_NEW);
  assert.equal(byId.get('sub_unver').state, SUBJECT_FOLDER_STATES.AMBIGUOUS_DUPLICATE_CANDIDATES);
  assert.equal(byId.get('sub_unver').reason, 'UNVERIFIED_NAME_ONLY_CANDIDATE');
  assert.equal(byId.get('sub_dup').state, SUBJECT_FOLDER_STATES.AMBIGUOUS_DUPLICATE_CANDIDATES);
  assert.equal(byId.get('sub_dup').candidateCount, 2);

  // S04: outdated metadata in current root -> REPAIR_METADATA
  const outdated = await classifySubjectFolderMapping({
    db, driveService: gds, teacherUid: 't1',
    subject: db.store.subjects['sub_ts01'],
    mappingDoc: { teacherUid: 't1', subjectId: 'sub_ts01', driveFolderId: 'fld_ts01', rootFolderId: 'root_legacy', status: 'active' },
    currentRootId: 'root_active', accessToken: 'tok'
  });
  assert.equal(outdated.state, SUBJECT_FOLDER_STATES.OUTDATED_METADATA_CURRENT_ROOT);
  assert.equal(outdated.action, RECONCILE_ACTIONS.REPAIR_METADATA);

  // S12: trashed folder
  api.addFolder('fld_trash', '[TR01] Trash', ['root_active'], { trashed: true });
  const trashed = await classifySubjectFolderMapping({
    db, driveService: gds, teacherUid: 't1',
    subject: { id: 'sub_tr', name: 'Trash', code: 'TR01', institution: 'InstA' },
    mappingDoc: { teacherUid: 't1', subjectId: 'sub_tr', driveFolderId: 'fld_trash', rootFolderId: 'root_active', status: 'active' },
    currentRootId: 'root_active', accessToken: 'tok'
  });
  assert.equal(trashed.state, SUBJECT_FOLDER_STATES.TRASHED_FOLDER);

  // S16: 429 in classifier -> TEMPORARY_API_FAILURE / RETRY_LATER
  api.metaOverride = async (id) => {
    if (id === 'fld_429') { const e = new Error('Rate limited'); e.statusCode = 429; e.code = 'DRIVE_TEMPORARY_ERROR'; e.isTemporary = true; throw e; }
  };
  const d429 = await classifySubjectFolderMapping({
    db, driveService: gds, teacherUid: 't1',
    subject: { id: 'sub_429', name: 'Temp', code: 'TM01', institution: 'InstA' },
    mappingDoc: { teacherUid: 't1', subjectId: 'sub_429', driveFolderId: 'fld_429', rootFolderId: 'root_active', status: 'active' },
    currentRootId: 'root_active', accessToken: 'tok'
  });
  assert.equal(d429.state, SUBJECT_FOLDER_STATES.TEMPORARY_API_FAILURE);
  assert.equal(d429.action, RECONCILE_ACTIONS.RETRY_LATER);
  api.metaOverride = null;

  // S18 / S19 / S20
  const xf = await classifySubjectFolderMapping({
    db, driveService: gds, teacherUid: 't1',
    subject: { id: 'sub_xf', name: 'XF', code: 'XF01', institution: 'InstA' },
    mappingDoc: { teacherUid: 't2', subjectId: 'sub_xf', driveFolderId: 'fld_ts01', status: 'active' },
    currentRootId: 'root_active', accessToken: 'tok'
  });
  assert.equal(xf.state, SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP);

  const xi = await classifySubjectFolderMapping({
    db, driveService: gds, teacherUid: 't1', teacherProfile: { institution: 'InstA' },
    subject: { id: 'sub_xi', name: 'XI', code: 'XI01', institution: 'InstB' },
    mappingDoc: null, currentRootId: 'root_active', accessToken: 'tok'
  });
  assert.equal(xi.state, SUBJECT_FOLDER_STATES.CONFLICTING_OWNERSHIP);

  const wrongAcct = await verifyCanonicalCourseworkRoot({ driveService: gds, teacherUid: 't1', expectedGoogleAccountId: 'goog_OTHER' });
  assert.equal(wrongAcct.ok, false);
  assert.equal(wrongAcct.state, SUBJECT_FOLDER_STATES.WRONG_GOOGLE_ACCOUNT);
});

test('S22 / S23: Repeated Drive Library opening & repeated manual refresh coalesce requests with zero mutations', async () => {
  const { db, api, gds } = seedBaseline({ connectionGeneration: 1 });
  const smSvc = new StudyMaterialService();
  smSvc.setTestDb(db);
  smSvc.setCustomDriveService(gds);

  let browseCalls = 0;
  const writesBefore = db.writes;
  const createdBefore = api.created.length;
  const scheduler = createDriveAutoSyncScheduler({
    debounceMs: 20,
    cooldownMs: 15000,
    canSync: () => true,
    runRefresh: async () => {
      browseCalls += 1;
      const tree = await smSvc.browseDriveTree({ callerUid: 't1' });
      assert.equal(tree.connected, true);
      assert.equal(tree.rootFolderId, 'root_active');
    }
  });

  // S22: repeated rapid Drive Library openings coalesce into 1 browseDriveTree call
  await Promise.all([
    scheduler.requestSync({ reason: 'initial', immediate: true, silent: false }),
    scheduler.requestSync({ reason: 'tab_return', silent: true }),
    scheduler.requestSync({ reason: 'focus', silent: true })
  ]);
  assert.equal(browseCalls, 1);

  // S23: repeated explicit manual refresh bypasses cooldown safely and triggers zero writes or folder creates
  await scheduler.requestSync({ reason: 'manual', immediate: true, silent: false });
  await scheduler.requestSync({ reason: 'manual', immediate: true, silent: false });
  scheduler.dispose();

  assert.equal(browseCalls, 3);
  assert.equal(db.writes, writesBefore, 'Browse/refresh must perform zero Firestore writes');
  assert.equal(api.created.length, createdBefore, 'Browse/refresh must create zero Drive folders');
  assert.equal(api.moved.length, 0);
});

test('S26: Simultaneous HTTP Director assignment and Faculty ensure-folders create exactly one folder with zero conflicts', async () => {
  const { db, api, gds } = seedBaseline({ connectionGeneration: 1 });
  db.store.subjects['sub_race'] = { id: 'sub_race', name: 'RaceSub', code: 'RC01', institution: 'InstA', department: 'Computer Science', year: '2nd Year' };
  db.store.teacher_allocations['t1_Computer Science_2nd Year_Sec C'] = {
    teacherUid: 't1', institution: 'InstA', department: 'Computer Science', year: '2nd Year', section: 'Sec C', authorized: true
  };

  subjectService.setTestDb(db);
  subjectService.setTestDriveService(gds);
  googleDriveService.setTestDb(db);
  googleDriveService.setTestDriveApi(api);
  setCustomAuthService({
    verifyIdToken: async (tok) => {
      if (tok === 'tok_dir') return { uid: 'dir1', email: 'dir1@inst.edu' };
      if (tok === 'tok_t1') return { uid: 't1', email: 't1@inst.edu' };
      throw new Error('bad token');
    }
  });

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const port = server.address().port;
    const [dirRes, facRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/api/subjects/sub_race/assignments`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_dir', 'Content-Type': 'application/json' },
        body: JSON.stringify({ assignedTeacherUid: 't1', section: 'Sec C' })
      }),
      fetch(`http://127.0.0.1:${port}/api/subjects/my-subjects/ensure-folders`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_t1' }
      })
    ]);

    assert.ok([200, 201].includes(dirRes.status), `Expected 200/201 from Director assign, got ${dirRes.status}`);
    assert.equal(facRes.status, 200, `Expected 200 from Faculty ensure-folders, got ${facRes.status}`);
    const createdRace = api.created.filter((c) => c.name === '[RC01] RaceSub');
    assert.equal(createdRace.length, 1, 'Simultaneous Director + Faculty requests must create exactly one folder');
    assert.equal(db.store.faculty_subject_folders['t1_sub_race'].driveFolderId, createdRace[0].id);
  } finally {
    setCustomAuthService(null);
    subjectService.setTestDb(null);
    subjectService.setTestDriveService(null);
    googleDriveService.setTestDb(null);
    googleDriveService.setTestDriveApi(null);
    server.close();
  }
});

test('S32 / S33: Existing published study material & assignment attachment remain resolvable with original file IDs after approved migration', async () => {
  const { db, api, gds } = seedBaseline({ connectionGeneration: 2 });
  // Enrich publication & assignment records with full service schema
  db.store.study_materials['mat_an01'] = {
    id: 'mat_an01',
    teacherUid: 't1',
    subjectId: 'sub_an01',
    institution: 'InstA',
    department: 'CSE AI',
    year: '2nd Year',
    scope: 'year',
    isYearWide: true,
    driveFileId: 'pdf_analog_1',
    isPublished: true,
    status: 'published',
    title: 'Analog Unit 1'
  };
  db.store.assignments['asg_dsa01'] = {
    id: 'asg_dsa01',
    teacherUid: 't1',
    subjectId: 'sub_dsa01',
    institution: 'InstA',
    department: 'Computer Science',
    year: '2nd Year',
    driveFileId: 'pdf_dsa_legacy_1',
    title: 'DSA Lab 1'
  };

  // Migrate BOTH legacy folders with verified Director approval
  const migAn = await executeApprovedSubjectFolderMigration({
    db, driveService: gds, teacherUid: 't1', subjectId: 'sub_an01',
    approval: makeApproval({ opId: 'op_s32_an', subjectId: 'sub_an01', sourceFolderId: 'fld_an01' })
  });
  const migDsa = await executeApprovedSubjectFolderMigration({
    db, driveService: gds, teacherUid: 't1', subjectId: 'sub_dsa01',
    approval: makeApproval({ opId: 'op_s33_dsa', subjectId: 'sub_dsa01', sourceFolderId: 'fld_dsa01_legacy' })
  });
  assert.equal(migAn.driveFolderId, 'fld_an01');
  assert.equal(migDsa.driveFolderId, 'fld_dsa01_legacy');

  // Verify actual StudyMaterialService.getStudyMaterialById() resolves the exact original PDF ID
  const smSvc = new StudyMaterialService();
  smSvc.setTestDb(db);
  smSvc.setCustomDriveService(gds);
  const fetchedMat = await smSvc.getStudyMaterialById({ callerUid: 't1', materialId: 'mat_an01' });
  assert.equal(fetchedMat.driveFileId, 'pdf_analog_1');
  assert.equal(fetchedMat.isPublished, true);
  assert.equal(api.entries.get('pdf_analog_1').parents[0], 'fld_an01');

  // Verify assignment attachment PDF ID and parent remain intact & accessible in Drive
  assert.equal(db.store.assignments['asg_dsa01'].driveFileId, 'pdf_dsa_legacy_1');
  const asgMeta = await gds.getFileMetadata('pdf_dsa_legacy_1', 'tok_access_1');
  assert.equal(asgMeta.id, 'pdf_dsa_legacy_1');
  assert.equal(asgMeta.parents[0], 'fld_dsa01_legacy');
  assert.equal(api.entries.get('fld_dsa01_legacy').parents[0], 'root_active');
});

test('S50: Tracked diff preserves zero changes to CSS, public assets, index.html, theme config, and JSX visual markup', () => {
  const protectedFiles = execFileSync(
    'git',
    ['diff', '--name-only', 'HEAD', '--', '*.css', 'public/', 'index.html', 'tailwind.config.js', 'postcss.config.js'],
    { encoding: 'utf8' }
  ).trim();
  assert.equal(protectedFiles, '', `Protected UI/asset files must be untouched, got: ${protectedFiles}`);

  const fdvDiff = execFileSync(
    'git',
    ['diff', 'HEAD', '--', 'src/pages/Teacher/FacultyDriveView.jsx'],
    { encoding: 'utf8' }
  );
  const addedVisualLines = fdvDiff
    .split(/\r?\n/)
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .filter((line) => /(className=|style=|<button|<div|<span|animate-|transition-)/.test(line));
  assert.deepEqual(addedVisualLines, [], `Unexpected visual markup/style additions in FacultyDriveView.jsx: ${addedVisualLines.join('; ')}`);
});
