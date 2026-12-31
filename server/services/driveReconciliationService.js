/**
 * Bounded, Retry-Safe Google Drive Reconciliation Service
 * (Batch 10.8B / FD-012 Option B + Batch 10.8C ARCH-02 hardening).
 *
 * ARCHITECTURE:
 * - Ordinary listings read trusted Firestore metadata directly (ZERO per-file Drive calls).
 * - On-access previews/downloads/mutations perform current Drive verification.
 * - Periodic / opportunistic / externally triggered reconciliation uses this service in
 *   bounded, quota-safe batches with optional distributed Firestore lease coordination.
 *
 * FALSE-DELETION GUARANTEE:
 * - NEVER marks an academic record deleted due to timeout, 401, 403, ambiguous 404, 410,
 *   429, 5xx, expired OAuth, generation mismatch, malformed response, incomplete pagination,
 *   truncated listing, missing permission metadata, temporary sync failure, account
 *   disconnect, or cache expiration.
 *
 * EXECUTION MODES (clearly distinguished):
 * - On-access verification: studyMaterialService.getStudyMaterialById() / download routes.
 * - Request-triggered / opportunistic: triggerOpportunisticReconciliation() (bounded, non-blocking).
 * - Manually triggered / external scheduler: POST /api/study-materials/reconcile (Vercel Cron / Cloud Scheduler).
 * - Guaranteed off-traffic scheduled execution requires an external scheduler in serverless production
 *   (this service never relies exclusively on an in-memory timer).
 */

import crypto from 'node:crypto';
import { driveSyncCache } from './driveSyncCache.js';

// Legacy Batch 10.8B 6-state enum (preserved for 100% backward compatibility)
export const AVAILABILITY_STATES = Object.freeze({
  VERIFIED_AVAILABLE: 'verified_available',
  TEMPORARILY_UNAVAILABLE: 'temporarily_unavailable',
  ACCESS_UNCERTAIN: 'access_uncertain',
  PERMISSION_UNAVAILABLE: 'permission_unavailable',
  CONFIRMED_TRASHED: 'confirmed_trashed',
  CONFIRMED_DELETED: 'confirmed_deleted'
});

// Complete Batch 10.8C ARCH-02 9-state internal availability classification contract
export const CANONICAL_AVAILABILITY_STATES = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  TRASHED_CONFIRMED: 'TRASHED_CONFIRMED',
  DELETED_CONFIRMED: 'DELETED_CONFIRMED',
  ACCESS_UNCERTAIN: 'ACCESS_UNCERTAIN',
  PERMISSION_UNAVAILABLE: 'PERMISSION_UNAVAILABLE',
  AUTHORIZATION_EXPIRED: 'AUTHORIZATION_EXPIRED',
  TEMPORARILY_UNAVAILABLE: 'TEMPORARILY_UNAVAILABLE',
  DISCONNECTED: 'DISCONNECTED',
  VERIFICATION_INCOMPLETE: 'VERIFICATION_INCOMPLETE'
});

export const DEFAULT_RECONCILE_FRESHNESS_MS = 15 * 60 * 1000; // 15 min
export const DEFAULT_RECONCILE_MAX_ITEMS = 25;
export const DEFAULT_RETRY_BACKOFF_BASE_MS = 30 * 1000; // 30 s
export const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000; // 5 min distributed lock
export const RECONCILE_LOCKS_COLLECTION = 'reconciliation_locks';

const NON_DELETION_CAUSES = new Set([
  'timeout',
  'temporary_error',
  'temporarily_unavailable',
  'http_401',
  'http_403',
  'http_404_ambiguous',
  'http_410_unconfirmed',
  'http_429',
  'http_500',
  'http_502',
  'http_503',
  'http_5xx',
  'revoked',
  'authorization_expired',
  'generation_mismatch',
  'account_mismatch',
  'disconnected',
  'auth_error',
  'permission_denied',
  'permission_unavailable',
  'ambiguous',
  'access_uncertain',
  'malformed_response',
  'incomplete_pagination',
  'verification_incomplete',
  'truncated_listing',
  'missing_permission_metadata',
  'sync_failure',
  'cache_expired',
  'invalid_arguments',
  'unauthorized_folder',
  'error'
]);

