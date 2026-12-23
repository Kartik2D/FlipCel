/**
 * Offset band around a face.
 *
 * Positive distance expands outside the face; negative (inside) shrinks an
 * inner outline inside the face. Curves are flattened adaptively and offset
 * via convex edge capsules (curvy) or mitered offset quads (straight) unioned
 * in the DCEL kernel so concave curves, sharp corners, and large offsets never
 * self-intersect or leave corner gaps.
 *
 * When `bySharpness` is enabled, per-vertex extrusion length varies smoothly
 * from `minScale` on long straight runs, through mid values on curves, up to
 * `maxScale` on sharp corners and points.
 */
import { BoolOp, polygonRing, regionOpRings, type Px, type Ring, type Seg } from "../vector/kernel";
import { fitCubics, type CubicSpan } from "./curve-fit";

/** Maximum chord deviation (world px) when flattening curves. */
const FLATTEN_TOL = 0.25;
/** Ignore offsets smaller than this (world px). */
const MIN_DISTANCE = 0.25;
/** Minimum non-zero vertex radius (world px) so capsules/quads stay valid. */
const MIN_VERTEX_RADIUS = 0.15;
/** Screen-px movement required before a click becomes a drag. */
export const DRAG_DEADZONE_PX = 3;
/** Max pieces per union batch (keeps DCEL i8 winding well below 127). */
const UNION_CHUNK = 8;
/** Max segment length (world px) when subdividing contours for sharpness taper. */
const SHARPNESS_MAX_SEG = 4;
/** Arc-length radius (world px) for pre-smoothing edge tangents against micro-jitter. */
const TANGENT_SMOOTH_RADIUS = 5;
/** Base arc-length half-window (world px) for measuring local turning angle. */
const SHARPNESS_BASE_SPAN = 14;
/** Turning angle (rad) below which gentle hand-drawn jitter counts as straight. */
const SHARPNESS_DEADZONE_RAD = 0.08;
/** Max miter extension relative to vertex radius in straight outline mode. */
const MITER_LIMIT = 2.5;
/** Max (x, y, r) deviation (world px) when decimating modulated samples before unioning. */
const DECIMATE_TOL = 0.35;
/** Max curve-fit error (world px) when converting DCEL offset polygons to clean Beziers. */
const FIT_TOL = 0.45;

export type OffsetOutlineStyle = "curvy" | "straight";

export interface OffsetOptions {
  /** Corner / outline join style: "curvy" (round) or "straight" (mitered). */
  style?: OffsetOutlineStyle;
  /** Modulate vertex extrusion length by local sharpness. */
  bySharpness?: boolean;
  /** Multiplier on drag distance for long straight lines (sharpness = 0). */
  minScale?: number;
  /** Multiplier on drag distance for sharp points/corners (sharpness = 1). */
  maxScale?: number;
  /** Transition smoothness in [0, 1] between min and max thickness. */
  smoothness?: number;
  /** Blend in [0, 1] toward inverted sharpness (0 = corners max, 1 = straights max). */
  inverse?: number;
  /** Modulate thickness with a seamless line-boil wobble along the contour. */
  wobble?: boolean;
  /** Wobble oscillation frequency (cycles per ~120px of perimeter). */
  wobbleFrequency?: number;
  /** Blend in [0, 1] from irregular organic noise (0) to regular periodic wave (1). */
  wobbleRegularity?: number;
  /** Starting phase / seed value for the wobble pattern. */
  wobbleStart?: number;
  /** Transition smoothness in [0, 1] for wobble thickness changes. */
  wobbleSmoothness?: number;
  /** Minimum thickness multiplier for wobble troughs. */
  wobbleMin?: number;
  /** Maximum thickness multiplier for wobble peaks. */
  wobbleMax?: number;
}

