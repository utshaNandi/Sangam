import './helpers/offlineEnv.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEMO_PROJECT_ID,
  SAFE_LOCAL_PLACEHOLDER_PROJECT_ID,
  assertSafeLocalDevFirebaseConfig,
  assertSafeDevApiProxyTarget,
  parseLoopbackEmulatorEndpoint,
  classifyFirebaseTarget
} from '../src/firebase/localDevSafety.js';
import { assertValidDemoBackendConfig } from '../server/config/firebaseAdmin.js';
import viteConfigFn from '../vite.config.js';

const ROOT = process.cwd();

test('10.8F-1: Missing VITE_FIREBASE_PROJECT_ID fails closed in local dev (no fallback to sangam-30ac8)', () => {
  assert.throws(
    () => assertSafeLocalDevFirebaseConfig({}),
    /FD-044 LOCAL SAFETY ERROR.*missing/i
  );
  assert.throws(
    () => assertSafeLocalDevFirebaseConfig({ VITE_FIREBASE_PROJECT_ID: '   ' }),
    /FD-044 LOCAL SAFETY ERROR.*missing/i
  );
});

test('10.8F-2: Production projectId, authDomain, or storageBucket fail closed without explicit opt-in', () => {
  assert.throws(
    () => assertSafeLocalDevFirebaseConfig({ VITE_FIREBASE_PROJECT_ID: 'sangam-30ac8' }),
    /FD-044 LOCAL SAFETY ERROR.*sangam-30ac8/
  );
  assert.throws(
    () => assertSafeLocalDevFirebaseConfig({ VITE_FIREBASE_PROJECT_ID: 'my-real-school-prod' }),
    /FD-044 LOCAL SAFETY ERROR.*my-real-school-prod/
  );
  assert.throws(
    () => assertSafeLocalDevFirebaseConfig({
      VITE_FIREBASE_PROJECT_ID: 'demo-local-only',
      VITE_FIREBASE_AUTH_DOMAIN: 'sangam-30ac8.firebaseapp.com'
    }),
    /FD-044 LOCAL SAFETY ERROR/
  );
  assert.throws(
    () => assertSafeLocalDevFirebaseConfig({
      VITE_FIREBASE_PROJECT_ID: 'demo-local-only',
      VITE_FIREBASE_STORAGE_BUCKET: 'real-prod.appspot.com'
    }),
    /FD-044 LOCAL SAFETY ERROR/
  );

  // Explicit opt-in returns production_opt_in cleanly
  const optIn = assertSafeLocalDevFirebaseConfig({
    VITE_FIREBASE_PROJECT_ID: 'sangam-30ac8',
    VITE_ALLOW_PROD_IN_LOCAL_DEV: 'true'
  });
  assert.equal(optIn.mode, 'production_opt_in');
  assert.equal(optIn.allowOptIn, true);
});

test('10.8F-3: Emulator unavailability / invalid hosts / prod mixing fail closed (no silent prod fallback)', () => {
  for (const bad of ['', 'http://127.0.0.1:9099', '0.0.0.0:9099', '192.168.1.5:9099', 'prod.example.com:9099', '127.0.0.1:abc', '127.0.0.1:99999']) {
    assert.throws(() => parseLoopbackEmulatorEndpoint(bad, 'TEST_HOST'), /FD-044 LOCAL SAFETY ERROR/);
  }
  assert.throws(
    () => assertSafeLocalDevFirebaseConfig({
      VITE_FIREBASE_PROJECT_ID: 'demo-local',
      VITE_USE_EMULATORS: 'true'
    }),
    /Missing required VITE_AUTH_EMULATOR_HOST/
  );
  assert.throws(
    () => assertSafeLocalDevFirebaseConfig({
      VITE_FIREBASE_PROJECT_ID: 'sangam-30ac8',
      VITE_USE_EMULATORS: 'true',
      VITE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      VITE_FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
    }),
    /non-demo projectId/
  );
  assert.throws(
    () => assertSafeLocalDevFirebaseConfig({
      VITE_FIREBASE_PROJECT_ID: 'sangam-30ac8',
      VITE_SANGAM_DEMO_MODE: 'true'
    }),
    /requires VITE_USE_EMULATORS=true/
  );

  const ok = assertSafeLocalDevFirebaseConfig({
    VITE_FIREBASE_PROJECT_ID: 'demo-local',
    VITE_USE_EMULATORS: 'true',
    VITE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
    VITE_FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
  });
  assert.equal(ok.mode, 'local_emulator');
  assert.equal(ok.authEmulator.url, 'http://127.0.0.1:9099');
  assert.equal(ok.firestoreEmulator.port, 8080);
});

