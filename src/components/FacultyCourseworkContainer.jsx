import { useState, useEffect, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { UploadProgressBar } from './UploadProgressBar';
import {
  formatFileSize,
  formatDate,
  fetchDriveFileBlob,
  MAX_STUDY_MATERIAL_FILE_SIZE
} from '../services/studyMaterialService';

const ALLOWED_FOLDER_UPLOAD_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx',
  '.txt', '.md', '.csv', '.png', '.jpg', '.jpeg', '.webp'
]);

const RefreshIcon = ({ spinning }) => (
  <svg
    width="15"
    height="15"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={spinning ? 'animate-spin' : ''}
  >
    <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
    <path d="M3 3v5h5" />
    <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
    <path d="M16 16h5v5" />
  </svg>
);

const FolderIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
    <path
      d="M3 6.5A2.5 2.5 0 0 1 5.5 4h3.9c.7 0 1.37.3 1.84.82L12.6 6.3c.28.31.68.49 1.1.49h4.8A2.5 2.5 0 0 1 21 9.3v8.2a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11Z"
      fill="#F59E0B"
    />
    <path
      d="M3 9.5h18v8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-8Z"
      fill="#FBBF24"
    />
  </svg>
);

const MoreIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="1" />
    <circle cx="12" cy="5" r="1" />
    <circle cx="12" cy="19" r="1" />
  </svg>
);

const LockIcon = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
);

function getFileExt(name = '') {
  const idx = String(name).lastIndexOf('.');
  return idx >= 0 ? String(name).slice(idx).toLowerCase() : '';
}

function FolderBadge({ category }) {
  if (category === 'MASTER') {
    return (
      <span className="inline-flex items-center px-2 py-[3px] rounded-full text-[10.5px] font-bold bg-[#F1F5F9] text-[#334155] border border-[#CBD5E1] whitespace-nowrap">
        Protected Root
      </span>
    );
  }
  if (category === 'SYSTEM_SUBJECT') {
    return (
      <span className="inline-flex items-center px-2 py-[3px] rounded-full text-[10.5px] font-bold bg-[#FFF2ED] text-[#9A3412] border border-[#FED7AA] whitespace-nowrap">
        Protected Subject
      </span>
    );
  }
  if (category === 'USER_CREATED') {
    return (
      <span className="inline-flex items-center px-2 py-[3px] rounded-full text-[10.5px] font-bold bg-[#F5E5EE] text-[#831843] whitespace-nowrap">
        Custom Folder
      </span>
    );
  }
  return (
    <span className="inline-flex items-center px-2 py-[3px] rounded-full text-[10.5px] font-bold bg-[#F1F5F9] text-[#475569] border border-[#CBD5E1] whitespace-nowrap">
      Protected Folder
    </span>
  );
}

function FileStatusBadge({ file }) {
  if (file.publicationStatus === 'published' || file.isPublished) {
    const scopeLabel = file.isYearWide || file.scope === 'year'
      ? 'Year-Wide'
      : (file.section ? (/^sec\b/i.test(String(file.section).trim()) ? String(file.section).trim() : `Sec ${String(file.section).trim()}`) : '');
    return (
      <span className="inline-flex items-center gap-1 px-2 py-[3px] rounded-full text-[10.5px] font-bold bg-[#ECFDF5] text-[#065F46] border border-[#A7F3D0] whitespace-nowrap">
        <span className="w-1.5 h-1.5 rounded-full bg-[#10B981]"></span>
        <span>Published{scopeLabel ? ` · ${scopeLabel}` : ''}</span>
      </span>
    );
  }
  if (file.publicationStatus === 'assignment') {
    return (
      <span className="inline-flex items-center px-2 py-[3px] rounded-full text-[10.5px] font-bold bg-[#EEF2FF] text-[#3730A3] border border-[#C7D2FE] whitespace-nowrap">
        Assignment Paper
      </span>
    );
  }
  return (
    <span className="inline-flex items-center px-2 py-[3px] rounded-full text-[10.5px] font-bold bg-[#F5F2EA] text-[#57534E] border border-[#DDD6C7] whitespace-nowrap">
      Private Draft
    </span>
  );
}

function isDescendant(foldersById, targetId, maybeAncestorId) {
  let cur = targetId ? foldersById.get(targetId) : null;
  const seen = new Set();
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.id === maybeAncestorId) return true;
    cur = cur.parent ? foldersById.get(cur.parent) : null;
  }
  return false;
}

