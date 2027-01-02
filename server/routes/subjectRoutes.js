import express from 'express';
import { verifyFirebaseToken } from '../middleware/authMiddleware.js';
import { subjectService } from '../services/subjectService.js';
import { planTeacherSubjectFolderReconciliation } from '../services/subjectFolderReconciliationService.js';
import { googleDriveService } from '../services/googleDriveService.js';
import { assertAccountActive, assertStaffPreAuthorized, assertValidInstitution } from '../utils/accountAuthz.js';

export const subjectRouter = express.Router();
const router = subjectRouter;

function sendSubjectError(res, error, fallbackCode, fallbackMessage) {
  const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
  return res.status(statusCode).json({
    success: false,
    code: error?.code || fallbackCode,
    error: statusCode >= 500 ? fallbackMessage : (error?.message || fallbackMessage)
  });
}

/**
 * POST /api/subjects
 * Creates a new academic curriculum subject.
 * Protected by verifyFirebaseToken (Director / Admin only).
 */
router.post('/', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { name, code, department, year, institution, description } = req.body || {};

    const subject = await subjectService.createSubject({
      callerUid,
      name,
      code,
      department,
      year,
      institution,
      description
    });

    return res.status(201).json({
      success: true,
      message: 'Subject created successfully.',
      subject
    });
  } catch (error) {
    console.error('[SubjectRoutes] Failed to create subject:', error?.code || error?.name || 'SUBJECT_CREATE_FAILED');
    return sendSubjectError(res, error, 'SUBJECT_CREATE_FAILED', 'Failed to create subject. Please try again.');
  }
});

/**
 * GET /api/subjects
 * Retrieves subjects filtered by academic scope and role permissions.
 * Protected by verifyFirebaseToken.
 */
router.get('/', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { department, year, institution } = req.query;

    const subjects = await subjectService.getSubjects({
      callerUid,
      department,
      year,
      institution
    });

    return res.json({
      success: true,
      subjects
    });
  } catch (error) {
    console.error('[SubjectRoutes] Failed to fetch subjects:', error?.code || error?.name || 'SUBJECT_FETCH_FAILED');
    return sendSubjectError(res, error, 'SUBJECT_FETCH_FAILED', 'Failed to load subjects. Please try again.');
  }
});

/**
 * GET /api/subjects/my-subjects
 * Retrieves all subjects assigned to the authenticated faculty member.
 * Protected by verifyFirebaseToken.
 */
router.get('/my-subjects', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const assignments = await subjectService.getMyAssignedSubjects(callerUid);
    return res.json({
      success: true,
      assignments
    });
  } catch (error) {
    console.error('[SubjectRoutes] Failed to fetch teacher subjects:', error?.code || error?.name || 'TEACHER_SUBJECTS_FAILED');
    return sendSubjectError(res, error, 'TEACHER_SUBJECTS_FAILED', 'Failed to load assigned subjects. Please try again.');
  }
});

/**
 * Shared authorization guard for faculty self-scoped Drive folder endpoints (F-13).
 */
async function authorizeFacultyFolderCaller(req, res) {
  const callerUid = req.userId;
  if (!callerUid) {
    res.status(401).json({
      success: false,
      error: 'Unauthorized: User identity could not be verified.'
    });
    return null;
  }
  const db = subjectService.getDb();
  const userSnap = await db.collection('users').doc(callerUid).get();
  if (!userSnap.exists) {
    res.status(403).json({ success: false, code: 'USER_NOT_FOUND', error: 'Forbidden: User profile not found.' });
    return null;
  }
  const userData = userSnap.data() || {};
  assertAccountActive(userData);
  assertValidInstitution(userData);
  const role = String(userData.role || '').toLowerCase().trim();
  if (role !== 'faculty' && role !== 'teacher' && role !== 'director') {
    res.status(403).json({ success: false, code: 'FORBIDDEN_ROLE', error: 'Forbidden: Insufficient permissions.' });
    return null;
  }
  await assertStaffPreAuthorized({
    db,
    email: userData.email || req.userEmail,
    requestedRole: role === 'director' ? 'director' : 'faculty'
  });
  return { callerUid, db };
}

