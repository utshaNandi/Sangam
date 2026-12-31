import { Component, useState, useEffect, useRef } from 'react';
import { Icons } from '../Teacher/Icons';
import PdfPreview from '../Teacher/PdfPreview';
import {
  submitStudentAssignment,
  getStudentSubmissions,
  getStudentAssignments,
  downloadAssignmentPdf,
  downloadSubmissionPdf,
  fetchSubmissionPdfBlob
} from '../../services/storageService.js';
import { createChunkedUploadController } from '../../services/chunkedUploadClient.js';
import { classifyUploadError } from '../../services/uploadErrorMapper.js';
import { UploadProgressBar } from '../../components/UploadProgressBar.jsx';

function formatSubmissionSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function isAssignmentDeadlinePassed(dueDate) {
  if (!dueDate) return false;
  const raw = String(dueDate).trim();
  if (!raw) return false;
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(raw)
    ? new Date(`${raw}T23:59:59.999`)
    : new Date(raw);
  if (Number.isNaN(parsed.getTime())) return false;
  return Date.now() > parsed.getTime();
}

class SubmissionPreviewBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(err) {
    console.error('[StudentAssignments] Preview render failed:', err?.message || err);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="p-8 text-center text-sm text-slate-600">
          Unable to preview this PDF right now. You can still download your submitted file.
        </div>
      );
    }
    return this.props.children;
  }
}