const activeReconciliations = new Map();

/**
 * Classifies a raw `verifyDriveFileAvailability()` result into one of the 9 canonical
 * Batch 10.8C ARCH-02 availability states. Never proves permanent deletion from an
 * ambiguous HTTP 404, 410, timeout, malformed payload, or temporary failure.
 */
export function classifyCanonicalAvailability(result) {
  if (!result || typeof result !== 'object') {
    return CANONICAL_AVAILABILITY_STATES.VERIFICATION_INCOMPLETE;
  }
  const st = String(result.status || '').trim().toLowerCase();

  if (result.accessible === true && result.trashed !== true && result.incomplete !== true) {
    return CANONICAL_AVAILABILITY_STATES.AVAILABLE;
  }
  if (result.trashed === true && result.confirmed === true && result.ambiguous !== true) {
    return CANONICAL_AVAILABILITY_STATES.TRASHED_CONFIRMED;
  }
  if (st === 'trashed' && result.ambiguous !== true) {
    return CANONICAL_AVAILABILITY_STATES.TRASHED_CONFIRMED;
  }
  if ((st === 'confirmed_deleted' || st === 'deleted_confirmed') && result.confirmed === true && result.ambiguous !== true) {
    return CANONICAL_AVAILABILITY_STATES.DELETED_CONFIRMED;
  }
  if (st === 'disconnected') {
    return CANONICAL_AVAILABILITY_STATES.DISCONNECTED;
  }
  if (st === 'revoked' || st === 'authorization_expired' || st === 'generation_mismatch' || st === 'account_mismatch' || st === 'auth_error') {
    return CANONICAL_AVAILABILITY_STATES.AUTHORIZATION_EXPIRED;
  }
  if (st === 'permission_denied' || st === 'permission_unavailable') {
    return CANONICAL_AVAILABILITY_STATES.PERMISSION_UNAVAILABLE;
  }
  if (st === 'verification_incomplete' || st === 'malformed_response' || st === 'incomplete_pagination' || st === 'truncated_listing' || result.incomplete === true) {
    return CANONICAL_AVAILABILITY_STATES.VERIFICATION_INCOMPLETE;
  }
  if (result.temporaryError === true || st === 'temporary_error' || st === 'temporarily_unavailable' || st === 'timeout' || st === 'http_429' || st === 'http_500' || st === 'http_502' || st === 'http_503') {
    return CANONICAL_AVAILABILITY_STATES.TEMPORARILY_UNAVAILABLE;
  }
  return CANONICAL_AVAILABILITY_STATES.ACCESS_UNCERTAIN;
}

/**
 * Maps a 9-state canonical ARCH-02 state to the 6-state Batch 10.8B legacy state
 * for complete backward compatibility.
 */
export function toLegacyAvailabilityState(canonical) {
  switch (canonical) {
    case CANONICAL_AVAILABILITY_STATES.AVAILABLE:
      return AVAILABILITY_STATES.VERIFIED_AVAILABLE;
    case CANONICAL_AVAILABILITY_STATES.TRASHED_CONFIRMED:
      return AVAILABILITY_STATES.CONFIRMED_TRASHED;
    case CANONICAL_AVAILABILITY_STATES.DELETED_CONFIRMED:
      return AVAILABILITY_STATES.CONFIRMED_DELETED;
    case CANONICAL_AVAILABILITY_STATES.DISCONNECTED:
    case CANONICAL_AVAILABILITY_STATES.AUTHORIZATION_EXPIRED:
    case CANONICAL_AVAILABILITY_STATES.PERMISSION_UNAVAILABLE:
      return AVAILABILITY_STATES.PERMISSION_UNAVAILABLE;
    case CANONICAL_AVAILABILITY_STATES.TEMPORARILY_UNAVAILABLE:
      return AVAILABILITY_STATES.TEMPORARILY_UNAVAILABLE;
    case CANONICAL_AVAILABILITY_STATES.VERIFICATION_INCOMPLETE:
    case CANONICAL_AVAILABILITY_STATES.ACCESS_UNCERTAIN:
    default:
      return AVAILABILITY_STATES.ACCESS_UNCERTAIN;
  }
}

