import express from 'express';
import { verifyFirebaseToken, assertNoIdentitySpoofing } from '../middleware/authMiddleware.js';
import { attendanceBulkService } from '../services/attendanceService.js';

export const attendanceRouter = express.Router();
const router = attendanceRouter;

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
    return res.status(statusCode).json(payload);
  }
});

export default attendanceRouter;
