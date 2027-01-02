import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { getApps, initializeApp, cert, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import {
  isStagingEnvironment,
  assertValidStagingBackendConfig,
  assertPositiveDeploymentIdentity
} from './stagingIsolation.js';

export const DEMO_PROJECT_ID = 'demo-sangam-local';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

function isLoopbackEmulatorHost(raw) {
  const value = String(raw || '').trim();
  if (!value || value.includes('://') || value.includes('/')) return false;
  const parts = value.split(':');
  if (parts.length !== 2) return false;
  const host = parts[0].trim().toLowerCase();
  const port = Number(parts[1].trim());
  return LOOPBACK_HOSTS.has(host) && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Strictly validates that the backend environment satisfies every condition
 * required for offline, credential-free local emulator demo mode.
 * Throws loudly on any violation (never falls back to production or ADC).
 */
export function assertValidDemoBackendConfig(env = process.env) {
  if (env.NODE_ENV === 'production' || Boolean(env.VERCEL)) {
    throw new Error('DEMO ISOLATION ERROR: SANGAM_DEMO_MODE is strictly forbidden in production.');
  }
  if (env.SANGAM_DEMO_MODE !== 'true') {
    throw new Error('DEMO ISOLATION ERROR: SANGAM_DEMO_MODE must equal "true".');
  }
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  if (projectId !== DEMO_PROJECT_ID) {
    throw new Error(
      `DEMO ISOLATION ERROR: Demo backend requires exact FIREBASE_PROJECT_ID='${DEMO_PROJECT_ID}' (got '${projectId || '(empty)'}').`
    );
  }
  if (!isLoopbackEmulatorHost(env.FIREBASE_AUTH_EMULATOR_HOST)) {
    throw new Error(
      `DEMO ISOLATION ERROR: FIREBASE_AUTH_EMULATOR_HOST must be a valid loopback host:port (got '${env.FIREBASE_AUTH_EMULATOR_HOST || '(empty)'}').`
    );
  }
  if (!isLoopbackEmulatorHost(env.FIRESTORE_EMULATOR_HOST)) {
    throw new Error(
      `DEMO ISOLATION ERROR: FIRESTORE_EMULATOR_HOST must be a valid loopback host:port (got '${env.FIRESTORE_EMULATOR_HOST || '(empty)'}').`
    );
  }
  // Refuse conflicting project identifiers in surrounding shell environment
  for (const key of ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'VITE_FIREBASE_PROJECT_ID']) {
    const val = String(env[key] || '').trim();
    if (val && val !== DEMO_PROJECT_ID) {
      throw new Error(
        `DEMO ISOLATION ERROR: Conflicting ${key}='${val}' detected in SANGAM_DEMO_MODE. Expected '${DEMO_PROJECT_ID}' or unset.`
      );
    }
  }
  // Refuse any real cloud, ADC, or service account credentials in demo mode
  if (
    env.GOOGLE_APPLICATION_CREDENTIALS ||
    env.USE_LOCAL_ADC === 'true' ||
    env.FIREBASE_PRIVATE_KEY ||
    env.FIREBASE_CLIENT_EMAIL ||
    env.K_SERVICE ||
    env.GAE_SERVICE
  ) {
    throw new Error(
      'DEMO ISOLATION ERROR: Cloud, ADC, or service account credentials must NOT be set when SANGAM_DEMO_MODE=true.'
    );
  }
  return {
    projectId,
    authEmulatorHost: env.FIREBASE_AUTH_EMULATOR_HOST.trim(),
    firestoreEmulatorHost: env.FIRESTORE_EMULATOR_HOST.trim()
  };
}

/**
 * Non-throwing check returning true ONLY when all demo isolation invariants hold.
 */
export function isVerifiedDemoMode(env = process.env) {
  try {
    assertValidDemoBackendConfig(env);
    return true;
  } catch {
    return false;
  }
}

// NEVER load `.env` or `.env.local` in explicit demo mode or isolated emulator test mode
// so local/prod credentials cannot contaminate offline runs
const isIsolatedOfflineMode =
  process.env.SANGAM_DEMO_MODE === 'true' ||
  (process.env.NODE_ENV === 'test' && process.env.SANGAM_TEST_EMULATOR_MODE === 'true');
if (!isIsolatedOfflineMode) {
  dotenv.config();
  if (fs.existsSync('.env.local')) {
    dotenv.config({ path: '.env.local' });
  }
}

const TEST_ONLY_ALLOWED_FIRESTORE_HOST = '127.0.0.1:18080';
const TEST_ONLY_ALLOWED_AUTH_HOST = '127.0.0.1:19099';
const TEST_ONLY_FORBIDDEN_PROJECTS = new Set(['demo-sangam-local', 'sangam-30ac8', 'sangam-30ac8-test']);

function assertValidIsolatedTestModeEnv(env = process.env) {
  if (env.NODE_ENV !== 'test' || env.SANGAM_TEST_EMULATOR_MODE !== 'true') return null;
  if (env.VERCEL || env.K_SERVICE || env.GAE_SERVICE) {
    throw new Error('TEST ISOLATION ERROR: SANGAM_TEST_EMULATOR_MODE is forbidden in cloud/production runtimes.');
  }
  if (env.SANGAM_DEMO_MODE === 'true') {
    throw new Error('TEST ISOLATION ERROR: SANGAM_DEMO_MODE=true cannot be combined with SANGAM_TEST_EMULATOR_MODE=true.');
  }
  if (
    env.GOOGLE_APPLICATION_CREDENTIALS ||
    env.USE_LOCAL_ADC === 'true' ||
    env.FIREBASE_PRIVATE_KEY ||
    env.FIREBASE_CLIENT_EMAIL
  ) {
    throw new Error('TEST ISOLATION ERROR: Cloud, ADC, or service account credentials are forbidden in SANGAM_TEST_EMULATOR_MODE.');
  }
  const projectId = String(env.FIREBASE_PROJECT_ID || '').trim();
  if (!projectId || TEST_ONLY_FORBIDDEN_PROJECTS.has(projectId)) {
    throw new Error(`TEST ISOLATION ERROR: Forbidden or missing FIREBASE_PROJECT_ID='${projectId || '(empty)'}' in SANGAM_TEST_EMULATOR_MODE.`);
  }
  const fsHost = String(env.FIRESTORE_EMULATOR_HOST || '').trim();
  if (fsHost !== TEST_ONLY_ALLOWED_FIRESTORE_HOST) {
    throw new Error(`TEST ISOLATION ERROR: FIRESTORE_EMULATOR_HOST must be '${TEST_ONLY_ALLOWED_FIRESTORE_HOST}' in SANGAM_TEST_EMULATOR_MODE (got '${fsHost || '(empty)'}').`);
  }
  const authHost = String(env.FIREBASE_AUTH_EMULATOR_HOST || '').trim();
  if (authHost && authHost !== TEST_ONLY_ALLOWED_AUTH_HOST) {
    throw new Error(`TEST ISOLATION ERROR: FIREBASE_AUTH_EMULATOR_HOST must be '${TEST_ONLY_ALLOWED_AUTH_HOST}' in SANGAM_TEST_EMULATOR_MODE (got '${authHost}').`);
  }
  return { projectId, firestoreEmulatorHost: fsHost, authEmulatorHost: authHost || null };
}

let adminApp = null;
let initializedAuthMode = 'uninitialized';
let initializedServiceAccount = null;

/**
 * Resolves the configured Firebase project ID.
 * In demo mode, strictly returns DEMO_PROJECT_ID (never falls back to sangam-30ac8).
 *
 * @returns {string} The resolved Firebase project ID.
 */
export function getProjectId() {
  if (process.env.SANGAM_DEMO_MODE === 'true') {
    const validated = assertValidDemoBackendConfig(process.env);
    return validated.projectId;
  }
  if (process.env.NODE_ENV === 'test' && process.env.SANGAM_TEST_EMULATOR_MODE === 'true') {
    return assertValidIsolatedTestModeEnv(process.env).projectId;
  }
  if (isStagingEnvironment(process.env)) {
    return assertValidStagingBackendConfig(process.env, {
      requireFrontendProjectMatch: true,
      requireOAuthAndUrls: false,
      requireEncryptionKey: false
    }).projectId;
  }
  if (Boolean(process.env.VERCEL) || process.env.NODE_ENV === 'production') {
    return assertPositiveDeploymentIdentity(process.env, {
      requireFrontendProjectMatch: true,
      requireOAuthAndUrls: false,
      requireEncryptionKey: false
    }).projectId;
  }
  return (
    process.env.FIREBASE_PROJECT_ID ||
    process.env.VITE_FIREBASE_PROJECT_ID ||
    process.env.GOOGLE_CLOUD_PROJECT ||
    process.env.GCLOUD_PROJECT ||
    'sangam-30ac8'
  );
}

/**
 * Resolves the standard gcloud Application Default Credentials file location
 * without setting or mutating GOOGLE_APPLICATION_CREDENTIALS.
 */
function getDefaultAdcPath() {
  if (process.platform === 'win32' && process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'gcloud', 'application_default_credentials.json');
  }
  return path.join(os.homedir(), '.config', 'gcloud', 'application_default_credentials.json');
}

