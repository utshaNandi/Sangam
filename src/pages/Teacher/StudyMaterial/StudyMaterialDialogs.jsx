import { useEffect, useMemo, useRef, useState } from 'react';
import { FileTypeMark, PaperclipIcon, RefIcon } from './refIcons.jsx';
import {
  formatBytes,
  getPreviewKind,
  loadFileBlob,
  renderPdfPageToCanvas,
  triggerBlobDownload,
} from './pdfEngine.js';

function useModalDialog(onRequestClose) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return undefined;
    const prev = document.activeElement;
    if (!dialog.open) dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      if (prev instanceof HTMLElement) prev.focus({ preventScroll: true });
    };
  }, []);

  const handleBackdropClick = (e) => {
    const dialog = ref.current;
    if (e.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      onRequestClose();
    }
  };

  return { ref, handleBackdropClick };
}

function useStageMedia({ file, pageNum, repo, large, className = '', onPageCount, onError }) {
  const containerRef = useRef(null);
  const reqKey = `${file?.id || ''}:${pageNum}:${large ? 1 : 0}`;
  const [status, setStatus] = useState({ key: '', busy: false, errorMsg: '' });
  const kind = getPreviewKind(file);

  useEffect(() => {
    const host = containerRef.current;
    if (!host || kind === 'other') return undefined;
    host.replaceChildren();

    const controller = new AbortController();
    let imgObjectUrl = '';

    (async () => {
      if (kind === 'image') {
        const blob = await loadFileBlob(file, repo);
        if (controller.signal.aborted) return;
        imgObjectUrl = URL.createObjectURL(blob);
        const img = new Image();
        img.src = imgObjectUrl;
        img.alt = file.name || 'Attachment image';
        img.className = className;
        await img.decode();
        if (controller.signal.aborted) {
          URL.revokeObjectURL(imgObjectUrl);
          imgObjectUrl = '';
          return;
        }
        host.replaceChildren(img);
        onPageCount?.(1);
        setStatus({ key: reqKey, busy: false, errorMsg: '' });
      } else {
        const rendered = await renderPdfPageToCanvas(file, pageNum, large, repo, controller.signal);
        if (!rendered || controller.signal.aborted) return;
        rendered.canvas.className = className;
        rendered.canvas.setAttribute('aria-label', `${file.name}, page ${rendered.page}`);
        host.replaceChildren(rendered.canvas);
        onPageCount?.(rendered.numPages);
        setStatus({ key: reqKey, busy: false, errorMsg: '' });
      }
    })().catch((err) => {
      if (controller.signal.aborted) return;
      const msg =
        err?.name === 'PasswordException'
          ? 'This PDF needs a password. Download it to open.'
          : 'This file could not be previewed.';
      setStatus({ key: reqKey, busy: false, errorMsg: msg });
      onError?.(msg);
    });

    return () => {
      controller.abort();
      if (imgObjectUrl) URL.revokeObjectURL(imgObjectUrl);
    };
  }, [file, pageNum, repo, large, kind, className, onPageCount, onError, reqKey]);

  const busy = kind !== 'other' && status.key !== reqKey;
  const errorMsg = status.key === reqKey ? status.errorMsg : '';
  return { containerRef, busy, errorMsg, kind };
}

export function NewFolderDialog({ existingNames, onCreate, onClose }) {
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef(null);
  const { ref, handleBackdropClick } = useModalDialog(() => {
    if (!busy) onClose();
  });

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (busy) return;
    const clean = name.trim();
    if (!clean || /[\\/]/.test(clean) || clean === '.' || clean === '..') {
      setError('Enter a folder name without slashes.');
      return;
    }
    if (existingNames.some((n) => n.toLowerCase() === clean.toLowerCase())) {
      setError('A folder with this name already exists here.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onCreate(clean);
      onClose();
    } catch (err) {
      setError(err?.message || 'Could not create folder.');
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={ref}
      aria-label="New folder"
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else onClose();
      }}
      onClick={handleBackdropClick}
    >
      <div className="row">
        <h2 className="ellipsis">New folder</h2>
        <span className="space" />
        <button type="button" id="close" aria-label="Close" title="Close" disabled={busy} onClick={onClose}>
          <RefIcon name="x" size={20} />
        </button>
      </div>
      <form onSubmit={handleSubmit}>
        <label>
          Folder name
          <input
            ref={inputRef}
            required
            maxLength={80}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError('');
            }}
          />
        </label>
        {error && <p className="sm-edit-error" role="alert">{error}</p>}
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Creating…' : 'Create folder'}
        </button>
      </form>
    </dialog>
  );
}

