import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, connectAuthEmulator } from 'firebase/auth';
import { getFirestore, connectFirestoreEmulator } from 'firebase/firestore';
import { validateFrontendDemoConfig } from './demoGuard.js';

// Firebase configuration loaded strictly from Vite environment variables (with safe fallback for Node test runners)
const env = (typeof import.meta !== 'undefined' && import.meta.env) ? import.meta.env : {};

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
} else {
  firebaseConfig = {
    apiKey: env.VITE_FIREBASE_API_KEY || 'demo-api-key',
    authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || 'demo.firebaseapp.com',
    projectId: env.VITE_FIREBASE_PROJECT_ID || 'sangam-30ac8',
    storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || 'demo.appspot.com',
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

// Connect to local loopback emulators ONLY in explicit DEV frontend-demo mode.
// Track exact emulator binding across HMR so reloads never drop or drift to production.
if (
  import.meta.env?.DEV &&
  import.meta.env?.MODE === 'frontend-demo' &&
  import.meta.env?.VITE_SANGAM_DEMO_MODE === 'true' &&
  import.meta.env?.VITE_USE_EMULATORS === 'true' &&
  validatedDemo
) {
  const globalRef = typeof globalThis !== 'undefined' ? globalThis : {};
  const prior = globalRef.__SANGAM_EMULATOR_STATE__;
  if (prior) {
    if (
      prior.projectId !== validatedDemo.projectId ||
      prior.authUrl !== validatedDemo.authUrl ||
      prior.firestoreHost !== validatedDemo.firestoreHost ||
      prior.firestorePort !== validatedDemo.firestorePort
    ) {
      throw new Error(
        'DEMO ISOLATION ERROR: HMR detected mismatched emulator binding; refusing to reconnect Firebase.'
      );
    }
  } else {
    connectAuthEmulator(auth, validatedDemo.authUrl, { disableWarnings: true });
    connectFirestoreEmulator(db, validatedDemo.firestoreHost, validatedDemo.firestorePort);
    globalRef.__SANGAM_EMULATOR_STATE__ = {
      projectId: validatedDemo.projectId,
      authUrl: validatedDemo.authUrl,
      firestoreHost: validatedDemo.firestoreHost,
      firestorePort: validatedDemo.firestorePort,
    };
  }
}

export default app;
