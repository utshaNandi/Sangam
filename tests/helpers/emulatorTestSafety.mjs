/**
 * Fail-Closed Firebase Emulator Test Isolation Guard
 *
 * Enforces strict separation between automated regression tests and BOTH:
 * - Production Firebase (`sangam-30ac8`, real credentials, ADC, remote hosts)
 * - Interactive local frontend demo (`demo-sangam-local`, ports 9099/8080/4000/3002/5174)
 *
 * There is intentionally NO override flag that allows automated tests to target
 * or reset the interactive demo environment or production.
 */

import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

export const TEST_EMULATOR_PROJECT_ID = 'demo-sangam-test';
export const TEST_AUTH_EMULATOR_HOST = '127.0.0.1:19099';
export const TEST_AUTH_EMULATOR_PORT = 19099;
export const TEST_FIRESTORE_EMULATOR_HOST = '127.0.0.1:18080';
export const TEST_FIRESTORE_EMULATOR_PORT = 18080;

export const APPROVED_TEST_PROJECT_IDS = Object.freeze(new Set([
  'demo-sangam-test',
  'demo-sangam-3b1a',
  'sangam-attendance-test',
  'sangam-faculty-allocation-test',
  'sangam-director-timetable-ui-test',
  'sangam-approval-test',
  'sangam-timetable-test',
  'sangam-timetable-e2e-verification-test',
  'sangam-timetable-live-integration-test'
]));

export const FORBIDDEN_PROJECT_IDS = Object.freeze(new Set([
  'demo-sangam-local',
  'sangam-30ac8',
  'sangam-30ac8-test'
]));

export const FORBIDDEN_PORTS = Object.freeze(new Set([
  9099, 8080, 4000, 4400, 4500, 9150, 3002, 5174, 3001, 5173
]));

const FORBIDDEN_CREDENTIAL_KEYS = Object.freeze([
  'GOOGLE_APPLICATION_CREDENTIALS',
  'FIREBASE_PRIVATE_KEY',
  'FIREBASE_CLIENT_EMAIL',
  'K_SERVICE',
  'GAE_SERVICE',
  'VERCEL'
]);

const INTERACTIVE_EMULATOR_DATA_DIR = path.resolve(REPO_ROOT, '.emulator-data');

function parseStrictLoopbackHostPort(raw, label) {
  if (typeof raw !== 'string') {
    throw new Error(`TEST ISOLATION ERROR: ${label} must be a non-empty string.`);
  }
  const value = raw.trim();
  if (!value || value.includes('://') || value.includes('/')) {
    throw new Error(`TEST ISOLATION ERROR: ${label} must be formatted as '127.0.0.1:<port>' (got '${value || '(empty)'}').`);
  }
  const parts = value.split(':');
  if (parts.length !== 2) {
    throw new Error(`TEST ISOLATION ERROR: ${label} must contain exactly one ':' (got '${value}').`);
  }
  const host = parts[0].trim();
  const portStr = parts[1].trim();
  if (!/^\d+$/.test(portStr)) {
    throw new Error(`TEST ISOLATION ERROR: ${label} port must be an integer (got '${portStr}').`);
  }
  const port = Number(portStr);
  if (host !== '127.0.0.1') {
    throw new Error(`TEST ISOLATION ERROR: ${label} must bind strictly to '127.0.0.1' (got '${host}').`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`TEST ISOLATION ERROR: ${label} port out of range (got '${port}').`);
  }
  if (FORBIDDEN_PORTS.has(port)) {
    throw new Error(`TEST ISOLATION ERROR: ${label} port ${port} is reserved for the interactive demo/dev environment and is forbidden in automated tests.`);
  }
  return { host, port, formatted: `${host}:${port}` };
}

/**
 * Validates that an automated emulator test configuration targets ONLY the
 * dedicated disposable test emulators (`127.0.0.1:19099` / `127.0.0.1:18080`)
 * and an explicitly approved test-only project ID, with zero cloud/ADC credentials.
 */
