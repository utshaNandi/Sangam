import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, connectAuthEmulator } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator } from 'firebase/firestore';
import { validateFrontendDemoConfig } from './demoGuard.js';
import {
  SAFE_LOCAL_PLACEHOLDER_PROJECT_ID,
  assertSafeLocalDevFirebaseConfig,
  isStagingFrontendEnvironment,
  assertValidStagingFrontendConfig,
  warnIfLocalDevTargetsProduction
} from './localDevSafety.js';

// Firebase configuration loaded strictly from Vite environment variables (with safe fallback for Node test runners)
const env = (typeof import.meta !== 'undefined' && import.meta.env) ? import.meta.env : {};

let localEmulatorBinding = null;
let validatedDemo = null;
let firebaseConfig;

// Require ALL explicit demo flags + DEV + MODE='frontend-demo' simultaneously.
// A single stray env var in normal `npm run dev` can NEVER activate demo mode.
// Literal `import.meta.env.DEV` lets Vite tree-shake demoGuard out of production builds.
if (
  import.meta.env?.DEV &&
  import.meta.env?.MODE === 'frontend-demo' &&
  import.meta.env?.VITE_SANGAM_DEMO_MODE === 'true' &&
  import.meta.env?.VITE_USE_EMULATORS === 'true'
) {
  validatedDemo = validateFrontendDemoConfig(import.meta.env);
  firebaseConfig = {
    apiKey: 'demo-api-key',
    authDomain: `${validatedDemo.projectId}.firebaseapp.com`,
    projectId: validatedDemo.projectId,
    storageBucket: `${validatedDemo.projectId}.appspot.com`,
    messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '1234567890',
    appId: import.meta.env.VITE_FIREBASE_APP_ID || '1:1234567890:web:demosangam',
  };
} else if (import.meta.env?.DEV) {
  // FD-044: Fail closed BEFORE initializeApp/getAuth/getFirestore in ordinary local dev.
  const devSafety = assertSafeLocalDevFirebaseConfig(env);
  if (devSafety.mode === 'local_emulator') {
    localEmulatorBinding = {
      projectId: devSafety.projectId,
      authUrl: devSafety.authEmulator.url,
      firestoreHost: devSafety.firestoreEmulator.host,
      firestorePort: devSafety.firestoreEmulator.port
    };
  } else if (devSafety.mode === 'production_opt_in' && typeof window !== 'undefined') {
    warnIfLocalDevTargetsProduction({
      projectId: devSafety.projectId,
      useEmulators: false,
      demoMode: false,
      isDev: true
    });
  }
  firebaseConfig = {
    apiKey: env.VITE_FIREBASE_API_KEY || 'demo-api-key',
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || `${devSafety.projectId}.firebaseapp.com`,
    projectId: devSafety.projectId,
    storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || `${devSafety.projectId}.appspot.com`,
    messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || '1234567890',
    appId: env.VITE_FIREBASE_APP_ID || '1:1234567890:web:local',
  };
} else {
  // Staging build: fail closed BEFORE initializeApp() on missing/prod/mismatched config
  if (isStagingFrontendEnvironment(env)) {
    assertValidStagingFrontendConfig(env);
  }
  // Production build OR offline Node test runner: never silently fall back to production projectId in tests
  const resolvedProjectId = env.VITE_FIREBASE_PROJECT_ID || (import.meta.env?.PROD ? '' : SAFE_LOCAL_PLACEHOLDER_PROJECT_ID);
  if (import.meta.env?.PROD && !resolvedProjectId) {
    throw new Error('CONFIGURATION ERROR: VITE_FIREBASE_PROJECT_ID must be configured for production builds.');
  }
  firebaseConfig = {
    apiKey: env.VITE_FIREBASE_API_KEY || 'demo-api-key',
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || `${resolvedProjectId}.firebaseapp.com`,
    projectId: resolvedProjectId,
    storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || `${resolvedProjectId}.appspot.com`,
    messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || '1234567890',
    appId: env.VITE_FIREBASE_APP_ID || '1:1234567890:web:mock',
  };
}

// Initialize Firebase app (prevent duplicate initialization in development HMR).
// In frontend-demo mode, refuse to reuse an existing app bound to any non-demo projectId.
const existingApps = getApps();
if (validatedDemo && existingApps.length > 0) {
  const existingProjectId = existingApps[0]?.options?.projectId;
  if (existingProjectId !== validatedDemo.projectId) {
    throw new Error(
      `DEMO ISOLATION ERROR: Refusing to reuse existing Firebase app with projectId '${existingProjectId}' in frontend-demo mode.`
    );
  }
}
const app = existingApps.length === 0 ? initializeApp(firebaseConfig) : getApp();

// Initialize Firebase Authentication & Cloud Firestore
export const auth = getAuth(app);
export const db = getFirestore(app);

// Connect to local loopback emulators in explicit DEV frontend-demo mode OR validated local emulator dev mode.
// Track exact emulator binding across HMR so reloads never drop or drift to production.
const activeEmulatorTarget = validatedDemo || localEmulatorBinding;
if (import.meta.env?.DEV && activeEmulatorTarget) {
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const prior = globalRef.__SANGAM_EMULATOR_STATE__;
  if (prior) {
    if (
      prior.projectId !== activeEmulatorTarget.projectId ||
      prior.authUrl !== activeEmulatorTarget.authUrl ||
      prior.firestoreHost !== activeEmulatorTarget.firestoreHost ||
      prior.firestorePort !== activeEmulatorTarget.firestorePort
    ) {
      throw new Error(
        'DEMO ISOLATION ERROR: HMR detected mismatched emulator binding; refusing to reconnect Firebase.'
      );
    }
  } else {
    connectAuthEmulator(auth, activeEmulatorTarget.authUrl, { disableWarnings: true });
    connectFirestoreEmulator(db, activeEmulatorTarget.firestoreHost, activeEmulatorTarget.firestorePort);
    globalRef.__SANGAM_EMULATOR_STATE__ = {
      projectId: activeEmulatorTarget.projectId,
      authUrl: activeEmulatorTarget.authUrl,
      firestoreHost: activeEmulatorTarget.firestoreHost,
      firestorePort: activeEmulatorTarget.firestorePort,
    };
  }
}

export default app;
