/**
 * Real-time WebGL 3D renderer for the 3D Stamp preview, Tool Settings
 * thumbnails, and discrete color-region mask extraction for Potrace vector
 * tracing.
 *
 * Performance architecture:
 * - Persistent indexed GPU buffers (VBO + IBO) cached per (gl, GlbPrimitive)
 *   with `gl.STATIC_DRAW` — zero CPU vertex loops and zero `gl.bufferData`
 *   uploads during camera orbit/pan/zoom/FOV or rigid-node animations.
 * - Per-primitive `uModel`, `uNormalMat`, `uLitColor`, `uShadowColor` uniforms
 *   (no per-vertex color attribute buffers).
 * - Skinned meshes cache their posed GPU buffers by pose key so paused frames
 *   also skip CPU skinning and uploads.
 * - Crease-angle (60°) auto-welded smooth vertex normals cached per primitive.
 * - Hardware Z-buffer + per-pixel N·L cel shading in the fragment shader.
 */
import type { GlbAnimation, GlbPrimitive, GlbScene } from "../import/glb-parser";
import {
  evaluateScenePose,
  type GlbColorMode,
  type ResolvedCamera,
} from "../import/glb-import";
import { darkenHex, randomFaceColor } from "../import/blender-projection-import";
import { normalizeHex } from "../vector/palette";

export interface Stamp3dPreviewOptions {
  colorMode: GlbColorMode;
  shadows: boolean;
  shadowDarkenFactor?: number;
  lightAzimuthDeg?: number;
  lightElevationDeg?: number;
  animations?: readonly GlbAnimation[];
  timeSec?: number;
}

export interface TracedRegionMask {
  hex: string;
  isShadow: boolean;
  /** Tight cropped binary mask canvas (black shape on white background). */
  canvas: HTMLCanvasElement;
  /** Top-left offset of the cropped canvas inside the full `(renderW, renderH)` frame. */
  offsetX: number;
  offsetY: number;
}

