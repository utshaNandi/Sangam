/**
 * Lightweight, dependency-free React hook for safe upload lifecycle state
 * (Batch 10.7B.3).
 *
 * Guarantees:
 * - Supports all 11 lifecycle states:
 *   idle | file_selected | validating | initializing | uploading |
 *   retrying | finalizing | cancelling | cancelled | completed | failed
 * - Monotonic runId guards prevent late responses from overwriting newer state.
 * - Double-click lock prevents duplicate concurrent uploads on the same tracker.
 * - Progress never exceeds 100% and never regresses during retries.
 * - Preserves sessionId + confirmedOffset on retryable failures so callers can
 *   resume safely without blindly restarting.
 */

import { useState, useRef, useCallback } from 'react';
import { createChunkedUploadController } from '../services/chunkedUploadClient.js';
import { classifyUploadError } from '../services/uploadErrorMapper.js';

const ACTIVE_PHASES = new Set([
  'validating',
  'initializing',
  'uploading',
  'retrying',
  'finalizing',
  'cancelling',
  'checking_status'
]);

const INITIAL_STATE = {
  phase: 'idle',
  fileName: '',
  totalBytes: 0,
  confirmedBytes: 0,
  percent: 0,
  indeterminate: false,
  retryAttempt: 0,
  sessionId: null,
  error: null, // classified descriptor from classifyUploadError
  canRetry: false,
  isCancelling: false
};