test('10.8F-4: API proxy guard enforces loopback by default, blocks prod without opt-in, rejects arbitrary hosts', () => {
  assert.equal(assertSafeDevApiProxyTarget(''), 'http://localhost:3001');
  assert.equal(assertSafeDevApiProxyTarget('http://localhost:3001'), 'http://localhost:3001');
  assert.equal(assertSafeDevApiProxyTarget('http://127.0.0.1:3001/'), 'http://127.0.0.1:3001');
  assert.throws(() => assertSafeDevApiProxyTarget('https://esangam.vercel.app'), /FD-044 LOCAL SAFETY ERROR/);
  assert.equal(assertSafeDevApiProxyTarget('https://esangam.vercel.app', { allowProductionOptIn: true }), 'https://esangam.vercel.app');
  assert.throws(() => assertSafeDevApiProxyTarget('https://evil.example.com'), /Invalid VITE_DEV_API_PROXY_TARGET/);
  assert.throws(() => assertSafeDevApiProxyTarget('https://evil.example.com', { allowProductionOptIn: true }), /Invalid VITE_DEV_API_PROXY_TARGET/);
});

test('10.8F-5: vite.config.js blocks ordinary local dev against prod (incl. .env.local), preserves demo & prod build', () => {
  const prevProj = process.env.VITE_FIREBASE_PROJECT_ID;
  const prevProxy = process.env.VITE_DEV_API_PROXY_TARGET;
  const prevOpt = process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV;
  const prevVOpt = process.env.VITE_ALLOW_PROD_IN_LOCAL_DEV;

  try {
    delete process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV;
    delete process.env.VITE_ALLOW_PROD_IN_LOCAL_DEV;

    // 1. Default `npm run dev` with real/prod project (or real .env.local!) fails closed
    process.env.VITE_FIREBASE_PROJECT_ID = 'sangam-30ac8';
    process.env.VITE_DEV_API_PROXY_TARGET = 'http://localhost:3001';
    assert.throws(() => viteConfigFn({ mode: 'development', command: 'serve' }), /FD-044 LOCAL SAFETY ERROR/);

    // 2. Production proxy without opt-in fails closed
    process.env.VITE_FIREBASE_PROJECT_ID = 'demo-offline-local';
    process.env.VITE_DEV_API_PROXY_TARGET = 'https://esangam.vercel.app';
    assert.throws(() => viteConfigFn({ mode: 'development', command: 'serve' }), /FD-044 LOCAL SAFETY ERROR/);

    // 3. Safe loopback + demo project (even if .env.local exists, explicit demo host overrides succeed cleanly)
    const prevAuthDom = process.env.VITE_FIREBASE_AUTH_DOMAIN;
    const prevBucket = process.env.VITE_FIREBASE_STORAGE_BUCKET;
    process.env.VITE_FIREBASE_PROJECT_ID = 'demo-offline-local';
    process.env.VITE_FIREBASE_AUTH_DOMAIN = 'demo-offline-local.firebaseapp.com';
    process.env.VITE_FIREBASE_STORAGE_BUCKET = 'demo-offline-local.appspot.com';
    process.env.VITE_DEV_API_PROXY_TARGET = 'http://127.0.0.1:3001';
    try {
      const safeDev = viteConfigFn({ mode: 'development', command: 'serve' });
      assert.equal(safeDev.server.host, '127.0.0.1');
      assert.equal(safeDev.server.port, 5173);
    } finally {
      if (prevAuthDom === undefined) delete process.env.VITE_FIREBASE_AUTH_DOMAIN; else process.env.VITE_FIREBASE_AUTH_DOMAIN = prevAuthDom;
      if (prevBucket === undefined) delete process.env.VITE_FIREBASE_STORAGE_BUCKET; else process.env.VITE_FIREBASE_STORAGE_BUCKET = prevBucket;
    }

    // 4. Isolated `frontend-demo` (`npm run dev:frontend`) preserved on 127.0.0.1:5174
    delete process.env.VITE_FIREBASE_PROJECT_ID;
    delete process.env.VITE_DEV_API_PROXY_TARGET;
    const demoCfg = viteConfigFn({ mode: 'frontend-demo', command: 'serve' });
    assert.equal(demoCfg.envDir, false);
    assert.equal(demoCfg.server.host, '127.0.0.1');
    assert.equal(demoCfg.server.port, 5174);
    assert.equal(demoCfg.server.proxy['/api'].target, 'http://127.0.0.1:3002');

    // 5. Production build unaffected
    const prodBuild = viteConfigFn({ mode: 'production', command: 'build' });
    assert.equal(prodBuild.build.outDir, 'dist');
  } finally {
    if (prevProj === undefined) delete process.env.VITE_FIREBASE_PROJECT_ID; else process.env.VITE_FIREBASE_PROJECT_ID = prevProj;
    if (prevProxy === undefined) delete process.env.VITE_DEV_API_PROXY_TARGET; else process.env.VITE_DEV_API_PROXY_TARGET = prevProxy;
    if (prevOpt === undefined) delete process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV; else process.env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV = prevOpt;
    if (prevVOpt === undefined) delete process.env.VITE_ALLOW_PROD_IN_LOCAL_DEV; else process.env.VITE_ALLOW_PROD_IN_LOCAL_DEV = prevVOpt;
  }
});

