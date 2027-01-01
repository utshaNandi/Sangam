/**
 * Shared pure helpers for computing Student Dashboard assignment counts and
 * status consistently with StudentAssignments.jsx using the `isSubmitted` and
 * `submission` fields already returned by GET /api/assignments.
 */

export function isAssignmentDeadlinePassed(dueDate, referenceTime = Date.now()) {
  if (!dueDate) return false;
  const raw = String(dueDate).trim();
  if (!raw) return false;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? new Date(`${raw}T23:59:59.999`)
    : new Date(raw);
  if (Number.isNaN(parsed.getTime())) return false;
  return Number(referenceTime) > parsed.getTime();
}

function isAssignmentSubmitted(assignment) {
  return Boolean(assignment?.isSubmitted || assignment?.submission);
}

function isAssignmentClosed(assignment) {
  return String(assignment?.status || '').trim().toLowerCase() === 'closed';
}

/**
 * Deduplicates assignments by ID (preferring submitted records if duplicates
 * ever occur) and computes consistent pending, upcoming, and submitted counts.
 *
 * Semantics:
 * - Submitted assignments are excluded from both pending and upcoming counts.
 * - Closed assignments are excluded from both pending and upcoming counts.
 * - Expired-but-open assignments are excluded from upcoming counts, while
 *   remaining in pendingAssignments with status 'Past Due'.
 * - Resubmissions remain a single submitted assignment and never increase counts.
 */
export function summarizeStudentAssignments(assignments = [], { nowMs = Date.now(), fallbackSection = '' } = {}) {
  const deduped = new Map();
  if (Array.isArray(assignments)) {
    for (const item of assignments) {
      if (!item || !item.id) continue;
      const existing = deduped.get(item.id);
      if (!existing) {
        deduped.set(item.id, item);
      } else if (!isAssignmentSubmitted(existing) && isAssignmentSubmitted(item)) {
        deduped.set(item.id, item);
      }
    }
  }

  let submittedCount = 0;
  let upcomingCount = 0;
  const pendingAssignments = [];

  for (const a of deduped.values()) {
    const submitted = isAssignmentSubmitted(a);
    const closed = isAssignmentClosed(a);
    const expired = isAssignmentDeadlinePassed(a.dueDate, nowMs);

    if (submitted) {
      submittedCount += 1;
      continue;
    }

    if (closed) {
      continue;
    }

    if (!expired) {
      upcomingCount += 1;
    }

    pendingAssignments.push({
      id: a.id,
      title: a.title,
      subject: a.subject || a.section || fallbackSection || '',
      dueDate: a.dueDate,
      status: expired ? 'Past Due' : 'Pending',
      isSubmitted: submitted,
      isPastDue: expired,
      progress: submitted ? 100 : 0
    });
  }

  return {
    totalCount: deduped.size,
    submittedCount,
    pendingCount: pendingAssignments.length,
    upcomingCount,
    pendingAssignments
  };
}
