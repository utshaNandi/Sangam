/**
 * TEST-ONLY Helper: Direct client-side Firestore bulk attendance writer.
 *
 * Lives strictly under `tests/helpers/` (excluded from `src/` and production `dist/` bundles)
 * so Firestore security-rule regression tests can exercise direct client `writeBatch` rules
 * without keeping any fallback/bypass writer in production application code.
 */

import { doc, getDoc, writeBatch } from 'firebase/firestore';
import {
  generateSessionId,
  normalizeTeachingPeriod,
  diagnoseAttendanceWriteError
} from '../../src/services/attendanceService.js';

export async function savePeriodAttendanceDirectForRulesTest({ sessionInfo, studentStatuses, teacherUid }, dbInstance) {
  const { institution, department, year, section, date, period } = sessionInfo || {};
  if (!sessionInfo) {
    throw new Error(`Invalid teaching period: "${period}".`);
  }
  const periodNumber = normalizeTeachingPeriod(period);
  const sessionId = generateSessionId({ ...sessionInfo, period: periodNumber });
  const markedAt = new Date().toISOString();

  if (!teacherUid) {
    throw new Error('Teacher UID is required to record attendance.');
  }

  let presentCount = 0;
  let absentCount = 0;
  for (const [studentUid, recordData] of Object.entries(studentStatuses)) {
    const status = typeof recordData === 'object' ? recordData.status : recordData;
    if (status === 'Present') presentCount++;
    else if (status === 'Absent') absentCount++;
    else throw new Error(`Invalid attendance status for student ${studentUid}: "${status}". Must be "Present" or "Absent".`);
  }
  const totalStudents = presentCount + absentCount;

  const sessionRef = doc(dbInstance, 'attendance_sessions', sessionId);
  let sessionCreatorUid = teacherUid;
  try {
    const existingSessionSnap = await getDoc(sessionRef);
    if (existingSessionSnap.exists()) {
      sessionCreatorUid = existingSessionSnap.data()?.markedBy || teacherUid;
    }
  } catch {
    // Session may not exist yet
  }

  const entries = Object.entries(studentStatuses);
  const CHUNK_SIZE = 200;
  let committedRecordCount = 0;

  try {
    for (let i = 0; i < entries.length; i += CHUNK_SIZE) {
      const chunk = entries.slice(i, i + CHUNK_SIZE);
      const isLastChunk = (i + CHUNK_SIZE) >= entries.length;
      const batch = writeBatch(dbInstance);

      for (const [studentUid, recordData] of chunk) {
        const status = typeof recordData === 'object' ? recordData.status : recordData;
        const studentName = typeof recordData === 'object' ? recordData.name : '';
        const studentRoll = typeof recordData === 'object' ? recordData.roll : '';
        const recordRef = doc(dbInstance, 'attendance_records', `${sessionId}_${studentUid}`);
        const payload = {
          sessionId,
          institution,
          department,
          year,
          section,
          date,
          period: periodNumber,
          studentUid,
          status,
          markedBy: teacherUid,
          markedAt
        };
        if (studentName) payload.studentName = studentName;
        if (studentRoll) payload.studentRoll = studentRoll;
        batch.set(recordRef, payload, { merge: true });
      }

      if (isLastChunk) {
        batch.set(sessionRef, {
          sessionId,
          institution,
          department,
          year,
          section,
          date,
          period: periodNumber,
          markedBy: sessionCreatorUid,
          markedAt,
          presentCount,
          absentCount,
          totalStudents
        }, { merge: true });
      }

      await batch.commit();
      committedRecordCount += chunk.length;
    }
  } catch (err) {
    let diagnostic = null;
    try {
      diagnostic = await diagnoseAttendanceWriteError(
        { sessionInfo: { ...sessionInfo, period: periodNumber }, studentStatuses, teacherUid },
        err,
        dbInstance
      );
    } catch {
      // Preserve original error
    }
    const detail = committedRecordCount > 0
      ? `${committedRecordCount} of ${entries.length} records were already committed in an earlier batch; existing records were preserved (no destructive rollback performed).`
      : 'No records were committed; existing attendance was preserved.';
    const wrappedError = new Error(`Bulk attendance save failed: ${err.message}. ${detail}`);
    wrappedError.code = err?.code || 'permission-denied';
    wrappedError.originalError = err;
    wrappedError.committedRecordCount = committedRecordCount;
    if (diagnostic) wrappedError.diagnostic = diagnostic;
    throw wrappedError;
  }

  return sessionId;
}
