/**
 * Offset band around a face.
 *
 * Positive distance expands outside the face; negative (inside) shrinks an
 * inner outline inside the face. Curves are flattened adaptively and offset
 * via Minkowski edge capsules unioned in the DCEL kernel so concave curves,
 * sharp corners, and large offsets never self-intersect or leave corner gaps.
 */
import { BoolOp, polygonRing, regionOpRings, type Px, type Ring } from "../vector/kernel";

/** Maximum chord deviation (world px) when flattening curves. */
const FLATTEN_TOL = 0.25;
/** Ignore offsets smaller than this (world px). */
const MIN_DISTANCE = 0.25;
/** Screen-px movement required before a click becomes a drag. */
export const DRAG_DEADZONE_PX = 3;
/** Max capsules per union batch (keeps DCEL i8 winding well below 127). */
const UNION_CHUNK = 8;

interface PreparedContour {
  ring: Ring;
  pts: Px[];
  area: number;
}

export interface OffsetShape {
  rings: Ring[];
  contours: Px[][];
  items: PreparedContour[];
}

export function prepareOffset(rings: readonly Ring[]): OffsetShape {
  const contours: Px[][] = [];
  const items: PreparedContour[] = [];
  for (const ring of rings) {
    const pts = flattenAdaptive(ring, FLATTEN_TOL);
    const area = signedArea(pts);
    if (pts.length >= 3 && Math.abs(area) > 1e-4) {
      contours.push(pts);
      items.push({ ring, pts, area });
    }
  }
  return { rings: [...rings], contours, items };
}

/**
 * Signed offset distance (world px) from a horizontal drag delta (screen px).
 * Clicks within the deadzone return 0; dragging past it ramps smoothly from 0.
 */
export function offsetDragDistance(screenDx: number, zoom: number): number {
  const abs = Math.abs(screenDx);
  if (abs <= DRAG_DEADZONE_PX) return 0;
  const scale = zoom > 0 ? zoom : 1;
  return ((abs - DRAG_DEADZONE_PX) * Math.sign(screenDx)) / scale;
}

/**
 * Signed distance from `p` to the outline. Positive is outside the fill,
 * negative is inside.
 */
export function signedBoundaryDistance(shape: OffsetShape, p: Px): number {
  let best = Infinity;
  for (const pts of shape.contours) {
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % n];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t =
        len2 < 1e-12
          ? 0
          : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
      const d = Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
      if (d < best) best = d;
    }
  }
  if (!Number.isFinite(best)) return 0;
  return pointInShape(shape.contours, p) ? -best : best;
}

/** Distance from `p` to the nearest outline point. */
export function boundaryDistance(shape: OffsetShape, p: Px): number {
  return Math.abs(signedBoundaryDistance(shape, p));
}

/**
 * Outer silhouette expanded by `distance` (Minkowski sum with a disk).
 * Holes are not expanded. Guaranteed free of self-intersections.
 */
export function offsetOutsideRings(shape: OffsetShape, distance: number): Ring[] {
  if (!(distance >= MIN_DISTANCE)) return [];
  const outer = shape.items.filter((item) => item.area > 0);
  if (outer.length === 0) return [];
  const pieces = buildCapsules(
    outer.map((item) => item.pts),
    distance,
  );
  if (pieces.length === 0) return [];
  const expanded = unionRings(pieces);
  const baseRings = outer.map((item) => item.ring);
  return regionOpRings(baseRings, expanded, BoolOp.Union);
}

/**
 * Band of `distance` around `shape`. `inside` keeps the strip on the fill side.
 */
export function offsetBand(shape: OffsetShape, distance: number, inside: boolean): Ring[] {
  if (!(distance >= MIN_DISTANCE) || shape.contours.length === 0) return [];
  const pieces = buildCapsules(shape.contours, distance);
  if (pieces.length === 0) return [];
  const strip = unionRings(pieces);
  if (strip.length === 0) return [];
  return inside
    ? regionOpRings(shape.rings, strip, BoolOp.Intersect)
    : regionOpRings(strip, shape.rings, BoolOp.Subtract);
}

/**
 * Build one convex capsule (stadium) of radius `distance` per contour edge.
 * Adjacent capsules overlap over the full disk at every shared vertex, so
 * there are no coincident radial seams that can crack under twip rounding.
 */
