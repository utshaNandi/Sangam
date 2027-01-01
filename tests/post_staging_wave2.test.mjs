import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const { DriveUploadSessionService } = await import('../server/services/driveUploadSessionService.js');
const { GoogleDriveService } = await import('../server/services/googleDriveService.js');
const { UPLOAD_PURPOSES } = await import('../server/config/uploadLimits.js');
const { StudyMaterialService } = await import('../server/services/studyMaterialService.js');
const { encrypt, serializeCipher } = await import('../server/services/encryptionService.js');
const { openOfficialGooglePicker } = await import('../src/services/driveImportService.js');

// ---------------------------------------------------------------------------
// Minimal in-memory Firestore double with transaction support
// ---------------------------------------------------------------------------
class MemoryFirestore {
  constructor(seed = {}) {
    this.cols = new Map();
    for (const [col, docs] of Object.entries(seed)) {
      const m = new Map();
      for (const [id, data] of Object.entries(docs)) {
        m.set(id, structuredClone(data));
      }
      this.cols.set(col, m);
    }
  }
  _col(name) {
    if (!this.cols.has(name)) this.cols.set(name, new Map());
    return this.cols.get(name);
  }
  _ref(col, id) {
    const self = this;
    return {
      id,
      async get() {
        const m = self._col(col);
        if (!m.has(id)) return { exists: false, id, data: () => undefined, ref: this };
        return { exists: true, id, data: () => structuredClone(m.get(id)), ref: this };
      },
      async set(data, opts = {}) {
        const m = self._col(col);
        const next = opts.merge && m.has(id)
          ? { ...structuredClone(m.get(id)), ...structuredClone(data) }
          : structuredClone(data);
        m.set(id, next);
      },
      async update(data) {
        const m = self._col(col);
        if (!m.has(id)) throw new Error(`Document ${col}/${id} does not exist`);
        m.set(id, { ...structuredClone(m.get(id)), ...structuredClone(data) });
      },
      async delete() {
        self._col(col).delete(id);
      },
      collection(sub) {
        return self.collection(`${col}/${id}/${sub}`);
      }
    };
  }
  collection(name) {
    const self = this;
    const mkQ = (filters = []) => ({
      where: (f, o, v) => mkQ([...filters, { f, o, v }]),
      limit: () => mkQ(filters),
      async get() {
        const docs = [];
        for (const [id, raw] of self._col(name).entries()) {
          const ok = filters.every(({ f, o, v }) => {
            if (o === '==') return raw[f] === v;
            if (o === 'array-contains') return Array.isArray(raw[f]) && raw[f].includes(v);
            return false;
          });
          if (ok) docs.push({ id, exists: true, data: () => structuredClone(raw), ref: self._ref(name, id) });
        }
        return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
      }
    });
    return {
      doc: (id) => self._ref(name, id),
      where: (f, o, v) => mkQ([{ f, o, v }]),
      get: () => mkQ([]).get()
    };
  }
  async runTransaction(fn) {
    const writes = [];
    const out = await fn({
      get: (r) => r.get(),
      set: (r, d, o) => writes.push(() => r.set(d, o)),
      update: (r, d) => writes.push(() => r.update(d)),
      delete: (r) => writes.push(() => r.delete())
    });
    for (const w of writes) await w();
    return out;
  }
}

