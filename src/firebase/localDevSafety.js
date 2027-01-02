/**
 * Fail-closed local development safety & production isolation guards (Batch 10.8E / 10.8F — FD-044).
 *
 * Guarantees that ordinary local development (`npm run dev` on localhost:5173) CANNOT
 * accidentally initialize Firebase, run direct browser Firestore/Auth operations, or
 * proxy `/api` requests against production (`sangam-30ac8` / `https://esangam.vercel.app`)
 * unless the developer explicitly opts in.
 *
 * Preserves:
 * - `npm run dev:frontend` (`MODE='frontend-demo'`, `demo-sangam-local`, `127.0.0.1:5174`)
 * - Isolated automated tests (`demo-sangam-test` / offline `demo-offline-local`)
 * - Legitimate production builds & Vercel deployments (`import.meta.env.PROD === true`)
 */

export const KNOWN_PRODUCTION_PROJECTS = Object.freeze(new Set(['sangam-30ac8']));
export const KNOWN_PRODUCTION_ORIGINS = Object.freeze(new Set(['https://esangam.vercel.app']));
export const DEMO_PROJECT_ID = 'demo-sangam-local';
export const SAFE_LOCAL_PLACEHOLDER_PROJECT_ID = 'demo-offline-local';

const LOOPBACK_HOST_NAMES = new Set(['127.0.0.1', 'localhost']);

/**
 * Validates that a `host:port` emulator address targets loopback only.
 * Fails closed on missing, remote, scheme-prefixed, or malformed values.
 */
export function parseLoopbackEmulatorEndpoint(raw, label) {
  const value = String(raw || '').trim();
  if (!value) {
    throw new Error(`FD-044 LOCAL SAFETY ERROR: Missing required ${label} emulator address (refusing to fall back to production).`);
  }
  if (value.includes('://') || value.includes('/') || value.includes('?') || value.includes('#')) {
    throw new Error(`FD-044 LOCAL SAFETY ERROR: ${label} must be in 'host:port' format without scheme or path.`);
  }
  const parts = value.split(':');
  if (parts.length !== 2) {
    throw new Error(`FD-044 LOCAL SAFETY ERROR: ${label} must be in 'host:port' format (got '${value}').`);
  }
  const host = parts[0].trim().toLowerCase();
  const portStr = parts[1].trim();
  if (!LOOPBACK_HOST_NAMES.has(host)) {
    throw new Error(`FD-044 LOCAL SAFETY ERROR: ${label} must bind to loopback (127.0.0.1 or localhost), got '${host}'.`);
  }
  if (!/^\d+$/.test(portStr)) {
    throw new Error(`FD-044 LOCAL SAFETY ERROR: ${label} has invalid port '${portStr}'.`);
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`FD-044 LOCAL SAFETY ERROR: ${label} port out of range (${port}).`);
  }
  return { host, port, hostPort: `${host}:${port}`, url: `http://${host}:${port}` };
}

export function isProductionProjectId(projectId) {
  const pid = String(projectId || '').trim().toLowerCase();
  if (!pid) return false;
  return KNOWN_PRODUCTION_PROJECTS.has(pid) || !pid.startsWith('demo-');
}

export function isProductionFirebaseHost(value) {
  const s = String(value || '').trim().toLowerCase();
  if (!s) return false;
  if (s.includes('sangam-30ac8')) return true;
  if (s.includes('demo-')) return false;
  return s.endsWith('.firebaseapp.com') || s.endsWith('.appspot.com') || s.endsWith('.firebasestorage.app');
}

