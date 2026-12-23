/**
 * Direct glTF 2.0 (.glb) 3D-to-2D vector projection importer for FlipCel.
 *
 * Uses watertight triangle-split projection:
 * - Evaluates node animations (STEP/LINEAR/CUBICSPLINE) and skeletal skins
 * - Clips front-facing triangles against the camera near plane
 * - Splits triangles crossing the shadow terminator (N . L = 0) using canonical
 *   edge ordering so adjacent triangles produce identical seam vertices
 * - Sorts back-to-front, merges non-occluded same-fill batches, dissolves
 *   interior shared edges, and paints solid fills into FlipCel's VectorMap
 *   (fills-only, zero strokes, zero cracks, zero shadow popping).
 */
import {
  PaintMode,
  TWIPS_PER_PX,
  VectorLayer,
  VectorMap,
} from "../vector/kernel";
import { encodeLayerContent } from "../vector/content";
import { normalizeHex, type Palette } from "../vector/palette";
import { darkenHex, randomFaceColor } from "./blender-projection-import";
import {
  parseGlb,
  type GlbAnimation,
  type GlbAnimationSampler,
  type GlbCamera,
  type GlbNode,
  type GlbScene,
} from "./glb-parser";

export type GlbColorMode = "materials" | "random";

export interface GlbImportOptions {
  /** Embedded camera index, or -1 for Auto Frame. */
  cameraIndex: number;
  /** Embedded animation index (>= 0), -2 for All Animations combined, or -1 for Static Pose. */
  animationIndex: number;
  /** Frames per second for animation sampling. */
  fps: number;
  /** 1-based inclusive start frame. */
  startFrame: number;
  /** 1-based inclusive end frame. */
  endFrame: number;
  /** Material baseColorFactor vs. stable random per object/material. */
  colorMode: GlbColorMode;
  /** Whether to split triangles along the N . L = 0 shadow terminator. */
  shadows: boolean;
  /** Embedded KHR_lights_punctual index, or -1 for Custom Directional Light. */
  lightIndex: number;
  /** Custom directional light azimuth in degrees (camera-relative; -35 = upper-left). */
  lightAzimuthDeg: number;
  /** Custom directional light elevation in degrees (camera-relative; 40 = above). */
  lightElevationDeg: number;
  /** Multiplier applied to RGB for shadowed regions (default 0.6). */
  shadowDarkenFactor: number;
  /** Optional custom camera override (used by 3D Stamp interactive viewport). */
  customCamera?: ResolvedCamera;
}

export const DEFAULT_GLB_IMPORT_OPTIONS: GlbImportOptions = {
  cameraIndex: -1,
  animationIndex: -1,
  fps: 24,
  startFrame: 1,
  endFrame: 1,
  colorMode: "materials",
  shadows: true,
  lightIndex: -1,
  lightAzimuthDeg: -35,
  lightElevationDeg: 40,
  shadowDarkenFactor: 0.6,
};

export interface BuiltGlbFrame {
  frameIndex: number;
  layer: VectorLayer | null;
  encodedJson: string | null;
  polygonCount: number;
  batchCount: number;
}

// ------------------------------------------------------------
// 4x4 Column-Major Matrix & Quaternion Math
// ------------------------------------------------------------

type Mat4 = Float64Array;

function mat4Identity(): Mat4 {
  const m = new Float64Array(16);
  m[0] = 1;
  m[5] = 1;
  m[10] = 1;
  m[15] = 1;
  return m;
}

function mat4FromTrs(
  t: readonly [number, number, number],
  q: readonly [number, number, number, number],
  s: readonly [number, number, number],
  out: Mat4 = new Float64Array(16),
): Mat4 {
  const x = q[0], y = q[1], z = q[2], w = q[3];
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const sx = s[0], sy = s[1], sz = s[2];

  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;

  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;

  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;

  out[12] = t[0];
  out[13] = t[1];
  out[14] = t[2];
  out[15] = 1;
  return out;
}

function mat4Multiply(a: ArrayLike<number>, b: ArrayLike<number>, out: Mat4 = new Float64Array(16)): Mat4 {
  const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
  const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
  const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
  const a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];

  for (let col = 0; col < 4; col++) {
    const o = col * 4;
    const b0 = b[o], b1 = b[o + 1], b2 = b[o + 2], b3 = b[o + 3];
    out[o] = a00 * b0 + a10 * b1 + a20 * b2 + a30 * b3;
    out[o + 1] = a01 * b0 + a11 * b1 + a21 * b2 + a31 * b3;
    out[o + 2] = a02 * b0 + a12 * b1 + a22 * b2 + a32 * b3;
    out[o + 3] = a03 * b0 + a13 * b1 + a23 * b2 + a33 * b3;
  }
  return out;
}

export function mat4Invert(a: ArrayLike<number>): Mat4 {
  const out = new Float64Array(16);
  const a00 = a[0], a01 = a[1], a02 = a[2], a03 = a[3];
  const a10 = a[4], a11 = a[5], a12 = a[6], a13 = a[7];
  const a20 = a[8], a21 = a[9], a22 = a[10], a23 = a[11];
  const a30 = a[12], a31 = a[13], a32 = a[14], a33 = a[15];

  const b00 = a00 * a11 - a01 * a10;
  const b01 = a00 * a12 - a02 * a10;
  const b02 = a00 * a13 - a03 * a10;
  const b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11;
  const b05 = a02 * a13 - a03 * a12;
  const b06 = a20 * a31 - a21 * a30;
  const b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30;
  const b09 = a21 * a32 - a22 * a31;
  const b10 = a21 * a33 - a23 * a31;
  const b11 = a22 * a33 - a23 * a32;

  let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  if (Math.abs(det) < 1e-12) return mat4Identity();
  det = 1 / det;

  out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
  out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
  out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
  out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
  out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
  out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
  out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
  out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
  out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
  out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
  out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
  out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
  out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
  out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
  out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
  out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
  return out;
}

/** Inverse-transpose of upper-left 3x3 (column-major 9 floats). */
function mat3NormalFromMat4(m: ArrayLike<number>): Float64Array {
  const a00 = m[0], a01 = m[1], a02 = m[2];
  const a10 = m[4], a11 = m[5], a12 = m[6];
  const a20 = m[8], a21 = m[9], a22 = m[10];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = a12 * a20 - a10 * a22;
  const c02 = a10 * a21 - a11 * a20;

  const c10 = a02 * a21 - a01 * a22;
  const c11 = a00 * a22 - a02 * a20;
  const c12 = a01 * a20 - a00 * a21;

  const c20 = a01 * a12 - a02 * a11;
  const c21 = a02 * a10 - a00 * a12;
  const c22 = a00 * a11 - a01 * a10;

  const det = a00 * c00 + a01 * c01 + a02 * c02;
  const out = new Float64Array(9);
  if (Math.abs(det) < 1e-12) {
    out[0] = 1;
    out[4] = 1;
    out[8] = 1;
    return out;
  }
  const inv = 1 / det;
  out[0] = c00 * inv;
  out[1] = c01 * inv;
  out[2] = c02 * inv;
  out[3] = c10 * inv;
  out[4] = c11 * inv;
  out[5] = c12 * inv;
  out[6] = c20 * inv;
  out[7] = c21 * inv;
  out[8] = c22 * inv;
  return out;
}