export function useUploadTracker() {
  const [state, setState] = useState(INITIAL_STATE);
  const runIdRef = useRef(0);
  const activeRunRef = useRef(false);
  const controllerRef = useRef(null);
  const lastSessionRef = useRef({ sessionId: null, fileKey: null });

  const getFileKey = (file) => (file ? `${file.name || ''}:${file.size || 0}:${file.lastModified || 0}` : '');

  const isActive = ACTIVE_PHASES.has(state.phase);

  const reset = useCallback(() => {
    runIdRef.current += 1;
    activeRunRef.current = false;
    controllerRef.current = null;
    lastSessionRef.current = { sessionId: null, fileKey: null };
    setState(INITIAL_STATE);
  }, []);

  const markFileSelected = useCallback((file) => {
    if (activeRunRef.current) return;
    lastSessionRef.current = { sessionId: null, fileKey: getFileKey(file) };
    setState({
      ...INITIAL_STATE,
      phase: file ? 'file_selected' : 'idle',
      fileName: file?.name || '',
      totalBytes: Number(file?.size || 0)
    });
  }, []);

  const cancel = useCallback(() => {
    if (!controllerRef.current || !activeRunRef.current) return;
    setState((prev) => (
      ACTIVE_PHASES.has(prev.phase)
        ? { ...prev, phase: 'cancelling', isCancelling: true }
        : prev
    ));
    controllerRef.current.cancel();
  }, []);

  /**
   * Executes an upload operation with full progress, cancellation, retry,
   * and stale-response protection.
   *
   * `executor` receives `{ signal, onProgress, onStatusChange, existingSessionId, onSessionCreated }`.
   */
  const run = useCallback(async ({ file, executor, resume = true }) => {
    // Double-click / duplicate-start protection
    if (activeRunRef.current) {
      return { ignored: true };
    }
    const runId = runIdRef.current + 1;
    runIdRef.current = runId;
    activeRunRef.current = true;

    const controller = createChunkedUploadController();
    controllerRef.current = controller;

    const fileKey = getFileKey(file);
    const totalBytes = Number(file?.size || 0);
    const canResumePrev = Boolean(
      resume &&
      lastSessionRef.current.sessionId &&
      lastSessionRef.current.fileKey === fileKey
    );
    const existingSessionId = canResumePrev ? lastSessionRef.current.sessionId : null;

    setState((prev) => ({
      ...INITIAL_STATE,
      phase: 'initializing',
      fileName: file?.name || prev.fileName || 'file',
      totalBytes,
      confirmedBytes: canResumePrev ? Math.min(prev.confirmedBytes || 0, totalBytes) : 0,
      percent: canResumePrev ? Math.min(prev.percent || 0, 99) : 0,
      indeterminate: false,
      sessionId: existingSessionId
    }));

    const isCurrent = () => runIdRef.current === runId;

    const onSessionCreated = (sid) => {
      if (!isCurrent()) return;
      controller.setSessionId(sid);
      lastSessionRef.current = { sessionId: sid, fileKey };
      setState((prev) => ({ ...prev, sessionId: sid }));
    };

    const onStatusChange = (nextPhase) => {
      if (!isCurrent()) return;
      if (nextPhase === 'completed') return; // Wait for resolved promise!
      setState((prev) => {
        if (prev.isCancelling && nextPhase !== 'cancelled') return prev;
        return { ...prev, phase: nextPhase };
      });
    };

    const onProgress = (evt) => {
      if (!isCurrent()) return;
      const tot = Number(evt?.totalBytes || totalBytes || 0);
      const isIndeterminate = Boolean(evt?.indeterminate);
      const nextConfirmed = Math.max(0, Math.min(tot, Number(evt?.confirmedBytes || 0)));
      const nextPct = isIndeterminate
        ? 0
        : (tot > 0 ? Math.min(100, Math.round((nextConfirmed / tot) * 100)) : 0);

      setState((prev) => {
        if (prev.isCancelling && evt?.phase !== 'cancelled' && evt?.phase !== 'completed') {
          return prev;
        }
        // Monotonic bytes/percent — never regress during retry!
        const safeConfirmed = isIndeterminate ? 0 : Math.max(prev.confirmedBytes || 0, nextConfirmed);
        const safePct = isIndeterminate
          ? 0
          : Math.min(
              evt?.phase === 'completed' ? 100 : 99,
              Math.max(prev.percent || 0, nextPct)
            );
        return {
          ...prev,
          totalBytes: tot,
          confirmedBytes: safeConfirmed,
          percent: safePct,
          indeterminate: isIndeterminate,
          retryAttempt: Number(evt?.retryAttempt || prev.retryAttempt || 0),
          phase: evt?.phase === 'completed' ? 'finalizing' : (evt?.phase || prev.phase)
        };
      });
    };

    try {
      const result = await executor({
        signal: controller.signal,
        onProgress,
        onStatusChange,
        existingSessionId,
        onSessionCreated
      });

      if (!isCurrent()) return { ignored: true };

      activeRunRef.current = false;
      controllerRef.current = null;
      lastSessionRef.current = { sessionId: null, fileKey: null };

      const isCompletedBeforeCancel = Boolean(result?.completedBeforeCancel);

      setState((prev) => ({
        ...prev,
        phase: isCompletedBeforeCancel ? 'completed_before_cancel' : 'completed',
        confirmedBytes: totalBytes,
        percent: 100,
        indeterminate: false,
        isCancelling: false,
        error: null,
        canRetry: false,
        sessionId: null
      }));

      return { ok: true, result, completedBeforeCancel: isCompletedBeforeCancel };
    } catch (err) {
      if (!isCurrent()) return { ignored: true };

      activeRunRef.current = false;
      controllerRef.current = null;

      const info = classifyUploadError(err);

      // Clear session ref if cancelled, expired, or non-retryable; keep for safe resume!
      if (info.isCancelled || info.category === 'session_expired' || !info.isRetryable) {
        lastSessionRef.current = { sessionId: null, fileKey: null };
      } else if (err?.sessionId) {
        lastSessionRef.current = { sessionId: err.sessionId, fileKey };
      }

      setState((prev) => ({
        ...prev,
        phase: info.isCancelled
          ? 'cancelled'
          : (info.category === 'status_uncertain' ? 'uncertain' : 'failed'),
        isCancelling: false,
        indeterminate: false,
        error: info,
        canRetry: info.isRetryable,
        confirmedBytes: info.isCancelled
          ? prev.confirmedBytes
          : Math.max(prev.confirmedBytes || 0, Math.min(totalBytes, Number(err?.confirmedOffset || 0))),
        sessionId: lastSessionRef.current.sessionId
      }));

      return { ok: false, error: err, info };
    }
  }, []);

  return {
    state,
    isActive,
    markFileSelected,
    run,
    cancel,
    reset
  };
}

export default useUploadTracker;
