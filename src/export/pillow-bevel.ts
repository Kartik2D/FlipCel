/**
 * Easy Draw style pillow bevel for the GLB exporter.
 *
 * Mirrors Blender Easy Draw's build_pillow_mesh: the interior is sampled with a
 * hexagonal grid plus inward-offset bevel rings, triangulated (here by inserting
 * those samples into the polygon's earcut triangulation and running Lawson
 * flips), then lifted by a superellipse height profile of the distance to the
 * outline. Front and back are mirrored; a straight side wall remains where the
 * profile does not reach the middle plane.
 */
import {
  triangulatePolygon,
  type MeshBuffers,
  type PolygonWithHoles,
  type Vec2,
} from "./polygon-triangulate";

export interface PillowBevel {
  /** 0..100. How far the bevel reaches inward (100 = no flat top). */
  depth: number;
  /** 0..1. 0.5 = round, toward 1 = boxy, toward 0 = pinched. */
  roundness: number;
  /** 1..64 bevel rings across the bevel reach. */
  segments: number;
}

const MESH_RESOLUTION = 10; // Easy Draw: mesh spacing = shape width / 10
const KEY_STRIDE = 1 << 22;

function profileExponent(roundness: number): number {
  const r = Math.min(Math.max(roundness, 0), 1);
  let m = r <= 0.5 ? 0.2929 + (r / 0.5) * 0.4142 : 0.7071 + ((r - 0.5) / 0.5) * 0.2929;
  m = Math.min(Math.max(m, 0.3), 0.995);
  return Math.log(0.5) / Math.log(m);
}

// ------------------------------------------------------------
// Boundary queries
// ------------------------------------------------------------

interface Seg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
}

type PD = { p: Vec2; d: number };

function ringSegs(rings: readonly Vec2[][]): Seg[] {
  const segs: Seg[] = [];
  for (const ring of rings) {
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % n]!;
      segs.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1] });
    }
  }
  return segs;
}

function distToSegs(px: number, py: number, segs: readonly Seg[]): number {
  let best = Infinity;
  for (const s of segs) {
    const dx = s.bx - s.ax;
    const dy = s.by - s.ay;
    const l2 = dx * dx + dy * dy;
    let t = l2 === 0 ? 0 : ((px - s.ax) * dx + (py - s.ay) * dy) / l2;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(s.ax + dx * t - px, s.ay + dy * t - py);
    if (d < best) best = d;
  }
  return best;
}

/** Even-odd point-in-polygon over all rings of one polygon (outer + holes). */
function insideRings(px: number, py: number, rings: readonly Vec2[][]): boolean {
  let c = false;
  for (const ring of rings) {
    const n = ring.length;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = ring[i]![0];
      const yi = ring[i]![1];
      const xj = ring[j]![0];
      const yj = ring[j]![1];
      if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
    }
  }
  return c;
}

