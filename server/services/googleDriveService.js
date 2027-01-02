import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { OAuth2Client } from 'google-auth-library';
import { getAdminFirestore, isVerifiedDemoMode } from '../config/firebaseAdmin.js';
import { encrypt, decrypt } from './encryptionService.js';
import { MockGoogleDriveAdapter } from '../../scripts/demo_drive_adapter.mjs';
import { driveSyncCache } from './driveSyncCache.js';
import { resolvePrivateSubmissionFolder } from './privateSubmissionService.js';
import { driveFetch, readResponseWithTimeout, TIMEOUT_CATEGORIES } from '../utils/driveFetch.js';
import {
  isStagingEnvironment,
  isExplicitNonProdNonDemoProject,
  hasPositiveProductionIdentity,
  validateStagingUrl
} from '../config/stagingIsolation.js';

let sharedDemoDriveAdapter = null;
export function isDemoDriveActive() {
  return process.env.SANGAM_DEMO_MODE === 'true' && isVerifiedDemoMode(process.env);
}
export function getDemoDriveAdapter() {
  if (!isDemoDriveActive()) {
    throw new Error('DEMO ISOLATION ERROR: MockGoogleDriveAdapter is strictly forbidden outside verified demo mode.');
  }
  if (!sharedDemoDriveAdapter) {
    sharedDemoDriveAdapter = new MockGoogleDriveAdapter({ env: process.env });
  }
  return sharedDemoDriveAdapter;
}
function extractDemoTeacherUid(accessToken, fallback = 'demo-fac-001') {
  const raw = String(accessToken || '');
  return raw.startsWith('mock-demo-token:') ? raw.slice('mock-demo-token:'.length) : fallback;
}
import {
  CANONICAL_DEPARTMENT_MAP,
  normalizeInstitution,
  isSameInstitution,
  assertSameInstitution,
  isMatchingDepartment,
  isMatchingYear,
  isMatchingSection
} from '../utils/academicMatchers.js';
import {
  createAuthzError,
  isAccountActive,
  assertAccountActive,
  assertStaffPreAuthorized,
  normalizeRole,
  assertValidInstitution,
  isAllocationAuthorizedForScope
} from '../utils/accountAuthz.js';

// Scopes required for Sangam Google Drive coursework management
export const GOOGLE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile'
];

// Canonical name for newly created master folders (existing valid IDs keep legacy casing)
export const CANONICAL_COURSEWORK_FOLDER_NAME = 'Sangam coursework';

// Non-destructive inline caps for submission history metadata (ARCH-01: keeps Firestore docs well under 1 MiB)
export const MAX_INLINE_PREVIOUS_VERSIONS = 50;
export const MAX_INLINE_HISTORICAL_IDS = 50;

// Three-state privacy verification outcome for student submission destinations (P9-005)
export const PRIVACY_STATES = Object.freeze({
  VERIFIED_PRIVATE: 'VERIFIED_PRIVATE',
  EXPOSED: 'EXPOSED',
  UNVERIFIED: 'UNVERIFIED'
});

/**
 * Safely parses numeric maximum marks (preserving valid 0, returning null when absent/invalid).
 */
export function parseMaxMarks(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/**
 * Detects section strings (e.g. "Sec B", "Section A") mistakenly stored as roll numbers.
 */
function isSectionLikeString(value) {
  const s = String(value || '').trim();
  if (!s) return false;
  return /^(sec|section)\s*[-:]?\s*[a-z0-9]{1,3}$/i.test(s);
}

/**
 * Resolves a legitimate academic roll number across submission/user profile schema variations.
 * Never fabricates roll numbers or substitutes section names / UID fragments.
 */
export function resolveCanonicalRollNumber(...sources) {
  const ROLL_KEYS = ['studentRoll', 'rollNumber', 'rollNo', 'roll', 'enrollmentNo', 'registrationNo', 'studentId'];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const key of ROLL_KEYS) {
      const raw = src[key];
      if (raw === null || raw === undefined) continue;
      const val = String(raw).trim();
      if (!val || isSectionLikeString(val)) continue;
      if (/^(no roll(\s*no\.?)?|roll unavailable|n\/a|none|null|undefined|-|—)$/i.test(val)) continue;
      return val;
    }
  }
  return '';
}

/**
 * Deterministic HTTP/error classifier for Google Drive metadata inspection (ARCH-02).
 * Never treats ambiguous 404, 410, 401, 403, 429, 5xx, timeout, or malformed JSON
 * as proof of permanent deletion.
 */
export function classifyDriveHttpStatus(status, errText = '') {
  const text = String(errText || '');
  if (status === 401) {
    return { status: 'authorization_expired', code: 'GOOGLE_AUTH_REVOKED', ambiguous: true, temporaryError: false };
  }
  if (status === 403) {
    if (text.includes('rateLimitExceeded') || text.includes('userRateLimitExceeded')) {
      return { status: 'temporarily_unavailable', code: 'DRIVE_TEMPORARY_ERROR', ambiguous: true, temporaryError: true };
    }
    return { status: 'permission_unavailable', code: 'DRIVE_ACCESS_DENIED', ambiguous: true, temporaryError: false };
  }
  if (status === 404) {
    return { status: 'ambiguous', code: 'FOLDER_ACCESS_AMBIGUOUS', ambiguous: true, temporaryError: false };
  }
  if (status === 410) {
    return { status: 'access_uncertain', code: 'DRIVE_RESOURCE_GONE_UNCONFIRMED', ambiguous: true, temporaryError: false };
  }
  if (status === 429 || status >= 500) {
    return { status: 'temporarily_unavailable', code: 'DRIVE_TEMPORARY_ERROR', ambiguous: true, temporaryError: true };
  }
  return { status: 'access_uncertain', code: 'DRIVE_API_ERROR', ambiguous: true, temporaryError: false };
}

/**
 * Strips common academic honorifics for intuitive alphabetical sorting.
 */
export function stripHonorific(name) {
  return String(name || '').replace(/^(dr\.?|prof\.?|mr\.?|ms\.?|mrs\.?)\s+/i, '').trim();
}

/**
 * State store for OAuth 2.0 authorization requests backed by Firestore.
 * Enforces atomic single-use consumption and expiration in collection 'oauth_states'.
 */
