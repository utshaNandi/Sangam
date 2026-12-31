import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback, useId } from 'react';
import { createPortal } from 'react-dom';
import {
  fetchDashboardAnnouncements,
  downloadAnnouncementAttachment,
  ANNOUNCEMENT_THEMES,
  isDirectorOrHodRole,
  isDirectorOrHodAnnouncement,
  filterEligibleDashboardAnnouncements,
  filterAnnouncementsByPeriod,
  mapAnnouncementToPanelItem
} from '../../services/announcementService.js';
import PdfPreview, { preloadPdf } from './PdfPreview';
import {
  formatFileSize,
  isSafeAttachmentUrl,
  getAttachmentPreviewKind
} from '../../utils/announcementAttachments.js';

export {
  ANNOUNCEMENT_THEMES,
  isDirectorOrHodRole,
  isDirectorOrHodAnnouncement,
  filterEligibleDashboardAnnouncements,
  filterAnnouncementsByPeriod,
  mapAnnouncementToPanelItem
};

// SVG Icons matching the exact 1:1 Gemini specification
export const ICONS = {
  knot: (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#1E1E1E" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 12c-2-2.67-4-4-6-4a4 4 0 1 0 0 8c2 0 4-1.33 6-4Zm0 0c2 2.67 4 4 6 4a4 4 0 0 0 0-8c-2 0-4 1.33-6 4Z" />
      <path d="M12 12c-2.67 2-4 4-4 6a4 4 0 1 0 8 0c0-2-1.33-4-4-6Zm0 0c2.67-2 4-4 4-6a4 4 0 1 0-8 0c0 2 1.33 4 4 6Z" />
    </svg>
  ),
  stethoscope: (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="#1E1E1E" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4.8 2.3A.3.3 0 1 0 5 2H4a2 2 0 0 0-2 2v5a6 6 0 0 0 6 6v0a6 6 0 0 0 6-6V4a2 2 0 0 0-2-2h-1a.2.2 0 1 0 .3.3" />
      <path d="M8 15v1a6 6 0 0 0 6 6v0a6 6 0 0 0 6-6v-4" />
      <circle cx="20" cy="10" r="2" />
    </svg>
  ),
  video: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1E1E1E" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="13" rx="2.5" />
      <polygon points="10 8.5 15 10.5 10 12.5 10 8.5" fill="#1E1E1E" stroke="none" />
      <line x1="8" y1="20" x2="16" y2="20" />
      <line x1="12" y1="17" x2="12" y2="20" />
    </svg>
  ),
  report: (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#1E1E1E" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="6" width="18" height="14" rx="2.5" />
      <path d="M8 6V4.5A1.5 1.5 0 0 1 9.5 3h5A1.5 1.5 0 0 1 16 4.5V6" />
      <line x1="12" y1="10.5" x2="12" y2="15.5" />
      <line x1="9.5" y1="13" x2="14.5" y2="13" />
    </svg>
  )
};

export const PANEL_HEADERS = {
  leftHeader: "Announcement",
  rightHeader: "Details",
  labels: ["Published By", "Observation", "Action Items"],
  subPrefix: "Reference "
};

export const ANNOUNCEMENTS_DATA = {
  ...PANEL_HEADERS,
  items: []
};

