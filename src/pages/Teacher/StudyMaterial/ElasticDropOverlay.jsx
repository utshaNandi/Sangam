import {useId, useLayoutEffect, useRef, useState} from 'react';

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const smooth = v => ((v = clamp(v)), v * v * (3 - 2 * v));
const bell = (x, w, p = 2) => Math.exp(-(Math.abs(x / w) ** p));
const now = () => performance.now();

// Lower central area of the right section, enlarged slightly for an inviting drop target.
function defaultCenterBar(r) {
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
}

// Slight minimum visual traversal so fast responses show gather-and-push (never delays the request).
const REAL_MIN_MS = 1000;
const FLIGHT_MS = 200;
const FIRST_PASS_END = 1.14;
const BEAT_DUR = 1.32;

function pickFirstCatch() {
  return clamp(0.48 + Math.random() * 0.16, 0.48, 0.64);
}
function pickBeatBase(idx) {
  return clamp((idx % 2 === 0 ? 0.64 : 0.72) + Math.random() * 0.08, 0.62, 0.8);
}
function buildFirstKeys(cp) {
  const pulled = Math.max(0.36, cp - 0.088);
  const pushed = Math.min(0.95, Math.max(0.89, cp + 0.34));
  return [
    [0, 0],
    [0.32, cp],
    [0.42, cp + 0.01],
    [0.56, pulled],
    [0.76, pushed],
    [0.9, 0.93],
    [FIRST_PASS_END, 0.86],
  ];
}
function buildBeatKeys(startPos, endBase) {
  const pulled = Math.max(0.52, Math.min(startPos, endBase) - 0.12);
  const pushed = Math.min(0.96, Math.max(0.91, endBase + 0.22));
  return [
    [0, startPos],
    [0.16, startPos],
    [0.42, pulled],
    [0.62, pushed],
    [0.96, 0.9],
    [BEAT_DUR, endBase],
  ];
}
const FIRST_GATHER = [
  [0.32, 0],
  [0.44, 0.42],
  [0.56, 1],
  [0.64, 0.25],
  [0.72, 0],
];
const FIRST_PUSH = [
  [0.52, 0],
  [0.58, 0.75],
  [0.66, 0.48],
  [0.76, 1],
  [0.88, 0.82],
  [1.04, 0],
];
const BEAT_GATHER = [
  [0.16, 0],
  [0.3, 0.45],
  [0.42, 1],
  [0.5, 0.25],
  [0.58, 0],
];
const BEAT_PUSH = [
  [0.38, 0],
  [0.44, 0.75],
  [0.52, 0.48],
  [0.62, 1],
  [0.74, 0.8],
  [0.92, 0],
];

// Shape-preserving cubic interpolation. Adjacent spans share a tangent.
function curve(t, keys) {
  const n = keys.length;
  if (t <= keys[0][0]) return keys[0][1];
  if (t >= keys[n - 1][0]) return keys[n - 1][1];
  let i = 0;
  while (t > keys[i + 1][0]) i++;
  const slope = j => (keys[j + 1][1] - keys[j][1]) / (keys[j + 1][0] - keys[j][0]);
  function tangent(j) {
    if (!j || j === n - 1) return 0;
    const a = slope(j - 1);
    const b = slope(j);
    return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
  }
  const h = keys[i + 1][0] - keys[i][0];
  const u = (t - keys[i][0]) / h;
  return (
    keys[i][1] +
    (keys[i + 1][1] - keys[i][1]) * smooth(u) +
    h * u * (1 - u) * ((1 - u) * tangent(i) - u * tangent(i + 1))
  );
}

// Time zero for this curve is confirmation, never pointer release.
const widths = [
  [0, 121.8],
  [0.067, 125.5],
  [0.133, 125.5],
  [0.2, 119],
  [0.267, 118.5],
  [0.4, 119.5],
  [0.8, 121.5],
  [0.9, 114.5],
  [0.933, 107.5],
  [1, 80.5],
  [1.067, 59.5],
  [1.133, 63.5],
  [1.2, 65.2],
  [1.33, 64.5],
  [1.51, 64],
  [1.8, 68.5],
  [2.08, 64],
  [2.4, 64.5],
];
const wipeEdge = [
  [0, 138],
  [0.033, 130],
  [0.067, 36],
  [0.133, -24],
  [0.2, -70],
  [0.267, -100],
  [0.333, -121],
  [0.38, -140],
];