function createSubmissionTestFixture() {
  const futureIso = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const pastIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

  const db = new MemoryFirestore({
    users: {
      stu1: {
        uid: 'stu1',
        name: 'Student One',
        email: 'stu1@example.edu',
        role: 'student',
        status: 'active',
        authorized: true,
        institution: 'UEMK',
        department: 'Computer Science',
        year: '3rd Year',
        section: 'Section A'
      },
      t1: {
        uid: 't1',
        name: 'Faculty One',
        email: 't1@example.edu',
        role: 'faculty',
        status: 'active',
        authorized: true,
        institution: 'UEMK',
        department: 'Computer Science'
      }
    },
    assignments: {
      asg_future: {
        id: 'asg_future',
        title: 'Future Assignment',
        teacherUid: 't1',
        institution: 'UEMK',
        department: 'Computer Science',
        year: '3rd Year',
        section: 'Section A',
        dueDate: futureIso,
        status: 'Active'
      },
      asg_past: {
        id: 'asg_past',
        title: 'Past Assignment',
        teacherUid: 't1',
        institution: 'UEMK',
        department: 'Computer Science',
        year: '3rd Year',
        section: 'Section A',
        dueDate: pastIso,
        status: 'Active'
      },
      asg_closed: {
        id: 'asg_closed',
        title: 'Closed Assignment',
        teacherUid: 't1',
        institution: 'UEMK',
        department: 'Computer Science',
        year: '3rd Year',
        section: 'Section A',
        dueDate: futureIso,
        status: 'Closed'
      },
      asg_crossing: {
        id: 'asg_crossing',
        title: 'Crossing Assignment',
        teacherUid: 't1',
        institution: 'UEMK',
        department: 'Computer Science',
        year: '3rd Year',
        section: 'Section A',
        dueDate: futureIso,
        status: 'Active'
      }
    },
    faculty_storage_integrations: {
      t1: {
        teacherUid: 't1',
        status: 'connected',
        rootFolderId: 'root_t1',
        googleAccountId: 'g_t1',
        connectionGeneration: 1
      }
    }
  });

  const driveFiles = new Map();
  let fileSeq = 1;
  const pdfBytes = Buffer.from('%PDF-1.5\nhello wave2\n%%EOF\n');

  const driveService = {
    isStudentAuthorizedForAssignment: (student, asg) => (
      student.institution === asg.institution &&
      student.department === asg.department &&
      student.year === asg.year &&
      student.section === asg.section
    ),
    getIntegration: async (uid) => {
      const snap = await db.collection('faculty_storage_integrations').doc(uid).get();
      return snap.exists ? snap.data() : null;
    },
    getOrCreateCourseworkFolder: async () => ({ id: 'root_t1', name: 'Sangam coursework' }),
    getValidAccessToken: async () => 'tok_t1',
    findFolderByName: async (_parent, name) => ({ id: `fld_${name.replace(/[^a-z0-9]/gi, '_').slice(0, 20)}`, name }),
    createSubfolder: async (_parent, name) => ({ id: `fld_${name.replace(/[^a-z0-9]/gi, '_').slice(0, 20)}`, name }),
    getFileMetadata: async (id) => driveFiles.get(id) || { id, name: 'folder', trashed: false },
    assertPrivateHierarchyUnexposed: async () => {},
    downloadFileStream: async (id) => {
      const f = driveFiles.get(id);
      const buf = f?.content || pdfBytes;
      return {
        stream: (async function* () { yield buf; })()
      };
    }
  };

  const providerAdapter = {
    createResumableSession: async () => ({ sessionUri: `https://example.invalid/resumable/${fileSeq++}` }),
    uploadResumableChunk: async ({ chunkBuffer, totalSize }) => {
      const id = `drv_sub_${fileSeq++}`;
      driveFiles.set(id, { id, name: 'sub.pdf', size: totalSize, content: chunkBuffer, trashed: false, mimeType: 'application/pdf' });
      return { status: 'complete', confirmedOffset: totalSize, file: { id, name: 'sub.pdf', mimeType: 'application/pdf', size: totalSize } };
    },
    getResumableSessionStatus: async () => ({ status: 'complete', confirmedOffset: pdfBytes.length }),
    cancelResumableSession: async () => ({ cancelled: true })
  };

  const uploadSvc = new DriveUploadSessionService({
    customDb: db,
    driveService,
    providerAdapter
  });

  // Normal GoogleDriveService double using real uploadStudentSubmission logic
  const gds = new GoogleDriveService();
  gds.getDb = () => db;
  gds.getIntegration = driveService.getIntegration;
  gds.getOrCreateCourseworkFolder = driveService.getOrCreateCourseworkFolder;
  gds.getValidAccessToken = driveService.getValidAccessToken;
  gds.findFolderByName = driveService.findFolderByName;
  gds.createSubfolder = driveService.createSubfolder;
  gds.assertPrivateHierarchyUnexposed = async () => {};
  gds.uploadFileToFolder = async (_folderId, fileName, buf) => {
    const id = `drv_norm_${fileSeq++}`;
    driveFiles.set(id, { id, name: fileName, size: buf.length, content: buf, trashed: false, mimeType: 'application/pdf' });
    return { id, name: fileName, mimeType: 'application/pdf', size: buf.length };
  };
  gds.getFileMetadata = driveService.getFileMetadata;

  return { db, driveService, uploadSvc, gds, pdfBytes, pastIso, futureIso, driveFiles };
}