/**
 * Safely inspects ONLY non-secret metadata (type and impersonated service account email)
 * from the local gcloud ADC JSON file. Never returns tokens or source credentials.
 */
export function inspectLocalAdcFile() {
  const adcPath = getDefaultAdcPath();
  if (!fs.existsSync(adcPath)) {
    return { exists: false, type: null, impersonatedServiceAccount: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(adcPath, 'utf8'));
    const type = typeof parsed?.type === 'string' ? parsed.type : null;
    let impersonatedServiceAccount = null;
    if (typeof parsed?.service_account_impersonation_url === 'string') {
      const match = parsed.service_account_impersonation_url.match(/serviceAccounts\/([^:]+):/);
      impersonatedServiceAccount = match ? match[1] : null;
    }
    return { exists: true, type, impersonatedServiceAccount };
  } catch {
    return { exists: true, type: 'unreadable', impersonatedServiceAccount: null };
  }
}

/**
 * Returns non-secret metadata about the initialized Firebase Admin credential mode.
 */
export function getFirebaseAdminMetadata() {
  return {
    projectId: getProjectId(),
    authMode: initializedAuthMode,
    impersonatedServiceAccount: initializedServiceAccount
  };
}

/**
 * Initializes and returns the Firebase Admin SDK App instance.
 * Supports:
 * - Explicit isolated emulator demo mode (SANGAM_DEMO_MODE=true, demo-sangam-local, loopback emulators, zero creds).
 * 0. Explicit dev-only impersonated ADC (USE_LOCAL_ADC=true, non-prod only, refuses personal creds).
 * 1. File path via GOOGLE_APPLICATION_CREDENTIALS (loads cert synchronously).
 * 2. Individual environment variables (FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY).
 * 3. Google Cloud hosting platform default credentials (ADC) for GCP runtimes.
 * 4. Safe fallback to project ID configuration for emulator or unauthenticated contexts.
 *
 * @returns {import('firebase-admin/app').App} The initialized Firebase Admin App instance.
 */
