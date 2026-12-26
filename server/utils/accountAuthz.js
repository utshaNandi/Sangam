import { normalizeInstitution } from './academicMatchers.js';

/**
 * Creates a controlled authorization error with HTTP statusCode and stable error code.
 * Never includes internal stack details or personal user information.
 */
export function createAuthzError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Normalizes an account status value safely.
 * Returns empty string for missing, null, undefined, non-string, or whitespace-only values.
 */
export function normalizeAccountStatus(rawStatus) {
  if (typeof rawStatus !== 'string') return '';
  return rawStatus.trim().toLowerCase();
}

function isPlainRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasRevocationTimestamp(value) {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

function hasContradictoryInactiveFlags(record) {
  if (record.revoked === true) return true;
  if (record.deleted === true) return true;
  if (record.inactive === true) return true;
  if (record.suspended === true) return true;
  if (record.disabled === true) return true;
  if (hasRevocationTimestamp(record.revokedAt)) return true;
  if (hasRevocationTimestamp(record.deletedAt)) return true;
  return false;
}

/**
 * Returns true ONLY when the user record is a valid object carrying an explicit
 * `'active'` status and no contradictory revocation/deactivation indicators.
 * Fails closed for missing, malformed, null, empty, whitespace, pending_approval,
 * inactive, suspended, revoked, deleted, or any unknown status value.
 */
export function isAccountActive(userData) {
  if (!isPlainRecord(userData)) return false;
  if (normalizeAccountStatus(userData.status) !== 'active') return false;
  if (hasContradictoryInactiveFlags(userData)) return false;
  return true;
}

/**
 * Asserts that a user profile exists and has explicit active account status.
 * Throws HTTP 403 ACCOUNT_INACTIVE otherwise.
 */
export function assertAccountActive(
  userData,
  message = 'Forbidden: Account is pending approval or inactive.'
) {
  if (!isAccountActive(userData)) {
    throw createAuthzError(403, 'ACCOUNT_INACTIVE', message);
  }
}

/**
 * Normalizes a role string safely without silently granting or escalating roles.
 */
export function normalizeRole(rawRole) {
  if (typeof rawRole !== 'string') return '';
  return rawRole.trim().toLowerCase();
}

/**
 * Asserts that a user profile contains a valid non-empty, non-whitespace institution.
 * Returns the normalized institution string or throws HTTP 403 MISSING_INSTITUTION.
 */
export function assertValidInstitution(
  userData,
  message = 'Forbidden: User profile is missing a valid institution assignment.'
) {
  if (!isPlainRecord(userData)) {
    throw createAuthzError(403, 'MISSING_INSTITUTION', message);
  }
  const inst = normalizeInstitution(userData.institution);
  if (!inst) {
    throw createAuthzError(403, 'MISSING_INSTITUTION', message);
  }
  return inst;
}

/**
 * Validates whether a teacher_allocations record is active and authorized.
 *
 * Canonical allocation records omit `status` (`undefined` or `null`) and rely on
 * `authorized === true` (per firestore.rules allowed keys).
 *
 * Fails closed if:
 * - record is missing, null, array, or non-object
 * - `authorized !== true`
 * - any revocation/deactivation flag is present (`revoked: true`, `deleted: true`,
 *   `inactive: true`, `suspended: true`, `disabled: true`, non-empty `revokedAt`/`deletedAt`)
 * - an explicit `status` field is present (`status !== undefined && status !== null`)
 *   whose normalized value is anything other than `'active'` (rejects `""`, whitespace,
 *   non-strings, `revoked`, `inactive`, `deleted`, `suspended`, `stale`, `pending_approval`,
 *   or any unknown value).
 */
export function isAllocationActive(alloc) {
  if (!isPlainRecord(alloc)) return false;
  if (alloc.authorized !== true) return false;
  if (hasContradictoryInactiveFlags(alloc)) return false;
  if (alloc.status !== undefined && alloc.status !== null) {
    if (normalizeAccountStatus(alloc.status) !== 'active') return false;
  }
  return true;
}
