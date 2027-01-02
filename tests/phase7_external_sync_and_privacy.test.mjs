import './helpers/offlineEnv.mjs';
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.TEST_MODE = 'true';
process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
delete process.env.LOCAL_DEMO_MODE;
delete process.env.LOCAL_DEMO_DRIVE_MODE;

const { GoogleDriveService } = await import('../server/services/googleDriveService.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { FOLDER_CATEGORIES, classifyFolder } = await import('../server/services/drivePermissionService.js');
const { driveSyncCache } = await import('../server/services/driveSyncCache.js');

class MockFirestore {
  constructor() {
    this.collections = new Map();
  }
  _col(name) {
    if (!this.collections.has(name)) this.collections.set(name, new Map());
    return this.collections.get(name);
  }
  _makeDocRef(colName, id) {
    const self = this;
    return {
      id,
      _colName: colName,
      async get() {
        const map = self._col(colName);
        if (!map.has(id)) return { exists: false, id, data: () => undefined, ref: this };
        const val = structuredClone(map.get(id));
        return { exists: true, id, data: () => val, ref: this };
      },
      async set(data, opts = {}) {
        const map = self._col(colName);
        const next = opts.merge && map.has(id)
          ? { ...structuredClone(map.get(id)), ...structuredClone(data) }
          : structuredClone(data);
        map.set(id, next);
      },
      async update(data) {
        const map = self._col(colName);
        if (!map.has(id)) throw new Error(`Doc ${colName}/${id} not found`);
        map.set(id, { ...structuredClone(map.get(id)), ...structuredClone(data) });
      },
      async delete() {
        self._col(colName).delete(id);
      },
      collection(subName) {
        return self.collection(`${colName}/${id}/${subName}`);
      }
    };
  }
  collection(name) {
    const self = this;
    const makeQuery = (filters = []) => ({
      where(field, op, val) {
        return makeQuery([...filters, { field, op, val }]);
      },
      async get() {
        const map = self._col(name);
        const docs = [];
        for (const [id, raw] of map.entries()) {
          const ok = filters.every(({ field, op, val }) => {
            if (op === '==') return raw[field] === val;
            if (op === 'array-contains') return Array.isArray(raw[field]) && raw[field].includes(val);
            return false;
          });
          if (ok) {
            const copy = structuredClone(raw);
            docs.push({ id, exists: true, data: () => copy, ref: self._makeDocRef(name, id) });
          }
        }
        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
          forEach(cb) { docs.forEach(cb); }
        };
      }
    });
    return {
      doc: (id) => self._makeDocRef(name, id),
      where: (field, op, val) => makeQuery([{ field, op, val }]),
      async get() {
        return makeQuery([]).get();
      }
    };
  }
  async runTransaction(fn) {
    const tx = {
      get: (ref) => ref.get(),
      set: (ref, data, opts) => ref.set(data, opts),
      update: (ref, data) => ref.update(data),
      delete: (ref) => ref.delete()
    };
    return await fn(tx);
  }
}