export default function AnnouncementsPanel({ userProfile, onNavigate, announcements: propAnnouncements }) {
  const [fetchedAnnouncements, setFetchedAnnouncements] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [fetchError, setFetchError] = useState(null);

  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectedPeriod, setSelectedPeriod] = useState('Today');
  const [isPeriodDropdownOpen, setIsPeriodDropdownOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState(null);
  const [isSwitching, setIsSwitching] = useState(false);
  const [expandedSnapshot, setExpandedSnapshot] = useState(null);
  const [activePreviewAttachmentIdx, setActivePreviewAttachmentIdx] = useState(null);
  const [attachmentPreviewErrors, setAttachmentPreviewErrors] = useState({});

  const switchTimeoutRef = useRef(null);
  const toastTimeoutRef = useRef(null);
  const periodDropdownRef = useRef(null);
  const detailsPanelRef = useRef(null);
  const dialogRef = useRef(null);
  const expandedSurfaceRef = useRef(null);
  const expandedScrollRef = useRef(null);
  const expandedContentRef = useRef(null);
  const expandedCollapseBtnRef = useRef(null);
  const activeAnimationsRef = useRef([]);
  const isCollapsingRef = useRef(false);
  const isMountedRef = useRef(true);
  const expandedTitleId = useId();

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      activeAnimationsRef.current.forEach((anim) => {
        try {
          anim.cancel();
        } catch {
          // Ignore already-finished animations
        }
      });
      activeAnimationsRef.current = [];
      if (switchTimeoutRef.current) clearTimeout(switchTimeoutRef.current);
      if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    };
  }, []);

  // Load announcements from backend if not provided as prop
  const loadDashboardAnnouncements = React.useCallback(async () => {
    setIsLoading(true);
    setFetchError(null);
    try {
      const data = await fetchDashboardAnnouncements({ limit: 4 });
      setFetchedAnnouncements(Array.isArray(data?.announcements) ? data.announcements : []);
    } catch (err) {
      console.warn('[AnnouncementsPanel] Error fetching dashboard announcements:', err.message);
      setFetchError(err.message);
      setFetchedAnnouncements([]);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (propAnnouncements !== undefined) {
      return;
    }
    loadDashboardAnnouncements();
  }, [propAnnouncements, loadDashboardAnnouncements]);

  // Refresh dashboard announcements whenever a new announcement is published or window regains focus
  useEffect(() => {
    if (propAnnouncements !== undefined) {
      return;
    }

    const handleRefresh = () => {
      loadDashboardAnnouncements();
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('sangam:announcement-published', handleRefresh);
      window.addEventListener('focus', handleRefresh);
      return () => {
        window.removeEventListener('sangam:announcement-published', handleRefresh);
        window.removeEventListener('focus', handleRefresh);
      };
    }
  }, [propAnnouncements, loadDashboardAnnouncements]);

  // Determine source announcements and strictly filter to Director/HOD
  const rawAnnouncements = useMemo(
    () => (propAnnouncements !== undefined ? propAnnouncements : fetchedAnnouncements),
    [propAnnouncements, fetchedAnnouncements]
  );
  const eligibleAnnouncements = useMemo(
    () => filterEligibleDashboardAnnouncements(rawAnnouncements),
    [rawAnnouncements]
  );

  // Always display the 4 most recent announcements published by Director or HOD,
  // regardless of publication date. Do NOT apply date-based filtering to this list.
  const items = useMemo(
    () => eligibleAnnouncements.slice(0, 4).map((ann, idx) => mapAnnouncementToPanelItem(ann, idx)),
    [eligibleAnnouncements]
  );

  const currentItem = items[selectedIndex] || items[0] || null;
  const [displayedItem, setDisplayedItem] = useState(currentItem);

  // Synchronize displayed item when list changes
  useEffect(() => {
    if (items.length === 0) {
      setSelectedIndex(0);
      setDisplayedItem(null);
      return;
    }
    if (selectedIndex >= items.length) {
      setSelectedIndex(0);
      setDisplayedItem(items[0]);
    } else if (!displayedItem || !items.some(it => it.id === displayedItem.id)) {
      setDisplayedItem(items[selectedIndex] || items[0]);
    }
  }, [items, selectedIndex]);

  const selectItem = (index, immediate = false) => {
    if (index < 0 || index >= items.length) return;
    setSelectedIndex(index);
    const targetItem = items[index];

    if (immediate) {
      setDisplayedItem(targetItem);
      setIsSwitching(false);
      return;
    }

    if (switchTimeoutRef.current) clearTimeout(switchTimeoutRef.current);
    setIsSwitching(true);
    switchTimeoutRef.current = setTimeout(() => {
      setDisplayedItem(targetItem);
      setIsSwitching(false);
    }, 130);
  };

  // Keyboard navigation (Up / Down arrows) — paused while expanded view is open
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (expandedSnapshot) return;
      if (['INPUT', 'TEXTAREA'].includes(e.target.tagName)) return;
      if (items.length === 0) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        const next = (selectedIndex + 1) % items.length;
        selectItem(next);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        const len = items.length;
        const prev = (selectedIndex - 1 + len) % len;
        selectItem(prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedIndex, items.length, expandedSnapshot]);

  // Click outside listener for period dropdown
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (periodDropdownRef.current && !periodDropdownRef.current.contains(e.target)) {
        setIsPeriodDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handlePrescriptionClick = (targetItem = displayedItem) => {
    if (!targetItem) return;
    const msg = `Loaded reference ${targetItem.refCode} for ${targetItem.name}`;
    setToastMessage(msg);
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    toastTimeoutRef.current = setTimeout(() => {
      setToastMessage(null);
    }, 2400);
  };

  const computeCardClipPath = useCallback((rect) => {
    if (!rect || typeof window === 'undefined') {
      return 'inset(0px 0px 0px 0px round 0px)';
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const top = Math.max(0, Math.round(rect.top));
    const right = Math.max(0, Math.round(vw - rect.right));
    const bottom = Math.max(0, Math.round(vh - rect.bottom));
    const left = Math.max(0, Math.round(rect.left));
    return `inset(${top}px ${right}px ${bottom}px ${left}px round 22px)`;
  }, []);

  const cancelActiveAnimations = useCallback(() => {
    activeAnimationsRef.current.forEach((anim) => {
      try {
        anim.cancel();
      } catch {
        // Ignore already-canceled animations
      }
    });
    activeAnimationsRef.current = [];
  }, []);

  const handleExpandAnnouncement = useCallback(() => {
    if (expandedSnapshot || !currentItem) return;

    // Ensure card content reflects currentItem immediately if clicked mid-switch
    if (switchTimeoutRef.current) {
      clearTimeout(switchTimeoutRef.current);
      switchTimeoutRef.current = null;
    }
    setDisplayedItem(currentItem);
    setIsSwitching(false);

    // Resolve full untruncated announcement content from the eligible raw list
    const rawMatch =
      eligibleAnnouncements.find((ann) => ann?.id && ann.id === currentItem.id) ||
      eligibleAnnouncements[selectedIndex] ||
      null;

    const fullObservation =
      rawMatch?.observation ||
      rawMatch?.content ||
      currentItem.observation ||
      currentItem.name ||
      '';

    const explicitPrescriptions =
      Array.isArray(rawMatch?.prescriptions) && rawMatch.prescriptions.length > 0
        ? rawMatch.prescriptions
        : null;

    let fullActionItems = [];
    let showActionItems = false;

    if (explicitPrescriptions) {
      fullActionItems = explicitPrescriptions;
      showActionItems = true;
    } else if (!rawMatch?.content && Array.isArray(currentItem.prescriptions) && currentItem.prescriptions.length > 0) {
      fullActionItems = currentItem.prescriptions;
      showActionItems = true;
    }

    const originRect = detailsPanelRef.current
      ? detailsPanelRef.current.getBoundingClientRect()
      : null;

    const rawAttachments = Array.isArray(rawMatch?.attachments)
      ? rawMatch.attachments
      : rawMatch?.attachment
      ? [rawMatch.attachment]
      : Array.isArray(currentItem.attachments)
      ? currentItem.attachments
      : [];

    // Warm up small PDF previews silently when expanding (skip large >2MB files until clicked)
    rawAttachments.forEach((att) => {
      const isSmallEnoughToPreload = !att?.size || Number(att.size) <= 2 * 1024 * 1024;
      if (att?.url && isSmallEnoughToPreload && getAttachmentPreviewKind(att) === 'pdf') {
        preloadPdf(att.url);
      }
    });

    setActivePreviewAttachmentIdx(null);
    setAttachmentPreviewErrors({});
    isCollapsingRef.current = false;
    setExpandedSnapshot({
      item: currentItem,
      fullObservation,
      fullActionItems,
      showActionItems,
      attachments: rawAttachments,
      originRect
    });
  }, [expandedSnapshot, currentItem, eligibleAnnouncements, selectedIndex]);

  const handleCollapseAnnouncement = useCallback(() => {
    if (!expandedSnapshot || isCollapsingRef.current) return;
    isCollapsingRef.current = true;

    const dialog = dialogRef.current;
    const surface = expandedSurfaceRef.current;
    const content = expandedContentRef.current;
    const collapseBtn = expandedCollapseBtnRef.current;

    const finishClose = () => {
      if (!isMountedRef.current) return;
      cancelActiveAnimations();
      if (dialog && dialog.open) {
        dialog.close();
      }
      isCollapsingRef.current = false;
      setActivePreviewAttachmentIdx(null);
      setAttachmentPreviewErrors({});
      setExpandedSnapshot(null);
    };

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (prefersReduced || !dialog || !surface || typeof surface.animate !== 'function') {
      finishClose();
      return;
    }

    cancelActiveAnimations();
    dialog.dataset.state = 'closing';

    const targetRect = detailsPanelRef.current
      ? detailsPanelRef.current.getBoundingClientRect()
      : expandedSnapshot.originRect;

    const anims = [];

    if (content && typeof content.animate === 'function') {
      anims.push(
        content.animate(
          [
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
            { opacity: 0, transform: 'translate3d(0, 10px, 0) scale(0.985)' }
          ],
          {
            duration: 180,
            easing: 'cubic-bezier(0.4, 0, 1, 1)',
            fill: 'forwards'
          }
        )
      );
    }

    if (collapseBtn && typeof collapseBtn.animate === 'function') {
      anims.push(
        collapseBtn.animate(
          [
            { opacity: 1, transform: 'scale(1)' },
            { opacity: 0, transform: 'scale(0.86)' }
          ],
          {
            duration: 150,
            easing: 'cubic-bezier(0.4, 0, 1, 1)',
            fill: 'forwards'
          }
        )
      );
    }

    const morphBack = surface.animate(
      [
        { clipPath: 'inset(0px 0px 0px 0px round 0px)' },
        { clipPath: computeCardClipPath(targetRect) }
      ],
      {
        duration: 420,
        easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
        fill: 'forwards'
      }
    );
    anims.push(morphBack);
    activeAnimationsRef.current = anims;

    morphBack.finished
      .then(() => {
        if (isCollapsingRef.current) finishClose();
      })
      .catch(() => {
        // Canceled animation
      });
  }, [expandedSnapshot, cancelActiveAnimations, computeCardClipPath]);

  // Open native modal <dialog> and run fluid shared-element expand animation
  useLayoutEffect(() => {
    if (!expandedSnapshot) return;
    const dialog = dialogRef.current;
    const surface = expandedSurfaceRef.current;
    const content = expandedContentRef.current;
    const collapseBtn = expandedCollapseBtnRef.current;

    if (!dialog || !surface) return;

    if (expandedScrollRef.current) {
      expandedScrollRef.current.scrollTop = 0;
    }

    dialog.dataset.state = 'open';
    if (!dialog.open && typeof dialog.showModal === 'function') {
      dialog.showModal();
    }

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    if (prefersReduced || typeof surface.animate !== 'function') {
      return;
    }

    cancelActiveAnimations();

    const fromClip = computeCardClipPath(expandedSnapshot.originRect);
    const toClip = 'inset(0px 0px 0px 0px round 0px)';

    const anims = [
      surface.animate(
        [{ clipPath: fromClip }, { clipPath: toClip }],
        {
          duration: 460,
          easing: 'cubic-bezier(0.32, 0.72, 0, 1)',
          fill: 'backwards'
        }
      )
    ];

    if (content && typeof content.animate === 'function') {
      anims.push(
        content.animate(
          [
            { opacity: 0, transform: 'translate3d(0, 18px, 0) scale(0.985)' },
            { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' }
          ],
          {
            duration: 380,
            delay: 110,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'backwards'
          }
        )
      );
    }

    if (collapseBtn && typeof collapseBtn.animate === 'function') {
      anims.push(
        collapseBtn.animate(
          [
            { opacity: 0, transform: 'scale(0.86)' },
            { opacity: 1, transform: 'scale(1)' }
          ],
          {
            duration: 260,
            delay: 180,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            fill: 'backwards'
          }
        )
      );
    }

    activeAnimationsRef.current = anims;
  }, [expandedSnapshot, cancelActiveAnimations, computeCardClipPath]);

  // Geometry dimensions from specification
  const rowHeight = 64;
  const rowGap = 12;
  const connectorY = selectedIndex * (rowHeight + rowGap);

  const activeColor = currentItem?.color || '#FAF6EB';
  const activeTagBg = currentItem?.tagBg || '#EFECE1';
  const activeMuted = currentItem?.mutedColor || '#6B6860';

  return (
    <div
      className="announcement-widget w-full select-none"
      style={{
        '--bg-cream': '#FAF6EB',
        '--card-unselected': '#EFECE1',
        '--card-unselected-hover': '#E7E3D5',
        '--active-color': activeColor,
        '--active-tag-bg': activeTagBg,
        '--active-muted': activeMuted,
        '--row-height': `${rowHeight}px`,
        '--row-gap': `${rowGap}px`,
        '--left-width': '244px',
        '--bridge-gap': '26px',
        '--radius-card': '22px',
        '--scoop-size': '22px',
        '--spring-ease': 'cubic-bezier(0.22, 1, 0.36, 1)',
        '--connector-y': `${connectorY}px`
      }}
    >
      <style>{`
        .announcement-widget {
          font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
          color: #1F1F1F;
        }

        /* Strictly side-by-side master-detail desktop geometry */
        .announcement-widget .board-stage {
          position: relative;
          display: grid;
          grid-template-columns: var(--left-width) 1fr;
          column-gap: var(--bridge-gap);
          height: calc(4 * var(--row-height) + 3 * var(--row-gap));
          clip-path: inset(0px);
        }

        /* Unified sliding active background bar + bridge */
        .announcement-widget .active-row-connector {
          position: absolute;
          left: 0;
          top: 0;
          width: calc(var(--left-width) + var(--bridge-gap) + 32px);
          height: var(--row-height);
          background-color: var(--active-color);
          border-top-left-radius: var(--radius-card);
          border-bottom-left-radius: var(--radius-card);
          transform: translateY(var(--connector-y, 0px));
          transition:
            transform 0.48s var(--spring-ease),
            background-color 0.42s var(--spring-ease);
          z-index: 1;
          pointer-events: none;
        }

        /* Concave inner fillets (scoops) where horizontal bridge joins right panel */
        .announcement-widget .concave-scoop {
          position: absolute;
          right: 31px;
          width: var(--scoop-size);
          height: var(--scoop-size);
          pointer-events: none;
        }

        .announcement-widget .concave-scoop svg {
          display: block;
          width: 100%;
          height: 100%;
        }

        .announcement-widget .concave-scoop path {
          fill: var(--active-color);
          transition: fill 0.42s var(--spring-ease);
        }

        .announcement-widget .scoop-top {
          top: calc(-1 * var(--scoop-size) + 1px);
        }

        .announcement-widget .scoop-bottom {
          bottom: calc(-1 * var(--scoop-size) + 1px);
        }

        /* Left list item rows: strictly on the LEFT */
        .announcement-widget .left-list {
          position: relative;
          z-index: 2;
          display: flex;
          flex-direction: column;
          gap: var(--row-gap);
          height: 100%;
        }

        .announcement-widget .list-item-btn {
          position: relative;
          height: var(--row-height);
          width: 100%;
          border-radius: var(--radius-card);
          background-color: var(--card-unselected);
          padding: 0 11px 0 10px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          border: none;
          cursor: pointer;
          text-align: left;
          transition:
            background-color 0.32s var(--spring-ease),
            transform 0.25s var(--spring-ease);
          outline: none;
        }

        .announcement-widget .list-item-btn:hover:not(.is-selected) {
          background-color: var(--card-unselected-hover);
          transform: translateX(3px);
        }

        .announcement-widget .list-item-btn:focus-visible {
          box-shadow: 0 0 0 2px #1F1F1F;
        }

        /* When selected, the button's own bg is transparent so continuous connector underneath shows seamlessly */
        .announcement-widget .list-item-btn.is-selected {
          background-color: transparent;
        }

        /* Left circular icon container */
        .announcement-widget .item-icon-circle {
          width: 36px;
          height: 36px;
          border-radius: 9999px;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
          transition:
            background-color 0.38s var(--spring-ease),
            transform 0.38s var(--spring-ease),
            box-shadow 0.38s var(--spring-ease);
        }

        .announcement-widget .list-item-btn:hover .item-icon-circle {
          transform: scale(1.04);
        }

        /* Right oval pill inside each left box */
        .announcement-widget .item-time-oval {
          padding: 5px 9px;
          border-radius: 9999px;
          font-size: 9.5px;
          font-weight: 700;
          letter-spacing: 0.01em;
          color: #1F1F1F;
          white-space: nowrap;
          flex-shrink: 0;
          transition:
            background-color 0.38s var(--spring-ease),
            transform 0.38s var(--spring-ease),
            box-shadow 0.38s var(--spring-ease);
        }

        /* Right details container: strictly on the RIGHT, side-by-side with exact height match */
        .announcement-widget .details-panel {
          position: relative;
          z-index: 2;
          background-color: var(--active-color);
          border-radius: var(--radius-card);
          padding: 16px 24px;
          height: calc(4 * var(--row-height) + 3 * var(--row-gap));
          min-width: 0;
          display: flex;
          flex-direction: column;
          justify-content: center;
          overflow: hidden;
          transition: background-color 0.42s var(--spring-ease);
        }

        @supports (overflow: clip) {
          .announcement-widget .details-panel {
            overflow: clip;
          }
        }

        /* Smooth content fade+slide when switching items */
        .announcement-widget .details-content-inner {
          min-width: 0;
          min-height: 0;
          max-height: 100%;
          display: flex;
          flex-direction: column;
          overflow: hidden;
          transition:
            opacity 0.22s ease,
            transform 0.28s var(--spring-ease);
        }

        .announcement-widget .details-content-inner.is-switching {
          opacity: 0;
          transform: translateY(6px);
        }

        /* Stack master-detail cleanly on narrow mobile viewports (< 640px) */
        @media (max-width: 639px) {
          .announcement-widget .announcement-headers-row {
            grid-template-columns: minmax(0, 1fr) !important;
          }
          .announcement-widget .announcement-details-header {
            display: none;
          }
          .announcement-widget .board-stage {
            grid-template-columns: minmax(0, 1fr);
            row-gap: 12px;
            height: auto;
            clip-path: none;
          }
          .announcement-widget .left-list {
            min-width: 0;
            width: 100%;
          }
          .announcement-widget .active-row-connector {
            display: none;
          }
          .announcement-widget .list-item-btn.is-selected {
            background-color: var(--active-color);
          }
          .announcement-widget .details-panel {
            min-width: 0;
            width: 100%;
            height: auto;
            min-height: 170px;
            padding: 16px 18px;
          }
        }

        .announcement-widget .details-content-inner.is-expanded-hidden {
          opacity: 0;
          transition: opacity 0.12s ease;
        }

        .announcement-widget .clamp-lines-2 {
          display: -webkit-box;
          -webkit-box-orient: vertical;
          -webkit-line-clamp: 2;
          overflow: hidden;
          overflow-wrap: anywhere;
          word-break: break-word;
        }

        .announcement-widget .clamp-lines-3 {
          display: -webkit-box;
          -webkit-box-orient: vertical;
          -webkit-line-clamp: 3;
          overflow: hidden;
          overflow-wrap: anywhere;
          word-break: break-word;
        }

        .announcement-widget .wrap-anywhere {
          overflow-wrap: anywhere;
          word-break: break-word;
        }

        /* Subtle expand button anchored at the bottom-right corner */
        .announcement-widget .expand-card-btn {
          position: absolute;
          right: 12px;
          bottom: 12px;
          z-index: 3;
          width: 28px;
          height: 28px;
          border-radius: 9999px;
          border: none;
          background-color: transparent;
          color: rgba(30, 30, 30, 0.68);
          display: inline-flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          transition:
            background-color 0.15s ease,
            color 0.15s ease,
            opacity 0.2s ease;
          outline: none;
        }

        .announcement-widget .expand-card-btn:hover {
          background-color: rgba(0, 0, 0, 0.06);
          color: #141413;
        }

        .announcement-widget .expand-card-btn:active {
          background-color: rgba(0, 0, 0, 0.1);
        }

        .announcement-widget .expand-card-btn:focus-visible {
          box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.25);
        }

        .announcement-widget .symptom-tag {
          background-color: var(--active-tag-bg);
          transition: background-color 0.42s var(--spring-ease), transform 0.2s ease;
        }

        .announcement-widget .symptom-tag:hover {
          transform: translateY(-1px);
        }

        .announcement-widget .muted-label {
          color: var(--active-muted);
          transition: color 0.42s var(--spring-ease);
        }

        /* Full-screen expanded announcement modal dialog */
        .sangam-announcement-dialog {
          margin: 0;
          padding: 0;
          border: none;
          max-width: none;
          max-height: none;
          width: 100vw;
          height: 100dvh;
          background: transparent;
          overflow: hidden;
          font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
          color: #1F1F1F;
        }

        .sangam-announcement-dialog:modal {
          overscroll-behavior: contain;
        }

        .sangam-announcement-dialog::backdrop {
          overflow: hidden;
          overscroll-behavior: contain;
          background-color: rgba(23, 23, 23, 0.22);
          backdrop-filter: blur(5px);
          opacity: 0;
          transition: opacity 0.34s cubic-bezier(0.32, 0.72, 0, 1);
        }

        .sangam-announcement-dialog[open][data-state='open']::backdrop {
          opacity: 1;
        }

        .sangam-announcement-dialog[open][data-state='closing']::backdrop {
          opacity: 0;
          transition: opacity 0.28s cubic-bezier(0.4, 0, 1, 1);
        }

        @starting-style {
          .sangam-announcement-dialog[open][data-state='open']::backdrop {
            opacity: 0;
          }
        }

        .sangam-announcement-dialog .expanded-collapse-btn {
          border: 1px solid rgba(30, 30, 30, 0.1);
          background-color: rgba(255, 255, 255, 0.56);
          color: #1E1E1E;
          backdrop-filter: blur(8px);
          transition:
            background-color 0.2s ease,
            border-color 0.2s ease,
            transform 0.2s cubic-bezier(0.22, 1, 0.36, 1);
          outline: none;
        }

        .sangam-announcement-dialog .expanded-collapse-btn:hover {
          background-color: rgba(255, 255, 255, 0.9);
          border-color: rgba(30, 30, 30, 0.18);
          transform: scale(1.06);
        }

        .sangam-announcement-dialog .expanded-collapse-btn:active {
          transform: scale(0.94);
        }

        .sangam-announcement-dialog .expanded-collapse-btn:focus-visible {
          box-shadow: 0 0 0 2px #1F1F1F;
        }

        .sangam-announcement-dialog .expanded-scroll-area {
          overscroll-behavior: contain;
        }

        .sangam-announcement-dialog .expanded-prose {
          overflow-wrap: anywhere;
          word-break: break-word;
          text-wrap: pretty;
        }

        .sangam-announcement-dialog .expanded-title {
          overflow-wrap: anywhere;
          word-break: break-word;
          text-wrap: balance;
        }

        .sangam-announcement-dialog .expanded-split-shell {
          display: flex;
          flex: 1 1 0%;
          min-height: 0;
          width: 100%;
          overflow: hidden;
        }

        .sangam-announcement-dialog .expanded-preview-pane {
          transition:
            flex-basis 340ms cubic-bezier(0.32, 0.72, 0, 1),
            opacity 240ms cubic-bezier(0.22, 1, 0.36, 1),
            transform 340ms cubic-bezier(0.32, 0.72, 0, 1);
          will-change: opacity, transform;
        }

        .sangam-announcement-dialog .expanded-attachment-chip {
          background-color: rgba(255, 255, 255, 0.44);
          border: 1px solid rgba(30, 30, 30, 0.08);
          transition:
            background-color 0.18s ease,
            border-color 0.18s ease,
            transform 0.18s cubic-bezier(0.22, 1, 0.36, 1);
        }

        .sangam-announcement-dialog .expanded-attachment-chip:hover {
          background-color: rgba(255, 255, 255, 0.72);
          border-color: rgba(30, 30, 30, 0.16);
        }

        .sangam-announcement-dialog .expanded-attachment-chip.is-active {
          background-color: rgba(255, 255, 255, 0.88);
          border-color: rgba(30, 30, 30, 0.24);
        }
      `}</style>

      {/* Section Headers Row: Side-by-side matching the columns below */}
      <div
        className="announcement-headers-row items-center mb-3 px-0.5"
        style={{
          display: 'grid',
          gridTemplateColumns: 'var(--left-width) 1fr',
          columnGap: 'var(--bridge-gap)'
        }}
      >
        {/* Left Column Header */}
        <div className="flex items-center justify-between gap-1.5">
          <h2 className="text-[17px] font-medium tracking-tight text-[#222222] whitespace-nowrap">
            {PANEL_HEADERS.leftHeader}
          </h2>

          {/* Filter Pill Dropdown ("Today v") */}
          <div className="relative flex-shrink-0" ref={periodDropdownRef}>
            <button
              type="button"
              onClick={() => setIsPeriodDropdownOpen(!isPeriodDropdownOpen)}
              className="inline-flex items-center gap-1 bg-[#141414] hover:bg-[#292929] text-white text-[11px] font-normal px-3 py-1 rounded-full transition-colors shadow-sm cursor-pointer"
            >
              <span>{selectedPeriod}</span>
              <svg
                className="w-3.5 h-3.5 text-white/90 transition-transform duration-200"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
                style={{ transform: isPeriodDropdownOpen ? 'rotate(180deg)' : 'rotate(0deg)' }}
              >
                <polyline points="6 9 12 15 18 9"></polyline>
              </svg>
            </button>

            {/* Dropdown Menu */}
            {isPeriodDropdownOpen && (
              <div className="absolute right-0 mt-1.5 w-32 bg-[#181818] text-white rounded-2xl shadow-xl py-1.5 z-30 border border-white/10 text-xs animate-in fade-in duration-100">
                {['Today', 'Tomorrow', 'This Week'].map((period) => (
                  <button
                    key={period}
                    type="button"
                    onClick={() => {
                      setSelectedPeriod(period);
                      setIsPeriodDropdownOpen(false);
                    }}
                    className="w-full text-left px-3.5 py-1.5 hover:bg-white/10 font-medium flex items-center justify-between text-white/90 cursor-pointer"
                  >
                    <span>{period}</span>
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        selectedPeriod === period ? 'bg-white' : 'bg-transparent'
                      }`}
                    ></span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right Column Header */}
        <div className="announcement-details-header flex items-center justify-between pl-1">
          <h2 className="text-[17px] font-medium tracking-tight text-[#222222]">
            {PANEL_HEADERS.rightHeader}
          </h2>
        </div>
      </div>

      {/* Connected Master-Detail Stage: Strictly Side-by-Side */}
      <div className="board-stage">
        {/* Continuous Sliding Active Connector (rendered only when items exist) */}
        {items.length > 0 && (
          <div className="active-row-connector">
            {/* Upper Concave Fillet */}
            <div className="concave-scoop scoop-top">
              <svg viewBox="0 0 22 22" preserveAspectRatio="none">
                <path d="M 22 0 L 22 22 L 0 22 A 22 22 0 0 0 22 0 Z"></path>
              </svg>
            </div>
            {/* Lower Concave Fillet */}
            <div className="concave-scoop scoop-bottom">
              <svg viewBox="0 0 22 22" preserveAspectRatio="none">
                <path d="M 0 0 L 22 0 L 22 22 A 22 22 0 0 0 0 0 Z"></path>
              </svg>
            </div>
          </div>
        )}

        {/* Left Column: Shorter Boxes List (or empty state) */}
        <div className="left-list" role="listbox" aria-label="Announcement list">
          {items.length === 0 ? (
            <div className="h-full flex flex-col justify-center items-center p-6 text-center bg-[#EFECE1] rounded-[22px] border border-dashed border-[#DDD7C5]">
              <div className="w-10 h-10 rounded-full bg-[#E5DFCE] flex items-center justify-center text-[#7A7568] mb-2">
                {ICONS.knot}
              </div>
              <p className="text-xs font-bold text-[#2E2E2E]">No Announcements</p>
              <p className="text-[10px] text-[#7A7568] mt-1 leading-snug">
                No Director or HOD announcements currently available.
              </p>
            </div>
          ) : (
            items.map((item, index) => {
              const isSelected = index === selectedIndex;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`list-item-btn ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => selectItem(index)}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <div
                      className="item-icon-circle"
                      style={{ backgroundColor: isSelected ? '#FFFFFF' : item.color }}
                    >
                      {ICONS[item.icon] || ICONS.knot}
                    </div>
                    <div className="truncate">
                      <div className="text-[12.5px] font-bold text-[#1F1F1F] leading-tight truncate">
                        {item.name}
                      </div>
                      <div
                        className="text-[10px] font-medium mt-0.5 truncate transition-colors duration-300"
                        style={{ color: isSelected ? item.mutedColor : '#6B6860' }}
                      >
                        {item.subtitle}
                      </div>
                    </div>
                  </div>
                  <span
                    className="item-time-oval"
                    style={{ backgroundColor: isSelected ? '#FFFFFF' : item.color }}
                  >
                    {item.time}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {/* Right Column: Connected Details Panel */}
        <section
          ref={detailsPanelRef}
          className="details-panel"
          aria-live="polite"
          style={items.length === 0 ? { backgroundColor: '#EFECE1' } : {}}
        >
          {items.length === 0 || !displayedItem ? (
            <div className="h-full flex flex-col justify-center items-center text-center p-6">
              <div className="w-12 h-12 rounded-full bg-[#E5DFCE] flex items-center justify-center text-[#7A7568] mb-3">
                {ICONS.report}
              </div>
              <h3 className="text-sm font-bold text-[#2A2A2A]">Official Notice Board</h3>
              <p className="text-xs text-[#7A7568] mt-1.5 max-w-[280px] leading-relaxed">
                Only verified announcements published by the Director or Head of Department appear in this dashboard panel.
              </p>
            </div>
          ) : (
            <>
              <div
                className={`details-content-inner ${isSwitching ? 'is-switching' : ''} ${
                  expandedSnapshot ? 'is-expanded-hidden' : ''
                }`}
              >
                {/* Top Identity & Badge Row */}
                <div className="flex items-start justify-between gap-3 mb-2 min-w-0 shrink-0">
                  <div className="min-w-0 flex-1">
                    <h3 className="text-[15.5px] font-bold text-[#1E1E1E] underline decoration-[#1E1E1E]/80 underline-offset-[3px] leading-[1.25] clamp-lines-2">
                      {displayedItem.name}
                    </h3>
                    <p className="text-[11.5px] font-semibold text-[#2A2A2A] mt-0.5 leading-[1.35] truncate">
                      {displayedItem.demographics}
                    </p>
                  </div>

                  <span className="bg-white text-[#1E1E1E] text-[11px] font-bold tracking-tight px-3 py-1 rounded-full shadow-[0_1px_2px_rgba(0,0,0,0.04)] whitespace-nowrap shrink-0 max-w-[116px] truncate">
                    {displayedItem.badgeCode}
                  </span>
                </div>

                {/* Category Ovals Row */}
                <div className="flex flex-nowrap items-center gap-1.5 mb-2.5 min-w-0 overflow-hidden shrink-0">
                  {displayedItem.tags.map((tag, idx) => (
                    <span
                      key={idx}
                      className="symptom-tag text-[#1E1E1E] text-[11px] font-semibold px-3 py-0.5 rounded-full cursor-default whitespace-nowrap shrink-0 max-w-[140px] truncate"
                    >
                      {tag}
                    </span>
                  ))}
                </div>

                {/* Structured Metadata Rows */}
                <div className="space-y-1.5 text-[11.5px] leading-[1.38] min-w-0">
                  {/* Row 1 */}
                  <div className="grid grid-cols-[98px_1fr] gap-2 items-baseline min-w-0">
                    <span className="muted-label font-medium truncate">{PANEL_HEADERS.labels[0]}</span>
                    <div className="text-[#1F1F1F] font-medium min-w-0">
                      <div className="truncate">
                        <span className="underline decoration-[#1F1F1F]/70 underline-offset-2 font-semibold">
                          {displayedItem.checkedBy}
                        </span>{' '}
                        {displayedItem.checkedDate}
                      </div>
                      <div className="mt-0.5 flex items-baseline gap-1 min-w-0">
                        <span className="shrink-0">{PANEL_HEADERS.subPrefix.trim()}</span>
                        <button
                          type="button"
                          onClick={() => handlePrescriptionClick(displayedItem)}
                          className="text-[#2B6CB0] hover:text-[#1D4ED8] underline font-semibold transition-colors cursor-pointer truncate min-w-0 text-left"
                        >
                          {displayedItem.refCode}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Row 2 — reserves right clearance so text never overlaps expand button */}
                  <div className="grid grid-cols-[98px_1fr] gap-2 items-baseline min-w-0 pr-7">
                    <span className="muted-label font-medium truncate">{PANEL_HEADERS.labels[1]}</span>
                    <p className="text-[#1F1F1F] font-medium m-0 min-w-0 clamp-lines-3">
                      {displayedItem.observation}
                    </p>
                  </div>

                  {/* Row 3 — reserves right clearance so text never overlaps expand button */}
                  <div className="grid grid-cols-[98px_1fr] gap-2 items-baseline min-w-0 pr-7">
                    <span className="muted-label font-medium truncate">{PANEL_HEADERS.labels[2]}</span>
                    <p className="text-[#1F1F1F] font-medium m-0 min-w-0 clamp-lines-3">
                      {displayedItem.prescriptions.map((line, idx) => (
                        <React.Fragment key={idx}>
                          {idx > 0 && <br />}
                          {line}
                        </React.Fragment>
                      ))}
                    </p>
                  </div>
                </div>
              </div>

              {/* Subtle Expand Icon Button */}
              <button
                type="button"
                className={`expand-card-btn ${expandedSnapshot ? 'opacity-0 pointer-events-none' : ''}`}
                onClick={handleExpandAnnouncement}
                aria-label="Expand announcement"
                aria-haspopup="dialog"
                aria-expanded={Boolean(expandedSnapshot)}
                title="Expand announcement"
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <rect x="3" y="3" width="10" height="10" rx="1.25" />
                </svg>
              </button>
            </>
          )}
        </section>
      </div>

      {/* Full-Screen Expanded Announcement View (Top-Layer Native Dialog) */}
      {expandedSnapshot &&
        typeof document !== 'undefined' &&
        createPortal(
          <dialog
            ref={dialogRef}
            className="sangam-announcement-dialog"
            aria-labelledby={expandedTitleId}
            data-state="open"
            onCancel={(e) => {
              e.preventDefault();
              if (activePreviewAttachmentIdx !== null) {
                setActivePreviewAttachmentIdx(null);
              } else {
                handleCollapseAnnouncement();
              }
            }}
            onClose={() => {
              if (!isCollapsingRef.current) {
                cancelActiveAnimations();
                setActivePreviewAttachmentIdx(null);
                setAttachmentPreviewErrors({});
                setExpandedSnapshot(null);
              }
            }}
          >
            {(() => {
              const expAttachments = Array.isArray(expandedSnapshot.attachments)
                ? expandedSnapshot.attachments
                : [];
              const isPreviewOpen =
                activePreviewAttachmentIdx !== null &&
                Boolean(expAttachments[activePreviewAttachmentIdx]);
              const activeAtt = isPreviewOpen
                ? expAttachments[activePreviewAttachmentIdx]
                : null;
              const activeAttKey = activeAtt?.id || String(activePreviewAttachmentIdx);
              const isPdfMeta =
                activeAtt &&
                (String(activeAtt.type || '').toLowerCase() === 'application/pdf' ||
                  /\.pdf$/i.test(String(activeAtt.name || '')));
              const activeAttKind = !activeAtt
                ? 'unsupported'
                : isPdfMeta
                ? 'pdf'
                : !attachmentPreviewErrors[activeAttKey]
                ? getAttachmentPreviewKind(activeAtt)
                : 'unsupported';

              const handleDownloadExpandedAtt = async (att) => {
                try {
                  await downloadAnnouncementAttachment(att);
                } catch (err) {
                  setToastMessage(err?.message || 'Unable to download attachment.');
                  if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
                  toastTimeoutRef.current = setTimeout(() => setToastMessage(null), 2600);
                }
              };

              return (
            <div
              ref={expandedSurfaceRef}
              className="fixed inset-0 flex flex-col"
              style={{
                backgroundColor: expandedSnapshot.item.color || '#FAF6EB',
                '--active-tag-bg': expandedSnapshot.item.tagBg || '#EFECE1',
                '--active-muted': expandedSnapshot.item.mutedColor || '#6B6860'
              }}
            >
              {/* Subtle Collapse Button (Top-Right Corner) */}
              <button
                ref={expandedCollapseBtnRef}
                type="button"
                autoFocus
                onClick={handleCollapseAnnouncement}
                className="expanded-collapse-btn fixed top-5 right-5 sm:top-7 sm:right-7 z-20 w-9 h-9 sm:w-10 sm:h-10 rounded-full inline-flex items-center justify-center cursor-pointer"
                aria-label="Collapse announcement"
                title="Collapse announcement (Esc)"
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <polyline points="4 14 10 14 10 20" />
                  <polyline points="20 10 14 10 14 4" />
                  <line x1="14" y1="10" x2="21" y2="3" />
                  <line x1="3" y1="21" x2="10" y2="14" />
                </svg>
              </button>

              {/* Unified Full-Screen Container: Single Column or Two-Column Split with Preview */}
              <div className="expanded-split-shell flex-col md:flex-row">
                {/* Left Side: Announcement Content (scrolls only when necessary) */}
                <div
                  ref={expandedScrollRef}
                  className={`expanded-scroll-area min-h-0 overflow-y-auto px-6 py-16 sm:px-12 sm:py-20 lg:px-16 transition-[flex-basis,width] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                    isPreviewOpen
                      ? 'flex-1 md:flex-none md:w-1/2 border-b md:border-b-0 md:border-r border-[#1E1E1E]/[0.12]'
                      : 'flex-1 w-full'
                  }`}
                >
                  <article
                    ref={expandedContentRef}
                    className={`${isPreviewOpen ? 'max-w-[580px]' : 'max-w-[760px]'} w-full mx-auto flex flex-col gap-6 sm:gap-7`}
                  >
                    {/* Header: Badge + Title + Demographics + Tags */}
                    <header className="flex flex-col gap-3.5 sm:gap-4">
                      <div className="flex flex-wrap items-center gap-2.5 pr-12">
                        <span className="bg-white text-[#1E1E1E] text-[11px] font-bold tracking-tight px-3.5 py-1 rounded-full shadow-[0_1px_3px_rgba(0,0,0,0.06)] whitespace-nowrap">
                          {expandedSnapshot.item.badgeCode}
                        </span>
                        <span
                          className="text-[12.5px] font-semibold"
                          style={{ color: expandedSnapshot.item.mutedColor || '#6B6860' }}
                        >
                          {expandedSnapshot.item.time}
                        </span>
                      </div>

                      <h1
                        id={expandedTitleId}
                        className="expanded-title text-[26px] sm:text-[34px] lg:text-[38px] font-bold text-[#1E1E1E] tracking-[-0.02em] leading-[1.18] m-0"
                      >
                        {expandedSnapshot.item.name}
                      </h1>

                      <p className="text-[14px] sm:text-[15px] font-semibold text-[#2A2A2A] m-0 leading-[1.45] wrap-anywhere">
                        {expandedSnapshot.item.demographics}
                      </p>

                      {Array.isArray(expandedSnapshot.item.tags) && expandedSnapshot.item.tags.length > 0 && (
                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          {expandedSnapshot.item.tags.map((tag, idx) => (
                            <span
                              key={idx}
                              className="text-[#1E1E1E] text-[12px] font-semibold px-3.5 py-1 rounded-full"
                              style={{ backgroundColor: expandedSnapshot.item.tagBg || '#EFECE1' }}
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </header>

                    {/* Hairline Separator */}
                    <div className="border-t border-[#1E1E1E]/[0.12]" />

                    {/* Published By Metadata */}
                    <div className="flex flex-col sm:flex-row sm:items-baseline gap-1.5 sm:gap-4 text-[13.5px] sm:text-[14px] leading-[1.5]">
                      <span
                        className="font-medium shrink-0 sm:w-[116px]"
                        style={{ color: expandedSnapshot.item.mutedColor || '#6B6860' }}
                      >
                        {PANEL_HEADERS.labels[0]}
                      </span>
                      <div className="text-[#1F1F1F] font-medium min-w-0 wrap-anywhere">
                        <span>
                          <span className="underline decoration-[#1F1F1F]/70 underline-offset-2 font-semibold">
                            {expandedSnapshot.item.checkedBy}
                          </span>{' '}
                          {expandedSnapshot.item.checkedDate}
                        </span>
                        <div className="mt-1">
                          <span>{PANEL_HEADERS.subPrefix}</span>
                          <button
                            type="button"
                            onClick={() => handlePrescriptionClick(expandedSnapshot.item)}
                            className="text-[#2B6CB0] hover:text-[#1D4ED8] underline font-semibold transition-colors cursor-pointer wrap-anywhere text-left"
                          >
                            {expandedSnapshot.item.refCode}
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* Full Untruncated Announcement Body */}
                    <div className="flex flex-col sm:flex-row sm:items-baseline gap-2 sm:gap-4">
                      <span
                        className="text-[13.5px] sm:text-[14px] font-medium shrink-0 sm:w-[116px]"
                        style={{ color: expandedSnapshot.item.mutedColor || '#6B6860' }}
                      >
                        {PANEL_HEADERS.labels[1]}
                      </span>
                      <div className="expanded-prose text-[15.5px] sm:text-[17px] leading-[1.7] font-medium text-[#1F1F1F] whitespace-pre-wrap min-w-0 flex-1">
                        {expandedSnapshot.fullObservation}
                      </div>
                    </div>

                    {/* Full Action Items (when explicit or multi-line content exists) */}
                    {expandedSnapshot.showActionItems && expandedSnapshot.fullActionItems.length > 0 && (
                      <div className="flex flex-col sm:flex-row sm:items-baseline gap-2 sm:gap-4">
                        <span
                          className="text-[13.5px] sm:text-[14px] font-medium shrink-0 sm:w-[116px]"
                          style={{ color: expandedSnapshot.item.mutedColor || '#6B6860' }}
                        >
                          {PANEL_HEADERS.labels[2]}
                        </span>
                        <div className="expanded-prose text-[15px] sm:text-[16px] leading-[1.65] font-medium text-[#1F1F1F] space-y-2.5 min-w-0 flex-1">
                          {expandedSnapshot.fullActionItems.map((line, idx) => (
                            <p key={idx} className="m-0 whitespace-pre-wrap">
                              {line}
                            </p>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Inline Attachments Row (Click to reveal unified right-side preview) */}
                    {expAttachments.length > 0 && (
                      <div className="flex flex-col sm:flex-row sm:items-start gap-2 sm:gap-4 pt-1">
                        <span
                          className="text-[13.5px] sm:text-[14px] font-medium shrink-0 sm:w-[116px] sm:pt-2"
                          style={{ color: expandedSnapshot.item.mutedColor || '#6B6860' }}
                        >
                          Attachments
                        </span>
                        <div className="flex flex-wrap gap-2 min-w-0 flex-1">
                          {expAttachments.map((att, idx) => {
                            const isSelected = activePreviewAttachmentIdx === idx;
                            return (
                              <div
                                key={att.id || idx}
                                className={`expanded-attachment-chip inline-flex items-center gap-2 pl-3 pr-1.5 py-1.5 rounded-full max-w-full ${
                                  isSelected ? 'is-active' : ''
                                }`}
                              >
                                <button
                                  type="button"
                                  onClick={() =>
                                    setActivePreviewAttachmentIdx((prev) =>
                                      prev === idx ? null : idx
                                    )
                                  }
                                  className="inline-flex items-center gap-2 min-w-0 text-left cursor-pointer focus:outline-none"
                                  title={isSelected ? 'Hide preview' : `Preview ${att.name}`}
                                >
                                  <svg
                                    width="14"
                                    height="14"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="1.8"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    className="shrink-0 opacity-75"
                                    aria-hidden="true"
                                  >
                                    <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                                  </svg>
                                  <span className="text-[13px] font-semibold text-[#1E1E1E] truncate max-w-[240px]">
                                    {att.name}
                                  </span>
                                  {att.size ? (
                                    <span
                                      className="text-[11.5px] font-medium shrink-0"
                                      style={{ color: expandedSnapshot.item.mutedColor || '#6B6860' }}
                                    >
                                      {formatFileSize(att.size)}
                                    </span>
                                  ) : null}
                                </button>
                                {isSafeAttachmentUrl(att.url) && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleDownloadExpandedAtt(att);
                                    }}
                                    aria-label={`Download ${att.name}`}
                                    title="Download"
                                    className="w-7 h-7 rounded-full inline-flex items-center justify-center text-[#1E1E1E]/75 hover:text-[#1E1E1E] hover:bg-black/[0.06] transition-colors shrink-0 cursor-pointer"
                                  >
                                    <svg
                                      width="13"
                                      height="13"
                                      viewBox="0 0 24 24"
                                      fill="none"
                                      stroke="currentColor"
                                      strokeWidth="1.9"
                                      strokeLinecap="round"
                                      strokeLinejoin="round"
                                      aria-hidden="true"
                                    >
                                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                                      <polyline points="7 10 12 15 17 10" />
                                      <line x1="12" y1="15" x2="12" y2="3" />
                                    </svg>
                                  </button>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </article>
                </div>

                {/* Right Side: Unified Inline Attachment Preview (same container & background color) */}
                {isPreviewOpen && activeAtt && (
                  <div className="expanded-preview-pane flex-1 md:flex-none md:w-1/2 min-h-[300px] md:min-h-0 flex flex-col px-6 pt-5 pb-6 sm:px-8 sm:pt-7 sm:pb-8 overflow-hidden">
                    <div className="flex items-center justify-between gap-3 mb-4 pr-12 shrink-0">
                      <div className="flex items-center gap-2 min-w-0">
                        <svg
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          className="shrink-0 opacity-70"
                          aria-hidden="true"
                        >
                          <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                        </svg>
                        <span className="text-[13px] font-semibold text-[#1E1E1E] truncate">
                          {activeAtt.name}
                        </span>
                        {activeAtt.size ? (
                          <span
                            className="text-[12px] font-medium shrink-0"
                            style={{ color: expandedSnapshot.item.mutedColor || '#6B6860' }}
                          >
                            ({formatFileSize(activeAtt.size)})
                          </span>
                        ) : null}
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        {isSafeAttachmentUrl(activeAtt.url) && (
                          <button
                            type="button"
                            onClick={() => handleDownloadExpandedAtt(activeAtt)}
                            aria-label={`Download ${activeAtt.name}`}
                            title="Download"
                            className="h-8 px-3 rounded-full inline-flex items-center gap-1.5 text-[12px] font-medium text-[#1E1E1E]/85 hover:text-[#1E1E1E] hover:bg-black/[0.06] transition-colors cursor-pointer"
                          >
                            <svg
                              width="13"
                              height="13"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.9"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              aria-hidden="true"
                            >
                              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                              <polyline points="7 10 12 15 17 10" />
                              <line x1="12" y1="15" x2="12" y2="3" />
                            </svg>
                            <span className="hidden sm:inline">Download</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setActivePreviewAttachmentIdx(null)}
                          aria-label="Close attachment preview"
                          title="Close preview"
                          className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#1E1E1E]/75 hover:text-[#1E1E1E] hover:bg-black/[0.06] transition-colors cursor-pointer"
                        >
                          <svg
                            width="15"
                            height="15"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.9"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                          >
                            <line x1="18" y1="6" x2="6" y2="18" />
                            <line x1="6" y1="6" x2="18" y2="18" />
                          </svg>
                        </button>
                      </div>
                    </div>

                    <div className="flex-1 min-h-0 w-full flex flex-col items-center justify-center overflow-hidden select-none">
                      {activeAttKind === 'pdf' && (
                        <PdfPreview
                          url={activeAtt.url}
                          name={activeAtt.name}
                        />
                      )}

                      {activeAttKind === 'image' && (
                        <div className="flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden">
                          <img
                            src={activeAtt.url}
                            alt={activeAtt.name}
                            onError={() =>
                              setAttachmentPreviewErrors((prev) =>
                                prev[activeAttKey] ? prev : { ...prev, [activeAttKey]: true }
                              )
                            }
                            className="max-w-full max-h-full w-auto h-auto object-contain rounded-[14px]"
                          />
                        </div>
                      )}

                      {activeAttKind === 'unsupported' && (
                        <div className="flex flex-col items-center justify-center text-center px-6 py-8 max-w-[320px]">
                          <div className="text-[14px] font-semibold text-[#1E1E1E] break-all mb-1">
                            {activeAtt.name}
                          </div>
                          <div
                            className="text-[12px] mb-4"
                            style={{ color: expandedSnapshot.item.mutedColor || '#6B6860' }}
                          >
                            Preview unavailable
                          </div>
                          {isSafeAttachmentUrl(activeAtt.url) && (
                            <button
                              type="button"
                              onClick={() => handleDownloadExpandedAtt(activeAtt)}
                              className="inline-flex items-center gap-2 h-[35px] px-5 rounded-full bg-white/60 hover:bg-white/90 text-[12.5px] font-semibold text-[#1E1E1E] transition-colors cursor-pointer"
                            >
                              Download File
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Toast inside Top-Layer Dialog when Reference Link is Clicked */}
              <div
                className={`fixed bottom-5 right-5 max-w-[min(460px,calc(100vw-2.5rem))] truncate bg-[#181818] text-white text-xs font-medium px-4 py-2.5 rounded-full shadow-lg transition-all duration-200 z-30 pointer-events-none ${
                  toastMessage ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'
                }`}
              >
                {toastMessage || 'Opened reference details'}
              </div>
            </div>
              );
            })()}
          </dialog>,
          document.body
        )}

      {/* Toast Notification for Reference Click (when not expanded) */}
      {!expandedSnapshot && (
        <div
          className={`fixed bottom-5 right-5 max-w-[min(460px,calc(100vw-2.5rem))] truncate bg-[#181818] text-white text-xs font-medium px-4 py-2.5 rounded-full shadow-lg transition-all duration-200 z-50 pointer-events-none ${
            toastMessage ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-2'
          }`}
        >
          {toastMessage || 'Opened reference details'}
        </div>
      )}
    </div>
  );
}