export function classifyFirebaseTarget({ projectId, useEmulators = false, demoMode = false, isDev = false } = {}) {
  const pid = String(projectId || '').trim();
  if (demoMode && useEmulators && pid === DEMO_PROJECT_ID) {
    return { kind: 'ISOLATED_DEMO', safeForLocalMutations: true, projectId: pid };
  }
  if (useEmulators && pid.startsWith('demo-')) {
    return { kind: 'LOCAL_EMULATOR', safeForLocalMutations: true, projectId: pid };
  }
  if (KNOWN_PRODUCTION_PROJECTS.has(pid) || (pid && !pid.startsWith('demo-'))) {
    return {
      kind: isDev ? 'DEV_POINTING_TO_PRODUCTION' : 'PRODUCTION',
      safeForLocalMutations: false,
      projectId: pid
    };
  }
  return { kind: 'UNKNOWN', safeForLocalMutations: false, projectId: pid || '(empty)' };
}

export function warnIfLocalDevTargetsProduction({ projectId, useEmulators = false, demoMode = false, isDev = false, logger = console } = {}) {
  if (!isDev) return null;
  const info = classifyFirebaseTarget({ projectId, useEmulators, demoMode, isDev });
  if (info.kind === 'DEV_POINTING_TO_PRODUCTION') {
    logger?.warn?.(
      `[Sangam FD-044 Safety Warning] Local dev client is connected directly to Firebase project '${info.projectId}'. ` +
      'Express LOCAL_READ_ONLY_MODE does NOT block browser-side Firebase SDK operations. ' +
      'Use `npm run dev:frontend` (isolated demo on http://127.0.0.1:5174) for safe local testing.'
    );
  }
  return info;
}

/**
 * Fail-closed validator executed BEFORE Firebase `initializeApp()`, `getAuth()`, or
 * `getFirestore()` in ordinary local development (`DEV` and not `frontend-demo`).
 *
 * Rejects:
 * - Missing/empty `VITE_FIREBASE_PROJECT_ID` (no silent fallback to production!)
 * - Production or non-`demo-*` project ID / `authDomain` / `storageBucket` without explicit opt-in
 * - `VITE_USE_EMULATORS=true` with missing or non-loopback emulator hosts (no silent fallback to prod!)
 * - `VITE_SANGAM_DEMO_MODE=true` contaminated with a non-demo project ID or real API key
 */
export function assertSafeLocalDevFirebaseConfig(env = {}, options = {}) {
  const allowOptIn = Boolean(
    options.allowProductionOptIn ||
    env.VITE_ALLOW_PROD_IN_LOCAL_DEV === 'true' ||
    env.SANGAM_ALLOW_PROD_IN_LOCAL_DEV === 'true'
  );

  const projectId = String(env.VITE_FIREBASE_PROJECT_ID || '').trim();
  const authDomain = String(env.VITE_FIREBASE_AUTH_DOMAIN || '').trim();
  const storageBucket = String(env.VITE_FIREBASE_STORAGE_BUCKET || '').trim();
  const useEmulators = env.VITE_USE_EMULATORS === 'true';
  const demoMode = env.VITE_SANGAM_DEMO_MODE === 'true';

  if (!projectId) {
    throw new Error(
      'FD-044 LOCAL SAFETY ERROR: VITE_FIREBASE_PROJECT_ID is missing in local development. ' +
      'Refusing to fall back to production project sangam-30ac8. Run `npm run dev:frontend` for the isolated offline demo.'
    );
  }

  if (demoMode && (!useEmulators || !projectId.startsWith('demo-'))) {
    throw new Error(
      `FD-044 LOCAL SAFETY ERROR: VITE_SANGAM_DEMO_MODE=true requires VITE_USE_EMULATORS=true and a demo-* projectId (got '${projectId}').`
    );
  }

  if (useEmulators) {
    const authEmulator = parseLoopbackEmulatorEndpoint(env.VITE_AUTH_EMULATOR_HOST, 'VITE_AUTH_EMULATOR_HOST');
    const firestoreEmulator = parseLoopbackEmulatorEndpoint(env.VITE_FIRESTORE_EMULATOR_HOST, 'VITE_FIRESTORE_EMULATOR_HOST');
    if (isProductionProjectId(projectId)) {
      throw new Error(
        `FD-044 LOCAL SAFETY ERROR: Refusing to pair VITE_USE_EMULATORS=true with non-demo projectId '${projectId}'.`
      );
    }
    return {
      mode: 'local_emulator',
      projectId,
      authEmulator,
      firestoreEmulator,
      allowOptIn: false
    };
  }

  const hitsProd =
    isProductionProjectId(projectId) ||
    isProductionFirebaseHost(authDomain) ||
    isProductionFirebaseHost(storageBucket);

  if (hitsProd && !allowOptIn) {
    throw new Error(
      `FD-044 LOCAL SAFETY ERROR: Blocked local development connection to production Firebase project '${projectId}'. ` +
      'Express LOCAL_READ_ONLY_MODE does NOT protect direct browser Firebase SDK operations. ' +
      'Use `npm run dev:frontend` (isolated offline demo at http://127.0.0.1:5174). ' +
      'Only if you deliberately need read-only inspection against production, set explicit opt-in VITE_ALLOW_PROD_IN_LOCAL_DEV=true (never commit).'
    );
  }

  return {
    mode: hitsProd ? 'production_opt_in' : 'local_non_demo',
    projectId,
    authEmulator: null,
    firestoreEmulator: null,
    allowOptIn: hitsProd && allowOptIn
  };
}