/**
 * Backward-compatible Batch 10.8B classifier (returns one of the 6 legacy states).
 */
export function classifyAvailabilityState(result) {
  return toLegacyAvailabilityState(classifyCanonicalAvailability(result));
}

export function isNonDeletionStatus(status) {
  return NON_DELETION_CAUSES.has(String(status || '').trim().toLowerCase());
}

/**
 * Computes bounded exponential retry backoff (capped at 1 hour).
 */
export function computeReconcileBackoffMs(attempt = 1, baseMs = DEFAULT_RETRY_BACKOFF_BASE_MS) {
  const exp = Math.min(Math.max(0, Number(attempt) - 1), 7);
  return Math.min(baseMs * (2 ** exp), 60 * 60 * 1000);
}

/**
 * Attempts to acquire a distributed Firestore lease for a reconciliation scope.
 * Returns { acquired: true, ownerId } or { acquired: false, reason }.
 */
async function acquireDistributedLease(db, scopeKey, { nowMs = Date.now(), leaseTtlMs = DEFAULT_LEASE_TTL_MS } = {}) {
  if (!db || typeof db.runTransaction !== 'function' || typeof db.collection !== 'function') {
    return { acquired: true, ownerId: null, distributed: false };
  }
  const safeDocId = String(scopeKey || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  const lockRef = db.collection(RECONCILE_LOCKS_COLLECTION).doc(safeDocId);
  const ownerId = `rec_${crypto.randomBytes(8).toString('hex')}`;
  try {
    let acquired = false;
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(lockRef);
      const data = snap && snap.exists ? (snap.data() || {}) : null;
      const heldUntil = Number(data?.leaseUntilMs || 0);
      if (data?.ownerId && heldUntil > nowMs) {
        acquired = false;
        return;
      }
      tx.set(lockRef, {
        scopeKey: String(scopeKey || 'default'),
        ownerId,
        leaseUntilMs: nowMs + leaseTtlMs,
        updatedAt: new Date(nowMs).toISOString()
      }, { merge: true });
      acquired = true;
    });
    return { acquired, ownerId: acquired ? ownerId : null, distributed: true, lockRef };
  } catch {
    // If lock collection is unavailable in a restricted mock, fall back to in-process coalescing.
    return { acquired: true, ownerId: null, distributed: false };
  }
}

async function releaseDistributedLease(lockInfo) {
  if (!lockInfo?.distributed || !lockInfo.ownerId || !lockInfo.lockRef) return;
  try {
    const db = lockInfo.lockRef._db || null;
    if (db && typeof db.runTransaction === 'function') {
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(lockInfo.lockRef);
        if (snap && snap.exists && snap.data()?.ownerId === lockInfo.ownerId) {
          tx.set(lockInfo.lockRef, { ownerId: null, leaseUntilMs: 0, releasedAt: new Date().toISOString() }, { merge: true });
        }
      });
    } else if (typeof lockInfo.lockRef.set === 'function') {
      await lockInfo.lockRef.set({ ownerId: null, leaseUntilMs: 0, releasedAt: new Date().toISOString() }, { merge: true });
    }
  } catch {
    // Lease expires safely by TTL.
  }
}

/**
 * Reconciles a bounded batch of Firestore study_material records against Google Drive.
 * Handles:
 * - Rename with stable driveFileId (non-destructive metadata update, no duplicates)
 * - Move inside coursework hierarchy (non-destructive parent update)
 * - Move outside authorized folder (flags ACCESS_UNCERTAIN without deleting)
 * - Confirmed trash (marks unavailable cleanly via reconcileStaleDrivePublications)
 * - Restoration from trash (records restorationPendingReview=true; NEVER auto-republishes)
 * - Retry backoff & oldest-attempt-first fairness (one failing file never starves batch)
 * - Optional distributed Firestore lease + in-process coalescing
 */