function buildCapsules(contours: readonly Px[][], distance: number): Ring[] {
  const pieces: Ring[] = [];
  const maxArcAngle = Math.max(
    0.15,
    Math.min(
      Math.PI / 6,
      distance > 1 ? 2 * Math.acos(Math.max(-1, 1 - 0.35 / distance)) : Math.PI / 6,
    ),
  );
  const halfSteps = Math.max(4, Math.ceil(Math.PI / maxArcAngle));

  for (const pts of contours) {
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % n];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      if (Math.hypot(dx, dy) < 1e-6) continue;
      const base = Math.atan2(dy, dx);
      const cap: Px[] = [];
      // Semicircle at b, then semicircle at a (CW in y-down).
      for (let s = 0; s <= halfSteps; s++) {
        const ang = base - Math.PI / 2 + (Math.PI * s) / halfSteps;
        cap.push({ x: b.x + Math.cos(ang) * distance, y: b.y + Math.sin(ang) * distance });
      }
      for (let s = 0; s <= halfSteps; s++) {
        const ang = base + Math.PI / 2 + (Math.PI * s) / halfSteps;
        cap.push({ x: a.x + Math.cos(ang) * distance, y: a.y + Math.sin(ang) * distance });
      }
      const ring = polygonRing(cap);
      if (ring) pieces.push(ring);
    }
  }
  return pieces;
}

/** Balanced-tree union of convex positive-winding rings. */
function unionRings(rings: readonly Ring[]): Ring[] {
  if (rings.length === 0) return [];
  let groups: Ring[][] = [];
  for (let i = 0; i < rings.length; i += UNION_CHUNK) {
    const u = regionOpRings(rings.slice(i, i + UNION_CHUNK), [], BoolOp.Union);
    if (u.length > 0) groups.push(u);
  }
  while (groups.length > 1) {
    const next: Ring[][] = [];
    for (let i = 0; i < groups.length; i += 2) {
      if (i + 1 < groups.length) {
        const u = regionOpRings(groups[i], groups[i + 1], BoolOp.Union);
        if (u.length > 0) next.push(u);
      } else {
        next.push(groups[i]);
      }
    }
    groups = next;
  }
  return groups[0] ?? [];
}

function pointInShape(contours: readonly Px[][], p: Px): boolean {
  let inside = false;
  for (const pts of contours) {
    const n = pts.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const a = pts[i];
      const b = pts[j];
      if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
        inside = !inside;
      }
    }
  }
  return inside;
}

function pointLineDist(p: Px, a: Px, b: Px): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
  return Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / len;
}

function flattenAdaptive(ring: Ring, tol: number): Px[] {
  const out: Px[] = [ring.start];
  let p = ring.start;

  const flatQ = (p0: Px, c: Px, p2: Px, depth: number): void => {
    if (depth >= 6 || pointLineDist(c, p0, p2) * 0.5 <= tol) {
      out.push(p2);
      return;
    }
    const m0 = { x: (p0.x + c.x) * 0.5, y: (p0.y + c.y) * 0.5 };
    const m1 = { x: (c.x + p2.x) * 0.5, y: (c.y + p2.y) * 0.5 };
    const m = { x: (m0.x + m1.x) * 0.5, y: (m0.y + m1.y) * 0.5 };
    flatQ(p0, m0, m, depth + 1);
    flatQ(m, m1, p2, depth + 1);
  };

  const flatC = (p0: Px, c1: Px, c2: Px, p3: Px, depth: number): void => {
    if (
      depth >= 6 ||
      Math.max(pointLineDist(c1, p0, p3), pointLineDist(c2, p0, p3)) * 0.75 <= tol
    ) {
      out.push(p3);
      return;
    }
    const m0 = { x: (p0.x + c1.x) * 0.5, y: (p0.y + c1.y) * 0.5 };
    const m1 = { x: (c1.x + c2.x) * 0.5, y: (c1.y + c2.y) * 0.5 };
    const m2 = { x: (c2.x + p3.x) * 0.5, y: (c2.y + p3.y) * 0.5 };
    const q0 = { x: (m0.x + m1.x) * 0.5, y: (m0.y + m1.y) * 0.5 };
    const q1 = { x: (m1.x + m2.x) * 0.5, y: (m1.y + m2.y) * 0.5 };
    const m = { x: (q0.x + q1.x) * 0.5, y: (q0.y + q1.y) * 0.5 };
    flatC(p0, m0, q0, m, depth + 1);
    flatC(m, q1, m2, p3, depth + 1);
  };

  for (const s of ring.segs) {
    if (s.kind === "L") out.push(s.to);
    else if (s.kind === "Q") flatQ(p, s.c, s.to, 0);
    else flatC(p, s.c1, s.c2, s.to, 0);
    p = s.to;
  }
  return dedupe(out);
}

function signedArea(pts: readonly Px[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
}

function dedupe(pts: readonly Px[]): Px[] {
  const out: Px[] = [];
  for (const p of pts) {
    const prev = out[out.length - 1];
    if (prev && Math.hypot(p.x - prev.x, p.y - prev.y) < 0.05) continue;
    out.push(p);
  }
  if (out.length > 2) {
    const a = out[0];
    const b = out[out.length - 1];
    if (Math.hypot(a.x - b.x, a.y - b.y) < 0.05) out.pop();
  }
  return out;
}
