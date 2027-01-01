import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useElasticDrop } from './ElasticDrop.jsx';
import { FOLDER_COLORS } from './fileKind.js';
import {
  CutoutClipDefs,
  FileTypeMark,
  FolderArt,
  RefIcon,
} from './refIcons.jsx';
import {
  getCachedPageCount,
  getPreviewKind,
  renderPdfThumbnailDataUrl,
  loadFileBlob,
  setPdfEngineScope,
} from './pdfEngine.js';
import {
  ComposerDialog,
  EditMaterialDialog,
  NewFolderDialog,
  ViewerDialog,
} from './StudyMaterialDialogs.jsx';
import './studyMaterialRef.css';
import { useUploadTracker } from '../../../hooks/useUploadTracker.js';
import { UploadProgressBar } from '../../../components/UploadProgressBar.jsx';
import { buildHandoffToken, resolveInitialHandoffAction } from '../../../utils/studyMaterialHandoff.js';

const DATE_FMT = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});

function MaterialCard({ post, file, repo, paused, onOpen, onEdit }) {
  const boxRef = useRef(null);
  const timerRef = useRef(null);
  const seqRef = useRef(0);
  const activePageRef = useRef(1);
  const totalPagesRef = useRef(getCachedPageCount(file.id) || 0);
  const kind = getPreviewKind(file);
  const [badgeText, setBadgeText] = useState(() => {
    if (kind === 'image') return 'Image';
    const cachedCount = getCachedPageCount(file.id);
    if (cachedCount) return `${cachedCount} ${cachedCount === 1 ? 'page' : 'pages'}`;
    return '';
  });
  const [inside, setInside] = useState(false);

  const paintPage = useCallback(
    async (pageNumber) => {
      const box = boxRef.current;
      if (!box) return;
      const run = ++seqRef.current;

      if (kind === 'other') {
        return;
      }

      try {
        let nextNode = null;
        let numPages = 1;
        if (kind === 'image') {
          const blob = await loadFileBlob(file, repo);
          if (seqRef.current !== run || !box.isConnected) return;
          const objectUrl = URL.createObjectURL(blob);
          const img = new Image();
          img.src = objectUrl;
          img.alt = post.title || file.name;
          await img.decode();
          if (seqRef.current !== run || !box.isConnected) {
            URL.revokeObjectURL(objectUrl);
            return;
          }
          img.dataset.objUrl = objectUrl;
          nextNode = img;
          setBadgeText('Image');
        } else {
          const rendered = await renderPdfThumbnailDataUrl(file, pageNumber, repo);
          if (!rendered || seqRef.current !== run || !box.isConnected) return;
          numPages = rendered.numPages;
          totalPagesRef.current = numPages;
          const img = new Image();
          img.src = rendered.src;
          img.alt = `${file.name} · Page ${rendered.page}`;
          if (rendered.page > 1) img.className = 'inner-page';
          nextNode = img;
          activePageRef.current = rendered.page;
          setInside(rendered.page > 1);
          setBadgeText(
            rendered.page === 1
              ? `${numPages} ${numPages === 1 ? 'page' : 'pages'}`
              : `${rendered.page} / ${numPages}`
          );
        }

        const old = box.querySelector('canvas, img');
        box.prepend(nextNode);
        if (old) {
          nextNode.style.transform = 'translateX(100%)';
          void nextNode.offsetWidth;
          old.style.transform = 'translateX(-100%)';
          nextNode.style.transform = 'translateX(0)';
          setTimeout(() => {
            if (old.dataset?.objUrl) URL.revokeObjectURL(old.dataset.objUrl);
            old.remove();
          }, 580);
        }
      } catch {
        if (seqRef.current === run) setBadgeText('Preview unavailable');
      }
    },
    [file, kind, post.title, repo]
  );

  useEffect(() => {
    const seqSnapshot = seqRef;
    const box = boxRef.current;
    const id = requestAnimationFrame(() => {
      void paintPage(1);
    });
    return () => {
      cancelAnimationFrame(id);
      clearInterval(timerRef.current);
      seqSnapshot.current += 1;
      if (box) {
        box.querySelectorAll('img[data-obj-url]').forEach((img) => {
          URL.revokeObjectURL(img.dataset.objUrl);
        });
      }
    };
  }, [paintPage]);

  useEffect(() => {
    if (paused) {
      clearInterval(timerRef.current);
    }
  }, [paused]);

  const handleMouseEnter = () => {
    if (kind !== 'pdf') return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    clearInterval(timerRef.current);
    timerRef.current = setInterval(() => {
      const total = totalPagesRef.current;
      if (paused || total <= 1) return;
      paintPage((activePageRef.current % total) + 1);
    }, 1650);
  };

  const handleMouseLeave = () => {
    clearInterval(timerRef.current);
    if (kind === 'pdf') {
      if (activePageRef.current !== 1) paintPage(1);
      else if (seqRef.current > 1) seqRef.current += 1;
    }
  };

  const formattedDate = useMemo(() => {
    try {
      return DATE_FMT.format(new Date(post.date || post.published));
    } catch {
      return '';
    }
  }, [post.date, post.published]);

  return (
    <article
      tabIndex={0}
      role="button"
      aria-label={`Open ${post.title}`}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onClick={() => {
        clearInterval(timerRef.current);
        onOpen(file, post, activePageRef.current || 1);
      }}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          e.currentTarget.click();
        }
      }}
    >
      <span className="card-paper" aria-hidden="true" />
      <span className="tab" aria-hidden="true">
        <FileTypeMark file={file} forCard />
      </span>
      <div
        ref={boxRef}
        className={`cover${inside ? ' inside' : ''}${kind === 'image' ? ' img-cover' : ''}${kind === 'other' ? ' non-preview' : ''}`}
      >
        {kind === 'other' && <RefIcon name="file" size={42} />}
        {badgeText && <span className="pages">{badgeText}</span>}
      </div>
      <div className="info">
        <h3>{post.title}</h3>
        <p>{post.description}</p>
      </div>
      <footer>
        <RefIcon name="calendar-days" size={15} />
        {formattedDate}
        <span className="space" />
        <button
          type="button"
          title="Material options"
          aria-label="Material options"
          onClick={(e) => {
            e.stopPropagation();
            clearInterval(timerRef.current);
            onEdit(post, file);
          }}
        >
          <RefIcon name="ellipsis" size={20} />
        </button>
      </footer>
    </article>
  );
}

