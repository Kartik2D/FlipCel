/**
 * 2D vector ring flattening, even-odd outer/hole resolution, Earcut polygon
 * triangulation, and optional 3D extrusion mesh builder.
 *
 * Zero external dependencies.
 */
import { applyAffine, type Affine, type Px, type Ring } from "../vector/kernel";

export type Vec2 = [number, number];

export interface PolygonWithHoles {
  /** Outer contour (CCW in target 2D space, positive signed area). */
  outer: Vec2[];
  /** Hole contours (CW in target 2D space, negative signed area). */
  holes: Vec2[][];
}

export interface MeshBuffers {
  /** Flat xyz vertex positions. */
  positions: number[];
  /** Flat xyz vertex normals. */
  normals: number[];
  /** Triangle vertex indices. */
  indices: number[];
}

// ------------------------------------------------------------
// Curve flattening (Ring -> 2D polylines)
// ------------------------------------------------------------

const MAX_SUBDIV_DEPTH = 8;

function flattenQuad(
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
  tolSq: number,
  out: Vec2[],
  depth = 0,
): void {
  // Distance from control point to chord midpoint (scaled by 0.5 for quad).
  const mx = (x0 + x1) * 0.5;
  const my = (y0 + y1) * 0.5;
  const dx = (cx - mx) * 0.5;
  const dy = (cy - my) * 0.5;
  if (depth >= MAX_SUBDIV_DEPTH || dx * dx + dy * dy <= tolSq) {
    out.push([x1, y1]);
    return;
  }
  const q0x = (x0 + cx) * 0.5;
  const q0y = (y0 + cy) * 0.5;
  const q1x = (cx + x1) * 0.5;
  const q1y = (cy + y1) * 0.5;
  const midx = (q0x + q1x) * 0.5;
  const midy = (q0y + q1y) * 0.5;
  flattenQuad(x0, y0, q0x, q0y, midx, midy, tolSq, out, depth + 1);
  flattenQuad(midx, midy, q1x, q1y, x1, y1, tolSq, out, depth + 1);
}

function flattenCubic(
  x0: number,
  y0: number,
  c1x: number,
  c1y: number,
  c2x: number,
  c2y: number,
  x1: number,
  y1: number,
  tolSq: number,
  out: Vec2[],
  depth = 0,
): void {
  // Wang/Hain flatness metric against chord.
  const ux = 3 * c1x - 2 * x0 - x1;
  const uy = 3 * c1y - 2 * y0 - y1;
  const vx = 3 * c2x - 2 * x1 - x0;
  const vy = 3 * c2y - 2 * y1 - y0;
  const dSq = Math.max(ux * ux + uy * uy, vx * vx + vy * vy) / 16;
  if (depth >= MAX_SUBDIV_DEPTH || dSq <= tolSq) {
    out.push([x1, y1]);
    return;
  }
  const p01x = (x0 + c1x) * 0.5;
  const p01y = (y0 + c1y) * 0.5;
  const p12x = (c1x + c2x) * 0.5;
  const p12y = (c1y + c2y) * 0.5;
  const p23x = (c2x + x1) * 0.5;
  const p23y = (c2y + y1) * 0.5;
  const p012x = (p01x + p12x) * 0.5;
  const p012y = (p01y + p12y) * 0.5;
  const p123x = (p12x + p23x) * 0.5;
  const p123y = (p12y + p23y) * 0.5;
  const midx = (p012x + p123x) * 0.5;
  const midy = (p012y + p123y) * 0.5;
  flattenCubic(x0, y0, p01x, p01y, p012x, p012y, midx, midy, tolSq, out, depth + 1);
  flattenCubic(midx, midy, p123x, p123y, p23x, p23y, x1, y1, tolSq, out, depth + 1);
}

function cleanRing(pts: Vec2[], epsSq = 1e-10): Vec2[] {
  const out: Vec2[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    if (out.length > 0) {
      const prev = out[out.length - 1]!;
      const dx = p[0] - prev[0];
      const dy = p[1] - prev[1];
      if (dx * dx + dy * dy <= epsSq) continue;
    }
    out.push(p);
  }
  while (out.length > 1) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    const dx = first[0] - last[0];
    const dy = first[1] - last[1];
    if (dx * dx + dy * dy <= epsSq) out.pop();
    else break;
  }
  return out;
}

