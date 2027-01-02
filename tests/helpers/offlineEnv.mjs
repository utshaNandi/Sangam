/**
 * Test-only offline environment bootstrap & fetch guard (ARCH-04).
 *
 * Usage (place as line 1 of an ESM test file BEFORE any server/ imports):
 *   import './helpers/offlineEnv.mjs';
 *
 * Guarantees:
 * - Sets NODE_ENV='test', TEST_MODE='true', SANGAM_TEST_EMULATOR_MODE='true'
 *   with an isolated non-production project ID and loopback test emulator hosts
 *   so server/config/firebaseAdmin.js NEVER calls dotenv.config() on .env or .env.local.
 * - Strips cloud, ADC, service account, demo-mode, and hosting env vars from process.env.
 * - Provides explicit opt-in helpers: withOfflineEnv(), installOfflineFetchGuard(),
 *   restoreOfflineFetchGuard(), and restoreInitialEnv().
 * - Does NOT modify any production code or normal dev/frontend runtime behavior.
 */

export const OFFLINE_TEST_PROJECT_ID = 'demo-sangam-unit-offline';
export const OFFLINE_FIRESTORE_EMULATOR_HOST = '127.0.0.1:18080';
export const OFFLINE_AUTH_EMULATOR_HOST = '127.0.0.1:19099';

const STRIPPED_KEYS = [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'USE_LOCAL_ADC',
  'LOCAL_ADC_EXPECTED_SERVICE_ACCOUNT',
  'FIREBASE_PRIVATE_KEY',
  'FIREBASE_CLIENT_EMAIL',
  'GOOGLE_CLOUD_PROJECT',
  'GCLOUD_PROJECT',
  'VITE_FIREBASE_PROJECT_ID',
  'SANGAM_DEMO_MODE',
  'LOCAL_DEMO_DRIVE_MODE',
  'VERCEL',
  'K_SERVICE',
  'GAE_SERVICE'
];

const _initialEnvSnapshot = { ...process.env };
let _originalFetch = null;

export function applyOfflineTestEnv(targetEnv = process.env) {
  for (const key of STRIPPED_KEYS) {
    delete targetEnv[key];
  }
  targetEnv.NODE_ENV = 'test';
  targetEnv.TEST_MODE = 'true';
  targetEnv.SANGAM_TEST_EMULATOR_MODE = 'true';
  targetEnv.FIREBASE_PROJECT_ID = OFFLINE_TEST_PROJECT_ID;
  targetEnv.FIRESTORE_EMULATOR_HOST = OFFLINE_FIRESTORE_EMULATOR_HOST;
  targetEnv.FIREBASE_AUTH_EMULATOR_HOST = OFFLINE_AUTH_EMULATOR_HOST;
  return targetEnv;
}

export function restoreInitialEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in _initialEnvSnapshot)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, _initialEnvSnapshot);
}

/**
 * Runs a sync or async callback with isolated offline env vars and always restores
 * the exact pre-call process.env (even when fn throws).
 */
export async function withOfflineEnv(overrides = {}, fn) {
  const actualFn = typeof overrides === 'function' ? overrides : fn;
  const actualOverrides = typeof overrides === 'function' ? {} : (overrides || {});
  const saved = { ...process.env };
  try {
    applyOfflineTestEnv(process.env);
    for (const [k, v] of Object.entries(actualOverrides)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = String(v);
    }
    return await actualFn();
  } finally {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
}

function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl));
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * Blocks accidental outbound network calls in offline unit tests.
 * Allows loopback (127.0.0.1 / localhost) by default so local Express route tests work.
 */
export function installOfflineFetchGuard({ allowLoopback = true } = {}) {
  if (_originalFetch !== null) return;
  _originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' || input instanceof URL
      ? String(input)
      : (input && typeof input.url === 'string' ? input.url : '');
    if (allowLoopback && isLoopbackUrl(rawUrl)) {
      return _originalFetch(input, init);
    }
    const err = new Error(`OFFLINE TEST GUARD: Blocked unexpected outbound fetch to '${rawUrl || '(unknown)'}'.`);
    err.code = 'OFFLINE_FETCH_BLOCKED';
    throw err;
  };
}

export function restoreOfflineFetchGuard() {
  if (_originalFetch === null) return;
  globalThis.fetch = _originalFetch;
  _originalFetch = null;
}

// Auto-apply immediately when imported as the first module in an offline test file.
applyOfflineTestEnv(process.env);
