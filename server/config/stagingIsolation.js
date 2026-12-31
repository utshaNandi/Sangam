import fs from 'node:fs';

export const KNOWN_PRODUCTION_PROJECTS = Object.freeze(new Set(['sangam-30ac8']));
export const KNOWN_PRODUCTION_HOSTS = Object.freeze(new Set(['esangam.vercel.app']));

const SERVICE_ACCOUNT_PROJECT_RE = /@([^.\s]+)\.iam\.gserviceaccount\.com$/i;
const OAUTH_CALLBACK_PATH = '/api/storage/google/callback';

function norm(value) {
  return String(value || '').trim();
}

function normLower(value) {
  return norm(value).toLowerCase();
}

function containsProductionMarker(value) {
  const s = normLower(value);
  if (!s) return false;
  return s.includes('sangam-30ac8') || s.includes('esangam.vercel.app');
}

function containsDemoMarker(value) {
  const s = normLower(value);
  if (!s) return false;
  return s === 'demo-api-key' || s.startsWith('demo-') || s.includes('demo-sangam-');
}

function isLoopbackUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

function extractProjectFromServiceAccountEmail(email) {
  const match = norm(email).match(SERVICE_ACCOUNT_PROJECT_RE);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Returns true ONLY when the caller explicitly declares staging mode via
 * `SANGAM_ENVIRONMENT=staging` or `VITE_SANGAM_ENVIRONMENT=staging`.
 *
 * Intentionally NEVER relies on `NODE_ENV` or `VERCEL_ENV`, because a separate
 * Vercel staging project runs its primary deployment with `NODE_ENV=production`
 * and `VERCEL_ENV=production`.
 */
export function isStagingEnvironment(env = process.env) {
  const backendEnv = normLower(env?.SANGAM_ENVIRONMENT);
  const frontendEnv = normLower(env?.VITE_SANGAM_ENVIRONMENT);
  return backendEnv === 'staging' || frontendEnv === 'staging';
}

/**
 * Returns true when an explicit non-empty Firebase project ID targets neither
 * the known production project (`sangam-30ac8`) nor a `demo-*` emulator project.
 */
export function isExplicitNonProdNonDemoProject(env = process.env) {
  const pid = normLower(env?.FIREBASE_PROJECT_ID || env?.VITE_FIREBASE_PROJECT_ID);
  if (!pid) return false;
  if (KNOWN_PRODUCTION_PROJECTS.has(pid)) return false;
  if (pid.startsWith('demo-')) return false;
  return true;
}

function normalizeHost(raw) {
  return normLower(raw)
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '');
}

/**
 * Returns true ONLY when the environment positively identifies itself as the
 * legitimate Sangam production deployment (`sangam-30ac8` / `esangam.vercel.app`)
 * with no conflicting staging marker.
 */
export function hasPositiveProductionIdentity(env = process.env) {
  if (isStagingEnvironment(env)) return false;
  const beMarker = normLower(env?.SANGAM_ENVIRONMENT);
  const feMarker = normLower(env?.VITE_SANGAM_ENVIRONMENT);
  if (beMarker && feMarker && beMarker !== feMarker) return false;
  if (beMarker && beMarker !== 'production') return false;
  if (feMarker && feMarker !== 'production') return false;

  const bePid = normLower(env?.FIREBASE_PROJECT_ID);
  const fePid = normLower(env?.VITE_FIREBASE_PROJECT_ID);
  if (bePid && fePid && bePid !== fePid) return false;
  if (bePid && !KNOWN_PRODUCTION_PROJECTS.has(bePid)) return false;
  if (fePid && !KNOWN_PRODUCTION_PROJECTS.has(fePid)) return false;

  const vercelProdHost = normalizeHost(env?.VERCEL_PROJECT_PRODUCTION_URL);
  if (vercelProdHost && !KNOWN_PRODUCTION_HOSTS.has(vercelProdHost)) return false;

  return (
    beMarker === 'production' ||
    feMarker === 'production' ||
    KNOWN_PRODUCTION_PROJECTS.has(bePid) ||
    KNOWN_PRODUCTION_PROJECTS.has(fePid) ||
    KNOWN_PRODUCTION_HOSTS.has(vercelProdHost)
  );
}

