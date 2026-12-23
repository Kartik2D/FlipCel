/**
 * Real-time WebGL 3D renderer for the 3D Stamp preview, Tool Settings
 * thumbnails, and discrete color-region mask extraction for Potrace vector
 * tracing.
 *
 * Key upgrades over flat per-triangle projection:
 * - Hardware Z-buffer (zero painter's-algorithm / zMean intersection spikes).
 * - Crease-angle (60°) auto-welded smooth vertex normals (cached per primitive).
 * - Per-pixel N·L cel shading in the fragment shader (silky smooth terminator).
 * - Dedicated non-antialiased mask pass (`antialias: false`) producing exact
 *   discrete region IDs with 1-px under-bleed masks for gap-free DCEL painting.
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

function hexToRgb01(hex: string): [number, number, number] {
  const s = normalizeHex(hex).replace(/^#/, "");
  return [
    parseInt(s.slice(0, 2), 16) / 255,
    parseInt(s.slice(2, 4), 16) / 255,
    parseInt(s.slice(4, 6), 16) / 255,
  ];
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

  // If the GLB already carries genuinely smooth normals across shared vertices,
  // check quickly whether positions are welded or flat-split.
  const posKey = (v: number): string => {
    const o = v * 3;
    return `${Math.round(pos[o]! * 10000)},${Math.round(pos[o + 1]! * 10000)},${Math.round(pos[o + 2]! * 10000)}`;
  };

  if (prim.normals && prim.normals.length >= vCount * 3) {
    // Detect flat-shaded split vertices: if distinct vertex indices share a
    // position with different normals within crease angle, weld them smoothly.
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

  // Compute area-weighted face normals and bucket them by quantized position.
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

  // Average face normals within CREASE_COS around each vertex's own face normal.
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
// Shared WebGL shader contexts (AA preview + non-AA ID mask)
// ------------------------------------------------------------

interface GlCelState {
  canvas: HTMLCanvasElement;
  gl: WebGLRenderingContext;
  program: WebGLProgram;
  aPos: number;
  aNorm: number;
  aLitColor: number;
  aShadowColor: number;
  uView: WebGLUniformLocation | null;
  uProj: WebGLUniformLocation | null;
  uLightDir: WebGLUniformLocation | null;
  uShadows: WebGLUniformLocation | null;
  posBuf: WebGLBuffer;
  normBuf: WebGLBuffer;
  litBuf: WebGLBuffer;
  shadowBuf: WebGLBuffer;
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

  const vsSrc = `
    attribute vec3 aPos;
    attribute vec3 aNorm;
    attribute vec3 aLitColor;
    attribute vec3 aShadowColor;
    uniform mat4 uView;
    uniform mat4 uProj;
    varying vec3 vNorm;
    varying vec3 vLit;
    varying vec3 vShadow;
    void main() {
      gl_Position = uProj * uView * vec4(aPos, 1.0);
      vNorm = aNorm;
      vLit = aLitColor;
      vShadow = aShadowColor;
    }
  `;
  const fsSrc = `
    precision mediump float;
    uniform vec3 uLightDir;
    uniform float uShadows;
    varying vec3 vNorm;
    varying vec3 vLit;
    varying vec3 vShadow;
    void main() {
      vec3 n = normalize(vNorm);
      if (!gl_FrontFacing) n = -n;
      float ndotl = dot(n, uLightDir);
      vec3 col = (uShadows > 0.5 && ndotl < 0.0) ? vShadow : vLit;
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

  const posBuf = gl.createBuffer();
  const normBuf = gl.createBuffer();
  const litBuf = gl.createBuffer();
  const shadowBuf = gl.createBuffer();
  if (!posBuf || !normBuf || !litBuf || !shadowBuf) return null;

  return {
    canvas,
    gl,
    program,
    aPos: gl.getAttribLocation(program, "aPos"),
    aNorm: gl.getAttribLocation(program, "aNorm"),
    aLitColor: gl.getAttribLocation(program, "aLitColor"),
    aShadowColor: gl.getAttribLocation(program, "aShadowColor"),
    uView: gl.getUniformLocation(program, "uView"),
    uProj: gl.getUniformLocation(program, "uProj"),
    uLightDir: gl.getUniformLocation(program, "uLightDir"),
    uShadows: gl.getUniformLocation(program, "uShadows"),
    posBuf,
    normBuf,
    litBuf,
    shadowBuf,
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

// ------------------------------------------------------------
// Posed geometry packing (smooth world normals + discrete colors/IDs)
// ------------------------------------------------------------

interface ColorIdEntry {
  id: number;
  hex: string;
  isShadow: boolean;
  zSum: number;
  count: number;
}

interface PackedScene {
  positions: Float32Array;
  normals: Float32Array;
  litColors: Float32Array;
  shadowColors: Float32Array;
  vertexCount: number;
  idEntries: Map<number, ColorIdEntry>;
}

function idToRgb(id: number): [number, number, number] {
  return [(id & 0xff) / 255, ((id >> 8) & 0xff) / 255, ((id >> 16) & 0xff) / 255];
}

function packPosedScene(
  scene: GlbScene,
  cam: ResolvedCamera,
  opts: Stamp3dPreviewOptions,
  encodeIds: boolean,
): PackedScene {
  const animations = opts.animations ?? [];
  const t = opts.timeSec ?? 0;
  const pose = evaluateScenePose(scene, animations, t);
  const darken = opts.shadowDarkenFactor ?? 0.6;
  const view = cam.viewMatrix;

  let totalTris = 0;
  for (const node of scene.nodes) {
    if (node.mesh === null) continue;
    const mesh = scene.meshes[node.mesh];
    if (!mesh) continue;
    for (const prim of mesh.primitives) {
      totalTris += Math.floor(prim.indices.length / 3);
    }
  }

  const positions = new Float32Array(totalTris * 9);
  const normals = new Float32Array(totalTris * 9);
  const litColors = new Float32Array(totalTris * 9);
  const shadowColors = new Float32Array(totalTris * 9);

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

  let outVerts = 0;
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

      const pos = prim.positions;
      const srcNorm = getSmoothNormals(prim);
      const vCount = Math.floor(pos.length / 3);
      const worldPos = new Float32Array(vCount * 3);
      const worldNorm = new Float32Array(vCount * 3);

      let zAcc = 0;
      for (let v = 0; v < vCount; v++) {
        const px = pos[v * 3]!;
        const py = pos[v * 3 + 1]!;
        const pz = pos[v * 3 + 2]!;
        const nx = srcNorm[v * 3]!;
        const ny = srcNorm[v * 3 + 1]!;
        const nz = srcNorm[v * 3 + 2]!;
        let wx = 0, wy = 0, wz = 0;
        let wnx = 0, wny = 0, wnz = 0;
        if (skinMats && prim.joints && prim.weights) {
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
        } else {
          wx = world[0]! * px + world[4]! * py + world[8]! * pz + world[12]!;
          wy = world[1]! * px + world[5]! * py + world[9]! * pz + world[13]!;
          wz = world[2]! * px + world[6]! * py + world[10]! * pz + world[14]!;
          wnx = world[0]! * nx + world[4]! * ny + world[8]! * nz;
          wny = world[1]! * nx + world[5]! * ny + world[9]! * nz;
          wnz = world[2]! * nx + world[6]! * ny + world[10]! * nz;
        }
        const nLen = Math.hypot(wnx, wny, wnz) || 1;
        worldPos[v * 3] = wx;
        worldPos[v * 3 + 1] = wy;
        worldPos[v * 3 + 2] = wz;
        worldNorm[v * 3] = wnx / nLen;
        worldNorm[v * 3 + 1] = wny / nLen;
        worldNorm[v * 3 + 2] = wnz / nLen;
        if (encodeIds) {
          zAcc += view[2]! * wx + view[6]! * wy + view[10]! * wz + view[14]!;
        }
      }

      if (litEntry && vCount > 0) {
        litEntry.zSum += zAcc;
        litEntry.count += vCount;
      }
      if (shadowEntry && shadowEntry !== litEntry && vCount > 0) {
        shadowEntry.zSum += zAcc;
        shadowEntry.count += vCount;
      }

      const idx = prim.indices;
      for (let ti = 0; ti + 2 < idx.length; ti += 3) {
        const i0 = idx[ti]! * 3;
        const i1 = idx[ti + 1]! * 3;
        const i2 = idx[ti + 2]! * 3;
        const base = outVerts * 3;

        positions[base] = worldPos[i0]!;
        positions[base + 1] = worldPos[i0 + 1]!;
        positions[base + 2] = worldPos[i0 + 2]!;
        positions[base + 3] = worldPos[i1]!;
        positions[base + 4] = worldPos[i1 + 1]!;
        positions[base + 5] = worldPos[i1 + 2]!;
        positions[base + 6] = worldPos[i2]!;
        positions[base + 7] = worldPos[i2 + 1]!;
        positions[base + 8] = worldPos[i2 + 2]!;

        normals[base] = worldNorm[i0]!;
        normals[base + 1] = worldNorm[i0 + 1]!;
        normals[base + 2] = worldNorm[i0 + 2]!;
        normals[base + 3] = worldNorm[i1]!;
        normals[base + 4] = worldNorm[i1 + 1]!;
        normals[base + 5] = worldNorm[i1 + 2]!;
        normals[base + 6] = worldNorm[i2]!;
        normals[base + 7] = worldNorm[i2 + 1]!;
        normals[base + 8] = worldNorm[i2 + 2]!;

        for (let k = 0; k < 3; k++) {
          const o = base + k * 3;
          litColors[o] = litRgb[0];
          litColors[o + 1] = litRgb[1];
          litColors[o + 2] = litRgb[2];
          shadowColors[o] = shadowRgb[0];
          shadowColors[o + 1] = shadowRgb[1];
          shadowColors[o + 2] = shadowRgb[2];
        }
        outVerts += 3;
      }
    }
  }

  return {
    positions: positions.subarray(0, outVerts * 3),
    normals: normals.subarray(0, outVerts * 3),
    litColors: litColors.subarray(0, outVerts * 3),
    shadowColors: shadowColors.subarray(0, outVerts * 3),
    vertexCount: outVerts,
    idEntries,
  };
}

function drawPacked(
  state: GlCelState,
  packed: PackedScene,
  cam: ResolvedCamera,
  width: number,
  height: number,
  opts: Stamp3dPreviewOptions,
  zfar: number,
): void {
  const { canvas, gl } = state;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  gl.viewport(0, 0, width, height);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  if (packed.vertexCount === 0) return;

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

  const bindAttr = (buf: WebGLBuffer, loc: number, data: Float32Array) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
  };
  bindAttr(state.posBuf, state.aPos, packed.positions);
  bindAttr(state.normBuf, state.aNorm, packed.normals);
  bindAttr(state.litBuf, state.aLitColor, packed.litColors);
  bindAttr(state.shadowBuf, state.aShadowColor, packed.shadowColors);

  gl.drawArrays(gl.TRIANGLES, 0, packed.vertexCount);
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
  const packed = packPosedScene(scene, cam, opts, false);
  drawPacked(state, packed, cam, w, h, opts, zfar);
  return state.canvas;
}

/**
 * Render discrete un-antialiased color-region masks ready for Potrace tracing.
 *
 * Uses a mathematically watertight bleed rule:
 *   When building the binary mask for region rank `r`, neighbor pixels with
 *   `rank(neighbor) > r` are expanded by 1 px underneath `rank(neighbor)` (and
 *   background `0` is NEVER expanded into). Painting the traced masks in rank
 *   order with `PaintMode.Over` produces a 100% gap-free native DCEL planar
 *   map with a razor-sharp silhouette and silky-smooth shadow terminator.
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

  const packed = packPosedScene(scene, cam, opts, true);
  drawPacked(state, packed, cam, w, h, opts, zfar);

  const gl = state.gl;
  const pixels = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

  // Flip vertically (WebGL origin is bottom-left) and extract raw IDs.
  const idGrid = new Int32Array(w * h);
  const present = new Set<number>();
  for (let y = 0; y < h; y++) {
    const srcRow = (h - 1 - y) * w * 4;
    const dstRow = y * w;
    for (let x = 0; x < w; x++) {
      const si = srcRow + x * 4;
      if (pixels[si + 3]! < 128) continue;
      const id = pixels[si]! | (pixels[si + 1]! << 8) | (pixels[si + 2]! << 16);
      if (id > 0 && packed.idEntries.has(id)) {
        idGrid[dstRow + x] = id;
        present.add(id);
      }
    }
  }

  if (present.size === 0) {
    return { width: w, height: h, regions: [] };
  }

  // Order visible regions: lit before shadow, farthest mean Z first.
  const orderedEntries = [...present]
    .map((id) => packed.idEntries.get(id)!)
    .sort((a, b) => {
      if (a.isShadow !== b.isShadow) return a.isShadow ? 1 : -1;
      const za = a.count > 0 ? a.zSum / a.count : 0;
      const zb = b.count > 0 ? b.zSum / b.count : 0;
      return za - zb;
    });

  // Remap raw IDs to dense paint ranks 1..K.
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
  const pad = 2; // 1 px bleed + 1 px transparent border for clean Potrace framing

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
          // 1-px under-bleed into regions painted strictly AFTER `r` (never background 0).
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
