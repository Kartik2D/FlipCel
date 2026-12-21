/**
 * Blender-to-FlipCel 2D Vector Projection Importer (.flipcel-proj.json)
 *
 * Converts camera-projected Grease Pencil Line Art polylines + raycasted
 * material fill seeds (in integer Twips) into watertight FlipCel DCEL frames.
 *
 * Pure 4-stage pipeline:
 *   1. parseProjectionFile       — schema validation + integer-Twip coordinate mapping
 *   2. healAndSegmentPolylines   — RDP simplify, segment explosion, snap-clustering, T-junction snapping
 *   3. buildFrameDCEL            — planarize healed segments into a VectorMap DCEL
 *   4. assignFillsFromSeeds      — DCEL point-in-face majority-vote fill assignment
 */
import {
  EMPTY_FILL,
  PaintMode,
  TWIPS_PER_PX,
  VectorLayer,
  VectorMap,
} from "../vector/kernel";
import { encodeLayerContent } from "../vector/content";
import { normalizeHex, type Palette } from "../vector/palette";

// ------------------------------------------------------------
// Schema & Options
// ------------------------------------------------------------

export interface BlenderProjectionPaletteEntry {
  id: number;
  name: string;
  color: string; // "#RRGGBB" sRGB hex
}

export interface BlenderProjectionPolyline {
  points: Array<[number, number]>; // integer Twips [x, y]
  cyclic: boolean;
}

export interface BlenderProjectionFillSeed {
  x: number; // integer Twips
  y: number;
  materialId: number; // maps to palette[id]
  objectId?: number; // stable Blender object id (newer exports only)
  shadow?: boolean; // true when the seed lies on the shadowed side (newer exports)
}

export interface BlenderProjectionObject {
  id: number;
  name: string;
}

export interface BlenderProjectionFrame {
  frame: number;
  polylines: BlenderProjectionPolyline[];
  fillSeeds: BlenderProjectionFillSeed[];
}

export interface BlenderProjectionFile {
  version: 1;
  fps: number;
  canvasTwips: [number, number]; // [width, height] in integer Twips
  palette: BlenderProjectionPaletteEntry[];
  frames: BlenderProjectionFrame[];
}

export interface BlenderProjectionImportOptions {
  snapToleranceTwips: number;
  simplifyToleranceTwips: number;
  matchImportedCanvasSize: boolean;
}

export const DEFAULT_BLENDER_IMPORT_OPTIONS: BlenderProjectionImportOptions = {
  snapToleranceTwips: 15,
  simplifyToleranceTwips: 5,
  matchImportedCanvasSize: false,
};

export interface TwipPoint {
  x: number; // integer Twips
  y: number; // integer Twips
}

export interface TwipSegment {
  a: TwipPoint;
  b: TwipPoint;
}

export interface ParsedProjection {
  version: 1;
  fps: number;
  sourceCanvasTwips: [number, number];
  targetCanvasTwips: [number, number];
  targetStagePx: { width: number; height: number };
  palette: BlenderProjectionPaletteEntry[];
  frames: Array<{
    sourceFrame: number;
    frameIndex: number; // 0-based FlipCel timeline frame
    polylines: Array<{ points: TwipPoint[]; cyclic: boolean }>;
    fillSeeds: BlenderProjectionFillSeed[];
  }>;
}

export interface FrameImportResult {
  sourceFrame: number;
  frameIndex: number;
  isEmpty: boolean;
  layer: VectorLayer | null;
  encodedJson: string | null;
  segmentCount: number;
  filledFaceCount: number;
}

// ------------------------------------------------------------
// Stage 1: Parser & Coordinate Mapper
// ------------------------------------------------------------

export function parseProjectionFile(
  raw: string | unknown,
  stagePx: { width: number; height: number },
  options: Pick<BlenderProjectionImportOptions, "matchImportedCanvasSize"> = {
    matchImportedCanvasSize: false,
  },
): ParsedProjection {
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!data || typeof data !== "object") {
    throw new Error("Invalid Blender projection file: expected a JSON object.");
  }
  const obj = data as Partial<BlenderProjectionFile>;
  if (obj.version !== 1) {
    throw new Error(
      `Unsupported Blender projection version: ${String(obj.version)} (expected 1).`,
    );
  }
  if (
    !Array.isArray(obj.canvasTwips) ||
    obj.canvasTwips.length !== 2 ||
    !(obj.canvasTwips[0] > 0) ||
    !(obj.canvasTwips[1] > 0)
  ) {
    throw new Error("Invalid Blender projection file: invalid canvasTwips.");
  }
  if (!Array.isArray(obj.frames)) {
    throw new Error("Invalid Blender projection file: frames must be an array.");
  }

  const srcW = Math.round(obj.canvasTwips[0]);
  const srcH = Math.round(obj.canvasTwips[1]);
  const fps =
    typeof obj.fps === "number" && Number.isFinite(obj.fps) && obj.fps > 0
      ? Math.round(obj.fps)
      : 24;

  let targetW: number;
  let targetH: number;
  let scale: number;
  let offsetX: number;
  let offsetY: number;

  if (options.matchImportedCanvasSize) {
    targetW = srcW;
    targetH = srcH;
    scale = 1;
    offsetX = 0;
    offsetY = 0;
  } else {
    targetW = Math.max(TWIPS_PER_PX, Math.round(stagePx.width * TWIPS_PER_PX));
    targetH = Math.max(TWIPS_PER_PX, Math.round(stagePx.height * TWIPS_PER_PX));
    scale = Math.min(targetW / srcW, targetH / srcH);
    offsetX = (targetW - srcW * scale) / 2;
    offsetY = (targetH - srcH * scale) / 2;
  }

  const mapX = (x: number): number => Math.round(x * scale + offsetX);
  const mapY = (y: number): number => Math.round(y * scale + offsetY);

  const palette: BlenderProjectionPaletteEntry[] = Array.isArray(obj.palette)
    ? obj.palette.map((entry) => ({
        id: Math.round(Number(entry.id)),
        name: String(entry.name ?? ""),
        color: normalizeHex(String(entry.color ?? "#cccccc")),
      }))
    : [];

  // Blender timelines are typically 1-based; FlipCel is 0-based.
  let minFrame = Infinity;
  for (const fr of obj.frames) {
    const f = Math.round(Number(fr.frame));
    if (Number.isFinite(f) && f < minFrame) minFrame = f;
  }
  const frameOffset = minFrame >= 1 && Number.isFinite(minFrame) ? 1 : 0;

  const frames = obj.frames.map((fr, idx) => {
    const sourceFrame = Number.isFinite(Number(fr.frame))
      ? Math.round(Number(fr.frame))
      : idx + 1;
    const frameIndex = Math.max(0, sourceFrame - frameOffset);

    const polylines = Array.isArray(fr.polylines)
      ? fr.polylines
          .map((pl) => {
            const pts: TwipPoint[] = [];
            if (Array.isArray(pl.points)) {
              for (const p of pl.points) {
                if (!Array.isArray(p) || p.length < 2) continue;
                const x = mapX(Number(p[0]));
                const y = mapY(Number(p[1]));
                if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
                const prev = pts[pts.length - 1];
                if (!prev || prev.x !== x || prev.y !== y) {
                  pts.push({ x, y });
                }
              }
            }
            return { points: pts, cyclic: Boolean(pl.cyclic) };
          })
          .filter((pl) => pl.points.length >= 2)
      : [];

    const fillSeeds: BlenderProjectionFillSeed[] = Array.isArray(fr.fillSeeds)
      ? fr.fillSeeds
          .map((s) => {
            const seed: BlenderProjectionFillSeed = {
              x: mapX(Number(s.x)),
              y: mapY(Number(s.y)),
              materialId: Math.round(Number(s.materialId)),
            };
            if (s.objectId !== undefined && s.objectId !== null && Number.isFinite(Number(s.objectId))) {
              seed.objectId = Math.round(Number(s.objectId));
            }
            if (s.shadow !== undefined && s.shadow !== null) {
              seed.shadow = Boolean(s.shadow);
            }
            return seed;
          })
          .filter(
            (s) =>
              Number.isFinite(s.x) &&
              Number.isFinite(s.y) &&
              Number.isFinite(s.materialId),
          )
      : [];

    return { sourceFrame, frameIndex, polylines, fillSeeds };
  });

  frames.sort((a, b) => a.frameIndex - b.frameIndex);

  return {
    version: 1,
    fps,
    sourceCanvasTwips: [srcW, srcH],
    targetCanvasTwips: [targetW, targetH],
    targetStagePx: {
      width: Math.max(1, Math.round(targetW / TWIPS_PER_PX)),
      height: Math.max(1, Math.round(targetH / TWIPS_PER_PX)),
    },
    palette,
    frames,
  };
}