export async function reconcilePublishedMaterialsBatch({
  scopeKey = 'default',
  studyMaterialService,
  materials = [],
  maxItems = DEFAULT_RECONCILE_MAX_ITEMS,
  freshnessMs = DEFAULT_RECONCILE_FRESHNESS_MS,
  nowMs = Date.now(),
  encryptionKey = null,
  syncCache = driveSyncCache,
  useDistributedLease = false,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS
} = {}) {
  const cleanScope = String(scopeKey || 'default');
  if (activeReconciliations.has(cleanScope)) {
    return await activeReconciliations.get(cleanScope);
  }

  const runPromise = (async () => {
    const startMs = Date.now();
    const limit = Math.max(1, Math.min(Number(maxItems) || DEFAULT_RECONCILE_MAX_ITEMS, 100));
    const tokenCache = new Map();
    const fileResultCache = new Map();
    const affectedTeachers = new Set();

    const summary = {
      scopeKey: cleanScope,
      scanned: 0,
      skippedFresh: 0,
      skippedBackoff: 0,
      skippedLocked: false,
      verified: 0,
      available: 0,
      temporarilyUnavailable: 0,
      accessUncertain: 0,
      permissionUnavailable: 0,
      authorizationExpired: 0,
      disconnected: 0,
      verificationIncomplete: 0,
      confirmedTrashed: 0,
      confirmedDeleted: 0,
      renamedCount: 0,
      movedCount: 0,
      outsideHierarchyCount: 0,
      restorationDetectedCount: 0,
      reconciledRecords: 0,
      driveApiCalls: 0,
      coalesced: false,
      durationMs: 0
    };

    const db = typeof studyMaterialService?.getDb === 'function' ? studyMaterialService.getDb() : null;
    const lease = useDistributedLease
      ? await acquireDistributedLease(db, cleanScope, { nowMs, leaseTtlMs })
      : { acquired: true, ownerId: null, distributed: false };

    if (!lease.acquired) {
      summary.skippedLocked = true;
      summary.durationMs = Date.now() - startMs;
      return summary;
    }

    try {
      const nowIso = new Date(nowMs).toISOString();

      // Sort oldest-checked first so no single failing record can starve newer/stale records.
      const ordered = [...materials].sort((a, b) => {
        const ta = a?.lastReconcileAttemptAt ? new Date(a.lastReconcileAttemptAt).getTime() : 0;
        const tb = b?.lastReconcileAttemptAt ? new Date(b.lastReconcileAttemptAt).getTime() : 0;
        return ta - tb;
      });

      for (const mat of ordered) {
        if (summary.verified >= limit) break;
        summary.scanned++;
        if (!mat?.driveFileId || !mat?.teacherUid) continue;

        const wasTrashedOrUnavailable = mat.status === 'unavailable' &&
          (mat.availabilityStatus === 'trashed' || mat.availabilityStatus === 'deleted');

        // Skip permanently confirmed-deleted records; allow trashed records to be checked
        // for external restoration only after the freshness window elapses.
        if (mat.status === 'unavailable' && mat.availabilityStatus === 'deleted') {
          continue;
        }

        const lastVerifiedMs = mat.lastVerifiedAt ? new Date(mat.lastVerifiedAt).getTime() : 0;
        const lastAttemptMs = mat.lastReconcileAttemptAt ? new Date(mat.lastReconcileAttemptAt).getTime() : 0;
        const freshestMs = Math.max(lastVerifiedMs, wasTrashedOrUnavailable ? lastAttemptMs : 0);
        if (freshestMs > 0 && (nowMs - freshestMs) < freshnessMs) {
          summary.skippedFresh++;
          continue;
        }

        const nextRetryMs = mat.reconcileNextRetryAt ? new Date(mat.reconcileNextRetryAt).getTime() : 0;
        if (nextRetryMs > 0 && nowMs < nextRetryMs) {
          summary.skippedBackoff++;
          continue;
        }

        const cacheKey = `${mat.teacherUid}|${mat.driveFileId}`;
        let rawResult = fileResultCache.get(cacheKey);
        if (!rawResult) {
          summary.driveApiCalls++;
          rawResult = await studyMaterialService.verifyDriveFileAvailability(
            mat.driveFileId,
            mat.teacherUid,
            {
              encryptionKey,
              tokenCache,
              expectedFolderId: mat.expectedFolderId || undefined,
              expectedConnectionGeneration: mat.connectionGeneration,
              expectedGoogleAccountId: mat.googleAccountId
            }
          );
          fileResultCache.set(cacheKey, rawResult);
        }

        summary.verified++;
        const canonical = classifyCanonicalAvailability(rawResult);
        const legacyState = toLegacyAvailabilityState(canonical);

        if (canonical === CANONICAL_AVAILABILITY_STATES.AVAILABLE) summary.available++;
        else if (canonical === CANONICAL_AVAILABILITY_STATES.TEMPORARILY_UNAVAILABLE) summary.temporarilyUnavailable++;
        else if (canonical === CANONICAL_AVAILABILITY_STATES.PERMISSION_UNAVAILABLE) summary.permissionUnavailable++;
        else if (canonical === CANONICAL_AVAILABILITY_STATES.AUTHORIZATION_EXPIRED) summary.authorizationExpired++;
        else if (canonical === CANONICAL_AVAILABILITY_STATES.DISCONNECTED) summary.disconnected++;
        else if (canonical === CANONICAL_AVAILABILITY_STATES.VERIFICATION_INCOMPLETE) summary.verificationIncomplete++;
        else if (canonical === CANONICAL_AVAILABILITY_STATES.TRASHED_CONFIRMED) summary.confirmedTrashed++;
        else if (canonical === CANONICAL_AVAILABILITY_STATES.DELETED_CONFIRMED) summary.confirmedDeleted++;
        else summary.accessUncertain++;

        // Confirmed trash transition (idempotent)
        if (canonical === CANONICAL_AVAILABILITY_STATES.TRASHED_CONFIRMED) {
          if (!wasTrashedOrUnavailable) {
            const count = await studyMaterialService.reconcileStaleDrivePublications(
              mat.driveFileId,
              'trashed',
              rawResult?.reason || 'File confirmed in Google Drive trash'
            );
            summary.reconciledRecords += count;
            if (count > 0) affectedTeachers.add(mat.teacherUid);
          } else if (db && mat.id) {
            try {
              await db.collection('study_materials').doc(mat.id).set({ lastReconcileAttemptAt: nowIso }, { merge: true });
            } catch { /* non-fatal */ }
          }
          continue;
        }

        // Confirmed deletion transition (only when independently proven)
        if (canonical === CANONICAL_AVAILABILITY_STATES.DELETED_CONFIRMED) {
          const count = await studyMaterialService.reconcileStaleDrivePublications(
            mat.driveFileId,
            'deleted',
            rawResult?.reason || 'File confirmed permanently deleted'
          );
          summary.reconciledRecords += count;
          if (count > 0) affectedTeachers.add(mat.teacherUid);
          continue;
        }

        // External file moved outside its authorized coursework folder
        if (rawResult?.status === 'unauthorized_folder') {
          summary.outsideHierarchyCount++;
          affectedTeachers.add(mat.teacherUid);
          if (db && mat.id) {
            try {
              await db.collection('study_materials').doc(mat.id).set({
                lastReconcileAttemptAt: nowIso,
                availabilityState: AVAILABILITY_STATES.ACCESS_UNCERTAIN,
                canonicalAvailabilityState: CANONICAL_AVAILABILITY_STATES.ACCESS_UNCERTAIN,
                folderStatus: 'outside_authorized_hierarchy',
                reconcileAttempts: Math.min((Number(mat.reconcileAttempts) || 0) + 1, 8),
                reconcileNextRetryAt: new Date(nowMs + computeReconcileBackoffMs((Number(mat.reconcileAttempts) || 0) + 1)).toISOString()
              }, { merge: true });
            } catch { /* non-fatal */ }
          }
          continue;
        }

        // Non-destructive metadata updates for AVAILABLE (rename/move/restoration) or uncertain retry backoff
        if (db && mat.id) {
          const patch = {
            lastReconcileAttemptAt: nowIso,
            availabilityState: legacyState,
            canonicalAvailabilityState: canonical
          };

          if (canonical === CANONICAL_AVAILABILITY_STATES.AVAILABLE) {
            patch.lastVerifiedAt = nowIso;
            patch.reconcileAttempts = 0;
            patch.reconcileNextRetryAt = null;
            patch.folderStatus = 'verified_in_hierarchy';

            const meta = rawResult?.metadata;
            // External rename with stable driveFileId — never duplicate!
            if (meta?.name && mat.driveFileName && meta.name !== mat.driveFileName) {
              patch.driveFileName = meta.name;
              patch.lastSyncedName = meta.name;
              patch.renamedDetectedAt = nowIso;
              summary.renamedCount++;
              affectedTeachers.add(mat.teacherUid);
            }
            // External move within permitted coursework hierarchy — preserve ID!
            const currentParent = Array.isArray(meta?.parents) && meta.parents.length > 0 ? meta.parents[0] : null;
            if (currentParent && mat.lastObservedParentId && currentParent !== mat.lastObservedParentId) {
              patch.lastObservedParentId = currentParent;
              patch.movedDetectedAt = nowIso;
              summary.movedCount++;
              affectedTeachers.add(mat.teacherUid);
            } else if (currentParent && !mat.lastObservedParentId) {
              patch.lastObservedParentId = currentParent;
            }
            // External restoration from trash — record review flag, NEVER auto-republish!
            if (wasTrashedOrUnavailable) {
              patch.restorationDetectedAt = nowIso;
              patch.restorationPendingReview = true;
              patch.lastObservedAvailability = CANONICAL_AVAILABILITY_STATES.AVAILABLE;
              summary.restorationDetectedCount++;
              affectedTeachers.add(mat.teacherUid);
            }
          } else {
            const attempts = Math.min((Number(mat.reconcileAttempts) || 0) + 1, 8);
            patch.reconcileAttempts = attempts;
            patch.reconcileNextRetryAt = new Date(nowMs + computeReconcileBackoffMs(attempts)).toISOString();
          }

          try {
            const ref = db.collection('study_materials').doc(mat.id);
            if (ref && typeof ref.set === 'function') {
              await ref.set(patch, { merge: true });
            }
          } catch {
            // Never fail batch or delete academic records on metadata write failure.
          }
        }
      }

      if (syncCache && typeof syncCache.invalidateTeacher === 'function') {
        for (const uid of affectedTeachers) {
          syncCache.invalidateTeacher(uid);
        }
      }
      summary.durationMs = Date.now() - startMs;
      return summary;
    } finally {
      if (lease.distributed) {
        await releaseDistributedLease(lease);
      }
    }
  })();

  activeReconciliations.set(cleanScope, runPromise);
  try {
    return await runPromise;
  } finally {
    activeReconciliations.delete(cleanScope);
  }
}