interface PreparedContour {
  ring: Ring;
  pts: Px[];
  sampled: Px[];
  edgeLen: number[];
  perimeter: number;
  sharpness: number[];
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
      const sampled = subdivideContour(pts, SHARPNESS_MAX_SEG);
      const { edgeLen, perimeter } = contourLengths(sampled);
      const sharpness = computeContourSharpness(sampled);
      contours.push(pts);
      items.push({ ring, pts, sampled, edgeLen, perimeter, sharpness, area });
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
 * Outer silhouette expanded by `distance`.
 * Holes are not expanded. Guaranteed free of self-intersections.
 */
export function offsetOutsideRings(
  shape: OffsetShape,
  distance: number,
  options?: OffsetOptions,
): Ring[] {
  if (!(distance >= MIN_DISTANCE)) return [];
  const outer = shape.items.filter((item) => item.area > 0);
  if (outer.length === 0) return [];
  const pieces = buildOffsetPieces(outer, distance, options);
  if (pieces.length === 0) return [];
  const expanded = unionRings(pieces);
  const baseRings = outer.map((item) => item.ring);
  const united = regionOpRings(baseRings, expanded, BoolOp.Union);
  return simplifyOffsetRings(united);
}

/**
 * Band of `distance` around `shape`. `inside` keeps the strip on the fill side.
 */
export function offsetBand(
  shape: OffsetShape,
  distance: number,
  inside: boolean,
  options?: OffsetOptions,
): Ring[] {
  if (!(distance >= MIN_DISTANCE) || shape.items.length === 0) return [];
  const pieces = buildOffsetPieces(shape.items, distance, options);
  if (pieces.length === 0) return [];
  const strip = unionRings(pieces);
  if (strip.length === 0) return [];
  const banded = inside
    ? regionOpRings(shape.rings, strip, BoolOp.Intersect)
    : regionOpRings(strip, shape.rings, BoolOp.Subtract);
  return simplifyOffsetRings(banded);
}

/**
 * Fast Path2D of the raw convex offset pieces (no DCEL boolean union).
 * Intended for 60fps live drag preview using nonzero fill + Canvas2D clipping.
 */
export function offsetPreviewStripPath(
  shape: OffsetShape,
  distance: number,
  outsideOnly: boolean,
  options?: OffsetOptions,
  shift?: Px,
): Path2D | null {
  if (!(distance >= MIN_DISTANCE)) return null;
  const items = outsideOnly ? shape.items.filter((item) => item.area > 0) : shape.items;
  if (items.length === 0) return null;
  const polys = buildOffsetPolys(items, distance, options, true);
  if (polys.length === 0) return null;

  const sx = shift?.x ?? 0;
  const sy = shift?.y ?? 0;
  const path = new Path2D();
  for (const poly of polys) {
    if (poly.length < 3) continue;
    path.moveTo(poly[0].x + sx, poly[0].y + sy);
    for (let i = 1; i < poly.length; i++) {
      path.lineTo(poly[i].x + sx, poly[i].y + sy);
    }
    path.closePath();
  }
  return path;
}

function contourLengths(pts: readonly Px[]): { edgeLen: number[]; perimeter: number } {
  const n = pts.length;
  const edgeLen: number[] = new Array(n);
  let perimeter = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    edgeLen[i] = d;
    perimeter += d;
  }
  return { edgeLen, perimeter };
}

/**
 * Compute raw per-vertex sharpness in [0, 1] for a closed polyline:
 * 0 on long straight lines (ignoring tiny hand-drawn jitter), ~0.4-0.6 on
 * moderate curves, 1 on sharp corners/tips.
 */
