/**
 * Batch F1 / F1.1 — Frontend Demo Mode Production Isolation & Safety Tests
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';

import {
  DEMO_CONFIG,
  DEMO_PROJECT_ID,
  DEMO_FRONTEND_PORT,
  DEMO_BACKEND_PORT,
  assertSafeDemoConfig
} from '../src/firebase/demoConfig.js';

import {
  parseLoopbackEmulatorHost,
  assertLoopbackDemoApiUrl,
  isExplicitFrontendDemoEnv,
  validateFrontendDemoConfig,
  verifyDemoBackendIdentity
} from '../src/firebase/demoGuard.js';

// FD-050: Import firebaseAdmin.js under isolated offline flags so dotenv NEVER reads .env/.env.local
// into the test process or leaks developer/production values into subsequent tests.
const _origEnvSnapshot = { ...process.env };
process.env.NODE_ENV = 'test';
process.env.SANGAM_TEST_EMULATOR_MODE = 'true';
const {
  DEMO_PROJECT_ID: BACKEND_DEMO_PROJECT_ID,
  assertValidDemoBackendConfig,
  isVerifiedDemoMode
} = await import('../server/config/firebaseAdmin.js');
for (const key of Object.keys(process.env)) {
  if (!(key in _origEnvSnapshot)) delete process.env[key];
}
Object.assign(process.env, _origEnvSnapshot);

const ENV_KEYS_CLEARED_FOR_CLEAN_DEMO_VITE = [
  'VITE_FIREBASE_PROJECT_ID',
  'VITE_FIREBASE_API_KEY',
  'VITE_AUTH_EMULATOR_HOST',
  'VITE_FIRESTORE_EMULATOR_HOST',
  'VITE_API_BASE_URL',
  'VITE_DEV_API_PROXY_TARGET'
];

async function withCleanViteDemoEnv(fn) {
  const saved = {};
  for (const k of ENV_KEYS_CLEARED_FOR_CLEAN_DEMO_VITE) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of ENV_KEYS_CLEARED_FOR_CLEAN_DEMO_VITE) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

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

const VALID_CLIENT_ENV = {
  PROD: false,
  DEV: true,
  MODE: 'frontend-demo',
  NODE_ENV: 'development',
  VITE_SANGAM_DEMO_MODE: 'true',
  VITE_USE_EMULATORS: 'true',
  VITE_FIREBASE_API_KEY: 'demo-api-key',
  VITE_FIREBASE_PROJECT_ID: DEMO_PROJECT_ID,
  VITE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  VITE_FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  VITE_API_BASE_URL: '',
  VITE_DEV_API_PROXY_TARGET: 'http://127.0.0.1:3002'
};

const VALID_BACKEND_ENV = {
  NODE_ENV: 'development',
  SANGAM_DEMO_MODE: 'true',
  FIREBASE_PROJECT_ID: BACKEND_DEMO_PROJECT_ID,
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
};

console.log('\n=== Batch F1.1 Demo Isolation Safety Tests ===\n');

await test('1. DEMO_CONFIG is frozen, synthetic, and bound to dedicated demo ports (5174/3002/9099/8080/4000)', () => {
  assert.equal(Object.isFrozen(DEMO_CONFIG), true);
  assertSafeDemoConfig(DEMO_CONFIG);
  assert.equal(DEMO_PROJECT_ID, 'demo-sangam-local');
  assert.equal(DEMO_FRONTEND_PORT, 5174);
  assert.equal(DEMO_BACKEND_PORT, 3002);
  assert.equal(DEMO_CONFIG.backendOrigin, 'http://127.0.0.1:3002');
  assert.equal(DEMO_CONFIG.authEmulatorHost, '127.0.0.1:9099');
  assert.equal(DEMO_CONFIG.firestoreEmulatorHost, '127.0.0.1:8080');
  assert.equal(DEMO_CONFIG.emulatorUiHost, '127.0.0.1:4000');
});

await test('2. assertSafeDemoConfig rejects real credentials, prod IDs, prod URLs, and normal dev ports', () => {
  const badConfigs = [
    { ...DEMO_CONFIG, projectId: 'sangam-30ac8' },
    { ...DEMO_CONFIG, apiKey: 'AIzaSyFakeRealLookingKey123456' },
    { ...DEMO_CONFIG, apiKey: 'custom-api-key' },
    { ...DEMO_CONFIG, authDomain: 'sangam-30ac8.firebaseapp.com' },
    { ...DEMO_CONFIG, storageBucket: 'sangam-30ac8.appspot.com' },
    { ...DEMO_CONFIG, backendOrigin: 'https://esangam.vercel.app' },
    { ...DEMO_CONFIG, apiBaseUrl: 'https://esangam.vercel.app' },
    { ...DEMO_CONFIG, frontendPort: 5173 },
    { ...DEMO_CONFIG, backendPort: 3001 },
    { ...DEMO_CONFIG, frontendHost: '0.0.0.0' },
    { ...DEMO_CONFIG, backendHost: '0.0.0.0' },
    { ...DEMO_CONFIG, authEmulatorHost: '0.0.0.0:9099' },
    { ...DEMO_CONFIG, firestoreEmulatorHost: 'firestore.googleapis.com:443' },
    { ...DEMO_CONFIG, emulatorUiHost: '0.0.0.0:4000' },
    { ...DEMO_CONFIG, messagingSenderId: 'client_secret_value' },
    { ...DEMO_CONFIG, appId: 'BEGIN PRIVATE KEY' }
  ];
  for (const cfg of badConfigs) {
    assert.throws(() => assertSafeDemoConfig(cfg), /DEMO ISOLATION ERROR/);
  }
});

await test('3. Public repo protection: .env.frontend-demo removed and .gitignore keeps .env.* ignored', () => {
  assert.equal(fs.existsSync(path.join(process.cwd(), '.env.frontend-demo')), false);
  const gitignore = fs.readFileSync(path.join(process.cwd(), '.gitignore'), 'utf8');
  assert.match(gitignore, /^\.env$/m);
  assert.match(gitignore, /^\.env\.\*$/m);
  assert.match(gitignore, /^\.env\.local$/m);
  assert.equal(gitignore.includes('!.env.frontend-demo'), false);
});

await test('4. Single env var in normal dev cannot activate frontend-demo mode', () => {
  assert.equal(isExplicitFrontendDemoEnv(VALID_CLIENT_ENV), true);
  const partialCases = [
    { ...VALID_CLIENT_ENV, MODE: 'development' },
    { ...VALID_CLIENT_ENV, VITE_SANGAM_DEMO_MODE: undefined },
    { ...VALID_CLIENT_ENV, VITE_USE_EMULATORS: undefined },
    { ...VALID_CLIENT_ENV, DEV: false },
    { ...VALID_CLIENT_ENV, PROD: true },
    { ...VALID_CLIENT_ENV, NODE_ENV: 'production' },
    { DEV: true, MODE: 'development', VITE_USE_EMULATORS: 'true' },
    { DEV: true, MODE: 'development', VITE_SANGAM_DEMO_MODE: 'true' }
  ];
  for (const env of partialCases) {
    assert.equal(isExplicitFrontendDemoEnv(env), false);
  }
});

await test('5. Client demo config validates multi-flag env and rejects prod IDs, real API keys, normal port 3001, and prod URLs', () => {
  const res = validateFrontendDemoConfig(VALID_CLIENT_ENV);
  assert.equal(res.projectId, 'demo-sangam-local');
  assert.equal(res.authUrl, 'http://127.0.0.1:9099');
  assert.equal(res.firestoreHost, '127.0.0.1');
  assert.equal(res.firestorePort, 8080);

  for (const badId of ['', 'sangam-30ac8', 'sangam-30ac8-test', 'demo-other']) {
    assert.throws(
      () => validateFrontendDemoConfig({ ...VALID_CLIENT_ENV, VITE_FIREBASE_PROJECT_ID: badId }),
      /DEMO ISOLATION ERROR/
    );
  }
  assert.throws(
    () => validateFrontendDemoConfig({ ...VALID_CLIENT_ENV, VITE_FIREBASE_API_KEY: 'AIzaSyFakeKey' }),
    /DEMO ISOLATION ERROR/
  );
  assert.throws(
    () => validateFrontendDemoConfig({ ...VALID_CLIENT_ENV, MODE: 'development' }),
    /DEMO ISOLATION ERROR/
  );
  assert.throws(
    () => validateFrontendDemoConfig({ ...VALID_CLIENT_ENV, VITE_SANGAM_DEMO_MODE: 'false' }),
    /DEMO ISOLATION ERROR/
  );
  assert.throws(
    () => validateFrontendDemoConfig({ ...VALID_CLIENT_ENV, VITE_USE_EMULATORS: 'false' }),
    /DEMO ISOLATION ERROR/
  );
  for (const badHost of ['', '0.0.0.0:9099', '192.168.1.10:9099', 'http://127.0.0.1:9099', 'esangam.vercel.app:443', '127.0.0.1']) {
    assert.throws(() => parseLoopbackEmulatorHost(badHost, 'AUTH'), /DEMO ISOLATION ERROR/);
  }
  for (const badUrl of ['https://esangam.vercel.app', 'http://127.0.0.1:3001', 'http://localhost:3001', 'http://0.0.0.0:3002']) {
    assert.throws(() => assertLoopbackDemoApiUrl(badUrl, 'VITE_DEV_API_PROXY_TARGET'), /DEMO ISOLATION ERROR/);
    assert.throws(
      () => validateFrontendDemoConfig({ ...VALID_CLIENT_ENV, VITE_DEV_API_PROXY_TARGET: badUrl }),
      /DEMO ISOLATION ERROR/
    );
    assert.throws(
      () => validateFrontendDemoConfig({ ...VALID_CLIENT_ENV, VITE_API_BASE_URL: badUrl }),
      /DEMO ISOLATION ERROR/
    );
  }
  assert.throws(() => validateFrontendDemoConfig({ ...VALID_CLIENT_ENV, PROD: true }), /DEMO ISOLATION ERROR/);
  assert.throws(() => validateFrontendDemoConfig({ ...VALID_CLIENT_ENV, NODE_ENV: 'production' }), /DEMO ISOLATION ERROR/);
});

await test('6. verifyDemoBackendIdentity accepts ONLY verified demo-sangam-local backend on port 3002', async () => {
  const okFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      status: 'healthy',
      demoMode: true,
      projectId: 'demo-sangam-local',
      authMode: 'local_demo_emulator'
    })
  });
  const ok = await verifyDemoBackendIdentity('http://127.0.0.1:3002', okFetch);
  assert.deepEqual(ok, { ok: true, projectId: 'demo-sangam-local', authMode: 'local_demo_emulator' });

  // Normal dev backend port 3001 rejected even without network call
  await assert.rejects(
    () => verifyDemoBackendIdentity('http://127.0.0.1:3001', okFetch),
    /DEMO ISOLATION ERROR/
  );

  // Non-demo backend listening on port 3002 MUST be rejected
  const fakeResponses = [
    { status: 'healthy', demoMode: false, projectId: 'sangam-30ac8', authMode: 'local_impersonated_adc' },
    { status: 'healthy', demoMode: true, projectId: 'sangam-30ac8', authMode: 'local_demo_emulator' },
    { status: 'healthy', demoMode: true, projectId: 'demo-sangam-local', authMode: 'local_impersonated_adc' },
    { status: 'healthy', projectId: 'demo-sangam-local', authMode: 'local_demo_emulator' },
    { status: 'degraded', demoMode: true, projectId: 'demo-sangam-local', authMode: 'local_demo_emulator' }
  ];
  for (const payload of fakeResponses) {
    await assert.rejects(
      () => verifyDemoBackendIdentity('http://127.0.0.1:3002', async () => ({
        ok: true,
        status: 200,
        json: async () => payload
      })),
      /NOT a verified demo backend/
    );
  }

  // Unreachable backend fails closed
  await assert.rejects(
    () => verifyDemoBackendIdentity('http://127.0.0.1:3002', async () => { throw new Error('ECONNREFUSED'); }),
    /Cannot reach demo backend/
  );
  // HTTP 500 fails closed
  await assert.rejects(
    () => verifyDemoBackendIdentity('http://127.0.0.1:3002', async () => ({ ok: false, status: 500 })),
    /health probe failed/
  );
});

await test('7. Backend demo config rejects prod mode, missing emulators, conflicting projects, and cloud/ADC creds', () => {
  const out = assertValidDemoBackendConfig(VALID_BACKEND_ENV);
  assert.equal(out.projectId, 'demo-sangam-local');
  assert.equal(isVerifiedDemoMode(VALID_BACKEND_ENV), true);

  const badCases = [
    { ...VALID_BACKEND_ENV, NODE_ENV: 'production' },
    { ...VALID_BACKEND_ENV, VERCEL: '1' },
    { ...VALID_BACKEND_ENV, SANGAM_DEMO_MODE: 'false' },
    { ...VALID_BACKEND_ENV, FIREBASE_PROJECT_ID: 'sangam-30ac8' },
    { ...VALID_BACKEND_ENV, GOOGLE_CLOUD_PROJECT: 'sangam-30ac8' },
    { ...VALID_BACKEND_ENV, GCLOUD_PROJECT: 'sangam-30ac8' },
    { ...VALID_BACKEND_ENV, VITE_FIREBASE_PROJECT_ID: 'sangam-30ac8' },
    { ...VALID_BACKEND_ENV, FIREBASE_AUTH_EMULATOR_HOST: '' },
    { ...VALID_BACKEND_ENV, FIRESTORE_EMULATOR_HOST: '' },
    { ...VALID_BACKEND_ENV, FIREBASE_AUTH_EMULATOR_HOST: '0.0.0.0:9099' },
    { ...VALID_BACKEND_ENV, FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443' },
    { ...VALID_BACKEND_ENV, GOOGLE_APPLICATION_CREDENTIALS: '/tmp/key.json' },
    { ...VALID_BACKEND_ENV, USE_LOCAL_ADC: 'true' },
    { ...VALID_BACKEND_ENV, FIREBASE_PRIVATE_KEY: 'fake' },
    { ...VALID_BACKEND_ENV, FIREBASE_CLIENT_EMAIL: 'sa@example.iam.gserviceaccount.com' }
  ];
  for (const env of badCases) {
    assert.equal(isVerifiedDemoMode(env), false);
    assert.throws(() => assertValidDemoBackendConfig(env), /DEMO ISOLATION ERROR/);
  }
});

await test('8. Backend getFirebaseAdmin() in SANGAM_DEMO_MODE=true uses offline demo project and rejects sangam-30ac8', () => {
  const adminUrl = pathToFileURL(path.join(process.cwd(), 'server', 'config', 'firebaseAdmin.js')).href;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { getFirebaseAdmin, getFirebaseAdminMetadata } from '${adminUrl}';
    const app = getFirebaseAdmin();
    console.log(JSON.stringify({ projectId: app.options.projectId, meta: getFirebaseAdminMetadata() }));
  `], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      SYSTEMROOT: process.env.SYSTEMROOT,
      NODE_ENV: 'development',
      SANGAM_DEMO_MODE: 'true',
      FIREBASE_PROJECT_ID: 'demo-sangam-local',
      FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
    },
    encoding: 'utf8'
  });
  const parsed = JSON.parse(out.trim());
  assert.equal(parsed.projectId, 'demo-sangam-local');
  assert.equal(parsed.meta.authMode, 'local_demo_emulator');

  assert.throws(() => {
    execFileSync(process.execPath, ['--input-type=module', '-e', `import { getFirebaseAdmin } from '${adminUrl}'; getFirebaseAdmin();`], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        NODE_ENV: 'development',
        SANGAM_DEMO_MODE: 'true',
        FIREBASE_PROJECT_ID: 'sangam-30ac8',
        FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
      },
      stdio: 'pipe'
    });
  });

  assert.throws(() => {
    execFileSync(process.execPath, ['--input-type=module', '-e', `import { getFirebaseAdmin } from '${adminUrl}'; getFirebaseAdmin();`], {
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        NODE_ENV: 'development',
        SANGAM_DEMO_MODE: 'true',
        FIREBASE_PROJECT_ID: 'demo-sangam-local',
        GOOGLE_CLOUD_PROJECT: 'sangam-30ac8',
        FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
      },
      stdio: 'pipe'
    });
  });
});

await test('9. server.js ignores .env.local in demo mode, restricts CORS to 5174, reports demoMode=true on /api/health, and rejects non-loopback BIND_HOST', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sangam-f11-'));
  try {
    fs.writeFileSync(
      path.join(tempDir, '.env.local'),
      'SENTINEL_LOCAL_SECRET=MUST_NOT_LOAD\nUSE_LOCAL_ADC=true\nFIREBASE_PROJECT_ID=sangam-30ac8\n',
      'utf8'
    );
    const serverUrl = pathToFileURL(path.join(process.cwd(), 'server.js')).href;
    const adminUrl = pathToFileURL(path.join(process.cwd(), 'server', 'config', 'firebaseAdmin.js')).href;
    const probeScript = `
      import { getFirebaseAdmin } from '${adminUrl}';
      import { app, allowedOrigins } from '${serverUrl}';
      getFirebaseAdmin();
      const srv = app.listen(0, '127.0.0.1');
      await new Promise((r) => srv.once('listening', r));
      const { port } = srv.address();
      const res = await fetch('http://127.0.0.1:' + port + '/api/health');
      const health = await res.json();
      await new Promise((r) => srv.close(r));
      console.log(JSON.stringify({
        sentinelLoaded: Boolean(process.env.SENTINEL_LOCAL_SECRET),
        adcLoaded: Boolean(process.env.USE_LOCAL_ADC),
        allowedOrigins,
        health
      }));
    `;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
      cwd: tempDir,
      env: {
        PATH: process.env.PATH,
        SYSTEMROOT: process.env.SYSTEMROOT,
        NODE_ENV: 'test',
        SANGAM_DEMO_MODE: 'true',
        FIREBASE_PROJECT_ID: 'demo-sangam-local',
        FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
      },
      encoding: 'utf8'
    });
    const lastLine = out.trim().split(/\r?\n/).pop();
    const parsed = JSON.parse(lastLine);
    assert.equal(parsed.sentinelLoaded, false);
    assert.equal(parsed.adcLoaded, false);
    assert.deepEqual(parsed.allowedOrigins, ['http://localhost:5174', 'http://127.0.0.1:5174']);
    assert.equal(parsed.health.demoMode, true);
    assert.equal(parsed.health.projectId, 'demo-sangam-local');
    assert.equal(parsed.health.authMode, 'local_demo_emulator');

    // Non-loopback BIND_HOST rejected in demo mode
    assert.throws(() => {
      execFileSync(process.execPath, ['--input-type=module', '-e', `import '${serverUrl}';`], {
        cwd: tempDir,
        env: {
          PATH: process.env.PATH,
          SYSTEMROOT: process.env.SYSTEMROOT,
          NODE_ENV: 'test',
          SANGAM_DEMO_MODE: 'true',
          BIND_HOST: '0.0.0.0',
          FIREBASE_PROJECT_ID: 'demo-sangam-local',
          FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
        },
        stdio: 'pipe'
      });
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

await test('10. vite.config.js uses dedicated 5174/3002, attaches backend gate plugin, blocks build/3001/prod, and preserves normal dev', async () => {
  const { default: viteConfigFn } = await import('../vite.config.js');
  const demoCfg = await withCleanViteDemoEnv(() => viteConfigFn({ mode: 'frontend-demo', command: 'serve' }));
  assert.equal(demoCfg.envDir, false);
  assert.equal(demoCfg.server.host, '127.0.0.1');
  assert.equal(demoCfg.server.port, 5174);
  assert.equal(demoCfg.server.strictPort, true);
  assert.equal(demoCfg.server.proxy['/api'].target, 'http://127.0.0.1:3002');
  assert.equal(demoCfg.define['import.meta.env.VITE_SANGAM_DEMO_MODE'], '"true"');
  assert.equal(demoCfg.define['import.meta.env.VITE_USE_EMULATORS'], '"true"');

  // Verify the demo backend gate plugin fails closed on unreachable/non-demo backends
  // and forwards ONLY for a verified demo-sangam-local backend — independent of whether port 3002 is live.
  const gatePlugin = demoCfg.plugins.find((p) => p && p.name === 'sangam-demo-backend-gate');
  assert.ok(gatePlugin, 'Expected sangam-demo-backend-gate plugin in frontend-demo mode');
  const origFetch = globalThis.fetch;
  try {
    const createMiddleware = () => {
      let mw = null;
      gatePlugin.configureServer({
        middlewares: {
          use(route, fn) {
            if (route === '/api') mw = fn;
          }
        }
      });
      return mw;
    };
    const makeRes = () => ({
      statusCode: 200,
      headers: {},
      body: '',
      setHeader(k, v) { this.headers[k] = v; },
      end(chunk) { this.body = String(chunk || ''); }
    });

    // Case A: Unreachable backend -> 503 DEMO_BACKEND_NOT_VERIFIED
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
    const mwUnreachable = createMiddleware();
    assert.equal(typeof mwUnreachable, 'function');
    let nextCalled = false;
    const resA = makeRes();
    await mwUnreachable({}, resA, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(resA.statusCode, 503);
    assert.equal(JSON.parse(resA.body).code, 'DEMO_BACKEND_NOT_VERIFIED');

    // Case B: Non-demo backend listening on 3002 -> 503 DEMO_BACKEND_NOT_VERIFIED
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'healthy', demoMode: false, projectId: 'sangam-30ac8', authMode: 'local_impersonated_adc' })
    });
    const mwFake = createMiddleware();
    nextCalled = false;
    const resB = makeRes();
    await mwFake({}, resB, () => { nextCalled = true; });
    assert.equal(nextCalled, false);
    assert.equal(resB.statusCode, 503);
    assert.equal(JSON.parse(resB.body).code, 'DEMO_BACKEND_NOT_VERIFIED');

    // Case C: Verified demo backend -> calls next()
    globalThis.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'healthy', demoMode: true, projectId: 'demo-sangam-local', authMode: 'local_demo_emulator' })
    });
    const mwOk = createMiddleware();
    nextCalled = false;
    const resC = makeRes();
    await mwOk({}, resC, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
  } finally {
    globalThis.fetch = origFetch;
  }

  // Build forbidden
  assert.throws(
    () => viteConfigFn({ mode: 'frontend-demo', command: 'build' }),
    /DEMO ISOLATION ERROR/
  );

  // Rejects prod URL and normal dev backend port 3001
  await withCleanViteDemoEnv(() => {
    for (const badTarget of ['https://esangam.vercel.app', 'http://127.0.0.1:3001', 'http://localhost:3001']) {
      process.env.VITE_DEV_API_PROXY_TARGET = badTarget;
      try {
        assert.throws(
          () => viteConfigFn({ mode: 'frontend-demo', command: 'serve' }),
          /DEMO ISOLATION ERROR/
        );
      } finally {
        delete process.env.VITE_DEV_API_PROXY_TARGET;
      }
    }
  });

  // Normal dev mode (FD-044): blocks production proxy without explicit opt-in; allows with opt-in
  const prevDev = process.env.VITE_DEV_API_PROXY_TARGET;
  const prevOptIn = process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV;
  const prevProj = process.env.VITE_FIREBASE_PROJECT_ID;
  process.env.VITE_DEV_API_PROXY_TARGET = 'https://esangam.vercel.app';
  process.env.VITE_FIREBASE_PROJECT_ID = 'demo-offline-local';
  delete process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV;
  try {
    assert.throws(
      () => viteConfigFn({ mode: 'development', command: 'serve' }),
      /FD-044 LOCAL SAFETY ERROR/
    );
    process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV = 'true';
    const normalDev = viteConfigFn({ mode: 'development', command: 'serve' });
    assert.equal(normalDev.server.port, 5173);
    assert.equal(normalDev.server.proxy['/api'].target, 'https://esangam.vercel.app');
  } finally {
    if (prevDev === undefined) delete process.env.VITE_DEV_API_PROXY_TARGET;
    else process.env.VITE_DEV_API_PROXY_TARGET = prevDev;
    if (prevOptIn === undefined) delete process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV;
    else process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV = prevOptIn;
    if (prevProj === undefined) delete process.env.VITE_FIREBASE_PROJECT_ID;
    else process.env.VITE_FIREBASE_PROJECT_ID = prevProj;
  }
});

await test('11. src/firebase/config.js enforces multi-flag activation and HMR emulator binding guard', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src', 'firebase', 'config.js'), 'utf8');
  assert.match(src, /import\.meta\.env\?\.MODE === 'frontend-demo'/);
  assert.match(src, /import\.meta\.env\?\.VITE_SANGAM_DEMO_MODE === 'true'/);
  assert.match(src, /import\.meta\.env\?\.VITE_USE_EMULATORS === 'true'/);
  assert.match(src, /__SANGAM_EMULATOR_STATE__/);
  assert.match(src, /Refusing to reuse existing Firebase app/);
  assert.match(src, /HMR detected mismatched emulator binding/);
});

await test('12. firebase.json configures Auth (9099), Firestore (8080), and UI (4000) on loopback only', () => {
  const fb = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'firebase.json'), 'utf8'));
  assert.equal(fb.emulators.auth.host, '127.0.0.1');
  assert.equal(fb.emulators.auth.port, 9099);
  assert.equal(fb.emulators.firestore.host, '127.0.0.1');
  assert.equal(fb.emulators.firestore.port, 8080);
  assert.equal(fb.emulators.ui.host, '127.0.0.1');
  assert.equal(fb.emulators.ui.port, 4000);
  assert.equal(fb.firestore.rules, 'firestore.rules');
});

await test('13. FD-050 regression: synthetic prod env contamination is rejected and env restored cleanly without reading .env.local', async () => {
  const { default: viteConfigFn } = await import('../vite.config.js');
  const beforeProject = process.env.VITE_FIREBASE_PROJECT_ID;
  process.env.VITE_FIREBASE_PROJECT_ID = 'sangam-30ac8';
  try {
    assert.throws(
      () => viteConfigFn({ mode: 'frontend-demo', command: 'serve' }),
      /DEMO ISOLATION ERROR/
    );
  } finally {
    if (beforeProject === undefined) delete process.env.VITE_FIREBASE_PROJECT_ID;
    else process.env.VITE_FIREBASE_PROJECT_ID = beforeProject;
  }
  assert.equal(process.env.VITE_FIREBASE_PROJECT_ID, _origEnvSnapshot.VITE_FIREBASE_PROJECT_ID);
});

console.log(`\nRESULTS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