/**
 * Flatten a kernel `Ring` into a clean closed 2D polygon in pixel space
 * (after optional affine transform).
 */
export function flattenRing(
  ring: Ring,
  xf: Affine | null = null,
  tolerancePx = 0.75,
): Vec2[] {
  const T = (p: Px): Px => (xf ? applyAffine(xf, p) : p);
  const tolSq = Math.max(1e-4, tolerancePx * tolerancePx);
  const s = T(ring.start);
  const pts: Vec2[] = [[s.x, s.y]];
  let cx = s.x;
  let cy = s.y;
  for (const seg of ring.segs) {
    const to = T(seg.to);
    if (seg.kind === "L") {
      pts.push([to.x, to.y]);
    } else if (seg.kind === "Q") {
      const c = T(seg.c);
      flattenQuad(cx, cy, c.x, c.y, to.x, to.y, tolSq, pts);
    } else {
      const c1 = T(seg.c1);
      const c2 = T(seg.c2);
      flattenCubic(cx, cy, c1.x, c1.y, c2.x, c2.y, to.x, to.y, tolSq, pts);
    }
    cx = to.x;
    cy = to.y;
  }
  return cleanRing(pts, 1e-8);
}

// ------------------------------------------------------------
// Signed area, point-in-polygon, and even-odd nesting
// ------------------------------------------------------------

