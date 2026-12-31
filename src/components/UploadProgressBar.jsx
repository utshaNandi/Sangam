/**
 * Minimal, design-consistent, accessible inline upload progress bar
 * (Batch 10.7B.3).
 *
 * Reuses Sangam's existing neutral palette (`#171717`, `#D8D1C3`, `#F8F3E6`, `slate`).
 * Supports chunked byte-accurate progress AND honest indeterminate state for
 * legacy small multipart uploads without fabricated percentages.
 */

import { formatMiB } from '../services/uploadErrorMapper.js';

const PHASE_LABELS = {
  validating: 'Validating…',
  initializing: 'Preparing upload…',
  uploading: 'Uploading…',
  retrying: 'Retrying…',
  finalizing: 'Finalizing…',
  cancelling: 'Cancelling…',
  checking_status: 'Checking upload status…',
  completed_before_cancel: 'Upload already completed',
  uncertain: 'Upload status uncertain',
  cancelled: 'Cancelled',
  completed: 'Completed',
  failed: 'Upload failed'
};

export function UploadProgressBar({
  state,
  onCancel,
  onRetry,
  variant = 'slate', // 'slate' | 'warm'
  compact = false
}) {
  if (!state || state.phase === 'idle' || state.phase === 'file_selected' || state.phase === 'completed') {
    return null;
  }

  const isWarm = variant === 'warm';
  const isActive = ['validating', 'initializing', 'uploading', 'retrying', 'finalizing', 'cancelling', 'checking_status'].includes(state.phase);
  const isFailed = state.phase === 'failed';
  const isCancelled = state.phase === 'cancelled';
  const isCompletedBeforeCancel = state.phase === 'completed_before_cancel';
  const isUncertain = state.phase === 'uncertain';
  const isChecking = state.phase === 'checking_status';

  const statusText = state.phase === 'retrying' && state.retryAttempt > 0
    ? `Retrying (attempt ${state.retryAttempt})…`
    : (PHASE_LABELS[state.phase] || 'Uploading…');

  const safePercent = Math.max(0, Math.min(100, Number(state.percent || 0)));
  const showDeterminate = !state.indeterminate && state.totalBytes > 0 && isActive && !isChecking;

  const containerCls = isFailed
    ? 'bg-rose-50/90 border-rose-200 text-rose-900'
    : isCompletedBeforeCancel
    ? 'bg-emerald-50/90 border-emerald-200 text-emerald-900'
    : isUncertain
    ? 'bg-amber-50/90 border-amber-200 text-amber-900'
    : isCancelled
    ? (isWarm ? 'bg-[#F8F3E6] border-[#D8D1C3] text-[#5A5955]' : 'bg-slate-50 border-slate-200 text-slate-600')
    : (isWarm ? 'bg-[#F8F3E6]/90 border-[#D8D1C3] text-[#171717]' : 'bg-slate-50 border-slate-200 text-slate-900');

  const trackCls = isWarm ? 'bg-[#D8D1C3]/60' : 'bg-slate-200';
  const fillCls = isWarm ? 'bg-[#171717]' : 'bg-slate-900';
  const mutedCls = isWarm ? 'text-[#858174]' : 'text-slate-500';
  const cancelBtnCls = isWarm
    ? 'text-[#5A5955] hover:text-[#171717] hover:bg-black/[0.06] border-[#D8D1C3]'
    : 'text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 border-slate-200';

  return (
    <div
      className={`rounded-xl border ${compact ? 'px-3 py-2 space-y-1.5' : 'px-3.5 py-2.5 space-y-2'} text-xs transition-colors ${containerCls}`}
      role="status"
      aria-live="polite"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            {isActive && (
              <span
                aria-hidden="true"
                className={`w-3 h-3 border-2 rounded-full animate-spin shrink-0 ${
                  isWarm ? 'border-[#171717] border-t-transparent' : 'border-slate-900 border-t-transparent'
                }`}
              />
            )}
            <span className="font-bold truncate">
              {isFailed ? (state.error?.title || 'Upload failed') : statusText}
            </span>
          </div>
          {state.fileName && !isFailed && (
            <p className={`text-[11px] truncate mt-0.5 ${mutedCls}`} title={state.fileName}>
              {state.fileName}
            </p>
          )}
          {isFailed && state.error?.message && (
            <p className="text-[11px] text-rose-800 mt-0.5 leading-snug break-words">
              {state.error.message}
            </p>
          )}
          {isCancelled && (
            <p className={`text-[11px] mt-0.5 ${mutedCls}`}>
              Cancellation confirmed. No incomplete file was published and existing records remain preserved.
            </p>
          )}
          {isCompletedBeforeCancel && (
            <p className="text-[11px] text-emerald-800 mt-0.5 leading-snug">
              Your file finished uploading before cancellation reached the server. The completed resource was preserved.
            </p>
          )}
          {isUncertain && (
            <p className="text-[11px] text-amber-800 mt-0.5 leading-snug">
              {state.error?.message || 'Could not confirm whether this upload finished or was cancelled. Refresh or check the file list before retrying.'}
            </p>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {showDeterminate && (
            <span className="text-[11px] font-bold tabular-nums">
              {safePercent}%
            </span>
          )}
          {isActive && !isChecking && typeof onCancel === 'function' && (
            <button
              type="button"
              onClick={onCancel}
              disabled={state.isCancelling}
              aria-label={`Cancel upload of ${state.fileName || 'file'}`}
              className={`px-2.5 py-1 rounded-lg border text-[11px] font-bold transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-wait ${cancelBtnCls}`}
            >
              {state.isCancelling ? 'Cancelling…' : 'Cancel'}
            </button>
          )}
          {isFailed && state.canRetry && typeof onRetry === 'function' && (
            <button
              type="button"
              onClick={onRetry}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold text-white transition-opacity hover:opacity-90 cursor-pointer ${
                isWarm ? 'bg-[#171717]' : 'bg-slate-900'
              }`}
            >
              Retry
            </button>
          )}
        </div>
      </div>

      {isActive && (
        <>
          <div
            className={`w-full h-1.5 rounded-full overflow-hidden ${trackCls}`}
            role="progressbar"
            aria-label={statusText}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={showDeterminate ? safePercent : undefined}
          >
            {showDeterminate ? (
              <div
                className={`h-full rounded-full transition-all duration-200 ${fillCls}`}
                style={{ width: `${safePercent}%` }}
              />
            ) : (
              <div
                className={`h-full w-1/3 rounded-full animate-pulse ${fillCls}`}
                style={{ marginLeft: '0%' }}
              />
            )}
          </div>
          <div className={`flex items-center justify-between text-[11px] tabular-nums ${mutedCls}`}>
            <span>
              {showDeterminate
                ? `${formatMiB(state.confirmedBytes)} / ${formatMiB(state.totalBytes)}`
                : `${formatMiB(state.totalBytes)}`}
            </span>
            <span>
              {state.indeterminate
                ? 'Sending file…'
                : state.phase === 'finalizing'
                ? 'Verifying & saving…'
                : state.phase === 'initializing'
                ? 'Starting session…'
                : 'Chunked transfer'}
            </span>
          </div>
        </>
      )}
    </div>
  );
}

export default UploadProgressBar;
