import React, { useEffect, useState, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import PdfPreview from '../pages/Teacher/PdfPreview';
import {
  formatFileSize,
  isSafeAttachmentUrl,
  getAttachmentPreviewKind
} from '../utils/announcementAttachments.js';
import { downloadAnnouncementAttachment } from '../services/announcementService.js';

/**
 * Reusable unified single-box split announcement + attachment preview modal.
 * Matches AnnouncementPage.jsx's original #F5F3EC visual identity, subtle divider,
 * maximize/restore + close controls, and open/close animations.
 */
export default function AnnouncementAttachmentModal({
  announcement,
  initialAttachmentIndex = 0,
  onClose
}) {
  const [activeIndex, setActiveIndex] = useState(initialAttachmentIndex);
  const [isMaximized, setIsMaximized] = useState(false);
  const [isClosing, setIsClosing] = useState(false);
  const [previewErrors, setPreviewErrors] = useState({});
  const [downloadNotice, setDownloadNotice] = useState(null);
  const closeTimerRef = useRef(null);

  const attachmentsList = React.useMemo(() => {
    if (!announcement) return [];
    if (Array.isArray(announcement.attachments)) return announcement.attachments;
    if (announcement.attachment) return [announcement.attachment];
    return [];
  }, [announcement]);

  useEffect(() => {
    setActiveIndex(initialAttachmentIndex);
    setPreviewErrors({});
    setDownloadNotice(null);
    setIsClosing(false);
    setIsMaximized(false);
  }, [announcement?.id, initialAttachmentIndex]);

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
      }
    };
  }, []);

  const handleClose = useCallback(() => {
    if (isClosing) return;
    setIsClosing(true);
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
    }
    closeTimerRef.current = window.setTimeout(() => {
      setIsClosing(false);
      setIsMaximized(false);
      closeTimerRef.current = null;
      onClose?.();
    }, 150);
  }, [isClosing, onClose]);

  useEffect(() => {
    if (!announcement) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [announcement, handleClose]);

  const currentAttachment =
    attachmentsList.length > 0
      ? attachmentsList[Math.min(activeIndex, attachmentsList.length - 1)]
      : null;

  const currentAttKey = currentAttachment?.id || String(activeIndex);
  const handlePreviewError = useCallback(() => {
    setPreviewErrors((prev) => (prev[currentAttKey] ? prev : { ...prev, [currentAttKey]: true }));
  }, [currentAttKey]);

  const handleDownload = useCallback(async (att) => {
    if (!att) return;
    setDownloadNotice(null);
    try {
      await downloadAnnouncementAttachment(att);
    } catch (err) {
      setDownloadNotice(err?.message || 'Unable to download attachment.');
    }
  }, []);

  if (!announcement || typeof document === 'undefined') return null;

  const title = announcement.title || announcement.subject || 'Announcement';
  const body = announcement.content || announcement.message || '';
  const authorName =
    announcement.authorName ||
    announcement.senderName ||
    (announcement.authorRole === 'director' ? 'Director' : 'Administration');
  const authorRoleLabel = announcement.authorRole
    ? announcement.authorRole.charAt(0).toUpperCase() + announcement.authorRole.slice(1)
    : announcement.senderRole || 'Official';
  const formattedDate = announcement.createdAt
    ? new Date(announcement.createdAt).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric'
      })
    : announcement.timestamp || announcement.date || 'Recent';
  const category = announcement.category
    ? announcement.category.charAt(0).toUpperCase() + announcement.category.slice(1)
    : 'General';
  const isUrgent = announcement.priority === 'urgent' || announcement.status === 'Important';
  const badgeLabel = isUrgent ? 'Important' : announcement.status || 'Active';
  const badgePalette = isUrgent
    ? { bg: '#EBD0E6', text: '#352231' }
    : { bg: '#B3BC89', text: '#282D18' };

  const isPdfMeta =
    currentAttachment &&
    (String(currentAttachment.type || '').toLowerCase() === 'application/pdf' ||
      /\.pdf$/i.test(String(currentAttachment.name || '')));
  const previewKind = !currentAttachment
    ? 'unsupported'
    : isPdfMeta
    ? 'pdf'
    : !previewErrors[currentAttKey]
    ? getAttachmentPreviewKind(currentAttachment)
    : 'unsupported';

  const initials = String(authorName)
    .split(/\s+/)
    .map((p) => p[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={handleClose}
      style={{
        animation: `${
          isClosing ? 'sangamBackdropOut 150ms ease-in' : 'sangamBackdropIn 160ms ease-out'
        } forwards`
      }}
      className="sangam-modal-backdrop fixed inset-0 z-[9999] flex items-center justify-center bg-black/25 backdrop-blur-[1px] overflow-hidden font-sans"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          width: isMaximized ? '100vw' : 'min(1060px, calc(100vw - 32px))',
          height: isMaximized ? '100vh' : 'min(640px, 85vh)',
          maxHeight: isMaximized ? '100vh' : '85vh',
          borderRadius: isMaximized ? '0px' : '28px',
          animation: `${
            isClosing
              ? 'sangamModalOut 150ms cubic-bezier(0.4, 0, 1, 1)'
              : 'sangamModalIn 180ms cubic-bezier(0.22, 1, 0.36, 1)'
          } forwards`,
          transition:
            'width 220ms cubic-bezier(0.22, 1, 0.36, 1), height 220ms cubic-bezier(0.22, 1, 0.36, 1), max-height 220ms cubic-bezier(0.22, 1, 0.36, 1), border-radius 220ms cubic-bezier(0.22, 1, 0.36, 1), padding 220ms cubic-bezier(0.22, 1, 0.36, 1)'
        }}
        className={`sangam-modal-card flex flex-col bg-[#F5F3EC] text-[#222220] shadow-2xl border border-black/[0.06] overflow-hidden transform-gpu my-auto ${
          isMaximized ? 'p-7 sm:p-10' : 'p-7 sm:p-9'
        }`}
      >
        <div className="flex flex-col md:flex-row flex-1 min-h-0 h-full">
          {/* Left Half: Announcement Content */}
          <div className="w-full md:w-1/2 flex flex-col min-h-0 flex-1 md:pr-8 pb-6 md:pb-0 border-b md:border-b-0 md:border-r border-black/[0.06]">
            <div className="flex items-center justify-between gap-3 mb-6 shrink-0">
              <div className="flex items-center gap-3.5 min-w-0">
                <span
                  aria-hidden="true"
                  className="w-10 h-10 rounded-full bg-black/[0.08] text-[#2B2B29] text-[12px] font-semibold flex items-center justify-center shrink-0"
                >
                  {initials}
                </span>
                <div className="min-w-0">
                  <div className="text-[14.5px] font-medium text-[#1E1E1C] truncate">
                    {authorName}
                  </div>
                  <div className="text-[12px] text-[#7A7873] truncate">
                    {authorRoleLabel} • {formattedDate}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <span
                  style={{ backgroundColor: badgePalette.bg, color: badgePalette.text }}
                  className="inline-flex items-center justify-center h-[26px] px-3.5 rounded-full text-[12px] font-medium shrink-0"
                >
                  {badgeLabel}
                </span>

                <div role="group" aria-label="Window controls" className="flex md:hidden items-center gap-1 ml-1 -mr-1">
                  <button
                    type="button"
                    onClick={() => setIsMaximized((prev) => !prev)}
                    aria-label={isMaximized ? 'Restore modal size' : 'Maximize modal'}
                    title={isMaximized ? 'Restore down' : 'Maximize'}
                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#5A5955] hover:text-[#141413] hover:bg-black/[0.05] transition-colors cursor-pointer"
                  >
                    {isMaximized ? (
                      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M5.5 3.5H12.5V10.5" />
                        <rect x="3.5" y="5.5" width="7" height="7" rx="1" />
                      </svg>
                    ) : (
                      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3" y="3" width="10" height="10" rx="1.25" />
                      </svg>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={handleClose}
                    aria-label="Close announcement modal"
                    title="Close"
                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#5A5955] hover:text-[#141413] hover:bg-black/[0.05] transition-colors cursor-pointer"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </div>
              </div>
            </div>

            <div className="overflow-y-auto flex-1 mb-6 space-y-4 no-scrollbar">
              <h2 className="text-[18px] sm:text-[19px] font-semibold text-[#181816] tracking-[-0.015em] leading-snug break-words">
                {title}
              </h2>
              <p className="text-[14.5px] sm:text-[15px] leading-relaxed text-[#3D3C39] whitespace-pre-line break-words">
                {body}
              </p>

              {attachmentsList.length > 1 && (
                <div className="pt-3 border-t border-black/[0.06]">
                  <div className="text-[11.5px] font-medium text-[#7A7873] mb-2">
                    Attachments ({attachmentsList.length})
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {attachmentsList.map((att, idx) => {
                      const isCurrent = idx === activeIndex;
                      return (
                        <button
                          key={att.id || idx}
                          type="button"
                          onClick={() => setActiveIndex(idx)}
                          className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-[12px] transition-colors cursor-pointer ${
                            isCurrent
                              ? 'bg-[#151514] text-[#F5F4F0]'
                              : 'bg-black/[0.05] hover:bg-black/[0.09] text-[#222220]'
                          }`}
                        >
                          <span className="truncate max-w-[160px]">{att.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between pt-4 border-t border-black/[0.06] shrink-0">
              <span className="text-[12.5px] text-[#7A7873]">
                Category: <strong className="font-medium text-[#333330]">{category}</strong>
              </span>
              {downloadNotice && (
                <span className="text-[11.5px] text-rose-700 truncate max-w-[220px]">
                  {downloadNotice}
                </span>
              )}
            </div>
          </div>

          {/* Right Half: Clean Unified Attachment Preview */}
          <div className="w-full md:w-1/2 flex flex-col min-h-[260px] md:min-h-0 flex-1 md:pl-8 pt-6 md:pt-0 overflow-hidden">
            <div className="flex items-center justify-between gap-3 mb-4 shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="text-[#7A7873] shrink-0">
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                </svg>
                {currentAttachment && (
                  <span className="text-[12.5px] font-medium text-[#3D3C39] truncate">
                    {currentAttachment.name}
                  </span>
                )}
                {currentAttachment?.size ? (
                  <span className="text-[11.5px] text-[#7A7873] shrink-0">
                    ({formatFileSize(currentAttachment.size)})
                  </span>
                ) : null}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {currentAttachment && isSafeAttachmentUrl(currentAttachment.url) && (
                  <button
                    type="button"
                    onClick={() => handleDownload(currentAttachment)}
                    aria-label={`Download ${currentAttachment.name}`}
                    title="Download attachment"
                    className="h-8 px-3 rounded-full inline-flex items-center gap-1.5 text-[12px] font-medium text-[#3D3C39] hover:text-[#141413] hover:bg-black/[0.05] transition-colors cursor-pointer"
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                      <polyline points="7 10 12 15 17 10" />
                      <line x1="12" y1="15" x2="12" y2="3" />
                    </svg>
                    <span className="hidden sm:inline">Download</span>
                  </button>
                )}

                <div role="group" aria-label="Window controls" className="hidden md:flex items-center gap-1 -mr-1">
                  <button
                    type="button"
                    onClick={() => setIsMaximized((prev) => !prev)}
                    aria-label={isMaximized ? 'Restore modal size' : 'Maximize modal'}
                    title={isMaximized ? 'Restore down' : 'Maximize'}
                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#5A5955] hover:text-[#141413] hover:bg-black/[0.05] transition-colors cursor-pointer"
                  >
                    {isMaximized ? (
                      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M5.5 3.5H12.5V10.5" />
                        <rect x="3.5" y="5.5" width="7" height="7" rx="1" />
                      </svg>
                    ) : (
                      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="3" y="3" width="10" height="10" rx="1.25" />
                      </svg>
                    )}
                  </button>

                  <button
                    type="button"
                    onClick={handleClose}
                    aria-label="Close announcement modal"
                    title="Close"
                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#5A5955] hover:text-[#141413] hover:bg-black/[0.05] transition-colors cursor-pointer"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </div>
              </div>
            </div>

            <div className="flex-1 min-h-0 w-full flex flex-col items-center justify-center overflow-hidden select-none">
              {currentAttachment && previewKind === 'image' && (
                <div className="flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden">
                  <img
                    src={currentAttachment.url}
                    alt={currentAttachment.name}
                    onError={handlePreviewError}
                    className="max-w-full max-h-full w-auto h-auto object-contain rounded-[14px]"
                  />
                </div>
              )}

              {currentAttachment && previewKind === 'pdf' && (
                <PdfPreview
                  url={currentAttachment.url}
                  name={currentAttachment.name}
                />
              )}

              {currentAttachment && previewKind === 'unsupported' && (
                <div className="flex flex-col items-center justify-center text-center px-6 py-8 max-w-[320px]">
                  <div className="w-12 h-12 rounded-2xl bg-black/[0.05] flex items-center justify-center text-[#3D3C39] mb-3.5">
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                      <polyline points="14 2 14 8 20 8" />
                    </svg>
                  </div>
                  <div className="text-[14px] font-medium text-[#1E1E1C] break-all line-clamp-2 mb-1">
                    {currentAttachment.name}
                  </div>
                  {currentAttachment.size ? (
                    <div className="text-[12px] text-[#7A7873] mb-4">
                      {formatFileSize(currentAttachment.size)}
                    </div>
                  ) : null}
                  {isSafeAttachmentUrl(currentAttachment.url) && (
                    <button
                      type="button"
                      onClick={() => handleDownload(currentAttachment)}
                      className="inline-flex items-center gap-2 h-[35px] px-5 rounded-full bg-black/[0.06] hover:bg-black/[0.1] text-[12.5px] font-medium text-[#222220] transition-colors cursor-pointer"
                    >
                      <span>Download File</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