/** Positive for CCW in Y-up coordinates, negative for CW. */
export function signedArea(ring: readonly Vec2[]): number {
  let sum = 0;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = ring[j]!;
    const b = ring[i]!;
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function pointInRing(px: number, py: number, ring: readonly Vec2[]): boolean {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i]![0];
    const yi = ring[i]![1];
    const xj = ring[j]![0];
    const yj = ring[j]![1];
    const intersect =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

interface RingMeta {
  pts: Vec2[];
  absArea: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function ringMeta(pts: Vec2[]): RingMeta | null {
  if (pts.length < 3) return null;
  const area = Math.abs(signedArea(pts));
  if (area < 1e-10) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { pts, absArea: area, minX, minY, maxX, maxY };
}

/**
 * Resolve a set of closed 2D rings under the even-odd fill rule into
 * outer polygons (CCW) with their direct holes (CW).
 */
export function resolveEvenOddPolygons(rawRings: Vec2[][]): PolygonWithHoles[] {
  const metas: RingMeta[] = [];
  for (const r of rawRings) {
    const m = ringMeta(r);
    if (m) metas.push(m);
  }
  if (metas.length === 0) return [];

  const n = metas.length;
  const depth = new Int32Array(n);
  const parent = new Int32Array(n).fill(-1);

  for (let i = 0; i < n; i++) {
    const mi = metas[i]!;
    const [px, py] = mi.pts[0]!;
    let bestParent = -1;
    let bestParentArea = Infinity;
    let d = 0;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const mj = metas[j]!;
      if (mj.absArea <= mi.absArea) continue;
      if (px < mj.minX || px > mj.maxX || py < mj.minY || py > mj.maxY) continue;
      if (pointInRing(px, py, mj.pts)) {
        d++;
        if (mj.absArea < bestParentArea) {
          bestParentArea = mj.absArea;
          bestParent = j;
        }
      }
    }
    depth[i] = d;
    parent[i] = bestParent;
  }

  const outerMap = new Map<number, PolygonWithHoles>();
  for (let i = 0; i < n; i++) {
    if (depth[i]! % 2 === 0) {
      const pts = metas[i]!.pts.slice();
      if (signedArea(pts) < 0) pts.reverse();
      outerMap.set(i, { outer: pts, holes: [] });
    }
  }

  for (let i = 0; i < n; i++) {
    if (depth[i]! % 2 === 1) {
      const pIdx = parent[i]!;
      const poly = outerMap.get(pIdx);
      if (poly) {
        const pts = metas[i]!.pts.slice();
        if (signedArea(pts) > 0) pts.reverse();
        poly.holes.push(pts);
      }
    }
  }

  return [...outerMap.values()];
}

// ------------------------------------------------------------
// Earcut polygon-with-holes triangulation (zero dependencies)
// ------------------------------------------------------------

interface EarNode {
  i: number;
  x: number;
  y: number;
  prev: EarNode;
  next: EarNode;
  steiner: boolean;
}

function createNode(i: number, x: number, y: number): EarNode {
  const node = { i, x, y, steiner: false } as EarNode;
  node.prev = node;
  node.next = node;
  return node;
}

function insertNode(i: number, x: number, y: number, last: EarNode | null): EarNode {
  const p = createNode(i, x, y);
  if (!last) {
    p.prev = p;
    p.next = p;
  } else {
    p.next = last.next;
    p.prev = last;
    last.next.prev = p;
    last.next = p;
  }
  return p;
}

function removeNode(p: EarNode): void {
  p.next.prev = p.prev;
  p.prev.next = p.next;
}

function linkedList(
  pts: readonly Vec2[],
  baseIndex: number,
  wantCCW: boolean,
): EarNode | null {
  const isCCW = signedArea(pts) > 0;
  let last: EarNode | null = null;
  if (isCCW === wantCCW) {
    for (let i = 0; i < pts.length; i++) {
      last = insertNode(baseIndex + i, pts[i]![0], pts[i]![1], last);
    }
  } else {
    for (let i = pts.length - 1; i >= 0; i--) {
      last = insertNode(baseIndex + i, pts[i]![0], pts[i]![1], last);
    }
  }
  if (last && equalsPt(last, last.next)) {
    removeNode(last);
    last = last.next;
  }
  return last ? last.next : null;
}

function equalsPt(a: EarNode, b: EarNode): boolean {
  return a.x === b.x && a.y === b.y;
}

/** 2x signed area of triangle (p, q, r): > 0 when CCW in Y-up space. */
function triArea(p: EarNode, q: EarNode, r: EarNode): number {
  return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
}

function pointInTriangle(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  px: number,
  py: number,
): boolean {
  // For CCW triangle (a, b, c) in Y-up space:
  return (
    (bx - ax) * (py - ay) - (by - ay) * (px - ax) >= 0 &&
    (cx - bx) * (py - by) - (cy - by) * (px - bx) >= 0 &&
    (ax - cx) * (py - cy) - (ay - cy) * (px - cx) >= 0
  );
}

function filterPoints(start: EarNode | null, end?: EarNode | null): EarNode | null {
  if (!start) return null;
  if (!end) end = start;
  let p = start;
  let again: boolean;
  do {
    again = false;
    if (!p.steiner && (equalsPt(p, p.next) || triArea(p.prev, p, p.next) === 0)) {
      removeNode(p);
      p = end = p.prev;
      if (p === p.next) break;
      again = true;
    } else {
      p = p.next;
    }
  } while (again || p !== end);
  return end;
}

function isEar(ear: EarNode): boolean {
  const a = ear.prev;
  const b = ear;
  const c = ear.next;
  if (triArea(a, b, c) <= 0) return false; // reflex or collinear

  const minX = Math.min(a.x, b.x, c.x);
  const minY = Math.min(a.y, b.y, c.y);
  const maxX = Math.max(a.x, b.x, c.x);
  const maxY = Math.max(a.y, b.y, c.y);

  let p = c.next;
  while (p !== a) {
    if (
      p.x >= minX &&
      p.x <= maxX &&
      p.y >= minY &&
      p.y <= maxY &&
      pointInTriangle(a.x, a.y, b.x, b.y, c.x, c.y, p.x, p.y) &&
      triArea(p.prev, p, p.next) <= 0
    ) {
      return false;
    }
    p = p.next;
  }
  return true;
}

function sign(v: number): number {
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

function onSegment(p: EarNode, q: EarNode, r: EarNode): boolean {
  return (
    q.x <= Math.max(p.x, r.x) &&
    q.x >= Math.min(p.x, r.x) &&
    q.y <= Math.max(p.y, r.y) &&
    q.y >= Math.min(p.y, r.y)
  );
}

function intersects(p1: EarNode, q1: EarNode, p2: EarNode, q2: EarNode): boolean {
  const o1 = sign(triArea(p1, q1, p2));
  const o2 = sign(triArea(p1, q1, q2));
  const o3 = sign(triArea(p2, q2, p1));
  const o4 = sign(triArea(p2, q2, q1));
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p2, q1)) return true;
  if (o2 === 0 && onSegment(p1, q2, q1)) return true;
  if (o3 === 0 && onSegment(p2, p1, q2)) return true;
  if (o4 === 0 && onSegment(p2, q1, q2)) return true;
  return false;
}

