import React, { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import PdfPreview, { preloadPdf } from './PdfPreview';
import { SimilarityCheckView } from './SimilarityCheckView';
import {
  uploadAssignmentPdf,
  getStudentAssignments,
  getAssignmentSubmissions,
  downloadSubmissionPdf,
  downloadAssignmentPdf,
  fetchAssignmentPdfBlob,
  fetchSubmissionPdfBlob,
  getSectionStudents,
} from '../../services/storageService.js';
import { fetchMyAssignedSubjects } from '../../services/subjectService.js';
import { MAX_UPLOAD_SIZE_BYTES } from '../../services/uploadLimits.js';
import { useUploadTracker } from '../../hooks/useUploadTracker.js';
import { UploadProgressBar } from '../../components/UploadProgressBar.jsx';
import { classifyUploadError } from '../../services/uploadErrorMapper.js';
import { resolveAcademicScope } from '../../services/attendanceService.js';
import {
  isMatchingDepartment,
  isMatchingYear,
  isMatchingSection,
} from '../../utils/academicMatchers.js';
import {
  formatFileSize,
  isSafeAttachmentUrl,
  getAttachmentPreviewKind,
} from '../../utils/announcementAttachments.js';

const FILTER_STATUSES = ['All', 'Active', 'Closed'];

function getAuthenticatedFacultyProfile(propProfile) {
  if (propProfile && (propProfile.name || propProfile.fullName)) {
    return {
      name: propProfile.name || propProfile.fullName,
      role: propProfile.role || propProfile.designation || 'Faculty',
      email: propProfile.email || 'faculty@sangam.edu',
      avatar: propProfile.avatar || propProfile.avatarUrl || '',
    };
  }
  return {
    name: 'Faculty Member',
    role: 'Faculty',
    email: 'faculty@sangam.edu',
    avatar: '',
  };
}

function getInitials(label = '') {
  return (
    String(label)
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((part) => part[0])
      .join('')
      .slice(0, 2)
      .toUpperCase() || 'AS'
  );
}

function formatSangamDate(input = new Date()) {
  if (!input) return '-';
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return String(input);
  }
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = String(date.getFullYear()).slice(-2);
  return `${day}/${month}/${year}`;
}

function formatDueDateDisplay(rawDueDate) {
  if (!rawDueDate) return '-';
  const str = String(rawDueDate).trim();
  const ymdMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymdMatch) {
    return `${ymdMatch[3]}/${ymdMatch[2]}/${ymdMatch[1].slice(-2)}`;
  }
  return formatSangamDate(str);
}

function deriveAssignmentStatus(assignment) {
  if (!assignment) return 'Active';
  if (assignment.storageProvider === 'local_draft') return 'Local Draft';
  if (assignment.status && String(assignment.status).toLowerCase() === 'closed') {
    return 'Closed';
  }
  if (assignment.dueDate) {
    const str = String(assignment.dueDate).trim();
    const ymdMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const dueEnd = ymdMatch
      ? new Date(
          Number(ymdMatch[1]),
          Number(ymdMatch[2]) - 1,
          Number(ymdMatch[3]),
          23,
          59,
          59,
          999
        )
      : new Date(str);
    if (!Number.isNaN(dueEnd.getTime()) && dueEnd.getTime() < Date.now()) {
      return 'Closed';
    }
  }
  return 'Active';
}

function getBadgePalette(status) {
  switch (status) {
    case 'Local Draft':
      return { bg: '#C7D1F6', text: '#24293D' };
    case 'Closed':
      return { bg: '#EBD0E6', text: '#352231' };
    case 'Active':
      return { bg: '#B3BC89', text: '#282D18' };
    default:
      return { bg: '#E5E4DF', text: '#2E2E2C' };
  }
}

function isDriveBacked(assignment) {
  if (!assignment) return false;
  return (
    assignment.storageProvider === 'google' ||
    assignment.storageProvider === 'google_drive' ||
    Boolean(assignment.driveFileId)
  );
}

