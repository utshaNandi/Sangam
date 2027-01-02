import { useState, useEffect, useRef, useCallback } from 'react';
import { fetchMyAssignedSubjects } from '../../services/subjectService';
import { ensureMySubjectFolders } from '../../services/subjectService';
import {
  browseDriveTree,
  createDriveFolder,
  uploadDriveFile,
  MAX_STUDY_MATERIAL_FILE_SIZE
} from '../../services/studyMaterialService';
import {
  renameDriveFolder,
  moveDriveFolder,
  trashDriveFolder,
  renameDriveFile,
  moveDriveFile,
  trashDriveFile
} from '../../services/driveFileManagementService';
import FacultyCourseworkContainer from '../../components/FacultyCourseworkContainer';
import DriveImportModal from '../../components/DriveImportModal';
import {
  fetchDriveImportConfig,
  fetchMockPersonalDriveFiles,
  validateDriveImportSelection,
  copyDriveFileIntoCoursework,
  generateImportOperationId,
  openOfficialGooglePicker
} from '../../services/driveImportService';
import { getStorageStatus } from '../../services/storageService';
import { useUploadTracker } from '../../hooks/useUploadTracker';
import { classifyUploadError } from '../../services/uploadErrorMapper';
import { mapDriveConnectionError, normalizeStorageConnectionState } from '../../utils/driveConnectionErrors';
import {
  getAuthorizedSectionsForSubject,
  getFilePublicationsList,
  buildStudyMaterialHandoffPayload
} from '../../utils/studyMaterialHandoff';
import { createDriveAutoSyncScheduler, createLatestRequestGuard } from '../../utils/driveRefreshCoordinator';
import { handleSubjectPillSelection } from '../../utils/subjectFolderSelection';