function intersectsPolygon(a: EarNode, b: EarNode): boolean {
  let p = a;
  do {
    if (
      p.i !== a.i &&
      p.next.i !== a.i &&
      p.i !== b.i &&
      p.next.i !== b.i &&
      intersects(p, p.next, a, b)
    ) {
      return true;
    }
    p = p.next;
  } while (p !== a);
  return false;
}

function locallyInside(a: EarNode, b: EarNode): boolean {
  return triArea(a.prev, a, a.next) >= 0
    ? triArea(a, a.next, b) >= 0 && triArea(a, b, a.prev) >= 0
    : triArea(a, a.next, b) >= 0 || triArea(a, b, a.prev) >= 0;
}

function middleInside(a: EarNode, b: EarNode): boolean {
  let p = a;
  let inside = false;
  const px = (a.x + b.x) * 0.5;
  const py = (a.y + b.y) * 0.5;
  do {
    if (
      p.y > py !== p.next.y > py &&
      p.next.y !== p.y &&
      px < ((p.next.x - p.x) * (py - p.y)) / (p.next.y - p.y) + p.x
    ) {
      inside = !inside;
    }
    p = p.next;
  } while (p !== a);
  return inside;
}

function isValidDiagonal(a: EarNode, b: EarNode): boolean {
  return (
    a.next.i !== b.i &&
    a.prev.i !== b.i &&
    !intersectsPolygon(a, b) &&
    ((locallyInside(a, b) &&
      locallyInside(b, a) &&
      middleInside(a, b) &&
      (triArea(a.prev, a, b.prev) !== 0 || triArea(a, b.prev, b) !== 0)) ||
      (equalsPt(a, b) &&
        triArea(a.prev, a, a.next) > 0 &&
        triArea(b.prev, b, b.next) > 0))
  );
}

function splitPolygon(a: EarNode, b: EarNode): EarNode {
  const a2 = createNode(a.i, a.x, a.y);
  const b2 = createNode(b.i, b.x, b.y);
  const an = a.next;
  const bp = b.prev;

  a.next = b;
  b.prev = a;

  a2.next = an;
  an.prev = a2;

  b2.next = a2;
  a2.prev = b2;

  bp.next = b2;
  b2.prev = bp;

  return b2;
}

function sectorContainsSector(m: EarNode, p: EarNode): boolean {
  return triArea(m.prev, m, p.prev) > 0 && triArea(p.next, m, m.next) > 0;
}

function getLeftmost(start: EarNode): EarNode {
  let p = start;
  let leftmost = start;
  do {
    if (p.x < leftmost.x || (p.x === leftmost.x && p.y < leftmost.y)) {
      leftmost = p;
    }
    p = p.next;
  } while (p !== start);
  return leftmost;
}