// ------------------------------------------------------------
// Stage 2: Segment Extraction & T-Junction Healing
// ------------------------------------------------------------

function ptKey(x: number, y: number): string {
  return `${x},${y}`;
}

function segKey(a: TwipPoint, b: TwipPoint): string {
  if (a.x < b.x || (a.x === b.x && a.y < b.y)) {
    return `${a.x},${a.y}|${b.x},${b.y}`;
  }
  return `${b.x},${b.y}|${a.x},${a.y}`;
}

function perpDistSq(p: TwipPoint, a: TwipPoint, b: TwipPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ex = p.x - a.x;
    const ey = p.y - a.y;
    return ex * ex + ey * ey;
  }
  const cross = (p.x - a.x) * dy - (p.y - a.y) * dx;
  return (cross * cross) / lenSq;
}

/** Ramer-Douglas-Peucker simplification in integer Twips. */
export function simplifyPolylineRDP(
  points: readonly TwipPoint[],
  epsilonTwips: number,
): TwipPoint[] {
  if (points.length <= 2 || epsilonTwips <= 0) return points.slice();
  const epsSq = epsilonTwips * epsilonTwips;
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    if (end - start <= 1) continue;
    let maxDistSq = -1;
    let maxIdx = -1;
    const a = points[start];
    const b = points[end];
    for (let i = start + 1; i < end; i++) {
      const dSq = perpDistSq(points[i], a, b);
      if (dSq > maxDistSq) {
        maxDistSq = dSq;
        maxIdx = i;
      }
    }
    if (maxIdx !== -1 && maxDistSq > epsSq) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out: TwipPoint[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) out.push(points[i]);
  }
  return out;
}

