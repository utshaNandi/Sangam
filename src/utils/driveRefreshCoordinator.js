/**
 * Pure, React-free coordination helpers for mutation-aware Drive tree refresh
 * and stale asynchronous response rejection.
 */

export function createDriveDirtyTracker() {
  let dirty = false;
  return {
    beginSession() {
      dirty = false;
    },
    markMutated() {
      dirty = true;
    },
    isDirty() {
      return dirty;
    },
    consumeDirtyOnExit() {
      if (!dirty) return false;
      dirty = false;
      return true;
    }
  };
}

export function createLatestRequestGuard() {
  let latestId = 0;
  return {
    nextId() {
      latestId += 1;
      return latestId;
    },
    isLatest(requestId) {
      return requestId === latestId;
    },
    reset() {
      latestId += 1;
    }
  };
}

/**
 * Event-driven, bounded Google Drive synchronization scheduler.
 *
 * Guarantees:
 * - Zero `setInterval` polling.
 * - Coalesces simultaneous `focus` + `visibilitychange` + `online` bursts via debounce.
 * - Enforces minimum cooldown between automatic background refreshes.
 * - Schedules ONE bounded trailing refresh when an event arrives during cooldown
 *   or while a request is already in-flight (so recent external changes are never dropped).
 * - Manual refresh (`immediate: true`) bypasses cooldown and cancels redundant pending timers.
 * - `dispose()` cancels all timers cleanly and prevents post-unmount/post-logout requests.
 */
export function createDriveAutoSyncScheduler({
  runRefresh,
  debounceMs = 300,
  cooldownMs = 15000,
  canSync = () => true,
  now = () => Date.now(),
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (id) => clearTimeout(id)
} = {}) {
  let disposed = false;
  let inFlight = false;
  let pendingTrailing = false;
  let pendingReason = 'trailing';
  let lastCompletedAt = 0;
  let debounceTimer = null;
  let trailingTimer = null;

  const clearTimers = () => {
    if (debounceTimer !== null) {
      clearTimeoutFn(debounceTimer);
      debounceTimer = null;
    }
    if (trailingTimer !== null) {
      clearTimeoutFn(trailingTimer);
      trailingTimer = null;
    }
  };

  const scheduleTrailing = (delayMs, reason) => {
    if (disposed || trailingTimer !== null) return;
    pendingTrailing = true;
    pendingReason = reason || 'trailing';
    trailingTimer = setTimeoutFn(() => {
      trailingTimer = null;
      if (disposed || !pendingTrailing) return;
      if (!canSync()) {
        pendingTrailing = false;
        return;
      }
      if (inFlight) {
        return;
      }
      const nextReason = pendingReason;
      pendingTrailing = false;
      void execute({ silent: true, reason: nextReason });
    }, Math.max(0, delayMs));
  };

  const execute = async ({ silent = true, reason = 'auto' } = {}) => {
    if (disposed || typeof runRefresh !== 'function') return;
    inFlight = true;
    try {
      await runRefresh({ silent, reason });
      if (!disposed) {
        lastCompletedAt = now();
      }
    } finally {
      inFlight = false;
      if (!disposed && pendingTrailing && canSync()) {
        const elapsed = now() - lastCompletedAt;
        const remaining = cooldownMs - elapsed;
        if (remaining > 0) {
          scheduleTrailing(remaining, pendingReason);
        } else {
          const nextReason = pendingReason;
          pendingTrailing = false;
          void execute({ silent: true, reason: nextReason });
        }
      }
    }
  };

  const requestSync = ({ reason = 'auto', immediate = false, silent = true } = {}) => {
    if (disposed) return undefined;
    if (immediate) {
      clearTimers();
      pendingTrailing = false;
      return execute({ silent, reason });
    }
    if (!canSync()) return undefined;
    if (debounceTimer !== null) {
      clearTimeoutFn(debounceTimer);
      debounceTimer = null;
    }
    debounceTimer = setTimeoutFn(() => {
      debounceTimer = null;
      if (disposed || !canSync()) return;
      if (inFlight) {
        pendingTrailing = true;
        pendingReason = reason;
        return;
      }
      const elapsed = now() - lastCompletedAt;
      if (lastCompletedAt > 0 && elapsed < cooldownMs) {
        scheduleTrailing(cooldownMs - elapsed, reason);
        return;
      }
      void execute({ silent: true, reason });
    }, Math.max(0, debounceMs));
    return undefined;
  };

  const markManualSyncCompleted = () => {
    if (!disposed) {
      lastCompletedAt = now();
    }
  };

  const dispose = () => {
    disposed = true;
    pendingTrailing = false;
    clearTimers();
  };

  return {
    requestSync,
    markManualSyncCompleted,
    dispose
  };
}