export default function FacultyCourseworkContainer({
  folders = [],
  files = [],
  currentFolderId = null,
  onNavigateFolder,
  isLoading = false,
  isUploading = false,
  isConnected = true,
  uploadTrackerState,
  onCancelUpload,
  onRetryUpload,
  onRefresh,
  onImportFromDrive,
  onCreateFolder,
  onUploadPdf,
  onUploadLocalFolder,
  onRenameFolder,
  onMoveFolder,
  onTrashFolder,
  onRenameFile,
  onMoveFile,
  onTrashFile,
  onHandoffFile,
  canPublishInFolder = false
}) {
  const [openMenu, setOpenMenu] = useState(null); // { id, kind, top, left }
  const [modal, setModal] = useState(null); // { type, ... }
  const [modalBusy, setModalBusy] = useState(false);
  const [modalError, setModalError] = useState('');
  const [inputValue, setInputValue] = useState('');
  const [moveTargetId, setMoveTargetId] = useState('__UNSET__');
  const [previewState, setPreviewState] = useState(null); // { file, blobUrl, mimeType, loading, error }
  const [uploadTargetFolderId, setUploadTargetFolderId] = useState(null);

  const pdfInputRef = useRef(null);
  const dirInputRef = useRef(null);

  const foldersById = useMemo(() => {
    const map = new Map();
    for (const f of folders) map.set(f.id, f);
    return map;
  }, [folders]);

  const activeFolder = currentFolderId ? foldersById.get(currentFolderId) : null;
  const activeFolderCategory = activeFolder ? (activeFolder.folderCategory || 'LEGACY_UNCLASSIFIED') : 'MASTER';
  const activeFolderName = activeFolder ? activeFolder.name : 'Sangam coursework';

  // Breadcrumb chain from root -> active folder
  const breadcrumbs = useMemo(() => {
    const chain = [];
    let cur = activeFolder;
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift({ id: cur.id, name: cur.name });
      cur = cur.parent ? foldersById.get(cur.parent) : null;
    }
    return [{ id: null, name: 'Sangam coursework' }, ...chain];
  }, [activeFolder, foldersById]);

  const visibleFolders = useMemo(
    () => folders.filter((f) => (f.parent || null) === (currentFolderId || null)),
    [folders, currentFolderId]
  );

  const visibleFiles = useMemo(
    () => files.filter((f) => (f.parent || null) === (currentFolderId || null)),
    [files, currentFolderId]
  );

  // Close menus/modals on Escape or outside click
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
        if (!modalBusy) setModal(null);
        if (previewState?.blobUrl) URL.revokeObjectURL(previewState.blobUrl);
        setPreviewState(null);
      }
    };
    const onDocClick = (e) => {
      if (!e.target.closest?.('[data-cw-menu-root]')) {
        setOpenMenu(null);
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('click', onDocClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('click', onDocClick);
    };
  }, [modalBusy, previewState]);

  useEffect(() => {
    return () => {
      if (previewState?.blobUrl) URL.revokeObjectURL(previewState.blobUrl);
    };
  }, [previewState]);

  const toggleMenu = (e, kind, item) => {
    e.stopPropagation();
    if (openMenu?.id === item.id) {
      setOpenMenu(null);
      return;
    }
    const r = e.currentTarget.getBoundingClientRect();
    const width = 224;
    const estHeight = kind === 'folder' ? 250 : 210;
    const left = Math.min(window.innerWidth - width - 10, Math.max(8, r.right - width));
    const top = r.bottom + estHeight + 12 > window.innerHeight
      ? Math.max(10, r.top - estHeight - 6)
      : r.bottom + 4;
    setOpenMenu({ id: item.id, kind, item, top, left });
  };

  const openModal = (nextModal, initialInput = '') => {
    setOpenMenu(null);
    setModalError('');
    setInputValue(initialInput);
    setMoveTargetId('__UNSET__');
    setModal(nextModal);
  };

  const closeModal = () => {
    if (modalBusy) return;
    setModal(null);
    setModalError('');
  };

  const openPreview = async (file) => {
    setOpenMenu(null);
    if (previewState?.blobUrl) URL.revokeObjectURL(previewState.blobUrl);
    setPreviewState({ file, blobUrl: null, mimeType: file.type || 'application/pdf', loading: true, error: '' });
    try {
      const blob = await fetchDriveFileBlob(file.id);
      const url = URL.createObjectURL(blob);
      setPreviewState({ file, blobUrl: url, mimeType: blob.type || file.type || 'application/pdf', loading: false, error: '' });
    } catch (err) {
      setPreviewState({ file, blobUrl: null, mimeType: file.type || 'application/pdf', loading: false, error: err?.message || 'Unable to load file preview.' });
    }
  };

  const handleDownload = async (file) => {
    setOpenMenu(null);
    try {
      const blob = await fetchDriveFileBlob(file.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name || 'document';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      openModal({ type: 'error', title: 'Download Failed', message: err?.message || 'Unable to download this file.' });
    }
  };

  const triggerPdfPicker = (targetParentId = currentFolderId) => {
    setOpenMenu(null);
    setUploadTargetFolderId(targetParentId || null);
    pdfInputRef.current?.click();
  };

  const triggerFolderPicker = (targetParentId = currentFolderId) => {
    setOpenMenu(null);
    setUploadTargetFolderId(targetParentId || null);
    dirInputRef.current?.click();
  };

  const handlePdfPicked = async (e) => {
    const file = e.target?.files?.[0];
    if (e.target) e.target.value = '';
    if (!file) return;
    await onUploadPdf?.(file, uploadTargetFolderId);
  };

  const handleDirPicked = async (e) => {
    const list = Array.from(e.target?.files || []);
    if (e.target) e.target.value = '';
    if (!list.length) return;
    const valid = [];
    const rejected = [];
    for (const f of list) {
      const ext = getFileExt(f.name);
      if (!ALLOWED_FOLDER_UPLOAD_EXTENSIONS.has(ext)) {
        rejected.push(`${f.webkitRelativePath || f.name} (unsupported type)`);
      } else if (f.size === 0) {
        rejected.push(`${f.webkitRelativePath || f.name} (empty file)`);
      } else if (f.size > MAX_STUDY_MATERIAL_FILE_SIZE) {
        rejected.push(`${f.webkitRelativePath || f.name} (exceeds 50 MiB limit)`);
      } else {
        valid.push(f);
      }
    }
    await onUploadLocalFolder?.(valid, uploadTargetFolderId, rejected);
  };

  const handleModalSubmit = async (e) => {
    e?.preventDefault?.();
    if (!modal) return;
    setModalError('');
    setModalBusy(true);
    try {
      if (modal.type === 'new-folder') {
        const clean = inputValue.trim();
        if (!clean) throw new Error('Please enter a folder name.');
        await onCreateFolder?.(clean, modal.parentId || null);
      } else if (modal.type === 'rename') {
        const clean = inputValue.trim();
        if (!clean) throw new Error('Name cannot be empty.');
        if (modal.kind === 'folder') await onRenameFolder?.(modal.item.id, clean);
        else await onRenameFile?.(modal.item.id, clean);
      } else if (modal.type === 'move') {
        if (moveTargetId === '__UNSET__') throw new Error('Select a destination folder.');
        const destParent = moveTargetId === '__ROOT__' ? null : moveTargetId;
        if (modal.kind === 'folder') await onMoveFolder?.(modal.item.id, destParent);
        else await onMoveFile?.(modal.item.id, destParent);
      } else if (modal.type === 'trash') {
        if (modal.kind === 'folder') await onTrashFolder?.(modal.item.id);
        else await onTrashFile?.(modal.item.id);
      }
      setModal(null);
    } catch (err) {
      setModalError(err?.message || 'Operation failed. Existing data remains preserved.');
    } finally {
      setModalBusy(false);
    }
  };

  const moveOptions = useMemo(() => {
    if (modal?.type !== 'move') return [];
    const curParent = modal.item.parent || null;
    const opts = [
      {
        id: '__ROOT__',
        name: 'Sangam coursework',
        note: curParent === null ? 'Current' : 'Root',
        disabled: curParent === null
      }
    ];
    for (const f of folders) {
      const isCurrent = f.id === curParent;
      const isCycle = modal.kind === 'folder' && isDescendant(foldersById, f.id, modal.item.id);
      const isPrivate = f.folderCategory === 'PRIVATE_SUBMISSION';
      opts.push({
        id: f.id,
        name: f.name,
        note: isCurrent ? 'Current' : isCycle ? 'Blocked (cycle)' : isPrivate ? 'Private' : '',
        disabled: isCurrent || isCycle || isPrivate
      });
    }
    return opts;
  }, [modal, folders, foldersById]);

  const folderProtected = (f) => (f?.folderCategory || 'LEGACY_UNCLASSIFIED') !== 'USER_CREATED';
  const fileProtected = (f) => Boolean(f?.isProtected || f?.isPublished || f?.publicationStatus === 'assignment');

  const menuItemIsFolder = openMenu?.kind === 'folder';
  const menuItem = openMenu?.item || null;
  const menuProt = menuItem ? (menuItemIsFolder ? folderProtected(menuItem) : fileProtected(menuItem)) : false;

  return (
    <div
      className="bg-white border border-[#D8D1C3] rounded-[20px] shadow-xs text-[#171717]"
      data-testid="faculty-coursework-container"
    >
      {/* Hidden File & Local Folder Inputs */}
      <input
        ref={pdfInputRef}
        type="file"
        accept=".pdf,application/pdf"
        className="hidden"
        onChange={handlePdfPicked}
      />
      <input
        ref={dirInputRef}
        type="file"
        multiple
        webkitdirectory=""
        directory=""
        className="hidden"
        onChange={handleDirPicked}
      />

      {/* Top Breadcrumb + Toolbar */}
      <div className="px-4 sm:px-5 pt-4 pb-3.5 border-b border-[#EDE9DF] flex flex-col gap-3.5">
        <nav className="flex items-center flex-wrap gap-1.5 text-[12.5px] text-[#858174]" aria-label="Folder breadcrumbs">
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <span key={crumb.id || 'root'} className="inline-flex items-center gap-1.5">
                {idx > 0 && <span className="text-[#C2BBAB]">/</span>}
                {isLast ? (
                  <span className="px-1.5 py-0.5 font-bold text-[#171717]">{crumb.name}</span>
                ) : (
                  <button
                    type="button"
                    onClick={() => onNavigateFolder?.(crumb.id)}
                    className="px-1.5 py-0.5 rounded-[7px] font-semibold text-[#858174] hover:bg-[#F5F2EA] hover:text-[#171717] cursor-pointer transition-colors"
                  >
                    {crumb.name}
                  </button>
                )}
              </span>
            );
          })}
        </nav>

        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center flex-wrap gap-2 min-w-0">
            <h2 className="m-0 text-[18px] font-extrabold text-[#171717] tracking-tight truncate">
              {activeFolderName}
            </h2>
            <FolderBadge category={activeFolderCategory} />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onRefresh?.()}
              disabled={isLoading}
              title="Refresh folder"
              aria-label="Refresh"
              className="w-[34px] h-[34px] inline-flex items-center justify-center rounded-[11px] bg-white border border-[#D8D1C3] text-[#171717] hover:bg-[#FAF8F3] hover:border-[#B8B0A0] transition-colors cursor-pointer disabled:opacity-50"
            >
              <RefreshIcon spinning={isLoading} />
            </button>
            <button
              type="button"
              onClick={() => onImportFromDrive?.()}
              disabled={!isConnected || isUploading}
              data-testid="import-from-drive-btn"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-[11px] bg-[#EEF5FF] border border-[#BFDBFE] text-[#1D4ED8] text-[12.5px] font-bold hover:bg-[#E0EEFF] hover:border-[#93C5FD] transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <span>Import from Drive</span>
            </button>
            <button
              type="button"
              onClick={() => openModal({ type: 'new-folder', parentId: currentFolderId })}
              disabled={!isConnected || isUploading}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-[11px] bg-white border border-[#D8D1C3] text-[#171717] text-[12.5px] font-bold hover:bg-[#FAF8F3] hover:border-[#B8B0A0] transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <span>+ New Folder</span>
            </button>
            <button
              type="button"
              onClick={() => triggerPdfPicker(currentFolderId)}
              disabled={!isConnected || isUploading}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-[11px] bg-[#171717] text-white text-[12.5px] font-bold hover:bg-[#2D2D2D] transition-colors cursor-pointer whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <span>{isUploading ? 'Uploading...' : '+ Upload PDF'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Inline Upload Progress / Cancel / Retry */}
      {(uploadTrackerState?.phase && uploadTrackerState.phase !== 'idle') && (
        <div className="px-4 sm:px-5 pt-3">
          <UploadProgressBar
            state={uploadTrackerState}
            onCancel={onCancelUpload}
            onRetry={onRetryUpload}
            variant="warm"
          />
        </div>
      )}

      {/* Column Headers (exact V1 proportions) */}
      <div className="hidden md:grid grid-cols-[minmax(0,1.8fr)_120px_110px_150px_56px] items-center gap-3 px-5 py-3 border-b border-[#EDE9DF] text-[10.5px] font-bold text-[#858174] uppercase tracking-[0.06em] select-none">
        <div>Name</div>
        <div>Size</div>
        <div>Modified</div>
        <div>Status / Policy</div>
        <div className="text-right">Actions</div>
      </div>

      {/* Rows */}
      {isLoading ? (
        <div className="py-4 space-y-2.5 px-5">
          <div className="h-[58px] rounded-xl bg-[#F3F0E8] animate-pulse" />
          <div className="h-[58px] rounded-xl bg-[#F3F0E8] animate-pulse" />
          <div className="h-[58px] rounded-xl bg-[#F3F0E8] animate-pulse" />
        </div>
      ) : visibleFolders.length === 0 && visibleFiles.length === 0 ? (
        <div className="py-12 px-6 text-center text-[#858174]">
          <div className="inline-flex items-center justify-center w-11 h-11 rounded-2xl bg-[#F8F3E6] border border-[#EDE9DF] text-[#57534E] mb-2">
            <FolderIcon />
          </div>
          <h3 className="text-[15px] font-bold text-[#171717]">This folder is empty</h3>
          <p className="text-xs text-[#858174] mt-1 mb-4 max-w-sm mx-auto">
            Create a subfolder, upload a PDF, or upload a local folder directly into this location.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => openModal({ type: 'new-folder', parentId: currentFolderId })}
              disabled={!isConnected || isUploading}
              className="px-3 py-2 rounded-[11px] bg-white border border-[#D8D1C3] text-[#171717] text-xs font-bold hover:bg-[#FAF8F3] cursor-pointer disabled:opacity-50"
            >
              + New Folder
            </button>
            <button
              type="button"
              onClick={() => triggerFolderPicker(currentFolderId)}
              disabled={!isConnected || isUploading}
              className="px-3 py-2 rounded-[11px] bg-white border border-[#D8D1C3] text-[#171717] text-xs font-bold hover:bg-[#FAF8F3] cursor-pointer disabled:opacity-50"
            >
              Upload Local Folder
            </button>
            <button
              type="button"
              onClick={() => triggerPdfPicker(currentFolderId)}
              disabled={!isConnected || isUploading}
              className="px-3.5 py-2 rounded-[11px] bg-[#171717] text-white text-xs font-bold hover:bg-[#2D2D2D] cursor-pointer disabled:opacity-50"
            >
              + Upload PDF
            </button>
          </div>
        </div>
      ) : (
        <div className="divide-y divide-[#F3F0E8]">
          {/* Folder Rows */}
          {visibleFolders.map((folder) => {
            const isProt = folderProtected(folder);
            const iconBg = folder.folderCategory === 'SYSTEM_SUBJECT'
              ? 'bg-[#FFF2ED]'
              : folder.folderCategory === 'USER_CREATED'
                ? 'bg-[#F5E5EE]'
                : 'bg-[#F1F5F9]';

            return (
              <div
                key={folder.id}
                data-folder-id={folder.id}
                className="grid grid-cols-[minmax(0,1fr)_40px] md:grid-cols-[minmax(0,1.8fr)_120px_110px_150px_56px] items-center gap-2 md:gap-3 px-3.5 sm:px-5 py-3 hover:bg-[#FCFBF8] transition-colors"
              >
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => onNavigateFolder?.(folder.id)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onNavigateFolder?.(folder.id); } }}
                  className="flex items-center gap-3 min-w-0 cursor-pointer"
                >
                  <div className={`w-[34px] h-[34px] rounded-[10px] flex items-center justify-center flex-shrink-0 ${iconBg}`}>
                    <FolderIcon />
                  </div>
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-bold text-[#171717] truncate">{folder.name}</div>
                    <div className="text-[11.5px] text-[#858174] truncate">
                      {isProt ? 'Managed by Sangam' : 'Owner-created folder'}
                    </div>
                    <div className="flex flex-wrap gap-1.5 mt-1 md:hidden">
                      <FolderBadge category={folder.folderCategory} />
                    </div>
                  </div>
                </div>
                <div className="hidden md:block text-[12.5px] text-[#57534E]">—</div>
                <div className="hidden md:block text-[12.5px] text-[#57534E] whitespace-nowrap">
                  {formatDate(folder.created ? new Date(folder.created).toISOString() : null)}
                </div>
                <div className="hidden md:block">
                  <FolderBadge category={folder.folderCategory} />
                </div>
                <div className="flex items-center justify-end" data-cw-menu-root="1">
                  <button
                    type="button"
                    aria-label={`Actions for ${folder.name}`}
                    aria-expanded={openMenu?.id === folder.id}
                    onClick={(e) => toggleMenu(e, 'folder', folder)}
                    className="w-[34px] h-[34px] rounded-[9px] inline-flex items-center justify-center text-[#57534E] border border-transparent hover:bg-[#F2EFE7] hover:border-[#DED7C8] hover:text-[#171717] cursor-pointer"
                  >
                    <MoreIcon />
                  </button>
                </div>
              </div>
            );
          })}

          {/* File Rows */}
          {visibleFiles.map((file) => {
            const isPub = Boolean(file.isPublished);
            const ext = getFileExt(file.name);
            const badgeText = ext === '.pdf' ? 'PDF' : (ext ? ext.slice(1, 5).toUpperCase() : 'FILE');
            const subMeta = file.publicationStatus === 'published' || isPub
              ? 'Published study material'
              : file.publicationStatus === 'assignment'
                ? 'Assignment question paper'
                : ext === '.pdf'
                  ? 'PDF document'
                  : 'Uploaded file';

            return (
              <div
                key={file.id}
                data-file-id={file.id}
                className="grid grid-cols-[minmax(0,1fr)_40px] md:grid-cols-[minmax(0,1.8fr)_120px_110px_150px_56px] items-center gap-2 md:gap-3 px-3.5 sm:px-5 py-3 hover:bg-[#FCFBF8] transition-colors"
              >
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => openPreview(file)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPreview(file); } }}
                  className="flex items-center gap-[11px] min-w-0 cursor-pointer"
                >
                  <div className="w-[34px] h-[34px] rounded-[10px] bg-[#FEE2E2] text-[#B91C1C] flex items-center justify-center text-[10px] font-extrabold tracking-[0.02em] flex-shrink-0">
                    {badgeText}
                  </div>
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-bold text-[#171717] truncate">{file.name}</div>
                    <div className="text-[11.5px] text-[#858174] truncate">{subMeta}</div>
                    <div className="flex flex-wrap items-center gap-1.5 mt-1 md:hidden">
                      <FileStatusBadge file={file} />
                      <span className="text-[11px] text-[#858174]">{formatFileSize(file.size)}</span>
                    </div>
                  </div>
                </div>
                <div className="hidden md:block text-[12.5px] text-[#57534E] whitespace-nowrap">
                  {formatFileSize(file.size)}
                </div>
                <div className="hidden md:block text-[12.5px] text-[#57534E] whitespace-nowrap">
                  {formatDate(file.modified ? new Date(file.modified).toISOString() : null)}
                </div>
                <div className="hidden md:block">
                  <FileStatusBadge file={file} />
                </div>
                <div className="flex items-center justify-end" data-cw-menu-root="1">
                  <button
                    type="button"
                    aria-label={`Actions for ${file.name}`}
                    aria-expanded={openMenu?.id === file.id}
                    onClick={(e) => toggleMenu(e, 'file', file)}
                    className="w-[34px] h-[34px] rounded-[9px] inline-flex items-center justify-center text-[#57534E] border border-transparent hover:bg-[#F2EFE7] hover:border-[#DED7C8] hover:text-[#171717] cursor-pointer"
                  >
                    <MoreIcon />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Viewport-Clamped Contextual Menu (portaled to document.body to escape animated transform parents) */}
      {openMenu && menuItem && createPortal(
        <div
          data-cw-menu-root="1"
          role="menu"
          style={{ position: 'fixed', top: openMenu.top, left: openMenu.left, width: 224, zIndex: 9990 }}
          className="bg-white border border-[#DDD6C7] rounded-[13px] shadow-xl p-1.5"
        >
          {menuItemIsFolder ? (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => { setOpenMenu(null); onNavigateFolder?.(menuItem.id); }}
                className="w-full text-left px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] cursor-pointer"
              >
                Open Folder
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!isConnected}
                onClick={() => openModal({ type: 'new-folder', parentId: menuItem.id })}
                className="w-full text-left px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
              >
                New Subfolder
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!isConnected}
                onClick={() => triggerPdfPicker(menuItem.id)}
                className="w-full text-left px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
              >
                Upload PDF Here
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!isConnected}
                onClick={() => triggerFolderPicker(menuItem.id)}
                className="w-full text-left px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
              >
                Upload Local Folder Here
              </button>
              <div className="h-px bg-[#EDE9DF] my-1 mx-1" />
              <button
                type="button"
                role="menuitem"
                disabled={menuProt}
                onClick={() => openModal({ type: 'rename', kind: 'folder', item: menuItem }, menuItem.name)}
                className="w-full flex items-center justify-between px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
              >
                <span>Rename</span>
                {menuProt && <LockIcon />}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={menuProt}
                onClick={() => openModal({ type: 'move', kind: 'folder', item: menuItem })}
                className="w-full flex items-center justify-between px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
              >
                <span>Move</span>
                {menuProt && <LockIcon />}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={menuProt}
                onClick={() => openModal({ type: 'trash', kind: 'folder', item: menuItem })}
                className="w-full flex items-center justify-between px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
              >
                <span>Move to Trash</span>
                {menuProt && <LockIcon />}
              </button>
              {menuProt && (
                <div className="px-2.5 py-1.5 text-[11px] text-[#858174] leading-snug">
                  Protected system/subject folder. Rename, move, and trash are blocked by backend policy.
                </div>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => openPreview(menuItem)}
                className="w-full text-left px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] cursor-pointer"
              >
                Preview
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => handleDownload(menuItem)}
                className="w-full text-left px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] cursor-pointer"
              >
                Download
              </button>
              {canPublishInFolder && getFileExt(menuItem.name) === '.pdf' && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setOpenMenu(null); onHandoffFile?.(menuItem); }}
                  className="w-full text-left px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] cursor-pointer"
                >
                  {menuItem.isPublished ? 'Manage publication' : 'Publish as Study Material'}
                </button>
              )}
              <div className="h-px bg-[#EDE9DF] my-1 mx-1" />
              <button
                type="button"
                role="menuitem"
                disabled={menuProt}
                onClick={() => openModal({ type: 'rename', kind: 'file', item: menuItem }, menuItem.name)}
                className="w-full flex items-center justify-between px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
              >
                <span>Rename</span>
                {menuProt && <LockIcon />}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={menuProt}
                onClick={() => openModal({ type: 'move', kind: 'file', item: menuItem })}
                className="w-full flex items-center justify-between px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-[#171717] hover:bg-[#F5F2EA] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
              >
                <span>Move</span>
                {menuProt && <LockIcon />}
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={menuProt}
                onClick={() => openModal({ type: 'trash', kind: 'file', item: menuItem })}
                className="w-full flex items-center justify-between px-2.5 py-2 rounded-[8px] text-[12.5px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
              >
                <span>Move to Trash</span>
                {menuProt && <LockIcon />}
              </button>
              {menuProt ? (
                <div className="px-2.5 py-1.5 text-[11px] text-[#858174] leading-snug">
                  Published or assignment files are protected from direct modification or deletion.
                </div>
              ) : (
                <div className="px-2.5 py-1.5 text-[11px] text-[#858174] leading-snug">
                  Moves file to recoverable Google Drive Trash.
                </div>
              )}
            </>
          )}
        </div>,
        document.body
      )}

      {/* Action Modals (portaled to document.body) */}
      {modal && createPortal(
        <div
          className="fixed inset-0 z-[9995] bg-[#171717]/45 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={(e) => { if (e.target === e.currentTarget) closeModal(); }}
        >
          <form
            onSubmit={handleModalSubmit}
            className="w-full max-w-[460px] bg-white border border-[#DDD6C7] rounded-[18px] shadow-2xl overflow-hidden text-[#171717]"
          >
            <div className="px-5 pt-4 pb-3 border-b border-[#EDE9DF] flex items-center justify-between">
              <h3 className="text-[16px] font-extrabold text-[#171717]">
                {modal.type === 'new-folder' && 'New Custom Folder'}
                {modal.type === 'rename' && `Rename ${modal.kind === 'folder' ? 'Folder' : 'File'}`}
                {modal.type === 'move' && `Move "${modal.item.name}"`}
                {modal.type === 'trash' && 'Move to Google Drive Trash?'}
                {modal.type === 'error' && modal.title}
              </h3>
              <button
                type="button"
                onClick={closeModal}
                aria-label="Close"
                className="w-8 h-8 rounded-lg hover:bg-[#F5F2EA] text-[#57534E] font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>

            <div className="p-5 text-[13px] text-[#44403C]">
              {(modal.type === 'new-folder' || modal.type === 'rename') && (
                <>
                  <label className="block text-xs font-bold text-[#171717] mb-1.5" htmlFor="cwModalInput">
                    {modal.type === 'new-folder' ? 'Folder Name' : 'New Name'}
                  </label>
                  <input
                    id="cwModalInput"
                    type="text"
                    autoFocus
                    value={inputValue}
                    onChange={(e) => setInputValue(e.target.value)}
                    placeholder={modal.type === 'new-folder' ? 'e.g., Module 1' : ''}
                    className="w-full px-3 py-2.5 rounded-[10px] border border-[#D6D3D1] text-[13px] text-[#171717] focus:outline-none focus:border-[#171717]"
                  />
                  {modal.type === 'new-folder' && (
                    <p className="text-xs text-[#858174] mt-2">
                      Location: <strong className="text-[#171717]">{modal.parentId ? (foldersById.get(modal.parentId)?.name || 'Selected folder') : 'Sangam coursework'}</strong>
                    </p>
                  )}
                </>
              )}

              {modal.type === 'move' && (
                <div className="space-y-1.5 max-h-[260px] overflow-y-auto pr-1">
                  <p className="text-xs text-[#858174] mb-2">
                    Select a valid destination inside <strong>Sangam coursework</strong>.
                  </p>
                  {moveOptions.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={opt.disabled}
                      onClick={() => setMoveTargetId(opt.id)}
                      className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-[10px] border text-[12.5px] font-semibold text-left cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                        moveTargetId === opt.id
                          ? 'border-[#171717] bg-[#FAF8F3] text-[#171717]'
                          : 'border-[#E7E5E4] bg-white text-[#171717] hover:bg-[#FAF8F3]'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 min-w-0 truncate">
                        <FolderIcon />
                        <span className="truncate">{opt.name}</span>
                      </span>
                      {opt.note && <span className="text-[11px] text-[#858174] whitespace-nowrap">{opt.note}</span>}
                    </button>
                  ))}
                </div>
              )}

              {modal.type === 'trash' && (
                <>
                  <p className="m-0">
                    Move <strong className="text-[#171717]">{modal.item.name}</strong> to recoverable Google Drive Trash?
                  </p>
                  <div className="mt-3 p-3 rounded-[10px] bg-amber-50 border border-amber-200 text-amber-900 text-xs leading-relaxed">
                    <strong>Recoverable only:</strong> Sangam never permanently deletes files. Restore from Google Drive Trash if needed.
                  </div>
                </>
              )}

              {modal.type === 'error' && <p className="m-0">{modal.message}</p>}

              {modalError && (
                <div className="mt-3 p-2.5 rounded-[10px] bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">
                  {modalError}
                </div>
              )}
            </div>

            <div className="px-5 py-3.5 border-t border-[#EDE9DF] bg-[#FAF9F6] flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={closeModal}
                disabled={modalBusy}
                className="px-3.5 py-2 rounded-[11px] bg-white border border-[#D8D1C3] text-[#171717] text-xs font-bold hover:bg-[#FAF8F3] cursor-pointer disabled:opacity-50"
              >
                {modal.type === 'error' ? 'Close' : 'Cancel'}
              </button>
              {modal.type !== 'error' && (
                <button
                  type="submit"
                  disabled={modalBusy || (modal.type === 'move' && moveTargetId === '__UNSET__')}
                  className={`px-3.5 py-2 rounded-[11px] text-white text-xs font-bold cursor-pointer disabled:opacity-50 ${
                    modal.type === 'trash' ? 'bg-red-600 hover:bg-red-700' : 'bg-[#171717] hover:bg-[#2D2D2D]'
                  }`}
                >
                  {modalBusy
                    ? 'Saving...'
                    : modal.type === 'new-folder'
                      ? 'Create Folder'
                      : modal.type === 'rename'
                        ? 'Save Name'
                        : modal.type === 'move'
                          ? 'Move Here'
                          : 'Move to Trash'}
                </button>
              )}
            </div>
          </form>
        </div>,
        document.body
      )}

      {/* File Preview Modal (portaled to document.body) */}
      {previewState && createPortal(
        <div
          className="fixed inset-0 z-[9996] bg-[#171717]/55 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              if (previewState.blobUrl) URL.revokeObjectURL(previewState.blobUrl);
              setPreviewState(null);
            }
          }}
        >
          <div className="w-full max-w-4xl bg-white border border-[#DDD6C7] rounded-[18px] shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-5 py-3.5 border-b border-[#EDE9DF] flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-sm font-extrabold text-[#171717] truncate">{previewState.file.name}</h3>
                <p className="text-[11px] text-[#858174]">
                  {formatFileSize(previewState.file.size)} · {formatDate(previewState.file.modified ? new Date(previewState.file.modified).toISOString() : null)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleDownload(previewState.file)}
                  className="px-3 py-1.5 rounded-[10px] bg-white border border-[#D8D1C3] text-xs font-bold text-[#171717] hover:bg-[#FAF8F3] cursor-pointer"
                >
                  Download
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (previewState.blobUrl) URL.revokeObjectURL(previewState.blobUrl);
                    setPreviewState(null);
                  }}
                  aria-label="Close preview"
                  className="w-8 h-8 rounded-lg hover:bg-[#F5F2EA] text-[#57534E] font-bold cursor-pointer"
                >
                  ✕
                </button>
              </div>
            </div>
            <div className="flex-1 min-h-[420px] bg-[#F5F5F3] flex items-center justify-center p-3 overflow-auto">
              {previewState.loading ? (
                <div className="w-7 h-7 border-3 border-[#171717] border-t-transparent rounded-full animate-spin" />
              ) : previewState.error ? (
                <div className="text-center text-xs text-rose-700 font-semibold max-w-md">{previewState.error}</div>
              ) : previewState.mimeType?.startsWith('image/') ? (
                <img src={previewState.blobUrl} alt={previewState.file.name} className="max-w-full max-h-[72vh] object-contain rounded-lg" />
              ) : (
                <iframe
                  title={previewState.file.name}
                  src={previewState.blobUrl}
                  className="w-full h-[72vh] rounded-lg bg-white border border-[#E5E4DE]"
                />
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