export class OAuthStateManager {
  constructor(options = {}) {
    this.ttlMs = options.ttlMs || (10 * 60 * 1000); // 10 minutes
    this.customDb = options.customDb || null;

    // Test-only in-memory double: strictly forbidden in production
    const isTestEnv = (process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true');
    if (options.useTestDouble) {
      if (!isTestEnv) {
        throw new Error('SECURITY VIOLATION: OAuth state test double cannot be enabled outside of test environment.');
      }
      this.isTestDouble = true;
      this.testStore = new Map();
    } else {
      this.isTestDouble = false;
      this.testStore = null;
    }
  }

  getDb() {
    if (this.customDb) {
      return this.customDb;
    }
    const db = getAdminFirestore();
    if (!db) {
      throw new Error('Firestore is unavailable. OAuth state persistence failed closed.');
    }
    return db;
  }

  /**
   * Test-only helper to inject a mock Firestore database.
   * Strictly forbidden and fails closed in production.
   */
  setTestDb(mockDb) {
    const isTestEnv = (process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true');
    if (!isTestEnv) {
      throw new Error('SECURITY VIOLATION: setTestDb can only be called in test environment.');
    }
    this.customDb = mockDb;
  }

  /**
   * Test-only helper to enable in-memory state store.
   * Strictly forbidden and fails closed in production.
   */
  setTestDouble(enabled) {
    const isTestEnv = (process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true');
    if (!isTestEnv) {
      throw new Error('SECURITY VIOLATION: Test double can only be enabled in test environment.');
    }
    this.isTestDouble = Boolean(enabled);
    if (this.isTestDouble && !this.testStore) {
      this.testStore = new Map();
    }
  }

  /**
   * Generates a cryptographically random, single-use state token bound to a teacher UID
   * and persists it to Firestore with a 10-minute expiry. Never logs the state token.
   *
   * @param {string} teacherUid - The authenticated Firebase UID of the teacher.
   * @param {object} [customDb=null] - Optional database instance override.
   * @returns {Promise<string>} 64-character hexadecimal state token.
   */
  async createState(teacherUid, customDb = null) {
    assertLocalDriveMutationsAllowed('OAuth state creation');
    if (!teacherUid || typeof teacherUid !== 'string' || teacherUid.trim() === '') {
      throw new Error('teacherUid is required to generate OAuth state.');
    }

    const stateToken = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const docData = {
      teacherUid,
      createdAt: now,
      expiresAt: now + this.ttlMs
    };

    if (this.isTestDouble) {
      this.testStore.set(stateToken, docData);
      return stateToken;
    }

    const db = customDb || this.getDb();
    if (!db) {
      throw new Error('Firestore is unavailable. OAuth state persistence failed closed.');
    }

    try {
      await db.collection('oauth_states').doc(stateToken).set(docData);
      return stateToken;
    } catch (err) {
      console.error('[OAuthStateManager] Failed to persist OAuth state to Firestore (fail-closed):', err.message);
      throw new Error(`OAuth state persistence failed closed: ${err.message}`, { cause: err });
    }
  }

  /**
   * Validates and atomically consumes (deletes) the state token using a Firestore transaction.
   * Enforces atomic single-use, expiry validation, and structure validation.
   *
   * @param {string} stateToken - The state token returned in the OAuth callback.
   * @param {object} [customDb=null] - Optional database instance override.
   * @returns {Promise<{ teacherUid: string }|null>} State data if valid, or null if invalid/expired/consumed.
   */
  async consumeState(stateToken, customDb = null) {
    if (
      !stateToken ||
      typeof stateToken !== 'string' ||
      stateToken.length !== 64 ||
      !/^[0-9a-f]{64}$/.test(stateToken)
    ) {
      return null;
    }

    if (this.isTestDouble) {
      const record = this.testStore.get(stateToken);
      if (!record) {
        return null;
      }
      this.testStore.delete(stateToken);
      if (!record.teacherUid || typeof record.teacherUid !== 'string' || !record.expiresAt) {
        return null;
      }
      if (Date.now() > record.expiresAt) {
        return null;
      }
      return { teacherUid: record.teacherUid };
    }

    try {
      const db = customDb || this.getDb();
      if (!db) {
        throw new Error('Firestore is unavailable. OAuth state persistence failed closed.');
      }

      const docRef = db.collection('oauth_states').doc(stateToken);

      const result = await db.runTransaction(async (transaction) => {
        const docSnap = await transaction.get(docRef);
        if (!docSnap.exists) {
          return null;
        }

        const data = docSnap.data();
        if (
          !data ||
          !data.teacherUid ||
          typeof data.teacherUid !== 'string' ||
          !data.expiresAt ||
          typeof data.expiresAt !== 'number'
        ) {
          transaction.delete(docRef);
          return null;
        }

        if (Date.now() > data.expiresAt) {
          transaction.delete(docRef);
          return null;
        }

        transaction.delete(docRef);
        return { teacherUid: data.teacherUid };
      });

      return result;
    } catch (err) {
      console.error('[OAuthStateManager] State consumption failed closed:', err.message);
      throw new Error(`Failed to consume OAuth state: ${err.message}`, { cause: err });
    }
  }

  /**
   * Cleans up expired states from the store.
   */
  async cleanup() {
    if (this.isTestDouble) {
      const now = Date.now();
      for (const [key, value] of this.testStore.entries()) {
        if (now > value.expiresAt) {
          this.testStore.delete(key);
        }
      }
      return;
    }

    try {
      const db = this.getDb();
      const now = Date.now();
      const snapshot = await db.collection('oauth_states')
        .where('expiresAt', '<', now)
        .limit(100)
        .get();

      if (snapshot.empty) return;

      const batch = db.batch();
      snapshot.docs.forEach((doc) => {
        batch.delete(doc.ref);
      });
      await batch.commit();
    } catch {
      // Periodic cleanup failures are non-critical
    }
  }
}

export function isLocalDriveMutationsDisabled() {
  const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
  const isTest = process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true';
  if (isProd || isTest) return false;
  return process.env.DISABLE_GOOGLE_DRIVE_MUTATIONS === 'true' || process.env.LOCAL_READ_ONLY_MODE === 'true';
}

function assertLocalDriveMutationsAllowed(actionLabel = 'Google Drive token operation') {
  if (isLocalDriveMutationsDisabled()) {
    const err = new Error(
      `Forbidden: ${actionLabel} is disabled in local protected mode to prevent modifying production credentials.`
    );
    err.statusCode = 403;
    err.code = 'LOCAL_DRIVE_MUTATIONS_DISABLED';
    throw err;
  }
}

export const stateManager = new OAuthStateManager();

// Run periodic cleanup every 15 minutes (non-blocking), disabled in test/local read-only mode
const isOAuthCleanupDisabled =
  process.env.NODE_ENV === 'test' ||
  process.env.DISABLE_OAUTH_CLEANUP === 'true' ||
  process.env.LOCAL_READ_ONLY_MODE === 'true';
if (!isOAuthCleanupDisabled) {
  setInterval(() => stateManager.cleanup().catch(() => { }), 15 * 60 * 1000).unref();
}

/**
 * Service for managing Google OAuth 2.0 and Google Drive API credentials.
 */
/**
 * Resolves the Google OAuth callback redirect URI safely across local, preview,
 * and production deployments without allowing ephemeral `VERCEL_URL` preview
 * hosts to silently override `VERCEL_PROJECT_PRODUCTION_URL` in production.
 *
 * @param {object} [params={}]
 * @param {string} [params.explicitRedirectUri]
 * @param {Record<string, string|undefined>} [params.env=process.env]
 * @returns {string|undefined}
 */
export function resolveGoogleOAuthRedirectUri({ explicitRedirectUri, env = process.env } = {}) {
  const isVercel = Boolean(env.VERCEL);
  const vercelEnv = String(env.VERCEL_ENV || '').trim().toLowerCase();
  const isVercelProd = isVercel && vercelEnv !== 'preview' && vercelEnv !== 'development';
  const rawExplicit = String(explicitRedirectUri || env.GOOGLE_REDIRECT_URI || '').trim();

  // Explicit staging mode: NEVER fall back to production host ('esangam.vercel.app') or ephemeral VERCEL_URL
  if (isStagingEnvironment(env)) {
    return validateStagingUrl(rawExplicit, 'GOOGLE_REDIRECT_URI', {
      requireCallbackPath: true,
      isVercel
    });
  }

  // Defense-in-depth (12B2-3): on Vercel production/unclassified deployments,
  // NEVER silently fall back to 'esangam.vercel.app' without positive production identity.
  if (
    isVercelProd &&
    !rawExplicit &&
    !String(env.VERCEL_PROJECT_PRODUCTION_URL || '').trim() &&
    !hasPositiveProductionIdentity(env)
  ) {
    if (isExplicitNonProdNonDemoProject(env)) {
      throw new Error(
        'STAGING ISOLATION ERROR: Explicit non-production FIREBASE_PROJECT_ID requires explicit GOOGLE_REDIRECT_URI or VERCEL_PROJECT_PRODUCTION_URL (refusing fallback to esangam.vercel.app).'
      );
    }
    throw new Error(
      'DEPLOYMENT IDENTITY ERROR: Refusing silent OAuth callback fallback to esangam.vercel.app without positive production identity.'
    );
  }

  const prodHost = String(env.VERCEL_PROJECT_PRODUCTION_URL || 'esangam.vercel.app')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  const previewHost = String(env.VERCEL_URL || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');

  if (rawExplicit) {
    const normalized = rawExplicit.replace(/\/+$/, '');
    const isLoopback = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(normalized);
    if (isVercelProd && isLoopback) {
      return `https://${prodHost}/api/storage/google/callback`;
    }
    return normalized;
  }

  if (isVercelProd) {
    return `https://${prodHost}/api/storage/google/callback`;
  }
  if (isVercel && previewHost) {
    return `https://${previewHost}/api/storage/google/callback`;
  }
  return undefined;
}

export class GoogleDriveService {
  /**
   * @param {object} [config={}] - Optional configuration override for testing.
   */
  constructor(config = {}) {
    this.clientId = config.clientId || process.env.GOOGLE_CLIENT_ID;
    this.clientSecret = config.clientSecret || process.env.GOOGLE_CLIENT_SECRET;
    this.redirectUri = config.redirectUri || undefined;
    this.customDb = config.customDb || null;
    this.customOAuthClient = config.customOAuthClient || null;
    this.customDriveApi = config.customDriveApi || null;
    this.refreshLocks = new Map();
    this.folderLocks = new Map();
  }

  /**
   * Returns an initialized OAuth2Client instance.
   *
   * @returns {OAuth2Client}
   * @throws {Error} If credentials are not configured.
   */
  getOAuth2Client() {
    if (this.customOAuthClient) {
      return this.customOAuthClient;
    }

    const clientId = this.clientId || process.env.GOOGLE_CLIENT_ID;
    const clientSecret = this.clientSecret || process.env.GOOGLE_CLIENT_SECRET;
    const redirectUri = resolveGoogleOAuthRedirectUri({
      explicitRedirectUri: this.redirectUri,
      env: process.env
    });

    if (!clientId || !clientSecret || !redirectUri) {
      throw new Error(
        'Google OAuth configuration incomplete. Required environment variables: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI.'
      );
    }

    return new OAuth2Client(clientId, clientSecret, redirectUri);
  }

  /**
   * Generates a Google consent screen authorization URL bound to a specific state.
   *
   * @param {string} state - The cryptographically random state token.
   * @returns {string} Full Google OAuth consent URL.
   */
  getAuthorizationUrl(state) {
    const oauth2Client = this.getOAuth2Client();
    return oauth2Client.generateAuthUrl({
      access_type: 'offline', // Required to receive a refresh token
      prompt: 'consent select_account',     // Forces consent to ensure refresh token is returned
      scope: GOOGLE_OAUTH_SCOPES,
      include_granted_scopes: true,
      state
    });
  }

  /**
   * Exchanges an authorization code for access and refresh tokens.
   *
   * @param {string} code - Authorization code from Google callback.
   * @returns {Promise<{ tokens: object }>}
   */
  async exchangeCodeForTokens(code) {
    if (!code) {
      throw new Error('Authorization code is required.');
    }
    const oauth2Client = this.getOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    return tokens;
  }

  /**
   * Retrieves verified user profile information from Google using an access token or ID token.
   *
   * @param {string} accessToken - Valid Google access token.
   * @returns {Promise<{ email: string, name: string }>}
   */
  async fetchUserProfile(accessToken) {
    if (!accessToken) {
      throw new Error('Access token is required to fetch user profile.');
    }

    const response = await driveFetch(
      'https://www.googleapis.com/oauth2/v2/userinfo',
      { headers: { Authorization: `Bearer ${accessToken}` } },
      { timeoutMs: TIMEOUT_CATEGORIES.PROFILE, retries: 1 }
    );

    if (!response.ok) {
      const errText = await response.text();
      throw new Error(`Failed to fetch Google user profile: ${response.status} ${errText}`);
    }

    const profile = await response.json();
    if (!profile.email) {
      throw new Error('Google userinfo response did not contain a valid email address.');
    }

    return {
      id: profile.id ? String(profile.id).trim() : '',
      email: profile.email,
      name: profile.name || ''
    };
  }

  /**
   * Revokes a Google token (access or refresh token).
   *
   * @param {string} token - The raw token string to revoke.
   * @returns {Promise<boolean>} True if revocation succeeded, false if error.
   */
  async revokeToken(token) {
    if (!token) return false;
    try {
      const url = `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(token)}`;
      const res = await driveFetch(
        url,
        { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
        { timeoutMs: TIMEOUT_CATEGORIES.OAUTH, retries: 0 }
      );
      return res.ok;
    } catch (err) {
      console.warn('[GoogleDriveService] Token revocation request failed:', err.message);
      return false;
    }
  }

  /**
   * Retrieves the Firestore database instance.
   */
  getDb() {
    return this.customDb || getAdminFirestore();
  }

  /**
   * Test-only helper to inject a mock Firestore database.
   * Strictly forbidden and fails closed in production.
   */
  setTestDb(mockDb) {
    const isTestEnv = (process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true');
    if (!isTestEnv) {
      throw new Error('SECURITY VIOLATION: setTestDb can only be called in test environment.');
    }
    this.customDb = mockDb;
  }

  /**
   * Test-only helper to inject a mock Drive API adapter.
   * Strictly forbidden and fails closed in production.
   */
  setTestDriveApi(mockApi) {
    const isTestEnv = (process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true');
    if (!isTestEnv) {
      throw new Error('SECURITY VIOLATION: setTestDriveApi can only be called in test environment.');
    }
    this.customDriveApi = mockApi;
  }

  /**
   * Alias for setTestDriveApi.
   */
  setCustomDriveApi(mockApi) {
    return this.setTestDriveApi(mockApi);
  }

  /**
   * Saves or updates the teacher's encrypted Google Drive integration in Firestore.
   *
   * @param {string} teacherUid - The authenticated teacher UID.
   * @param {object} integrationData - Data containing raw tokens and profile.
   * @param {string} [encryptionKey=null] - Optional encryption key override for testing.
   */
  async saveIntegration(teacherUid, integrationData, encryptionKey = null) {
    assertLocalDriveMutationsAllowed('Google Drive token creation/overwrite');
    const { tokens, profile } = integrationData || {};

    if (!tokens || !tokens.access_token) {
      throw new Error('Cannot save integration without access_token.');
    }

    const incomingGoogleAccountId = typeof profile?.id === 'string' ? profile.id.trim() : '';
    const incomingEmail = typeof profile?.email === 'string' ? profile.email.trim() : '';
    const incomingEmailLower = incomingEmail.toLowerCase();

    if (!incomingGoogleAccountId) {
      const err = new Error('Google account identity could not be verified. Please retry authorization.');
      err.statusCode = 400;
      err.code = 'MISSING_GOOGLE_ACCOUNT_ID';
      throw err;
    }

    if (!incomingEmail) {
      const err = new Error('Google account email could not be verified.');
      err.statusCode = 400;
      err.code = 'MISSING_GOOGLE_ACCOUNT_EMAIL';
      throw err;
    }

    // Encrypt access token (and refresh token if provided) outside Firestore transaction
    const encryptedAccess = encrypt(tokens.access_token, encryptionKey);
    const encryptedNewRefresh = tokens.refresh_token
      ? encrypt(tokens.refresh_token, encryptionKey)
      : null;

    const db = this.getDb();
    const docRef = db.collection('faculty_storage_integrations').doc(teacherUid);
    const nowIso = new Date().toISOString();

    const validateAndBuild = (existing) => {
      if (existing) {
        const storedGoogleId = typeof existing.googleAccountId === 'string'
          ? existing.googleAccountId.trim()
          : '';
        const storedEmailLower = typeof existing.accountEmail === 'string'
          ? existing.accountEmail.trim().toLowerCase()
          : '';

        if (storedGoogleId) {
          // Immutable Google account ID takes absolute precedence over email
          if (storedGoogleId !== incomingGoogleAccountId) {
            const err = new Error('A different Google account is already bound to this faculty profile. Please reconnect with the originally linked Google account.');
            err.statusCode = 409;
            err.code = 'GOOGLE_ACCOUNT_MISMATCH';
            throw err;
          }
        } else if (storedEmailLower) {
          // Legacy email-only record compatibility: allow backfill ONLY when email matches exactly
          if (storedEmailLower !== incomingEmailLower) {
            const err = new Error('A different Google account is already bound to this faculty profile. Please reconnect with the originally linked Google account.');
            err.statusCode = 409;
            err.code = 'GOOGLE_ACCOUNT_MISMATCH';
            throw err;
          }
        } else {
          // Ambiguous ownership: preserve existing data and fail safely
          const err = new Error('Existing Google Drive integration ownership is ambiguous. Contact administrator before reconnecting.');
          err.statusCode = 409;
          err.code = 'GOOGLE_ACCOUNT_MISMATCH';
          throw err;
        }
      }

      let encryptedRefresh = encryptedNewRefresh;
      if (!encryptedRefresh && existing && existing.encryptedRefreshToken) {
        // Safe to preserve existing refresh token because account identity passed verification
        encryptedRefresh = {
          encryptedData: existing.encryptedRefreshToken,
          iv: existing.refreshTokenIv,
          authTag: existing.refreshTokenAuthTag
        };
      }

      if (!encryptedRefresh) {
        const err = new Error(
          'Missing refresh token from Google OAuth exchange. Ensure prompt=consent and access_type=offline.'
        );
        err.statusCode = 400;
        err.code = 'MISSING_REFRESH_TOKEN';
        throw err;
      }

      const nextGeneration = (Number(existing?.connectionGeneration) || 0) + 1;
      const docData = {
        facultyUid: teacherUid,
        provider: 'google',
        googleAccountId: incomingGoogleAccountId,
        accountEmail: incomingEmail,
        accountName: profile.name || existing?.accountName || '',
        status: 'connected',
        encryptedAccessToken: encryptedAccess.encryptedData,
        accessTokenIv: encryptedAccess.iv,
        accessTokenAuthTag: encryptedAccess.authTag,
        encryptedRefreshToken: encryptedRefresh.encryptedData,
        refreshTokenIv: encryptedRefresh.iv,
        refreshTokenAuthTag: encryptedRefresh.authTag,
        scope: tokens.scope || GOOGLE_OAUTH_SCOPES.join(' '),
        tokenExpiresAt: tokens.expiry_date || Date.now() + 3600 * 1000,
        connectionGeneration: nextGeneration,
        connectedAt: existing?.connectedAt || nowIso,
        disconnectedAt: null,
        updatedAt: nowIso,
        refreshLockUntil: null,
        lastError: null
      };

      // Preserve existing master folder binding across reconnects (including legacy capitalization)
      if (existing?.rootFolderId) {
        docData.rootFolderId = existing.rootFolderId;
      }
      if (existing?.rootFolderName) {
        docData.rootFolderName = existing.rootFolderName;
      }
      if (existing?.rootFolderCreatedAt) {
        docData.rootFolderCreatedAt = existing.rootFolderCreatedAt;
      }
      if (existing?.rootFolderUpdatedAt) {
        docData.rootFolderUpdatedAt = existing.rootFolderUpdatedAt;
      }

      return docData;
    };

    if (typeof db.runTransaction === 'function') {
      const out = await db.runTransaction(async (transaction) => {
        const snap = await transaction.get(docRef);
        const existing = snap.exists ? snap.data() : null;
        const docData = validateAndBuild(existing);
        transaction.set(docRef, docData, { merge: true });
        return docData;
      });
      driveSyncCache.invalidateTeacher(teacherUid);
      return out;
    }

    const existing = await this.getIntegration(teacherUid);
    const docData = validateAndBuild(existing);
    await docRef.set(docData, { merge: true });
    driveSyncCache.invalidateTeacher(teacherUid);
    return docData;
  }

  /**
   * Fetches the stored integration record for a teacher.
   *
   * @param {string} teacherUid
   * @returns {Promise<object|null>}
   */
  async getIntegration(teacherUid) {
    const db = this.getDb();
    const docRef = db.collection('faculty_storage_integrations').doc(teacherUid);
    const snap = await docRef.get();
    if (!snap.exists) {
      return null;
    }
    return snap.data();
  }

  /**
   * Retrieves a valid Google access token for a teacher, automatically refreshing
   * credentials server-side and persisting re-encrypted tokens when expired or within 5 minutes of expiry.
   *
   * @param {string} teacherUid - Authenticated teacher Firebase UID.
   * @param {string} [encryptionKey=null] - Optional encryption key override.
   * @returns {Promise<string>} Plaintext valid access token.
   */
  async getValidAccessToken(teacherUid, encryptionKey = null) {
    if (!teacherUid || typeof teacherUid !== 'string' || teacherUid.trim() === '') {
      throw new Error('teacherUid is required to retrieve an access token.');
    }

    if (isDemoDriveActive()) {
      const record = await this.getIntegration(teacherUid);
      if (!record || record.status !== 'connected') {
        throw new Error('No Google Drive integration found for teacher.');
      }
      return `mock-demo-token:${teacherUid}`;
    }

    // Handle concurrent refresh requests safely: deduplicate in-flight promises
    if (this.refreshLocks.has(teacherUid)) {
      return await this.refreshLocks.get(teacherUid);
    }

    const refreshTask = (async () => {
      const record = await this.getIntegration(teacherUid);
      if (!record || record.status !== 'connected') {
        const err = new Error('No active Google Drive integration found for teacher.');
        err.statusCode = 424;
        err.code = 'DRIVE_NOT_CONNECTED';
        throw err;
      }
      const capturedGeneration = Number(record.connectionGeneration) || 0;
      const capturedGoogleAccountId = typeof record.googleAccountId === 'string'
        ? record.googleAccountId.trim()
        : '';

      if (!record.encryptedAccessToken || !record.accessTokenIv || !record.accessTokenAuthTag) {
        throw new Error('Incomplete Google Drive credentials: missing encrypted access token.');
      }

      const now = Date.now();
      const SAFETY_MARGIN_MS = 5 * 60 * 1000; // 5 minutes
      const tokenExpiresAt = typeof record.tokenExpiresAt === 'number' ? record.tokenExpiresAt : 0;

      // 1. If token expiry is safely more than 5 minutes away, decrypt and return
      if (tokenExpiresAt - now > SAFETY_MARGIN_MS) {
        try {
          return decrypt(
            {
              encryptedData: record.encryptedAccessToken,
              iv: record.accessTokenIv,
              authTag: record.accessTokenAuthTag
            },
            encryptionKey
          );
        } catch {
          throw new Error('Failed to decrypt stored Google access token.');
        }
      }

      // 2. Token is expired or near expiry (<= 5 min) -> refresh credentials server-side
      assertLocalDriveMutationsAllowed('Google Drive token refresh');
      if (!record.encryptedRefreshToken || !record.refreshTokenIv || !record.refreshTokenAuthTag) {
        throw new Error('Cannot refresh access token: missing encrypted refresh token.');
      }

      const db = this.getDb();
      const docRef = db.collection('faculty_storage_integrations').doc(teacherUid);
      const LEASE_TTL_MS = 15000;
      const MAX_LEASE_ATTEMPTS = 4;
      const POLL_WAIT_MS = 120;
      const lockOwnerId = crypto.randomUUID();

      let leaseAcquired = false;
      let latestRecord = record;

      for (let attempt = 0; attempt < MAX_LEASE_ATTEMPTS; attempt++) {
        if (typeof db.runTransaction === 'function') {
          let reusedToken = null;
          let shouldWait = false;
          let supersededBeforeRefresh = false;

          await db.runTransaction(async (transaction) => {
            const snap = await transaction.get(docRef);
            if (!snap.exists) {
              supersededBeforeRefresh = true;
              return;
            }
            const curr = snap.data() || {};
            latestRecord = curr;
            if (curr.status !== 'connected') {
              supersededBeforeRefresh = true;
              return;
            }
            const currGen = Number(curr.connectionGeneration) || 0;
            if (currGen !== capturedGeneration) {
              supersededBeforeRefresh = true;
              return;
            }
            const currGoogleId = typeof curr.googleAccountId === 'string' ? curr.googleAccountId.trim() : '';
            if (capturedGoogleAccountId && currGoogleId && currGoogleId !== capturedGoogleAccountId) {
              supersededBeforeRefresh = true;
              return;
            }

            const txNow = Date.now();
            if (
              typeof curr.tokenExpiresAt === 'number' &&
              curr.tokenExpiresAt - txNow > SAFETY_MARGIN_MS &&
              curr.encryptedAccessToken && curr.accessTokenIv && curr.accessTokenAuthTag
            ) {
              reusedToken = decrypt(
                {
                  encryptedData: curr.encryptedAccessToken,
                  iv: curr.accessTokenIv,
                  authTag: curr.accessTokenAuthTag
                },
                encryptionKey
              );
              return;
            }

            const activeLease =
              typeof curr.refreshLockUntil === 'number' &&
              curr.refreshLockUntil > txNow &&
              curr.refreshLockOwner &&
              curr.refreshLockOwner !== lockOwnerId;
            if (activeLease) {
              shouldWait = true;
              return;
            }

            transaction.set(
              docRef,
              {
                refreshLockOwner: lockOwnerId,
                refreshLockGeneration: capturedGeneration,
                refreshLockUntil: txNow + LEASE_TTL_MS,
                updatedAt: new Date(txNow).toISOString()
              },
              { merge: true }
            );
            leaseAcquired = true;
          });

          if (reusedToken) {
            return reusedToken;
          }
          if (supersededBeforeRefresh) {
            const err = new Error('Google Drive connection changed during token refresh. Please retry.');
            err.statusCode = 409;
            err.code = 'INTEGRATION_SUPERSEDED';
            throw err;
          }
          if (leaseAcquired) {
            break;
          }
          if (shouldWait) {
            await new Promise((resolve) => setTimeout(resolve, POLL_WAIT_MS));
            continue;
          }
        } else {
          leaseAcquired = true;
          break;
        }
      }

      if (!leaseAcquired) {
        // Bounded wait exhausted: check once more if the lease owner committed fresh credentials
        const refreshedRecord = await this.getIntegration(teacherUid);
        if (
          refreshedRecord &&
          refreshedRecord.status === 'connected' &&
          (Number(refreshedRecord.connectionGeneration) || 0) === capturedGeneration &&
          typeof refreshedRecord.tokenExpiresAt === 'number' &&
          refreshedRecord.tokenExpiresAt - Date.now() > SAFETY_MARGIN_MS &&
          refreshedRecord.encryptedAccessToken && refreshedRecord.accessTokenIv && refreshedRecord.accessTokenAuthTag
        ) {
          return decrypt(
            {
              encryptedData: refreshedRecord.encryptedAccessToken,
              iv: refreshedRecord.accessTokenIv,
              authTag: refreshedRecord.accessTokenAuthTag
            },
            encryptionKey
          );
        }
        const err = new Error('Google token refresh is currently busy. Please retry shortly.');
        err.statusCode = 503;
        err.code = 'TOKEN_REFRESH_IN_PROGRESS';
        err.isTemporary = true;
        throw err;
      }

      const releaseOwnLease = async (extraFields = null) => {
        try {
          if (typeof db.runTransaction === 'function') {
            await db.runTransaction(async (transaction) => {
              const snap = await transaction.get(docRef);
              if (!snap.exists) return;
              const curr = snap.data() || {};
              if (curr.refreshLockOwner !== lockOwnerId) return;
              transaction.set(
                docRef,
                {
                  ...(extraFields || {}),
                  refreshLockOwner: null,
                  refreshLockGeneration: null,
                  refreshLockUntil: null
                },
                { merge: true }
              );
            });
          } else {
            await docRef.set(
              {
                ...(extraFields || {}),
                refreshLockOwner: null,
                refreshLockGeneration: null,
                refreshLockUntil: null
              },
              { merge: true }
            );
          }
        } catch {
          // Non-fatal lease cleanup guard
        }
      };

      let rawRefreshToken;
      try {
        rawRefreshToken = decrypt(
          {
            encryptedData: latestRecord.encryptedRefreshToken,
            iv: latestRecord.refreshTokenIv,
            authTag: latestRecord.refreshTokenAuthTag
          },
          encryptionKey
        );
      } catch {
        await releaseOwnLease();
        throw new Error('Failed to decrypt stored Google refresh token.');
      }

      if (!rawRefreshToken || typeof rawRefreshToken !== 'string') {
        await releaseOwnLease();
        throw new Error('Decrypted refresh token is invalid or empty.');
      }

      const oauth2Client = this.getOAuth2Client();
      oauth2Client.setCredentials({ refresh_token: rawRefreshToken });

      // Bound refresh call strictly under the 15s Firestore lease TTL so hung calls cannot outlive the lock
      const refreshTimeoutMs = Math.min(Number(TIMEOUT_CATEGORIES.OAUTH) || 10_000, 12_000);
      let refreshTimer = null;
      let refreshedCredentials;
      try {
        const res = await Promise.race([
          oauth2Client.refreshAccessToken(),
          new Promise((_, reject) => {
            refreshTimer = setTimeout(() => {
              const tErr = new Error('Google token refresh timed out.');
              tErr.statusCode = 504;
              tErr.code = 'DRIVE_TIMEOUT';
              tErr.isTemporary = true;
              reject(tErr);
            }, refreshTimeoutMs);
          })
        ]);
        refreshedCredentials = res.credentials;
      } catch (providerErr) {
        const errStr = [
          providerErr?.message || '',
          providerErr?.response?.data?.error || '',
          providerErr?.response?.data?.error_description || ''
        ].join(' ').toLowerCase();
        const isRevoked = errStr.includes('invalid_grant') || errStr.includes('revoked');

        if (!isRevoked) {
          // Temporary provider/network failure: release ONLY our own lease; keep credentials intact
          await releaseOwnLease({
            lastError: 'Google token refresh request failed.',
            updatedAt: new Date().toISOString()
          });
          const tempErr = new Error('Google Drive is temporarily unavailable while refreshing authorization. Please try again.');
          tempErr.statusCode = 503;
          tempErr.code = 'DRIVE_TEMPORARY_ERROR';
          tempErr.isTemporary = true;
          throw tempErr;
        }

        // P9-002: Atomic generation/identity guard before marking current integration 'error'
        let supersededOnRevoke = false;
        let revokedApplied = false;
        if (typeof db.runTransaction === 'function') {
          await db.runTransaction(async (transaction) => {
            const snap = await transaction.get(docRef);
            if (!snap.exists) {
              supersededOnRevoke = true;
              return;
            }
            const curr = snap.data() || {};
            const currGen = Number(curr.connectionGeneration) || 0;
            const currGoogleId = typeof curr.googleAccountId === 'string' ? curr.googleAccountId.trim() : '';
            if (
              curr.status !== 'connected' ||
              currGen !== capturedGeneration ||
              (capturedGoogleAccountId && currGoogleId && currGoogleId !== capturedGoogleAccountId)
            ) {
              supersededOnRevoke = true;
              return;
            }
            const updateObj = {
              status: 'error',
              lastError: 'Google authorization has been revoked or expired.',
              updatedAt: new Date().toISOString()
            };
            if (curr.refreshLockOwner === lockOwnerId) {
              updateObj.refreshLockOwner = null;
              updateObj.refreshLockGeneration = null;
              updateObj.refreshLockUntil = null;
            }
            transaction.set(docRef, updateObj, { merge: true });
            revokedApplied = true;
          });
        } else {
          await docRef.set(
            {
              status: 'error',
              refreshLockOwner: null,
              refreshLockGeneration: null,
              refreshLockUntil: null,
              lastError: 'Google authorization has been revoked or expired.',
              updatedAt: new Date().toISOString()
            },
            { merge: true }
          );
          revokedApplied = true;
        }

        if (supersededOnRevoke) {
          const err = new Error('Google Drive connection changed during token refresh. Please retry.');
          err.statusCode = 409;
          err.code = 'INTEGRATION_SUPERSEDED';
          throw err;
        }
        if (revokedApplied) {
          driveSyncCache.invalidateTeacher(teacherUid);
        }

        const err = new Error('Google authorization has been revoked or expired. Please reconnect your account.');
        err.statusCode = 401;
        err.code = 'GOOGLE_AUTH_REVOKED';
        throw err;
      } finally {
        if (refreshTimer) {
          clearTimeout(refreshTimer);
          refreshTimer = null;
        }
      }

      if (!refreshedCredentials || !refreshedCredentials.access_token) {
        await releaseOwnLease();
        throw new Error('Provider response did not contain a new access token.');
      }

      const newAccessToken = refreshedCredentials.access_token;
      const newExpiry = typeof refreshedCredentials.expiry_date === 'number' && Number.isFinite(refreshedCredentials.expiry_date)
        ? refreshedCredentials.expiry_date
        : (Date.now() + 3600 * 1000);

      // Encrypt new access token using AES-256-GCM encryption service
      const encryptedAccess = encrypt(newAccessToken, encryptionKey);

      // Match existing record schema
      const updateData = {
        encryptedAccessToken: encryptedAccess.encryptedData,
        accessTokenIv: encryptedAccess.iv,
        accessTokenAuthTag: encryptedAccess.authTag,
        tokenExpiresAt: newExpiry,
        updatedAt: new Date().toISOString(),
        lastError: null
      };

      // Preserve existing refresh token if Google does not return a replacement
      // Never overwrite a valid stored refresh token with undefined or empty value
      if (refreshedCredentials.refresh_token && refreshedCredentials.refresh_token !== rawRefreshToken) {
        const encryptedNewRefresh = encrypt(refreshedCredentials.refresh_token, encryptionKey);
        updateData.encryptedRefreshToken = encryptedNewRefresh.encryptedData;
        updateData.refreshTokenIv = encryptedNewRefresh.iv;
        updateData.refreshTokenAuthTag = encryptedNewRefresh.authTag;
      }

      // Atomic conditional update protecting against disconnect, account switch, or newer authorization
      let superseded = false;
      if (typeof db.runTransaction === 'function') {
        await db.runTransaction(async (transaction) => {
          const currentSnap = await transaction.get(docRef);
          if (!currentSnap.exists) {
            superseded = true;
            return;
          }
          const currentData = currentSnap.data() || {};
          if (currentData.status !== 'connected') {
            superseded = true;
            return;
          }
          const currentGoogleId = typeof currentData.googleAccountId === 'string'
            ? currentData.googleAccountId.trim()
            : '';
          if (capturedGoogleAccountId && currentGoogleId && currentGoogleId !== capturedGoogleAccountId) {
            superseded = true;
            return;
          }
          const currentGeneration = Number(currentData.connectionGeneration) || 0;
          if (currentGeneration !== capturedGeneration) {
            superseded = true;
            return;
          }
          const ownsLease = currentData.refreshLockOwner === lockOwnerId;
          if (currentData.tokenExpiresAt && currentData.tokenExpiresAt > newExpiry) {
            // Another concurrent refresh already committed newer credentials; release only our own lease
            if (ownsLease) {
              transaction.set(docRef, { refreshLockOwner: null, refreshLockGeneration: null, refreshLockUntil: null }, { merge: true });
            }
            return;
          }
          if (ownsLease) {
            updateData.refreshLockOwner = null;
            updateData.refreshLockGeneration = null;
            updateData.refreshLockUntil = null;
          }
          transaction.set(docRef, updateData, { merge: true });
        });
      } else {
        updateData.refreshLockOwner = null;
        updateData.refreshLockGeneration = null;
        updateData.refreshLockUntil = null;
        await docRef.set(updateData, { merge: true });
      }

      if (superseded) {
        const err = new Error('Google Drive connection changed during token refresh. Please retry.');
        err.statusCode = 409;
        err.code = 'INTEGRATION_SUPERSEDED';
        throw err;
      }

      return newAccessToken;
    })();

    this.refreshLocks.set(teacherUid, refreshTask);
    try {
      return await refreshTask;
    } finally {
      this.refreshLocks.delete(teacherUid);
    }
  }

  /**
   * Verifies if an existing Google Drive folder ID exists, is not trashed, and is a valid folder.
   * Never searches or enumerates personal files; only queries the exact folderId.
   *
   * @param {string} folderId - Specific folder ID to verify.
   * @param {string} accessToken - Valid Google access token.
   * @returns {Promise<{ exists: boolean, trashed: boolean, name?: string }>}
   */
  async verifyFolder(folderId, accessToken) {
    if (!folderId || !accessToken) {
      return { exists: false, trashed: true };
    }

    if (this.customDriveApi && typeof this.customDriveApi.verifyFolder === 'function') {
      return await this.customDriveApi.verifyFolder(folderId, accessToken);
    }

    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed,parents,appProperties`;
    const res = await driveFetch(
      url,
      { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } },
      { timeoutMs: TIMEOUT_CATEGORIES.METADATA, retries: 1 }
    );

    if (res.status === 404) {
      // Under drive.file, HTTP 404 can mean permanent deletion OR inaccessible/revoked access.
      // Mark ambiguous so callers do NOT blindly recreate duplicate master folders.
      return {
        exists: false,
        trashed: false,
        ambiguous: true,
        statusCode: 404,
        reason: 'notFound'
      };
    }

    if (res.status === 401) {
      const err = new Error('Google authorization has been revoked or expired. Please reconnect your account.');
      err.statusCode = 401;
      err.code = 'GOOGLE_AUTH_REVOKED';
      throw err;
    }

    if (res.status === 403) {
      const errText = await res.text();
      const err = new Error(`Google Drive access denied (403): ${errText}`);
      err.statusCode = 403;
      err.code = 'DRIVE_ACCESS_DENIED';
      throw err;
    }

    if (res.status === 429 || res.status >= 500) {
      const errText = await res.text();
      const err = new Error(`Google Drive API temporarily unavailable (${res.status}): ${errText}`);
      err.statusCode = res.status === 429 ? 429 : 503;
      err.code = 'DRIVE_TEMPORARY_ERROR';
      err.isTemporary = true;
      throw err;
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Google Drive API error (${res.status}): ${errText}`);
    }

    const fileMeta = await res.json().catch(() => null);
    if (!fileMeta || typeof fileMeta !== 'object' || typeof fileMeta.id !== 'string' || !fileMeta.id.trim()) {
      return {
        exists: false,
        trashed: false,
        ambiguous: true,
        incomplete: true,
        reason: 'malformed_response'
      };
    }
    const isFolder = fileMeta.mimeType === 'application/vnd.google-apps.folder';
    return {
      exists: isFolder && !fileMeta.trashed,
      trashed: Boolean(fileMeta.trashed),
      name: fileMeta.name,
      parents: fileMeta.parents || [],
      appProperties: fileMeta.appProperties || {}
    };
  }

  /**
   * Searches Google Drive for an existing non-trashed Sangam master folder
   * (first by appProperties.sangamRole='master', then case-insensitive exact name).
   * Never exposes or searches unrelated personal user files.
   */
  async findExistingMasterFolder(accessToken) {
    if (!accessToken) return null;

    if (this.customDriveApi) {
      if (typeof this.customDriveApi.findExistingMasterFolder === 'function') {
        return await this.customDriveApi.findExistingMasterFolder(accessToken);
      }
      return null;
    }

    const runQuery = async (q) => {
      const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,trashed,parents,appProperties)&pageSize=20`;
      const res = await driveFetch(
        url,
        { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } },
        { timeoutMs: TIMEOUT_CATEGORIES.METADATA, retries: 1 }
      );
      if (res.status === 401) {
        const err = new Error('Google authorization has been revoked or expired. Please reconnect your account.');
        err.statusCode = 401;
        err.code = 'GOOGLE_AUTH_REVOKED';
        throw err;
      }
      if (res.status === 429 || res.status >= 500) {
        const err = new Error(`Google Drive API temporarily unavailable (${res.status}).`);
        err.statusCode = res.status === 429 ? 429 : 503;
        err.code = 'DRIVE_TEMPORARY_ERROR';
        err.isTemporary = true;
        throw err;
      }
      if (!res.ok) return [];
      const data = await res.json();
      return (data.files || []).filter(
        (f) => f && !f.trashed && f.mimeType === 'application/vnd.google-apps.folder'
      );
    };

    const byProp = await runQuery(
      "mimeType = 'application/vnd.google-apps.folder' and trashed = false and appProperties has { key='sangamRole' and value='master' }"
    );
    if (byProp.length > 0) {
      return { id: byProp[0].id, name: byProp[0].name, appProperties: byProp[0].appProperties || {} };
    }

    const byName = await runQuery(
      "mimeType = 'application/vnd.google-apps.folder' and trashed = false and (name = 'Sangam coursework' or name = 'Sangam Coursework')"
    );
    const exactMatch = byName.find(
      (f) => String(f.name || '').trim().toLowerCase() === 'sangam coursework'
    );
    if (exactMatch) {
      return { id: exactMatch.id, name: exactMatch.name, appProperties: exactMatch.appProperties || {} };
    }
    return null;
  }

  /**
   * Creates a private folder named 'Sangam coursework' in the user's root Google Drive.
   * Enforces zero public permissions and private least privilege.
   *
   * @param {string} folderName - Name of folder (defaults to 'Sangam coursework').
   * @param {string} accessToken - Valid Google access token.
   * @param {object} [options={}] - Optional non-PII metadata (e.g. appProperties).
   * @returns {Promise<{ id: string, name: string }>}
   */
  async createDriveFolder(folderName, accessToken, options = {}) {
    if (!accessToken) {
      throw new Error('Access token is required to create Drive folder.');
    }

    const targetName = folderName || CANONICAL_COURSEWORK_FOLDER_NAME;

    if (this.customDriveApi && typeof this.customDriveApi.createFolder === 'function') {
      return await this.customDriveApi.createFolder(targetName, accessToken, options);
    }

    const url = 'https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType,trashed,appProperties';
    const body = {
      name: targetName,
      mimeType: 'application/vnd.google-apps.folder',
      description: 'Sangam coursework master folder'
    };
    if (options && options.appProperties && typeof options.appProperties === 'object') {
      body.appProperties = options.appProperties;
    }

    const res = await driveFetch(
      url,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      },
      { timeoutMs: TIMEOUT_CATEGORIES.FOLDER_MUTATION, retries: 0 }
    );

    if (!res.ok) {
      const errText = await res.text();
      if (errText.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') || errText.includes('insufficient authentication scopes')) {
        const scopeErr = new Error(
          'Google Drive access denied: Insufficient permission scopes. Please disconnect and reconnect your Google Drive account, ensuring you check the box to allow Sangam to access Google Drive files.'
        );
        scopeErr.statusCode = 403;
        scopeErr.code = 'ACCESS_TOKEN_SCOPE_INSUFFICIENT';
        throw scopeErr;
      }
      throw new Error(`Failed to create Google Drive folder (${res.status}): ${errText}`);
    }

    const data = await res.json();
    if (!data.id) {
      throw new Error('Google Drive API did not return a valid folder ID.');
    }

    return {
      id: data.id,
      name: data.name || targetName
    };
  }

  /**
   * Creates a private subfolder inside a specified parent Google Drive folder.
   * Enforces zero public permissions and private least privilege.
   *
   * @param {string} parentFolderId - ID of parent folder (e.g. 'Sangam Coursework' root folder).
   * @param {string} folderName - Name of the subfolder.
   * @param {string} accessToken - Valid Google access token.
   * @param {string} [description=''] - Optional description.
   * @returns {Promise<{ id: string, name: string, parents: string[] }>}
   */
  async createSubfolder(parentFolderId, folderName, accessToken, description = '', options = {}) {
    if (!parentFolderId || !folderName || !accessToken) {
      throw new Error('parentFolderId, folderName, and accessToken are required to create a subfolder.');
    }

    const targetName = folderName.trim();

    if (isDemoDriveActive()) {
      const uid = extractDemoTeacherUid(accessToken);
      const created = getDemoDriveAdapter().createFolder(uid, targetName, {
        parentFolderId,
        appProperties: options?.appProperties || null
      });
      return { id: created.id, name: created.name, parents: [parentFolderId], appProperties: created.appProperties || {} };
    }

    if (this.customDriveApi) {
      if (typeof this.customDriveApi.createSubfolder === 'function') {
        return await this.customDriveApi.createSubfolder(parentFolderId, targetName, accessToken, description, options);
      }
      if (typeof this.customDriveApi.createFolder === 'function') {
        return await this.customDriveApi.createFolder(targetName, accessToken, parentFolderId);
      }
      return {
        id: `mock_sub_${crypto.randomBytes(6).toString('hex')}`,
        name: targetName,
        parents: [parentFolderId],
        appProperties: options?.appProperties || {}
      };
    }

    const url = 'https://www.googleapis.com/drive/v3/files?fields=id,name,mimeType,trashed,parents,appProperties';
    const body = {
      name: targetName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [parentFolderId],
      description: description || `Sangam coursework Folder: ${targetName}`
    };
    if (options && options.appProperties && typeof options.appProperties === 'object') {
      body.appProperties = options.appProperties;
    }

    const res = await driveFetch(
      url,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body)
      },
      { timeoutMs: TIMEOUT_CATEGORIES.FOLDER_MUTATION, retries: 0 }
    );

    if (!res.ok) {
      const errText = await res.text();
      if (errText.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') || errText.includes('insufficient authentication scopes')) {
        const scopeErr = new Error(
          'Google Drive access denied: Insufficient permission scopes. Please reconnect your Google Drive account, ensuring you check the box to allow Sangam to access Google Drive files.'
        );
        scopeErr.statusCode = 403;
        scopeErr.code = 'ACCESS_TOKEN_SCOPE_INSUFFICIENT';
        throw scopeErr;
      }
      throw new Error(`Failed to create Google Drive subfolder (${res.status}): ${errText}`);
    }

    const data = await res.json();
    if (!data.id) {
      throw new Error('Google Drive API did not return a valid folder ID for subfolder.');
    }

    return {
      id: data.id,
      name: data.name || targetName,
      parents: data.parents || [parentFolderId]
    };
  }

  /**
   * Searches for an existing, non-trashed folder by exact name inside a parent folder.
   * Escapes query parameters safely to prevent query injection.
   *
   * @param {string} parentFolderId - ID of parent folder.
   * @param {string} folderName - Exact folder name to match.
   * @param {string} accessToken - Valid Google access token.
   * @returns {Promise<{ id: string, name: string, exists: boolean }|null>}
   */
  async findFolderByName(parentFolderId, folderName, accessToken) {
    if (!parentFolderId || !folderName || !accessToken) {
      return null;
    }

    const targetName = folderName.trim();

    if (isDemoDriveActive()) {
      const uid = extractDemoTeacherUid(accessToken, null);
      const found = getDemoDriveAdapter().findFolderByName(parentFolderId, targetName, uid);
      return found ? { id: found.id, name: found.name, exists: true } : null;
    }

    if (this.customDriveApi) {
      if (typeof this.customDriveApi.findFolderByName === 'function') {
        return await this.customDriveApi.findFolderByName(parentFolderId, targetName, accessToken);
      }
      return null;
    }

    const escapedParent = String(parentFolderId).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const escapedName = String(targetName).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = `'${escapedParent}' in parents and mimeType = 'application/vnd.google-apps.folder' and name = '${escapedName}' and trashed = false`;

    const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,trashed,parents,appProperties)&pageSize=10`;

    const res = await driveFetch(
      url,
      { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } },
      { timeoutMs: TIMEOUT_CATEGORIES.METADATA, retries: 1 }
    );

    if (!res.ok) {
      const errText = await res.text();
      console.warn('[GoogleDriveService] findFolderByName error:', res.status, errText);
      return null;
    }

    const data = await res.json();
    const files = data.files || [];
    const match = files.find(f => f.name === targetName && !f.trashed);
    if (!match) {
      return null;
    }

    return {
      id: match.id,
      name: match.name,
      exists: true,
      ...(match.mimeType ? { mimeType: match.mimeType } : {}),
      ...(match.parents ? { parents: match.parents } : {}),
      ...(match.appProperties ? { appProperties: match.appProperties } : {})
    };
  }

  /**
   * Lists active, non-trashed files in a specified Google Drive folder.
   * Returns metadata without exposing private links or credentials.
   *
   * @param {string} folderId - Target Google Drive folder ID.
   * @param {string} accessToken - Valid Google access token.
   * @returns {Promise<Array<{ id: string, name: string, mimeType: string, size: number, createdTime: string, modifiedTime: string }>>}
   */
  async listFilesInFolder(folderId, accessToken, options = {}) {
    if (!folderId || !accessToken) {
      return [];
    }

    if (isDemoDriveActive()) {
      return getDemoDriveAdapter().listFolderEntries(folderId).map((f) => ({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        size: Number(f.size || 0),
        createdTime: f.createdTime,
        modifiedTime: f.updatedTime || f.createdTime
      }));
    }

    if (this.customDriveApi) {
      if (typeof this.customDriveApi.listFilesInFolder === 'function') {
        const res = await this.customDriveApi.listFilesInFolder(folderId, accessToken, options);
        return Array.isArray(res) ? res : [];
      }
      return [];
    }

    const escapedFolder = String(folderId).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const q = `'${escapedFolder}' in parents and trashed = false`;
    const pageSize = Math.min(100, Math.max(1, Number(options.pageSize) || 100));
    const maxPages = Math.min(100, Math.max(1, Number(options.maxPages) || 50));
    const timeoutMs = Math.max(10, Number(options.timeoutMs) || 15000);

    const results = [];
    const seenIds = new Set();
    const seenTokens = new Set();
    let pageToken = null;

    for (let page = 0; page < maxPages; page++) {
      let url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,parents,appProperties)&orderBy=modifiedTime desc&pageSize=${pageSize}`;
      if (pageToken) {
        url += `&pageToken=${encodeURIComponent(pageToken)}`;
      }

      let res;
      try {
        res = await driveFetch(
          url,
          { headers: { Authorization: `Bearer ${accessToken}` } },
          { timeoutMs, retries: 1, baseBackoffMs: 200, maxRetryWaitMs: 1500, deadlineAt: Date.now() + timeoutMs }
        );
      } catch (netErr) {
        if (netErr?.code === 'DRIVE_TIMEOUT' || netErr?.name === 'AbortError' || netErr?.name === 'TimeoutError') {
          const timeoutErr = new Error('Google Drive listing request timed out. Please try again.');
          timeoutErr.statusCode = 504;
          timeoutErr.code = 'DRIVE_TIMEOUT';
          timeoutErr.isTemporary = true;
          throw timeoutErr;
        }
        const err = new Error('Google Drive listing failed. Please try again.');
        err.statusCode = 503;
        err.code = 'DRIVE_TEMPORARY_ERROR';
        err.isTemporary = true;
        throw err;
      }

      if (res.status === 401) {
        const err = new Error('Google authorization has been revoked or expired. Please reconnect your account.');
        err.statusCode = 401;
        err.code = 'GOOGLE_AUTH_REVOKED';
        throw err;
      }
      if (res.status === 403) {
        const errText = await res.text();
        const err = new Error(`Google Drive access denied (403): ${errText}`);
        err.statusCode = 403;
        err.code = 'DRIVE_ACCESS_DENIED';
        throw err;
      }
      if (res.status === 404) {
        const err = new Error('Requested Google Drive folder could not be accessed or found.');
        err.statusCode = 404;
        err.code = 'FOLDER_ACCESS_AMBIGUOUS';
        throw err;
      }
      if (res.status === 429 || res.status >= 500) {
        const errText = await res.text();
        const err = new Error(`Google Drive listing temporarily unavailable (${res.status}): ${errText}`);
        err.statusCode = res.status === 429 ? 429 : 503;
        err.code = 'DRIVE_TEMPORARY_ERROR';
        err.isTemporary = true;
        throw err;
      }
      if (!res.ok) {
        const errText = await res.text();
        const err = new Error(`Google Drive listFilesInFolder error (${res.status}): ${errText}`);
        err.statusCode = 502;
        err.code = 'DRIVE_LIST_FAILED';
        throw err;
      }

      let data;
      try {
        data = await res.json();
      } catch {
        const err = new Error('Google Drive returned an invalid JSON response.');
        err.statusCode = 502;
        err.code = 'INVALID_DRIVE_RESPONSE';
        throw err;
      }

      if (!data || !Array.isArray(data.files)) {
        const err = new Error('Google Drive returned a malformed files listing response.');
        err.statusCode = 502;
        err.code = 'INVALID_DRIVE_RESPONSE';
        throw err;
      }

      for (const f of data.files) {
        if (!f || !f.id || seenIds.has(f.id)) continue;
        seenIds.add(f.id);
        results.push({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          size: parseInt(f.size || 0, 10),
          createdTime: f.createdTime,
          modifiedTime: f.modifiedTime,
          parents: Array.isArray(f.parents) ? f.parents : [],
          appProperties: f.appProperties && typeof f.appProperties === 'object' ? f.appProperties : {}
        });
      }

      const nextToken = typeof data.nextPageToken === 'string' && data.nextPageToken.trim()
        ? data.nextPageToken.trim()
        : null;
      if (!nextToken) {
        return results;
      }
      if (seenTokens.has(nextToken)) {
        const err = new Error('Google Drive pagination returned a repeated page token.');
        err.statusCode = 502;
        err.code = 'INVALID_PAGINATION_TOKEN';
        throw err;
      }
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }

    const capErr = new Error('Google Drive folder listing exceeded maximum pagination limit.');
    capErr.statusCode = 502;
    capErr.code = 'PAGINATION_LIMIT_EXCEEDED';
    throw capErr;
  }

  /**
   * Lists the teacher's nested coursework folders and files rooted at `rootFolderId`.
   * Parent references directly matching `rootFolderId` are normalized to `null`.
   */
  async listCourseworkTree(rootFolderId, accessToken, { maxFolders = 200, concurrency = 4 } = {}) {
    if (!rootFolderId || !accessToken) {
      return { folders: [], files: [], truncated: false };
    }

    if (isDemoDriveActive()) {
      const uid = extractDemoTeacherUid(accessToken);
      const adapter = getDemoDriveAdapter();
      const allRawFolders = adapter.listFolders(uid).filter((f) => !f.trashed);
      const allRawFiles = adapter.listAllFiles(uid).filter((f) => !f.trashed);

      const targetFolder = allRawFolders.find((f) => f.id === rootFolderId) || null;
      const isMasterRoot = Boolean(
        !targetFolder ||
        targetFolder.appProperties?.sangamRole === 'master' ||
        rootFolderId === `mock_root_${uid}`
      );

      // BFS strictly from rootFolderId so subfolder-scoped calls (e.g., trashDriveFolder)
      // return ONLY actual descendants of rootFolderId, never sibling or ancestor folders.
      // For the master root itself, include legacy top-level folders with parentFolderId=null.
      const childrenByParent = new Map();
      for (const f of allRawFolders) {
        const p = f.parentFolderId || '';
        if (!childrenByParent.has(p)) childrenByParent.set(p, []);
        childrenByParent.get(p).push(f);
      }
      const descendantFolderIds = new Set();
      const queue = isMasterRoot ? [rootFolderId, ''] : [rootFolderId];
      while (queue.length > 0 && descendantFolderIds.size < maxFolders) {
        const curId = queue.shift();
        for (const child of (childrenByParent.get(curId) || [])) {
          if (child.id === rootFolderId || descendantFolderIds.has(child.id)) continue;
          descendantFolderIds.add(child.id);
          queue.push(child.id);
        }
      }

      const rawFolders = allRawFolders.filter((f) => descendantFolderIds.has(f.id));
      const rawFiles = allRawFiles.filter((f) =>
        f.folderId === rootFolderId ||
        (isMasterRoot && !f.folderId) ||
        descendantFolderIds.has(f.folderId)
      );

      const folders = rawFolders.map((f) => ({
        id: f.id,
        name: f.name,
        parent: f.parentFolderId && f.parentFolderId !== rootFolderId && descendantFolderIds.has(f.parentFolderId)
          ? f.parentFolderId
          : null,
        createdTime: f.createdAt,
        modifiedTime: f.updatedAt || f.createdAt
      }));

      const files = rawFiles.map((f) => ({
        id: f.id,
        name: f.name,
        parent: f.folderId && f.folderId !== rootFolderId && descendantFolderIds.has(f.folderId)
          ? f.folderId
          : null,
        mimeType: f.mimeType || 'application/octet-stream',
        size: Number(f.size || 0),
        createdTime: f.createdTime,
        modifiedTime: f.updatedTime || f.createdTime,
        description: f.description || ''
      }));

      return { folders, files, truncated: false };
    }

    const folders = [];
    const files = [];
    const visited = new Set([rootFolderId]);
    const queue = [rootFolderId];
    const batchLimit = Math.min(8, Math.max(1, Number(concurrency) || 4));

    while (queue.length > 0 && folders.length < maxFolders) {
      const batchIds = queue.splice(0, Math.min(batchLimit, queue.length));
      const batchResults = await Promise.all(
        batchIds.map(async (currentId) => ({
          currentId,
          entries: await this.listFilesInFolder(currentId, accessToken)
        }))
      );

      for (const { currentId, entries } of batchResults) {
        const normalizedParent = currentId === rootFolderId ? null : currentId;

        for (const entry of entries) {
          if (!entry || entry.mimeType === 'application/vnd.google-apps.shortcut') {
            continue;
          }
          if (entry.mimeType === 'application/vnd.google-apps.folder') {
            if (visited.has(entry.id) || folders.length >= maxFolders) continue;
            visited.add(entry.id);
            folders.push({
              id: entry.id,
              name: entry.name,
              parent: normalizedParent,
              createdTime: entry.createdTime,
              modifiedTime: entry.modifiedTime
            });
            queue.push(entry.id);
          } else {
            files.push({
              id: entry.id,
              name: entry.name,
              parent: normalizedParent,
              mimeType: entry.mimeType || 'application/octet-stream',
              size: Number(entry.size || 0),
              createdTime: entry.createdTime,
              modifiedTime: entry.modifiedTime
            });
          }
        }
      }
    }

    const truncated = queue.length > 0 && folders.length >= maxFolders;
    return { folders, files, truncated };
  }

  /**
   * Verifies that `entryId` exists, is not trashed, and sits strictly inside `rootFolderId`'s
   * subtree (or belongs directly to the authenticated demo teacher in demo mode).
   */
  async isEntryInFolderSubtree(entryId, rootFolderId, accessToken, { maxDepth = 15 } = {}) {
    if (!entryId || !rootFolderId || !accessToken) {
      return false;
    }
    if (entryId === rootFolderId) {
      return true;
    }

    if (isDemoDriveActive()) {
      const uid = extractDemoTeacherUid(accessToken);
      const entry = getDemoDriveAdapter().getEntryMetadata(entryId);
      if (!entry || entry.teacherUid !== uid || entry.trashed) {
        return false;
      }
      return true;
    }

    const visited = new Set();
    let currentId = entryId;
    for (let depth = 0; depth < maxDepth; depth++) {
      if (!currentId || visited.has(currentId)) {
        return false;
      }
      visited.add(currentId);
      const meta = await this.getFileMetadata(currentId, accessToken);
      if (!meta || meta.trashed || meta.mimeType === 'application/vnd.google-apps.shortcut') {
        return false;
      }
      const parents = Array.isArray(meta.parents) ? meta.parents : [];
      if (parents.includes(rootFolderId)) {
        return true;
      }
      if (parents.length === 0) {
        return false;
      }
      currentId = parents[0];
    }
    return false;
  }

  /**
   * Fetches metadata for a single Google Drive file or folder.
   *
   * @param {string} fileId - Google Drive file or folder ID.
   * @param {string} accessToken - Valid Google access token.
   * @returns {Promise<{ id: string, name: string, mimeType: string, size: number, trashed: boolean, exists: boolean, parents: string[], createdTime: string, modifiedTime: string }|null>}
   */
  async getFileMetadata(fileId, accessToken) {
    if (!fileId || !accessToken) {
      return null;
    }

    if (isDemoDriveActive()) {
      const entry = getDemoDriveAdapter().getEntryMetadata(fileId);
      if (!entry) return null;
      return {
        id: entry.id,
        name: entry.name,
        mimeType: entry.mimeType,
        size: Number(entry.size || 0),
        trashed: false,
        exists: true,
        parents: entry.folderId ? [entry.folderId] : (entry.parentFolderId ? [entry.parentFolderId] : []),
        createdTime: entry.createdTime || entry.createdAt,
        modifiedTime: entry.updatedTime || entry.updatedAt || entry.createdAt
      };
    }

    if (this.customDriveApi) {
      if (typeof this.customDriveApi.getFileMetadata === 'function') {
        return await this.customDriveApi.getFileMetadata(fileId, accessToken);
      }
      // Check test doubles that store in files or uploadedFiles Map
      if (this.customDriveApi.files instanceof Map) {
        if (this.customDriveApi.files.has(fileId)) {
          const f = this.customDriveApi.files.get(fileId);
          return {
            id: f.id || fileId,
            name: f.name || 'Mock File',
            mimeType: f.mimeType || 'application/pdf',
            size: f.size || (f.content ? f.content.length : 0),
            trashed: Boolean(f.trashed),
            exists: !f.trashed,
            parents: f.parents || [],
            createdTime: f.createdTime || new Date().toISOString(),
            modifiedTime: f.modifiedTime || new Date().toISOString()
          };
        }
        return null;
      }
      if (this.customDriveApi.uploadedFiles instanceof Map) {
        if (this.customDriveApi.uploadedFiles.has(fileId)) {
          const f = this.customDriveApi.uploadedFiles.get(fileId);
          return {
            id: f.id || fileId,
            name: f.name || 'Mock File',
            mimeType: f.mimeType || 'application/pdf',
            size: f.size || (f.content ? f.content.length : 0),
            trashed: Boolean(f.trashed),
            exists: !f.trashed,
            parents: f.parents || [],
            createdTime: f.createdTime || new Date().toISOString(),
            modifiedTime: f.modifiedTime || new Date().toISOString()
          };
        }
        return null;
      }
      return {
        id: fileId,
        name: 'Mock Folder',
        mimeType: 'application/vnd.google-apps.folder',
        size: 0,
        trashed: false,
        exists: true,
        parents: [],
        createdTime: new Date().toISOString(),
        modifiedTime: new Date().toISOString()
      };
    }

    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,trashed,parents,createdTime,modifiedTime,appProperties,shared,capabilities(canMoveItemWithinDrive,canAddChildren,canEdit)`;
    const res = await driveFetch(
      url,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      { timeoutMs: TIMEOUT_CATEGORIES.METADATA, retries: 1 }
    );

    if (res.status === 404) {
      return null;
    }

    if (res.status === 410) {
      const errText = await res.text().catch(() => '');
      const err = new Error(`Google Drive resource gone/unconfirmed (410): ${errText}`);
      err.statusCode = 410;
      err.code = 'DRIVE_RESOURCE_GONE_UNCONFIRMED';
      err.ambiguous = true;
      throw err;
    }

    if (res.status === 401) {
      const err = new Error('Google authorization has been revoked or expired. Please reconnect your account.');
      err.statusCode = 401;
      err.code = 'GOOGLE_AUTH_REVOKED';
      throw err;
    }

    if (res.status === 403) {
      const errText = await res.text();
      if (errText.includes('rateLimitExceeded') || errText.includes('userRateLimitExceeded')) {
        const err = new Error('Google Drive API rate limit exceeded. Please try again later.');
        err.statusCode = 503;
        err.code = 'DRIVE_TEMPORARY_ERROR';
        err.isTemporary = true;
        throw err;
      }
      const err = new Error(`Google Drive permission denied or unavailable (${res.status}): ${errText}`);
      err.statusCode = 403;
      err.code = 'DRIVE_ACCESS_DENIED';
      throw err;
    }

    if (res.status === 429 || res.status >= 500) {
      const errText = await res.text();
      const err = new Error(`Google Drive service is temporarily unavailable (${res.status}): ${errText}`);
      err.statusCode = res.status === 429 ? 429 : 503;
      err.code = 'DRIVE_TEMPORARY_ERROR';
      err.isTemporary = true;
      throw err;
    }

    if (!res.ok) {
      const errText = await res.text();
      console.warn('[GoogleDriveService] getFileMetadata error:', res.status, errText);
      const err = new Error(`Google Drive error (${res.status}): ${errText}`);
      err.statusCode = res.status;
      throw err;
    }

    const file = await res.json().catch(() => null);
    if (!file || typeof file !== 'object' || typeof file.id !== 'string' || !file.id.trim()) {
      const err = new Error('Google Drive returned a malformed file metadata response.');
      err.statusCode = 502;
      err.code = 'DRIVE_MALFORMED_RESPONSE';
      err.incomplete = true;
      err.isTemporary = true;
      throw err;
    }
    return {
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      size: parseInt(file.size || 0, 10),
      trashed: Boolean(file.trashed),
      exists: !file.trashed,
      parents: file.parents || [],
      createdTime: file.createdTime,
      modifiedTime: file.modifiedTime,
      ...(file.appProperties ? { appProperties: file.appProperties } : {}),
      ...(typeof file.shared === 'boolean' ? { shared: file.shared } : {}),
      ...(file.capabilities ? { capabilities: file.capabilities } : {})
    };
  }

  /**
   * Non-destructively inspects a Google Drive folder for external or inherited sharing exposure.
   * Implements a strict three-state fail-closed privacy decision (P9-005):
   *   - PRIVACY_STATES.VERIFIED_PRIVATE: explicitly proven owner-only / shared === false
   *   - PRIVACY_STATES.EXPOSED: anyone/domain/group/external-user/shared-without-owner-proof
   *   - PRIVACY_STATES.UNVERIFIED: missing, incomplete, denied, timeout, or error metadata
   * Never modifies, adds, or revokes Google Drive permissions.
   * Zero PII: never returns emails, display names, or external user identifiers.
   */
  async checkFolderSharingExposure(folderId, accessToken) {
    if (!folderId || !accessToken) {
      return {
        id: folderId || null,
        checked: false,
        privacyState: PRIVACY_STATES.UNVERIFIED,
        exposed: false,
        verifiedPrivate: false,
        status: 'unverified',
        limitedAccessEnabled: false,
        shared: false,
        reasons: ['missing_arguments']
      };
    }

    if (isDemoDriveActive()) {
      return {
        id: folderId,
        checked: true,
        privacyState: PRIVACY_STATES.VERIFIED_PRIVATE,
        exposed: false,
        verifiedPrivate: true,
        status: 'private',
        limitedAccessEnabled: false,
        shared: false,
        reasons: []
      };
    }

    let raw;
    if (this.customDriveApi) {
      if (typeof this.customDriveApi.checkFolderSharingExposure === 'function') {
        try {
          raw = await this.customDriveApi.checkFolderSharingExposure(folderId, accessToken);
        } catch (mockErr) {
          if (mockErr?.statusCode === 401 || mockErr?.code === 'GOOGLE_AUTH_REVOKED') {
            throw mockErr;
          }
          return {
            id: folderId,
            checked: false,
            privacyState: PRIVACY_STATES.UNVERIFIED,
            exposed: false,
            verifiedPrivate: false,
            status: 'inspection_error',
            limitedAccessEnabled: false,
            shared: false,
            reasons: ['inspection_error']
          };
        }
      } else {
        return {
          id: folderId,
          checked: false,
          privacyState: PRIVACY_STATES.UNVERIFIED,
          exposed: false,
          verifiedPrivate: false,
          status: 'unverified_mock',
          limitedAccessEnabled: false,
          shared: false,
          reasons: ['permission_checker_unavailable']
        };
      }
    } else {
      const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed,shared,parents,inheritedPermissionsDisabled,permissions(id,type,role,deleted,inheritedPermissionsDisabled,permissionDetails(inherited,inheritedFrom))`;
      let res;
      try {
        res = await driveFetch(
          url,
          { headers: { Authorization: `Bearer ${accessToken}` } },
          { timeoutMs: TIMEOUT_CATEGORIES.PERMISSION, retries: 0 }
        );
      } catch (netErr) {
        const isTimeout = netErr?.code === 'DRIVE_TIMEOUT' || netErr?.name === 'AbortError' || netErr?.name === 'TimeoutError';
        return {
          id: folderId,
          checked: false,
          privacyState: PRIVACY_STATES.UNVERIFIED,
          exposed: false,
          verifiedPrivate: false,
          status: isTimeout ? 'inspection_timeout' : 'inspection_network_error',
          limitedAccessEnabled: false,
          shared: false,
          reasons: [isTimeout ? 'inspection_timeout' : 'inspection_network_error']
        };
      }

      if (res.status === 401) {
        const err = new Error('Google authorization has been revoked or expired. Please reconnect your account.');
        err.statusCode = 401;
        err.code = 'GOOGLE_AUTH_REVOKED';
        throw err;
      }
      if (res.status === 403 || res.status === 404 || res.status === 429 || res.status >= 500 || !res.ok) {
        const statusLabel = res.status === 403
          ? 'permission_inspection_denied'
          : (res.status === 404 ? 'not_found' : (res.status === 429 || res.status >= 500 ? 'provider_unavailable' : 'inspection_error'));
        return {
          id: folderId,
          checked: false,
          privacyState: PRIVACY_STATES.UNVERIFIED,
          exposed: false,
          verifiedPrivate: false,
          status: statusLabel,
          limitedAccessEnabled: false,
          shared: false,
          reasons: [statusLabel]
        };
      }
      try {
        raw = await readResponseWithTimeout(res, 'json', TIMEOUT_CATEGORIES.PERMISSION);
      } catch {
        return {
          id: folderId,
          checked: false,
          privacyState: PRIVACY_STATES.UNVERIFIED,
          exposed: false,
          verifiedPrivate: false,
          status: 'malformed_provider_response',
          limitedAccessEnabled: false,
          shared: false,
          reasons: ['malformed_provider_response']
        };
      }
    }

    if (!raw || typeof raw !== 'object') {
      return {
        id: folderId,
        checked: false,
        privacyState: PRIVACY_STATES.UNVERIFIED,
        exposed: false,
        verifiedPrivate: false,
        status: 'not_found',
        limitedAccessEnabled: false,
        shared: false,
        reasons: ['not_found']
      };
    }

    const hasSharedBool = typeof raw.shared === 'boolean';
    const hasPermissionsArray = Array.isArray(raw.permissions);
    if (!hasSharedBool && !hasPermissionsArray) {
      return {
        id: raw.id || folderId,
        checked: false,
        privacyState: PRIVACY_STATES.UNVERIFIED,
        exposed: false,
        verifiedPrivate: false,
        status: 'incomplete_permission_metadata',
        limitedAccessEnabled: false,
        shared: false,
        reasons: ['incomplete_permission_metadata']
      };
    }

    const perms = hasPermissionsArray ? raw.permissions.filter((p) => p && !p.deleted) : [];
    const reasons = [];
    for (const p of perms) {
      const pType = String(p.type || '').toLowerCase();
      const pRole = String(p.role || '').toLowerCase();
      if (pType === 'anyone') reasons.push('anyone_link');
      else if (pType === 'domain') reasons.push('domain_shared');
      else if (pType === 'group') reasons.push('group_shared');
      else if (pType === 'user' && pRole !== 'owner') reasons.push('external_user_shared');
    }
    const sharedFlag = raw.shared === true;
    if (sharedFlag && perms.length === 0) {
      reasons.push('shared_flag_true');
    }
    const uniqueReasons = [...new Set(reasons)];
    const limitedAccessEnabled = Boolean(
      raw.inheritedPermissionsDisabled === true ||
      perms.some((p) => String(p.role || '').toLowerCase() === 'owner' && p.inheritedPermissionsDisabled === true)
    );
    const exposed = uniqueReasons.length > 0;
    const verifiedPrivate = !exposed && (
      raw.shared === false ||
      (hasPermissionsArray && perms.length > 0 && perms.every((p) => String(p.type || '').toLowerCase() === 'user' && String(p.role || '').toLowerCase() === 'owner'))
    );
    const privacyState = exposed
      ? PRIVACY_STATES.EXPOSED
      : (verifiedPrivate ? PRIVACY_STATES.VERIFIED_PRIVATE : PRIVACY_STATES.UNVERIFIED);

    return {
      id: raw.id || folderId,
      checked: privacyState !== PRIVACY_STATES.UNVERIFIED,
      privacyState,
      exposed,
      verifiedPrivate,
      status: exposed ? 'exposed' : (verifiedPrivate ? 'private' : 'incomplete_permission_metadata'),
      limitedAccessEnabled,
      shared: sharedFlag,
      reasons: uniqueReasons
    };
  }

  /**
   * Walks bottom-up across the private submission folder hierarchy to enforce
   * strict FAIL-CLOSED privacy verification (P9-005) without modifying permissions:
   *   - EXPOSED -> 409 PRIVATE_FOLDER_SHARED_EXTERNALLY
   *   - UNVERIFIED -> 503 PRIVATE_FOLDER_VERIFICATION_UNAVAILABLE (retryable)
   *   - VERIFIED_PRIVATE -> proceed; stops walking ancestors once a verified-private
   *     Limited Access folder blocks parent inheritance.
   */
  async assertPrivateHierarchyUnexposed(folderChain = [], accessToken) {
    const seen = new Set();
    for (const fid of folderChain) {
      if (!fid || seen.has(fid)) continue;
      seen.add(fid);
      const report = await this.checkFolderSharingExposure(fid, accessToken);
      if (report.privacyState === PRIVACY_STATES.EXPOSED) {
        const err = new Error(
          'Submission upload paused: the destination Google Drive folder or a parent folder appears to be shared externally. Please restrict sharing in Google Drive before accepting new submissions.'
        );
        err.statusCode = 409;
        err.code = 'PRIVATE_FOLDER_SHARED_EXTERNALLY';
        err.exposureReasons = report.reasons;
        throw err;
      }
      if (report.privacyState !== PRIVACY_STATES.VERIFIED_PRIVATE) {
        const err = new Error(
          'Submission upload paused: folder privacy could not be verified with Google Drive. Please retry shortly.'
        );
        err.statusCode = 503;
        err.code = 'PRIVATE_FOLDER_VERIFICATION_UNAVAILABLE';
        err.isTemporary = true;
        throw err;
      }
      if (report.limitedAccessEnabled) {
        // Verified-private Limited Access folder blocks inherited permissions from higher ancestors
        break;
      }
    }
  }

  /**
   * Updates a Google Drive file or folder's display name without altering its ID.
   * Used for safe subject folder renaming.
   *
   * @param {string} fileId - Google Drive file or folder ID.
   * @param {string} newName - New name.
   * @param {string} accessToken - Valid Google access token.
   * @returns {Promise<{ id: string, name: string }>}
   */
  async updateDriveFileName(fileId, newName, accessToken) {
    if (!fileId || !newName || !accessToken) {
      throw new Error('fileId, newName, and accessToken are required.');
    }

    const targetName = newName.trim();

    if (isDemoDriveActive()) {
      const updated = getDemoDriveAdapter().renameEntry(fileId, targetName);
      return { id: updated.id, name: updated.name };
    }

    if (this.customDriveApi) {
      if (typeof this.customDriveApi.updateFileName === 'function') {
        return await this.customDriveApi.updateFileName(fileId, targetName, accessToken);
      }
      return { id: fileId, name: targetName };
    }

    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name`;
    const res = await driveFetch(
      url,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ name: targetName })
      },
      { timeoutMs: TIMEOUT_CATEGORIES.FILE_MUTATION, retries: 0 }
    );

    if (!res.ok) {
      const errText = await res.text();
      console.warn('[GoogleDriveService] updateDriveFileName error:', res.status, errText);
      throw new Error(`Failed to update Drive file name: ${errText}`);
    }

    return await res.json();
  }

  /**
   * Moves a Google Drive file or folder to a new parent folder without duplicating contents.
   * Preserves the existing Drive ID.
   */
  async moveDriveEntry(entryId, newParentId, oldParentIds = [], accessToken) {
    if (!entryId || !newParentId || !accessToken) {
      throw new Error('entryId, newParentId, and accessToken are required.');
    }

    if (isDemoDriveActive()) {
      const updated = getDemoDriveAdapter().moveEntry(entryId, newParentId);
      return { id: updated.id, parents: [newParentId] };
    }

    if (this.customDriveApi) {
      if (typeof this.customDriveApi.moveEntry === 'function') {
        return await this.customDriveApi.moveEntry(entryId, newParentId, oldParentIds, accessToken);
      }
      return { id: entryId, parents: [newParentId] };
    }

    const removeParents = (Array.isArray(oldParentIds) ? oldParentIds : [])
      .filter((p) => p && p !== newParentId)
      .join(',');
    let url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(entryId)}?addParents=${encodeURIComponent(newParentId)}&fields=id,name,parents`;
    if (removeParents) {
      url += `&removeParents=${encodeURIComponent(removeParents)}`;
    }

    const res = await driveFetch(
      url,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        }
      },
      { timeoutMs: TIMEOUT_CATEGORIES.FILE_MUTATION, retries: 0 }
    );

    if (res.status === 401) {
      const err = new Error('Google authorization has been revoked or expired.');
      err.statusCode = 401;
      err.code = 'GOOGLE_AUTH_REVOKED';
      throw err;
    }
    if (res.status === 429 || res.status >= 500) {
      const err = new Error(`Google Drive move temporarily unavailable (${res.status}).`);
      err.statusCode = res.status === 429 ? 429 : 503;
      err.code = 'DRIVE_TEMPORARY_ERROR';
      err.isTemporary = true;
      throw err;
    }
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Failed to move Google Drive entry (${res.status}): ${errText}`);
    }