test('W2-1..5: Deadline & closed-status enforcement across normal, chunked init, chunked finalize, and resubmissions', async () => {
  const { db, uploadSvc, gds, pdfBytes, pastIso } = createSubmissionTestFixture();

  // 1. Normal submission BEFORE deadline succeeds
  const normOk = await gds.uploadStudentSubmission({
    assignmentId: 'asg_future',
    studentUid: 'stu1',
    fileName: 'ok.pdf',
    fileBuffer: pdfBytes,
    mimeType: 'application/pdf'
  });
  assert.ok(normOk?.submission?.id || normOk?.id || normOk?.driveFileId);

  // 2. Normal submission AFTER deadline rejected with PAST_DUE
  await assert.rejects(
    () => gds.uploadStudentSubmission({
      assignmentId: 'asg_past',
      studentUid: 'stu1',
      fileName: 'late.pdf',
      fileBuffer: pdfBytes,
      mimeType: 'application/pdf'
    }),
    (e) => e.code === 'PAST_DUE'
  );

  // 3. Chunked submission init BEFORE deadline succeeds
  const initOk = await uploadSvc.initSession({
    callerUid: 'stu1',
    purpose: UPLOAD_PURPOSES.SUBMISSION,
    fileName: 'chunked_ok.pdf',
    mimeType: 'application/pdf',
    fileSize: pdfBytes.length,
    metadata: { assignmentId: 'asg_future' }
  });
  assert.equal(initOk.status, 'active');

  // 4. Chunked submission init AFTER deadline MUST be rejected (BE-003 / SEC-006!)
  await assert.rejects(
    () => uploadSvc.initSession({
      callerUid: 'stu1',
      purpose: UPLOAD_PURPOSES.SUBMISSION,
      fileName: 'chunked_late.pdf',
      mimeType: 'application/pdf',
      fileSize: pdfBytes.length,
      metadata: { assignmentId: 'asg_past' }
    }),
    (e) => (e.code === 'DEADLINE_PASSED' || e.code === 'PAST_DUE') && e.statusCode === 403
  );

  // 5. Closed assignment rejected on BOTH normal and chunked init
  await assert.rejects(
    () => gds.uploadStudentSubmission({
      assignmentId: 'asg_closed',
      studentUid: 'stu1',
      fileName: 'closed.pdf',
      fileBuffer: pdfBytes,
      mimeType: 'application/pdf'
    }),
    (e) => e.code === 'ASSIGNMENT_CLOSED'
  );
  await assert.rejects(
    () => uploadSvc.initSession({
      callerUid: 'stu1',
      purpose: UPLOAD_PURPOSES.SUBMISSION,
      fileName: 'closed_chunked.pdf',
      mimeType: 'application/pdf',
      fileSize: pdfBytes.length,
      metadata: { assignmentId: 'asg_closed' }
    }),
    (e) => e.code === 'ASSIGNMENT_CLOSED' && e.statusCode === 403
  );

  // 6. Chunked upload started BEFORE deadline, crossing deadline BEFORE finalization -> rejected!
  const crossSession = await uploadSvc.initSession({
    callerUid: 'stu1',
    purpose: UPLOAD_PURPOSES.SUBMISSION,
    fileName: 'cross.pdf',
    mimeType: 'application/pdf',
    fileSize: pdfBytes.length,
    metadata: { assignmentId: 'asg_crossing' }
  });
  await uploadSvc.uploadChunk({
    callerUid: 'stu1',
    sessionId: crossSession.sessionId,
    startOffset: 0,
    chunkBuffer: pdfBytes,
    contentType: 'application/octet-stream'
  });
  // Simulate deadline expiring before completeSession runs
  await db.collection('assignments').doc('asg_crossing').set({ dueDate: pastIso }, { merge: true });
  await assert.rejects(
    () => uploadSvc.completeSession({ callerUid: 'stu1', sessionId: crossSession.sessionId }),
    (e) => (e.code === 'DEADLINE_PASSED' || e.code === 'PAST_DUE') && e.statusCode === 403
  );
  // Confirm submission was NOT persisted and finalizing lock was released
  const crossSub = await db.collection('submissions').doc('asg_crossing_stu1').get();
  assert.equal(crossSub.exists, false);
  const crossSessSnap = await db.collection('drive_upload_sessions').doc(crossSession.sessionId).get();
  assert.notEqual(crossSessSnap.data()?.status, 'finalizing');

  // 7. Resubmission after deadline rejected (both normal and chunked)
  await db.collection('assignments').doc('asg_future').set({ dueDate: pastIso }, { merge: true });
  await assert.rejects(
    () => gds.uploadStudentSubmission({
      assignmentId: 'asg_future',
      studentUid: 'stu1',
      fileName: 'resub_late.pdf',
      fileBuffer: pdfBytes,
      mimeType: 'application/pdf'
    }),
    (e) => e.code === 'PAST_DUE'
  );
  await assert.rejects(
    () => uploadSvc.initSession({
      callerUid: 'stu1',
      purpose: UPLOAD_PURPOSES.SUBMISSION,
      fileName: 'resub_chunked_late.pdf',
      mimeType: 'application/pdf',
      fileSize: pdfBytes.length,
      metadata: { assignmentId: 'asg_future' }
    }),
    (e) => (e.code === 'DEADLINE_PASSED' || e.code === 'PAST_DUE') && e.statusCode === 403
  );
});

