/**
 * Offset band around a face.
 *
 * Positive distance is the region outside the face, up to that far from the
 * outline. Negative (inside) is the strip just inside the outline. Curves are
 * flattened first; joins are round.
 * ponytail: polyline offset, not a true curve offset. A contour that flips
 * inside out is dropped. Upgrade path is a curve offset in the kernel if the
 * flattened band looks faceted.
 */
import { BoolOp, polygonRing, regionOpRings, type Px, type Ring } from "../vector/kernel";
import { flattenRing } from "../vector/rings";

const FLATTEN_STEPS = 8;
/** Ignore drags smaller than this (world px). */
const MIN_DISTANCE = 0.75;

export interface OffsetShape {
  rings: Ring[];
  contours: Px[][];
}

export function prepareOffset(rings: readonly Ring[]): OffsetShape {
  const contours: Px[][] = [];
  for (const ring of rings) {
    const pts = dedupe(flattenRing(ring, FLATTEN_STEPS));
    if (pts.length >= 3 && Math.abs(signedArea(pts)) > 1e-4) contours.push(pts);
  }
  return { rings: [...rings], contours };
}

/**
 * Signed distance from `p` to the outline. Positive is outside the fill,
 * negative is inside. One number, so a drag across the edge passes through 0.
 */
export function signedBoundaryDistance(shape: OffsetShape, p: Px): number {
  let best = Infinity;
  let signed = 0;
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
      const qx = a.x + dx * t;
      const qy = a.y + dy * t;
      const vx = p.x - qx;
      const vy = p.y - qy;
      const d = Math.hypot(vx, vy);
      if (d >= best) continue;
      best = d;
      const len = Math.hypot(dx, dy) || 1;
      const side = vx * (dy / len) + vy * (-dx / len);
      signed = side >= 0 ? d : -d;
    }
  }
  return signed;
}

/** Distance from `p` to the nearest outline point. */
export function boundaryDistance(shape: OffsetShape, p: Px): number {
  return Math.abs(signedBoundaryDistance(shape, p));
}

/**
 * The outline expanded by `distance`. Holes stay put. This is the outside
 * path, not the frame between it and the original.
 */
export function offsetOutsideRings(shape: OffsetShape, distance: number): Ring[] {
  if (!(distance >= MIN_DISTANCE)) return [];
  const rings: Ring[] = [];
  for (const pts of shape.contours) {
    if (signedArea(pts) <= 0) continue;
    const ring = polygonRing(offsetContour(pts, distance) ?? []);
    if (ring) rings.push(ring);
  }
  return rings;
}

/**
 * Band of `distance` around `shape`. `inside` keeps the strip on the fill side.
 */
export function offsetBand(shape: OffsetShape, distance: number, inside: boolean): Ring[] {
  if (!(distance >= MIN_DISTANCE) || shape.contours.length === 0) return [];
  const delta = inside ? -distance : distance;
  const grown: Ring[] = [];
  for (const pts of shape.contours) {
    const ring = polygonRing(offsetContour(pts, delta) ?? []);
    if (ring) grown.push(ring);
  }
  if (grown.length === 0) return [];
  return inside
    ? regionOpRings(shape.rings, grown, BoolOp.Subtract)
    : regionOpRings(grown, shape.rings, BoolOp.Subtract);
}

function offsetContour(pts: Px[], delta: number): Px[] | null {
  const area0 = signedArea(pts);
  const out: Px[] = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const prev = pts[(i + n - 1) % n];
    const cur = pts[i];
    const next = pts[(i + 1) % n];
    pushJoin(out, cur, { x: cur.x - prev.x, y: cur.y - prev.y }, { x: next.x - cur.x, y: next.y - cur.y }, delta);
  }
  const clean = dedupe(out);
  if (clean.length < 3) return null;
  const area1 = signedArea(clean);
  if (area0 * area1 <= 0) return null;
  return clean;
}

/** Round join from the incoming offset edge to the outgoing one. */
function pushJoin(out: Px[], cur: Px, d0: Px, d1: Px, delta: number): void {
  const u0 = unit(d0);
  const u1 = unit(d1);
  const n0 = { x: -u0.y, y: u0.x };
  const p0 = { x: cur.x - n0.x * delta, y: cur.y - n0.y * delta };
  const turn = Math.atan2(u0.x * u1.y - u0.y * u1.x, u0.x * u1.x + u0.y * u1.y);
  if (Math.abs(turn) < 0.05) {
    out.push(p0);
    return;
  }
  const steps = Math.max(1, Math.ceil(Math.abs(turn) / (Math.PI / 6)));
  const a0 = Math.atan2(p0.y - cur.y, p0.x - cur.x);
  const r = Math.abs(delta);
  for (let s = 0; s <= steps; s++) {
    const a = a0 + (turn * s) / steps;
    out.push({ x: cur.x + Math.cos(a) * r, y: cur.y + Math.sin(a) * r });
  }
}

function unit(d: Px): Px {
  const len = Math.hypot(d.x, d.y) || 1;
  return { x: d.x / len, y: d.y / len };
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