export default function FacultyDriveView({
  userProfile,
  allocations = [],
  onNavigate,
  refreshVersion = 0,
  isActive = true
}) {
  const [assignedSubjects, setAssignedSubjects] = useState([]);
  const [selectedSubjectId, setSelectedSubjectId] = useState('');
  const [driveTree, setDriveTree] = useState({ rootFolderId: null, folders: [], files: [] });
  const [currentFolderId, setCurrentFolderId] = useState(null);
  const [driveStatus, setDriveStatus] = useState(null);

  // Loading states
  const [isLoadingSubjects, setIsLoadingSubjects] = useState(true);
  const [isLoadingFiles, setIsLoadingFiles] = useState(false);
  const [isUploading, setIsUploading] = useState(false);

  // Feedback states
  const [uploadError, setUploadError] = useState(null);
  const [uploadSuccess, setUploadSuccess] = useState(null);
  const [viewError, setViewError] = useState(null);

  // Upload progress / cancel / retry state
  const uploadTracker = useUploadTracker();
  const lastUploadRef = useRef(null);
  const driveRequestGuardRef = useRef(createLatestRequestGuard());
  const autoSyncRef = useRef(null);
  const ensureSubjectAttemptRef = useRef(new Set());
  const isEnsuringSubjectRef = useRef(false);
  const subjectClickGuardRef = useRef(createLatestRequestGuard());
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  const isActiveRef = useRef(isActive);
  const prevIsActiveRef = useRef(isActive);
  const isConnectedRef = useRef(false);
  const activeUidRef = useRef(userProfile?.uid || null);
  const currentUid = userProfile?.uid || null;

  useEffect(() => {
    isActiveRef.current = isActive;
  }, [isActive]);

  useEffect(() => {
    isConnectedRef.current = Boolean(driveStatus?.connected !== false);
  }, [driveStatus?.connected]);

  // Handoff modal state
  const [selectedFileForHandoff, setSelectedFileForHandoff] = useState(null);
  const [handoffSubjectId, setHandoffSubjectId] = useState('');
  const [handoffSection, setHandoffSection] = useState('');
  const [handoffPubId, setHandoffPubId] = useState('');
  const [handoffError, setHandoffError] = useState('');

  // Phase 11D Google Picker import modal state
  const [importState, setImportState] = useState({ open: false });
  const importCancelRef = useRef(false);
  const importOpIdRef = useRef('');
  const pickerActiveRef = useRef(false);
  const importAttemptIdRef = useRef(0);

  useEffect(() => {
    return () => {
      importAttemptIdRef.current += 1;
      pickerActiveRef.current = false;
    };
  }, []);

  const activeFolderObj = currentFolderId
    ? (driveTree.folders || []).find((f) => f.id === currentFolderId)
    : null;
  const activeDestName = activeFolderObj ? activeFolderObj.name : 'Sangam coursework';

  const closeImportModal = () => {
    importAttemptIdRef.current += 1;
    importCancelRef.current = true;
    pickerActiveRef.current = false;
    setImportState({ open: false });
  };

  const handleOpenImportFromDrive = async () => {
    if (pickerActiveRef.current) return;
    const attemptId = ++importAttemptIdRef.current;
    importCancelRef.current = false;
    setUploadError(null);
    setUploadSuccess(null);
    setImportState({ open: true, step: 'loading', isMockDemo: false });
    try {
      const config = await fetchDriveImportConfig();
      if (importAttemptIdRef.current !== attemptId) return;
      if (!config?.driveConnected) {
        setImportState({
          open: true,
          step: 'error',
          isMockDemo: Boolean(config?.isMockDemo),
          error: 'Google Drive is not connected. Connect your account in Settings before importing.'
        });
        return;
      }

      if (config.isMockDemo) {
        const mockData = await fetchMockPersonalDriveFiles();
        if (importAttemptIdRef.current !== attemptId) return;
        setImportState({
          open: true,
          step: 'mock_picker',
          isMockDemo: true,
          config,
          mockFiles: mockData.files || [],
          selectedIds: [],
          validating: false,
          error: ''
        });
        return;
      }

      if (!config.configured) {
        setImportState({
          open: true,
          step: 'error',
          isMockDemo: false,
          error: config.message || 'Google Picker is not configured in this environment.'
        });
        return;
      }

      pickerActiveRef.current = true;
      const picked = await openOfficialGooglePicker(config, {
        onPickerShown: () => {
          // Automatically dismiss the loading overlay before Google Picker appears,
          // without flipping importCancelRef or invalidating this active attempt.
          if (importAttemptIdRef.current === attemptId) {
            setImportState({ open: false });
          }
        }
      });
      pickerActiveRef.current = false;
      if (importAttemptIdRef.current !== attemptId) return;
      if (picked.cancelled || !picked.files?.length) {
        setImportState({ open: false });
        return;
      }
      setImportState({ open: true, step: 'loading', isMockDemo: false });
      const validation = await validateDriveImportSelection({
        sourceFileIds: picked.files.map((f) => f.id),
        destinationFolderId: currentFolderId || driveTree.rootFolderId || null
      });
      if (importAttemptIdRef.current !== attemptId) return;
      importOpIdRef.current = generateImportOperationId();
      setImportState({
        open: true,
        step: 'confirm',
        isMockDemo: false,
        config,
        validFiles: validation.valid || [],
        rejectedFiles: validation.rejected || []
      });
    } catch (err) {
      pickerActiveRef.current = false;
      if (importAttemptIdRef.current !== attemptId) return;
      setImportState({
        open: true,
        step: 'error',
        isMockDemo: false,
        error: err?.message || 'Unable to open Google Drive Picker.'
      });
    }
  };

  const handleToggleMockSelect = (fileId) => {
    setImportState((prev) => {
      const cur = prev.selectedIds || [];
      const next = cur.includes(fileId) ? cur.filter((id) => id !== fileId) : [...cur, fileId];
      return { ...prev, selectedIds: next, error: '' };
    });
  };

  const handleConfirmMockSelection = async () => {
    const selectedIds = importState.selectedIds || [];
    if (selectedIds.length === 0) return;
    setImportState((prev) => ({ ...prev, validating: true, error: '' }));
    try {
      const validation = await validateDriveImportSelection({
        sourceFileIds: selectedIds,
        destinationFolderId: currentFolderId || driveTree.rootFolderId || null
      });
      importOpIdRef.current = generateImportOperationId();
      setImportState((prev) => ({
        ...prev,
        step: 'confirm',
        validating: false,
        validFiles: validation.valid || [],
        rejectedFiles: validation.rejected || []
      }));
    } catch (err) {
      setImportState((prev) => ({
        ...prev,
        validating: false,
        error: err?.message || 'Could not validate selected files.'
      }));
    }
  };

  const handleConfirmImport = async () => {
    const validFiles = importState.validFiles || [];
    const rejectedFiles = importState.rejectedFiles || [];
    if (validFiles.length === 0) return;
    const config = importState.config || {};
    const opId = importOpIdRef.current || generateImportOperationId();
    const destId = currentFolderId || driveTree.rootFolderId || null;
    importCancelRef.current = false;

    const initialItems = validFiles.map((f) => ({
      sourceFileId: f.sourceFileId,
      name: f.name,
      status: 'pending',
      note: ''
    }));
    setImportState((prev) => ({
      ...prev,
      step: 'progress',
      items: initialItems,
      summaryMessage: '',
      hasFailures: false
    }));

    let importedCount = 0;
    let renamedCount = 0;
    let dupCount = 0;
    let failedCount = 0;
    let cancelledCount = 0;

    for (let i = 0; i < validFiles.length; i++) {
      const f = validFiles[i];
      if (importCancelRef.current) {
        cancelledCount++;
        setImportState((prev) => ({
          ...prev,
          items: (prev.items || []).map((it) =>
            it.sourceFileId === f.sourceFileId ? { ...it, status: 'cancelled', note: 'Cancelled before copy started.' } : it
          )
        }));
        continue;
      }

      setImportState((prev) => ({
        ...prev,
        items: (prev.items || []).map((it) =>
          it.sourceFileId === f.sourceFileId ? { ...it, status: 'copying', note: 'Creating independent copy…' } : it
        )
      }));

      try {
        const res = await copyDriveFileIntoCoursework({
          sourceFileId: f.sourceFileId,
          destinationFolderId: destId,
          operationId: `${opId}_${i}`,
          conflictStrategy: 'suffix',
          expectedGoogleAccountId: config.googleAccountId || null,
          expectedConnectionGeneration: config.connectionGeneration ?? null
        });
        importedCount++;
        if (res.renamedDueToConflict) renamedCount++;
        if (res.duplicatePrevented) dupCount++;
        const note = res.duplicatePrevented
          ? 'Already imported (duplicate prevented).'
          : res.renamedDueToConflict
            ? `Saved as "${res.file?.name}" (name conflict avoided).`
            : 'Saved as private draft (independent copy).';
        setImportState((prev) => ({
          ...prev,
          items: (prev.items || []).map((it) =>
            it.sourceFileId === f.sourceFileId ? { ...it, status: 'imported', name: res.file?.name || it.name, note } : it
          )
        }));
      } catch (err) {
        failedCount++;
        setImportState((prev) => ({
          ...prev,
          items: (prev.items || []).map((it) =>
            it.sourceFileId === f.sourceFileId ? { ...it, status: 'failed', note: err?.message || 'Copy failed.' } : it
          )
        }));
      }
    }

    if (importedCount > 0) {
      await loadDriveTree();
    }

    const parts = [];
    if (importedCount > 0) parts.push(`Imported ${importedCount} independent ${importedCount === 1 ? 'copy' : 'copies'}`);
    if (renamedCount > 0) parts.push(`${renamedCount} renamed to avoid overwrite`);
    if (dupCount > 0) parts.push(`${dupCount} duplicate prevented`);
    if (rejectedFiles.length > 0) parts.push(`${rejectedFiles.length} rejected during validation`);
    if (failedCount > 0) parts.push(`${failedCount} failed`);
    if (cancelledCount > 0) parts.push(`${cancelledCount} cancelled`);
    const summaryMessage = `${parts.join('; ')}.`;

    setImportState((prev) => ({
      ...prev,
      step: 'summary',
      summaryMessage,
      hasFailures: failedCount > 0 || rejectedFiles.length > 0 || cancelledCount > 0
    }));
    if (importedCount > 0 && failedCount === 0 && rejectedFiles.length === 0 && cancelledCount === 0) {
      setUploadSuccess(summaryMessage);
    } else if (importedCount > 0 || failedCount > 0) {
      setUploadError(summaryMessage);
    }
  };

  const handleCancelRemainingImports = () => {
    importCancelRef.current = true;
  };

  // 1. Initial Load: Storage Status & Assigned Subjects
  useEffect(() => {
    let isMounted = true;

    async function initializeView() {
      setIsLoadingSubjects(true);
      setViewError(null);

      // Check Google Drive status (authoritative 5-state normalization)
      try {
        const status = await getStorageStatus();
        const norm = normalizeStorageConnectionState(status);
        if (isMounted) setDriveStatus({ ...(status || {}), connected: norm.isConnected, connectionState: norm.state, statusLabel: norm.label, errorMessage: norm.message });
      } catch (err) {
        const norm = normalizeStorageConnectionState(null, err);
        if (isMounted) setDriveStatus({ connected: false, connectionState: norm.state, statusLabel: norm.label, errorMessage: norm.message });
      }

      // Fetch teacher assigned subjects
      try {
        const assignments = await fetchMyAssignedSubjects();
        if (isMounted) {
          // Normalize and deduplicate by subjectId
          const uniqueSubjects = [];
          const seenIds = new Set();

          for (const a of assignments) {
            const sid = a.subjectId || a.id;
            if (sid && !seenIds.has(sid) && a.active !== false) {
              seenIds.add(sid);
              uniqueSubjects.push({
                id: sid,
                name: a.subjectName || a.name || 'Untitled Subject',
                code: a.subjectCode || a.code || '',
                department: a.department || '',
                year: a.year || '',
                driveFolderId: a.driveFolderId || null
              });
            }
          }

          setAssignedSubjects(uniqueSubjects);
          // Do NOT auto-select the first subject: Sidebar -> Drive opens on Sangam coursework root by default.
          // Subject pills act as shortcuts into their respective folders.
        }
      } catch (err) {
        if (isMounted) {
          console.warn('[FacultyDriveView] Failed to load subjects:', err.message);
          setViewError(err.message || 'Failed to load assigned subjects.');
        }
      } finally {
        if (isMounted) setIsLoadingSubjects(false);
      }
    }

    initializeView();

    return () => {
      isMounted = false;
    };
  }, [userProfile?.uid]);

  // 2. Load unified shared Google Drive coursework tree (same IDs as Study Material -> My Drive)
  const loadDriveTree = useCallback(async ({ silent = false } = {}) => {
    const requestUid = currentUid;
    if (!requestUid) {
      setDriveTree({ rootFolderId: null, folders: [], files: [] });
      setCurrentFolderId(null);
      return;
    }
    const requestId = driveRequestGuardRef.current.nextId();
    const isLatestDriveRequest = () =>
      driveRequestGuardRef.current.isLatest(requestId) &&
      activeUidRef.current === requestUid;
    if (!silent) {
      setIsLoadingFiles(true);
      setViewError(null);
    }
    try {
      const data = await browseDriveTree();
      if (!isLatestDriveRequest()) return;
      if (data?.connected === false) {
        setDriveStatus((prev) => ({ ...(prev || {}), connected: false }));
        setDriveTree({ rootFolderId: null, folders: [], files: [] });
        setCurrentFolderId(null);
        setViewError('Google Drive is not connected. Please connect your Google account in Settings to access your coursework folders.');
      } else {
        const nextFolders = Array.isArray(data?.folders) ? data.folders : [];
        const nextFiles = Array.isArray(data?.files) ? data.files : [];
        setDriveTree({ rootFolderId: data?.rootFolderId || null, folders: nextFolders, files: nextFiles });
        setDriveStatus((prev) => ({ ...(prev || {}), connected: true }));
        setCurrentFolderId((prevId) => {
          if (prevId && nextFolders.some((f) => f.id === prevId)) return prevId;
          return null;
        });
        if (silent) {
          setViewError(null);
        }
        autoSyncRef.current?.markManualSyncCompleted();
      }
    } catch (err) {
      if (!isLatestDriveRequest()) return;
      console.warn('[FacultyDriveView] Error loading Drive tree:', err.message);
      if (err.statusCode === 424 || err.code === 'DRIVE_NOT_CONNECTED') {
        setDriveStatus((prev) => ({ ...(prev || {}), connected: false }));
        setDriveTree({ rootFolderId: null, folders: [], files: [] });
        setCurrentFolderId(null);
        setViewError('Google Drive is not connected. Please connect your Google account in Settings to access your coursework folders.');
      } else if (!silent) {
        setViewError(err.message || 'Failed to load files from Google Drive.');
        setDriveTree({ rootFolderId: null, folders: [], files: [] });
      }
      // On silent background refresh errors, preserve existing displayed Drive data
    } finally {
      if (!silent && isLatestDriveRequest()) {
        setIsLoadingFiles(false);
      }
    }
  }, [currentUid]);

  // Account isolation + initial & mutation-aware refresh (routed through scheduler to prevent dup requests)
  useEffect(() => {
    const uid = currentUid;
    if (activeUidRef.current !== uid) {
      activeUidRef.current = uid;
      driveRequestGuardRef.current.reset();
      ensureSubjectAttemptRef.current.clear();
      isEnsuringSubjectRef.current = false;
      subjectClickGuardRef.current.reset();
      autoSyncRef.current?.dispose();
      setDriveTree({ rootFolderId: null, folders: [], files: [] });
      setCurrentFolderId(null);
      setViewError(null);
    }
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled || !uid) return;
      if (autoSyncRef.current) {
        void autoSyncRef.current.requestSync({
          reason: refreshVersion > 0 ? 'mutation_return' : 'initial',
          immediate: true,
          silent: false
        });
      } else {
        void loadDriveTree({ silent: false });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [currentUid, refreshVersion, loadDriveTree]);

  // Event-driven external Drive sync (visibilitychange, focus, online recovery)
  // Bounded cooldown + debounce + trailing refresh; zero polling; full cleanup on unmount/logout.
  useEffect(() => {
    if (!currentUid || typeof window === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }
    const scheduler = createDriveAutoSyncScheduler({
      debounceMs: 300,
      cooldownMs: 15000,
      canSync: () =>
        Boolean(activeUidRef.current) &&
        isActiveRef.current &&
        isConnectedRef.current &&
        document.visibilityState === 'visible',
      runRefresh: async ({ silent }) => {
        await loadDriveTree({ silent });
      }
    });
    autoSyncRef.current = scheduler;

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        scheduler.requestSync({ reason: 'visibility' });
      }
    };
    const onWindowFocus = () => {
      scheduler.requestSync({ reason: 'focus' });
    };
    const onOnline = () => {
      scheduler.requestSync({ reason: 'online' });
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('online', onOnline);

    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('online', onOnline);
      scheduler.dispose();
      if (autoSyncRef.current === scheduler) {
        autoSyncRef.current = null;
      }
    };
  }, [currentUid, loadDriveTree]);

  // Trigger cooldown-gated silent sync only on inactive -> active tab transitions
  useEffect(() => {
    const wasActive = prevIsActiveRef.current;
    prevIsActiveRef.current = isActive;
    if (!wasActive && isActive && isConnectedRef.current) {
      autoSyncRef.current?.requestSync({ reason: 'tab_return' });
    }
  }, [isActive]);

  const resolveSubjectFolderId = (sub) => {
    if (!sub) return null;
    if (sub.driveFolderId && driveTree.folders.some((f) => f.id === sub.driveFolderId)) {
      return sub.driveFolderId;
    }
    const match = driveTree.folders.find((f) => f.subjectId && f.subjectId === sub.id);
    return match ? match.id : null;
  };

  const resolveAncestorSubject = (folderId) => {
    const byId = new Map(driveTree.folders.map((f) => [f.id, f]));
    let cur = folderId ? byId.get(folderId) : null;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.subjectId) {
        return assignedSubjects.find((s) => s.id === cur.subjectId) || null;
      }
      cur = cur.parent ? byId.get(cur.parent) : null;
    }
    return null;
  };

  // 3. Handle PDF Upload (root, subject folder, or custom nested folder)
  const runDriveUpload = async (file, parentId = null, { resume = false } = {}) => {
    if (!file || isUploading || uploadTracker.isActive) return;

    setUploadError(null);
    setUploadSuccess(null);
    lastUploadRef.current = { file, parentId };
    setIsUploading(true);

    const outcome = await uploadTracker.run({
      file,
      resume,
      executor: ({ signal, onProgress, onStatusChange, existingSessionId, onSessionCreated }) =>
        uploadDriveFile({
          file,
          parentId: parentId || null,
          signal,
          onProgress,
          onStatusChange,
          existingSessionId,
          onSessionCreated
        })
    });

    setIsUploading(false);
    if (outcome?.ignored) return;

    if (outcome?.ok) {
      const uploaded = outcome.result;
      setUploadSuccess(
        outcome.completedBeforeCancel
          ? `Upload already completed — "${uploaded?.name || file.name}" was saved to your private Google Drive folder before cancellation reached the server.`
          : `"${uploaded?.name || file.name}" uploaded to your private Google Drive folder. It remains unpublished to students.`
      );
      lastUploadRef.current = null;
      await loadDriveTree();
    } else if (outcome?.info) {
      if (outcome.info.requiresGoogleReconnect) {
        setDriveStatus((prev) => ({ ...(prev || {}), connected: false }));
      }
      if (!outcome.info.isCancelled) {
        setUploadError(outcome.info.message);
      }
    }
  };

  const handleUploadPdf = async (file, targetParentId = currentFolderId) => {
    if (!file) return;
    setUploadError(null);
    setUploadSuccess(null);
    const fileName = file.name || '';
    if (!fileName.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
      setUploadError('Only PDF files (.pdf) are supported via Upload PDF.');
      return;
    }
    if (file.size === 0) {
      setUploadError(classifyUploadError({ code: 'EMPTY_FILE' }).message);
      return;
    }
    if (file.size > MAX_STUDY_MATERIAL_FILE_SIZE) {
      setUploadError(`File size (${(file.size / (1024 * 1024)).toFixed(1)} MiB) exceeds the maximum allowed limit of 50 MiB.`);
      return;
    }
    await runDriveUpload(file, targetParentId, { resume: false });
  };

  const handleUploadLocalFolder = async (validFiles, targetParentId = currentFolderId, rejected = []) => {
    setUploadError(null);
    setUploadSuccess(null);
    if (!validFiles.length) {
      setUploadError(rejected.length > 0 ? `No supported files in selected folder. Skipped: ${rejected.slice(0, 3).join('; ')}` : 'Selected folder contains no files.');
      return;
    }
    setIsUploading(true);
    let added = 0;
    const failed = [...rejected];
    try {
      for (const file of validFiles) {
        try {
          await uploadDriveFile({
            file,
            parentId: targetParentId || null,
            relativePath: file.webkitRelativePath || ''
          });
          added++;
        } catch (err) {
          failed.push(`${file.webkitRelativePath || file.name} (${err?.message || 'upload failed'})`);
        }
      }
      await loadDriveTree();
      if (failed.length > 0) {
        setUploadError(`Uploaded ${added} file(s); ${failed.length} skipped/failed: ${failed.slice(0, 3).join('; ')}`);
      } else {
        setUploadSuccess(`Uploaded local folder (${added} file${added === 1 ? '' : 's'}). All files remain private drafts.`);
      }
    } finally {
      setIsUploading(false);
    }
  };

  const handleRetryUpload = async () => {
    const last = lastUploadRef.current;
    if (!last?.file) return;
    await runDriveUpload(last.file, last.parentId || null, { resume: true });
  };

  const handleCreateFolder = async (name, parentId) => {
    setUploadError(null);
    setUploadSuccess(null);
    await createDriveFolder({ name, parentId: parentId || null });
    await loadDriveTree();
    setUploadSuccess(`Created custom folder "${name}".`);
  };

  const handleRenameFolder = async (folderId, name) => {
    setUploadError(null);
    setUploadSuccess(null);
    await renameDriveFolder(folderId, name);
    await loadDriveTree();
    setUploadSuccess(`Renamed folder to "${name}".`);
  };

  const handleMoveFolder = async (folderId, targetParentId) => {
    setUploadError(null);
    setUploadSuccess(null);
    await moveDriveFolder(folderId, targetParentId);
    await loadDriveTree();
    setUploadSuccess('Folder moved successfully.');
  };

  const handleTrashFolder = async (folderId) => {
    setUploadError(null);
    setUploadSuccess(null);
    await trashDriveFolder(folderId);
    if (currentFolderId === folderId) setCurrentFolderId(null);
    await loadDriveTree();
    setUploadSuccess('Folder moved to recoverable Google Drive Trash.');
  };

  const handleRenameFile = async (fileId, name) => {
    setUploadError(null);
    setUploadSuccess(null);
    await renameDriveFile(fileId, name);
    await loadDriveTree();
    setUploadSuccess(`Renamed file to "${name}".`);
  };

  const handleMoveFile = async (fileId, targetParentId) => {
    setUploadError(null);
    setUploadSuccess(null);
    await moveDriveFile(fileId, targetParentId);
    await loadDriveTree();
    setUploadSuccess('File moved successfully.');
  };

  const handleTrashFile = async (fileId) => {
    setUploadError(null);
    setUploadSuccess(null);
    await trashDriveFile(fileId);
    await loadDriveTree();
    setUploadSuccess('File moved to recoverable Google Drive Trash.');
  };

  const activeSubjectForFolder = resolveAncestorSubject(currentFolderId) || assignedSubjects.find((s) => s.id === selectedSubjectId) || null;

  const resolveHandoffSubject = (file) => {
    if (!file) return null;
    if (file.subjectId) {
      const byPub = assignedSubjects.find((s) => s.id === file.subjectId);
      if (byPub) return byPub;
    }
    const byFileParent = resolveAncestorSubject(file.parent);
    if (byFileParent) return byFileParent;
    return activeSubjectForFolder || null;
  };

  const openHandoffModal = (file) => {
    const resolvedSub = resolveHandoffSubject(file);
    const secs = getAuthorizedSectionsForSubject(allocations, resolvedSub);
    const pubs = getFilePublicationsList(file);
    setHandoffError('');
    setHandoffSubjectId(resolvedSub?.id || '');
    setHandoffSection(secs.length === 1 ? secs[0] : '');
    setHandoffPubId(pubs[0]?.id || '');
    setSelectedFileForHandoff(file);
  };

  const closeHandoffModal = () => {
    setHandoffError('');
    setSelectedFileForHandoff(null);
  };

  const activeHandoffSubject = assignedSubjects.find((s) => s.id === handoffSubjectId) || resolveHandoffSubject(selectedFileForHandoff);
  const activeHandoffSections = getAuthorizedSectionsForSubject(allocations, activeHandoffSubject);
  const activeHandoffPublications = getFilePublicationsList(selectedFileForHandoff);

  return (
    <div className="space-y-6 animate-fade-in text-[#171717] pb-12">
      {/* View Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-[#D8D1C3] pb-5">
        <div>
          <div className="flex items-center gap-2.5">
            <h1 className="text-2xl font-black tracking-tight text-[#171717]">Faculty Drive Library</h1>
            <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-[#EFA9D1]/30 text-[#831843] border border-[#EFA9D1]/60">
              Private Storage
            </span>
          </div>
          <p className="text-xs text-[#858174] font-medium mt-1">
            Browse course folders, manage draft coursework in your Google Drive, and publish to Study Materials.
          </p>
        </div>

        {/* Drive Connection Status Badge */}
        <div className="flex items-center gap-2">
          {driveStatus?.connected ? (
            <div className="flex items-center gap-2 px-3 py-1.5 bg-emerald-50 border border-emerald-200 rounded-full text-emerald-800 text-xs font-semibold shadow-xs">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
              <span>Drive Connected{driveStatus.accountEmail ? `: ${driveStatus.accountEmail}` : ''}</span>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => onNavigate && onNavigate('Settings')}
              className="flex items-center gap-2 px-3 py-1.5 bg-amber-50 hover:bg-amber-100 border border-amber-300 rounded-full text-amber-900 text-xs font-bold transition-all cursor-pointer shadow-xs active:scale-95"
            >
              <span className="w-2 h-2 rounded-full bg-amber-500"></span>
              <span>Connect Google Drive</span>
              <span className="text-[10px]">→</span>
            </button>
          )}
        </div>
      </div>

      {/* Disconnected Drive Warning Banner */}
      {driveStatus && !driveStatus.connected && (
        <div className="p-4 bg-amber-50/90 border border-amber-200 rounded-2xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-amber-900 shadow-xs">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-100 flex items-center justify-center text-amber-700 flex-shrink-0 font-bold">
              ⚠️
            </div>
            <div>
              <p className="text-xs font-bold">{driveStatus.statusLabel || 'Google Drive Disconnected or Authorization Expired'}</p>
              <p className="text-[11px] font-medium mt-0.5">{driveStatus.errorMessage || mapDriveConnectionError('DRIVE_NOT_CONNECTED').message}</p>
              <p className="text-[11px] text-amber-800 leading-relaxed mt-0.5">
                Connect your institutional Google account in Settings to browse subject folders and store draft coursework privately.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onNavigate && onNavigate('Settings')}
            className="px-4 py-2 bg-[#171717] hover:bg-[#2b2b2b] text-white rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer shadow-xs active:scale-95 flex-shrink-0"
          >
            Open Settings
          </button>
        </div>
      )}

      {/* Global Action Feedback Alerts */}
      {uploadSuccess && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl flex items-center justify-between text-emerald-900 text-xs font-semibold shadow-xs animate-hero-fade-up">
          <div className="flex items-center gap-2">
            <span className="font-bold text-emerald-600">✓</span>
            <span>{uploadSuccess}</span>
          </div>
          <button
            type="button"
            onClick={() => setUploadSuccess(null)}
            className="text-emerald-700 hover:text-emerald-900 font-bold px-1 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {uploadError && (
        <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-2xl flex items-center justify-between text-rose-900 text-xs font-semibold shadow-xs animate-hero-fade-up">
          <div className="flex items-center gap-2">
            <span className="font-bold text-rose-600">!</span>
            <span>{uploadError}</span>
          </div>
          <button
            type="button"
            onClick={() => setUploadError(null)}
            className="text-rose-700 hover:text-rose-900 font-bold px-1 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {viewError && !uploadError && (
        <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-2xl flex items-center justify-between text-rose-900 text-xs font-semibold shadow-xs animate-hero-fade-up">
          <div className="flex items-center gap-2">
            <span className="font-bold text-rose-600">!</span>
            <span>{viewError}</span>
          </div>
          <button
            type="button"
            onClick={() => setViewError(null)}
            className="text-rose-700 hover:text-rose-900 font-bold px-1 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* Subject Selection Tabs / Pills */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-xs font-bold text-[#858174] uppercase tracking-wider">
            Assigned Subjects
          </h2>
          <span className="text-[11px] text-[#858174]">
            {assignedSubjects.length} {assignedSubjects.length === 1 ? 'subject' : 'subjects'} assigned
          </span>
        </div>

        {isLoadingSubjects ? (
          <div className="flex items-center gap-2 py-3 overflow-x-auto">
            <div className="w-36 h-10 bg-white/70 animate-pulse rounded-xl border border-[#D8D1C3]"></div>
            <div className="w-36 h-10 bg-white/70 animate-pulse rounded-xl border border-[#D8D1C3]"></div>
          </div>
        ) : assignedSubjects.length === 0 ? (
          <div className="p-6 bg-white border border-[#D8D1C3] rounded-2xl text-center text-[#858174] text-xs">
            <p className="font-semibold text-[#171717] mb-1">No Assigned Subjects</p>
            <p>You have not been assigned to teach any subjects yet. Contact your Director to assign coursework.</p>
          </div>
        ) : (
          <div className="flex items-center gap-2 overflow-x-auto pb-2 scrollbar-hide">
            {assignedSubjects.map(sub => {
              const isSelected = sub.id === selectedSubjectId;
              return (
                <button
                  key={sub.id}
                  type="button"
                  onClick={() => {
                    void handleSubjectPillSelection({
                      sub,
                      isUploading,
                      currentUid,
                      isConnected: Boolean(driveStatus?.connected),
                      resolveSubjectFolderId,
                      isMounted: () => isMountedRef.current,
                      getActiveUid: () => activeUidRef.current,
                      nextRequestId: () => subjectClickGuardRef.current.nextId(),
                      isLatestRequest: (id) => subjectClickGuardRef.current.isLatest(id),
                      ensureAttemptSet: ensureSubjectAttemptRef.current,
                      isEnsuringRef: isEnsuringSubjectRef,
                      ensureMySubjectFolders,
                      loadDriveTree,
                      setSelectedSubjectId,
                      setCurrentFolderId,
                      setAssignedSubjects,
                      setUploadError,
                      setUploadSuccess,
                      setViewError,
                      resetUploadTracker: uploadTracker.reset
                    });
                  }}
                  className={`px-4 py-2.5 rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer flex items-center gap-2 border select-none ${
                    isSelected
                      ? 'bg-[#171717] text-white border-[#171717] shadow-sm'
                      : 'bg-white hover:bg-[#F5E5EE] text-[#171717] border-[#D8D1C3]'
                  }`}
                >
                  {sub.code && (
                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono ${
                      isSelected ? 'bg-white/20 text-white' : 'bg-[#D8D1C3]/40 text-[#858174]'
                    }`}>
                      {sub.code}
                    </span>
                  )}
                  <span>{sub.name}</span>
                  <span className={`text-[10px] font-medium ${
                    isSelected ? 'text-white/60' : 'text-[#858174]'
                  }`}>
                    • {sub.year}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Approved White Sangam Coursework Container (ONLY modified visual region) */}
      <FacultyCourseworkContainer
        folders={driveTree.folders}
        files={driveTree.files}
        currentFolderId={currentFolderId}
        onNavigateFolder={(fid) => {
          setCurrentFolderId(fid || null);
          const ancSub = resolveAncestorSubject(fid);
          setSelectedSubjectId(ancSub ? ancSub.id : '');
          autoSyncRef.current?.requestSync({ reason: 'navigate' });
        }}
        isLoading={isLoadingFiles}
        isUploading={isUploading}
        isConnected={Boolean(driveStatus?.connected !== false)}
        uploadTrackerState={uploadTracker.state}
        onCancelUpload={uploadTracker.cancel}
        onRetryUpload={handleRetryUpload}
        onRefresh={() => {
          if (autoSyncRef.current) {
            void autoSyncRef.current.requestSync({ reason: 'manual', immediate: true, silent: false });
          } else {
            void loadDriveTree({ silent: false });
          }
        }}
        onImportFromDrive={handleOpenImportFromDrive}
        onCreateFolder={handleCreateFolder}
        onUploadPdf={handleUploadPdf}
        onUploadLocalFolder={handleUploadLocalFolder}
        onRenameFolder={handleRenameFolder}
        onMoveFolder={handleMoveFolder}
        onTrashFolder={handleTrashFolder}
        onRenameFile={handleRenameFile}
        onMoveFile={handleMoveFile}
        onTrashFile={handleTrashFile}
        onHandoffFile={(file) => openHandoffModal(file)}
        canPublishInFolder={Boolean(activeSubjectForFolder && currentFolderId)}
      />

      <DriveImportModal
        state={importState}
        destinationName={activeDestName}
        onClose={closeImportModal}
        onToggleSelect={handleToggleMockSelect}
        onConfirmSelection={handleConfirmMockSelection}
        onConfirmImport={handleConfirmImport}
        onCancelRemaining={handleCancelRemainingImports}
      />

      {/* Handoff Modal (Safe Navigation to Study Material) */}
      {selectedFileForHandoff && (
        <div className="fixed inset-0 z-50 bg-[#171717]/50 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-[#F8F3E6] border border-[#D8D1C3] rounded-3xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between pb-3 border-b border-[#D8D1C3]">
              <div className="flex items-center gap-2">
                <span className="w-8 h-8 rounded-xl bg-white border border-[#D8D1C3] flex items-center justify-center text-xs font-bold">
                  📄
                </span>
                <h3 className="text-sm font-black text-[#171717]">
                  {selectedFileForHandoff.isPublished ? 'Manage Publication' : 'Publish as Study Material'}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => closeHandoffModal()}
                className="text-[#858174] hover:text-[#171717] text-sm font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="space-y-2 text-xs">
              <div>
                <span className="text-[11px] text-[#858174] font-medium block">Selected Drive File:</span>
                <p className="font-bold text-[#171717] break-words">{selectedFileForHandoff.name}</p>
                <p className="text-[10px] font-mono text-[#858174]">ID: {selectedFileForHandoff.id}</p>
              </div>

              <div>
                <span className="text-[11px] text-[#858174] font-medium block">Coursework Subject:</span>
                {activeHandoffSubject ? (
                  <p className="font-semibold text-[#171717]">
                    {activeHandoffSubject?.code ? `[${activeHandoffSubject.code}] ` : ''}{activeHandoffSubject?.name}
                  </p>
                ) : assignedSubjects.length > 0 ? (
                  <select
                    value={handoffSubjectId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      const nextSub = assignedSubjects.find((s) => s.id === nextId) || null;
                      const nextSecs = getAuthorizedSectionsForSubject(allocations, nextSub);
                      setHandoffSubjectId(nextId);
                      setHandoffSection(nextSecs.length === 1 ? nextSecs[0] : '');
                      setHandoffError('');
                    }}
                    className="mt-1 w-full px-3 py-2 bg-white border border-[#D8D1C3] rounded-xl text-xs font-semibold text-[#171717]"
                  >
                    <option value="">Select subject…</option>
                    {assignedSubjects.map((sub) => (
                      <option key={sub.id} value={sub.id}>
                        {sub.code ? `[${sub.code}] ` : ''}{sub.name} ({sub.year})
                      </option>
                    ))}
                  </select>
                ) : (
                  <p className="text-[11px] text-rose-700 font-semibold">No assigned subject available.</p>
                )}
              </div>

              <div>
                <span className="text-[11px] text-[#858174] font-medium block">Current Status:</span>
                {selectedFileForHandoff.isPublished ? (
                  <div className="mt-1">
                    <span className="inline-block px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                      Published to Students
                    </span>
                    {activeHandoffPublications.length > 1 ? (
                      <select
                        value={handoffPubId}
                        onChange={(e) => { setHandoffPubId(e.target.value); setHandoffError(''); }}
                        className="mt-1.5 w-full px-3 py-2 bg-white border border-[#D8D1C3] rounded-xl text-xs font-semibold text-[#171717]"
                      >
                        {activeHandoffPublications.map((p) => (
                          <option key={p.id || p.title} value={p.id || ''}>
                            {p.title} ({p.isYearWide || p.scope === 'year' ? 'Year-Wide' : `Section ${p.section}`})
                          </option>
                        ))}
                      </select>
                    ) : activeHandoffPublications.length > 0 && (
                      <ul className="mt-1.5 space-y-1 text-[11px] text-[#858174]">
                        {activeHandoffPublications.map((p, idx) => (
                          <li key={p.id || idx} className="flex items-center gap-1.5">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
                            <span>{p.title} ({p.isYearWide || p.scope === 'year' ? 'Year-Wide' : (p.section ? `Section ${p.section}` : 'Published')})</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                ) : (
                  <span className="inline-block mt-1 px-2 py-0.5 rounded bg-[#D8D1C3]/60 text-[#171717] text-[10px] font-bold">
                    Private Draft (Not visible to students)
                  </span>
                )}
              </div>

              {!selectedFileForHandoff.isPublished && activeHandoffSubject && activeHandoffSections.length > 1 && (
                <div>
                  <span className="text-[11px] text-[#858174] font-medium block">Target Section:</span>
                  <select
                    value={handoffSection}
                    onChange={(e) => { setHandoffSection(e.target.value); setHandoffError(''); }}
                    className="mt-1 w-full px-3 py-2 bg-white border border-[#D8D1C3] rounded-xl text-xs font-semibold text-[#171717]"
                  >
                    <option value="">Select section…</option>
                    {activeHandoffSections.map((sec) => (
                      <option key={sec} value={sec}>{sec}</option>
                    ))}
                    <option value="__YEAR_WIDE__">All Sections (Year-Wide)</option>
                  </select>
                </div>
              )}

              {!selectedFileForHandoff.isPublished && activeHandoffSubject && activeHandoffSections.length === 1 && (
                <div>
                  <span className="text-[11px] text-[#858174] font-medium block">Target Section:</span>
                  <p className="font-semibold text-[#171717]">{activeHandoffSections[0]}</p>
                </div>
              )}

              {handoffError && (
                <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-xl text-[11px] text-rose-800 font-semibold">
                  {handoffError}
                </div>
              )}

              <div className="p-3 bg-white/70 border border-[#D8D1C3] rounded-xl text-[11px] text-[#858174] leading-relaxed">
                {selectedFileForHandoff.isPublished
                  ? 'Continue to Study Material to review, edit, or unpublish this material. The original Drive file remains safe.'
                  : 'Continue to Study Material to confirm details and publish this Drive file without creating duplicates.'}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                onClick={() => closeHandoffModal()}
                className="px-4 py-2 bg-white hover:bg-[#F5E5EE] border border-[#D8D1C3] text-[#171717] rounded-xl text-xs font-bold transition-all cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => {
                  const fileToHandoff = selectedFileForHandoff;
                  const result = buildStudyMaterialHandoffPayload({
                    file: fileToHandoff,
                    subject: activeHandoffSubject,
                    authorizedSections: activeHandoffSections,
                    selectedSection: handoffSection,
                    selectedPublicationId: handoffPubId
                  });
                  if (result.error || !result.payload) {
                    setHandoffError(result.error || 'Unable to open Study Material for this file.');
                    return;
                  }
                  setHandoffError('');
                  setSelectedFileForHandoff(null);
                  if (onNavigate) {
                    onNavigate('Academic Spaces', result.payload);
                  }
                }}
                className="px-4 py-2 bg-[#171717] hover:bg-[#2b2b2b] text-white rounded-xl text-xs font-bold transition-all cursor-pointer shadow-xs active:scale-95"
              >
                {selectedFileForHandoff?.isPublished ? 'Manage in Study Material →' : 'Publish in Study Material →'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
