import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { withOfflineEnv } from './helpers/offlineEnv.mjs';
import { MockGoogleDriveAdapter } from '../scripts/demo_drive_adapter.mjs';
import {
  verifyExportSnapshot,
  atomicSwapExportDirectory,
  exportEmulatorStateCleanly
} from '../scripts/dev_frontend.mjs';
import { DEFAULT_UPLOAD_CHUNK_BYTES } from '../server/config/uploadLimits.js';
import { googleDriveService } from '../server/services/googleDriveService.js';
import { studyMaterialService } from '../server/services/studyMaterialService.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeSnapshot(dir, tag) {
  fs.mkdirSync(path.join(dir, 'firestore_export'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'auth_export'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'firebase-export-metadata.json'),
    JSON.stringify({
      version: '13.0.0',
      tag,
      firestore: { path: 'firestore_export', metadata_file: 'firestore_export/firestore_export.overall_export_metadata' },
      auth: { path: 'auth_export' }
    })
  );
  fs.writeFileSync(path.join(dir, 'firestore_export', 'firestore_export.overall_export_metadata'), `meta-${tag}`);
  fs.writeFileSync(path.join(dir, 'auth_export', 'accounts.json'), JSON.stringify({ tag, users: [] }));
}

function makeImageHeavyPdf(targetBytes) {
  const header =
    '%PDF-1.7\n' +
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
    '2 0 obj << /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >> endobj\n' +
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >> endobj\n';
  const imgPayloadSize = Math.max(1024, Math.floor(targetBytes * 0.85));
  const imgHeader = `4 0 obj << /Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${imgPayloadSize} >> stream\n`;
  const imgData = crypto.randomBytes(imgPayloadSize);
  const mid =
    '\nendstream endobj\n' +
    '5 0 obj << /Length 44 >> stream\nq 400 0 0 400 100 200 cm /Im1 Do Q\nendstream endobj\n' +
    '6 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R >> endobj\n' +
    '7 0 obj << /Length 48 >> stream\nBT /F1 12 Tf 72 720 Td (Image Heavy Page 2) Tj ET\nendstream endobj\n';
  const trailer = '\n%%EOF\n';
  return Buffer.concat([
    Buffer.from(header, 'utf8'),
    Buffer.from(imgHeader, 'utf8'),
    imgData,
    Buffer.from(mid, 'utf8'),
    Buffer.from(trailer, 'utf8')
  ]);
}

function createAuthMockDb({
  users = {},
  staff = {},
  allocations = {},
  submissions = {}
} = {}) {
  const store = {
    users: structuredClone(users),
    authorized_staff: structuredClone(staff),
    authorized_roles: {},
    teacher_allocations: structuredClone(allocations),
    submissions: structuredClone(submissions)
  };
  const makeDoc = (col, id) => ({
    id,
    async get() {
      const val = store[col]?.[id];
      return { exists: val !== undefined, id, data: () => (val ? structuredClone(val) : undefined), ref: this };
    }
  });
  return {
    collection(col) {
      const makeQuery = (filters = []) => ({
        where(f, op, v) { return makeQuery([...filters, { f, op, v }]); },
        async get() {
          const docs = [];
          for (const [id, raw] of Object.entries(store[col] || {})) {
            const match = filters.every(({ f, op, v }) => {
              if (op === '==') return raw[f] === v;
              if (op === 'in') return Array.isArray(v) && v.includes(raw[f]);
              return false;
            });
            if (match) docs.push({ id, exists: true, data: () => structuredClone(raw), ref: makeDoc(col, id) });
          }
          return { docs, empty: docs.length === 0, size: docs.length, forEach: (cb) => docs.forEach(cb) };
        }
      });
      return {
        doc: (id) => makeDoc(col, id),
        where: (f, op, v) => makeQuery([{ f, op, v }]),
        get: () => makeQuery([]).get()
      };
    }
  };
}

