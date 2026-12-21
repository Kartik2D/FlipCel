/**
 * Self-contained glTF 2.0 binary (.glb) parser with zero runtime dependencies.
 * Supports meshes (TRIANGLES), materials (baseColorFactor + doubleSided),
 * scene graph nodes (TRS + matrix), cameras (perspective + orthographic),
 * punctual lights (KHR_lights_punctual), skeletal skins, and animations
 * (STEP, LINEAR, CUBICSPLINE).
 */

export type GlbVec3 = [number, number, number];
export type GlbQuat = [number, number, number, number];

export interface GlbMaterial {
  index: number;
  name: string;
  baseColorFactor: [number, number, number, number];
  /** sRGB #rrggbb derived from baseColorFactor. */
  color: string;
  doubleSided: boolean;
}

export interface GlbPrimitive {
  /** Flat xyz positions (length = vertexCount * 3). */
  positions: Float32Array;
  /** Flat xyz vertex normals (length = vertexCount * 3), or null if omitted. */
  normals: Float32Array | null;
  /** Triangle vertex indices (length = triCount * 3). */
  indices: Uint32Array;
  /** Optional JOINTS_0 (4 joint indices per vertex). */
  joints: Uint16Array | null;
  /** Optional WEIGHTS_0 (4 normalized weights per vertex). */
  weights: Float32Array | null;
  /** Material index into scene.materials, or -1 if none. */
  material: number;
}

export interface GlbMesh {
  index: number;
  name: string;
  primitives: GlbPrimitive[];
}

export interface GlbCamera {
  index: number;
  nodeIndex: number;
  name: string;
  type: "perspective" | "orthographic";
  yfov: number;
  znear: number;
  zfar: number;
  aspectRatio: number | null;
  xmag: number;
  ymag: number;
}

export interface GlbLight {
  index: number;
  nodeIndex: number;
  name: string;
  type: "directional" | "point" | "spot";
  color: GlbVec3;
  intensity: number;
}

export interface GlbSkin {
  index: number;
  name: string;
  joints: number[];
  /** 16 floats per joint (column-major 4x4). */
  inverseBindMatrices: Float32Array;
}

export type GlbAnimPath = "translation" | "rotation" | "scale";
export type GlbInterpolation = "STEP" | "LINEAR" | "CUBICSPLINE";

export interface GlbAnimationSampler {
  input: Float32Array;
  output: Float32Array;
  interpolation: GlbInterpolation;
}

export interface GlbAnimationChannel {
  targetNode: number;
  path: GlbAnimPath;
  samplerIndex: number;
}

export interface GlbAnimation {
  index: number;
  name: string;
  duration: number;
  samplers: GlbAnimationSampler[];
  channels: GlbAnimationChannel[];
}

export interface GlbNode {
  index: number;
  name: string;
  children: number[];
  mesh: number | null;
  camera: number | null;
  skin: number | null;
  light: number | null;
  /** Column-major 4x4 matrix if specified directly, else null. */
  matrix: Float32Array | null;
  translation: GlbVec3;
  rotation: GlbQuat;
  scale: GlbVec3;
}

export interface GlbScene {
  nodes: GlbNode[];
  rootNodes: number[];
  meshes: GlbMesh[];
  materials: GlbMaterial[];
  cameras: GlbCamera[];
  lights: GlbLight[];
  skins: GlbSkin[];
  animations: GlbAnimation[];
}

export interface GlbSummary {
  meshCount: number;
  triangleCount: number;
  materialCount: number;
  cameras: Array<{ index: number; name: string; type: "perspective" | "orthographic" }>;
  lights: Array<{ index: number; name: string; type: "directional" | "point" | "spot" }>;
  animations: Array<{ index: number; name: string; duration: number }>;
}

// ------------------------------------------------------------
// Raw glTF JSON interfaces
// ------------------------------------------------------------