/**
 * Validates `VITE_DEV_API_PROXY_TARGET` for ordinary `npm run dev` (localhost:5173).
 * Loopback targets (`http://localhost:3001`, `http://127.0.0.1:3001`) are allowed by default.
 * Production target (`https://esangam.vercel.app`) requires explicit opt-in
 * `SANGAM_ALLOW_PROD_IN_LOCAL_DEV=true`. All unknown hosts are rejected.
 */
export function assertSafeDevApiProxyTarget(rawTarget, options = {}) {
  const allowOptIn = Boolean(options.allowProductionOptIn);
  const normalized = String(rawTarget || '').trim().replace(/\/$/, '');
  if (!normalized) {
    return 'http://localhost:3001';
  }

  const loopbackAllowed = new Set(['http://localhost:3001', 'http://127.0.0.1:3001']);
  if (loopbackAllowed.has(normalized)) {
    return normalized;
  }

  if (KNOWN_PRODUCTION_ORIGINS.has(normalized)) {
    if (!allowOptIn) {
      throw new Error(
        `FD-044 LOCAL SAFETY ERROR: Refusing to proxy local dev /api traffic to production '${normalized}'. ` +
        'Set SANGAM_ALLOW_PROD_IN_LOCAL_DEV=true only for deliberate read-only inspection, or use `npm run dev:frontend` (http://127.0.0.1:5174).'
      );
    }
    return normalized;
  }

  throw new Error(
    `Invalid VITE_DEV_API_PROXY_TARGET '${normalized}'. Allowed loopback targets: ${[...loopbackAllowed].join(', ')}`
  );
}

/**
 * Returns true ONLY when staging mode is explicitly declared via
 * `VITE_SANGAM_ENVIRONMENT=staging` or `SANGAM_ENVIRONMENT=staging`.
 * Never relies solely on `NODE_ENV` or `VERCEL_ENV`.
 */
export function isStagingFrontendEnvironment(env = {}) {
  const fe = String(env?.VITE_SANGAM_ENVIRONMENT || '').trim().toLowerCase();
  const be = String(env?.SANGAM_ENVIRONMENT || '').trim().toLowerCase();
  return fe === 'staging' || be === 'staging';
}

/**
 * Fail-closed frontend / build-time staging validator.
 * Rejects missing required Firebase values, demo/emulator flags, production
 * project IDs/origins (`sangam-30ac8`, `esangam.vercel.app`), and frontend/backend
 * Firebase project mismatches.
 */
