import './helpers/offlineEnv.mjs';
import assert from 'node:assert';
import crypto from 'node:crypto';
import http from 'node:http';

// Configure isolated test environment BEFORE importing app/services
process.env.NODE_ENV = 'test';
process.env.TEST_MODE = 'true';
process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.GOOGLE_CLIENT_ID = 'batch1-test-client.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_SECRET = 'batch1-test-secret';
process.env.GOOGLE_REDIRECT_URI = 'http://localhost:3001/api/storage/google/callback';
process.env.FRONTEND_URL = 'http://localhost:5173';
process.env.RATE_LIMIT_MAX_PER_MIN = '15';

// Dynamic imports AFTER env vars are set so ESM hoisting does not freeze RATE_LIMIT_MAX_PER_MIN
const { app } = await import('../server.js');
const { setCustomAuthService } = await import('../server/middleware/authMiddleware.js');
const { googleDriveService, stateManager } = await import('../server/services/googleDriveService.js');
const { subjectService } = await import('../server/services/subjectService.js');
const { studyMaterialService } = await import('../server/services/studyMaterialService.js');
const {
  extractSectionCode,
  isMatchingSection,
  isSameInstitution,
  assertSameInstitution,
  isMatchingYear
} = await import('../server/utils/academicMatchers.js');

function createMockDb(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, { ...v });
  }

  const makeSnap = (id, data) => ({
    id,
    exists: data !== undefined && data !== null,
    data: () => (data ? { ...data } : undefined),
    ref: {
      id,
      delete: async () => store.delete(id)
    }
  });

  const runQuery = (collName, filters = []) => ({
    where: (field, op, val) => runQuery(collName, [...filters, { field, op, val }]),
    get: async () => {
      const prefix = `${collName}/`;
      const docs = [];
      for (const [fullKey, data] of store.entries()) {
        if (!fullKey.startsWith(prefix)) continue;
        const match = filters.every(f => {
          if (f.op === '==') return data?.[f.field] === f.val;
          return true;
        });
        if (match) {
          docs.push(makeSnap(fullKey.slice(prefix.length), data));
        }
      }
      return {
        empty: docs.length === 0,
        size: docs.length,
        docs,
        forEach: (cb) => docs.forEach(cb)
      };
    }
  });

  return {
    store,
    collection: (collName) => ({
      doc: (docId) => {
        const key = `${collName}/${docId}`;
        return {
          id: docId,
          get: async () => makeSnap(docId, store.get(key)),
          set: async (data, opts) => {
            if (opts?.merge && store.has(key)) {
              store.set(key, { ...store.get(key), ...data });
            } else {
              store.set(key, { ...data });
            }
          },
          delete: async () => {
            store.delete(key);
          }
        };
      },
      where: (field, op, val) => runQuery(collName, [{ field, op, val }]),
      get: () => runQuery(collName, []).get()
    })
  };
}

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

