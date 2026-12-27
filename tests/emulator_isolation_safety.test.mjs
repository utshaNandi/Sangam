/**
 * Negative Safety Tests for Firebase Emulator Test Isolation
 *
 * Uses strictly mocked `fetchImpl` to prove unsafe configurations are rejected
 * BEFORE any network request, reset DELETE, or SDK initialization occurs.
 */

import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import {
  TEST_EMULATOR_PROJECT_ID,
  TEST_AUTH_EMULATOR_HOST,
  TEST_FIRESTORE_EMULATOR_HOST,
  assertSafeTestEmulatorConfig,
  configureIsolatedTestEmulatorEnv,
  assertSafeEmulatorResetUrl,
  clearIsolatedTestEmulators,
  assertSafeTempSandboxDir
} from './helpers/emulatorTestSafety.mjs';

let passed = 0;
let failed = 0;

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

const VALID_ENV = {
  NODE_ENV: 'test',
  TEST_MODE: 'true',
  SANGAM_TEST_EMULATOR_MODE: 'true',
  FIREBASE_PROJECT_ID: TEST_EMULATOR_PROJECT_ID,
  FIREBASE_AUTH_EMULATOR_HOST: TEST_AUTH_EMULATOR_HOST,
  FIRESTORE_EMULATOR_HOST: TEST_FIRESTORE_EMULATOR_HOST
};

console.log('\n=== Firebase Emulator Test Isolation Safety Tests ===\n');

await test('1. Accepts valid isolated test config (demo-sangam-test, 127.0.0.1:19099 / 18080)', () => {
  const res = assertSafeTestEmulatorConfig({
    projectId: TEST_EMULATOR_PROJECT_ID,
    authHost: TEST_AUTH_EMULATOR_HOST,
    firestoreHost: TEST_FIRESTORE_EMULATOR_HOST,
    requireAuth: true,
    env: VALID_ENV
  });
  assert.equal(res.projectId, 'demo-sangam-test');
  assert.equal(res.authPort, 19099);
  assert.equal(res.firestorePort, 18080);
});

await test('2. Rejects interactive demo project, production project, and unapproved projects', () => {
  for (const badProject of ['demo-sangam-local', 'sangam-30ac8', 'sangam-30ac8-test', 'random-project', '', '   ', null]) {
    assert.throws(
      () => assertSafeTestEmulatorConfig({
        projectId: badProject,
        authHost: TEST_AUTH_EMULATOR_HOST,
        firestoreHost: TEST_FIRESTORE_EMULATOR_HOST,
        requireAuth: true,
        env: { ...VALID_ENV, FIREBASE_PROJECT_ID: badProject }
      }),
      /TEST ISOLATION ERROR/,
      `Expected rejection for project '${badProject}'`
    );
  }
});

await test('3. Rejects interactive demo ports, normal dev ports, 0.0.0.0, remote hosts, and malformed hosts', () => {
  const badFsHosts = [
    '127.0.0.1:8080',
    '127.0.0.1:4000',
    '127.0.0.1:3002',
    '127.0.0.1:5174',
    '127.0.0.1:3001',
    '127.0.0.1:5173',
    'localhost:18080',
    '0.0.0.0:18080',
    '192.168.1.5:18080',
    'http://127.0.0.1:18080',
    '127.0.0.1:18081',
    '127.0.0.1',
    '',
    null
  ];
  for (const host of badFsHosts) {
    assert.throws(
      () => assertSafeTestEmulatorConfig({
        projectId: TEST_EMULATOR_PROJECT_ID,
        authHost: TEST_AUTH_EMULATOR_HOST,
        firestoreHost: host,
        requireAuth: true,
        env: VALID_ENV
      }),
      /TEST ISOLATION ERROR/,
      `Expected rejection for firestoreHost '${host}'`
    );
  }

  const badAuthHosts = [
    '127.0.0.1:9099',
    '127.0.0.1:8080',
    'localhost:19099',
    '0.0.0.0:19099',
    'example.com:19099',
    'http://127.0.0.1:19099',
    '127.0.0.1:19100',
    '',
    null
  ];
  for (const host of badAuthHosts) {
    assert.throws(
      () => assertSafeTestEmulatorConfig({
        projectId: TEST_EMULATOR_PROJECT_ID,
        authHost: host,
        firestoreHost: TEST_FIRESTORE_EMULATOR_HOST,
        requireAuth: true,
        env: VALID_ENV
      }),
      /TEST ISOLATION ERROR/,
      `Expected rejection for authHost '${host}'`
    );
  }
});