function deduplicateSegments(segments: readonly TwipSegment[]): TwipSegment[] {
  const seen = new Set<string>();
  const out: TwipSegment[] = [];
  for (const s of segments) {
    if (s.a.x === s.b.x && s.a.y === s.b.y) continue;
    const k = segKey(s.a, s.b);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

export function healAndSegmentPolylines(
  polylines: ReadonlyArray<{ points: readonly TwipPoint[]; cyclic: boolean }>,
  options: Pick<
    BlenderProjectionImportOptions,
    "snapToleranceTwips" | "simplifyToleranceTwips"
  > = {
    snapToleranceTwips: 15,
    simplifyToleranceTwips: 5,
  },
): TwipSegment[] {
  const snapTol = Math.max(0, Math.round(options.snapToleranceTwips));
  const simplifyTol = Math.max(0, options.simplifyToleranceTwips);

  // Step 2d (pre-segmentation) & Step 2a: RDP simplify + explode into [p0, p1] segments
  let segments: TwipSegment[] = [];
  for (const pl of polylines) {
    if (pl.points.length < 2) continue;
    const isImplicitlyClosed =
      pl.points.length >= 3 &&
      pl.points[0].x === pl.points[pl.points.length - 1].x &&
      pl.points[0].y === pl.points[pl.points.length - 1].y;
    const isClosed = pl.cyclic || isImplicitlyClosed;

    let pts: TwipPoint[];
    if (simplifyTol > 0 && pl.points.length > 2) {
      if (isImplicitlyClosed) {
        // Simplify closed loop by splitting at the farthest vertex from points[0]
        // so RDP doesn't collapse a closed loop to 2 points.
        let farIdx = 1;
        let farDistSq = -1;
        const p0 = pl.points[0];
        for (let i = 1; i < pl.points.length - 1; i++) {
          const dx = pl.points[i].x - p0.x;
          const dy = pl.points[i].y - p0.y;
          const d2 = dx * dx + dy * dy;
          if (d2 > farDistSq) {
            farDistSq = d2;
            farIdx = i;
          }
        }
        const halfA = simplifyPolylineRDP(
          pl.points.slice(0, farIdx + 1),
          simplifyTol,
        );
        const halfB = simplifyPolylineRDP(
          pl.points.slice(farIdx),
          simplifyTol,
        );
        pts = [...halfA, ...halfB.slice(1)];
      } else {
        pts = simplifyPolylineRDP(pl.points, simplifyTol);
      }
    } else {
      pts = pl.points.slice();
    }

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (a.x !== b.x || a.y !== b.y) {
        segments.push({ a, b });
      }
    }
    if (isClosed && !isImplicitlyClosed && pts.length >= 2) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      if (first.x !== last.x || first.y !== last.y) {
        segments.push({ a: last, b: first });
      }
    }
  }

  segments = deduplicateSegments(segments);
  if (segments.length === 0) return [];

  // Step 2b: Vertex Snap-Clustering via Spatial Hash Grid + Union-Find
  if (snapTol > 0) {
    const uniqueVerts: TwipPoint[] = [];
    const vertIndex = new Map<string, number>();
    const addVert = (p: TwipPoint): number => {
      const k = ptKey(p.x, p.y);
      let idx = vertIndex.get(k);
      if (idx === undefined) {
        idx = uniqueVerts.length;
        uniqueVerts.push(p);
        vertIndex.set(k, idx);
      }
      return idx;
    };

    const segIndices: Array<[number, number]> = segments.map((s) => [
      addVert(s.a),
      addVert(s.b),
    ]);

    const n = uniqueVerts.length;
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const unite = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const cellSize = Math.max(1, snapTol);
    const tolSq = snapTol * snapTol;
    const grid = new Map<string, number[]>();

    for (let i = 0; i < n; i++) {
      const p = uniqueVerts[i];
      const cx = Math.floor(p.x / cellSize);
      const cy = Math.floor(p.y / cellSize);
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          const bucket = grid.get(`${cx + ox},${cy + oy}`);
          if (!bucket) continue;
          for (const j of bucket) {
            const q = uniqueVerts[j];
            const dx = p.x - q.x;
            const dy = p.y - q.y;
            if (dx * dx + dy * dy <= tolSq) {
              unite(i, j);
            }
          }
        }
      }
      const key = `${cx},${cy}`;
      let cell = grid.get(key);
      if (!cell) {
        cell = [];
        grid.set(key, cell);
      }
      cell.push(i);
    }

    // Compute rounded integer centroid for each cluster
    const sumX = new Float64Array(n);
    const sumY = new Float64Array(n);
    const count = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const r = find(i);
      sumX[r] += uniqueVerts[i].x;
      sumY[r] += uniqueVerts[i].y;
      count[r] += 1;
    }

    const snappedVerts: TwipPoint[] = new Array(n);
    for (let i = 0; i < n; i++) {
      const r = find(i);
      snappedVerts[i] = {
        x: Math.round(sumX[r] / count[r]),
        y: Math.round(sumY[r] / count[r]),
      };
    }

    segments = deduplicateSegments(
      segIndices.map(([ia, ib]) => ({
        a: snappedVerts[ia],
        b: snappedVerts[ib],
      })),
    );
  }

  // Step 2c: Endpoint-to-Segment Snapping (T-Junctions)
  if (snapTol > 0 && segments.length > 1) {
    const degree = new Map<string, number>();
    for (const s of segments) {
      const ka = ptKey(s.a.x, s.a.y);
      const kb = ptKey(s.b.x, s.b.y);
      degree.set(ka, (degree.get(ka) ?? 0) + 1);
      degree.set(kb, (degree.get(kb) ?? 0) + 1);
    }

    // Index segment bounding boxes into spatial grid for fast T-junction lookup
    const cellSize = Math.max(snapTol * 4, 64);
    const segGrid = new Map<string, number[]>();
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      const minX = Math.floor((Math.min(s.a.x, s.b.x) - snapTol) / cellSize);
      const maxX = Math.floor((Math.max(s.a.x, s.b.x) + snapTol) / cellSize);
      const minY = Math.floor((Math.min(s.a.y, s.b.y) - snapTol) / cellSize);
      const maxY = Math.floor((Math.max(s.a.y, s.b.y) + snapTol) / cellSize);
      for (let cx = minX; cx <= maxX; cx++) {
        for (let cy = minY; cy <= maxY; cy++) {
          const k = `${cx},${cy}`;
          let list = segGrid.get(k);
          if (!list) {
            list = [];
            segGrid.set(k, list);
          }
          list.push(i);
        }
      }
    }

    const tolSq = snapTol * snapTol;
    const splits = new Map<number, Array<{ t: number; pt: TwipPoint }>>();
    const updatedSegments = segments.map((s) => ({ a: s.a, b: s.b }));

    const snapEndpoint = (segIdx: number, end: "a" | "b") => {
      const p = updatedSegments[segIdx][end];
      if ((degree.get(ptKey(p.x, p.y)) ?? 0) !== 1) return;

      const cx = Math.floor(p.x / cellSize);
      const cy = Math.floor(p.y / cellSize);
      const candidates = segGrid.get(`${cx},${cy}`);
      if (!candidates) return;

      let bestDistSq = tolSq + 1;
      let bestTarget = -1;
      let bestT = 0;
      let bestProj: TwipPoint | null = null;

      for (const targetIdx of candidates) {
        if (targetIdx === segIdx) continue;
        const tSeg = segments[targetIdx];
        if (
          (tSeg.a.x === p.x && tSeg.a.y === p.y) ||
          (tSeg.b.x === p.x && tSeg.b.y === p.y)
        ) {
          continue;
        }
        const dx = tSeg.b.x - tSeg.a.x;
        const dy = tSeg.b.y - tSeg.a.y;
        const lenSq = dx * dx + dy * dy;
        if (lenSq === 0) continue;

        const t = ((p.x - tSeg.a.x) * dx + (p.y - tSeg.a.y) * dy) / lenSq;
        if (t <= 0 || t >= 1) continue;

        const projX = tSeg.a.x + t * dx;
        const projY = tSeg.a.y + t * dy;
        const ex = p.x - projX;
        const ey = p.y - projY;
        const dSq = ex * ex + ey * ey;

        if (dSq <= tolSq && dSq < bestDistSq) {
          bestDistSq = dSq;
          bestTarget = targetIdx;
          bestT = t;
          bestProj = { x: Math.round(projX), y: Math.round(projY) };
        }
      }

      if (bestTarget !== -1 && bestProj) {
        updatedSegments[segIdx][end] = bestProj;
        const tSeg = segments[bestTarget];
        if (
          (bestProj.x !== tSeg.a.x || bestProj.y !== tSeg.a.y) &&
          (bestProj.x !== tSeg.b.x || bestProj.y !== tSeg.b.y)
        ) {
          let list = splits.get(bestTarget);
          if (!list) {
            list = [];
            splits.set(bestTarget, list);
          }
          list.push({ t: bestT, pt: bestProj });
        }
      }
    };

    for (let i = 0; i < segments.length; i++) {
      snapEndpoint(i, "a");
      snapEndpoint(i, "b");
    }

    // Apply splits on target segments
    const finalSegs: TwipSegment[] = [];
    for (let i = 0; i < updatedSegments.length; i++) {
      const s = updatedSegments[i];
      const splitList = splits.get(i);
      if (!splitList || splitList.length === 0) {
        finalSegs.push(s);
      } else {
        splitList.sort((u, v) => u.t - v.t);
        let cur = s.a;
        for (const sp of splitList) {
          if (cur.x !== sp.pt.x || cur.y !== sp.pt.y) {
            finalSegs.push({ a: cur, b: sp.pt });
            cur = sp.pt;
          }
        }
        if (cur.x !== s.b.x || cur.y !== s.b.y) {
          finalSegs.push({ a: cur, b: s.b });
        }
      }
    }

    segments = deduplicateSegments(finalSegs);
  }

  return segments;
}