/** Split long edges so boundary sampling is roughly uniform (corners kept). */
function subdivideRing(ring: readonly Vec2[], maxLen: number): Vec2[] {
  const out: Vec2[] = [];
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
    out.push([a[0], a[1]]);
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const parts = Math.min(512, Math.ceil(len / maxLen));
    for (let k = 1; k < parts; k++) {
      const t = k / parts;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
}

// ------------------------------------------------------------
// Triangulation with interior points (earcut + insertion + Lawson flips)
// ------------------------------------------------------------

interface TriMesh {
  pts: Vec2[];
  tris: number[]; // flat triples, CCW
  constrained: Set<number>; // undirected edge keys that may not be flipped
  boundary: number[]; // 1 for vertices on the outline (including split points)
}

const ekey = (a: number, b: number) => (a < b ? a * KEY_STRIDE + b : b * KEY_STRIDE + a);
const dkey = (a: number, b: number) => a * KEY_STRIDE + b;

function orient(p: Vec2, q: Vec2, r: Vec2): number {
  return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
}

function thirdVertex(tris: readonly number[], t: number, a: number, b: number): number {
  for (let e = 0; e < 3; e++) {
    const v = tris[t * 3 + e]!;
    if (v !== a && v !== b) return v;
  }
  return -1;
}

function hasUndirectedEdge(tris: readonly number[], t: number, a: number, b: number): boolean {
  let ca = 0;
  let cb = 0;
  for (let e = 0; e < 3; e++) {
    const v = tris[t * 3 + e]!;
    if (v === a) ca++;
    if (v === b) cb++;
  }
  return ca > 0 && cb > 0;
}

function insertPoint(mesh: TriMesh, p: Vec2, eps: number): number {
  const added = insertPointInner(mesh, p, eps);
  if (added >= 0) {
    while (mesh.boundary.length < mesh.pts.length) mesh.boundary.push(0);
  }
  return added;
}

/** Inserts p; returns the new vertex index, or -1 if nothing was added. */
function insertPointInner(mesh: TriMesh, p: Vec2, eps: number): number {
  const { pts, tris } = mesh;
  const nTri = tris.length / 3;
  for (let ti = 0; ti < nTri; ti++) {
    const ia = tris[ti * 3]!;
    const ib = tris[ti * 3 + 1]!;
    const ic = tris[ti * 3 + 2]!;
    const a = pts[ia]!;
    const b = pts[ib]!;
    const c = pts[ic]!;
    if (
      p[0] < Math.min(a[0], b[0], c[0]) - eps ||
      p[0] > Math.max(a[0], b[0], c[0]) + eps ||
      p[1] < Math.min(a[1], b[1], c[1]) - eps ||
      p[1] > Math.max(a[1], b[1], c[1]) + eps
    )
      continue;
    const o1 = orient(a, b, p);
    const o2 = orient(b, c, p);
    const o3 = orient(c, a, p);
    const tol1 = eps * Math.hypot(b[0] - a[0], b[1] - a[1]);
    const tol2 = eps * Math.hypot(c[0] - b[0], c[1] - b[1]);
    const tol3 = eps * Math.hypot(a[0] - c[0], a[1] - c[1]);
    if (o1 < -tol1 || o2 < -tol2 || o3 < -tol3) continue;
    for (const v of [a, b, c]) {
      if (Math.hypot(v[0] - p[0], v[1] - p[1]) <= eps * 8) return -1; // duplicate
    }
    const pi = pts.length;
    const onEdges: Array<[number, number]> = [];
    if (o1 <= tol1) onEdges.push([ia, ib]);
    if (o2 <= tol2) onEdges.push([ib, ic]);
    if (o3 <= tol3) onEdges.push([ic, ia]);
    if (onEdges.length === 0) {
      pts.push(p);
      tris[ti * 3 + 2] = pi; // (a, b, p)
      tris.push(ib, ic, pi, ic, ia, pi);
      return pi;
    }
    if (onEdges.length > 1) return -1; // essentially on a vertex
    const [u, v] = onEdges[0]!;
    const w = thirdVertex(tris, ti, u, v);
    let nb = -1;
    for (let tj = 0; tj < nTri; tj++) {
      if (tj !== ti && hasUndirectedEdge(tris, tj, u, v)) {
        nb = tj;
        break;
      }
    }
    pts.push(p);
    const splitTri = (t: number, third: number) => {
      // Replace triangle with (u, p, third) and (p, v, third), keeping CCW.
      const left = orient(pts[u]!, pts[v]!, pts[third]!) > 0;
      if (left) {
        tris[t * 3] = u;
        tris[t * 3 + 1] = pi;
        tris[t * 3 + 2] = third;
        tris.push(pi, v, third);
      } else {
        tris[t * 3] = v;
        tris[t * 3 + 1] = pi;
        tris[t * 3 + 2] = third;
        tris.push(pi, u, third);
      }
    };
    splitTri(ti, w);
    if (nb >= 0) splitTri(nb, thirdVertex(tris, nb, u, v));
    // Boundary edges are recognised by both endpoints being outline vertices
    // (earcut may have dropped collinear outline samples, merging edges).
    if (mesh.constrained.delete(ekey(u, v)) || (nb < 0 && mesh.boundary[u] === 1 && mesh.boundary[v] === 1)) {
      mesh.boundary[pi] = 1; // split point on a boundary edge
      mesh.constrained.add(ekey(u, pi));
      mesh.constrained.add(ekey(pi, v));
    }
    return pi;
  }
  return -1;
}

/** a,b,c CCW: true if d is strictly inside the circumcircle. */
function inCircumcircle(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const ax = a[0] - d[0];
  const ay = a[1] - d[1];
  const bx = b[0] - d[0];
  const by = b[1] - d[1];
  const cx = c[0] - d[0];
  const cy = c[1] - d[1];
  const det =
    (ax * ax + ay * ay) * (bx * cy - cx * by) -
    (bx * bx + by * by) * (ax * cy - cx * ay) +
    (cx * cx + cy * cy) * (ax * by - bx * ay);
  return det > 1e-12 * Math.max(1, Math.abs(ax) + Math.abs(ay));
}

function lawsonFlips(mesh: TriMesh): void {
  const { pts, tris } = mesh;
  for (let pass = 0; pass < 48; pass++) {
    let flipped = 0;
    const map = new Map<number, number[]>();
    for (let t = 0; t < tris.length; t += 3) {
      for (let e = 0; e < 3; e++) {
        const k = ekey(tris[t + e]!, tris[t + ((e + 1) % 3)]!);
        const list = map.get(k);
        if (list) list.push(t / 3);
        else map.set(k, [t / 3]);
      }
    }
    const touched = new Set<number>();
    for (const [k, list] of map) {
      if (list.length !== 2 || mesh.constrained.has(k)) continue;
      const t0 = list[0]!;
      const t1 = list[1]!;
      if (touched.has(t0) || touched.has(t1)) continue;
      const a = Math.floor(k / KEY_STRIDE);
      const b = k % KEY_STRIDE;
      const c = thirdVertex(tris, t0, a, b);
      const d = thirdVertex(tris, t1, a, b);
      if (c < 0 || d < 0 || c === d) continue;
      const A = pts[a]!;
      const B = pts[b]!;
      const C = pts[c]!;
      const D = pts[d]!;
      if (orient(A, B, C) * orient(A, B, D) >= 0) continue;
      if (orient(C, D, A) * orient(C, D, B) >= 0) continue; // quad not convex
      // Is d inside circumcircle of t0?
      const q0 = pts[tris[t0 * 3]!]!;
      const q1 = pts[tris[t0 * 3 + 1]!]!;
      const q2 = pts[tris[t0 * 3 + 2]!]!;
      if (!inCircumcircle(q0, q1, q2, D)) continue;
      const setTri = (t: number, x: number, y: number, z: number) => {
        if (orient(pts[x]!, pts[y]!, pts[z]!) < 0) {
          const tmp = y;
          y = z;
          z = tmp;
        }
        tris[t * 3] = x;
        tris[t * 3 + 1] = y;
        tris[t * 3 + 2] = z;
      };
      setTri(t0, c, d, a);
      setTri(t1, c, d, b);
      touched.add(t0);
      touched.add(t1);
      flipped++;
    }
    if (flipped === 0) break;
  }
}

// ------------------------------------------------------------
// Pillow builder
// ------------------------------------------------------------

/**
 * Append a beveled (pillow) extrusion of `poly` between zBack and zFront.
 * Returns false (appending nothing) when the bevel collapses, so the caller
 * can fall back to the plain extrusion.
 */
export function appendPillowMesh(
  poly: PolygonWithHoles,
  zBack: number,
  zFront: number,
  bevel: PillowBevel,
  out: MeshBuffers,
): boolean {
  const depthPct = Math.min(100, Math.max(0, Number.isFinite(bevel.depth) ? bevel.depth : 0));
  const T = zFront - zBack;
  if (depthPct <= 0 || T <= 1e-7) return false;
  const ringsIn: Vec2[][] = [poly.outer, ...poly.holes];

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const r of ringsIn)
    for (const [x, y] of r) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  const size = Math.max(maxX - minX, maxY - minY);
  if (!(size > 0)) return false;
  const spacing = size / MESH_RESOLUTION;
  // Subdivide long edges to about half the grid spacing so rings sample finely.
  const rings = ringsIn.map((r) => subdivideRing(r, spacing * 0.5));
  const subPoly: PolygonWithHoles = { outer: rings[0]!, holes: rings.slice(1) };
  const segs = ringSegs(rings);

  // Hexagonal grid (Easy Draw)
  const grid: PD[] = [];
  const hrow = (spacing * Math.sqrt(3)) / 2;
  let row = 0;
  for (let y = minY; y <= maxY; y += hrow, row++) {
    for (let x = minX + (row % 2 ? spacing * 0.5 : 0); x <= maxX; x += spacing) {
      if (insideRings(x, y, rings)) grid.push({ p: [x, y], d: distToSegs(x, y, segs) });
    }
  }
  // Easy Draw floors dmax at spacing/2; keep that unless the shape is thinner
  // than the grid (then estimate the inradius from boundary samples instead).
  let sampledMax = 0;
  for (const g of grid) if (g.d > sampledMax) sampledMax = g.d;
  let dmax = Math.max(sampledMax, spacing * 0.5);
  if (sampledMax < spacing * 0.5) {
    let best = sampledMax;
    for (const ring of rings) {
      const n = ring.length;
      for (let i = 0; i < n; i++) {
        const prev = ring[(i - 1 + n) % n]!;
        const next = ring[(i + 1) % n]!;
        const tl = Math.hypot(next[0] - prev[0], next[1] - prev[1]);
        if (tl === 0) continue;
        const nx = -(next[1] - prev[1]) / tl;
        const ny = (next[0] - prev[0]) / tl;
        const v = ring[i]!;
        for (let k = 1; k <= 64; k++) {
          const dk = (spacing * 0.5 * k) / 64;
          const qx = v[0] + nx * dk;
          const qy = v[1] + ny * dk;
          if (!insideRings(qx, qy, rings)) break;
          best = Math.max(best, distToSegs(qx, qy, segs));
        }
      }
    }
    if (best > 0) dmax = best;
  }
  const baseTri = triangulatePolygon(subPoly);
  if (baseTri.indices.length === 0) return false;
  for (let t = 0; t < baseTri.indices.length; t += 3) {
    const a = baseTri.vertices[baseTri.indices[t]!]!;
    const b = baseTri.vertices[baseTri.indices[t + 1]!]!;
    const c = baseTri.vertices[baseTri.indices[t + 2]!]!;
    const cx = (a[0] + b[0] + c[0]) / 3;
    const cy = (a[1] + b[1] + c[1]) / 3;
    if (insideRings(cx, cy, rings)) dmax = Math.max(dmax, distToSegs(cx, cy, segs));
  }

  const W = (dmax * depthPct) / 100;
  const H = depthPct < 100 ? Math.min(T * 0.5, W) : T * 0.5;
  const core = T * 0.5 - H;
  const pexp = profileExponent(bevel.roundness);
  const nseg = Math.min(64, Math.max(1, Math.round(Number.isFinite(bevel.segments) ? bevel.segments : 10)));
  const height = (d: number) => {
    const u = Math.min(d / W, 1);
    return core + H * Math.pow(1 - Math.pow(1 - u, pexp), 1 / pexp);
  };

  // Bevel rings: offset boundary vertices inward; keep those landing at the right depth.
  const ringPts: PD[] = [];
  {
    const tol = 0.3 * Math.min(spacing, W / nseg);
    for (const ring of rings) {
      const n = ring.length;
      for (let i = 0; i < n; i++) {
        const prev = ring[(i - 1 + n) % n]!;
        const next = ring[(i + 1) % n]!;
        let tx = next[0] - prev[0];
        let ty = next[1] - prev[1];
        const tl = Math.hypot(tx, ty);
        if (tl === 0) continue;
        tx /= tl;
        ty /= tl;
        // Left normal of travel is inward for CCW outers and CW holes alike.
        const nx = -ty;
        const ny = tx;
        const v = ring[i]!;
        for (let k = 1; k <= nseg; k++) {
          const dk = (W * k) / nseg;
          if (dk > dmax) break;
          const qx = v[0] + nx * dk;
          const qy = v[1] + ny * dk;
          if (!insideRings(qx, qy, rings)) continue;
          const dq = distToSegs(qx, qy, segs);
          if (Math.abs(dq - dk) < tol) ringPts.push({ p: [qx, qy], d: dq });
        }
      }
    }
  }

  // Spatial hash: thin ring points, then drop grid points crowding the rings.
  const cell = spacing * 0.6;
  const hashed = new Set<string>();
  const keepRing: PD[] = [];
  for (const r of ringPts) {
    const key = Math.floor(r.p[0] / (cell * 0.5)) + "," + Math.floor(r.p[1] / (cell * 0.5));
    if (hashed.has(key)) continue;
    hashed.add(key);
    keepRing.push(r);
  }
  const occ = new Set<string>();
  for (const r of keepRing) occ.add(Math.floor(r.p[0] / cell) + "," + Math.floor(r.p[1] / cell));
  const keepGrid: PD[] = [];
  for (const g of grid) {
    if (g.d < spacing * 0.5) continue;
    const cx = Math.floor(g.p[0] / cell);
    const cy = Math.floor(g.p[1] / cell);
    let near = false;
    for (let dx = -1; dx <= 1 && !near; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (occ.has(cx + dx + "," + (cy + dy))) {
          near = true;
          break;
        }
      }
    }
    if (!near) keepGrid.push(g);
  }

  const mesh: TriMesh = {
    pts: baseTri.vertices.map((v) => [v[0], v[1]] as Vec2),
    tris: baseTri.indices.slice(),
    constrained: new Set(),
    boundary: [],
  };
  // earcut keeps input order: outer vertices first, then holes.
  let idx = 0;
  const isBoundary = mesh.boundary;
  isBoundary.length = mesh.pts.length;
  isBoundary.fill(0);
  for (const ring of rings) {
    const start = idx;
    for (let i = 0; i < ring.length; i++) {
      isBoundary[start + i] = 1;
      mesh.constrained.add(ekey(start + i, start + ((i + 1) % ring.length)));
    }
    idx += ring.length;
  }

  const eps = size * 1e-7;
  // earcut drops collinear points, so put the subdivided boundary samples back.
  for (const ring of rings) {
    for (const p of ring) insertPoint(mesh, [p[0], p[1]], eps);
  }
  for (const s of keepRing) insertPoint(mesh, s.p, eps);
  for (const s of keepGrid) insertPoint(mesh, s.p, eps);
  lawsonFlips(mesh);
  // A triangle whose three corners are all on the outline would make the front
  // and back coincide when they meet at the outline (seam); split it inside.
  for (let guard = 0; guard < 10000; guard++) {
    let target: Vec2 | null = null;
    for (let t = 0; t < mesh.tris.length; t += 3) {
      const ia = mesh.tris[t]!;
      const ib = mesh.tris[t + 1]!;
      const ic = mesh.tris[t + 2]!;
      if (mesh.boundary[ia] === 1 && mesh.boundary[ib] === 1 && mesh.boundary[ic] === 1) {
        const a = mesh.pts[ia]!;
        const b = mesh.pts[ib]!;
        const c = mesh.pts[ic]!;
        const cx = (a[0] + b[0] + c[0]) / 3;
        const cy = (a[1] + b[1] + c[1]) / 3;
        if (Math.abs(orient(a, b, c)) > eps * size && insideRings(cx, cy, rings)) {
          target = [cx, cy];
          break;
        }
      }
    }
    if (!target) break;
    if (insertPoint(mesh, target, eps) < 0) break;
  }

  const tris: number[] = [];
  for (let t = 0; t < mesh.tris.length; t += 3) {
    const a = mesh.pts[mesh.tris[t]!]!;
    const b = mesh.pts[mesh.tris[t + 1]!]!;
    const c = mesh.pts[mesh.tris[t + 2]!]!;
    if (orient(a, b, c) <= 0) continue;
    const cx = (a[0] + b[0] + c[0]) / 3;
    const cy = (a[1] + b[1] + c[1]) / 3;
    if (!insideRings(cx, cy, rings)) continue;
    tris.push(mesh.tris[t]!, mesh.tris[t + 1]!, mesh.tris[t + 2]!);
  }
  if (tris.length === 0) return false;

  const seam = core < T * 1e-4;
  const zMid = (zFront + zBack) * 0.5;
  const nv = mesh.pts.length;
  const front = new Int32Array(nv);
  const back = new Int32Array(nv);
  const pos: number[] = [];
  const addV = (x: number, y: number, z: number) => {
    pos.push(x, y, z);
    return pos.length / 3 - 1;
  };
  for (let i = 0; i < nv; i++) {
    const [x, y] = mesh.pts[i]!;
    const z = isBoundary[i] ? core : height(distToSegs(x, y, segs));
    front[i] = addV(x, y, zMid + z);
    back[i] = isBoundary[i] && seam ? front[i]! : addV(x, y, zMid - z);
  }

  const faces: number[] = [];
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t]!;
    const b = tris[t + 1]!;
    const c = tris[t + 2]!;
    faces.push(front[a]!, front[b]!, front[c]!);
    faces.push(back[a]!, back[c]!, back[b]!);
  }

  if (!seam) {
    // Straight side wall on boundary edges bordering exactly one kept triangle.
    const dir = new Set<number>();
    for (let t = 0; t < tris.length; t += 3) {
      for (let e = 0; e < 3; e++) {
        dir.add(dkey(tris[t + e]!, tris[t + ((e + 1) % 3)]!));
      }
    }
    for (const k of dir) {
      const a = Math.floor(k / KEY_STRIDE);
      const b = k % KEY_STRIDE;
      if (!isBoundary[a] || !isBoundary[b]) continue;
      if (dir.has(dkey(b, a))) continue;
      // Boundary edge a->b keeps fill on its left, so the wall faces outward.
      faces.push(front[b]!, front[a]!, back[a]!, front[b]!, back[a]!, back[b]!);
    }
  }

  // Smooth vertex normals (area-weighted face normals), like Easy Draw's smooth shading.
  const vcount = pos.length / 3;
  const nrm = new Float64Array(vcount * 3);
  for (let f = 0; f < faces.length; f += 3) {
    const i0 = faces[f]! * 3;
    const i1 = faces[f + 1]! * 3;
    const i2 = faces[f + 2]! * 3;
    const ux = pos[i1]! - pos[i0]!;
    const uy = pos[i1 + 1]! - pos[i0 + 1]!;
    const uz = pos[i1 + 2]! - pos[i0 + 2]!;
    const vx = pos[i2]! - pos[i0]!;
    const vy = pos[i2 + 1]! - pos[i0 + 1]!;
    const vz = pos[i2 + 2]! - pos[i0 + 2]!;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    for (const i of [i0, i1, i2]) {
      nrm[i] = nrm[i]! + nx;
      nrm[i + 1] = nrm[i + 1]! + ny;
      nrm[i + 2] = nrm[i + 2]! + nz;
    }
  }

  const baseIdx = out.positions.length / 3;
  for (let i = 0; i < pos.length; i++) out.positions.push(pos[i]!);
  for (let i = 0; i < vcount; i++) {
    const x = nrm[i * 3]!;
    const y = nrm[i * 3 + 1]!;
    const z = nrm[i * 3 + 2]!;
    const l = Math.hypot(x, y, z) || 1;
    out.normals.push(x / l, y / l, z / l);
  }
  for (const f of faces) out.indices.push(baseIdx + f);
  return true;
}