function findHoleBridge(hole: EarNode, outerNode: EarNode): EarNode | null {
  let p = outerNode;
  const hx = hole.x;
  const hy = hole.y;
  let qx = -Infinity;
  let m: EarNode | null = null;

  if (equalsPt(hole, p)) return p;
  do {
    if (equalsPt(hole, p.next)) return p.next;
    if (hy <= p.y && hy >= p.next.y && p.next.y !== p.y) {
      const x = p.x + ((hy - p.y) * (p.next.x - p.x)) / (p.next.y - p.y);
      if (x <= hx && x > qx) {
        qx = x;
        m = p.x < p.next.x ? p : p.next;
        if (x === hx) return m;
      }
    }
    p = p.next;
  } while (p !== outerNode);

  if (!m) return null;

  const stop = m;
  const mx = m.x;
  const my = m.y;
  let tanMin = Infinity;

  p = m;
  do {
    if (
      hx >= p.x &&
      p.x >= mx &&
      hx !== p.x &&
      pointInTriangle(
        hy < my ? hx : qx,
        hy,
        mx,
        my,
        hy < my ? qx : hx,
        hy,
        p.x,
        p.y,
      )
    ) {
      const tan = Math.abs(hy - p.y) / (hx - p.x);
      if (
        locallyInside(p, hole) &&
        (tan < tanMin ||
          (tan === tanMin &&
            (p.x > m.x || (p.x === m.x && sectorContainsSector(m, p)))))
      ) {
        m = p;
        tanMin = tan;
      }
    }
    p = p.next;
  } while (p !== stop);

  return m;
}

function eliminateHole(hole: EarNode, outerNode: EarNode): EarNode {
  const bridge = findHoleBridge(hole, outerNode);
  if (!bridge) return outerNode;
  const bridgeReverse = splitPolygon(bridge, hole);
  filterPoints(bridgeReverse, bridgeReverse.next);
  return filterPoints(bridge, bridge.next) ?? outerNode;
}

function eliminateHoles(
  holes: readonly Vec2[][],
  outerNode: EarNode,
  vertexOffsetStart: number,
): { outerNode: EarNode; vertices: Vec2[] } {
  const queue: EarNode[] = [];
  const vertices: Vec2[] = [];
  let offset = vertexOffsetStart;
  for (const h of holes) {
    const list = linkedList(h, offset, false);
    if (list) {
      if (list === list.next) list.steiner = true;
      queue.push(getLeftmost(list));
      for (const p of h) vertices.push(p);
      offset += h.length;
    }
  }
  queue.sort((a, b) => a.x - b.x || a.y - b.y);
  let cur = outerNode;
  for (const hole of queue) {
    cur = eliminateHole(hole, cur);
  }
  return { outerNode: cur, vertices };
}

function cureLocalIntersections(start: EarNode, triangles: number[]): EarNode {
  let p = start;
  do {
    const a = p.prev;
    const b = p.next.next;
    if (
      !equalsPt(a, b) &&
      intersects(a, p, p.next, b) &&
      locallyInside(a, b) &&
      locallyInside(b, a)
    ) {
      triangles.push(a.i, p.i, b.i);
      removeNode(p);
      removeNode(p.next);
      p = start = b;
    }
    p = p.next;
  } while (p !== start);
  return filterPoints(p) ?? p;
}

function splitEarcut(start: EarNode, triangles: number[]): void {
  let a = start;
  do {
    let b = a.next.next;
    while (b !== a.prev) {
      if (a.i !== b.i && isValidDiagonal(a, b)) {
        let c = splitPolygon(a, b);
        const aFiltered = filterPoints(a, a.next);
        const cFiltered = filterPoints(c, c.next);
        if (aFiltered) earcutLinked(aFiltered, triangles, 0);
        if (cFiltered) earcutLinked(cFiltered, triangles, 0);
        return;
      }
      b = b.next;
    }
    a = a.next;
  } while (a !== start);
}

function earcutLinked(ear: EarNode | null, triangles: number[], pass: number): void {
  if (!ear) return;
  let stop = ear;
  let prev: EarNode;
  let next: EarNode;

  while (ear.prev !== ear.next) {
    prev = ear.prev;
    next = ear.next;
    if (isEar(ear)) {
      triangles.push(prev.i, ear.i, next.i);
      removeNode(ear);
      ear = next.next;
      stop = next.next;
      continue;
    }
    ear = next;
    if (ear === stop) {
      if (pass === 0) {
        earcutLinked(filterPoints(ear), triangles, 1);
      } else if (pass === 1) {
        const cured = cureLocalIntersections(filterPoints(ear) ?? ear, triangles);
        earcutLinked(cured, triangles, 2);
      } else if (pass === 2) {
        splitEarcut(ear, triangles);
      }
      break;
    }
  }
}

