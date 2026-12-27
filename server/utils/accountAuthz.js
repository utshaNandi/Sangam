import {
  normalizeInstitution,
  isSameInstitution,
  isMatchingDepartment,
  isMatchingYear,
  isMatchingSection
} from './academicMatchers.js';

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

export function hasContradictoryInactiveFlags(record) {
  if (!isPlainRecord(record)) return true;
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
 * Validates an individual `authorized_staff` / `authorized_roles` whitelist entry.
 * Mirrors firestore.rules `isValidWhitelistEntry` semantics and additionally rejects
 * contradictory revocation/deactivation flags.
 */
export function isValidWhitelistEntry(data, requestedRole = 'faculty') {
  if (!isPlainRecord(data)) return false;
  if (hasContradictoryInactiveFlags(data)) return false;
  const reqRole = normalizeRole(requestedRole);
  const entryRole = normalizeRole(data.role);
  const hasMatchingRole =
    Boolean(entryRole) &&
    (entryRole === reqRole ||
      (reqRole === 'director' && entryRole === 'admin') ||
      (reqRole === 'faculty' && entryRole === 'teacher'));
  const isFacultyFallback =
    reqRole === 'faculty' && !('role' in data) && data.authorized === true;
  const isNotRevoked =
    !('authorized' in data) || (typeof data.authorized === 'boolean' && data.authorized === true);
  return (hasMatchingRole || isFacultyFallback) && isNotRevoked;
}

/**
 * Evaluates preauthorization across `authorized_staff` and `authorized_roles`
 * with explicit revocation and conflict precedence (exact parity with firestore.rules):
 * 1. Both missing -> false (DENY)
 * 2. One valid, other missing -> true (ALLOW)
 * 3. Both valid with matching requestedRole -> true (ALLOW)
 * 4. Either explicitly revoked (`authorized: false`) -> false (DENY)
 * 5. Either carrying disqualifying flags -> false (DENY)
 * 6. Conflicting roles -> false (DENY)
 * 7. Missing or malformed required fields in either existing doc -> false (DENY)
 */
export function evaluateDualWhitelistEntries({
  staffExists = false,
  staffData = null,
  roleExists = false,
  roleData = null,
  requestedRole = 'faculty'
} = {}) {
  const hasStaff = Boolean(staffExists);
  const hasRole = Boolean(roleExists);
  if (!hasStaff && !hasRole) return false;
  if (hasStaff && !isValidWhitelistEntry(staffData, requestedRole)) return false;
  if (hasRole && !isValidWhitelistEntry(roleData, requestedRole)) return false;
  return true;
}

/**
 * Verifies staff preauthorization against `authorized_staff/{email}` and
 * `authorized_roles/{email}` in a single parallel round trip (max 2 document reads).
 *
 * Enforces explicit revocation and conflict precedence:
 * - Both missing -> 403 STAFF_NOT_AUTHORIZED
 * - One valid, other missing -> ALLOW
 * - Both valid with matching role -> ALLOW
 * - Either revoked, disqualified, conflicting role, or malformed -> 403 STAFF_NOT_AUTHORIZED
 * - Database lookup failure -> 503 QUERY_FAILED
 */
export async function assertStaffPreAuthorized({
  db,
  email,
  requestedRole = 'faculty',
  readDoc = null,
  message = 'Forbidden: Staff account is not pre-authorized or its authorization has been revoked.'
} = {}) {
  const emailLower = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!emailLower) {
    throw createAuthzError(403, 'STAFF_NOT_AUTHORIZED', message);
  }
  if (!db || typeof db.collection !== 'function') {
    throw createAuthzError(503, 'QUERY_UNAVAILABLE', 'Database unavailable for staff authorization check.');
  }

  const reader = typeof readDoc === 'function' ? readDoc : (ref) => ref.get();
  let staffSnap;
  let roleSnap;
  try {
    const staffRef = db.collection('authorized_staff').doc(emailLower);
    const roleRef = db.collection('authorized_roles').doc(emailLower);
    if (!readDoc && typeof db.getAll === 'function') {
      [staffSnap, roleSnap] = await db.getAll(staffRef, roleRef);
    } else {
      [staffSnap, roleSnap] = await Promise.all([reader(staffRef), reader(roleRef)]);
    }
  } catch {
    throw createAuthzError(503, 'QUERY_FAILED', 'Failed to verify staff pre-authorization. Please try again.');
  }

  const staffExists = Boolean(staffSnap?.exists);
  const roleExists = Boolean(roleSnap?.exists);
  const staffData = staffExists ? (typeof staffSnap.data === 'function' ? staffSnap.data() : staffSnap) : null;
  const roleData = roleExists ? (typeof roleSnap.data === 'function' ? roleSnap.data() : roleSnap) : null;

  const isWhitelisted = evaluateDualWhitelistEntries({
    staffExists,
    staffData,
    roleExists,
    roleData,
    requestedRole
  });

  if (!isWhitelisted) {
    throw createAuthzError(403, 'STAFF_NOT_AUTHORIZED', message);
  }
  return true;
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

/**
 * Validates that a `teacher_allocations` document is active AND matches the expected
 * teacher UID, trusted institution, and academic scope (department, year, section).
 *
 * Never treats missing `department`, `year`, `section`, `teacherUid`, or `institution`
 * as a wildcard. For legacy 3-part allocation documents that omit `department`, callers
 * may pass `fallbackDepartment` from the trusted faculty profile (`users/{uid}.department`).
 */
export function isAllocationAuthorizedForScope(
  alloc,
  {
    teacherUid = '',
    institution = '',
    department = '',
    year = '',
    section = '',
    fallbackDepartment = '',
    requireSection = true
  } = {}
) {
  if (!isAllocationActive(alloc)) return false;

  const expectedUid = typeof teacherUid === 'string' ? teacherUid.trim() : '';
  const allocUid = typeof alloc.teacherUid === 'string' ? alloc.teacherUid.trim() : '';
  if (!expectedUid || !allocUid || allocUid !== expectedUid) return false;

  const expectedInst = normalizeInstitution(institution);
  if (!expectedInst || !isSameInstitution(alloc.institution, expectedInst)) return false;

  const expectedDept = typeof department === 'string' ? department.trim() : '';
  if (expectedDept) {
    const rawAllocDept = typeof alloc.department === 'string' ? alloc.department.trim() : '';
    const effectiveAllocDept = rawAllocDept || (typeof fallbackDepartment === 'string' ? fallbackDepartment.trim() : '');
    if (!effectiveAllocDept || !isMatchingDepartment(effectiveAllocDept, expectedDept)) {
      return false;
    }
  }

  const expectedYear = typeof year === 'string' ? year.trim() : '';
  if (expectedYear) {
    const allocYear = typeof alloc.year === 'string' ? alloc.year.trim() : '';
    if (!allocYear || !isMatchingYear(allocYear, expectedYear)) {
      return false;
    }
  }

  const expectedSec = typeof section === 'string' ? section.trim() : '';
  if (expectedSec) {
    const allocSec = typeof alloc.section === 'string' ? alloc.section.trim() : '';
    if (requireSection) {
      if (!allocSec || !isMatchingSection(allocSec, expectedSec)) {
        return false;
      }
    } else if (allocSec && !isMatchingSection(allocSec, expectedSec)) {
      return false;
    }
  }

  return true;
}
