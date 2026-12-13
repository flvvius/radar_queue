import { useCallback, useLayoutEffect, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';

/*
 * Horizontal swipe between passes. The track holds three slots (previous, current, next) and
 * follows the finger 1:1; past the first or last pass it resists like a rubber band. On release
 * the throw is projected forward from the finger's speed, the nearest pass wins, and a critically
 * damped spring carries the release speed into place (no overshoot, per DESIGN.md motion rules).
 * The new index is committed the moment the throw is decided (dots and details update at once);
 * the spring then runs from the carried offset, so the swap of slots never shows.
 * Frames write the transform directly so the QR and countdown don't re-render while dragging.
 */

/** Distance the throw would carry on its own, in ms of release speed. */
const PROJECT_MS = 180;
/** Spring stiffness (mass 1); damping is set critical from it. */
const STIFFNESS = 420;
const DAMPING = 2 * Math.sqrt(STIFFNESS);
/** Pixels a pointer moves before we decide it is a horizontal swipe or a page scroll. */
const AXIS_SLOP = 6;
/** A finger wobbles more than a mouse: a tap that drifts under this is still a tap, not a swipe. */
const TOUCH_AXIS_SLOP = 10;

export function trackTransform(offsetPx: number, gapPx: number): string {
  return `translate3d(calc(-100% - ${gapPx}px + ${offsetPx}px), 0, 0)`;
}

/** Drag past the first or last pass: moves less the further it goes, never past one width. */
export function rubberBand(dx: number, width: number): number {
  if (width <= 0) return 0;
  return (1 - 1 / ((Math.abs(dx) * 0.55) / width + 1)) * width * Math.sign(dx);
}

/** -1 (previous), 0 (stay) or 1 (next) for a release at `offset` px moving `velocity` px/ms. */
export function settleDirection(
  offset: number,
  velocity: number,
  width: number,
  index: number,
  count: number,
): -1 | 0 | 1 {
  const projected = offset + velocity * PROJECT_MS;
  if (projected < -width / 2 && index < count - 1) return 1;
  if (projected > width / 2 && index > 0) return -1;
  return 0;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

export function useSwipeCarousel({
  index,
  count,
  gap,
  onIndexChange,
}: {
  index: number;
  count: number;
  gap: number;
  onIndexChange: (next: number) => void;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const latest = useRef({ index, count, onIndexChange });
  latest.current = { index, count, onIndexChange };

  const offset = useRef(0);
  const raf = useRef<number | null>(null);
  const drag = useRef<{
    id: number;
    x0: number;
    y0: number;
    axis: 'x' | 'y' | null;
    width: number;
    samples: { t: number; x: number }[];
  } | null>(null);
  const moved = useRef(false);

  const write = useCallback(
    (px: number) => {
      offset.current = px;
      const el = trackRef.current;
      if (el) el.style.transform = trackTransform(px, gap);
    },
    [gap],
  );

  const stop = () => {
    if (raf.current !== null) cancelAnimationFrame(raf.current);
    raf.current = null;
  };

  /* Spring from `from` to 0 at `velocityPxMs`; reduced motion jumps. */
  const animate = useCallback(
    (from: number, velocityPxMs: number) => {
      stop();
      if (prefersReducedMotion()) {
        write(0);
        return;
      }
      let x = from;
      let v = velocityPxMs * 1000;
      let last = performance.now();
      write(x);
      const step = (now: number) => {
        const dt = Math.min(0.032, (now - last) / 1000);
        last = now;
        const before = x;
        v += (-STIFFNESS * before - DAMPING * v) * dt;
        x += v * dt;
        // Crossing the target would be overshoot: land there instead.
        if ((before !== 0 && Math.sign(x) !== Math.sign(before)) || (Math.abs(x) < 0.5 && Math.abs(v) < 20)) {
          raf.current = null;
          write(0);
          return;
        }
        write(x);
        raf.current = requestAnimationFrame(step);
      };
      raf.current = requestAnimationFrame(step);
    },
    [write],
  );

  /* Offset (and speed) to keep after an index change, in the new index's frame. */
  const carry = useRef<{ x: number; v: number } | null>(null);
  /** When the last horizontal swipe let go (event time), to match the click it may produce. */
  const swipeEndAt = useRef(-Infinity);

  // A new pass in the middle slot: centred, or carried on from the throw. Runs before paint,
  // so the swap of slots never flashes.
  useLayoutEffect(() => {
    const c = carry.current;
    carry.current = null;
    if (c) animate(c.x, c.v);
    else {
      stop();
      write(0);
    }
  }, [index, count, write, animate]);

  useLayoutEffect(() => stop, []);

  const settle = useCallback(
    (dir: -1 | 0 | 1, width: number, velocityPxMs: number) => {
      if (dir === 0) {
        animate(offset.current, velocityPxMs);
        return;
      }
      stop();
      // Same spot on screen, measured from the pass that is now in the middle.
      carry.current = { x: offset.current + dir * (width + gap), v: velocityPxMs };
      latest.current.onIndexChange(latest.current.index + dir);
    },
    [gap, animate],
  );

  const go = useCallback(
    (dir: -1 | 1) => {
      const { index: i, count: n } = latest.current;
      if (i + dir < 0 || i + dir >= n) return;
      settle(dir, trackRef.current?.clientWidth ?? 0, 0);
    },
    [settle],
  );

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (latest.current.count < 2 || (e.pointerType === 'mouse' && e.button !== 0)) return;
    stop();
    carry.current = null;
    moved.current = false;
    drag.current = {
      id: e.pointerId,
      x0: e.clientX - offset.current,
      y0: e.clientY,
      axis: null,
      width: trackRef.current?.clientWidth ?? e.currentTarget.clientWidth,
      samples: [{ t: e.timeStamp, x: e.clientX }],
    };
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x0;
    if (d.axis === null) {
      const ax = Math.abs(dx - offset.current);
      const ay = Math.abs(e.clientY - d.y0);
      const slop = e.pointerType === 'touch' ? TOUCH_AXIS_SLOP : AXIS_SLOP;
      if (ax < slop && ay < slop) return;
      d.axis = ax > ay ? 'x' : 'y';
      if (d.axis === 'y') {
        drag.current = null;
        if (offset.current !== 0) settle(0, d.width, 0);
        return;
      }
      e.currentTarget.setPointerCapture?.(e.pointerId);
      moved.current = true;
    }
    const { index: i, count: n } = latest.current;
    const atEdge = (dx > 0 && i === 0) || (dx < 0 && i === n - 1);
    write(atEdge ? rubberBand(dx, d.width) : dx);
    d.samples.push({ t: e.timeStamp, x: e.clientX });
    if (d.samples.length > 6) d.samples.shift();
  };

  const release = (e: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    // A tap that caught the spring mid-way: finish the trip to centre.
    if (d.axis !== 'x') {
      if (d.axis === null && offset.current !== 0) settle(0, d.width, 0);
      return;
    }
    swipeEndAt.current = e.timeStamp;
    // Speed over the last ~100 ms of movement, so a pause before letting go reads as no throw.
    const recent = d.samples.filter((s) => e.timeStamp - s.t < 100);
    const first = recent[0] ?? d.samples[d.samples.length - 1];
    const last = d.samples[d.samples.length - 1];
    const dt = last.t - first.t;
    const velocity = dt > 0 ? (last.x - first.x) / dt : 0;
    const { index: i, count: n } = latest.current;
    settle(cancelled ? 0 : settleDirection(offset.current, velocity, d.width, i, n), d.width, velocity);
  };

  const viewportProps = {
    onPointerDown,
    onPointerMove,
    onPointerUp: (e: PointerEvent<HTMLDivElement>) => release(e, false),
    onPointerCancel: (e: PointerEvent<HTMLDivElement>) => release(e, true),
    // A swipe that ends over a button must not press it.
    // Only the click the swipe itself ends in: a touch swipe often fires none, and a later tap or a
    // keyboard press (detail 0) must still work.
    onClickCapture: (e: MouseEvent<HTMLDivElement>) => {
      const wasSwipe = moved.current && e.detail > 0 && e.timeStamp - swipeEndAt.current < 400;
      moved.current = false;
      if (!wasSwipe) return;
      e.preventDefault();
      e.stopPropagation();
    },
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'ArrowLeft') go(-1);
      else if (e.key === 'ArrowRight') go(1);
    },
  };

  return { trackRef, viewportProps, go, initialTransform: trackTransform(0, gap) };
}
