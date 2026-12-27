/**
 * Frontend Faculty Account-Status & Allocation Eligibility Helpers
 *
 * Pure browser-safe utility module (no backend/Admin imports, no Firestore calls).
 * Used by Director People and Curriculum Subjects views to display accurate
 * account statuses and prevent ineligible or stale selections in the UI.
 *
 * NOTE: Client checks are strictly UX/hygiene guards; final enforcement lives in
 * the backend (Batch 1) and Firestore Security Rules (Batch 3).
 */

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function hasNonEmptyTimestamp(value) {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return true;
}

/**
 * Safely normalizes an account status string.
 * Returns empty string for missing, null, undefined, non-string, or whitespace-only values.
 */
export function normalizeFacultyStatus(rawStatus) {
  if (typeof rawStatus !== 'string') return '';
  return rawStatus.trim().toLowerCase();
}

/**
 * Returns the specific contradictory inactive/revoked indicator found on a record,
 * or null if none is present.
 */
export function getContradictoryFlag(record) {
  if (!isPlainObject(record)) return 'malformed';
  if (record.revoked === true || hasNonEmptyTimestamp(record.revokedAt)) return 'revoked';
  if (record.deleted === true || hasNonEmptyTimestamp(record.deletedAt)) return 'deleted';
  if (record.suspended === true) return 'suspended';
  if (record.disabled === true) return 'disabled';
  if (record.inactive === true) return 'inactive';
  return null;
}

const STATUS_BADGE_MAP = Object.freeze({
  active: {
    statusKey: 'active',
    label: 'Active',
    badgeClass: 'text-emerald-700 bg-emerald-50 border-emerald-200',
    isEligibleStatus: true,
    reason: ''
  },
  pending_approval: {
    statusKey: 'pending_approval',
    label: 'Pending Approval',
    badgeClass: 'text-amber-800 bg-amber-50 border-amber-200',
    isEligibleStatus: false,
    reason: 'Account is pending approval and cannot receive allocations.'
  },
  inactive: {
    statusKey: 'inactive',
    label: 'Inactive',
    badgeClass: 'text-slate-600 bg-slate-100 border-slate-300',
    isEligibleStatus: false,
    reason: 'Account is inactive and cannot receive allocations.'
  },
  suspended: {
    statusKey: 'suspended',
    label: 'Suspended',
    badgeClass: 'text-rose-700 bg-rose-50 border-rose-200',
    isEligibleStatus: false,
    reason: 'Account is suspended and cannot receive allocations.'
  },
  revoked: {
    statusKey: 'revoked',
    label: 'Revoked',
    badgeClass: 'text-rose-700 bg-rose-50 border-rose-200',
    isEligibleStatus: false,
    reason: 'Account authorization has been revoked and cannot receive allocations.'
  },
  disabled: {
    statusKey: 'disabled',
    label: 'Disabled',
    badgeClass: 'text-rose-700 bg-rose-50 border-rose-200',
    isEligibleStatus: false,
    reason: 'Account is disabled and cannot receive allocations.'
  },
  deleted: {
    statusKey: 'deleted',
    label: 'Deleted',
    badgeClass: 'text-rose-700 bg-rose-50 border-rose-200',
    isEligibleStatus: false,
    reason: 'Account has been deleted and cannot receive allocations.'
  },
  unknown: {
    statusKey: 'unknown',
    label: 'Status Unknown',
    badgeClass: 'text-amber-800 bg-amber-50 border-amber-200',
    isEligibleStatus: false,
    reason: 'Account status is missing or unverified and cannot receive allocations.'
  }
});

/**
 * Returns accurate display badge metadata and eligibility status for a faculty record.
 * Contradictory inactive/revoked flags always take precedence over `status: 'active'`.
 */
export function getFacultyStatusMeta(faculty) {
  if (!isPlainObject(faculty)) {
    return { ...STATUS_BADGE_MAP.unknown };
  }

  const contradictory = getContradictoryFlag(faculty);
  if (contradictory && STATUS_BADGE_MAP[contradictory]) {
    return { ...STATUS_BADGE_MAP[contradictory] };
  }

  const normalized = normalizeFacultyStatus(faculty.status);
  if (normalized && STATUS_BADGE_MAP[normalized]) {
    return { ...STATUS_BADGE_MAP[normalized] };
  }

  return { ...STATUS_BADGE_MAP.unknown };
}

/**
 * Returns true ONLY for an active, authorized teacher_allocations record.
 * Canonical records omit `status` (undefined/null) and use `authorized === true`.
 */
export function isAllocationEligible(alloc) {
  if (!isPlainObject(alloc)) return false;
  if (alloc.authorized !== true) return false;
  if (getContradictoryFlag(alloc) !== null) return false;
  if (alloc.status !== undefined && alloc.status !== null) {
    if (normalizeFacultyStatus(alloc.status) !== 'active') return false;
  }
  return true;
}

