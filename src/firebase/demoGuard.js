import {
  DEMO_PROJECT_ID,
  DEMO_BACKEND_PORT,
  DEMO_AUTH_EMULATOR_HOST,
  DEMO_FIRESTORE_EMULATOR_HOST,
  DEMO_CONFIG,
  assertSafeDemoConfig
} from './demoConfig.js';

export { DEMO_PROJECT_ID };
export const DEFAULT_AUTH_EMULATOR_HOST = DEMO_AUTH_EMULATOR_HOST;
export const DEFAULT_FIRESTORE_EMULATOR_HOST = DEMO_FIRESTORE_EMULATOR_HOST;
export const DEFAULT_DEMO_BACKEND_PORT = DEMO_BACKEND_PORT;
export const DEMO_AUTH_MODE = 'local_demo_emulator';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const ALLOWED_DEMO_ORIGINS = new Set([
  `http://127.0.0.1:${DEMO_BACKEND_PORT}`,
  `http://localhost:${DEMO_BACKEND_PORT}`
]);

/**
 * Parses and strictly validates a loopback `host:port` emulator address.
 * Rejects schemes, paths, empty/invalid ports, and any non-loopback host.
 *
 * @param {string} raw
 * @param {string} label
 * @returns {{ host: string, port: number, hostPort: string }}
 */
export function parseLoopbackEmulatorHost(raw, label) {
  const value = String(raw || '').trim();
  if (!value) {
    throw new Error(`DEMO ISOLATION ERROR: Missing required ${label} emulator address.`);
  }
  if (value.includes('://') || value.includes('/') || value.includes('?') || value.includes('#')) {
    throw new Error(`DEMO ISOLATION ERROR: ${label} must be in 'host:port' format without URL scheme or path.`);
  }
  const parts = value.split(':');
  if (parts.length !== 2) {
    throw new Error(`DEMO ISOLATION ERROR: ${label} must be in 'host:port' format (got '${value}').`);
  }
  const host = parts[0].trim().toLowerCase();
  const portStr = parts[1].trim();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`DEMO ISOLATION ERROR: ${label} must bind to loopback (127.0.0.1 or localhost), got '${host}'.`);
  }
  if (!/^\d+$/.test(portStr)) {
    throw new Error(`DEMO ISOLATION ERROR: ${label} has invalid port '${portStr}'.`);
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`DEMO ISOLATION ERROR: ${label} port out of range (${port}).`);
  }
  return { host, port, hostPort: `${host}:${port}` };
}

/**
 * Validates that a URL (when provided) targets the dedicated demo loopback backend port (3002) only.
 * Rejects normal dev backend port 3001, production URLs, and all non-loopback hosts.
 *
 * @param {string} rawUrl
 * @param {string} label
 * @returns {string}
 */
export function assertLoopbackDemoApiUrl(rawUrl, label) {
  const normalized = String(rawUrl || '').trim().replace(/\/$/, '');
  if (!normalized) return '';
  if (!ALLOWED_DEMO_ORIGINS.has(normalized)) {
    throw new Error(
      `DEMO ISOLATION ERROR: ${label} '${normalized}' is not allowed in frontend-demo mode. Only http://127.0.0.1:${DEMO_BACKEND_PORT} or http://localhost:${DEMO_BACKEND_PORT} are permitted.`
    );
  }
  return normalized;
}

/**
 * Checks whether client environment variables explicitly and completely request frontend-demo mode.
 * Requires ALL guards simultaneously so a single stray env var in normal dev cannot activate demo mode.
 *
 * @param {Record<string, any>} env
 * @returns {boolean}
 */
export function isExplicitFrontendDemoEnv(env = {}) {
  return Boolean(
    env.DEV === true &&
    env.PROD !== true &&
    env.NODE_ENV !== 'production' &&
    env.MODE === 'frontend-demo' &&
    env.VITE_SANGAM_DEMO_MODE === 'true' &&
    env.VITE_USE_EMULATORS === 'true'
  );
}

/**
 * Validates client-side environment variables for explicit frontend-demo mode.
 * Fails closed on production builds, missing multi-flag activation, non-demo project IDs,
 * missing/non-loopback emulator hosts, real API keys, or non-demo API URLs / proxy targets.
 *
 * @param {Record<string, any>} env
 */
