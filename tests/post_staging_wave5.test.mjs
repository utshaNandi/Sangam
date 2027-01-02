import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

process.env.TOKEN_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');

const { GoogleDriveService } = await import('../server/services/googleDriveService.js');
const { DriveUploadSessionService } = await import('../server/services/driveUploadSessionService.js');
const { studyMaterialService } = await import('../server/services/studyMaterialService.js');
const { app } = await import('../server.js');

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
      async delete() {
        self._col(col).delete(id);
      }
    };
  }
  collection(name) {
    const self = this;
    const mkQ = (filters = []) => ({
      where: (f, o, v) => mkQ([...filters, { f, o, v }]),
      limit: (n) => ({
        ...mkQ(filters),
        async get() {
          const all = await mkQ(filters).get();
          const sliced = all.docs.slice(0, n);
          return { empty: sliced.length === 0, size: sliced.length, docs: sliced, forEach: (cb) => sliced.forEach(cb) };
        }
      }),
      async get() {
        const docs = [];
        for (const [id, raw] of self._col(name).entries()) {
          const ok = filters.every(({ f, o, v }) => (
            o === '==' ? raw[f] === v : (o === 'array-contains' ? Array.isArray(raw[f]) && raw[f].includes(v) : false)
          ));
          if (ok) docs.push({ id, exists: true, data: () => structuredClone(raw), ref: self._ref(name, id) });
        }
        return { empty: docs.length === 0, size: docs.length, docs, forEach: (cb) => docs.forEach(cb) };
      }
    });
    return {
      doc: (id) => self._ref(name, id),
      where: (f, o, v) => mkQ([{ f, o, v }]),
      limit: (n) => mkQ([]).limit(n),
      get: () => mkQ([]).get()
    };
  }
}