/**
 * Positive deployment identity guard (resolves Gap 12B2-3).
 *
 * Ensures that an unidentified or inconsistently configured cloud deployment
 * (`VERCEL` or `NODE_ENV=production`) can NEVER silently fall back to production
 * project `sangam-30ac8` or host `esangam.vercel.app`.
 *
 * Legitimate existing production (`esangam.vercel.app` / `sangam-30ac8`) passes
 * unchanged because Vercel injects `VERCEL_PROJECT_PRODUCTION_URL=esangam.vercel.app`
 * and production configures `FIREBASE_PROJECT_ID` / `VITE_FIREBASE_PROJECT_ID`.
 */
export function assertPositiveDeploymentIdentity(env = process.env, options = {}) {
  const beMarker = normLower(env?.SANGAM_ENVIRONMENT);
  const feMarker = normLower(env?.VITE_SANGAM_ENVIRONMENT);
  if (beMarker && feMarker && beMarker !== feMarker) {
    throw new Error(
      `DEPLOYMENT IDENTITY ERROR: Conflicting environment markers (SANGAM_ENVIRONMENT='${beMarker}' vs VITE_SANGAM_ENVIRONMENT='${feMarker}').`
    );
  }
  if (isStagingEnvironment(env)) {
    return assertValidStagingBackendConfig(env, options);
  }
  if (normLower(env?.SANGAM_DEMO_MODE) === 'true') {
    return { environment: 'demo' };
  }
  if (normLower(env?.NODE_ENV) === 'test' && normLower(env?.SANGAM_TEST_EMULATOR_MODE) === 'true') {
    return { environment: 'isolated_test' };
  }

  const isCloudOrProd = Boolean(env?.VERCEL) || normLower(env?.NODE_ENV) === 'production';
  if (!isCloudOrProd) {
    return { environment: 'local_or_test' };
  }

  const validKnownMarkers = new Set(['', 'production', 'staging']);
  if (!validKnownMarkers.has(beMarker)) {
    throw new Error(`DEPLOYMENT IDENTITY ERROR: Unknown SANGAM_ENVIRONMENT='${beMarker}'. Expected 'production' or 'staging'.`);
  }
  if (!validKnownMarkers.has(feMarker)) {
    throw new Error(`DEPLOYMENT IDENTITY ERROR: Unknown VITE_SANGAM_ENVIRONMENT='${feMarker}'. Expected 'production' or 'staging'.`);
  }

  const bePid = norm(env?.FIREBASE_PROJECT_ID);
  const fePid = norm(env?.VITE_FIREBASE_PROJECT_ID);
  if (bePid && fePid && bePid !== fePid) {
    throw new Error(
      `DEPLOYMENT IDENTITY ERROR: Frontend VITE_FIREBASE_PROJECT_ID ('${fePid}') disagrees with backend FIREBASE_PROJECT_ID ('${bePid}').`
    );
  }

  if (!hasPositiveProductionIdentity(env)) {
    throw new Error(
      'DEPLOYMENT IDENTITY ERROR: Unidentified deployment cannot fall back to production defaults (sangam-30ac8 / esangam.vercel.app). ' +
      'Explicitly set SANGAM_ENVIRONMENT=staging + VITE_SANGAM_ENVIRONMENT=staging (with staging config) or positively identify production ' +
      '(SANGAM_ENVIRONMENT=production, FIREBASE_PROJECT_ID=sangam-30ac8, or VERCEL_PROJECT_PRODUCTION_URL=esangam.vercel.app).'
    );
  }

  return {
    environment: 'production',
    projectId: bePid || fePid || 'sangam-30ac8'
  };
}

/**
 * Reads ONLY non-secret identity metadata (`project_id`, `client_email`) from a
 * service account JSON file. Never returns or logs `private_key` or tokens.
 */
function inspectServiceAccountFileMetadata(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, projectId: null, clientEmail: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      exists: true,
      projectId: typeof parsed?.project_id === 'string' ? norm(parsed.project_id) : null,
      clientEmail: typeof parsed?.client_email === 'string' ? norm(parsed.client_email) : null
    };
  } catch {
    return { exists: true, unreadable: true, projectId: null, clientEmail: null };
  }
}

/**
 * Validates that a candidate staging URL does not target production and meets
 * HTTPS / callback-path / non-loopback invariants.
 */