/** Camera world matrix at eye looking at target (glTF: camera looks down -Z, +Y up). */
export function mat4CameraWorld(
  eye: readonly [number, number, number],
  target: readonly [number, number, number],
): Mat4 {
  let zx = eye[0] - target[0];
  let zy = eye[1] - target[1];
  let zz = eye[2] - target[2];
  let zLen = Math.hypot(zx, zy, zz);
  if (zLen < 1e-8) {
    zx = 0; zy = 0; zz = 1; zLen = 1;
  }
  zx /= zLen; zy /= zLen; zz /= zLen;

  let upX = 0, upY = 1, upZ = 0;
  if (Math.abs(zy) > 0.99) {
    upX = 0; upY = 0; upZ = 1;
  }
  let xx = upY * zz - upZ * zy;
  let xy = upZ * zx - upX * zz;
  let xz = upX * zy - upY * zx;
  const xLen = Math.hypot(xx, xy, xz) || 1;
  xx /= xLen; xy /= xLen; xz /= xLen;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  const m = new Float64Array(16);
  m[0] = xx; m[1] = xy; m[2] = xz; m[3] = 0;
  m[4] = yx; m[5] = yy; m[6] = yz; m[7] = 0;
  m[8] = zx; m[9] = zy; m[10] = zz; m[11] = 0;
  m[12] = eye[0]; m[13] = eye[1]; m[14] = eye[2]; m[15] = 1;
  return m;
}

function quatNormalize(q: [number, number, number, number]): [number, number, number, number] {
  const len = Math.hypot(q[0], q[1], q[2], q[3]);
  if (len < 1e-12) return [0, 0, 0, 1];
  return [q[0] / len, q[1] / len, q[2] / len, q[3] / len];
}