// ---------------------------------------------------------------------------
// Minimal DOM/GIS/Picker test harness for openOfficialGooglePicker (BUG-002)
// ---------------------------------------------------------------------------
function setupFakePickerEnv({
  authBehavior = 'success', // 'success' | 'error' | 'hang'
  pickerAction = 'picked',  // 'picked' | 'cancel'
  pickerDelayMs = 15,
  gapiLoadBehavior = 'success', // 'success' | 'error' | 'hang'
  onSetVisible = null
} = {}) {
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const events = [];
  let pickerDisposeCalls = 0;
  let lastPickerCb = null;

  const scripts = new Map();
  const fakeDoc = {
    querySelector: (sel) => {
      const m = /^script\[src="(.+)"\]$/.exec(sel);
      return m ? (scripts.get(m[1]) || null) : null;
    },
    createElement: (tag) => {
      const el = {
        tag,
        src: '',
        async: false,
        defer: false,
        onload: null,
        onerror: null,
        remove() { scripts.delete(this.src); }
      };
      return el;
    },
    head: {
      appendChild: (el) => {
        scripts.set(el.src, el);
        queueMicrotask(() => el.onload?.());
      }
    }
  };

  const fakeWindow = {
    gapi: {
      load: (_lib, opts) => {
        if (gapiLoadBehavior === 'error') queueMicrotask(() => opts.onerror?.());
        else if (gapiLoadBehavior === 'success') queueMicrotask(() => opts.callback?.());
        // 'hang': intentionally never calls callback
      }
    },
    google: {
      accounts: {
        oauth2: {
          initTokenClient: ({ callback, error_callback }) => ({
            requestAccessToken: () => {
              events.push('auth_requested');
              if (authBehavior === 'error') {
                queueMicrotask(() => error_callback?.({ message: 'Popup blocked by browser' }));
              } else if (authBehavior === 'success') {
                queueMicrotask(() => callback?.({ access_token: 'mem_tok_123' }));
              }
              // 'hang': never invokes callback
            }
          })
        }
      },
      picker: {
        ViewId: { DOCS: 'DOCS' },
        Feature: { MULTISELECT_ENABLED: 'MULTI' },
        Response: { ACTION: 'action', DOCUMENTS: 'docs' },
        Action: { PICKED: 'picked', CANCEL: 'cancel' },
        Document: { ID: 'id', NAME: 'name', MIME_TYPE: 'mimeType', SIZE_BYTES: 'sizeBytes' },
        DocsView: class {
          setIncludeFolders() { return this; }
          setSelectFolderEnabled() { return this; }
          setMimeTypes() { return this; }
        },
        PickerBuilder: class {
          setAppId() { return this; }
          setDeveloperKey() { return this; }
          setOAuthToken() { return this; }
          enableFeature() { return this; }
          addView() { return this; }
          setCallback(cb) { lastPickerCb = cb; return this; }
          build() {
            return {
              setVisible: (visible) => {
                if (visible) {
                  events.push('picker_visible');
                  onSetVisible?.();
                  if (pickerAction !== 'manual') {
                    setTimeout(() => {
                      if (pickerAction === 'picked') {
                        lastPickerCb?.({
                          action: 'picked',
                          docs: [{ id: 'pdf_1', name: 'Notes.pdf', mimeType: 'application/pdf', sizeBytes: 1234 }]
                        });
                      } else if (pickerAction === 'cancel') {
                        lastPickerCb?.({ action: 'cancel' });
                      }
                    }, pickerDelayMs);
                  }
                }
              },
              dispose: () => { pickerDisposeCalls += 1; }
            };
          }
        }
      }
    }
  };

  globalThis.window = fakeWindow;
  globalThis.document = fakeDoc;

  return {
    events,
    getDisposeCalls: () => pickerDisposeCalls,
    triggerManualPick: (id = 'pdf_slow') => lastPickerCb?.({
      action: 'picked',
      docs: [{ id, name: 'Slow.pdf', mimeType: 'application/pdf', sizeBytes: 42 }]
    }),
    restore: () => {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    }
  };
}