/**
 * GET /api/subjects/my-subjects/folder-status
 * Strictly read-only dry-run reconciliation status for the authenticated faculty member.
 * Performs ZERO Google Drive or Firestore mutations and ZERO global collection scans (F-01).
 */
router.get('/my-subjects/folder-status', verifyFirebaseToken, async (req, res) => {
  try {
    const auth = await authorizeFacultyFolderCaller(req, res);
    if (!auth) return;

    const plan = await planTeacherSubjectFolderReconciliation({
      db: auth.db,
      driveService: googleDriveService,
      teacherUid: auth.callerUid,
      dryRun: true
    });
    res.set('Cache-Control', 'private, no-store');
    return res.json({ success: true, plan });
  } catch (error) {
    console.error('[SubjectRoutes] Failed to inspect subject folder status:', error?.code || error?.name || 'FOLDER_STATUS_FAILED');
    return sendSubjectError(res, error, 'FOLDER_STATUS_FAILED', 'Failed to inspect subject folder status.');
  }
});

/**
 * POST /api/subjects/my-subjects/ensure-folders
 * Idempotent, non-destructive subject folder reconciliation for the authenticated faculty member ONLY.
 * Never performs physical migration of legacy-root folders and never accepts a foreign teacherUid.
 * Includes durable cross-instance per-user cooldown (F-08) and private no-store caching header (F-11).
 */
router.post('/my-subjects/ensure-folders', verifyFirebaseToken, async (req, res) => {
  try {
    const auth = await authorizeFacultyFolderCaller(req, res);
    if (!auth) return;

    res.set('Cache-Control', 'private, no-store');
    const summary = await subjectService.ensureTeacherSubjectFolders(auth.callerUid, null, { enforceCooldown: true });
    if (summary?.throttled) {
      const retrySec = Math.max(1, Math.ceil((summary.retryAfterMs || 1000) / 1000));
      res.set('Retry-After', String(retrySec));
      return res.status(429).json({
        success: false,
        code: 'RECONCILE_COOLDOWN',
        retryAfterMs: summary.retryAfterMs,
        error: 'Subject folder synchronization recently completed. Please wait a moment before retrying.'
      });
    }
    return res.json({ success: true, ...summary });
  } catch (error) {
    console.error('[SubjectRoutes] Failed to ensure subject folders:', error?.code || error?.name || 'ENSURE_FOLDERS_FAILED');
    return sendSubjectError(res, error, 'ENSURE_FOLDERS_FAILED', 'Failed to synchronize subject folders.');
  }
});

/**
 * GET /api/subjects/assignments
 * Retrieves teacher-subject assignments with role-based scoping.
 * Protected by verifyFirebaseToken.
 */
router.get('/assignments', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { teacherUid, subjectId, department, year, section } = req.query;

    const assignments = await subjectService.getTeacherSubjectAssignments({
      callerUid,
      teacherUid,
      subjectId,
      department,
      year,
      section
    });

    return res.json({
      success: true,
      assignments
    });
  } catch (error) {
    console.error('[SubjectRoutes] Failed to fetch subject assignments:', error?.code || error?.name || 'ASSIGNMENTS_FETCH_FAILED');
    return sendSubjectError(res, error, 'ASSIGNMENTS_FETCH_FAILED', 'Failed to load subject assignments. Please try again.');
  }
});

/**
 * POST /api/subjects/assignments
 * POST /api/subjects/:subjectId/assignments
 * Assigns an authorized faculty member to teach a subject.
 * Protected by verifyFirebaseToken (Director / Admin only).
 */