function isOutsideDialogBounds(event, dialogEl) {
  if (!dialogEl) return false;
  const rect = dialogEl.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

function AnimatedSelectDropdown({
  id,
  label,
  value,
  options,
  placeholder,
  disabled = false,
  emptyMessage = 'No options available',
  onChange,
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(-1);
  const containerRef = useRef(null);
  const triggerRef = useRef(null);

  const selectedOption = options.find((opt) => opt.value === value) || null;

  useEffect(() => {
    if (!isOpen) return;
    const handleOutsideClick = (event) => {
      if (containerRef.current && !containerRef.current.contains(event.target)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [isOpen]);

  const toggleDropdown = () => {
    if (disabled) return;
    setIsOpen((prev) => {
      const next = !prev;
      if (next) {
        const idx = options.findIndex((opt) => opt.value === value);
        setHighlightedIndex(idx >= 0 ? idx : 0);
      }
      return next;
    });
  };

  const handleSelect = (optValue) => {
    onChange(optValue);
    setIsOpen(false);
    triggerRef.current?.focus();
  };

  const handleKeyDown = (event) => {
    if (disabled) return;
    if (event.key === 'Escape') {
      if (isOpen) {
        event.preventDefault();
        event.stopPropagation();
        setIsOpen(false);
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!isOpen) {
        const idx = options.findIndex((opt) => opt.value === value);
        setHighlightedIndex(idx >= 0 ? idx : 0);
        setIsOpen(true);
        return;
      }
      setHighlightedIndex((prev) =>
        options.length === 0 ? -1 : (prev + 1) % options.length
      );
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) {
        const idx = options.findIndex((opt) => opt.value === value);
        setHighlightedIndex(idx >= 0 ? idx : 0);
        setIsOpen(true);
        return;
      }
      setHighlightedIndex((prev) =>
        options.length === 0 ? -1 : (prev - 1 + options.length) % options.length
      );
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      if (!isOpen) {
        event.preventDefault();
        const idx = options.findIndex((opt) => opt.value === value);
        setHighlightedIndex(idx >= 0 ? idx : 0);
        setIsOpen(true);
      } else if (highlightedIndex >= 0 && options[highlightedIndex]) {
        event.preventDefault();
        handleSelect(options[highlightedIndex].value);
      }
    }
  };

  return (
    <div ref={containerRef} className="relative min-w-0 flex-1">
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={`${id}-listbox`}
        onClick={toggleDropdown}
        onKeyDown={handleKeyDown}
        className="w-full flex items-center justify-between gap-2 bg-transparent text-left text-[13.5px] font-medium tracking-[-0.01em] pb-2.5 border-b border-black/[0.07] hover:border-black/20 focus:border-black/25 focus:outline-none transition-colors disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
      >
        <span
          className={`truncate ${
            selectedOption ? 'text-[#181816]' : 'text-[#A3A19D] font-normal'
          }`}
        >
          {selectedOption ? (
            <>
              {selectedOption.label}
              {selectedOption.meta ? (
                <span className="ml-1.5 text-[11.5px] font-normal text-[#8A8884]">
                  {selectedOption.meta}
                </span>
              ) : null}
            </>
          ) : (
            placeholder
          )}
        </span>
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className={`shrink-0 text-[#7A7873] transition-transform duration-200 ease-out ${
            isOpen ? 'rotate-180' : 'rotate-0'
          }`}
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>

      <div
        id={`${id}-listbox`}
        role="listbox"
        aria-label={label}
        data-open={isOpen ? 'true' : 'false'}
        className="sangam-dropdown-panel absolute left-0 right-0 top-[calc(100%+6px)] z-30 rounded-[18px] bg-[#FAF8F3] border border-black/[0.08] shadow-[0_14px_36px_rgba(20,20,19,0.12)] p-1.5 max-h-[220px] overflow-y-auto sangam-scrollable-list"
      >
        {options.length === 0 ? (
          <div className="px-3 py-2.5 text-[12.5px] text-[#8A8884]">
            {emptyMessage}
          </div>
        ) : (
          options.map((opt, idx) => {
            const isSelected = opt.value === value;
            const isHighlighted = idx === highlightedIndex;
            return (
              <button
                key={opt.value}
                role="option"
                type="button"
                aria-selected={isSelected}
                onMouseEnter={() => setHighlightedIndex(idx)}
                onClick={() => handleSelect(opt.value)}
                className={`w-full text-left px-3 py-2 rounded-[12px] text-[13px] transition-colors flex items-center justify-between gap-2 cursor-pointer ${
                  isSelected
                    ? 'bg-black/[0.065] text-[#141413] font-medium'
                    : isHighlighted
                    ? 'bg-black/[0.035] text-[#222220]'
                    : 'text-[#3D3C39] hover:bg-black/[0.035]'
                }`}
              >
                <span className="truncate min-w-0">
                  <span>{opt.label}</span>
                  {opt.meta ? (
                    <span className="ml-1.5 text-[11px] font-normal text-[#8A8884]">
                      {opt.meta}
                    </span>
                  ) : null}
                </span>
                {isSelected && (
                  <svg
                    width="13"
                    height="13"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="shrink-0 text-[#151514]"
                  >
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

function WindowControlButtons({
  isMaximized,
  onToggleMaximize,
  onClose,
  labelPrefix = 'assignment',
}) {
  return (
    <div
      role="group"
      aria-label="Window controls"
      className="flex items-center gap-1 -mr-1"
    >
      <button
        type="button"
        onClick={onToggleMaximize}
        aria-label={
          isMaximized
            ? `Restore ${labelPrefix} modal size`
            : `Maximize ${labelPrefix} modal`
        }
        title={isMaximized ? 'Restore down' : 'Maximize'}
        className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#5A5955] hover:text-[#141413] hover:bg-black/[0.05] transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-black/20 cursor-pointer"
      >
        {isMaximized ? (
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
            <path d="M5.5 3.5H12.5V10.5" />
            <rect x="3.5" y="5.5" width="7" height="7" rx="1" />
          </svg>
        ) : (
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
        )}
      </button>

      <button
        type="button"
        onClick={onClose}
        aria-label={`Close ${labelPrefix} modal`}
        title="Close"
        className="w-8 h-8 rounded-full inline-flex items-center justify-center text-[#5A5955] hover:text-[#141413] hover:bg-black/[0.05] transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-black/20 cursor-pointer"
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </div>
  );
}

export function AssignmentPage({ onBack, group, userProfile, allocations = [] }) {
  const effectiveAllocations = useMemo(
    () => (Array.isArray(allocations) && allocations.length > 0 ? allocations : group?.allocations || []),
    [allocations, group]
  );

  const defaultAlloc = effectiveAllocations[0] || null;
  const { br, yr, sec, scopeText } = useMemo(
    () => resolveAcademicScope(group, defaultAlloc),
    [group, defaultAlloc]
  );
  const cleanSectionFromScope = useMemo(() => {
    if (!sec || sec === 'All Sections') return '';
    return sec.includes('·') ? sec.split('·')[0].trim() : sec;
  }, [sec]);
  const isYearWideView = !cleanSectionFromScope;

  const currentUser = useMemo(
    () => getAuthenticatedFacultyProfile(userProfile),
    [userProfile]
  );
  const currentUserInitials = getInitials(currentUser.name);

  // Core data states
  const [backendAssignments, setBackendAssignments] = useState([]);
  const [isLoadingAssignments, setIsLoadingAssignments] = useState(true);
  const [assignmentsError, setAssignmentsError] = useState(null);
  const [assignedSubjectOptions, setAssignedSubjectOptions] = useState([]);
  const [isLoadingSubjects, setIsLoadingSubjects] = useState(false);

  // Filtering / search states
  const [activeStatusFilter, setActiveStatusFilter] = useState('All');
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef(null);
  const [composerAvatarError, setComposerAvatarError] = useState(false);

  // Detail modal states
  const [viewingAssignment, setViewingAssignment] = useState(null);
  const [isDetailClosing, setIsDetailClosing] = useState(false);
  const [isDetailMaximized, setIsDetailMaximized] = useState(false);
  const [detailLeftTab, setDetailLeftTab] = useState('details'); // 'details' | 'submissions'
  const [comparingPair, setComparingPair] = useState(null);

  // Submissions & roster states inside detail modal
  const [assignmentSubmissions, setAssignmentSubmissions] = useState([]);
  const [sectionStudents, setSectionStudents] = useState([]);
  const [isLoadingSubmissions, setIsLoadingSubmissions] = useState(false);
  const [submissionsError, setSubmissionsError] = useState(null);
  const [downloadingId, setDownloadingId] = useState(null);
  const [downloadingAssignment, setDownloadingAssignment] = useState(false);
  const [downloadError, setDownloadError] = useState(null);

  // Preview target inside detail modal ('assignment' or { kind: 'submission', sub })
  const [previewTarget, setPreviewTarget] = useState({ kind: 'assignment' });
  const [previewBlobUrl, setPreviewBlobUrl] = useState(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState(null);
  const [previewRetryCount, setPreviewRetryCount] = useState(0);
  const previewCacheRef = useRef(new Map());
  const localDraftUrlsRef = useRef(new Set());

  // Composer modal states
  const [isComposeOpen, setIsComposeOpen] = useState(false);
  const [isComposeClosing, setIsComposeClosing] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [uploadError, setUploadError] = useState(null);
  const [uploadErrorCode, setUploadErrorCode] = useState(null);
  const [uploadSuccessMessage, setUploadSuccessMessage] = useState(null);
  const [idempotencyKey, setIdempotencyKey] = useState(null);
  const [isMoreMenuOpen, setIsMoreMenuOpen] = useState(false);
  const [selectedSubject, setSelectedSubject] = useState('');
  const [selectedTargetSection, setSelectedTargetSection] = useState('');
  const [composeTitle, setComposeTitle] = useState('');
  const [composeDescription, setComposeDescription] = useState('');
  const [composeDueDate, setComposeDueDate] = useState('');
  const [composePdf, setComposePdf] = useState(null);
  const [composeCheckSimilarity, setComposeCheckSimilarity] = useState(false);

  const fileInputRef = useRef(null);
  const moreMenuRef = useRef(null);
  const detailDialogRef = useRef(null);
  const composeDialogRef = useRef(null);
  const detailCloseTimerRef = useRef(null);
  const composeCloseTimerRef = useRef(null);
  const detailPressedOutsideRef = useRef(false);
  const composePressedOutsideRef = useRef(false);
  const assignmentUploadTracker = useUploadTracker();

  // Revoke any cached blob URLs on unmount
  useEffect(() => {
    const cache = previewCacheRef.current;
    const drafts = localDraftUrlsRef.current;
    return () => {
      if (detailCloseTimerRef.current !== null) {
        window.clearTimeout(detailCloseTimerRef.current);
      }
      if (composeCloseTimerRef.current !== null) {
        window.clearTimeout(composeCloseTimerRef.current);
      }
      cache.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors
        }
      });
      cache.clear();
      drafts.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors
        }
      });
      drafts.clear();
    };
  }, []);

  // Load assignments from backend
  const fetchAssignments = useCallback(async () => {
    setIsLoadingAssignments(true);
    setAssignmentsError(null);
    try {
      const res = await getStudentAssignments();
      const list = Array.isArray(res?.assignments) ? res.assignments : [];
      setBackendAssignments((prev) => {
        const localDrafts = prev.filter((item) => item?.storageProvider === 'local_draft');
        return [...localDrafts, ...list];
      });
    } catch (err) {
      console.warn('[AssignmentPage] Failed to load assignments:', err.message);
      setAssignmentsError(err.message || 'Failed to load assignments.');
    } finally {
      setIsLoadingAssignments(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    getStudentAssignments()
      .then((res) => {
        if (cancelled) return;
        const list = Array.isArray(res?.assignments) ? res.assignments : [];
        setBackendAssignments((prev) => {
          const localDrafts = prev.filter((item) => item?.storageProvider === 'local_draft');
          return [...localDrafts, ...list];
        });
        setAssignmentsError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn('[AssignmentPage] Failed to load assignments:', err.message);
        setAssignmentsError(err.message || 'Failed to load assignments.');
      })
      .finally(() => {
        if (!cancelled) setIsLoadingAssignments(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Dynamically load ONLY the subjects assigned to the logged-in teacher in this scope
  useEffect(() => {
    if (!br || br === 'Unknown') {
      return;
    }
    let cancelled = false;
    Promise.resolve()
      .then(() => {
        if (!cancelled) setIsLoadingSubjects(true);
        return fetchMyAssignedSubjects();
      })
      .then((allMySubjects) => {
        if (cancelled) return;
        const scoped = (Array.isArray(allMySubjects) ? allMySubjects : []).filter((item) => {
          if (!item) return false;
          const statusOk = !item.status || String(item.status).toLowerCase() === 'active';
          const deptOk = isMatchingDepartment(item.department, br);
          const yearOk = !yr || yr === 'Unknown' || isMatchingYear(item.year, yr);
          const sectionOk = isYearWideView
            ? true
            : item.scope === 'all' ||
              !item.section ||
              isMatchingSection(item.section, cleanSectionFromScope);
          return statusOk && deptOk && yearOk && sectionOk;
        });

        const seen = new Set();
        const deduped = [];
        for (const item of scoped) {
          const name = String(item.subjectName || item.name || '').trim();
          if (!name) continue;
          const key = `${item.subjectId || name}`.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          deduped.push({
            value: name,
            label: name,
            meta: item.subjectCode || item.code || '',
            subjectId: item.subjectId || '',
            scope: item.scope || (item.section ? 'section' : 'all'),
            section: item.section || '',
          });
        }
        setAssignedSubjectOptions(deduped);
      })
      .catch((err) => {
        if (cancelled) return;
        console.warn('[AssignmentPage] Failed to load assigned subjects:', err.message);
        setAssignedSubjectOptions([]);
      })
      .finally(() => {
        if (!cancelled) setIsLoadingSubjects(false);
      });
    return () => {
      cancelled = true;
    };
  }, [br, yr, isYearWideView, cleanSectionFromScope]);

  // Available sections when opened from a year-wide node
  const availableSectionOptions = useMemo(() => {
    if (!isYearWideView) return [];
    const teacherUid = userProfile?.uid;
    const seen = new Set();
    const out = [];
    for (const alloc of effectiveAllocations) {
      if (!alloc || alloc.authorized === false) continue;
      if (teacherUid && alloc.teacherUid && alloc.teacherUid !== teacherUid) continue;
      if (!isMatchingDepartment(alloc.department, br)) continue;
      if (yr && yr !== 'Unknown' && !isMatchingYear(alloc.year, yr)) continue;
      const sectionName = String(alloc.section || '').trim();
      if (!sectionName) continue;
      const normKey = sectionName.toLowerCase();
      if (seen.has(normKey)) continue;
      seen.add(normKey);
      out.push({ value: sectionName, label: sectionName });
    }
    return out;
  }, [isYearWideView, effectiveAllocations, userProfile?.uid, br, yr]);

  const effectiveSelectedSubject =
    selectedSubject || (assignedSubjectOptions.length === 1 ? assignedSubjectOptions[0].value : '');
  const effectiveSelectedSubjectId =
    assignedSubjectOptions.find((opt) => opt.value === effectiveSelectedSubject)?.subjectId || '';
  const effectiveTargetSection = isYearWideView
    ? selectedTargetSection || availableSectionOptions[0]?.value || ''
    : cleanSectionFromScope;

  // Sync native <dialog> showModal() state for Detail modal
  useEffect(() => {
    const dialog = detailDialogRef.current;
    if (!dialog) return;
    if (viewingAssignment && !dialog.open) {
      try {
        dialog.showModal();
      } catch {
        // Ignore if already open
      }
    } else if (!viewingAssignment && dialog.open) {
      dialog.close();
    }
  }, [viewingAssignment]);

  // Sync native <dialog> showModal() state for Composer modal
  useEffect(() => {
    const dialog = composeDialogRef.current;
    if (!dialog) return;
    if (isComposeOpen && !dialog.open) {
      try {
        dialog.showModal();
      } catch {
        // Ignore if already open
      }
    } else if (!isComposeOpen && dialog.open) {
      dialog.close();
    }
  }, [isComposeOpen]);

  // Close 3-dot composer options menu on outside click
  useEffect(() => {
    if (!isMoreMenuOpen) return;
    const handleOutside = (event) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(event.target)) {
        setIsMoreMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [isMoreMenuOpen]);

  // Academic branch breadcrumb matching AnnouncementPage.jsx
  const breadcrumbSegments = useMemo(() => {
    let segments = [];
    if (group?.path && Array.isArray(group.path) && group.path.length > 0) {
      segments = [...group.path];
    } else {
      const inst = userProfile?.institution || 'UEMK';
      const parts = [inst, br !== 'Unknown' ? br : null, yr !== 'Unknown' ? yr : null, cleanSectionFromScope || null].filter(Boolean);
      segments = parts.length > 0 ? parts : [inst, 'Assignments'];
    }
    return segments.map((seg, idx) => {
      if (idx === segments.length - 1 && typeof seg === 'string') {
        return seg.replace(/^Section\s+/i, 'Sec ');
      }
      return seg;
    });
  }, [group, userProfile?.institution, br, yr, cleanSectionFromScope]);

  // Scoped + filtered assignments list
  const scopedAssignments = useMemo(() => {
    return backendAssignments.filter((a) => {
      if (!a) return false;
      const deptMatch = br === 'Unknown' || isMatchingDepartment(a.department, br);
      const yearMatch =
        !a.year || yr === 'Unknown' || isMatchingYear(a.year, yr);
      const secMatch = isYearWideView
        ? true
        : isMatchingSection(a.section, cleanSectionFromScope);
      return deptMatch && yearMatch && secMatch;
    });
  }, [backendAssignments, br, yr, isYearWideView, cleanSectionFromScope]);

  const filteredAssignments = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return scopedAssignments.filter((item) => {
      const status = deriveAssignmentStatus(item);
      const matchesStatus =
        activeStatusFilter === 'All' || status === activeStatusFilter;
      const matchesSearch =
        !q ||
        String(item.title || '').toLowerCase().includes(q) ||
        String(item.subject || '').toLowerCase().includes(q) ||
        String(item.description || '').toLowerCase().includes(q) ||
        String(item.fileName || '').toLowerCase().includes(q);
      return matchesStatus && matchesSearch;
    });
  }, [scopedAssignments, activeStatusFilter, searchQuery]);

  const userInstitution = userProfile?.institution;

  // Load submissions & roster for the active assignment
  const loadSubmissionsData = useCallback(
    async (targetAssignment) => {
      const asg = targetAssignment || viewingAssignment;
      if (!asg || !asg.id || asg.storageProvider === 'local_draft') {
        setAssignmentSubmissions([]);
        setSectionStudents([]);
        setSubmissionsError(null);
        setIsLoadingSubmissions(false);
        return;
      }
      setIsLoadingSubmissions(true);
      setSubmissionsError(null);
      try {
        const [subsRes, studentsRes] = await Promise.allSettled([
          getAssignmentSubmissions(asg.id),
          getSectionStudents({
            department: asg.department || br,
            year: asg.year || yr,
            section: asg.section || cleanSectionFromScope,
            institution: userInstitution,
          }),
        ]);

        if (
          subsRes.status === 'fulfilled' &&
          subsRes.value?.success &&
          Array.isArray(subsRes.value.submissions)
        ) {
          setAssignmentSubmissions(subsRes.value.submissions);
        } else if (subsRes.status === 'rejected') {
          console.warn('[AssignmentPage] Failed to load submissions:', subsRes.reason);
          setSubmissionsError(subsRes.reason?.message || 'Failed to load submissions.');
        } else {
          setAssignmentSubmissions([]);
        }

        if (
          studentsRes.status === 'fulfilled' &&
          studentsRes.value?.success &&
          Array.isArray(studentsRes.value.students)
        ) {
          setSectionStudents(studentsRes.value.students);
        } else {
          setSectionStudents([]);
        }
      } catch (err) {
        setSubmissionsError(err.message || 'Failed to load assignment details.');
      } finally {
        setIsLoadingSubmissions(false);
      }
    },
    [viewingAssignment, br, yr, cleanSectionFromScope, userInstitution]
  );

  // Authenticated PDF preview blob loader (declarative effect with per-session cache)
  useEffect(() => {
    const asg = viewingAssignment;
    const target = previewTarget;
    if (!asg) {
      return;
    }

    const hasFile =
      target.kind === 'submission'
        ? Boolean(target.sub?.id)
        : asg.hasFile ||
          Boolean(asg.driveFileId) ||
          Boolean(asg.localFileUrl) ||
          Boolean(asg.fileName);

    let cancelled = false;
    const abortController = new AbortController();

    Promise.resolve().then(async () => {
      if (cancelled) return;
      if (!hasFile) {
        setPreviewBlobUrl(null);
        setPreviewError(null);
        setIsLoadingPreview(false);
        return;
      }

      // Direct local draft file preview (no backend call)
      if (target.kind === 'assignment' && asg.storageProvider === 'local_draft') {
        if (asg.localFileUrl && isSafeAttachmentUrl(asg.localFileUrl)) {
          setPreviewBlobUrl(asg.localFileUrl);
          setIsLoadingPreview(false);
          setPreviewError(null);
          preloadPdf(asg.localFileUrl);
        } else {
          setPreviewBlobUrl(null);
          setIsLoadingPreview(false);
          setPreviewError('No file attached to this local draft.');
        }
        return;
      }

      const cacheKey =
        target.kind === 'submission' && target.sub?.id
          ? `sub:${target.sub.id}`
          : `asg:${asg.id}`;

      if (previewCacheRef.current.has(cacheKey)) {
        setPreviewBlobUrl(previewCacheRef.current.get(cacheKey));
        setIsLoadingPreview(false);
        setPreviewError(null);
        return;
      }

      setIsLoadingPreview(true);
      setPreviewError(null);
      setPreviewBlobUrl(null);

      try {
        const blob =
          target.kind === 'submission' && target.sub?.id
            ? await fetchSubmissionPdfBlob(target.sub.id, null, { signal: abortController.signal })
            : await fetchAssignmentPdfBlob(asg.id, { signal: abortController.signal });

        if (cancelled) return;

        const pdfBlob =
          blob.type && blob.type !== 'application/octet-stream'
            ? blob
            : new Blob([blob], { type: 'application/pdf' });
        const blobUrl = URL.createObjectURL(pdfBlob);
        previewCacheRef.current.set(cacheKey, blobUrl);
        setPreviewBlobUrl(blobUrl);
        setIsLoadingPreview(false);
      } catch (err) {
        if (cancelled || err?.code === 'DOWNLOAD_CANCELLED' || err?.name === 'AbortError') return;
        setIsLoadingPreview(false);
        setPreviewError(err?.message || 'Unable to load PDF preview.');
      }
    });

    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [viewingAssignment, previewTarget, previewRetryCount]);

  const handleOpenDetailModal = useCallback(
    (item) => {
      if (detailCloseTimerRef.current !== null) {
        window.clearTimeout(detailCloseTimerRef.current);
        detailCloseTimerRef.current = null;
      }
      setIsDetailClosing(false);
      setIsDetailMaximized(false);
      setDetailLeftTab('details');
      setComparingPair(null);
      setDownloadError(null);
      setPreviewTarget({ kind: 'assignment' });
      setViewingAssignment(item);
      loadSubmissionsData(item);
    },
    [loadSubmissionsData]
  );

  const handleCloseDetailModal = useCallback(() => {
    if (isDetailClosing) return;
    setIsDetailClosing(true);
    if (detailCloseTimerRef.current !== null) {
      window.clearTimeout(detailCloseTimerRef.current);
    }
    detailCloseTimerRef.current = window.setTimeout(() => {
      setViewingAssignment(null);
      setComparingPair(null);
      setIsDetailMaximized(false);
      setIsDetailClosing(false);
      setAssignmentSubmissions([]);
      setSectionStudents([]);
      setSubmissionsError(null);
      setDownloadError(null);
      setPreviewTarget({ kind: 'assignment' });
      setPreviewBlobUrl(null);
      setPreviewError(null);
      setIsLoadingPreview(false);
      detailCloseTimerRef.current = null;
    }, 150);
  }, [isDetailClosing]);

  const handleDownloadTeacherAssignment = useCallback(async (asg) => {
    const target = asg || viewingAssignment;
    if (!target || !target.id) return;
    if (target.storageProvider === 'local_draft') {
      if (target.localFileUrl) {
        const a = document.createElement('a');
        a.href = target.localFileUrl;
        a.download = target.fileName || `${target.title || 'assignment'}.pdf`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
      return;
    }
    setDownloadingAssignment(true);
    setDownloadError(null);
    try {
      const fileName =
        target.fileName || target.driveFileName || `${target.title || 'assignment'}.pdf`;
      await downloadAssignmentPdf(target.id, fileName);
    } catch (err) {
      console.error('[AssignmentPage] Download assignment error:', err);
      setDownloadError(err.message || 'Failed to download assignment PDF.');
    } finally {
      setDownloadingAssignment(false);
    }
  }, [viewingAssignment]);

  const handleDownloadSubmission = useCallback(async (sub) => {
    if (!sub || !sub.id) return;
    setDownloadingId(sub.id);
    setDownloadError(null);
    try {
      const fileName =
        sub.originalFileName ||
        sub.driveFileName ||
        `${sub.studentName || 'Student'}_submission.pdf`;
      await downloadSubmissionPdf(sub.id, fileName);
    } catch (err) {
      console.error('[AssignmentPage] Download submission error:', err);
      setDownloadError(err.message || 'Failed to download student submission PDF.');
    } finally {
      setDownloadingId(null);
    }
  }, []);

  // Composer lifecycle
  const handleOpenComposer = useCallback(() => {
    if (composeCloseTimerRef.current !== null) {
      window.clearTimeout(composeCloseTimerRef.current);
      composeCloseTimerRef.current = null;
    }
    setIsComposeClosing(false);
    setUploadError(null);
    setUploadErrorCode(null);
    setUploadSuccessMessage(null);
    setIsMoreMenuOpen(false);
    setIdempotencyKey(`asg_idem_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`);
    setIsComposeOpen(true);
  }, []);

  const handleCloseComposer = useCallback(() => {
    if (isSubmitting || isComposeClosing) return;
    setIsMoreMenuOpen(false);
    setIsComposeClosing(true);
    if (composeCloseTimerRef.current !== null) {
      window.clearTimeout(composeCloseTimerRef.current);
    }
    composeCloseTimerRef.current = window.setTimeout(() => {
      setIsComposeOpen(false);
      setIsComposeClosing(false);
      setUploadError(null);
      setUploadErrorCode(null);
      setUploadSuccessMessage(null);
      composeCloseTimerRef.current = null;
    }, 150);
  }, [isSubmitting, isComposeClosing]);

  const handleFileChange = (event) => {
    const selectedFiles = Array.from(event.target.files || []);
    event.target.value = '';
    if (selectedFiles.length === 0) return;

    const selected = selectedFiles[0];
    const isPdf =
      (selected.type && selected.type === 'application/pdf') ||
      (selected.name && selected.name.toLowerCase().endsWith('.pdf'));
    if (!isPdf) {
      setUploadError(
        'Assignment publishing currently stores a single PDF document (.pdf, up to 50 MB) in Google Drive. Please select a PDF file.'
      );
      setUploadErrorCode('INVALID_MIME_TYPE');
      return;
    }
    if (selected.size === 0) {
      setUploadError('The selected PDF file is empty (0 bytes).');
      setUploadErrorCode('EMPTY_FILE');
      return;
    }
    if (selected.size > MAX_UPLOAD_SIZE_BYTES) {
      setUploadError('The selected PDF file exceeds the 50 MB limit.');
      setUploadErrorCode('LIMIT_FILE_SIZE');
      return;
    }

    setUploadError(
      selectedFiles.length > 1
        ? 'Only one PDF attachment is supported per assignment; the first PDF was selected.'
        : null
    );
    setUploadErrorCode(null);
    setComposePdf(selected);

    try {
      const tempUrl = URL.createObjectURL(selected);
      preloadPdf(tempUrl);
      setTimeout(() => {
        try {
          URL.revokeObjectURL(tempUrl);
        } catch {
          // Ignore revoke errors
        }
      }, 15000);
    } catch {
      // Ignore preload errors
    }
  };

  const resetComposerFields = () => {
    setComposeTitle('');
    setComposeDescription('');
    setComposeDueDate('');
    setComposePdf(null);
    setComposeCheckSimilarity(false);
    setSelectedSubject(assignedSubjectOptions.length === 1 ? assignedSubjectOptions[0].value : '');
    setIdempotencyKey(null);
    setUploadError(null);
    setUploadErrorCode(null);
    setUploadSuccessMessage(null);
    assignmentUploadTracker.reset();
  };

  const handleCreateAssignment = async (event) => {
    event.preventDefault();
    if (isSubmitting || assignmentUploadTracker.isActive) return;

    const targetSection = effectiveTargetSection;

    if (!composeTitle || !composeTitle.trim()) {
      setUploadError('Assignment title is required.');
      setUploadErrorCode('VALIDATION_FAILED');
      return;
    }
    if (effectiveSelectedSubject && !effectiveSelectedSubjectId) {
      setUploadError('Selected subject is missing a canonical subject ID. Please reselect an assigned subject.');
      setUploadErrorCode('MISSING_SUBJECT');
      return;
    }
    if (!targetSection) {
      setUploadError('Please choose a target section for this assignment.');
      setUploadErrorCode('VALIDATION_FAILED');
      return;
    }
    if (!composeDueDate) {
      setUploadError('Due date is required.');
      setUploadErrorCode('VALIDATION_FAILED');
      return;
    }
    if (!composePdf) {
      setUploadError('Please attach a PDF document to upload.');
      setUploadErrorCode('MISSING_FILE');
      return;
    }

    const currentKey =
      idempotencyKey || `asg_idem_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    if (!idempotencyKey) {
      setIdempotencyKey(currentKey);
    }

    setIsSubmitting(true);
    setUploadError(null);
    setUploadErrorCode(null);

    const outcome = await assignmentUploadTracker.run({
      file: composePdf,
      resume: true,
      executor: ({ signal, onProgress, onStatusChange, existingSessionId, onSessionCreated }) =>
        uploadAssignmentPdf({
          file: composePdf,
          title: composeTitle.trim(),
          department: br,
          year: yr,
          section: targetSection,
          dueDate: composeDueDate,
          description: composeDescription.trim(),
          subject: effectiveSelectedSubject,
          subjectId: effectiveSelectedSubjectId,
          checkSimilarity: composeCheckSimilarity,
          idempotencyKey: currentKey,
          signal,
          onProgress,
          onStatusChange,
          existingSessionId,
          onSessionCreated,
        }),
    });

    if (outcome?.ignored) return;

    if (outcome?.ok && outcome.result?.success && outcome.result?.assignment) {
      await fetchAssignments();
      const finishedBeforeCancel = Boolean(outcome.completedBeforeCancel || outcome.result?.completedBeforeCancel);
      setUploadSuccessMessage(
        finishedBeforeCancel
          ? 'Upload already completed — assignment saved to Google Drive.'
          : 'Assignment published and saved to Google Drive.'
      );
      window.setTimeout(() => {
        setIsSubmitting(false);
        resetComposerFields();
        setIsComposeOpen(false);
        setIsComposeClosing(false);
      }, finishedBeforeCancel ? 1400 : 650);
    } else if (outcome?.ok) {
      setIsSubmitting(false);
      const info = classifyUploadError(new Error('Unexpected response format from storage service.'));
      setUploadErrorCode('UNEXPECTED_RESPONSE');
      setUploadError(info.message);
    } else {
      setIsSubmitting(false);
      const err = outcome?.error;
      const info = outcome?.info || classifyUploadError(err);
      setUploadErrorCode(err?.code || info.category.toUpperCase());
      if (info.isCancelled) {
        // Clear cancelled attachment & idempotency key so Publish cannot accidentally
        // re-submit the cancelled file; keep title/description/subject/dueDate intact!
        setComposePdf(null);
        setIdempotencyKey(null);
        setUploadError(null);
      } else {
        setUploadError(info.message);
      }
    }
  };

  const handleSaveFallback = () => {
    const targetSection = effectiveTargetSection;
    if (!composeTitle.trim()) return;

    let localFileUrl = null;
    if (composePdf) {
      try {
        localFileUrl = URL.createObjectURL(composePdf);
        localDraftUrlsRef.current.add(localFileUrl);
      } catch {
        localFileUrl = null;
      }
    }

    const fallbackAsg = {
      id: `local-${Date.now()}`,
      title: composeTitle.trim(),
      description: composeDescription.trim(),
      subject: selectedSubject,
      dueDate: composeDueDate,
      department: br,
      year: yr,
      section: targetSection || sec,
      teacherName: currentUser.name,
      teacherEmail: currentUser.email,
      status: 'Active',
      total: 20,
      checkSimilarity: composeCheckSimilarity,
      storageProvider: 'local_draft',
      hasFile: Boolean(composePdf),
      fileName: composePdf?.name || null,
      fileSizeBytes: composePdf?.size || null,
      mimeType: composePdf?.type || 'application/pdf',
      localFileUrl,
      createdAt: new Date().toISOString(),
    };

    setBackendAssignments((prev) => [fallbackAsg, ...prev]);
    resetComposerFields();
    setIsComposeOpen(false);
    setIsComposeClosing(false);
  };

  // Locked 6-column CSS grid matching AnnouncementPage.jsx rhythm exactly
  const gridColumns =
    'minmax(0, 1.25fr) minmax(0, 0.7fr) minmax(0, 1.45fr) minmax(0, 2.25fr) minmax(0, 0.85fr) 76px';

  // Active preview metadata for the detail modal right column
  const activePreviewIsSubmission =
    previewTarget.kind === 'submission' && Boolean(previewTarget.sub);
  const activePreviewFileName = activePreviewIsSubmission
    ? previewTarget.sub.originalFileName ||
      previewTarget.sub.driveFileName ||
      'submission.pdf'
    : viewingAssignment?.fileName || viewingAssignment?.driveFileName || '';
  const activePreviewFileSize = activePreviewIsSubmission
    ? previewTarget.sub.fileSizeBytes
    : viewingAssignment?.fileSizeBytes || viewingAssignment?.fileSize;
  const activePreviewMime = activePreviewIsSubmission
    ? previewTarget.sub.mimeType || 'application/pdf'
    : viewingAssignment?.mimeType || 'application/pdf';
  const showSplitPreview = Boolean(
    viewingAssignment &&
      (activePreviewIsSubmission ||
        viewingAssignment.hasFile ||
        viewingAssignment.driveFileId ||
        viewingAssignment.localFileUrl ||
        viewingAssignment.fileName)
  );
  const activePreviewKind = previewBlobUrl
    ? getAttachmentPreviewKind({
        url: previewBlobUrl,
        name: activePreviewFileName,
        type: activePreviewMime,
      })
    : 'pdf';

  const submittedStudentUids = useMemo(
    () => new Set(assignmentSubmissions.map((s) => s.studentUid)),
    [assignmentSubmissions]
  );
  const pendingStudents = useMemo(
    () =>
      sectionStudents.filter((st) => {
        const uid = st.uid || st.id;
        return !submittedStudentUids.has(uid) && !submittedStudentUids.has(st.id);
      }),
    [sectionStudents, submittedStudentUids]
  );

  if (br === 'Unknown' && effectiveAllocations.length === 0) {
    return (
      <div
        style={{ backgroundColor: '#F8F3E6' }}
        className="h-full h-[100dvh] w-full bg-[#F8F3E6] text-[#222220] flex flex-col items-center justify-center p-8 text-center"
      >
        <div className="max-w-sm space-y-2">
          <h2 className="text-[17px] font-semibold text-[#181816]">No Class Allocated</h2>
          <p className="text-[13.5px] text-[#7A7873]">
            No class is allocated for assignments yet.
          </p>
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="mt-3 h-[34px] px-5 rounded-full bg-[#151514] text-[#F5F4F0] text-[13px] font-medium cursor-pointer"
            >
              Go Back
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      style={{ backgroundColor: '#F8F3E6' }}
      className="h-full h-[100dvh] w-full bg-[#F8F3E6] text-[#222220] antialiased selection:bg-[#C7D1F6]/60 flex flex-col overflow-hidden"
    >
      <div className="w-full max-w-none mx-auto px-3 sm:px-5 pt-4 pb-0 flex flex-col flex-1 min-h-0">
        {/* Top Row: Back Arrowhead + Filter Pills + Plus Button + Breadcrumb + Expandable Search */}
        <div className="flex items-center justify-between gap-4 mb-[16px] shrink-0">
          <div className="flex items-center gap-3 overflow-x-auto sangam-scrollable-list">
            <button
              type="button"
              onClick={() => {
                if (onBack) {
                  onBack();
                } else if (activeStatusFilter !== 'All' || searchQuery) {
                  setActiveStatusFilter('All');
                  setSearchQuery('');
                } else {
                  window.history.back();
                }
              }}
              aria-label="Go back"
              title="Back"
              className="inline-flex items-center justify-center w-6 h-6 -ml-1 text-[#222220]/55 hover:text-[#222220] transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#222220]/30 rounded shrink-0 cursor-pointer"
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>

            <nav
              role="tablist"
              aria-label="Assignment status filters"
              className="flex items-center gap-[10px]"
            >
              {FILTER_STATUSES.map((status) => {
                const isSelected = activeStatusFilter === status;
                return (
                  <button
                    key={status}
                    role="tab"
                    aria-selected={isSelected}
                    type="button"
                    onClick={() => setActiveStatusFilter(status)}
                    style={{
                      backgroundColor: isSelected
                        ? '#151514'
                        : 'rgba(20, 20, 19, 0.055)',
                      color: isSelected ? '#F5F4F0' : '#4A4946',
                    }}
                    className="h-[34px] px-[19px] rounded-full text-[13px] leading-none font-medium tracking-[-0.01em] whitespace-nowrap transition-all duration-150 hover:opacity-95 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#151514]/40 cursor-pointer"
                  >
                    {status}
                  </button>
                );
              })}

              {/* Circular Black + Button (exact AnnouncementPage match) */}
              <button
                type="button"
                onClick={handleOpenComposer}
                aria-label="Create new assignment"
                title="Create assignment"
                style={{
                  backgroundColor: '#151514',
                  color: '#FFFFFF',
                }}
                className="w-[34px] h-[34px] rounded-full inline-flex items-center justify-center shrink-0 transition-all duration-150 hover:opacity-90 active:scale-[0.97] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#151514]/40 cursor-pointer"
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </button>

              {/* Academic Branch Breadcrumb */}
              <div
                aria-label="Current academic branch"
                className="flex items-center text-[13px] sm:text-[13.5px] tracking-[-0.01em] select-none whitespace-nowrap pl-2 sm:pl-3 font-sans"
              >
                {breadcrumbSegments.map((segment, idx) => {
                  const isLast = idx === breadcrumbSegments.length - 1;
                  return (
                    <React.Fragment key={idx}>
                      {idx > 0 && (
                        <span className="text-[#858174]/40 mx-2 font-light select-none">
                          /
                        </span>
                      )}
                      <span
                        className={
                          isLast
                            ? 'font-semibold text-[#171717]'
                            : 'font-normal text-[#7A7873]'
                        }
                      >
                        {segment}
                      </span>
                    </React.Fragment>
                  );
                })}
              </div>
            </nav>
          </div>

          {/* Expandable Bottom-Line Search Bar */}
          <div className="flex items-center justify-end shrink-0">
            <div
              onClick={() => searchInputRef.current?.focus()}
              style={{
                transition:
                  'width 0.26s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.2s ease',
              }}
              className="flex items-center border-b border-black/30 focus-within:border-black py-0.5 w-8 sm:w-24 focus-within:w-48 sm:focus-within:w-56 cursor-text"
            >
              <svg
                className="w-3.5 h-3.5 text-neutral-700 shrink-0 mr-1.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <circle cx="11" cy="11" r="7" />
                <line x1="20" y1="20" x2="16.35" y2="16.35" strokeLinecap="round" />
              </svg>
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                aria-label="Search assignments"
                className="w-full bg-transparent text-xs text-[#111111] placeholder-transparent focus:outline-none font-sans"
              />
              {searchQuery.length > 0 && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setSearchQuery('');
                    searchInputRef.current?.focus();
                  }}
                  aria-label="Clear search"
                  className="text-neutral-400 hover:text-black text-xs leading-none ml-1 focus:outline-none cursor-pointer"
                >
                  &times;
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Main Rounded Rectangular Table Container */}
        <section
          aria-label="Assignments table"
          style={{
            backgroundColor: 'rgba(20, 20, 19, 0.045)',
          }}
          className="w-full rounded-t-[26px] rounded-b-none px-5 sm:px-7 pt-5 pb-0 flex flex-col flex-1 min-h-0 overflow-hidden sangam-scrollable-list"
        >
          <div className="w-full min-w-0 max-w-full flex flex-col flex-1 min-h-0">
            {/* Quiet Muted Table Header */}
            <div
              style={{ gridTemplateColumns: gridColumns }}
              className="grid items-center gap-x-6 pb-[18px] text-[12.5px] font-normal text-[#7A7873] tracking-[-0.005em] select-none shrink-0"
            >
              <div>Subject</div>
              <div>Due</div>
              <div>Title</div>
              <div>Description</div>
              <div className="text-center">Status</div>
              <div aria-hidden="true" />
            </div>

            {/* Scrollable Continuous Rows */}
            <div
              role="rowgroup"
              className="flex flex-col flex-1 min-h-0 overflow-y-auto overflow-x-hidden sangam-scrollable-list sangam-scrollable-list pb-6 -mx-4 px-4 pt-1"
            >
              {isLoadingAssignments ? (
                <div className="py-16 flex flex-col items-center justify-center gap-3 text-[13px] text-[#7A7873]">
                  <div className="w-5 h-5 rounded-full border-2 border-black/15 border-t-black/60 animate-spin" />
                  <span>Loading assignments...</span>
                </div>
              ) : assignmentsError ? (
                <div className="py-14 flex flex-col items-center justify-center gap-3 text-center">
                  <p className="text-[13.5px] text-[#5e193c] max-w-md">
                    {assignmentsError}
                  </p>
                  <button
                    type="button"
                    onClick={fetchAssignments}
                    className="h-[34px] px-5 rounded-full bg-black/[0.06] hover:bg-black/[0.1] text-[12.5px] font-medium text-[#222220] transition-colors cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              ) : (
                <>
                  {filteredAssignments.map((item) => {
                    const status = deriveAssignmentStatus(item);
                    const badge = getBadgePalette(status);
                    const subjectLabel = item.subject || item.department || 'Assignment';
                    const initials = getInitials(subjectLabel);
                    const descriptionPreview =
                      item.description ||
                      item.fileName ||
                      `${item.year || yr} • ${item.section || scopeText}`;

                    return (
                      <div
                        key={item.id}
                        role="row"
                        tabIndex={0}
                        onClick={() => handleOpenDetailModal(item)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleOpenDetailModal(item);
                          }
                        }}
                        style={{ gridTemplateColumns: gridColumns }}
                        className={`group grid items-center gap-x-6 min-h-[68px] px-3 -mx-3 rounded-[14px] cursor-pointer transition-colors duration-150 ease-out hover:bg-black/[0.025] active:bg-black/[0.035] focus:outline-none focus-visible:bg-black/[0.035] ${
                          viewingAssignment?.id === item.id ? 'bg-black/[0.035]' : ''
                        }`}
                      >
                        {/* Column 1: Circular Subject Monogram + Subject Name */}
                        <div className="flex items-center gap-3 min-w-0">
                          <span
                            aria-hidden="true"
                            className="w-[26px] h-[26px] rounded-full bg-black/[0.08] text-[#2B2B29] text-[10px] font-medium flex items-center justify-center shrink-0"
                          >
                            {initials}
                          </span>
                          <span className="text-[13.5px] font-normal text-[#333330] truncate tracking-[-0.01em]">
                            {subjectLabel}
                          </span>
                        </div>

                        {/* Column 2: Due Date */}
                        <div className="text-[13.5px] font-normal text-[#3D3C39] whitespace-nowrap tracking-[-0.01em] tabular-nums">
                          {formatDueDateDisplay(item.dueDate)}
                        </div>

                        {/* Column 3: Assignment Title */}
                        <div className="text-[13.5px] font-semibold text-[#1E1E1C] truncate tracking-[-0.015em]">
                          {item.title}
                        </div>

                        {/* Column 4: Description Preview */}
                        <div className="text-[13.5px] font-normal text-[#383734] truncate pr-2 tracking-[-0.01em]">
                          {descriptionPreview}
                        </div>

                        {/* Column 5: Compact Pastel Status Badge */}
                        <div className="flex items-center justify-center">
                          <span
                            style={{
                              backgroundColor: badge.bg,
                              color: badge.text,
                            }}
                            className="inline-flex items-center justify-center h-[27px] px-[14px] rounded-full text-[12px] font-medium leading-none tracking-[-0.01em] whitespace-nowrap"
                          >
                            {status}
                          </span>
                        </div>

                        {/* Column 6: Far-Right Minimal Outline Action Icons */}
                        <div
                          className="flex items-center justify-end gap-[22px]"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => handleDownloadTeacherAssignment(item)}
                            disabled={!(item.hasFile || item.driveFileId || item.localFileUrl)}
                            aria-label={`Download ${item.title}`}
                            title={
                              item.hasFile || item.driveFileId || item.localFileUrl
                                ? isDriveBacked(item)
                                  ? 'Download PDF (Google Drive)'
                                  : 'Download PDF'
                                : 'No attachment'
                            }
                            className="text-[#3A3936]/75 hover:text-[#141413] disabled:opacity-25 disabled:cursor-not-allowed transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#141413]/30 rounded cursor-pointer"
                          >
                            <svg
                              width="16"
                              height="16"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.7"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                              <polyline points="7 10 12 15 17 10" />
                              <line x1="12" y1="15" x2="12" y2="3" />
                            </svg>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleOpenDetailModal(item)}
                            aria-label="Open assignment details"
                            title="Open assignment"
                            className="text-[#3A3936]/75 hover:text-[#141413] transition-colors duration-150 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#141413]/30 rounded cursor-pointer"
                          >
                            <svg
                              width="16"
                              height="16"
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.7"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            >
                              <line x1="22" y1="2" x2="11" y2="13" />
                              <polygon points="22 2 15 22 11 13 2 9 22 2" />
                            </svg>
                          </button>
                        </div>
                      </div>
                    );
                  })}

                  {filteredAssignments.length === 0 && (
                    <div className="py-14 text-center text-[13.5px] text-[#7A7873]">
                      No assignments found in this view.
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </section>
      </div>

      {/* Native <dialog> Detail / Split-Screen Preview Modal */}
      <dialog
        ref={detailDialogRef}
        aria-labelledby="modal-assignment-title"
        closedby="any"
        data-closing={isDetailClosing ? '' : undefined}
        className="sangam-assignment-dialog"
        onCancel={(event) => {
          event.preventDefault();
          handleCloseDetailModal();
        }}
        onPointerDown={(event) => {
          detailPressedOutsideRef.current = isOutsideDialogBounds(
            event,
            detailDialogRef.current
          );
        }}
        onPointerUp={(event) => {
          if (
            detailPressedOutsideRef.current &&
            isOutsideDialogBounds(event, detailDialogRef.current)
          ) {
            handleCloseDetailModal();
          }
          detailPressedOutsideRef.current = false;
        }}
      >
        {viewingAssignment && (() => {
          const status = deriveAssignmentStatus(viewingAssignment);
          const badge = getBadgePalette(status);
          const teacherName = viewingAssignment.teacherName || currentUser.name;
          const teacherInitials = getInitials(teacherName);
          const scopeLabel = [
            viewingAssignment.department || br,
            viewingAssignment.year || yr,
            viewingAssignment.section || cleanSectionFromScope || scopeText,
          ]
            .filter(Boolean)
            .join(' • ');

          const leftHeader = (
            <div className="flex items-center justify-between gap-3 mb-5 shrink-0">
              <div className="flex items-center gap-3.5 min-w-0">
                <span
                  aria-hidden="true"
                  className="w-10 h-10 rounded-full bg-black/[0.08] text-[#1E1E1C] text-[13px] font-semibold flex items-center justify-center shrink-0"
                >
                  {teacherInitials}
                </span>
                <div className="min-w-0">
                  <div className="text-[14.5px] font-medium text-[#1E1E1C] truncate">
                    {teacherName}
                  </div>
                  <div className="text-[12px] text-[#7A7873] truncate">
                    {viewingAssignment.subject ? `${viewingAssignment.subject} • ` : ''}
                    {scopeLabel}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <span
                  style={{ backgroundColor: badge.bg, color: badge.text }}
                  className="inline-flex items-center justify-center h-[26px] px-3.5 rounded-full text-[12px] font-medium shrink-0"
                >
                  {status}
                </span>
                <div className={showSplitPreview ? 'flex md:hidden' : 'flex'}>
                  <WindowControlButtons
                    isMaximized={isDetailMaximized}
                    onToggleMaximize={() => setIsDetailMaximized((prev) => !prev)}
                    onClose={handleCloseDetailModal}
                  />
                </div>
              </div>
            </div>
          );

          const leftTabs = (
            <div className="flex items-center justify-between gap-3 mb-4 shrink-0">
              <div
                role="tablist"
                aria-label="Assignment view sections"
                className="flex items-center gap-2"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailLeftTab === 'details'}
                  onClick={() => {
                    setDetailLeftTab('details');
                    setComparingPair(null);
                  }}
                  className={`h-[30px] px-3.5 rounded-full text-[12px] font-medium transition-colors cursor-pointer ${
                    detailLeftTab === 'details'
                      ? 'bg-[#151514] text-[#F5F4F0]'
                      : 'bg-black/[0.05] text-[#4A4946] hover:bg-black/[0.08]'
                  }`}
                >
                  Details
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailLeftTab === 'submissions'}
                  onClick={() => setDetailLeftTab('submissions')}
                  className={`h-[30px] px-3.5 rounded-full text-[12px] font-medium transition-colors cursor-pointer ${
                    detailLeftTab === 'submissions'
                      ? 'bg-[#151514] text-[#F5F4F0]'
                      : 'bg-black/[0.05] text-[#4A4946] hover:bg-black/[0.08]'
                  }`}
                >
                  Submissions ({assignmentSubmissions.length})
                </button>
              </div>

              {detailLeftTab === 'submissions' &&
                viewingAssignment.storageProvider !== 'local_draft' && (
                  <button
                    type="button"
                    onClick={() => loadSubmissionsData(viewingAssignment)}
                    disabled={isLoadingSubmissions}
                    className="h-[28px] px-3 rounded-full text-[11.5px] font-medium text-[#5A5955] hover:text-[#141413] hover:bg-black/[0.05] transition-colors inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                    title="Refresh submissions"
                  >
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className={isLoadingSubmissions ? 'animate-spin' : ''}
                    >
                      <path d="M23 4v6h-6" />
                      <path d="M1 20v-6h6" />
                      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                    </svg>
                    <span>Refresh</span>
                  </button>
                )}
            </div>
          );

          const leftBody = (
            <div className="overflow-y-auto flex-1 min-h-0 pr-1 mb-5 space-y-4 sangam-scrollable-list">
              {downloadError && (
                <div className="p-3 rounded-2xl bg-red-500/[0.08] border border-red-500/20 text-[12px] text-[#7a1e1e] flex items-center justify-between gap-2">
                  <span className="break-words min-w-0">{downloadError}</span>
                  <button
                    type="button"
                    onClick={() => setDownloadError(null)}
                    className="font-medium underline shrink-0 cursor-pointer"
                  >
                    Dismiss
                  </button>
                </div>
              )}

              {detailLeftTab === 'details' ? (
                <>
                  {viewingAssignment.subject && (
                    <div className="text-[12px] font-medium text-[#7A7873] tracking-[0.01em]">
                      {viewingAssignment.subject}
                    </div>
                  )}

                  <h1
                    id="modal-assignment-title"
                    className="text-[18px] sm:text-[19px] font-semibold text-[#181816] tracking-[-0.015em] leading-snug break-words"
                  >
                    {viewingAssignment.title}
                  </h1>

                  <p className="text-[14.5px] sm:text-[15px] leading-relaxed text-[#3D3C39] whitespace-pre-line break-words">
                    {viewingAssignment.description ||
                      'No additional instructions were provided for this assignment.'}
                  </p>

                  <div className="pt-3 border-t border-black/[0.06] flex flex-wrap gap-2 text-[12px] text-[#5A5955]">
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-black/[0.045]">
                      Due: <strong className="font-medium text-[#222220]">{formatDueDateDisplay(viewingAssignment.dueDate)}</strong>
                    </span>
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-black/[0.045]">
                      Marks: <strong className="font-medium text-[#222220]">
                        {(() => {
                          const rawMarks = viewingAssignment.maxMarks ?? viewingAssignment.totalMarks ?? viewingAssignment.total;
                          if (rawMarks === null || rawMarks === undefined || rawMarks === '') return 'Not set';
                          const n = Number(rawMarks);
                          return Number.isFinite(n) && n >= 0 ? n : 'Not set';
                        })()}
                      </strong>
                    </span>
                    {isDriveBacked(viewingAssignment) ? (
                      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#C7D1F6]/50 text-[#24293D]">
                        Saved in Google Drive
                      </span>
                    ) : viewingAssignment.storageProvider === 'local_draft' ? (
                      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#C7D1F6]/45 text-[#24293D]">
                        Local Draft (Not Cloud-Backed)
                      </span>
                    ) : null}
                  </div>

                  {/* Independent Attachment Switcher (Original PDF vs Student Submission) */}
                  {activePreviewIsSubmission && (
                    <div className="pt-2">
                      <button
                        type="button"
                        onClick={() => setPreviewTarget({ kind: 'assignment' })}
                        className="inline-flex items-center gap-1.5 h-[30px] px-3.5 rounded-full text-[12px] font-medium bg-black/[0.06] hover:bg-black/[0.1] text-[#222220] transition-colors cursor-pointer"
                      >
                        Switch back to Assignment PDF
                      </button>
                    </div>
                  )}
                </>
              ) : comparingPair ? (
                <div className="space-y-4">
                  <h1 id="modal-assignment-title" className="sr-only">
                    {viewingAssignment.title}
                  </h1>
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setComparingPair(null)}
                      className="h-[30px] px-3 rounded-full text-[12px] font-medium bg-black/[0.05] hover:bg-black/[0.09] text-[#222220] transition-colors cursor-pointer"
                    >
                      Back to Submissions
                    </button>
                    <span className="text-[12px] text-[#7A7873] truncate">
                      {comparingPair.stA.name} &amp; {comparingPair.stB.name}
                    </span>
                  </div>

                  {comparingPair.report ? (
                    <div className="rounded-2xl bg-black/[0.035] border border-black/[0.06] p-4 space-y-2.5 text-[12.5px]">
                      <div className="flex items-baseline justify-between">
                        <span className="font-semibold text-[#181816]">
                          AI-Assisted Similarity
                        </span>
                        <span
                          className={`text-[18px] font-semibold ${
                            comparingPair.report.overallSimilarity > 50
                              ? 'text-[#7a1e43]'
                              : 'text-[#181816]'
                          }`}
                        >
                          {comparingPair.report.overallSimilarity}%
                        </span>
                      </div>
                      <p className="text-[11.5px] text-[#7A7873]">
                        {comparingPair.report.disclaimer ||
                          'AI-assisted similarity assessment only.'}
                      </p>
                      <div className="grid grid-cols-2 gap-2 text-[12px] text-[#3D3C39]">
                        <span>Text: {comparingPair.report.textSimilarity}%</span>
                        <span>Semantic: {comparingPair.report.semanticSimilarity}%</span>
                        <span>Visual: {comparingPair.report.visualSimilarity}%</span>
                        <span>Structural: {comparingPair.report.structuralSimilarity}%</span>
                      </div>
                    </div>
                  ) : (
                    <p className="text-[13px] text-[#7A7873]">
                      No verified similarity report is available for this submission pair.
                    </p>
                  )}

                  <div className="space-y-3">
                    {comparingPair.report &&
                    Array.isArray(comparingPair.report.evidence) &&
                    comparingPair.report.evidence.length > 0 ? (
                      comparingPair.report.evidence.map((ev, idx) => (
                        <div
                          key={idx}
                          className="rounded-2xl bg-black/[0.03] border border-black/[0.05] p-3 text-[12px] space-y-2"
                        >
                          <div className="font-medium text-[#7A7873]">
                            {ev.sharedPassage}
                          </div>
                          <div className="text-[#222220] break-words">
                            <strong>{comparingPair.stA.name}:</strong> {ev.contentA}
                          </div>
                          <div className="text-[#222220] break-words">
                            <strong>{comparingPair.stB.name}:</strong> {ev.contentB}
                          </div>
                        </div>
                      ))
                    ) : (
                      <p className="text-[12.5px] text-[#7A7873] italic">
                        No verified matching excerpts are available.
                      </p>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <h1 id="modal-assignment-title" className="sr-only">
                    {viewingAssignment.title}
                  </h1>

                  {submissionsError && (
                    <div className="p-3 rounded-2xl bg-red-500/[0.08] border border-red-500/20 text-[12px] text-[#7a1e1e] flex items-center justify-between gap-2">
                      <span>{submissionsError}</span>
                      <button
                        type="button"
                        onClick={() => loadSubmissionsData(viewingAssignment)}
                        className="font-medium underline cursor-pointer"
                      >
                        Retry
                      </button>
                    </div>
                  )}

                  {viewingAssignment.storageProvider === 'local_draft' ? (
                    <div className="py-8 text-center text-[13px] text-[#7A7873]">
                      Local drafts are stored only in browser memory and do not collect student submissions.
                    </div>
                  ) : isLoadingSubmissions ? (
                    <div className="py-8 flex flex-col items-center gap-2 text-[12.5px] text-[#7A7873]">
                      <div className="w-5 h-5 rounded-full border-2 border-black/15 border-t-black/60 animate-spin" />
                      <span>Loading student submissions...</span>
                    </div>
                  ) : assignmentSubmissions.length === 0 ? (
                    <div className="py-6 text-center rounded-2xl bg-black/[0.025] px-4">
                      <div className="text-[13.5px] font-medium text-[#1E1E1C]">
                        No Submissions Received Yet
                      </div>
                      <p className="text-[12px] text-[#7A7873] mt-1">
                        Student uploads will appear here once submitted.
                      </p>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {assignmentSubmissions.map((sub, idx) => {
                        const subDate = sub.submittedAt || sub.createdAt;
                        const fileName =
                          sub.originalFileName || sub.driveFileName || 'submission.pdf';
                        const isPreviewingThis =
                          activePreviewIsSubmission && previewTarget.sub?.id === sub.id;

                        return (
                          <div
                            key={sub.id || idx}
                            className={`rounded-2xl p-3.5 transition-colors flex flex-col gap-2 border ${
                              isPreviewingThis
                                ? 'bg-black/[0.055] border-black/[0.1]'
                                : 'bg-black/[0.025] border-black/[0.04] hover:bg-black/[0.04]'
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2 min-w-0">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span
                                  aria-hidden="true"
                                  className="w-8 h-8 rounded-full bg-black/[0.08] text-[#1E1E1C] text-[11px] font-medium flex items-center justify-center shrink-0"
                                >
                                  {getInitials(sub.studentName || 'S')}
                                </span>
                                <div className="min-w-0">
                                  <div className="text-[13px] font-medium text-[#181816] truncate">
                                    {sub.studentName || 'Student'}
                                  </div>
                                  <div className="text-[11.5px] text-[#7A7873] truncate">
                                    {sub.studentRoll ? `${sub.studentRoll} • ` : ''}
                                    {formatSangamDate(subDate)}
                                  </div>
                                </div>
                              </div>

                              <span
                                style={{ backgroundColor: '#B3BC89', color: '#282D18' }}
                                className="inline-flex items-center justify-center h-[22px] px-2.5 rounded-full text-[11px] font-medium shrink-0"
                              >
                                {sub.status || 'Submitted'}
                              </span>
                            </div>

                            <div className="flex items-center justify-between gap-2 pt-1">
                              <span className="text-[11.5px] text-[#5A5955] truncate min-w-0">
                                {fileName}
                                {sub.fileSizeBytes
                                  ? ` (${formatFileSize(sub.fileSizeBytes)})`
                                  : ''}
                              </span>
                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => {
                                    setPreviewTarget(
                                      isPreviewingThis
                                        ? { kind: 'assignment' }
                                        : { kind: 'submission', sub }
                                    );
                                  }}
                                  className="h-[26px] px-3 rounded-full text-[11.5px] font-medium bg-black/[0.06] hover:bg-black/[0.11] text-[#222220] transition-colors cursor-pointer"
                                >
                                  {isPreviewingThis ? 'Original' : 'Preview'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDownloadSubmission(sub)}
                                  disabled={downloadingId === sub.id}
                                  className="h-[26px] px-3 rounded-full text-[11.5px] font-medium bg-black/[0.06] hover:bg-black/[0.11] text-[#222220] transition-colors cursor-pointer disabled:opacity-50"
                                >
                                  {downloadingId === sub.id ? '...' : 'Download'}
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Pending Students */}
                  {sectionStudents.length > 0 && (
                    <div className="pt-3 border-t border-black/[0.06] space-y-2">
                      <div className="text-[12px] font-medium text-[#7A7873]">
                        Pending ({pendingStudents.length})
                      </div>
                      {pendingStudents.length === 0 ? (
                        <div className="text-[12px] text-[#282D18] bg-[#B3BC89]/35 rounded-2xl px-3.5 py-2.5">
                          All enrolled students have submitted this assignment.
                        </div>
                      ) : (
                        <div className="space-y-1.5">
                          {pendingStudents.map((st, idx) => (
                            <div
                              key={st.id || st.uid || idx}
                              className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-black/[0.02]"
                            >
                              <div className="min-w-0">
                                <div className="text-[12.5px] font-medium text-[#222220] truncate">
                                  {st.name}
                                </div>
                                <div className="text-[11px] text-[#7A7873] truncate">
                                  {st.roll ? `Roll: ${st.roll}` : st.email || ''}
                                </div>
                              </div>
                              <span
                                style={{ backgroundColor: '#EBD0E6', color: '#352231' }}
                                className="inline-flex items-center justify-center h-[22px] px-2.5 rounded-full text-[11px] font-medium shrink-0"
                              >
                                Pending
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {/* Preserved Similarity Check */}
                  {viewingAssignment.checkSimilarity &&
                    assignmentSubmissions.length >= 2 && (
                      <SimilarityCheckView
                        assignment={viewingAssignment}
                        submittedStudents={assignmentSubmissions.map((s) => ({
                          id: s.studentUid || s.id,
                          name: s.studentName,
                          roll: s.studentRoll || s.enrollmentNo || '',
                          fileUrl: `/api/submissions/${s.id}/file`,
                          originalName: s.originalFileName || s.driveFileName,
                          isReal: true,
                          extractedText: s.extractedText,
                          similarityReport: s.similarityReport,
                        }))}
                        onCompare={setComparingPair}
                      />
                    )}
                </div>
              )}
            </div>
          );

          const leftFooter = (
            <div className="flex items-center justify-between pt-4 border-t border-black/[0.06] shrink-0">
              <span className="text-[12.5px] text-[#7A7873]">
                Due:{' '}
                <strong className="font-medium text-[#333330]">
                  {formatDueDateDisplay(viewingAssignment.dueDate)}
                </strong>
              </span>

              <button
                type="button"
                onClick={() =>
                  setDetailLeftTab((prev) =>
                    prev === 'submissions' ? 'details' : 'submissions'
                  )
                }
                className="h-[35px] px-5 rounded-full text-[13px] font-medium bg-black/[0.06] hover:bg-black/[0.1] text-[#222220] transition-colors cursor-pointer"
              >
                {detailLeftTab === 'submissions'
                  ? 'View Details'
                  : `Submissions (${assignmentSubmissions.length})`}
              </button>
            </div>
          );

          return (
            <div
              style={{
                width: isDetailMaximized
                  ? '100vw'
                  : 'min(1060px, calc(100vw - 32px))',
                height: isDetailMaximized ? '100vh' : 'min(640px, 85vh)',
                maxHeight: isDetailMaximized ? '100vh' : '85vh',
                borderRadius: isDetailMaximized ? '0px' : '28px',
                transition:
                  'width 220ms cubic-bezier(0.22, 1, 0.36, 1), height 220ms cubic-bezier(0.22, 1, 0.36, 1), max-height 220ms cubic-bezier(0.22, 1, 0.36, 1), border-radius 220ms cubic-bezier(0.22, 1, 0.36, 1), padding 220ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
              className={`sangam-modal-card flex flex-col bg-[#F5F3EC] text-[#222220] shadow-2xl border border-black/[0.06] overflow-hidden transform-gpu ${
                isDetailMaximized ? 'p-7 sm:p-10' : 'p-7 sm:p-9'
              }`}
            >
              {!showSplitPreview ? (
                <>
                  {leftHeader}
                  {leftTabs}
                  {leftBody}
                  {leftFooter}
                </>
              ) : (
                <div className="flex flex-col md:flex-row flex-1 min-h-0 h-full">
                  {/* Left Half: Assignment Details & Submissions */}
                  <div className="w-full md:w-1/2 flex flex-col min-h-0 flex-1 md:pr-8 pb-6 md:pb-0 border-b md:border-b-0 md:border-r border-black/[0.06]">
                    {leftHeader}
                    {leftTabs}
                    {leftBody}
                    {leftFooter}
                  </div>

                  {/* Right Half: Unified Live Attachment Preview */}
                  <div className="w-full md:w-1/2 flex flex-col min-h-[260px] md:min-h-0 flex-1 md:pl-8 pt-6 md:pt-0 overflow-hidden">
                    <div className="flex items-center justify-between gap-3 mb-4 shrink-0">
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
                          className="text-[#7A7873] shrink-0"
                        >
                          <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                        </svg>
                        <span className="text-[12.5px] font-medium text-[#3D3C39] truncate">
                          {activePreviewFileName || 'Attachment'}
                        </span>
                        {activePreviewFileSize ? (
                          <span className="text-[11.5px] text-[#7A7873] shrink-0">
                            ({formatFileSize(activePreviewFileSize)})
                          </span>
                        ) : null}
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            activePreviewIsSubmission
                              ? handleDownloadSubmission(previewTarget.sub)
                              : handleDownloadTeacherAssignment(viewingAssignment)
                          }
                          disabled={
                            activePreviewIsSubmission
                              ? downloadingId === previewTarget.sub?.id
                              : downloadingAssignment
                          }
                          aria-label={`Download ${activePreviewFileName || 'attachment'}`}
                          title="Download attachment"
                          className="h-8 px-3 rounded-full inline-flex items-center gap-1.5 text-[12px] font-medium text-[#3D3C39] hover:text-[#141413] hover:bg-black/[0.05] transition-colors cursor-pointer disabled:opacity-50"
                        >
                          <svg
                            width="13"
                            height="13"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          >
                            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                            <polyline points="7 10 12 15 17 10" />
                            <line x1="12" y1="15" x2="12" y2="3" />
                          </svg>
                          <span className="hidden sm:inline">Download</span>
                        </button>

                        <div className="hidden md:flex">
                          <WindowControlButtons
                            isMaximized={isDetailMaximized}
                            onToggleMaximize={() =>
                              setIsDetailMaximized((prev) => !prev)
                            }
                            onClose={handleCloseDetailModal}
                          />
                        </div>
                      </div>
                    </div>

                    {/* Preview Stage */}
                    <div className="flex-1 min-h-0 w-full flex flex-col items-center justify-center overflow-hidden select-none">
                      {isLoadingPreview ? (
                        <div className="flex flex-col items-center justify-center gap-2.5 text-[12px] text-[#7A7873]">
                          <div className="w-6 h-6 rounded-full border-2 border-black/15 border-t-black/60 animate-spin" />
                          <span>Loading document...</span>
                        </div>
                      ) : previewError ? (
                        <div className="flex flex-col items-center justify-center text-center px-6 py-8 max-w-[340px]">
                          <div className="text-[13.5px] font-medium text-[#1E1E1C] break-all line-clamp-2 mb-1">
                            {activePreviewFileName || 'PDF Document'}
                          </div>
                          <div className="text-[12px] text-[#7A7873] mb-4">
                            {previewError}
                          </div>
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                const cacheKey =
                                  previewTarget.kind === 'submission' && previewTarget.sub?.id
                                    ? `sub:${previewTarget.sub.id}`
                                    : `asg:${viewingAssignment?.id}`;
                                const oldUrl = previewCacheRef.current.get(cacheKey);
                                if (oldUrl) {
                                  try { URL.revokeObjectURL(oldUrl); } catch { /* ignore */ }
                                  previewCacheRef.current.delete(cacheKey);
                                }
                                setPreviewRetryCount((c) => c + 1);
                              }}
                              className="h-[34px] px-5 rounded-full bg-black/[0.08] hover:bg-black/[0.14] text-[12.5px] font-medium text-[#222220] transition-colors cursor-pointer"
                            >
                              Retry
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                activePreviewIsSubmission
                                  ? handleDownloadSubmission(previewTarget.sub)
                                  : handleDownloadTeacherAssignment(viewingAssignment)
                              }
                              className="h-[34px] px-5 rounded-full bg-black/[0.05] hover:bg-black/[0.1] text-[12.5px] font-medium text-[#222220] transition-colors cursor-pointer"
                            >
                              Download
                            </button>
                          </div>
                        </div>
                      ) : previewBlobUrl && activePreviewKind === 'image' ? (
                        <div className="flex-1 min-h-0 w-full flex items-center justify-center overflow-hidden p-2">
                          <img
                            src={previewBlobUrl}
                            alt={activePreviewFileName}
                            className="max-w-full max-h-full w-auto h-auto object-contain rounded-[14px]"
                          />
                        </div>
                      ) : previewBlobUrl ? (
                        <PdfPreview
                          url={previewBlobUrl}
                          name={activePreviewFileName}
                        />
                      ) : null}
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })()}
      </dialog>

      {/* Native <dialog> Assignment Creation Composer Modal */}
      <dialog
        ref={composeDialogRef}
        aria-labelledby="compose-assignment-modal-title"
        closedby="any"
        data-closing={isComposeClosing ? '' : undefined}
        className="sangam-assignment-dialog"
        onCancel={(event) => {
          event.preventDefault();
          handleCloseComposer();
        }}
        onPointerDown={(event) => {
          composePressedOutsideRef.current = isOutsideDialogBounds(
            event,
            composeDialogRef.current
          );
        }}
        onPointerUp={(event) => {
          if (
            composePressedOutsideRef.current &&
            isOutsideDialogBounds(event, composeDialogRef.current)
          ) {
            handleCloseComposer();
          }
          composePressedOutsideRef.current = false;
        }}
      >
        {isComposeOpen && (
          <div
            style={{
              width: 'min(680px, calc(100vw - 32px))',
              height: 'min(640px, 85vh)',
              maxHeight: '85vh',
            }}
            className="sangam-modal-card w-full flex flex-col rounded-[30px] bg-[#F5F3EC] text-[#181816] p-7 sm:p-9 shadow-2xl border border-black/[0.05] overflow-hidden"
          >
            {/* A. Profile Header */}
            <div className="flex items-start justify-between gap-4 mb-6 shrink-0">
              <div className="flex items-center gap-3.5 min-w-0">
                {currentUser.avatar && !composerAvatarError ? (
                  <img
                    src={currentUser.avatar}
                    alt={currentUser.name}
                    onError={() => setComposerAvatarError(true)}
                    className="w-[48px] h-[48px] rounded-full object-cover shrink-0 ring-1 ring-black/[0.06]"
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className="w-[48px] h-[48px] rounded-full bg-black/[0.07] text-[#181816] text-[14px] font-semibold flex items-center justify-center shrink-0 ring-1 ring-black/[0.06]"
                  >
                    {currentUserInitials}
                  </span>
                )}
                <div className="min-w-0">
                  <h1
                    id="compose-assignment-modal-title"
                    className="text-[16px] font-semibold text-[#141413] tracking-[-0.015em] truncate"
                  >
                    {currentUser.name}
                  </h1>
                  <div className="text-[12.5px] text-[#8A8884] truncate mt-0.5">
                    {currentUser.email} • {formatSangamDate(new Date())}
                  </div>
                </div>
              </div>

              <button
                type="button"
                disabled={isSubmitting}
                onClick={handleCloseComposer}
                aria-label="Close assignment composer"
                title="Close"
                className="w-8 h-8 -mr-1 -mt-1 rounded-full inline-flex items-center justify-center text-[#5A5955] hover:text-[#111111] hover:bg-black/[0.04] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-black/20 shrink-0 cursor-pointer disabled:opacity-40"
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
                >
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>

            {/* Form Body */}
            <form
              onSubmit={handleCreateAssignment}
              className="flex flex-col flex-1 min-h-0"
            >
              <div className="overflow-y-auto pr-1 flex-1 min-h-0 space-y-4 mb-4 sangam-scrollable-list">
                {/* Subject (Custom Animated Dropdown) + Due Date (+ Section if year-wide) */}
                <div className="flex flex-col sm:flex-row sm:items-end gap-4">
                  <AnimatedSelectDropdown
                    id="assignment-subject-select"
                    label="Subject"
                    value={effectiveSelectedSubject}
                    options={assignedSubjectOptions}
                    disabled={isSubmitting}
                    placeholder={
                      isLoadingSubjects ? 'Loading subjects...' : 'Select subject'
                    }
                    emptyMessage="No subjects assigned for this scope"
                    onChange={(val) => {
                      setSelectedSubject(val);
                      if (uploadError) {
                        setUploadError(null);
                        setUploadErrorCode(null);
                      }
                    }}
                  />

                  {isYearWideView && availableSectionOptions.length > 0 && (
                    <div className="sm:w-[132px] shrink-0">
                      <AnimatedSelectDropdown
                        id="assignment-section-select"
                        label="Section"
                        value={effectiveTargetSection}
                        options={availableSectionOptions}
                        disabled={isSubmitting}
                        placeholder="Section"
                        emptyMessage="No sections"
                        onChange={(val) => setSelectedTargetSection(val)}
                      />
                    </div>
                  )}

                  <div className="sm:w-[152px] shrink-0">
                    <label htmlFor="assignment-due-date" className="sr-only">
                      Due date
                    </label>
                    <input
                      id="assignment-due-date"
                      type="date"
                      value={composeDueDate}
                      disabled={isSubmitting}
                      onChange={(e) => {
                        setComposeDueDate(e.target.value);
                        if (uploadError) {
                          setUploadError(null);
                          setUploadErrorCode(null);
                        }
                      }}
                      aria-label="Assignment due date"
                      className={`w-full bg-transparent text-[13.5px] font-medium tracking-[-0.01em] pb-2.5 border-b border-black/[0.07] focus:border-black/25 focus:outline-none transition-colors disabled:opacity-50 ${
                        composeDueDate ? 'text-[#181816]' : 'text-[#8A8884]'
                      }`}
                    />
                  </div>
                </div>

                {/* Title Input (matches Announcement Subject) */}
                <div>
                  <input
                    type="text"
                    value={composeTitle}
                    disabled={isSubmitting}
                    onChange={(e) => {
                      setComposeTitle(e.target.value);
                      if (uploadError) {
                        setUploadError(null);
                        setUploadErrorCode(null);
                      }
                    }}
                    placeholder="Title"
                    aria-label="Assignment title"
                    autoFocus
                    className="w-full bg-transparent text-[16px] sm:text-[17px] font-semibold text-[#181816] placeholder-[#A3A19D] tracking-[-0.01em] pb-3 border-b border-black/[0.07] focus:border-black/25 focus:outline-none transition-colors disabled:opacity-50"
                  />
                </div>

                {/* Description Textarea (matches Announcement Description) */}
                <div>
                  <textarea
                    rows={7}
                    value={composeDescription}
                    disabled={isSubmitting}
                    onChange={(e) => {
                      setComposeDescription(e.target.value);
                      if (uploadError) {
                        setUploadError(null);
                        setUploadErrorCode(null);
                      }
                    }}
                    placeholder="Write assignment instructions and details..."
                    aria-label="Assignment description"
                    className="w-full resize-none bg-transparent text-[14.5px] sm:text-[15px] leading-relaxed text-[#2C2B29] placeholder-[#A3A19D] pt-1 pb-3 focus:outline-none transition-colors min-h-[150px] break-words disabled:opacity-50"
                  />
                </div>

                {/* Attachment Pill Chip (replicated 1:1 from AnnouncementPage.jsx) */}
                {(composePdf || composeCheckSimilarity) && (
                  <div className="flex flex-wrap items-center gap-2 pt-2 pb-1 border-t border-black/[0.05]">
                    {composePdf && (
                      <div className="inline-flex items-center gap-2 pl-3.5 pr-2 py-1.5 rounded-full bg-[#F5F5F3] border border-black/[0.06] text-[12.5px] text-[#2C2B29]">
                        <svg
                          width="13"
                          height="13"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          className="text-[#6E6D68] shrink-0"
                        >
                          <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                        </svg>
                        <span className="max-w-[190px] truncate font-medium">
                          {composePdf.name}
                        </span>
                        <span className="text-[11px] text-[#8A8884]">
                          {formatFileSize(composePdf.size)}
                        </span>
                        <button
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => setComposePdf(null)}
                          aria-label={`Remove ${composePdf.name}`}
                          className="w-4 h-4 rounded-full inline-flex items-center justify-center text-[#7A7873] hover:text-[#141413] hover:bg-black/[0.06] transition-colors cursor-pointer disabled:opacity-40"
                        >
                          &times;
                        </button>
                      </div>
                    )}

                    {composeCheckSimilarity && (
                      <button
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => setComposeCheckSimilarity(false)}
                        title="Click to disable similarity check"
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#C7D1F6]/55 text-[12px] font-medium text-[#24293D] transition-colors cursor-pointer"
                      >
                        <span>Similarity Check On</span>
                        <span aria-hidden="true">&times;</span>
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Inline Upload Progress / Cancel / Retry */}
              {assignmentUploadTracker.state.phase !== 'idle' &&
                assignmentUploadTracker.state.phase !== 'file_selected' &&
                assignmentUploadTracker.state.phase !== 'completed' && (
                  <div className="pb-3 shrink-0">
                    <UploadProgressBar
                      state={assignmentUploadTracker.state}
                      onCancel={assignmentUploadTracker.cancel}
                      onRetry={() => handleCreateAssignment({ preventDefault() {} })}
                      variant="warm"
                      compact
                    />
                  </div>
                )}

              {/* Subtle Inline Error / Notice / Local Draft Fallback */}
              {uploadError && assignmentUploadTracker.state.phase !== 'failed' && (
                <div
                  role="status"
                  className="text-[12.5px] text-[#7a1e1e] pb-3 flex flex-wrap items-center justify-between gap-2 shrink-0"
                >
                  <span className="min-w-0 break-words">{uploadError}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    {(uploadErrorCode === 'GOOGLE_DRIVE_DISCONNECTED' ||
                      uploadErrorCode === 'DRIVE_NOT_CONNECTED' ||
                      uploadErrorCode === 'SERVER_UNAVAILABLE') && (
                      <button
                        type="button"
                        onClick={handleSaveFallback}
                        className="h-[28px] px-3 rounded-full bg-black/[0.06] hover:bg-black/[0.11] text-[11.5px] font-medium text-[#222220] transition-colors cursor-pointer"
                      >
                        Save as Local Draft
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setUploadError(null);
                        setUploadErrorCode(null);
                      }}
                      className="text-[11.5px] text-[#8A8884] hover:text-[#181816] cursor-pointer"
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}

              {uploadSuccessMessage && (
                <div
                  role="status"
                  className="text-[12.5px] font-medium text-[#282D18] pb-3 shrink-0"
                >
                  {uploadSuccessMessage}
                </div>
              )}

              {/* Hidden Native File Input */}
              <input
                ref={fileInputRef}
                type="file"
                accept="application/pdf,.pdf"
                disabled={isSubmitting}
                onChange={handleFileChange}
                className="hidden"
                aria-hidden="true"
              />

              {/* Bottom Toolbar (Left Monochrome Icons + Right Publish Pill) */}
              <div className="flex items-center justify-between gap-4 pt-4 border-t border-black/[0.07] shrink-0">
                <div className="flex items-center gap-1.5 sm:gap-2">
                  {/* Attach PDF Icon */}
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => fileInputRef.current?.click()}
                    aria-label="Attach PDF to assignment"
                    title="Attach PDF (up to 50 MB)"
                    className={`w-9 h-9 rounded-full inline-flex items-center justify-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-black/20 cursor-pointer disabled:opacity-40 ${
                      composePdf
                        ? 'text-[#141413] bg-black/[0.05]'
                        : 'text-[#6E6D68] hover:text-[#141413] hover:bg-black/[0.04]'
                    }`}
                  >
                    <svg
                      width="17"
                      height="17"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                    </svg>
                  </button>

                  {/* Three-Dot Options Menu (Similarity Check toggle) */}
                  <div className="relative" ref={moreMenuRef}>
                    <button
                      type="button"
                      disabled={isSubmitting}
                      onClick={() => setIsMoreMenuOpen((prev) => !prev)}
                      aria-label="Assignment publishing options"
                      aria-expanded={isMoreMenuOpen}
                      title="Assignment options"
                      className={`w-9 h-9 rounded-full inline-flex items-center justify-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-black/20 cursor-pointer disabled:opacity-40 ${
                        isMoreMenuOpen
                          ? 'bg-black/[0.07] text-[#141413]'
                          : 'text-[#6E6D68] hover:text-[#141413] hover:bg-black/[0.04]'
                      }`}
                    >
                      <svg
                        width="17"
                        height="17"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <circle cx="12" cy="5" r="1" />
                        <circle cx="12" cy="12" r="1" />
                        <circle cx="12" cy="19" r="1" />
                      </svg>
                    </button>

                    {isMoreMenuOpen && (
                      <div className="absolute left-0 bottom-11 z-30 w-56 rounded-2xl bg-[#FAF8F3] shadow-xl border border-black/[0.08] p-2.5 text-[12.5px] text-[#222220]">
                        <div className="px-2 py-1 text-[11px] font-medium text-[#8A8884]">
                          Assignment Options
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setComposeCheckSimilarity((prev) => !prev);
                            setIsMoreMenuOpen(false);
                          }}
                          className="w-full text-left px-2.5 py-2 rounded-xl hover:bg-black/[0.04] transition-colors flex items-center justify-between gap-2 cursor-pointer"
                        >
                          <span>Check Similarity Status</span>
                          <span
                            className={`w-2 h-2 rounded-full ${
                              composeCheckSimilarity ? 'bg-[#151514]' : 'bg-black/15'
                            }`}
                          />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Publish Pill Button */}
                <button
                  type="submit"
                  disabled={isSubmitting}
                  style={{
                    backgroundColor: '#151514',
                    color: '#FFFFFF',
                  }}
                  className="h-[38px] px-6 rounded-full text-[13.5px] font-medium tracking-[-0.01em] inline-flex items-center justify-center transition-all duration-150 hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-[#151514]/40 cursor-pointer"
                >
                  {isSubmitting
                    ? 'Publishing...'
                    : uploadError && assignmentUploadTracker.state.phase !== 'uncertain'
                    ? 'Retry Upload'
                    : 'Publish'}
                </button>
              </div>
            </form>
          </div>
        )}
      </dialog>
    </div>
  );
}

export default AssignmentPage;