test('W5-1 (BE-013): listFilesInFolder retries transient 503 once via bounded driveFetch and never retries 401', async () => {
  const prevFetch = globalThis.fetch;
  const gds = new GoogleDriveService();
  let calls = 0;

  try {
    // Transient 503 followed by 200 succeeds on bounded retry
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) return new Response('temp error', { status: 503 });
      return new Response(JSON.stringify({
        files: [{ id: 'f1', name: 'Notes.pdf', mimeType: 'application/pdf', size: '100' }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const files = await gds.listFilesInFolder('fld_1', 'tok_1', { timeoutMs: 2000 });
    assert.equal(calls, 2, 'Idempotent listFilesInFolder GET must retry transient 503 once');
    assert.equal(files.length, 1);
    assert.equal(files[0].id, 'f1');

    // Permanent 401 must NOT retry
    calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return new Response('unauthorized', { status: 401 });
    };
    await assert.rejects(
      () => gds.listFilesInFolder('fld_1', 'tok_1', { timeoutMs: 2000 }),
      (e) => e.statusCode === 401 && e.code === 'GOOGLE_AUTH_REVOKED'
    );
    assert.equal(calls, 1, '401 must never retry');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('W5-2: driveUploadSessionService _putProviderChunk and _queryProviderStatus handle malformed JSON safely without leaking raw bytes', async () => {
  const prevFetch = globalThis.fetch;
  const svc = new DriveUploadSessionService({ customDb: new MemoryFirestore() });

  try {
    globalThis.fetch = async () => new Response('%PDF-1.5 RAW_PAYLOAD_SECRET', {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
    await assert.rejects(
      () => svc._putProviderChunk({
        sessionUri: 'https://example.invalid/upl',
        chunkBuffer: Buffer.from('%PDF-1.5\n'),
        startOffset: 0,
        totalSize: 9,
        mimeType: 'application/pdf'
      }),
      (e) => e.statusCode === 502 && e.code === 'DRIVE_INVALID_RESPONSE' && !e.message.includes('RAW_PAYLOAD_SECRET')
    );

    await assert.rejects(
      () => svc._queryProviderStatus({
        sessionUri: 'https://example.invalid/upl',
        totalSize: 9
      }),
      (e) => e.statusCode === 502 && e.code === 'DRIVE_INVALID_RESPONSE' && !e.message.includes('RAW_PAYLOAD_SECRET')
    );

    // Valid JSON missing id rejects cleanly
    globalThis.fetch = async () => new Response(JSON.stringify({ name: 'missing-id.pdf' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
    await assert.rejects(
      () => svc._queryProviderStatus({
        sessionUri: 'https://example.invalid/upl',
        totalSize: 9
      }),
      (e) => e.statusCode === 502 && e.code === 'DRIVE_UPLOAD_MISSING_ID'
    );
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('W5-3 (SEC-009): vercel.json sets safe Referrer-Policy and nosniff without breaking OAuth/Picker/rewrites', () => {
  const cfg = JSON.parse(fs.readFileSync(path.resolve('vercel.json'), 'utf8'));
  assert.ok(Array.isArray(cfg.rewrites) && cfg.rewrites.length >= 2);
  assert.equal(cfg.rewrites[0].source, '/api/:match*');
  assert.equal(cfg.rewrites[0].destination, '/api/index.js');
  const allHeaders = (cfg.headers || []).flatMap((h) => h.headers || []);
  const byKey = new Map(allHeaders.map((h) => [h.key.toLowerCase(), h.value]));
  assert.equal(byKey.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(byKey.get('x-content-type-options'), 'nosniff');
  assert.equal(byKey.has('content-security-policy'), false, 'Do not add restrictive CSP that could break Picker/OAuth/PDF previews');
  assert.notEqual(byKey.get('cross-origin-opener-policy'), 'same-origin', 'Do not break GIS OAuth popup');
});

test('W5-4: GET /api/study-materials/reconcile/cron enforces constant-time cron secret and denies unauthorized callers', async () => {
  const prevCronSecret = process.env.CRON_SECRET;
  const prevReconcileSecret = process.env.RECONCILE_CRON_SECRET;
  const db = new MemoryFirestore({ study_materials: {} });
  studyMaterialService.setTestDb(db);

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    process.env.CRON_SECRET = 'wave5_test_cron_secret_123456';
    delete process.env.RECONCILE_CRON_SECRET;

    const rMissing = await fetch(`http://127.0.0.1:${port}/api/study-materials/reconcile/cron`);
    assert.equal(rMissing.status, 401);

    const rWrong = await fetch(`http://127.0.0.1:${port}/api/study-materials/reconcile/cron`, {
      headers: { Authorization: 'Bearer wrong_secret' }
    });
    assert.equal(rWrong.status, 401);

    const rOk = await fetch(`http://127.0.0.1:${port}/api/study-materials/reconcile/cron`, {
      headers: { Authorization: 'Bearer wave5_test_cron_secret_123456' }
    });
    assert.equal(rOk.status, 200);
    const body = await rOk.json();
    assert.equal(body.success, true);
  } finally {
    server.closeAllConnections?.();
    server.close();
    studyMaterialService.setTestDb(null);
    if (prevCronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevCronSecret;
    if (prevReconcileSecret === undefined) delete process.env.RECONCILE_CRON_SECRET;
    else process.env.RECONCILE_CRON_SECRET = prevReconcileSecret;
  }
});

test('W5-5 (Wave 1-4 integration): getAssignmentsForUser serves Faculty, Student, and Director with strict role and institution isolation', async () => {
  const db = new MemoryFirestore({
    users: {
      t1: { uid: 't1', email: 't1@uem.edu', name: 'Prof T1', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' },
      d1: { uid: 'd1', email: 'd1@uem.edu', name: 'Dir', role: 'director', status: 'active', authorized: true, institution: 'UEMK' },
      s1: { uid: 's1', email: 's1@uem.edu', name: 'Stu A', role: 'student', status: 'active', authorized: true, institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A' }
    },
    authorized_staff: {
      't1@uem.edu': { email: 't1@uem.edu', role: 'faculty', status: 'active', authorized: true, institution: 'UEMK' },
      'd1@uem.edu': { email: 'd1@uem.edu', role: 'director', status: 'active', authorized: true, institution: 'UEMK' }
    },
    assignments: {
      a_t1_secA: { id: 'a_t1_secA', title: 'T1 SecA', teacherUid: 't1', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section A', dueDate: '2027-06-15' },
      a_t2_secB: { id: 'a_t2_secB', title: 'T2 SecB', teacherUid: 't2', institution: 'UEMK', department: 'Computer Science', year: '3rd Year', section: 'Section B', dueDate: '2027-06-15' },
      a_other_inst: { id: 'a_other_inst', title: 'Other Inst', teacherUid: 't1', institution: 'OTHER', department: 'Computer Science', year: '3rd Year', section: 'Section A', dueDate: '2027-06-15' }
    }
  });
  const gds = new GoogleDriveService();
  gds.getDb = () => db;

  const fac = await gds.getAssignmentsForUser('t1');
  assert.deepEqual(fac.map((a) => a.id), ['a_t1_secA'], 'Faculty must see only own same-institution assignments (validates DashboardHome reuse of getStudentAssignments)');

  const stu = await gds.getAssignmentsForUser('s1');
  assert.deepEqual(stu.map((a) => a.id), ['a_t1_secA'], 'Student must see only matching section & institution assignments');

  const dir = await gds.getAssignmentsForUser('d1');
  assert.deepEqual(dir.map((a) => a.id).sort(), ['a_t1_secA', 'a_t2_secB'], 'Director must see all same-institution assignments only');
});