const handleAssignTeacher = async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const subjectId = req.params.subjectId || req.body.subjectId;
    const { assignedTeacherUid, targetTeacherUid, facultyId, teacherUid, section } = req.body || {};
    const effectiveTeacherUid = assignedTeacherUid || targetTeacherUid || facultyId || teacherUid;

    const result = await subjectService.assignTeacherToSubject({
      callerUid,
      teacherUid: effectiveTeacherUid,
      subjectId,
      section
    });

    return res.status(result.isExisting ? 200 : 201).json({
      success: true,
      message: result.isExisting
        ? 'Teacher is already assigned to this subject.'
        : 'Teacher assigned to subject successfully.',
      assignment: result.assignment
    });
  } catch (error) {
    console.error('[SubjectRoutes] Failed to assign teacher to subject:', error?.code || error?.name || 'ASSIGNMENT_FAILED');
    return sendSubjectError(res, error, 'ASSIGNMENT_FAILED', 'Failed to assign teacher to subject. Please try again.');
  }
};

router.post('/assignments', verifyFirebaseToken, handleAssignTeacher);
router.post('/:subjectId/assignments', verifyFirebaseToken, handleAssignTeacher);

/**
 * DELETE /api/subjects/assignments/:assignmentId
 * Revokes a teacher-subject assignment.
 * Protected by verifyFirebaseToken (Director / Admin only).
 */
router.delete('/assignments/:assignmentId', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { assignmentId } = req.params;
    const result = await subjectService.deleteTeacherSubjectAssignment({
      callerUid,
      assignmentId
    });

    return res.json(result);
  } catch (error) {
    console.error('[SubjectRoutes] Failed to revoke subject assignment:', error?.code || error?.name || 'REVOKE_FAILED');
    return sendSubjectError(res, error, 'REVOKE_FAILED', 'Failed to revoke subject assignment. Please try again.');
  }
});

/**
 * GET /api/subjects/:subjectId
 * Retrieves a single subject record.
 * Protected by verifyFirebaseToken.
 */
router.get('/:subjectId', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { subjectId } = req.params;
    const subject = await subjectService.getSubjectById({ callerUid, subjectId });

    return res.json({
      success: true,
      subject
    });
  } catch (error) {
    console.error('[SubjectRoutes] Failed to fetch subject:', error?.code || error?.name || 'SUBJECT_FETCH_FAILED');
    return sendSubjectError(res, error, 'SUBJECT_FETCH_FAILED', 'Failed to load subject. Please try again.');
  }
});

/**
 * PATCH /api/subjects/:subjectId
 * PUT /api/subjects/:subjectId
 * Updates an existing curriculum subject's metadata (name, code, description).
 * Protected by verifyFirebaseToken (Director / Admin only).
 */
const handleUpdateSubject = async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { subjectId } = req.params;
    const { name, code, description } = req.body || {};

    const subject = await subjectService.updateSubject({
      callerUid,
      subjectId,
      name,
      code,
      description
    });

    return res.json({
      success: true,
      message: 'Subject updated successfully.',
      subject
    });
  } catch (error) {
    console.error('[SubjectRoutes] Failed to update subject:', error?.code || error?.name || 'SUBJECT_UPDATE_FAILED');
    return sendSubjectError(res, error, 'SUBJECT_UPDATE_FAILED', 'Failed to update subject. Please try again.');
  }
};

router.patch('/:subjectId', verifyFirebaseToken, handleUpdateSubject);
router.put('/:subjectId', verifyFirebaseToken, handleUpdateSubject);

/**
 * DELETE /api/subjects/:subjectId
 * Safely deletes a subject if not in use.
 * Protected by verifyFirebaseToken (Director / Admin only).
 */
router.delete('/:subjectId', verifyFirebaseToken, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { subjectId } = req.params;
    const result = await subjectService.deleteSubject({ callerUid, subjectId });

    return res.json(result);
  } catch (error) {
    console.error('[SubjectRoutes] Failed to delete subject:', error?.code || error?.name || 'SUBJECT_DELETE_FAILED');
    return sendSubjectError(res, error, 'SUBJECT_DELETE_FAILED', 'Failed to delete subject. Please try again.');
  }
});

export default subjectRouter;
