/**
 * Server-Side Authoritative Attendance Service
 *
 * Implements atomic, transaction-backed bulk attendance saving via Firebase Admin SDK.
 * ALL authorization, whitelist, allocation, institution, subject, student-scope, and
 * optimistic-concurrency reads happen INSIDE the Firestore transaction so mid-save
 * revocations or concurrent edits cannot produce unauthorized or lost writes.
 *
 * NOTE on Firestore limits:
 * - Firestore removed the historical 500-write transaction limit in March 2023.
 * - Real operational limits are commit payload size (10 MiB), transaction duration
 *   (270s max / 60s idle), Express JSON body limit (1 MB), and Vercel runtime timeout.
 * - MAX_BULK_ATTENDANCE_STUDENTS defaults to 1000 and never silently truncates.
 */

import { getAdminFirestore } from '../config/firebaseAdmin.js';
import {
  normalizeInstitution,
  isSameInstitution,
  isMatchingDepartment,
  isMatchingYear,
  isMatchingSection,
  CANONICAL_DEPARTMENT_MAP
} from '../utils/academicMatchers.js';
import { isAccountActive, isAllocationActive } from '../utils/accountAuthz.js';

export const TEACHING_PERIODS = Object.freeze([1, 2, 3, 4, 6, 7, 8, 9]);
export const BREAK_PERIOD = 5;
export const MAX_BULK_ATTENDANCE_STUDENTS = parseInt(
  process.env.MAX_BULK_ATTENDANCE_STUDENTS || '1000',
  10
);

function createHttpError(statusCode, code, message, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function generateAttendanceSessionId({ institution, department, year, section, date, period }) {
  const sanitize = (val) => String(val || '').replace(/[^a-zA-Z0-9]/g, '');
  const cleanInst = sanitize(institution) || 'INST';
  const cleanDept = sanitize(department) || 'DEPT';
  const cleanYear = sanitize(year) || 'YR';
  const cleanSec = sanitize(section) || 'SEC';
  const cleanDate = String(date || '').trim();
  return `${cleanInst}_${cleanDept}_${cleanYear}_${cleanSec}_${cleanDate}_P${period}`;
}

export function nextMonotonicIsoTimestamp(previousIso = null) {
  const nowMs = Date.now();
  if (!previousIso) {
    return new Date(nowMs).toISOString();
  }
  const prevMs = Date.parse(String(previousIso));
  if (Number.isNaN(prevMs)) {
    return new Date(nowMs).toISOString();
  }
  // Guarantee strictly advancing timestamp even when two writes land in the same millisecond
  return new Date(Math.max(nowMs, prevMs + 1)).toISOString();
}

export function normalizeTeachingPeriod(rawPeriod) {
  if (typeof rawPeriod === 'boolean' || rawPeriod === null || rawPeriod === undefined) {
    throw createHttpError(
      400,
      'INVALID_PERIOD',
      `Invalid teaching period: "${rawPeriod}". Period must be one of [${TEACHING_PERIODS.join(', ')}].`
    );
  }
  if (typeof rawPeriod === 'string') {
    const trimmed = rawPeriod.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw createHttpError(
        400,
        'INVALID_PERIOD',
        `Invalid teaching period: "${rawPeriod}". Period must be one of [${TEACHING_PERIODS.join(', ')}].`
      );
    }
    const parsed = Number(trimmed);
    if (parsed === BREAK_PERIOD) {
      throw createHttpError(
        400,
        'BREAK_PERIOD_FORBIDDEN',
        `Cannot record attendance for Period ${BREAK_PERIOD}: Period ${BREAK_PERIOD} is reserved as lunch/break.`
      );
    }
    if (!TEACHING_PERIODS.includes(parsed)) {
      throw createHttpError(
        400,
        'INVALID_PERIOD',
        `Invalid teaching period: "${rawPeriod}". Period must be one of [${TEACHING_PERIODS.join(', ')}].`
      );
    }
    return parsed;
  }
  if (typeof rawPeriod === 'number' && Number.isInteger(rawPeriod)) {
    if (rawPeriod === BREAK_PERIOD) {
      throw createHttpError(
        400,
        'BREAK_PERIOD_FORBIDDEN',
        `Cannot record attendance for Period ${BREAK_PERIOD}: Period ${BREAK_PERIOD} is reserved as lunch/break.`
      );
    }
    if (!TEACHING_PERIODS.includes(rawPeriod)) {
      throw createHttpError(
        400,
        'INVALID_PERIOD',
        `Invalid teaching period: "${rawPeriod}". Period must be one of [${TEACHING_PERIODS.join(', ')}].`
      );
    }
    return rawPeriod;
  }
  throw createHttpError(
    400,
    'INVALID_PERIOD',
    `Invalid teaching period: "${rawPeriod}". Period must be one of [${TEACHING_PERIODS.join(', ')}].`
  );
}