export function computeContourSharpness(pts: readonly Px[]): number[] {
  const n = pts.length;
  if (n < 3) return new Array(n).fill(0);

  const { edgeLen, perimeter } = contourLengths(pts);
  if (perimeter < 1e-6) return new Array(n).fill(0);

  // Per-vertex unit tangents smoothed over a short arc-length radius to ignore micro-kinks.
  const rawTx: number[] = new Array(n);
  const rawTy: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const next = pts[(i + 1) % n];
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len = Math.hypot(dx, dy) || 1;
    rawTx[i] = dx / len;
    rawTy[i] = dy / len;
  }

  const smoothRad = Math.min(TANGENT_SMOOTH_RADIUS, perimeter * 0.1);
  const tx: number[] = new Array(n);
  const ty: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    let sx = rawTx[i];
    let sy = rawTy[i];
    for (const dir of [-1, 1] as const) {
      let dist = 0;
      let idx = i;
      for (let k = 0; k < n - 1; k++) {
        const nxt = (idx + dir + n) % n;
        dist += dir === 1 ? edgeLen[idx] : edgeLen[nxt];
        if (dist > smoothRad) break;
        const w = 1 - dist / smoothRad;
        sx += rawTx[nxt] * w;
        sy += rawTy[nxt] * w;
        idx = nxt;
      }
    }
    const len = Math.hypot(sx, sy);
    tx[i] = len < 1e-6 ? rawTx[i] : sx / len;
    ty[i] = len < 1e-6 ? rawTy[i] : sy / len;
  }

  const span = Math.min(SHARPNESS_BASE_SPAN, perimeter * 0.2);

  const tangentAt = (startIdx: number, dir: 1 | -1, targetDist: number): { x: number; y: number } => {
    let rem = targetDist;
    let idx = startIdx;
    for (let step = 0; step < n; step++) {
      const nextIdx = (idx + dir + n) % n;
      const segLen = dir === 1 ? edgeLen[idx] : edgeLen[nextIdx];
      if (segLen >= rem && segLen > 1e-9) {
        const t = rem / segLen;
        const ix = tx[idx] + (tx[nextIdx] - tx[idx]) * t;
        const iy = ty[idx] + (ty[nextIdx] - ty[idx]) * t;
        const len = Math.hypot(ix, iy) || 1;
        return { x: ix / len, y: iy / len };
      }
      rem -= segLen;
      idx = nextIdx;
    }
    return { x: tx[idx], y: ty[idx] };
  };

  const out: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const tBack = tangentAt(i, -1, span);
    const tFwd = tangentAt(i, 1, span);
    const dot = Math.max(-1, Math.min(1, tBack.x * tFwd.x + tBack.y * tFwd.y));
    const turn = Math.acos(dot);
    if (turn <= SHARPNESS_DEADZONE_RAD) {
      out[i] = 0;
    } else {
      const norm = (turn - SHARPNESS_DEADZONE_RAD) / (1.5 - SHARPNESS_DEADZONE_RAD);
      out[i] = Math.min(1, Math.pow(norm, 0.65));
    }
  }
  return out;
}

/**
 * Peak-preserving Gaussian envelope along contour arc length so sharp corners
 * keep their peak value while tapering smoothly into surrounding straight runs.
 */
function smoothSharpnessProfile(
  raw: readonly number[],
  edgeLen: readonly number[],
  perimeter: number,
  smoothness: number,
): number[] {
  const n = raw.length;
  if (n < 3 || perimeter < 1e-6) return [...raw];

  const sigma = Math.min(6 + smoothness * 64, perimeter * 0.4);
  const cutoff = sigma * 2.5;
  const invTwoSigma2 = 0.5 / (sigma * sigma);

  // Peak-preserving Gaussian dilation: corners keep 1.0 and fall off smoothly.
  const env: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    let best = raw[i];
    for (const dir of [-1, 1] as const) {
      let dist = 0;
      let idx = i;
      for (let k = 0; k < n - 1; k++) {
        const nxt = (idx + dir + n) % n;
        dist += dir === 1 ? edgeLen[idx] : edgeLen[nxt];
        if (dist > cutoff) break;
        const val = raw[nxt] * Math.exp(-dist * dist * invTwoSigma2);
        if (val > best) best = val;
        idx = nxt;
      }
    }
    env[i] = best;
  }

  // Light Gaussian blur softens any valley creases where two tapers meet.
  const blurSigma = Math.max(2, sigma * 0.2);
  const blurCutoff = blurSigma * 2.2;
  const invTwoBlur2 = 0.5 / (blurSigma * blurSigma);
  const out: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    let acc = env[i];
    let wSum = 1;
    for (const dir of [-1, 1] as const) {
      let dist = 0;
      let idx = i;
      for (let k = 0; k < n - 1; k++) {
        const nxt = (idx + dir + n) % n;
        dist += dir === 1 ? edgeLen[idx] : edgeLen[nxt];
        if (dist > blurCutoff) break;
        const w = Math.exp(-dist * dist * invTwoBlur2);
        acc += env[nxt] * w;
        wSum += w;
        idx = nxt;
      }
    }
    out[i] = Math.max(0, Math.min(1, acc / wSum));
  }
  return out;
}