export function ElasticDropLayer({view, zone, section, label, review, abort, dismiss, centerBar = defaultCenterBar}) {
  const [geom, setGeom] = useState(null);
  useLayoutEffect(() => {
    const zEl = zone.current;
    const sEl = section.current || zEl;
    if (!zEl || !sEl) return undefined;
    const update = () => {
      const sRect = sEl.getBoundingClientRect();
      const zRect = zEl.getBoundingClientRect();
      const barRect = sRect.height > 0 ? sRect : zRect;
      setGeom({
        bar: centerBar(barRect),
        backdrop: {
          left: Math.max(0, sRect.left),
          top: Math.max(0, sRect.top),
          width: Math.max(0, sRect.width),
          height: Math.max(0, sRect.height),
        },
      });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(zEl);
    if (sEl !== zEl) ro.observe(sEl);
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      ro.disconnect();
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [zone, section, centerBar]);

  if (!geom) return null;
  const {bar: c, backdrop} = geom;
  const hintAbove = view.kind === 'drag' && view.point?.dy > 16;

  return (
    <>
      {backdrop.width > 0 && backdrop.height > 0 && (
        <div
          className="ed-backdrop"
          aria-hidden="true"
          style={{
            left: backdrop.left,
            top: backdrop.top,
            width: backdrop.width,
            height: backdrop.height,
          }}
        />
      )}
      <div className="ed-layer" style={{left: c.x, top: c.y, transform: 'scale(' + c.scale + ')'}}>
        {view.text ? (
          <button className="ed-note" onClick={dismiss} aria-label={view.text + ' Dismiss'}>
            {view.text} ×
          </button>
        ) : (
          <>
            <Membrane view={view} />
            {view.kind === 'drag' && (
              <span
                className="ed-hint"
                style={hintAbove ? {top: -86} : undefined}
              >
                {review ? 'Review for ' : 'Publish to '}
                {label}
                {review ? '' : ' - filename as title'}
              </span>
            )}
            {abort && view.kind === 'moving' && view.done === null && (
              <button className="ed-stop" onClick={abort}>
                Cancel
              </button>
            )}
          </>
        )}
      </div>
    </>
  );
}

export function Membrane({view}) {
  const id = 'ed' + useId().replace(/[^a-zA-Z0-9]/g, '');
  const svg = useRef(null);
  const live = useRef(view);
  useLayoutEffect(() => {
    live.current = view;
  });

  useLayoutEffect(() => {
    const el = svg.current;
    const parts = Object.fromEntries(Array.from(el.querySelectorAll('[data-part]'), n => [n.dataset.part, n]));
    const attr = (name, props) => {
      const node = parts[name];
      if (node) for (const k in props) node.setAttribute(k, props[k]);
    };
    const reduced =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : {matches: false};

    let previousStart;
    let raf;
    let prev = now();
    let travel = 0;
    let vel = 0;
    let finishX;
    let anchor = 0;
    let normal = -Math.PI / 2;
    let pull = 0;
    let pullV = 0;
    let leanX = 0;
    let leanY = 0;
    let leanVX = 0;
    let leanVY = 0;
    let curveAmt = live.current.kind === 'drag' ? 1 : 0;
    let engaged = 0;
    let dragScale = 1.12;
    let wasDrag = false;
    let landing = 1;
    let landingAngle = 0;
    let lastProgVal = -1;
    let lastProgAt = 0;
    let realStall = 0;
    let resumePulse = 0;
    let lastBeatIdx = -1;
    let beatStartPos = 0.86;
    let beatEndBase = pickBeatBase(0);
    let shuttleKeys = buildFirstKeys(pickFirstCatch());

    function draw() {
      const t = now();
      const dt = clamp((t - prev) / 1000, 0, 0.05);
      prev = t;
      const v = live.current;
      const p = v.point;
      const drag = v.kind === 'drag';
      const hot = drag && Boolean(p?.inside);
      const still = reduced.matches;
      const age = Math.max(0, (t - v.at) / 1000);

      if (previousStart !== v.at) {
        finishX = undefined;
        travel = vel = 0;
        previousStart = v.at;
        landing = wasDrag ? dragScale : 1;
        landingAngle = wasDrag ? -6 * (1 - engaged) : 0;
        lastProgVal = -1;
        lastProgAt = t;
        realStall = 0;
        resumePulse = 0;
        lastBeatIdx = -1;
        beatStartPos = 0.86;
        beatEndBase = pickBeatBase(0);
        shuttleKeys = buildFirstKeys(pickFirstCatch());
        if (drag) curveAmt = 1;
      }
      wasDrag = drag;

      const done = !drag && v.done != null;
      const isIndeterminate = !drag && v.progress == null && !v.pose;
      const minWaitMs = v.pose ? 0 : REAL_MIN_MS;
      // Never delay the real operation; only allow a brief landing settle if server replied near-instantly.
      const confirmedAt = done ? Math.max(v.done, v.at + minWaitMs) : Infinity;
      const flightDur = FLIGHT_MS;
      const flight = clamp((t - confirmedAt) / flightDur);
      const s = done ? (still ? 3 : (t - confirmedAt - (v.pose ? 0 : flightDur)) / 1000) : -1;
      const reset = still || !v.resetAt ? 0 : smooth((t - v.resetAt) / 610);

      // Clean, staggered, soft non-rigid entrance from below on drag start.
      const dragEnter = !drag || still
        ? 1
        : curve(age, [
            [0, 0],
            [0.09, 0.24],
            [0.21, 0.78],
            [0.33, 1.05],
            [0.44, 0.988],
            [0.55, 1],
          ]);
      const enterY = drag && !still ? (1 - dragEnter) * 90 : 0;
      const enterPulse = drag && !still ? Math.sin(clamp(age / 0.44) * Math.PI) * (1 - clamp((age - 0.26) / 0.22)) : 0;
      const enterSX = 1 - 0.055 * enterPulse;
      const enterSY = 1 + 0.075 * enterPulse;
      const shellIn = drag && !still ? smooth(age / 0.18) : 1;
      const btnIn = drag && !still ? smooth((age - 0.07) / 0.2) : 1;
      const lblIn = drag && !still ? smooth((age - 0.13) / 0.2) : 1;

      const dx = p?.dx ?? 0;
      const dy = p?.dy ?? 0;
      const relDx = dx - leanX;
      const relDy = dy - (leanY + enterY);
      const baseHalf = drag ? 109 : 119.5;
      const nearest = clamp(relDx, -80, 80);
      const ex = relDx - nearest;
      const dist = Math.hypot(ex, relDy);
      const near = drag && Boolean(p?.close) && !still;

      // Soft, broad, farther-reaching elastic pull from any angle (including sides and diagonals).
      const approach = smooth((340 - dist) / 230) ** 1.25;
      const innerCushion = smooth(dist / 36);
      const rimGap = Math.max(0, dist - (drag ? 37 : 32.55));
      const maxPull = Math.min(50, rimGap * 0.54 + 12);
      const force = near ? Math.min(maxPull, 50 * approach * innerCushion) : 0;
      const targetLeanX = near ? clamp(ex * 0.095 + clamp(relDx, -160, 160) * 0.02, -13, 13) : 0;
      const targetLeanY = near ? clamp(relDy * 0.065, -8, 8) : 0;
      if (near && dist > 2) {
        const angle = Math.atan2(relDy, ex);
        const delta = Math.atan2(Math.sin(angle - normal), Math.cos(angle - normal));
        const blend = pull < 0.1 ? 1 : 1 - Math.exp(-dt * 20);
        normal += delta * blend;
        anchor += (nearest - anchor) * blend;
      }

      // Dynamic tracking of real progress stalls (unused for indeterminate Drive publishing).
      if (!drag && v.progress != null && !v.pose) {
        if (v.progress > lastProgVal + 0.002) {
          if (realStall > 0.25) resumePulse = Math.max(resumePulse, Math.min(1, realStall));
          lastProgVal = v.progress;
          lastProgAt = t;
        }
        const stalled = !done && v.progress > 0.04 && v.progress < 0.98 && t - lastProgAt > 300;
        realStall += ((stalled ? 1 : 0) - realStall) * (1 - Math.exp(-dt * (stalled ? 6 : 10)));
        resumePulse *= Math.exp(-dt * 5.2);
      }

      // Indeterminate Drive publishing: smooth forward glide -> gather/coil -> elastic push.
      // When still waiting past the first push, press forward dynamically near the seal instead of rewinding to 0.
      const shuttleTime = Math.max(0, age - 0.22);
      const inFirstPass = shuttleTime < FIRST_PASS_END;
      const beatIdx = inFirstPass ? -1 : Math.floor((shuttleTime - FIRST_PASS_END) / BEAT_DUR);
      if (!drag && !inFirstPass && beatIdx !== lastBeatIdx) {
        beatStartPos = lastBeatIdx < 0 ? 0.86 : beatEndBase;
        beatEndBase = pickBeatBase(beatIdx);
        shuttleKeys = buildBeatKeys(beatStartPos, beatEndBase);
        lastBeatIdx = beatIdx;
      }
      const phaseTime = inFirstPass ? shuttleTime : (shuttleTime - FIRST_PASS_END) % BEAT_DUR;
      const target = drag ? 0 : (v.progress ?? curve(phaseTime, shuttleKeys));
      for (let i = 0; i < 6; i++) {
        const h = dt / 6;
        pullV += (210 * (force - pull) - 21 * pullV) * h;
        pull += pullV * h;
        leanVX += (165 * (targetLeanX - leanX) - 18 * leanVX) * h;
        leanVY += (165 * (targetLeanY - leanY) - 18 * leanVY) * h;
        leanX += leanVX * h;
        leanY += leanVY * h;
        vel += (460 * (target - travel) - 32 * vel) * h;
        travel += vel * h;
      }

      const curveTarget = drag ? 1 : 0;
      if (still) {
        engaged = hot ? 1 : 0;
        dragScale = hot ? 1 : 1.12;
        curveAmt = curveTarget;
      } else {
        engaged += ((hot ? 1 : 0) - engaged) * (1 - Math.exp(-dt * 15));
        dragScale += ((hot ? 1 : 1.12) - dragScale) * (1 - Math.exp(-dt * 14));
        curveAmt += (curveTarget - curveAmt) * (1 - Math.exp(-dt * 10));
      }

      const ux = Math.cos(normal);
      const uy = Math.sin(normal);
      const entry = still
        ? 1
        : curve(age, [
            [0, 0],
            [0.06, 0.06],
            [0.13, 0.34],
            [0.22, 0.78],
            [0.32, 1.018],
            [0.42, 1],
          ]);
      if (t >= confirmedAt && finishX === undefined) finishX = clamp(travel);
      const pct = still
        ? 0.5
        : (v.pose?.position ??
          (finishX !== undefined
            ? finishX + (1 - finishX) * smooth(flight)
            : clamp(travel) * smooth((age - 0.2) / 0.22)));
      const fileX = -88 + 175.5 * pct;

      // Gather & push curves modeled on StretchyPreview-v3 (distinct gather coil -> crisp forward push).
      const gatherCurve = curve(phaseTime, inFirstPass ? FIRST_GATHER : BEAT_GATHER);
      const pushCurve = curve(phaseTime, inFirstPass ? FIRST_PUSH : BEAT_PUSH);
      const velBoost = clamp(vel * 0.42, 0, 0.9) * (1 - Number(done && s >= 0));
      const pressure =
        still || drag
          ? 0
          : (v.pose?.compression ??
            (isIndeterminate
              ? gatherCurve * (1 - smooth(s / 0.16))
              : Math.max(realStall * 0.85, resumePulse * 0.55) * (1 - flight)));
      const stretch =
        still || drag
          ? 0
          : (v.pose?.stretch ??
            Math.max(
              pressure * 0.92,
              isIndeterminate ? pushCurve * (1 - smooth(s / 0.2)) : 0,
              velBoost * 0.85,
              bell(s + 0.052, 0.105) * Number(done)
            ));
      const wave =
        still || drag
          ? 0
          : curve(age, [
              [0, 0],
              [0.16, 0],
              [0.28, 0.87],
              [0.38, 0.62],
              [0.48, 1.12],
              [0.58, 1],
            ]) * (1 - smooth(s / 0.32));
      const impact =
        still || drag
          ? 0
          : curve(age, [
              [0.26, 0],
              [0.35, 5.2],
              [0.43, -1.8],
              [0.52, 0],
            ]);
      const finish = done && s >= 0;
      const rebound =
        drag || still
          ? 0
          : curve(age, [
              [0.25, 0],
              [0.34, -2.1],
              [0.43, 0.45],
              [0.52, 0],
            ]);
      const half =
        (finish
          ? curve(s, widths)
          : baseHalf + (119.5 - baseHalf) * (1 - curveAmt) + 3.8 * engaged + impact + 4.6 * pressure) *
          (1 - reset) +
        119.5 * reset;
      const flatten = still ? 0 : bell(s - 1.8, 0.105);
      const radius =
        32.55 +
        4.45 * curveAmt +
        rebound +
        0.55 * engaged +
        curve(s, [
          [0, 0],
          [0.12, -1.1],
          [0.2, 0.38],
          [0.28, 0.36],
          [0.33, 0],
          [0.89, 0],
          [1, 1.65],
          [1.067, 2.6],
          [1.16, 0],
        ]) -
        3 * flatten;
      const axis = half - radius;
      const bend = 9.5 * curveAmt;
      const shift = finish
        ? curve(s, [
            [0, 2],
            [0.07, 3.6],
            [0.133, 2],
            [0.2, 0.4],
            [0.3, 0],
          ])
        : 0;
      const contract = smooth((s - 0.89) / 0.18) * (1 - reset);

      // Deform both edges of the rim with the same gentle-bend + elastic-grab field.
      function outline(inset) {
        const r = radius - inset;
        const line = 2 * axis;
        const arc = Math.PI * r;
        const len = 2 * (line + arc);
        const points = [];
        for (let j = 0; j < 160; j++) {
          const u = (j * len) / 160;
          let a;
          let b;
          let nx;
          let ny;
          if (u < line) {
            a = u - axis;
            b = -r;
            nx = 0;
            ny = -1;
          } else if (u < line + arc) {
            const z = (u - line) / r - Math.PI / 2;
            nx = Math.cos(z);
            ny = Math.sin(z);
            a = axis + r * nx;
            b = r * ny;
          } else if (u < 2 * line + arc) {
            a = axis - (u - line - arc);
            b = r;
            nx = 0;
            ny = 1;
          } else {
            const z = (u - 2 * line - arc) / r + Math.PI / 2;
            nx = Math.cos(z);
            ny = Math.sin(z);
            a = -axis + r * nx;
            b = r * ny;
          }
          // Subtle upward-opening cradle curvature (gentle smile, zero distortion on flat upload mode).
          const normX = clamp(Math.abs(a) / Math.max(1, half), 0, 1);
          const sag = bend * (1 - normX * normX);
          const distance = Math.hypot(a - anchor - r * ux, b + sag - r * uy);
          // Normalized dual-Gaussian contour keeps the extended reach broad, soft, and non-pointy.
          const lift = pull * (0.74 * bell(distance, 38) + 0.26 * bell(distance, 74));
          const q = a - fileX;
          // Soft bulging plateau flowing with the file's edges during push + trailing waist pinch during gather.
          const flowShift = clamp(vel * 8.5, -4, 11) * (1 - Number(finish));
          const shoulder = 36.8 - 2.8 * stretch - 4.2 * pressure;
          const top = (10.5 + 6.4 * stretch) * bell(q - flowShift * 0.55, shoulder, 3.2 - 0.7 * stretch);
          const neck = pressure * 17.5 * bell(q + 38, 17);
          const offset = wave * (top - neck) * Math.abs(ny) ** 0.7;
          points.push([
            shift + a + nx * offset * 0.38 + ux * lift,
            b + sag + Math.sign(ny) * offset + uy * lift - 1.7 * flatten,
          ]);
        }
        const mid = (a, b) => ((a[0] + b[0]) / 2).toFixed(2) + ' ' + ((a[1] + b[1]) / 2).toFixed(2);
        let path = 'M' + mid(points.at(-1), points[0]);
        points.forEach((pt, i) => {
          path += 'Q' + pt[0].toFixed(2) + ' ' + pt[1].toFixed(2) + ' ' + mid(pt, points[(i + 1) % points.length]);
        });
        return path + 'Z';
      }

      const outer = outline(0);
      const inner = outline(4.65 - contract * 1.45);
      const bodyTransform =
        'translate(' +
        leanX.toFixed(2) +
        ' ' +
        (leanY + enterY).toFixed(2) +
        ') scale(' +
        enterSX.toFixed(4) +
        ' ' +
        enterSY.toFixed(4) +
        ')';
      attr('barBody', {transform: bodyTransform, style: 'opacity:' + shellIn.toFixed(3)});
      attr('barTop', {transform: bodyTransform, style: 'opacity:' + shellIn.toFixed(3)});
      attr('shell', {d: outer});
      attr('mask', {d: inner});
      attr('dash', {d: engaged > 0.01 ? outline(2.4) : outer, opacity: engaged});
      attr('seam', {opacity: 0});

      const edge = curve(s, wipeEdge);
      attr('green', {
        x: !finish ? 260 : reset > 0 ? -64 : edge - 6,
        opacity: finish ? 1 : 0,
        width: reset > 0 ? 128 : 286,
        height: reset > 0 ? 64 : 124,
        y: reset > 0 ? -32 + 67 * reset : -62,
        rx: reset > 0 ? 32 : 0,
      });

      // Curved baseline for "Drop to upload" following the subtle bend.
      const arcMidY = 20.5 + bend * 1.05;
      const arcEndY = 20.5 + bend * 0.25;
      attr('arcPath', {d: 'M-88 ' + arcEndY.toFixed(2) + ' Q0 ' + arcMidY.toFixed(2) + ' 88 ' + arcEndY.toFixed(2)});

      // Centered circular cloud button during drag; glides left to become the upload icon on drop.
      const check = smooth((s - 0.466) / 0.067);
      const iconMove = smooth((s - 0.29) / 0.135);
      const left = curve(s, [
        [0.8, 0],
        [0.9, 22.5],
        [0.9333, 33.5],
        [1, 37],
        [1.067, 39],
        [1.2, 41.5],
        [1.4, 41],
      ]);
      const tickSize = curve(s, [
        [0.466, 0.58],
        [0.533, 1.02],
        [0.6, 1.145],
        [0.72, 0.986],
        [0.8, 1],
        [0.9, 0.67],
        [0.9333, 0.515],
        [1, 0.47],
        [1.13, 0.455],
        [1.35, 0.47],
      ]);

      const btnY = -9.5 + bend + (1 - btnIn) * 8;
      attr('btnPocket', {
        cx: 0,
        cy: btnY.toFixed(2),
        r: (14.5 + 0.8 * engaged).toFixed(2),
        opacity: (curveAmt * btnIn).toFixed(3),
      });

      const cloudX = -88 * (1 - iconMove + reset) * (1 - curveAmt);
      const cloudY = btnY * curveAmt;
      const cloudScale = 1 + 0.08 * curveAmt + (iconMove - reset) * (1 - curveAmt);
      const cloudOpacity = drag
        ? btnIn
        : Math.max((1 - check) * (still ? 1 : smooth((age - 0.72) / 0.2)), smooth((reset - 0.7) / 0.3));
      const arrowFade = drag ? 1 : 1 - smooth((s - 0.28) / 0.12);
      attr('cloud', {
        transform: 'translate(' + cloudX.toFixed(2) + ',' + cloudY.toFixed(2) + ') scale(' + cloudScale.toFixed(3) + ')',
        stroke: edge < -88 && reset < 0.6 ? 'white' : '#171715',
        opacity: cloudOpacity.toFixed(3),
      });
      attr('cloudArrow', {opacity: arrowFade.toFixed(3)});

      attr('label', {opacity: drag ? lblIn.toFixed(3) : 0});

      const short = clamp(check * 3);
      const long = clamp((check * 3 - 1) / 2);
      const badgeY = -1.7 * flatten;
      attr('tick', {
        d:
          'M-11.8 1 L' +
          (-11.8 + 7.9 * short) +
          ' ' +
          (1 + 7.35 * short) +
          (long ? ' L' + (-3.9 + 15.7 * long) + ' ' + (8.35 - 16.25 * long) : ''),
        transform: 'translate(' + -left + ' ' + badgeY + ') scale(' + tickSize + ')',
        'stroke-width': (2.26 - (0.68 * left) / 41) / tickSize,
        opacity: check * (1 - smooth(reset * 3)),
      });
      attr('uploaded', {y: 6 + badgeY, opacity: smooth((s - 0.945) / 0.112) * (1 - smooth(reset * 3))});

      // Upper-right rings in the clip at 8.0–8.83 s. Centers in local SVG units.
      function bubble(name, keys, end) {
        if (still || s <= keys[0][0] || s >= end) {
          attr(name, {opacity: 0});
          return;
        }
        const sample = k => curve(s, keys.map(a => [a[0], a[k]]));
        const pop = smooth((s - end + 0.085) / 0.085);
        const r = sample(3) * (1 + 1.32 * pop);
        attr(name, {
          cx: sample(1),
          cy: sample(2),
          r,
          'fill-opacity': 0.17 * (1 - pop),
          'stroke-width': 1.12 - 0.55 * pop,
          'stroke-dasharray': pop > 0.25 ? (r * 0.48).toFixed(2) + ' ' + (r * 0.72).toFixed(2) : 'none',
          opacity: 1 - pop * pop,
        });
      }
      bubble(
        'ringA',
        [
          [1.76, 45, -27, 0],
          [1.8, 46, -31, 1.45],
          [1.9, 48, -37, 2.6],
          [2, 48, -49, 3.2],
          [2.1, 47, -50, 3.2],
        ],
        2.105
      );
      bubble(
        'ringB',
        [
          [1.86, 49, -25, 0],
          [1.9, 51, -28, 1.75],
          [2, 53, -36, 3.4],
          [2.1, 54, -43, 4],
          [2.2, 55, -56, 4.6],
          [2.3, 56, -55, 4.8],
        ],
        2.35
      );
      bubble(
        'ringC',
        [
          [1.95, 54, -23, 0],
          [2, 55, -26, 3],
          [2.1, 57, -28, 6.1],
          [2.2, 58, -36, 6.45],
          [2.3, 59, -42, 6.2],
          [2.4, 63, -54, 6.5],
          [2.5, 65, -59, 6.5],
          [2.6, 64.5, -59, 7],
        ],
        2.633
      );

      attr('filename', {opacity: drag ? 0 : (still ? 1 : smooth((age - 0.36) / 0.16)) * (1 - smooth((s + 0.11) / 0.11))});
      const start = v.origin || {dx: -88, dy: -80};
      const fx = drag ? dx : fileX + (start.dx + 88) * (1 - entry);
      const fy = drag ? dy : start.dy * (1 - entry);
      const size = drag ? dragScale : 1 + (landing - 1) * (1 - entry);
      const rotation = still ? 0 : drag ? -6 * (1 - engaged) : landingAngle * (1 - entry);
      attr('paper', {
        transform:
          'translate(' +
          fx +
          ',' +
          fy +
          ') rotate(' +
          rotation +
          ') scale(' +
          size * (1 - 0.11 * stretch - 0.09 * pressure) +
          ',' +
          size * (1 + 0.19 * stretch) +
          ')',
        opacity: drag ? 1 : (1 - 0.44 * entry) * (1 - smooth((s + 0.055) / 0.112)),
      });

      const yellowCue =
        !still &&
        !finish &&
        (isIndeterminate ? gatherCurve > 0.18 || pushCurve > 0.18 : pct > 0.65 || pressure > 0.18);
      const indicatorFill = finish ? '#178649' : yellowCue ? '#bf7900' : '#666561';
      attr('amount', {
        x: fileX,
        y: -53 - 5 * stretch,
        opacity: drag ? 0 : (still ? 1 : smooth((age - 0.34) / 0.16)) * (1 - smooth((s - 0.086) / 0.11)),
        fill: indicatorFill,
      });
      const value = v.progress == null ? '' : finish ? '100%' : Math.min(100, Math.round(v.progress * 100)) + '%';
      if (parts.amount.textContent !== value) parts.amount.textContent = value;

      const dotsFade = 1 - smooth((s + 0.08) / 0.12);
      attr('dots', {
        transform: 'translate(' + fileX + ',' + (-55 - 5 * stretch) + ')',
        fill: indicatorFill,
        opacity: !drag && !value ? (still ? (finish ? 0 : 1) : entry * dotsFade) : 0,
      });
      for (let i = 0; i < 3; i++) attr('dot' + i, {opacity: still ? 1 : 0.6 + 0.4 * Math.sin(age * 5 - i * 1.15)});
      raf = requestAnimationFrame(draw);
    }

    draw();
    return () => cancelAnimationFrame(raf);
  }, []);

  const drag = view.kind === 'drag';
  const hot = drag && Boolean(view.point?.inside);
  const ext = view.file.name.includes('.') ? view.file.name.split('.').pop().slice(0, 4).toUpperCase() : 'FILE';

  return (
    <svg ref={svg} className="ed-svg" aria-hidden="true" width="280" height="150" viewBox="-140 -75 280 150">
      <defs>
        <clipPath id={id}>
          <path data-part="mask" />
        </clipPath>
        <path id={id + 'arc'} data-part="arcPath" d="M-88 23 Q0 30 88 23" />
        <linearGradient id={id + 'page'} x2="0" y2="1">
          <stop stopColor="#fff" />
          <stop offset="1" stopColor={drag ? '#fcfcfc' : '#cdcac5'} />
        </linearGradient>
        <linearGradient id={id + 'wipe'}>
          <stop stopColor="#1ca050" stopOpacity="0" />
          <stop offset=".04" stopColor="#1ca050" />
        </linearGradient>
      </defs>
      <g data-part="barBody">
        <g fill="#1ca050" stroke="#1ca050" opacity=".98">
          <circle data-part="ringA" opacity="0" />
          <circle data-part="ringB" opacity="0" />
          <circle data-part="ringC" opacity="0" />
        </g>
        <path data-part="shell" fill="#fefefe" className="ed-shadow" />
        <g clipPath={'url(#' + id + ')'}>
          <rect x="-220" y="-130" width="440" height="270" fill={hot ? '#e3e2dd' : '#ecebe7'} className="ed-material" />
          <g data-part="seam" fill="white" opacity="0">
            <path d="M-73 -36 Q-61 -29 -61 -17 V17 Q-61 29 -73 32 H-45 Q-57 29 -57 17 V-17 Q-57 -29 -45 -36Z" />
          </g>
          <rect data-part="green" width="285" y="-62" height="138" fill={'url(#' + id + 'wipe)'} />
        </g>
        <path
          data-part="dash"
          fill="none"
          stroke="#9c9b94"
          strokeWidth=".95"
          strokeDasharray="4 3.5"
          strokeLinecap="round"
        />
      </g>
      <g data-part="paper" className="ed-paper">
        <path
          d="M-18 -32 H12 L24 -21 V26 Q24 32 18 32 H-18 Q-24 32 -24 26 V-26 Q-24 -32 -18 -32Z"
          fill={'url(#' + id + 'page)'}
          stroke={drag ? '#e5e3df' : '#b8b6b0'}
          strokeWidth=".65"
        />
        <path d="M12 -32 L24 -21 H15 Q12 -21 12 -24Z" fill="#ebeae8" />
        <path d="M-16 -17 H6 M-16 -10 H11 M-16 -3 H2" stroke="#dfdfdc" strokeWidth="3" strokeLinecap="round" />
        <rect x="-18" y="14" width="22" height="11" rx="3" fill={ext === 'PDF' ? '#c61923' : '#487bb9'} />
        <text x="-7" y="22" fill="white" textAnchor="middle" fontSize="6.4" fontWeight="700">
          {ext}
        </text>
      </g>
      <g data-part="barTop">
        <circle
          data-part="btnPocket"
          cx="0"
          cy="0"
          r="14.5"
          fill={hot ? '#fafaf8' : '#ffffff'}
          stroke={hot ? '#8f8e88' : '#dedcd6'}
          strokeWidth="1"
          opacity="0"
        />
        <g data-part="cloud" fill="none" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round">
          <path data-part="cloudBody" d="M-5 1.5 A4.5 4.5 0 1 1 3 -2.5 A3 3 0 0 1 5.4 2.8" />
          <path data-part="cloudArrow" d="M0 6 V-.5 M-2.5 2 L0 -.5 2.5 2" />
        </g>
        <text
          opacity={drag ? 1 : 0}
          data-part="label"
          fontSize="14.5"
          fontWeight="600"
          fill="#171715"
          letterSpacing="-.35"
        >
          <textPath href={'#' + id + 'arc'} startOffset="50%" textAnchor="middle">
            {hot ? 'Release to upload' : 'Drop to upload'}
          </textPath>
        </text>
        <foreignObject data-part="filename" opacity="0" x="-42" y="-16" width="148" height="32">
          <div className="ed-label">{view.file.name}</div>
        </foreignObject>
        <text data-part="amount" textAnchor="middle" fontSize="14" fontWeight="600" />
        <g data-part="dots" fill="#656460">
          {[0, 1, 2].map(i => (
            <circle key={i} data-part={'dot' + i} cx={i * 7 - 7} r="2" />
          ))}
        </g>
        <path data-part="tick" stroke="white" fill="none" strokeLinecap="round" strokeLinejoin="round" />
        <text
          data-part="uploaded"
          textLength="73"
          lengthAdjust="spacingAndGlyphs"
          x="-29"
          y="6"
          fill="white"
          fontSize="17"
          letterSpacing="-.6"
          fontWeight="600"
        >
          Uploaded
        </text>
      </g>
    </svg>
  );
}