/**
 * Evaluates whether a faculty profile is eligible to receive new class or subject
 * allocations within the Director's institution.
 *
 * Requires:
 * - Valid plain record with non-empty UID
 * - Role strictly 'faculty' (matching firestore.rules isValidUserSchema / isAuthorizedFaculty)
 * - Valid matching institution (non-empty, exact trimmed match with Director institution)
 * - Explicit 'active' status with no contradictory inactive/revoked flags
 */
export function evaluateFacultyAllocationEligibility(faculty, directorInstitution) {
  const statusMeta = getFacultyStatusMeta(faculty);
  if (!isPlainObject(faculty)) {
    return {
      eligible: false,
      uid: '',
      statusMeta,
      reason: 'Faculty profile record is missing or malformed.'
    };
  }

  const uidRaw = faculty.uid ?? faculty.id;
  const uid = typeof uidRaw === 'string' ? uidRaw.trim() : '';
  if (!uid) {
    return {
      eligible: false,
      uid: '',
      statusMeta,
      reason: 'Faculty account is missing a valid user ID.'
    };
  }

  const role = typeof faculty.role === 'string' ? faculty.role.trim().toLowerCase() : '';
  if (role !== 'faculty') {
    return {
      eligible: false,
      uid,
      statusMeta,
      reason: 'Only faculty accounts are eligible for class allocations.'
    };
  }

  const cleanDirInst = typeof directorInstitution === 'string' ? directorInstitution.trim() : '';
  const cleanFacInst = typeof faculty.institution === 'string' ? faculty.institution.trim() : '';
  if (!cleanDirInst) {
    return {
      eligible: false,
      uid,
      statusMeta,
      reason: 'Your Director profile is missing a valid institution assignment.'
    };
  }
  if (!cleanFacInst) {
    return {
      eligible: false,
      uid,
      statusMeta,
      reason: 'Faculty account is missing a valid institution assignment.'
    };
  }
  if (cleanFacInst !== cleanDirInst) {
    return {
      eligible: false,
      uid,
      statusMeta,
      reason: 'Cannot allocate a faculty member belonging to another institution.'
    };
  }

  if (!statusMeta.isEligibleStatus) {
    return {
      eligible: false,
      uid,
      statusMeta,
      reason: statusMeta.reason
    };
  }

  return {
    eligible: true,
    uid,
    statusMeta,
    reason: ''
  };
}

/**
 * Computes eligible faculty teachers for a given subject based on BOTH:
 * 1. Strict faculty account eligibility (active, valid UID, faculty role, matching institution)
 * 2. Matching active class allocation in teacher_allocations for subject dept/year/institution
 */
export function filterEligibleSubjectTeachers({
  facultyList = [],
  allocationsList = [],
  subject,
  assignmentsBySubject = new Map(),
  directorInstitution = '',
  isMatchingDepartment,
  isMatchingYear
}) {
  if (!subject || !Array.isArray(facultyList) || !Array.isArray(allocationsList)) {
    return [];
  }

  const cleanDirInst = typeof directorInstitution === 'string' ? directorInstitution.trim() : '';
  const cleanSubjInst = typeof subject.institution === 'string' ? subject.institution.trim() : '';
  if (!cleanDirInst || (cleanSubjInst && cleanSubjInst !== cleanDirInst)) {
    return [];
  }

  const subjectAssignments = assignmentsBySubject instanceof Map
    ? (assignmentsBySubject.get(subject.id) || [])
    : [];

  return facultyList
    .map((faculty) => {
      const eligibility = evaluateFacultyAllocationEligibility(faculty, cleanDirInst);
      if (!eligibility.eligible) {
        return null;
      }

      const facultyUid = eligibility.uid;
      const matchingAllocations = allocationsList.filter((alloc) => {
        if (!isAllocationEligible(alloc)) return false;
        if (alloc.teacherUid !== facultyUid) return false;
        const allocInst = typeof alloc.institution === 'string' ? alloc.institution.trim() : '';
        if (!allocInst || allocInst !== cleanDirInst) return false;
        const isMatchDept = isMatchingDepartment(alloc.department, subject.department);
        const isMatchYr = isMatchingYear(alloc.year, subject.year);
        return isMatchDept && isMatchYr;
      });

      if (matchingAllocations.length === 0) {
        return null;
      }

      const allocatedSections = Array.from(
        new Set(matchingAllocations.map((a) => a.section).filter(Boolean))
      );
      const currentTeacherAssignments = subjectAssignments.filter((a) => a.teacherUid === facultyUid);
      const isAlreadyAssignedYearWide = currentTeacherAssignments.some((a) => a.scope === 'all' || !a.section);
      const assignedSections = currentTeacherAssignments.map((a) => a.section).filter(Boolean);

      return {
        ...faculty,
        uid: facultyUid,
        isEligible: true,
        statusMeta: eligibility.statusMeta,
        allocatedSections,
        currentAssignments: currentTeacherAssignments,
        isAlreadyAssignedYearWide,
        assignedSections
      };
    })
    .filter(Boolean);
}