// ------------------------------------------------------------
// Stage 3: Planarization into bounded faces (fills only)
// ------------------------------------------------------------

export interface PlanarFace {
  polygon: TwipPoint[];
  area: number;
  sample: { x: number; y: number };
  depth: number;
}

interface HalfEdge {
  from: number;
  to: number;
  twin: number;
  angle: number;
  used: boolean;
}

const GEO_EPS = 1e-9;

function crossZ(ax: number, ay: number, bx: number, by: number): number {
  return ax * by - ay * bx;
}

/** Split all segment pairs at intersection / overlap points. */
export function splitSegmentIntersections(
  segments: readonly TwipSegment[],
): TwipSegment[] {
  const n = segments.length;
  if (n === 0) return [];
  const splits: number[][] = Array.from({ length: n }, () => []);

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of segments) {
    minX = Math.min(minX, s.a.x, s.b.x);
    minY = Math.min(minY, s.a.y, s.b.y);
    maxX = Math.max(maxX, s.a.x, s.b.x);
    maxY = Math.max(maxY, s.a.y, s.b.y);
  }
  const cell = Math.max(64, Math.ceil(Math.max(maxX - minX, maxY - minY) / 64));
  const grid = new Map<string, number[]>();
  for (let i = 0; i < n; i++) {
    const s = segments[i];
    const x0 = Math.floor(Math.min(s.a.x, s.b.x) / cell);
    const x1 = Math.floor(Math.max(s.a.x, s.b.x) / cell);
    const y0 = Math.floor(Math.min(s.a.y, s.b.y) / cell);
    const y1 = Math.floor(Math.max(s.a.y, s.b.y) / cell);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        const k = cx + "," + cy;
        let list = grid.get(k);
        if (!list) grid.set(k, (list = []));
        list.push(i);
      }
    }
  }

  const addSplit = (i: number, t: number) => {
    if (t > 1e-9 && t < 1 - 1e-9) splits[i].push(t);
  };

  const tested = new Set<number>();
  for (const list of grid.values()) {
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        const i = Math.min(list[a], list[b]);
        const j = Math.max(list[a], list[b]);
        const key = i * n + j;
        if (tested.has(key)) continue;
        tested.add(key);
        const s = segments[i];
        const t = segments[j];
        const rx = s.b.x - s.a.x, ry = s.b.y - s.a.y;
        const sx = t.b.x - t.a.x, sy = t.b.y - t.a.y;
        const qpx = t.a.x - s.a.x, qpy = t.a.y - s.a.y;
        const rxs = crossZ(rx, ry, sx, sy);
        const qpxr = crossZ(qpx, qpy, rx, ry);
        if (Math.abs(rxs) > GEO_EPS) {
          const u = crossZ(qpx, qpy, rx, ry) / rxs;
          const v = crossZ(qpx, qpy, sx, sy) / rxs;
          if (u >= -1e-9 && u <= 1 + 1e-9 && v >= -1e-9 && v <= 1 + 1e-9) {
            addSplit(i, v);
            addSplit(j, u);
          }
        } else if (Math.abs(qpxr) <= GEO_EPS) {
          const rr = rx * rx + ry * ry;
          const ss = sx * sx + sy * sy;
          if (rr > 0) {
            addSplit(i, ((t.a.x - s.a.x) * rx + (t.a.y - s.a.y) * ry) / rr);
            addSplit(i, ((t.b.x - s.a.x) * rx + (t.b.y - s.a.y) * ry) / rr);
          }
          if (ss > 0) {
            addSplit(j, ((s.a.x - t.a.x) * sx + (s.a.y - t.a.y) * sy) / ss);
            addSplit(j, ((s.b.x - t.a.x) * sx + (s.b.y - t.a.y) * sy) / ss);
          }
        }
      }
    }
  }

  const out: TwipSegment[] = [];
  for (let i = 0; i < n; i++) {
    const s = segments[i];
    const ts = splits[i].sort((a, b) => a - b);
    let cur = s.a;
    const push = (p: TwipPoint) => {
      if (p.x !== cur.x || p.y !== cur.y) out.push({ a: cur, b: p });
      cur = p;
    };
    for (const t of ts) {
      push({
        x: Math.round(s.a.x + (s.b.x - s.a.x) * t),
        y: Math.round(s.a.y + (s.b.y - s.a.y) * t),
      });
    }
    push(s.b);
  }
  return deduplicateSegments(out);
}

/** Remove dangling chains (edges with a degree-1 endpoint), repeatedly. */
export function pruneDanglingSegments(
  segments: readonly TwipSegment[],
): TwipSegment[] {
  let segs = segments.slice();
  for (;;) {
    const degree = new Map<string, number>();
    for (const s of segs) {
      const ka = ptKey(s.a.x, s.a.y);
      const kb = ptKey(s.b.x, s.b.y);
      degree.set(ka, (degree.get(ka) ?? 0) + 1);
      degree.set(kb, (degree.get(kb) ?? 0) + 1);
    }
    const next = segs.filter(
      (s) =>
        (degree.get(ptKey(s.a.x, s.a.y)) ?? 0) > 1 &&
        (degree.get(ptKey(s.b.x, s.b.y)) ?? 0) > 1,
    );
    if (next.length === segs.length) return segs;
    segs = next;
  }
}

function polygonArea(poly: readonly TwipPoint[]): number {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    a += poly[j].x * poly[i].y - poly[i].x * poly[j].y;
  }
  return a / 2;
}

export function pointInPolygon(
  x: number,
  y: number,
  poly: readonly TwipPoint[],
): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function interiorPoint(poly: readonly TwipPoint[]): { x: number; y: number } {
  let cx = 0, cy = 0;
  for (const p of poly) {
    cx += p.x;
    cy += p.y;
  }
  cx /= poly.length;
  cy /= poly.length;
  if (pointInPolygon(cx, cy, poly)) return { x: cx, y: cy };
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const c = poly[(i + 2) % poly.length];
    const mx = (a.x + b.x + c.x) / 3;
    const my = (a.y + b.y + c.y) / 3;
    if (pointInPolygon(mx, my, poly)) return { x: mx, y: my };
  }
  let minY = Infinity, maxY = -Infinity;
  for (const p of poly) {
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  for (const frac of [0.5, 0.37, 0.63, 0.21, 0.79]) {
    const y = minY + (maxY - minY) * frac + 0.013;
    const xs: number[] = [];
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const yi = poly[i].y, yj = poly[j].y;
      if (yi > y !== yj > y) {
        xs.push(((poly[j].x - poly[i].x) * (y - yi)) / (yj - yi) + poly[i].x);
      }
    }
    xs.sort((p, q) => p - q);
    let best: { x: number; y: number } | null = null;
    let bestW = 0;
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const w = xs[k + 1] - xs[k];
      if (w > bestW) {
        bestW = w;
        best = { x: (xs[k] + xs[k + 1]) / 2, y };
      }
    }
    if (best && pointInPolygon(best.x, best.y, poly)) return best;
  }
  return { x: cx, y: cy };
}