await test('4. Rejects production, demo mode, ADC, cloud env vars, and conflicting project IDs', () => {
  const badEnvs = [
    { ...VALID_ENV, NODE_ENV: 'production' },
    { ...VALID_ENV, VERCEL: '1' },
    { ...VALID_ENV, K_SERVICE: 'srv' },
    { ...VALID_ENV, GAE_SERVICE: 'app' },
    { ...VALID_ENV, SANGAM_DEMO_MODE: 'true' },
    { ...VALID_ENV, USE_LOCAL_ADC: 'true' },
    { ...VALID_ENV, GOOGLE_APPLICATION_CREDENTIALS: '/tmp/fake.json' },
    { ...VALID_ENV, FIREBASE_PRIVATE_KEY: 'fake' },
    { ...VALID_ENV, FIREBASE_CLIENT_EMAIL: 'fake@example.iam.gserviceaccount.com' },
    { ...VALID_ENV, GOOGLE_CLOUD_PROJECT: 'demo-sangam-local' },
    { ...VALID_ENV, GCLOUD_PROJECT: 'sangam-30ac8' },
    { ...VALID_ENV, VITE_FIREBASE_PROJECT_ID: 'unknown-proj' }
  ];
  for (const env of badEnvs) {
    assert.throws(
      () => configureIsolatedTestEmulatorEnv({ projectId: TEST_EMULATOR_PROJECT_ID, requireAuth: true, env }),
      /TEST ISOLATION ERROR/
    );
  }
});

await test('5. assertSafeEmulatorResetUrl and clearIsolatedTestEmulators make ZERO network calls on unsafe targets', async () => {
  let fetchCalls = 0;
  const spyFetch = async () => {
    fetchCalls++;
    throw new Error('UNEXPECTED NETWORK CALL');
  };

  const badUrls = [
    'http://127.0.0.1:9099/emulator/v1/projects/demo-sangam-local/accounts',
    'http://127.0.0.1:8080/emulator/v1/projects/demo-sangam-local/databases/(default)/documents',
    'http://127.0.0.1:19099/emulator/v1/projects/demo-sangam-local/accounts',
    'http://127.0.0.1:18080/emulator/v1/projects/demo-sangam-local/databases/(default)/documents',
    'http://127.0.0.1:18080/emulator/v1/projects/sangam-30ac8/databases/(default)/documents',
    'https://127.0.0.1:18080/emulator/v1/projects/demo-sangam-test/databases/(default)/documents',
    'http://localhost:18080/emulator/v1/projects/demo-sangam-test/databases/(default)/documents',
    'http://127.0.0.1:18080/emulator/v1/projects/demo-sangam-test/other',
    'not-a-url'
  ];
  for (const u of badUrls) {
    assert.throws(() => assertSafeEmulatorResetUrl(u, { env: VALID_ENV }), /TEST ISOLATION ERROR/, `URL: ${u}`);
  }

  for (const [proj, authH, fsH] of [
    ['demo-sangam-local', '127.0.0.1:19099', '127.0.0.1:18080'],
    ['sangam-30ac8', '127.0.0.1:19099', '127.0.0.1:18080'],
    ['demo-sangam-test', '127.0.0.1:9099', '127.0.0.1:18080'],
    ['demo-sangam-test', '127.0.0.1:19099', '127.0.0.1:8080']
  ]) {
    await assert.rejects(
      () => clearIsolatedTestEmulators({
        projectId: proj,
        clearAuth: true,
        clearFirestore: true,
        fetchImpl: spyFetch,
        env: { ...VALID_ENV, FIREBASE_AUTH_EMULATOR_HOST: authH, FIRESTORE_EMULATOR_HOST: fsH }
      }),
      /TEST ISOLATION ERROR/
    );
  }
  assert.equal(fetchCalls, 0, 'Unsafe targets must trigger ZERO fetch calls');

  // Safe mock call executes exact two DELETEs against 19099 and 18080 for demo-sangam-test
  const called = [];
  await clearIsolatedTestEmulators({
    projectId: TEST_EMULATOR_PROJECT_ID,
    clearAuth: true,
    clearFirestore: true,
    env: VALID_ENV,
    fetchImpl: async (url, opts) => {
      called.push(`${opts.method} ${url}`);
      return { ok: true, status: 200 };
    }
  });
  assert.deepEqual(called, [
    'DELETE http://127.0.0.1:19099/emulator/v1/projects/demo-sangam-test/accounts',
    'DELETE http://127.0.0.1:18080/emulator/v1/projects/demo-sangam-test/databases/(default)/documents'
  ]);
});

await test('6. assertSafeTempSandboxDir rejects interactive .emulator-data and non-temp directories', () => {
  assert.throws(() => assertSafeTempSandboxDir(path.resolve('.emulator-data')), /TEST ISOLATION ERROR/);
  assert.throws(() => assertSafeTempSandboxDir(path.resolve('.emulator-data/mock-drive')), /TEST ISOLATION ERROR/);
  assert.throws(() => assertSafeTempSandboxDir(path.resolve('src')), /TEST ISOLATION ERROR/);
  const okDir = path.join(os.tmpdir(), 'sangam-test-sandbox-check');
  assert.equal(assertSafeTempSandboxDir(okDir), path.resolve(okDir));
});