export function assertValidStagingFrontendConfig(env = {}) {
  const norm = (v) => String(v || '').trim();
  const hasProdMarker = (v) => {
    const s = norm(v).toLowerCase();
    return Boolean(s) && (s.includes('sangam-30ac8') || s.includes('esangam.vercel.app'));
  };
  const hasDemoMarker = (v) => {
    const s = norm(v).toLowerCase();
    return Boolean(s) && (s === 'demo-api-key' || s.startsWith('demo-') || s.includes('demo-sangam-'));
  };

  if (norm(env.VITE_SANGAM_DEMO_MODE).toLowerCase() === 'true') {
    throw new Error('STAGING ISOLATION ERROR: VITE_SANGAM_DEMO_MODE=true is forbidden in staging mode.');
  }
  const feMarker = norm(env.VITE_SANGAM_ENVIRONMENT).toLowerCase();
  const beMarker = norm(env.SANGAM_ENVIRONMENT).toLowerCase();
  if (feMarker && beMarker && feMarker !== beMarker) {
    throw new Error(
      `STAGING ISOLATION ERROR: Environment marker mismatch (VITE_SANGAM_ENVIRONMENT='${feMarker}' vs SANGAM_ENVIRONMENT='${beMarker}').`
    );
  }
  if (norm(env.VITE_USE_EMULATORS).toLowerCase() === 'true') {
    throw new Error('STAGING ISOLATION ERROR: VITE_USE_EMULATORS=true is forbidden in staging mode.');
  }
  if (norm(env.VITE_AUTH_EMULATOR_HOST) || norm(env.VITE_FIRESTORE_EMULATOR_HOST)) {
    throw new Error('STAGING ISOLATION ERROR: Emulator hosts must not be set in staging mode.');
  }
  if (norm(env.VITE_DEV_API_PROXY_TARGET)) {
    throw new Error('STAGING ISOLATION ERROR: VITE_DEV_API_PROXY_TARGET must not be set in staging mode.');
  }

  const required = [
    'VITE_FIREBASE_PROJECT_ID',
    'VITE_FIREBASE_API_KEY',
    'VITE_FIREBASE_AUTH_DOMAIN',
    'VITE_FIREBASE_STORAGE_BUCKET',
    'VITE_FIREBASE_APP_ID'
  ];
  for (const key of required) {
    if (!norm(env[key])) {
      throw new Error(`STAGING ISOLATION ERROR: Missing required ${key} in staging frontend configuration.`);
    }
  }

  const feProject = norm(env.VITE_FIREBASE_PROJECT_ID);
  if (KNOWN_PRODUCTION_PROJECTS.has(feProject.toLowerCase()) || hasProdMarker(feProject)) {
    throw new Error(`STAGING ISOLATION ERROR: Production Firebase project '${feProject}' is forbidden in staging frontend configuration.`);
  }
  if (hasDemoMarker(feProject)) {
    throw new Error(`STAGING ISOLATION ERROR: Demo Firebase project '${feProject}' is forbidden in staging frontend configuration.`);
  }
  if (hasDemoMarker(env.VITE_FIREBASE_API_KEY)) {
    throw new Error('STAGING ISOLATION ERROR: Synthetic demo-api-key is forbidden in staging frontend configuration.');
  }
  for (const key of ['VITE_FIREBASE_AUTH_DOMAIN', 'VITE_FIREBASE_STORAGE_BUCKET']) {
    if (hasProdMarker(env[key]) || hasDemoMarker(env[key])) {
      throw new Error(`STAGING ISOLATION ERROR: ${key} must target staging, not production or demo.`);
    }
  }

  const beProject = norm(env.FIREBASE_PROJECT_ID);
  if (beProject && beProject !== feProject) {
    throw new Error(
      `STAGING ISOLATION ERROR: Frontend VITE_FIREBASE_PROJECT_ID ('${feProject}') does not match backend FIREBASE_PROJECT_ID ('${beProject}').`
    );
  }

  for (const key of ['VITE_API_BASE_URL', 'FRONTEND_URL', 'GOOGLE_REDIRECT_URI']) {
    if (hasProdMarker(env[key])) {
      throw new Error(`STAGING ISOLATION ERROR: ${key} must not target production (${norm(env[key])}).`);
    }
  }

  return {
    environment: 'staging',
    projectId: feProject
  };
}