function makeMockDrive() {
  const entries = new Map();
  let seq = 1;
  let permissionMutationCount = 0;

  const api = {
    entries,
    get permissionMutationCount() { return permissionMutationCount; },
    seedFolder(id, name, parents = [], extra = {}) {
      entries.set(id, {
        id,
        name,
        mimeType: 'application/vnd.google-apps.folder',
        size: 0,
        trashed: false,
        parents,
        shared: false,
        permissions: [{ id: 'owner_1', type: 'user', role: 'owner' }],
        inheritedPermissionsDisabled: false,
        createdTime: '2026-01-01T00:00:00.000Z',
        modifiedTime: '2026-01-01T00:00:00.000Z',
        ...extra
      });
    },
    seedFile(id, name, parents = [], content = '%PDF-1.4 test', extra = {}) {
      entries.set(id, {
        id,
        name,
        mimeType: 'application/pdf',
        size: Buffer.byteLength(content),
        content: Buffer.from(content),
        trashed: false,
        parents,
        shared: false,
        permissions: [{ id: 'owner_1', type: 'user', role: 'owner' }],
        createdTime: '2026-01-01T00:00:00.000Z',
        modifiedTime: '2026-01-01T00:00:00.000Z',
        ...extra
      });
    },
    async verifyFolder(id) {
      const f = entries.get(id);
      if (!f) return { exists: false, trashed: false, ambiguous: true, statusCode: 404 };
      return {
        exists: f.mimeType === 'application/vnd.google-apps.folder' && !f.trashed,
        trashed: Boolean(f.trashed),
        name: f.name,
        parents: f.parents || [],
        appProperties: f.appProperties || {}
      };
    },
    async getFileMetadata(id) {
      const f = entries.get(id);
      if (!f) return null;
      return {
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        size: f.size || 0,
        trashed: Boolean(f.trashed),
        exists: !f.trashed,
        parents: f.parents || [],
        shared: f.shared,
        permissions: f.permissions,
        inheritedPermissionsDisabled: Boolean(f.inheritedPermissionsDisabled),
        createdTime: f.createdTime,
        modifiedTime: f.modifiedTime
      };
    },
    async findFolderByName(parentId, name) {
      for (const f of entries.values()) {
        if (f.mimeType === 'application/vnd.google-apps.folder' && !f.trashed && f.name === name && (f.parents || []).includes(parentId)) {
          return { id: f.id, name: f.name, exists: true };
        }
      }
      return null;
    },
    async createFolder(name, _token, options = {}) {
      const id = `folder_new_${seq++}`;
      this.seedFolder(id, name, [], { appProperties: options?.appProperties || {} });
      return { id, name };
    },
    async createSubfolder(parentId, name, _token, _desc = '', options = {}) {
      const id = `sub_new_${seq++}`;
      this.seedFolder(id, name, [parentId], { appProperties: options?.appProperties || {} });
      return { id, name, parents: [parentId] };
    },
    async uploadFile(folderId, name, mimeType, buffer) {
      const id = `file_up_${seq++}`;
      this.seedFile(id, name, [folderId], buffer.toString(), { mimeType, size: buffer.length });
      return { id, name, mimeType, size: buffer.length, parents: [folderId] };
    },
    async downloadFile(id) {
      const f = entries.get(id);
      if (!f) { const e = new Error('Not found'); e.statusCode = 404; throw e; }
      return f.content;
    },
    async listFilesInFolder(folderId) {
      return [...entries.values()].filter((e) => !e.trashed && (e.parents || []).includes(folderId));
    },
    async checkFolderSharingExposure(folderId) {
      const f = entries.get(folderId);
      if (!f) return null;
      return {
        id: f.id,
        shared: Boolean(f.shared),
        permissions: Array.isArray(f.permissions) ? f.permissions : [],
        inheritedPermissionsDisabled: Boolean(f.inheritedPermissionsDisabled),
        parents: f.parents || []
      };
    },
    async deletePermission() { permissionMutationCount++; throw new Error('FORBIDDEN: Must never mutate Drive permissions'); },
    async updatePermission() { permissionMutationCount++; throw new Error('FORBIDDEN: Must never mutate Drive permissions'); }
  };
  return api;
}