/**
 * Enforce |dr/ds| <= maxSlope around a closed contour so adjacent vertex disks
 * always form smooth tangent tapers instead of isolated round "lollipop" blobs.
 */
function relaxRadii(
  radii: number[],
  edgeLen: readonly number[],
  maxSlope: number,
): void {
  const n = radii.length;
  if (n < 2) return;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) {
      const nxt = (i + 1) % n;
      const floor = radii[i] - maxSlope * edgeLen[i];
      if (floor > radii[nxt]) radii[nxt] = floor;
    }
    for (let i = n - 1; i >= 0; i--) {
      const nxt = (i + 1) % n;
      const floor = radii[nxt] - maxSlope * edgeLen[i];
      if (floor > radii[i]) radii[i] = floor;
    }
  }
}

/** Deterministic hash in [0, 1] for 1D wobble lattice nodes. */
function hash1D(index: number, seed: number): number {
  const x = Math.sin(index * 127.1 + seed * 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

/** Seamless periodic 1D value noise over `cycles` lattice nodes around a closed loop. */
function periodicNoise1D(u: number, cycles: number, seed: number, smoothness: number): number {
  const wrapped = ((u % cycles) + cycles) % cycles;
  const i0 = Math.floor(wrapped);
  const i1 = (i0 + 1) % cycles;
  const f = wrapped - i0;
  // Blend between linear (sharp/jagged) and smoothstep (soft/rolling).
  const smoothF = f * f * (3 - 2 * f);
  const t = f + (smoothF - f) * smoothness;
  const v0 = hash1D(i0, seed);
  const v1 = hash1D(i1, seed);
  return v0 + (v1 - v0) * t;
}

/**
 * Compute seamless per-vertex wobble multipliers around a closed contour.
 * Wraps cleanly at the start/end seam with zero discontinuity.
 */
function computeWobbleMultipliers(
  edgeLen: readonly number[],
  perimeter: number,
  frequency: number,
  regularity: number,
  start: number,
  smoothness: number,
  minMult: number,
  maxMult: number,
): number[] {
  const n = edgeLen.length;
  if (n === 0 || perimeter < 1e-6) return new Array(n).fill(1);

  const cycles = Math.max(2, Math.round((perimeter / 120) * Math.max(0.25, frequency)));
  const phaseRad = start * 0.6283185307179586; // 0.2 * pi per unit
  const seed = Math.floor(start) * 1.37 + 0.5;
  const detailWeight = (1 - smoothness) * 0.45;

  const raw: number[] = new Array(n);
  let arc = 0;
  for (let i = 0; i < n; i++) {
    const u = (arc / perimeter) * cycles;
    const reg = 0.5 + 0.5 * Math.sin(u * Math.PI * 2 + phaseRad);
    const n1 = periodicNoise1D(u, cycles, seed, smoothness);
    const n2 = periodicNoise1D(u * 2, cycles * 2, seed + 19.3, smoothness);
    const irreg = (n1 + n2 * detailWeight) / (1 + detailWeight);
    raw[i] = irreg * (1 - regularity) + reg * regularity;
    arc += edgeLen[i];
  }

  // Optional arc-length Gaussian blur when smoothness > 0 to further soften transitions.
  let profile = raw;
  if (smoothness > 0.05 && n >= 3) {
    const sigma = Math.min(2 + smoothness * 18, perimeter * 0.25);
    const cutoff = sigma * 2.2;
    const invTwoSigma2 = 0.5 / (sigma * sigma);
    const blurred: number[] = new Array(n);
    for (let i = 0; i < n; i++) {
      let acc = raw[i];
      let wSum = 1;
      for (const dir of [-1, 1] as const) {
        let dist = 0;
        let idx = i;
        for (let k = 0; k < n - 1; k++) {
          const nxt = (idx + dir + n) % n;
          dist += dir === 1 ? edgeLen[idx] : edgeLen[nxt];
          if (dist > cutoff) break;
          const w = Math.exp(-dist * dist * invTwoSigma2);
          acc += raw[nxt] * w;
          wSum += w;
          idx = nxt;
        }
      }
      blurred[i] = acc / wSum;
    }
    profile = blurred;
  }

  return profile.map((w) => minMult + (maxMult - minMult) * Math.max(0, Math.min(1, w)));
}

function buildOffsetPieces(
  items: readonly PreparedContour[],
  distance: number,
  options?: OffsetOptions,
): Ring[] {
  const polys = buildOffsetPolys(items, distance, options, false);
  const rings: Ring[] = [];
  for (const poly of polys) {
    const ring = polygonRing(poly);
    if (ring) rings.push(ring);
  }
  return rings;
}

function buildOffsetPolys(
  items: readonly PreparedContour[],
  distance: number,
  options: OffsetOptions | undefined,
  preview: boolean,
): Px[][] {
  const style: OffsetOutlineStyle = options?.style === "straight" ? "straight" : "curvy";
  const bySharpness = options?.bySharpness === true;
  const wobble = options?.wobble === true;
  const minScale = clampScale(options?.minScale, 0.15);
  const maxScale = clampScale(options?.maxScale, 1.0);
  const smoothness = clamp01(options?.smoothness, 0.5);
  const inverse = clamp01(options?.inverse, 0);

  const wobbleFrequency = clampScale(options?.wobbleFrequency, 3.0);
  const wobbleRegularity = clamp01(options?.wobbleRegularity, 0.5);
  const wobbleStart =
    typeof options?.wobbleStart === "number" && Number.isFinite(options.wobbleStart)
      ? options.wobbleStart
      : 0;
  const wobbleSmoothness = clamp01(options?.wobbleSmoothness, 0.5);
  const wobbleMin = clampScale(options?.wobbleMin, 0.4);
  const wobbleMax = clampScale(options?.wobbleMax, 1.2);

  const modulated = bySharpness || wobble;
  const decimateTol = preview ? DECIMATE_TOL * 1.6 : DECIMATE_TOL;
  const polys: Px[][] = [];
  for (const item of items) {
    let pts: readonly Px[] = modulated ? item.sampled : item.pts;
    let radii: number[];
    if (modulated) {
      const n = pts.length;
      const mult: number[] = new Array(n).fill(1);

      if (bySharpness) {
        const profile = smoothSharpnessProfile(
          item.sharpness,
          item.edgeLen,
          item.perimeter,
          smoothness,
        );
        for (let i = 0; i < n; i++) {
          const s = profile[i] * (1 - inverse) + (1 - profile[i]) * inverse;
          mult[i] *= minScale + (maxScale - minScale) * s;
        }
      }

      if (wobble) {
        const wMult = computeWobbleMultipliers(
          item.edgeLen,
          item.perimeter,
          wobbleFrequency,
          wobbleRegularity,
          wobbleStart,
          wobbleSmoothness,
          wobbleMin,
          wobbleMax,
        );
        for (let i = 0; i < n; i++) {
          mult[i] *= wMult[i];
        }
      }

      radii = mult.map((m) => {
        const r = distance * m;
        return r > 0 ? Math.max(MIN_VERTEX_RADIUS, r) : 0;
      });
      // Keep |dr/ds| well below 1 so vertex disks taper cleanly without bulging.
      const effectiveSmooth =
        bySharpness && wobble
          ? Math.max(smoothness, wobbleSmoothness)
          : wobble
            ? wobbleSmoothness
            : smoothness;
      const maxSlope = 0.65 - effectiveSmooth * 0.4;
      relaxRadii(radii, item.edgeLen, maxSlope);

      // Collapse collinear / linear-radius samples so straight runs use 1 capsule instead of 50.
      const decimated = decimateSamples(pts, radii, decimateTol);
      pts = decimated.pts;
      radii = decimated.radii;
    } else {
      radii = new Array(pts.length).fill(distance);
    }

    if (style === "straight") {
      buildStraightPieces(pts, radii, polys);
    } else {
      buildCurvyPieces(pts, radii, polys, preview);
    }
  }
  return polys;
}

/**
 * Build one convex tapered capsule (hull of disk (a, rA) and disk (b, rB)) per edge.
 * Adjacent capsules share the full disk at every shared vertex, eliminating seams.
 */
function buildCurvyPieces(
  pts: readonly Px[],
  radii: readonly number[],
  out: Px[][],
  preview: boolean,
): void {
  const n = pts.length;
  const sagitta = preview ? 1.1 : 0.65;
  const maxCapAngle = preview ? Math.PI / 4 : Math.PI / 5;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const rA = radii[i];
    const rB = radii[(i + 1) % n];
    const maxR = Math.max(rA, rB);
    if (maxR < 0.05) continue;

    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const d = Math.hypot(dx, dy);

    const maxArcAngle = Math.max(
      0.2,
      Math.min(
        maxCapAngle,
        maxR > 1 ? 2 * Math.acos(Math.max(-1, 1 - sagitta / maxR)) : maxCapAngle,
      ),
    );

    if (d < 1e-6 || Math.abs(rA - rB) >= d - 1e-4) {
      // One disk encloses the other: emit the larger disk.
      const center = rA >= rB ? a : b;
      const steps = Math.max(6, Math.ceil((Math.PI * 2) / maxArcAngle));
      const disk: Px[] = [];
      for (let s = 0; s < steps; s++) {
        const ang = (Math.PI * 2 * s) / steps;
        disk.push({ x: center.x + Math.cos(ang) * maxR, y: center.y + Math.sin(ang) * maxR });
      }
      out.push(disk);
      continue;
    }

    const base = Math.atan2(dy, dx);
    const sinAlpha = Math.max(-1, Math.min(1, (rA - rB) / d));
    const beta = Math.acos(sinAlpha);

    const cap: Px[] = [];
    // Arc around b from (base - beta) to (base + beta) (CW in y-down).
    if (rB < 0.05) {
      cap.push({ x: b.x, y: b.y });
    } else {
      const sweepB = 2 * beta;
      const stepsB = Math.max(2, Math.ceil(sweepB / maxArcAngle));
      for (let s = 0; s <= stepsB; s++) {
        const ang = base - beta + (sweepB * s) / stepsB;
        cap.push({ x: b.x + Math.cos(ang) * rB, y: b.y + Math.sin(ang) * rB });
      }
    }
    // Arc around a from (base + beta) to (base + 2*pi - beta) (CW in y-down).
    if (rA < 0.05) {
      cap.push({ x: a.x, y: a.y });
    } else {
      const sweepA = Math.PI * 2 - 2 * beta;
      const stepsA = Math.max(2, Math.ceil(sweepA / maxArcAngle));
      for (let s = 0; s <= stepsA; s++) {
        const ang = base + beta + (sweepA * s) / stepsA;
        cap.push({ x: a.x + Math.cos(ang) * rA, y: a.y + Math.sin(ang) * rA });
      }
    }
    out.push(cap);
  }
}

/**
 * Build straight two-sided edge quads plus clamped miter corner wedges.
 */
function buildStraightPieces(pts: readonly Px[], radii: readonly number[], out: Px[][]): void {
  const n = pts.length;
  if (n < 3) return;

  const edges: Array<{
    a: Px;
    b: Px;
    rA: number;
    rB: number;
    tx: number;
    ty: number;
    nx: number;
    ny: number;
  }> = [];

  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const tx = dx / len;
    const ty = dy / len;
    // Left normal in y-down (points outward on CW positive-area rings).
    const nx = dy / len;
    const ny = -dx / len;
    const rA = radii[i];
    const rB = radii[(i + 1) % n];
    edges.push({ a, b, rA, rB, tx, ty, nx, ny });

    if (rA >= 0.05 || rB >= 0.05) {
      out.push([
        { x: a.x - nx * rA, y: a.y - ny * rA },
        { x: a.x + nx * rA, y: a.y + ny * rA },
        { x: b.x + nx * rB, y: b.y + ny * rB },
        { x: b.x - nx * rB, y: b.y - ny * rB },
      ]);
    }
  }

  const m = edges.length;
  if (m < 2) return;

  for (let i = 0; i < m; i++) {
    const prev = edges[(i - 1 + m) % m];
    const curr = edges[i];
    const r = curr.rA;
    if (r < 0.05) continue;

    // Cross product of incoming and outgoing tangents determines which side opens up.
    const cross = prev.tx * curr.ty - prev.ty * curr.tx;
    if (Math.abs(cross) < 1e-6) continue;
    const side = cross > 0 ? 1 : -1;

    const n0x = prev.nx * side;
    const n0y = prev.ny * side;
    const n1x = curr.nx * side;
    const n1y = curr.ny * side;

    const p = curr.a;
    const p0 = { x: p.x + n0x * r, y: p.y + n0y * r };
    const p1 = { x: p.x + n1x * r, y: p.y + n1y * r };

    const bx = n0x + n1x;
    const by = n0y + n1y;
    const bLen = Math.hypot(bx, by);
    if (bLen < 1e-6) {
      // 180-degree hairpin reversal: emit a flat cap extending MITER_LIMIT * r along prev tangent.
      const capLen = r * MITER_LIMIT;
      out.push(
        ensureCW([
          p0,
          { x: p0.x + prev.tx * capLen, y: p0.y + prev.ty * capLen },
          { x: p1.x + prev.tx * capLen, y: p1.y + prev.ty * capLen },
          p1,
        ]),
      );
      continue;
    }

    const ux = bx / bLen;
    const uy = by / bLen;
    // Slight inward anchor inside adjacent edge quads prevents 1-twip seam cracks.
    const anchorShift = Math.min(r * 0.25, 0.5);
    const anchor = { x: p.x - ux * anchorShift, y: p.y - uy * anchorShift };

    const cosHalf = Math.max(1e-6, ux * n0x + uy * n0y);
    const miterDist = r / cosHalf;
    const maxMiter = r * MITER_LIMIT;

    let poly: Px[];
    if (miterDist <= maxMiter) {
      const miter = { x: p.x + ux * miterDist, y: p.y + uy * miterDist };
      poly = [anchor, p0, miter, p1];
    } else {
      // Bevel-clamp the miter tip at distance maxMiter along the bisector.
      const denom0 = prev.tx * ux + prev.ty * uy;
      const denom1 = -curr.tx * ux - curr.ty * uy;
      const t0 = Math.abs(denom0) > 1e-6 ? (maxMiter - r * cosHalf) / denom0 : 0;
      const t1 = Math.abs(denom1) > 1e-6 ? (maxMiter - r * cosHalf) / denom1 : 0;
      const c0 = { x: p0.x + prev.tx * t0, y: p0.y + prev.ty * t0 };
      const c1 = { x: p1.x - curr.tx * t1, y: p1.y - curr.ty * t1 };
      poly = [anchor, p0, c0, c1, p1];
    }

    out.push(ensureCW(poly));
  }
}