/**
 * Planarize healed segments and extract bounded faces. Dangling (degree-1)
 * edges are discarded since the import is fills only.
 */
export function buildPlanarFaces(segments: readonly TwipSegment[]): PlanarFace[] {
  const planar = pruneDanglingSegments(splitSegmentIntersections(segments));
  if (planar.length === 0) return [];

  const verts: TwipPoint[] = [];
  const vertIndex = new Map<string, number>();
  const vid = (p: TwipPoint): number => {
    const k = ptKey(p.x, p.y);
    let i = vertIndex.get(k);
    if (i === undefined) {
      i = verts.length;
      verts.push(p);
      vertIndex.set(k, i);
    }
    return i;
  };

  const half: HalfEdge[] = [];
  for (const s of planar) {
    const a = vid(s.a);
    const b = vid(s.b);
    if (a === b) continue;
    const h1 = half.length;
    half.push({ from: a, to: b, twin: h1 + 1, angle: 0, used: false });
    half.push({ from: b, to: a, twin: h1, angle: 0, used: false });
  }
  const outgoing: number[][] = verts.map(() => []);
  half.forEach((h, i) => {
    h.angle = Math.atan2(verts[h.to].y - verts[h.from].y, verts[h.to].x - verts[h.from].x);
    outgoing[h.from].push(i);
  });
  for (const list of outgoing) list.sort((p, q) => half[p].angle - half[q].angle);
  const posInVertex = new Map<number, number>();
  for (const list of outgoing) list.forEach((h, i) => posInVertex.set(h, i));

  interface Cycle {
    polygon: TwipPoint[];
    halfEdges: number[];
    area: number;
  }
  const cycles: Cycle[] = [];
  for (let start = 0; start < half.length; start++) {
    if (half[start].used) continue;
    const poly: TwipPoint[] = [];
    const hs: number[] = [];
    let h = start;
    let guard = 0;
    while (!half[h].used && guard++ <= half.length + 1) {
      half[h].used = true;
      poly.push(verts[half[h].from]);
      hs.push(h);
      const twin = half[h].twin;
      const list = outgoing[half[h].to];
      const idx = posInVertex.get(twin)!;
      h = list[(idx - 1 + list.length) % list.length];
    }
    if (poly.length < 3) continue;
    const area = polygonArea(poly);
    if (Math.abs(area) < GEO_EPS) continue;
    cycles.push({ polygon: poly, halfEdges: hs, area });
  }
  if (cycles.length === 0) return [];

  // Component of each undirected edge (vertex connectivity).
  const parent = verts.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  for (const h of half) parent[find(h.from)] = find(h.to);
  const cycleComp = cycles.map((c) => find(half[c.halfEdges[0]].from));

  // The unbounded face of each component is its cycle with the largest
  // absolute area: it traces the component's outer boundary (interior on the
  // outside). Every bounded face cycle has strictly smaller area.
  const outerOfComp = new Map<number, number>();
  cycles.forEach((c, i) => {
    const comp = cycleComp[i];
    const cur = outerOfComp.get(comp);
    if (cur === undefined || Math.abs(c.area) > Math.abs(cycles[cur].area)) {
      outerOfComp.set(comp, i);
    }
  });
  const outerSet = new Set(outerOfComp.values());

  const faces: PlanarFace[] = [];
  cycles.forEach((c, i) => {
    if (outerSet.has(i)) return;
    faces.push({
      polygon: c.polygon,
      area: Math.abs(c.area),
      sample: interiorPoint(c.polygon),
      depth: 0,
    });
  });

  for (const f of faces) {
    let d = 0;
    for (const o of faces) {
      if (o !== f && o.area > f.area && pointInPolygon(f.sample.x, f.sample.y, o.polygon)) d++;
    }
    f.depth = d;
  }
  return faces;
}

/**
 * Close open silhouette chains.
 *
 * Blender Line Art often emits an object's outer contour as an OPEN stroke
 * (cyclic = false, first point != last point), e.g. when the top of the mesh
 * lies outside the camera frame. With strokes, that outline was still drawn;
 * fills-only would prune it as dangling and produce an empty frame.
 *
 * For every chain that runs from one degree-1 vertex to another degree-1
 * vertex through degree-2 vertices, add the closing chord between its two
 * endpoints when the chord does not cross existing line work AND the polygon
 * formed by the chain plus the chord encloses at least one fill seed (so
 * dangling interior creases, which enclose nothing, are still discarded).
 * If the frame has no seeds at all, chains are closed when they enclose area.
 */
export function closeOpenSilhouetteChains(
  segments: readonly TwipSegment[],
  fillSeeds: readonly BlenderProjectionFillSeed[],
): TwipSegment[] {
  if (segments.length === 0) return [];
  const planar = splitSegmentIntersections(segments);
  const pts = new Map<string, TwipPoint>();
  const adj = new Map<string, Array<{ key: string; seg: number }>>();
  const link = (a: string, b: string, seg: number) => {
    let l = adj.get(a);
    if (!l) adj.set(a, (l = []));
    l.push({ key: b, seg });
  };
  planar.forEach((s, i) => {
    const ka = ptKey(s.a.x, s.a.y);
    const kb = ptKey(s.b.x, s.b.y);
    if (ka === kb) return;
    pts.set(ka, s.a);
    pts.set(kb, s.b);
    link(ka, kb, i);
    link(kb, ka, i);
  });
  const deg = (k: string) => adj.get(k)?.length ?? 0;

  const chords: TwipSegment[] = [];
  const visitedEnds = new Set<string>();
  for (const [start] of adj) {
    if (deg(start) !== 1 || visitedEnds.has(start)) continue;
    // Walk the chain.
    const chain: string[] = [start];
    let prevSeg = -1;
    let cur = start;
    let end: string | null = null;
    for (let guard = 0; guard <= planar.length + 1; guard++) {
      const nexts = (adj.get(cur) ?? []).filter((e) => e.seg !== prevSeg);
      if (nexts.length !== 1) break;
      const nx = nexts[0];
      prevSeg = nx.seg;
      if (nx.key === start) break; // loop
      chain.push(nx.key);
      cur = nx.key;
      if (deg(cur) === 1) {
        end = cur;
        break;
      }
      if (deg(cur) !== 2) break; // reached a junction: dangling branch
    }
    visitedEnds.add(start);
    if (end === null || chain.length < 3) continue;
    visitedEnds.add(end);

    const a = pts.get(start)!;
    const b = pts.get(end)!;
    const poly = chain.map((k) => pts.get(k)!);
    if (Math.abs(polygonArea(poly)) < 1) continue;

    // The chord must not cross or touch existing line work (except at its ends).
    let blocked = false;
    for (const s of planar) {
      for (const q of [s.a, s.b]) {
        if ((q.x === a.x && q.y === a.y) || (q.x === b.x && q.y === b.y)) continue;
        if (pointOnSegment(q, a, b)) { blocked = true; break; }
      }
      if (blocked) break;
      if (segmentsProperlyOrTouchIntersect(a, b, s.a, s.b)) { blocked = true; break; }
    }
    if (blocked) continue;

    if (fillSeeds.length > 0) {
      const hasSeed = fillSeeds.some((sd) => pointInPolygon(sd.x, sd.y, poly));
      if (!hasSeed) continue;
    }
    chords.push({ a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y } });
  }
  if (chords.length === 0) return segments.slice();
  return deduplicateSegments([...segments, ...chords]);
}