export function getFirebaseAdmin() {
  const existingApps = getApps();
  if (existingApps.length > 0) {
    if (process.env.SANGAM_DEMO_MODE === 'true') {
      assertValidDemoBackendConfig(process.env);
      const existingProjectId = existingApps[0]?.options?.projectId;
      if (existingProjectId !== DEMO_PROJECT_ID) {
        throw new Error(
          `DEMO ISOLATION ERROR: Refusing to reuse existing Firebase Admin app with projectId '${existingProjectId}' in SANGAM_DEMO_MODE.`
        );
      }
    }
    if (isStagingEnvironment(process.env)) {
      const staging = assertValidStagingBackendConfig(process.env);
      const existingProjectId = existingApps[0]?.options?.projectId;
      if (existingProjectId !== staging.projectId) {
        throw new Error(
          `STAGING ISOLATION ERROR: Refusing to reuse existing Firebase Admin app with projectId '${existingProjectId}' in staging mode (expected '${staging.projectId}').`
        );
      }
    }
    return existingApps[0];
  }

  // Explicit staging mode — strict fail-closed validation, ZERO ADC or prod fallbacks
  if (isStagingEnvironment(process.env)) {
    const staging = assertValidStagingBackendConfig(process.env);
    process.env.GOOGLE_CLOUD_PROJECT = staging.projectId;
    process.env.GCLOUD_PROJECT = staging.projectId;
    if (staging.credentialMode === 'service_account_file') {
      const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
      if (!fs.existsSync(credPath)) {
        throw new Error(
          'STAGING ISOLATION ERROR: GOOGLE_APPLICATION_CREDENTIALS file does not exist (refusing ADC fallback).'
        );
      }
      adminApp = initializeApp({
        credential: cert(credPath),
        projectId: staging.projectId
      });
      initializedAuthMode = 'staging_service_account_file';
      return adminApp;
    }
    let privateKey = process.env.FIREBASE_PRIVATE_KEY.trim();
    if (
      (privateKey.startsWith('"') && privateKey.endsWith('"')) ||
      (privateKey.startsWith("'") && privateKey.endsWith("'"))
    ) {
      privateKey = privateKey.slice(1, -1);
    }
    privateKey = privateKey.replace(/\\n/g, '\n');
    adminApp = initializeApp({
      credential: cert({
        projectId: staging.projectId,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL.trim(),
        privateKey
      }),
      projectId: staging.projectId
    });
    initializedAuthMode = 'staging_service_account_env';
    return adminApp;
  }

  // Explicit isolated demo emulator mode — takes strict priority and NEVER falls through to Options 0-4
  if (process.env.SANGAM_DEMO_MODE === 'true') {
    const demo = assertValidDemoBackendConfig(process.env);
    process.env.GOOGLE_CLOUD_PROJECT = demo.projectId;
    process.env.GCLOUD_PROJECT = demo.projectId;
    adminApp = initializeApp({
      projectId: demo.projectId
    });
    initializedAuthMode = 'local_demo_emulator';
    initializedServiceAccount = null;
    return adminApp;
  }

  // Explicit isolated automated emulator test mode — NEVER falls through to Options 0-3 (ADC/service account)
  if (process.env.NODE_ENV === 'test' && process.env.SANGAM_TEST_EMULATOR_MODE === 'true') {
    const testCfg = assertValidIsolatedTestModeEnv(process.env);
    process.env.GOOGLE_CLOUD_PROJECT = testCfg.projectId;
    process.env.GCLOUD_PROJECT = testCfg.projectId;
    adminApp = initializeApp({
      projectId: testCfg.projectId
    });
    initializedAuthMode = 'isolated_test_emulator';
    initializedServiceAccount = null;
    return adminApp;
  }

  const projectId = getProjectId();
  const isProduction = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);

  // Populate standard environment variables for Google Auth / Firebase libraries
  if (!process.env.GOOGLE_CLOUD_PROJECT) {
    process.env.GOOGLE_CLOUD_PROJECT = projectId;
  }
  if (!process.env.GCLOUD_PROJECT) {
    process.env.GCLOUD_PROJECT = projectId;
  }
  if (!process.env.FIREBASE_PROJECT_ID) {
    process.env.FIREBASE_PROJECT_ID = projectId;
  }

  // Option 0: Explicit development-only impersonated ADC (no private key, never uses cert())
  if (!isProduction && process.env.NODE_ENV !== 'test' && process.env.TEST_MODE !== 'true' && process.env.USE_LOCAL_ADC === 'true') {
    if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
      throw new Error(
        'FATAL: Unset GOOGLE_APPLICATION_CREDENTIALS when USE_LOCAL_ADC=true. ADC files must not be passed to cert().'
      );
    }

    const adcMeta = inspectLocalAdcFile();
    if (!adcMeta.exists) {
      throw new Error(
        'FATAL: USE_LOCAL_ADC=true, but gcloud Application Default Credentials file was not found.'
      );
    }
    if (adcMeta.type !== 'impersonated_service_account') {
      throw new Error(
        `FATAL: Refusing local ADC of type '${adcMeta.type}'. Only 'impersonated_service_account' is allowed (personal credentials are blocked).`
      );
    }
    if (!adcMeta.impersonatedServiceAccount) {
      throw new Error(
        'FATAL: Local impersonated ADC file is missing a valid service_account_impersonation_url identity.'
      );
    }

    const expectedSa = (process.env.LOCAL_ADC_EXPECTED_SERVICE_ACCOUNT || '').trim().toLowerCase();
    if (expectedSa && adcMeta.impersonatedServiceAccount.toLowerCase() !== expectedSa) {
      throw new Error(
        `FATAL: Impersonated service account '${adcMeta.impersonatedServiceAccount}' does not match expected '${expectedSa}'.`
      );
    }

    adminApp = initializeApp({
      credential: applicationDefault(),
      projectId
    });
    initializedAuthMode = 'local_impersonated_adc';
    initializedServiceAccount = adcMeta.impersonatedServiceAccount;
    return adminApp;
  }

  // Option 1: File path via GOOGLE_APPLICATION_CREDENTIALS
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    try {
      const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS;
      const credential = (typeof credPath === 'string' && fs.existsSync(credPath))
        ? cert(credPath)
        : applicationDefault();

      adminApp = initializeApp({
        credential,
        projectId
      });
      initializedAuthMode = 'service_account_file';
      return adminApp;
    } catch (error) {
      console.warn('[FirebaseAdmin] Failed to initialize with GOOGLE_APPLICATION_CREDENTIALS:', error.message);
    }
  }

  // Option 2: Individual environment variables
  if (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
    try {
      let privateKey = process.env.FIREBASE_PRIVATE_KEY;
      if (typeof privateKey === 'string') {
        privateKey = privateKey.trim();
        if (
          (privateKey.startsWith('"') && privateKey.endsWith('"')) ||
          (privateKey.startsWith("'") && privateKey.endsWith("'"))
        ) {
          privateKey = privateKey.slice(1, -1);
        }
        privateKey = privateKey.replace(/\\n/g, '\n');
      }

      adminApp = initializeApp({
        credential: cert({
          projectId: projectId,
          clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
          privateKey: privateKey
        }),
        projectId
      });
      initializedAuthMode = 'service_account_env';
      return adminApp;
    } catch (error) {
      console.warn('[FirebaseAdmin] Failed to initialize with individual service account variables:', error.message);
    }
  }

  // Option 3: Application Default Credentials on GCP environments
  // Only attempt applicationDefault() when running in real GCP environments
  const isGcpEnvironment = Boolean(
    process.env.K_SERVICE ||
    process.env.GAE_SERVICE
  );
  if (isGcpEnvironment) {
    try {
      adminApp = initializeApp({
        credential: applicationDefault(),
        projectId
      });
      initializedAuthMode = 'gcp_adc';
      return adminApp;
    } catch (error) {
      console.warn('[FirebaseAdmin] Failed to initialize with GCP applicationDefault:', error.message);
    }
  }

  // Option 4: Project ID only — allowed ONLY in local development / emulator / test environments
  if (isProduction) {
    throw new Error(
      'FATAL: Firebase Admin SDK cannot initialize without service account credentials in production.'
    );
  }

  adminApp = initializeApp({
    projectId
  });
  initializedAuthMode = 'project_id_only';
  return adminApp;
}

/**
 * Returns Firebase Admin Auth service.
 */
export function getAdminAuth() {
  const app = getFirebaseAdmin();
  return getAuth(app);
}

/**
 * Returns Firebase Admin Firestore service.
 */
export function getAdminFirestore() {
  const app = getFirebaseAdmin();
  return getFirestore(app);
}

export default {
  DEMO_PROJECT_ID,
  getProjectId,
  getFirebaseAdmin,
  getAdminAuth,
  getAdminFirestore,
  inspectLocalAdcFile,
  getFirebaseAdminMetadata,
  assertValidDemoBackendConfig,
  isVerifiedDemoMode
};