export default function StudentAssignments({ userProfile }) {
  const [expandedId, setExpandedId] = useState(null);
  const [uploadFiles, setUploadFiles] = useState({});
  const [persistedSubmissions, setPersistedSubmissions] = useState({});
  const [resubmittingIds, setResubmittingIds] = useState({});
  const [submittingIds, setSubmittingIds] = useState({});
  const [submissionErrors, setSubmissionErrors] = useState({});
  const [uploadStates, setUploadStates] = useState({}); // per-assignment progress/cancel/retry state
  const uploadControllersRef = useRef({});
  const uploadRunIdsRef = useRef({});
  const uploadSessionsRef = useRef({});
  const [idempotencyKeys, setIdempotencyKeys] = useState({});
  const [cloudAssignments, setCloudAssignments] = useState([]);
  const [downloadingIds, setDownloadingIds] = useState({});
  const [downloadErrors, setDownloadErrors] = useState({});
  const [subDownloadingIds, setSubDownloadingIds] = useState({});
  const [subFileErrors, setSubFileErrors] = useState({});
  const [previewState, setPreviewState] = useState(null); // { submissionId, fileName, assignmentId, blobUrl, loading, error }
  const previewUrlRef = useRef(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);

  const studentId = userProfile?.uid || 'student';
  const section = userProfile?.section || '';

  const closePreview = () => {
    if (previewUrlRef.current) {
      try { URL.revokeObjectURL(previewUrlRef.current); } catch { /* ignore */ }
      previewUrlRef.current = null;
    }
    setPreviewState(null);
  };

  useEffect(() => {
    return () => {
      if (previewUrlRef.current) {
        try { URL.revokeObjectURL(previewUrlRef.current); } catch { /* ignore */ }
        previewUrlRef.current = null;
      }
    };
  }, []);

  // Load persisted submissions and assignments from backend on mount or when user changes
  useEffect(() => {
    let isMounted = true;
    async function loadData() {
      if (!userProfile?.uid) {
        setIsLoading(false);
        return;
      }
      setIsLoading(true);
      setLoadError(null);
      try {
        const [subRes, asgRes] = await Promise.allSettled([
          getStudentSubmissions(),
          getStudentAssignments()
        ]);

        if (isMounted && subRes.status === 'fulfilled' && subRes.value?.success && Array.isArray(subRes.value.submissions)) {
          const map = {};
          subRes.value.submissions.forEach(sub => {
            map[sub.assignmentId] = sub;
          });
          setPersistedSubmissions(map);
        }

        if (isMounted && asgRes.status === 'fulfilled' && asgRes.value?.success && Array.isArray(asgRes.value.assignments)) {
          setCloudAssignments(asgRes.value.assignments);
        } else if (asgRes.status === 'rejected') {
          console.warn('[StudentAssignments] Assignment fetch rejected:', asgRes.reason?.message);
          setLoadError(asgRes.reason?.message || 'Failed to load assignments.');
        }
      } catch (err) {
        console.warn('[StudentAssignments] Data could not be loaded from backend:', err.message);
        if (isMounted) setLoadError(err.message || 'Failed to connect to assignments service.');
      } finally {
        if (isMounted) setIsLoading(false);
      }
    }
    loadData();
    return () => { isMounted = false; };
  }, [userProfile?.uid]);

  // Real backend assignments mapped to presentation structure
  const formattedCloudAssignments = cloudAssignments.map(ca => ({
    id: ca.id,
    title: ca.title,
    className: `${ca.year || ''} • ${ca.department || ''} • ${ca.section || ''}`.replace(/^ • | • $/g, ''),
    subject: ca.subject || `${ca.department || ''} Coursework`.trim() || 'Coursework',
    actualSubject: ca.subject || `${ca.department || ''} Coursework`.trim() || 'Coursework',
    teacher: ca.teacherName || (ca.teacherEmail ? ca.teacherEmail.split('@')[0] : 'Faculty'),
    dueDate: ca.dueDate,
    hasFile: Boolean(ca.hasFile),
    fileName: ca.fileName || 'assignment.pdf',
    fileSizeBytes: ca.fileSizeBytes,
    isBackendAssignment: true
  }));

  const pendingAssignments = formattedCloudAssignments.map(a => {
    const persisted = persistedSubmissions[a.id] || null;
    const isSubmitted = Boolean(persisted);
    const hasPdf = Boolean(a.hasFile);
    const fileName = a.fileName || 'assignment.pdf';
    const fileSize = a.fileSizeBytes || null;
    const isPastDue = isAssignmentDeadlinePassed(a.dueDate);
    const isGraded = Boolean(persisted && (persisted.grade !== undefined && persisted.grade !== null && persisted.grade !== ''));
    const isLocked = Boolean(persisted?.isLocked || persisted?.status === 'graded' || isGraded);

    return {
      id: a.id,
      title: a.title,
      subject: a.className || section || 'Coursework',
      actualSubject: a.actualSubject || a.subject || 'Coursework',
      teacher: a.teacher || 'Faculty',
      dueDate: a.dueDate,
      status: isSubmitted ? 'Submitted' : 'Pending',
      progress: isSubmitted ? 100 : 0,
      hasFile: a.hasFile,
      hasPdf,
      fileName,
      fileSize,
      isBackendAssignment: true,
      persistedSubmission: persisted,
      isSubmitted,
      isCloudBacked: Boolean(persisted?.driveFileId),
      isPastDue,
      isGraded,
      canResubmit: isSubmitted && Boolean(persisted?.driveFileId) && !isPastDue && !isLocked
    };
  });

  const handleDownloadPdf = async (assignment, e) => {
    e.stopPropagation();
    if (downloadingIds[assignment.id]) return;

    setDownloadErrors(prev => ({ ...prev, [assignment.id]: null }));
    setDownloadingIds(prev => ({ ...prev, [assignment.id]: true }));
    try {
      await downloadAssignmentPdf(assignment.id, assignment.fileName);
    } catch (err) {
      console.error('[StudentAssignments] Download PDF error:', err);
      setDownloadErrors(prev => ({
        ...prev,
        [assignment.id]: err.message || 'Failed to download assignment PDF.'
      }));
    } finally {
      setDownloadingIds(prev => ({ ...prev, [assignment.id]: false }));
    }
  };

  const handleDownloadSubmission = async (assignment, e) => {
    e.stopPropagation();
    const sub = assignment.persistedSubmission;
    if (!sub?.id || subDownloadingIds[assignment.id]) return;

    const displayName = sub.originalFileName || sub.fileName || 'submission.pdf';
    setSubFileErrors(prev => ({ ...prev, [assignment.id]: null }));
    setSubDownloadingIds(prev => ({ ...prev, [assignment.id]: true }));
    try {
      await downloadSubmissionPdf(sub.id, displayName);
    } catch (err) {
      console.error('[StudentAssignments] Download submission error:', err);
      setSubFileErrors(prev => ({
        ...prev,
        [assignment.id]: err.message || 'File temporarily unavailable. Please retry.'
      }));
    } finally {
      setSubDownloadingIds(prev => ({ ...prev, [assignment.id]: false }));
    }
  };

  const handlePreviewSubmission = async (assignment, e) => {
    e.stopPropagation();
    const sub = assignment.persistedSubmission;
    if (!sub?.id) return;

    const displayName = sub.originalFileName || sub.fileName || 'submission.pdf';
    if (previewUrlRef.current) {
      try { URL.revokeObjectURL(previewUrlRef.current); } catch { /* ignore */ }
      previewUrlRef.current = null;
    }
    setSubFileErrors(prev => ({ ...prev, [assignment.id]: null }));
    setPreviewState({
      submissionId: sub.id,
      assignmentId: assignment.id,
      fileName: displayName,
      blobUrl: null,
      loading: true,
      error: null
    });

    try {
      const blob = await fetchSubmissionPdfBlob(sub.id);
      const pdfBlob = blob.type && blob.type !== 'application/octet-stream'
        ? blob
        : new Blob([blob], { type: 'application/pdf' });
      const blobUrl = URL.createObjectURL(pdfBlob);
      previewUrlRef.current = blobUrl;
      setPreviewState(prev => (
        prev && prev.submissionId === sub.id
          ? { ...prev, blobUrl, loading: false, error: null }
          : prev
      ));
    } catch (err) {
      console.error('[StudentAssignments] Preview submission error:', err);
      setPreviewState(prev => (
        prev && prev.submissionId === sub.id
          ? { ...prev, loading: false, error: err.message || 'Submitted file is temporarily unavailable.' }
          : prev
      ));
    }
  };

  const handleFileSelect = (assignmentId, e) => {
    if (e.target.files && e.target.files[0]) {
      const picked = e.target.files[0];
      e.target.value = '';
      setUploadFiles(prev => ({
        ...prev,
        [assignmentId]: picked
      }));
      setSubmissionErrors(prev => ({
        ...prev,
        [assignmentId]: null
      }));
      setUploadStates(prev => ({
        ...prev,
        [assignmentId]: { phase: 'file_selected', fileName: picked.name, totalBytes: picked.size, confirmedBytes: 0, percent: 0, error: null, canRetry: false }
      }));
      delete uploadSessionsRef.current[assignmentId];
    }
  };

  const handleCancelUpload = (assignmentId, e) => {
    if (e) e.stopPropagation();
    const ctrl = uploadControllersRef.current[assignmentId];
    if (!ctrl) return;
    setUploadStates(prev => ({
      ...prev,
      [assignmentId]: prev[assignmentId]
        ? { ...prev[assignmentId], phase: 'cancelling', isCancelling: true }
        : prev[assignmentId]
    }));
    ctrl.cancel();
  };

  const handleCancelResubmit = (assignmentId, e) => {
    e.stopPropagation();
    if (submittingIds[assignmentId]) {
      handleCancelUpload(assignmentId, e);
      return;
    }
    setResubmittingIds(prev => ({ ...prev, [assignmentId]: false }));
    setUploadFiles(prev => ({ ...prev, [assignmentId]: null }));
    setSubmissionErrors(prev => ({ ...prev, [assignmentId]: null }));
    setUploadStates(prev => ({ ...prev, [assignmentId]: undefined }));
    setIdempotencyKeys(prev => ({ ...prev, [assignmentId]: null }));
    delete uploadSessionsRef.current[assignmentId];
  };

  const handleSubmit = async (assignmentId, e) => {
    if (e) e.stopPropagation();
    if (submittingIds[assignmentId]) return; // double-click guard
    const file = uploadFiles[assignmentId];
    if (!file) return;

    const runId = (uploadRunIdsRef.current[assignmentId] || 0) + 1;
    uploadRunIdsRef.current[assignmentId] = runId;
    const isCurrent = () => uploadRunIdsRef.current[assignmentId] === runId;

    const controller = createChunkedUploadController();
    uploadControllersRef.current[assignmentId] = controller;

    let key = idempotencyKeys[assignmentId];
    if (!key) {
      key = `sub_${assignmentId}_${studentId}_${Date.now()}`;
      setIdempotencyKeys(prev => ({ ...prev, [assignmentId]: key }));
    }

    const fileKey = `${file.name}:${file.size}:${file.lastModified || 0}`;
    const prevSess = uploadSessionsRef.current[assignmentId];
    const existingSessionId = prevSess && prevSess.fileKey === fileKey ? prevSess.sessionId : null;

    setSubmittingIds(prev => ({ ...prev, [assignmentId]: true }));
    setSubmissionErrors(prev => ({ ...prev, [assignmentId]: null }));
    setUploadStates(prev => ({
      ...prev,
      [assignmentId]: {
        phase: 'initializing',
        fileName: file.name,
        totalBytes: file.size,
        confirmedBytes: existingSessionId ? (prev[assignmentId]?.confirmedBytes || 0) : 0,
        percent: existingSessionId ? Math.min(99, prev[assignmentId]?.percent || 0) : 0,
        indeterminate: false,
        retryAttempt: 0,
        error: null,
        canRetry: false,
        isCancelling: false
      }
    }));

    try {
      const res = await submitStudentAssignment({
        file,
        assignmentId,
        idempotencyKey: key,
        signal: controller.signal,
        existingSessionId,
        onSessionCreated: (sid) => {
          if (!isCurrent()) return;
          controller.setSessionId(sid);
          uploadSessionsRef.current[assignmentId] = { sessionId: sid, fileKey };
        },
        onStatusChange: (phase) => {
          if (!isCurrent() || phase === 'completed') return;
          setUploadStates(prev => {
            const cur = prev[assignmentId] || {};
            if (cur.isCancelling && phase !== 'cancelled') return prev;
            return { ...prev, [assignmentId]: { ...cur, phase } };
          });
        },
        onProgress: (evt) => {
          if (!isCurrent()) return;
          setUploadStates(prev => {
            const cur = prev[assignmentId] || {};
            if (cur.isCancelling && evt?.phase !== 'cancelled') return prev;
            const tot = Number(evt?.totalBytes || file.size || 0);
            const isInd = Boolean(evt?.indeterminate);
            const nextBytes = isInd ? 0 : Math.max(cur.confirmedBytes || 0, Math.min(tot, Number(evt?.confirmedBytes || 0)));
            const nextPct = isInd ? 0 : Math.min(99, Math.max(cur.percent || 0, tot > 0 ? Math.round((nextBytes / tot) * 100) : 0));
            return {
              ...prev,
              [assignmentId]: {
                ...cur,
                totalBytes: tot,
                confirmedBytes: nextBytes,
                percent: nextPct,
                indeterminate: isInd,
                retryAttempt: Number(evt?.retryAttempt || cur.retryAttempt || 0),
                phase: evt?.phase === 'completed' ? 'finalizing' : (evt?.phase || cur.phase)
              }
            };
          });
        }
      });

      if (!isCurrent()) return;

      if (res.success && res.submission) {
        const finishedBeforeCancel = Boolean(res.completedBeforeCancel);
        setPersistedSubmissions(prev => ({
          ...prev,
          [assignmentId]: res.submission
        }));
        setResubmittingIds(prev => ({ ...prev, [assignmentId]: false }));
        setSubFileErrors(prev => ({ ...prev, [assignmentId]: null }));
        setUploadFiles(prev => ({ ...prev, [assignmentId]: null }));
        setIdempotencyKeys(prev => ({ ...prev, [assignmentId]: null }));
        setUploadStates(prev => ({
          ...prev,
          [assignmentId]: {
            phase: finishedBeforeCancel ? 'completed_before_cancel' : 'completed',
            fileName: file.name,
            totalBytes: file.size,
            confirmedBytes: file.size,
            percent: 100
          }
        }));
        delete uploadSessionsRef.current[assignmentId];
      } else {
        throw new Error(res.error || 'Failed to submit assignment response.');
      }
    } catch (err) {
      if (!isCurrent()) return;
      console.error('[StudentAssignments] Submit error:', err);
      const info = classifyUploadError(err);
      if (info.isCancelled || info.category === 'session_expired' || !info.isRetryable) {
        delete uploadSessionsRef.current[assignmentId];
      } else if (err?.sessionId) {
        uploadSessionsRef.current[assignmentId] = { sessionId: err.sessionId, fileKey };
      }
      setUploadStates(prev => ({
        ...prev,
        [assignmentId]: {
          ...(prev[assignmentId] || {}),
          phase: info.isCancelled
            ? 'cancelled'
            : (info.category === 'status_uncertain' ? 'uncertain' : 'failed'),
          isCancelling: false,
          indeterminate: false,
          error: info,
          canRetry: info.isRetryable
        }
      }));
      if (info.isCancelled) {
        setUploadFiles(prev => ({ ...prev, [assignmentId]: null }));
        setIdempotencyKeys(prev => ({ ...prev, [assignmentId]: null }));
        setSubmissionErrors(prev => ({ ...prev, [assignmentId]: null }));
      } else {
        setSubmissionErrors(prev => ({
          ...prev,
          [assignmentId]: info.message
        }));
      }
      // Preserve existing persistedSubmissions[assignmentId]!
    } finally {
      if (isCurrent()) {
        delete uploadControllersRef.current[assignmentId];
        setSubmittingIds(prev => ({ ...prev, [assignmentId]: false }));
      }
    }
  };

  const tree = {};
  pendingAssignments.forEach(a => {
    const t = a.teacher || 'Unknown';
    const s = a.actualSubject || 'Not specified';
    if (!tree[t]) tree[t] = {};
    if (!tree[t][s]) tree[t][s] = [];
    tree[t][s].push(a);
  });

  return (
    <div className="space-y-6 animate-fade-in relative z-10 pb-8">
      {/* Header Area */}
      <div className="bg-white rounded-[24px] border border-slate-200/60 shadow-sm p-5 relative overflow-hidden">
        <div className="absolute top-0 right-0 p-5 opacity-5 pointer-events-none">
          <Icons.Assignments />
        </div>
        <div className="relative z-10">
          <h2 className="text-2xl font-bold text-slate-900 tracking-tight mb-1">
            Assignments
          </h2>
          <p className="text-sm text-slate-600 max-w-2xl">
            Track and submit your coursework.
          </p>
        </div>
      </div>

      <div className="bg-white rounded-[24px] border border-slate-100 shadow-[0_2px_20px_rgba(0,0,0,0.02)] p-7">
        <h3 className="text-xl font-bold text-slate-900 tracking-tight mb-5">All Assignments</h3>
        {isLoading ? (
          <div className="p-12 text-center">
            <div className="inline-block animate-spin rounded-full h-8 w-8 border-2 border-slate-900 border-t-transparent mb-3"></div>
            <p className="text-sm font-medium text-slate-500">Loading assignments...</p>
          </div>
        ) : loadError ? (
          <div className="p-8 text-center bg-rose-50 rounded-2xl border border-rose-200">
            <p className="text-sm font-bold text-rose-700 mb-2">{loadError}</p>
            <p className="text-xs text-rose-500">Please check your network connection or try again.</p>
          </div>
        ) : Object.keys(tree).length === 0 ? (
          <div className="p-12 text-center bg-slate-50 rounded-2xl border border-slate-100">
            <div className="w-12 h-12 rounded-2xl bg-white border border-slate-200 flex items-center justify-center mx-auto mb-3 text-slate-400">
              <Icons.Assignments />
            </div>
            <h4 className="text-base font-bold text-slate-800 mb-1">No Assignments Available</h4>
            <p className="text-sm text-slate-500 max-w-sm mx-auto">
              There are currently no coursework assignments posted for your section ({userProfile?.section || 'your class'}).
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {Object.entries(tree).map(([teacherName, subjects]) => (
            <div key={teacherName} className="space-y-6 pt-2">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center font-bold text-slate-700">
                  {teacherName.charAt(0)}
                </div>
                <h4 className="text-xl font-bold text-slate-900">Teacher: {teacherName}</h4>
              </div>

              <div className="ml-5 border-l-2 border-slate-200 pl-8 space-y-8 relative">
                {Object.entries(subjects).map(([subjectName, assignments]) => (
                  <div key={subjectName} className="relative">
                    <div className="absolute -left-[34px] top-3 w-6 h-0.5 bg-slate-200"></div>

                    <div className="flex items-center gap-2 mb-4">
                      <h5 className="font-bold text-slate-700 text-lg">Subject: {subjectName}</h5>
                    </div>

                    <div className="ml-2 border-l-2 border-slate-100 pl-8 space-y-4 relative">
                      {assignments.map(a => {
                        const isExpanded = expandedId === a.id;
                        const sub = a.persistedSubmission;
                        const isResubmitting = Boolean(resubmittingIds[a.id]);
                        const subDisplayName = sub?.originalFileName || sub?.fileName || 'submission.pdf';
                        const subSizeLabel = formatSubmissionSize(sub?.fileSizeBytes);
                        const subDateLabel = sub?.submittedAt
                          ? new Date(sub.submittedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                          : null;

                        return (
                          <div key={a.id} className="relative">
                             <div className="absolute -left-[34px] top-12 w-6 h-0.5 bg-slate-100"></div>

                             <div
                               onClick={() => setExpandedId(isExpanded ? null : a.id)}
                               className={`flex flex-col p-4 rounded-2xl border transition-all duration-300 cursor-pointer group ${isExpanded ? 'border-theme-primary/30 bg-slate-50' : 'border-slate-100 hover:border-theme-primary/30 hover:bg-theme-bg/30 hover:shadow-[0_4px_20px_rgba(0,0,0,0.04)] hover:-translate-y-1'}`}
                             >
                                <div className="flex flex-col sm:flex-row sm:items-center justify-between">
                                  <div>
                                    <h4 className="font-bold text-slate-900 group-hover:text-theme-primary transition-colors duration-300">{a.title}</h4>
                                    <p className="text-sm text-slate-500 font-medium mt-1">{a.subject} • Due {a.dueDate}</p>
                                    <p className="text-sm text-slate-500 font-medium mt-1">Subject: {a.actualSubject || 'Not specified'}</p>
                                    <p className="text-sm text-slate-500 font-medium mt-1">Teacher: {a.teacher || 'Unknown'}</p>
                                  </div>
                                  <div className="mt-3 sm:mt-0 flex items-center gap-5">
                                    <div className="text-right">
                                      <span className={`inline-block px-3 py-1 rounded-full text-xs font-bold ${
                                        a.status === 'Pending'
                                          ? 'bg-amber-100 text-amber-700'
                                          : a.isCloudBacked
                                          ? 'bg-emerald-100 text-emerald-800'
                                          : 'bg-slate-100 text-slate-700'
                                      }`}>
                                        {a.status === 'Pending' ? 'Pending' : (a.isCloudBacked ? 'Submitted (Drive)' : 'Submitted (Draft)')}
                                      </span>
                                    </div>
                                    <div className="text-right transition-transform duration-300 group-hover:-translate-x-1">
                                      <p className="text-sm font-bold text-slate-900">{a.progress}%</p>
                                      <p className="text-[10px] uppercase font-bold tracking-wider text-slate-400">Completed</p>
                                    </div>
                                    <div className="w-20 h-2.5 bg-slate-100 rounded-full overflow-hidden relative shadow-inner">
                                      <div className="absolute top-0 left-0 h-full bg-theme-primary rounded-full" style={{ width: `${a.progress}%` }}></div>
                                    </div>
                                  </div>
                                </div>

                                {isExpanded && (
                                  <div className="mt-6 pt-6 border-t border-slate-200 grid grid-cols-1 md:grid-cols-2 gap-6" onClick={(e) => e.stopPropagation()}>
                                    <div className="bg-white p-5 rounded-xl border border-slate-100 shadow-sm">
                                      <h5 className="font-bold text-slate-900 mb-3 flex items-center gap-2">
                                        <Icons.Resources /> Assignment PDF
                                      </h5>
                                      {a.hasPdf ? (
                                        <div className="space-y-2">
                                          <div className="flex items-center justify-between bg-slate-50 p-4 rounded-lg border border-slate-100">
                                            <div className="flex items-center gap-3 min-w-0">
                                              <div className="p-2 bg-red-100 text-red-600 rounded-lg shrink-0">
                                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline></svg>
                                              </div>
                                              <div className="min-w-0">
                                                <p className="text-sm font-bold text-slate-700 truncate max-w-[150px]" title={a.fileName}>{a.fileName}</p>
                                                {a.fileSize && (
                                                  <p className="text-xs text-slate-500">{(a.fileSize / 1024 / 1024).toFixed(2)} MB</p>
                                                )}
                                              </div>
                                            </div>
                                            <button
                                              type="button"
                                              disabled={downloadingIds[a.id]}
                                              onClick={(e) => handleDownloadPdf(a, e)}
                                              className={`px-3 py-1.5 bg-theme-primary text-white text-xs font-bold rounded-lg transition-colors flex items-center gap-1.5 shrink-0 ${
                                                downloadingIds[a.id] ? 'opacity-70 cursor-wait' : 'hover:bg-theme-primary/90'
                                              }`}
                                            >
                                              {downloadingIds[a.id] ? (
                                                <>
                                                  <div className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                                                  Downloading...
                                                </>
                                              ) : (
                                                <>
                                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                                                    <polyline points="7 10 12 15 17 10"></polyline>
                                                    <line x1="12" y1="15" x2="12" y2="3"></line>
                                                  </svg>
                                                  Download
                                                </>
                                              )}
                                            </button>
                                          </div>
                                          {downloadErrors[a.id] && (
                                            <p className="text-xs text-red-600 bg-red-50 p-2 rounded border border-red-200">
                                              {downloadErrors[a.id]}
                                            </p>
                                          )}
                                        </div>
                                      ) : (
                                        <div className="text-sm text-slate-500 italic p-4 bg-slate-50 rounded-lg text-center border border-slate-100">
                                          No PDF uploaded by Faculty.
                                        </div>
                                      )}
                                    </div>

                                    <div className="bg-white p-5 rounded-xl border border-slate-100 shadow-sm">
                                      <h5 className="font-bold text-slate-900 mb-3 flex items-center gap-2">
                                        <Icons.Assignments /> {a.isSubmitted && !isResubmitting ? 'Submitted Answer' : 'Submit Answer'}
                                      </h5>
                                      {a.isSubmitted && !isResubmitting ? (
                                        a.isCloudBacked ? (
                                          <div className="space-y-3">
                                            <div className="bg-slate-50 p-4 rounded-lg border border-slate-100 space-y-3">
                                              <div className="flex items-center gap-3 min-w-0">
                                                <div className="p-2 bg-red-100 text-red-600 rounded-lg shrink-0">
                                                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline><line x1="16" y1="13" x2="8" y2="13"></line><line x1="16" y1="17" x2="8" y2="17"></line><polyline points="10 9 9 9 8 9"></polyline></svg>
                                                </div>
                                                <div className="min-w-0 flex-1">
                                                  <p className="text-sm font-bold text-slate-700 truncate" title={subDisplayName}>
                                                    {subDisplayName}
                                                  </p>
                                                  <p className="text-xs text-slate-500">
                                                    {subSizeLabel ? `${subSizeLabel}` : 'PDF'}
                                                    {subDateLabel ? ` • ${subDateLabel}` : ''}
                                                  </p>
                                                </div>
                                              </div>
                                              <div className="flex flex-wrap items-center gap-2">
                                                <button
                                                  type="button"
                                                  onClick={(e) => handlePreviewSubmission(a, e)}
                                                  className="px-3 py-1.5 bg-white text-slate-700 border border-slate-200 text-xs font-bold rounded-lg transition-colors hover:bg-slate-100"
                                                >
                                                  Preview
                                                </button>
                                                <button
                                                  type="button"
                                                  disabled={subDownloadingIds[a.id]}
                                                  onClick={(e) => handleDownloadSubmission(a, e)}
                                                  className={`px-3 py-1.5 bg-theme-primary text-white text-xs font-bold rounded-lg transition-colors flex items-center gap-1.5 ${
                                                    subDownloadingIds[a.id] ? 'opacity-70 cursor-wait' : 'hover:bg-theme-primary/90'
                                                  }`}
                                                >
                                                  {subDownloadingIds[a.id] ? (
                                                    <>
                                                      <div className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                                                      Saving...
                                                    </>
                                                  ) : (
                                                    'Download'
                                                  )}
                                                </button>
                                              </div>
                                            </div>

                                            <div className="flex items-center justify-between gap-2 flex-wrap">
                                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                                                Submitted • Google Drive
                                              </span>
                                              {a.canResubmit ? (
                                                <button
                                                  type="button"
                                                  onClick={(e) => {
                                                    e.stopPropagation();
                                                    setResubmittingIds(prev => ({ ...prev, [a.id]: true }));
                                                    setSubmissionErrors(prev => ({ ...prev, [a.id]: null }));
                                                  }}
                                                  className="text-xs font-semibold text-theme-primary hover:underline"
                                                >
                                                  Resubmit Answer
                                                </button>
                                              ) : a.isPastDue ? (
                                                <span className="text-[11px] font-medium text-slate-400">Deadline passed</span>
                                              ) : a.isGraded ? (
                                                <span className="text-[11px] font-medium text-slate-500">Grade: {sub.grade}</span>
                                              ) : null}
                                            </div>

                                            {sub?.feedback && (
                                              <p className="text-xs text-slate-600 bg-slate-50 p-2.5 rounded-lg border border-slate-100">
                                                <span className="font-semibold text-slate-700">Feedback:</span> {sub.feedback}
                                              </p>
                                            )}

                                            {subFileErrors[a.id] && (
                                              <div className="text-xs text-red-600 bg-red-50 p-2.5 rounded-lg border border-red-200 flex items-center justify-between gap-2">
                                                <span>{subFileErrors[a.id]}</span>
                                                <button
                                                  type="button"
                                                  onClick={(e) => handleDownloadSubmission(a, e)}
                                                  className="font-bold underline shrink-0"
                                                >
                                                  Retry
                                                </button>
                                              </div>
                                            )}
                                          </div>
                                        ) : (
                                          <div className="p-4 bg-slate-50 text-slate-700 rounded-lg border border-slate-200">
                                            <div className="flex items-start gap-3">
                                              <svg className="w-5 h-5 text-slate-500 flex-shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path>
                                                <polyline points="22 4 12 14.01 9 11.01"></polyline>
                                              </svg>
                                              <div>
                                                <div className="flex items-center gap-2">
                                                  <p className="text-sm font-bold text-slate-800">Answer Submitted (Local Draft)</p>
                                                  <span className="inline-block px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200 text-slate-700">
                                                    Local Draft
                                                  </span>
                                                </div>
                                                <p className="text-xs text-slate-500 mt-1">Response saved in browser memory only.</p>
                                              </div>
                                            </div>
                                          </div>
                                        )
                                      ) : (
                                        <div className="space-y-4">
                                          {submissionErrors[a.id] && uploadStates[a.id]?.phase !== 'failed' && (
                                            <div className="p-3 bg-red-50 text-red-700 rounded-lg border border-red-200 text-xs flex items-start gap-2">
                                              <svg className="w-4 h-4 text-red-500 flex-shrink-0 mt-0.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
                                              <div>
                                                <p className="font-bold">Submission Failed</p>
                                                <p className="mt-0.5">{submissionErrors[a.id]}</p>
                                              </div>
                                            </div>
                                          )}

                                          <UploadProgressBar
                                            state={uploadStates[a.id]}
                                            onCancel={(e) => handleCancelUpload(a.id, e)}
                                            onRetry={(e) => handleSubmit(a.id, e)}
                                            variant="slate"
                                            compact
                                          />

                                          <div className="border-2 border-dashed border-slate-200 rounded-lg p-4 text-center hover:border-theme-primary/50 transition-colors bg-slate-50/50">
                                            <input
                                              type="file"
                                              accept=".pdf,application/pdf"
                                              disabled={submittingIds[a.id]}
                                              onChange={(e) => handleFileSelect(a.id, e)}
                                              className="hidden"
                                              id={`upload-${a.id}`}
                                            />
                                            <label htmlFor={`upload-${a.id}`} className={`flex flex-col items-center gap-2 ${submittingIds[a.id] ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}>
                                              <div className="w-8 h-8 rounded-full bg-theme-primary/10 text-theme-primary flex items-center justify-center">
                                                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line></svg>
                                              </div>
                                              <span className="text-sm font-bold text-theme-primary truncate max-w-[220px]">
                                                {uploadFiles[a.id] ? uploadFiles[a.id].name : 'Select PDF Answer'}
                                              </span>
                                              <span className="text-[11px] text-slate-400">PDF document up to 50 MB</span>
                                            </label>
                                          </div>

                                          <div className="flex items-center gap-2">
                                            {isResubmitting && (
                                              <button
                                                type="button"
                                                disabled={submittingIds[a.id]}
                                                onClick={(e) => handleCancelResubmit(a.id, e)}
                                                className="px-4 py-2.5 rounded-xl font-bold text-sm border border-slate-200 text-slate-700 bg-white hover:bg-slate-50 transition-colors disabled:opacity-50"
                                              >
                                                Cancel
                                              </button>
                                            )}
                                            <button
                                              onClick={(e) => handleSubmit(a.id, e)}
                                              disabled={!uploadFiles[a.id] || submittingIds[a.id]}
                                              className={`flex-1 py-2.5 rounded-xl font-bold text-sm transition-all flex items-center justify-center gap-2 ${
                                                submittingIds[a.id]
                                                  ? 'bg-theme-primary/70 text-white cursor-wait'
                                                  : uploadFiles[a.id]
                                                  ? 'bg-theme-primary text-white shadow-md hover:shadow-lg hover:bg-theme-primary/90'
                                                  : 'bg-slate-100 text-slate-400 cursor-not-allowed'
                                              }`}
                                            >
                                              {submittingIds[a.id] ? (
                                                <>
                                                  <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
                                                  Uploading to Google Drive...
                                                </>
                                              ) : (
                                                isResubmitting ? 'Replace Answer' : 'Submit Answer'
                                              )}
                                            </button>
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                )}
                             </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
        )}
      </div>

      {previewState && (
        <div
          className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
          onClick={closePreview}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-4xl h-[85vh] max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-b border-slate-200">
              <p className="text-sm font-bold text-slate-900 truncate">{previewState.fileName}</p>
              <button
                type="button"
                aria-label="Close preview"
                onClick={closePreview}
                className="px-3 py-1.5 text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors shrink-0"
              >
                Close
              </button>
            </div>
            <div className="flex-1 overflow-auto bg-slate-50 p-4 h-[72vh] flex flex-col">
              {previewState.loading ? (
                <div className="h-full min-h-[320px] flex flex-col items-center justify-center text-slate-500 text-sm">
                  <div className="w-7 h-7 border-2 border-slate-900 border-t-transparent rounded-full animate-spin mb-3"></div>
                  Loading PDF preview...
                </div>
              ) : previewState.error ? (
                <div className="h-full min-h-[320px] flex flex-col items-center justify-center text-center p-6">
                  <p className="text-sm font-bold text-rose-700 mb-1">Preview Unavailable</p>
                  <p className="text-xs text-slate-600 mb-4">{previewState.error}</p>
                  <button
                    type="button"
                    onClick={closePreview}
                    className="px-4 py-2 text-xs font-bold bg-theme-primary text-white rounded-lg"
                  >
                    Close
                  </button>
                </div>
              ) : previewState.blobUrl ? (
                <SubmissionPreviewBoundary>
                  <PdfPreview url={previewState.blobUrl} name={previewState.fileName} />
                </SubmissionPreviewBoundary>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