export interface RenderedColorMasks {
  width: number;
  height: number;
  /** Ordered back-to-front (lit regions first, then shadows; sorted by depth). */
  regions: TracedRegionMask[];
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

const CREASE_COS = Math.cos((60 * Math.PI) / 180);
const IDENTITY_MAT4 = new Float32Array([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);
const IDENTITY_MAT3 = new Float32Array([
  1, 0, 0,
  0, 1, 0,
  0, 0, 1,
]);

function hexToRgb01(hex: string): [number, number, number] {
  const s = normalizeHex(hex).replace(/^#/, "");
  return [
    parseInt(s.slice(0, 2), 16) / 255,
    parseInt(s.slice(2, 4), 16) / 255,
    parseInt(s.slice(4, 6), 16) / 255,
  ];
}

function idToRgb(id: number): [number, number, number] {
  return [(id & 0xff) / 255, ((id >> 8) & 0xff) / 255, ((id >> 16) & 0xff) / 255];
}

function normalMat3FromMat4(m: ArrayLike<number>, out: Float32Array): Float32Array {
  const a00 = m[0]!, a01 = m[1]!, a02 = m[2]!;
  const a10 = m[4]!, a11 = m[5]!, a12 = m[6]!;
  const a20 = m[8]!, a21 = m[9]!, a22 = m[10]!;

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
  if (Math.abs(det) < 1e-12) {
    out.set(IDENTITY_MAT3);
    return out;
  }
  const inv = 1 / det;
  out[0] = c00 * inv; out[1] = c01 * inv; out[2] = c02 * inv;
  out[3] = c10 * inv; out[4] = c11 * inv; out[5] = c12 * inv;
  out[6] = c20 * inv; out[7] = c21 * inv; out[8] = c22 * inv;
  return out;
}

function buildProjectionMatrix(
  cam: ResolvedCamera,
  aspect: number,
  zfar: number,
): Float32Array {
  const out = new Float32Array(16);
  const near = Math.max(1e-4, cam.znear);
  const far = Math.max(near + 1, zfar);
  if (cam.type === "orthographic") {
    const fY = 1 / Math.max(1e-6, cam.ymag);
    const fX = fY / Math.max(0.05, aspect);
    out[0] = fX;
    out[5] = fY;
    out[10] = -2 / (far - near);
    out[14] = -(far + near) / (far - near);
    out[15] = 1;
  } else {
    const fY = 1 / Math.tan(Math.max(0.05, cam.yfov) * 0.5);
    const fX = fY / Math.max(0.05, aspect);
    out[0] = fX;
    out[5] = fY;
    out[10] = (far + near) / (near - far);
    out[11] = -1;
    out[14] = (2 * far * near) / (near - far);
  }
  return out;
}

function resolvePreviewLightDir(
  camWorld: Float64Array,
  azDeg: number,
  elDeg: number,
): [number, number, number] {
  const az = (azDeg * Math.PI) / 180;
  const el = (elDeg * Math.PI) / 180;
  const cx = Math.sin(az) * Math.cos(el);
  const cy = Math.sin(el);
  const cz = Math.cos(az) * Math.cos(el);
  const wx = camWorld[0]! * cx + camWorld[4]! * cy + camWorld[8]! * cz;
  const wy = camWorld[1]! * cx + camWorld[5]! * cy + camWorld[9]! * cz;
  const wz = camWorld[2]! * cx + camWorld[6]! * cy + camWorld[10]! * cz;
  const len = Math.hypot(wx, wy, wz) || 1;
  return [wx / len, wy / len, wz / len];
}

// ------------------------------------------------------------
// Crease-angle smooth normal computation (cached per primitive)
// ------------------------------------------------------------

const smoothNormalsCache = new WeakMap<GlbPrimitive, Float32Array>();

function getSmoothNormals(prim: GlbPrimitive): Float32Array {
  const cached = smoothNormalsCache.get(prim);
  if (cached) return cached;

  const pos = prim.positions;
  const idx = prim.indices;
  const vCount = Math.floor(pos.length / 3);
  const triCount = Math.floor(idx.length / 3);

  const posKey = (v: number): string => {
    const o = v * 3;
    return `${Math.round(pos[o]! * 10000)},${Math.round(pos[o + 1]! * 10000)},${Math.round(pos[o + 2]! * 10000)}`;
  };

  if (prim.normals && prim.normals.length >= vCount * 3) {
    const seen = new Map<string, [number, number, number]>();
    let needsWeld = false;
    for (let v = 0; v < vCount; v++) {
      const k = posKey(v);
      const nx = prim.normals[v * 3]!;
      const ny = prim.normals[v * 3 + 1]!;
      const nz = prim.normals[v * 3 + 2]!;
      const prev = seen.get(k);
      if (prev) {
        const d = prev[0] * nx + prev[1] * ny + prev[2] * nz;
        if (d < 0.999 && d >= CREASE_COS) {
          needsWeld = true;
          break;
        }
      } else {
        seen.set(k, [nx, ny, nz]);
      }
    }
    if (!needsWeld) {
      smoothNormalsCache.set(prim, prim.normals);
      return prim.normals;
    }
  }

  const faceNormals = new Float32Array(triCount * 3);
  const faceUnits = new Float32Array(triCount * 3);
  const vertTris = new Map<string, number[]>();

  for (let ti = 0; ti < triCount; ti++) {
    const i0 = idx[ti * 3]!;
    const i1 = idx[ti * 3 + 1]!;
    const i2 = idx[ti * 3 + 2]!;
    const x0 = pos[i0 * 3]!, y0 = pos[i0 * 3 + 1]!, z0 = pos[i0 * 3 + 2]!;
    const x1 = pos[i1 * 3]!, y1 = pos[i1 * 3 + 1]!, z1 = pos[i1 * 3 + 2]!;
    const x2 = pos[i2 * 3]!, y2 = pos[i2 * 3 + 1]!, z2 = pos[i2 * 3 + 2]!;
    const e1x = x1 - x0, e1y = y1 - y0, e1z = z1 - z0;
    const e2x = x2 - x0, e2y = y2 - y0, e2z = z2 - z0;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    faceNormals[ti * 3] = nx;
    faceNormals[ti * 3 + 1] = ny;
    faceNormals[ti * 3 + 2] = nz;
    if (len > 1e-12) {
      faceUnits[ti * 3] = nx / len;
      faceUnits[ti * 3 + 1] = ny / len;
      faceUnits[ti * 3 + 2] = nz / len;
    }
    for (const v of [i0, i1, i2]) {
      const k = posKey(v);
      let list = vertTris.get(k);
      if (!list) {
        list = [];
        vertTris.set(k, list);
      }
      list.push(ti);
    }
  }

  const out = new Float32Array(vCount * 3);
  const vertOwnTri = new Int32Array(vCount).fill(-1);
  for (let ti = 0; ti < triCount; ti++) {
    vertOwnTri[idx[ti * 3]!] = ti;
    vertOwnTri[idx[ti * 3 + 1]!] = ti;
    vertOwnTri[idx[ti * 3 + 2]!] = ti;
  }

  for (let v = 0; v < vCount; v++) {
    const own = vertOwnTri[v]!;
    if (own < 0) {
      out[v * 3 + 1] = 1;
      continue;
    }
    const ux = faceUnits[own * 3]!;
    const uy = faceUnits[own * 3 + 1]!;
    const uz = faceUnits[own * 3 + 2]!;
    const tris = vertTris.get(posKey(v));
    let sx = 0, sy = 0, sz = 0;
    if (tris) {
      for (const ti of tris) {
        const d =
          ux * faceUnits[ti * 3]! +
          uy * faceUnits[ti * 3 + 1]! +
          uz * faceUnits[ti * 3 + 2]!;
        if (d >= CREASE_COS) {
          sx += faceNormals[ti * 3]!;
          sy += faceNormals[ti * 3 + 1]!;
          sz += faceNormals[ti * 3 + 2]!;
        }
      }
    }
    const sLen = Math.hypot(sx, sy, sz);
    if (sLen > 1e-12) {
      out[v * 3] = sx / sLen;
      out[v * 3 + 1] = sy / sLen;
      out[v * 3 + 2] = sz / sLen;
    } else {
      out[v * 3] = ux;
      out[v * 3 + 1] = uy;
      out[v * 3 + 2] = uz;
    }
  }

  smoothNormalsCache.set(prim, out);
  return out;
}

// ------------------------------------------------------------
// Persistent GPU Buffers & Shared WebGL Contexts
// ------------------------------------------------------------

interface CachedGpuPrim {
  posBuf: WebGLBuffer;
  normBuf: WebGLBuffer;
  idxBuf: WebGLBuffer | null;
  indexType: number;
  count: number;
  /** Local-space bounding center for fast depth sorting without vertex loops. */
  center: [number, number, number];
}

interface CachedSkinSlot {
  poseKey: string;
  posBuf: WebGLBuffer;
  normBuf: WebGLBuffer;
  idxBuf: WebGLBuffer | null;
  indexType: number;
  count: number;
}

interface GlCelState {
  canvas: HTMLCanvasElement;
  gl: WebGLRenderingContext;
  hasUint32Index: boolean;
  program: WebGLProgram;
  aPos: number;
  aNorm: number;
  uModel: WebGLUniformLocation | null;
  uNormalMat: WebGLUniformLocation | null;
  uView: WebGLUniformLocation | null;
  uProj: WebGLUniformLocation | null;
  uLightDir: WebGLUniformLocation | null;
  uShadows: WebGLUniformLocation | null;
  uLitColor: WebGLUniformLocation | null;
  uShadowColor: WebGLUniformLocation | null;
  primCache: WeakMap<GlbPrimitive, CachedGpuPrim>;
  skinCache: WeakMap<GlbPrimitive, CachedSkinSlot>;
  tmpModel: Float32Array;
  tmpNormMat: Float32Array;
}

function createGlCelState(antialias: boolean): GlCelState | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl", {
    alpha: true,
    antialias,
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
  });
  if (!gl) return null;