test('W2-6..8: Google Picker dismisses loading overlay before setVisible, handles pick/cancel/failure/timeout/dedup/retry', async () => {
  const validConfig = {
    mode: 'google_picker',
    configured: true,
    isMockDemo: false,
    clientId: 'client-123',
    appId: '123456',
    apiKey: 'key-123',
    expectedAccountEmail: 't1@example.edu'
  };

  // 6 & 7a: onPickerShown fires strictly BEFORE picker.setVisible(true) on PICKED
  let env = setupFakePickerEnv({ pickerAction: 'picked', pickerDelayMs: 60 });
  try {
    let overlayHidden = false;
    const res = await openOfficialGooglePicker(validConfig, {
      onPickerShown: () => {
        env.events.push('overlay_hidden');
        overlayHidden = true;
      },
      initTimeoutMs: 40,
      authTimeoutMs: 40
    });
    assert.equal(overlayHidden, true, 'onPickerShown must be called to dismiss loading modal before Picker is visible');
    assert.ok(env.events.indexOf('overlay_hidden') < env.events.indexOf('picker_visible'), 'overlay must hide before picker.setVisible(true)');
    assert.equal(res.cancelled, false);
    assert.equal(res.files[0].id, 'pdf_1');
    // Crucial: pickerDelayMs (60ms) > initTimeoutMs (40ms) proves active browsing does NOT time out!
  } finally {
    env.restore();
  }

  // 7b: Cancellation resolves cleanly
  env = setupFakePickerEnv({ pickerAction: 'cancel', pickerDelayMs: 10 });
  try {
    const res = await openOfficialGooglePicker(validConfig, { onPickerShown: () => {} });
    assert.equal(res.cancelled, true);
    assert.deepEqual(res.files, []);
  } finally {
    env.restore();
  }

  // 8a: Initialization timeout rejects cleanly without hanging
  env = setupFakePickerEnv({ gapiLoadBehavior: 'hang' });
  try {
    await assert.rejects(
      () => openOfficialGooglePicker(validConfig, { initTimeoutMs: 30 }),
      (e) => e.code === 'PICKER_INIT_TIMEOUT'
    );
  } finally {
    env.restore();
  }

  // 8b: Auth failure rejects cleanly AND subsequent retry works immediately without page reload
  env = setupFakePickerEnv({ authBehavior: 'error' });
  try {
    await assert.rejects(
      () => openOfficialGooglePicker(validConfig, {}),
      /Popup blocked/i
    );
  } finally {
    env.restore();
  }

  // Retry succeeds
  env = setupFakePickerEnv({ authBehavior: 'success', pickerAction: 'picked', pickerDelayMs: 10 });
  try {
    const retryRes = await openOfficialGooglePicker(validConfig, { onPickerShown: () => {} });
    assert.equal(retryRes.cancelled, false);
    assert.equal(retryRes.files[0].id, 'pdf_1');
  } finally {
    env.restore();
  }

  // 8c: Duplicate Picker instances prevented
  env = setupFakePickerEnv({ pickerAction: 'manual' });
  try {
    const p1 = openOfficialGooglePicker(validConfig, { onPickerShown: () => {} });
    await new Promise((r) => setTimeout(r, 15));
    await assert.rejects(
      () => openOfficialGooglePicker(validConfig, { onPickerShown: () => {} }),
      (e) => e.code === 'PICKER_ALREADY_OPEN'
    );
    env.triggerManualPick('pdf_after_dedup');
    const r1 = await p1;
    assert.equal(r1.files[0].id, 'pdf_after_dedup');
  } finally {
    env.restore();
  }
});