export default function StudyMaterialRef({
  teacher,
  group,
  repo,
  subjectId = null,
  handoff = null,
  onConsumeHandoff = null,
  onDriveMutated = null,
  onExit
}) {
  const [catalog, setCatalog] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [here, setHere] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [sortIdx, setSortIdx] = useState(0); // 0: Newest, 1: Oldest, 2: Title A–Z
  const [listView, setListView] = useState(false);
  const [toastMsg, setToastMsg] = useState('');
  const [modal, setModal] = useState(null);
  const [resetAttr, setResetAttr] = useState(false);

  const toastTimerRef = useRef(null);
  const handoffConsumedRef = useRef('');
  const handoffRef = useRef(handoff);
  const onConsumeHandoffRef = useRef(onConsumeHandoff);
  useEffect(() => {
    handoffRef.current = handoff;
    onConsumeHandoffRef.current = onConsumeHandoff;
  }, [handoff, onConsumeHandoff]);
  const driveUploadTracker = useUploadTracker();
  const lastDriveUploadRef = useRef(null);
  const headingRef = useRef(null);
  const headingTitleRef = useRef(null);
  const uploadBtnRef = useRef(null);
  const arrowArtRef = useRef(null);
  const menuRef = useRef(null);
  const fanRef = useRef(null);
  const branchPathsRef = useRef([]);
  const menuButtonsRef = useRef([]);
  const drivePathRef = useRef(null);
  const driveTreeRef = useRef(null);
  const driveOffsetsRef = useRef(new Map());
  const mainRef = useRef(null);
  const railRef = useRef(null);
  const trackBarRef = useRef(null);
  const pagingRef = useRef(null);
  const earlierBtnRef = useRef(null);
  const laterBtnRef = useRef(null);
  const filesInputRef = useRef(null);
  const dirInputRef = useRef(null);

  const toast = useCallback((text) => {
    clearTimeout(toastTimerRef.current);
    setToastMsg(text);
    toastTimerRef.current = setTimeout(() => setToastMsg(''), 3400);
  }, []);

  useEffect(() => {
    setPdfEngineScope(`${teacher.id}|${group.id}`);
  }, [teacher.id, group.id]);

  const refresh = useCallback(async () => {
    try {
      const next = await repo.load();
      setCatalog(next);
      setLoadError('');
      if (next.driveConnected === false) {
        toast('Google Drive is not connected. Connect Drive in Settings to browse or upload files.');
      }
    } catch (err) {
      setLoadError(err?.message || 'Unable to load study materials.');
    }
  }, [repo, toast]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const next = await repo.load();
        if (cancelled) return;
        setCatalog(next);
        setLoadError('');
        const pendingHandoff = handoffRef.current;
        if (pendingHandoff) {
          const token = buildHandoffToken(pendingHandoff);
          if (token && handoffConsumedRef.current !== token) {
            handoffConsumedRef.current = token;
            const action = resolveInitialHandoffAction({ handoff: pendingHandoff, catalog: next });
            onConsumeHandoffRef.current?.();
            if (action.type === 'open_composer') {
              if (action.folderId) setHere(action.folderId);
              setModal({ type: 'composer', initialFile: action.file });
            } else if (action.type === 'open_edit') {
              setModal({ type: 'edit', post: action.post });
              if (action.notice) toast(action.notice);
            } else if (action.type === 'not_found' && action.notice) {
              toast(action.notice);
            }
          }
        }
        if (next.driveConnected === false) {
          toast('Google Drive is not connected. Connect Drive in Settings to browse or upload files.');
        }
      } catch (err) {
        if (!cancelled) setLoadError(err?.message || 'Unable to load study materials.');
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(toastTimerRef.current);
    };
  }, [repo, toast]);

  // Exact ResizeObserver-driven Bézier branch curves from reference app.js
  useLayoutEffect(() => {
    if (!catalog) return undefined;
    const trigger = uploadBtnRef.current;
    const menu = menuRef.current;
    const fan = fanRef.current;
    const arrow = arrowArtRef.current;
    const heading = headingRef.current;
    const h2 = headingTitleRef.current;
    if (!trigger || !menu || !fan || !arrow || !heading || !h2) return undefined;

    const layoutBranches = () => {
      const scale = arrow.offsetWidth / 28;
      if (!scale) return;
      const x = trigger.offsetLeft + trigger.offsetWidth / 2 + 4.5 * scale - menu.offsetLeft;
      const y = trigger.offsetTop + trigger.offsetHeight / 2 + 7.5 * scale + 26 + 5 - menu.offsetTop;
      const endX = menu.offsetWidth + 6;
      const buttons = menuButtonsRef.current.filter(Boolean);
      const endYs = buttons.map((a) => a.offsetTop + a.offsetHeight / 2);
      fan.style.transformOrigin = `${x}px ${y}px`;
      branchPathsRef.current.forEach((branch, i) => {
        if (!branch || endYs[i] == null) return;
        const endY = endYs[i];
        const dx = x - endX;
        const dy = endY - y;
        branch.setAttribute(
          'd',
          `M${x} ${y} C${x - dx * (0.64 - i * 0.32)} ${y + dy * (0.1 + i * 0.17)},${endX + dx * (0.25 + i * 0.19)} ${endY},${endX} ${endY}`
        );
      });
    };

    const ro = new ResizeObserver(layoutBranches);
    for (const part of [trigger, menu, heading, h2]) ro.observe(part);
    layoutBranches();
    return () => ro.disconnect();
  }, [catalog]);

  const setMenuState = useCallback((visible, focus = false) => {
    setMenuOpen(visible);
    setResetAttr(!visible);
    if (focus) {
      const target = visible ? menuButtonsRef.current[0] : uploadBtnRef.current;
      requestAnimationFrame(() => target?.focus({ preventScroll: true }));
    }
  }, []);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onOutside = (e) => {
      if (!e.target.closest?.('.upload-anchor')) {
        setMenuState(false, false);
      }
    };
    document.addEventListener('pointerdown', onOutside);
    document.addEventListener('focusin', onOutside);
    return () => {
      document.removeEventListener('pointerdown', onOutside);
      document.removeEventListener('focusin', onOutside);
    };
  }, [menuOpen, setMenuState]);

  useEffect(() => {
    const onEsc = (e) => {
      if (e.key !== 'Escape' || modal) return;
      if (menuOpen) {
        setMenuState(false, true);
        return;
      }
      if (!e.target?.matches?.('input')) {
        setDrawerOpen(false);
      }
    };
    document.addEventListener('keydown', onEsc);
    return () => document.removeEventListener('keydown', onEsc);
  }, [menuOpen, modal, setMenuState]);

  // Independent smooth wheel glide on My Drive (#tree) matching reference physics
  useEffect(() => {
    const treeEl = driveTreeRef.current;
    if (!treeEl) return undefined;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    let driveFrame = 0;
    let driveGoal = 0;
    let lastFrame = 0;

    const stop = () => {
      cancelAnimationFrame(driveFrame);
      driveFrame = 0;
    };
    const glide = (now) => {
      const dt = lastFrame ? Math.min(50, now - lastFrame) : 1000 / 60;
      lastFrame = now;
      driveGoal = Math.min(driveGoal, Math.max(0, treeEl.scrollHeight - treeEl.clientHeight));
      const distance = driveGoal - treeEl.scrollTop;
      if (Math.abs(distance) < 4) {
        treeEl.scrollTop = driveGoal;
        driveFrame = 0;
        return;
      }
      const amount = distance * (1 - Math.pow(0.78, (dt * 60) / 1000));
      treeEl.scrollTop += Math.sign(distance) * Math.max(1, Math.abs(amount));
      driveFrame = requestAnimationFrame(glide);
    };
    const onWheel = (e) => {
      if (e.ctrlKey || e.metaKey || menuOpen || !e.deltaY || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const end = treeEl.scrollHeight - treeEl.clientHeight;
      if (end <= 0) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? treeEl.clientHeight : 1;
      const start = driveFrame ? driveGoal : treeEl.scrollTop;
      driveGoal = Math.min(end, Math.max(0, start + e.deltaY * unit));
      if (reduce.matches) {
        stop();
        treeEl.scrollTop = driveGoal;
      } else if (!driveFrame) {
        lastFrame = 0;
        driveFrame = requestAnimationFrame(glide);
      }
    };

    treeEl.addEventListener('wheel', onWheel, { passive: false });
    for (const evName of ['pointerdown', 'touchstart', 'keydown', 'focusin']) {
      treeEl.addEventListener(evName, stop, { passive: true });
    }
    return () => {
      stop();
      treeEl.removeEventListener('wheel', onWheel);
      for (const evName of ['pointerdown', 'touchstart', 'keydown', 'focusin']) {
        treeEl.removeEventListener(evName, stop);
      }
    };
  }, [menuOpen, catalog]);

  const enterFolder = useCallback((nextId, restore = false) => {
    const treeEl = driveTreeRef.current;
    if (treeEl) {
      driveOffsetsRef.current.set(here, treeEl.scrollTop);
    }
    setHere(nextId);
    requestAnimationFrame(() => {
      if (driveTreeRef.current) {
        driveTreeRef.current.scrollTop = restore ? (driveOffsetsRef.current.get(nextId) || 0) : 0;
      }
    });
  }, [here]);

  useEffect(() => {
    if (drivePathRef.current) {
      drivePathRef.current.scrollLeft = drivePathRef.current.scrollWidth;
    }
  }, [here]);

  const folders = useMemo(() => catalog?.folders || [], [catalog]);
  const files = useMemo(() => catalog?.files || [], [catalog]);
  const materials = useMemo(() => catalog?.materials || [], [catalog]);

  const folderMap = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const fileMap = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);

  const breadcrumbChain = useMemo(() => {
    if (!here) return [];
    const chain = [];
    const guard = new Set();
    let cur = folderMap.get(here);
    while (cur && !guard.has(cur.id)) {
      guard.add(cur.id);
      chain.unshift(cur);
      cur = cur.parent ? folderMap.get(cur.parent) : null;
    }
    return [{ id: '', name: 'My Drive' }, ...chain];
  }, [here, folderMap]);

  const currentFolders = useMemo(
    () => folders.filter((f) => (f.parent || '') === here),
    [folders, here]
  );
  const currentFiles = useMemo(
    () => files.filter((f) => f.inDrive !== false && (f.parent || '') === here),
    [files, here]
  );

  const sectionLabel = group.section
    ? /^section\b/i.test(String(group.section).trim())
      ? String(group.section).trim()
      : `Section ${String(group.section).trim()}`
    : '';
  const canDirectDrop = Boolean(
    catalog &&
      catalog.driveConnected !== false &&
      !loadError &&
      !modal &&
      group.section &&
      !group.isYearWide
  );

  const drop = useElasticDrop({
    scope: JSON.stringify([
      teacher.id,
      group.id,
      subjectId ?? group.subjectId ?? null,
      group.section,
      Boolean(group.isYearWide),
    ]),
    zoneRef: railRef,
    sectionRef: mainRef,
    label: sectionLabel,
    enabled: canDirectDrop,
    files,
    materials,
    add: async (file) => {
      const material = await repo.publish({
        file,
        title: file.name.trim(),
        description: '',
      });
      if (!material) {
        throw new Error('Publication unconfirmed. Refresh before retrying.');
      }
      onDriveMutated?.();
      return material;
    },
    after: async (file, material, current) => {
      setSearch('');
      setDrawerOpen(false);
      try {
        const next = await repo.load();
        if (!current()) return false;
        setCatalog(next);
        setLoadError('');
      } catch {
        if (current()) toast('Added. Refresh to see the updated list.');
        return false;
      }
    },
  });

  const visibleMaterials = useMemo(() => {
    const term = search.toLowerCase().trim();
    return materials
      .filter((m) => fileMap.has(m.fileId))
      .map((m) => ({ post: m, file: fileMap.get(m.fileId) }))
      .filter(({ post, file }) =>
        `${post.title} ${post.description} ${file.name} ${post.course}`.toLowerCase().includes(term)
      )
      .sort(({ post: a }, { post: b }) => {
        if (sortIdx === 2) return a.title.localeCompare(b.title);
        return (sortIdx === 1 ? 1 : -1) * (a.published - b.published);
      });
  }, [materials, fileMap, search, sortIdx]);

  // Reference horizontal rail wheel easing & paging track indicator
  useLayoutEffect(() => {
    const rail = railRef.current;
    if (!rail) return undefined;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)');
    let wheelFrame = 0;
    let goal = 0;

    const updateRail = () => {
      const max = Math.max(0, rail.scrollWidth - rail.clientWidth);
      const x = Math.max(0, Math.min(max, rail.scrollLeft));
      if (earlierBtnRef.current) earlierBtnRef.current.disabled = x <= 1;
      if (laterBtnRef.current) laterBtnRef.current.disabled = x >= max - 1;
      if (pagingRef.current) pagingRef.current.hidden = max < 2 || listView;
      if (trackBarRef.current && rail.scrollWidth > 0) {
        trackBarRef.current.style.width = `${Math.min(100, (rail.clientWidth / rail.scrollWidth) * 100)}%`;
        trackBarRef.current.style.transform = `translateX(${(x / rail.clientWidth) * 100}%)`;
      }
    };

    const glide = () => {
      goal = Math.max(0, Math.min(goal, rail.scrollWidth - rail.clientWidth));
      const remaining = goal - rail.scrollLeft;
      if (Math.abs(remaining) < 4) {
        rail.scrollLeft = goal;
        wheelFrame = 0;
        return;
      }
      rail.scrollLeft += remaining * 0.22;
      wheelFrame = requestAnimationFrame(glide);
    };

    const stop = () => {
      cancelAnimationFrame(wheelFrame);
      wheelFrame = 0;
    };
    const onWheel = (e) => {
      if (e.ctrlKey || e.shiftKey || listView || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      const amount = e.deltaY * (e.deltaMode === 1 ? 18 : 1);
      if (amount > 0 ? rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 1 : rail.scrollLeft <= 1) return;
      e.preventDefault();
      const end = rail.scrollWidth - rail.clientWidth;
      goal = Math.min(end, Math.max(0, (wheelFrame ? goal : rail.scrollLeft) + amount));
      if (reduce.matches) rail.scrollLeft = goal;
      else if (!wheelFrame) wheelFrame = requestAnimationFrame(glide);
    };

    const ro = new ResizeObserver(updateRail);
    ro.observe(rail);
    rail.addEventListener('scroll', updateRail, { passive: true });
    rail.addEventListener('pointerdown', stop);
    rail.addEventListener('wheel', onWheel, { passive: false });
    updateRail();

    return () => {
      stop();
      ro.disconnect();
      rail.removeEventListener('scroll', updateRail);
      rail.removeEventListener('pointerdown', stop);
      rail.removeEventListener('wheel', onWheel);
    };
  }, [listView, visibleMaterials.length]);

  const shiftCards = (dir) => {
    const rail = railRef.current;
    const first = rail?.querySelector('article');
    if (!rail || !first || listView) return;
    const step = first.offsetWidth + parseFloat(getComputedStyle(rail).columnGap || '0');
    const next = (dir > 0 ? Math.floor((rail.scrollLeft + 3) / step) + 1 : Math.ceil((rail.scrollLeft - 3) / step) - 1) * step;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    rail.scrollTo({ left: next, behavior: reduce ? 'instant' : 'smooth' });
  };

  const handleUploadSelection = async (fileList, asDirectory = false) => {
    const selected = Array.from(fileList || []);
    if (!selected.length) return [];
    if (driveUploadTracker.isActive) {
      toast('An upload is already in progress. Cancel or wait for it to finish.');
      return [];
    }
    const targetFolderId = here || null;
    const targetName = here ? folderMap.get(here)?.name || 'folder' : 'My Drive';
    lastDriveUploadRef.current = { selected, targetFolderId, targetName, asDirectory };
    toast(`Saving ${selected.length} ${selected.length === 1 ? 'file' : 'files'} to ${targetName}…`);

    let added = [];
    let failed = [];

    const outcome = await driveUploadTracker.run({
      file: selected[0],
      resume: false,
      executor: async (transferOptions) => {
        const res = await repo.uploadFiles(selected, targetFolderId, asDirectory, transferOptions);
        added = res.added || [];
        failed = res.failed || [];
        if (failed.length && !added.length && failed[0]?.rawError) {
          throw failed[0].rawError;
        }
        return res;
      },
    });

    await refresh();

    if (outcome?.ok) {
      lastDriveUploadRef.current = null;
      if (outcome.completedBeforeCancel) {
        toast('Upload already completed.');
      } else if (failed.length) {
        if (added.length) onDriveMutated?.();
        toast(`Added ${added.length} files. Could not upload ${failed.length}: ${failed[0].error}`);
      } else if (added.length) {
        onDriveMutated?.();
        toast(`Added to ${targetName}`);
      }
    } else if (outcome?.info?.isCancelled) {
      toast('Upload cancelled.');
    } else if (outcome?.info) {
      toast(outcome.info.message);
    }
    return added;
  };

  const handleRetryDriveUpload = async () => {
    const last = lastDriveUploadRef.current;
    if (!last?.selected?.length || driveUploadTracker.isActive) return;
    const outcome = await driveUploadTracker.run({
      file: last.selected[0],
      resume: true,
      executor: async (transferOptions) => {
        const res = await repo.uploadFiles(last.selected, last.targetFolderId, last.asDirectory, transferOptions);
        if (res.failed?.length && !res.added?.length && res.failed[0]?.rawError) {
          throw res.failed[0].rawError;
        }
        return res;
      },
    });
    await refresh();
    if (outcome?.ok) {
      lastDriveUploadRef.current = null;
      if (outcome.result?.added?.length) onDriveMutated?.();
      toast(`Added to ${last.targetName}`);
    } else if (outcome?.info?.isCancelled) {
      toast('Upload cancelled.');
    } else if (outcome?.info) {
      toast(outcome.info.message);
    }
  };

  const handleUploadSingleForModal = async (file) => {
    const { added, failed } = await repo.uploadFiles([file], here || null, false);
    if (failed.length) throw (failed[0].rawError || new Error(failed[0].error || 'Upload failed.'));
    if (added.length) onDriveMutated?.();
    await refresh();
    return added[0] || null;
  };

  const handleGoBack = () => {
    if (here) {
      const parentId = folderMap.get(here)?.parent || '';
      enterFolder(parentId, true);
      return;
    }
    if (drawerOpen) {
      setDrawerOpen(false);
      return;
    }
    onExit?.();
  };

  if (!catalog) {
    return (
      <div className="sm-ref">
        <div className="sm-loading-center">
          {loadError ? (
            <div style={{ textAlign: 'center' }}>
              <p role="alert" style={{ color: '#944831', marginBottom: 14 }}>{loadError}</p>
              <button type="button" className="primary" onClick={refresh}>Try again</button>
            </div>
          ) : (
            <span className="sm-spinner" role="status" aria-label="Loading Study Material" />
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`sm-ref${drawerOpen ? ' opened' : ''}`}>
      <CutoutClipDefs />
      <div
        id="shade"
        onClick={() => {
          setMenuState(false, false);
          setDrawerOpen(false);
        }}
      />

      <aside aria-label="My Drive">
        <div className="row drive-heading" ref={headingRef}>
          <button
            type="button"
            id="go-back"
            aria-label="Go back"
            title="Go back"
            onClick={handleGoBack}
          >
            <RefIcon name="chevron-left" size={21} />
          </button>
          <h2 ref={headingTitleRef}>My Drive</h2>
          <div className="upload-anchor">
            <button
              ref={uploadBtnRef}
              type="button"
              id="upload"
              aria-label="Upload to Drive"
              aria-controls="drive-menu"
              aria-expanded={menuOpen}
              data-reset={resetAttr ? '' : undefined}
              onPointerEnter={() => setResetAttr(false)}
              onBlur={() => setResetAttr(false)}
              onClick={() => setMenuState(!menuOpen, false)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setMenuState(true, true);
                }
              }}
            >
              <span className="arrow-art" ref={arrowArtRef} aria-hidden="true">
                <svg viewBox="0 0 28 28">
                  <path d="M3 5H16.5Q18.5 5 18.5 7V7.2" />
                </svg>
                <span className="arrow-window">
                  <span className="arrow-motion">
                    <svg viewBox="0 0 28 28">
                      <path d="M18.5 -46V14.4M12 8L18.5 14.5L25 8" />
                    </svg>
                  </span>
                </span>
              </span>
            </button>

            <div
              ref={menuRef}
              id="drive-menu"
              role="group"
              aria-label="Drive actions"
              inert={!menuOpen}
              onKeyDown={(e) => {
                if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
                e.preventDefault();
                const btns = menuButtonsRef.current.filter(Boolean);
                const idx = btns.indexOf(document.activeElement);
                const nextIdx = (idx + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length;
                btns[nextIdx]?.focus();
              }}
            >
              <span className="branch-fan" ref={fanRef} aria-hidden="true">
                <svg className="branches" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round">
                  <path ref={(el) => { branchPathsRef.current[0] = el; }} />
                  <path ref={(el) => { branchPathsRef.current[1] = el; }} />
                  <path ref={(el) => { branchPathsRef.current[2] = el; }} />
                </svg>
              </span>
              <button
                ref={(el) => { menuButtonsRef.current[0] = el; }}
                type="button"
                id="upload-file"
                onClick={() => {
                  setMenuState(false, true);
                  filesInputRef.current?.click();
                }}
              >
                <RefIcon name="upload" size={18} />
                Upload file
              </button>
              <button
                ref={(el) => { menuButtonsRef.current[1] = el; }}
                type="button"
                id="upload-folder"
                onClick={() => {
                  setMenuState(false, true);
                  const inp = dirInputRef.current;
                  if (!inp || !('webkitdirectory' in inp)) {
                    toast('Your browser only supports file uploads.');
                    return;
                  }
                  inp.click();
                }}
              >
                <RefIcon name="folder-up" size={18} />
                Upload folder
              </button>
              <button
                ref={(el) => { menuButtonsRef.current[2] = el; }}
                type="button"
                id="folder"
                onClick={() => {
                  setMenuState(false, true);
                  setModal({ type: 'new-folder' });
                }}
              >
                <RefIcon name="folder-plus" size={18} />
                New folder
              </button>
            </div>
          </div>

          <button
            type="button"
            id="close-drive"
            title="Close My Drive"
            aria-label="Close My Drive"
            onClick={() => {
              setMenuState(false, false);
              setDrawerOpen(false);
            }}
          >
            <RefIcon name="x" size={18} />
          </button>
        </div>

        {/* Inline Upload Progress / Cancel / Retry (hidden when idle) */}
        {driveUploadTracker.state.phase !== 'idle' &&
          driveUploadTracker.state.phase !== 'file_selected' &&
          driveUploadTracker.state.phase !== 'completed' && (
            <div style={{ padding: '0 14px 10px' }}>
              <UploadProgressBar
                state={driveUploadTracker.state}
                onCancel={driveUploadTracker.cancel}
                onRetry={handleRetryDriveUpload}
                variant="warm"
                compact
              />
            </div>
          )}

        <div className="drive-list">
          <nav
            id="drive-path"
            ref={drivePathRef}
            aria-label="Folder path"
            aria-live="polite"
            inert={menuOpen}
            title={here ? breadcrumbChain.map((b) => b.name).join(' / ') : undefined}
            onWheel={(e) => {
              const el = drivePathRef.current;
              if (!el || e.ctrlKey || e.metaKey || e.deltaX || el.scrollWidth <= el.clientWidth) return;
              e.preventDefault();
              el.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 18 : 1);
            }}
          >
            {breadcrumbChain.map((crumb, i) => {
              const isCurrent = crumb.id === here;
              return (
                <span key={crumb.id || 'root'} style={{ display: 'inline-flex', alignItems: 'center', gap: 7, flex: 'none' }}>
                  {i > 0 && <i aria-hidden="true">/</i>}
                  {isCurrent ? (
                    <strong aria-current="location" title={crumb.name}>{crumb.name}</strong>
                  ) : (
                    <button type="button" title={crumb.name} onClick={() => enterFolder(crumb.id, true)}>
                      {crumb.name}
                    </button>
                  )}
                </span>
              );
            })}
          </nav>

          <div
            id="tree"
            ref={driveTreeRef}
            role="region"
            aria-label="Drive contents"
            tabIndex={0}
            inert={menuOpen}
          >
            <div className="slide" key={here || 'root'}>
              {catalog.driveConnected === false ? (
                <p className="sm-drive-notice">
                  Google Drive is not connected. Connect your Drive account in Settings to browse and upload files.
                </p>
              ) : (
                <>
                  {currentFolders.length > 0 && (
                    <>
                      <div className="caption">Folders</div>
                      {currentFolders.map((f, idx) => (
                        <button
                          key={f.id}
                          type="button"
                          className="entry folder-entry"
                          title={f.name}
                          onClick={() => enterFolder(f.id, false)}
                        >
                          <FolderArt color={FOLDER_COLORS[(f.color ?? idx) % FOLDER_COLORS.length]} />
                          <span>{f.name}</span>
                          <RefIcon name="chevron-right" size={16} />
                        </button>
                      ))}
                    </>
                  )}

                  {currentFiles.length > 0 && (
                    <>
                      <div className="caption">Files</div>
                      {currentFiles.map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          className="entry file-entry"
                          {...drop.row(f)}
                          aria-description={
                            group.isYearWide || !group.section || catalog.driveConnected === false || loadError
                              ? undefined
                              : 'Open to review or share. Shift plus Enter adds to this section.'
                          }
                          title={f.name}
                          onClick={() => setModal({ type: 'viewer', file: f, post: null, startPage: 1 })}
                        >
                          <FileTypeMark file={f} />
                          <span>{f.name}</span>
                        </button>
                      ))}
                    </>
                  )}

                  {currentFolders.length === 0 && currentFiles.length === 0 && (
                    <p className="empty">This folder is empty.</p>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </aside>

      {drop.overlay}
      <main ref={mainRef} aria-label="Study Material">
        <header>
          <button
            type="button"
            id="drawer"
            aria-label="Open My Drive"
            onClick={() => {
              setMenuState(false, false);
              setDrawerOpen((v) => !v);
            }}
          >
            <RefIcon name="panel-left" size={18} />
            My Drive
          </button>

          <div
            className="path"
            title={[group.institution, group.program, group.department, group.specialization, group.year, group.section]
              .filter(Boolean)
              .join(' / ')}
          >
            {group.institution} <i>/</i> {group.department}
            {group.specialization ? ` (${group.specialization})` : ''} <i>/</i> {group.year} <i>/</i>{' '}
            <strong>{group.section}</strong>
          </div>

          <button
            type="button"
            id="add"
            title="Add material"
            aria-label="Add material"
            onClick={() => setModal({ type: 'composer', initialFile: null })}
          >
            <RefIcon name="plus" size={21} />
          </button>

          <label className="search" title="Search materials">
            <RefIcon name="search" size={18} />
            <input
              type="search"
              placeholder=" "
              aria-label="Search materials"
              autoComplete="off"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>

          <span className="space" />
          <span id="count">{visibleMaterials.length} {visibleMaterials.length === 1 ? 'Material' : 'Materials'}</span>

          <label className="sort" title="Sort materials">
            <span><RefIcon name="arrow-down-wide-narrow" size={18} /></span>
            <select
              aria-label="Sort materials"
              value={sortIdx}
              onChange={(e) => setSortIdx(Number(e.target.value))}
            >
              <option value={0}>Newest first</option>
              <option value={1}>Oldest first</option>
              <option value={2}>Title A–Z</option>
            </select>
            <span><RefIcon name="chevron-down" size={18} /></span>
          </label>

          <div className="switch">
            <button
              type="button"
              title="Card view"
              aria-label="Card view"
              className={!listView ? 'on' : ''}
              onClick={() => {
                setListView(false);
                railRef.current?.scrollTo(0, 0);
              }}
            >
              <RefIcon name="layout-grid" size={18} />
            </button>
            <button
              type="button"
              title="List view"
              aria-label="List view"
              className={listView ? 'on' : ''}
              onClick={() => {
                setListView(true);
                railRef.current?.scrollTo(0, 0);
              }}
            >
              <RefIcon name="list" size={18} />
            </button>
          </div>
        </header>

        <section
          id="rail"
          ref={railRef}
          className={listView ? 'list' : ''}
          aria-label="Class materials"
          tabIndex={0}
          onKeyDown={(e) => {
            if (listView) return;
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              const dir = e.key === 'ArrowRight' ? 1 : -1;
              if (e.target === railRef.current) shiftCards(dir);
              else {
                const cardEl = e.target.closest?.('article');
                (dir === 1 ? cardEl?.nextElementSibling : cardEl?.previousElementSibling)?.focus();
              }
            }
          }}
        >
          {visibleMaterials.length === 0 ? (
            <div className="empty">
              {search.trim() ? 'No matching materials.' : 'Add a file from My Drive to share it here.'}
            </div>
          ) : (
            visibleMaterials.map(({ post, file }) => (
              <MaterialCard
                key={post.id}
                post={post}
                file={file}
                repo={repo}
                paused={Boolean(modal)}
                onOpen={(f, p, start) => setModal({ type: 'viewer', file: f, post: p, startPage: start })}
                onEdit={(p) => setModal({ type: 'edit', post: p })}
              />
            ))
          )}
        </section>

        <div className="row paging" ref={pagingRef}>
          <button
            type="button"
            id="earlier"
            ref={earlierBtnRef}
            aria-label="Scroll left"
            onClick={() => shiftCards(-1)}
          >
            <RefIcon name="arrow-left" size={23} />
          </button>
          <button
            type="button"
            id="later"
            ref={laterBtnRef}
            aria-label="Scroll right"
            onClick={() => shiftCards(1)}
          >
            <RefIcon name="arrow-right" size={23} />
          </button>
          <div className="space" />
          <div className="track">
            <div ref={trackBarRef} />
          </div>
        </div>
      </main>

      <input
        ref={filesInputRef}
        type="file"
        id="files"
        multiple
        hidden
        onChange={async (e) => {
          const picked = e.target.files;
          await handleUploadSelection(picked, false);
          e.target.value = '';
        }}
      />
      <input
        ref={dirInputRef}
        type="file"
        id="directory"
        webkitdirectory=""
        multiple
        hidden
        onChange={async (e) => {
          const picked = e.target.files;
          await handleUploadSelection(picked, true);
          e.target.value = '';
        }}
      />

      {modal?.type === 'new-folder' && (
        <NewFolderDialog
          existingNames={currentFolders.map((f) => f.name)}
          onCreate={async (name) => {
            await repo.createFolder(name, here || null);
            onDriveMutated?.();
            await refresh();
            toast('Folder created');
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === 'viewer' && (
        <ViewerDialog
          file={modal.file}
          post={modal.post}
          startPage={modal.startPage}
          sectionLabel={group.section}
          repo={repo}
          onShare={
            modal.post
              ? undefined
              : () => setModal({ type: 'composer', initialFile: modal.file })
          }
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === 'composer' && (
        <ComposerDialog
          teacher={teacher}
          group={group}
          driveFolders={folders}
          driveFiles={files}
          repo={repo}
          initialFile={modal.initialFile}
          onUploadSingle={handleUploadSingleForModal}
          onPublished={async (sectionName) => {
            onDriveMutated?.();
            setSearch('');
            await refresh();
            setDrawerOpen(false);
            toast(`Added to ${sectionName}`);
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === 'edit' && (
        <EditMaterialDialog
          post={modal.post}
          group={group}
          driveFiles={files}
          onUploadSingle={handleUploadSingleForModal}
          onSave={async (payload) => {
            await repo.update(payload);
            onDriveMutated?.();
            setSearch('');
            await refresh();
            setDrawerOpen(false);
            toast('Changes saved');
          }}
          onRemove={async (materialId) => {
            await repo.remove(materialId);
            onDriveMutated?.();
            setSearch('');
            await refresh();
            setDrawerOpen(false);
            toast(`Removed from ${group.section}`);
          }}
          onClose={() => setModal(null)}
        />
      )}

      <div role="status" id="toast">{toastMsg}</div>
    </div>
  );
}