function quatSlerp(
  ax: number, ay: number, az: number, aw: number,
  bx: number, by: number, bz: number, bw: number,
  t: number,
): [number, number, number, number] {
  let dot = ax * bx + ay * by + az * bz + aw * bw;
  if (dot < 0) {
    dot = -dot;
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  if (dot > 0.9995) {
    return quatNormalize([
      ax + t * (bx - ax),
      ay + t * (by - ay),
      az + t * (bz - az),
      aw + t * (bw - aw),
    ]);
  }
  const theta0 = Math.acos(Math.min(1, Math.max(-1, dot)));
  const sinTheta0 = Math.sin(theta0);
  const s0 = Math.sin((1 - t) * theta0) / sinTheta0;
  const s1 = Math.sin(t * theta0) / sinTheta0;
  return [
    s0 * ax + s1 * bx,
    s0 * ay + s1 * by,
    s0 * az + s1 * bz,
    s0 * aw + s1 * bw,
  ];
}

// ------------------------------------------------------------
// Animation & Scene Pose Evaluation
// ------------------------------------------------------------

function sampleSampler(
  sampler: GlbAnimationSampler,
  t: number,
  stride: 3 | 4,
  isQuat: boolean,
): number[] {
  const times = sampler.input;
  const values = sampler.output;
  const n = times.length;
  if (n === 0) return isQuat ? [0, 0, 0, 1] : [0, 0, 0];

  const isCubic = sampler.interpolation === "CUBICSPLINE";
  const readValue = (keyIdx: number): number[] => {
    const base = isCubic ? (keyIdx * 3 + 1) * stride : keyIdx * stride;
    const out: number[] = [];
    for (let c = 0; c < stride; c++) out.push(values[base + c] ?? 0);
    return isQuat ? quatNormalize(out as [number, number, number, number]) : out;
  };

  if (n === 1 || t <= times[0]) return readValue(0);
  if (t >= times[n - 1]) return readValue(n - 1);

  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const i0 = lo;
  const i1 = hi;
  if (sampler.interpolation === "STEP") return readValue(i0);

  const dt = times[i1] - times[i0];
  const u = dt > 1e-9 ? (t - times[i0]) / dt : 0;

  if (!isCubic) {
    const a = i0 * stride;
    const b = i1 * stride;
    if (isQuat) {
      return quatSlerp(
        values[a], values[a + 1], values[a + 2], values[a + 3],
        values[b], values[b + 1], values[b + 2], values[b + 3],
        u,
      );
    }
    return [
      values[a] + u * (values[b] - values[a]),
      values[a + 1] + u * (values[b + 1] - values[a + 1]),
      values[a + 2] + u * (values[b + 2] - values[a + 2]),
    ];
  }

  // CUBICSPLINE Hermite interpolation
  const u2 = u * u;
  const u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1;
  const h10 = u3 - 2 * u2 + u;
  const h01 = -2 * u3 + 3 * u2;
  const h11 = u3 - u2;

  const v0Base = (i0 * 3 + 1) * stride;
  const b0Base = (i0 * 3 + 2) * stride;
  const a1Base = (i1 * 3 + 0) * stride;
  const v1Base = (i1 * 3 + 1) * stride;

  const res: number[] = [];
  for (let c = 0; c < stride; c++) {
    res.push(
      h00 * values[v0Base + c] +
        h10 * dt * values[b0Base + c] +
        h01 * values[v1Base + c] +
        h11 * dt * values[a1Base + c],
    );
  }
  return isQuat ? quatNormalize(res as [number, number, number, number]) : res;
}

export interface EvaluatedPose {
  worldMatrices: Mat4[];
  jointMatricesBySkin: Map<number, Mat4[]>;
}

export function evaluateScenePose(
  scene: GlbScene,
  animations: readonly GlbAnimation[],
  t: number,
): EvaluatedPose {
  const nodeCount = scene.nodes.length;
  const localMatrices: Mat4[] = new Array(nodeCount);

  const animT = new Map<number, [number, number, number]>();
  const animR = new Map<number, [number, number, number, number]>();
  const animS = new Map<number, [number, number, number]>();

  for (const animation of animations) {
    for (const ch of animation.channels) {
      const sampler = animation.samplers[ch.samplerIndex];
      if (!sampler) continue;
      if (ch.path === "translation") {
        const v = sampleSampler(sampler, t, 3, false);
        animT.set(ch.targetNode, [v[0], v[1], v[2]]);
      } else if (ch.path === "rotation") {
        const v = sampleSampler(sampler, t, 4, true);
        animR.set(ch.targetNode, [v[0], v[1], v[2], v[3]]);
      } else if (ch.path === "scale") {
        const v = sampleSampler(sampler, t, 3, false);
        animS.set(ch.targetNode, [v[0], v[1], v[2]]);
      }
    }
  }

  for (let i = 0; i < nodeCount; i++) {
    const node: GlbNode = scene.nodes[i];
    const hasAnim = animT.has(i) || animR.has(i) || animS.has(i);
    if (node.matrix && !hasAnim) {
      localMatrices[i] = new Float64Array(node.matrix);
    } else {
      const tr = animT.get(i) ?? node.translation;
      const ro = animR.get(i) ?? node.rotation;
      const sc = animS.get(i) ?? node.scale;
      localMatrices[i] = mat4FromTrs(tr, ro, sc);
    }
  }

  const worldMatrices: Mat4[] = new Array(nodeCount);
  const visited = new Uint8Array(nodeCount);

  const traverse = (idx: number, parentWorld: Mat4 | null) => {
    if (visited[idx]) return;
    visited[idx] = 1;
    const world = parentWorld
      ? mat4Multiply(parentWorld, localMatrices[idx])
      : new Float64Array(localMatrices[idx]);
    worldMatrices[idx] = world;
    for (const child of scene.nodes[idx].children) {
      traverse(child, world);
    }
  };

  for (const root of scene.rootNodes) {
    traverse(root, null);
  }
  for (let i = 0; i < nodeCount; i++) {
    if (!visited[i]) traverse(i, null);
  }

  const jointMatricesBySkin = new Map<number, Mat4[]>();
  for (const skin of scene.skins) {
    const mats: Mat4[] = new Array(skin.joints.length);
    for (let j = 0; j < skin.joints.length; j++) {
      const jNode = skin.joints[j];
      const ibm = skin.inverseBindMatrices.subarray(j * 16, j * 16 + 16);
      mats[j] = mat4Multiply(worldMatrices[jNode] ?? mat4Identity(), ibm);
    }
    jointMatricesBySkin.set(skin.index, mats);
  }

  return { worldMatrices, jointMatricesBySkin };
}

// ------------------------------------------------------------
// Camera & Light Resolution
// ------------------------------------------------------------

export interface ResolvedCamera {
  type: "perspective" | "orthographic";
  worldMatrix: Mat4;
  viewMatrix: Mat4;
  yfov: number;
  znear: number;
  xmag: number;
  ymag: number;
}

export function computeSceneBounds(
  scene: GlbScene,
  animations: readonly GlbAnimation[] = [],
  t = 0,
): { center: [number, number, number]; radius: number } {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const pose = evaluateScenePose(scene, animations, t);
  for (const node of scene.nodes) {
    if (node.mesh === null) continue;
    const mesh = scene.meshes[node.mesh];
    if (!mesh) continue;
    const world = pose.worldMatrices[node.index];
    const skinMats = node.skin !== null ? pose.jointMatricesBySkin.get(node.skin) ?? null : null;
    for (const prim of mesh.primitives) {
      const pos = prim.positions;
      const vCount = Math.floor(pos.length / 3);
      const step = vCount > 2000 ? Math.floor(vCount / 500) : 1;
      for (let v = 0; v < vCount; v += step) {
        const px = pos[v * 3];
        const py = pos[v * 3 + 1];
        const pz = pos[v * 3 + 2];
        let wx: number, wy: number, wz: number;
        if (skinMats && prim.joints && prim.weights) {
          wx = 0; wy = 0; wz = 0;
          for (let k = 0; k < 4; k++) {
            const w = prim.weights[v * 4 + k];
            if (w === 0) continue;
            const jm = skinMats[prim.joints[v * 4 + k]];
            if (!jm) continue;
            wx += w * (jm[0] * px + jm[4] * py + jm[8] * pz + jm[12]);
            wy += w * (jm[1] * px + jm[5] * py + jm[9] * pz + jm[13]);
            wz += w * (jm[2] * px + jm[6] * py + jm[10] * pz + jm[14]);
          }
        } else {
          wx = world[0] * px + world[4] * py + world[8] * pz + world[12];
          wy = world[1] * px + world[5] * py + world[9] * pz + world[13];
          wz = world[2] * px + world[6] * py + world[10] * pz + world[14];
        }
        if (wx < minX) minX = wx;
        if (wy < minY) minY = wy;
        if (wz < minZ) minZ = wz;
        if (wx > maxX) maxX = wx;
        if (wy > maxY) maxY = wy;
        if (wz > maxZ) maxZ = wz;
      }
    }
  }
  if (!Number.isFinite(minX)) {
    return { center: [0, 0, 0], radius: 1 };
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const radius = Math.max(0.05, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5);
  return { center: [cx, cy, cz], radius };
}

export function computeAutoFrameCamera(
  scene: GlbScene,
  animations: readonly GlbAnimation[],
  tStart: number,
  tEnd: number,
  stageW: number,
  stageH: number,
): ResolvedCamera {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  const sampleCount = animations.length > 0 && tEnd > tStart ? 5 : 1;
  for (let s = 0; s < sampleCount; s++) {
    const t =
      sampleCount === 1
        ? tStart
        : tStart + ((tEnd - tStart) * s) / (sampleCount - 1);
    const pose = evaluateScenePose(scene, animations, t);
    for (const node of scene.nodes) {
      if (node.mesh === null) continue;
      const mesh = scene.meshes[node.mesh];
      if (!mesh) continue;
      const world = pose.worldMatrices[node.index];
      const skinMats = node.skin !== null ? pose.jointMatricesBySkin.get(node.skin) ?? null : null;

      for (const prim of mesh.primitives) {
        const pos = prim.positions;
        const vCount = Math.floor(pos.length / 3);
        const step = vCount > 2000 ? Math.floor(vCount / 500) : 1;
        for (let v = 0; v < vCount; v += step) {
          const px = pos[v * 3];
          const py = pos[v * 3 + 1];
          const pz = pos[v * 3 + 2];
          let wx: number, wy: number, wz: number;
          if (skinMats && prim.joints && prim.weights) {
            wx = 0; wy = 0; wz = 0;
            for (let k = 0; k < 4; k++) {
              const w = prim.weights[v * 4 + k];
              if (w === 0) continue;
              const jm = skinMats[prim.joints[v * 4 + k]];
              if (!jm) continue;
              wx += w * (jm[0] * px + jm[4] * py + jm[8] * pz + jm[12]);
              wy += w * (jm[1] * px + jm[5] * py + jm[9] * pz + jm[13]);
              wz += w * (jm[2] * px + jm[6] * py + jm[10] * pz + jm[14]);
            }
          } else {
            wx = world[0] * px + world[4] * py + world[8] * pz + world[12];
            wy = world[1] * px + world[5] * py + world[9] * pz + world[13];
            wz = world[2] * px + world[6] * py + world[10] * pz + world[14];
          }
          if (wx < minX) minX = wx;
          if (wy < minY) minY = wy;
          if (wz < minZ) minZ = wz;
          if (wx > maxX) maxX = wx;
          if (wy > maxY) maxY = wy;
          if (wz > maxZ) maxZ = wz;
        }
      }
    }
  }

  if (!Number.isFinite(minX)) {
    minX = -1; minY = -1; minZ = -1;
    maxX = 1; maxY = 1; maxZ = 1;
  }

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const radius = Math.max(0.05, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5);

  const yfov = (38 * Math.PI) / 180;
  const aspect = Math.max(0.1, stageW / Math.max(1, stageH));
  const halfFovV = yfov * 0.5;
  const halfFovH = Math.atan(Math.tan(halfFovV) * aspect);
  const minHalfFov = Math.min(halfFovV, halfFovH);
  const dist = (radius / Math.sin(minHalfFov)) * 1.15;

  const az = (28 * Math.PI) / 180;
  const el = (18 * Math.PI) / 180;
  const eye: [number, number, number] = [
    cx + dist * Math.sin(az) * Math.cos(el),
    cy + dist * Math.sin(el),
    cz + dist * Math.cos(az) * Math.cos(el),
  ];

  const worldMatrix = mat4CameraWorld(eye, [cx, cy, cz]);
  const viewMatrix = mat4Invert(worldMatrix);
  return {
    type: "perspective",
    worldMatrix,
    viewMatrix,
    yfov,
    znear: Math.max(0.01, dist - radius * 3),
    xmag: 1,
    ymag: 1,
  };
}

export function resolveEmbeddedCamera(
  cam: GlbCamera,
  pose: EvaluatedPose,
): ResolvedCamera {
  const worldMatrix = pose.worldMatrices[cam.nodeIndex] ?? mat4Identity();
  const viewMatrix = mat4Invert(worldMatrix);
  return {
    type: cam.type,
    worldMatrix,
    viewMatrix,
    yfov: cam.yfov,
    znear: Math.max(1e-4, cam.znear),
    xmag: cam.xmag,
    ymag: cam.ymag,
  };
}

interface ResolvedLight {
  isPoint: boolean;
  /** World-space position (if point/spot) or unit vector TOWARD light (if directional). */
  x: number;
  y: number;
  z: number;
}

function resolveLight(
  scene: GlbScene,
  pose: EvaluatedPose,
  camWorld: Mat4,
  options: GlbImportOptions,
): ResolvedLight {
  if (options.lightIndex >= 0 && options.lightIndex < scene.lights.length) {
    const light = scene.lights[options.lightIndex];
    const m = pose.worldMatrices[light.nodeIndex] ?? mat4Identity();
    if (light.type === "directional") {
      // glTF directional lights shine along local -Z, so vector TOWARD light is +Z column
      const lx = m[8], ly = m[9], lz = m[10];
      const len = Math.hypot(lx, ly, lz) || 1;
      return { isPoint: false, x: lx / len, y: ly / len, z: lz / len };
    }
    return { isPoint: true, x: m[12], y: m[13], z: m[14] };
  }

  // Custom directional light specified in camera-relative azimuth/elevation
  const az = (options.lightAzimuthDeg * Math.PI) / 180;
  const el = (options.lightElevationDeg * Math.PI) / 180;
  const cx = Math.sin(az) * Math.cos(el);
  const cy = Math.sin(el);
  const cz = Math.cos(az) * Math.cos(el);
  const wx = camWorld[0] * cx + camWorld[4] * cy + camWorld[8] * cz;
  const wy = camWorld[1] * cx + camWorld[5] * cy + camWorld[9] * cz;
  const wz = camWorld[2] * cx + camWorld[6] * cy + camWorld[10] * cz;
  const len = Math.hypot(wx, wy, wz) || 1;
  return { isPoint: false, x: wx / len, y: wy / len, z: wz / len };
}

// ------------------------------------------------------------
// Vertex Clipping, Shadow Terminator Split, & 2D Stage Clipping
// ------------------------------------------------------------

interface ShadeVert {
  wx: number;
  wy: number;
  wz: number;
  vx: number;
  vy: number;
  vz: number;
  d: number; // N . L
}

function lerpVert(a: ShadeVert, b: ShadeVert, t: number): ShadeVert {
  return {
    wx: a.wx + (b.wx - a.wx) * t,
    wy: a.wy + (b.wy - a.wy) * t,
    wz: a.wz + (b.wz - a.wz) * t,
    vx: a.vx + (b.vx - a.vx) * t,
    vy: a.vy + (b.vy - a.vy) * t,
    vz: a.vz + (b.vz - a.vz) * t,
    d: a.d + (b.d - a.d) * t,
  };
}

/**
 * Compute exact zero-crossing of N . L along edge (a, b) with canonical
 * lexicographic ordering so adjacent triangles compute the bit-identical point.
 */
function intersectTerminatorEdge(a: ShadeVert, b: ShadeVert): ShadeVert {
  let lo = a;
  let hi = b;
  if (
    a.wx > b.wx ||
    (a.wx === b.wx && (a.wy > b.wy || (a.wy === b.wy && a.wz > b.wz)))
  ) {
    lo = b;
    hi = a;
  }
  const denom = lo.d - hi.d;
  const t = Math.abs(denom) > 1e-12 ? Math.max(0, Math.min(1, lo.d / denom)) : 0.5;
  return {
    wx: lo.wx + (hi.wx - lo.wx) * t,
    wy: lo.wy + (hi.wy - lo.wy) * t,
    wz: lo.wz + (hi.wz - lo.wz) * t,
    vx: lo.vx + (hi.vx - lo.vx) * t,
    vy: lo.vy + (hi.vy - lo.vy) * t,
    vz: lo.vz + (hi.vz - lo.vz) * t,
    d: 0,
  };
}

/** Clip a 3D triangle against the camera near plane (vz <= -znear). */
function clipTriangleNearPlane(
  v0: ShadeVert,
  v1: ShadeVert,
  v2: ShadeVert,
  znear: number,
): ShadeVert[] {
  const limit = -znear;
  const input = [v0, v1, v2];
  const out: ShadeVert[] = [];
  for (let i = 0; i < 3; i++) {
    const cur = input[i];
    const next = input[(i + 1) % 3];
    const curIn = cur.vz <= limit;
    const nextIn = next.vz <= limit;
    if (curIn) out.push(cur);
    if (curIn !== nextIn) {
      const denom = next.vz - cur.vz;
      const t = Math.abs(denom) > 1e-12 ? (limit - cur.vz) / denom : 0;
      out.push(lerpVert(cur, next, t));
    }
  }
  return out;
}

/** Clip a convex 3D polygon by d >= 0 (keepLit=true) or d <= 0 (keepLit=false). */
function splitPolygonByTerminator(
  poly: ShadeVert[],
  keepLit: boolean,
): ShadeVert[] {
  const out: ShadeVert[] = [];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const cur = poly[i];
    const next = poly[(i + 1) % n];
    const curIn = keepLit ? cur.d >= 0 : cur.d <= 0;
    const nextIn = keepLit ? next.d >= 0 : next.d <= 0;
    if (curIn) out.push(cur);
    if (curIn !== nextIn) {
      if (cur.d !== 0 && next.d !== 0) {
        out.push(intersectTerminatorEdge(cur, next));
      }
    }
  }
  return out;
}

type Pt2 = [number, number];

/** Sutherland-Hodgman 2D polygon clip against axis-aligned rect [0, 0, maxX, maxY]. */
function clipPolyToRect(pts: Pt2[], maxX: number, maxY: number): Pt2[] {
  let poly = pts;
  const clipEdge = (
    input: Pt2[],
    inside: (p: Pt2) => boolean,
    intersect: (a: Pt2, b: Pt2) => Pt2,
  ): Pt2[] => {
    if (input.length === 0) return input;
    const out: Pt2[] = [];
    for (let i = 0; i < input.length; i++) {
      const a = input[i];
      const b = input[(i + 1) % input.length];
      const aIn = inside(a);
      const bIn = inside(b);
      if (aIn) out.push(a);
      if (aIn !== bIn) out.push(intersect(a, b));
    }
    return out;
  };

  poly = clipEdge(
    poly,
    (p) => p[0] >= 0,
    (a, b) => {
      const t = (0 - a[0]) / (b[0] - a[0]);
      return [0, a[1] + t * (b[1] - a[1])];
    },
  );
  poly = clipEdge(
    poly,
    (p) => p[0] <= maxX,
    (a, b) => {
      const t = (maxX - a[0]) / (b[0] - a[0]);
      return [maxX, a[1] + t * (b[1] - a[1])];
    },
  );
  poly = clipEdge(
    poly,
    (p) => p[1] >= 0,
    (a, b) => {
      const t = (0 - a[1]) / (b[1] - a[1]);
      return [a[0] + t * (b[0] - a[0]), 0];
    },
  );
  poly = clipEdge(
    poly,
    (p) => p[1] <= maxY,
    (a, b) => {
      const t = (maxY - a[1]) / (b[1] - a[1]);
      return [a[0] + t * (b[0] - a[0]), maxY];
    },
  );
  return poly;
}

function signedArea2(pts: readonly Pt2[]): number {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area * 0.5;
}

// ------------------------------------------------------------
// Batch Boundary Dissolution & Ring Packing
// ------------------------------------------------------------

interface ProjectedPoly {
  pts: Pt2[]; // Integer twips, CCW (positive signed area)
  fillId: number;
  zMean: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface PaintBatch {
  fillId: number;
  polys: ProjectedPoly[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function aabbOverlaps(
  ax0: number, ay0: number, ax1: number, ay1: number,
  bx0: number, by0: number, bx1: number, by1: number,
): boolean {
  return ax0 < bx1 && ax1 > bx0 && ay0 < by1 && ay1 > by0;
}

/**
 * Dissolve interior shared directed edges (a -> b) + (b -> a) across a batch
 * of same-fill polygons, trace remaining boundary loops, and drop collinear
 * intermediate points.
 */
function dissolveBatchToRings(polys: readonly ProjectedPoly[]): Pt2[][] {
  if (polys.length === 1) return [polys[0].pts];

  const edgeCounts = new Map<string, number>();
  const vertCoords = new Map<string, Pt2>();

  const vKey = (x: number, y: number): string => x + "," + y;

  for (const poly of polys) {
    const pts = poly.pts;
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % n];
      if (a[0] === b[0] && a[1] === b[1]) continue;
      const ak = vKey(a[0], a[1]);
      const bk = vKey(b[0], b[1]);
      if (!vertCoords.has(ak)) vertCoords.set(ak, a);
      if (!vertCoords.has(bk)) vertCoords.set(bk, b);

      const revKey = bk + ">" + ak;
      const revCount = edgeCounts.get(revKey) ?? 0;
      if (revCount > 0) {
        if (revCount === 1) edgeCounts.delete(revKey);
        else edgeCounts.set(revKey, revCount - 1);
      } else {
        const fwdKey = ak + ">" + bk;
        edgeCounts.set(fwdKey, (edgeCounts.get(fwdKey) ?? 0) + 1);
      }
    }
  }

  if (edgeCounts.size === 0) return [];

  const outgoing = new Map<string, string[]>();
  for (const [ek, count] of edgeCounts) {
    const sep = ek.indexOf(">");
    const ak = ek.slice(0, sep);
    const bk = ek.slice(sep + 1);
    let list = outgoing.get(ak);
    if (!list) {
      list = [];
      outgoing.set(ak, list);
    }
    for (let c = 0; c < count; c++) list.push(bk);
  }

  const loops: Pt2[][] = [];
  for (const [startKey, startList] of outgoing) {
    while (startList.length > 0) {
      const nextKey = startList.pop()!;
      const rawLoop: Pt2[] = [vertCoords.get(startKey)!, vertCoords.get(nextKey)!];
      let curKey = nextKey;
      let prevPt = rawLoop[0];
      let curPt = rawLoop[1];
      let guard = 0;
      const maxSteps = edgeCounts.size + 4;

      while (curKey !== startKey && guard++ < maxSteps) {
        const nextList = outgoing.get(curKey);
        if (!nextList || nextList.length === 0) break;
        let pickIdx = nextList.length - 1;
        if (nextList.length > 1) {
          const inAngle = Math.atan2(curPt[1] - prevPt[1], curPt[0] - prevPt[0]);
          let bestTurn = Infinity;
          for (let j = 0; j < nextList.length; j++) {
            const cand = vertCoords.get(nextList[j])!;
            const outAngle = Math.atan2(cand[1] - curPt[1], cand[0] - curPt[0]);
            let turn = outAngle - inAngle;
            while (turn <= -Math.PI) turn += Math.PI * 2;
            while (turn > Math.PI) turn -= Math.PI * 2;
            if (turn < bestTurn) {
              bestTurn = turn;
              pickIdx = j;
            }
          }
        }
        const chosen = nextList.splice(pickIdx, 1)[0];
        prevPt = curPt;
        curPt = vertCoords.get(chosen)!;
        curKey = chosen;
        if (curKey !== startKey) rawLoop.push(curPt);
      }

      if (curKey === startKey && rawLoop.length >= 3) {
        const simplified: Pt2[] = [];
        const m = rawLoop.length;
        for (let i = 0; i < m; i++) {
          const p0 = rawLoop[(i - 1 + m) % m];
          const p1 = rawLoop[i];
          const p2 = rawLoop[(i + 1) % m];
          const cross =
            (p1[0] - p0[0]) * (p2[1] - p1[1]) - (p1[1] - p0[1]) * (p2[0] - p1[0]);
          if (cross !== 0) simplified.push(p1);
        }
        if (simplified.length >= 3 && Math.abs(signedArea2(simplified)) >= 2) {
          loops.push(simplified);
        }
      }
    }
  }

  return loops;
}

function packTwipRings(rings: readonly Pt2[][]): Int32Array {
  let len = 1;
  for (const r of rings) len += 3 + r.length * 7;
  const out = new Int32Array(len);
  let i = 0;
  out[i++] = rings.length;
  for (const pts of rings) {
    out[i++] = pts.length;
    out[i++] = pts[0][0];
    out[i++] = pts[0][1];
    for (let k = 0; k < pts.length; k++) {
      const next = pts[(k + 1) % pts.length];
      out[i++] = 0;
      out[i++] = 0;
      out[i++] = 0;
      out[i++] = 0;
      out[i++] = 0;
      out[i++] = next[0];
      out[i++] = next[1];
    }
  }
  return out;
}


// ------------------------------------------------------------
// Enclosed-hole repair
// ------------------------------------------------------------
//
// The kernel overlay snap-rounds near-miss crossings. When edges of already
// painted geometry pass within a twip of each other, the graze can leave a
// 1-twip sliver edge between two almost-coincident vertices. A later paint
// whose boundary crosses that sliver can make the kernel label a face that
// lies OUTSIDE the painted polygon as empty, punching a hole into geometry
// that was already filled (Suzanne: a lit triangle between the brows vanishes
// when a small shadow triangle is painted afterwards). Painting polygon by
// polygon shows the same hole, so batch dissolving is not the cause, and
// deleting the sliver edges is unsafe because it can relabel large areas.
//
// Every enclosed empty face appears as an inner ring of a filled region in
// regions(). After painting, find inner rings that enclose empty space and
// refill each empty face with the fill of the front-most projected polygon
// covering it. A genuine opening in the model (a hole you can see through) is
// not covered by any projected polygon and stays empty; only when no polygon
// covers the spot but projected geometry passes within a couple of twips (a
// crack along a shared edge) is the surrounding fill used instead.

type PxPt = { x: number; y: number };

function pointInRingPx(pts: readonly PxPt[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInPolyTwips(pts: readonly Pt2[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i];
    const b = pts[j];
    if ((a[1] > y) !== (b[1] > y) && x < ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0]) {
      inside = !inside;
    }
  }
  return inside;
}

function distToPolyEdgesTwips(pts: readonly Pt2[], x: number, y: number): number {
  let best = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const vx = b[0] - a[0];
    const vy = b[1] - a[1];
    const len2 = vx * vx + vy * vy;
    let t = len2 > 0 ? ((x - a[0]) * vx + (y - a[1]) * vy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    best = Math.min(best, Math.hypot(x - a[0] - t * vx, y - a[1] - t * vy));
  }
  return best;
}

/** Points just inside a ring, stepped along both sides of every edge. */
function innerRingProbes(pts: readonly PxPt[]): PxPt[] {
  const probes: PxPt[] = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-9) continue;
    for (const t of [0.5, 0.25, 0.75]) {
      const mx = a.x + dx * t;
      const my = a.y + dy * t;
      for (const side of [1, -1]) {
        for (const off of [0.02, 0.06, 0.15, 0.4]) {
          const x = mx - (side * dy * off) / len;
          const y = my + (side * dx * off) / len;
          if (pointInRingPx(pts, x, y)) probes.push({ x, y });
        }
      }
    }
  }
  return probes;
}