test('10.8A-1 Demo persistence: consecutive cycles, failed swap preservation, mutex & live copy check', async () => {
  const root = makeTempDir('sangam-108a-persist-');
  try {
    const target = path.join(root, 'firebase-export');
    makeSnapshot(target, 'cycle-1');
    for (let i = 2; i <= 4; i++) {
      const staged = path.join(root, `firebase-export-stage-${i}`);
      makeSnapshot(staged, `cycle-${i}`);
      atomicSwapExportDirectory(staged, target);
      assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'firebase-export-metadata.json'), 'utf8')).tag, `cycle-${i}`);
    }
    // Corrupt staged snapshot must preserve cycle-4
    const bad = path.join(root, 'firebase-export-corrupt');
    fs.mkdirSync(bad, { recursive: true });
    fs.writeFileSync(path.join(bad, 'firebase-export-metadata.json'), '{"firestore":');
    assert.throws(() => atomicSwapExportDirectory(bad, target));
    assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'firebase-export-metadata.json'), 'utf8')).tag, 'cycle-4');

    // Concurrent export coalescing
    let exportCalls = 0;
    const goodStage = path.join(root, 'firebase-export-final');
    makeSnapshot(goodStage, 'cycle-5');
    const results = await Promise.all([1, 2, 3, 4].map(() => exportEmulatorStateCleanly({
      exportDir: target,
      allowedStagingRoot: root,
      quiet: true,
      fetchImpl: async () => {
        exportCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return { ok: false, status: 500, text: async () => `rename '${goodStage}' -> '${target}' EPERM` };
      }
    })));
    assert.equal(exportCalls, 1);
    assert.deepEqual(results, [true, true, true, true]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'firebase-export-metadata.json'), 'utf8')).tag, 'cycle-5');

    // Disposable check against current repo .emulator-data copy (read-only on real repo)
    const repoExport = path.resolve('C:/Users/user/Downloads/Sangam-main/Sangam-main/.emulator-data/firebase-export');
    if (fs.existsSync(repoExport)) {
      const check = verifyExportSnapshot(repoExport);
      assert.equal(check.valid, true, `Repo demo snapshot must be valid: ${check.reason}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('10.8A-2 Safe expired .part cleanup helper (disposable fixtures ONLY)', () => {
  const root = makeTempDir('sangam-108a-part-');
  try {
    const adapter = new MockGoogleDriveAdapter({ rootDir: root, env: { NODE_ENV: 'test' } });
    adapter.connect('fac-1', { accountEmail: 'f1@example.edu' });
    const committed = adapter.uploadFile('fac-1', {
      fileName: 'KeepMe.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('%PDF-1.7\nkeep\n%%EOF\n')
    });
    // Create active resumable session (must NEVER be removed even if backdated)
    const active = adapter.createResumableSession('fac-1', {
      fileName: 'Active.pdf',
      mimeType: 'application/pdf',
      fileSize: 1024
    });
    const activePart = fs.readdirSync(path.join(root, 'files')).find((n) => n.endsWith('.part'));
    const activePartPath = path.join(root, 'files', activePart);
    const oldMs = Date.now() - 48 * 60 * 60 * 1000;
    fs.utimesSync(activePartPath, oldMs / 1000, oldMs / 1000);

    // Create fresh orphan .part (newer than 24h -> must NOT be removed)
    const freshOrphan = path.join(root, 'files', 'mock_sess_000000000000000000000001.part');
    fs.writeFileSync(freshOrphan, Buffer.alloc(128, 0x41));

    // Create expired orphan .part (older than 24h, not in active sessions -> MUST be removed)
    const expiredOrphan = path.join(root, 'files', 'mock_sess_000000000000000000000002.part');
    fs.writeFileSync(expiredOrphan, Buffer.alloc(256, 0x42));
    fs.utimesSync(expiredOrphan, oldMs / 1000, oldMs / 1000);

    const dry = adapter.cleanupExpiredPartFiles({ dryRun: true });
    assert.deepEqual(dry.candidates.map((c) => c.name), ['mock_sess_000000000000000000000002.part']);
    assert.equal(fs.existsSync(expiredOrphan), true);

    const real = adapter.cleanupExpiredPartFiles({ dryRun: false });
    assert.deepEqual(real.removed, ['mock_sess_000000000000000000000002.part']);
    assert.equal(fs.existsSync(expiredOrphan), false);
    assert.equal(fs.existsSync(freshOrphan), true);
    assert.equal(fs.existsSync(activePartPath), true);
    assert.equal(adapter.downloadFile('fac-1', committed.id).buffer.length > 0, true);
    assert.ok(active.sessionUri);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('10.8A-3 Role authorization matrix with CONNECTED simulated Drive accounts (no 424 masking)', async () => {
  const origDb = googleDriveService.getDb;
  const origTok = googleDriveService.getValidAccessToken;
  const origDl = googleDriveService.downloadFileStream;
  const origGetFile = googleDriveService.getFileMetadata;
  const origSmDb = studyMaterialService.getDb;
  const origSmDrive = studyMaterialService.getDriveService;

  const db = createAuthMockDb({
    users: {
      'fac-1': { uid: 'fac-1', email: 'fac1@inst.edu', role: 'faculty', institution: 'INST_A', status: 'active' },
      'fac-2': { uid: 'fac-2', email: 'fac2@inst.edu', role: 'faculty', institution: 'INST_A', status: 'active' },
      'dir-a': { uid: 'dir-a', email: 'dira@inst.edu', role: 'director', institution: 'INST_A', status: 'active' },
      'dir-b': { uid: 'dirb@other.edu', role: 'director', email: 'dirb@other.edu', institution: 'INST_B', status: 'active' },
      'stu-1': { uid: 'stu-1', email: 's1@inst.edu', role: 'student', institution: 'INST_A', department: 'CS', year: '2nd Year', section: 'B', status: 'active' },
      'stu-2': { uid: 'stu-2', email: 's2@inst.edu', role: 'student', institution: 'INST_A', department: 'CS', year: '2nd Year', section: 'B', status: 'active' }
    },
    staff: {
      'fac1@inst.edu': { email: 'fac1@inst.edu', role: 'faculty', active: true, institution: 'INST_A' },
      'fac2@inst.edu': { email: 'fac2@inst.edu', role: 'faculty', active: true, institution: 'INST_A' },
      'dira@inst.edu': { email: 'dira@inst.edu', role: 'director', active: true, institution: 'INST_A' },
      'dirb@other.edu': { email: 'dirb@other.edu', role: 'director', active: true, institution: 'INST_B' }
    },
    allocations: {
      'alloc-1': { teacherUid: 'fac-1', teacherEmail: 'fac1@inst.edu', department: 'CS', year: '2nd Year', section: 'B', subjectId: 'cs201', institution: 'INST_A', active: true }
    },
    submissions: {
      'asg-1_stu-1': {
        assignmentId: 'asg-1',
        studentUid: 'stu-1',
        teacherUid: 'fac-1',
        department: 'CS',
        year: '2nd Year',
        section: 'B',
        institution: 'INST_A',
        driveFileId: 'drv-sub-1',
        driveFileName: 'Answer.pdf',
        mimeType: 'application/pdf'
      }
    }
  });

  try {
    googleDriveService.getDb = () => db;
    studyMaterialService.getDb = () => db;
    // ALL teachers/directors have connected Drive — proves 403 is pure role/ownership/institution denial!
    googleDriveService.getValidAccessToken = async () => 'mock-connected-token';
    googleDriveService.getFileMetadata = async () => ({ id: 'drv-sub-1', name: 'Answer.pdf', mimeType: 'application/pdf', size: 10 });
    googleDriveService.downloadFileStream = async () => ({
      stream: Buffer.from('%PDF-1.7\n'),
      statusCode: 200,
      contentType: 'application/pdf',
      contentLength: 9,
      acceptRanges: 'bytes'
    });

    const checkSub = async (uid) => {
      try {
        await googleDriveService.getSubmissionFile('asg-1_stu-1', uid, null, { stream: true });
        return 200;
      } catch (e) {
        return e.statusCode || e.status || 500;
      }
    };

    assert.equal(await checkSub(''), 401, 'Unauthenticated must fail closed 401');
    assert.equal(await checkSub('stu-1'), 200, 'Owner student must be allowed');
    assert.equal(await checkSub('fac-1'), 200, 'Assigned faculty must be allowed');
    // Updated in Batch 10.8B.1 (owner-approved Option B): same-institution Director
    // retains oversight metadata (200) but individual student answer PDFs are denied (403).
    assert.equal(await checkSub('dir-a'), 403, 'Same-institution Director must be denied individual student answer content under Option B');
    assert.equal(await checkSub('stu-2'), 403, 'Different student must be denied 403');
    assert.equal(await checkSub('fac-2'), 403, 'Unassigned faculty (connected Drive) must be denied 403');
    assert.equal(await checkSub('dir-b'), 403, 'Cross-institution Director (connected Drive) must be denied 403');

    // Private Drive file check WITH CONNECTED Drive for fac-2 & dir-a (no 424 masking!)
    studyMaterialService.getDriveService = () => ({
      getIntegration: async (uid) => ({ status: 'connected', facultyUid: uid }),
      getOrCreateCourseworkFolder: async (uid) => ({ id: `root_${uid}` }),
      getValidAccessToken: async () => 'mock-connected-token',
      isEntryInFolderSubtree: async (fileId, rootId) => fileId === 'fac1_private_pdf' && rootId === 'root_fac-1',
      getFileMetadata: async (fileId) => ({ id: fileId, name: 'PrivateDraft.pdf', mimeType: 'application/pdf', size: 100 }),
      downloadFileStream: async () => ({ stream: Buffer.from('%PDF-1.7\n'), statusCode: 200, contentType: 'application/pdf', contentLength: 9 })
    });
    const origAssertNotSub = studyMaterialService.assertNotPrivateSubmissionFile;
    studyMaterialService.assertNotPrivateSubmissionFile = async () => {};
    try {
      const checkPrivateDrive = async (callerUid) => {
        try {
          await studyMaterialService.getDriveFile({ callerUid, fileId: 'fac1_private_pdf', stream: true });
          return 200;
        } catch (e) {
          return { status: e.statusCode || 500, code: e.code };
        }
      };
      assert.equal(await checkPrivateDrive('fac-1'), 200);
      assert.deepEqual(await checkPrivateDrive('fac-2'), { status: 403, code: 'UNAUTHORIZED_FILE_ACCESS' });
      assert.deepEqual(await checkPrivateDrive('dir-a'), { status: 403, code: 'UNAUTHORIZED_FILE_ACCESS' });
      assert.deepEqual(await checkPrivateDrive('stu-1'), { status: 403, code: 'FORBIDDEN_ROLE' });
    } finally {
      studyMaterialService.assertNotPrivateSubmissionFile = origAssertNotSub;
    }
  } finally {
    googleDriveService.getDb = origDb;
    googleDriveService.getValidAccessToken = origTok;
    googleDriveService.downloadFileStream = origDl;
    googleDriveService.getFileMetadata = origGetFile;
    studyMaterialService.getDb = origSmDb;
    studyMaterialService.getDriveService = origSmDrive;
  }
});

test('10.8A-4 Realistic image-heavy multi-page PDF chunked round-trip & ARCH-04 env contamination guard', async () => {
  const root = makeTempDir('sangam-108a-imgpdf-');
  try {
    const adapter = new MockGoogleDriveAdapter({ rootDir: root, env: { NODE_ENV: 'test' } });
    adapter.connect('fac-1', { accountEmail: 'f@example.edu' });
    const folder = adapter.createFolder('fac-1', 'CS201');
    const imgPdf = makeImageHeavyPdf(12 * 1024 * 1024);
    const digest = sha256(imgPdf);

    const { sessionUri } = adapter.createResumableSession('fac-1', {
      folderId: folder.id,
      fileName: 'Scanned_Lecture_Notes_ImageHeavy.pdf',
      mimeType: 'application/pdf',
      fileSize: imgPdf.length
    });
    let off = 0;
    let last = null;
    while (off < imgPdf.length) {
      const end = Math.min(off + DEFAULT_UPLOAD_CHUNK_BYTES, imgPdf.length);
      last = adapter.uploadResumableChunk({
        sessionUri,
        chunkBuffer: imgPdf.subarray(off, end),
        startOffset: off,
        totalSize: imgPdf.length
      });
      off = end;
    }
    assert.equal(last.status, 'complete');
    const dl = adapter.openDownloadStream(last.file.id);
    assert.equal(sha256(dl.buffer), digest);
    assert.equal(dl.buffer.length, imgPdf.length);

    // Verify withOfflineEnv strips synthetic production-like pollution and restores cleanly
    process.env.SYNTH_KEEP_108A = 'keep';
    await withOfflineEnv({ GOOGLE_APPLICATION_CREDENTIALS: undefined }, async () => {
      assert.equal(process.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
      assert.equal(process.env.SANGAM_TEST_EMULATOR_MODE, 'true');
    });
    assert.equal(process.env.SYNTH_KEEP_108A, 'keep');
    delete process.env.SYNTH_KEEP_108A;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