await test('7. Shared seed/reset cores reject unsafe targets in test mode with ZERO network calls', async () => {
  const { seedDemoDatasetIntoTargets } = await import('../scripts/seed_demo_data.mjs');
  const { resetDemoDatasetForTargets } = await import('../scripts/reset_demo_data.mjs');
  const { DEFAULT_MOCK_DRIVE_ROOT } = await import('../scripts/demo_drive_adapter.mjs');

  let calls = 0;
  const spyFetch = async () => {
    calls++;
    throw new Error('UNEXPECTED NETWORK CALL');
  };
  const tmpDrive = path.join(os.tmpdir(), 'sangam-safety-noop-drive');

  // Direct test-mode calls must reject demo-sangam-local, sangam-30ac8, interactive ports, and .emulator-data
  await assert.rejects(
    () => seedDemoDatasetIntoTargets({ auth: {}, db: {}, projectId: 'demo-sangam-local', env: VALID_ENV, mockDriveRoot: tmpDrive }),
    /TEST ISOLATION ERROR/
  );
  await assert.rejects(
    () => seedDemoDatasetIntoTargets({ auth: {}, db: {}, projectId: 'sangam-30ac8', env: VALID_ENV, mockDriveRoot: tmpDrive }),
    /TEST ISOLATION ERROR/
  );
  await assert.rejects(
    () => seedDemoDatasetIntoTargets({ auth: {}, db: {}, projectId: TEST_EMULATOR_PROJECT_ID, env: VALID_ENV, mockDriveRoot: DEFAULT_MOCK_DRIVE_ROOT }),
    /TEST ISOLATION ERROR/
  );
  await assert.rejects(
    () => resetDemoDatasetForTargets({
      projectId: 'demo-sangam-local',
      authEmulatorHost: TEST_AUTH_EMULATOR_HOST,
      firestoreEmulatorHost: TEST_FIRESTORE_EMULATOR_HOST,
      env: VALID_ENV,
      mockDriveRoot: tmpDrive,
      fetchImpl: spyFetch
    }),
    /TEST ISOLATION ERROR/
  );
  await assert.rejects(
    () => resetDemoDatasetForTargets({
      projectId: TEST_EMULATOR_PROJECT_ID,
      authEmulatorHost: '127.0.0.1:9099',
      firestoreEmulatorHost: '127.0.0.1:8080',
      env: VALID_ENV,
      mockDriveRoot: tmpDrive,
      fetchImpl: spyFetch
    }),
    /TEST ISOLATION ERROR/
  );
  await assert.rejects(
    () => resetDemoDatasetForTargets({
      projectId: TEST_EMULATOR_PROJECT_ID,
      authEmulatorHost: TEST_AUTH_EMULATOR_HOST,
      firestoreEmulatorHost: TEST_FIRESTORE_EMULATOR_HOST,
      env: VALID_ENV,
      mockDriveRoot: DEFAULT_MOCK_DRIVE_ROOT,
      fetchImpl: spyFetch,
      allowDefaultExportDelete: true
    }),
    /TEST ISOLATION ERROR/
  );
  assert.equal(calls, 0, 'Unsafe seed/reset core calls must execute ZERO network requests');
});

await test('8. firebaseAdmin.js fails closed when SANGAM_TEST_EMULATOR_MODE is paired with unsafe env', async () => {
  const { execFileSync } = await import('node:child_process');
  const unsafeCases = [
    { FIREBASE_PROJECT_ID: 'demo-sangam-local', FIRESTORE_EMULATOR_HOST: '127.0.0.1:18080' },
    { FIREBASE_PROJECT_ID: 'sangam-30ac8', FIRESTORE_EMULATOR_HOST: '127.0.0.1:18080' },
    { FIREBASE_PROJECT_ID: 'demo-sangam-test', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' },
    { FIREBASE_PROJECT_ID: 'demo-sangam-test', FIRESTORE_EMULATOR_HOST: '127.0.0.1:18080', GOOGLE_APPLICATION_CREDENTIALS: '/tmp/fake.json' },
    { FIREBASE_PROJECT_ID: 'demo-sangam-test', FIRESTORE_EMULATOR_HOST: '127.0.0.1:18080', USE_LOCAL_ADC: 'true' },
    { FIREBASE_PROJECT_ID: 'demo-sangam-test', FIRESTORE_EMULATOR_HOST: '127.0.0.1:18080', SANGAM_DEMO_MODE: 'true' }
  ];
  for (const extra of unsafeCases) {
    assert.throws(
      () => execFileSync(
        process.execPath,
        ['--input-type=module', '-e', "import { getProjectId } from './server/config/firebaseAdmin.js'; getProjectId();"],
        {
          cwd: process.cwd(),
          env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, NODE_ENV: 'test', SANGAM_TEST_EMULATOR_MODE: 'true', ...extra },
          stdio: 'pipe'
        }
      ),
      /TEST ISOLATION ERROR|DEMO ISOLATION ERROR/
    );
  }
});

console.log(`\nISOLATION SAFETY RESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