export function ViewerDialog({ file, post, startPage = 1, sectionLabel, repo, onShare, onClose }) {
  const [pageNum, setPageNum] = useState(startPage);
  const [numPages, setNumPages] = useState(0);
  const [zoomed, setZoomed] = useState(false);
  const [dlError, setDlError] = useState('');
  const stageRef = useRef(null);
  const kind = getPreviewKind(file);
  const canPreview = kind === 'pdf' || kind === 'image';
  const { ref, handleBackdropClick } = useModalDialog(onClose);

  const { containerRef, busy, errorMsg } = useStageMedia({
    file,
    pageNum,
    repo,
    large: true,
    className: 'slide',
    onPageCount: setNumPages,
  });

  useEffect(() => {
    const onKey = (e) => {
      if (kind !== 'pdf' || numPages <= 1) return;
      if (e.key === 'ArrowLeft' && pageNum > 1) setPageNum((n) => n - 1);
      if (e.key === 'ArrowRight' && pageNum < numPages) setPageNum((n) => n + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [kind, numPages, pageNum]);

  useEffect(() => {
    if (stageRef.current) stageRef.current.scrollTo(0, 0);
  }, [pageNum]);

  const handleDownload = async () => {
    setDlError('');
    try {
      const blob = await loadFileBlob(file, repo);
      triggerBlobDownload(blob, file.name);
    } catch (err) {
      setDlError(err?.message || 'Unable to download this file.');
    }
  };

  return (
    <dialog
      ref={ref}
      className="viewer"
      aria-label={post?.title || file.name}
      onCancel={onClose}
      onClick={handleBackdropClick}
    >
      <div className="row">
        <h2 className="ellipsis">{post?.title || file.name}</h2>
        <span className="space" />
        <button type="button" id="download" aria-label="Download" title="Download" onClick={handleDownload}>
          <RefIcon name="download" size={20} />
        </button>
        <button type="button" id="close" aria-label="Close" title="Close" onClick={onClose}>
          <RefIcon name="x" size={20} />
        </button>
      </div>
      {post?.description && <p>{post.description}</p>}
      {dlError && <p className="sm-edit-error" role="alert">{dlError}</p>}
      {canPreview ? (
        <>
          <div id="stage" className={zoomed ? 'zoom' : ''} ref={stageRef}>
            {busy && <span className="sm-spinner" role="status" aria-label="Loading preview" />}
            {/* Dedicated empty DOM node for imperative canvas/img mounts so React never hits NotFoundError on removeChild */}
            <div
              ref={containerRef}
              className="sm-stage-media"
              style={{ display: busy || errorMsg ? 'none' : undefined }}
            />
          </div>
          {errorMsg && <p className="sm-edit-error" style={{ textAlign: 'center', marginBottom: 8 }}>{errorMsg}</p>}
          <div className="row nav">
            {kind === 'pdf' && numPages > 1 && (
              <>
                <button
                  type="button"
                  id="prev"
                  aria-label="Previous page"
                  title="Previous page"
                  disabled={pageNum <= 1}
                  onClick={() => setPageNum((n) => Math.max(1, n - 1))}
                >
                  <RefIcon name="chevron-left" size={20} />
                </button>
                <span id="num">{pageNum} / {numPages}</span>
                <button
                  type="button"
                  id="next"
                  aria-label="Next page"
                  title="Next page"
                  disabled={pageNum >= numPages}
                  onClick={() => setPageNum((n) => Math.min(numPages, n + 1))}
                >
                  <RefIcon name="chevron-right" size={20} />
                </button>
              </>
            )}
            <button type="button" id="zoom" onClick={() => setZoomed((z) => !z)}>
              {zoomed ? 'Fit page' : 'Zoom in'}
            </button>
          </div>
        </>
      ) : (
        <p style={{ margin: '22px 0' }}>Download this file to open it on your device.</p>
      )}
      {!post && onShare && (
        <button type="button" id="share" className="primary" style={{ margin: '15px auto 0' }} onClick={onShare}>
          Add to {sectionLabel}
        </button>
      )}
    </dialog>
  );
}

export function ComposerDialog({ teacher, group, driveFolders, driveFiles, repo, onUploadSingle, onPublished, onClose, initialFile = null }) {
  const [attachment, setAttachment] = useState(initialFile);
  const [title, setTitle] = useState('');
  const [desc, setDesc] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [enlarged, setEnlarged] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [pageNum, setPageNum] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const submitLock = useRef(false);
  const titleRef = useRef(null);
  const fileInputRef = useRef(null);
  const searchInputRef = useRef(null);
  const dropBtnRef = useRef(null);
  const expandBtnRef = useRef(null);
  const pickBtnRef = useRef(null);
  const bodyRef = useRef(null);
  const mediaWrapRef = useRef(null);

  const today = useMemo(() => new Date(), []);
  const dateLabel = useMemo(
    () => today.toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit', year: '2-digit' }),
    [today]
  );

  const { ref, handleBackdropClick } = useModalDialog(() => {
    if (publishing) return;
    if (enlarged) {
      setEnlarged(false);
      expandBtnRef.current?.focus({ preventScroll: true });
    } else if (pickerOpen) {
      setPickerOpen(false);
      pickBtnRef.current?.focus({ preventScroll: true });
    } else {
      onClose();
    }
  });

  useEffect(() => {
    if (matchMedia('(pointer:fine)').matches) {
      titleRef.current?.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    if (pickerOpen) {
      searchInputRef.current?.focus({ preventScroll: true });
    }
  }, [pickerOpen]);

  const kind = getPreviewKind(attachment);
  const canPreview = Boolean(attachment && (kind === 'pdf' || kind === 'image'));

  // Render preview media for attached file
  const previewKey = `${attachment?.id || ''}:${pageNum}`;
  const [previewStatus, setPreviewStatus] = useState({ key: '', error: '' });
  useEffect(() => {
    const host = mediaWrapRef.current;
    if (!host) return undefined;
    host.replaceChildren();
    if (!attachment || !canPreview) return undefined;

    const controller = new AbortController();
    let objectUrl = '';

    (async () => {
      if (kind === 'image') {
        const blob = await loadFileBlob(attachment, repo);
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        const img = new Image();
        img.src = objectUrl;
        img.alt = `${attachment.name}, preview`;
        await img.decode();
        if (controller.signal.aborted) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = '';
          return;
        }
        host.replaceChildren(img);
        setNumPages(1);
        setPreviewStatus({ key: previewKey, error: '' });
      } else {
        const rendered = await renderPdfPageToCanvas(attachment, pageNum, true, repo, controller.signal);
        if (!rendered || controller.signal.aborted) return;
        rendered.canvas.setAttribute('aria-label', `${attachment.name}, page ${rendered.page}`);
        host.replaceChildren(rendered.canvas);
        setNumPages(rendered.numPages);
        setPreviewStatus({ key: previewKey, error: '' });
      }
    })().catch((err) => {
      if (controller.signal.aborted) return;
      setPreviewStatus({
        key: previewKey,
        error:
          err?.name === 'PasswordException'
            ? 'This PDF needs a password. Download it to open.'
            : 'This file could not be previewed.',
      });
    });

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment, pageNum, canPreview, kind, repo, previewKey]);
  const previewBusy = Boolean(attachment && canPreview && previewStatus.key !== previewKey);
  const previewError = previewStatus.key === previewKey ? previewStatus.error : '';

  useEffect(() => {
    const onKey = (e) => {
      if (pickerOpen || !attachment || kind !== 'pdf' || numPages <= 1) return;
      if (e.target instanceof HTMLElement && e.target.matches('input, textarea')) return;
      if (e.key === 'ArrowLeft' && pageNum > 1) setPageNum((n) => n - 1);
      if (e.key === 'ArrowRight' && pageNum < numPages) setPageNum((n) => n + 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pickerOpen, attachment, kind, numPages, pageNum]);

  const folderMap = useMemo(() => new Map(driveFolders.map((f) => [f.id, f])), [driveFolders]);

  const pickerResults = useMemo(() => {
    const q = pickerQuery.trim().toLowerCase();
    return driveFiles
      .filter((f) => f.inDrive !== false)
      .map((f) => {
        const segments = [];
        let dir = folderMap.get(f.parent);
        const guard = new Set();
        while (dir && !guard.has(dir.id)) {
          guard.add(dir.id);
          segments.unshift(dir.name);
          dir = folderMap.get(dir.parent);
        }
        const location = ['My Drive', ...segments].join(' / ');
        return { file: f, location };
      })
      .filter(({ file, location }) => `${file.name} ${location}`.toLowerCase().includes(q));
  }, [driveFiles, folderMap, pickerQuery]);

  const selectFile = (nextFile) => {
    if (enlarged) setEnlarged(false);
    setMessage('');
    setPickerOpen(false);
    setPageNum(1);
    setNumPages(0);
    setAttachment(nextFile);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    if (!nextFile) {
      dropBtnRef.current?.focus({ preventScroll: true });
    } else if (matchMedia('(pointer:fine)').matches) {
      titleRef.current?.focus({ preventScroll: true });
    }
  };

  const handleLocalFiles = async (fileList) => {
    const files = Array.from(fileList || []);
    if (pending || publishing || !files.length) return;
    if (files.length > 1) {
      setMessage('Choose one file per material.');
      return;
    }
    setPending(true);
    setMessage('Loading attachment…');
    try {
      const uploaded = await onUploadSingle(files[0]);
      if (uploaded) {
        selectFile(uploaded);
      } else {
        setMessage('Could not upload this file. Try another one.');
      }
    } catch (err) {
      setMessage(err?.message || 'Could not upload this file. Try another one.');
    } finally {
      setPending(false);
    }
  };

  const handleDownload = async () => {
    if (!attachment) return;
    try {
      const blob = await loadFileBlob(attachment, repo);
      triggerBlobDownload(blob, attachment.name);
    } catch (err) {
      setMessage(err?.message || 'Could not download attachment.');
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (pending || publishing || submitLock.current) return;
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      titleRef.current?.setCustomValidity('Enter a title.');
      titleRef.current?.reportValidity();
      return;
    }
    if (!attachment) {
      setMessage('Attach a file or choose one from My Drive.');
      return;
    }
    submitLock.current = true;
    setPublishing(true);
    setMessage('');
    try {
      await repo.publish({
        file: attachment,
        title: cleanTitle,
        description: desc.trim(),
      });
      await onPublished(group.section);
      onClose();
    } catch (err) {
      setMessage(err?.message || 'Could not publish study material. Your draft is preserved.');
      setPublishing(false);
      submitLock.current = false;
    }
  };

  return (
    <dialog
      ref={ref}
      className={`composer${enlarged ? ' expanded-preview' : ''}`}
      aria-label="Add material"
      onCancel={(e) => {
        if (publishing) {
          e.preventDefault();
        } else if (enlarged) {
          e.preventDefault();
          setEnlarged(false);
          expandBtnRef.current?.focus({ preventScroll: true });
        } else if (pickerOpen) {
          e.preventDefault();
          setPickerOpen(false);
          pickBtnRef.current?.focus({ preventScroll: true });
        } else {
          onClose();
        }
      }}
      onClick={handleBackdropClick}
    >
      <form id="material-form" onSubmit={handleSubmit} noValidate>
        <div className="author-line">
          <div id="author" style={{ display: 'flex', alignItems: 'center', cursor: 'default' }}>
            <span className="author-photo">
              <img src={teacher.avatar} alt="" />
            </span>
            <span className="author-details">
              <strong className="ellipsis" id="author-name">{teacher.name}</strong>
              <span className="author-sub">
                <span className="ellipsis" id="author-email" title={teacher.email}>{teacher.email}</span>
                <span aria-hidden="true">•</span>
                <time dateTime={today.toISOString()}>{dateLabel}</time>
              </span>
            </span>
          </div>
          <button
            type="button"
            id="close-composer"
            aria-label="Close"
            title="Close"
            disabled={publishing}
            onClick={onClose}
          >
            <RefIcon name="x" size={19} />
          </button>
        </div>

        <div className="composer-body" ref={bodyRef}>
          <div
            id="attachment"
            role="region"
            aria-label="Material preview"
            className={dragging ? 'dragging' : ''}
            inert={pending || undefined}
            onDragOver={(e) => {
              if (!e.dataTransfer?.types?.includes('Files')) return;
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              handleLocalFiles(e.dataTransfer?.files);
            }}
          >
            <button
              ref={dropBtnRef}
              type="button"
              id="drop-file"
              aria-label="Browse files on this device"
              hidden={pickerOpen || Boolean(attachment)}
              onClick={() => fileInputRef.current?.click()}
            >
              <span className="paper-stack" aria-hidden="true">
                <span className="photo-sheet"><RefIcon name="image" size={27} /></span>
                <span className="pdf-sheet"><FileTypeMark file={{ name: 'a.pdf', type: 'application/pdf' }} /></span>
              </span>
              <span>Drop a file here or <u>browse</u></span>
            </button>

            <div id="attachment-view" hidden={pickerOpen || !attachment}>
              <div className="file-line">
                <PaperclipIcon />
                <span id="attached-name" className="ellipsis" title={attachment?.name || ''}>
                  {attachment?.name || ''}
                </span>
                <span id="attached-size">{formatBytes(attachment?.size)}</span>
                <span className="space" />
                <div id="preview-controls" hidden={!(kind === 'pdf' && numPages > 1)}>
                  <button
                    type="button"
                    id="back-page"
                    aria-label="Previous page"
                    title="Previous page"
                    disabled={pageNum <= 1}
                    onClick={() => setPageNum((n) => Math.max(1, n - 1))}
                  >
                    <RefIcon name="chevron-left" size={19} />
                  </button>
                  <span id="page-counter" aria-live="polite">{pageNum} / {numPages || 1}</span>
                  <button
                    type="button"
                    id="forward-page"
                    aria-label="Next page"
                    title="Next page"
                    disabled={pageNum >= numPages}
                    onClick={() => setPageNum((n) => Math.min(numPages, n + 1))}
                  >
                    <RefIcon name="chevron-right" size={19} />
                  </button>
                </div>
                <button
                  type="button"
                  id="save-attachment"
                  aria-label="Download attachment"
                  title="Download attachment"
                  onClick={handleDownload}
                >
                  <RefIcon name="download" size={19} />
                </button>
                <button
                  ref={expandBtnRef}
                  type="button"
                  id="enlarge"
                  aria-label={enlarged ? 'Restore preview' : 'Expand preview'}
                  title={enlarged ? 'Restore preview' : 'Expand preview'}
                  hidden={!canPreview}
                  onClick={() => setEnlarged((v) => !v)}
                >
                  <RefIcon name={enlarged ? 'shrink' : 'expand'} size={19} />
                </button>
                <button
                  type="button"
                  id="detach"
                  aria-label="Remove attachment"
                  title="Remove attachment"
                  onClick={() => selectFile(null)}
                >
                  <RefIcon name="x" size={19} />
                </button>
              </div>
              <div className="preview-surface">
                <div id="preview-media" aria-busy={previewBusy ? 'true' : undefined}>
                  <div
                    ref={mediaWrapRef}
                    style={{
                      width: '100%',
                      height: '100%',
                      display: canPreview && !previewError ? 'flex' : 'none',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  />
                  {!canPreview && attachment && 'Preview unavailable for this file type.'}
                  {previewError && previewError}
                </div>
              </div>
            </div>

            <div id="drive-chooser" hidden={!pickerOpen}>
              <div className="file-line">
                <RefIcon name="search" size={17} />
                <input
                  ref={searchInputRef}
                  type="search"
                  id="find-in-drive"
                  placeholder="Search My Drive"
                  aria-label="Search My Drive"
                  autoComplete="off"
                  value={pickerQuery}
                  onChange={(e) => setPickerQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.preventDefault();
                  }}
                />
                <button
                  type="button"
                  id="close-chooser"
                  aria-label="Close file picker"
                  title="Close file picker"
                  onClick={() => {
                    setPickerOpen(false);
                    pickBtnRef.current?.focus({ preventScroll: true });
                  }}
                >
                  <RefIcon name="x" size={19} />
                </button>
              </div>
              <div id="drive-results">
                {pickerResults.length === 0
                  ? (pickerQuery.trim() ? 'No matching files.' : 'My Drive is empty.')
                  : pickerResults.map(({ file, location }) => (
                    <button
                      key={file.id}
                      type="button"
                      title={`${location} / ${file.name}`}
                      onClick={() => selectFile(file)}
                    >
                      <FileTypeMark file={file} />
                      <span className="ellipsis">
                        <span className="ellipsis">{file.name}</span>
                        <small className="ellipsis">{location}</small>
                      </span>
                    </button>
                  ))}
              </div>
            </div>
          </div>

          <input
            ref={titleRef}
            id="material-title"
            type="text"
            placeholder="Title"
            required
            aria-label="Title"
            maxLength={100}
            autoComplete="off"
            value={title}
            disabled={publishing}
            onChange={(e) => {
              e.target.setCustomValidity('');
              setTitle(e.target.value);
              setMessage('');
            }}
          />
          <textarea
            id="material-desc"
            placeholder="Write a description…"
            aria-label="Description"
            maxLength={450}
            value={desc}
            disabled={publishing}
            onChange={(e) => setDesc(e.target.value)}
          />
        </div>

        <div id="form-message" role="status">{message}</div>

        <div className="composer-actions">
          <button
            id="attach-material"
            type="button"
            aria-label="Attach material"
            disabled={pending || publishing}
            onClick={() => fileInputRef.current?.click()}
          >
            <PaperclipIcon />
            Attach material
          </button>
          <span className="action-divider" />
          <button
            ref={pickBtnRef}
            id="pick-drive"
            type="button"
            aria-label="Choose from My Drive"
            aria-expanded={pickerOpen}
            disabled={pending || publishing}
            onClick={() => {
              setMessage('');
              setPickerOpen((prev) => {
                const next = !prev;
                if (next) {
                  setPickerQuery('');
                  if (bodyRef.current) bodyRef.current.scrollTop = 0;
                }
                return next;
              });
            }}
          >
            <RefIcon name="hard-drive" size={20} />
            My Drive
          </button>
          <span className="space" />
          <button id="publish" type="submit" className="primary" disabled={pending || publishing}>
            {publishing ? 'Publishing…' : 'Publish'}
          </button>
        </div>

        <input
          ref={fileInputRef}
          id="local-file"
          type="file"
          hidden
          onChange={(e) => {
            handleLocalFiles(e.target.files);
            e.target.value = '';
          }}
        />
      </form>
    </dialog>
  );
}

export function EditMaterialDialog({
  post,
  group,
  driveFiles,
  onUploadSingle,
  onSave,
  onRemove,
  onClose,
}) {
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [selectedFileId, setSelectedFileId] = useState(post.driveFileId || '');
  const [title, setTitle] = useState(post.title || '');
  const [desc, setDesc] = useState(post.description || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [extraChoices, setExtraChoices] = useState([]);
  const { ref, handleBackdropClick } = useModalDialog(() => {
    if (!busy) onClose();
  });

  const choices = useMemo(() => {
    const base = driveFiles.filter((f) => f.inDrive !== false);
    const seen = new Set(base.map((f) => f.id));
    for (const ex of extraChoices) {
      if (!seen.has(ex.id)) base.push(ex);
    }
    return base;
  }, [driveFiles, extraChoices]);

  const classPathText = [group.institution, group.department, group.year, group.section]
    .filter(Boolean)
    .join(' / ');

  const handleUploadReplace = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || busy) return;
    setBusy(true);
    setError('');
    try {
      const uploaded = await onUploadSingle(file);
      if (uploaded) {
        setExtraChoices((prev) => [...prev, uploaded]);
        setSelectedFileId(uploaded.id);
      }
    } catch (err) {
      setError(err?.message || 'Upload failed.');
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (busy) return;
    if (!title.trim()) {
      setError('Enter a title.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onSave({
        materialId: post.id,
        title: title.trim(),
        description: desc.trim(),
        driveFileId: selectedFileId && selectedFileId !== post.driveFileId ? selectedFileId : null,
      });
      onClose();
    } catch (err) {
      setError(err?.message || 'Could not save changes.');
      setBusy(false);
    }
  };

  const handleConfirmRemove = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onRemove(post.id);
      onClose();
    } catch (err) {
      setError(err?.message || 'Could not remove material.');
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={ref}
      aria-label={confirmRemove ? 'Remove material?' : 'Edit material'}
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else onClose();
      }}
      onClick={handleBackdropClick}
    >
      <div className="row">
        <h2 className="ellipsis">{confirmRemove ? 'Remove material?' : 'Edit material'}</h2>
        <span className="space" />
        <button type="button" id="close" aria-label="Close" title="Close" disabled={busy} onClick={onClose}>
          <RefIcon name="x" size={20} />
        </button>
      </div>

      {confirmRemove ? (
        <>
          <p>The file will stay in My Drive.</p>
          {error && <p className="sm-edit-error" role="alert" style={{ marginTop: 12 }}>{error}</p>}
          <button
            type="button"
            id="yes"
            className="primary"
            style={{ marginTop: 20 }}
            disabled={busy}
            onClick={handleConfirmRemove}
          >
            {busy ? 'Removing…' : `Remove from ${group.section}`}
          </button>
        </>
      ) : (
        <>
          <p>{classPathText}</p>
          <form onSubmit={handleSave}>
            <label>
              My Drive
              <select
                id="choice"
                value={selectedFileId}
                onChange={(e) => setSelectedFileId(e.target.value)}
                disabled={busy}
              >
                <option value="">Keep current file</option>
                {choices.map((f) => (
                  <option key={f.id} value={f.id}>{f.name}</option>
                ))}
              </select>
            </label>
            <label>
              Or upload a file
              <input id="newfile" type="file" disabled={busy} onChange={handleUploadReplace} />
            </label>
            <label>
              Title
              <input
                id="title"
                required
                maxLength={100}
                value={title}
                disabled={busy}
                onChange={(e) => {
                  setTitle(e.target.value);
                  setError('');
                }}
              />
            </label>
            <label>
              Description
              <textarea
                rows={3}
                maxLength={450}
                value={desc}
                disabled={busy}
                onChange={(e) => setDesc(e.target.value)}
              />
            </label>
            {error && <p className="sm-edit-error" role="alert">{error}</p>}
            <button type="submit" className="primary" disabled={busy}>
              {busy ? 'Saving…' : 'Save changes'}
            </button>
            <button
              type="button"
              id="remove"
              disabled={busy}
              onClick={() => {
                setError('');
                setConfirmRemove(true);
              }}
            >
              Remove from {group.section}
            </button>
          </form>
        </>
      )}
    </dialog>
  );
}
