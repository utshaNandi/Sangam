import crypto from 'node:crypto';
import { getAdminFirestore } from '../config/firebaseAdmin.js';
import { googleDriveService } from './googleDriveService.js';
import { driveSyncCache } from './driveSyncCache.js';
import {
  normalizeInstitution,
  isSameInstitution,
  assertSameInstitution,
  isMatchingDepartment,
  isMatchingSection,
  isMatchingYear
} from '../utils/academicMatchers.js';
import { assertAccountActive, isAccountActive, assertStaffPreAuthorized, isAllocationAuthorizedForScope } from '../utils/accountAuthz.js';

/**
 * Formats the canonical Google Drive folder name for an academic subject.
 * Pattern: `[SUBJECT_CODE] Subject Name`, omitting code prefix when no code exists.
 *
 * @param {object} subject
 * @param {string} subject.name
 * @param {string} [subject.code]
 * @returns {string}
 */
export function formatSubjectFolderName(subject) {
  if (!subject) return '';
  const name = (subject.name || '').trim();
  const code = (subject.code || '').trim().toUpperCase();
  if (code) {
    return `[${code}] ${name}`.trim();
  }
  return name;
}

/**
 * SubjectService
 *
 * Manages academic curriculum subjects and teacher-subject assignments.
 *
 * Core Guarantees:
 * 1. Authority Verification: Only verified Directors/Admins may create or delete subjects,
 *    or assign teachers to subjects within their authorized institution.
 * 2. Academic Scope Uniqueness: Prevents duplicate subjects with same name or code
 *    within the same institution, department, and academic year.
 * 3. Safe Deletion: Prevents subject deletion if the subject is currently assigned to
 *    faculty or has associated study materials.
 * 4. Pre-allocation Verification: Assigning a teacher to a subject strictly requires
 *    an existing active class allocation in `teacher_allocations` for that academic scope.
 * 5. Compatible Data Model: Uses dedicated collections `subjects` and `teacher_subject_assignments`
 *    leaving `teacher_allocations` and client Firestore rules 100% backward compatible.
 * 6. Automated Drive Subfolder Sync: Automatically provisions private subject subfolders
 *    inside the teacher's 'Sangam Coursework' Drive root folder upon assignment, deduplicating
 *    and deferring safely if Drive is not yet connected.
 */
export const MANAGED_SUBFOLDER_NAMES = Object.freeze({
  ASSIGNMENT: 'Assignment',
  STUDY_MATERIALS: 'Study Materials'
});

export class SubjectService {
  constructor() {
    this.customDb = null;
    this.customDriveService = null;
    this.subjectFolderLocks = new Map();
    this.managedSubfolderLocks = new Map();
    this.ensureTeacherLocks = new Map();
  }

  getDb() {
    if (this.customDb) {
      return this.customDb;
    }
    const db = getAdminFirestore();
    if (!db) {
      throw new Error('Database is unavailable. Subject operation failed closed.');
    }
    return db;
  }

