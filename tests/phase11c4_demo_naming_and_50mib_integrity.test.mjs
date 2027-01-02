import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MockGoogleDriveAdapter,
  validateMockDisplayName,
  sanitizeMockFileName
} from '../scripts/demo_drive_adapter.mjs';
import {
  MAX_UPLOAD_SIZE_BYTES,
  DEFAULT_UPLOAD_CHUNK_BYTES,
  LEGACY_MULTIPART_SAFE_THRESHOLD_BYTES
} from '../server/config/uploadLimits.js';

const EXACT_50_MIB = 52_428_800;

function buildSyntheticExactPdf(totalBytes) {
  const header = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [] /Count 0 >> endobj\n% ', 'utf8');
  const footer = Buffer.from('\n%%EOF\n', 'utf8');
  assert.ok(totalBytes > header.length + footer.length, 'PDF size too small');
  const buf = Buffer.allocUnsafe(totalBytes);
  header.copy(buf, 0);
  // Deterministic non-zero pattern (fast LCG-ish fill in 64 KiB repeating shifted blocks)
  const blockSize = 65536;
  const bodyLen = totalBytes - header.length - footer.length;
  let offset = header.length;
  let blockIdx = 0;
  const baseBlock = Buffer.allocUnsafe(blockSize);
  for (let i = 0; i < blockSize; i++) {
    baseBlock[i] = 33 + ((i * 31 + 17) % 90); // printable ASCII bytes
  }
  while (offset < header.length + bodyLen) {
    const remaining = header.length + bodyLen - offset;
    const n = Math.min(blockSize, remaining);
    baseBlock.copy(buf, offset, 0, n);
    // Stamp block index so block reordering/truncation alters SHA-256
    buf[offset] = 65 + (blockIdx % 26);
    buf[offset + Math.min(1, n - 1)] = 48 + ((blockIdx >> 4) % 10);
    offset += n;
    blockIdx++;
  }
  footer.copy(buf, totalBytes - footer.length);
  return buf;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function uploadViaResumableChunks(adapter, teacherUid, { folderId, fileName, buffer }) {
  const mimeType = 'application/pdf';
  const totalSize = buffer.length;
  const { sessionUri } = adapter.createResumableSession(teacherUid, {
    folderId,
    fileName,
    mimeType,
    fileSize: totalSize
  });

  let startOffset = 0;
  let lastRes = null;
  let chunksSent = 0;
  while (startOffset < totalSize) {
    const end = Math.min(startOffset + DEFAULT_UPLOAD_CHUNK_BYTES, totalSize);
    const chunkBuffer = buffer.subarray(startOffset, end);
    lastRes = adapter.uploadResumableChunk({
      sessionUri,
      chunkBuffer,
      startOffset,
      totalSize
    });
    chunksSent++;
    startOffset = end;
    if (startOffset < totalSize) {
      assert.equal(lastRes.status, 'incomplete');
      assert.equal(lastRes.confirmedOffset, startOffset);
    }
  }
  assert.equal(lastRes.status, 'complete');
  assert.equal(lastRes.confirmedOffset, totalSize);
  assert.ok(lastRes.file?.id);
  return { file: lastRes.file, chunksSent };
}

test('P11C3-001: validateMockDisplayName preserves readable names and blocks unsafe inputs', () => {
  const allowed = [
    '[CS201] Data Structures & Algorithms',
    '[CS202] Database Management Systems',
    'Module 1 (1).pdf',
    'Lecture Notes (हिंदी & Lab).pdf',
    '日本語_Notes-2026 [Final].pdf',
    'Assignment: Graph BFS & DFS'
  ];
  for (const name of allowed) {
    assert.equal(validateMockDisplayName(name), name);
  }

  const rejected = [
    '',
    '   ',
    '.',
    '..',
    '../secret.pdf',
    '..\\secret.pdf',
    '%2e%2e/secret.pdf',
    'a/b.pdf',
    'a\\b.pdf',
    'C:\\Windows\\win.ini',
    'bad\0.pdf',
    'bad\nname.pdf',
    '%00bad.pdf'
  ];
  for (const bad of rejected) {
    assert.throws(() => validateMockDisplayName(bad), /MOCK DRIVE SECURITY ERROR/);
  }

  // Backward-compatible sanitizeMockFileName remains intact
  assert.equal(sanitizeMockFileName('Module 1 (1).pdf'), 'Module 1 _1_.pdf');
  assert.throws(() => sanitizeMockFileName('../escape.pdf'), /MOCK DRIVE SECURITY ERROR/);
});

test('P11C3-001: MockGoogleDriveAdapter preserves display names in metadata with opaque disk blobs', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-11c4-naming-'));
  try {
    const adapter = new MockGoogleDriveAdapter({
      rootDir: sandbox,
      env: { NODE_ENV: 'test', TEST_MODE: 'true' }
    });
    adapter.connect('t_name', { accountEmail: 't@example.edu' });

    const root = adapter.createFolder('t_name', 'Sangam coursework', {
      appProperties: { sangamRole: 'master' }
    });
    const subj = adapter.createFolder('t_name', '[CS201] Data Structures & Algorithms', {
      parentFolderId: root.id
    });
    assert.equal(subj.name, '[CS201] Data Structures & Algorithms');

    const found = adapter.findFolderByName(root.id, '[CS201] Data Structures & Algorithms', 't_name');
    assert.ok(found);
    assert.equal(found.id, subj.id);

    const pdf = Buffer.from('%PDF-1.4\n% naming test\n%%EOF\n', 'utf8');
    const uploaded = adapter.uploadFile('t_name', {
      fileName: 'Lecture Notes (हिंदी & Lab).pdf',
      mimeType: 'application/pdf',
      buffer: pdf,
      folderId: subj.id
    });
    assert.equal(uploaded.name, 'Lecture Notes (हिंदी & Lab).pdf');
    assert.match(uploaded.storedFile, /^mock_file_[a-f0-9]+\.bin$/);

    const renamed = adapter.renameEntry(uploaded.id, 'Module 1 (1) [Revised & Final].pdf');
    assert.equal(renamed.name, 'Module 1 (1) [Revised & Final].pdf');
    assert.equal(renamed.storedFile, uploaded.storedFile);

    const dl = adapter.downloadByFileId(uploaded.id);
    assert.equal(dl.metadata.name, 'Module 1 (1) [Revised & Final].pdf');
    assert.deepEqual(dl.buffer, pdf);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('Exact 50 MiB (52,428,800 bytes) SHA-256 round-trip across all 8 workflows + 50 MiB+1 rejection', () => {
  assert.equal(MAX_UPLOAD_SIZE_BYTES, EXACT_50_MIB);
  assert.equal(LEGACY_MULTIPART_SAFE_THRESHOLD_BYTES, 3_670_016);
  assert.equal(DEFAULT_UPLOAD_CHUNK_BYTES, 3_145_728);

  const pdf50 = buildSyntheticExactPdf(EXACT_50_MIB);
  assert.equal(pdf50.length, EXACT_50_MIB);
  const expectedHash = sha256Hex(pdf50);

  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-11c4-50mib-'));
  try {
    const adapter = new MockGoogleDriveAdapter({
      rootDir: sandbox,
      env: { NODE_ENV: 'test', TEST_MODE: 'true' }
    });
    adapter.connect('t_50mib', { accountEmail: 't50@example.edu' });

    const root = adapter.createFolder('t_50mib', 'Sangam coursework', {
      appProperties: { sangamRole: 'master' }
    });
    const cs201 = adapter.createFolder('t_50mib', '[CS201] Data Structures & Algorithms', {
      parentFolderId: root.id
    });
    const custom = adapter.createFolder('t_50mib', 'Test Resources (50 MiB)', {
      parentFolderId: root.id
    });
    const localNested = adapter.createFolder('t_50mib', 'Local Folder Upload', {
      parentFolderId: custom.id
    });
    const subRoot = adapter.createFolder('t_50mib', '_Sangam Submissions', {
      parentFolderId: root.id,
      appProperties: { sangamRole: 'private_submission', scopeLevel: 'root' }
    });

    // Reject 50 MiB + 1 byte
    assert.throws(
      () =>
        adapter.createResumableSession('t_50mib', {
          folderId: root.id,
          fileName: 'TooBig_50MiB_Plus1.pdf',
          mimeType: 'application/pdf',
          fileSize: EXACT_50_MIB + 1
        }),
      /invalid/i
    );

    const workflows = [
      { key: '1_faculty_drive_root', folderId: root.id, fileName: 'Root_50MiB.pdf' },
      { key: '2_faculty_drive_subject', folderId: cs201.id, fileName: 'Subject_50MiB.pdf' },
      { key: '3_faculty_drive_custom', folderId: custom.id, fileName: 'Custom_50MiB.pdf' },
      { key: '4_study_material_upload', folderId: cs201.id, fileName: 'StudyMaterial_50MiB.pdf' },
      { key: '5_teacher_assignment_pdf', folderId: root.id, fileName: 'Assignment_50MiB.pdf' },
      { key: '6_student_submission', folderId: subRoot.id, fileName: 'Submission_v1_50MiB.pdf' },
      { key: '7_student_resubmission', folderId: subRoot.id, fileName: 'Submission_v2_50MiB.pdf' },
      { key: '8_local_folder_upload_nested', folderId: localNested.id, fileName: 'Nested_50MiB.pdf' }
    ];

    const seenIds = new Set();
    for (const wf of workflows) {
      const { file, chunksSent } = uploadViaResumableChunks(adapter, 't_50mib', {
        folderId: wf.folderId,
        fileName: wf.fileName,
        buffer: pdf50
      });
      assert.equal(chunksSent, 17, `${wf.key} should use 17 chunks (16 x 3 MiB + 1 x 2 MiB)`);
      assert.equal(file.size, EXACT_50_MIB, `${wf.key} persisted size`);
      assert.equal(file.name, wf.fileName, `${wf.key} display name`);
      assert.equal(seenIds.has(file.id), false, `${wf.key} duplicate ID`);
      seenIds.add(file.id);

      const dl = adapter.downloadByFileId(file.id);
      assert.equal(dl.metadata.size, EXACT_50_MIB);
      assert.equal(dl.buffer.length, EXACT_50_MIB);
      assert.equal(sha256Hex(dl.buffer), expectedHash, `${wf.key} SHA-256 mismatch`);

      const rangeRes = adapter.openDownloadStream(file.id, { rangeHeader: 'bytes=0-7' });
      assert.equal(rangeRes.statusCode, 206);
      assert.equal(rangeRes.contentRange, `bytes 0-7/${EXACT_50_MIB}`);
      assert.equal(rangeRes.buffer.toString('utf8'), '%PDF-1.4');
    }

    // Verify zero leftover .part files and zero duplicate entries
    const diskFiles = fs.readdirSync(path.join(sandbox, 'files'));
    const partFiles = diskFiles.filter((f) => f.endsWith('.part'));
    assert.equal(partFiles.length, 0, 'No orphaned .part files allowed');
    assert.equal(adapter.listAllFiles('t_50mib').length, workflows.length);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