export function validateStagingUrl(rawUrl, label, { requireCallbackPath = false, isVercel = false } = {}) {
  const value = norm(rawUrl).replace(/\/+$/, '');
  if (!value) {
    throw new Error(`STAGING ISOLATION ERROR: Missing required ${label} in staging environment.`);
  }
  if (containsProductionMarker(value)) {
    throw new Error(`STAGING ISOLATION ERROR: ${label} must not reference production (${value}).`);
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`STAGING ISOLATION ERROR: ${label} is not a valid URL.`);
  }
  const isLoopback = isLoopbackUrl(value);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback && !isVercel)) {
    throw new Error(`STAGING ISOLATION ERROR: ${label} must use https:// (got '${parsed.protocol}').`);
  }
  if (isVercel && isLoopback) {
    throw new Error(`STAGING ISOLATION ERROR: ${label} must not point to localhost/127.0.0.1 on Vercel.`);
  }
  if (requireCallbackPath && parsed.pathname !== OAUTH_CALLBACK_PATH) {
    throw new Error(
      `STAGING ISOLATION ERROR: ${label} path must be exactly '${OAUTH_CALLBACK_PATH}' (got '${parsed.pathname}').`
    );
  }
  return value;
}

/**
 * Fail-closed staging configuration validator.
 *
 * Refuses initialization when:
 * - Demo, emulator, local read-only, or ADC flags are active.
 * - Required staging Firebase, OAuth, encryption, or URL config is missing.
 * - Production project IDs (`sangam-30ac8`), origins (`esangam.vercel.app`),
 *   OAuth callback URLs, or production credentials are detected.
 * - Frontend (`VITE_FIREBASE_PROJECT_ID`) and backend (`FIREBASE_PROJECT_ID`)
 *   Firebase projects differ (or conflict with `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT`).
 * - Any implicit production fallback could occur.
 *
 * Returns ONLY non-secret metadata.
 */