test('W2-9..14: Study Material handoff helper & OBS-002 copy verification', async () => {
  const handoffMod = await import('../src/utils/studyMaterialHandoff.js');
  const {
    getAuthorizedSectionsForSubject,
    buildStudyMaterialHandoffPayload,
    buildFullscreenStudyMaterialGroupFromHandoff,
    resolveInitialHandoffAction,
    buildHandoffToken
  } = handoffMod;

  const subject = { id: 'sub_cs302', name: 'Algorithms', code: 'CS302', department: 'Computer Science', year: '3rd Year' };
  const allocations = [
    { department: 'Computer Science', year: '3rd Year', section: 'Section A', authorized: true },
    { department: 'Computer Science', year: '3rd Year', section: 'Section B', authorized: true },
    { department: 'Computer Science', year: '3rd Year', section: 'Section C', authorized: false },
    { department: 'ECE', year: '2nd Year', section: 'Section A', authorized: true }
  ];

  // 11: Only authorized matching sections returned
  const secs = getAuthorizedSectionsForSubject(allocations, subject);
  assert.deepEqual(secs, ['Section A', 'Section B']);

  // 11b: Never silently picks a section when multiple authorized sections exist and none selected
  const missingSec = buildStudyMaterialHandoffPayload({
    file: { id: 'drv_draft_1', name: 'Notes.pdf', parent: 'fld_cs302', isPublished: false },
    subject,
    authorizedSections: secs,
    selectedSection: ''
  });
  assert.equal(missingSec.error != null, true);

  // 9: Direct private draft publication handoff preserves subject, section, and Drive file ID
  const pubHandoff = buildStudyMaterialHandoffPayload({
    file: { id: 'drv_draft_1', name: 'Notes.pdf', parent: 'fld_cs302', isPublished: false },
    subject,
    authorizedSections: secs,
    selectedSection: 'Section A'
  });
  assert.equal(pubHandoff.error, null);
  assert.equal(pubHandoff.payload.mode, 'publish');
  assert.equal(pubHandoff.payload.section, 'Section A');
  assert.equal(pubHandoff.payload.preselectedSubjectId, 'sub_cs302');
  assert.equal(pubHandoff.payload.preselectedDriveFile.id, 'drv_draft_1');

  const pubGroup = buildFullscreenStudyMaterialGroupFromHandoff(pubHandoff.payload, 'UEMK');
  assert.deepEqual(pubGroup.path, ['UEMK', 'Computer Science', '3rd Year', 'Section A']);
  assert.equal(pubGroup.isStudyMaterial, true);
  assert.equal(pubGroup.isYearWide, false);
  assert.equal(pubGroup.subjectId, 'sub_cs302');

  const composerAction = resolveInitialHandoffAction({
    handoff: pubHandoff.payload,
    catalog: {
      files: [{ id: 'drv_draft_1', name: 'Notes.pdf', parent: 'fld_cs302', type: 'application/pdf' }],
      materials: []
    }
  });
  assert.equal(composerAction.type, 'open_composer');
  assert.equal(composerAction.file.id, 'drv_draft_1');
  assert.equal(composerAction.folderId, 'fld_cs302');

  // 14: Duplicate publication prevention -> already published opens EditMaterialDialog instead
  const dupAction = resolveInitialHandoffAction({
    handoff: pubHandoff.payload,
    catalog: {
      files: [{ id: 'drv_draft_1', name: 'Notes.pdf', parent: 'fld_cs302', type: 'application/pdf' }],
      materials: [{ id: 'mat_existing', driveFileId: 'drv_draft_1', fileId: 'drv_draft_1', title: 'Existing Notes' }]
    }
  });
  assert.equal(dupAction.type, 'open_edit');
  assert.equal(dupAction.post.id, 'mat_existing');

  // 10: Manage Publication handoff resolves from real browseDriveTree shape (top-level materialId/section/subjectId)
  const manageHandoff = buildStudyMaterialHandoffPayload({
    file: {
      id: 'drv_pub_1',
      name: 'Week1.pdf',
      parent: 'fld_cs302',
      isPublished: true,
      materialId: 'mat_123',
      subjectId: 'sub_cs302',
      scope: 'section',
      section: 'Section B',
      isYearWide: false
    },
    subject,
    authorizedSections: secs
  });
  assert.equal(manageHandoff.error, null);
  assert.equal(manageHandoff.payload.mode, 'manage');
  assert.equal(manageHandoff.payload.targetMaterialId, 'mat_123');
  assert.equal(manageHandoff.payload.section, 'Section B');

  const manageAction = resolveInitialHandoffAction({
    handoff: manageHandoff.payload,
    catalog: {
      files: [{ id: 'drv_pub_1', name: 'Week1.pdf', parent: 'fld_cs302' }],
      materials: [{ id: 'mat_123', driveFileId: 'drv_pub_1', fileId: 'drv_pub_1', title: 'Week 1 Lecture' }]
    }
  });
  assert.equal(manageAction.type, 'open_edit');
  assert.equal(manageAction.post.id, 'mat_123');

  // 13: Stable consumption token prevents remount / re-open loops
  assert.equal(
    buildHandoffToken(manageHandoff.payload),
    buildHandoffToken({ ...manageHandoff.payload })
  );

  // OBS-002: Internal "Phase D" development text removed from FacultyDriveView.jsx
  const fdvSource = fs.readFileSync(path.resolve('src/pages/Teacher/FacultyDriveView.jsx'), 'utf8');
  assert.equal(/Phase D/i.test(fdvSource), false, 'Internal "Phase D" wording must be removed from FacultyDriveView.jsx');
});

