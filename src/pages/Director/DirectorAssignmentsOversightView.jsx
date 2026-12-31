import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icons } from '../Teacher/Icons';
import PdfPreview from '../Teacher/PdfPreview';
import {
  downloadAssignmentPdf,
  fetchAssignmentPdfBlob,
  getAssignmentSubmissions,
  getDirectorOversightSummary
} from '../../services/storageService';

function getInitials(name, fallback = '?') {
  const cleaned = String(name || '').replace(/^(dr\.?|prof\.?|mr\.?|ms\.?|mrs\.?)\s+/i, '').trim();
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return fallback;
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function stripHonorific(name) {
  return String(name || '').replace(/^(dr\.?|prof\.?|mr\.?|ms\.?|mrs\.?)\s+/i, '').trim();
}

function formatDate(raw) {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function formatDateTime(raw) {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  return d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  });
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function formatMarks(raw) {
  if (raw === null || raw === undefined || raw === '') return 'Marks not set';
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 'Marks not set';
  return `${n} mark${n === 1 ? '' : 's'}`;
}

function formatMarksShort(raw) {
  if (raw === null || raw === undefined || raw === '') return 'Not set';
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 'Not set';
  return `${n} mark${n === 1 ? '' : 's'}`;
}

function safeProgress(submitted, eligible) {
  const e = Number(eligible) || 0;
  const s = Number(submitted) || 0;
  if (e <= 0) return { hasEligible: false, submitted: s, eligible: 0, pct: 0 };
  const pct = Math.min(100, Math.max(0, Math.round((s / e) * 100)));
  return { hasEligible: true, submitted: s, eligible: e, pct };
}

function findScrollParent(el) {
  let node = el?.parentElement;
  while (node && node !== document.body) {
    const style = window.getComputedStyle(node);
    if (/(auto|scroll)/.test(style.overflowY)) return node;
    node = node.parentElement;
  }
  return document.scrollingElement || document.documentElement;
}

function ProgressDisplay({ submitted, eligible }) {
  const p = safeProgress(submitted, eligible);
  if (!p.hasEligible) {
    return (
      <div className="min-w-[144px]">
        <div className="flex items-baseline justify-between text-xs mb-1.5">
          <span className="font-medium text-slate-600">No eligible students</span>
          <span className="font-semibold text-slate-500">—</span>
        </div>
        <div className="h-[5px] w-full rounded-full bg-slate-100 overflow-hidden" />
      </div>
    );
  }
  return (
    <div className="min-w-[152px]">
      <div className="flex items-baseline justify-between gap-2 text-xs mb-1.5">
        <span className="font-semibold text-slate-800 tabular-nums">
          {p.submitted} / {p.eligible} <span className="font-medium text-slate-500">submitted</span>
        </span>
        <span className={`font-bold tabular-nums ${p.pct === 100 ? 'text-emerald-700' : 'text-slate-700'}`}>
          {p.pct}%
        </span>
      </div>
      <div
        className="h-[5px] w-full rounded-full bg-slate-100 overflow-hidden"
        role="progressbar"
        aria-valuenow={p.pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${p.submitted} of ${p.eligible} students submitted`}
      >
        <div
          className={`h-full rounded-full transition-all duration-300 ${p.pct === 100 ? 'bg-emerald-600' : 'bg-[#D67756]'}`}
          style={{ width: `${p.pct}%` }}
        />
      </div>
    </div>
  );
}

const LockIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

const DocIcon = () => (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
    <polyline points="14 2 14 8 20 8" />
    <line x1="16" y1="13" x2="8" y2="13" />
    <line x1="16" y1="17" x2="8" y2="17" />
  </svg>
);

export default function DirectorAssignmentsOversightView({
  scope,
  selectedFaculty = null,
  onSelectFaculty = null
}) {
  const department = scope?.department || '';
  const year = scope?.year || '';
  const section = scope?.section || '';

  const [facultyList, setFacultyList] = useState([]);
  const [assignments, setAssignments] = useState([]);
  const [totalEligible, setTotalEligible] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Faculty Card Grid controls (preserved when returning from selected faculty)
  const [facultySearch, setFacultySearch] = useState('');
  const [facultySort, setFacultySort] = useState('az');

  // Selected Faculty assignment listing controls
  const [filter, setFilter] = useState('All');
  const [subjectFilter, setSubjectFilter] = useState('All');
  const [search, setSearch] = useState('');
  const [assignmentSort, setAssignmentSort] = useState('newest');

  // Detail modal state
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(null);
  const [activeSubTab, setActiveSubTab] = useState('submitted');
  const [studentSearch, setStudentSearch] = useState('');
  const [isMaximized, setIsMaximized] = useState(false);

  // Question paper preview state (STRICTLY question paper, never student answers)
  const [showQuestionPreview, setShowQuestionPreview] = useState(false);
  const [questionBlobUrl, setQuestionBlobUrl] = useState(null);
  const [questionLoading, setQuestionLoading] = useState(false);
  const [questionError, setQuestionError] = useState(null);
  const [questionDownloading, setQuestionDownloading] = useState(false);

  const rootRef = useRef(null);
  const facultyScrollTopRef = useRef(0);
  const prevFacultyUidRef = useRef(selectedFaculty?.teacherUid || null);
  const openerBtnRef = useRef(null);
  const closeBtnRef = useRef(null);
  const questionAbortRef = useRef(null);
  const blobUrlRef = useRef(null);

  const revokeQuestionBlob = useCallback(() => {
    if (questionAbortRef.current) {
      questionAbortRef.current.abort();
      questionAbortRef.current = null;
    }
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    setQuestionBlobUrl(null);
  }, []);

  const loadSummary = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await getDirectorOversightSummary({ department, year, section });
      setFacultyList(Array.isArray(data?.faculty) ? data.faculty : []);
      setAssignments(Array.isArray(data?.assignments) ? data.assignments : []);
      setTotalEligible(Number(data?.totalEligibleStudents) || 0);
    } catch (err) {
      setError(err?.message || 'Unable to load faculty assignments for this section.');
    } finally {
      setLoading(false);
    }
  }, [department, year, section]);

  useEffect(() => {
    let active = true;
    getDirectorOversightSummary({ department, year, section })
      .then((data) => {
        if (!active) return;
        setFacultyList(Array.isArray(data?.faculty) ? data.faculty : []);
        setAssignments(Array.isArray(data?.assignments) ? data.assignments : []);
        setTotalEligible(Number(data?.totalEligibleStudents) || 0);
        setError(null);
        setLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        setError(err?.message || 'Unable to load faculty assignments for this section.');
        setLoading(false);
      });
    return () => { active = false; };
  }, [department, year, section]);

  // Restore scroll position cleanly when returning to Faculty Card Grid
  useEffect(() => {
    const currUid = selectedFaculty?.teacherUid || null;
    const prevUid = prevFacultyUidRef.current;
    prevFacultyUidRef.current = currUid;
    if (prevUid && !currUid) {
      const scroller = findScrollParent(rootRef.current);
      requestAnimationFrame(() => {
        if (scroller) scroller.scrollTop = facultyScrollTopRef.current || 0;
      });
    } else if (!prevUid && currUid) {
      const scroller = findScrollParent(rootRef.current);
      if (scroller) scroller.scrollTop = 0;
    }
  }, [selectedFaculty]);

  const handleSelectFacultyCard = useCallback((fac) => {
    const scroller = findScrollParent(rootRef.current);
    facultyScrollTopRef.current = scroller ? scroller.scrollTop : 0;
    setFilter('All');
    setSubjectFilter('All');
    setSearch('');
    setAssignmentSort('newest');
    if (onSelectFaculty) onSelectFaculty(fac);
  }, [onSelectFaculty]);

  const activeFaculty = useMemo(() => {
    if (!selectedFaculty?.teacherUid) return null;
    return facultyList.find((f) => f.teacherUid === selectedFaculty.teacherUid) || selectedFaculty;
  }, [facultyList, selectedFaculty]);

  const loadDetail = useCallback(async (asg) => {
    if (!asg?.id) return;
    setDetailLoading(true);
    setDetailError(null);
    try {
      const data = await getAssignmentSubmissions(asg.id, null, { section });
      setDetail(data);
    } catch (err) {
      setDetailError(err?.message || 'Unable to load submission oversight details.');
    } finally {
      setDetailLoading(false);
    }
  }, [section]);

  const openModal = useCallback((asg, triggerEl) => {
    openerBtnRef.current = triggerEl || null;
    revokeQuestionBlob();
    setShowQuestionPreview(false);
    setQuestionError(null);
    setActiveSubTab('submitted');
    setStudentSearch('');
    setIsMaximized(false);
    setSelected(asg);
    setDetail(null);
    void loadDetail(asg);
  }, [loadDetail, revokeQuestionBlob]);

  const closeModal = useCallback(() => {
    revokeQuestionBlob();
    setShowQuestionPreview(false);
    setSelected(null);
    setDetail(null);
    setDetailError(null);
    setIsMaximized(false);
    const prev = openerBtnRef.current;
    if (prev && typeof prev.focus === 'function') {
      requestAnimationFrame(() => prev.focus());
    }
  }, [revokeQuestionBlob]);

  useEffect(() => {
    if (!selected) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeModal();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const t = setTimeout(() => closeBtnRef.current?.focus(), 40);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      clearTimeout(t);
    };
  }, [selected, closeModal]);

  useEffect(() => () => revokeQuestionBlob(), [revokeQuestionBlob]);

  const handleLoadQuestionPreview = useCallback(async () => {
    if (!selected?.id || !selected?.hasFile) return;
    setShowQuestionPreview(true);
    if (questionBlobUrl) return;
    if (questionAbortRef.current) questionAbortRef.current.abort();
    const ctrl = new AbortController();
    questionAbortRef.current = ctrl;
    setQuestionLoading(true);
    setQuestionError(null);
    try {
      const blob = await fetchAssignmentPdfBlob(selected.id, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      if (blobUrlRef.current) URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = url;
      setQuestionBlobUrl(url);
    } catch (err) {
      if (ctrl.signal.aborted || err?.name === 'AbortError' || err?.code === 'DOWNLOAD_CANCELLED') return;
      setQuestionError(err?.message || 'Unable to load question paper PDF.');
    } finally {
      if (!ctrl.signal.aborted) setQuestionLoading(false);
    }
  }, [selected, questionBlobUrl]);

  const handleDownloadQuestion = useCallback(async () => {
    if (!selected?.id || questionDownloading) return;
    setQuestionDownloading(true);
    try {
      await downloadAssignmentPdf(selected.id, selected.fileName || 'assignment.pdf');
    } catch (err) {
      setQuestionError(err?.message || 'Unable to download question paper.');
    } finally {
      setQuestionDownloading(false);
    }
  }, [selected, questionDownloading]);

  // ---------- Faculty Card Grid filtering & deterministic sorting ----------
  const filteredFaculty = useMemo(() => {
    const q = facultySearch.trim().toLowerCase();
    const qNoHon = stripHonorific(q);
    const list = facultyList.filter((f) => {
      if (!q) return true;
      const nameLower = String(f.teacherName || '').toLowerCase();
      if (nameLower.includes(q) || (qNoHon && stripHonorific(nameLower).includes(qNoHon))) return true;
      return (f.subjects || []).some((s) =>
        String(s.subjectName || '').toLowerCase().includes(q) ||
        String(s.subjectCode || '').toLowerCase().includes(q)
      );
    });
    return [...list].sort((a, b) => {
      const na = stripHonorific(a.teacherName);
      const nb = stripHonorific(b.teacherName);
      if (facultySort === 'za') {
        const cmp = nb.localeCompare(na);
        return cmp !== 0 ? cmp : String(a.teacherUid || '').localeCompare(String(b.teacherUid || ''));
      }
      if (facultySort === 'active') {
        const diff = (Number(b.activeCount) || 0) - (Number(a.activeCount) || 0);
        if (diff !== 0) return diff;
        const tDiff = (Number(b.totalCount) || 0) - (Number(a.totalCount) || 0);
        if (tDiff !== 0) return tDiff;
      }
      const cmp = na.localeCompare(nb);
      return cmp !== 0 ? cmp : String(a.teacherUid || '').localeCompare(String(b.teacherUid || ''));
    });
  }, [facultyList, facultySearch, facultySort]);

  // ---------- Selected Faculty assignment filtering & sorting ----------
  const facultyAssignments = useMemo(() => {
    if (!activeFaculty?.teacherUid) return [];
    return assignments.filter((a) => a.teacherUid === activeFaculty.teacherUid);
  }, [assignments, activeFaculty]);

  const facultySubjectOptions = useMemo(() => {
    const byKey = new Map();
    for (const s of activeFaculty?.subjects || []) {
      const code = String(s.subjectCode || '').trim();
      const name = String(s.subjectName || '').trim();
      const key = code ? `code:${code.toLowerCase()}` : `name:${name.toLowerCase()}`;
      if (key && !byKey.has(key)) byKey.set(key, { key, code, name });
    }
    for (const a of facultyAssignments) {
      const code = String(a.subjectCode || '').trim();
      const name = String(a.subject || '').trim();
      const key = code ? `code:${code.toLowerCase()}` : `name:${name.toLowerCase()}`;
      if (key && (code || name) && !byKey.has(key)) byKey.set(key, { key, code, name });
    }
    return Array.from(byKey.values());
  }, [activeFaculty, facultyAssignments]);

  const counts = useMemo(() => {
    let active = 0;
    let closed = 0;
    for (const a of facultyAssignments) {
      if (a.isClosed || String(a.status).toLowerCase() === 'closed') closed++;
      else active++;
    }
    return { all: facultyAssignments.length, active, closed };
  }, [facultyAssignments]);

  const filteredAssignments = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = facultyAssignments.filter((a) => {
      const isClosed = Boolean(a.isClosed || String(a.status).toLowerCase() === 'closed');
      if (filter === 'Active' && isClosed) return false;
      if (filter === 'Closed' && !isClosed) return false;
      if (subjectFilter !== 'All') {
        const aKey = a.subjectCode
          ? `code:${String(a.subjectCode).toLowerCase()}`
          : `name:${String(a.subject || '').toLowerCase()}`;
        if (aKey !== subjectFilter) return false;
      }
      if (!q) return true;
      return (
        String(a.title || '').toLowerCase().includes(q) ||
        String(a.subject || '').toLowerCase().includes(q) ||
        String(a.subjectCode || '').toLowerCase().includes(q)
      );
    });

    const getTime = (raw, fallback) => {
      if (!raw) return fallback;
      const ms = new Date(raw).getTime();
      return Number.isFinite(ms) ? ms : fallback;
    };

    return [...list].sort((a, b) => {
      if (assignmentSort === 'oldest') {
        return getTime(a.createdAt, Number.MAX_SAFE_INTEGER) - getTime(b.createdAt, Number.MAX_SAFE_INTEGER);
      }
      if (assignmentSort === 'deadline') {
        return getTime(a.dueDate, Number.MAX_SAFE_INTEGER) - getTime(b.dueDate, Number.MAX_SAFE_INTEGER);
      }
      if (assignmentSort === 'pctHigh') {
        const pa = safeProgress(a.submittedCount, a.totalEligibleStudents);
        const pb = safeProgress(b.submittedCount, b.totalEligibleStudents);
        if (pa.hasEligible !== pb.hasEligible) return pb.hasEligible ? 1 : -1;
        return pb.pct - pa.pct || String(a.title || '').localeCompare(String(b.title || ''));
      }
      if (assignmentSort === 'pctLow') {
        const pa = safeProgress(a.submittedCount, a.totalEligibleStudents);
        const pb = safeProgress(b.submittedCount, b.totalEligibleStudents);
        if (pa.hasEligible !== pb.hasEligible) return pb.hasEligible ? 1 : -1;
        return pa.pct - pb.pct || String(a.title || '').localeCompare(String(b.title || ''));
      }
      return getTime(b.createdAt, 0) - getTime(a.createdAt, 0);
    });
  }, [facultyAssignments, filter, subjectFilter, search, assignmentSort]);

  const submittedList = useMemo(() => detail?.submissions || [], [detail]);
  const pendingList = useMemo(() => detail?.pendingStudents || [], [detail]);

  const filteredStudents = useMemo(() => {
    const base = activeSubTab === 'submitted' ? submittedList : pendingList;
    const q = studentSearch.trim().toLowerCase();
    if (!q) return base;
    return base.filter((st) =>
      String(st.studentName || '').toLowerCase().includes(q) ||
      String(st.studentRoll || '').toLowerCase().includes(q) ||
      String(st.studentEmail || '').toLowerCase().includes(q)
    );
  }, [activeSubTab, submittedList, pendingList, studentSearch]);

  const detailMeta = detail?.assignment || selected;
  const detailEligible = detail?.totalEligibleStudents ?? selected?.totalEligibleStudents ?? 0;
  const detailSubmitted = detail?.submittedCount ?? selected?.submittedCount ?? 0;
  const detailPending = detail?.pendingCount ?? selected?.pendingCount ?? 0;
  const detailPct = safeProgress(detailSubmitted, detailEligible);

  const facultyCountLabel = facultySearch.trim()
    ? `${filteredFaculty.length} of ${facultyList.length} faculty`
    : `${facultyList.length} assigned faculty`;

  return (
    <div ref={rootRef} className="space-y-5 animate-fade-in">
      {!activeFaculty ? (
        <>
          {/* STEP 1 — Option A Minimal Faculty Card Grid */}
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 pb-0.5">
            <div>
              <h2 className="text-2xl font-extrabold text-slate-900 tracking-tight">Assignments</h2>
              <p className="text-sm font-medium text-slate-500 mt-1">
                {department} • {year} • {section}
                {!loading && !error && (
                  <span>
                    {' '}• {totalEligible} eligible student{totalEligible === 1 ? '' : 's'}
                  </span>
                )}
              </p>
            </div>
            <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-slate-600 bg-white border border-slate-200 px-3 py-1.5 rounded-lg w-fit">
              <LockIcon />
              Read-only oversight
            </span>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
              <div className="relative w-full sm:w-72">
                <input
                  type="search"
                  value={facultySearch}
                  onChange={(e) => setFacultySearch(e.target.value)}
                  placeholder="Search faculty, subject, or code..."
                  aria-label="Search faculty by name, subject, or code"
                  className="w-full h-9 pl-9 pr-3 text-xs font-medium bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#D67756]/20 focus:border-[#D67756] transition-all placeholder:text-slate-500"
                />
                <svg className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </div>
              <select
                value={facultySort}
                onChange={(e) => setFacultySort(e.target.value)}
                aria-label="Sort faculty"
                className="h-9 px-3 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#D67756]/20 focus:border-[#D67756] cursor-pointer"
              >
                <option value="az">Name: A–Z</option>
                <option value="za">Name: Z–A</option>
                <option value="active">Most active</option>
              </select>
            </div>
            {!loading && !error && (
              <span className="text-xs font-semibold text-slate-500 whitespace-nowrap">{facultyCountLabel}</span>
            )}
          </div>

          {loading ? (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4" aria-busy="true" aria-label="Loading faculty">
              {[0, 1, 2].map((i) => (
                <div key={i} className="bg-white border border-slate-100 rounded-[20px] p-5 space-y-4 animate-pulse">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-xl bg-slate-100" />
                    <div className="space-y-2 flex-1">
                      <div className="h-4 w-36 bg-slate-100 rounded" />
                      <div className="h-3 w-24 bg-slate-50 rounded" />
                    </div>
                  </div>
                  <div className="h-4 w-48 bg-slate-100 rounded" />
                  <div className="pt-3 border-t border-slate-50 flex justify-between">
                    <div className="h-3 w-24 bg-slate-100 rounded" />
                    <div className="h-3 w-28 bg-slate-100 rounded" />
                  </div>
                </div>
              ))}
            </div>
          ) : error ? (
            <div className="bg-white rounded-[24px] border border-slate-100 p-10 text-center space-y-3">
              <p className="text-sm font-semibold text-slate-700">{error}</p>
              <button
                type="button"
                onClick={loadSummary}
                className="text-xs font-bold text-[#D67756] bg-[#FFF2ED] hover:bg-[#ffe7dd] px-4 py-2 rounded-lg transition-colors cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : facultyList.length === 0 ? (
            <div className="bg-white rounded-[24px] border border-slate-100 p-14 text-center">
              <div className="w-11 h-11 rounded-2xl bg-[#FFF2ED] text-[#D67756] flex items-center justify-center mx-auto mb-3">
                <Icons.Students />
              </div>
              <p className="text-sm font-bold text-slate-800">No faculty allocated to this section yet</p>
              <p className="text-xs font-medium text-slate-500 mt-1">
                Assign faculty and subjects to {section} to monitor their assignments here.
              </p>
            </div>
          ) : filteredFaculty.length === 0 ? (
            <div className="bg-white rounded-[24px] border border-slate-100 p-12 text-center space-y-2">
              <p className="text-sm font-bold text-slate-800">No matching faculty found</p>
              <p className="text-xs font-medium text-slate-500">
                Try searching by a different teacher name, subject name, or subject code.
              </p>
              <button
                type="button"
                onClick={() => setFacultySearch('')}
                className="text-xs font-bold text-[#D67756] hover:underline mt-1 cursor-pointer"
              >
                Clear search
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {filteredFaculty.map((fac) => {
                const isZero = (Number(fac.totalCount) || 0) === 0;
                const subjList = Array.isArray(fac.subjects) ? fac.subjects : [];
                return (
                  <button
                    key={fac.teacherUid}
                    type="button"
                    onClick={() => handleSelectFacultyCard(fac)}
                    className="bg-white border border-slate-200/75 hover:border-[#D67756]/45 rounded-[20px] p-5 flex flex-col gap-3.5 text-left transition-all duration-200 shadow-[0_2px_12px_rgba(15,23,42,0.02)] hover:shadow-[0_6px_20px_rgba(15,23,42,0.045)] hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D67756]/35 cursor-pointer group min-w-0"
                  >
                    <div className="flex items-center gap-3 min-w-0 w-full">
                      <div className={`w-10 h-10 rounded-xl flex items-center justify-center text-xs font-extrabold shrink-0 border ${
                        isZero
                          ? 'bg-slate-100 text-slate-600 border-slate-200'
                          : 'bg-[#FFF2ED] text-[#D67756] border-[#D67756]/15'
                      }`}>
                        {getInitials(fac.teacherName, 'F')}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <h3 className="text-[14.5px] font-bold text-slate-900 truncate" title={fac.teacherName}>
                            {fac.teacherName}
                          </h3>
                          {fac.isHistorical && (
                            <span className="shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">
                              Historical
                            </span>
                          )}
                        </div>
                        <p className="text-xs font-medium text-slate-500 truncate mt-0.5">
                          {fac.designation || (fac.isHistorical ? 'Previously assigned faculty' : (fac.department || department))}
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5 min-h-[44px] w-full">
                      {subjList.length > 0 ? (
                        subjList.map((s, idx) => (
                          <div key={`${fac.teacherUid}-${s.subjectId || s.subjectCode || idx}`} className="flex items-center gap-2 min-w-0 text-[12.5px] font-medium text-slate-700" title={`${s.subjectCode ? `${s.subjectCode} — ` : ''}${s.subjectName}`}>
                            {s.subjectCode && (
                              <span className="shrink-0 px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-700 text-[10.5px] font-bold tracking-wide">
                                {s.subjectCode}
                              </span>
                            )}
                            <span className="truncate">{s.subjectName || 'Subject'}</span>
                          </div>
                        ))
                      ) : (
                        <p className="text-xs font-medium text-slate-500">No subjects linked yet</p>
                      )}
                    </div>

                    <div className="mt-auto pt-3 border-t border-slate-100 flex items-center justify-between gap-2 w-full">
                      <div className="flex items-center gap-2 text-xs text-slate-500 font-semibold min-w-0 tabular-nums">
                        {isZero ? (
                          <span className="font-medium text-slate-500">No assignments yet</span>
                        ) : (
                          <>
                            <span><strong className="text-slate-900 font-bold">{fac.activeCount}</strong> active</span>
                            <span className="text-slate-300">•</span>
                            <span><strong className="text-slate-900 font-bold">{fac.totalCount}</strong> total</span>
                          </>
                        )}
                      </div>
                      <span className="inline-flex items-center gap-1 text-xs font-bold text-[#D67756] whitespace-nowrap shrink-0">
                        View Assignments
                        <svg className="w-3.5 h-3.5 transition-transform duration-150 group-hover:translate-x-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <line x1="5" y1="12" x2="19" y2="12" />
                          <polyline points="12 5 19 12 12 19" />
                        </svg>
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <>
          {/* STEP 2 — Selected Faculty Assignment Listing */}
          <div className="bg-white border border-slate-200/75 rounded-[20px] p-4 sm:px-6 sm:py-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-[0_2px_12px_rgba(15,23,42,0.02)]">
            <div className="flex items-start sm:items-center gap-3.5 min-w-0">
              <div className={`w-11 h-11 rounded-2xl flex items-center justify-center text-sm font-extrabold shrink-0 border ${
                facultyAssignments.length === 0
                  ? 'bg-slate-100 text-slate-600 border-slate-200'
                  : 'bg-[#FFF2ED] text-[#D67756] border-[#D67756]/15'
              }`}>
                {getInitials(activeFaculty.teacherName, 'F')}
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-xl font-extrabold text-slate-900 tracking-tight break-words">
                    {activeFaculty.teacherName}
                  </h2>
                  {activeFaculty.isHistorical && (
                    <span className="text-[10.5px] font-bold px-2.5 py-0.5 rounded-full bg-slate-100 text-slate-600">
                      Historical
                    </span>
                  )}
                </div>
                <p className="text-xs sm:text-[13px] font-medium text-slate-500 mt-0.5">
                  {department} • {year} • {section} • {totalEligible} eligible student{totalEligible === 1 ? '' : 's'}
                </p>
                {facultySubjectOptions.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {facultySubjectOptions.map((s) => (
                      <span key={s.key} className="inline-flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-lg px-2 py-0.5 text-[11.5px] font-semibold text-slate-700">
                        {s.code && <strong className="text-slate-900">{s.code}</strong>}
                        <span>{s.name}</span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
            <span className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-slate-600 bg-white border border-slate-200 px-3 py-1.5 rounded-lg w-fit shrink-0">
              <LockIcon />
              Read-only oversight
            </span>
          </div>

          {facultyAssignments.length > 0 && (
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="flex items-center gap-2 flex-wrap">
                <div className="flex items-center gap-1.5 flex-wrap" role="tablist" aria-label="Filter assignments by status">
                  {[
                    { id: 'All', label: `All (${counts.all})` },
                    { id: 'Active', label: `Active (${counts.active})` },
                    { id: 'Closed', label: `Closed (${counts.closed})` }
                  ].map((pill) => {
                    const active = filter === pill.id;
                    return (
                      <button
                        key={pill.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setFilter(pill.id)}
                        className={`px-3.5 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer border ${
                          active
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-white text-slate-600 border-slate-200 hover:border-slate-300 hover:text-slate-900'
                        }`}
                      >
                        {pill.label}
                      </button>
                    );
                  })}
                </div>

                {facultySubjectOptions.length > 1 && (
                  <>
                    <span className="hidden sm:block h-5 w-px bg-slate-200 mx-1" aria-hidden="true" />
                    <div className="flex items-center gap-1.5 flex-wrap" role="group" aria-label="Filter assignments by subject">
                      <button
                        type="button"
                        onClick={() => setSubjectFilter('All')}
                        className={`px-3 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer border ${
                          subjectFilter === 'All'
                            ? 'bg-[#FFF2ED] text-[#D67756] border-[#D67756]/35'
                            : 'bg-white text-slate-600 border-slate-200 hover:border-slate-300'
                        }`}
                      >
                        All Subjects
                      </button>
                      {facultySubjectOptions.map((s) => (
                        <button
                          key={s.key}
                          type="button"
                          onClick={() => setSubjectFilter(s.key)}
                          className={`px-3 py-1.5 rounded-full text-xs font-bold transition-all cursor-pointer border ${
                            subjectFilter === s.key
                              ? 'bg-[#FFF2ED] text-[#D67756] border-[#D67756]/35'
                              : 'bg-white text-slate-600 border-slate-200 hover:border-slate-300'
                          }`}
                        >
                          {s.code || s.name}
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <div className="relative w-full sm:w-56">
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search title or code..."
                    aria-label="Search assignments"
                    className="w-full h-9 pl-9 pr-3 text-xs font-medium bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#D67756]/20 focus:border-[#D67756] transition-all placeholder:text-slate-500"
                  />
                  <svg className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="11" cy="11" r="8" />
                    <line x1="21" y1="21" x2="16.65" y2="16.65" />
                  </svg>
                </div>
                <select
                  value={assignmentSort}
                  onChange={(e) => setAssignmentSort(e.target.value)}
                  aria-label="Sort assignments"
                  className="h-9 px-3 text-xs font-semibold text-slate-700 bg-white border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#D67756]/20 focus:border-[#D67756] cursor-pointer"
                >
                  <option value="newest">Newest first</option>
                  <option value="oldest">Oldest first</option>
                  <option value="deadline">Nearest deadline</option>
                  <option value="pctHigh">Highest submission %</option>
                  <option value="pctLow">Lowest submission %</option>
                </select>
              </div>
            </div>
          )}

          {/* Assignments Table / Empty States */}
          <div className="bg-white rounded-[24px] border border-slate-200/70 shadow-[0_2px_20px_rgba(0,0,0,0.02)] overflow-hidden">
            {facultyAssignments.length === 0 ? (
              <div className="p-14 text-center">
                <div className="w-11 h-11 rounded-2xl bg-[#FFF2ED] text-[#D67756] flex items-center justify-center mx-auto mb-3">
                  <Icons.Assignments />
                </div>
                <p className="text-sm font-bold text-slate-900">No assignments posted yet</p>
                <p className="text-xs font-medium text-slate-500 mt-1">
                  {activeFaculty.teacherName} has not published any assignments for {section} yet.
                </p>
                <button
                  type="button"
                  onClick={() => onSelectFaculty && onSelectFaculty(null)}
                  className="text-xs font-bold text-[#D67756] hover:underline mt-3 cursor-pointer"
                >
                  ← Back to all faculty
                </button>
              </div>
            ) : filteredAssignments.length === 0 ? (
              <div className="p-12 text-center space-y-2">
                <p className="text-sm font-bold text-slate-800">No matching assignments</p>
                <p className="text-xs font-medium text-slate-500">Try clearing your search or switching filters.</p>
                <button
                  type="button"
                  onClick={() => { setSearch(''); setFilter('All'); setSubjectFilter('All'); }}
                  className="text-xs font-bold text-[#D67756] hover:underline mt-1 cursor-pointer"
                >
                  Clear filters
                </button>
              </div>
            ) : (
              <>
                {/* Desktop / Tablet Table */}
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-slate-50/80 border-b border-slate-100 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                        <th className="py-3.5 px-6 w-[41%]">Assignment</th>
                        <th className="py-3.5 px-4 w-[20%]">Deadline &amp; Marks</th>
                        <th className="py-3.5 px-4 w-[26%]">Submission Progress</th>
                        <th className="py-3.5 px-6 text-right w-[13%]">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100/80">
                      {filteredAssignments.map((asg) => {
                        const isClosed = Boolean(asg.isClosed || String(asg.status).toLowerCase() === 'closed');
                        return (
                          <tr key={asg.id} className="hover:bg-slate-50/60 transition-colors">
                            <td className="py-4 px-6 align-middle">
                              <div className="min-w-0">
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="text-sm font-bold text-slate-900 truncate" title={asg.title}>
                                    {asg.title}
                                  </span>
                                  {asg.isYearWide && (
                                    <span className="shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600">
                                      Year-wide
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-1.5 flex-wrap text-xs font-medium text-slate-500 mt-1">
                                  {asg.subjectCode && (
                                    <span className="px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-700 text-[10.5px] font-bold">
                                      {asg.subjectCode}
                                    </span>
                                  )}
                                  <span>{asg.subject || 'General'}</span>
                                </div>
                              </div>
                            </td>
                            <td className="py-4 px-4 align-middle whitespace-nowrap">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-bold text-slate-800">{formatDate(asg.dueDate)}</span>
                                <span className={`inline-flex items-center text-[10.5px] font-bold px-2 py-0.5 rounded-full ${
                                  isClosed ? 'bg-slate-100 text-slate-600' : 'bg-emerald-50 text-emerald-700'
                                }`}>
                                  {isClosed ? 'Closed' : 'Active'}
                                </span>
                              </div>
                              <p className="text-[11.5px] font-semibold text-slate-500 mt-0.5">
                                {formatMarks(asg.maxMarks)}
                              </p>
                            </td>
                            <td className="py-4 px-4 align-middle">
                              <ProgressDisplay submitted={asg.submittedCount} eligible={asg.totalEligibleStudents} />
                            </td>
                            <td className="py-4 px-6 align-middle text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={(e) => openModal(asg, e.currentTarget)}
                                className="text-xs font-bold text-[#D67756] bg-[#FFF2ED]/85 hover:bg-[#FFF2ED] border border-[#D67756]/20 hover:border-[#D67756]/40 px-3.5 py-1.5 rounded-lg transition-all cursor-pointer active:scale-95"
                              >
                                Overview
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Mobile Card Stack */}
                <div className="md:hidden divide-y divide-slate-100">
                  {filteredAssignments.map((asg) => {
                    const isClosed = Boolean(asg.isClosed || String(asg.status).toLowerCase() === 'closed');
                    return (
                      <div key={asg.id} className="p-4 space-y-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <h3 className="text-sm font-bold text-slate-900 break-words" title={asg.title}>{asg.title}</h3>
                            <p className="text-xs font-medium text-slate-500 mt-0.5">
                              {asg.subjectCode ? `${asg.subjectCode} · ` : ''}{asg.subject || 'General'}
                            </p>
                          </div>
                          <span className={`shrink-0 text-[10.5px] font-bold px-2 py-0.5 rounded-full ${
                            isClosed ? 'bg-slate-100 text-slate-600' : 'bg-emerald-50 text-emerald-700'
                          }`}>
                            {isClosed ? 'Closed' : 'Active'}
                          </span>
                        </div>
                        <div className="flex items-center gap-2 text-xs font-semibold text-slate-600">
                          <span>Due {formatDate(asg.dueDate)}</span>
                          <span className="text-slate-300">•</span>
                          <span>{formatMarks(asg.maxMarks)}</span>
                        </div>
                        <ProgressDisplay submitted={asg.submittedCount} eligible={asg.totalEligibleStudents} />
                        <button
                          type="button"
                          onClick={(e) => openModal(asg, e.currentTarget)}
                          className="w-full py-2 text-xs font-bold text-[#D67756] bg-[#FFF2ED]/85 hover:bg-[#FFF2ED] border border-[#D67756]/25 rounded-xl transition-colors cursor-pointer"
                        >
                          Overview
                        </button>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        </>
      )}

      {/* Two-Panel Read-Only Assignment Oversight Modal (Portaled to body for full-viewport backdrop) */}
      {selected && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/30 backdrop-blur-[2px] p-3 sm:p-6"
          onClick={closeModal}
          role="dialog"
          aria-modal="true"
          aria-labelledby="director-oversight-modal-title"
        >
          <div
            className={`relative flex flex-col lg:flex-row bg-[#F5F3EC] text-[#222220] border border-black/[0.06] shadow-2xl overflow-y-auto lg:overflow-hidden transition-all duration-200 ${
              isMaximized
                ? 'w-full h-full rounded-none sm:rounded-[20px]'
                : 'w-full max-w-[1060px] max-h-[90vh] lg:h-[640px] rounded-[22px] sm:rounded-[24px]'
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Compact Sticky Mobile Header */}
            <div className="lg:hidden sticky top-0 z-20 px-4 py-3 bg-[#F5F3EC]/95 backdrop-blur-sm border-b border-black/[0.06] flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500 truncate">
                  {department} • {year} • {section}
                </p>
                <p className="text-sm font-extrabold text-slate-900 truncate">{detailMeta?.title}</p>
              </div>
              <button
                type="button"
                onClick={closeModal}
                aria-label="Close modal"
                className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-600 hover:bg-black/5 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D67756]/35 transition-colors cursor-pointer shrink-0 [&_svg]:w-4 [&_svg]:h-4"
              >
                <Icons.Close />
              </button>
            </div>

            {/* LEFT PANEL — Assignment Metadata, Compact Metrics & Question Paper */}
            <div className={`${showQuestionPreview ? 'lg:w-[38%]' : 'lg:w-[44%]'} w-full flex flex-col border-b lg:border-b-0 lg:border-r border-black/[0.06] lg:overflow-y-auto lg:shrink-0`}>
              <div className="p-5 sm:p-7 space-y-5 flex-1">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-10 h-10 rounded-full bg-[#FFF2ED] text-[#D67756] flex items-center justify-center text-xs font-extrabold shrink-0 border border-[#D67756]/15">
                      {getInitials(detailMeta?.teacherName || selected?.teacherName, 'F')}
                    </div>
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-slate-900 truncate">{detailMeta?.teacherName || selected?.teacherName || 'Faculty'}</p>
                      <p className="text-xs font-medium text-slate-600 truncate">
                        {(detailMeta?.subjectCode || selected?.subjectCode) ? `${detailMeta?.subjectCode || selected?.subjectCode} · ` : ''}
                        {detailMeta?.subject || selected?.subject || department}
                      </p>
                    </div>
                  </div>
                  <span className={`shrink-0 text-[11px] font-bold px-2.5 py-1 rounded-full ${
                    (selected.isClosed || String(selected.status).toLowerCase() === 'closed')
                      ? 'bg-slate-200/80 text-slate-700'
                      : 'bg-[#DCE6CC] text-[#384924]'
                  }`}>
                    {(selected.isClosed || String(selected.status).toLowerCase() === 'closed') ? 'Closed' : 'Active'}
                  </span>
                </div>

                <div>
                  <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    {department} • {year} • {section}
                  </p>
                  <h3 id="director-oversight-modal-title" className="text-xl font-extrabold text-slate-900 tracking-tight mt-1 break-words">
                    {detailMeta?.title}
                  </h3>
                  <p className="text-sm font-medium text-slate-600 leading-relaxed mt-2 whitespace-pre-line">
                    {detailMeta?.description?.trim() || 'No additional instructions were provided for this assignment.'}
                  </p>
                </div>

                <dl className="divide-y divide-black/[0.06] border-y border-black/[0.06] text-xs">
                  <div className="flex justify-between py-2.5 gap-3">
                    <dt className="font-semibold text-slate-600">Created</dt>
                    <dd className="font-bold text-slate-900">{formatDate(detailMeta?.createdAt)}</dd>
                  </div>
                  <div className="flex justify-between py-2.5 gap-3">
                    <dt className="font-semibold text-slate-600">Deadline</dt>
                    <dd className="font-bold text-slate-900">{formatDate(detailMeta?.dueDate)}</dd>
                  </div>
                  <div className="flex justify-between py-2.5 gap-3">
                    <dt className="font-semibold text-slate-600">Maximum Marks</dt>
                    <dd className="font-bold text-slate-900">{formatMarksShort(detailMeta?.maxMarks)}</dd>
                  </div>
                </dl>

                {/* Inline 4-Metric Strip (COMPLETION instead of DONE) */}
                <div className="grid grid-cols-4 divide-x divide-black/[0.08] py-1">
                  <div className="pr-1.5 sm:pr-2 min-w-0">
                    <p className="text-[9px] sm:text-[10px] font-bold uppercase tracking-[0.01em] sm:tracking-wider text-slate-600 truncate">Eligible</p>
                    <p className="text-base sm:text-lg font-extrabold text-slate-900 tabular-nums mt-0.5">{detailEligible}</p>
                  </div>
                  <div className="px-1.5 sm:px-2 min-w-0">
                    <p className="text-[9px] sm:text-[10px] font-bold uppercase tracking-[0.01em] sm:tracking-wider text-slate-600 truncate">Submitted</p>
                    <p className="text-base sm:text-lg font-extrabold text-emerald-700 tabular-nums mt-0.5">{detailSubmitted}</p>
                  </div>
                  <div className="px-1.5 sm:px-2 min-w-0">
                    <p className="text-[9px] sm:text-[10px] font-bold uppercase tracking-[0.01em] sm:tracking-wider text-slate-600 truncate">Pending</p>
                    <p className="text-base sm:text-lg font-extrabold text-[#D67756] tabular-nums mt-0.5">{detailPending}</p>
                  </div>
                  <div className="pl-1.5 sm:pl-2 min-w-0">
                    <p className="text-[9px] sm:text-[10px] font-bold uppercase tracking-[0.01em] sm:tracking-wider text-slate-600 truncate">Completion</p>
                    <p className="text-base sm:text-lg font-extrabold text-slate-900 tabular-nums mt-0.5">
                      {detailPct.hasEligible ? `${detailPct.pct}%` : '—'}
                    </p>
                  </div>
                </div>

                {/* Question Paper PDF (Strictly distinct from student answers) */}
                <div className="pt-1">
                  <p className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">Question Paper</p>
                  {selected.hasFile ? (
                    <div className="bg-white/95 border border-black/[0.06] rounded-xl p-3 flex flex-col gap-2.5">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="w-8 h-8 rounded-lg bg-[#FFF2ED] text-[#D67756] flex items-center justify-center shrink-0">
                          <DocIcon />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-bold text-slate-900 truncate" title={selected.fileName}>
                            {selected.fileName || 'assignment.pdf'}
                          </p>
                          {selected.fileSizeBytes ? (
                            <p className="text-[11px] font-medium text-slate-500">{formatBytes(selected.fileSizeBytes)}</p>
                          ) : null}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={handleLoadQuestionPreview}
                          className="flex-1 h-[33px] text-xs font-bold text-white bg-slate-900 hover:bg-slate-800 px-3 rounded-lg transition-colors cursor-pointer"
                        >
                          {showQuestionPreview ? 'Viewing Paper' : 'Preview'}
                        </button>
                        <button
                          type="button"
                          onClick={handleDownloadQuestion}
                          disabled={questionDownloading}
                          className="h-[33px] text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 px-3.5 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                        >
                          {questionDownloading ? 'Saving...' : 'Download'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="text-xs font-medium text-slate-600 bg-white/70 border border-black/[0.05] rounded-xl px-3.5 py-2.5">
                      No question paper PDF attached.
                    </p>
                  )}
                </div>
              </div>
            </div>

            {/* RIGHT PANEL — Sticky Tabs (Submitted / Pending) OR Question Paper Preview */}
            <div className={`${showQuestionPreview ? 'lg:w-[62%]' : 'lg:w-[56%]'} w-full bg-white flex flex-col lg:min-h-0 lg:flex-1`}>
              <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 flex items-center justify-between gap-2 sm:gap-3 shrink-0">
                {showQuestionPreview ? (
                  <div className="flex items-center gap-2 min-w-0">
                    <button
                      type="button"
                      onClick={() => setShowQuestionPreview(false)}
                      className="text-xs font-bold text-slate-700 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 px-2.5 py-1 rounded-lg transition-colors cursor-pointer shrink-0"
                    >
                      ← Back to Students
                    </button>
                    <span className="text-xs font-bold text-slate-700 truncate" title={selected.fileName}>
                      {selected.fileName || 'assignment.pdf'}
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5 sm:gap-2 flex-nowrap" role="tablist" aria-label="Student submission status">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeSubTab === 'submitted'}
                      onClick={() => setActiveSubTab('submitted')}
                      className={`px-3 sm:px-3.5 py-1.5 rounded-full text-[11px] sm:text-xs font-bold whitespace-nowrap transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D67756]/35 ${
                        activeSubTab === 'submitted'
                          ? 'bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      Submitted ({submittedList.length})
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeSubTab === 'pending'}
                      onClick={() => setActiveSubTab('pending')}
                      className={`px-3 sm:px-3.5 py-1.5 rounded-full text-[11px] sm:text-xs font-bold whitespace-nowrap transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D67756]/35 ${
                        activeSubTab === 'pending'
                          ? 'bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                    >
                      Pending ({pendingList.length})
                    </button>
                  </div>
                )}

                <div className="hidden lg:flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => setIsMaximized((m) => !m)}
                    title={isMaximized ? 'Restore' : 'Maximize'}
                    aria-label={isMaximized ? 'Restore modal' : 'Maximize modal'}
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D67756]/35 transition-colors cursor-pointer"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <rect x="4" y="4" width="16" height="16" rx="2" />
                    </svg>
                  </button>
                  <button
                    ref={closeBtnRef}
                    type="button"
                    onClick={closeModal}
                    title="Close"
                    aria-label="Close modal"
                    className="w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#D67756]/35 transition-colors cursor-pointer [&_svg]:w-4 [&_svg]:h-4"
                  >
                    <Icons.Close />
                  </button>
                </div>
              </div>

              {showQuestionPreview ? (
                <div className="min-h-[420px] lg:min-h-0 flex-1 flex flex-col bg-[#F5F3EC]/40 overflow-hidden">
                  {questionLoading ? (
                    <div className="flex-1 flex items-center justify-center text-xs font-semibold text-slate-600">
                      Loading question paper...
                    </div>
                  ) : questionError ? (
                    <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3">
                      <p className="text-sm font-semibold text-slate-700">{questionError}</p>
                      <button
                        type="button"
                        onClick={() => { revokeQuestionBlob(); void handleLoadQuestionPreview(); }}
                        className="text-xs font-bold text-[#D67756] bg-[#FFF2ED] px-4 py-2 rounded-lg cursor-pointer"
                      >
                        Retry
                      </button>
                    </div>
                  ) : questionBlobUrl ? (
                    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
                      <PdfPreview url={questionBlobUrl} name={selected.fileName || 'assignment.pdf'} />
                    </div>
                  ) : null}
                </div>
              ) : (
                <>
                  <div className="px-4 sm:px-5 py-3 border-b border-slate-100 shrink-0">
                    <input
                      type="search"
                      value={studentSearch}
                      onChange={(e) => setStudentSearch(e.target.value)}
                      placeholder={`Search ${activeSubTab} students by name or roll...`}
                      aria-label="Search students"
                      className="w-full px-3.5 py-2 text-xs font-medium bg-slate-50 border border-slate-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#D67756]/20 focus:border-[#D67756] focus:bg-white transition-all placeholder:text-slate-500"
                    />
                  </div>

                  <div className="flex-1 min-h-[240px] lg:min-h-0 lg:overflow-y-auto px-4 sm:px-5 py-2">
                    {detailLoading ? (
                      <div className="space-y-3 py-4 animate-pulse">
                        {[0, 1, 2, 3].map((idx) => (
                          <div key={idx} className="flex items-center justify-between py-2">
                            <div className="flex items-center gap-3">
                              <div className="w-8 h-8 rounded-full bg-slate-100" />
                              <div className="space-y-1.5">
                                <div className="h-3.5 w-32 bg-slate-100 rounded" />
                                <div className="h-2.5 w-24 bg-slate-50 rounded" />
                              </div>
                            </div>
                            <div className="h-5 w-16 bg-slate-100 rounded-full" />
                          </div>
                        ))}
                      </div>
                    ) : detailError ? (
                      <div className="py-12 text-center space-y-3">
                        <p className="text-sm font-semibold text-slate-700">{detailError}</p>
                        <button
                          type="button"
                          onClick={() => loadDetail(selected)}
                          className="text-xs font-bold text-[#D67756] bg-[#FFF2ED] px-4 py-2 rounded-lg cursor-pointer"
                        >
                          Retry
                        </button>
                      </div>
                    ) : filteredStudents.length === 0 ? (
                      <div className="py-14 text-center">
                        <p className="text-sm font-bold text-slate-700">
                          {studentSearch.trim()
                            ? 'No matching students'
                            : activeSubTab === 'submitted'
                              ? 'No submissions yet'
                              : detailEligible === 0
                                ? 'No eligible students in this section'
                                : 'All eligible students have submitted'}
                        </p>
                      </div>
                    ) : (
                      <ul className="divide-y divide-slate-100">
                        {filteredStudents.map((st) => {
                          const isSubmitted = activeSubTab === 'submitted';
                          const hasGrade = st.grade !== undefined && st.grade !== null;
                          const rollText = String(st.studentRoll || '').trim() || 'Roll unavailable';
                          return (
                            <li key={st.studentUid || st.id} className="py-3 flex items-center justify-between gap-3">
                              <div className="flex items-center gap-3 min-w-0">
                                <div className={`w-8 h-8 rounded-full flex items-center justify-center text-[11px] font-bold shrink-0 ${
                                  isSubmitted ? 'bg-emerald-50 text-emerald-700' : 'bg-slate-100 text-slate-600'
                                }`}>
                                  {getInitials(st.studentName, 'S')}
                                </div>
                                <div className="min-w-0">
                                  <p className="text-sm font-bold text-slate-900 truncate" title={st.studentName}>
                                    {st.studentName || 'Student'}
                                  </p>
                                  <p className="text-[11.5px] font-medium text-slate-500 truncate">
                                    {rollText}
                                    {isSubmitted && st.submittedAt ? ` • ${formatDateTime(st.submittedAt)}` : ''}
                                  </p>
                                </div>
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                {isSubmitted && st.isLate && (
                                  <span className="text-[10.5px] font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700">
                                    Late
                                  </span>
                                )}
                                <span className={`text-[11px] font-bold px-2.5 py-0.5 rounded-full ${
                                  isSubmitted
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : 'bg-[#FFF2ED] text-[#D67756]'
                                }`}>
                                  {isSubmitted
                                    ? (hasGrade ? `Graded ${st.grade}${st.maxMarks ? `/${st.maxMarks}` : ''}` : 'Submitted')
                                    : 'Pending'}
                                </span>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>

                  <div className="px-4 sm:px-5 py-3 border-t border-slate-100 bg-slate-50/70 flex items-center gap-2 text-[11.5px] font-medium text-slate-600 shrink-0">
                    <LockIcon />
                    <span>Individual student answer files remain private to the student and assigned faculty.</span>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
