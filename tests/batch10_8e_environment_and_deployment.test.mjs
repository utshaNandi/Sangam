import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  classifyFirebaseTarget,
  warnIfLocalDevTargetsProduction,
  DEMO_PROJECT_ID
} from '../src/firebase/localDevSafety.js';
import {
  assertValidDemoBackendConfig
} from '../server/config/firebaseAdmin.js';
import {
  validateKey,
  encrypt,
  decrypt
} from '../server/services/encryptionService.js';
import {
  verifyCronSecretHeader
} from '../server/routes/studyMaterialRoutes.js';
import {
  MAX_UPLOAD_SIZE_BYTES,
  DEFAULT_UPLOAD_CHUNK_BYTES
} from '../server/config/uploadLimits.js';

const ROOT = process.cwd();

test('10.8E-1: classifyFirebaseTarget and warnIfLocalDevTargetsProduction detect prod targets without breaking demo/emulator', () => {
  const demo = classifyFirebaseTarget({ projectId: DEMO_PROJECT_ID, useEmulators: true, demoMode: true, isDev: true });
  assert.equal(demo.kind, 'ISOLATED_DEMO');
  assert.equal(demo.safeForLocalMutations, true);

  const emu = classifyFirebaseTarget({ projectId: 'demo-sangam-test', useEmulators: true, demoMode: false, isDev: true });
  assert.equal(emu.kind, 'LOCAL_EMULATOR');
  assert.equal(emu.safeForLocalMutations, true);

  const warnings = [];
  const devProd = warnIfLocalDevTargetsProduction({
    projectId: 'sangam-30ac8',
    useEmulators: false,
    demoMode: false,
    isDev: true,
    logger: { warn: (m) => warnings.push(m) }
  });
  assert.equal(devProd.kind, 'DEV_POINTING_TO_PRODUCTION');
  assert.equal(devProd.safeForLocalMutations, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /LOCAL_READ_ONLY_MODE does NOT block/);

  const prod = warnIfLocalDevTargetsProduction({
    projectId: 'sangam-30ac8',
    useEmulators: false,
    demoMode: false,
    isDev: false,
    logger: { warn: (m) => warnings.push(m) }
  });
  assert.equal(prod, null);
  assert.equal(warnings.length, 1);
});

test('10.8E-2: Demo backend config fails closed on prod env, missing project, ADC, or conflicting project ID', () => {
  const valid = {
    SANGAM_DEMO_MODE: 'true',
    FIREBASE_PROJECT_ID: DEMO_PROJECT_ID,
    FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
  };
  assert.equal(assertValidDemoBackendConfig(valid).projectId, DEMO_PROJECT_ID);
  assert.throws(() => assertValidDemoBackendConfig({ ...valid, NODE_ENV: 'production' }), /forbidden in production/i);
  assert.throws(() => assertValidDemoBackendConfig({ ...valid, USE_LOCAL_ADC: 'true' }), /credentials must NOT be set/i);
  assert.throws(() => assertValidDemoBackendConfig({ ...valid, GOOGLE_CLOUD_PROJECT: 'sangam-30ac8' }), /Conflicting GOOGLE_CLOUD_PROJECT/i);
  assert.throws(() => assertValidDemoBackendConfig({ ...valid, FIREBASE_PROJECT_ID: 'sangam-30ac8' }), /requires exact/i);
});

test('10.8E-3: Encryption key validation fails closed on missing/invalid keys and preserves AES-256-GCM round-trip', () => {
  assert.throws(() => validateKey(''), /required/i);
  assert.throws(() => validateKey('short-key'), /Invalid TOKEN_ENCRYPTION_KEY/i);
  const k1 = 'a'.repeat(64);
  const k2 = 'b'.repeat(64);
  const cipher = encrypt('synthetic-refresh-token', k1);
  assert.equal(decrypt(cipher, k1), 'synthetic-refresh-token');
  assert.throws(() => decrypt(cipher, k2), /Decryption failed/i);
});