export function validateFrontendDemoConfig(env = {}) {
  if (env.PROD === true || env.NODE_ENV === 'production') {
    throw new Error('DEMO ISOLATION ERROR: Emulator demo mode is strictly forbidden in production builds.');
  }
  if (env.MODE !== undefined && env.MODE !== 'frontend-demo') {
    throw new Error(
      `DEMO ISOLATION ERROR: frontend-demo mode requires MODE='frontend-demo' (got '${env.MODE}').`
    );
  }
  if (env.VITE_SANGAM_DEMO_MODE !== 'true' || env.VITE_USE_EMULATORS !== 'true') {
    throw new Error(
      'DEMO ISOLATION ERROR: Both VITE_SANGAM_DEMO_MODE=true and VITE_USE_EMULATORS=true are required to activate frontend-demo mode.'
    );
  }

  const projectId = String(env.VITE_FIREBASE_PROJECT_ID || '').trim();
  if (projectId !== DEMO_PROJECT_ID) {
    throw new Error(
      `DEMO ISOLATION ERROR: frontend-demo mode requires exact project ID '${DEMO_PROJECT_ID}' (got '${projectId || '(empty)'}').`
    );
  }

  if (env.VITE_FIREBASE_API_KEY && env.VITE_FIREBASE_API_KEY !== DEMO_CONFIG.apiKey) {
    throw new Error(
      'DEMO ISOLATION ERROR: Real or custom Firebase API keys are forbidden in frontend-demo mode.'
    );
  }

  const authEmu = parseLoopbackEmulatorHost(env.VITE_AUTH_EMULATOR_HOST, 'VITE_AUTH_EMULATOR_HOST');
  const firestoreEmu = parseLoopbackEmulatorHost(env.VITE_FIRESTORE_EMULATOR_HOST, 'VITE_FIRESTORE_EMULATOR_HOST');

  assertLoopbackDemoApiUrl(env.VITE_API_BASE_URL, 'VITE_API_BASE_URL');
  if (env.VITE_DEV_API_PROXY_TARGET !== undefined && env.VITE_DEV_API_PROXY_TARGET !== '') {
    assertLoopbackDemoApiUrl(env.VITE_DEV_API_PROXY_TARGET, 'VITE_DEV_API_PROXY_TARGET');
  }

  return {
    projectId,
    authHost: authEmu.host,
    authPort: authEmu.port,
    authUrl: `http://${authEmu.hostPort}`,
    firestoreHost: firestoreEmu.host,
    firestorePort: firestoreEmu.port
  };
}

/**
 * Verifies that a target backend is genuinely running in isolated offline demo mode
 * for `demo-sangam-local` before allowing any frontend-demo `/api` proxy traffic.
 * Never trusts a port simply because something is listening on loopback.
 *
 * @param {string} targetOrigin
 * @param {typeof fetch} [fetchImpl=globalThis.fetch]
 * @param {number} [timeoutMs=2500]
 * @returns {Promise<{ ok: true, projectId: string, authMode: string }>}
 */
export async function verifyDemoBackendIdentity(targetOrigin, fetchImpl = globalThis.fetch, timeoutMs = 2500) {
  const safeOrigin = assertLoopbackDemoApiUrl(targetOrigin, 'Demo backend target');
  if (!safeOrigin) {
    throw new Error('DEMO ISOLATION ERROR: Missing demo backend target origin.');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(`${safeOrigin}/api/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
  } catch (err) {
    throw new Error(
      `DEMO ISOLATION ERROR: Cannot reach demo backend at ${safeOrigin} (${err?.message || 'connection failed'}). Refusing to proxy API traffic.`
    );
  } finally {
    clearTimeout(timer);
  }

  if (!res || !res.ok) {
    throw new Error(
      `DEMO ISOLATION ERROR: Demo backend health probe failed at ${safeOrigin} with HTTP ${res?.status ?? 'unknown'}.`
    );
  }

  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(`DEMO ISOLATION ERROR: Demo backend at ${safeOrigin} returned non-JSON /api/health response.`);
  }

  if (
    body?.status !== 'healthy' ||
    body?.demoMode !== true ||
    body?.projectId !== DEMO_PROJECT_ID ||
    body?.authMode !== DEMO_AUTH_MODE
  ) {
    throw new Error(
      `DEMO ISOLATION ERROR: Backend at ${safeOrigin} is NOT a verified demo backend (demoMode=${body?.demoMode}, projectId=${body?.projectId}, authMode=${body?.authMode}). Refusing to forward API traffic.`
    );
  }

  return {
    ok: true,
    projectId: body.projectId,
    authMode: body.authMode
  };
}

export { DEMO_CONFIG, assertSafeDemoConfig };