export function assertValidStagingBackendConfig(env = process.env, options = {}) {
  const requireFrontendProjectMatch = options.requireFrontendProjectMatch !== false;
  const requireOAuthAndUrls = options.requireOAuthAndUrls !== false;
  const requireEncryptionKey = options.requireEncryptionKey !== false;
  const isVercel = Boolean(env?.VERCEL);

  // 0. Refuse conflicting backend vs frontend environment markers (e.g., staging vs production)
  const backendMarker = normLower(env?.SANGAM_ENVIRONMENT);
  const frontendMarker = normLower(env?.VITE_SANGAM_ENVIRONMENT);
  if (backendMarker && frontendMarker && backendMarker !== frontendMarker) {
    throw new Error(
      `STAGING ISOLATION ERROR: Environment marker mismatch (SANGAM_ENVIRONMENT='${backendMarker}' vs VITE_SANGAM_ENVIRONMENT='${frontendMarker}').`
    );
  }

  // 1. Forbid mixing staging with demo, emulator, test-emulator, local read-only, or ADC modes
  const forbiddenTruthyFlags = [
    'SANGAM_DEMO_MODE',
    'VITE_SANGAM_DEMO_MODE',
    'VITE_USE_EMULATORS',
    'SANGAM_TEST_EMULATOR_MODE',
    'USE_LOCAL_ADC',
    'LOCAL_READ_ONLY_MODE',
    'DISABLE_GOOGLE_DRIVE_MUTATIONS'
  ];
  for (const flag of forbiddenTruthyFlags) {
    if (normLower(env?.[flag]) === 'true') {
      throw new Error(`STAGING ISOLATION ERROR: ${flag}=true is forbidden in staging mode.`);
    }
  }
  if (norm(env?.FIREBASE_AUTH_EMULATOR_HOST) || norm(env?.FIRESTORE_EMULATOR_HOST)) {
    throw new Error('STAGING ISOLATION ERROR: Emulator host variables must not be set in staging mode.');
  }
  if (norm(env?.K_SERVICE) || norm(env?.GAE_SERVICE)) {
    throw new Error('STAGING ISOLATION ERROR: Implicit GCP ADC runtimes (K_SERVICE/GAE_SERVICE) are not permitted in staging mode.');
  }
  if (norm(env?.VITE_DEV_API_PROXY_TARGET)) {
    throw new Error('STAGING ISOLATION ERROR: VITE_DEV_API_PROXY_TARGET must not be set in staging mode.');
  }

  // 2. Validate backend Firebase project ID
  const projectId = norm(env?.FIREBASE_PROJECT_ID);
  if (!projectId) {
    throw new Error('STAGING ISOLATION ERROR: FIREBASE_PROJECT_ID is required in staging mode (refusing fallback to sangam-30ac8).');
  }
  if (KNOWN_PRODUCTION_PROJECTS.has(projectId.toLowerCase()) || containsProductionMarker(projectId)) {
    throw new Error(`STAGING ISOLATION ERROR: Production Firebase project '${projectId}' is forbidden in staging mode.`);
  }
  if (containsDemoMarker(projectId)) {
    throw new Error(`STAGING ISOLATION ERROR: Demo Firebase project '${projectId}' is forbidden in staging mode.`);
  }

  // 3. Ensure frontend and surrounding cloud project IDs agree with backend
  const frontendProjectId = norm(env?.VITE_FIREBASE_PROJECT_ID);
  if (requireFrontendProjectMatch && !frontendProjectId) {
    throw new Error('STAGING ISOLATION ERROR: VITE_FIREBASE_PROJECT_ID is required in staging mode to verify frontend/backend project alignment.');
  }
  if (frontendProjectId && frontendProjectId !== projectId) {
    throw new Error(
      `STAGING ISOLATION ERROR: Frontend VITE_FIREBASE_PROJECT_ID ('${frontendProjectId}') does not match backend FIREBASE_PROJECT_ID ('${projectId}').`
    );
  }
  for (const key of ['GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT']) {
    const val = norm(env?.[key]);
    if (val && (containsProductionMarker(val) || val !== projectId)) {
      throw new Error(
        `STAGING ISOLATION ERROR: ${key} ('${val}') conflicts with staging FIREBASE_PROJECT_ID ('${projectId}').`
      );
    }
  }
  for (const key of ['VITE_FIREBASE_AUTH_DOMAIN', 'VITE_FIREBASE_STORAGE_BUCKET']) {
    const val = norm(env?.[key]);
    if (val && (containsProductionMarker(val) || containsDemoMarker(val))) {
      throw new Error(`STAGING ISOLATION ERROR: ${key} must target staging, not production or demo.`);
    }
  }

  // 4. Validate Firebase Admin credentials (NO ADC / project-id-only fallback in staging)
  const credFilePath = norm(env?.GOOGLE_APPLICATION_CREDENTIALS);
  const clientEmail = norm(env?.FIREBASE_CLIENT_EMAIL);
  const privateKey = norm(env?.FIREBASE_PRIVATE_KEY);
  let credentialMode;

  if (credFilePath) {
    if (containsProductionMarker(credFilePath)) {
      throw new Error('STAGING ISOLATION ERROR: GOOGLE_APPLICATION_CREDENTIALS path references production.');
    }
    const meta = inspectServiceAccountFileMetadata(credFilePath);
    if (meta.exists && meta.unreadable) {
      throw new Error('STAGING ISOLATION ERROR: GOOGLE_APPLICATION_CREDENTIALS JSON file could not be parsed.');
    }
    if (meta.exists) {
      if (!meta.projectId || containsProductionMarker(meta.projectId) || meta.projectId !== projectId) {
        throw new Error(
          `STAGING ISOLATION ERROR: Service account file project_id ('${meta.projectId || '(empty)'}') does not match staging FIREBASE_PROJECT_ID ('${projectId}').`
        );
      }
      if (meta.clientEmail && containsProductionMarker(meta.clientEmail)) {
        throw new Error('STAGING ISOLATION ERROR: Service account file client_email belongs to production.');
      }
      const saProj = extractProjectFromServiceAccountEmail(meta.clientEmail);
      if (saProj && saProj !== projectId.toLowerCase()) {
        throw new Error(
          `STAGING ISOLATION ERROR: Service account file client_email project ('${saProj}') does not match staging FIREBASE_PROJECT_ID ('${projectId}').`
        );
      }
    }
    credentialMode = 'service_account_file';
  } else if (clientEmail || privateKey) {
    if (!clientEmail || !privateKey) {
      throw new Error('STAGING ISOLATION ERROR: Both FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY are required.');
    }
    if (containsProductionMarker(clientEmail)) {
      throw new Error('STAGING ISOLATION ERROR: Production service account email is forbidden in staging mode.');
    }
    const saProj = extractProjectFromServiceAccountEmail(clientEmail);
    if (saProj && saProj !== projectId.toLowerCase()) {
      throw new Error(
        `STAGING ISOLATION ERROR: FIREBASE_CLIENT_EMAIL project ('${saProj}') does not match staging FIREBASE_PROJECT_ID ('${projectId}').`
      );
    }
    credentialMode = 'service_account_env';
  } else {
    throw new Error(
      'STAGING ISOLATION ERROR: Explicit staging service account credentials are required (GOOGLE_APPLICATION_CREDENTIALS or FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY).'
    );
  }

  // 5. Reject production hosts in Vercel environment markers
  for (const key of ['VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_URL']) {
    const val = norm(env?.[key]);
    if (val && containsProductionMarker(val)) {
      throw new Error(`STAGING ISOLATION ERROR: ${key} points to production host ('${val}').`);
    }
  }

  // 6. Validate API base, frontend, allowed origins, and OAuth callback URLs
  const apiBase = norm(env?.VITE_API_BASE_URL);
  if (apiBase && containsProductionMarker(apiBase)) {
    throw new Error(`STAGING ISOLATION ERROR: VITE_API_BASE_URL must not target production ('${apiBase}').`);
  }

  let redirectUri = null;
  let frontendUrl = null;
  if (requireOAuthAndUrls) {
    if (!norm(env?.GOOGLE_CLIENT_ID) || !norm(env?.GOOGLE_CLIENT_SECRET)) {
      throw new Error('STAGING ISOLATION ERROR: GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required in staging mode.');
    }
    redirectUri = validateStagingUrl(env?.GOOGLE_REDIRECT_URI, 'GOOGLE_REDIRECT_URI', {
      requireCallbackPath: true,
      isVercel
    });
    frontendUrl = validateStagingUrl(env?.FRONTEND_URL, 'FRONTEND_URL', {
      requireCallbackPath: false,
      isVercel
    });
    const allowedRaw = norm(env?.ALLOWED_ORIGINS);
    if (allowedRaw) {
      for (const origin of allowedRaw.split(',').map((o) => norm(o)).filter(Boolean)) {
        if (containsProductionMarker(origin)) {
          throw new Error(`STAGING ISOLATION ERROR: ALLOWED_ORIGINS must not include production origin ('${origin}').`);
        }
      }
    }
  } else {
    // Still block production markers even in narrow backend-only project checks
    if (norm(env?.GOOGLE_REDIRECT_URI) && containsProductionMarker(env.GOOGLE_REDIRECT_URI)) {
      throw new Error('STAGING ISOLATION ERROR: GOOGLE_REDIRECT_URI must not reference production.');
    }
    if (norm(env?.FRONTEND_URL) && containsProductionMarker(env.FRONTEND_URL)) {
      throw new Error('STAGING ISOLATION ERROR: FRONTEND_URL must not reference production.');
    }
  }

  // 7. Validate Picker App ID format when configured
  const pickerAppId = norm(env?.GOOGLE_PICKER_APP_ID);
  if (pickerAppId && !/^\d+$/.test(pickerAppId)) {
    throw new Error('STAGING ISOLATION ERROR: GOOGLE_PICKER_APP_ID must be a numeric Google Cloud Project Number.');
  }

  // 8. Require encryption key in staging mode
  if (requireEncryptionKey && !norm(env?.TOKEN_ENCRYPTION_KEY)) {
    throw new Error('STAGING ISOLATION ERROR: TOKEN_ENCRYPTION_KEY is required in staging mode.');
  }

  return {
    environment: 'staging',
    projectId,
    credentialMode,
    redirectUri,
    frontendUrl
  };
}

/**
 * Resolves the OAuth callback frontend URL safely in staging without ever
 * falling back to `esangam.vercel.app` or `localhost:5173`.
 */
export function resolveStagingFrontendUrl(env = process.env) {
  return validateStagingUrl(env?.FRONTEND_URL, 'FRONTEND_URL', {
    requireCallbackPath: false,
    isVercel: Boolean(env?.VERCEL)
  });
}

export default {
  KNOWN_PRODUCTION_PROJECTS,
  KNOWN_PRODUCTION_HOSTS,
  isStagingEnvironment,
  isExplicitNonProdNonDemoProject,
  hasPositiveProductionIdentity,
  assertPositiveDeploymentIdentity,
  validateStagingUrl,
  assertValidStagingBackendConfig,
  resolveStagingFrontendUrl
};