describe('Phase 7 â€” External Drive Sync, Inherited Permissions & Bounded History', () => {
  let db;
  let driveApi;
  let driveService;
  let matService;

  beforeEach(async () => {
    driveSyncCache.clear();
    db = new MockFirestore();
    driveApi = makeMockDrive();
    driveService = new GoogleDriveService();
    driveService.setTestDb(db);
    driveService.setCustomDriveApi(driveApi);
    driveService.getValidAccessToken = async () => 'fake-access-token';

    matService = new StudyMaterialService();
    matService.setTestDb(db);
    matService.setCustomDriveService(driveService);

    await db.collection('users').doc('t1').set({
      uid: 't1', role: 'faculty', status: 'active', institution: 'UEMK', department: 'CSE', email: 't1@uem.edu', name: 'Prof A'
    });
    await db.collection('users').doc('t2').set({
      uid: 't2', role: 'faculty', status: 'active', institution: 'UEMK', department: 'CSE', email: 't2@uem.edu', name: 'Prof B'
    });
    await db.collection('authorized_staff').doc('t1@uem.edu').set({ email: 't1@uem.edu', role: 'faculty', status: 'active' });
    await db.collection('authorized_roles').doc('t1@uem.edu').set({ email: 't1@uem.edu', role: 'faculty', status: 'active' });
    await db.collection('authorized_staff').doc('t2@uem.edu').set({ email: 't2@uem.edu', role: 'faculty', status: 'active' });
    await db.collection('authorized_roles').doc('t2@uem.edu').set({ email: 't2@uem.edu', role: 'faculty', status: 'active' });
    await db.collection('users').doc('s1').set({
      uid: 's1', role: 'student', status: 'active', institution: 'UEMK', department: 'CSE', year: '2nd', section: 'A', email: 's1@uem.edu', name: 'Student One'
    });
    await db.collection('faculty_storage_integrations').doc('t1').set({
      teacherUid: 't1', status: 'connected', googleAccountId: 'ga_1', rootFolderId: 'root_1', rootFolderName: 'Sangam coursework', connectionGeneration: 1
    });
    await db.collection('faculty_storage_integrations').doc('t2').set({
      teacherUid: 't2', status: 'connected', googleAccountId: 'ga_2', rootFolderId: 'root_2', rootFolderName: 'Sangam coursework', connectionGeneration: 1
    });
    await db.collection('assignments').doc('asg_1').set({
      id: 'asg_1', teacherUid: 't1', institution: 'UEMK', department: 'CSE', year: '2nd', section: 'A', title: 'Lab 1', subject: 'DBMS', subjectId: 'sub_dbms', dueDate: '2099-12-31'
    });
    await db.collection('drive_folders').doc('sub_folder_1').set({
      driveFolderId: 'sub_folder_1', ownerTeacherUid: 't1', institution: 'UEMK', rootFolderId: 'root_1', folderCategory: FOLDER_CATEGORIES.SYSTEM_SUBJECT
    });

    driveApi.seedFolder('root_1', 'Sangam coursework');
    driveApi.seedFolder('root_2', 'Sangam coursework');
    driveApi.seedFolder('sub_folder_1', 'DBMS', ['root_1']);
    driveApi.seedFolder('external_folder', 'Personal Stuff');
    driveApi.seedFile('file_1', 'Notes.pdf', ['sub_folder_1'], '%PDF-1.4 v1');
  });

  it('7.1 external rename of MASTER folder preserves rootFolderId without duplicating', async () => {
    driveApi.entries.get('root_1').name = 'My Renamed Coursework';
    const res = await driveService.getOrCreateCourseworkFolder('t1');
    assert.equal(res.id, 'root_1');
    assert.equal(res.name, 'My Renamed Coursework');
    assert.equal(driveApi.entries.size, 5, 'must not create a duplicate master folder');
  });

  it('7.2 external rename of SYSTEM_SUBJECT preserves immutable classification', async () => {
    driveApi.entries.get('sub_folder_1').name = 'Random User Name';
    const cat = await classifyFolder({ db, teacherUid: 't1', rootFolderId: 'root_1', folderId: 'sub_folder_1' });
    assert.equal(cat, FOLDER_CATEGORIES.SYSTEM_SUBJECT);
  });

  it('7.3 external move inside coursework remains accessible; move outside is blocked', async () => {
    driveApi.seedFolder('custom_sub', 'Extras', ['root_1']);
    driveApi.entries.get('file_1').parents = ['custom_sub'];
    const ok = await matService.getDriveFile({ callerUid: 't1', fileId: 'file_1' });
    assert.equal(ok.fileName, 'Notes.pdf');

    driveApi.entries.get('file_1').parents = ['external_folder'];
    await assert.rejects(
      () => matService.getDriveFile({ callerUid: 't1', fileId: 'file_1' }),
      (err) => err.statusCode === 403 && err.code === 'UNAUTHORIZED_FILE_ACCESS'
    );
    const avail = await matService.verifyDriveFileAvailability('file_1', 't1', { expectedFolderId: 'sub_folder_1' });
    assert.equal(avail.accessible, false);
    assert.equal(avail.status, 'unauthorized_folder');
  });

  it('7.4 external trash marks unavailable; external restore makes file readable again on fresh browse', async () => {
    driveApi.entries.get('file_1').trashed = true;
    const trashedTree = await matService.browseDriveTree({ callerUid: 't1' });
    assert.equal(trashedTree.files.some((f) => f.id === 'file_1'), false);

    driveApi.entries.get('file_1').trashed = false;
    driveApi.entries.get('file_1').modifiedTime = '2026-06-01T00:00:00.000Z';
    const restoredTree = await matService.browseDriveTree({ callerUid: 't1' });
    const found = restoredTree.files.find((f) => f.id === 'file_1');
    assert.ok(found, 'restored file must reappear');
    assert.equal(found.modified, new Date('2026-06-01T00:00:00.000Z').getTime());
  });

  it('7.5 ambiguous 404 on MASTER folder fails safely without creating duplicate', async () => {
    driveApi.entries.delete('root_1');
    await assert.rejects(
      () => driveService.getOrCreateCourseworkFolder('t1'),
      (err) => err.statusCode === 503 && err.code === 'FOLDER_ACCESS_AMBIGUOUS'
    );
  });

  it('7.6 shared MASTER folder blocks new student submission non-destructively (no permission mutation)', async () => {
    driveApi.entries.get('root_1').shared = true;
    driveApi.entries.get('root_1').permissions = [
      { id: 'owner_1', type: 'user', role: 'owner' },
      { id: 'anyone_1', type: 'anyone', role: 'reader' }
    ];
    await assert.rejects(
      () => driveService.uploadStudentSubmission({
        studentUid: 's1', assignmentId: 'asg_1', fileBuffer: Buffer.from('%PDF-1.4 sub'), originalFileName: 'hw.pdf'
      }),
      (err) => err.statusCode === 409 && err.code === 'PRIVATE_FOLDER_SHARED_EXTERNALLY'
    );
    assert.equal(driveApi.permissionMutationCount, 0, 'must never alter Drive permissions');
  });

  it('7.7 direct domain or collaborator sharing on _Sangam Submissions blocks upload', async () => {
    // First upload succeeds to create _Sangam Submissions hierarchy
    await driveService.uploadStudentSubmission({
      studentUid: 's1', assignmentId: 'asg_1', fileBuffer: Buffer.from('%PDF-1.4 first'), originalFileName: 'hw1.pdf'
    });
    const privRoot = [...driveApi.entries.values()].find((e) => e.name === '_Sangam Submissions');
    assert.ok(privRoot);
    privRoot.shared = true;
    privRoot.permissions = [
      { id: 'owner_1', type: 'user', role: 'owner' },
      { id: 'domain_1', type: 'domain', role: 'reader' }
    ];
    await assert.rejects(
      () => driveService.uploadStudentSubmission({
        studentUid: 's1', assignmentId: 'asg_1', fileBuffer: Buffer.from('%PDF-1.4 second'), originalFileName: 'hw2.pdf'
      }),
      (err) => err.statusCode === 409 && err.code === 'PRIVATE_FOLDER_SHARED_EXTERNALLY'
    );
    assert.equal(driveApi.permissionMutationCount, 0);
  });

  it('7.8 limited-access _Sangam Submissions (inheritedPermissionsDisabled=true, owner-only) blocks parent inheritance safely', async () => {
    driveApi.seedFolder('priv_root_lim', '_Sangam Submissions', ['root_1'], {
      shared: false,
      inheritedPermissionsDisabled: true,
      permissions: [{ id: 'owner_1', type: 'user', role: 'owner', inheritedPermissionsDisabled: true }]
    });
    await db.collection('drive_folders').doc('priv_root_lim').set({
      driveFolderId: 'priv_root_lim', parentFolderId: 'root_1', ownerTeacherUid: 't1', institution: 'UEMK',
      rootFolderId: 'root_1', folderCategory: FOLDER_CATEGORIES.PRIVATE_SUBMISSION, privateScopeKey: 'root', scopeLevel: 'root'
    });
    driveApi.entries.get('root_1').shared = true;
    driveApi.entries.get('root_1').permissions = [
      { id: 'owner_1', type: 'user', role: 'owner' },
      { id: 'u2', type: 'user', role: 'reader' }
    ];
    const res = await driveService.uploadStudentSubmission({
      studentUid: 's1', assignmentId: 'asg_1', fileBuffer: Buffer.from('%PDF-1.4 ok'), originalFileName: 'hw.pdf'
    });
    assert.ok(res.submission?.driveFileId);
  });

  it('7.9 private unexposed Drive hierarchy allows submission normally and checkFolderSharingExposure exposes no PII', async () => {
    const check = await driveService.checkFolderSharingExposure('root_1', 'fake-access-token');
    assert.equal(check.exposed, false);
    assert.equal(check.status, 'private');
    assert.equal(check.limitedAccessEnabled, false);
    const res = await driveService.uploadStudentSubmission({
      studentUid: 's1', assignmentId: 'asg_1', fileBuffer: Buffer.from('%PDF-1.4 ok'), originalFileName: 'hw.pdf'
    });
    assert.equal(res.submission.version, 1);
  });

  it('7.10 cross-faculty file access blocked even if file exists in another teacher root', async () => {
    driveApi.seedFile('other_file', 'Secret.pdf', ['root_2'], '%PDF-1.4 secret');
    await assert.rejects(
      () => matService.getDriveFile({ callerUid: 't1', fileId: 'other_file' }),
      (err) => err.statusCode === 403 && err.code === 'UNAUTHORIZED_FILE_ACCESS'
    );
  });

  it('7.11 55 resubmissions bound inline previousVersions to 50 and archive overflow non-destructively', async () => {
    let last;
    for (let i = 1; i <= 55; i++) {
      last = await driveService.uploadStudentSubmission({
        studentUid: 's1',
        assignmentId: 'asg_1',
        fileBuffer: Buffer.from(`%PDF-1.4 v${i}`),
        originalFileName: `hw_v${i}.pdf`
      });
    }
    assert.equal(last.submission.version, 55);
    assert.equal(last.submission.previousVersions.length, 50, 'inline previousVersions must be bounded at 50');
    assert.equal(last.submission.previousVersionsOverflowCount, 4);
    assert.equal(last.submission.historicalDriveFileIds.length, 50, 'inline historicalDriveFileIds must be bounded at 50 (ARCH-01)');
    assert.equal(last.submission.historicalDriveFileIdsOverflowCount, 4);
    assert.equal(last.submission.hasArchivedPrivateFileRefs, true);
    const archiveSnap = await db.collection('submissions').doc('asg_1_s1').collection('version_history').get();
    assert.equal(archiveSnap.size, 4, '4 oldest versions archived in version_history subcollection');
  });

  it('7.12 truncated descendant listing blocks trash and never deletes or reconciles', async () => {
    driveApi.seedFolder('user_dir', 'My Folder', ['root_1']);
    await db.collection('drive_folders').doc('user_dir').set({
      driveFolderId: 'user_dir', ownerTeacherUid: 't1', rootFolderId: 'root_1', folderCategory: FOLDER_CATEGORIES.USER_CREATED
    });
    const origList = driveService.listCourseworkTree.bind(driveService);
    driveService.listCourseworkTree = async () => ({ folders: [], files: [], truncated: true });
    await assert.rejects(
      () => matService.trashDriveFolder({ callerUid: 't1', folderId: 'user_dir' }),
      (err) => err.statusCode === 503 && err.code === 'INCOMPLETE_DESCENDANT_ENUMERATION'
    );
    driveService.listCourseworkTree = origList;
  });
});
