import './helpers/offlineEnv.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  MAX_UPLOAD_SIZE_BYTES,
  DEFAULT_UPLOAD_CHUNK_BYTES,
  LEGACY_MULTIPART_SAFE_THRESHOLD_BYTES
} from '../server/config/uploadLimits.js';
import {
  verifyExportSnapshot,
  atomicSwapExportDirectory,
  exportEmulatorStateCleanly
} from '../scripts/dev_frontend.mjs';
import { MockGoogleDriveAdapter } from '../scripts/demo_drive_adapter.mjs';
import { classifyUploadError, sanitizeUserMessage } from '../src/services/uploadErrorMapper.js';
import { parseClientRangeHeader } from '../server/utils/streamResponse.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeExactPdf(exactBytes, { marker = 'SANGAM', extraPages = 1 } = {}) {
  const kids = [];
  for (let i = 1; i <= extraPages; i++) {
    kids.push(`${2 + i * 2} 0 R`);
  }
  const header = `%PDF-1.7\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [${kids.join(' ')}] /Count ${extraPages} >> endobj\n`;
  let body = header;
  for (let i = 1; i <= extraPages; i++) {
    const pId = 2 + i * 2;
    const cId = pId + 1;
    const stream = `BT /F1 12 Tf 72 720 Td (${marker} page ${i}) Tj ET`;
    body += `${pId} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${cId} 0 R >> endobj\n`;
    body += `${cId} 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj\n`;
  }
  const trailer = `\n%%EOF\n`;
  const headBuf = Buffer.from(body, 'utf8');
  const tailBuf = Buffer.from(trailer, 'utf8');
  const padLen = exactBytes - headBuf.length - tailBuf.length;
  assert.ok(padLen >= 0, `Target size ${exactBytes} too small for minimal PDF`);
  const padBuf = Buffer.alloc(padLen, 0x20);
  if (padLen > 1) padBuf[0] = 0x25;
  return Buffer.concat([headBuf, padBuf, tailBuf]);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeValidSnapshot(dir, tag) {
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

test('10.7B.4-1 Demo persistence: verify, atomic swap, mutex, and atomic mock metadata', async () => {
  const root = makeTempDir('sangam-b4-persist-');
  try {
    const oldDir = path.join(root, 'firebase-export');
    const stagedBad = path.join(root, 'firebase-export-bad');
    const stagedGood = path.join(root, 'firebase-export-good');
    makeValidSnapshot(oldDir, 'v1');
    fs.mkdirSync(stagedBad, { recursive: true });
    fs.writeFileSync(path.join(stagedBad, 'firebase-export-metadata.json'), '{broken');
    makeValidSnapshot(stagedGood, 'v2');

    assert.equal(verifyExportSnapshot(oldDir).valid, true);
    assert.equal(verifyExportSnapshot(stagedBad).valid, false);
    assert.equal(verifyExportSnapshot(path.join(root, 'missing')).valid, false);

    // Invalid staged snapshot must NOT clobber existing valid snapshot
    assert.throws(() => atomicSwapExportDirectory(stagedBad, oldDir), /incomplete snapshot/i);
    assert.equal(JSON.parse(fs.readFileSync(path.join(oldDir, 'firebase-export-metadata.json'), 'utf8')).tag, 'v1');

    // Valid staged snapshot atomically replaces v1 -> v2 with no leftover .next/.prev dirs
    atomicSwapExportDirectory(stagedGood, oldDir);
    assert.equal(JSON.parse(fs.readFileSync(path.join(oldDir, 'firebase-export-metadata.json'), 'utf8')).tag, 'v2');
    assert.equal(fs.readdirSync(root).filter(n => n.includes('.next-') || n.includes('.prev-')).length, 0);

    // Concurrent export calls coalesce into a single HTTP request (mutex)
    let calls = 0;
    const fakeFetch = async () => {
      calls++;
      await new Promise(r => setTimeout(r, 40));
      return {
        ok: false,
        status: 500,
        text: async () => `rename '${stagedGood}' -> '${oldDir}' EPERM`
      };
    };
    const [r1, r2, r3] = await Promise.all([
      exportEmulatorStateCleanly({ exportDir: oldDir, fetchImpl: fakeFetch, quiet: true, allowedStagingRoot: root }),
      exportEmulatorStateCleanly({ exportDir: oldDir, fetchImpl: fakeFetch, quiet: true, allowedStagingRoot: root }),
      exportEmulatorStateCleanly({ exportDir: oldDir, fetchImpl: fakeFetch, quiet: true, allowedStagingRoot: root })
    ]);
    assert.equal(calls, 1);
    assert.equal(r1 && r2 && r3, true);
    assert.equal(fs.existsSync(stagedGood), false);

    // MockGoogleDriveAdapter atomic _saveIndex leaves no .tmp-* leftovers
    const mockRoot = path.join(root, 'mock-drive');
    const adapter = new MockGoogleDriveAdapter({ rootDir: mockRoot, env: { NODE_ENV: 'test' } });
    adapter.connect('demo-fac-001', { accountEmail: 'a@example.edu' });
    adapter.uploadFile('demo-fac-001', { fileName: 'Report (Final) — हिंदी.pdf', mimeType: 'application/pdf', buffer: makeExactPdf(1024) });
    assert.equal(fs.readdirSync(mockRoot).filter(n => n.includes('.tmp-')).length, 0);
    const meta = JSON.parse(fs.readFileSync(path.join(mockRoot, 'metadata.json'), 'utf8'));
    assert.equal(Object.keys(meta.files).length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('10.7B.4-2 Complete 10-point file size, SHA-256, multi-page, Unicode, duplicate & invalid matrix', () => {
  const root = makeTempDir('sangam-b4-sizes-');
  try {
    const adapter = new MockGoogleDriveAdapter({ rootDir: root, env: { NODE_ENV: 'test' } });
    adapter.connect('fac-1', { accountEmail: 'f@example.edu' });
    const folder = adapter.createFolder('fac-1', 'CS201');

    const MiB = 1024 * 1024;
    const validSizes = [
      1 * MiB,
      Math.round(3.5 * MiB),
      Math.round(3.5 * MiB) + 1,
      5 * MiB,
      15 * MiB,
      25 * MiB,
      49 * MiB,
      50 * MiB
    ];
    assert.equal(MAX_UPLOAD_SIZE_BYTES, 52428800);

    const timings = [];
    for (const size of validSizes) {
      const t0 = performance.now();
      const buf = makeExactPdf(size, { marker: `SZ${size}`, extraPages: size >= 5 * MiB ? 3 : 1 });
      const digest = sha256(buf);
      let fileMeta;
      if (size <= LEGACY_MULTIPART_SAFE_THRESHOLD_BYTES) {
        fileMeta = adapter.uploadFile('fac-1', {
          fileName: `legacy ${size}.pdf`,
          mimeType: 'application/pdf',
          buffer: buf,
          folderId: folder.id
        });
      } else {
        const { sessionUri } = adapter.createResumableSession('fac-1', {
          folderId: folder.id,
          fileName: `chunked ${size}.pdf`,
          mimeType: 'application/pdf',
          fileSize: size
        });
        let offset = 0;
        let last = null;
        while (offset < size) {
          const end = Math.min(offset + DEFAULT_UPLOAD_CHUNK_BYTES, size);
          last = adapter.uploadResumableChunk({
            sessionUri,
            chunkBuffer: buf.subarray(offset, end),
            startOffset: offset,
            totalSize: size
          });
          offset = end;
        }
        assert.equal(last.status, 'complete');
        fileMeta = last.file;
      }
      const downloaded = adapter.openDownloadStream(fileMeta.id);
      assert.equal(downloaded.statusCode, 200);
      assert.equal(downloaded.contentLength, size);
      assert.equal(downloaded.contentType, 'application/pdf');
      assert.equal(downloaded.buffer.length, size);
      assert.equal(sha256(downloaded.buffer), digest);
      // Verify Range 206 & 416
      const rng = adapter.openDownloadStream(fileMeta.id, { rangeHeader: 'bytes=0-1023' });
      assert.equal(rng.statusCode, 206);
      assert.equal(rng.contentRange, `bytes 0-1023/${size}`);
      assert.equal(rng.buffer.subarray(0, 5).toString('ascii'), '%PDF-');
      assert.throws(() => adapter.openDownloadStream(fileMeta.id, { rangeHeader: `bytes=${size}-${size + 10}` }), /Range Not Satisfiable/);
      timings.push({ sizeMiB: +(size / MiB).toFixed(4), ms: +(performance.now() - t0).toFixed(1) });
    }
    console.log('SIZE_MATRIX_TIMINGS=' + JSON.stringify(timings));

    // Oversized: 50 MiB + 1 byte and 51 MiB MUST reject
    for (const badSize of [50 * MiB + 1, 51 * MiB]) {
      assert.throws(() => adapter.createResumableSession('fac-1', {
        folderId: folder.id,
        fileName: 'oversized.pdf',
        mimeType: 'application/pdf',
        fileSize: badSize
      }));
    }
    // Empty file MUST reject
    assert.throws(() => adapter.uploadFile('fac-1', {
      fileName: 'empty.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.alloc(0),
      folderId: folder.id
    }));
    // Duplicate filenames must produce distinct IDs without overwriting
    const dupA = adapter.uploadFile('fac-1', { fileName: 'Notes (Unit 1) αβγ.pdf', mimeType: 'application/pdf', buffer: makeExactPdf(4096, { marker: 'A' }), folderId: folder.id });
    const dupB = adapter.uploadFile('fac-1', { fileName: 'Notes (Unit 1) αβγ.pdf', mimeType: 'application/pdf', buffer: makeExactPdf(4096, { marker: 'B' }), folderId: folder.id });
    assert.notEqual(dupA.id, dupB.id);
    assert.notEqual(sha256(adapter.downloadFile('fac-1', dupA.id).buffer), sha256(adapter.downloadFile('fac-1', dupB.id).buffer));

    // Path traversal filenames rejected
    assert.throws(() => adapter.uploadFile('fac-1', { fileName: '../evil.pdf', mimeType: 'application/pdf', buffer: makeExactPdf(1024), folderId: folder.id }));

    // Range header validation rejects malformed headers
    assert.equal(parseClientRangeHeader('bytes=100-50').valid, false);
    assert.equal(parseClientRangeHeader('bytes=-').valid, false);
    assert.equal(parseClientRangeHeader('items=0-5').valid, false);
    assert.equal(parseClientRangeHeader('bytes=0-1023').valid, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('10.7B.4-3 Failure classification & secret confidentiality across HTTP 401/403/404/409/413/429/500/502/503/timeout/expired', () => {
  const cases = [
    { err: { status: 401, code: 'UNAUTHENTICATED', message: 'Bearer ya29.secret_token' }, expectCat: 'sangam_auth_expired', forbid: /ya29\.|secret_token|google/i },
    { err: { status: 401, code: 'GOOGLE_AUTH_REVOKED', message: 'Token expired' }, expectCat: 'google_auth_revoked' },
    { err: { status: 403, code: 'FORBIDDEN_SUBJECT', message: 'Forbidden' }, expectCat: 'permission_denied' },
    { err: { status: 404, code: 'UPLOAD_SESSION_NOT_FOUND', message: 'Not found' }, expectCat: 'session_expired' },
    { err: { status: 413, code: 'FILE_TOO_LARGE', message: 'Too large' }, expectCat: 'file_too_large' },
    { err: { status: 429, code: 'RATE_LIMITED', message: 'Rate limited' }, expectCat: 'temporary_server_failure' },
    { err: { status: 500, code: 'INTERNAL_ERROR', message: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=SECRET' }, expectCat: 'temporary_server_failure', forbid: /googleapis\.com|upload_id=SECRET/i },
    { err: { status: 502, code: 'BAD_GATEWAY', message: 'Bad gateway' }, expectCat: 'temporary_server_failure' },
    { err: { status: 503, code: 'UNAVAILABLE', message: 'Unavailable' }, expectCat: 'temporary_server_failure' },
    { err: { name: 'TimeoutError', message: 'Timed out' }, expectCat: 'timeout' },
    { err: { code: 'UPLOAD_STATUS_UNCERTAIN', message: 'Uncertain' }, expectCat: 'status_uncertain' },
    { err: { code: 'UPLOAD_CANCELLED', message: 'Cancelled' }, expectCat: 'cancelled' },
    { err: { code: 'INVALID_PDF_SIGNATURE', message: 'Not a valid PDF' }, expectCat: 'invalid_pdf' },
    { err: { code: 'EMPTY_FILE', message: 'Empty file' }, expectCat: 'empty_file' }
  ];
  for (const c of cases) {
    const mapped = classifyUploadError(c.err);
    assert.equal(mapped.category, c.expectCat, `Expected ${c.expectCat} for ${JSON.stringify(c.err)}, got ${mapped.category}`);
    if (c.forbid) {
      assert.doesNotMatch(mapped.message, c.forbid);
    }
    assert.ok(mapped.message.length > 0);
  }
  const scrubbed = sanitizeUserMessage('Bearer ya29.abc123 https://www.googleapis.com/upload/drive/v3?upload_id=XYZ', 'Fallback');
  assert.doesNotMatch(scrubbed, /ya29\.|googleapis\.com|upload_id=XYZ/i);
});

test('10.7B.4-4 Mock resumable 48/50 MiB cancel removes .part file & leaves zero orphan, then clean 50 MiB succeeds', () => {
  const root = makeTempDir('sangam-b4-cancel48-');
  try {
    const adapter = new MockGoogleDriveAdapter({ rootDir: root, env: { NODE_ENV: 'test' } });
    adapter.connect('fac-1', { accountEmail: 'f@example.edu' });
    const folder = adapter.createFolder('fac-1', 'CS201');
    const total = 50 * 1024 * 1024;
    const pdf = makeExactPdf(total, { marker: 'C48', extraPages: 3 });

    const { sessionUri } = adapter.createResumableSession('fac-1', {
      folderId: folder.id,
      fileName: 'CancelAt48.pdf',
      mimeType: 'application/pdf',
      fileSize: total
    });
    for (let i = 0; i < 16; i++) {
      const start = i * DEFAULT_UPLOAD_CHUNK_BYTES;
      const r = adapter.uploadResumableChunk({
        sessionUri,
        chunkBuffer: pdf.subarray(start, start + DEFAULT_UPLOAD_CHUNK_BYTES),
        startOffset: start,
        totalSize: total
      });
      assert.equal(r.status, 'incomplete');
      assert.equal(r.confirmedOffset, start + DEFAULT_UPLOAD_CHUNK_BYTES);
    }
    // Cancel at exact 48 MiB / 50 MiB
    const c1 = adapter.cancelResumableSession({ sessionUri });
    assert.equal(c1.cancelled, true);
    assert.equal(c1.createdOrphanId, null);
    assert.equal(adapter.listAllFiles('fac-1').length, 0);
    assert.equal(fs.readdirSync(path.join(root, 'files')).filter(n => n.endsWith('.part')).length, 0);
    assert.equal(adapter.getResumableSessionStatus({ sessionUri }).status, 'expired');

    // Follow-up clean 50 MiB upload succeeds with identical SHA-256
    const s2 = adapter.createResumableSession('fac-1', {
      folderId: folder.id,
      fileName: 'Clean50.pdf',
      mimeType: 'application/pdf',
      fileSize: total
    });
    let off = 0;
    let last = null;
    while (off < total) {
      const end = Math.min(off + DEFAULT_UPLOAD_CHUNK_BYTES, total);
      last = adapter.uploadResumableChunk({
        sessionUri: s2.sessionUri,
        chunkBuffer: pdf.subarray(off, end),
        startOffset: off,
        totalSize: total
      });
      off = end;
    }
    assert.equal(last.status, 'complete');
    assert.equal(sha256(adapter.downloadFile('fac-1', last.file.id).buffer), sha256(pdf));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