function pointOnSegment(p: TwipPoint, a: TwipPoint, b: TwipPoint): boolean {
  const cr = crossZ(b.x - a.x, b.y - a.y, p.x - a.x, p.y - a.y);
  if (Math.abs(cr) > 1e-6) return false;
  const dot = (p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y);
  const len = (b.x - a.x) ** 2 + (b.y - a.y) ** 2;
  return dot >= -1e-6 && dot <= len + 1e-6;
}

function segmentsProperlyOrTouchIntersect(
  a: TwipPoint, b: TwipPoint, c: TwipPoint, d: TwipPoint,
): boolean {
  const o = (p: TwipPoint, q: TwipPoint, r: TwipPoint) =>
    Math.sign(crossZ(q.x - p.x, q.y - p.y, r.x - p.x, r.y - p.y));
  const shares = (p: TwipPoint, q: TwipPoint) => p.x === q.x && p.y === q.y;
  // Ignore segments incident to the chord endpoints.
  if (shares(c, a) || shares(c, b) || shares(d, a) || shares(d, b)) return false;
  const o1 = o(a, b, c), o2 = o(a, b, d), o3 = o(c, d, a), o4 = o(c, d, b);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && pointOnSegment(c, a, b)) return true;
  if (o2 === 0 && pointOnSegment(d, a, b)) return true;
  if (o3 === 0 && pointOnSegment(a, c, d)) return true;
  if (o4 === 0 && pointOnSegment(b, c, d)) return true;
  return false;
}

/**
 * Close regions that run off the canvas.
 *
 * When a mesh extends past the camera frame, Line Art's contour leaves the
 * frame and the exported outline ends outside the canvas, so the visible
 * region is open toward the canvas edge and never becomes a bounded face.
 * With several objects this typically removes the front object entirely.
 *
 * Fix: add the canvas rectangle as boundary edges, split intersections, drop
 * line work lying outside the canvas, and prune dangling ends. Faces are
 * then bounded by the canvas edge where the artwork leaves the frame.
 * Returns the segments unchanged when nothing lies outside the canvas.
 */
export function closeAgainstCanvasBounds(
  segments: readonly TwipSegment[],
  canvas: readonly [number, number] | undefined,
): { segments: TwipSegment[]; bounded: boolean } {
  if (!canvas || segments.length === 0) return { segments: segments.slice(), bounded: false };
  const W = canvas[0], H = canvas[1];
  const outside = (p: TwipPoint) => p.x < 0 || p.y < 0 || p.x > W || p.y > H;
  if (!segments.some((s) => outside(s.a) || outside(s.b))) {
    return { segments: segments.slice(), bounded: false };
  }
  const c0 = { x: 0, y: 0 }, c1 = { x: W, y: 0 }, c2 = { x: W, y: H }, c3 = { x: 0, y: H };
  const border: TwipSegment[] = [
    { a: c0, b: c1 }, { a: c1, b: c2 }, { a: c2, b: c3 }, { a: c3, b: c0 },
  ];
  const planar = splitSegmentIntersections([...segments, ...border]);
  const eps = 0.5;
  const inside = (p: { x: number; y: number }) =>
    p.x >= -eps && p.y >= -eps && p.x <= W + eps && p.y <= H + eps;
  const kept = planar.filter((s) =>
    inside({ x: (s.a.x + s.b.x) / 2, y: (s.a.y + s.b.y) / 2 }),
  );
  return { segments: kept, bounded: true };
}

/** Distance from point to a polygon's boundary. */
function distToPolygonBoundary(x: number, y: number, poly: readonly TwipPoint[]): number {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const ax = poly[j].x, ay = poly[j].y;
    const bx = poly[i].x, by = poly[i].y;
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
    if (d < best) best = d;
  }
  return best;
}

/**
 * Face for a fill seed. Seeds are projected face centers, which for faces
 * seen almost edge-on land on (or a fraction of a twip outside) the outline.
 * If the seed lies within SEED_BOUNDARY_TOL of a smaller face's boundary,
 * prefer that smaller face over the large surrounding face.
 */
const SEED_BOUNDARY_TOL = 3;
export function faceIndexForSeed(
  faces: readonly PlanarFace[],
  x: number,
  y: number,
  isBackground: (faceIndex: number) => boolean = () => true,
): number {
  const inside = faceIndexAtPoint(faces, x, y);
  // Only rescue seeds that fell outside every face or into the background.
  if (inside >= 0 && !isBackground(inside)) return inside;
  let best = inside;
  let bestArea = inside >= 0 ? faces[inside].area : Infinity;
  for (let i = 0; i < faces.length; i++) {
    if (faces[i].area < bestArea && distToPolygonBoundary(x, y, faces[i].polygon) <= SEED_BOUNDARY_TOL) {
      bestArea = faces[i].area;
      best = i;
    }
  }
  return best;
}

function polygonToRingTwips(poly: readonly TwipPoint[]): Int32Array {
  const out = new Int32Array(1 + 3 + poly.length * 7);
  let k = 0;
  out[k++] = 1;
  out[k++] = poly.length;
  out[k++] = poly[0].x;
  out[k++] = poly[0].y;
  for (let i = 1; i <= poly.length; i++) {
    const p = poly[i % poly.length];
    out[k++] = 0; out[k++] = 0; out[k++] = 0; out[k++] = 0; out[k++] = 0;
    out[k++] = p.x;
    out[k++] = p.y;
  }
  return out;
}

/** Smallest-area face containing the point, or -1. */
export function faceIndexAtPoint(
  faces: readonly PlanarFace[],
  x: number,
  y: number,
): number {
  let best = -1;
  let bestArea = Infinity;
  for (let i = 0; i < faces.length; i++) {
    if (faces[i].area < bestArea && pointInPolygon(x, y, faces[i].polygon)) {
      bestArea = faces[i].area;
      best = i;
    }
  }
  return best;
}