interface RawGltf {
  asset?: { version?: string };
  scene?: number;
  scenes?: Array<{ name?: string; nodes?: number[] }>;
  nodes?: Array<{
    name?: string;
    children?: number[];
    mesh?: number;
    camera?: number;
    skin?: number;
    matrix?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
    extensions?: {
      KHR_lights_punctual?: { light?: number };
    };
  }>;
  meshes?: Array<{
    name?: string;
    primitives?: Array<{
      attributes?: Record<string, number>;
      indices?: number;
      material?: number;
      mode?: number;
    }>;
  }>;
  materials?: Array<{
    name?: string;
    doubleSided?: boolean;
    pbrMetallicRoughness?: {
      baseColorFactor?: number[];
    };
  }>;
  cameras?: Array<{
    name?: string;
    type?: string;
    perspective?: {
      aspectRatio?: number;
      yfov?: number;
      znear?: number;
      zfar?: number;
    };
    orthographic?: {
      xmag?: number;
      ymag?: number;
      znear?: number;
      zfar?: number;
    };
  }>;
  skins?: Array<{
    name?: string;
    inverseBindMatrices?: number;
    joints?: number[];
  }>;
  animations?: Array<{
    name?: string;
    channels?: Array<{
      sampler: number;
      target?: { node?: number; path?: string };
    }>;
    samplers?: Array<{
      input: number;
      output: number;
      interpolation?: string;
    }>;
  }>;
  accessors?: Array<{
    bufferView?: number;
    byteOffset?: number;
    componentType: number;
    normalized?: boolean;
    count: number;
    type: string;
    sparse?: {
      count: number;
      indices: { bufferView: number; byteOffset?: number; componentType: number };
      values: { bufferView: number; byteOffset?: number };
    };
  }>;
  bufferViews?: Array<{
    buffer: number;
    byteOffset?: number;
    byteLength: number;
    byteStride?: number;
  }>;
  buffers?: Array<{
    uri?: string;
    byteLength: number;
  }>;
  extensions?: {
    KHR_lights_punctual?: {
      lights?: Array<{
        name?: string;
        type?: string;
        color?: number[];
        intensity?: number;
      }>;
    };
  };
}

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

const TYPE_COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};

function componentByteSize(componentType: number): number {
  switch (componentType) {
    case 5120:
    case 5121:
      return 1;
    case 5122:
    case 5123:
      return 2;
    case 5125:
    case 5126:
      return 4;
    default:
      throw new Error("Unsupported glTF accessor componentType: " + componentType);
  }
}

function readComponent(view: DataView, offset: number, componentType: number): number {
  switch (componentType) {
    case 5120:
      return view.getInt8(offset);
    case 5121:
      return view.getUint8(offset);
    case 5122:
      return view.getInt16(offset, true);
    case 5123:
      return view.getUint16(offset, true);
    case 5125:
      return view.getUint32(offset, true);
    case 5126:
      return view.getFloat32(offset, true);
    default:
      throw new Error("Unsupported glTF accessor componentType: " + componentType);
  }
}

function normalizeComponent(value: number, componentType: number): number {
  switch (componentType) {
    case 5120:
      return Math.max(value / 127, -1);
    case 5121:
      return value / 255;
    case 5122:
      return Math.max(value / 32767, -1);
    case 5123:
      return value / 65535;
    default:
      return value;
  }
}

/** Convert linear RGB [0..1] to sRGB #rrggbb. */
export function linearRgbToSrgbHex(r: number, g: number, b: number): string {
  const toSrgb = (c: number): number => {
    const clamped = Math.max(0, Math.min(1, c));
    const s =
      clamped <= 0.0031308
        ? 12.92 * clamped
        : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
    return Math.max(0, Math.min(255, Math.round(s * 255)));
  };
  const hex = (n: number) => n.toString(16).padStart(2, "0");
  return "#" + hex(toSrgb(r)) + hex(toSrgb(g)) + hex(toSrgb(b));
}

