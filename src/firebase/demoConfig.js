/**
 * Safe, committed configuration module for explicit offline Frontend Demo Mode.
 * Replaces `.env.frontend-demo` so the public repository contains NO `.env.*` demo file
 * and frontend developers require zero manual environment setup.
 *
 * SECURITY: Contains ONLY frozen, synthetic, non-sensitive constants bound strictly to loopback.
 */

export const DEMO_PROJECT_ID = 'demo-sangam-local';
export const DEMO_FRONTEND_HOST = '127.0.0.1';
export const DEMO_FRONTEND_PORT = 5174;
export const DEMO_BACKEND_HOST = '127.0.0.1';
export const DEMO_BACKEND_PORT = 3002;
export const DEMO_AUTH_EMULATOR_HOST = '127.0.0.1:9099';
export const DEMO_FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
export const DEMO_EMULATOR_UI_HOST = '127.0.0.1:4000';

export const DEMO_CONFIG = /* @__PURE__ */ Object.freeze({
  projectId: DEMO_PROJECT_ID,
  apiKey: 'demo-api-key',
  authDomain: 'demo-sangam-local.firebaseapp.com',
  storageBucket: 'demo-sangam-local.appspot.com',
  messagingSenderId: '1234567890',
  appId: '1:1234567890:web:demosangam',
  frontendHost: DEMO_FRONTEND_HOST,
  frontendPort: DEMO_FRONTEND_PORT,
  backendHost: DEMO_BACKEND_HOST,
  backendPort: DEMO_BACKEND_PORT,
  backendOrigin: `http://${DEMO_BACKEND_HOST}:${DEMO_BACKEND_PORT}`,
  authEmulatorHost: DEMO_AUTH_EMULATOR_HOST,
  firestoreEmulatorHost: DEMO_FIRESTORE_EMULATOR_HOST,
  emulatorUiHost: DEMO_EMULATOR_UI_HOST,
  apiBaseUrl: ''
});

const FORBIDDEN_DEMO_SUBSTRINGS = [
  'sangam-30ac8',
  'esangam.vercel.app',
  'aiza',
  'private key',
  'client_secret',
  'gserviceaccount.com',
  'googleapis.com',
  'firebaseio.com',
  'vercel.app'
];

/**
 * Verifies that a demo config object contains only synthetic, non-sensitive values
 * tied strictly to `demo-sangam-local` and the dedicated loopback demo ports.
 *
 * @param {object} cfg
 */
export function assertSafeDemoConfig(cfg = DEMO_CONFIG) {
  if (!cfg || typeof cfg !== 'object') {
    throw new Error('DEMO ISOLATION ERROR: Demo config must be an object.');
  }

  for (const [key, value] of Object.entries(cfg)) {
    const serialized = String(value ?? '').toLowerCase();
    for (const forbidden of FORBIDDEN_DEMO_SUBSTRINGS) {
      if (serialized.includes(forbidden)) {
        throw new Error(
          `DEMO ISOLATION ERROR: Demo config field '${key}' contains forbidden production/secret marker '${forbidden}'.`
        );
      }
    }
  }

  if (cfg.projectId !== DEMO_PROJECT_ID) {
    throw new Error(
      `DEMO ISOLATION ERROR: Demo config projectId must be '${DEMO_PROJECT_ID}' (got '${cfg.projectId || '(empty)'}').`
    );
  }
  if (cfg.apiKey !== 'demo-api-key') {
    throw new Error(
      'DEMO ISOLATION ERROR: Demo config apiKey must be the synthetic placeholder "demo-api-key".'
    );
  }
  if (cfg.authDomain !== `${DEMO_PROJECT_ID}.firebaseapp.com`) {
    throw new Error(
      `DEMO ISOLATION ERROR: Demo config authDomain must match '${DEMO_PROJECT_ID}.firebaseapp.com'.`
    );
  }
  if (cfg.storageBucket !== `${DEMO_PROJECT_ID}.appspot.com`) {
    throw new Error(
      `DEMO ISOLATION ERROR: Demo config storageBucket must match '${DEMO_PROJECT_ID}.appspot.com'.`
    );
  }
  if (cfg.frontendHost !== '127.0.0.1' && cfg.frontendHost !== 'localhost') {
    throw new Error(`DEMO ISOLATION ERROR: Demo frontendHost must be loopback (got '${cfg.frontendHost}').`);
  }
  if (cfg.frontendPort !== DEMO_FRONTEND_PORT) {
    throw new Error(
      `DEMO ISOLATION ERROR: Demo frontendPort must use dedicated port ${DEMO_FRONTEND_PORT} (got '${cfg.frontendPort}').`
    );
  }
  if (cfg.backendHost !== '127.0.0.1' && cfg.backendHost !== 'localhost') {
    throw new Error(`DEMO ISOLATION ERROR: Demo backendHost must be loopback (got '${cfg.backendHost}').`);
  }
  if (cfg.backendPort !== DEMO_BACKEND_PORT) {
    throw new Error(
      `DEMO ISOLATION ERROR: Demo backendPort must use dedicated port ${DEMO_BACKEND_PORT} (got '${cfg.backendPort}').`
    );
  }
  if (cfg.authEmulatorHost !== DEMO_AUTH_EMULATOR_HOST) {
    throw new Error(
      `DEMO ISOLATION ERROR: Demo authEmulatorHost must be '${DEMO_AUTH_EMULATOR_HOST}' (got '${cfg.authEmulatorHost}').`
    );
  }
  if (cfg.firestoreEmulatorHost !== DEMO_FIRESTORE_EMULATOR_HOST) {
    throw new Error(
      `DEMO ISOLATION ERROR: Demo firestoreEmulatorHost must be '${DEMO_FIRESTORE_EMULATOR_HOST}' (got '${cfg.firestoreEmulatorHost}').`
    );
  }
  if (cfg.emulatorUiHost !== DEMO_EMULATOR_UI_HOST) {
    throw new Error(
      `DEMO ISOLATION ERROR: Demo emulatorUiHost must be '${DEMO_EMULATOR_UI_HOST}' (got '${cfg.emulatorUiHost}').`
    );
  }
  if (cfg.apiBaseUrl !== '') {
    throw new Error('DEMO ISOLATION ERROR: Demo apiBaseUrl must be empty (same-origin Vite proxy only).');
  }

  return cfg;
}

export default DEMO_CONFIG;