/**
 * Build a fills-only VectorMap: every visible bounded face is painted as a
 * pure colored area. No stroke ribbons are created.
 *
 * Visibility: faces containing fillSeeds are visible (mesh regions); a face
 * with no seeds stays empty (enclosed negative space). If the frame has no
 * seeds at all, every bounded face is filled.
 */
export function buildFillsOnlyFrame(
  segments: readonly TwipSegment[],
  fillSeeds: readonly BlenderProjectionFillSeed[],
  colorFor: (faceOrdinal: number) => number,
  canvasTwips?: readonly [number, number],
  assignColors?: (regions: VisibleRegion[]) => number[],
): { map: VectorMap; filledFaceCount: number; faceCount: number } {
  const map = new VectorMap();
  const closed = closeAgainstCanvasBounds(
    closeOpenSilhouetteChains(segments, fillSeeds),
    canvasTwips,
  );
  const faces = buildPlanarFaces(closed.segments);
  if (faces.length === 0) return { map, filledFaceCount: 0, faceCount: 0 };

  // With the canvas rectangle added, faces touching the rectangle that hold
  // no seed are background (or empty space open to the frame edge).
  // Without seeds, background is the canvas-bounded face(s) that contain a
  // canvas corner (objects covering a corner are the exception).
  const containsCanvasCorner = (f: PlanarFace): boolean => {
    if (!closed.bounded || !canvasTwips) return false;
    const W = canvasTwips[0], H = canvasTwips[1];
    return f.polygon.some(
      (p) =>
        (Math.abs(p.x) <= 1 || Math.abs(p.x - W) <= 1) &&
        (Math.abs(p.y) <= 1 || Math.abs(p.y - H) <= 1),
    );
  };
  const isBackgroundFace = (i: number): boolean =>
    closed.bounded && containsCanvasCorner(faces[i]);
  const visible = faces.map((f) => fillSeeds.length === 0 && !containsCanvasCorner(f));
  for (const seed of fillSeeds) {
    const idx = faceIndexForSeed(faces, seed.x, seed.y, isBackgroundFace);
    if (idx >= 0) visible[idx] = true;
  }

  // Paint outer faces first so nested faces overwrite their interior.
  const order = faces
    .map((_, i) => i)
    .sort((a, b) => faces[a].depth - faces[b].depth || faces[b].area - faces[a].area);

  // Seeds belonging to each face (smallest containing face).
  const seedsByFace: BlenderProjectionFillSeed[][] = faces.map(() => []);
  for (const seed of fillSeeds) {
    const idx = faceIndexForSeed(faces, seed.x, seed.y, isBackgroundFace);
    if (idx >= 0) seedsByFace[idx].push(seed);
  }
  // Seeds of a neighbouring object can sit exactly on a shared boundary (e.g.
  // sphere face centres seen edge-on next to a cube). Ignore seeds lying on
  // the boundary when the face also has seeds clearly inside it.
  const BOUNDARY_SEED_TOL = 2;
  for (let i = 0; i < faces.length; i++) {
    const seeds = seedsByFace[i];
    if (seeds.length < 2) continue;
    const interior = seeds.filter(
      (sd) => distToPolygonBoundary(sd.x, sd.y, faces[i].polygon) > BOUNDARY_SEED_TOL,
    );
    if (interior.length > 0 && interior.length < seeds.length) seedsByFace[i] = interior;
  }
  const visibleFaces = order.filter((i) => visible[i]);
  const colorByFace = new Map<number, number>();
  if (assignColors) {
    const colors = assignColors(
      visibleFaces.map((i) => ({
        seeds: seedsByFace[i],
        centroid: polygonCentroid(faces[i].polygon),
        area: faces[i].area,
      })),
    );
    visibleFaces.forEach((i, k) => colorByFace.set(i, colors[k]));
  }

  let ordinal = 0;
  let filled = 0;
  for (const i of order) {
    const f = faces[i];
    const ring = polygonToRingTwips(f.polygon);
    if (visible[i]) {
      const color = assignColors ? colorByFace.get(i)! : colorFor(ordinal++);
      map.paint(ring, color, PaintMode.Over, 0);
      filled++;
    } else if (f.depth > 0) {
      const insidePaintedAncestor = faces.some(
        (o, j) =>
          j !== i &&
          visible[j] &&
          o.depth < f.depth &&
          pointInPolygon(f.sample.x, f.sample.y, o.polygon),
      );
      if (insidePaintedAncestor) {
        map.paint(ring, EMPTY_FILL, PaintMode.Erase, 0);
      }
    }
  }
  return { map, filledFaceCount: filled, faceCount: faces.length };
}

export interface VisibleRegion {
  seeds: BlenderProjectionFillSeed[];
  centroid: { x: number; y: number };
  area: number;
}

function polygonCentroid(poly: readonly TwipPoint[]): { x: number; y: number } {
  let a = 0, cx = 0, cy = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const cross = poly[j].x * poly[i].y - poly[i].x * poly[j].y;
    a += cross;
    cx += (poly[j].x + poly[i].x) * cross;
    cy += (poly[j].y + poly[i].y) * cross;
  }
  if (Math.abs(a) < 1e-9) {
    let sx = 0, sy = 0;
    for (const p of poly) { sx += p.x; sy += p.y; }
    return { x: sx / poly.length, y: sy / poly.length };
  }
  return { x: cx / (3 * a), y: cy / (3 * a) };
}

function majority<T>(items: readonly T[], keyOf: (t: T) => string): string | null {
  const counts = new Map<string, number>();
  let best: string | null = null;
  let bestN = 0;
  for (const it of items) {
    const k = keyOf(it);
    const n = (counts.get(k) ?? 0) + 1;
    counts.set(k, n);
    if (n > bestN) { bestN = n; best = k; }
  }
  return best;
}

interface TrackedRegion {
  key: string;
  group: string;
  centroid: { x: number; y: number };
}

/**
 * Import-wide stable colors: the same object / material region keeps the same
 * palette fill on every frame.
 *
 *  - Seeds with objectId (new Blender exports): key = objectId:materialId, so
 *    each object keeps its color, different materials on one object stay
 *    distinct, and different objects sharing a material get different colors.
 *  - Seeds without objectId (older exports): group by majority materialId.
 *    A material used by one region is keyed mat:<id>. A material shared by
 *    several regions on a frame is tracked across frames by nearest centroid.
 *  - Regions without seeds: tracked across frames by nearest centroid.
 */
export class StableColorAssigner {
  private readonly palette: Palette;
  private readonly seedHue: number;
  private readonly fillByKey = new Map<string, number>();
  private prev: TrackedRegion[] = [];
  private nextTrack = 0;