export function validateAttendanceDate(rawDate) {
  if (typeof rawDate !== 'string') {
    throw createHttpError(400, 'INVALID_DATE', 'Attendance date is required in YYYY-MM-DD format.');
  }
  const trimmed = rawDate.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw createHttpError(400, 'INVALID_DATE', `Invalid attendance date '${rawDate}'. Expected YYYY-MM-DD.`);
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw createHttpError(400, 'INVALID_DATE', `Invalid calendar date '${rawDate}'.`);
  }
  return trimmed;
}

function isValidWhitelistEntry(data, requestedRole = 'faculty') {
  if (!data || typeof data !== 'object') return false;
  const hasMatchingRole = typeof data.role === 'string' && (data.role === requestedRole || (requestedRole === 'faculty' && data.role === 'teacher'));
  const isFacultyFallback = requestedRole === 'faculty' && !('role' in data) && data.authorized === true;
  const isNotRevoked = !('authorized' in data) || (typeof data.authorized === 'boolean' && data.authorized === true);
  return (hasMatchingRole || isFacultyFallback) && isNotRevoked;
}

function sanitizeOptionalString(value, maxLen, fieldLabel) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') {
    throw createHttpError(400, 'INVALID_FIELD', `${fieldLabel} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    throw createHttpError(400, 'INVALID_FIELD', `${fieldLabel} exceeds maximum length of ${maxLen} characters.`);
  }
  return trimmed;
}

function parseAndValidateRoster({ studentStatuses, records }) {
  const normalizedEntries = [];
  const seenUids = new Set();

  const addEntry = (rawUid, rawVal) => {
    if (typeof rawUid !== 'string') {
      throw createHttpError(400, 'INVALID_STUDENT_UID', 'Student UID must be a non-empty string.');
    }
    const studentUid = rawUid.trim();
    if (!studentUid || studentUid.length > 128) {
      throw createHttpError(400, 'INVALID_STUDENT_UID', 'Invalid student UID (empty or exceeds 128 characters).');
    }
    if (seenUids.has(studentUid)) {
      throw createHttpError(400, 'DUPLICATE_STUDENT_IDS', `Duplicate student UID '${studentUid}' in attendance payload.`);
    }
    seenUids.add(studentUid);

    const status = typeof rawVal === 'object' && rawVal !== null ? rawVal.status : rawVal;
    if (status !== 'Present' && status !== 'Absent') {
      throw createHttpError(
        400,
        'INVALID_STATUS',
        `Invalid attendance status for student '${studentUid}': "${status}". Must be "Present" or "Absent".`
      );
    }

    const name = typeof rawVal === 'object' && rawVal !== null
      ? sanitizeOptionalString(rawVal.name, 100, 'studentName')
      : '';
    const roll = typeof rawVal === 'object' && rawVal !== null
      ? sanitizeOptionalString(rawVal.roll, 50, 'studentRoll')
      : '';

    normalizedEntries.push({ studentUid, status, name, roll });
  };

  if (Array.isArray(records)) {
    for (const item of records) {
      if (!item || typeof item !== 'object') {
        throw createHttpError(400, 'INVALID_ROSTER', 'Each entry in records must be an object.');
      }
      addEntry(item.studentUid, item);
    }
  } else if (studentStatuses && typeof studentStatuses === 'object' && !Array.isArray(studentStatuses)) {
    for (const [uid, val] of Object.entries(studentStatuses)) {
      addEntry(uid, val);
    }
  } else {
    throw createHttpError(400, 'INVALID_ROSTER', 'Either studentStatuses object or records array is required.');
  }

  if (normalizedEntries.length === 0) {
    throw createHttpError(400, 'EMPTY_ROSTER', 'Attendance roster cannot be empty.');
  }

  if (normalizedEntries.length > MAX_BULK_ATTENDANCE_STUDENTS) {
    throw createHttpError(
      413,
      'ROSTER_TOO_LARGE',
      `Roster size (${normalizedEntries.length}) exceeds maximum permitted limit (${MAX_BULK_ATTENDANCE_STUDENTS}). Refusing to truncate.`
    );
  }

  return normalizedEntries;
}

function getDeptAliases(department) {
  const aliases = new Set([department]);
  const canonical = CANONICAL_DEPARTMENT_MAP[department];
  if (canonical) aliases.add(canonical);
  for (const [k, v] of Object.entries(CANONICAL_DEPARTMENT_MAP)) {
    if (isMatchingDepartment(k, department) || isMatchingDepartment(v, department)) {
      aliases.add(k);
      aliases.add(v);
    }
  }
  return [...aliases];
}

function areSessionCountersConsistent(sessionData) {
  if (!sessionData) return true;
  const p = sessionData.presentCount;
  const a = sessionData.absentCount;
  const t = sessionData.totalStudents;
  return (
    typeof p === 'number' && Number.isInteger(p) && p >= 0 &&
    typeof a === 'number' && Number.isInteger(a) && a >= 0 &&
    typeof t === 'number' && Number.isInteger(t) && t >= 0 &&
    p + a === t
  );
}

/**
 * Shared single-source-of-truth student eligibility predicate for BOTH
 * GET /api/attendance/roster and POST /api/attendance/bulk (rosterMode='complete').
 */
export function isStudentEligibleForClass(studentData, { institution, department, year, section }) {
  if (!studentData || typeof studentData !== 'object') return false;
  if (String(studentData.role || '').toLowerCase().trim() !== 'student') return false;
  if (String(studentData.status || '').toLowerCase().trim() !== 'active') return false;
  if (!isSameInstitution(studentData.institution, institution)) return false;
  if (!isMatchingDepartment(studentData.department, department)) return false;
  if (!studentData.year || !isMatchingYear(studentData.year, year)) return false;
  if (!studentData.section || !isMatchingSection(studentData.section, section)) return false;
  return true;
}

/**
 * Detects distinct active student UIDs sharing the same non-empty normalized email within
 * the trusted institution. Fails closed with 409 ROSTER_IDENTITY_CONFLICT without ever
 * exposing email addresses, names, or other personal information in errors or logs.
 *
 * - Identical UIDs appearing multiple times do NOT conflict (safely deduplicated by UID).
 * - Missing, null, empty, or whitespace emails are ignored and never collapsed.
 * - Cross-institution duplicate emails never conflict (filtered by scope.institution).
 * - Inactive/pending legacy profiles do not block an active student.
 */
export function assertNoDuplicateEmailUidConflict(docs, scope, { targetUids = null } = {}) {
  const emailToUids = new Map();
  for (const docSnap of docs) {
    const d = typeof docSnap.data === 'function' ? (docSnap.data() || {}) : (docSnap || {});
    if (String(d.role || '').toLowerCase().trim() !== 'student') continue;
    if (String(d.status || '').toLowerCase().trim() !== 'active') continue;
    if (!isSameInstitution(d.institution, scope.institution)) continue;

    const rawId = docSnap.id || d.uid || '';
    const uid = typeof d.uid === 'string' && d.uid.trim() ? d.uid.trim() : String(rawId).trim();
    if (!uid) continue;

    const normEmail = typeof d.email === 'string' ? d.email.trim().toLowerCase() : '';
    if (!normEmail) continue;

    let set = emailToUids.get(normEmail);
    if (!set) {
      set = new Set();
      emailToUids.set(normEmail, set);
    }
    set.add(uid);
  }

  let conflictGroupCount = 0;
  let affectedUidCount = 0;
  for (const uidSet of emailToUids.values()) {
    if (uidSet.size <= 1) continue;
    if (targetUids) {
      let touchesTarget = false;
      for (const uid of uidSet) {
        if (targetUids.has(uid)) {
          touchesTarget = true;
          break;
        }
      }
      if (!touchesTarget) continue;
    }
    conflictGroupCount++;
    affectedUidCount += uidSet.size;
  }

  if (conflictGroupCount > 0) {
    throw createHttpError(
      409,
      'ROSTER_IDENTITY_CONFLICT',
      `Conflict: ${conflictGroupCount} ambiguous student identity group(s) detected across ${affectedUidCount} active student profiles sharing an email address. Attendance cannot be loaded or saved until duplicate profiles are resolved.`,
      { conflictGroupCount, affectedUidCount }
    );
  }
}

/**
 * Selects eligible class students from a Firestore QuerySnapshot using canonical UID as the
 * primary identity, returning minimum attendance-required fields only (no email/PII).
 *
 * - Identical UID entries are safely deduplicated.
 * - Distinct active UIDs sharing the same non-empty normalized email within the trusted
 *   institution fail closed with 409 ROSTER_IDENTITY_CONFLICT (never guessed by name/doc/date).
 * - Missing, empty, null, or whitespace emails never cause students to be collapsed.
 */
export function selectEligibleClassStudents(snapshot, scope) {
  const allDocs = [];
  const candidates = [];
  snapshot.forEach((docSnap) => {
    allDocs.push(docSnap);
    const d = docSnap.data() || {};
    if (!isStudentEligibleForClass(d, scope)) return;
    const uid = typeof d.uid === 'string' && d.uid.trim() ? d.uid.trim() : docSnap.id;
    const name = typeof d.name === 'string' && d.name.trim()
      ? d.name.trim()
      : 'Student';
    const roll = typeof d.roll === 'string' && d.roll.trim()
      ? d.roll.trim()
      : uid.substring(0, 8);
    candidates.push({
      id: docSnap.id,
      uid,
      name,
      roll,
      department: d.department || scope.department,
      year: d.year || scope.year,
      section: d.section || scope.section,
      institution: normalizeInstitution(d.institution) || scope.institution
    });
  });

  // Deduplicate genuinely identical UID entries safely
  candidates.sort((a, b) => {
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) return nameCmp;
    return a.id.localeCompare(b.id);
  });

  const unique = [];
  const seenUids = new Set();
  for (const item of candidates) {
    if (seenUids.has(item.uid)) continue;
    seenUids.add(item.uid);
    unique.push(item);
  }

  // Fail closed if ANY eligible student UID shares a normalized email with another active UID
  // in the same trusted institution (no email/PII leaked in error).
  if (seenUids.size > 0) {
    assertNoDuplicateEmailUidConflict(allDocs, scope, { targetUids: seenUids });
  }

  return unique;
}

/**
 * Shared fail-closed faculty & allocation authorization check used by BOTH
 * GET /api/attendance/roster and POST /api/attendance/bulk.
 * Pass `transaction` when running inside a Firestore transaction.
 */
async function verifyFacultyClassAccess(db, {
  transaction = null,
  callerUid,
  callerEmail = '',
  requestedInstitution,
  department,
  year,
  section
}) {
  const readDoc = (ref) => (transaction ? transaction.get(ref) : ref.get());

  // 1. Authoritative caller profile read
  const userSnap = await readDoc(db.collection('users').doc(callerUid));
  if (!userSnap.exists) {
    throw createHttpError(403, 'USER_NOT_FOUND', 'Forbidden: User profile not found.');
  }
  const facultyData = userSnap.data() || {};
  if (!isAccountActive(facultyData)) {
    throw createHttpError(403, 'ACCOUNT_INACTIVE', 'Forbidden: Account is pending approval or inactive.');
  }
  const role = String(facultyData.role || '').toLowerCase().trim();
  if (role !== 'faculty' && role !== 'teacher') {
    throw createHttpError(403, 'FORBIDDEN_ROLE', 'Forbidden: Only active authorized faculty members can access class attendance.');
  }

  const trustedInstitution = normalizeInstitution(facultyData.institution);
  if (!trustedInstitution) {
    throw createHttpError(403, 'MISSING_INSTITUTION', 'Forbidden: Authenticated faculty profile is missing a valid institution.');
  }
  if (requestedInstitution !== undefined && requestedInstitution !== null && String(requestedInstitution).trim() !== '') {
    if (!isSameInstitution(trustedInstitution, requestedInstitution)) {
      throw createHttpError(403, 'FORBIDDEN_INSTITUTION', 'Forbidden: Requested institution does not match your authenticated institution.');
    }
  }

  // 2. Staff whitelist + candidate allocation reads
  const emailLower = String(facultyData.email || callerEmail || '').toLowerCase().trim();
  const candidateAllocIds = new Set([
    `${callerUid}_${department}_${year}_${section}`,
    `${callerUid}_${year}_${section}`
  ]);
  for (const alias of getDeptAliases(department)) {
    candidateAllocIds.add(`${callerUid}_${alias}_${year}_${section}`);
  }
  const allocRefs = [...candidateAllocIds].map((id) => db.collection('teacher_allocations').doc(id));

  const [staffSnap, roleSnap, ...allocSnaps] = await Promise.all([
    emailLower ? readDoc(db.collection('authorized_staff').doc(emailLower)) : Promise.resolve({ exists: false }),
    emailLower ? readDoc(db.collection('authorized_roles').doc(emailLower)) : Promise.resolve({ exists: false }),
    ...allocRefs.map((r) => readDoc(r))
  ]);

  const whitelisted =
    (staffSnap.exists && isValidWhitelistEntry(staffSnap.data(), 'faculty')) ||
    (roleSnap.exists && isValidWhitelistEntry(roleSnap.data(), 'faculty'));
  if (!whitelisted) {
    throw createHttpError(403, 'STAFF_NOT_AUTHORIZED', 'Forbidden: Faculty account is not in the authorized staff whitelist.');
  }

  let allocated = false;
  for (const snap of allocSnaps) {
    if (!snap.exists) continue;
    const d = snap.data() || {};
    if (!isAllocationActive(d)) continue;
    if (d.teacherUid !== callerUid) continue;
    if (!isSameInstitution(d.institution, trustedInstitution)) continue;
    const allocDept = d.department || facultyData.department;
    if (!isMatchingDepartment(allocDept, department)) continue;
    if (!isMatchingYear(d.year, year)) continue;
    if (!isMatchingSection(d.section, section)) continue;
    allocated = true;
    break;
  }
  if (!allocated) {
    // Profile-level match mirroring firestore.rules isFacultyAuthorizedForClass
    if (
      facultyData.year && isMatchingYear(facultyData.year, year) &&
      facultyData.section && isMatchingSection(facultyData.section, section) &&
      isMatchingDepartment(facultyData.department, department) &&
      isSameInstitution(facultyData.institution, trustedInstitution)
    ) {
      allocated = true;
    }
  }
  if (!allocated) {
    throw createHttpError(
      403,
      'UNAUTHORIZED_ALLOCATION',
      `Forbidden: Faculty member lacks an active authorized allocation for ${department} • ${year} • ${section}.`
    );
  }

  return { facultyData, trustedInstitution };
}

export class AttendanceBulkService {
  constructor() {
    this.customDb = null;
  }

  setTestDb(mockDb = null) {
    const isTestEnv = process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true';
    if (!isTestEnv) {
      throw new Error('SECURITY VIOLATION: setTestDb can only be called in test environment.');
    }
    this.customDb = mockDb;
  }

  getDb() {
    if (this.customDb) return this.customDb;
    const db = getAdminFirestore();
    if (!db) {
      throw createHttpError(503, 'DATABASE_UNAVAILABLE', 'Database is unavailable. Attendance save failed closed.');
    }
    return db;
  }

  /**
   * Returns the authoritative eligible student roster for an authorized faculty class.
   * Uses the exact same authorization checks and eligibility/deduplication rules as
   * POST /api/attendance/bulk (rosterMode='complete'), so legacy stored department aliases
   * (e.g., 'CSE AI' vs 'Computer Science') remain 100% consistent without loosening
   * firestore.rules.
   *
   * Returns minimal attendance fields only (no email, phone, credentials, or extra fields).
   */
  async getAttendanceRoster({
    callerUid,
    callerEmail = '',
    institution: requestedInstitution,
    department: rawDepartment,
    year: rawYear,
    section: rawSection
  }) {
    if (!callerUid || typeof callerUid !== 'string' || !callerUid.trim()) {
      throw createHttpError(401, 'UNAUTHORIZED', 'Unauthorized: User identity could not be verified.');
    }

    const department = sanitizeOptionalString(rawDepartment, 100, 'department');
    const year = sanitizeOptionalString(rawYear, 50, 'year');
    const section = sanitizeOptionalString(rawSection, 50, 'section');
    const cleanReqInst = requestedInstitution === undefined || requestedInstitution === null || requestedInstitution === ''
      ? undefined
      : sanitizeOptionalString(requestedInstitution, 100, 'institution');

    if (!department || !year || !section) {
      throw createHttpError(400, 'MISSING_CLASS_SCOPE', 'department, year, and section query parameters are required.');
    }

    const db = this.getDb();
    const { trustedInstitution } = await verifyFacultyClassAccess(db, {
      callerUid,
      callerEmail,
      requestedInstitution: cleanReqInst,
      department,
      year,
      section
    });

    // Scoped to authenticated institution + active student population only (never scans all users)
    const classStudentsSnap = await db.collection('users')
      .where('role', '==', 'student')
      .where('status', '==', 'active')
      .where('institution', '==', trustedInstitution)
      .get();

    const students = selectEligibleClassStudents(classStudentsSnap, {
      institution: trustedInstitution,
      department,
      year,
      section
    });

    return {
      students,
      institution: trustedInstitution,
      department,
      year,
      section,
      count: students.length
    };
  }

  /**
   * Atomically verifies authorization, concurrency version, roster completeness (when requested),
   * and writes all attendance records + session metadata inside ONE Firestore transaction.
   */
  async saveBulkAttendance({
    callerUid,
    callerEmail = '',
    sessionInfo,
    studentStatuses,
    records,
    expectedUpdatedAt,
    expectedExists,
    rosterMode = 'partial'
  }) {
    if (!callerUid || typeof callerUid !== 'string' || !callerUid.trim()) {
      throw createHttpError(401, 'UNAUTHORIZED', 'Unauthorized: User identity could not be verified.');
    }
    if (!sessionInfo || typeof sessionInfo !== 'object') {
      throw createHttpError(400, 'MISSING_SESSION_INFO', 'sessionInfo object is required.');
    }

    const department = sanitizeOptionalString(sessionInfo.department, 100, 'department');
    const year = sanitizeOptionalString(sessionInfo.year, 50, 'year');
    const section = sanitizeOptionalString(sessionInfo.section, 50, 'section');
    const subject = sanitizeOptionalString(sessionInfo.subject, 100, 'subject');
    if (!department || !year || !section) {
      throw createHttpError(400, 'MISSING_CLASS_SCOPE', 'department, year, and section are required.');
    }

    if (rosterMode !== 'partial' && rosterMode !== 'complete') {
      throw createHttpError(400, 'INVALID_ROSTER_MODE', `Invalid rosterMode '${rosterMode}'. Expected 'complete' or 'partial'.`);
    }

    const date = validateAttendanceDate(sessionInfo.date);
    const periodNumber = normalizeTeachingPeriod(sessionInfo.period);
    const roster = parseAndValidateRoster({ studentStatuses, records });

    const hasExpectedUpdatedAtProp = expectedUpdatedAt !== undefined && expectedUpdatedAt !== null && expectedUpdatedAt !== '';
    let expectedVersion = null;
    if (hasExpectedUpdatedAtProp) {
      expectedVersion = String(expectedUpdatedAt).trim();
      if (Number.isNaN(Date.parse(expectedVersion))) {
        throw createHttpError(400, 'INVALID_EXPECTED_UPDATED_AT', 'expectedUpdatedAt must be a valid ISO-8601 timestamp.');
      }
    }
    const explicitExpectNew = expectedExists === false || expectedUpdatedAt === null;

    const db = this.getDb();

    // Perform ALL authorization, whitelist, allocation, subject, roster, and concurrency reads
    // INSIDE the Firestore transaction so mid-save revocations cannot permit unauthorized writes.
    const txResult = await db.runTransaction(async (transaction) => {
      // 1-2. Shared authoritative profile, institution, whitelist, and allocation check INSIDE transaction
      const { trustedInstitution } = await verifyFacultyClassAccess(db, {
        transaction,
        callerUid,
        callerEmail,
        requestedInstitution: sessionInfo.institution,
        department,
        year,
        section
      });

      // 3. Optional subject validation INSIDE transaction (when supplied)
      if (subject) {
        const subjectsSnap = await transaction.get(
          db.collection('subjects').where('institution', '==', trustedInstitution)
        );
        const matchedSubject = subjectsSnap.docs.find((dSnap) => {
          const d = dSnap.data() || {};
          return (
            (d.name && String(d.name).trim().toLowerCase() === subject.toLowerCase()) ||
            (d.code && String(d.code).trim().toUpperCase() === subject.toUpperCase())
          );
        });
        if (matchedSubject) {
          const sData = matchedSubject.data() || {};
          if (!isMatchingDepartment(sData.department, department) || !isMatchingYear(sData.year, year)) {
            throw createHttpError(
              403,
              'UNAUTHORIZED_SUBJECT',
              `Forbidden: Subject '${subject}' does not belong to ${department} ${year}.`
            );
          }
          const assignSnap = await transaction.get(
            db.collection('teacher_subject_assignments')
              .where('subjectId', '==', matchedSubject.id)
              .where('status', '==', 'active')
          );
          if (!assignSnap.empty) {
            const isAssigned = assignSnap.docs.some((dSnap) => {
              const d = dSnap.data() || {};
              return d.teacherUid === callerUid && isSameInstitution(d.institution, trustedInstitution);
            });
            if (!isAssigned) {
              throw createHttpError(
                403,
                'UNAUTHORIZED_SUBJECT',
                `Forbidden: You are not assigned to teach subject '${subject}'.`
              );
            }
          }
        }
      }

      const sessionId = generateAttendanceSessionId({
        institution: trustedInstitution,
        department,
        year,
        section,
        date,
        period: periodNumber
      });
      const sessionRef = db.collection('attendance_sessions').doc(sessionId);
      const recordsQuery = db.collection('attendance_records').where('sessionId', '==', sessionId);
      const studentRefs = roster.map((entry) => db.collection('users').doc(entry.studentUid));

      // 4. Read session + existing session records + every submitted student + active institution students inside tx
      //    (Single batched scoped query — zero N+1 or per-student Auth lookups; verifies identity uniqueness too.)
      const [sessionSnap, existingRecordsSnap, studentSnaps, classStudentsSnap] = await Promise.all([
        transaction.get(sessionRef),
        transaction.get(recordsQuery),
        transaction.getAll(...studentRefs),
        transaction.get(
          db.collection('users')
            .where('role', '==', 'student')
            .where('status', '==', 'active')
            .where('institution', '==', trustedInstitution)
        )
      ]);

      const existingSession = sessionSnap.exists ? (sessionSnap.data() || {}) : null;

      // 5. Strict optimistic concurrency enforcement (never permit omitting token to overwrite existing session)
      if (existingSession) {
        if (
          !isSameInstitution(existingSession.institution, trustedInstitution) ||
          !isMatchingDepartment(existingSession.department, department) ||
          !isMatchingYear(existingSession.year, year) ||
          !isMatchingSection(existingSession.section, section) ||
          String(existingSession.date || '').trim() !== date ||
          Number(existingSession.period) !== periodNumber
        ) {
          throw createHttpError(
            409,
            'SESSION_SCOPE_MISMATCH',
            'Conflict: Existing attendance session scope does not match the requested class, date, or period.'
          );
        }

        if (explicitExpectNew) {
          throw createHttpError(
            409,
            'ATTENDANCE_CONFLICT',
            'Conflict: Attendance for this session was already saved by another user or tab. Please reload the latest attendance before saving.'
          );
        }
        if (!expectedVersion) {
          throw createHttpError(
            409,
            'MISSING_CONCURRENCY_TOKEN',
            'Conflict: Existing session requires expectedUpdatedAt to prevent overwriting newer attendance. Please reload and try again.'
          );
        }
        // Exact string match against monotonic ISO timestamp (immune to same-ms edits)
        if (String(existingSession.markedAt || '').trim() !== expectedVersion) {
          throw createHttpError(
            409,
            'ATTENDANCE_CONFLICT',
            'Conflict: Attendance for this session was modified more recently. Please reload the latest attendance before saving.'
          );
        }
      } else if (expectedVersion) {
        // Caller expected an existing version, but session does not exist anymore
        throw createHttpError(
          409,
          'ATTENDANCE_CONFLICT',
          'Conflict: Expected existing attendance session was not found. Please reload and try again.'
        );
      }

      // 6. Verify EVERY submitted student against authoritative users/{uid} at commit time
      const submittedUidSet = new Set();
      for (let i = 0; i < roster.length; i++) {
        const entry = roster[i];
        submittedUidSet.add(entry.studentUid);
        const sSnap = studentSnaps[i];
        if (!sSnap || !sSnap.exists) {
          throw createHttpError(
            403,
            'STUDENT_OUT_OF_SCOPE',
            `Forbidden: Student '${entry.studentUid}' does not exist.`,
            { failedStudentUid: entry.studentUid }
          );
        }
        const sData = sSnap.data() || {};
        if (String(sData.role || '').toLowerCase().trim() !== 'student') {
          throw createHttpError(
            403,
            'STUDENT_OUT_OF_SCOPE',
            `Forbidden: User '${entry.studentUid}' is not a student.`,
            { failedStudentUid: entry.studentUid }
          );
        }
        if (String(sData.status || '').toLowerCase().trim() !== 'active') {
          throw createHttpError(
            403,
            'STUDENT_OUT_OF_SCOPE',
            `Forbidden: Student '${entry.studentUid}' is not active.`,
            { failedStudentUid: entry.studentUid }
          );
        }
        if (!isSameInstitution(sData.institution, trustedInstitution)) {
          throw createHttpError(
            403,
            'STUDENT_OUT_OF_SCOPE',
            `Forbidden: Student '${entry.studentUid}' does not belong to institution '${trustedInstitution}'.`,
            { failedStudentUid: entry.studentUid }
          );
        }
        if (!isMatchingDepartment(sData.department, department)) {
          throw createHttpError(
            403,
            'STUDENT_OUT_OF_SCOPE',
            `Forbidden: Student '${entry.studentUid}' does not belong to department '${department}'.`,
            { failedStudentUid: entry.studentUid }
          );
        }
        if (sData.year && !isMatchingYear(sData.year, year)) {
          throw createHttpError(
            403,
            'STUDENT_OUT_OF_SCOPE',
            `Forbidden: Student '${entry.studentUid}' does not belong to year '${year}'.`,
            { failedStudentUid: entry.studentUid }
          );
        }
        if (sData.section && !isMatchingSection(sData.section, section)) {
          throw createHttpError(
            403,
            'STUDENT_OUT_OF_SCOPE',
            `Forbidden: Student '${entry.studentUid}' does not belong to section '${section}'.`,
            { failedStudentUid: entry.studentUid }
          );
        }
      }

      // 7. Identity uniqueness & complete-roster verification (shared with GET /api/attendance/roster)
      //    - On BOTH 'complete' and 'partial', fails closed (409 ROSTER_IDENTITY_CONFLICT) if any
      //      targeted student UID shares a normalized email with another active UID in the same institution.
      //    - On 'complete', also fails closed (409 ROSTER_OUTDATED) if any eligible student UID is omitted.
      let missingActiveCount = 0;
      let activeClassCount = null;
      const scopeObj = {
        institution: trustedInstitution,
        department,
        year,
        section
      };
      if (rosterMode === 'complete') {
        const eligibleStudents = selectEligibleClassStudents(classStudentsSnap, scopeObj);
        const missingUids = eligibleStudents
          .filter((st) => !submittedUidSet.has(st.id) && !submittedUidSet.has(st.uid))
          .map((st) => st.uid);
        activeClassCount = eligibleStudents.length;
        missingActiveCount = missingUids.length;
        if (missingActiveCount > 0) {
          throw createHttpError(
            409,
            'ROSTER_OUTDATED',
            `Conflict: ${missingActiveCount} active student(s) in this class are missing from your submitted roster (a student may have been approved or added). Please reload the roster before saving.`,
            { missingActiveCount, activeClassCount }
          );
        }
      } else {
        assertNoDuplicateEmailUidConflict(classStudentsSnap.docs, scopeObj, { targetUids: submittedUidSet });
      }

      // 8. Build authoritative status map from ALL persisted session records
      const authoritativeStatuses = new Map();
      const existingRecordDocs = new Map();
      existingRecordsSnap.forEach((docSnap) => {
        const d = docSnap.data() || {};
        existingRecordDocs.set(docSnap.id, d);
        if (d.studentUid && (d.status === 'Present' || d.status === 'Absent')) {
          authoritativeStatuses.set(d.studentUid, d.status);
        }
      });

      let previousTotalsConsistent = true;
      if (existingSession) {
        previousTotalsConsistent =
          areSessionCountersConsistent(existingSession) &&
          Number(existingSession.totalStudents) === authoritativeStatuses.size;
      }

      // Merge incoming updates without deleting historical student records already in the session
      for (const entry of roster) {
        authoritativeStatuses.set(entry.studentUid, entry.status);
      }

      let presentCount = 0;
      let absentCount = 0;
      for (const st of authoritativeStatuses.values()) {
        if (st === 'Present') presentCount++;
        else if (st === 'Absent') absentCount++;
      }
      const totalStudents = presentCount + absentCount;

      const markedAt = nextMonotonicIsoTimestamp(existingSession?.markedAt);

      // 9. Write all attendance records and session metadata atomically
      for (const entry of roster) {
        const recordId = `${sessionId}_${entry.studentUid}`;
        const recordRef = db.collection('attendance_records').doc(recordId);
        const existingRec = existingRecordDocs.get(recordId);

        if (existingRec) {
          transaction.update(recordRef, {
            status: entry.status,
            markedBy: callerUid,
            markedAt
          });
        } else {
          const payload = {
            sessionId,
            institution: trustedInstitution,
            department,
            year,
            section,
            date,
            period: periodNumber,
            studentUid: entry.studentUid,
            status: entry.status,
            markedBy: callerUid,
            markedAt
          };
          if (entry.name) payload.studentName = entry.name;
          if (entry.roll) payload.studentRoll = entry.roll;
          if (subject) payload.subject = subject;
          transaction.set(recordRef, payload);
        }
      }

      if (existingSession) {
        const sessionUpdate = {
          presentCount,
          absentCount,
          totalStudents,
          markedAt
        };
        if (subject) sessionUpdate.subject = subject;
        transaction.update(sessionRef, sessionUpdate);
      } else {
        const sessionCreate = {
          sessionId,
          institution: trustedInstitution,
          department,
          year,
          section,
          date,
          period: periodNumber,
          markedBy: callerUid,
          markedAt,
          presentCount,
          absentCount,
          totalStudents
        };
        if (subject) sessionCreate.subject = subject;
        transaction.set(sessionRef, sessionCreate);
      }

      return {
        sessionId,
        presentCount,
        absentCount,
        totalStudents,
        recordCount: roster.length,
        period: periodNumber,
        date,
        markedAt,
        previousTotalsConsistent,
        rosterMode,
        ...(activeClassCount !== null ? { activeClassCount, missingActiveCount } : {})
      };
    });

    return txResult;
  }
}

export const attendanceBulkService = new AttendanceBulkService();
export default attendanceBulkService;