test('10.8E-4: verifyCronSecretHeader accepts Bearer CRON_SECRET and x-reconcile-secret, rejects missing/invalid/browser tokens', () => {
  const prevCron = process.env.CRON_SECRET;
  const prevRec = process.env.RECONCILE_CRON_SECRET;
  try {
    delete process.env.CRON_SECRET;
    delete process.env.RECONCILE_CRON_SECRET;
    assert.deepEqual(verifyCronSecretHeader({ headers: {} }), { authorized: false, reason: 'not_configured' });

    process.env.CRON_SECRET = 'synth-cron-secret-0123456789abcdef';
    process.env.RECONCILE_CRON_SECRET = 'synth-reconcile-secret-fedcba987654';

    assert.deepEqual(verifyCronSecretHeader({ headers: {} }), { authorized: false, reason: 'missing' });
    assert.deepEqual(verifyCronSecretHeader({ headers: { authorization: 'Bearer eyFakeBrowserJwt.payload.sig' } }), { authorized: false, reason: 'invalid' });
    assert.deepEqual(verifyCronSecretHeader({ headers: { 'x-reconcile-secret': 'wrong' } }), { authorized: false, reason: 'invalid' });
    assert.deepEqual(verifyCronSecretHeader({ headers: { authorization: 'Bearer synth-cron-secret-0123456789abcdef' } }), { authorized: true, reason: 'matched' });
    assert.deepEqual(verifyCronSecretHeader({ headers: { 'x-reconcile-secret': 'synth-reconcile-secret-fedcba987654' } }), { authorized: true, reason: 'matched' });
  } finally {
    if (prevCron === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = prevCron;
    if (prevRec === undefined) delete process.env.RECONCILE_CRON_SECRET; else process.env.RECONCILE_CRON_SECRET = prevRec;
  }
});

test('10.8E-5: Cron GET route, POST route, CORS headers, and 50 MiB upload constants contracts', () => {
  const routesSrc = fs.readFileSync(path.join(ROOT, 'server/routes/studyMaterialRoutes.js'), 'utf8');
  assert.match(routesSrc, /router\.post\('\/reconcile'/);
  assert.match(routesSrc, /router\.get\('\/reconcile\/cron'/);
  assert.match(routesSrc, /verifyCronSecretHeader\(req\)/);
  assert.match(routesSrc, /retryPendingCleanupBatch/);
  assert.match(routesSrc, /Cache-Control.*private, no-store/);

  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(serverSrc, /'X-Upload-Offset'/);
  assert.match(serverSrc, /'Range'/);
  assert.match(serverSrc, /exposedHeaders/);
  assert.match(serverSrc, /'Content-Range'/);

  assert.equal(MAX_UPLOAD_SIZE_BYTES, 52428800);
  assert.equal(DEFAULT_UPLOAD_CHUNK_BYTES, 3 * 1024 * 1024);

  const cronEx = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.cron.example.json'), 'utf8'));
  assert.equal(cronEx.crons[0].path, '/api/study-materials/reconcile/cron');
  const activeVercel = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
  assert.equal(activeVercel.crons, undefined, 'Cron must NOT be enabled in active vercel.json yet');
});

test('10.8E-6: firestore.rules locks down all 16 server-only collections including reconciliation_locks', () => {
  const rules = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8');
  const mustDeny = [
    'faculty_storage_integrations',
    'announcements',
    'oauth_states',
    'assignments',
    'submissions',
    'private_submission_file_refs',
    'drive_upload_sessions',
    'study_materials',
    'drive_folders',
    'upload_idempotency',
    'submission_idempotency',
    'subjects',
    'teacher_subject_assignments',
    'faculty_subject_folders',
    'reconciliation_locks'
  ];
  for (const col of mustDeny) {
    assert.match(rules, new RegExp(`match\\s+/${col}/\\{[^}]+\\}\\s*\\{[\\s\\S]*?allow read, write: if false;`), `Missing explicit deny for ${col}`);
  }
  assert.match(rules, /match \/submissions\/\{submissionId\}\/version_history\/\{versionId\} \{ allow read, write: if false; \}/);

  const indexes = JSON.parse(fs.readFileSync(path.join(ROOT, 'firestore.indexes.json'), 'utf8'));
  assert.equal(indexes.indexes.length, 9);
  const sigs = indexes.indexes.map((ix) => `${ix.collectionGroup}:${ix.fields.map((f) => `${f.fieldPath}:${f.order}`).join(',')}`);
  assert.equal(new Set(sigs).size, 9, 'Composite indexes must have zero duplicates');
});

test('10.8E-7: .gitignore blocks secrets, emulator data, partials, checkpoints, and dist bundle leaks zero server secrets', () => {
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  for (const pat of ['.env', '.env.local', '.emulator-data/', '*.part', '*_checkpoint/', 'batch10_*/', '*.pem', '*.key', '*serviceAccountKey*.json']) {
    assert.ok(gi.includes(pat), `.gitignore missing ${pat}`);
  }

  const distDir = path.join(ROOT, 'dist/assets');
  if (fs.existsSync(distDir)) {
    const jsFiles = fs.readdirSync(distDir).filter((f) => f.endsWith('.js'));
    for (const f of jsFiles) {
      const content = fs.readFileSync(path.join(distDir, f), 'utf8');
      for (const secretName of ['TOKEN_ENCRYPTION_KEY', 'FIREBASE_PRIVATE_KEY', 'GOOGLE_CLIENT_SECRET', 'RECONCILE_CRON_SECRET', 'FALLBACK_ENCRYPTION_KEYS', 'BEGIN PRIVATE KEY']) {
        assert.ok(!content.includes(secretName), `Bundle ${f} contains forbidden server identifier ${secretName}`);
      }
    }
  }
});