export function assertSafeTestEmulatorConfig({
  projectId = TEST_EMULATOR_PROJECT_ID,
  authHost = undefined,
  firestoreHost = TEST_FIRESTORE_EMULATOR_HOST,
  requireAuth = false,
  env = process.env
} = {}) {
  if (!env || typeof env !== 'object') {
    throw new Error('TEST ISOLATION ERROR: Environment object is required.');
  }
  if (env.NODE_ENV === 'production') {
    throw new Error('TEST ISOLATION ERROR: Automated emulator tests are forbidden when NODE_ENV=production.');
  }
  if (env.SANGAM_DEMO_MODE === 'true') {
    throw new Error('TEST ISOLATION ERROR: SANGAM_DEMO_MODE=true is forbidden in automated emulator tests. Use the isolated test environment.');
  }
  if (env.USE_LOCAL_ADC === 'true') {
    throw new Error('TEST ISOLATION ERROR: USE_LOCAL_ADC=true is forbidden in automated emulator tests.');
  }
  for (const key of FORBIDDEN_CREDENTIAL_KEYS) {
    if (env[key] && String(env[key]).trim() !== '') {
      throw new Error(`TEST ISOLATION ERROR: Cloud or credential variable '${key}' must not be set in automated emulator tests.`);
    }
  }

  const cleanProject = typeof projectId === 'string' ? projectId.trim() : '';
  if (!cleanProject) {
    throw new Error('TEST ISOLATION ERROR: Test project ID must be non-empty.');
  }
  if (FORBIDDEN_PROJECT_IDS.has(cleanProject)) {
    throw new Error(`TEST ISOLATION ERROR: Project ID '${cleanProject}' is strictly forbidden in automated emulator tests.`);
  }
  if (!APPROVED_TEST_PROJECT_IDS.has(cleanProject)) {
    throw new Error(`TEST ISOLATION ERROR: Project ID '${cleanProject}' is not in the approved test-only project allowlist.`);
  }

  for (const key of ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'VITE_FIREBASE_PROJECT_ID']) {
    const val = typeof env[key] === 'string' ? env[key].trim() : '';
    if (val && FORBIDDEN_PROJECT_IDS.has(val)) {
      throw new Error(`TEST ISOLATION ERROR: Conflicting forbidden ${key}='${val}' detected.`);
    }
    if (val && !APPROVED_TEST_PROJECT_IDS.has(val)) {
      throw new Error(`TEST ISOLATION ERROR: Conflicting unapproved ${key}='${val}' detected.`);
    }
  }

  const parsedFirestore = parseStrictLoopbackHostPort(firestoreHost, 'FIRESTORE_EMULATOR_HOST');
  if (parsedFirestore.formatted !== TEST_FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      `TEST ISOLATION ERROR: Firestore emulator must be '${TEST_FIRESTORE_EMULATOR_HOST}' (got '${parsedFirestore.formatted}').`
    );
  }

  let parsedAuth = null;
  if (requireAuth || (authHost !== undefined && authHost !== null && String(authHost).trim() !== '')) {
    parsedAuth = parseStrictLoopbackHostPort(authHost, 'FIREBASE_AUTH_EMULATOR_HOST');
    if (parsedAuth.formatted !== TEST_AUTH_EMULATOR_HOST) {
      throw new Error(
        `TEST ISOLATION ERROR: Auth emulator must be '${TEST_AUTH_EMULATOR_HOST}' (got '${parsedAuth.formatted}').`
      );
    }
  }

  return {
    projectId: cleanProject,
    firestoreHost: parsedFirestore.host,
    firestorePort: parsedFirestore.port,
    firestoreEndpoint: parsedFirestore.formatted,
    authHost: parsedAuth ? parsedAuth.host : null,
    authPort: parsedAuth ? parsedAuth.port : null,
    authEndpoint: parsedAuth ? parsedAuth.formatted : null
  };
}

/**
 * Validates and configures process.env for isolated automated emulator tests.
 * MUST be called BEFORE dynamically importing Firebase Admin or `server.js`.
 */
export function configureIsolatedTestEmulatorEnv({
  projectId = TEST_EMULATOR_PROJECT_ID,
  requireAuth = true,
  env = process.env
} = {}) {
  const effectiveAuthHost = requireAuth
    ? (env.FIREBASE_AUTH_EMULATOR_HOST ? env.FIREBASE_AUTH_EMULATOR_HOST : TEST_AUTH_EMULATOR_HOST)
    : undefined;
  const effectiveFirestoreHost = env.FIRESTORE_EMULATOR_HOST
    ? env.FIRESTORE_EMULATOR_HOST
    : TEST_FIRESTORE_EMULATOR_HOST;

  const validated = assertSafeTestEmulatorConfig({
    projectId,
    authHost: effectiveAuthHost,
    firestoreHost: effectiveFirestoreHost,
    requireAuth,
    env
  });

  env.NODE_ENV = 'test';
  env.SANGAM_TEST_EMULATOR_MODE = 'true';
  env.FIREBASE_PROJECT_ID = validated.projectId;
  env.GOOGLE_CLOUD_PROJECT = validated.projectId;
  env.GCLOUD_PROJECT = validated.projectId;
  env.FIRESTORE_EMULATOR_HOST = validated.firestoreEndpoint;
  if (requireAuth) {
    env.FIREBASE_AUTH_EMULATOR_HOST = validated.authEndpoint;
  }

  return validated;
}

/**
 * Validates a destructive emulator REST URL (e.g., DELETE accounts/documents)
 * BEFORE any network request is sent.
 */