/**
 * Non-blocking, bounded request-triggered reconciliation helper.
 * Safe for opportunistic calls without adding latency to ordinary listings.
 */
export function triggerOpportunisticReconciliation(opts = {}) {
  const scopeKey = String(opts.scopeKey || 'default');
  if (activeReconciliations.has(scopeKey)) return false;
  setImmediate(() => {
    reconcilePublishedMaterialsBatch(opts).catch(() => {
      // Non-blocking background hint only; failures leave academic records intact.
    });
  });
  return true;
}

export function getActiveReconciliationCount() {
  return activeReconciliations.size;
}

export default {
  AVAILABILITY_STATES,
  CANONICAL_AVAILABILITY_STATES,
  DEFAULT_RECONCILE_FRESHNESS_MS,
  DEFAULT_RECONCILE_MAX_ITEMS,
  DEFAULT_RETRY_BACKOFF_BASE_MS,
  DEFAULT_LEASE_TTL_MS,
  RECONCILE_LOCKS_COLLECTION,
  classifyCanonicalAvailability,
  toLegacyAvailabilityState,
  classifyAvailabilityState,
  isNonDeletionStatus,
  computeReconcileBackoffMs,
  reconcilePublishedMaterialsBatch,
  triggerOpportunisticReconciliation,
  getActiveReconciliationCount
};