function decodeBase64DataUri(uri: string): Uint8Array {
  const comma = uri.indexOf(",");
  if (comma < 0) throw new Error("Invalid data URI in glTF buffer.");
  const b64 = uri.slice(comma + 1);
  if (typeof atob === "function") {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  const buf = (globalThis as { Buffer?: { from(s: string, enc: string): Uint8Array } }).Buffer;
  if (buf) return new Uint8Array(buf.from(b64, "base64"));
  throw new Error("Base64 decoding is unavailable in this environment.");
}

/**
 * Parse a binary glTF 2.0 (.glb) ArrayBuffer into a structured GlbScene.
 */
export function parseGlb(buffer: ArrayBuffer | Uint8Array): GlbScene {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 12) {
    throw new Error("File is too small to be a valid .glb file.");
  }

  const headerView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = headerView.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error("Invalid .glb header magic (not a binary glTF 2.0 file).");
  }
  const version = headerView.getUint32(4, true);
  if (version !== 2) {
    throw new Error("Unsupported glTF version " + version + " (expected 2).");
  }
  const totalLength = headerView.getUint32(8, true);
  if (totalLength > bytes.byteLength) {
    throw new Error("Truncated .glb file.");
  }

  let jsonBytes: Uint8Array | null = null;
  let binBytes: Uint8Array | null = null;
  let offset = 12;

  while (offset + 8 <= totalLength) {
    const chunkLength = headerView.getUint32(offset, true);
    const chunkType = headerView.getUint32(offset + 4, true);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLength;
    if (dataEnd > bytes.byteLength) {
      throw new Error("Truncated chunk in .glb file.");
    }
    if (chunkType === CHUNK_JSON && !jsonBytes) {
      jsonBytes = bytes.subarray(dataStart, dataEnd);
    } else if (chunkType === CHUNK_BIN && !binBytes) {
      binBytes = bytes.subarray(dataStart, dataEnd);
    }
    offset = dataEnd;
  }

  if (!jsonBytes) {
    throw new Error("Missing JSON chunk in .glb file.");
  }

  const jsonText = new TextDecoder("utf-8").decode(jsonBytes);
  let gltf: RawGltf;
  try {
    gltf = JSON.parse(jsonText) as RawGltf;
  } catch {
    throw new Error("Failed to parse JSON chunk in .glb file.");
  }

  // Resolve buffers
  const rawBuffers = gltf.buffers ?? [];
  const resolvedBuffers: Uint8Array[] = rawBuffers.map((b, idx) => {
    if (!b.uri) {
      if (idx === 0 && binBytes) return binBytes;
      return new Uint8Array(b.byteLength);
    }
    if (b.uri.startsWith("data:")) {
      return decodeBase64DataUri(b.uri);
    }
    throw new Error(
      'External buffer URI "' + b.uri + '" is not supported; export a self-contained .glb file.',
    );
  });

  const bufferViews = gltf.bufferViews ?? [];
  const accessors = gltf.accessors ?? [];

  function readAccessorFloat32(accessorIndex: number): Float32Array {
    const acc = accessors[accessorIndex];
    if (!acc) throw new Error("Missing glTF accessor " + accessorIndex + ".");
    const numComp = TYPE_COMPONENTS[acc.type];
    if (!numComp) throw new Error('Unsupported glTF accessor type "' + acc.type + '".');
    const compSize = componentByteSize(acc.componentType);
    const out = new Float32Array(acc.count * numComp);

    if (acc.bufferView !== undefined) {
      const bv = bufferViews[acc.bufferView];
      if (!bv) throw new Error("Missing glTF bufferView " + acc.bufferView + ".");
      const buf = resolvedBuffers[bv.buffer];
      if (!buf) throw new Error("Missing glTF buffer " + bv.buffer + ".");
      const baseOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
      const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : compSize * numComp;
      const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

      for (let i = 0; i < acc.count; i++) {
        const elemOffset = baseOffset + i * stride;
        for (let c = 0; c < numComp; c++) {
          const raw = readComponent(view, elemOffset + c * compSize, acc.componentType);
          out[i * numComp + c] = acc.normalized
            ? normalizeComponent(raw, acc.componentType)
            : raw;
        }
      }
    }

    if (acc.sparse && acc.sparse.count > 0) {
      const sp = acc.sparse;
      const idxBv = bufferViews[sp.indices.bufferView];
      const valBv = bufferViews[sp.values.bufferView];
      if (idxBv && valBv) {
        const idxBuf = resolvedBuffers[idxBv.buffer];
        const valBuf = resolvedBuffers[valBv.buffer];
        const idxView = new DataView(idxBuf.buffer, idxBuf.byteOffset, idxBuf.byteLength);
        const valView = new DataView(valBuf.buffer, valBuf.byteOffset, valBuf.byteLength);
        const idxBase = (idxBv.byteOffset ?? 0) + (sp.indices.byteOffset ?? 0);
        const valBase = (valBv.byteOffset ?? 0) + (sp.values.byteOffset ?? 0);
        const idxSize = componentByteSize(sp.indices.componentType);
        for (let k = 0; k < sp.count; k++) {
          const targetIdx = readComponent(idxView, idxBase + k * idxSize, sp.indices.componentType);
          const vOff = valBase + k * numComp * compSize;
          for (let c = 0; c < numComp; c++) {
            const raw = readComponent(valView, vOff + c * compSize, acc.componentType);
            out[targetIdx * numComp + c] = acc.normalized
              ? normalizeComponent(raw, acc.componentType)
              : raw;
          }
        }
      }
    }

    return out;
  }

  function readAccessorUint32(accessorIndex: number): Uint32Array {
    const acc = accessors[accessorIndex];
    if (!acc) throw new Error("Missing glTF accessor " + accessorIndex + ".");
    const numComp = TYPE_COMPONENTS[acc.type];
    const compSize = componentByteSize(acc.componentType);
    const out = new Uint32Array(acc.count * numComp);
    if (acc.bufferView === undefined) return out;
    const bv = bufferViews[acc.bufferView];
    if (!bv) throw new Error("Missing glTF bufferView " + acc.bufferView + ".");
    const buf = resolvedBuffers[bv.buffer];
    const baseOffset = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
    const stride = bv.byteStride && bv.byteStride > 0 ? bv.byteStride : compSize * numComp;
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    for (let i = 0; i < acc.count; i++) {
      const elemOffset = baseOffset + i * stride;
      for (let c = 0; c < numComp; c++) {
        out[i * numComp + c] = readComponent(view, elemOffset + c * compSize, acc.componentType);
      }
    }
    return out;
  }

  function readAccessorUint16(accessorIndex: number): Uint16Array {
    const u32 = readAccessorUint32(accessorIndex);
    const out = new Uint16Array(u32.length);
    for (let i = 0; i < u32.length; i++) out[i] = u32[i];
    return out;
  }

  // Materials
  const materials: GlbMaterial[] = (gltf.materials ?? []).map((m, index) => {
    const bcf = m.pbrMetallicRoughness?.baseColorFactor;
    const factor: [number, number, number, number] =
      bcf && bcf.length >= 4
        ? [bcf[0], bcf[1], bcf[2], bcf[3]]
        : bcf && bcf.length === 3
          ? [bcf[0], bcf[1], bcf[2], 1]
          : [0.8, 0.8, 0.8, 1];
    return {
      index,
      name: m.name?.trim() || "Material " + (index + 1),
      baseColorFactor: factor,
      color: linearRgbToSrgbHex(factor[0], factor[1], factor[2]),
      doubleSided: Boolean(m.doubleSided),
    };
  });

  // Meshes
  const meshes: GlbMesh[] = (gltf.meshes ?? []).map((mesh, index) => {
    const primitives: GlbPrimitive[] = [];
    for (const prim of mesh.primitives ?? []) {
      const mode = prim.mode ?? 4;
      if (mode !== 4) continue; // Only TRIANGLES
      const posAcc = prim.attributes?.POSITION;
      if (posAcc === undefined) continue;
      const positions = readAccessorFloat32(posAcc);
      const vertexCount = Math.floor(positions.length / 3);
      if (vertexCount < 3) continue;

      const normAcc = prim.attributes?.NORMAL;
      const normals = normAcc !== undefined ? readAccessorFloat32(normAcc) : null;

      const jointsAcc = prim.attributes?.JOINTS_0;
      const weightsAcc = prim.attributes?.WEIGHTS_0;
      const joints = jointsAcc !== undefined ? readAccessorUint16(jointsAcc) : null;
      const weights = weightsAcc !== undefined ? readAccessorFloat32(weightsAcc) : null;

      let indices: Uint32Array;
      if (prim.indices !== undefined) {
        indices = readAccessorUint32(prim.indices);
      } else {
        indices = new Uint32Array(vertexCount);
        for (let i = 0; i < vertexCount; i++) indices[i] = i;
      }

      primitives.push({
        positions,
        normals,
        indices,
        joints,
        weights,
        material: prim.material !== undefined ? prim.material : -1,
      });
    }
    return {
      index,
      name: mesh.name?.trim() || "Mesh " + (index + 1),
      primitives,
    };
  });

  // Nodes
  const nodes: GlbNode[] = (gltf.nodes ?? []).map((n, index) => ({
    index,
    name: n.name?.trim() || "Node " + (index + 1),
    children: n.children ? [...n.children] : [],
    mesh: n.mesh !== undefined ? n.mesh : null,
    camera: n.camera !== undefined ? n.camera : null,
    skin: n.skin !== undefined ? n.skin : null,
    light:
      n.extensions?.KHR_lights_punctual?.light !== undefined
        ? n.extensions.KHR_lights_punctual.light
        : null,
    matrix: n.matrix && n.matrix.length === 16 ? new Float32Array(n.matrix) : null,
    translation:
      n.translation && n.translation.length >= 3
        ? [n.translation[0], n.translation[1], n.translation[2]]
        : [0, 0, 0],
    rotation:
      n.rotation && n.rotation.length >= 4
        ? [n.rotation[0], n.rotation[1], n.rotation[2], n.rotation[3]]
        : [0, 0, 0, 1],
    scale:
      n.scale && n.scale.length >= 3
        ? [n.scale[0], n.scale[1], n.scale[2]]
        : [1, 1, 1],
  }));

  // Root nodes from default scene
  const defaultSceneIdx = gltf.scene ?? 0;
  const activeScene = gltf.scenes?.[defaultSceneIdx] ?? gltf.scenes?.[0];
  let rootNodes: number[];
  if (activeScene?.nodes && activeScene.nodes.length > 0) {
    rootNodes = [...activeScene.nodes];
  } else {
    const childSet = new Set<number>();
    for (const n of nodes) for (const c of n.children) childSet.add(c);
    rootNodes = nodes.filter((n) => !childSet.has(n.index)).map((n) => n.index);
  }

  // Cameras (linked to scene nodes)
  const rawCameras = gltf.cameras ?? [];
  const cameras: GlbCamera[] = [];
  for (const node of nodes) {
    if (node.camera === null) continue;
    const raw = rawCameras[node.camera];
    if (!raw) continue;
    const type = raw.type === "orthographic" ? "orthographic" : "perspective";
    cameras.push({
      index: cameras.length,
      nodeIndex: node.index,
      name: raw.name?.trim() || node.name || "Camera " + (cameras.length + 1),
      type,
      yfov: raw.perspective?.yfov ?? (45 * Math.PI) / 180,
      znear:
        type === "perspective"
          ? Math.max(1e-4, raw.perspective?.znear ?? 0.1)
          : Math.max(1e-4, raw.orthographic?.znear ?? 0.1),
      zfar:
        type === "perspective"
          ? raw.perspective?.zfar ?? 1000
          : raw.orthographic?.zfar ?? 1000,
      aspectRatio: raw.perspective?.aspectRatio ?? null,
      xmag: raw.orthographic?.xmag ?? 1,
      ymag: raw.orthographic?.ymag ?? 1,
    });
  }

  // Lights (KHR_lights_punctual, linked to scene nodes)
  const rawLights = gltf.extensions?.KHR_lights_punctual?.lights ?? [];
  const lights: GlbLight[] = [];
  for (const node of nodes) {
    if (node.light === null) continue;
    const raw = rawLights[node.light];
    if (!raw) continue;
    const type =
      raw.type === "point" || raw.type === "spot" ? raw.type : "directional";
    lights.push({
      index: lights.length,
      nodeIndex: node.index,
      name: raw.name?.trim() || node.name || "Light " + (lights.length + 1),
      type,
      color:
        raw.color && raw.color.length >= 3
          ? [raw.color[0], raw.color[1], raw.color[2]]
          : [1, 1, 1],
      intensity: raw.intensity ?? 1,
    });
  }

  // Skins
  const skins: GlbSkin[] = (gltf.skins ?? []).map((skin, index) => {
    const joints = skin.joints ? [...skin.joints] : [];
    let inverseBindMatrices: Float32Array;
    if (skin.inverseBindMatrices !== undefined) {
      inverseBindMatrices = readAccessorFloat32(skin.inverseBindMatrices);
    } else {
      inverseBindMatrices = new Float32Array(joints.length * 16);
      for (let j = 0; j < joints.length; j++) {
        inverseBindMatrices[j * 16 + 0] = 1;
        inverseBindMatrices[j * 16 + 5] = 1;
        inverseBindMatrices[j * 16 + 10] = 1;
        inverseBindMatrices[j * 16 + 15] = 1;
      }
    }
    return {
      index,
      name: skin.name?.trim() || "Skin " + (index + 1),
      joints,
      inverseBindMatrices,
    };
  });

  // Animations
  const animations: GlbAnimation[] = (gltf.animations ?? []).map((anim, index) => {
    const samplers: GlbAnimationSampler[] = (anim.samplers ?? []).map((s) => {
      const interp =
        s.interpolation === "STEP" || s.interpolation === "CUBICSPLINE"
          ? s.interpolation
          : "LINEAR";
      return {
        input: readAccessorFloat32(s.input),
        output: readAccessorFloat32(s.output),
        interpolation: interp,
      };
    });

    let duration = 0;
    for (const s of samplers) {
      if (s.input.length > 0) {
        const last = s.input[s.input.length - 1];
        if (last > duration) duration = last;
      }
    }

    const channels: GlbAnimationChannel[] = [];
    for (const ch of anim.channels ?? []) {
      const targetNode = ch.target?.node;
      const path = ch.target?.path;
      if (targetNode === undefined) continue;
      if (path !== "translation" && path !== "rotation" && path !== "scale") continue;
      if (!samplers[ch.sampler]) continue;
      channels.push({
        targetNode,
        path,
        samplerIndex: ch.sampler,
      });
    }

    return {
      index,
      name: anim.name?.trim() || "Animation " + (index + 1),
      duration,
      samplers,
      channels,
    };
  });

  return {
    nodes,
    rootNodes,
    meshes,
    materials,
    cameras,
    lights,
    skins,
    animations,
  };
}

export function summarizeGlb(scene: GlbScene): GlbSummary {
  let triangleCount = 0;
  for (const m of scene.meshes) {
    for (const p of m.primitives) {
      triangleCount += Math.floor(p.indices.length / 3);
    }
  }
  return {
    meshCount: scene.meshes.length,
    triangleCount,
    materialCount: scene.materials.length,
    cameras: scene.cameras.map((c) => ({ index: c.index, name: c.name, type: c.type })),
    lights: scene.lights.map((l) => ({ index: l.index, name: l.name, type: l.type })),
    animations: scene.animations.map((a) => ({
      index: a.index,
      name: a.name,
      duration: a.duration,
    })),
  };
}