  const hasUint32Index = Boolean(gl.getExtension("OES_element_index_uint"));

  const vsSrc = `
    attribute vec3 aPos;
    attribute vec3 aNorm;
    uniform mat4 uModel;
    uniform mat3 uNormalMat;
    uniform mat4 uView;
    uniform mat4 uProj;
    varying vec3 vNorm;
    void main() {
      vec4 worldPos = uModel * vec4(aPos, 1.0);
      gl_Position = uProj * uView * worldPos;
      vNorm = uNormalMat * aNorm;
    }
  `;
  const fsSrc = `
    precision mediump float;
    uniform vec3 uLightDir;
    uniform float uShadows;
    uniform vec3 uLitColor;
    uniform vec3 uShadowColor;
    varying vec3 vNorm;
    void main() {
      vec3 n = normalize(vNorm);
      if (!gl_FrontFacing) n = -n;
      float ndotl = dot(n, uLightDir);
      vec3 col = (uShadows > 0.5 && ndotl < 0.0) ? uShadowColor : uLitColor;
      gl_FragColor = vec4(col, 1.0);
    }
  `;

  const compile = (type: number, src: string): WebGLShader | null => {
    const sh = gl.createShader(type);
    if (!sh) return null;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  };
  const vs = compile(gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
  if (!vs || !fs) return null;

  const program = gl.createProgram();
  if (!program) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;

  return {
    canvas,
    gl,
    hasUint32Index,
    program,
    aPos: gl.getAttribLocation(program, "aPos"),
    aNorm: gl.getAttribLocation(program, "aNorm"),
    uModel: gl.getUniformLocation(program, "uModel"),
    uNormalMat: gl.getUniformLocation(program, "uNormalMat"),
    uView: gl.getUniformLocation(program, "uView"),
    uProj: gl.getUniformLocation(program, "uProj"),
    uLightDir: gl.getUniformLocation(program, "uLightDir"),
    uShadows: gl.getUniformLocation(program, "uShadows"),
    uLitColor: gl.getUniformLocation(program, "uLitColor"),
    uShadowColor: gl.getUniformLocation(program, "uShadowColor"),
    primCache: new WeakMap(),
    skinCache: new WeakMap(),
    tmpModel: new Float32Array(16),
    tmpNormMat: new Float32Array(9),
  };
}

let cachedPreviewGl: GlCelState | null | undefined = undefined;
let cachedMaskGl: GlCelState | null | undefined = undefined;

function getPreviewGl(): GlCelState | null {
  if (cachedPreviewGl === undefined) cachedPreviewGl = createGlCelState(true);
  return cachedPreviewGl;
}

function getMaskGl(): GlCelState | null {
  if (cachedMaskGl === undefined) cachedMaskGl = createGlCelState(false);
  return cachedMaskGl;
}

function getOrUploadStaticPrim(
  state: GlCelState,
  prim: GlbPrimitive,
): CachedGpuPrim | null {
  const existing = state.primCache.get(prim);
  if (existing) return existing;

  const { gl } = state;
  const vCount = Math.floor(prim.positions.length / 3);
  const iCount = prim.indices.length;
  if (vCount === 0 || iCount === 0) return null;

  const smoothNorm = getSmoothNormals(prim);

  // Compute local bounding center once for cheap depth ordering.
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const pos = prim.positions;
  for (let i = 0; i < pos.length; i += 3) {
    const x = pos[i]!, y = pos[i + 1]!, z = pos[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const center: [number, number, number] = [
    (minX + maxX) * 0.5,
    (minY + maxY) * 0.5,
    (minZ + maxZ) * 0.5,
  ];

  const posBuf = gl.createBuffer();
  const normBuf = gl.createBuffer();
  if (!posBuf || !normBuf) return null;

  const canIndex = vCount <= 65535 || state.hasUint32Index;
  if (canIndex) {
    const idxBuf = gl.createBuffer();
    if (!idxBuf) return null;

    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, prim.positions, gl.STATIC_DRAW);

    gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
    gl.bufferData(gl.ARRAY_BUFFER, smoothNorm, gl.STATIC_DRAW);

    const useU16 = vCount <= 65535;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(
      gl.ELEMENT_ARRAY_BUFFER,
      useU16 ? new Uint16Array(prim.indices) : prim.indices,
      gl.STATIC_DRAW,
    );

    const entry: CachedGpuPrim = {
      posBuf,
      normBuf,
      idxBuf,
      indexType: useU16 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT,
      count: iCount,
      center,
    };
    state.primCache.set(prim, entry);
    return entry;
  }

  // Fallback for >65535 verts without OES_element_index_uint: un-indexed static VBO.
  const triVerts = Math.floor(iCount / 3) * 3;
  const flatPos = new Float32Array(triVerts * 3);
  const flatNorm = new Float32Array(triVerts * 3);
  for (let i = 0; i < triVerts; i++) {
    const vi = prim.indices[i]! * 3;
    const o = i * 3;
    flatPos[o] = prim.positions[vi]!;
    flatPos[o + 1] = prim.positions[vi + 1]!;
    flatPos[o + 2] = prim.positions[vi + 2]!;
    flatNorm[o] = smoothNorm[vi]!;
    flatNorm[o + 1] = smoothNorm[vi + 1]!;
    flatNorm[o + 2] = smoothNorm[vi + 2]!;
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
  gl.bufferData(gl.ARRAY_BUFFER, flatPos, gl.STATIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
  gl.bufferData(gl.ARRAY_BUFFER, flatNorm, gl.STATIC_DRAW);

  const entry: CachedGpuPrim = {
    posBuf,
    normBuf,
    idxBuf: null,
    indexType: 0,
    count: triVerts,
    center,
  };
  state.primCache.set(prim, entry);
  return entry;
}

function getOrUploadSkinnedPrim(
  state: GlCelState,
  prim: GlbPrimitive,
  skinMats: readonly Float64Array[],
  poseKey: string,
): CachedSkinSlot | null {
  const { gl } = state;
  const existing = state.skinCache.get(prim);
  if (existing && existing.poseKey === poseKey) return existing;

  const vCount = Math.floor(prim.positions.length / 3);
  const iCount = prim.indices.length;
  if (vCount === 0 || iCount === 0 || !prim.joints || !prim.weights) return null;

  const smoothNorm = getSmoothNormals(prim);
  const pos = prim.positions;
  const worldPos = new Float32Array(vCount * 3);
  const worldNorm = new Float32Array(vCount * 3);

  for (let v = 0; v < vCount; v++) {
    const px = pos[v * 3]!, py = pos[v * 3 + 1]!, pz = pos[v * 3 + 2]!;
    const nx = smoothNorm[v * 3]!, ny = smoothNorm[v * 3 + 1]!, nz = smoothNorm[v * 3 + 2]!;
    let wx = 0, wy = 0, wz = 0;
    let wnx = 0, wny = 0, wnz = 0;
    for (let k = 0; k < 4; k++) {
      const w = prim.weights[v * 4 + k]!;
      if (w === 0) continue;
      const jm = skinMats[prim.joints[v * 4 + k]!];
      if (!jm) continue;
      wx += w * (jm[0]! * px + jm[4]! * py + jm[8]! * pz + jm[12]!);
      wy += w * (jm[1]! * px + jm[5]! * py + jm[9]! * pz + jm[13]!);
      wz += w * (jm[2]! * px + jm[6]! * py + jm[10]! * pz + jm[14]!);
      wnx += w * (jm[0]! * nx + jm[4]! * ny + jm[8]! * nz);
      wny += w * (jm[1]! * nx + jm[5]! * ny + jm[9]! * nz);
      wnz += w * (jm[2]! * nx + jm[6]! * ny + jm[10]! * nz);
    }
    const nLen = Math.hypot(wnx, wny, wnz) || 1;
    worldPos[v * 3] = wx;
    worldPos[v * 3 + 1] = wy;
    worldPos[v * 3 + 2] = wz;
    worldNorm[v * 3] = wnx / nLen;
    worldNorm[v * 3 + 1] = wny / nLen;
    worldNorm[v * 3 + 2] = wnz / nLen;
  }

  let slot = existing;
  if (!slot) {
    const posBuf = gl.createBuffer();
    const normBuf = gl.createBuffer();
    const idxBuf = gl.createBuffer();
    if (!posBuf || !normBuf || !idxBuf) return null;
    const useU16 = vCount <= 65535;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(
      gl.ELEMENT_ARRAY_BUFFER,
      useU16 ? new Uint16Array(prim.indices) : prim.indices,
      gl.STATIC_DRAW,
    );
    slot = {
      poseKey,
      posBuf,
      normBuf,
      idxBuf,
      indexType: useU16 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT,
      count: iCount,
    };
    state.skinCache.set(prim, slot);
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, slot.posBuf);
  gl.bufferData(gl.ARRAY_BUFFER, worldPos, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, slot.normBuf);
  gl.bufferData(gl.ARRAY_BUFFER, worldNorm, gl.DYNAMIC_DRAW);
  slot.poseKey = poseKey;
  return slot;
}

// ------------------------------------------------------------
// Pose evaluation cache (avoids recomputing node hierarchy on orbit/pan/zoom)
// ------------------------------------------------------------

const poseCache = new WeakMap<
  GlbScene,
  { key: string; pose: ReturnType<typeof evaluateScenePose> }
>();

function getEvaluatedPose(
  scene: GlbScene,
  animations: readonly GlbAnimation[],
  timeSec: number,
) {
  const key =
    animations.length === 0
      ? "static"
      : `${animations.map((a) => a.index).join(",")}:${Math.round(timeSec * 10000)}`;
  const cached = poseCache.get(scene);
  if (cached && cached.key === key) return { key, pose: cached.pose };
  const pose = evaluateScenePose(scene, animations, timeSec);
  poseCache.set(scene, { key, pose });
  return { key, pose };
}

// ------------------------------------------------------------
// Scene draw (shared between preview & discrete ID mask pass)
// ------------------------------------------------------------

interface ColorIdEntry {
  id: number;
  hex: string;
  isShadow: boolean;
  zSum: number;
  count: number;
}

function drawScene(
  state: GlCelState,
  scene: GlbScene,
  cam: ResolvedCamera,
  width: number,
  height: number,
  opts: Stamp3dPreviewOptions,
  zfar: number,
  encodeIds: boolean,
): Map<number, ColorIdEntry> {
  const { canvas, gl } = state;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  gl.viewport(0, 0, width, height);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  gl.disable(gl.CULL_FACE);
  gl.useProgram(state.program);

  const aspect = width / Math.max(1, height);
  const viewF32 = new Float32Array(cam.viewMatrix);
  const projF32 = buildProjectionMatrix(cam, aspect, zfar);
  const light = resolvePreviewLightDir(
    cam.worldMatrix,
    opts.lightAzimuthDeg ?? -35,
    opts.lightElevationDeg ?? 40,
  );
  gl.uniformMatrix4fv(state.uView, false, viewF32);
  gl.uniformMatrix4fv(state.uProj, false, projF32);
  gl.uniform3f(state.uLightDir, light[0], light[1], light[2]);
  gl.uniform1f(state.uShadows, opts.shadows ? 1 : 0);

  const animations = opts.animations ?? [];
  const timeSec = opts.timeSec ?? 0;
  const { key: poseKey, pose } = getEvaluatedPose(scene, animations, timeSec);
  const darken = opts.shadowDarkenFactor ?? 0.6;
  const view = cam.viewMatrix;

  const idEntries = new Map<number, ColorIdEntry>();
  const hexToId = new Map<string, number>();
  let nextId = 1;
  const getOrCreateId = (hex: string, isShadow: boolean): number => {
    const k = `${isShadow ? "S" : "L"}:${hex}`;
    const existing = hexToId.get(k);
    if (existing !== undefined) return existing;
    const id = nextId++;
    hexToId.set(k, id);
    idEntries.set(id, { id, hex, isShadow, zSum: 0, count: 0 });
    return id;
  };

  let randomIdx = 0;

  for (const node of scene.nodes) {
    if (node.mesh === null) continue;
    const mesh = scene.meshes[node.mesh];
    if (!mesh) continue;

    const world = pose.worldMatrices[node.index]!;
    const skinMats =
      node.skin !== null ? pose.jointMatricesBySkin.get(node.skin) ?? null : null;

    for (let pi = 0; pi < mesh.primitives.length; pi++) {
      const prim = mesh.primitives[pi]!;
      const mat =
        prim.material >= 0 && prim.material < scene.materials.length
          ? scene.materials[prim.material]!
          : null;
      const litHex = normalizeHex(
        opts.colorMode === "random"
          ? randomFaceColor(randomIdx++, 18)
          : mat
            ? mat.color
            : "#cccccc",
      );
      const shadowHex = normalizeHex(darkenHex(litHex, darken));

      let litRgb: [number, number, number];
      let shadowRgb: [number, number, number];
      let litEntry: ColorIdEntry | null = null;
      let shadowEntry: ColorIdEntry | null = null;

      if (encodeIds) {
        const lid = getOrCreateId(litHex, false);
        const sid = opts.shadows ? getOrCreateId(shadowHex, true) : lid;
        litRgb = idToRgb(lid);
        shadowRgb = idToRgb(sid);
        litEntry = idEntries.get(lid)!;
        shadowEntry = idEntries.get(sid)!;
      } else {
        litRgb = hexToRgb01(litHex);
        shadowRgb = hexToRgb01(shadowHex);
      }

      gl.uniform3f(state.uLitColor, litRgb[0], litRgb[1], litRgb[2]);
      gl.uniform3f(state.uShadowColor, shadowRgb[0], shadowRgb[1], shadowRgb[2]);

      const isSkinned = Boolean(skinMats && prim.joints && prim.weights);
      if (isSkinned) {
        const slot = getOrUploadSkinnedPrim(state, prim, skinMats!, poseKey);
        if (!slot) continue;
        gl.uniformMatrix4fv(state.uModel, false, IDENTITY_MAT4);
        gl.uniformMatrix3fv(state.uNormalMat, false, IDENTITY_MAT3);

        gl.bindBuffer(gl.ARRAY_BUFFER, slot.posBuf);
        gl.enableVertexAttribArray(state.aPos);
        gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);

        gl.bindBuffer(gl.ARRAY_BUFFER, slot.normBuf);
        gl.enableVertexAttribArray(state.aNorm);
        gl.vertexAttribPointer(state.aNorm, 3, gl.FLOAT, false, 0, 0);

        if (slot.idxBuf) {
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, slot.idxBuf);
          gl.drawElements(gl.TRIANGLES, slot.count, slot.indexType, 0);
        } else {
          gl.drawArrays(gl.TRIANGLES, 0, slot.count);
        }
      } else {
        const gpu = getOrUploadStaticPrim(state, prim);
        if (!gpu) continue;

        for (let k = 0; k < 16; k++) state.tmpModel[k] = world[k]!;
        normalMat3FromMat4(world, state.tmpNormMat);
        gl.uniformMatrix4fv(state.uModel, false, state.tmpModel);
        gl.uniformMatrix3fv(state.uNormalMat, false, state.tmpNormMat);

        if (litEntry) {
          const [cx, cy, cz] = gpu.center;
          const wx = world[0]! * cx + world[4]! * cy + world[8]! * cz + world[12]!;
          const wy = world[1]! * cx + world[5]! * cy + world[9]! * cz + world[13]!;
          const wz = world[2]! * cx + world[6]! * cy + world[10]! * cz + world[14]!;
          const vz = view[2]! * wx + view[6]! * wy + view[10]! * wz + view[14]!;
          litEntry.zSum += vz;
          litEntry.count += 1;
          if (shadowEntry && shadowEntry !== litEntry) {
            shadowEntry.zSum += vz;
            shadowEntry.count += 1;
          }
        }

        gl.bindBuffer(gl.ARRAY_BUFFER, gpu.posBuf);
        gl.enableVertexAttribArray(state.aPos);
        gl.vertexAttribPointer(state.aPos, 3, gl.FLOAT, false, 0, 0);

        gl.bindBuffer(gl.ARRAY_BUFFER, gpu.normBuf);
        gl.enableVertexAttribArray(state.aNorm);
        gl.vertexAttribPointer(state.aNorm, 3, gl.FLOAT, false, 0, 0);

        if (gpu.idxBuf) {
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.idxBuf);
          gl.drawElements(gl.TRIANGLES, gpu.count, gpu.indexType, 0);
        } else {
          gl.drawArrays(gl.TRIANGLES, 0, gpu.count);
        }
      }
    }
  }

  return idEntries;
}

// ------------------------------------------------------------
// Public API
// ------------------------------------------------------------

/**
 * Render a smooth per-pixel cel-shaded 3D preview of `scene` from `cam`.
 */
export function renderGlbPreviewCanvas(
  scene: GlbScene,
  cam: ResolvedCamera,
  width: number,
  height: number,
  opts: Stamp3dPreviewOptions,
  zfar = 1000,
): HTMLCanvasElement | null {
  const w = Math.max(1, Math.min(2048, Math.round(width)));
  const h = Math.max(1, Math.min(2048, Math.round(height)));
  const state = getPreviewGl();
  if (!state) return null;
  drawScene(state, scene, cam, w, h, opts, zfar, false);
  return state.canvas;
}

/**
 * Render discrete un-antialiased color-region masks ready for Potrace tracing.
 */
export function renderGlbColorMasks(
  scene: GlbScene,
  cam: ResolvedCamera,
  width: number,
  height: number,
  opts: Stamp3dPreviewOptions,
  zfar = 1000,
): RenderedColorMasks | null {
  const w = Math.max(1, Math.min(1400, Math.round(width)));
  const h = Math.max(1, Math.min(1400, Math.round(height)));
  const state = getMaskGl();
  if (!state) return null;

  const idEntries = drawScene(state, scene, cam, w, h, opts, zfar, true);

  const gl = state.gl;
  const pixels = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

  const idGrid = new Int32Array(w * h);
  const present = new Set<number>();
  for (let y = 0; y < h; y++) {
    const srcRow = (h - 1 - y) * w * 4;
    const dstRow = y * w;
    for (let x = 0; x < w; x++) {
      const si = srcRow + x * 4;
      if (pixels[si + 3]! < 128) continue;
      const id = pixels[si]! | (pixels[si + 1]! << 8) | (pixels[si + 2]! << 16);
      if (id > 0 && idEntries.has(id)) {
        idGrid[dstRow + x] = id;
        present.add(id);
      }
    }
  }

  if (present.size === 0) {
    return { width: w, height: h, regions: [] };
  }

  const orderedEntries = [...present]
    .map((id) => idEntries.get(id)!)
    .sort((a, b) => {
      if (a.isShadow !== b.isShadow) return a.isShadow ? 1 : -1;
      const za = a.count > 0 ? a.zSum / a.count : 0;
      const zb = b.count > 0 ? b.zSum / b.count : 0;
      return za - zb;
    });

  const idToRank = new Map<number, number>();
  for (let i = 0; i < orderedEntries.length; i++) {
    idToRank.set(orderedEntries[i]!.id, i + 1);
  }
  const rankGrid = new Int32Array(w * h);
  const minX = new Int32Array(orderedEntries.length + 1).fill(w);
  const minY = new Int32Array(orderedEntries.length + 1).fill(h);
  const maxX = new Int32Array(orderedEntries.length + 1).fill(-1);
  const maxY = new Int32Array(orderedEntries.length + 1).fill(-1);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const raw = idGrid[row + x]!;
      if (raw === 0) continue;
      const r = idToRank.get(raw)!;
      rankGrid[row + x] = r;
      if (x < minX[r]!) minX[r] = x;
      if (y < minY[r]!) minY[r] = y;
      if (x > maxX[r]!) maxX[r] = x;
      if (y > maxY[r]!) maxY[r] = y;
    }
  }

  const regions: TracedRegionMask[] = [];
  const pad = 2;

  for (let r = 1; r <= orderedEntries.length; r++) {
    if (maxX[r]! < minX[r]!) continue;
    const x0 = Math.max(0, minX[r]! - pad);
    const y0 = Math.max(0, minY[r]! - pad);
    const x1 = Math.min(w - 1, maxX[r]! + pad);
    const y1 = Math.min(h - 1, maxY[r]! + pad);
    const cw = x1 - x0 + 1;
    const ch = y1 - y0 + 1;

    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext("2d");
    if (!ctx) continue;
    const img = ctx.createImageData(cw, ch);
    const data = img.data;

    for (let ly = 0; ly < ch; ly++) {
      const y = y0 + ly;
      const row = y * w;
      for (let lx = 0; lx < cw; lx++) {
        const x = x0 + lx;
        const cur = rankGrid[row + x]!;
        let on = cur === r;
        if (!on && cur > r) {
          if (
            (x > 0 && rankGrid[row + x - 1] === r) ||
            (x + 1 < w && rankGrid[row + x + 1] === r) ||
            (y > 0 && rankGrid[row - w + x] === r) ||
            (y + 1 < h && rankGrid[row + w + x] === r)
          ) {
            on = true;
          }
        }
        if (on) {
          const di = (ly * cw + lx) * 4;
          data[di] = 0;
          data[di + 1] = 0;
          data[di + 2] = 0;
          data[di + 3] = 255;
        }
      }
    }

    ctx.putImageData(img, 0, 0);
    regions.push({
      hex: orderedEntries[r - 1]!.hex,
      isShadow: orderedEntries[r - 1]!.isShadow,
      canvas,
      offsetX: x0,
      offsetY: y0,
    });
  }

  return { width: w, height: h, regions };
}

/** Render a crisp square PNG data URL thumbnail for Tool Settings preview cells. */
export function renderGlbThumbnailDataUrl(
  scene: GlbScene,
  cam: ResolvedCamera,
  size = 96,
): string {
  const canvas = renderGlbPreviewCanvas(scene, cam, size, size, {
    colorMode: "materials",
    shadows: true,
  });
  if (!canvas) return "";
  try {
    return canvas.toDataURL("image/png");
  } catch {
    return "";
  }
}
