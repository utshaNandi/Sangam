import {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {ElasticDropLayer} from './ElasticDropOverlay.jsx';
import './elastic-drop.css';

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const now = () => performance.now();
const REAL_MIN_MS = 1950;
const MAX_FLIGHT_MS = 1040;
const centerBar = r => {
  const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : r.bottom;
  const bottomLimit = Math.min(r.bottom, vh);
  const rawY = bottomLimit - Math.min(138, Math.max(112, r.height * 0.22));
  const minY = Math.min(r.top + r.height / 2, Math.max(r.top + 108, 118));
  const maxY = Math.max(r.top + r.height / 2, bottomLimit - 102);
  return {
    x: r.left + r.width / 2,
    y: clamp(rawY, minY, maxY),
    scale: clamp((r.width - 28) / 280, 0.52, 1.18),
  };
};
const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const activeAdds = new Set();

function isDuplicateError(e) {
  const code = e?.code;
  if (code === 'ALREADY_PUBLISHED' || code === 'ALREADY_EXISTS') return true;
  const status = e?.status ?? e?.statusCode;
  // Do not treat arbitrary HTTP 409 conflicts with distinct service codes as duplicates.
  return status === 409 && !code;
}

function isFileAlreadyPresent(materials, id) {
  return materials.some(m => m.fileId === id || (m.driveFileId && m.driveFileId === id));
}

// Track only interactions that began on a real Drive row. Leave native OS drops alone.
export function useElasticDrop({
  scope,
  zoneRef,
  sectionRef,
  label,
  enabled,
  files,
  materials,
  add,
  after,
  review,
  abortable = false,
}) {
  const fallbackZone = useRef(null);
  const drag = useRef(null);
  const job = useRef(null);
  const blockClick = useRef(null);
  const zone = zoneRef || fallbackZone;
  const section = sectionRef || zone;
  const [view, set] = useState(null);
  const [message, say] = useState('');
  const [busy, setBusy] = useState(false);
  const [prevScope, setPrevScope] = useState(scope);
  if (prevScope !== scope) {
    setPrevScope(scope);
    set(null);
    setBusy(false);
    say('');
  }
  const latest = useRef({});
  const viewRef = useRef(null);
  const generation = useRef(0);
  const timer = useRef();
  const confirmed = useRef(new Set());

  useLayoutEffect(() => {
    latest.current = {scope, label, enabled, files, materials, add, after, review, abortable};
    viewRef.current = view;
  });

  const clear = useCallback(() => {
    clearTimeout(timer.current);
    viewRef.current = null;
    set(null);
  }, []);

  const flash = useCallback(
    (text, kind = 'error', ms = 6000) => {
      clear();
      say(text);
      const next = {kind, text, at: now()};
      viewRef.current = next;
      set(next);
      timer.current = setTimeout(() => {
        viewRef.current = null;
        set(null);
      }, ms);
    },
    [clear]
  );

  const cancelDrag = useCallback(() => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    if (d.started) {
      clear();
      say('Drag cancelled.');
    }
    if (d.el.hasPointerCapture?.(d.id)) d.el.releasePointerCapture(d.id);
  }, [clear]);

  useLayoutEffect(() => {
    const g = ++generation.current;
    confirmed.current.clear();
    blockClick.current = null;
    viewRef.current = null;
    return () => {
      generation.current = g + 1;
      clearTimeout(timer.current);
      const d = drag.current;
      drag.current = null;
      blockClick.current = null;
      if (d?.el.hasPointerCapture?.(d.id)) d.el.releasePointerCapture(d.id);
      if (job.current?.abortable) job.current.controller.abort();
      job.current = null;
    };
  }, [scope]);

  useLayoutEffect(() => {
    if (!enabled) cancelDrag();
  }, [enabled, cancelDrag]);

  async function commit(id, origin) {
    const opts = latest.current;
    const gen = generation.current;
    if (!opts.enabled || job.current || !zone.current || drag.current) return;
    const file = opts.files.find(f => f.id === id && f.inDrive !== false && !f.localBlob);
    if (!file || !file.name?.trim()) return flash('File unavailable. Refresh My Drive.');
    const key = JSON.stringify([opts.scope, id]);
    if (activeAdds.has(key)) return flash('Already being added.');
    if (confirmed.current.has(key) || isFileAlreadyPresent(opts.materials, id)) {
      return flash('Already in this section.', 'duplicate');
    }
    if (opts.review) {
      clear();
      say('Review material before publishing.');
      opts.review(file);
      return;
    }

    const controller = new AbortController();
    const token = {controller, abortable: opts.abortable, finished: false};
    activeAdds.add(key);
    job.current = token;
    setBusy(true);
    const alive = () => generation.current === gen && job.current === token;
    clear();
    const startedAt = now();
    const state = {kind: 'moving', file, origin, at: startedAt, progress: null, done: null};
    viewRef.current = state;
    set(state);
    say('Adding ' + file.name + ' to ' + opts.label);

    let last = -1;
    let lastStageLabel = '';
    try {
      const result = await opts.add(file, {
        signal: controller.signal,
        onProgress: (loaded, total, meta) => {
          if (
            !alive() ||
            token.finished ||
            !Number.isFinite(loaded) ||
            !Number.isFinite(total) ||
            total <= 0 ||
            loaded < 0
          ) {
            return;
          }
          const p = clamp(loaded / total);
          const stageLabel = typeof meta?.label === 'string' && meta.label.trim() ? meta.label.trim() : null;
          const stageCompleted = Number.isFinite(meta?.completed) ? meta.completed : null;
          const stageTotal = Number.isFinite(meta?.total) && meta.total > 0 ? meta.total : null;
          set(v =>
            v?.kind === 'moving'
              ? {
                  ...v,
                  progress: p,
                  stageLabel: stageLabel ?? v.stageLabel ?? null,
                  stageCompleted: stageCompleted ?? v.stageCompleted ?? null,
                  stageTotal: stageTotal ?? v.stageTotal ?? null,
                }
              : v
          );
          if (stageLabel && stageLabel !== lastStageLabel) {
            lastStageLabel = stageLabel;
            const stepInfo =
              stageCompleted != null && stageTotal != null
                ? ` (${stageCompleted}/${stageTotal} steps, ${Math.round(p * 100)}%)`
                : ` (${Math.round(p * 100)}%)`;
            say(file.name + ': ' + stageLabel + stepInfo);
          } else {
            const step = Math.floor(p * 10);
            if (step !== last && step < 10) {
              last = step;
              say(file.name + ' ' + Math.floor(p * 100) + '%');
            }
          }
        },
      });
      if (!alive()) return;
      if (result?.duplicate || result?.status === 'duplicate') {
        return flash('Already in this section.', 'duplicate');
      }
      if (result === false || result?.ok === false) {
        throw new Error('Could not add file.');
      }
      const done = now();
      token.finished = true;
      confirmed.current.add(key);
      set(v => (v ? {...v, done} : null));
      say('Uploaded. ' + file.name + ' added to ' + opts.label);

      // Keep the overlay mounted long enough for the wipe, check, badge, and three bubbles.
      const still = prefersReducedMotion();
      const confirmedAt = still ? done : Math.max(done, startedAt + REAL_MIN_MS);
      const holdAfterConfirm = still ? 2200 : MAX_FLIGHT_MS + 3190;
      timer.current = setTimeout(() => {
        viewRef.current = null;
        set(null);
      }, Math.max(2200, confirmedAt + holdAfterConfirm - done));

      try {
        const refreshed = await opts.after?.(file, result, alive);
        if (alive() && refreshed !== false) confirmed.current.delete(key);
      } catch {
        if (alive()) say('Added. Refresh the section to see changes.');
      }
    } catch (e) {
      if (!alive()) return;
      if (e?.name === 'AbortError') flash('Cancelled.', 'cancel');
      else if (isDuplicateError(e)) flash('Already in this section.', 'duplicate');
      else flash(e?.message || 'Could not confirm publication. Check the section before retrying.');
    } finally {
      activeAdds.delete(key);
      if (alive()) {
        job.current = null;
        setBusy(false);
      }
    }
  }

  const isDragging = view?.kind === 'drag';
  useLayoutEffect(() => {
    const zEl = zone.current;
    if (!zEl || !isDragging) return undefined;
    zEl.classList.add('ed-cards-blur');
    return () => {
      zEl.classList.remove('ed-cards-blur');
    };
  }, [zone, isDragging]);

  const abort = useCallback(() => {
    if (job.current?.abortable && !job.current.finished) {
      job.current.controller.abort();
      say('Cancellation requested.');
    }
  }, []);

  useEffect(() => {
    function escape(e) {
      if (e.key !== 'Escape') return;
      if (drag.current || job.current?.abortable) {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (drag.current) cancelDrag();
        else abort();
      } else if (viewRef.current?.text) {
        e.preventDefault();
        e.stopImmediatePropagation();
        clear();
      }
    }
    const hide = () => {
      if (document.hidden) cancelDrag();
    };
    window.addEventListener('keydown', escape, true);
    window.addEventListener('blur', cancelDrag);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', cancelDrag);
      document.removeEventListener('visibilitychange', hide);
    };
  }, [abort, cancelDrag, clear]);

  function move(e, up = false) {
    const d = drag.current;
    const opts = latest.current;
    if (!d || d.id !== e.pointerId) return;
    if (!zone.current || !d.el.isConnected) return cancelDrag();
    const x = e.clientX;
    const y = e.clientY;
    if (!d.started) {
      if (up || Math.hypot(x - d.x, y - d.y) < 6) return;
      d.started = true;
      clear();
      d.el.setPointerCapture?.(d.id);
      blockClick.current = d.el;
      say('Drag into ' + opts.label + ' and release on the upload bar. Escape cancels.');
    }
    const hit = document.elementFromPoint(x, y);
    const inSection = Boolean(hit && section.current?.contains(hit));
    const targetEl = section.current.getBoundingClientRect().height > 0 ? section.current : zone.current;
    const c = centerBar(targetEl.getBoundingClientRect());
    const dx = (x - c.x) / c.scale;
    const dy = (y - c.y) / c.scale;
    const dist = Math.hypot(dx - clamp(dx, -80, 80), dy);
    const nearEnd = clamp((Math.abs(dx) - 48) / 30);
    const overBar = inSection && dist < 90 + nearEnd * 46;
    const close = dist < 340;
    const point = {x, y, dx, dy, inSection, inside: overBar, close};
    if (up) {
      drag.current = null;
      if (overBar) void commit(d.file.id, point);
      else {
        clear();
        say('Drag cancelled.');
      }
    } else {
      const next = {kind: 'drag', file: d.file, point, at: d.at};
      viewRef.current = next;
      set(next);
    }
  }

  const row = file => ({
    onPointerDown(e) {
      blockClick.current = null;
      if (
        !latest.current.enabled ||
        job.current ||
        drag.current ||
        !e.isPrimary ||
        e.button !== 0 ||
        e.pointerType === 'touch'
      ) {
        return;
      }
      drag.current = {file, id: e.pointerId, el: e.currentTarget, x: e.clientX, y: e.clientY, at: now()};
      // Capture before a fast first move can leave the row.
      e.currentTarget.setPointerCapture?.(e.pointerId);
    },
    onPointerMove: e => move(e),
    onPointerUp(e) {
      move(e, true);
      if (drag.current?.id === e.pointerId) cancelDrag();
    },
    onLostPointerCapture: e => {
      if (drag.current?.id === e.pointerId) cancelDrag();
    },
    onPointerCancel: cancelDrag,
    onDragStart: e => {
      if (drag.current) e.preventDefault();
    },
    onClickCapture(e) {
      if (e.detail && blockClick.current === e.currentTarget) {
        e.stopPropagation();
        e.preventDefault();
        blockClick.current = null;
      }
    },
    'aria-keyshortcuts': enabled ? 'Shift+Enter' : undefined,
    onKeyDown(e) {
      if (latest.current.enabled && e.shiftKey && e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        if (!e.repeat) void commit(file.id, null);
      }
    },
  });

  const overlay =
    typeof document === 'undefined'
      ? null
      : createPortal(
          <>
            <span className="ed-live" role="status" aria-live="polite" aria-atomic="true">
              {message}
            </span>
            {view && (
              <ElasticDropLayer
                view={view}
                zone={zone}
                section={section}
                label={label}
                review={!!review}
                abort={busy && abortable ? abort : null}
                dismiss={clear}
                centerBar={centerBar}
              />
            )}
          </>,
          document.body
        );

  return {zone, section, row, overlay, busy, start: file => commit(file.id, null), cancel: abort};
}