    return await res.json();
  }

  /**
   * Moves a Google Drive file or folder to the recoverable Drive Trash (never permanent delete).
   */
  async trashDriveEntry(entryId, accessToken) {
    if (!entryId || !accessToken) {
      throw new Error('entryId and accessToken are required.');
    }

    if (isDemoDriveActive()) {
      const updated = getDemoDriveAdapter().trashEntry(entryId);
      return { id: updated.id, trashed: true };
    }

    if (this.customDriveApi) {
      if (typeof this.customDriveApi.trashEntry === 'function') {
        return await this.customDriveApi.trashEntry(entryId, accessToken);
      }
      return { id: entryId, trashed: true };
    }

    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(entryId)}?fields=id,trashed`;
    const res = await driveFetch(
      url,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ trashed: true })
      },
      { timeoutMs: TIMEOUT_CATEGORIES.FILE_MUTATION, retries: 0 }
    );

    if (res.status === 401) {
      const err = new Error('Google authorization has been revoked or expired.');
      err.statusCode = 401;
      err.code = 'GOOGLE_AUTH_REVOKED';
      throw err;
    }
    if (res.status === 429 || res.status >= 500) {
      const err = new Error(`Google Drive trash temporarily unavailable (${res.status}).`);
      err.statusCode = res.status === 429 ? 429 : 503;
      err.code = 'DRIVE_TEMPORARY_ERROR';
      err.isTemporary = true;
      throw err;
    }
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Failed to trash Google Drive entry (${res.status}): ${errText}`);
    }

    return await res.json();
  }

  /**
   * Idempotently retrieves or creates the teacher's private 'Sangam Coursework' root folder.
   * Coordinates across concurrent requests and instances to prevent duplicate folders.
   *
   * @param {string} teacherUid - The authenticated teacher Firebase UID.
   * @param {string} [encryptionKey=null] - Optional encryption key override.
   * @returns {Promise<{ id: string, name: string }>}
   */
  async getOrCreateCourseworkFolder(teacherUid, encryptionKey = null) {
    if (!teacherUid || typeof teacherUid !== 'string' || teacherUid.trim() === '') {
      throw new Error('teacherUid is required to manage coursework folder.');
    }

    if (isDemoDriveActive()) {
      const record = await this.getIntegration(teacherUid);
      if (!record || record.status !== 'connected') {
        throw new Error('No Google Drive integration found for teacher. Please connect Google Drive first.');
      }
      const rootFolderId = record.rootFolderId || `mock_root_${teacherUid.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      const folder = getDemoDriveAdapter().createFolder(teacherUid, record.rootFolderName || CANONICAL_COURSEWORK_FOLDER_NAME, {
        folderId: rootFolderId,
        appProperties: { sangamRole: 'master', schemaVersion: '1' }
      });
      const db = this.getDb();
      await db.collection('faculty_storage_integrations').doc(teacherUid).set(
        {
          rootFolderId: folder.id,
          rootFolderName: folder.name,
          rootFolderStatus: 'ready',
          updatedAt: new Date().toISOString()
        },
        { merge: true }
      );
      return { id: folder.id, name: folder.name };
    }

    // 1. In-process promise deduplication for concurrent calls on same node instance
    if (this.folderLocks && this.folderLocks.has(teacherUid)) {
      return await this.folderLocks.get(teacherUid);
    }

    const task = (async () => {
      const db = this.getDb();
      const docRef = db.collection('faculty_storage_integrations').doc(teacherUid);

      const MAX_RETRIES = 10;
      for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        // Read record
        const record = await this.getIntegration(teacherUid);
        if (!record) {
          throw new Error('No Google Drive integration found for teacher. Please connect Google Drive first.');
        }

        if (record.status !== 'connected') {
          throw new Error('Google Drive integration is not active. Please reconnect your account.');
        }

        // 2. If rootFolderId already exists, verify usability with provider
        const existingRootId = record.rootFolderId || record.courseworkFolderId;
        let verifiedInvalidRootId = null;
        if (existingRootId && typeof existingRootId === 'string') {
          const accessToken = await this.getValidAccessToken(teacherUid, encryptionKey);
          try {
            const verification = await this.verifyFolder(existingRootId, accessToken);
            if (verification.exists) {
              return {
                id: existingRootId,
                name: verification.name || record.rootFolderName || record.courseworkFolderName || CANONICAL_COURSEWORK_FOLDER_NAME
              };
            }
            if (verification.ambiguous) {
              const ambigErr = new Error('Existing coursework folder could not be verified with Google Drive. Preserving current folder binding.');
              ambigErr.statusCode = 503;
              ambigErr.code = 'FOLDER_ACCESS_AMBIGUOUS';
              ambigErr.isTemporary = true;
              throw ambigErr;
            }
            // Confirmed trashed or definitively deleted: safe to acquire lease & replace
            verifiedInvalidRootId = existingRootId;
          } catch (verifyErr) {
            if (verifyErr.code === 'FOLDER_ACCESS_AMBIGUOUS') {
              throw verifyErr;
            }
            if (
              verifyErr.code === 'GOOGLE_AUTH_REVOKED' ||
              verifyErr.statusCode === 401 ||
              (verifyErr.message && (verifyErr.message.includes('revoked') || verifyErr.message.includes('expired')))
            ) {
              verifyErr.statusCode = verifyErr.statusCode || 401;
              verifyErr.code = verifyErr.code || 'GOOGLE_AUTH_REVOKED';
              throw verifyErr;
            }
            console.warn('[GoogleDriveService] Folder verification provider error:', verifyErr.message);
            if (!verifyErr.statusCode) {
              verifyErr.statusCode = 503;
            }
            throw verifyErr;
          }
        }

        // 3. Coordinate cross-instance creation lease via Firestore transaction
        let leaseAcquired = false;
        let waitAndRetry = false;

        if (typeof db.runTransaction === 'function') {
          await db.runTransaction(async (transaction) => {
            const snap = await transaction.get(docRef);
            if (!snap.exists) {
              throw new Error('Integration document not found during folder creation lease acquisition.');
            }
            const data = snap.data();
            if (data.status !== 'connected') {
              const err = new Error('Google Drive integration is not active. Please reconnect your account.');
              err.statusCode = 424;
              err.code = 'DRIVE_NOT_CONNECTED';
              throw err;
            }

            if (data.rootFolderId && data.rootFolderId !== verifiedInvalidRootId) {
              return;
            }

            const now = Date.now();
            if (data.folderLockUntil && data.folderLockUntil > now) {
              waitAndRetry = true;
              return;
            }

            transaction.set(
              docRef,
              { folderLockUntil: now + 15000, updatedAt: new Date().toISOString() },
              { merge: true }
            );
            leaseAcquired = true;
          });
        } else {
          leaseAcquired = true;
        }

        if (waitAndRetry) {
          await new Promise((resolve) => setTimeout(resolve, 300));
          continue;
        }

        if (!leaseAcquired) {
          const updated = await this.getIntegration(teacherUid);
          if (updated && updated.rootFolderId && updated.rootFolderId !== verifiedInvalidRootId) {
            return {
              id: updated.rootFolderId,
              name: updated.rootFolderName || CANONICAL_COURSEWORK_FOLDER_NAME
            };
          }
          continue;
        }

        // 4. We hold the creation lease: discover existing master folder first, else create canonical folder
        let newFolder;
        try {
          const validAccessToken = await this.getValidAccessToken(teacherUid, encryptionKey);
          const discovered = await this.findExistingMasterFolder(validAccessToken);
          if (discovered && discovered.id && discovered.id !== verifiedInvalidRootId) {
            newFolder = { id: discovered.id, name: discovered.name || CANONICAL_COURSEWORK_FOLDER_NAME };
          } else {
            newFolder = await this.createDriveFolder(CANONICAL_COURSEWORK_FOLDER_NAME, validAccessToken, {
              appProperties: {
                sangamRole: 'master',
                schemaVersion: '1'
              }
            });
          }
        } catch (createErr) {
          try {
            await docRef.set({ folderLockUntil: null }, { merge: true });
          } catch {
            // Ignore lease cleanup error
          }
          throw createErr;
        }

        // 5. Persist folder ID and clear lease in Firestore (clear lease even if write fails)
        const nowIso = new Date().toISOString();
        const updatePayload = {
          rootFolderId: newFolder.id,
          rootFolderName: newFolder.name,
          rootFolderStatus: 'ready',
          rootFolderLastError: null,
          rootFolderCreatedAt: nowIso,
          rootFolderUpdatedAt: nowIso,
          folderLockUntil: null,
          updatedAt: nowIso
        };

        try {
          if (typeof db.runTransaction === 'function') {
            await db.runTransaction(async (transaction) => {
              transaction.set(docRef, updatePayload, { merge: true });
            });
          } else {
            await docRef.set(updatePayload, { merge: true });
          }
        } catch (persistErr) {
          try {
            await docRef.set({ folderLockUntil: null }, { merge: true });
          } catch {
            // Ignore lease cleanup error
          }
          throw persistErr;
        }

        return {
          id: newFolder.id,
          name: newFolder.name
        };
      }

      throw new Error('Coursework folder creation timed out due to concurrent contention. Please try again.');
    })();

    if (!this.folderLocks) {
      this.folderLocks = new Map();
    }
    this.folderLocks.set(teacherUid, task);
    try {
      return await task;
    } finally {
      this.folderLocks.delete(teacherUid);
    }
  }

  /**
   * Disconnects Google Drive for a teacher, revoking tokens and deleting or deactivating credentials.
   *
   * @param {string} teacherUid
   * @param {string} [encryptionKey=null]
   * @returns {Promise<{ success: boolean, revoked: boolean, message: string }>}
   */
  async disconnect(teacherUid, encryptionKey = null) {
    const record = await this.getIntegration(teacherUid);
    if (!record) {
      return { success: true, revoked: false, message: 'No integration found.' };
    }

    if (isDemoDriveActive()) {
      getDemoDriveAdapter().disconnect(teacherUid);
      const db = this.getDb();
      const nowIso = new Date().toISOString();
      await db.collection('faculty_storage_integrations').doc(teacherUid).set({
        status: 'disconnected',
        encryptedAccessToken: null,
        accessTokenIv: null,
        accessTokenAuthTag: null,
        encryptedRefreshToken: null,
        refreshTokenIv: null,
        refreshTokenAuthTag: null,
        tokenExpiresAt: null,
        scope: null,
        connectionGeneration: (Number(record.connectionGeneration) || 0) + 1,
        disconnectedAt: nowIso,
        updatedAt: nowIso,
        refreshLockUntil: null,
        folderLockUntil: null,
        lastError: null
      }, { merge: true });
      return {
        success: true,
        revoked: true,
        message: 'Mock Google Drive disconnected locally (offline demo mode).'
      };
    }

    let revoked = false;
    assertLocalDriveMutationsAllowed('Google Drive token deletion/revocation');

    // Attempt to decrypt refresh or access token and revoke with Google
    try {
      if (record.encryptedRefreshToken && record.refreshTokenIv && record.refreshTokenAuthTag) {
        const rawRefreshToken = decrypt(
          {
            encryptedData: record.encryptedRefreshToken,
            iv: record.refreshTokenIv,
            authTag: record.refreshTokenAuthTag
          },
          encryptionKey
        );
        revoked = await this.revokeToken(rawRefreshToken);
      } else if (record.encryptedAccessToken && record.accessTokenIv && record.accessTokenAuthTag) {
        const rawAccessToken = decrypt(
          {
            encryptedData: record.encryptedAccessToken,
            iv: record.accessTokenIv,
            authTag: record.accessTokenAuthTag
          },
          encryptionKey
        );
        revoked = await this.revokeToken(rawAccessToken);
      }
    } catch (decryptErr) {
      console.warn('[GoogleDriveService] Failed to decrypt token during revocation:', decryptErr.message);
    }

    // Non-destructive disconnect: clear usable OAuth credentials while preserving
    // googleAccountId, accountEmail, rootFolderId, and subject/file associations.
    const db = this.getDb();
    const docRef = db.collection('faculty_storage_integrations').doc(teacherUid);
    const nowIso = new Date().toISOString();
    const disconnectedPayload = {
      status: 'disconnected',
      encryptedAccessToken: null,
      accessTokenIv: null,
      accessTokenAuthTag: null,
      encryptedRefreshToken: null,
      refreshTokenIv: null,
      refreshTokenAuthTag: null,
      tokenExpiresAt: null,
      scope: null,
      disconnectedAt: nowIso,
      updatedAt: nowIso,
      refreshLockUntil: null,
      folderLockUntil: null,
      lastError: null
    };

    if (typeof db.runTransaction === 'function') {
      await db.runTransaction(async (transaction) => {
        const snap = await transaction.get(docRef);
        const curr = snap.exists ? (snap.data() || {}) : record;
        transaction.set(
          docRef,
          {
            ...disconnectedPayload,
            connectionGeneration: (Number(curr.connectionGeneration) || 0) + 1
          },
          { merge: true }
        );
      });
    } else {
      await docRef.set(
        {
          ...disconnectedPayload,
          connectionGeneration: (Number(record.connectionGeneration) || 0) + 1
        },
        { merge: true }
      );
    }

    driveSyncCache.invalidateTeacher(teacherUid);
    return {
      success: true,
      revoked,
      message: revoked
        ? 'Google Drive disconnected and authorization revoked successfully.'
        : 'Google Drive credentials removed locally (provider revocation could not be confirmed).'
    };
  }

  /**
   * Authoritatively verifies whether a teacher has an active, authorized allocation
   * for the given department, year, and section.
   *
   * Checks:
   * 1. Canonical doc ID: {teacherUid}_{department}_{year}_{section}
   * 2. Canonical alias doc IDs (e.g. {teacherUid}_Computer Science_{year}_{section} vs CSE AI)
   * 3. Legacy doc ID: {teacherUid}_{year}_{section}
   * 4. Query lookup fallback for any doc matching teacherUid with authorized === true
   *
   * @param {string} teacherUid
   * @param {string} department
   * @param {string} year
   * @param {string} section
   * @param {string} [institution=null]
   * @returns {Promise<{ authorized: boolean, allocation?: object, reason?: string }>}
   */
  async verifyTeacherAllocation(teacherUid, department, year, section, institution = null, fallbackDepartment = '') {
    if (!teacherUid || !department || !year || !section) {
      return { authorized: false, reason: 'Missing required class allocation parameters.' };
    }

    const db = this.getDb();
    if (!db) {
      throw new Error('Database is unavailable. Teacher allocation verification failed closed.');
    }

    const cleanInstitution = normalizeInstitution(institution);
    if (!cleanInstitution) {
      return {
        authorized: false,
        reason: 'Missing or invalid institution scope for allocation verification.'
      };
    }

    const scopeExpected = {
      teacherUid,
      institution: cleanInstitution,
      department,
      year,
      section,
      fallbackDepartment,
      requireSection: true
    };
    let lookupFailed = false;

    // 1. Check Canonical Doc ID: {teacherUid}_{department}_{year}_{section}
    const canonicalId = `${teacherUid}_${department}_${year}_${section}`;
    try {
      const snap = await db.collection('teacher_allocations').doc(canonicalId).get();
      if (snap.exists) {
        const data = snap.data();
        if (isAllocationAuthorizedForScope(data, scopeExpected)) {
          return { authorized: true, allocation: data, allocationId: canonicalId };
        }
      }
    } catch (err) {
      lookupFailed = true;
      console.warn('[GoogleDriveService] Canonical allocation lookup probe warning:', err?.code || err?.name || 'LOOKUP_FAILED');
    }

    // 2. Check canonical alias doc IDs (e.g. Computer Science <-> CSE AI, ME <-> Mechanical Engineering)
    const aliases = [];
    const canonicalDept = CANONICAL_DEPARTMENT_MAP[department] || department;
    for (const [alias, mapped] of Object.entries(CANONICAL_DEPARTMENT_MAP)) {
      if ((mapped === canonicalDept || alias === department) && alias !== department) {
        aliases.push(alias);
      }
    }

    for (const aliasDept of aliases) {
      const aliasId = `${teacherUid}_${aliasDept}_${year}_${section}`;
      try {
        const snap = await db.collection('teacher_allocations').doc(aliasId).get();
        if (snap.exists) {
          const data = snap.data();
          if (isAllocationAuthorizedForScope(data, scopeExpected)) {
            return { authorized: true, allocation: data, allocationId: aliasId };
          }
        }
      } catch {
        lookupFailed = true;
      }
    }

    // 3. Check Legacy Doc ID: {teacherUid}_{year}_{section}
    const legacyId = `${teacherUid}_${year}_${section}`;
    try {
      const snap = await db.collection('teacher_allocations').doc(legacyId).get();
      if (snap.exists) {
        const data = snap.data();
        if (isAllocationAuthorizedForScope(data, scopeExpected)) {
          return { authorized: true, allocation: data, allocationId: legacyId };
        }
      }
    } catch (err) {
      lookupFailed = true;
      console.warn('[GoogleDriveService] Legacy allocation lookup probe warning:', err?.code || err?.name || 'LOOKUP_FAILED');
    }

    // 4. Query fallback: Query teacher_allocations where teacherUid matches
    try {
      const coll = db.collection('teacher_allocations');
      if (typeof coll.where === 'function') {
        const qSnap = await coll.where('teacherUid', '==', teacherUid).get();
        const docs = qSnap.docs || [];
        for (const docSnap of docs) {
          const data = typeof docSnap.data === 'function' ? docSnap.data() : docSnap;
          if (isAllocationAuthorizedForScope(data, scopeExpected)) {
            return { authorized: true, allocation: data, allocationId: docSnap.id };
          }
        }
      }
    } catch (queryErr) {
      console.warn('[GoogleDriveService] Query allocation lookup probe warning:', queryErr?.code || queryErr?.name || 'LOOKUP_FAILED');
      throw createAuthzError(503, 'QUERY_FAILED', 'Failed to verify teacher allocation. Please try again.');
    }

    if (lookupFailed) {
      throw createAuthzError(503, 'QUERY_FAILED', 'Failed to verify teacher allocation. Please try again.');
    }

    return {
      authorized: false,
      reason: `No authorized allocation found in teacher_allocations for ${department} • ${year} • ${section}.`
    };
  }

  /**
   * Uploads a file buffer to a specific Google Drive folder using multipart upload.
   * Ensures private ownership with zero public permissions.
   *
   * @param {string} folderId - Target Google Drive folder ID.
   * @param {string} fileName - Safe filename for the file in Drive.
   * @param {string} mimeType - MIME type ('application/pdf').
   * @param {Buffer} fileBuffer - File binary contents.
   * @param {string} accessToken - Valid Google access token.
   * @param {object} [metadataExtra={}] - Additional metadata.
   * @returns {Promise<{ id: string, name: string, mimeType: string, size: number, webViewLink?: string }>}
   */
  async uploadFileToFolder(folderId, fileName, mimeType, fileBuffer, accessToken, metadataExtra = {}) {
    if (!folderId || !fileName || !fileBuffer || !accessToken) {
      throw new Error('folderId, fileName, fileBuffer, and accessToken are required for file upload.');
    }

    if (isDemoDriveActive()) {
      const uid = extractDemoTeacherUid(accessToken);
      const uploaded = getDemoDriveAdapter().uploadFile(uid, {
        fileName,
        mimeType: mimeType || 'application/pdf',
        buffer: Buffer.isBuffer(fileBuffer) ? fileBuffer : Buffer.from(fileBuffer),
        folderId,
        description: metadataExtra?.description || ''
      });
      return { id: uploaded.id, name: uploaded.name, mimeType: uploaded.mimeType, size: uploaded.size };
    }

    if (this.customDriveApi && typeof this.customDriveApi.uploadFile === 'function') {
      return await this.customDriveApi.uploadFile(folderId, fileName, mimeType, fileBuffer, accessToken, metadataExtra);
    }

    const boundary = `-------SangamDriveBoundary${crypto.randomBytes(16).toString('hex')}`;
    const delimiter = `\r\n--${boundary}\r\n`;
    const closeDelimiter = `\r\n--${boundary}--`;

    const metadata = {
      name: fileName,
      parents: [folderId],
      mimeType: mimeType || 'application/pdf',
      ...metadataExtra
    };

    const metadataPart = Buffer.from(
      `${delimiter}Content-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}`,
      'utf-8'
    );
    const mediaHeader = Buffer.from(
      `${delimiter}Content-Type: ${mimeType || 'application/pdf'}\r\n\r\n`,
      'utf-8'
    );
    const closingPart = Buffer.from(closeDelimiter, 'utf-8');

    const multipartRequestBody = Buffer.concat([
      metadataPart,
      mediaHeader,
      fileBuffer,
      closingPart
    ]);

    const url = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size,webViewLink,createdTime';

    const res = await driveFetch(
      url,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
          'Content-Length': String(multipartRequestBody.length)
        },
        body: multipartRequestBody
      },
      { timeoutMs: TIMEOUT_CATEGORIES.UPLOAD, retries: 0 }
    );

    if (!res.ok) {
      const errText = await res.text();
      let isRevoked = false;
      try {
        const parsed = JSON.parse(errText);
        if (parsed.error && (parsed.error.status === 'UNAUTHENTICATED' || parsed.error.code === 401)) {
          isRevoked = true;
        }
      } catch {
        if (errText.includes('invalid_grant') || errText.includes('revoked') || res.status === 401) {
          isRevoked = true;
        }
      }

      if (isRevoked) {
        const err = new Error('Google authorization has been revoked or expired. Please reconnect your account.');
        err.statusCode = 401;
        err.code = 'GOOGLE_AUTH_REVOKED';
        throw err;
      }
      throw new Error(`Google Drive upload error (${res.status}): ${errText}`);
    }

    const data = await res.json();
    if (!data.id) {
      throw new Error('Google Drive API response did not contain a valid file ID.');
    }

    return {
      id: data.id,
      name: data.name || fileName,
      mimeType: data.mimeType || mimeType,
      size: data.size ? Number(data.size) : fileBuffer.length,
      webViewLink: data.webViewLink
    };
  }

  /**
   * Orchestrates the complete teacher assignment PDF upload pipeline.
   *
   * 1. Authenticates role and allocation authorization against authoritative records.
   * 2. Coordinates idempotency keys across client retries to prevent duplicate Drive uploads.
   * 3. Ensures coursework folder exists in Google Drive.
   * 4. Uploads the PDF file to the teacher's private folder with zero public access.
   * 5. Persists assignment metadata in Firestore with the Drive file ID.
   * 6. Returns sanitized presentation metadata without leaking credentials.
   *
   * @param {object} params
   * @param {string} params.teacherUid - Verified teacher Firebase UID.
   * @param {string} [params.teacherEmail] - Verified teacher email.
   * @param {Buffer} params.fileBuffer - Validated PDF binary buffer.
   * @param {string} params.originalFileName - Original filename.
   * @param {number} params.fileSize - File size in bytes.
   * @param {object} params.assignmentData - Assignment form metadata.
   * @param {string} [params.idempotencyKey] - Optional client idempotency key.
   * @param {string} [params.encryptionKey] - Optional encryption key override.
   * @returns {Promise<{ assignment: object, isReplay: boolean }>}
   */
  async uploadAssignmentPdf({
    teacherUid,
    teacherEmail = null,
    fileBuffer,
    originalFileName,
    fileSize,
    assignmentData,
    idempotencyKey = null,
    encryptionKey = null
  }) {
    if (!teacherUid) {
      throw new Error('teacherUid is required.');
    }
    if (!fileBuffer || !Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
      throw new Error('Valid PDF file buffer is required.');
    }
    if (!assignmentData || typeof assignmentData !== 'object') {
      throw new Error('Assignment data object is required.');
    }

    // 1. Authoritative Teacher Role & Profile Verification
    const db = this.getDb();
    const userSnap = await db.collection('users').doc(teacherUid).get();
    if (!userSnap.exists) {
      const err = new Error('Forbidden: Teacher profile not found in users collection.');
      err.statusCode = 403;
      throw err;
    }

    const userData = userSnap.data() || {};
    assertAccountActive(userData, 'Forbidden: Teacher account is not active.');

    const role = normalizeRole(userData.role);
    if (role !== 'faculty' && role !== 'teacher' && role !== 'director') {
      throw createAuthzError(403, 'FORBIDDEN_ROLE', 'Forbidden: Only faculty members or authorized teachers can create assignments.');
    }

    const institution = assertValidInstitution(
      userData,
      'Forbidden: Teacher profile is missing a valid institution assignment.'
    );
    await assertStaffPreAuthorized({
      db,
      email: userData.email,
      requestedRole: role === 'director' ? 'director' : 'faculty'
    });

    // 2. Validate Required Assignment Fields
    const title = (assignmentData.title || '').trim();
    const department = (assignmentData.department || '').trim();
    const year = (assignmentData.year || '').trim();
    const section = (assignmentData.section || '').trim();
    const dueDate = (assignmentData.dueDate || '').trim();
    const description = (assignmentData.description || '').trim();
    const subject = (assignmentData.subject || '').trim();
    const checkSimilarity = Boolean(assignmentData.checkSimilarity);

    if (!title || title.length > 200) {
      const err = new Error('Assignment title is required and must not exceed 200 characters.');
      err.statusCode = 400;
      throw err;
    }
    if (!department) {
      const err = new Error('Department is required.');
      err.statusCode = 400;
      throw err;
    }
    if (!year) {
      const err = new Error('Year is required.');
      err.statusCode = 400;
      throw err;
    }
    if (!section) {
      const err = new Error('Section is required.');
      err.statusCode = 400;
      throw err;
    }
    if (!dueDate) {
      const err = new Error('Due date is required.');
      err.statusCode = 400;
      throw err;
    }
    if (isNaN(Date.parse(dueDate))) {
      const err = new Error('Due date must be a valid date format.');
      err.statusCode = 400;
      throw err;
    }

    // 3. Class Allocation Authorization Check
    const allocCheck = await this.verifyTeacherAllocation(teacherUid, department, year, section, institution, userData.department || '');
    if (!allocCheck.authorized) {
      const err = new Error(`Forbidden: Faculty member is not authorized for ${department} • ${year} • ${section}. Missing or unauthorized teacher allocation.`);
      err.statusCode = 403;
      throw err;
    }

    // 4. Safe Idempotency & In-Flight Concurrency Coordination
    let idempotencyDocRef = null;
    let existingDriveFileId = null;
    let existingDriveFileName = null;
    const safeKey = idempotencyKey ? String(idempotencyKey).trim().slice(0, 128) : null;

    if (safeKey) {
      const idempotencyDocId = `${teacherUid}_${safeKey}`;
      idempotencyDocRef = db.collection('upload_idempotency').doc(idempotencyDocId);

      const idempSnap = await idempotencyDocRef.get();
      if (idempSnap.exists) {
        const idempData = idempSnap.data();
        if (idempData.status === 'completed' && idempData.assignment) {
          // Idempotent replay: return completed record immediately without re-uploading
          return {
            assignment: idempData.assignment,
            isReplay: true
          };
        }

        if (idempData.status === 'pending') {
          const now = Date.now();
          if (idempData.createdAt && (now - idempData.createdAt < 30000)) {
            const err = new Error('An upload is currently in progress for this request. Please wait a moment.');
            err.statusCode = 409;
            err.status = 409;
            err.code = 'UPLOAD_IN_PROGRESS';
            throw err;
          }
          // If pending lock expired (>30s) and driveFileId was already obtained:
          // Reuse the existing Drive file to avoid creating duplicate files in Google Drive!
          if (idempData.driveFileId) {
            existingDriveFileId = idempData.driveFileId;
            existingDriveFileName = idempData.driveFileName;
          }
        }
      }

      // Record pending lock
      await idempotencyDocRef.set({
        teacherUid,
        idempotencyKey: safeKey,
        status: 'pending',
        driveFileId: existingDriveFileId || null,
        driveFileName: existingDriveFileName || null,
        createdAt: Date.now()
      }, { merge: true });
    }

    let driveFileId = existingDriveFileId;
    let driveFileName = existingDriveFileName;

    try {
      // 5. Verify Google Drive Integration & Root Coursework Folder
      const integration = await this.getIntegration(teacherUid);
      if (!integration || integration.status !== 'connected') {
        const err = new Error('Google Drive is not connected. Please connect your Google Drive account in Settings before uploading coursework.');
        err.statusCode = 424;
        err.code = 'DRIVE_NOT_CONNECTED';
        throw err;
      }

      const folder = await this.getOrCreateCourseworkFolder(teacherUid, encryptionKey);
      let targetFolderId = folder.id;
      const hasExplicitSubjectId =
        Object.prototype.hasOwnProperty.call(assignmentData, 'subjectId') &&
        assignmentData.subjectId !== undefined &&
        assignmentData.subjectId !== null;
      const requestedSubjectId = hasExplicitSubjectId ? String(assignmentData.subjectId).trim() : '';
      if (hasExplicitSubjectId && !requestedSubjectId) {
        const err = new Error('A valid canonical subjectId is required for subject-based assignment uploads.');
        err.statusCode = 400;
        err.code = 'MISSING_SUBJECT';
        throw err;
      }
      if (requestedSubjectId) {
        const { subjectService } = await import('./subjectService.js');
        const isAuthorizedSub = await subjectService.verifyTeacherSubjectAuthorization(teacherUid, requestedSubjectId);
        if (!isAuthorizedSub) {
          const err = new Error('Forbidden: You are not actively assigned to teach this subject.');
          err.statusCode = 403;
          err.code = 'FORBIDDEN_SUBJECT';
          throw err;
        }
        const asgFolderRes = await subjectService.getOrCreateAssignmentFolder({
          teacherUid,
          subjectId: requestedSubjectId,
          encryptionKey
        });
        if (asgFolderRes?.status === 'deferred') {
          const err = new Error('Google Drive is not connected. Please connect your Google Drive account in Settings before uploading coursework.');
          err.statusCode = 424;
          err.code = 'DRIVE_NOT_CONNECTED';
          throw err;
        }
        const resolvedAsgFolderId = asgFolderRes?.driveFolderId || asgFolderRes?.folderId || asgFolderRes?.id || '';
        if (!resolvedAsgFolderId) {
          const err = new Error('Managed Assignment folder could not be provisioned in Google Drive.');
          err.statusCode = 500;
          err.code = 'FOLDER_UNAVAILABLE';
          throw err;
        }
        targetFolderId = resolvedAsgFolderId;
      }
      const validAccessToken = await this.getValidAccessToken(teacherUid, encryptionKey);

      // 6. Perform Private Upload to Google Drive (if not already uploaded in prior attempt)
      if (!driveFileId) {
        const sanitizedBase = (originalFileName || title)
          .replace(/[^a-zA-Z0-9._-]/g, '_')
          .replace(/\.pdf$/i, '');
        const safeUploadName = `Assignment_${sanitizedBase.slice(0, 40)}_${Date.now()}.pdf`;

        const uploadResult = await this.uploadFileToFolder(
          targetFolderId,
          safeUploadName,
          'application/pdf',
          fileBuffer,
          validAccessToken,
          { description: description || `Assignment: ${title} (${department} ${year} ${section})` }
        );

        driveFileId = uploadResult.id;
        driveFileName = uploadResult.name || safeUploadName;

        // Update idempotency tracker with the newly acquired Drive file ID
        if (idempotencyDocRef) {
          try {
            await idempotencyDocRef.set({
              driveFileId,
              driveFileName,
              updatedAt: Date.now()
            }, { merge: true });
          } catch {
            // Continue to persist assignment
          }
        }
      }

      // 7. Persist Assignment Document in Firestore
      const assignmentId = `asg_${crypto.randomUUID ? crypto.randomUUID() : (Date.now() + '_' + crypto.randomBytes(4).toString('hex'))}`;
      const nowIso = new Date().toISOString();

      const assignmentRecord = {
        id: assignmentId,
        teacherUid,
        teacherName: userData.name || (teacherEmail ? teacherEmail.split('@')[0] : 'Faculty'),
        teacherEmail: teacherEmail || userData.email || '',
        institution,
        department,
        year,
        section,
        subject: subject || (allocCheck.allocation && allocCheck.allocation.subject) || '',
        ...(requestedSubjectId ? { subjectId: requestedSubjectId } : {}),
        title,
        description,
        dueDate,
        checkSimilarity,
        storageProvider: 'google',
        driveFileId,
        driveFileName,
        fileSizeBytes: fileSize || fileBuffer.length,
        mimeType: 'application/pdf',
        idempotencyKey: safeKey,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      try {
        await db.collection('assignments').doc(assignmentId).set(assignmentRecord);
      } catch (dbErr) {
        console.error('[GoogleDriveService] Failed to persist assignment to Firestore:', dbErr.message);
        const err = new Error(`Failed to record assignment in database: ${dbErr.message}`);
        err.statusCode = 500;
        err.driveFileId = driveFileId; // Recorded for recovery/diagnostics
        throw err;
      }

      // 8. Finalize Idempotency Record
      if (idempotencyDocRef) {
        try {
          await idempotencyDocRef.set({
            status: 'completed',
            assignmentId,
            assignment: assignmentRecord,
            completedAt: Date.now()
          }, { merge: true });
        } catch {
          // Non-blocking: assignment is already saved
        }
      }

      return {
        assignment: assignmentRecord,
        isReplay: false
      };
    } catch (uploadErr) {
      if (idempotencyDocRef && !driveFileId) {
        try {
          await idempotencyDocRef.delete();
        } catch {
          // Non-blocking cleanup
        }
      }
      throw uploadErr;
    }
  }

  /**
   * Orchestrates the student assignment PDF submission upload pipeline.
   *
   * 1. Verifies student identity and active status from authoritative user records.
   * 2. Loads assignment by ID from trusted Firestore collection; verifies assignment eligibility and academic scope.
   * 3. Validates assignment due date using server-side time.
   * 4. Derives the destination teacher from the trusted assignment record (never client-supplied).
   * 5. Verifies the teacher's Google Drive integration is connected and usable.
   * 6. Coordinates idempotency keys bound to student and assignment to prevent duplicate uploads on retries.
   * 7. Uploads PDF privately to teacher's connected coursework folder in Google Drive.
   * 8. Persists submission metadata in Firestore (updating previous submission if student submits again).
   * 9. Sanitizes response metadata without leaking tokens, credentials, or private folder IDs.
   *
   * @param {object} params
   * @param {string} params.studentUid - Verified student Firebase UID.
   * @param {string} [params.studentEmail] - Verified student email.
   * @param {string} params.assignmentId - Trusted assignment ID.
   * @param {Buffer} params.fileBuffer - Validated PDF binary buffer.
   * @param {string} params.originalFileName - Original filename.
   * @param {number} params.fileSize - File size in bytes.
   * @param {string} [params.idempotencyKey] - Optional client idempotency key.
   * @param {string} [params.encryptionKey] - Optional encryption key override.
   * @returns {Promise<{ submission: object, isReplay: boolean }>}
   */
  async uploadStudentSubmission({
    studentUid,
    studentEmail = null,
    assignmentId,
    fileBuffer,
    originalFileName,
    fileSize,
    idempotencyKey = null,
    encryptionKey = null
  }) {
    if (!studentUid) {
      const err = new Error('studentUid is required.');
      err.statusCode = 400;
      throw err;
    }
    if (!assignmentId || typeof assignmentId !== 'string' || !assignmentId.trim()) {
      const err = new Error('assignmentId is required.');
      err.statusCode = 400;
      throw err;
    }
    if (!fileBuffer || !Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
      const err = new Error('Valid PDF file buffer is required.');
      err.statusCode = 400;
      throw err;
    }

    const db = this.getDb();

    // 1. Authoritative Student Account & Status Verification
    const studentSnap = await db.collection('users').doc(studentUid).get();
    if (!studentSnap.exists) {
      const err = new Error('Forbidden: Student profile not found in users collection.');
      err.statusCode = 403;
      err.code = 'STUDENT_NOT_FOUND';
      throw err;
    }

    const studentData = studentSnap.data() || {};
    const role = normalizeRole(studentData.role);
    if (role !== 'student') {
      throw createAuthzError(403, 'FORBIDDEN_ROLE', 'Forbidden: Only authenticated students can submit assignments.');
    }
    assertAccountActive(studentData, 'Forbidden: Student account is not active.');

    // 2. Load Assignment from Firestore
    const asgSnap = await db.collection('assignments').doc(assignmentId.trim()).get();
    if (!asgSnap.exists) {
      const err = new Error(`Assignment '${assignmentId}' not found in database.`);
      err.statusCode = 404;
      err.code = 'ASSIGNMENT_NOT_FOUND';
      throw err;
    }

    const assignment = asgSnap.data();
    const teacherUid = assignment.teacherUid;
    if (!teacherUid) {
      const err = new Error('Assignment record is corrupted or missing authorized teacher identification.');
      err.statusCode = 500;
      err.code = 'CORRUPTED_ASSIGNMENT';
      throw err;
    }

    // 3. Academic Scope & Eligibility Verification (fail-closed institution isolation)
    assertSameInstitution(
      studentData.institution,
      assignment.institution,
      `Forbidden: Student institution '${studentData.institution}' does not match assignment institution '${assignment.institution}'.`
    );

    if (studentData.department && assignment.department && !isMatchingDepartment(studentData.department, assignment.department)) {
      const err = new Error(`Forbidden: Student department '${studentData.department}' does not match assignment department '${assignment.department}'.`);
      err.statusCode = 403;
      err.code = 'FORBIDDEN_SCOPE';
      throw err;
    }

    if (studentData.year && assignment.year && !isMatchingYear(studentData.year, assignment.year)) {
      const err = new Error(`Forbidden: Student year '${studentData.year}' does not match assignment year '${assignment.year}'.`);
      err.statusCode = 403;
      err.code = 'FORBIDDEN_SCOPE';
      throw err;
    }

    if (studentData.section && assignment.section && !isMatchingSection(studentData.section, assignment.section)) {
      const err = new Error(`Forbidden: Student section '${studentData.section}' does not match assignment section '${assignment.section}'.`);
      err.statusCode = 403;
      err.code = 'FORBIDDEN_SCOPE';
      throw err;
    }

    // 4. Server-Side Closed & Due Date Check
    if (String(assignment.status || '').toLowerCase() === 'closed') {
      const err = new Error('Submission rejected: This assignment is closed and no longer accepts submissions.');
      err.statusCode = 400;
      err.code = 'ASSIGNMENT_CLOSED';
      throw err;
    }
    if (isAssignmentPastDue(assignment.dueDate)) {
      const err = new Error(`Submission rejected: The due date for this assignment (${assignment.dueDate}) has passed.`);
      err.statusCode = 400;
      err.code = 'PAST_DUE';
      throw err;
    }

    // 5. Verify Teacher's Google Drive Integration
    const integration = await this.getIntegration(teacherUid);
    if (!integration || integration.status !== 'connected') {
      const err = new Error("Teacher's Google Drive is not connected. Coursework submissions cannot be uploaded until faculty connects their Google Drive in Settings.");
      err.statusCode = 424;
      err.code = 'TEACHER_DRIVE_DISCONNECTED';
      throw err;
    }

    // 6. Safe Idempotency & Concurrency Coordination
    let idempotencyDocRef = null;
    let existingDriveFileId = null;
    let existingDriveFileName = null;
    const safeKey = idempotencyKey ? String(idempotencyKey).trim().slice(0, 128) : null;

    if (safeKey) {
      const idempotencyDocId = `${studentUid}_${assignmentId}_${safeKey}`;
      idempotencyDocRef = db.collection('submission_idempotency').doc(idempotencyDocId);

      if (typeof db.runTransaction === 'function') {
        await db.runTransaction(async (transaction) => {
          const snap = await transaction.get(idempotencyDocRef);
          if (snap.exists) {
            const data = snap.data();
            if (data.status === 'completed' && data.submission) {
              return;
            }
            const now = Date.now();
            if (data.lockedUntil && data.lockedUntil > now) {
              const err = new Error('A submission upload with this key is already in progress.');
              err.statusCode = 409;
              err.code = 'SUBMISSION_IN_PROGRESS';
              throw err;
            }
            if (data.driveFileId) {
              existingDriveFileId = data.driveFileId;
              existingDriveFileName = data.driveFileName;
            }
          }

          transaction.set(idempotencyDocRef, {
            studentUid,
            assignmentId,
            status: 'in_progress',
            lockedUntil: Date.now() + 30000,
            driveFileId: existingDriveFileId || null,
            driveFileName: existingDriveFileName || null,
            createdAt: Date.now(),
            updatedAt: Date.now()
          }, { merge: true });
        });
      } else {
        const snap = await idempotencyDocRef.get();
        if (snap.exists) {
          const data = snap.data();
          if (data.status === 'completed' && data.submission) {
            return {
              submission: data.submission,
              isReplay: true
            };
          }
          const now = Date.now();
          if (data.lockedUntil && data.lockedUntil > now) {
            const err = new Error('A submission upload with this key is already in progress.');
            err.statusCode = 409;
            err.code = 'SUBMISSION_IN_PROGRESS';
            throw err;
          }
          if (data.driveFileId) {
            existingDriveFileId = data.driveFileId;
            existingDriveFileName = data.driveFileName;
          }
        }
        await idempotencyDocRef.set({
          studentUid,
          assignmentId,
          status: 'in_progress',
          lockedUntil: Date.now() + 30000,
          driveFileId: existingDriveFileId || null,
          driveFileName: existingDriveFileName || null,
          createdAt: Date.now(),
          updatedAt: Date.now()
        }, { merge: true });
      }

      // Check if transaction completed with existing completed submission
      const checkSnap = await idempotencyDocRef.get();
      if (checkSnap.exists && checkSnap.data().status === 'completed' && checkSnap.data().submission) {
        return {
          submission: checkSnap.data().submission,
          isReplay: true
        };
      }
    }

    let driveFileId = existingDriveFileId;
    let driveFileName = existingDriveFileName;

    try {
      // 7. Acquire Teacher Canonical Root Folder, Private Submission Hierarchy & Valid Access Token
      const capturedGeneration = Number(integration.connectionGeneration) || 0;
      const folder = await this.getOrCreateCourseworkFolder(teacherUid, encryptionKey);
      const validAccessToken = await this.getValidAccessToken(teacherUid, encryptionKey);

      const destInfo = await resolvePrivateSubmissionFolder({
        db,
        driveService: this,
        teacherUid,
        googleAccountId: integration.googleAccountId || null,
        institution: assignment.institution || studentData.institution || '',
        rootFolderId: folder.id,
        assignment: { ...assignment, id: assignmentId },
        accessToken: validAccessToken
      });

      // 7b. Non-destructive Google Drive sharing exposure check (never alters permissions)
      await this.assertPrivateHierarchyUnexposed(
        [destInfo.folderId, destInfo.privateSubjectFolderId, destInfo.privateRootFolderId, folder.id],
        validAccessToken
      );

      // 8. Upload PDF with opaque zero-PII filename into the isolated private submission hierarchy
      if (!driveFileId) {
        const opaqueKey = crypto.createHash('sha256')
          .update(`${assignmentId}|${studentUid}|${Date.now()}`)
          .digest('hex')
          .slice(0, 12);
        const safeUploadName = `submission_${opaqueKey}_${Date.now()}.pdf`;

        const uploadResult = await this.uploadFileToFolder(
          destInfo.folderId,
          safeUploadName,
          'application/pdf',
          fileBuffer,
          validAccessToken,
          { description: 'Sangam private student submission' }
        );

        driveFileId = uploadResult.id;
        driveFileName = uploadResult.name || safeUploadName;

        if (idempotencyDocRef) {
          try {
            await idempotencyDocRef.set({
              driveFileId,
              driveFileName,
              updatedAt: Date.now()
            }, { merge: true });
          } catch {
            // Non-blocking
          }
        }
      }

      // 9. Persist Submission Document atomically with bounded history & O(1) private file refs (ARCH-01, ARCH-03, FD-015)
      const submissionId = `${assignmentId}_${studentUid}`;
      const subDocRef = db.collection('submissions').doc(submissionId);
      const nowIso = new Date().toISOString();
      const refsCol = db.collection('private_submission_file_refs');
      const institutionValue = assignment.institution || studentData.institution || '';

      let submissionRecord;
      let overflowVersionsToArchive = [];
      let spilledHistoricalIds = [];
      let replacedDriveFileId = null;
      let replacedVersion = null;
      try {
        const buildRecord = (existing) => {
          const prevVersions = Array.isArray(existing?.previousVersions) ? [...existing.previousVersions] : [];
          const histIds = new Set(Array.isArray(existing?.historicalDriveFileIds) ? existing.historicalDriveFileIds : []);
          let overflowCount = Number(existing?.previousVersionsOverflowCount) || 0;
          let histIdOverflowCount = Number(existing?.historicalDriveFileIdsOverflowCount) || 0;
          replacedDriveFileId = null;
          replacedVersion = null;

          if (existing?.driveFileId && existing.driveFileId !== driveFileId) {
            replacedDriveFileId = existing.driveFileId;
            replacedVersion = Number(existing.version) || 1;
            prevVersions.push({
              driveFileId: existing.driveFileId,
              fileName: existing.fileName || existing.originalFileName || 'submission.pdf',
              version: replacedVersion,
              replacedAt: nowIso
            });
            histIds.add(existing.driveFileId);
          }

          // Non-destructive inline caps: spill oldest entries to version_history & private_submission_file_refs
          overflowVersionsToArchive = [];
          if (prevVersions.length > MAX_INLINE_PREVIOUS_VERSIONS) {
            overflowVersionsToArchive = prevVersions.splice(0, prevVersions.length - MAX_INLINE_PREVIOUS_VERSIONS);
            overflowCount += overflowVersionsToArchive.length;
          }
          const boundedHistIds = [...histIds];
          spilledHistoricalIds = [];
          if (boundedHistIds.length > MAX_INLINE_HISTORICAL_IDS) {
            const overflowLen = boundedHistIds.length - MAX_INLINE_HISTORICAL_IDS;
            // Cap per-transaction backfill at 400 so Firestore's 500-write tx limit is never exceeded;
            // any excess stays in boundedHistIds until the next write so ZERO legacy IDs ever drop unclassified.
            const spillCount = Math.min(overflowLen, 400);
            spilledHistoricalIds = boundedHistIds.splice(0, spillCount).filter(Boolean);
            histIdOverflowCount += spilledHistoricalIds.length;
          }
          const nextVersion = existing ? ((Number(existing.version) || 1) + 1) : 1;

          return {
            id: submissionId,
            assignmentId,
            assignmentTitle: assignment.title || '',
            studentUid,
            studentName: studentData.name || (studentEmail ? studentEmail.split('@')[0] : 'Student'),
            studentEmail: studentEmail || studentData.email || '',
            studentRoll: resolveCanonicalRollNumber(studentData),
            teacherUid,
            institution: institutionValue,
            department: assignment.department || studentData.department || '',
            year: assignment.year || studentData.year || '',
            section: assignment.section || studentData.section || '',
            storageProvider: 'google_drive',
            driveFileId,
            driveFolderId: destInfo.folderId,
            fileName: driveFileName,
            originalFileName: originalFileName || 'submission.pdf',
            fileSizeBytes: fileSize || fileBuffer.length,
            mimeType: 'application/pdf',
            version: nextVersion,
            previousVersions: prevVersions,
            previousVersionsOverflowCount: overflowCount,
            hasArchivedVersionHistory: overflowCount > 0,
            historicalDriveFileIds: boundedHistIds,
            historicalDriveFileIdsOverflowCount: histIdOverflowCount,
            hasArchivedPrivateFileRefs: histIdOverflowCount > 0,
            idempotencyKey: safeKey,
            submittedAt: nowIso,
            updatedAt: nowIso
          };
        };

        if (typeof db.runTransaction === 'function') {
          submissionRecord = await db.runTransaction(async (transaction) => {
            const intRef = db.collection('faculty_storage_integrations').doc(teacherUid);
            const intSnap = await transaction.get(intRef);
            const intData = intSnap.exists ? (intSnap.data() || {}) : {};
            if (intData.status !== 'connected' || (Number(intData.connectionGeneration) || 0) !== capturedGeneration) {
              const err = new Error('Faculty Google Drive connection changed during submission upload. Please retry.');
              err.statusCode = 409;
              err.code = 'INTEGRATION_SUPERSEDED';
              throw err;
            }
            const existingSnap = await transaction.get(subDocRef);
            const existing = existingSnap.exists ? existingSnap.data() : null;
            const rec = buildRecord(existing);
            transaction.set(subDocRef, rec);
            // Write O(1) server-only private_submission_file_refs atomically with submission
            transaction.set(refsCol.doc(driveFileId), {
              driveFileId,
              submissionId,
              assignmentId,
              teacherUid,
              institution: institutionValue,
              googleAccountId: integration.googleAccountId || null,
              connectionGeneration: capturedGeneration,
              version: rec.version,
              lifecycleStatus: 'active',
              createdAt: nowIso,
              updatedAt: nowIso
            }, { merge: true });
            if (replacedDriveFileId) {
              transaction.set(refsCol.doc(replacedDriveFileId), {
                driveFileId: replacedDriveFileId,
                submissionId,
                assignmentId,
                teacherUid,
                institution: institutionValue,
                googleAccountId: integration.googleAccountId || null,
                version: replacedVersion,
                lifecycleStatus: 'historical',
                updatedAt: nowIso
              }, { merge: true });
            }
            for (const spilledId of spilledHistoricalIds) {
              if (spilledId === driveFileId || spilledId === replacedDriveFileId) continue;
              transaction.set(refsCol.doc(spilledId), {
                driveFileId: spilledId,
                submissionId,
                assignmentId,
                teacherUid,
                institution: institutionValue,
                googleAccountId: integration.googleAccountId || null,
                lifecycleStatus: 'historical',
                migratedFromLegacyInlineArray: true,
                updatedAt: nowIso
              }, { merge: true });
            }
            return rec;
          });
        } else {
          const existingSnap = await subDocRef.get();
          const existing = existingSnap.exists ? existingSnap.data() : null;
          submissionRecord = buildRecord(existing);
          await subDocRef.set(submissionRecord);
          await refsCol.doc(driveFileId).set({
            driveFileId,
            submissionId,
            assignmentId,
            teacherUid,
            institution: institutionValue,
            googleAccountId: integration.googleAccountId || null,
            connectionGeneration: capturedGeneration,
            version: submissionRecord.version,
            lifecycleStatus: 'active',
            createdAt: nowIso,
            updatedAt: nowIso
          }, { merge: true });
          if (replacedDriveFileId) {
            await refsCol.doc(replacedDriveFileId).set({
              driveFileId: replacedDriveFileId,
              submissionId,
              assignmentId,
              teacherUid,
              institution: institutionValue,
              googleAccountId: integration.googleAccountId || null,
              version: replacedVersion,
              lifecycleStatus: 'historical',
              updatedAt: nowIso
            }, { merge: true });
          }
          for (const spilledId of spilledHistoricalIds) {
            if (spilledId === driveFileId || spilledId === replacedDriveFileId) continue;
            await refsCol.doc(spilledId).set({
              driveFileId: spilledId,
              submissionId,
              assignmentId,
              teacherUid,
              institution: institutionValue,
              googleAccountId: integration.googleAccountId || null,
              lifecycleStatus: 'historical',
              migratedFromLegacyInlineArray: true,
              updatedAt: nowIso
            }, { merge: true });
          }
        }

        // Persist spilled version history entries non-destructively in subcollection
        if (overflowVersionsToArchive.length > 0 && typeof subDocRef.collection === 'function') {
          const archiveCol = subDocRef.collection('version_history');
          for (const archivedEntry of overflowVersionsToArchive) {
            await archiveCol.doc(`v_${archivedEntry.version}`).set({
              ...archivedEntry,
              submissionId,
              assignmentId,
              teacherUid,
              archivedAt: nowIso
            }, { merge: true });
          }
        }
      } catch (dbErr) {
        if (dbErr?.statusCode === 409) throw dbErr;
        // ARCH-03: Preserve privacy & recovery state for uploaded-but-uncommitted Drive file (never delete!)
        if (driveFileId) {
          try {
            await refsCol.doc(driveFileId).set({
              driveFileId,
              submissionId,
              assignmentId,
              teacherUid,
              institution: institutionValue,
              googleAccountId: integration.googleAccountId || null,
              connectionGeneration: capturedGeneration,
              lifecycleStatus: 'recovery_required',
              createdAt: nowIso,
              updatedAt: nowIso
            }, { merge: true });
          } catch {
            // Non-blocking fallback
          }
          if (idempotencyDocRef) {
            try {
              await idempotencyDocRef.set({
                status: 'recovery_required',
                driveFileId,
                driveFileName,
                lockedUntil: 0,
                updatedAt: Date.now()
              }, { merge: true });
            } catch {
              // Non-blocking fallback
            }
          }
        }
        console.error('[GoogleDriveService] Failed to persist submission to Firestore:', dbErr.message);
        const err = new Error(`Failed to record submission in database: ${dbErr.message}`);
        err.statusCode = 500;
        err.driveFileId = driveFileId;
        throw err;
      }

      driveSyncCache.invalidateTeacher(teacherUid);

      // 10. Finalize Idempotency Record
      if (idempotencyDocRef) {
        try {
          await idempotencyDocRef.set({
            status: 'completed',
            submissionId,
            submission: submissionRecord,
            completedAt: Date.now()
          }, { merge: true });
        } catch {
          // Non-blocking
        }
      }

      return {
        submission: submissionRecord,
        isReplay: false
      };
    } catch (submitErr) {
      if (idempotencyDocRef && !driveFileId) {
        try {
          await idempotencyDocRef.delete();
        } catch {
          // Non-blocking cleanup
        }
      }
      throw submitErr;
    }
  }

  /**
   * Fetches persisted submissions for a student.
   * Ensures complete cross-student isolation: only returns submissions matching the studentUid.
   *
   * @param {string} studentUid
   * @returns {Promise<Array<object>>}
   */
  async getStudentSubmissions(studentUid, options = {}) {
    if (!studentUid || typeof studentUid !== 'string' || !studentUid.trim()) {
      throw createAuthzError(401, 'UNAUTHORIZED', 'Unauthorized: Student identity could not be verified.');
    }
    const cleanStudentUid = studentUid.trim();
    const db = this.getDb();

    let trustedInstitution;
    if (options && options.validatedUser) {
      assertAccountActive(options.validatedUser);
      if (normalizeRole(options.validatedUser.role) !== 'student') {
        throw createAuthzError(403, 'FORBIDDEN_ROLE', 'Forbidden: Only active students can view student submissions.');
      }
      trustedInstitution = assertValidInstitution(options.validatedUser);
    } else {
      const userSnap = await db.collection('users').doc(cleanStudentUid).get();
      if (!userSnap.exists) {
        throw createAuthzError(403, 'USER_NOT_FOUND', 'Forbidden: User profile not found.');
      }
      const userData = userSnap.data() || {};
      assertAccountActive(userData);
      if (normalizeRole(userData.role) !== 'student') {
        throw createAuthzError(403, 'FORBIDDEN_ROLE', 'Forbidden: Only active students can view student submissions.');
      }
      trustedInstitution = assertValidInstitution(userData);
    }

    const submissionsRef = db.collection('submissions');
    if (typeof submissionsRef.where !== 'function') {
      const err = new Error('Database query interface unavailable. Submissions cannot be loaded safely.');
      err.statusCode = 503;
      err.code = 'QUERY_UNAVAILABLE';
      throw err;
    }

    let querySnapshot;
    try {
      querySnapshot = await submissionsRef.where('studentUid', '==', cleanStudentUid).get();
    } catch (err) {
      console.error('[GoogleDriveService] Scoped student submissions query failed:', err?.code || err?.name || 'QUERY_FAILED');
      const wrapped = new Error('Failed to load student submissions. Please try again.');
      wrapped.statusCode = 503;
      wrapped.code = 'QUERY_FAILED';
      throw wrapped;
    }

    const results = [];
    if (querySnapshot && querySnapshot.forEach) {
      querySnapshot.forEach(doc => {
        const data = doc.data();
        if (data && data.studentUid === cleanStudentUid && isSameInstitution(trustedInstitution, data.institution)) {
          results.push({
            id: data.id || doc.id,
            assignmentId: data.assignmentId,
            assignmentTitle: data.assignmentTitle,
            studentUid: data.studentUid,
            studentName: data.studentName,
            studentEmail: data.studentEmail,
            studentRoll: data.studentRoll,
            teacherUid: data.teacherUid,
            institution: data.institution,
            department: data.department,
            year: data.year,
            section: data.section,
            storageProvider: data.storageProvider || 'google_drive',
            driveFileId: data.driveFileId,
            fileName: data.fileName,
            originalFileName: data.originalFileName,
            fileSizeBytes: data.fileSizeBytes,
            submittedAt: data.submittedAt,
            updatedAt: data.updatedAt
          });
        }
      });
    }
    return results;
  }

  /**
   * Fetches a specific submission for an assignment and student.
   * Enforces active student profile, role, ownership, and institution isolation.
   *
   * @param {string} assignmentId
   * @param {string} studentUid
   * @returns {Promise<object|null>}
   */
  async getAssignmentSubmission(assignmentId, studentUid) {
    if (!studentUid || typeof studentUid !== 'string' || !studentUid.trim()) {
      throw createAuthzError(401, 'UNAUTHORIZED', 'Unauthorized: Student identity could not be verified.');
    }
    if (!assignmentId || typeof assignmentId !== 'string' || !assignmentId.trim()) {
      return null;
    }
    const cleanStudentUid = studentUid.trim();
    const cleanAssignmentId = assignmentId.trim();
    const db = this.getDb();

    const userSnap = await db.collection('users').doc(cleanStudentUid).get();
    if (!userSnap.exists) {
      throw createAuthzError(403, 'USER_NOT_FOUND', 'Forbidden: User profile not found.');
    }
    const userData = userSnap.data() || {};
    assertAccountActive(userData);
    if (normalizeRole(userData.role) !== 'student') {
      throw createAuthzError(403, 'FORBIDDEN_ROLE', 'Forbidden: Only active students can view their assignment submission.');
    }
    const trustedInstitution = assertValidInstitution(userData);

    const docSnap = await db.collection('submissions').doc(`${cleanAssignmentId}_${cleanStudentUid}`).get();
    if (!docSnap.exists) {
      return null;
    }
    const data = docSnap.data() || {};
    if (data.studentUid !== cleanStudentUid) {
      throw createAuthzError(403, 'FORBIDDEN', "Forbidden: Students cannot access other students' submissions.");
    }
    assertSameInstitution(trustedInstitution, data.institution, 'Forbidden: Institution mismatch.');
    return {
      id: data.id || docSnap.id,
      assignmentId: data.assignmentId,
      assignmentTitle: data.assignmentTitle,
      studentUid: data.studentUid,
      studentName: data.studentName,
      studentEmail: data.studentEmail,
      studentRoll: data.studentRoll,
      teacherUid: data.teacherUid,
      institution: data.institution,
      storageProvider: data.storageProvider || 'google_drive',
      driveFileId: data.driveFileId,
      fileName: data.fileName,
      originalFileName: data.originalFileName,
      fileSizeBytes: data.fileSizeBytes,
      submittedAt: data.submittedAt,
      updatedAt: data.updatedAt
    };
  }

  /**
   * Downloads a binary file buffer from Google Drive using an authorized access token.
   * Never makes files public; streams directly using authenticated media download.
   *
   * @param {string} driveFileId - Google Drive file ID
   * @param {string} accessToken - Valid Google access token
   * @returns {Promise<Buffer>}
   */
  async downloadFile(driveFileId, accessToken) {
    if (!driveFileId || !accessToken) {
      throw new Error('driveFileId and accessToken are required for file download.');
    }

    if (isDemoDriveActive()) {
      const { buffer } = getDemoDriveAdapter().downloadByFileId(driveFileId);
      return buffer;
    }

    if (this.customDriveApi) {
      if (typeof this.customDriveApi.downloadFile === 'function') {
        const res = await this.customDriveApi.downloadFile(driveFileId, accessToken);
        if (Buffer.isBuffer(res)) {
          return res;
        }
        if (res && res.data && Buffer.isBuffer(res.data)) {
          return res.data;
        }
        if (res && typeof res === 'string') {
          return Buffer.from(res);
        }
        return Buffer.from(res || '');
      }

      let fileObj = null;
      if (this.customDriveApi.files instanceof Map && this.customDriveApi.files.has(driveFileId)) {
        fileObj = this.customDriveApi.files.get(driveFileId);
      } else if (this.customDriveApi.uploadedFiles instanceof Map && this.customDriveApi.uploadedFiles.has(driveFileId)) {
        fileObj = this.customDriveApi.uploadedFiles.get(driveFileId);
      }

      if (fileObj) {
        if (fileObj.trashed) {
          const err = new Error(`File '${driveFileId}' is trashed in Google Drive.`);
          err.statusCode = 410;
          err.code = 'FILE_TRASHED';
          throw err;
        }
        return fileObj.content || Buffer.from('Mock PDF Content');
      }

      if ((this.customDriveApi.files instanceof Map) || (this.customDriveApi.uploadedFiles instanceof Map)) {
        const notFoundErr = new Error(`File '${driveFileId}' not found in Google Drive.`);
        notFoundErr.statusCode = 404;
        notFoundErr.code = 'FILE_NOT_FOUND';
        throw notFoundErr;
      }
    }

    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`;
    const res = await driveFetch(
      url,
      { method: 'GET', headers: { Authorization: `Bearer ${accessToken}` } },
      { timeoutMs: TIMEOUT_CATEGORIES.DOWNLOAD, retries: 1 }
    );

    if (res.status === 404) {
      const notFoundErr = new Error(`File '${driveFileId}' not found in Google Drive.`);
      notFoundErr.statusCode = 404;
      notFoundErr.code = 'FILE_NOT_FOUND';
      throw notFoundErr;
    }

    if (res.status === 429 || res.status >= 500) {
      const errText = await res.text();
      const err = new Error(`Google Drive download is temporarily unavailable (${res.status}): ${errText}`);
      err.statusCode = 503;
      err.code = 'DRIVE_TEMPORARY_ERROR';
      err.isTemporary = true;
      throw err;
    }

    if (!res.ok) {
      const errText = await res.text();
      let isRevoked = false;
      if (errText.includes('invalid_grant') || errText.includes('revoked') || res.status === 401) {
        isRevoked = true;
      }
      if (isRevoked) {
        const err = new Error('Google authorization has been revoked or expired. Please reconnect your account.');
        err.statusCode = 401;
        err.code = 'GOOGLE_AUTH_REVOKED';
        throw err;
      }
      const err = new Error(`Google Drive download error (${res.status}): ${errText}`);
      err.statusCode = res.status;
      throw err;
    }

    const arrayBuffer = await readResponseWithTimeout(res, 'arrayBuffer', TIMEOUT_CATEGORIES.DOWNLOAD);
    return Buffer.from(arrayBuffer);
  }

  /**
   * Opens an authenticated streaming download (with optional HTTP Range) from Google Drive.
   * NEVER buffers the full file body into memory. Preserves `downloadFile()` for legacy callers.
   */
  async downloadFileStream(driveFileId, accessToken, { rangeHeader = null, signal = null } = {}) {
    if (!driveFileId || !accessToken) {
      throw new Error('driveFileId and accessToken are required for streaming file download.');
    }

    if (isDemoDriveActive()) {
      const demo = getDemoDriveAdapter().openDownloadStream(driveFileId, { rangeHeader });
      return {
        stream: Readable.from([demo.buffer]),
        statusCode: demo.statusCode,
        contentType: demo.contentType,
        contentLength: demo.contentLength,
        contentRange: demo.contentRange,
        acceptRanges: demo.acceptRanges
      };
    }

    if (this.customDriveApi) {
      if (typeof this.customDriveApi.downloadFileStream === 'function') {
        return await this.customDriveApi.downloadFileStream(driveFileId, accessToken, { rangeHeader, signal });
      }
      if (typeof this.customDriveApi.downloadFile === 'function') {
        const res = await this.customDriveApi.downloadFile(driveFileId, accessToken);
        const buf = Buffer.isBuffer(res) ? res : (res?.data && Buffer.isBuffer(res.data) ? res.data : Buffer.from(res || ''));
        if (rangeHeader) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
          const total = buf.length;
          if (!m) {
            const err = new Error('Requested Range header is invalid.');
            err.statusCode = 416;
            err.code = 'RANGE_NOT_SATISFIABLE';
            throw err;
          }
          const start = m[1] === '' ? Math.max(0, total - Number(m[2])) : Number(m[1]);
          const end = m[2] === '' || m[1] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
          if (start >= total || start > end) {
            const err = new Error('Requested range is not satisfiable.');
            err.statusCode = 416;
            err.code = 'RANGE_NOT_SATISFIABLE';
            err.contentRange = `bytes */${total}`;
            throw err;
          }
          const slice = buf.subarray(start, end + 1);
          return {
            stream: Readable.from([slice]),
            statusCode: 206,
            contentType: null,
            contentLength: slice.length,
            contentRange: `bytes ${start}-${end}/${total}`,
            acceptRanges: 'bytes'
          };
        }
        return {
          stream: Readable.from([buf]),
          statusCode: 200,
          contentType: null,
          contentLength: buf.length,
          contentRange: null,
          acceptRanges: 'bytes'
        };
      }
    }

    const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`;
    const headers = { Authorization: `Bearer ${accessToken}` };
    if (rangeHeader) {
      headers.Range = String(rangeHeader).trim();
    }

    const res = await driveFetch(
      url,
      { method: 'GET', headers, signal },
      { timeoutMs: TIMEOUT_CATEGORIES.DOWNLOAD, retries: 1, signal }
    );

    if (res.status === 416) {
      const err = new Error('Requested byte range is not satisfiable.');
      err.statusCode = 416;
      err.code = 'RANGE_NOT_SATISFIABLE';
      err.contentRange = res.headers?.get?.('content-range') || null;
      throw err;
    }
    if (res.status === 404) {
      const notFoundErr = new Error(`File '${driveFileId}' not found in Google Drive.`);
      notFoundErr.statusCode = 404;
      notFoundErr.code = 'FILE_NOT_FOUND';
      throw notFoundErr;
    }
    if (res.status === 429 || res.status >= 500) {
      const err = new Error('Google Drive download is temporarily unavailable.');
      err.statusCode = 503;
      err.code = 'DRIVE_TEMPORARY_ERROR';
      err.isTemporary = true;
      throw err;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const isRevoked = res.status === 401 || errText.includes('invalid_grant') || errText.includes('revoked');
      const err = new Error(
        isRevoked
          ? 'Google authorization has been revoked or expired. Please reconnect your account.'
          : `Google Drive download failed (${res.status}).`
      );
      err.statusCode = isRevoked ? 401 : res.status;
      err.code = isRevoked ? 'GOOGLE_AUTH_REVOKED' : 'DRIVE_DOWNLOAD_FAILED';
      throw err;
    }

    const rawLen = res.headers?.get?.('content-length');
    const parsedLen = rawLen !== null && rawLen !== undefined && /^\d+$/.test(rawLen) ? Number(rawLen) : null;
    const nodeStream = res.body && typeof res.body.getReader === 'function'
      ? Readable.fromWeb(res.body)
      : (res.body && typeof res.body.pipe === 'function' ? res.body : Readable.from([]));

    return {
      stream: nodeStream,
      statusCode: res.status === 206 ? 206 : 200,
      contentType: res.headers?.get?.('content-type') || null,
      contentLength: parsedLen,
      contentRange: res.headers?.get?.('content-range') || null,
      acceptRanges: 'bytes'
    };
  }

  /**
   * Evaluates if a student profile is academically eligible for an assignment.
   * Follows canonical department and section aliases.
   *
   * @param {object} studentData - User record from users collection
   * @param {object} assignment - Assignment record from assignments collection
   * @returns {boolean}
   */
  isStudentAuthorizedForAssignment(studentData, assignment) {
    if (!studentData || !assignment) return false;

    // 1. Institution matching (fail-closed: both must exist and match)
    if (!isSameInstitution(studentData.institution, assignment.institution)) {
      return false;
    }

    // 2. Department matching with canonical aliases
    if (studentData.department && assignment.department) {
      if (!isMatchingDepartment(studentData.department, assignment.department)) {
        return false;
      }
    }

    // 3. Academic year matching (canonical)
    if (studentData.year && assignment.year && !isMatchingYear(studentData.year, assignment.year)) {
      return false;
    }

    // 4. Section matching with aliases (e.g. 'Sec C' vs 'Section C')
    if (studentData.section && assignment.section) {
      if (!isMatchingSection(studentData.section, assignment.section)) {
        return false;
      }
    }

    return true;
  }

  /**
   * Retrieves assignments accessible to a verified user based on role and academic scope.
   * - Students receive only assignments matching their department, year, and section,
   *   annotated with their individual submission status.
   * - Faculty members receive assignments they authored.
   * - Directors/admins receive all assignments within their institution.
   *
   * @param {string} userId - Authenticated Firebase UID
   * @returns {Promise<Array<object>>}
   */
  async getAssignmentsForUser(userId) {
    if (!userId) {
      throw new Error('userId is required.');
    }

    const db = this.getDb();
    const userSnap = await db.collection('users').doc(userId).get();
    if (!userSnap.exists) {
      throw createAuthzError(403, 'USER_NOT_FOUND', 'Forbidden: User profile not found.');
    }

    const userData = userSnap.data() || {};
    assertAccountActive(userData);
    const trustedInstitution = assertValidInstitution(userData);
    const role = normalizeRole(userData.role);
    if (!['faculty', 'teacher', 'director', 'admin', 'student'].includes(role)) {
      throw createAuthzError(403, 'FORBIDDEN_ROLE', 'Forbidden: Account role is not authorized to access assignments.');
    }
    if (role !== 'student') {
      await assertStaffPreAuthorized({
        db,
        email: userData.email,
        requestedRole: (role === 'director' || role === 'admin') ? 'director' : 'faculty'
      });
    }

    // Scoped Firestore query per role (FD-013, adapted from b6eeace) — never full collection.get().
    const assignmentsColl = db.collection('assignments');
    if (typeof assignmentsColl.where !== 'function') {
      throw createAuthzError(503, 'QUERY_UNAVAILABLE', 'Database query interface unavailable. Assignments cannot be loaded safely.');
    }

    let assignmentsQuery = assignmentsColl.where('institution', '==', trustedInstitution);
    if (role === 'faculty' || role === 'teacher') {
      assignmentsQuery = assignmentsQuery.where('teacherUid', '==', userId);
    }

    let assignmentsSnap;
    try {
      assignmentsSnap = await assignmentsQuery.get();
    } catch (err) {
      console.error('[GoogleDriveService] Failed to query assignments:', err?.code || err?.name || 'QUERY_FAILED');
      throw createAuthzError(503, 'QUERY_FAILED', 'Failed to load assignments from database.');
    }

    const rawAssignments = [];
    if (assignmentsSnap && assignmentsSnap.forEach) {
      assignmentsSnap.forEach((doc) => {
        const data = doc.data();
        if (data) {
          rawAssignments.push({ id: doc.id, ...data });
        }
      });
    }

    // Faculty view: return assignments authored by this active teacher within their trusted institution
    if (role === 'faculty' || role === 'teacher') {
      return rawAssignments
        .filter((asg) => asg.teacherUid === userId && isSameInstitution(trustedInstitution, asg.institution))
        .map((asg) => ({
          id: asg.id,
          title: asg.title,
          description: asg.description || '',
          subject: asg.subject || '',
          department: asg.department,
          year: asg.year,
          section: asg.section,
          dueDate: asg.dueDate,
          teacherUid: asg.teacherUid,
          teacherName: asg.teacherName || userData.name || 'Faculty',
          teacherEmail: asg.teacherEmail || userData.email || '',
          hasFile: Boolean(asg.driveFileId),
          fileName: asg.driveFileName || asg.originalFileName || asg.fileName || 'assignment.pdf',
          fileSizeBytes: asg.fileSizeBytes || null,
          mimeType: asg.mimeType || 'application/pdf',
          storageProvider: asg.storageProvider || 'google',
          createdAt: asg.createdAt,
          updatedAt: asg.updatedAt
        }));
    }

    // Director / Admin view: return assignments strictly within the Director's institution
    if (role === 'director' || role === 'admin') {
      return rawAssignments
        .filter((asg) => isSameInstitution(trustedInstitution, asg.institution))
        .map((asg) => ({
          id: asg.id,
          title: asg.title,
          description: asg.description || '',
          subject: asg.subject || '',
          subjectCode: asg.subjectCode || '',
          department: asg.department,
          year: asg.year,
          section: asg.section,
          isYearWide: asg.isYearWide === true || asg.scope === 'year' || !asg.section,
          dueDate: asg.dueDate,
          maxMarks: parseMaxMarks(asg.maxMarks ?? asg.totalMarks ?? asg.total),
          teacherUid: asg.teacherUid,
          teacherName: asg.teacherName || 'Faculty',
          teacherEmail: asg.teacherEmail || '',
          hasFile: Boolean(asg.driveFileId),
          fileName: asg.driveFileName || asg.originalFileName || asg.fileName || 'assignment.pdf',
          fileSizeBytes: asg.fileSizeBytes || null,
          mimeType: asg.mimeType || 'application/pdf',
          storageProvider: asg.storageProvider || 'google',
          createdAt: asg.createdAt,
          updatedAt: asg.updatedAt
        }));
    }

    // Student view: filter assignments matching student's institution, department, year, and section
    const matching = rawAssignments.filter((asg) => this.isStudentAuthorizedForAssignment(userData, asg));

    // Fetch student's submissions reusing the already-validated caller profile (0 extra user reads)
    const studentSubmissions = await this.getStudentSubmissions(userId, { validatedUser: userData });
    const submissionMap = new Map();
    studentSubmissions.forEach((sub) => {
      submissionMap.set(sub.assignmentId, sub);
    });

    return matching.map((asg) => {
      const sub = submissionMap.get(asg.id);
      return {
        id: asg.id,
        title: asg.title,
        description: asg.description || '',
        subject: asg.subject || '',
        department: asg.department,
        year: asg.year,
        section: asg.section,
        dueDate: asg.dueDate,
        teacherUid: asg.teacherUid,
        teacherName: asg.teacherName || (asg.teacherEmail ? asg.teacherEmail.split('@')[0] : 'Faculty'),
        teacherEmail: asg.teacherEmail || '',
        hasFile: Boolean(asg.driveFileId),
        fileName: asg.driveFileName || asg.originalFileName || asg.fileName || 'assignment.pdf',
        fileSizeBytes: asg.fileSizeBytes || null,
        mimeType: asg.mimeType || 'application/pdf',
        storageProvider: asg.storageProvider || 'google',
        createdAt: asg.createdAt,
        updatedAt: asg.updatedAt,
        isSubmitted: Boolean(sub),
        submission: sub || null
      };
    });
  }

  /**
   * Retrieves an assignment's original teacher-uploaded PDF file from Google Drive.
   * Authorizes the requesting student against class scope, or verifies the owning teacher.
   * Retrieves the file using the teacher's stored OAuth credentials and streams binary.
   *
   * @param {string} assignmentId - Assignment ID
   * @param {string} requestingUserId - Authenticated Firebase UID
   * @param {string} [encryptionKey=null] - Optional encryption key override
   * @returns {Promise<{ fileBuffer: Buffer, fileName: string, mimeType: string, fileSizeBytes: number }>}
   */
  async getAssignmentFile(assignmentId, requestingUserId, encryptionKey = null, opts = {}) {
    if (!assignmentId || typeof assignmentId !== 'string' || !assignmentId.trim()) {
      const err = new Error('assignmentId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }

    if (!requestingUserId || typeof requestingUserId !== 'string' || !requestingUserId.trim()) {
      const err = new Error('Unauthorized: User identity could not be verified.');
      err.statusCode = 401;
      err.code = 'UNAUTHORIZED';
      throw err;
    }

    const db = this.getDb();
    const asgSnap = await db.collection('assignments').doc(assignmentId.trim()).get();
    if (!asgSnap.exists) {
      const err = new Error(`Assignment '${assignmentId}' not found in database.`);
      err.statusCode = 404;
      err.code = 'ASSIGNMENT_NOT_FOUND';
      throw err;
    }

    const assignment = asgSnap.data();
    if (!assignment.driveFileId) {
      const err = new Error('No PDF file is attached to this assignment.');
      err.statusCode = 404;
      err.code = 'FILE_NOT_FOUND';
      throw err;
    }

    const teacherUid = assignment.teacherUid;
    if (!teacherUid) {
      const err = new Error('Assignment record is corrupted or missing authorized teacher identification.');
      err.statusCode = 500;
      err.code = 'CORRUPTED_ASSIGNMENT';
      throw err;
    }

    // Authoritative caller profile, active status, role, and institution verification
    // runs BEFORE any ownership check or Google Drive access.
    const userSnap = await db.collection('users').doc(requestingUserId).get();
    if (!userSnap.exists) {
      throw createAuthzError(403, 'USER_NOT_FOUND', 'Forbidden: User profile not found.');
    }

    const userData = userSnap.data() || {};
    assertAccountActive(userData);
    const trustedInstitution = assertValidInstitution(userData);
    const role = normalizeRole(userData.role);

    const isOwnerTeacher = (requestingUserId === teacherUid);
    if (isOwnerTeacher) {
      if (role !== 'faculty' && role !== 'teacher' && role !== 'director' && role !== 'admin') {
        throw createAuthzError(403, 'FORBIDDEN_ROLE', 'Forbidden: Account role is not authorized to access this assignment file.');
      }
      await assertStaffPreAuthorized({
        db,
        email: userData.email,
        requestedRole: (role === 'director' || role === 'admin') ? 'director' : 'faculty'
      });
      assertSameInstitution(trustedInstitution, assignment.institution, 'Forbidden: Institution mismatch.');
    } else if (role === 'director' || role === 'admin') {
      await assertStaffPreAuthorized({
        db,
        email: userData.email,
        requestedRole: 'director'
      });
      assertSameInstitution(trustedInstitution, assignment.institution, 'Forbidden: Institution mismatch.');
    } else if (role === 'student') {
      const isScopeAuthorized = this.isStudentAuthorizedForAssignment(userData, assignment);
      if (!isScopeAuthorized) {
        throw createAuthzError(403, 'FORBIDDEN_SCOPE', 'Forbidden: You are not authorized to access this assignment (academic class/section mismatch).');
      }
    } else {
      throw createAuthzError(403, 'FORBIDDEN', 'Forbidden: You do not have permission to access this assignment file.');
    }

    // Retrieve valid access token for the teacher owning the Google Drive file
    const validAccessToken = await this.getValidAccessToken(teacherUid, encryptionKey);

    let safeFileName = assignment.driveFileName || assignment.originalFileName || assignment.fileName || 'assignment.pdf';
    if (!safeFileName.toLowerCase().endsWith('.pdf')) {
      safeFileName += '.pdf';
    }

    if (opts && opts.stream && typeof this.downloadFileStream === 'function') {
      const streamResult = await this.downloadFileStream(assignment.driveFileId, validAccessToken, {
        rangeHeader: opts.rangeHeader || null,
        signal: opts.signal || null
      });
      return {
        streamResult,
        fileName: safeFileName,
        mimeType: assignment.mimeType || streamResult.contentType || 'application/pdf',
        fileSizeBytes: assignment.fileSizeBytes || streamResult.contentLength || null
      };
    }

    // Download file buffer from Google Drive API
    const fileBuffer = await this.downloadFile(assignment.driveFileId, validAccessToken);

    return {
      fileBuffer,
      fileName: safeFileName,
      mimeType: assignment.mimeType || 'application/pdf',
      fileSizeBytes: assignment.fileSizeBytes || fileBuffer.length
    };
  }

  /**
   * Evaluates if a faculty member is authorized for an assignment or class section.
   * Checks assignment ownership, teacher allocations, or administrative scope.
   *
   * @param {object} teacherUserData - User record from users collection
   * @param {object} assignment - Assignment record from assignments collection
   * @param {Array<object>} [allocations=[]] - Teacher allocations
   * @returns {boolean}
   */
  isTeacherAuthorizedForAssignment(teacherUserData, assignment, allocations = []) {
    if (!teacherUserData || !assignment) return false;
    // Fail-closed: account must be explicitly active and belong to a valid matching institution
    // BEFORE ownership, director, or allocation authorization is considered.
    if (!isAccountActive(teacherUserData)) {
      return false;
    }
    const role = normalizeRole(teacherUserData.role);
    if (role !== 'faculty' && role !== 'teacher' && role !== 'director' && role !== 'admin') {
      return false;
    }
    if (!isSameInstitution(teacherUserData.institution, assignment.institution)) {
      return false;
    }
    const teacherUid = teacherUserData.uid || teacherUserData.id;
    if ((role === 'faculty' || role === 'teacher') && assignment.teacherUid && teacherUid && assignment.teacherUid === teacherUid) {
      return true;
    }
    if (role === 'director' || role === 'admin') {
      return true;
    }
    if (role === 'faculty' || role === 'teacher') {
      const userAllocations = Array.isArray(allocations) && allocations.length > 0
        ? allocations
        : (Array.isArray(teacherUserData.allocations) ? teacherUserData.allocations : []);

      // Strict fail-closed: zero active allocations MUST return false (no department-wide fallback!)
      if (userAllocations.length === 0) {
        return false;
      }

      const allocMatch = userAllocations.some(alloc => isAllocationAuthorizedForScope(alloc, {
        teacherUid,
        institution: teacherUserData.institution,
        department: assignment.department || '',
        year: assignment.year || '',
        section: assignment.section || '',
        fallbackDepartment: teacherUserData.department || '',
        requireSection: Boolean(assignment.section)
      }));
      return allocMatch;
    }
    return false;
  }

  /**
   * Retrieves submissions for a specific assignment for authorized faculty.
   * Enforces that students cannot access other students' submissions,
   * and faculty cannot access submissions for unassigned/unrelated sections.
   *
   * @param {string} assignmentId
   * @param {string} requestingUserId
   * @returns {Promise<{ success: boolean, assignment: object, submissions: Array<object>, totalSubmissions: number }>}
   */
  /**
   * Computes eligible active student roster for a given institutional academic scope.
   * Strictly excludes inactive/suspended/pending users, non-students, and other institutions.
   */
  async _fetchEligibleActiveStudents(db, { institution, department, year, section }) {
    const trustedInst = normalizeInstitution(institution);
    if (!trustedInst) return [];
    const usersRef = db.collection('users');
    if (typeof usersRef.where !== 'function') return [];

    let snap;
    try {
      snap = await usersRef
        .where('institution', '==', trustedInst)
        .where('role', '==', 'student')
        .get();
    } catch {
      try {
        snap = await usersRef.where('institution', '==', trustedInst).get();
      } catch {
        return [];
      }
    }

    const students = [];
    const seen = new Set();
    if (snap && snap.forEach) {
      snap.forEach((doc) => {
        const d = doc.data() || {};
        const uid = doc.id || d.uid;
        if (!uid || seen.has(uid)) return;
        if (!isSameInstitution(trustedInst, d.institution)) return;
        if (normalizeRole(d.role) !== 'student') return;
        const stStatus = String(d.status || d.approvalStatus || '').toLowerCase();
        if (['inactive', 'suspended', 'disabled', 'rejected', 'pending'].includes(stStatus)) return;
        if (d.active === false || d.disabled === true) return;
        if (department && !isMatchingDepartment(d.department, department)) return;
        if (year && !isMatchingYear(d.year, year)) return;
        if (section && !isMatchingSection(d.section, section)) return;
        seen.add(uid);
        students.push({
          studentUid: uid,
          studentName: d.name || (d.email ? d.email.split('@')[0] : 'Student'),
          studentRoll: resolveCanonicalRollNumber(d),
          studentEmail: d.email || '',
          department: d.department || department || '',
          year: d.year || year || '',
          section: d.section || section || ''
        });
      });
    }
    students.sort((a, b) => String(a.studentName || '').localeCompare(String(b.studentName || '')));
    return students;
  }

  /**
   * Zero-N+1 Director Oversight Summary for a department/year/section.
   * Resolves real faculty allocations (`teacher_subject_assignments` + fallback
   * `teacher_allocations`), preserves historical faculty records by immutable
   * `teacherUid`, enriches missing `teacherName` / `subjectCode` / `maxMarks`
   * in bounded batches (zero Drive calls, zero private submission file refs).
   */
  async getDirectorOversightSummary({ requestingUserId, department = '', year = '', section = '', teacherUid = '' }) {
    if (!requestingUserId || typeof requestingUserId !== 'string' || !requestingUserId.trim()) {
      throw createAuthzError(401, 'UNAUTHORIZED', 'Unauthorized: User identity could not be verified.');
    }
    const db = this.getDb();
    const userSnap = await db.collection('users').doc(requestingUserId).get();
    if (!userSnap.exists) {
      throw createAuthzError(403, 'USER_NOT_FOUND', 'Forbidden: User profile not found.');
    }
    const userData = userSnap.data() || {};
    userData.uid = userSnap.id;
    assertAccountActive(userData);
    const trustedInst = assertValidInstitution(userData);
    const role = normalizeRole(userData.role);
    if (role !== 'director' && role !== 'admin') {
      throw createAuthzError(403, 'FORBIDDEN_ROLE', 'Forbidden: Only authorized Directors may access assignment oversight.');
    }
    await assertStaffPreAuthorized({ db, email: userData.email, requestedRole: 'director' });

    const cleanTeacherUidFilter = typeof teacherUid === 'string' ? teacherUid.trim() : '';

    // 1. Scoped parallel reads: assignments, subject allocations, class allocations, subjects, eligible students
    const safeQuery = async (fn) => {
      try { return await fn(); } catch { return null; }
    };

    const [asgSnap, tsaSnap, taSnap, subjsSnap, eligibleStudents] = await Promise.all([
      db.collection('assignments').where('institution', '==', trustedInst).get(),
      safeQuery(() => db.collection('teacher_subject_assignments').where('institution', '==', trustedInst).get()),
      safeQuery(() => db.collection('teacher_allocations').where('institution', '==', trustedInst).get()),
      safeQuery(() => db.collection('subjects').where('institution', '==', trustedInst).get()),
      this._fetchEligibleActiveStudents(db, {
        institution: trustedInst,
        department,
        year,
        section
      })
    ]);

    // Build subject catalog lookup maps (scoped to trusted institution)
    const subjectById = new Map();
    const subjectByLowerName = new Map();
    if (subjsSnap && subjsSnap.forEach) {
      subjsSnap.forEach((doc) => {
        const s = doc.data() || {};
        if (s.institution && !isSameInstitution(trustedInst, s.institution)) return;
        const entry = {
          id: doc.id,
          code: String(s.code || '').trim(),
          name: String(s.name || '').trim()
        };
        subjectById.set(doc.id, entry);
        if (entry.name && (!department || !s.department || isMatchingDepartment(s.department, department))) {
          subjectByLowerName.set(entry.name.toLowerCase(), entry);
        }
      });
    }

    // Collect active faculty allocations strictly keyed by immutable teacherUid
    const facultyMap = new Map();
    const ensureFacultyEntry = (uid, seed = {}) => {
      if (!uid) return null;
      if (!facultyMap.has(uid)) {
        facultyMap.set(uid, {
          teacherUid: uid,
          teacherName: seed.teacherName || '',
          teacherEmail: seed.teacherEmail || '',
          designation: seed.designation || '',
          department: seed.department || department || '',
          isActiveAllocation: Boolean(seed.isActiveAllocation),
          isHistorical: false,
          subjectMap: new Map(),
          activeCount: 0,
          closedCount: 0,
          totalCount: 0
        });
      }
      const entry = facultyMap.get(uid);
      if (seed.isActiveAllocation) entry.isActiveAllocation = true;
      if (!entry.teacherName && seed.teacherName) entry.teacherName = seed.teacherName;
      if (!entry.teacherEmail && seed.teacherEmail) entry.teacherEmail = seed.teacherEmail;
      if (!entry.designation && seed.designation) entry.designation = seed.designation;
      return entry;
    };

    if (tsaSnap && tsaSnap.forEach) {
      tsaSnap.forEach((doc) => {
        const a = doc.data() || {};
        if (!isSameInstitution(trustedInst, a.institution)) return;
        const st = String(a.status || 'active').toLowerCase();
        if (st !== 'active') return;
        if (department && !isMatchingDepartment(a.department, department)) return;
        if (year && !isMatchingYear(a.year, year)) return;
        const isYearWideAlloc = String(a.scope || '').toLowerCase() === 'year' || !a.section;
        if (section && !isYearWideAlloc && !isMatchingSection(a.section, section)) return;
        const uid = String(a.teacherUid || '').trim();
        if (!uid) return;
        const entry = ensureFacultyEntry(uid, {
          teacherName: a.teacherName || '',
          teacherEmail: a.teacherEmail || '',
          department: a.department || department || '',
          isActiveAllocation: true
        });
        const subjMeta = a.subjectId ? subjectById.get(a.subjectId) : null;
        const subjCode = String(a.subjectCode || subjMeta?.code || '').trim();
        const subjName = String(a.subjectName || subjMeta?.name || '').trim();
        const subjKey = a.subjectId || (subjCode ? `code:${subjCode.toLowerCase()}` : `name:${subjName.toLowerCase()}`);
        if (subjKey && (subjCode || subjName) && !entry.subjectMap.has(subjKey)) {
          entry.subjectMap.set(subjKey, {
            subjectId: a.subjectId || subjMeta?.id || '',
            subjectCode: subjCode,
            subjectName: subjName,
            scope: isYearWideAlloc ? 'year' : 'section'
          });
        }
      });
    }

    // Fallback: include faculty authorized in teacher_allocations even if no subject rows yet
    if (taSnap && taSnap.forEach) {
      taSnap.forEach((doc) => {
        const a = doc.data() || {};
        if (!isSameInstitution(trustedInst, a.institution)) return;
        if (a.authorized === false) return;
        if (department && !isMatchingDepartment(a.department, department)) return;
        if (year && !isMatchingYear(a.year, year)) return;
        const isYearWideAlloc = !a.section || String(a.scope || '').toLowerCase() === 'year';
        if (section && !isYearWideAlloc && !isMatchingSection(a.section, section)) return;
        const uid = String(a.teacherUid || '').trim();
        if (!uid) return;
        ensureFacultyEntry(uid, {
          teacherName: a.teacherName || '',
          teacherEmail: a.teacherEmail || '',
          department: a.department || department || '',
          isActiveAllocation: true
        });
      });
    }

    // Collect scoped assignments (all section assignments needed to compute accurate faculty card counts)
    const rawAssignments = [];
    if (asgSnap && asgSnap.forEach) {
      asgSnap.forEach((doc) => {
        const a = doc.data() || {};
        if (!isSameInstitution(trustedInst, a.institution)) return;
        if (department && !isMatchingDepartment(a.department, department)) return;
        if (year && !isMatchingYear(a.year, year)) return;
        const isYearWide = a.isYearWide === true || a.scope === 'year' || !a.section;
        if (section && !isYearWide && !isMatchingSection(a.section, section)) return;
        rawAssignments.push({ id: doc.id, ...a, _isYearWide: isYearWide });
        const uid = String(a.teacherUid || '').trim();
        if (uid) {
          ensureFacultyEntry(uid, {
            teacherName: a.teacherName || '',
            teacherEmail: a.teacherEmail || '',
            department: a.department || department || '',
            isActiveAllocation: false
          });
        }
      });
    }

    // Mark faculty who have assignments in this section but are no longer actively allocated
    for (const entry of facultyMap.values()) {
      if (!entry.isActiveAllocation) {
        entry.isHistorical = true;
      }
    }

    // Batched faculty profile lookup ONLY for unique teacherUids in this section (never unbounded users scan!)
    const facultyUids = Array.from(facultyMap.keys());
    const PROFILE_BATCH = 100;
    for (let i = 0; i < facultyUids.length; i += PROFILE_BATCH) {
      const refs = facultyUids.slice(i, i + PROFILE_BATCH).map((uid) => db.collection('users').doc(uid));
      try {
        const snaps = typeof db.getAll === 'function'
          ? await db.getAll(...refs)
          : await Promise.all(refs.map((r) => r.get()));
        for (const snap of snaps) {
          if (!snap || !snap.exists) continue;
          const fd = snap.data() || {};
          if (!isSameInstitution(trustedInst, fd.institution)) continue;
          const entry = facultyMap.get(snap.id);
          if (!entry) continue;
          if (fd.name) entry.teacherName = fd.name;
          else if (!entry.teacherName && fd.displayName) entry.teacherName = fd.displayName;
          if (fd.email) entry.teacherEmail = fd.email;
          if (fd.designation) entry.designation = fd.designation;
          if (fd.department && !entry.department) entry.department = fd.department;
        }
      } catch (err) {
        console.warn('[GoogleDriveService] Batched faculty profile lookup warning:', err?.code || err?.name || 'LOOKUP_FAILED');
      }
    }

    const eligibleUidSet = new Set(eligibleStudents.map((s) => s.studentUid));
    const totalEligible = eligibleStudents.length;

    // Chunked submissions lookup (chunks of 30 — zero N+1, zero Drive calls!)
    const submittedByAssignment = new Map();
    const asgIds = rawAssignments.map((a) => a.id);
    const IN_LIMIT = 30;
    for (let i = 0; i < asgIds.length; i += IN_LIMIT) {
      const slice = asgIds.slice(i, i + IN_LIMIT);
      const subSnap = await db.collection('submissions').where('assignmentId', 'in', slice).get();
      if (subSnap && subSnap.forEach) {
        subSnap.forEach((doc) => {
          const s = doc.data() || {};
          if (!s.assignmentId || !s.studentUid) return;
          if (!eligibleUidSet.has(s.studentUid)) return;
          if (s.institution && !isSameInstitution(trustedInst, s.institution)) return;
          if (!submittedByAssignment.has(s.assignmentId)) {
            submittedByAssignment.set(s.assignmentId, new Set());
          }
          submittedByAssignment.get(s.assignmentId).add(s.studentUid);
        });
      }
    }

    const nowMs = Date.now();
    const allAssignments = rawAssignments.map((asg) => {
      const subSet = submittedByAssignment.get(asg.id);
      const submittedCount = subSet ? subSet.size : 0;
      const pendingCount = Math.max(0, totalEligible - submittedCount);
      const completionPercent = totalEligible > 0
        ? Math.min(100, Math.round((submittedCount / totalEligible) * 100))
        : 0;
      const dueMs = asg.dueDate ? new Date(asg.dueDate).getTime() : NaN;
      const isClosed = String(asg.status || '').toLowerCase() === 'closed' || (Number.isFinite(dueMs) && dueMs < nowMs);
      const tUid = String(asg.teacherUid || '').trim();
      const facEntry = tUid ? facultyMap.get(tUid) : null;
      const resolvedTeacherName = facEntry?.teacherName
        || asg.teacherName
        || (asg.teacherEmail ? asg.teacherEmail.split('@')[0] : 'Faculty');
      const resolvedTeacherEmail = facEntry?.teacherEmail || asg.teacherEmail || '';

      // Resolve missing subjectCode safely from same-institution subjects catalog
      const subjById = asg.subjectId ? subjectById.get(asg.subjectId) : null;
      const subjByName = asg.subject ? subjectByLowerName.get(String(asg.subject).trim().toLowerCase()) : null;
      const resolvedSubjectCode = String(asg.subjectCode || subjById?.code || subjByName?.code || '').trim();
      const resolvedSubjectName = String(asg.subject || subjById?.name || '').trim();

      if (facEntry) {
        facEntry.totalCount += 1;
        if (isClosed) facEntry.closedCount += 1;
        else facEntry.activeCount += 1;
        // Preserve historical subject metadata on historical faculty cards
        if (facEntry.isHistorical && (resolvedSubjectCode || resolvedSubjectName)) {
          const sk = asg.subjectId || (resolvedSubjectCode ? `code:${resolvedSubjectCode.toLowerCase()}` : `name:${resolvedSubjectName.toLowerCase()}`);
          if (!facEntry.subjectMap.has(sk)) {
            facEntry.subjectMap.set(sk, {
              subjectId: asg.subjectId || subjById?.id || subjByName?.id || '',
              subjectCode: resolvedSubjectCode,
              subjectName: resolvedSubjectName,
              scope: asg._isYearWide ? 'year' : 'section'
            });
          }
        }
      }

      return {
        id: asg.id,
        title: asg.title || 'Untitled Assignment',
        description: asg.description || '',
        subject: resolvedSubjectName,
        subjectCode: resolvedSubjectCode,
        subjectId: asg.subjectId || subjById?.id || subjByName?.id || '',
        department: asg.department || department || '',
        year: asg.year || year || '',
        section: asg._isYearWide ? 'All Sections' : (asg.section || section || ''),
        isYearWide: Boolean(asg._isYearWide),
        dueDate: asg.dueDate || null,
        maxMarks: parseMaxMarks(asg.maxMarks ?? asg.totalMarks ?? asg.total),
        teacherUid: tUid,
        teacherName: resolvedTeacherName,
        teacherEmail: resolvedTeacherEmail,
        isHistoricalTeacher: Boolean(facEntry?.isHistorical),
        hasFile: Boolean(asg.driveFileId),
        fileName: asg.driveFileName || asg.originalFileName || asg.fileName || 'assignment.pdf',
        fileSizeBytes: asg.fileSizeBytes || null,
        status: asg.status || (isClosed ? 'Closed' : 'Active'),
        isClosed,
        createdAt: asg.createdAt || null,
        totalEligibleStudents: totalEligible,
        submittedCount,
        pendingCount,
        completionPercent
      };
    });

    allAssignments.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    const faculty = Array.from(facultyMap.values()).map((entry) => ({
      teacherUid: entry.teacherUid,
      teacherName: entry.teacherName || (entry.teacherEmail ? entry.teacherEmail.split('@')[0] : 'Faculty'),
      teacherEmail: entry.teacherEmail || '',
      designation: entry.designation || '',
      department: entry.department || department || '',
      isHistorical: Boolean(entry.isHistorical),
      subjects: Array.from(entry.subjectMap.values()).sort((a, b) =>
        String(a.subjectCode || a.subjectName).localeCompare(String(b.subjectCode || b.subjectName))
      ),
      activeCount: entry.activeCount,
      closedCount: entry.closedCount,
      totalCount: entry.totalCount
    })).sort((a, b) => {
      const cmp = stripHonorific(a.teacherName).localeCompare(stripHonorific(b.teacherName));
      return cmp !== 0 ? cmp : a.teacherUid.localeCompare(b.teacherUid);
    });

    const filteredAssignments = cleanTeacherUidFilter
      ? allAssignments.filter((a) => a.teacherUid === cleanTeacherUidFilter)
      : allAssignments;

    return {
      success: true,
      oversightOnly: true,
      scope: { institution: trustedInst, department, year, section, teacherUid: cleanTeacherUidFilter || null },
      totalEligibleStudents: totalEligible,
      faculty,
      assignments: filteredAssignments
    };
  }

  async getAssignmentSubmissions(assignmentId, requestingUserId, options = {}) {
    if (!assignmentId || typeof assignmentId !== 'string' || !assignmentId.trim()) {
      const err = new Error('assignmentId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }
    if (!requestingUserId || typeof requestingUserId !== 'string' || !requestingUserId.trim()) {
      const err = new Error('Unauthorized: User identity could not be verified.');
      err.statusCode = 401;
      err.code = 'UNAUTHORIZED';
      throw err;
    }

    const db = this.getDb();
    const asgSnap = await db.collection('assignments').doc(assignmentId.trim()).get();
    if (!asgSnap.exists) {
      const err = new Error(`Assignment '${assignmentId}' not found in database.`);
      err.statusCode = 404;
      err.code = 'ASSIGNMENT_NOT_FOUND';
      throw err;
    }

    const assignment = asgSnap.data();
    assignment.id = asgSnap.id;

    const userSnap = await db.collection('users').doc(requestingUserId).get();
    if (!userSnap.exists) {
      const err = new Error('Forbidden: User profile not found.');
      err.statusCode = 403;
      err.code = 'USER_NOT_FOUND';
      throw err;
    }

    const userData = userSnap.data() || {};
    userData.uid = userSnap.id;
    assertAccountActive(userData);
    assertValidInstitution(userData);
    const role = normalizeRole(userData.role);

    // Students are strictly blocked from retrieving assignment submissions
    if (role === 'student') {
      throw createAuthzError(403, 'FORBIDDEN_ROLE', 'Forbidden: Students are not authorized to view assignment submissions.');
    }
    if (role !== 'faculty' && role !== 'teacher' && role !== 'director' && role !== 'admin') {
      throw createAuthzError(403, 'FORBIDDEN_ROLE', 'Forbidden: Insufficient role to view assignment submissions.');
    }
    await assertStaffPreAuthorized({
      db,
      email: userData.email,
      requestedRole: (role === 'director' || role === 'admin') ? 'director' : 'faculty'
    });
    const isDirectorCaller = (role === 'director' || role === 'admin');
    if (isDirectorCaller) {
      assertSameInstitution(userData.institution, assignment.institution, 'Forbidden: Institution mismatch.');
    }

    // Faculty authorization: check ownership or allocation
    let allocations = [];
    if ((role === 'faculty' || role === 'teacher') && assignment.teacherUid !== requestingUserId) {
      const allocRef = db.collection('teacher_allocations');
      if (typeof allocRef.where !== 'function') {
        throw createAuthzError(503, 'QUERY_UNAVAILABLE', 'Database query interface unavailable for allocation check.');
      }
      try {
        const allocSnap = await allocRef.where('teacherUid', '==', requestingUserId).get();
        if (allocSnap && allocSnap.forEach) {
          allocSnap.forEach(d => allocations.push(d.data()));
        }
      } catch {
        throw createAuthzError(503, 'QUERY_FAILED', 'Failed to verify teacher allocation. Please try again.');
      }
    }

    const isAuthorized = this.isTeacherAuthorizedForAssignment(userData, assignment, allocations);
    if (!isAuthorized) {
      const err = new Error('Forbidden: You are not authorized to view submissions for this assignment.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_SCOPE';
      throw err;
    }

    // Query submissions collection strictly scoped to this assignmentId (no full-collection fallback)
    const subRef = db.collection('submissions');
    if (typeof subRef.where !== 'function') {
      const err = new Error('Database query interface unavailable. Submissions cannot be loaded safely.');
      err.statusCode = 503;
      err.code = 'QUERY_UNAVAILABLE';
      throw err;
    }

    let subSnap;
    try {
      subSnap = await subRef.where('assignmentId', '==', assignmentId.trim()).get();
    } catch (err) {
      console.error('[GoogleDriveService] Scoped assignment submissions query failed:', err?.code || err?.name || 'QUERY_FAILED');
      const wrapped = new Error('Failed to load assignment submissions. Please try again.');
      wrapped.statusCode = 503;
      wrapped.code = 'QUERY_FAILED';
      throw wrapped;
    }

    const trustedInstitution = normalizeInstitution(assignment.institution) || normalizeInstitution(userData.institution);
    const submissions = [];
    if (subSnap && subSnap.forEach) {
      const rawList = [];
      subSnap.forEach(doc => {
        const data = doc.data();
        if (data && data.assignmentId === assignmentId.trim()) {
          rawList.push({ id: doc.id, ...data });
        }
      });

      // Deduplicate studentUid references requiring profile enrichment and fetch in bounded getAll() batches
      const uidsNeedingLookup = [];
      const seenLookupUids = new Set();
      for (const item of rawList) {
        const needsLookup = (!item.studentName || item.studentName === 'Student' || !item.studentRoll) && item.studentUid;
        if (needsLookup && !seenLookupUids.has(item.studentUid)) {
          seenLookupUids.add(item.studentUid);
          uidsNeedingLookup.push(item.studentUid);
        }
      }

      const profileMap = new Map();
      const BATCH_SIZE = 100;
      for (let i = 0; i < uidsNeedingLookup.length; i += BATCH_SIZE) {
        const chunkRefs = uidsNeedingLookup
          .slice(i, i + BATCH_SIZE)
          .map((uid) => db.collection('users').doc(uid));
        try {
          const snaps = typeof db.getAll === 'function'
            ? await db.getAll(...chunkRefs)
            : await Promise.all(chunkRefs.map((ref) => ref.get()));
          for (const stSnap of snaps) {
            if (!stSnap || !stSnap.exists) continue;
            const stData = stSnap.data() || {};
            // Enforce institution isolation on enriched student profile data
            if (trustedInstitution && !isSameInstitution(stData.institution, trustedInstitution)) continue;
            profileMap.set(stSnap.id, stData);
          }
        } catch (batchErr) {
          console.warn('[GoogleDriveService] Batched student profile lookup failed:', batchErr?.code || batchErr?.name || 'LOOKUP_FAILED');
        }
      }

      for (const item of rawList) {
        let studentName = item.studentName;
        const stData = item.studentUid ? profileMap.get(item.studentUid) : null;
        let studentRoll = resolveCanonicalRollNumber(item, stData);
        let studentEmail = item.studentEmail;

        if (stData) {
          if (!studentName || studentName === 'Student') {
            studentName = stData.name || (stData.email ? stData.email.split('@')[0] : 'Student');
          }
          if (!studentEmail) {
            studentEmail = stData.email || '';
          }
        }

        if (isDirectorCaller) {
          // Option B (owner-approved): explicit oversight allowlist ONLY.
          // Strips driveFileId, fileName, originalFileName, fileSizeBytes, mimeType,
          // historicalDriveFileIds, previousVersions, URLs, folder refs, uploadSessionId,
          // teacherUid, answer content, and any other private submission file metadata.
          const oversightRecord = {
            id: item.id,
            assignmentId: item.assignmentId,
            assignmentTitle: item.assignmentTitle || assignment.title || '',
            studentUid: item.studentUid,
            studentName: studentName || 'Student',
            studentRoll: studentRoll || '',
            studentEmail: studentEmail || '',
            department: item.department || assignment.department || '',
            year: item.year || assignment.year || '',
            section: item.section || assignment.section || '',
            status: item.status || 'Submitted',
            submittedAt: item.submittedAt || null,
            updatedAt: item.updatedAt || null,
            oversightOnly: true
          };
          if (item.isLate !== undefined) oversightRecord.isLate = Boolean(item.isLate);
          if (item.grade !== undefined) oversightRecord.grade = item.grade;
          if (item.maxMarks !== undefined) oversightRecord.maxMarks = item.maxMarks;
          if (item.gradedAt !== undefined) oversightRecord.gradedAt = item.gradedAt;
          submissions.push(oversightRecord);
        } else {
          submissions.push({
            id: item.id,
            assignmentId: item.assignmentId,
            assignmentTitle: item.assignmentTitle || assignment.title || '',
            studentUid: item.studentUid,
            studentName: studentName || 'Student',
            studentRoll: studentRoll || '',
            studentEmail: studentEmail || '',
            department: item.department || assignment.department || '',
            year: item.year || assignment.year || '',
            section: item.section || assignment.section || '',
            fileName: item.fileName || item.originalFileName || 'submission.pdf',
            originalFileName: item.originalFileName || item.fileName || 'submission.pdf',
            fileSizeBytes: item.fileSizeBytes || null,
            mimeType: item.mimeType || 'application/pdf',
            driveFileId: item.driveFileId,
            status: 'Submitted',
            submittedAt: item.submittedAt || null,
            updatedAt: item.updatedAt || null
          });
        }
      }
    }

    // Sort submissions: newest first (deduplicate by studentUid for Director oversight counts)
    submissions.sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));

    let directorMetrics = {};
    let finalSubmissions = submissions;
    if (isDirectorCaller) {
      const scopeSection = options?.section || (assignment.isYearWide === true || assignment.scope === 'year' ? '' : (assignment.section || ''));
      const eligibleStudents = await this._fetchEligibleActiveStudents(db, {
        institution: trustedInstitution,
        department: assignment.department,
        year: assignment.year,
        section: scopeSection
      });
      const eligibleUidSet = new Set(eligibleStudents.map((s) => s.studentUid));

      // Keep only the latest valid submission per eligible student (never double-count duplicates or historical versions)
      const dedupByStudent = new Map();
      for (const s of submissions) {
        if (s.studentUid && (eligibleUidSet.size === 0 || eligibleUidSet.has(s.studentUid))) {
          if (!dedupByStudent.has(s.studentUid)) {
            dedupByStudent.set(s.studentUid, s);
          }
        }
      }
      finalSubmissions = eligibleUidSet.size > 0
        ? Array.from(dedupByStudent.values())
        : Array.from(dedupByStudent.values());

      const submittedUidSet = new Set(finalSubmissions.map((s) => s.studentUid));
      const pendingStudents = eligibleStudents
        .filter((st) => !submittedUidSet.has(st.studentUid))
        .map((st) => ({
          ...st,
          status: 'Pending'
        }));

      const totalEligibleStudents = eligibleStudents.length;
      const submittedCount = finalSubmissions.length;
      const pendingCount = pendingStudents.length;
      const completionPercent = totalEligibleStudents > 0
        ? Math.min(100, Math.round((submittedCount / totalEligibleStudents) * 100))
        : 0;

      directorMetrics = {
        totalEligibleStudents,
        submittedCount,
        pendingCount,
        completionPercent,
        pendingStudents
      };
    }

    let resolvedDirTeacherName = assignment.teacherName || '';
    let resolvedDirTeacherEmail = assignment.teacherEmail || '';
    let resolvedDirSubjectCode = assignment.subjectCode || '';
    if (isDirectorCaller) {
      if (!resolvedDirTeacherName && assignment.teacherUid) {
        try {
          const tSnap = await db.collection('users').doc(assignment.teacherUid).get();
          if (tSnap && tSnap.exists) {
            const td = tSnap.data() || {};
            if (!trustedInstitution || isSameInstitution(trustedInstitution, td.institution)) {
              resolvedDirTeacherName = td.name || td.displayName || '';
              if (!resolvedDirTeacherEmail && td.email) resolvedDirTeacherEmail = td.email;
            }
          }
        } catch {
          // keep fallback below
        }
      }
      if (!resolvedDirSubjectCode && (assignment.subjectId || assignment.subject)) {
        try {
          if (assignment.subjectId) {
            const sSnap = await db.collection('subjects').doc(assignment.subjectId).get();
            if (sSnap && sSnap.exists) {
              const sd = sSnap.data() || {};
              if (!trustedInstitution || !sd.institution || isSameInstitution(trustedInstitution, sd.institution)) {
                resolvedDirSubjectCode = String(sd.code || '').trim();
              }
            }
          } else if (trustedInstitution && assignment.subject) {
            const sSnap = await db.collection('subjects').where('institution', '==', trustedInstitution).get();
            if (sSnap && sSnap.forEach) {
              const target = String(assignment.subject).trim().toLowerCase();
              sSnap.forEach((doc) => {
                if (resolvedDirSubjectCode) return;
                const sd = doc.data() || {};
                if (String(sd.name || '').trim().toLowerCase() === target && sd.code) {
                  resolvedDirSubjectCode = String(sd.code).trim();
                }
              });
            }
          }
        } catch {
          // non-fatal
        }
      }
    }

    return {
      success: true,
      oversightOnly: isDirectorCaller,
      assignment: {
        id: assignment.id,
        title: assignment.title,
        description: assignment.description || '',
        subject: assignment.subject || '',
        subjectCode: resolvedDirSubjectCode || assignment.subjectCode || '',
        department: assignment.department,
        year: assignment.year,
        section: assignment.section,
        isYearWide: assignment.isYearWide === true || assignment.scope === 'year' || !assignment.section,
        dueDate: assignment.dueDate,
        maxMarks: parseMaxMarks(assignment.maxMarks ?? assignment.totalMarks ?? assignment.total),
        createdAt: assignment.createdAt || null,
        ...(isDirectorCaller ? { teacherName: resolvedDirTeacherName || (resolvedDirTeacherEmail ? resolvedDirTeacherEmail.split('@')[0] : 'Faculty'), teacherEmail: resolvedDirTeacherEmail || '' } : { teacherUid: assignment.teacherUid }),
        hasFile: Boolean(assignment.driveFileId),
        fileName: assignment.driveFileName || assignment.originalFileName || assignment.fileName || 'assignment.pdf',
        fileSizeBytes: assignment.fileSizeBytes || null
      },
      submissions: finalSubmissions,
      totalSubmissions: finalSubmissions.length,
      ...directorMetrics
    };
  }

  /**
   * Retrieves an individual student submission PDF from Google Drive.
   * Verifies that the requester is either the student who submitted or an authorized faculty/admin.
   *
   * @param {string} submissionId - Submission ID
   * @param {string} requestingUserId - Authenticated Firebase UID
   * @param {string} [encryptionKey=null] - Optional encryption key override
   * @returns {Promise<{ fileBuffer: Buffer, fileName: string, mimeType: string, fileSizeBytes: number }>}
   */
  async getSubmissionFile(submissionId, requestingUserId, encryptionKey = null, opts = {}) {
    if (!submissionId || typeof submissionId !== 'string' || !submissionId.trim()) {
      const err = new Error('submissionId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }
    if (!requestingUserId || typeof requestingUserId !== 'string' || !requestingUserId.trim()) {
      const err = new Error('Unauthorized: User identity could not be verified.');
      err.statusCode = 401;
      err.code = 'UNAUTHORIZED';
      throw err;
    }

    const db = this.getDb();
    const subSnap = await db.collection('submissions').doc(submissionId.trim()).get();
    if (!subSnap.exists) {
      const err = new Error(`Submission '${submissionId}' not found in database.`);
      err.statusCode = 404;
      err.code = 'SUBMISSION_NOT_FOUND';
      throw err;
    }

    const submission = subSnap.data();
    submission.id = subSnap.id;
    if (!submission.driveFileId) {
      const err = new Error('No PDF file is attached to this submission.');
      err.statusCode = 404;
      err.code = 'FILE_NOT_FOUND';
      throw err;
    }

    const userSnap = await db.collection('users').doc(requestingUserId).get();
    if (!userSnap.exists) {
      const err = new Error('Forbidden: User profile not found.');
      err.statusCode = 403;
      err.code = 'USER_NOT_FOUND';
      throw err;
    }

    const userData = userSnap.data() || {};
    userData.uid = userSnap.id;
    assertAccountActive(userData);
    const trustedInstitution = assertValidInstitution(userData);
    const role = normalizeRole(userData.role);

    // Check authorization:
    // 1. If student: ONLY the active student who submitted can access within matching institution
    if (role === 'student') {
      if (submission.studentUid !== requestingUserId) {
        throw createAuthzError(403, 'FORBIDDEN', "Forbidden: Students cannot access other students' submissions.");
      }
      assertSameInstitution(trustedInstitution, submission.institution, 'Forbidden: Institution mismatch.');
    } else if (role === 'faculty' || role === 'teacher') {
      await assertStaffPreAuthorized({
        db,
        email: userData.email,
        requestedRole: 'faculty'
      });
      // 2. If faculty: owner teacher (must be active + matching institution) or allocated teacher
      let isAuthorized = (
        submission.teacherUid === requestingUserId &&
        isSameInstitution(trustedInstitution, submission.institution)
      );
      if (!isAuthorized) {
        let allocations = [];
        const allocRef = db.collection('teacher_allocations');
        if (typeof allocRef.where !== 'function') {
          throw createAuthzError(503, 'QUERY_UNAVAILABLE', 'Database query interface unavailable for allocation check.');
        }
        try {
          const allocSnap = await allocRef.where('teacherUid', '==', requestingUserId).get();
          if (allocSnap && allocSnap.forEach) {
            allocSnap.forEach(d => allocations.push(d.data()));
          }
        } catch {
          throw createAuthzError(503, 'QUERY_FAILED', 'Failed to verify teacher allocation. Please try again.');
        }
        isAuthorized = this.isTeacherAuthorizedForAssignment(userData, {
          department: submission.department,
          year: submission.year,
          section: submission.section,
          institution: submission.institution
        }, allocations);
      }
      if (!isAuthorized) {
        throw createAuthzError(403, 'FORBIDDEN_SCOPE', 'Forbidden: You are not authorized to access submissions for this section.');
      }
    } else if (role === 'director' || role === 'admin') {
      // Option B (owner-approved): Directors retain institutional academic oversight
      // (counts, lists, timestamps, grades) but may NEVER access individual student
      // answer PDFs, previews, downloads, or historical submission files.
      // Checked STRICTLY BEFORE any Drive token/metadata/content lookup so a
      // disconnected Drive account can never mask this 403 behind a 424.
      await assertStaffPreAuthorized({
        db,
        email: userData.email,
        requestedRole: 'director'
      });
      assertSameInstitution(trustedInstitution, submission.institution, 'Forbidden: Institution mismatch.');
      throw createAuthzError(
        403,
        'FORBIDDEN_DIRECTOR_SUBMISSION_CONTENT',
        'Forbidden: Directors may monitor submission status and counts, but individual student answer files remain private.'
      );
    } else {
      throw createAuthzError(403, 'FORBIDDEN', 'Forbidden: You do not have permission to access this submission file.');
    }

    // Retrieve valid access token for the teacher who owns the Google Drive storage
    const teacherUid = submission.teacherUid;
    if (!teacherUid) {
      const err = new Error('Submission record is missing teacher storage reference.');
      err.statusCode = 500;
      err.code = 'CORRUPTED_SUBMISSION';
      throw err;
    }

    const validAccessToken = await this.getValidAccessToken(teacherUid, encryptionKey);

    let safeFileName = submission.originalFileName || submission.fileName || 'submission.pdf';
    if (!safeFileName.toLowerCase().endsWith('.pdf')) {
      safeFileName += '.pdf';
    }

    if (opts && opts.stream && typeof this.downloadFileStream === 'function') {
      const streamResult = await this.downloadFileStream(submission.driveFileId, validAccessToken, {
        rangeHeader: opts.rangeHeader || null,
        signal: opts.signal || null
      });
      return {
        streamResult,
        fileName: safeFileName,
        mimeType: submission.mimeType || streamResult.contentType || 'application/pdf',
        fileSizeBytes: submission.fileSizeBytes || streamResult.contentLength || null
      };
    }

    const fileBuffer = await this.downloadFile(submission.driveFileId, validAccessToken);

    return {
      fileBuffer,
      fileName: safeFileName,
      mimeType: submission.mimeType || 'application/pdf',
      fileSizeBytes: submission.fileSizeBytes || fileBuffer.length
    };
  }

  /**
   * Retrieves active students for a section, scoped to authorized faculty or directors.
   * Students cannot access section rosters.
   *
   * @param {object} params
   * @param {string} [params.institution]
   * @param {string} [params.department]
   * @param {string} [params.year]
   * @param {string} [params.section]
   * @param {string} params.requestingUserId
   * @returns {Promise<{ success: boolean, students: Array<object>, totalStudents: number }>}
   */
  async getStudentsForSection({ institution, department, year, section, requestingUserId }) {
    if (!requestingUserId || typeof requestingUserId !== 'string' || !requestingUserId.trim()) {
      const err = new Error('Unauthorized: User identity could not be verified.');
      err.statusCode = 401;
      err.code = 'UNAUTHORIZED';
      throw err;
    }

    const db = this.getDb();
    const userSnap = await db.collection('users').doc(requestingUserId).get();
    if (!userSnap.exists) {
      const err = new Error('Forbidden: User profile not found.');
      err.statusCode = 403;
      err.code = 'USER_NOT_FOUND';
      throw err;
    }

    const userData = userSnap.data() || {};
    userData.uid = userSnap.id;
    assertAccountActive(userData);
    const role = normalizeRole(userData.role);

    // Students are not permitted to enumerate section student lists
    if (role === 'student') {
      const err = new Error('Forbidden: Students cannot access section rosters.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_ROLE';
      throw err;
    }

    // Derive tenant institution STRICTLY from authenticated user profile (never client-supplied)
    const trustedInstitution = normalizeInstitution(userData.institution);
    if (!trustedInstitution) {
      const err = new Error('Forbidden: Authenticated user profile is missing a valid institution assignment.');
      err.statusCode = 403;
      err.code = 'MISSING_INSTITUTION';
      throw err;
    }

    if (institution && !isSameInstitution(trustedInstitution, institution)) {
      const err = new Error('Forbidden: Institution mismatch.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_INSTITUTION';
      throw err;
    }

    // Authorization check for faculty
    if (role === 'faculty' || role === 'teacher') {
      await assertStaffPreAuthorized({
        db,
        email: userData.email,
        requestedRole: 'faculty'
      });
      let allocations = [];
      const allocRef = db.collection('teacher_allocations');
      if (typeof allocRef.where !== 'function') {
        throw createAuthzError(503, 'QUERY_UNAVAILABLE', 'Database query interface unavailable for allocation check.');
      }
      try {
        const allocSnap = await allocRef.where('teacherUid', '==', requestingUserId).get();
        if (allocSnap && allocSnap.forEach) {
          allocSnap.forEach(d => allocations.push(d.data()));
        }
      } catch {
        throw createAuthzError(503, 'QUERY_FAILED', 'Failed to verify teacher allocation. Please try again.');
      }

      const isAuthorized = this.isTeacherAuthorizedForAssignment(userData, {
        department,
        year,
        section,
        institution: trustedInstitution
      }, allocations);

      if (!isAuthorized) {
        const err = new Error('Forbidden: You are not authorized to view students for this section.');
        err.statusCode = 403;
        err.code = 'FORBIDDEN_SCOPE';
        throw err;
      }
    } else if (role !== 'director' && role !== 'admin') {
      const err = new Error('Forbidden: Insufficient role to access section rosters.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_ROLE';
      throw err;
    } else {
      await assertStaffPreAuthorized({
        db,
        email: userData.email,
        requestedRole: 'director'
      });
    }

    // Query active students strictly scoped to the trusted institution (no full-collection fallback)
    const usersRef = db.collection('users');
    if (typeof usersRef.where !== 'function') {
      const err = new Error('Database query interface unavailable. Section roster cannot be loaded safely.');
      err.statusCode = 503;
      err.code = 'QUERY_UNAVAILABLE';
      throw err;
    }

    let snap;
    try {
      snap = await usersRef
        .where('role', '==', 'student')
        .where('status', '==', 'active')
        .where('institution', '==', trustedInstitution)
        .get();
    } catch (err) {
      console.error('[GoogleDriveService] Scoped section students query failed:', err?.code || err?.name || 'QUERY_FAILED');
      const wrapped = new Error('Failed to load section students. Please try again.');
      wrapped.statusCode = 503;
      wrapped.code = 'QUERY_FAILED';
      throw wrapped;
    }

    const students = [];
    const seenUids = new Set();
    const emailToUids = new Map();

    if (snap && snap.forEach) {
      snap.forEach(doc => {
        const d = doc.data();
        if (!d) return;
        const studentRole = String(d.role || '').toLowerCase().trim();
        if (studentRole !== 'student') return;
        if (String(d.status || '').toLowerCase().trim() !== 'active') return;

        // Strict fail-closed institution filter using trusted institution
        if (!isSameInstitution(d.institution, trustedInstitution)) return;

        // Department filter
        if (department && d.department && !isMatchingDepartment(d.department, department)) return;

        // Year filter
        if (year && d.year && !isMatchingYear(d.year, year)) return;

        // Section filter
        if (section && d.section && !isMatchingSection(d.section, section)) return;

        const uid = (typeof d.uid === 'string' && d.uid.trim()) ? d.uid.trim() : doc.id;
        const normEmail = typeof d.email === 'string' ? d.email.trim().toLowerCase() : '';

        if (normEmail) {
          let uidSet = emailToUids.get(normEmail);
          if (!uidSet) {
            uidSet = new Set();
            emailToUids.set(normEmail, uidSet);
          }
          uidSet.add(uid);
        }

        // Deduplicate genuinely identical UID entries safely
        if (seenUids.has(uid)) return;
        seenUids.add(uid);

        students.push({
          id: doc.id,
          uid: uid,
          name: d.name || 'Student',
          roll: resolveCanonicalRollNumber(d),
          email: d.email || '',
          department: d.department || department || '',
          year: d.year || year || '',
          section: d.section || section || '',
          institution: normalizeInstitution(d.institution) || trustedInstitution
        });
      });
    }

    // Fail closed if distinct active student UIDs share a non-empty normalized email
    // (never silently drop a UID by alphabetical or document order; zero PII in error).
    let conflictGroupCount = 0;
    let affectedUidCount = 0;
    for (const uidSet of emailToUids.values()) {
      if (uidSet.size > 1) {
        conflictGroupCount++;
        affectedUidCount += uidSet.size;
      }
    }
    if (conflictGroupCount > 0) {
      const err = new Error(
        `Conflict: ${conflictGroupCount} ambiguous student identity group(s) detected across ${affectedUidCount} active student profiles sharing an email address. Section roster cannot be returned until duplicate profiles are resolved.`
      );
      err.statusCode = 409;
      err.code = 'ROSTER_IDENTITY_CONFLICT';
      err.conflictGroupCount = conflictGroupCount;
      err.affectedUidCount = affectedUidCount;
      throw err;
    }

    // Sort students by roll then name
    students.sort((a, b) => (a.roll || '').localeCompare(b.roll || '') || a.name.localeCompare(b.name));

    return {
      success: true,
      students,
      totalStudents: students.length
    };
  }
}

/**
 * Evaluates whether an assignment's due date has passed using server-side time.
 * If given a date-only string (e.g. 'YYYY-MM-DD'), due time is interpreted as end of that day (23:59:59.999).
 *
 * @param {string} dueDate - The assignment due date string.
 * @param {number} [referenceTime=Date.now()] - Current epoch ms (overrideable for testing).
 * @returns {boolean} True if past due, false otherwise.
 */
export function isAssignmentPastDue(dueDate, referenceTime = Date.now()) {
  if (!dueDate || typeof dueDate !== 'string' || !dueDate.trim()) {
    return false;
  }
  const trimmed = dueDate.trim();
  let dueTimestamp;

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number);
    const dateObj = new Date(y, m - 1, d, 23, 59, 59, 999);
    dueTimestamp = dateObj.getTime();
  } else {
    dueTimestamp = Date.parse(trimmed);
  }

  if (isNaN(dueTimestamp)) {
    return false;
  }

  return referenceTime > dueTimestamp;
}

// Re-export centralized canonical matchers from server/utils/academicMatchers.js
// (single source of truth; strict non-substring section matching and fail-closed institution checks).
export {
  CANONICAL_DEPARTMENT_MAP,
  isMatchingDepartment,
  isMatchingSection
};

export const googleDriveService = new GoogleDriveService();

export default {
  GOOGLE_OAUTH_SCOPES,
  resolveGoogleOAuthRedirectUri,
  CANONICAL_DEPARTMENT_MAP,
  isMatchingDepartment,
  isMatchingSection,
  isAssignmentPastDue,
  stateManager,
  GoogleDriveService,
  googleDriveService
};