/**
 * Adaptive (x, y, r) RDP decimation for a closed contour.
 * Collapses collinear / linear-radius runs while preserving corners and peaks.
 */
function decimateSamples(
  pts: readonly Px[],
  radii: readonly number[],
  tol: number,
): { pts: Px[]; radii: number[] } {
  const n = pts.length;
  if (n <= 4) return { pts: [...pts], radii: [...radii] };

  // Split closed ring at vertex 0 and its farthest vertex so both halves simplify cleanly.
  let split = Math.floor(n / 2);
  let bestD2 = -1;
  const p0 = pts[0];
  for (let i = 1; i < n; i++) {
    const dx = pts[i].x - p0.x;
    const dy = pts[i].y - p0.y;
    const d2 = dx * dx + dy * dy;
    if (d2 > bestD2) {
      bestD2 = d2;
      split = i;
    }
  }

  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[split] = 1;

  const rdpSpan = (indices: number[]) => {
    const stack: Array<[number, number]> = [[0, indices.length - 1]];
    while (stack.length > 0) {
      const [lo, hi] = stack.pop()!;
      if (hi - lo <= 1) continue;
      const ia = indices[lo];
      const ib = indices[hi];
      const a = pts[ia];
      const b = pts[ib];
      const rA = radii[ia];
      const rB = radii[ib];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;

      let maxErr = -1;
      let maxIdx = -1;
      for (let k = lo + 1; k < hi; k++) {
        const idx = indices[k];
        const p = pts[idx];
        const t =
          len2 < 1e-12
            ? 0
            : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
        const posErr = Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
        const radErr = Math.abs(radii[idx] - (rA + (rB - rA) * t));
        const err = Math.max(posErr, radErr);
        if (err > maxErr) {
          maxErr = err;
          maxIdx = k;
        }
      }
      if (maxErr > tol && maxIdx > lo) {
        keep[indices[maxIdx]] = 1;
        stack.push([lo, maxIdx], [maxIdx, hi]);
      }
    }
  };

  const firstHalf: number[] = [];
  for (let i = 0; i <= split; i++) firstHalf.push(i);
  const secondHalf: number[] = [];
  for (let i = split; i < n; i++) secondHalf.push(i);
  secondHalf.push(0);

  rdpSpan(firstHalf);
  rdpSpan(secondHalf);

  const outPts: Px[] = [];
  const outRadii: number[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) {
      outPts.push(pts[i]);
      outRadii.push(radii[i]);
    }
  }
  return outPts.length >= 3 ? { pts: outPts, radii: outRadii } : { pts: [...pts], radii: [...radii] };
}