function surroundingFill(layer: VectorLayer, p: PxPt): number {
  const votes = new Map<number, number>();
  for (let d = 0; d < 16; d++) {
    const ang = (d * Math.PI) / 8;
    for (let r = 0.05; r < 3; r += 0.05) {
      const f = layer.faceAt({ x: p.x + Math.cos(ang) * r, y: p.y + Math.sin(ang) * r });
      if (f !== 0) {
        votes.set(f, (votes.get(f) ?? 0) + 1);
        break;
      }
    }
  }
  let best = 0;
  let bestVotes = 0;
  for (const [f, v] of votes) {
    if (v > bestVotes) {
      bestVotes = v;
      best = f;
    }
  }
  return best;
}

const CRACK_EDGE_TWIPS = 3;

function repairEnclosedHoles(layer: VectorLayer, polys: readonly ProjectedPoly[]): number {
  let repaired = 0;
  for (let pass = 0; pass < 6; pass++) {
    const ringProbes: PxPt[][] = [];
    for (const region of layer.regions()) {
      region.rings.forEach((ring, k) => {
        if (k === 0) return;
        const pts: PxPt[] = [ring.start, ...ring.segs.map((seg) => seg.to)];
        if (pts.length >= 3) ringProbes.push(innerRingProbes(pts));
      });
    }
    let changed = false;
    for (const probes of ringProbes) {
      for (const p of probes) {
        if (layer.faceAt(p) !== 0) continue;
        const tx = Math.round(p.x * TWIPS_PER_PX);
        const ty = Math.round(p.y * TWIPS_PER_PX);
        let top: ProjectedPoly | null = null;
        let nearEdge = Infinity;
        for (const poly of polys) {
          if (pointInPolyTwips(poly.pts, tx, ty)) {
            if (!top || poly.zMean > top.zMean) top = poly;
          } else {
            nearEdge = Math.min(nearEdge, distToPolyEdgesTwips(poly.pts, tx, ty));
          }
        }
        let fill = top ? top.fillId : 0;
        if (!fill && nearEdge <= CRACK_EDGE_TWIPS) fill = surroundingFill(layer, p);
        if (fill && layer.fillAt(p, fill)) {
          repaired++;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  return repaired;
}

// ------------------------------------------------------------
// Palette & Color Assignment
// ------------------------------------------------------------

class GlbColorAssigner {
  private readonly palette: Palette;
  private readonly mode: GlbColorMode;
  private readonly shadowDarkenFactor: number;
  private readonly scene: GlbScene;
  private readonly seedHue: number;
  private readonly baseFillByKey = new Map<string, number>();
  private readonly shadowFillByKey = new Map<string, number>();
  private randomCount = 0;

  constructor(
    scene: GlbScene,
    palette: Palette,
    mode: GlbColorMode,
    shadowDarkenFactor: number,
    seedHue = 18,
  ) {
    this.scene = scene;
    this.palette = palette;
    this.mode = mode;
    this.shadowDarkenFactor = shadowDarkenFactor;
    this.seedHue = seedHue;
  }

  fillFor(nodeIndex: number, materialIndex: number, isShadow: boolean): number {
    const key =
      this.mode === "materials"
        ? materialIndex >= 0
          ? "m:" + materialIndex
          : "n:" + nodeIndex
        : "n:" + nodeIndex + ":m:" + materialIndex;

    let baseFill = this.baseFillByKey.get(key);
    if (baseFill === undefined) {
      let hex: string;
      if (this.mode === "materials" && materialIndex >= 0 && this.scene.materials[materialIndex]) {
        hex = normalizeHex(this.scene.materials[materialIndex].color);
      } else if (this.mode === "materials") {
        hex = "#cccccc";
      } else {
        hex = randomFaceColor(this.randomCount++, this.seedHue);
      }
      baseFill = this.palette.fillFor(hex);
      this.baseFillByKey.set(key, baseFill);
    }

    if (!isShadow) return baseFill;

    let shadowFill = this.shadowFillByKey.get(key);
    if (shadowFill === undefined) {
      const baseHex = this.palette.colorOf(baseFill) ?? "#cccccc";
      const darkHex = darkenHex(baseHex, this.shadowDarkenFactor);
      shadowFill = this.palette.fillFor(darkHex);
      this.shadowFillByKey.set(key, shadowFill);
    }
    return shadowFill;
  }
}

// ------------------------------------------------------------
// Main Frame Projection & Painting Pipeline
// ------------------------------------------------------------

export function buildGlbFrames(
  sceneOrBuffer: GlbScene | ArrayBuffer | Uint8Array,
  stagePx: { width: number; height: number },
  palette: Palette,
  rawOptions: Partial<GlbImportOptions> = {},
): BuiltGlbFrame[] {
  const scene =
    sceneOrBuffer instanceof ArrayBuffer || sceneOrBuffer instanceof Uint8Array
      ? parseGlb(sceneOrBuffer)
      : sceneOrBuffer;

  const options: GlbImportOptions = {
    ...DEFAULT_GLB_IMPORT_OPTIONS,
    ...rawOptions,
  };

  const fps = Math.max(1, Math.min(120, Math.round(options.fps || 24)));
  const animations: GlbAnimation[] =
    options.animationIndex === -2
      ? scene.animations
      : options.animationIndex >= 0 && options.animationIndex < scene.animations.length
        ? [scene.animations[options.animationIndex]]
        : [];

  const startFrame = Math.max(1, Math.round(options.startFrame || 1));
  const endFrame =
    animations.length > 0
      ? Math.max(startFrame, Math.round(options.endFrame || startFrame))
      : startFrame;
  const frameCount = endFrame - startFrame + 1;

  const stageW = Math.max(1, stagePx.width);
  const stageH = Math.max(1, stagePx.height);
  const stageWT = Math.round(stageW * TWIPS_PER_PX);
  const stageHT = Math.round(stageH * TWIPS_PER_PX);
  const stageAspect = stageW / stageH;

  const tStart = (startFrame - 1) / fps;
  const tEnd = (endFrame - 1) / fps;

  const useEmbeddedCamera =
    !options.customCamera &&
    options.cameraIndex >= 0 &&
    options.cameraIndex < scene.cameras.length;
  const autoCamera =
    options.customCamera || useEmbeddedCamera
      ? null
      : computeAutoFrameCamera(scene, animations, tStart, tEnd, stageW, stageH);

  const colorAssigner = new GlbColorAssigner(
    scene,
    palette,
    options.colorMode,
    options.shadowDarkenFactor,
  );

  const built: BuiltGlbFrame[] = [];

  for (let fi = 0; fi < frameCount; fi++) {
    const t = animations.length > 0 ? (startFrame - 1 + fi) / fps : 0;
    const pose = evaluateScenePose(scene, animations, t);
    const cam = options.customCamera
      ? options.customCamera
      : useEmbeddedCamera
        ? resolveEmbeddedCamera(scene.cameras[options.cameraIndex], pose)
        : autoCamera!;
    const light = resolveLight(scene, pose, cam.worldMatrix, options);

    const view = cam.viewMatrix;
    const isOrtho = cam.type === "orthographic";
    const fY = isOrtho ? 1 / Math.max(1e-6, cam.ymag) : 1 / Math.tan(cam.yfov * 0.5);
    const fX = fY / stageAspect;

    const projected: ProjectedPoly[] = [];

    const emitProjectedPoly = (verts: ShadeVert[], fillId: number) => {
      if (verts.length < 3) return;
      const pts2: Pt2[] = [];
      let zSum = 0;
      for (const v of verts) {
        zSum += v.vz;
        let ndcX: number;
        let ndcY: number;
        if (isOrtho) {
          ndcX = v.vx * fX;
          ndcY = v.vy * fY;
        } else {
          const invZ = 1 / Math.max(1e-6, -v.vz);
          ndcX = v.vx * fX * invZ;
          ndcY = v.vy * fY * invZ;
        }
        pts2.push([
          (ndcX * 0.5 + 0.5) * stageWT,
          (0.5 - ndcY * 0.5) * stageHT,
        ]);
      }

      const clipped = clipPolyToRect(pts2, stageWT, stageHT);
      if (clipped.length < 3) return;

      const intPts: Pt2[] = [];
      for (const p of clipped) {
        const rx = Math.round(p[0]);
        const ry = Math.round(p[1]);
        const prev = intPts[intPts.length - 1];
        if (!prev || prev[0] !== rx || prev[1] !== ry) {
          intPts.push([rx, ry]);
        }
      }
      if (
        intPts.length >= 2 &&
        intPts[0][0] === intPts[intPts.length - 1][0] &&
        intPts[0][1] === intPts[intPts.length - 1][1]
      ) {
        intPts.pop();
      }
      if (intPts.length < 3) return;

      const area = signedArea2(intPts);
      if (Math.abs(area) < 2) return;
      if (area < 0) intPts.reverse();

      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of intPts) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }

      projected.push({
        pts: intPts,
        fillId,
        zMean: zSum / verts.length,
        minX,
        minY,
        maxX,
        maxY,
      });
    };

    for (const node of scene.nodes) {
      if (node.mesh === null) continue;
      const mesh = scene.meshes[node.mesh];
      if (!mesh) continue;

      const world = pose.worldMatrices[node.index];
      const normMat = mat3NormalFromMat4(world);
      const skinMats =
        node.skin !== null ? pose.jointMatricesBySkin.get(node.skin) ?? null : null;

      for (const prim of mesh.primitives) {
        const pos = prim.positions;
        const norm = prim.normals;
        const idx = prim.indices;
        const vCount = Math.floor(pos.length / 3);
        const triCount = Math.floor(idx.length / 3);
        if (triCount === 0) continue;

        const mat = prim.material >= 0 ? scene.materials[prim.material] : null;
        const doubleSided = mat ? mat.doubleSided : false;

        const worldPos = new Float64Array(vCount * 3);
        const viewPos = new Float64Array(vCount * 3);
        const worldNorm = norm ? new Float64Array(vCount * 3) : null;

        const isSkinned = Boolean(skinMats && prim.joints && prim.weights);

        for (let v = 0; v < vCount; v++) {
          const px = pos[v * 3];
          const py = pos[v * 3 + 1];
          const pz = pos[v * 3 + 2];
          let wx: number, wy: number, wz: number;
          let wnx = 0, wny = 0, wnz = 0;

          if (isSkinned) {
            wx = 0; wy = 0; wz = 0;
            const nx = norm ? norm[v * 3] : 0;
            const ny = norm ? norm[v * 3 + 1] : 0;
            const nz = norm ? norm[v * 3 + 2] : 0;
            for (let k = 0; k < 4; k++) {
              const w = prim.weights![v * 4 + k];
              if (w === 0) continue;
              const jm = skinMats![prim.joints![v * 4 + k]];
              if (!jm) continue;
              wx += w * (jm[0] * px + jm[4] * py + jm[8] * pz + jm[12]);
              wy += w * (jm[1] * px + jm[5] * py + jm[9] * pz + jm[13]);
              wz += w * (jm[2] * px + jm[6] * py + jm[10] * pz + jm[14]);
              if (norm) {
                wnx += w * (jm[0] * nx + jm[4] * ny + jm[8] * nz);
                wny += w * (jm[1] * nx + jm[5] * ny + jm[9] * nz);
                wnz += w * (jm[2] * nx + jm[6] * ny + jm[10] * nz);
              }
            }
          } else {
            wx = world[0] * px + world[4] * py + world[8] * pz + world[12];
            wy = world[1] * px + world[5] * py + world[9] * pz + world[13];
            wz = world[2] * px + world[6] * py + world[10] * pz + world[14];
            if (norm) {
              const nx = norm[v * 3];
              const ny = norm[v * 3 + 1];
              const nz = norm[v * 3 + 2];
              wnx = normMat[0] * nx + normMat[3] * ny + normMat[6] * nz;
              wny = normMat[1] * nx + normMat[4] * ny + normMat[7] * nz;
              wnz = normMat[2] * nx + normMat[5] * ny + normMat[8] * nz;
            }
          }

          worldPos[v * 3] = wx;
          worldPos[v * 3 + 1] = wy;
          worldPos[v * 3 + 2] = wz;

          viewPos[v * 3] = view[0] * wx + view[4] * wy + view[8] * wz + view[12];
          viewPos[v * 3 + 1] = view[1] * wx + view[5] * wy + view[9] * wz + view[13];
          viewPos[v * 3 + 2] = view[2] * wx + view[6] * wy + view[10] * wz + view[14];

          if (worldNorm) {
            const nLen = Math.hypot(wnx, wny, wnz);
            if (nLen > 1e-12) {
              worldNorm[v * 3] = wnx / nLen;
              worldNorm[v * 3 + 1] = wny / nLen;
              worldNorm[v * 3 + 2] = wnz / nLen;
            } else {
              worldNorm[v * 3] = 0;
              worldNorm[v * 3 + 1] = 1;
              worldNorm[v * 3 + 2] = 0;
            }
          }
        }

        const litFill = colorAssigner.fillFor(node.index, prim.material, false);
        const shadowFill = options.shadows
          ? colorAssigner.fillFor(node.index, prim.material, true)
          : litFill;

        for (let ti = 0; ti < triCount; ti++) {
          const i0 = idx[ti * 3];
          const i1 = idx[ti * 3 + 1];
          const i2 = idx[ti * 3 + 2];
          if (i0 === i1 || i1 === i2 || i2 === i0) continue;

          const v0x = viewPos[i0 * 3], v0y = viewPos[i0 * 3 + 1], v0z = viewPos[i0 * 3 + 2];
          const v1x = viewPos[i1 * 3], v1y = viewPos[i1 * 3 + 1], v1z = viewPos[i1 * 3 + 2];
          const v2x = viewPos[i2 * 3], v2y = viewPos[i2 * 3 + 1], v2z = viewPos[i2 * 3 + 2];

          if (v0z > -cam.znear && v1z > -cam.znear && v2z > -cam.znear) continue;

          const e1x = v1x - v0x, e1y = v1y - v0y, e1z = v1z - v0z;
          const e2x = v2x - v0x, e2y = v2y - v0y, e2z = v2z - v0z;
          const fnx = e1y * e2z - e1z * e2y;
          const fny = e1z * e2x - e1x * e2z;
          const fnz = e1x * e2y - e1y * e2x;

          const facing = isOrtho
            ? -fnz
            : v0x * fnx + v0y * fny + v0z * fnz;
          const isBackFacing = facing >= 0;
          if (isBackFacing && !doubleSided) continue;

          const w0x = worldPos[i0 * 3], w0y = worldPos[i0 * 3 + 1], w0z = worldPos[i0 * 3 + 2];
          const w1x = worldPos[i1 * 3], w1y = worldPos[i1 * 3 + 1], w1z = worldPos[i1 * 3 + 2];
          const w2x = worldPos[i2 * 3], w2y = worldPos[i2 * 3 + 1], w2z = worldPos[i2 * 3 + 2];

          let flatNx = 0, flatNy = 1, flatNz = 0;
          if (!worldNorm) {
            const we1x = w1x - w0x, we1y = w1y - w0y, we1z = w1z - w0z;
            const we2x = w2x - w0x, we2y = w2y - w0y, we2z = w2z - w0z;
            flatNx = we1y * we2z - we1z * we2y;
            flatNy = we1z * we2x - we1x * we2z;
            flatNz = we1x * we2y - we1y * we2x;
            const fLen = Math.hypot(flatNx, flatNy, flatNz) || 1;
            flatNx /= fLen; flatNy /= fLen; flatNz /= fLen;
          }

          const signFlip = isBackFacing ? -1 : 1;

          const computeNdotL = (vi: number, wx: number, wy: number, wz: number): number => {
            if (!options.shadows) return 1;
            const nx = (worldNorm ? worldNorm[vi * 3] : flatNx) * signFlip;
            const ny = (worldNorm ? worldNorm[vi * 3 + 1] : flatNy) * signFlip;
            const nz = (worldNorm ? worldNorm[vi * 3 + 2] : flatNz) * signFlip;
            if (!light.isPoint) {
              return nx * light.x + ny * light.y + nz * light.z;
            }
            const lx = light.x - wx;
            const ly = light.y - wy;
            const lz = light.z - wz;
            const lLen = Math.hypot(lx, ly, lz) || 1;
            return (nx * lx + ny * ly + nz * lz) / lLen;
          };

          const sv0: ShadeVert = {
            wx: w0x, wy: w0y, wz: w0z,
            vx: v0x, vy: v0y, vz: v0z,
            d: computeNdotL(i0, w0x, w0y, w0z),
          };
          const sv1: ShadeVert = {
            wx: w1x, wy: w1y, wz: w1z,
            vx: v1x, vy: v1y, vz: v1z,
            d: computeNdotL(i1, w1x, w1y, w1z),
          };
          const sv2: ShadeVert = {
            wx: w2x, wy: w2y, wz: w2z,
            vx: v2x, vy: v2y, vz: v2z,
            d: computeNdotL(i2, w2x, w2y, w2z),
          };

          const nearClipped =
            v0z <= -cam.znear && v1z <= -cam.znear && v2z <= -cam.znear
              ? [sv0, sv1, sv2]
              : clipTriangleNearPlane(sv0, sv1, sv2, cam.znear);
          if (nearClipped.length < 3) continue;

          if (!options.shadows) {
            emitProjectedPoly(nearClipped, litFill);
          } else {
            let allLit = true;
            let allShadow = true;
            for (const sv of nearClipped) {
              if (sv.d < 0) allLit = false;
              else allShadow = false;
            }
            if (allLit) {
              emitProjectedPoly(nearClipped, litFill);
            } else if (allShadow) {
              emitProjectedPoly(nearClipped, shadowFill);
            } else {
              const litPoly = splitPolygonByTerminator(nearClipped, true);
              const shadowPoly = splitPolygonByTerminator(nearClipped, false);
              if (litPoly.length >= 3) emitProjectedPoly(litPoly, litFill);
              if (shadowPoly.length >= 3) emitProjectedPoly(shadowPoly, shadowFill);
            }
          }
        }
      }
    }

    if (projected.length === 0) {
      built.push({
        frameIndex: fi,
        layer: null,
        encodedJson: null,
        polygonCount: 0,
        batchCount: 0,
      });
      continue;
    }

    // Painter's algorithm: sort ascending by view-space Z (most negative = farthest first)
    projected.sort((a, b) => a.zMean - b.zMean);

    // Group into order-preserving non-occluded same-fill batches
    const batches: PaintBatch[] = [];
    for (const poly of projected) {
      let targetBatch: PaintBatch | null = null;
      for (let bi = batches.length - 1; bi >= 0; bi--) {
        const b = batches[bi];
        if (b.fillId === poly.fillId) {
          targetBatch = b;
          break;
        }
        if (
          aabbOverlaps(
            b.minX, b.minY, b.maxX, b.maxY,
            poly.minX, poly.minY, poly.maxX, poly.maxY,
          )
        ) {
          break;
        }
      }
      if (targetBatch) {
        targetBatch.polys.push(poly);
        if (poly.minX < targetBatch.minX) targetBatch.minX = poly.minX;
        if (poly.minY < targetBatch.minY) targetBatch.minY = poly.minY;
        if (poly.maxX > targetBatch.maxX) targetBatch.maxX = poly.maxX;
        if (poly.maxY > targetBatch.maxY) targetBatch.maxY = poly.maxY;
      } else {
        batches.push({
          fillId: poly.fillId,
          polys: [poly],
          minX: poly.minX,
          minY: poly.minY,
          maxX: poly.maxX,
          maxY: poly.maxY,
        });
      }
    }

    const map = new VectorMap();
    for (const batch of batches) {
      const rings = dissolveBatchToRings(batch.polys);
      if (rings.length === 0) continue;
      map.paint(packTwipRings(rings), batch.fillId, PaintMode.Over, 0);
    }

    if (!map.isEmpty()) {
      repairEnclosedHoles(new VectorLayer(map), projected);
    }
    if (map.isEmpty()) {
      map.free();
      built.push({
        frameIndex: fi,
        layer: null,
        encodedJson: null,
        polygonCount: projected.length,
        batchCount: batches.length,
      });
    } else {
      const layer = new VectorLayer(map);
      const encodedJson = encodeLayerContent(layer, []);
      built.push({
        frameIndex: fi,
        layer,
        encodedJson,
        polygonCount: projected.length,
        batchCount: batches.length,
      });
    }
  }

  return built;
}

export function isGlbFile(file: File): boolean {
  return file.name.toLowerCase().endsWith(".glb");
}

export function deriveLayerNameFromGlbFile(fileName: string): string {
  const base = fileName.replace(/\.glb$/i, "").trim();
  return base || "3D Import";
}

export function pickGlbFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".glb,model/gltf-binary";
    input.onchange = () => {
      resolve(input.files?.[0] ?? null);
    };
    input.click();
  });
}