test('W2-15..16: Existing unpublish workflow preserves original Drive file', async () => {
  const driveTrashed = [];
  const db = new MemoryFirestore({
    users: {
      t1: { uid: 't1', name: 'Prof T1', email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' }
    },
    authorized_staff: {
      't1@uem.edu': { email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' }
    },
    study_materials: {
      mat_keep: {
        id: 'mat_keep',
        title: 'Keep Drive File',
        teacherUid: 't1',
        institution: 'UEMK',
        department: 'Computer Science',
        year: '3rd Year',
        section: 'Section A',
        scope: 'section',
        driveFileId: 'drv_keep_1',
        isPublished: true,
        status: 'active'
      }
    }
  });

  const svc = new StudyMaterialService({
    db,
    driveService: {
      trashDriveEntry: async (id) => { driveTrashed.push(id); },
      deleteFile: async (id) => { driveTrashed.push(id); }
    }
  });
  svc.getDb = () => db;
  await svc.deleteStudyMaterial({ callerUid: 't1', materialId: 'mat_keep' });
  const matAfter = await db.collection('study_materials').doc('mat_keep').get();
  assert.equal(matAfter.exists, false);
  assert.deepEqual(driveTrashed, [], 'Unpublishing/removing material must NEVER delete or trash the original Drive file');
});