  constructor(palette: Palette, seedHue = Math.random() * 360) {
    this.palette = palette;
    this.seedHue = seedHue;
  }

  private readonly shadowFillByKey = new Map<string, number>();

  /** Darker shaded variant of the key's base color, registered once per key. */
  private shadowFillForKey(key: string): number {
    let fill = this.shadowFillByKey.get(key);
    if (fill === undefined) {
      const base = this.fillForKey(key);
      const hex = this.palette.colorOf(base) ?? "#cccccc";
      fill = this.palette.fillFor(darkenHex(hex, 0.6));
      this.shadowFillByKey.set(key, fill);
    }
    return fill;
  }

  private fillForKey(key: string): number {
    let fill = this.fillByKey.get(key);
    if (fill === undefined) {
      fill = this.palette.fillFor(randomFaceColor(this.fillByKey.size, this.seedHue));
      this.fillByKey.set(key, fill);
    }
    return fill;
  }

  assign = (regions: readonly VisibleRegion[]): number[] => {
    const keys: Array<string | null> = regions.map(() => null);
    const groups: string[] = regions.map(() => "");
    const pending = new Map<string, number[]>();

    regions.forEach((r, i) => {
      const withObj = r.seeds.filter((s) => s.objectId !== undefined);
      if (withObj.length > 0) {
        const k = majority(withObj, (s) => s.objectId + ":" + s.materialId)!;
        keys[i] = "obj:" + k;
        groups[i] = "obj:" + k;
      } else if (r.seeds.length > 0) {
        const m = majority(r.seeds, (s) => String(s.materialId))!;
        groups[i] = "mat:" + m;
      } else {
        groups[i] = "noseed";
      }
    });

    const groupCount = new Map<string, number>();
    groups.forEach((g, i) => {
      if (keys[i] === null) groupCount.set(g, (groupCount.get(g) ?? 0) + 1);
    });
    groups.forEach((g, i) => {
      if (keys[i] !== null) return;
      if (g !== "noseed" && groupCount.get(g) === 1) {
        keys[i] = g;
      } else {
        const list = pending.get(g) ?? [];
        list.push(i);
        pending.set(g, list);
      }
    });

    const usedPrev = new Set<string>();
    for (const [g, idxs] of pending) {
      const prevOfGroup = this.prev.filter((t) => t.group === g);
      const pairs: Array<{ i: number; key: string; d: number }> = [];
      for (const i of idxs) {
        for (const t of prevOfGroup) {
          const dx = regions[i].centroid.x - t.centroid.x;
          const dy = regions[i].centroid.y - t.centroid.y;
          pairs.push({ i, key: t.key, d: dx * dx + dy * dy });
        }
      }
      pairs.sort((a, b) => a.d - b.d);
      const taken = new Set<number>();
      for (const pr of pairs) {
        if (taken.has(pr.i) || usedPrev.has(pr.key)) continue;
        keys[pr.i] = pr.key;
        taken.add(pr.i);
        usedPrev.add(pr.key);
      }
      for (const i of idxs) {
        if (keys[i] === null) keys[i] = "track:" + g + ":" + this.nextTrack++;
      }
    }

    this.prev = regions.map((r, i) => ({ key: keys[i]!, group: groups[i], centroid: r.centroid }));
    return keys.map((k, i) => {
      const seeds = regions[i].seeds;
      const shadowed = seeds.filter((sd) => sd.shadow === true).length;
      const lit = seeds.length - shadowed;
      return shadowed > lit ? this.shadowFillForKey(k!) : this.fillForKey(k!);
    });
  };

  colorCount(): number {
    return this.fillByKey.size;
  }
}

/** Darken an sRGB hex color by multiplying each channel. */
export function darkenHex(hex: string, factor: number): string {
  const h = normalizeHex(hex).replace("#", "");
  const ch = (i: number) =>
    Math.max(0, Math.min(255, Math.round(parseInt(h.slice(i, i + 2), 16) * factor)))
      .toString(16)
      .padStart(2, "0");
  return "#" + ch(0) + ch(2) + ch(4);
}

/** Distinct, pleasant color for the n-th face (golden-angle hue). */
export function randomFaceColor(n: number, seedHue = 0): string {
  const hue = (seedHue + n * 137.508) % 360;
  const sat = [0.62, 0.5, 0.72][n % 3];
  const lig = [0.58, 0.68, 0.5][Math.floor(n / 3) % 3];
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const hp = hue / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0, g = 0, b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = lig - c / 2;
  const hex = (v: number) =>
    Math.round((v + m) * 255).toString(16).padStart(2, "0");
  return "#" + hex(r) + hex(g) + hex(b);
}

// ------------------------------------------------------------
// Full Multi-Frame Import Orchestrator
// ------------------------------------------------------------

export function buildProjectionFrames(
  parsed: ParsedProjection,
  palette: Palette,
  options: BlenderProjectionImportOptions,
): FrameImportResult[] {
  const results: FrameImportResult[] = [];
  // Random starting hue per import; faces step by the golden angle.
  const colorFor = (_faceOrdinal: number): number => 1;
  const stableColors = new StableColorAssigner(palette);

  for (const frame of parsed.frames) {
    const empty = (): FrameImportResult => ({
      sourceFrame: frame.sourceFrame,
      frameIndex: frame.frameIndex,
      isEmpty: true,
      layer: null,
      encodedJson: null,
      segmentCount: 0,
      filledFaceCount: 0,
    });

    // Empty frame -> blank keyframe so previous frames do not hold indefinitely
    if (frame.polylines.length === 0) {
      results.push(empty());
      continue;
    }

    const segments = healAndSegmentPolylines(frame.polylines, {
      snapToleranceTwips: options.snapToleranceTwips,
      simplifyToleranceTwips: options.simplifyToleranceTwips,
    });
    if (segments.length === 0) {
      results.push(empty());
      continue;
    }

    const { map, filledFaceCount } = buildFillsOnlyFrame(
      segments,
      frame.fillSeeds,
      colorFor,
      parsed.targetCanvasTwips,
      stableColors.assign,
    );
    if (filledFaceCount === 0) {
      map.free();
      results.push(empty());
      continue;
    }

    const layer = new VectorLayer(map);
    const encodedJson = encodeLayerContent(layer, []);
    results.push({
      sourceFrame: frame.sourceFrame,
      frameIndex: frame.frameIndex,
      isEmpty: false,
      layer,
      encodedJson,
      segmentCount: segments.length,
      filledFaceCount,
    });
  }

  return results;
}

// ------------------------------------------------------------
// Browser File Helpers
// ------------------------------------------------------------

export function deriveLayerNameFromFile(fileName: string): string {
  const cleaned = fileName
    .replace(/\.flipcel-proj\.json$/i, "")
    .replace(/\.json$/i, "")
    .trim();
  return cleaned || "Blender Import";
}