  getDriveService() {
    return this.customDriveService || googleDriveService;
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
   * Test-only helper to inject a mock Drive service.
   * Strictly forbidden and fails closed in production.
   */
  setTestDriveService(mockDrive) {
    const isTestEnv = (process.env.NODE_ENV === 'test' || process.env.TEST_MODE === 'true');
    if (!isTestEnv) {
      throw new Error('SECURITY VIOLATION: setTestDriveService can only be called in test environment.');
    }
    this.customDriveService = mockDrive;
  }

  /**
   * Loads and validates user profile from Firestore.
   * Enforces that the account exists and is active.
   *
   * @param {string} userId - Authenticated Firebase UID.
   * @returns {Promise<object>} Validated user profile.
   */
  async getValidatedUserProfile(userId) {
    if (!userId || typeof userId !== 'string' || !userId.trim()) {
      const err = new Error('Unauthorized: User identity could not be verified.');
      err.statusCode = 401;
      err.code = 'UNAUTHORIZED';
      throw err;
    }

    const db = this.getDb();
    const userSnap = await db.collection('users').doc(userId.trim()).get();

    if (!userSnap.exists) {
      const err = new Error('Forbidden: User profile not found.');
      err.statusCode = 403;
      err.code = 'USER_NOT_FOUND';
      throw err;
    }

    const userData = userSnap.data() || {};
    assertAccountActive(userData);

    const normRole = String(userData.role || '').trim().toLowerCase();
    if (normRole === 'faculty' || normRole === 'teacher' || normRole === 'director' || normRole === 'admin') {
      await assertStaffPreAuthorized({
        db,
        email: userData.email,
        requestedRole: (normRole === 'director' || normRole === 'admin') ? 'director' : 'faculty'
      });
    }

    return {
      uid: userId.trim(),
      ...userData
    };
  }

  // ---------------------------------------------------------------------------
  // SUBJECT CRUD
  // ---------------------------------------------------------------------------

  /**
   * Creates a new academic subject.
   * Only accessible by authorized Directors or Admins.
   *
   * @param {object} params
   * @param {string} params.callerUid - Authenticated Director UID
   * @param {string} params.name - Subject display name (e.g. "Data Structures")
   * @param {string} [params.code] - Subject code (e.g. "CS301")
   * @param {string} params.department - Branch/Department name (e.g. "CSE AI")
   * @param {string} params.year - Academic year (e.g. "2nd Year")
   * @param {string} [params.institution] - Institution name (e.g. "UEMK")
   * @param {string} [params.description] - Optional subject description/syllabus
   * @returns {Promise<object>} Created subject record
   */
  async createSubject({
    callerUid,
    name,
    code = '',
    department,
    year,
    institution = null,
    description = ''
  }) {
    const caller = await this.getValidatedUserProfile(callerUid);
    const role = (caller.role || '').toLowerCase();

    if (role !== 'director' && role !== 'admin') {
      const err = new Error('Forbidden: Only Directors or Admins can create subjects.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_ROLE';
      throw err;
    }

    const targetInstitution = normalizeInstitution(caller.institution);
    if (!targetInstitution) {
      const err = new Error('Forbidden: Director profile is missing a valid institution assignment.');
      err.statusCode = 403;
      err.code = 'MISSING_INSTITUTION';
      throw err;
    }
    if (institution && !isSameInstitution(targetInstitution, institution)) {
      const err = new Error('Forbidden: Cannot create subject in another institution.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_INSTITUTION';
      throw err;
    }

    // 1. Validate Subject Name
    if (!name || typeof name !== 'string' || !name.trim()) {
      const err = new Error('Subject name is required.');
      err.statusCode = 400;
      err.code = 'INVALID_SUBJECT_NAME';
      throw err;
    }
    const cleanName = name.trim();
    if (cleanName.length < 2 || cleanName.length > 100) {
      const err = new Error('Subject name must be between 2 and 100 characters.');
      err.statusCode = 400;
      err.code = 'INVALID_SUBJECT_NAME';
      throw err;
    }

    // 2. Validate Department
    if (!department || typeof department !== 'string' || !department.trim()) {
      const err = new Error('Department is required.');
      err.statusCode = 400;
      err.code = 'INVALID_DEPARTMENT';
      throw err;
    }
    const cleanDept = department.trim();

    // 3. Validate Year
    if (!year || typeof year !== 'string' || !year.trim()) {
      const err = new Error('Academic year is required.');
      err.statusCode = 400;
      err.code = 'INVALID_YEAR';
      throw err;
    }
    const cleanYear = year.trim();

    // 4. Sanitize Code
    const cleanCode = code && typeof code === 'string' && code.trim()
      ? code.trim().toUpperCase()
      : '';

    const db = this.getDb();

    // 5. Duplicate Check within identical academic scope
    const existingSnap = await db.collection('subjects')
      .where('institution', '==', targetInstitution)
      .get();

    const normalizedNewName = cleanName.toLowerCase();
    const isDuplicate = existingSnap.docs.some(doc => {
      const d = doc.data();
      const sameDept = isMatchingDepartment(d.department, cleanDept);
      const sameYear = isMatchingYear(d.year, cleanYear);
      if (!sameDept || !sameYear) return false;

      const sameName = (d.name || '').trim().toLowerCase() === normalizedNewName;
      const sameCode = cleanCode && d.code && String(d.code).trim().toUpperCase() === cleanCode;
      return sameName || sameCode;
    });

    if (isDuplicate) {
      const err = new Error(
        `A subject with name "${cleanName}"${cleanCode ? ` or code "${cleanCode}"` : ''} already exists in ${cleanDept} ${cleanYear}.`
      );
      err.statusCode = 409;
      err.code = 'SUBJECT_ALREADY_EXISTS';
      throw err;
    }

    const subjectId = `sub_${crypto.randomUUID ? crypto.randomUUID() : (Date.now() + '_' + crypto.randomBytes(4).toString('hex'))}`;
    const nowIso = new Date().toISOString();

    const subjectRecord = {
      id: subjectId,
      name: cleanName,
      code: cleanCode,
      institution: targetInstitution,
      department: cleanDept,
      year: cleanYear,
      description: typeof description === 'string' ? description.trim() : '',
      createdBy: callerUid,
      createdAt: nowIso,
      updatedAt: nowIso
    };

    await db.collection('subjects').doc(subjectId).set(subjectRecord);
    return subjectRecord;
  }

  /**
   * Updates an existing academic subject's metadata.
   * Only accessible by authorized Directors or Admins.
   * Modifies: name, code, description.
   * Preserves: id, institution, department, year, createdBy, createdAt.
   *
   * @param {object} params
   * @param {string} params.callerUid - Authenticated Director UID
   * @param {string} params.subjectId - Target subject ID
   * @param {string} params.name - Updated subject name
   * @param {string} [params.code] - Updated subject code
   * @param {string} [params.description] - Updated syllabus description
   * @returns {Promise<object>} Updated subject record
   */
  async updateSubject({
    callerUid,
    subjectId,
    name,
    code,
    description
  }) {
    const caller = await this.getValidatedUserProfile(callerUid);
    const role = (caller.role || '').toLowerCase();

    if (role !== 'director' && role !== 'admin') {
      const err = new Error('Forbidden: Only Directors or Admins can edit subjects.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_ROLE';
      throw err;
    }

    if (!subjectId || typeof subjectId !== 'string' || !subjectId.trim()) {
      const err = new Error('subjectId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }

    const cleanSubjectId = subjectId.trim();
    const db = this.getDb();

    // 1. Fetch current subject document
    const subjectSnap = await db.collection('subjects').doc(cleanSubjectId).get();
    if (!subjectSnap.exists) {
      const err = new Error(`Subject with ID '${cleanSubjectId}' not found.`);
      err.statusCode = 404;
      err.code = 'SUBJECT_NOT_FOUND';
      throw err;
    }

    const existingSubject = subjectSnap.data();

    // Scope / Institution Boundary Check (fail-closed)
    assertSameInstitution(
      caller.institution,
      existingSubject.institution,
      'Forbidden: Cannot modify subject in another institution.'
    );

    // 2. Validate Name
    if (!name || typeof name !== 'string' || !name.trim()) {
      const err = new Error('Subject name is required.');
      err.statusCode = 400;
      err.code = 'INVALID_SUBJECT_NAME';
      throw err;
    }
    const cleanName = name.trim();
    if (cleanName.length < 2 || cleanName.length > 100) {
      const err = new Error('Subject name must be between 2 and 100 characters.');
      err.statusCode = 400;
      err.code = 'INVALID_SUBJECT_NAME';
      throw err;
    }

    // 3. Sanitize Code
    const cleanCode = code && typeof code === 'string' && code.trim()
      ? code.trim().toUpperCase()
      : (code === '' ? '' : (existingSubject.code || ''));

    // 4. Duplicate Check (excluding current subject itself)
    const allSubjectsSnap = await db.collection('subjects')
      .where('institution', '==', existingSubject.institution)
      .get();

    const normalizedNewName = cleanName.toLowerCase();
    const isDuplicate = allSubjectsSnap.docs.some(doc => {
      if (doc.id === cleanSubjectId) return false; // Exclude current subject
      const d = doc.data();
      const sameDept = isMatchingDepartment(d.department, existingSubject.department);
      const sameYear = isMatchingYear(d.year, existingSubject.year);
      if (!sameDept || !sameYear) return false;

      const sameName = (d.name || '').trim().toLowerCase() === normalizedNewName;
      const sameCode = cleanCode && d.code && String(d.code).trim().toUpperCase() === cleanCode;
      return sameName || sameCode;
    });

    if (isDuplicate) {
      const err = new Error(
        `A subject with name "${cleanName}"${cleanCode ? ` or code "${cleanCode}"` : ''} already exists in ${existingSubject.department} ${existingSubject.year}.`
      );
      err.statusCode = 409;
      err.code = 'SUBJECT_ALREADY_EXISTS';
      throw err;
    }

    const nowIso = new Date().toISOString();
    const cleanDesc = description !== undefined
      ? (typeof description === 'string' ? description.trim() : '')
      : (existingSubject.description || '');

    const updatedRecord = {
      ...existingSubject,
      name: cleanName,
      code: cleanCode,
      description: cleanDesc,
      updatedAt: nowIso,
      updatedBy: callerUid
    };

    await db.collection('subjects').doc(cleanSubjectId).set(updatedRecord);

    // If subject name or code changed, sync cached subjectName/subjectCode in teacher_subject_assignments & faculty_subject_folders
    if (existingSubject.name !== cleanName || existingSubject.code !== cleanCode) {
      const newFolderName = formatSubjectFolderName({ name: cleanName, code: cleanCode });

      try {
        const assignSnap = await db.collection('teacher_subject_assignments')
          .where('subjectId', '==', cleanSubjectId)
          .get();

        for (const doc of assignSnap.docs) {
          const aData = doc.data();
          await db.collection('teacher_subject_assignments').doc(doc.id).set({
            ...aData,
            subjectName: cleanName,
            subjectCode: cleanCode,
            driveFolderName: newFolderName,
            updatedAt: nowIso
          });
        }
      } catch (assignSyncErr) {
        console.warn('[SubjectService] Warning updating assignments cache:', assignSyncErr);
      }

      // Sync faculty_subject_folders and safely rename in Drive without duplicating folder ID
      try {
        const foldersSnap = await db.collection('faculty_subject_folders')
          .where('subjectId', '==', cleanSubjectId)
          .get();

        const driveService = this.getDriveService();

        for (const fDoc of foldersSnap.docs) {
          const fData = fDoc.data();
          if (fData.driveFolderId && fData.status !== 'revoked') {
            try {
              const accessToken = await driveService.getValidAccessToken(fData.teacherUid);
              if (accessToken) {
                await driveService.updateDriveFileName(fData.driveFolderId, newFolderName, accessToken);
              }
            } catch (renameDriveErr) {
              // Non-fatal if teacher is disconnected/offline; will sync on next active verification
              console.warn(`[SubjectService] Could not rename Drive folder ${fData.driveFolderId} in Drive:`, renameDriveErr.message);
            }
          }

          await db.collection('faculty_subject_folders').doc(fDoc.id).set({
            ...fData,
            subjectName: cleanName,
            subjectCode: cleanCode,
            driveFolderName: newFolderName,
            updatedAt: nowIso
          }, { merge: true });
        }
      } catch (folderSyncErr) {
        console.warn('[SubjectService] Warning syncing faculty subject folders:', folderSyncErr);
      }
    }

    return updatedRecord;
  }


  /**
   * Retrieves subjects filtered by academic scope and role permissions.
   *
   * @param {object} params
   * @param {string} params.callerUid - Authenticated user UID
   * @param {string} [params.department] - Optional department filter
   * @param {string} [params.year] - Optional academic year filter
   * @param {string} [params.institution] - Optional institution override
   * @returns {Promise<Array<object>>} List of subjects
   */
  async getSubjects({ callerUid, department, year, institution }) {
    const caller = await this.getValidatedUserProfile(callerUid);
    const role = (caller.role || '').toLowerCase();
    const targetInstitution = normalizeInstitution(caller.institution);
    if (!targetInstitution) {
      const err = new Error('Forbidden: User profile is missing a valid institution assignment.');
      err.statusCode = 403;
      err.code = 'MISSING_INSTITUTION';
      throw err;
    }
    if (institution && !isSameInstitution(targetInstitution, institution)) {
      const err = new Error('Forbidden: Institution mismatch.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_INSTITUTION';
      throw err;
    }

    const db = this.getDb();
    const snapshot = await db.collection('subjects')
      .where('institution', '==', targetInstitution)
      .get();

    let subjects = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));

    // Apply role-based filtering
    if (role === 'student') {
      // Students can only see subjects matching their department and year
      subjects = subjects.filter(s => {
        const deptOk = isMatchingDepartment(caller.department, s.department);
        const yrOk = isMatchingYear(caller.year, s.year);
        return deptOk && yrOk;
      });
    } else if (role === 'faculty' || role === 'teacher') {
      // Teachers can filter by department or see all in their department/institution
      if (department) {
        subjects = subjects.filter(s => isMatchingDepartment(department, s.department));
      }
      if (year) {
        subjects = subjects.filter(s => isMatchingYear(year, s.year));
      }
    } else {
      // Director: filter by query params if provided
      if (department) {
        subjects = subjects.filter(s => isMatchingDepartment(department, s.department));
      }
      if (year) {
        subjects = subjects.filter(s => isMatchingYear(year, s.year));
      }
    }

    // Sort alphabetically by name
    subjects.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    return subjects;
  }

  /**
   * Fetches single subject by ID.
   *
   * @param {object} params
   * @param {string} params.callerUid
   * @param {string} params.subjectId
   * @returns {Promise<object>}
   */
  async getSubjectById({ callerUid, subjectId }) {
    const caller = await this.getValidatedUserProfile(callerUid);
    if (!subjectId || typeof subjectId !== 'string' || !subjectId.trim()) {
      const err = new Error('subjectId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }

    const db = this.getDb();
    const docSnap = await db.collection('subjects').doc(subjectId.trim()).get();
    if (!docSnap.exists) {
      const err = new Error(`Subject with ID '${subjectId}' not found.`);
      err.statusCode = 404;
      err.code = 'SUBJECT_NOT_FOUND';
      throw err;
    }

    const subject = { id: docSnap.id, ...docSnap.data() };
    assertSameInstitution(caller.institution, subject.institution, 'Forbidden: Institution mismatch.');

    return subject;
  }

  /**
   * Safely deletes a subject if it is not currently in use.
   * Prevents accidental deletion if:
   * 1. Faculty members are currently assigned to this subject.
   * 2. Study materials are attached to this subject.
   *
   * @param {object} params
   * @param {string} params.callerUid - Must be Director or Admin
   * @param {string} params.subjectId - Subject ID to delete
   * @returns {Promise<{ success: boolean, message: string }>}
   */
  async deleteSubject({ callerUid, subjectId }) {
    const caller = await this.getValidatedUserProfile(callerUid);
    const role = (caller.role || '').toLowerCase();

    if (role !== 'director' && role !== 'admin') {
      const err = new Error('Forbidden: Only Directors or Admins can delete subjects.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_ROLE';
      throw err;
    }

    const subject = await this.getSubjectById({ callerUid, subjectId });
    const db = this.getDb();

    // 1. Dependency check: Active teacher-subject assignments
    const assignmentsSnap = await db.collection('teacher_subject_assignments')
      .where('subjectId', '==', subject.id)
      .where('status', '==', 'active')
      .get();

    if (!assignmentsSnap.empty) {
      const count = assignmentsSnap.size;
      const err = new Error(
        `Cannot delete subject "${subject.name}": It is currently assigned to ${count} faculty member(s). Please revoke the faculty assignments first.`
      );
      err.statusCode = 409;
      err.code = 'SUBJECT_IN_USE';
      throw err;
    }

    // 2. Dependency check: Associated study materials
    const materialsSnap = await db.collection('study_materials')
      .where('subjectId', '==', subject.id)
      .get();

    if (!materialsSnap.empty) {
      const count = materialsSnap.size;
      const err = new Error(
        `Cannot delete subject "${subject.name}": ${count} study material(s) are associated with this subject. Please delete or reassign the materials first.`
      );
      err.statusCode = 409;
      err.code = 'SUBJECT_IN_USE';
      throw err;
    }

    // Safe to delete
    await db.collection('subjects').doc(subject.id).delete();
    return {
      success: true,
      message: `Subject "${subject.name}" deleted successfully.`
    };
  }

  // ---------------------------------------------------------------------------
  // TEACHER-SUBJECT ASSIGNMENTS
  // ---------------------------------------------------------------------------

  /**
   * Assigns an authorized faculty member to teach a subject.
   * Verifies the Director's authority and strictly checks that the teacher has
   * an active, authorized allocation in `teacher_allocations` for that academic scope.
   *
   * @param {object} params
   * @param {string} params.callerUid - Must be Director
   * @param {string} params.teacherUid - Target faculty UID
   * @param {string} params.subjectId - Target subject ID
   * @param {string} [params.section] - Optional specific section (or null for all allocated sections)
   * @returns {Promise<object>} Created or existing assignment record
   */
  async assignTeacherToSubject({
    callerUid,
    teacherUid,
    subjectId,
    section = null
  }) {
    const caller = await this.getValidatedUserProfile(callerUid);
    const role = (caller.role || '').toLowerCase();

    if (role !== 'director' && role !== 'admin') {
      const err = new Error('Forbidden: Only Directors or Admins can assign faculty to subjects.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_ROLE';
      throw err;
    }

    if (!teacherUid || typeof teacherUid !== 'string' || !teacherUid.trim()) {
      const err = new Error('teacherUid is required.');
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }

    const cleanTeacherUid = teacherUid.trim();
    const subject = await this.getSubjectById({ callerUid, subjectId });
    const db = this.getDb();

    // Verify teacher exists and is active faculty
    const teacherSnap = await db.collection('users').doc(cleanTeacherUid).get();
    if (!teacherSnap.exists) {
      const err = new Error('Teacher profile not found.');
      err.statusCode = 404;
      err.code = 'TEACHER_NOT_FOUND';
      throw err;
    }

    const teacherData = teacherSnap.data();
    assertSameInstitution(
      caller.institution,
      teacherData.institution,
      'Forbidden: Cannot assign a faculty member from another institution.'
    );
    const teacherRole = (teacherData.role || '').toLowerCase();
    if (teacherRole !== 'faculty' && teacherRole !== 'teacher' && teacherRole !== 'director') {
      const err = new Error('Target user is not a faculty member.');
      err.statusCode = 400;
      err.code = 'INVALID_ROLE';
      throw err;
    }

    if (!isAccountActive(teacherData)) {
      const err = new Error('Target faculty member account is not active.');
      err.statusCode = 400;
      err.code = 'ACCOUNT_INACTIVE';
      throw err;
    }

    if (teacherRole === 'faculty' || teacherRole === 'teacher') {
      await assertStaffPreAuthorized({
        db,
        email: teacherData.email,
        requestedRole: 'faculty',
        message: 'Forbidden: Target faculty member is not pre-authorized in the staff whitelist.'
      });
    }

    // Authoritative Allocation Check:
    // Verify teacher has an authorized allocation in teacher_allocations matching this scope
    const allocsSnap = await db.collection('teacher_allocations')
      .where('teacherUid', '==', cleanTeacherUid)
      .get();

    const cleanSection = section && typeof section === 'string' && section.trim()
      ? section.trim()
      : null;

    const hasMatchingAllocation = allocsSnap.docs
      .map(d => d.data())
      .some(alloc => isAllocationAuthorizedForScope(alloc, {
        teacherUid: cleanTeacherUid,
        institution: subject.institution,
        department: subject.department,
        year: subject.year,
        section: cleanSection || '',
        fallbackDepartment: teacherData.department || '',
        requireSection: Boolean(cleanSection)
      }));

    if (!hasMatchingAllocation) {
      const err = new Error(
        `Cannot assign subject: Faculty member lacks an authorized class allocation for ${subject.department} ${subject.year}${cleanSection ? ` (${cleanSection})` : ''}. Allocate the class in Academic Spaces first.`
      );
      err.statusCode = 403;
      err.code = 'ALLOCATION_REQUIRED';
      throw err;
    }

    // Idempotent duplicate check
    const cleanSecId = cleanSection ? cleanSection.replace(/[^a-zA-Z0-9]/g, '_') : 'all';
    const assignmentId = `tsa_${cleanTeacherUid}_${subject.id}_${cleanSecId}`;

    const existingAssocSnap = await db.collection('teacher_subject_assignments').doc(assignmentId).get();
    if (existingAssocSnap.exists && existingAssocSnap.data()?.status === 'active') {
      const existingData = existingAssocSnap.data();
      // If assignment exists but folder was deferred, failed, or missing, retry provisioning safely
      if (
        !existingData.driveFolderId ||
        existingData.driveFolderStatus === 'deferred' ||
        existingData.driveFolderStatus === 'failed'
      ) {
        const retryAt = new Date().toISOString();
        try {
          const folderRes = await this.getOrCreateSubjectFolder({
            teacherUid: cleanTeacherUid,
            subjectId: subject.id,
            callerUid,
            allowPreAssignment: true
          });
          if (folderRes && folderRes.status === 'active') {
            const updatedAssoc = {
              ...existingData,
              driveFolderId: folderRes.driveFolderId,
              driveFolderName: folderRes.driveFolderName,
              driveFolderStatus: 'active',
              driveFolderError: null,
              driveFolderReason: null,
              lastSyncAttemptAt: retryAt,
              updatedAt: retryAt
            };
            await db.collection('teacher_subject_assignments').doc(assignmentId).set(updatedAssoc, { merge: true });
            return {
              isExisting: true,
              assignment: { id: existingAssocSnap.id, ...updatedAssoc },
              folder: folderRes
            };
          }
          if (folderRes && folderRes.status === 'deferred') {
            const updatedAssoc = {
              ...existingData,
              driveFolderStatus: 'deferred',
              driveFolderReason: folderRes.reason || 'DRIVE_NOT_CONNECTED',
              lastSyncAttemptAt: retryAt,
              updatedAt: retryAt
            };
            await db.collection('teacher_subject_assignments').doc(assignmentId).set(updatedAssoc, { merge: true });
          }
        } catch (provErr) {
          console.warn('[SubjectService] Re-provisioning attempt warning:', provErr.message);
          const updatedAssoc = {
            ...existingData,
            driveFolderStatus: 'failed',
            driveFolderError: provErr.message || 'Provisioning retry failed',
            lastSyncAttemptAt: retryAt,
            updatedAt: retryAt
          };
          await db.collection('teacher_subject_assignments').doc(assignmentId).set(updatedAssoc, { merge: true });
        }
      }

      return {
        isExisting: true,
        assignment: { id: existingAssocSnap.id, ...existingData }
      };
    }

    const nowIso = new Date().toISOString();
    const assignmentRecord = {
      id: assignmentId,
      teacherUid: cleanTeacherUid,
      teacherName: teacherData.name || (teacherData.email ? teacherData.email.split('@')[0] : 'Faculty'),
      teacherEmail: teacherData.email || '',
      subjectId: subject.id,
      subjectName: subject.name,
      subjectCode: subject.code || '',
      institution: subject.institution,
      department: subject.department,
      year: subject.year,
      section: cleanSection,
      scope: cleanSection ? 'section' : 'all',
      assignedBy: callerUid,
      assignedAt: nowIso,
      status: 'active',
      driveFolderStatus: 'pending'
    };

    await db.collection('teacher_subject_assignments').doc(assignmentId).set(assignmentRecord);

    // Attempt Google Drive subject subfolder provisioning
    // If Drive is not connected, provisioning is deferred safely without failing the assignment.
    let folderResult;
    try {
      folderResult = await this.getOrCreateSubjectFolder({
        teacherUid: cleanTeacherUid,
        subjectId: subject.id,
        callerUid,
        allowPreAssignment: true
      });
    } catch (driveErr) {
      console.warn('[SubjectService] Drive provisioning error during assignment:', driveErr.message);
      folderResult = {
        status: 'failed',
        error: driveErr.message
      };
    }

    if (folderResult && folderResult.status === 'active') {
      assignmentRecord.driveFolderId = folderResult.driveFolderId;
      assignmentRecord.driveFolderName = folderResult.driveFolderName;
      assignmentRecord.driveFolderStatus = 'active';
      assignmentRecord.driveFolderError = null;
      assignmentRecord.driveFolderReason = null;
      assignmentRecord.lastSyncAttemptAt = nowIso;
    } else if (folderResult && folderResult.status === 'deferred') {
      assignmentRecord.driveFolderId = null;
      assignmentRecord.driveFolderStatus = 'deferred';
      assignmentRecord.driveFolderReason = folderResult.reason || 'DRIVE_NOT_CONNECTED';
      assignmentRecord.lastSyncAttemptAt = nowIso;
    } else {
      assignmentRecord.driveFolderId = null;
      assignmentRecord.driveFolderStatus = 'failed';
      assignmentRecord.driveFolderError = folderResult?.error || 'Unknown provisioning failure';
      assignmentRecord.lastSyncAttemptAt = nowIso;
    }

    await db.collection('teacher_subject_assignments').doc(assignmentId).set(assignmentRecord, { merge: true });

    return {
      isExisting: false,
      assignment: assignmentRecord,
      folder: folderResult
    };
  }

  /**
   * Retrieves teacher-subject assignments with role-based scoping.
   *
   * @param {object} params
   * @param {string} params.callerUid
   * @param {string} [params.teacherUid]
   * @param {string} [params.subjectId]
   * @param {string} [params.department]
   * @param {string} [params.year]
   * @param {string} [params.section]
   * @returns {Promise<Array<object>>}
   */
  async getTeacherSubjectAssignments({
    callerUid,
    teacherUid,
    subjectId,
    department,
    year,
    section
  }) {
    const caller = await this.getValidatedUserProfile(callerUid);
    const role = (caller.role || '').toLowerCase();
    const db = this.getDb();

    const callerInstitution = normalizeInstitution(caller.institution);
    if (!callerInstitution) {
      const err = new Error('Forbidden: User profile is missing a valid institution assignment.');
      err.statusCode = 403;
      err.code = 'MISSING_INSTITUTION';
      throw err;
    }

    let queryRef = db.collection('teacher_subject_assignments')
      .where('status', '==', 'active')
      .where('institution', '==', callerInstitution);

    if (teacherUid) {
      queryRef = queryRef.where('teacherUid', '==', teacherUid.trim());
    } else if (role === 'faculty' || role === 'teacher') {
      // By default, teachers query their own assignments unless an authorized department is specified
      if (!department) {
        queryRef = queryRef.where('teacherUid', '==', callerUid);
      }
    }

    if (subjectId) {
      queryRef = queryRef.where('subjectId', '==', subjectId.trim());
    }

    const snapshot = await queryRef.get();
    let assignments = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));

    // In-memory canonical filtering
    if (department) {
      assignments = assignments.filter(a => isMatchingDepartment(a.department, department));
    }
    if (year) {
      assignments = assignments.filter(a => isMatchingYear(a.year, year));
    }
    if (section) {
      assignments = assignments.filter(a => !a.section || isMatchingSection(a.section, section));
    }

    return assignments;
  }

  /**
   * Revokes/deletes a teacher-subject assignment.
   *
   * @param {object} params
   * @param {string} params.callerUid - Must be Director
   * @param {string} params.assignmentId - Assignment ID to revoke
   * @returns {Promise<{ success: boolean, message: string }>}
   */
  async deleteTeacherSubjectAssignment({ callerUid, assignmentId }) {
    const caller = await this.getValidatedUserProfile(callerUid);
    const role = (caller.role || '').toLowerCase();

    if (role !== 'director' && role !== 'admin') {
      const err = new Error('Forbidden: Only Directors or Admins can revoke subject assignments.');
      err.statusCode = 403;
      err.code = 'FORBIDDEN_ROLE';
      throw err;
    }

    if (!assignmentId || typeof assignmentId !== 'string') {
      const err = new Error('assignmentId is required.');
      err.statusCode = 400;
      err.code = 'INVALID_ARGUMENT';
      throw err;
    }

    const db = this.getDb();
    const docRef = db.collection('teacher_subject_assignments').doc(assignmentId.trim());
    const docSnap = await docRef.get();

    if (!docSnap.exists) {
      const err = new Error(`Teacher-subject assignment '${assignmentId}' not found.`);
      err.statusCode = 404;
      err.code = 'ASSIGNMENT_NOT_FOUND';
      throw err;
    }

    const assignmentData = docSnap.data();
    assertSameInstitution(
      caller.institution,
      assignmentData?.institution,
      'Forbidden: Cannot revoke a subject assignment belonging to another institution.'
    );
    await docRef.delete();

    // Check if the teacher has any remaining active assignments for this subject
    if (assignmentData && assignmentData.teacherUid && assignmentData.subjectId) {
      try {
        const remainingSnap = await db.collection('teacher_subject_assignments')
          .where('teacherUid', '==', assignmentData.teacherUid)
          .where('subjectId', '==', assignmentData.subjectId)
          .where('status', '==', 'active')
          .get();

        if (remainingSnap.empty) {
          // No remaining active assignments: mark folder mapping as revoked.
          // CRITICAL: We NEVER delete the Drive folder, files, or historical publication records.
          const mappingDocId = `${assignmentData.teacherUid}_${assignmentData.subjectId}`;
          const mappingRef = db.collection('faculty_subject_folders').doc(mappingDocId);
          const mappingSnap = await mappingRef.get();
          if (mappingSnap.exists) {
            await mappingRef.set({
              ...mappingSnap.data(),
              status: 'revoked',
              revokedAt: new Date().toISOString()
            }, { merge: true });
          }
        }
      } catch (revSyncErr) {
        console.warn('[SubjectService] Warning marking folder mapping as revoked:', revSyncErr.message);
      }
    }

    return {
      success: true,
      message: 'Teacher subject assignment revoked successfully.'
    };
  }

  // ---------------------------------------------------------------------------
  // GOOGLE DRIVE SUBJECT FOLDER PROVISIONING & SYNC
  // ---------------------------------------------------------------------------

  /**
   * Idempotently retrieves, verifies, or provisions the teacher's dedicated Google Drive folder
   * for an academic subject.
   *
   * Guarantees:
   * 1. Concurrency Safety: In-flight deduplication via `this.subjectFolderLocks` prevents duplicate folders.
   * 2. Active Assignment: Requires active assignment in `teacher_subject_assignments` unless `allowPreAssignment: true`.
   * 3. Deferred Provisioning: If teacher has not connected Google Drive, returns status 'deferred' without error.
   * 4. Deduplication:
   *    a. Checks stored mapping in `faculty_subject_folders` and verifies folder still exists in Drive and is not trashed.
   *    b. If mapping is missing or trashed, searches root folder for matching existing folder before creating one.
   *    c. Only creates a new subfolder if no matching non-trashed folder exists.
   * 5. Rename Safety: Preserves existing folder ID and updates Drive folder name if subject was renamed.
   *
   * @param {object} params
   * @param {string} params.teacherUid - Target faculty UID
   * @param {string} params.subjectId - Target subject ID
   * @param {string} [params.callerUid] - Optional caller UID
   * @param {string} [params.encryptionKey] - Optional test encryption key override
   * @param {boolean} [params.allowPreAssignment=false] - Allow provisioning during assignment creation before record is committed
   * @returns {Promise<object>} Folder provisioning result
   */
  async getOrCreateSubjectFolder({
    teacherUid,
    subjectId,
    encryptionKey = null,
    allowPreAssignment = false
  }) {
    if (!teacherUid || typeof teacherUid !== 'string' || !teacherUid.trim()) {
      throw new Error('teacherUid is required.');
    }
    if (!subjectId || typeof subjectId !== 'string' || !subjectId.trim()) {
      throw new Error('subjectId is required.');
    }

    const cleanTeacherUid = teacherUid.trim();
    const cleanSubjectId = subjectId.trim();
    const lockKey = `${cleanTeacherUid}_${cleanSubjectId}`;

    if (this.subjectFolderLocks.has(lockKey)) {
      return await this.subjectFolderLocks.get(lockKey);
    }

    const task = (async () => {
      const db = this.getDb();
      const driveService = this.getDriveService();

      // 1. Fetch Subject
      const subjectSnap = await db.collection('subjects').doc(cleanSubjectId).get();
      if (!subjectSnap.exists) {
        const err = new Error(`Subject with ID '${cleanSubjectId}' not found.`);
        err.statusCode = 404;
        err.code = 'SUBJECT_NOT_FOUND';
        throw err;
      }
      const subject = { id: subjectSnap.id, ...subjectSnap.data() };

      // 2. Active assignment verification
      // Folders must never be provisioned for inactive or revoked assignments
      if (!allowPreAssignment) {
        const assignmentsSnap = await db.collection('teacher_subject_assignments')
          .where('teacherUid', '==', cleanTeacherUid)
          .where('subjectId', '==', cleanSubjectId)
          .where('status', '==', 'active')
          .get();

        if (assignmentsSnap.empty) {
          const err = new Error('Cannot provision Drive folder: Faculty member is not actively assigned to this subject.');
          err.statusCode = 403;
          err.code = 'ASSIGNMENT_NOT_ACTIVE';
          throw err;
        }
      }

      // 3. Check teacher's Google Drive integration status
      // If Drive is not connected, handle provisioning as deferred without throwing
      let integration = null;
      if (typeof driveService.getIntegration === 'function') {
        integration = await driveService.getIntegration(cleanTeacherUid);
      }

      if (!integration || integration.status !== 'connected' || !integration.encryptedAccessToken) {
        return {
          status: 'deferred',
          reason: 'DRIVE_NOT_CONNECTED',
          driveFolderId: null,
          message: 'Teacher has not connected Google Drive. Subject folder provisioning deferred.'
        };
      }

      let accessToken;
      try {
        accessToken = await driveService.getValidAccessToken(cleanTeacherUid, encryptionKey);
      } catch (tokenErr) {
        return {
          status: 'deferred',
          reason: 'DRIVE_AUTH_FAILED',
          driveFolderId: null,
          error: tokenErr.message
        };
      }

      // 4. Ensure Teacher's canonical master coursework folder exists
      const rootFolder = await driveService.getOrCreateCourseworkFolder(cleanTeacherUid, encryptionKey);
      if (!rootFolder || !rootFolder.id) {
        throw new Error('Failed to retrieve or create teacher root coursework folder in Google Drive.');
      }
      const rootFolderId = rootFolder.id;

      const expectedFolderName = formatSubjectFolderName(subject);
      const mappingDocId = `${cleanTeacherUid}_${cleanSubjectId}`;
      const mappingRef = db.collection('faculty_subject_folders').doc(mappingDocId);

      // 5–7. Cross-instance lease loop prevents duplicate subject folders across concurrent instances
      const MAX_RETRIES = 10;
      for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        const mappingSnap = await mappingRef.get();
        const nowIso = new Date().toISOString();
        let invalidatedFolderId = null;

        if (mappingSnap.exists) {
          const stored = mappingSnap.data();
          if (stored.driveFolderId && stored.status !== 'revoked') {
            // F-06: Targeted cross-mapping collision check before reusing stored driveFolderId
            const colSnap = await db.collection('faculty_subject_folders')
              .where('driveFolderId', '==', stored.driveFolderId)
              .get();
            const hasForeignOwner = (colSnap?.docs || []).some((d) => {
              const other = d.data() || {};
              return other.teacherUid !== cleanTeacherUid || other.subjectId !== cleanSubjectId;
            });
            if (hasForeignOwner) {
              const err = new Error('Stored Drive folder ID is already referenced by another subject or faculty mapping.');
              err.statusCode = 409;
              err.code = 'CONFLICTING_OWNERSHIP';
              throw err;
            }

            // Verify folder still exists in Google Drive and is not trashed
            let meta;
            try {
              meta = await driveService.getFileMetadata(stored.driveFolderId, accessToken);
            } catch (metaErr) {
              // Fail closed on transient/auth/permission/ambiguous errors — NEVER fall through and duplicate!
              if (
                metaErr.code === 'GOOGLE_AUTH_REVOKED' ||
                metaErr.statusCode === 401 ||
                metaErr.code === 'DRIVE_ACCESS_DENIED' ||
                metaErr.statusCode === 403 ||
                metaErr.code === 'DRIVE_RESOURCE_GONE_UNCONFIRMED' ||
                metaErr.statusCode === 410 ||
                metaErr.ambiguous === true ||
                metaErr.code === 'DRIVE_TEMPORARY_ERROR' ||
                metaErr.statusCode === 429 ||
                metaErr.statusCode >= 500 ||
                metaErr.isTemporary
              ) {
                throw metaErr;
              }
              console.warn('[SubjectService] Warning fetching folder metadata:', metaErr.message);
              throw metaErr;
            }

            if (meta && !meta.trashed) {
              // Reject non-folder or conflicting appProperties ownership
              if (meta.mimeType && meta.mimeType !== 'application/vnd.google-apps.folder') {
                const err = new Error('Stored subject mapping does not reference a Google Drive folder.');
                err.statusCode = 409;
                err.code = 'CONFLICTING_OWNERSHIP';
                throw err;
              }
              const metaRole = String(meta.appProperties?.sangamRole || '').trim();
              const metaSubId = String(meta.appProperties?.subjectId || '').trim();
              if ((metaRole && metaRole !== 'system_subject') || (metaSubId && metaSubId !== cleanSubjectId)) {
                const err = new Error('Stored subject mapping conflicts with folder ownership metadata.');
                err.statusCode = 409;
                err.code = 'CONFLICTING_OWNERSHIP';
                throw err;
              }

              // Parent verification: if Drive reports parents and current rootFolderId is NOT a parent,
              // this folder resides under a legacy/alternate root. NEVER report active under current root,
              // NEVER auto-move it, and NEVER create a duplicate folder!
              const actualParents = Array.isArray(meta.parents)
                ? meta.parents.filter((p) => typeof p === 'string' && p.trim())
                : null;
              if (actualParents !== null && actualParents.length > 0 && !actualParents.includes(rootFolderId)) {
                return {
                  status: 'legacy_root',
                  isExisting: true,
                  requiresMigrationApproval: true,
                  driveFolderId: stored.driveFolderId,
                  driveFolderName: meta.name || expectedFolderName,
                  rootFolderId: stored.rootFolderId || actualParents[0],
                  currentRootFolderId: rootFolderId,
                  actualParents
                };
              }

              // Folder exists under current root and is active: sync name if subject was renamed
              if (meta.name !== expectedFolderName) {
                try {
                  await driveService.updateDriveFileName(stored.driveFolderId, expectedFolderName, accessToken);
                } catch (renameErr) {
                  console.warn('[SubjectService] Warning syncing Drive folder name:', renameErr.message);
                }
              }

              const needsMetaUpdate =
                stored.driveFolderName !== expectedFolderName ||
                stored.subjectName !== subject.name ||
                (stored.subjectCode || '') !== (subject.code || '') ||
                stored.folderCategory !== 'SYSTEM_SUBJECT' ||
                stored.rootFolderId !== rootFolderId ||
                stored.status !== 'active' ||
                Boolean(stored.folderLockUntil) ||
                Boolean(stored.lastSyncError);

              if (needsMetaUpdate) {
                const updatedDoc = {
                  ...stored,
                  driveFolderName: expectedFolderName,
                  subjectName: subject.name,
                  subjectCode: subject.code || '',
                  rootFolderId,
                  folderCategory: 'SYSTEM_SUBJECT',
                  status: 'active',
                  folderLockUntil: null,
                  folderLockToken: null,
                  lastSyncAttemptAt: nowIso,
                  lastSyncError: null,
                  updatedAt: nowIso
                };
                await mappingRef.set(updatedDoc, { merge: true });
              }

              return {
                status: 'active',
                isExisting: true,
                driveFolderId: stored.driveFolderId,
                driveFolderName: expectedFolderName,
                rootFolderId
              };
            }
            // Definitively missing or trashed in Drive: safe to rediscover/recreate under lease
            // Note: ambiguous 404 under drive.file for an existing mapping is preserved instead of duplicating
            if (meta === null && stored.status === 'active') {
              return {
                status: 'inaccessible',
                isExisting: true,
                reason: 'FOLDER_NOT_VISIBLE_OR_MISSING',
                driveFolderId: stored.driveFolderId,
                rootFolderId: stored.rootFolderId || null,
                currentRootFolderId: rootFolderId
              };
            }
            invalidatedFolderId = stored.driveFolderId;
          }
        }

        // Cross-instance lease via Firestore transaction with unique lockToken ownership
        const lockToken = crypto.randomUUID();
        let leaseAcquired = false;
        let waitAndRetry = false;
        if (typeof db.runTransaction === 'function') {
          await db.runTransaction(async (transaction) => {
            const snap = await transaction.get(mappingRef);
            const curr = snap.exists ? (snap.data() || {}) : {};
            if (curr.driveFolderId && curr.status === 'active' && curr.driveFolderId !== invalidatedFolderId) {
              return;
            }
            const now = Date.now();
            if (curr.folderLockUntil && curr.folderLockUntil > now) {
              waitAndRetry = true;
              return;
            }
            transaction.set(
              mappingRef,
              {
                ...curr,
                id: mappingDocId,
                teacherUid: cleanTeacherUid,
                subjectId: subject.id,
                folderCategory: 'SYSTEM_SUBJECT',
                folderLockUntil: now + 15000,
                folderLockToken: lockToken,
                updatedAt: new Date().toISOString()
              },
              { merge: true }
            );
            leaseAcquired = true;
          });
        } else {
          leaseAcquired = true;
        }

        if (waitAndRetry) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }

        if (!leaseAcquired) {
          const latestSnap = await mappingRef.get();
          const latest = latestSnap.exists ? latestSnap.data() : null;
          if (latest && latest.driveFolderId && latest.status === 'active' && latest.driveFolderId !== invalidatedFolderId) {
            return {
              status: 'active',
              isExisting: true,
              driveFolderId: latest.driveFolderId,
              driveFolderName: latest.driveFolderName || expectedFolderName,
              rootFolderId: latest.rootFolderId || rootFolderId
            };
          }
          continue;
        }

        // We hold the lease: rediscover existing folder by name before creating
        try {
          const existingDriveFolder = await driveService.findFolderByName(rootFolderId, expectedFolderName, accessToken);
          // Guard against adopting a conflicting/non-subject folder (e.g., user-created, different subjectId, or claimed by another mapping — F-06)
          if (existingDriveFolder && existingDriveFolder.id) {
            const candRole = String(existingDriveFolder.appProperties?.sangamRole || '').trim();
            const candSubId = String(existingDriveFolder.appProperties?.subjectId || '').trim();
            if ((candRole && candRole !== 'system_subject') || (candSubId && candSubId !== cleanSubjectId)) {
              const conflictErr = new Error('A folder with the target subject name belongs to another role or subject.');
              conflictErr.statusCode = 409;
              conflictErr.code = 'CONFLICTING_OWNERSHIP';
              throw conflictErr;
            }
            const candColSnap = await db.collection('faculty_subject_folders')
              .where('driveFolderId', '==', existingDriveFolder.id)
              .get();
            const candForeign = (candColSnap?.docs || []).some((d) => {
              const other = d.data() || {};
              return other.teacherUid !== cleanTeacherUid || other.subjectId !== cleanSubjectId;
            });
            if (candForeign) {
              const conflictErr = new Error('Candidate Drive folder is already claimed by another subject or faculty mapping.');
              conflictErr.statusCode = 409;
              conflictErr.code = 'CONFLICTING_OWNERSHIP';
              throw conflictErr;
            }
          }

          const resolvedFolder = (existingDriveFolder && existingDriveFolder.id)
            ? { id: existingDriveFolder.id, isExisting: true }
            : await driveService.createSubfolder(
                rootFolderId,
                expectedFolderName,
                accessToken,
                `Sangam subject folder: ${expectedFolderName}`,
                {
                  appProperties: {
                    sangamRole: 'system_subject',
                    subjectId: String(subject.id)
                  }
                }
              ).then((f) => ({ id: f.id, isExisting: false }));

          const writeNow = new Date().toISOString();
          const mappingRecord = {
            id: mappingDocId,
            teacherUid: cleanTeacherUid,
            subjectId: subject.id,
            subjectName: subject.name,
            subjectCode: subject.code || '',
            institution: subject.institution,
            department: subject.department,
            year: subject.year,
            driveFolderId: resolvedFolder.id,
            driveFolderName: expectedFolderName,
            rootFolderId: rootFolderId,
            folderCategory: 'SYSTEM_SUBJECT',
            status: 'active',
            folderLockUntil: null,
            folderLockToken: null,
            lastSyncAttemptAt: writeNow,
            lastSyncError: null,
            createdAt: mappingSnap.exists ? (mappingSnap.data().createdAt || writeNow) : writeNow,
            updatedAt: writeNow
          };
          if (typeof db.runTransaction === 'function') {
            let committed = false;
            await db.runTransaction(async (tx) => {
              const snap = await tx.get(mappingRef);
              const curr = snap.exists ? (snap.data() || {}) : {};
              if (curr.folderLockToken !== lockToken && curr.driveFolderId && curr.status === 'active' && curr.driveFolderId !== invalidatedFolderId) {
                return;
              }
              tx.set(mappingRef, mappingRecord, { merge: true });
              committed = true;
            });
            if (!committed) {
              const peerSnap = await mappingRef.get();
              const peer = peerSnap.exists ? (peerSnap.data() || {}) : {};
              return {
                status: 'active',
                isExisting: true,
                driveFolderId: peer.driveFolderId || resolvedFolder.id,
                driveFolderName: peer.driveFolderName || expectedFolderName,
                rootFolderId: peer.rootFolderId || rootFolderId
              };
            }
          } else {
            await mappingRef.set(mappingRecord, { merge: true });
          }
          driveSyncCache.invalidateTeacher(cleanTeacherUid);

          return {
            status: 'active',
            isExisting: resolvedFolder.isExisting,
            driveFolderId: resolvedFolder.id,
            driveFolderName: expectedFolderName,
            rootFolderId: rootFolderId
          };
        } catch (provErr) {
          // F-05: Safe transactional lock release — NEVER clear another worker's live lock!
          try {
            if (typeof db.runTransaction === 'function') {
              await db.runTransaction(async (tx) => {
                const snap = await tx.get(mappingRef);
                if (!snap.exists) return;
                const curr = snap.data() || {};
                if (curr.folderLockToken !== lockToken) return;
                tx.set(
                  mappingRef,
                  {
                    folderLockUntil: null,
                    folderLockToken: null,
                    lastSyncAttemptAt: new Date().toISOString(),
                    lastSyncError: provErr.code || provErr.name || 'PROVISION_FAILED'
                  },
                  { merge: true }
                );
              });
            }
          } catch {
            // Ignore cleanup failure; lease will expire safely
          }
          throw provErr;
        }
      }

      throw new Error('Subject folder provisioning timed out due to concurrent contention. Please try again.');
    })();

    this.subjectFolderLocks.set(lockKey, task);
    try {
      return await task;
    } finally {
      this.subjectFolderLocks.delete(lockKey);
    }
  }

  /**
   * Shared, concurrency-safe provisioning for managed subfolders inside an authorized
   * subject folder: exact names 'Assignment' and 'Study Materials'.
   *
   * Guarantees:
   * - Validates active teacher-subject assignment and valid subject folder first.
   * - Verifies parent identity, folder type, trashed state, and appProperties ownership
   *   before reusing any stored or discovered folder (never adopts unrelated folders by name).
   * - Uses in-process promise coalescing + cross-instance Firestore lease lock.
   * - Registers managed folder in `drive_folders` for centralized permission protection.
   * - Fails closed on Drive/auth/provisioning errors (never falls back to root/subject folder).
   */
  async _getOrCreateManagedSubjectSubfolder({
    teacherUid,
    subjectId,
    folderType,
    folderName,
    folderCategory,
    sangamRole,
    idField,
    lockField,
    descriptionPrefix,
    encryptionKey = null,
    allowPreAssignment = false
  }) {
    if (!teacherUid || typeof teacherUid !== 'string' || !teacherUid.trim()) {
      const err = new Error('teacherUid is required.');
      err.statusCode = 400;
      err.code = 'MISSING_TEACHER_UID';
      throw err;
    }
    if (!subjectId || typeof subjectId !== 'string' || !subjectId.trim()) {
      const err = new Error('subjectId is required.');
      err.statusCode = 400;
      err.code = 'MISSING_SUBJECT';
      throw err;
    }

    const cleanTeacherUid = teacherUid.trim();
    const cleanSubjectId = subjectId.trim();
    const lockKey = `${cleanTeacherUid}_${cleanSubjectId}_${folderType}`;
    const lockTokenField = idField.replace(/Id$/, 'LockToken');

    if (this.managedSubfolderLocks.has(lockKey)) {
      if (!allowPreAssignment) {
        const isAuth = await this.verifyTeacherSubjectAuthorization(cleanTeacherUid, cleanSubjectId);
        if (!isAuth) {
          const err = new Error('Cannot provision Drive folder: Faculty member is not actively assigned to this subject.');
          err.statusCode = 403;
          err.code = 'ASSIGNMENT_NOT_ACTIVE';
          throw err;
        }
      }
      return await this.managedSubfolderLocks.get(lockKey);
    }

    const task = (async () => {
      const subjectFolderRes = await this.getOrCreateSubjectFolder({
        teacherUid: cleanTeacherUid,
        subjectId: cleanSubjectId,
        encryptionKey,
        allowPreAssignment
      });
      if (subjectFolderRes?.status === 'deferred') {
        return {
          status: 'deferred',
          reason: subjectFolderRes.reason || 'DRIVE_NOT_CONNECTED',
          driveFolderId: null,
          subjectFolderId: null,
          message: subjectFolderRes.message || 'Google Drive is not connected.'
        };
      }
      const subjectFolderId = subjectFolderRes?.driveFolderId || subjectFolderRes?.folderId || subjectFolderRes?.id;
      if (!subjectFolderId) {
        const err = new Error('Authorized subject Drive folder is unavailable.');
        err.statusCode = 500;
        err.code = 'FOLDER_UNAVAILABLE';
        throw err;
      }

      const db = this.getDb();
      const driveService = this.getDriveService();
      const accessToken = await driveService.getValidAccessToken(cleanTeacherUid, encryptionKey);
      const mappingDocId = `${cleanTeacherUid}_${cleanSubjectId}`;
      const mappingRef = db.collection('faculty_subject_folders').doc(mappingDocId);

      const isFolderOwnedAndParented = async (candidateMeta) => {
        if (!candidateMeta || candidateMeta.trashed) return { ok: false, reason: 'missing_or_trashed' };
        if (candidateMeta.mimeType && candidateMeta.mimeType !== 'application/vnd.google-apps.folder') {
          return { ok: false, reason: 'not_a_folder' };
        }
        const parents = Array.isArray(candidateMeta.parents) ? candidateMeta.parents : null;
        if (parents !== null && !parents.includes(subjectFolderId)) {
          return { ok: false, reason: 'wrong_parent' };
        }
        const roleMarker = candidateMeta.appProperties?.sangamRole || '';
        const markerSubId = candidateMeta.appProperties?.subjectId || '';
        if (roleMarker) {
          if (roleMarker !== sangamRole) return { ok: false, reason: 'role_mismatch' };
          if (markerSubId && markerSubId !== cleanSubjectId) return { ok: false, reason: 'subject_mismatch' };
          return { ok: true, trusted: true };
        }
        // No appProperties returned: check trusted Firestore drive_folders registry
        const regSnap = await db.collection('drive_folders').doc(candidateMeta.id).get();
        if (regSnap?.exists) {
          const reg = regSnap.data() || {};
          if (
            reg.ownerTeacherUid === cleanTeacherUid &&
            reg.folderCategory === folderCategory &&
            (!reg.subjectId || reg.subjectId === cleanSubjectId) &&
            (!reg.parentFolderId || reg.parentFolderId === subjectFolderId)
          ) {
            return { ok: true, trusted: true };
          }
          return { ok: false, reason: 'registry_mismatch' };
        }
        return { ok: false, reason: 'untrusted' };
      };

      const registerManagedFolder = async (folderId) => {
        const nowIso = new Date().toISOString();
        await db.collection('drive_folders').doc(folderId).set(
          {
            id: folderId,
            driveFolderId: folderId,
            ownerTeacherUid: cleanTeacherUid,
            teacherUid: cleanTeacherUid,
            subjectId: cleanSubjectId,
            parentFolderId: subjectFolderId,
            name: folderName,
            folderCategory,
            sangamRole,
            status: 'active',
            updatedAt: nowIso
          },
          { merge: true }
        );
      };

      const MAX_RETRIES = 10;
      for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
        const mappingSnap = await mappingRef.get();
        const stored = mappingSnap.exists ? (mappingSnap.data() || {}) : {};
        const storedId = stored[idField] || null;
        let invalidatedFolderId = null;

        if (storedId) {
          const meta = await driveService.getFileMetadata(storedId, accessToken);
          const check = await isFolderOwnedAndParented(meta ? { ...meta, id: storedId } : null);
          if (check.ok) {
            // Preserve exact Drive ID if externally renamed, restoring canonical managed name safely
            if (meta?.name && meta.name !== folderName && typeof driveService.updateDriveFileName === 'function') {
              try {
                await driveService.updateDriveFileName(storedId, folderName, accessToken);
              } catch (renameErr) {
                console.warn(`[SubjectService] Warning restoring managed "${folderName}" folder name:`, renameErr.message);
              }
            }
            await registerManagedFolder(storedId);
            return {
              status: 'active',
              isExisting: true,
              driveFolderId: storedId,
              driveFolderName: folderName,
              subjectFolderId,
              rootFolderId: subjectFolderRes.rootFolderId || stored.rootFolderId || null,
              folderCategory
            };
          }
          invalidatedFolderId = storedId;
        }

        // Cross-instance transactional lease prevents duplicate subfolder creation & stale overwrites
        const lockToken = crypto.randomUUID();
        let leaseAcquired = false;
        let waitAndRetry = false;
        let reusedFromPeer = null;

        if (typeof db.runTransaction === 'function') {
          await db.runTransaction(async (transaction) => {
            const snap = await transaction.get(mappingRef);
            const curr = snap.exists ? (snap.data() || {}) : {};
            if (curr[idField] && curr[idField] !== invalidatedFolderId) {
              reusedFromPeer = curr[idField];
              return;
            }
            const now = Date.now();
            if (curr[lockField] && curr[lockField] > now) {
              waitAndRetry = true;
              return;
            }
            transaction.set(
              mappingRef,
              {
                ...curr,
                id: mappingDocId,
                teacherUid: cleanTeacherUid,
                subjectId: cleanSubjectId,
                [lockField]: now + 15000,
                [lockTokenField]: lockToken,
                updatedAt: new Date().toISOString()
              },
              { merge: true }
            );
            leaseAcquired = true;
          });
        } else {
          leaseAcquired = true;
        }

        if (reusedFromPeer) {
          return {
            status: 'active',
            isExisting: true,
            driveFolderId: reusedFromPeer,
            driveFolderName: folderName,
            subjectFolderId,
            rootFolderId: subjectFolderRes.rootFolderId || null,
            folderCategory
          };
        }
        if (waitAndRetry) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }
        if (!leaseAcquired) {
          continue;
        }

        try {
          // Rediscover by exact name inside subjectFolderId BEFORE creating
          const existing = await driveService.findFolderByName(subjectFolderId, folderName, accessToken);
          let resolvedId = null;
          let isExisting = false;

          if (existing && existing.id) {
            // Verify ownership/role/parent before adopting — NEVER adopt unrelated folder solely by name
            let existingMeta = existing;
            if (existing.appProperties === undefined && typeof driveService.getFileMetadata === 'function') {
              existingMeta = await driveService.getFileMetadata(existing.id, accessToken) || existing;
            }
            const existingCheck = await isFolderOwnedAndParented({ ...existingMeta, id: existing.id });
            if (!existingCheck.ok) {
              const conflictErr = new Error(
                `A folder named "${folderName}" already exists inside this subject folder and cannot be verified as a Sangam-managed folder.`
              );
              conflictErr.statusCode = 409;
              conflictErr.code = 'MANAGED_FOLDER_NAME_CONFLICT';
              throw conflictErr;
            }
            resolvedId = existing.id;
            isExisting = true;
          } else {
            const created = await driveService.createSubfolder(
              subjectFolderId,
              folderName,
              accessToken,
              `${descriptionPrefix}: ${folderName}`,
              {
                appProperties: {
                  sangamRole,
                  subjectId: cleanSubjectId
                }
              }
            );
            if (!created || !created.id) {
              const err = new Error(`Failed to create managed "${folderName}" folder in Google Drive.`);
              err.statusCode = 500;
              err.code = 'FOLDER_UNAVAILABLE';
              throw err;
            }
            resolvedId = created.id;
            isExisting = false;
          }

          const writeNow = new Date().toISOString();
          let committedWinnerId = resolvedId;
          let lostLease = false;
          if (typeof db.runTransaction === 'function') {
            await db.runTransaction(async (transaction) => {
              const snap = await transaction.get(mappingRef);
              const curr = snap.exists ? (snap.data() || {}) : {};
              if (
                (curr[lockTokenField] && curr[lockTokenField] !== lockToken) ||
                (curr[idField] && curr[idField] !== invalidatedFolderId)
              ) {
                // Lease was reclaimed or already completed by a peer instance — NEVER overwrite peer folder ID!
                lostLease = true;
                if (curr[idField]) {
                  committedWinnerId = curr[idField];
                }
                return;
              }
              transaction.set(
                mappingRef,
                {
                  ...curr,
                  [idField]: resolvedId,
                  [lockField]: null,
                  [lockTokenField]: null,
                  updatedAt: writeNow
                },
                { merge: true }
              );
            });
          } else {
            await mappingRef.set(
              {
                [idField]: resolvedId,
                [lockField]: null,
                [lockTokenField]: null,
                updatedAt: writeNow
              },
              { merge: true }
            );
          }
          if (lostLease) {
            if (committedWinnerId && committedWinnerId !== resolvedId) {
              return {
                status: 'active',
                isExisting: true,
                driveFolderId: committedWinnerId,
                driveFolderName: folderName,
                subjectFolderId,
                rootFolderId: subjectFolderRes.rootFolderId || null,
                folderCategory
              };
            }
            continue;
          }
          await registerManagedFolder(resolvedId);
          driveSyncCache.invalidateTeacher(cleanTeacherUid);

          return {
            status: 'active',
            isExisting,
            driveFolderId: resolvedId,
            driveFolderName: folderName,
            subjectFolderId,
            rootFolderId: subjectFolderRes.rootFolderId || null,
            folderCategory
          };
        } catch (provErr) {
          try {
            if (typeof db.runTransaction === 'function') {
              await db.runTransaction(async (transaction) => {
                const snap = await transaction.get(mappingRef);
                const curr = snap.exists ? (snap.data() || {}) : {};
                if (curr[lockTokenField] === lockToken) {
                  transaction.set(
                    mappingRef,
                    {
                      ...curr,
                      [lockField]: null,
                      [lockTokenField]: null,
                      updatedAt: new Date().toISOString()
                    },
                    { merge: true }
                  );
                }
              });
            } else {
              await mappingRef.set(
                {
                  [lockField]: null,
                  [lockTokenField]: null,
                  updatedAt: new Date().toISOString()
                },
                { merge: true }
              );
            }
          } catch {
            // Ignore lock cleanup failure
          }
          throw provErr;
        }
      }

      const timeoutErr = new Error(`Managed "${folderName}" folder provisioning timed out due to concurrent contention. Please try again.`);
      timeoutErr.statusCode = 503;
      timeoutErr.code = 'DRIVE_TEMPORARY_ERROR';
      throw timeoutErr;
    })();

    this.managedSubfolderLocks.set(lockKey, task);
    try {
      return await task;
    } finally {
      this.managedSubfolderLocks.delete(lockKey);
    }
  }

  async getOrCreateAssignmentFolder({ teacherUid, subjectId, encryptionKey = null, allowPreAssignment = false }) {
    return await this._getOrCreateManagedSubjectSubfolder({
      teacherUid,
      subjectId,
      folderType: 'assignment',
      folderName: MANAGED_SUBFOLDER_NAMES.ASSIGNMENT,
      folderCategory: 'SYSTEM_ASSIGNMENT',
      sangamRole: 'system_assignment',
      idField: 'assignmentFolderId',
      lockField: 'assignmentFolderLockUntil',
      descriptionPrefix: 'Sangam managed assignment question papers',
      encryptionKey,
      allowPreAssignment
    });
  }

  async getOrCreateStudyMaterialsFolder({ teacherUid, subjectId, encryptionKey = null, allowPreAssignment = false }) {
    return await this._getOrCreateManagedSubjectSubfolder({
      teacherUid,
      subjectId,
      folderType: 'study_materials',
      folderName: MANAGED_SUBFOLDER_NAMES.STUDY_MATERIALS,
      folderCategory: 'SYSTEM_STUDY_MATERIALS',
      sangamRole: 'system_study_materials',
      idField: 'studyMaterialsFolderId',
      lockField: 'studyMaterialsFolderLockUntil',
      descriptionPrefix: 'Sangam managed study materials',
      encryptionKey,
      allowPreAssignment
    });
  }

  /**
   * Synchronizes and provisions Drive folders for all currently active subjects
   * assigned to a teacher. Useful when a teacher connects Google Drive or logs in.
   *
   * @param {string} teacherUid - Faculty UID.
   * @param {string} [encryptionKey=null] - Optional encryption key override.
   * @returns {Promise<{ provisioned: Array<object>, deferred: Array<object>, errors: Array<object> }>}
   */
  async ensureTeacherSubjectFolders(teacherUid, encryptionKey = null, { enforceCooldown = false, cooldownMs = 10000 } = {}) {
    if (!teacherUid || typeof teacherUid !== 'string' || !teacherUid.trim()) {
      throw new Error('teacherUid is required.');
    }
    const cleanTeacherUid = teacherUid.trim();

    // In-process coalescing for simultaneous requests on the same instance (F-08)
    if (this.ensureTeacherLocks.has(cleanTeacherUid)) {
      return await this.ensureTeacherLocks.get(cleanTeacherUid);
    }

    const db = this.getDb();

    // Durable cross-instance per-user cooldown (F-08; skipped after failures so transient retries work immediately)
    if (enforceCooldown && typeof db.runTransaction === 'function') {
      const intRef = db.collection('faculty_storage_integrations').doc(cleanTeacherUid);
      let throttled = false;
      let retryAfterMs = 0;
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(intRef);
        if (!snap.exists) return;
        const curr = snap.data() || {};
        const now = Date.now();
        const cooldownUntil = Number(curr.ensureFoldersCooldownUntil) || 0;
        const lastHadErrors = Boolean(curr.ensureFoldersLastHadErrors);
        if (!lastHadErrors && cooldownUntil > now) {
          throttled = true;
          retryAfterMs = cooldownUntil - now;
          return;
        }
        tx.set(
          intRef,
          { ensureFoldersCooldownUntil: now + cooldownMs, ensureFoldersLastHadErrors: false },
          { merge: true }
        );
      });
      if (throttled) {
        return {
          throttled: true,
          retryAfterMs,
          provisioned: [],
          deferred: [],
          errors: []
        };
      }
    }

    const runTask = (async () => {
    const assignmentsSnap = await db.collection('teacher_subject_assignments')
      .where('teacherUid', '==', cleanTeacherUid)
      .where('status', '==', 'active')
      .get();

    const assignmentDocsBySubject = new Map();
    for (const d of assignmentsSnap.docs) {
      const data = d.data() || {};
      if (!data.subjectId) continue;
      if (!assignmentDocsBySubject.has(data.subjectId)) {
        assignmentDocsBySubject.set(data.subjectId, []);
      }
      assignmentDocsBySubject.get(data.subjectId).push({ id: d.id, data });
    }

    const distinctSubjectIds = [...assignmentDocsBySubject.keys()];
    const results = {
      provisioned: [],
      deferred: [],
      errors: []
    };

    for (const subjectId of distinctSubjectIds) {
      const syncNow = new Date().toISOString();
      const matchingDocs = assignmentDocsBySubject.get(subjectId) || [];
      try {
        const folderRes = await this.getOrCreateSubjectFolder({
          teacherUid: cleanTeacherUid,
          subjectId,
          encryptionKey
        });
        if (folderRes && folderRes.status === 'active') {
          results.provisioned.push({ subjectId, ...folderRes });
          for (const item of matchingDocs) {
            await db.collection('teacher_subject_assignments').doc(item.id).set(
              {
                driveFolderId: folderRes.driveFolderId,
                driveFolderName: folderRes.driveFolderName,
                driveFolderStatus: 'active',
                driveFolderError: null,
                driveFolderReason: null,
                lastSyncAttemptAt: syncNow,
                updatedAt: syncNow
              },
              { merge: true }
            );
          }
        } else if (folderRes && (folderRes.status === 'legacy_root' || folderRes.status === 'inaccessible')) {
          // Preserve existing driveFolderId untouched — never overwrite with null or create duplicates!
          results.deferred.push({ subjectId, ...folderRes });
          const targetStatus = folderRes.status === 'legacy_root' ? 'legacy_root' : 'inaccessible';
          for (const item of matchingDocs) {
            await db.collection('teacher_subject_assignments').doc(item.id).set(
              {
                driveFolderStatus: targetStatus,
                driveFolderReason: folderRes.reason || (targetStatus === 'legacy_root' ? 'LEGACY_ROOT_RELOCATION_REQUIRED' : 'FOLDER_NOT_VISIBLE_OR_MISSING'),
                lastSyncAttemptAt: syncNow,
                updatedAt: syncNow
              },
              { merge: true }
            );
          }
        } else {
          results.deferred.push({ subjectId, ...folderRes });
          for (const item of matchingDocs) {
            await db.collection('teacher_subject_assignments').doc(item.id).set(
              {
                driveFolderStatus: 'deferred',
                driveFolderReason: folderRes?.reason || 'DRIVE_NOT_CONNECTED',
                lastSyncAttemptAt: syncNow,
                updatedAt: syncNow
              },
              { merge: true }
            );
          }
        }
      } catch (err) {
        results.errors.push({ subjectId, error: err.message });
        for (const item of matchingDocs) {
          await db.collection('teacher_subject_assignments').doc(item.id).set(
            {
              driveFolderStatus: 'failed',
              driveFolderError: err.message || 'Provisioning failed',
              lastSyncAttemptAt: syncNow,
              updatedAt: syncNow
            },
            { merge: true }
          );
        }
      }
    }

    // Mark cooldown error flag so transient failures allow immediate retry (F-08)
    if (enforceCooldown && results.errors.length > 0 && typeof db.collection === 'function') {
      try {
        await db.collection('faculty_storage_integrations').doc(cleanTeacherUid).set(
          { ensureFoldersCooldownUntil: 0, ensureFoldersLastHadErrors: true },
          { merge: true }
        );
      } catch {
        // Non-fatal
      }
    }

    return results;
    })();

    this.ensureTeacherLocks.set(cleanTeacherUid, runTask);
    try {
      return await runTask;
    } finally {
      this.ensureTeacherLocks.delete(cleanTeacherUid);
    }
  }

  /**
   * Verifies that a teacher has an active assignment and authorization for a subject folder.
   * Guarantees that a stored folder ID does not grant authorization after assignment revocation.
   *
   * @param {string} teacherUid
   * @param {string} subjectId
   * @returns {Promise<boolean>}
   */
  async verifyTeacherSubjectAuthorization(teacherUid, subjectId) {
    if (!teacherUid || !subjectId) return false;
    const db = this.getDb();
    const assignmentsSnap = await db.collection('teacher_subject_assignments')
      .where('teacherUid', '==', teacherUid.trim())
      .where('subjectId', '==', subjectId.trim())
      .where('status', '==', 'active')
      .get();
    return !assignmentsSnap.empty;
  }

  /**
   * Retrieves all subjects assigned to the authenticated faculty member.
   *
   * @param {string} teacherUid - Authenticated faculty UID
   * @returns {Promise<Array<object>>}
   */
  async getMyAssignedSubjects(teacherUid) {
    const caller = await this.getValidatedUserProfile(teacherUid);
    const db = this.getDb();

    const snapshot = await db.collection('teacher_subject_assignments')
      .where('teacherUid', '==', caller.uid)
      .where('status', '==', 'active')
      .get();

    return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
  }
}

export const subjectService = new SubjectService();
export default subjectService;
