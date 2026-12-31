import { useEffect } from 'react';
import { createPortal } from 'react-dom';

const MAX_BYTES = 52_428_800;

function formatSize(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${Math.ceil(n / 1024)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export default function DriveImportModal({
  state,
  destinationName,
  onClose,
  onToggleSelect,
  onConfirmSelection,
  onConfirmImport,
  onCancelRemaining
}) {
  useEffect(() => {
    if (!state?.open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape' && state.step !== 'progress') {
        onClose?.();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [state?.open, state?.step, onClose]);

  if (!state?.open) return null;

  const isMock = Boolean(state.isMockDemo);
  const selectedIds = state.selectedIds || [];

  const content = (
    <div
      className="fixed inset-0 z-[10000] bg-black/40 flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="driveImportModalTitle"
      data-testid="drive-import-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && state.step !== 'progress') onClose?.();
      }}
    >
      <div className="w-full max-w-[560px] bg-white border border-[#D8D1C3] rounded-[18px] shadow-xl overflow-hidden text-[#171717]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-[#EDE9DF] flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center flex-wrap gap-2">
              <h3 id="driveImportModalTitle" className="m-0 text-[15.5px] font-extrabold tracking-tight text-[#171717]">
                {state.step === 'mock_picker' && 'Select PDFs from Google Drive'}
                {state.step === 'confirm' && 'Confirm Independent Import'}
                {state.step === 'progress' && 'Importing from Google Drive'}
                {state.step === 'summary' && 'Import Complete'}
                {state.step === 'error' && 'Import Unavailable'}
                {state.step === 'loading' && 'Opening Google Drive Picker'}
              </h3>
              {isMock && (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10.5px] font-bold bg-[#FEF3C7] text-[#92400E] border border-[#FDE68A]">
                  Simulated Offline Demo
                </span>
              )}
            </div>
            <p className="m-0 mt-1 text-[12px] text-[#858174]">
              Destination: <span className="font-bold text-[#171717]">{destinationName || 'Sangam coursework'}</span>
            </p>
          </div>
          {state.step !== 'progress' && (
            <button
              type="button"
              onClick={() => onClose?.()}
              aria-label="Close"
              className="w-7 h-7 rounded-lg inline-flex items-center justify-center text-[#858174] hover:bg-[#F5F2EA] hover:text-[#171717] cursor-pointer"
            >
              ×
            </button>
          )}
        </div>

        {/* Body */}
        <div className="px-5 py-4 max-h-[60vh] overflow-y-auto space-y-3">
          {state.step === 'loading' && (
            <div className="py-6 text-center text-[13px] text-[#858174]">
              Preparing Google Drive import…
            </div>
          )}

          {state.step === 'error' && (
            <div className="p-3.5 rounded-xl bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] text-[12.5px]">
              {state.error || 'Google Drive import is not available right now.'}
            </div>
          )}

          {state.step === 'mock_picker' && (
            <>
              <div className="p-2.5 rounded-xl bg-[#EEF5FF] border border-[#BFDBFE] text-[11.5px] text-[#1E40AF]">
                Offline demo simulation using isolated synthetic Personal Drive fixtures. Real Google services are disabled in local demo mode.
              </div>
              <div className="divide-y divide-[#F3F0E8] border border-[#EDE9DF] rounded-xl overflow-hidden">
                {(state.mockFiles || []).map((f) => {
                  const checked = selectedIds.includes(f.id);
                  const isPdf = String(f.mimeType || '').toLowerCase() === 'application/pdf';
                  const isOversized = Number(f.size || 0) > MAX_BYTES;
                  const isRestricted = f.capabilities?.canCopy === false;
                  return (
                    <label
                      key={f.id}
                      data-mock-file-id={f.id}
                      className={`flex items-center gap-3 px-3.5 py-2.5 text-[12.5px] cursor-pointer transition-colors ${checked ? 'bg-[#EEF5FF]/70' : 'hover:bg-[#FAF8F3]'}`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => onToggleSelect?.(f.id)}
                        className="w-4 h-4 accent-[#1D4ED8] cursor-pointer shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="font-semibold text-[#171717] truncate">{f.name}</div>
                        <div className="text-[11px] text-[#858174] flex flex-wrap items-center gap-1.5 mt-0.5">
                          <span>{f.location || 'Personal Documents'}</span>
                          <span>•</span>
                          <span>{formatSize(f.size)}</span>
                          {!isPdf && <span className="px-1.5 py-0 rounded bg-[#FEE2E2] text-[#991B1B] font-semibold">Unsupported</span>}
                          {isOversized && <span className="px-1.5 py-0 rounded bg-[#FEE2E2] text-[#991B1B] font-semibold">&gt;50 MiB</span>}
                          {isRestricted && <span className="px-1.5 py-0 rounded bg-[#FEF3C7] text-[#92400E] font-semibold">Restricted</span>}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
              {state.error && (
                <div className="p-2.5 rounded-lg bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] text-[12px]">
                  {state.error}
                </div>
              )}
            </>
          )}

          {state.step === 'confirm' && (
            <>
              <div className="p-3 rounded-xl bg-[#FAF8F3] border border-[#EDE9DF] text-[12px] text-[#57534E]">
                Independent copies will be created inside <span className="font-bold text-[#171717]">{destinationName || 'Sangam coursework'}</span>.
                Your original personal Drive files remain untouched, and imported copies stay private drafts until you explicitly publish them.
              </div>

              {(state.validFiles || []).length > 0 && (
                <div>
                  <div className="text-[11px] font-bold uppercase tracking-wider text-[#858174] mb-1.5">
                    Ready to Import ({state.validFiles.length})
                  </div>
                  <div className="divide-y divide-[#F3F0E8] border border-[#EDE9DF] rounded-xl">
                    {state.validFiles.map((f) => (
                      <div key={f.sourceFileId} className="px-3.5 py-2 flex items-center justify-between gap-2 text-[12.5px]">
                        <span className="font-semibold text-[#171717] truncate">{f.name}</span>
                        <span className="text-[11.5px] text-[#858174] shrink-0">{formatSize(f.size)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {(state.rejectedFiles || []).length > 0 && (
                <div>
                  <div className="text-[11px] font-bold uppercase tracking-wider text-[#991B1B] mb-1.5">
                    Skipped / Cannot Import ({state.rejectedFiles.length})
                  </div>
                  <div className="divide-y divide-[#FEE2E2] border border-[#FECACA] bg-[#FEF2F2] rounded-xl">
                    {state.rejectedFiles.map((r, i) => (
                      <div key={`${r.sourceFileId}_${i}`} className="px-3.5 py-2 text-[12px] text-[#991B1B]">
                        <div className="font-semibold">{r.error}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {(state.step === 'progress' || state.step === 'summary') && (
            <div className="space-y-2.5">
              {state.summaryMessage && (
                <div className={`p-3 rounded-xl border text-[12.5px] font-medium ${
                  state.hasFailures
                    ? 'bg-[#FEF3C7] border-[#FDE68A] text-[#92400E]'
                    : 'bg-[#ECFDF5] border-[#A7F3D0] text-[#065F46]'
                }`}>
                  {state.summaryMessage}
                </div>
              )}
              <div className="divide-y divide-[#F3F0E8] border border-[#EDE9DF] rounded-xl">
                {(state.items || []).map((item) => {
                  const badgeCls =
                    item.status === 'imported' ? 'bg-[#ECFDF5] text-[#065F46] border-[#A7F3D0]' :
                    item.status === 'copying' ? 'bg-[#EEF5FF] text-[#1D4ED8] border-[#BFDBFE]' :
                    item.status === 'cancelled' ? 'bg-[#F5F2EA] text-[#57534E] border-[#D8D1C3]' :
                    item.status === 'failed' ? 'bg-[#FEF2F2] text-[#991B1B] border-[#FECACA]' :
                    'bg-[#FAF8F3] text-[#858174] border-[#EDE9DF]';
                  return (
                    <div key={item.sourceFileId} className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-[12.5px]">
                      <div className="min-w-0">
                        <div className="font-semibold text-[#171717] truncate">{item.name}</div>
                        {item.note && <div className="text-[11px] text-[#858174] mt-0.5">{item.note}</div>}
                      </div>
                      <span className={`px-2 py-0.5 rounded-full text-[10.5px] font-bold border shrink-0 capitalize ${badgeCls}`}>
                        {item.status}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-[#EDE9DF] bg-[#FAF8F3] flex items-center justify-end gap-2">
          {state.step === 'mock_picker' && (
            <>
              <button
                type="button"
                onClick={() => onClose?.()}
                className="px-3.5 py-2 rounded-[11px] bg-white border border-[#D8D1C3] text-[#171717] text-[12.5px] font-bold hover:bg-[#F5F2EA] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => onConfirmSelection?.()}
                disabled={selectedIds.length === 0 || state.validating}
                className="px-3.5 py-2 rounded-[11px] bg-[#171717] text-white text-[12.5px] font-bold hover:bg-[#2D2D2D] cursor-pointer disabled:opacity-50"
              >
                {state.validating ? 'Validating…' : `Select (${selectedIds.length})`}
              </button>
            </>
          )}

          {state.step === 'confirm' && (
            <>
              <button
                type="button"
                onClick={() => onClose?.()}
                className="px-3.5 py-2 rounded-[11px] bg-white border border-[#D8D1C3] text-[#171717] text-[12.5px] font-bold hover:bg-[#F5F2EA] cursor-pointer"
              >
                Cancel
              </button>
              {(state.validFiles || []).length > 0 && (
                <button
                  type="button"
                  onClick={() => onConfirmImport?.()}
                  className="px-3.5 py-2 rounded-[11px] bg-[#171717] text-white text-[12.5px] font-bold hover:bg-[#2D2D2D] cursor-pointer"
                >
                  Import {state.validFiles.length} {state.validFiles.length === 1 ? 'File' : 'Files'}
                </button>
              )}
            </>
          )}

          {state.step === 'progress' && (
            <button
              type="button"
              onClick={() => onCancelRemaining?.()}
              className="px-3.5 py-2 rounded-[11px] bg-white border border-[#D8D1C3] text-[#171717] text-[12.5px] font-bold hover:bg-[#F5F2EA] cursor-pointer"
            >
              Cancel Remaining
            </button>
          )}

          {(state.step === 'summary' || state.step === 'error') && (
            <button
              type="button"
              onClick={() => onClose?.()}
              className="px-3.5 py-2 rounded-[11px] bg-[#171717] text-white text-[12.5px] font-bold hover:bg-[#2D2D2D] cursor-pointer"
            >
              Done
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return createPortal(content, document.body);
}
