import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { getApps, initializeApp, cert, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';

// Ensure environment variables are loaded immediately in local development
dotenv.config();
if (fs.existsSync('.env.local')) {
  dotenv.config({ path: '.env.local' });
}

let adminApp = null;
let initializedAuthMode = 'uninitialized';
let initializedServiceAccount = null;

/**
 * Resolves the configured Firebase project ID.
 * Defaults to 'sangam-30ac8'.
 *
 * @returns {string} The resolved Firebase project ID.
 */
export function getProjectId() {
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
 * Supports multiple standard credential sources:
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
    return existingApps[0];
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
  getProjectId,
  getFirebaseAdmin,
  getAdminAuth,
  getAdminFirestore,
  inspectLocalAdcFile,
  getFirebaseAdminMetadata
};