async function httpRequest(server, { method = 'GET', path = '/', headers = {}, body = null }) {
  const addr = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: addr.port,
      path,
      method,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

console.log('\n======================================================');
console.log(' BATCH 1 SECURITY REGRESSION SUITE (P0.1 + P0.3)');
console.log('======================================================\n');

const mockDb = createMockDb({
  'authorized_staff/dir@a.edu': { role: 'director', authorized: true },
  'authorized_staff/dir@b.edu': { role: 'director', authorized: true },
  'authorized_staff/fac@a.edu': { role: 'faculty', authorized: true },
  'authorized_staff/zero@a.edu': { role: 'faculty', authorized: true },
  'authorized_staff/rev@a.edu': { role: 'faculty', authorized: true },
  'authorized_staff/ece@a.edu': { role: 'faculty', authorized: true },
  'authorized_staff/fac@b.edu': { role: 'faculty', authorized: true },
  'users/dir_a': { uid: 'dir_a', role: 'director', status: 'active', institution: 'INST_A', email: 'dir@a.edu' },
  'users/dir_b': { uid: 'dir_b', role: 'director', status: 'active', institution: 'INST_B', email: 'dir@b.edu' },
  'users/dir_no_inst': { uid: 'dir_no_inst', role: 'director', status: 'active', email: 'dir@none.edu' },
  'users/fac_alloc': { uid: 'fac_alloc', role: 'faculty', status: 'active', institution: 'INST_A', department: 'Computer Science', email: 'fac@a.edu' },
  'users/fac_zero': { uid: 'fac_zero', role: 'faculty', status: 'active', institution: 'INST_A', department: 'Computer Science', email: 'zero@a.edu' },
  'users/fac_revoked': { uid: 'fac_revoked', role: 'faculty', status: 'active', institution: 'INST_A', department: 'Computer Science', email: 'rev@a.edu' },
  'users/fac_ece': { uid: 'fac_ece', role: 'faculty', status: 'active', institution: 'INST_A', department: 'Electronics & Communication', email: 'ece@a.edu' },
  'users/fac_b': { uid: 'fac_b', role: 'faculty', status: 'active', institution: 'INST_B', department: 'Computer Science', email: 'fac@b.edu' },
  'users/fac_pending': { uid: 'fac_pending', role: 'faculty', status: 'pending_approval', institution: 'INST_A', department: 'Computer Science', email: 'pend@a.edu' },
  'users/fac_no_inst': { uid: 'fac_no_inst', role: 'faculty', status: 'active', department: 'Computer Science', email: 'noinst@a.edu' },
  'users/stu_a': { uid: 'stu_a', role: 'student', status: 'active', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', email: 'stu@a.edu' },
  'users/stu_ab': { uid: 'stu_ab', role: 'student', status: 'active', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec AB', email: 'stuab@a.edu' },
  'users/stu_b': { uid: 'stu_b', role: 'student', status: 'active', institution: 'INST_B', department: 'Computer Science', year: '2nd Year', section: 'Sec B', email: 'stub@b.edu' },
  'teacher_allocations/fac_alloc_Computer Science_2nd Year_Sec B': {
    teacherUid: 'fac_alloc',
    institution: 'INST_A',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec B',
    authorized: true
  },
  'teacher_allocations/fac_revoked_Computer Science_2nd Year_Sec B': {
    teacherUid: 'fac_revoked',
    institution: 'INST_A',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec B',
    authorized: false
  },
  'subjects/sub_a': { id: 'sub_a', name: 'DSA', code: 'CS201', institution: 'INST_A', department: 'Computer Science', year: '2nd Year' },
  'subjects/sub_b': { id: 'sub_b', name: 'OS', code: 'CS202', institution: 'INST_B', department: 'Computer Science', year: '2nd Year' },
  'teacher_subject_assignments/tsa_b': { id: 'tsa_b', teacherUid: 'fac_b', subjectId: 'sub_b', institution: 'INST_B', status: 'active' },
  'study_materials/mat_a_cs': { id: 'mat_a_cs', title: 'CS Notes', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', scope: 'year', isYearWide: true, isPublished: true, teacherUid: 'fac_alloc', status: 'active' },
  'study_materials/mat_b_cs': { id: 'mat_b_cs', title: 'Inst B Notes', institution: 'INST_B', department: 'Computer Science', year: '2nd Year', scope: 'year', isYearWide: true, isPublished: true, teacherUid: 'fac_b', status: 'active' },
  'study_materials/mat_no_inst': { id: 'mat_no_inst', title: 'Legacy No Inst', department: 'Computer Science', year: '2nd Year', scope: 'year', isYearWide: true, isPublished: true, teacherUid: 'fac_alloc', status: 'active' },
  'assignments/asg_a_b': { id: 'asg_a_b', title: 'Lab 1', teacherUid: 'fac_alloc', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B' }
});

googleDriveService.setTestDb(mockDb);
subjectService.setTestDb(mockDb);
studyMaterialService.setTestDb(mockDb);
stateManager.setTestDb(mockDb);

const fakeAuthMap = {
  'tok-dir-a': { uid: 'dir_a', email: 'dir@a.edu' },
  'tok-dir-b': { uid: 'dir_b', email: 'dir@b.edu' },
  'tok-fac-alloc': { uid: 'fac_alloc', email: 'fac@a.edu' },
  'tok-fac-zero': { uid: 'fac_zero', email: 'zero@a.edu' },
  'tok-fac-pending': { uid: 'fac_pending', email: 'pend@a.edu' },
  'tok-fac-no-inst': { uid: 'fac_no_inst', email: 'noinst@a.edu' },
  'tok-stu-a': { uid: 'stu_a', email: 'stu@a.edu' }
};

setCustomAuthService({
  verifyIdToken: async (token) => {
    if (fakeAuthMap[token]) return fakeAuthMap[token];
    const e = new Error('Invalid token');
    e.code = 'auth/invalid-id-token';
    throw e;
  }
});

// 1. Canonical Matchers Unit Tests
await test('Matchers: strict section matching rejects suffix overlaps (Sec B !== Sec AB, Sec A !== Sec 1A, B !== AB)', () => {
  assert.strictEqual(extractSectionCode('Sec C'), 'C');
  assert.strictEqual(extractSectionCode('Section C'), 'C');
  assert.strictEqual(extractSectionCode('CSE-C'), 'C');
  assert.strictEqual(extractSectionCode('Sec AB'), 'AB');
  assert.strictEqual(isMatchingSection('Sec C', 'Section C'), true);
  assert.strictEqual(isMatchingSection('Sec C', 'CSE-C'), true);
  assert.strictEqual(isMatchingSection('Sec C', 'C'), true);
  assert.strictEqual(isMatchingSection('Sec B', 'Sec AB'), false);
  assert.strictEqual(isMatchingSection('Section A', 'Section 1A'), false);
  assert.strictEqual(isMatchingSection('Sec A', 'Sec A1'), false);
  assert.strictEqual(isMatchingSection('B', 'AB'), false);
  assert.strictEqual(isMatchingSection('', 'A'), false);
});

await test('Matchers: fail-closed institution equality rejects missing, empty, and mismatched values', () => {
  assert.strictEqual(isSameInstitution('INST_A', 'INST_A'), true);
  assert.strictEqual(isSameInstitution(' INST_A ', 'INST_A'), true);
  assert.strictEqual(isSameInstitution('INST_A', 'INST_B'), false);
  assert.strictEqual(isSameInstitution('', 'INST_A'), false);
  assert.strictEqual(isSameInstitution(undefined, 'INST_A'), false);
  assert.strictEqual(isSameInstitution('INST_A', null), false);
  assert.strictEqual(isSameInstitution(undefined, undefined), false);
  assert.throws(() => assertSameInstitution(null, 'INST_A'), /MISSING_INSTITUTION|missing a valid institution/i);
  assert.throws(() => assertSameInstitution('INST_A', ''), /missing a valid institution/i);
  assert.throws(() => assertSameInstitution('INST_A', 'INST_B'), /mismatch/i);
  assert.strictEqual(isMatchingYear('2nd Year', '2nd'), true);
});

// 2. Faculty Authorization & Revocation
await test('AuthZ: isTeacherAuthorizedForAssignment denies 0-allocation and revoked faculty (no dept fallback)', () => {
  const asg = { teacherUid: 'other_fac', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B' };
  const facZero = { uid: 'fac_zero', role: 'faculty', status: 'active', institution: 'INST_A', department: 'Computer Science' };
  assert.strictEqual(googleDriveService.isTeacherAuthorizedForAssignment(facZero, asg, []), false);

  const facRevoked = { uid: 'fac_revoked', role: 'faculty', status: 'active', institution: 'INST_A', department: 'Computer Science' };
  assert.strictEqual(
    googleDriveService.isTeacherAuthorizedForAssignment(facRevoked, asg, [{ teacherUid: 'fac_revoked', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', authorized: false }]),
    false
  );

  // Legitimate active allocation succeeds
  const facAlloc = { uid: 'fac_alloc', role: 'faculty', status: 'active', institution: 'INST_A', department: 'Computer Science' };
  assert.strictEqual(
    googleDriveService.isTeacherAuthorizedForAssignment(facAlloc, asg, [{ teacherUid: 'fac_alloc', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', authorized: true }]),
    true
  );

  // Cross-section AB vs B strictly denied
  assert.strictEqual(
    googleDriveService.isTeacherAuthorizedForAssignment(facAlloc, { ...asg, section: 'Sec AB' }, [{ teacherUid: 'fac_alloc', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', authorized: true }]),
    false
  );

  // Cross-institution allocation strictly denied
  assert.strictEqual(
    googleDriveService.isTeacherAuthorizedForAssignment(facAlloc, { ...asg, institution: 'INST_B' }, [{ teacherUid: 'fac_alloc', institution: 'INST_A', department: 'Computer Science', year: '2nd Year', section: 'Sec B', authorized: true }]),
    false
  );
});

await test('AuthZ: getStudentsForSection blocks 0-alloc, revoked, missing-inst, and cross-inst; returns only same-inst exact section', async () => {
  await assert.rejects(() => googleDriveService.getStudentsForSection({ department: 'Computer Science', year: '2nd Year', section: 'Sec B', requestingUserId: 'fac_zero' }), (e) => e.statusCode === 403);
  await assert.rejects(() => googleDriveService.getStudentsForSection({ department: 'Computer Science', year: '2nd Year', section: 'Sec B', requestingUserId: 'fac_revoked' }), (e) => e.statusCode === 403);
  await assert.rejects(() => googleDriveService.getStudentsForSection({ department: 'Computer Science', year: '2nd Year', section: 'Sec B', requestingUserId: 'fac_no_inst' }), (e) => e.statusCode === 403);
  await assert.rejects(() => googleDriveService.getStudentsForSection({ institution: 'INST_B', department: 'Computer Science', year: '2nd Year', section: 'Sec B', requestingUserId: 'dir_a' }), (e) => e.statusCode === 403);

  const res = await googleDriveService.getStudentsForSection({ department: 'Computer Science', year: '2nd Year', section: 'Sec B', requestingUserId: 'fac_alloc' });
  assert.strictEqual(res.students.length, 1);
  assert.strictEqual(res.students[0].uid, 'stu_a'); // excludes stu_ab (Sec AB) and stu_b (INST_B)!
});

// 3. Subjects & Study Materials Cross-Institution & Dept Scoping
await test('AuthZ: SubjectService enforces fail-closed institution isolation and rejects client override', async () => {
  await assert.rejects(() => subjectService.deleteTeacherSubjectAssignment({ callerUid: 'dir_a', assignmentId: 'tsa_b' }), (e) => e.statusCode === 403);
  await assert.rejects(() => subjectService.createSubject({ callerUid: 'dir_a', name: 'Bad', department: 'Computer Science', year: '2nd Year', institution: 'INST_B' }), (e) => e.statusCode === 403);
  await assert.rejects(() => subjectService.createSubject({ callerUid: 'dir_no_inst', name: 'NoInst', department: 'Computer Science', year: '2nd Year' }), (e) => e.statusCode === 403);
  await assert.rejects(() => subjectService.assignTeacherToSubject({ callerUid: 'dir_a', teacherUid: 'fac_b', subjectId: 'sub_a' }), (e) => e.statusCode === 403);

  const sameRes = await subjectService.deleteTeacherSubjectAssignment({ callerUid: 'dir_b', assignmentId: 'tsa_b' });
  assert.strictEqual(sameRes.success, true);
});

await test('AuthZ: StudyMaterialService enforces dept check for non-owner faculty and inst check for Directors', async () => {
  await assert.rejects(() => studyMaterialService.getStudyMaterialById({ callerUid: 'fac_ece', materialId: 'mat_a_cs' }), (e) => e.statusCode === 403);
  await assert.rejects(() => studyMaterialService.getStudyMaterialById({ callerUid: 'fac_b', materialId: 'mat_a_cs' }), (e) => e.statusCode === 403);
  await assert.rejects(() => studyMaterialService.getStudyMaterialById({ callerUid: 'dir_a', materialId: 'mat_no_inst' }), (e) => e.statusCode === 403);
  await assert.rejects(() => studyMaterialService.setPublishStatus({ callerUid: 'dir_a', materialId: 'mat_b_cs', isPublished: false }), (e) => e.statusCode === 403);
  await assert.rejects(() => studyMaterialService.deleteStudyMaterial({ callerUid: 'dir_a', materialId: 'mat_b_cs' }), (e) => e.statusCode === 403);

  // Legitimate same-inst Director and same-dept faculty succeed
  const okMat = await studyMaterialService.getStudyMaterialById({ callerUid: 'fac_zero', materialId: 'mat_a_cs' });
  assert.strictEqual(okMat.id, 'mat_a_cs');
  const okDir = await studyMaterialService.setPublishStatus({ callerUid: 'dir_b', materialId: 'mat_b_cs', isPublished: false });
  assert.strictEqual(okDir.isPublished, false);
});

// 4. HTTP Layer Tests (P0.1 CORS PATCH, Helmet, JSON errors, OAuth role check, Rate limit)
const server = app.listen(0);
try {
  await test('HTTP P0.1: CORS preflight allows PATCH from authorized origin and blocks unauthorized origin', async () => {
    const okPre = await httpRequest(server, {
      method: 'OPTIONS',
      path: '/api/study-materials/mat_a_cs/publish',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'Authorization,Content-Type'
      }
    });
    assert.strictEqual(okPre.status, 204);
    assert.ok(String(okPre.headers['access-control-allow-methods'] || '').includes('PATCH'));
    assert.strictEqual(okPre.headers['x-content-type-options'], 'nosniff');

    const badOrigin = await httpRequest(server, {
      method: 'GET',
      path: '/api/health',
      headers: { Origin: 'https://evil.example.com' }
    });
    assert.strictEqual(badOrigin.status, 403);
    assert.strictEqual(badOrigin.json?.code, 'CORS_FORBIDDEN');
  });

  await test('HTTP P0.1: Malformed JSON returns 400 JSON (no HTML stack trace); >1MB returns 413', async () => {
    const badJson = await httpRequest(server, {
      method: 'POST',
      path: '/api/announcements',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dir-a' },
      body: '{invalid-json'
    });
    assert.strictEqual(badJson.status, 400);
    assert.strictEqual(badJson.json?.code, 'INVALID_JSON');

    const bigBody = JSON.stringify({ data: 'x'.repeat(1100 * 1024) });
    const tooLarge = await httpRequest(server, {
      method: 'POST',
      path: '/api/announcements',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-dir-a' },
      body: bigBody
    });
    assert.strictEqual(tooLarge.status, 413);
    assert.strictEqual(tooLarge.json?.code, 'PAYLOAD_TOO_LARGE');
  });

  await test('HTTP P0.3: GET /api/storage/google/auth-url allows active faculty with institution and rejects student/pending/missing-inst', async () => {
    const stuRes = await httpRequest(server, { path: '/api/storage/google/auth-url', headers: { Authorization: 'Bearer tok-stu-a' } });
    assert.strictEqual(stuRes.status, 403);
    assert.strictEqual(stuRes.json?.code, 'FORBIDDEN_ROLE');

    const pendRes = await httpRequest(server, { path: '/api/storage/google/auth-url', headers: { Authorization: 'Bearer tok-fac-pending' } });
    assert.strictEqual(pendRes.status, 403);
    assert.strictEqual(pendRes.json?.code, 'ACCOUNT_INACTIVE');

    const noInstRes = await httpRequest(server, { path: '/api/storage/google/auth-url', headers: { Authorization: 'Bearer tok-fac-no-inst' } });
    assert.strictEqual(noInstRes.status, 403);
    assert.strictEqual(noInstRes.json?.code, 'MISSING_INSTITUTION');

    const okRes = await httpRequest(server, { path: '/api/storage/google/auth-url', headers: { Authorization: 'Bearer tok-fac-alloc' } });
    assert.strictEqual(okRes.status, 200);
    assert.strictEqual(okRes.json?.success, true);
    assert.ok(okRes.json?.url?.includes('accounts.google.com'));
  });

  await test('HTTP P0.1: Rate limiter enforces 429 RATE_LIMIT_EXCEEDED after burst', async () => {
    let saw429 = false;
    for (let i = 0; i < 20; i++) {
      const r = await httpRequest(server, { path: '/api/auth/verify' });
      if (r.status === 429) {
        saw429 = true;
        assert.strictEqual(r.json?.code, 'RATE_LIMIT_EXCEEDED');
        break;
      }
    }
    assert.strictEqual(saw429, true, 'Expected rate limiter to trigger 429');
  });
} finally {
  server.close();
  setCustomAuthService(null);
}

console.log('\n======================================================');
console.log(` RESULTS: ${passed} passed, ${failed} failed`);
console.log('======================================================\n');

if (failed > 0) process.exit(1);
