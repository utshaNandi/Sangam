import express from 'express';
import { verifyFirebaseToken, assertNoIdentitySpoofing } from '../middleware/authMiddleware.js';
import { attendanceBulkService } from '../services/attendanceService.js';

export const attendanceRouter = express.Router();
const router = attendanceRouter;

/**
 * GET /api/attendance/roster
 * Returns the authoritative eligible student roster for an authorized faculty class.
 * Uses the exact same authorization checks and eligibility/deduplication rules as
 * POST /api/attendance/bulk (rosterMode='complete').
 *
 * Protected by verifyFirebaseToken (checkRevoked=true) and assertNoIdentitySpoofing.
 * Permitted under LOCAL_READ_ONLY_MODE (read-only GET).
 */
router.get('/roster', verifyFirebaseToken, assertNoIdentitySpoofing, async (req, res) => {
  res.set({
    'Cache-Control': 'private, no-store, no-cache, must-revalidate',
    'Pragma': 'no-cache',
    'Expires': '0',
    'Vary': 'Authorization, Origin'
  });

  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const { department, year, section, institution } = req.query || {};
    const result = await attendanceBulkService.getAttendanceRoster({
      callerUid,
      callerEmail: req.userEmail || '',
      institution,
      department,
      year,
      section
    });

    return res.status(200).json({
      success: true,
      students: result.students,
      count: result.count,
      scope: {
        institution: result.institution,
        department: result.department,
        year: result.year,
        section: result.section
      }
    });
  } catch (error) {
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    if (statusCode >= 500) {
      console.error('[AttendanceRoutes] Roster fetch error:', error?.code || error?.name || 'INTERNAL_ERROR');
    }
    return res.status(statusCode).json({
      success: false,
      code: error?.code || 'ATTENDANCE_ROSTER_FETCH_FAILED',
      error: isProd && statusCode >= 500
        ? 'Failed to load attendance roster. Please try again.'
        : (error?.message || 'Failed to load attendance roster.'),
      ...(error?.conflictGroupCount !== undefined ? { conflictGroupCount: error.conflictGroupCount } : {}),
      ...(error?.affectedUidCount !== undefined ? { affectedUidCount: error.affectedUidCount } : {})
    });
  }
});

/**
 * POST /api/attendance/bulk
 * Atomically saves period attendance records and session metadata inside a single
 * Firestore transaction via the trusted backend.
 *
 * Protected by verifyFirebaseToken (with checkRevoked=true) and assertNoIdentitySpoofing.
 * Automatically blocked by LOCAL_READ_ONLY_MODE guard in server.js during local read-only mode.
 */
router.post('/bulk', verifyFirebaseToken, assertNoIdentitySpoofing, async (req, res) => {
  try {
    const callerUid = req.userId;
    if (!callerUid) {
      return res.status(401).json({
        success: false,
        code: 'UNAUTHORIZED',
        error: 'Unauthorized: User identity could not be verified.'
      });
    }

    const {
      sessionInfo,
      studentStatuses,
      records,
      expectedUpdatedAt,
      expectedExists,
      rosterMode
    } = req.body || {};

    const result = await attendanceBulkService.saveBulkAttendance({
      callerUid,
      callerEmail: req.userEmail || '',
      sessionInfo,
      studentStatuses,
      records,
      expectedUpdatedAt,
      expectedExists,
      rosterMode
    });

    return res.status(200).json({
      success: true,
      message: 'Attendance saved atomically.',
      sessionId: result.sessionId,
      summary: {
        presentCount: result.presentCount,
        absentCount: result.absentCount,
        totalStudents: result.totalStudents,
        recordCount: result.recordCount,
        period: result.period,
        date: result.date,
        markedAt: result.markedAt,
        previousTotalsConsistent: result.previousTotalsConsistent,
        rosterMode: result.rosterMode,
        ...(result.activeClassCount !== undefined ? { activeClassCount: result.activeClassCount, missingActiveCount: result.missingActiveCount } : {})
      }
    });
  } catch (error) {
    const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
    const isProd = process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
    if (statusCode >= 500) {
      console.error('[AttendanceRoutes] Bulk save error:', error?.code || error?.name || 'INTERNAL_ERROR');
    }
    const payload = {
      success: false,
      code: error?.code || 'ATTENDANCE_BULK_SAVE_FAILED',
      error: isProd && statusCode >= 500
        ? 'Failed to save attendance atomically. Please try again.'
        : (error?.message || 'Failed to save attendance atomically.')
    };
    if (error?.failedStudentUid) payload.failedStudentUid = error.failedStudentUid;
    if (error?.missingActiveCount !== undefined) payload.missingActiveCount = error.missingActiveCount;
    if (error?.activeClassCount !== undefined) payload.activeClassCount = error.activeClassCount;
    if (error?.conflictGroupCount !== undefined) payload.conflictGroupCount = error.conflictGroupCount;
    if (error?.affectedUidCount !== undefined) payload.affectedUidCount = error.affectedUidCount;
    return res.status(statusCode).json(payload);
  }
});

export default attendanceRouter;
