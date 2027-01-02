/**
 * Bounded, epoch-versioned, in-process Google Drive metadata cache.
 *
 * SAFETY & SERVERLESS NOTES:
 * - Zero external infrastructure (no Redis/paid cache).
 * - Strictly scoped by institution, teacherUid, googleAccountId, connectionGeneration,
 *   rootFolderId, and listing scope.
 * - Never caches credentials, errors, or truncated/incomplete listings.
 * - Monotonic per-teacher epoch prevents older in-flight reads from repopulating
 *   the cache after a mutation, disconnect, or reconnect.
 * - Process-local only: on multi-instance serverless deployments (Vercel), callers
 *   also receive `Cache-Control: private, no-store` and bounded short TTL.
 */

export function buildDriveCacheKey({
  institution = '',
  teacherUid = '',
  googleAccountId = '',
  connectionGeneration = 0,
  rootFolderId = '',
  scope = 'browse'
} = {}) {
  return [
    String(institution || '').trim(),
    String(teacherUid || '').trim(),
    String(googleAccountId || '').trim(),
    String(Number(connectionGeneration) || 0),
    String(rootFolderId || '').trim(),
    String(scope || '').trim()
  ].join('|');
}

export class DriveSyncCache {
  constructor({ ttlMs = 15000, maxEntries = 200, maxEpochEntries = 200 } = {}) {
    this.ttlMs = Math.max(0, Number(ttlMs) || 15000);
    this.maxEntries = Math.max(1, Number(maxEntries) || 200);
    this.maxEpochEntries = Math.max(1, Number(maxEpochEntries) || 200);
    this.entries = new Map();
    this.teacherEpochs = new Map();
    // Monotonic global revision and eviction watermark eliminate ABA stale-write races
    // when an invalidated teacher UID is evicted from the bounded teacherEpochs Map.
    this.globalRevision = 0;
    this.evictedFloor = 0;
    this.evictedEpochs = 0;
    this.rejectedStaleWrites = 0;
  }

  getEpoch(teacherUid) {
    const uid = String(teacherUid || '');
    if (this.teacherEpochs.has(uid)) {
      return this.teacherEpochs.get(uid);
    }
    return this.evictedFloor;
  }

  beginRead(teacherUid) {
    return this.getEpoch(teacherUid);
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    return entry.value;
  }

  set(key, value, { teacherUid, startEpoch } = {}) {
    if (!key || !value || value.truncated === true || value.error) {
      return false;
    }
    const uid = String(teacherUid || '');
    if (uid && startEpoch !== undefined && startEpoch !== this.getEpoch(uid)) {
      // Stale in-flight read completed after invalidation or epoch eviction -> drop safely
      this.rejectedStaleWrites++;
      return false;
    }

    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }

    this.entries.set(key, {
      teacherUid: uid,
      value,
      expiresAt: Date.now() + this.ttlMs
    });
    return true;
  }

  invalidateTeacher(teacherUid) {
    const uid = String(teacherUid || '');
    if (!uid) return;
    const nextEpoch = ++this.globalRevision;
    // Refresh LRU position by deleting before re-inserting at Map tail.
    if (this.teacherEpochs.has(uid)) {
      this.teacherEpochs.delete(uid);
    }
    while (this.teacherEpochs.size >= this.maxEpochEntries) {
      const oldestIter = this.teacherEpochs.entries().next();
      if (oldestIter.done) break;
      const [oldestUid, oldestEpoch] = oldestIter.value;
      this.teacherEpochs.delete(oldestUid);
      this.evictedFloor = Math.max(this.evictedFloor, oldestEpoch);
      this.evictedEpochs++;
    }
    this.teacherEpochs.set(uid, nextEpoch);
    for (const [k, entry] of this.entries.entries()) {
      if (entry.teacherUid === uid) {
        this.entries.delete(k);
      }
    }
  }

  size() {
    return this.entries.size;
  }

  epochSize() {
    return this.teacherEpochs.size;
  }

  stats() {
    return {
      entries: this.entries.size,
      maxEntries: this.maxEntries,
      epochs: this.teacherEpochs.size,
      maxEpochEntries: this.maxEpochEntries,
      evictedEpochs: this.evictedEpochs,
      globalRevision: this.globalRevision,
      evictedFloor: this.evictedFloor,
      rejectedStaleWrites: this.rejectedStaleWrites
    };
  }

  clear() {
    this.entries.clear();
    this.teacherEpochs.clear();
    this.globalRevision = 0;
    this.evictedFloor = 0;
    this.evictedEpochs = 0;
    this.rejectedStaleWrites = 0;
  }
}

export const driveSyncCache = new DriveSyncCache();
export default driveSyncCache;
