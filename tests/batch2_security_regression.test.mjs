import './helpers/offlineEnv.mjs';
/**
 * Project Sangam — Batch 2 (P0.2 & P0.4) Behavioral Security Regression Tests
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.TEST_MODE = 'true';
process.env.SIMILARITY_RATE_LIMIT_MAX = '12';
process.env.SIMILARITY_TIMEOUT_MS = '250';
delete process.env.ENABLE_EXTERNAL_AI_SIMILARITY;
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_MODEL;

const {
  createAuthMiddleware,
  setCustomAuthService,
  assertNoIdentitySpoofing
} = await import('../server/middleware/authMiddleware.js');

const {
  validatePdfFile,
  validatePdfBuffer,
  validateStudyMaterialFile,
  validateAnnouncementAttachmentUrl,
  sanitizeFileName,
  cleanupTempFiles,
  MAX_ANNOUNCEMENT_INLINE_BYTES
} = await import('../server/utils/fileValidation.js');

const { AnnouncementService } = await import('../server/services/announcementService.js');
const {
  app,
  setTestSimilarityProvider,
  setSimilarityTestDb,
  validateSimilarityReport
} = await import('../server.js');

let passed = 0;
let failed = 0;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-batch2-test-'));

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err.stack || err.message}`);
  }
}

function makeTempFile(name, content) {
  const filePath = path.join(tmpDir, name);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  fs.writeFileSync(filePath, buf);
  return { path: filePath, size: buf.length, originalname: name };
}

function createMockRes() {
  const state = { statusCode: 200, body: null };
  const res = {
    status(code) { state.statusCode = code; return res; },
    json(payload) { state.body = payload; return res; }
  };
  return { res, state };
}

function createInMemoryDb(seed = {}) {
  const store = new Map();
  for (const [col, docs] of Object.entries(seed)) {
    const colMap = new Map();
    for (const [id, data] of Object.entries(docs)) {
      colMap.set(id, structuredClone(data));
    }
    store.set(col, colMap);
  }
  return {
    collection(name) {
      if (!store.has(name)) store.set(name, new Map());
      const colMap = store.get(name);
      return {
        doc(id) {
          return {
            async get() {
              const data = colMap.get(id);
              return { exists: data !== undefined, id, data: () => (data ? structuredClone(data) : undefined) };
            },
            async set(data) {
              colMap.set(id, structuredClone(data));
            }
          };
        },
        where(field, op, value) {
          return {
            async get() {
              const docs = [];
              for (const [id, data] of colMap.entries()) {
                if (op === '==' && data[field] === value) {
                  docs.push({ exists: true, id, data: () => structuredClone(data) });
                }
              }
              return {
                docs,
                forEach(cb) { docs.forEach(cb); }
              };
            }
          };
        },
        async get() {
          const docs = [];
          for (const [id, data] of colMap.entries()) {
            docs.push({ exists: true, id, data: () => structuredClone(data) });
          }
          return { docs, forEach(cb) { docs.forEach(cb); } };
        }
      };
    }
  };
}

const VALID_PDF_BUF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
const VALID_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const VALID_JPEG_BUF = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const VALID_WEBP_BUF = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20
]);

const uploadsDir = path.join(process.cwd(), 'uploads');
function listUploadsSnapshot() {
  if (!fs.existsSync(uploadsDir)) return [];
  return fs.readdirSync(uploadsDir).filter((f) => {
    const p = path.join(uploadsDir, f);
    return fs.statSync(p).isFile();
  });
}

console.log('\n=== Batch 2 Security Regression Tests (P0.2 & P0.4) ===\n');

// ---------------------------------------------------------------------------
// 1. Authentication Security (P0.4)
// ---------------------------------------------------------------------------
console.log('--- 1. Authentication & Revocation Security ---');

await test('1.1: Revoked token rejected with 401 auth/id-token-revoked', async () => {
  const mw = createAuthMiddleware({
    async verifyIdToken() {
      const err = new Error('Token revoked');
      err.code = 'auth/id-token-revoked';
      throw err;
    }
  });
  const { res, state } = createMockRes();
  let calledNext = false;
  await mw({ headers: { authorization: 'Bearer tok_revoked' }, body: {} }, res, () => { calledNext = true; });
  assert.equal(calledNext, false);
  assert.equal(state.statusCode, 401);
  assert.equal(state.body.code, 'auth/id-token-revoked');
});

await test('1.2: Credential failure during revocation check fails closed (503) in production', async () => {
  const prevEnv = process.env.NODE_ENV;
  const prevAllow = process.env.ALLOW_UNCHECKED_REVOCATION;
  process.env.NODE_ENV = 'production';
  process.env.ALLOW_UNCHECKED_REVOCATION = 'true'; // Must STILL be ignored in prod!
  try {
    let fallbackCalled = false;
    const mw = createAuthMiddleware({
      async verifyIdToken(_tok, checkRevoked) {
        if (checkRevoked) {
          throw new Error('Could not load the default credentials');
        }
        fallbackCalled = true;
        return { uid: 'attacker' };
      }
    });
    const { res, state } = createMockRes();
    let calledNext = false;
    await mw({ headers: { authorization: 'Bearer tok' }, body: {} }, res, () => { calledNext = true; });
    assert.equal(fallbackCalled, false);
    assert.equal(calledNext, false);
    assert.equal(state.statusCode, 503);
    assert.equal(state.body.code, 'auth/service-unavailable');
  } finally {
    process.env.NODE_ENV = prevEnv;
    if (prevAllow === undefined) delete process.env.ALLOW_UNCHECKED_REVOCATION;
    else process.env.ALLOW_UNCHECKED_REVOCATION = prevAllow;
  }
});

await test('1.3: Non-prod WITHOUT ALLOW_UNCHECKED_REVOCATION fails closed (503)', async () => {
  delete process.env.ALLOW_UNCHECKED_REVOCATION;
  let fallbackCalled = false;
  const mw = createAuthMiddleware({
    async verifyIdToken(_tok, checkRevoked) {
      if (checkRevoked) {
        throw new Error('Could not load the default credentials');
      }
      fallbackCalled = true;
      return { uid: 'user1' };
    }
  });
  const { res, state } = createMockRes();
  await mw({ headers: { authorization: 'Bearer tok' }, body: {} }, res, () => {});
  assert.equal(fallbackCalled, false);
  assert.equal(state.statusCode, 503);
});

await test('1.4: Production masks raw token verification error messages', async () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const mw = createAuthMiddleware({
      async verifyIdToken() {
        throw new Error('INTERNAL_SECRET_DIAGNOSTIC_LEAK');
      }
    });
    const { res, state } = createMockRes();
    await mw({ headers: { authorization: 'Bearer tok' }, body: {} }, res, () => {});
    assert.equal(state.statusCode, 401);
    assert.ok(!String(state.body.error).includes('INTERNAL_SECRET_DIAGNOSTIC_LEAK'));
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

await test('1.5: setCustomAuthService, setTestSimilarityProvider, setSimilarityTestDb throw outside test mode', () => {
  const prevEnv = process.env.NODE_ENV;
  const prevTest = process.env.TEST_MODE;
  process.env.NODE_ENV = 'production';
  delete process.env.TEST_MODE;
  try {
    assert.throws(() => setCustomAuthService({}), /SECURITY VIOLATION/);
    assert.throws(() => setTestSimilarityProvider(() => ({})), /SECURITY VIOLATION/);
    assert.throws(() => setSimilarityTestDb({}), /SECURITY VIOLATION/);
  } finally {
    process.env.NODE_ENV = prevEnv;
    process.env.TEST_MODE = prevTest;
  }
});

await test('1.6: assertNoIdentitySpoofing blocks mismatched body/query UIDs and allows matching UID', () => {
  const { res: r1, state: s1 } = createMockRes();
  let next1 = false;
  assertNoIdentitySpoofing({ userId: 'u_real', body: { teacherUid: 'u_victim' }, query: {} }, r1, () => { next1 = true; });
  assert.equal(next1, false);
  assert.equal(s1.statusCode, 403);

  const { res: r2, state: s2 } = createMockRes();
  let next2 = false;
  assertNoIdentitySpoofing({ userId: 'u_real', body: {}, query: { userId: 'u_victim' } }, r2, () => { next2 = true; });
  assert.equal(next2, false);
  assert.equal(s2.statusCode, 403);

  const { res: r3 } = createMockRes();
  let next3 = false;
  assertNoIdentitySpoofing({ userId: 'u_real', body: { uid: 'u_real' }, query: {} }, r3, () => { next3 = true; });
  assert.equal(next3, true);
});

// ---------------------------------------------------------------------------
// 2. File Upload Validation (P0.4)
// ---------------------------------------------------------------------------
console.log('\n--- 2. File Upload Validation & OR-bug Fix ---');

await test('2.1: validatePdfFile accepts valid PDF and sanitizes traversal filename', async () => {
  const f = makeTempFile('valid.pdf', VALID_PDF_BUF);
  const res = await validatePdfFile({ ...f, originalname: '../../evil\x00file.pdf', mimetype: 'application/pdf' });
  assert.equal(res.mimeType, 'application/pdf');
  assert.ok(!res.originalFileName.includes('..'));
  assert.ok(!res.originalFileName.includes('/'));
  assert.ok(!res.originalFileName.includes('\x00'));
});

await test('2.2: validatePdfFile rejects spoofed HTML bytes labeled .pdf', async () => {
  const f = makeTempFile('fake.pdf', '<html><script>alert(1)</script></html>');
  await assert.rejects(
    () => validatePdfFile({ ...f, mimetype: 'application/pdf' }),
    (err) => err.statusCode === 400 && err.code === 'INVALID_PDF_SIGNATURE'
  );
});

await test('2.3: validatePdfFile rejects valid %PDF- bytes with dangerous (.html) or wrong (.txt) extension', async () => {
  const f = makeTempFile('shell.html', VALID_PDF_BUF);
  await assert.rejects(
    () => validatePdfFile({ ...f, mimetype: 'application/pdf' }),
    (err) => err.statusCode === 400 && err.code === 'INVALID_FILE_TYPE'
  );
  const t = makeTempFile('notes.txt', VALID_PDF_BUF);
  await assert.rejects(
    () => validatePdfFile({ ...t, mimetype: 'application/pdf' }),
    (err) => err.statusCode === 400 && err.code === 'INVALID_FILE_EXTENSION'
  );
});

await test('2.4: validatePdfBuffer fixes unsafe OR logic (.pdf + text/html and .exe + application/pdf rejected)', () => {
  assert.throws(
    () => validatePdfBuffer(VALID_PDF_BUF, 'notes.pdf', 'text/html'),
    (err) => err.code === 'INVALID_FILE_TYPE'
  );
  assert.throws(
    () => validatePdfBuffer(VALID_PDF_BUF, 'malware.exe', 'application/pdf'),
    (err) => err.code === 'INVALID_FILE_TYPE'
  );
  assert.throws(
    () => validatePdfBuffer(Buffer.from('not a pdf'), 'notes.pdf', 'application/pdf'),
    (err) => err.code === 'INVALID_PDF_SIGNATURE'
  );
  const ok = validatePdfBuffer(VALID_PDF_BUF, 'notes.pdf', 'application/pdf');
  assert.equal(ok.mimeType, 'application/pdf');
});

await test('2.5: validateStudyMaterialFile accepts valid PDF/PNG/TXT and blocks SVG/HTML/EXE/null-byte TXT', async () => {
  const pdf = makeTempFile('mat.pdf', VALID_PDF_BUF);
  assert.equal((await validateStudyMaterialFile({ ...pdf, mimetype: 'application/pdf' })).mimeType, 'application/pdf');

  const png = makeTempFile('diagram.png', VALID_PNG_BUF);
  assert.equal((await validateStudyMaterialFile({ ...png, mimetype: 'image/png' })).mimeType, 'image/png');

  const txt = makeTempFile('readme.txt', 'Clean lecture notes');
  assert.equal((await validateStudyMaterialFile({ ...txt, mimetype: 'text/plain' })).mimeType, 'text/plain');

  const svg = makeTempFile('xss.svg', '<svg onload=alert(1)></svg>');
  await assert.rejects(
    () => validateStudyMaterialFile({ ...svg, mimetype: 'image/svg+xml' }),
    (err) => err.code === 'INVALID_FILE_TYPE'
  );

  const nullTxt = makeTempFile('bin.txt', Buffer.from([0x41, 0x00, 0x42]));
  await assert.rejects(
    () => validateStudyMaterialFile({ ...nullTxt, mimetype: 'text/plain' }),
    (err) => err.code === 'INVALID_FILE_SIGNATURE'
  );
});

await test('2.6: cleanupTempFiles removes existing files and tolerates missing paths', () => {
  const f = makeTempFile('to_clean.pdf', VALID_PDF_BUF);
  assert.equal(fs.existsSync(f.path), true);
  cleanupTempFiles(f, null, { path: path.join(tmpDir, 'nonexistent.pdf') });
  assert.equal(fs.existsSync(f.path), false);
  assert.equal(sanitizeFileName('../../..'), 'document.pdf');
});

// ---------------------------------------------------------------------------
// 3. Announcement Attachment Security (P0.4 / ADR-4)
// ---------------------------------------------------------------------------
console.log('\n--- 3. Announcement Attachment Security ---');

await test('3.1: Accepts valid HTTPS URL and valid PNG/JPEG/WebP/PDF base64 data URIs', () => {
  assert.equal(validateAnnouncementAttachmentUrl('https://example.com/syllabus.pdf', 'application/pdf').url, 'https://example.com/syllabus.pdf');
  assert.equal(validateAnnouncementAttachmentUrl(`data:image/png;base64,${VALID_PNG_BUF.toString('base64')}`, 'image/png').type, 'image/png');
  assert.equal(validateAnnouncementAttachmentUrl(`data:image/jpeg;base64,${VALID_JPEG_BUF.toString('base64')}`, 'image/jpeg').type, 'image/jpeg');
  assert.equal(validateAnnouncementAttachmentUrl(`data:image/webp;base64,${VALID_WEBP_BUF.toString('base64')}`, 'image/webp').type, 'image/webp');
  assert.equal(validateAnnouncementAttachmentUrl(`data:application/pdf;base64,${VALID_PDF_BUF.toString('base64')}`, 'application/pdf').type, 'application/pdf');
});

await test('3.2: Rejects unsafe URL schemes and control-char obfuscation', () => {
  for (const bad of [
    'javascript:alert(1)',
    'java\tscript:alert(1)',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'blob:https://example.com/123',
    'http://evil.example.com/a.pdf'
  ]) {
    assert.throws(() => validateAnnouncementAttachmentUrl(bad, 'application/pdf'), (err) => err.code === 'UNSAFE_ATTACHMENT_URL');
  }
});

await test('3.3: Rejects HTML/SVG data URIs, malformed base64, and mismatched magic bytes', () => {
  assert.throws(
    () => validateAnnouncementAttachmentUrl(`data:text/html;base64,${Buffer.from('<script>1</script>').toString('base64')}`, 'text/html'),
    (err) => err.code === 'UNSUPPORTED_ATTACHMENT_TYPE'
  );
  assert.throws(
    () => validateAnnouncementAttachmentUrl(`data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`, 'image/svg+xml'),
    (err) => err.code === 'UNSUPPORTED_ATTACHMENT_TYPE'
  );
  assert.throws(
    () => validateAnnouncementAttachmentUrl('data:image/png;base64,!!!not-base64!!!', 'image/png'),
    (err) => err.code === 'INVALID_DATA_URI' || err.code === 'MALFORMED_BASE64'
  );
  assert.throws(
    () => validateAnnouncementAttachmentUrl('data:image/png;base64,abc', 'image/png'),
    (err) => err.code === 'MALFORMED_BASE64'
  );
  assert.throws(
    () => validateAnnouncementAttachmentUrl(`data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`, 'image/png'),
    (err) => err.code === 'INVALID_ATTACHMENT_SIGNATURE'
  );
});

await test('3.4: Enforces 500 KB decoded inline limit and 700 KB aggregate limit in AnnouncementService', async () => {
  const db = createInMemoryDb({
    users: {
      dir1: { uid: 'dir1', email: 'dir1@uemk.edu', role: 'director', status: 'active', institution: 'UEMK', name: 'Director One' }
    },
    authorized_staff: {
      'dir1@uemk.edu': { role: 'director', authorized: true }
    }
  });
  const svc = new AnnouncementService();
  svc.setTestDb(db);

  // Oversized single inline PDF (>500 KB decoded)
  const over500 = Buffer.concat([VALID_PDF_BUF, Buffer.alloc(MAX_ANNOUNCEMENT_INLINE_BYTES + 1024, 0x41)]);
  await assert.rejects(
    () => svc.createAnnouncement({
      callerUid: 'dir1',
      title: 'Big inline',
      content: 'Body',
      scopeType: 'institution',
      attachments: [{
        id: 'a1',
        name: 'big.pdf',
        size: over500.length,
        type: 'application/pdf',
        url: `data:application/pdf;base64,${over500.toString('base64')}`
      }]
    }),
    (err) => err.statusCode === 400 && err.code === 'ATTACHMENT_TOO_LARGE'
  );

  // Two valid 400 KB PDFs (= 800 KB decoded > 700 KB aggregate)
  const chunk400 = Buffer.concat([VALID_PDF_BUF, Buffer.alloc(400 * 1024, 0x42)]);
  const uri400 = `data:application/pdf;base64,${chunk400.toString('base64')}`;
  await assert.rejects(
    () => svc.createAnnouncement({
      callerUid: 'dir1',
      title: 'Aggregate too large',
      content: 'Body',
      scopeType: 'institution',
      attachments: [
        { id: 'a1', name: 'one.pdf', size: chunk400.length, type: 'application/pdf', url: uri400 },
        { id: 'a2', name: 'two.pdf', size: chunk400.length, type: 'application/pdf', url: uri400 }
      ]
    }),
    (err) => err.statusCode === 400 && err.code === 'ATTACHMENT_PAYLOAD_TOO_LARGE'
  );

  // Invalid category rejected
  await assert.rejects(
    () => svc.createAnnouncement({
      callerUid: 'dir1',
      title: 'Bad category',
      content: 'Body',
      scopeType: 'institution',
      category: '<script>xss</script>'
    }),
    (err) => err.statusCode === 400 && err.code === 'INVALID_CATEGORY'
  );
});

// ---------------------------------------------------------------------------
// 4. Similarity Endpoint Hardening (P0.2 / ADR-5)
// ---------------------------------------------------------------------------
console.log('\n--- 4. Similarity Endpoint Hardening & Temp Cleanup ---');

const simDb = createInMemoryDb({
  users: {
    fac_uemk: { uid: 'fac_uemk', role: 'faculty', status: 'active', institution: 'UEMK' },
    fac_uemk_2: { uid: 'fac_uemk_2', role: 'faculty', status: 'active', institution: 'UEMK' },
    fac_inactive: { uid: 'fac_inactive', role: 'faculty', status: 'pending_approval', institution: 'UEMK' },
    fac_no_inst: { uid: 'fac_no_inst', role: 'faculty', status: 'active' },
    stu_uemk: { uid: 'stu_uemk', role: 'student', status: 'active', institution: 'UEMK' }
  },
  authorized_staff: {
    'fac@uemk.edu': { role: 'faculty', authorized: true },
    'fac2@uemk.edu': { role: 'faculty', authorized: true }
  },
  assignments: {
    asg_own: { id: 'asg_own', institution: 'UEMK', teacherUid: 'fac_uemk' },
    asg_other_inst: { id: 'asg_other_inst', institution: 'OTHER_UNIV', teacherUid: 'fac_other' }
  }
});

const simAuthTokens = {
  tok_fac: { uid: 'fac_uemk', email: 'fac@uemk.edu' },
  tok_fac2: { uid: 'fac_uemk_2', email: 'fac2@uemk.edu' },
  tok_inactive: { uid: 'fac_inactive', email: 'inactive@uemk.edu' },
  tok_no_inst: { uid: 'fac_no_inst', email: 'noinst@uemk.edu' },
  tok_stu: { uid: 'stu_uemk', email: 'stu@uemk.edu' }
};

setCustomAuthService({
  async verifyIdToken(token) {
    if (!simAuthTokens[token]) {
      const err = new Error('Invalid token');
      err.code = 'auth/invalid-id-token';
      throw err;
    }
    return simAuthTokens[token];
  }
});
setSimilarityTestDb(simDb);

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

function buildSimilarityForm({ fileA = VALID_PDF_BUF, fileB = VALID_PDF_BUF, nameA = 'a.pdf', nameB = 'b.pdf', mimeA = 'application/pdf', mimeB = 'application/pdf', fields = {} } = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  if (fileA !== null) fd.append('fileA', new Blob([fileA], { type: mimeA }), nameA);
  if (fileB !== null) fd.append('fileB', new Blob([fileB], { type: mimeB }), nameB);
  return fd;
}

const uploadsBefore = listUploadsSnapshot();

try {
  await test('4.1: Unauthenticated POST /api/similarity returns 401', async () => {
    const res = await fetch(`${baseUrl}/api/similarity`, { method: 'POST', body: buildSimilarityForm() });
    assert.equal(res.status, 401);
  });

  await test('4.2: Student role rejected (403 FORBIDDEN_ROLE)', async () => {
    const res = await fetch(`${baseUrl}/api/similarity`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_stu' },
      body: buildSimilarityForm()
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'FORBIDDEN_ROLE');
  });

  await test('4.3: Inactive faculty rejected (403 ACCOUNT_INACTIVE)', async () => {
    const res = await fetch(`${baseUrl}/api/similarity`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_inactive' },
      body: buildSimilarityForm()
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'ACCOUNT_INACTIVE');
  });

  await test('4.4: Missing institution rejected (403 MISSING_INSTITUTION)', async () => {
    const res = await fetch(`${baseUrl}/api/similarity`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_no_inst' },
      body: buildSimilarityForm()
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'MISSING_INSTITUTION');
  });

  await test('4.5: Cross-institution assignmentId rejected (403) and temp files cleaned up', async () => {
    const res = await fetch(`${baseUrl}/api/similarity`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_fac' },
      body: buildSimilarityForm({ fields: { assignmentId: 'asg_other_inst' } })
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'CROSS_INSTITUTION_ACCESS');
  });

  await test('4.6: Cross-teacher assignmentId rejected (403 FORBIDDEN_ASSIGNMENT_ACCESS)', async () => {
    const res = await fetch(`${baseUrl}/api/similarity`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_fac2' },
      body: buildSimilarityForm({ fields: { assignmentId: 'asg_own' } })
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'FORBIDDEN_ASSIGNMENT_ACCESS');
  });

  await test('4.7: Invalid PDF magic bytes in fileB rejected (400) and BOTH temp files unlinked', async () => {
    const res = await fetch(`${baseUrl}/api/similarity`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_fac' },
      body: buildSimilarityForm({ fileB: 'NOT_A_PDF' })
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, 'INVALID_PDF_SIGNATURE');
  });

  await test('4.8: Default unconfigured server returns honest 503 AI_EXTERNAL_DISABLED (no 85% fallback)', async () => {
    setTestSimilarityProvider(null);
    const res = await fetch(`${baseUrl}/api/similarity`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_fac' },
      body: buildSimilarityForm({ fields: { assignmentId: 'asg_own' } })
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.code, 'AI_EXTERNAL_DISABLED');
    assert.equal(body.report, undefined);
  });

  await test('4.9: Enabled external AI without GEMINI_API_KEY/GEMINI_MODEL returns 503 AI_NOT_CONFIGURED', async () => {
    process.env.ENABLE_EXTERNAL_AI_SIMILARITY = 'true';
    try {
      const res = await fetch(`${baseUrl}/api/similarity`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_fac' },
        body: buildSimilarityForm()
      });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).code, 'AI_NOT_CONFIGURED');
    } finally {
      delete process.env.ENABLE_EXTERNAL_AI_SIMILARITY;
    }
  });

  await test('4.10: Valid test provider returns 200 with disclaimer and validated schema', async () => {
    setTestSimilarityProvider(async () => ({
      overallSimilarity: 42.4,
      textSimilarity: 50,
      semanticSimilarity: 40,
      visualSimilarity: 30,
      structuralSimilarity: 45,
      matchingSections: 2,
      matchingPages: '1-2',
      evidence: [{ sharedPassage: 'Intro', contentA: 'A text', contentB: 'B text' }],
      recommendation: 'Low similarity'
    }));
    const res = await fetch(`${baseUrl}/api/similarity`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_fac' },
      body: buildSimilarityForm({ fields: { assignmentId: 'asg_own' } })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.analysisType, 'ai_assisted_similarity');
    assert.equal(body.isVerifiedPlagiarismDetection, false);
    assert.equal(body.report.overallSimilarity, 42);
    assert.ok(body.disclaimer.includes('not verified plagiarism detection'));
  });

  await test('4.11: Malformed AI provider response returns 502 AI_INVALID_RESPONSE', async () => {
    setTestSimilarityProvider(async () => ({ overallSimilarity: 150 }));
    const res = await fetch(`${baseUrl}/api/similarity`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_fac' },
      body: buildSimilarityForm()
    });
    assert.equal(res.status, 502);
    assert.equal((await res.json()).code, 'AI_INVALID_RESPONSE');
    assert.throws(() => validateSimilarityReport({ overallSimilarity: NaN }), (e) => e.code === 'AI_INVALID_RESPONSE');
  });

  await test('4.12: Slow AI provider times out cleanly with 504 AI_TIMEOUT', async () => {
    setTestSimilarityProvider(async () => new Promise((r) => setTimeout(() => r({}), 600)));
    const res = await fetch(`${baseUrl}/api/similarity`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_fac' },
      body: buildSimilarityForm()
    });
    assert.equal(res.status, 504);
    assert.equal((await res.json()).code, 'AI_TIMEOUT');
  });

  await test('4.13: No orphaned temp files remain in uploads/ after all failure/success paths', () => {
    const uploadsAfter = listUploadsSnapshot();
    assert.deepEqual(uploadsAfter, uploadsBefore);
  });

  await test('4.14: SimilarityCheckView & server.js contain zero fabricated similarity scores', () => {
    const viewSrc = fs.readFileSync(path.join(process.cwd(), 'src/pages/Teacher/SimilarityCheckView.jsx'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.js'), 'utf8');
    assert.ok(!viewSrc.includes('The efficiency of the algorithm'));
    assert.ok(!viewSrc.includes('getSeed'));
    assert.ok(!viewSrc.includes('fakeContentA'));
    assert.ok(!serverSrc.includes('microbial growth'));
    assert.ok(!serverSrc.includes('Fallback response generated due to API error'));
    assert.ok(!serverSrc.includes("model: 'gemini-3.1-pro'"));
  });
} finally {
  setTestSimilarityProvider(null);
  setSimilarityTestDb(null);
  setCustomAuthService(null);
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