export function assertSafeEmulatorResetUrl(rawUrl, { env = process.env } = {}) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw new Error(`TEST ISOLATION ERROR: Malformed emulator reset URL '${rawUrl}'.`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`TEST ISOLATION ERROR: Emulator reset URL must use http: (got '${parsed.protocol}').`);
  }
  if (parsed.hostname !== '127.0.0.1') {
    throw new Error(`TEST ISOLATION ERROR: Emulator reset URL must target '127.0.0.1' (got '${parsed.hostname}').`);
  }
  const port = Number(parsed.port);
  if (FORBIDDEN_PORTS.has(port)) {
    throw new Error(`TEST ISOLATION ERROR: Refusing emulator reset against reserved port ${port}.`);
  }
  if (port !== TEST_AUTH_EMULATOR_PORT && port !== TEST_FIRESTORE_EMULATOR_PORT) {
    throw new Error(`TEST ISOLATION ERROR: Refusing emulator reset against non-test port ${port}.`);
  }

  const projectMatch = parsed.pathname.match(/^\/emulator\/v1\/projects\/([^/]+)\//);
  if (!projectMatch || !projectMatch[1]) {
    throw new Error(`TEST ISOLATION ERROR: Emulator reset URL must match '/emulator/v1/projects/<approved>/...' (got '${parsed.pathname}').`);
  }
  const urlProjectId = decodeURIComponent(projectMatch[1]);
  assertSafeTestEmulatorConfig({
    projectId: urlProjectId,
    authHost: port === TEST_AUTH_EMULATOR_PORT ? `${parsed.hostname}:${port}` : undefined,
    firestoreHost: port === TEST_FIRESTORE_EMULATOR_PORT ? `${parsed.hostname}:${port}` : TEST_FIRESTORE_EMULATOR_HOST,
    requireAuth: port === TEST_AUTH_EMULATOR_PORT,
    env
  });

  if (port === TEST_AUTH_EMULATOR_PORT && parsed.pathname !== `/emulator/v1/projects/${urlProjectId}/accounts`) {
    throw new Error(`TEST ISOLATION ERROR: Unexpected Auth reset path '${parsed.pathname}'.`);
  }
  if (
    port === TEST_FIRESTORE_EMULATOR_PORT &&
    parsed.pathname !== `/emulator/v1/projects/${urlProjectId}/databases/(default)/documents`
  ) {
    throw new Error(`TEST ISOLATION ERROR: Unexpected Firestore reset path '${parsed.pathname}'.`);
  }

  return parsed.toString();
}

/**
 * Safely clears ONLY an approved test project on the isolated disposable test emulators.
 * Rejects unsafe targets strictly before issuing any HTTP request.
 */
export async function clearIsolatedTestEmulators({
  projectId = TEST_EMULATOR_PROJECT_ID,
  clearAuth = true,
  clearFirestore = true,
  fetchImpl = globalThis.fetch,
  env = process.env
} = {}) {
  const validated = assertSafeTestEmulatorConfig({
    projectId,
    authHost: clearAuth ? (env.FIREBASE_AUTH_EMULATOR_HOST || TEST_AUTH_EMULATOR_HOST) : undefined,
    firestoreHost: env.FIRESTORE_EMULATOR_HOST || TEST_FIRESTORE_EMULATOR_HOST,
    requireAuth: clearAuth,
    env
  });

  if (clearAuth) {
    const authUrl = assertSafeEmulatorResetUrl(
      `http://${validated.authEndpoint}/emulator/v1/projects/${validated.projectId}/accounts`,
      { env }
    );
    const res = await fetchImpl(authUrl, { method: 'DELETE' });
    if (!res || !res.ok) {
      throw new Error(`TEST ISOLATION ERROR: Failed clearing isolated test Auth emulator (HTTP ${res?.status ?? 'unknown'}).`);
    }
  }

  if (clearFirestore) {
    const fsUrl = assertSafeEmulatorResetUrl(
      `http://${validated.firestoreEndpoint}/emulator/v1/projects/${validated.projectId}/databases/(default)/documents`,
      { env }
    );
    const res = await fetchImpl(fsUrl, { method: 'DELETE' });
    if (!res || !res.ok) {
      throw new Error(`TEST ISOLATION ERROR: Failed clearing isolated test Firestore emulator (HTTP ${res?.status ?? 'unknown'}).`);
    }
  }
}

/**
 * Ensures any filesystem sandbox directory created by automated tests lives
 * strictly inside the OS temp directory and NEVER inside `.emulator-data`.
 */
export function assertSafeTempSandboxDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) {
    throw new Error('TEST ISOLATION ERROR: Sandbox directory path must be a non-empty string.');
  }
  const resolved = path.resolve(dirPath);
  const tmpRoot = path.resolve(os.tmpdir());
  if (
    resolved === INTERACTIVE_EMULATOR_DATA_DIR ||
    resolved.startsWith(INTERACTIVE_EMULATOR_DATA_DIR + path.sep)
  ) {
    throw new Error(`TEST ISOLATION ERROR: Refusing to use interactive .emulator-data directory in tests ('${resolved}').`);
  }
  if (!resolved.startsWith(tmpRoot + path.sep)) {
    throw new Error(`TEST ISOLATION ERROR: Test sandbox directory must reside inside OS temp directory ('${tmpRoot}'), got '${resolved}'.`);
  }
  return resolved;
}