test('10.8F-6: src/firebase/config.js invokes fail-closed guard BEFORE initializeApp and removes silent prod fallback', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/firebase/config.js'), 'utf8');
  const guardIdx = src.indexOf('assertSafeLocalDevFirebaseConfig(');
  const initIdx = src.indexOf('initializeApp(firebaseConfig)');
  assert.ok(guardIdx > 0 && guardIdx < initIdx, 'FD-044 guard must execute BEFORE initializeApp()');
  assert.ok(!src.includes("env.VITE_FIREBASE_PROJECT_ID || 'sangam-30ac8'"), 'Must never silently fall back to sangam-30ac8');
  assert.match(src, /SAFE_LOCAL_PLACEHOLDER_PROJECT_ID/);
  assert.equal(SAFE_LOCAL_PLACEHOLDER_PROJECT_ID, 'demo-offline-local');
  assert.match(src, /__SANGAM_EMULATOR_STATE__/);
});

test('10.8F-7: Zero production network calls during local safety & demo config checks', async () => {
  const origFetch = globalThis.fetch;
  const prodCalls = [];
  globalThis.fetch = async (url, ...rest) => {
    const u = String(url);
    if (/googleapis\.com|firebaseio\.com|esangam\.vercel\.app/i.test(u)) {
      prodCalls.push(u);
      throw new Error(`BLOCKED_PROD_FETCH: ${u}`);
    }
    return origFetch(url, ...rest);
  };
  try {
    assert.equal(classifyFirebaseTarget({ projectId: DEMO_PROJECT_ID, useEmulators: true, demoMode: true, isDev: true }).safeForLocalMutations, true);
    assert.equal(assertValidDemoBackendConfig({
      SANGAM_DEMO_MODE: 'true',
      FIREBASE_PROJECT_ID: DEMO_PROJECT_ID,
      FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
    }).projectId, DEMO_PROJECT_ID);
    assert.equal(prodCalls.length, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});