/**
 * Triangulate a single polygon with optional holes (CCW outer, CW holes in Y-up space).
 * Returns flat 2D vertices and CCW triangle indices.
 */
export function triangulatePolygon(poly: PolygonWithHoles): {
  vertices: Vec2[];
  indices: number[];
} {
  const vertices: Vec2[] = poly.outer.slice();
  let outerNode = linkedList(poly.outer, 0, true);
  if (!outerNode || outerNode.next === outerNode.prev) {
    return { vertices: [], indices: [] };
  }

  if (poly.holes.length > 0) {
    const res = eliminateHoles(poly.holes, outerNode, vertices.length);
    outerNode = res.outerNode;
    for (const v of res.vertices) vertices.push(v);
  }

  const triangles: number[] = [];
  earcutLinked(filterPoints(outerNode), triangles, 0);
  return { vertices, indices: triangles };
}

// ------------------------------------------------------------
// 3D Mesh Builder (flat or extruded)
// ------------------------------------------------------------

/**
 * Append a triangulated 2D polygon (with optional holes) into `out`.
 * - When `zFront === zBack`: emits a single flat front-facing mesh at `zFront`
 *   with normal `(0, 0, +1)` (CCW).
 * - When `zFront > zBack`: emits front cap at `zFront` (+Z), back cap at `zBack` (-Z),
 *   and flat-shaded outward-facing side walls along outer and hole rings.
 */
export function appendPolygonMesh(
  poly: PolygonWithHoles,
  zBack: number,
  zFront: number,
  out: MeshBuffers,
): void {
  const { vertices, indices } = triangulatePolygon(poly);
  if (indices.length === 0) return;

  const extruded = zFront > zBack + 1e-7;

  // Front face (CCW, normal +Z)
  const frontBase = out.positions.length / 3;
  for (let i = 0; i < vertices.length; i++) {
    const [x, y] = vertices[i]!;
    out.positions.push(x, y, zFront);
    out.normals.push(0, 0, 1);
  }
  for (let i = 0; i < indices.length; i += 3) {
    out.indices.push(
      frontBase + indices[i]!,
      frontBase + indices[i + 1]!,
      frontBase + indices[i + 2]!,
    );
  }

  if (!extruded) return;

  // Back face (reversed winding, normal -Z)
  const backBase = out.positions.length / 3;
  for (let i = 0; i < vertices.length; i++) {
    const [x, y] = vertices[i]!;
    out.positions.push(x, y, zBack);
    out.normals.push(0, 0, -1);
  }
  for (let i = 0; i < indices.length; i += 3) {
    out.indices.push(
      backBase + indices[i]!,
      backBase + indices[i + 2]!,
      backBase + indices[i + 1]!,
    );
  }

  // Side walls for outer ring (CCW) and every hole ring (CW).
  // For both CCW outer and CW hole, edge A -> B has outward 2D normal (dy, -dx).
  const wallRings: readonly Vec2[][] = [poly.outer, ...poly.holes];
  for (const ring of wallRings) {
    const n = ring.length;
    if (n < 2) continue;
    for (let i = 0; i < n; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % n]!;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 1e-9) continue;
      const nx = dy / len;
      const ny = -dx / len;

      const base = out.positions.length / 3;
      // v0: A front, v1: A back, v2: B back, v3: B front
      out.positions.push(
        a[0], a[1], zFront,
        a[0], a[1], zBack,
        b[0], b[1], zBack,
        b[0], b[1], zFront,
      );
      out.normals.push(
        nx, ny, 0,
        nx, ny, 0,
        nx, ny, 0,
        nx, ny, 0,
      );
      out.indices.push(
        base, base + 1, base + 2,
        base, base + 2, base + 3,
      );
    }
  }
}