/**
 * Convert dense polygonalized DCEL offset rings into clean, minimal cubic/line Rings.
 * Existing curved (Q/C) segments from original art are preserved untouched so inner
 * edges never pull away from existing shapes.
 */
function simplifyOffsetRings(rings: readonly Ring[]): Ring[] {
  const out: Ring[] = [];
  for (const ring of rings) {
    out.push(simplifyOffsetRing(ring));
  }
  return out;
}

function simplifyOffsetRing(ring: Ring): Ring {
  const segs = ring.segs;
  if (segs.length < 4) return ring;

  const allLines = segs.every((s) => s.kind === "L");
  if (allLines) {
    const pts: Px[] = [ring.start];
    for (let i = 0; i < segs.length - 1; i++) pts.push(segs[i].to);
    if (pts.length < 4) return ring;
    const cubics = fitCubics(pts, { tolerance: FIT_TOL, closed: true, cornerAngleDeg: 35 });
    if (cubics.length === 0) return ring;
    const fitted = cubics.map(cubicToSeg);
    if (fitted.length >= segs.length) return ring;
    return { start: cubics[0].p0, segs: fitted };
  }

  // Mixed ring: preserve existing Q/C segments verbatim and fit contiguous runs of L segments.
  const newSegs: Seg[] = [];
  let cursor = ring.start;
  let i = 0;
  while (i < segs.length) {
    if (segs[i].kind !== "L") {
      newSegs.push(segs[i]);
      cursor = segs[i].to;
      i++;
      continue;
    }
    const runStart = i;
    const runPts: Px[] = [cursor];
    while (i < segs.length && segs[i].kind === "L") {
      runPts.push(segs[i].to);
      cursor = segs[i].to;
      i++;
    }
    const runLen = i - runStart;
    if (runLen < 3) {
      for (let k = runStart; k < i; k++) newSegs.push(segs[k]);
    } else {
      const cubics = fitCubics(runPts, { tolerance: FIT_TOL, closed: false, cornerAngleDeg: 35 });
      if (cubics.length > 0 && cubics.length < runLen) {
        for (const c of cubics) newSegs.push(cubicToSeg(c));
      } else {
        for (let k = runStart; k < i; k++) newSegs.push(segs[k]);
      }
    }
  }
  return newSegs.length > 0 ? { start: ring.start, segs: newSegs } : ring;
}

function cubicToSeg(span: CubicSpan): Seg {
  const c1 = { x: span.p0.x + span.handleOut.x, y: span.p0.y + span.handleOut.y };
  const c2 = { x: span.p3.x + span.handleIn.x, y: span.p3.y + span.handleIn.y };
  if (
    pointLineDist(c1, span.p0, span.p3) < 0.15 &&
    pointLineDist(c2, span.p0, span.p3) < 0.15
  ) {
    return { kind: "L", to: span.p3 };
  }
  return { kind: "C", c1, c2, to: span.p3 };
}

function ensureCW(poly: Px[]): Px[] {
  return signedArea(poly) < 0 ? [...poly].reverse() : poly;
}

function clampScale(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : fallback;
}

function clamp01(v: number | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;
}

function subdivideContour(pts: readonly Px[], maxSeg: number): Px[] {
  const n = pts.length;
  const out: Px[] = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    out.push(a);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len > maxSeg) {
      const steps = Math.ceil(len / maxSeg);
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
    }
  }
  return out;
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
