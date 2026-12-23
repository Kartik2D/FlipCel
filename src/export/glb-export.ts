/**
 * glTF 2.0 binary (.glb) 3D vector mesh exporter for FlipCel.
 *
 * Converts 2D vector regions (fills with even-odd holes & symbol instances)
 * into triangulated 3D meshes with optional extrusion and per-layer Z spacing.
 * Multi-frame ranges export as a single animated .glb using STEP scale-swap
 * channels (and deduplicated held frames).
 *
 * Zero external dependencies.
 */
import type { DocumentManager, FrameTag } from "../document/document";
import {
  childFrameFor,
  resolveSymbolFrame,
  type SymbolPlayback,
  type SymbolResolver,
} from "../document/symbols";
import type { StageSettings } from "../state/document-ui";
import {
  isLayerEffectivelyVisible,
  layerStore,
} from "../state/document-ui";
import { contentCache, isImageContent } from "../vector/content";
import { mulAffine, type Affine } from "../vector/kernel";
import type { Palette } from "../vector/palette";
import type { ExportFile } from "./download";
import {
  appendPolygonMesh,
  flattenRing,
  resolveEvenOddPolygons,
  type MeshBuffers,
  type PolygonWithHoles,
  type Vec2,
} from "./polygon-triangulate";
import { appendPillowMesh, type PillowBevel } from "./pillow-bevel";

export type GlbExportOptions = {
  /** Extrusion thickness in stage pixels (0 = flat double-sided cards). */
  extrudeDepth: number;
  /** Z gap between adjacent layers in stage pixels. */
  layerSpacing: number;
  /** When false, add a stage background plane behind all layers. */
  transparentStage: boolean;
  /** Inclusive 1-based start frame. */
  frameFrom: number;
  /** Inclusive 1-based end frame. */
  frameTo: number;
  /** Curve flattening tolerance in stage pixels (lower = smoother curves). */
  curveTolerance: number;
  /** Bevel Depth, 0–100%. How far the bevel reaches inward; 100% = fully puffed pillow with no flat top, 0% = straight-sided extrusion. */
  bevelDepth: number;
  /** Bevel Roundness, 0–1. 0.5 = round, toward 1 = boxy, toward 0 = pinched. */
  bevelRoundness: number;
  /** Bevel Segments, 1–64. */
  bevelSegments: number;
};

export const DEFAULT_GLB_EXPORT_OPTIONS: GlbExportOptions = {
  extrudeDepth: 20,
  layerSpacing: 4,
  transparentStage: true,
  frameFrom: 1,
  frameTo: 1,
  curveTolerance: 0.75,
  bevelDepth: 100,
  bevelRoundness: 0.5,
  bevelSegments: 10,
};

export type GlbExportResult = {
  files: ExportFile[];
};

// ------------------------------------------------------------
// Color parsing & sRGB -> linear conversion (glTF 2.0 spec)
// ------------------------------------------------------------

function srgbToLinear(c: number): number {
  const v = Math.max(0, Math.min(1, c));
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function parseColorRgba(color: string): [number, number, number, number] {
  const s = color.trim();
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16) / 255;
      const g = parseInt(hex[1]! + hex[1]!, 16) / 255;
      const b = parseInt(hex[2]! + hex[2]!, 16) / 255;
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) / 255 : 1;
      return [r, g, b, a];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16) / 255;
      const g = parseInt(hex.slice(2, 4), 16) / 255;
      const b = parseInt(hex.slice(4, 6), 16) / 255;
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      return [r, g, b, a];
    }
  }
  const m = s.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i,
  );
  if (m) {
    return [
      Math.max(0, Math.min(255, Number(m[1]))) / 255,
      Math.max(0, Math.min(255, Number(m[2]))) / 255,
      Math.max(0, Math.min(255, Number(m[3]))) / 255,
      m[4] !== undefined ? Math.max(0, Math.min(1, Number(m[4]))) : 1,
    ];
  }
  return [0.8, 0.8, 0.8, 1];
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

function sanitizeFileBase(name: string): string {
  const trimmed = name.trim().replace(/\.json$/i, "");
  const s = trimmed.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "flipcel";
}

function clampFrameRange(
  from1: number,
  to1: number,
  duration: number,
): { from0: number; to0: number } {
  const max1 = Math.max(1, duration);
  let a = Math.round(Number.isFinite(from1) ? from1 : 1);
  let b = Math.round(Number.isFinite(to1) ? to1 : a);
  a = Math.min(max1, Math.max(1, a));
  b = Math.min(max1, Math.max(1, b));
  if (b < a) [a, b] = [b, a];
  return { from0: a - 1, to0: b - 1 };
}

function playbackKey(p: SymbolPlayback | number): string {
  if (typeof p === "number") return String(p);
  if (!p.goto) return String(p.elapsed);
  return p.goto.kind === "tag"
    ? `${p.elapsed}:t:${p.goto.tagId}`
    : `${p.elapsed}:f:${p.goto.frame}`;
}

function visibleLayers(): Array<{ id: string; name: string }> {
  const { layers, soloLayerId } = layerStore.get();
  return layers
    .filter(
      (l) =>
        l.kind !== "stage" && isLayerEffectivelyVisible(l, soloLayerId),
    )
    .map((l) => ({ id: l.id, name: l.name }));
}

// ------------------------------------------------------------
// Vector content -> per-material 3D mesh buffers
// ------------------------------------------------------------

const MAX_SYMBOL_DEPTH = 8;

interface ColorBucket {
  color: string;
  opacity: number;
  buffers: MeshBuffers;
}

function collectContentMeshes(
  json: string,
  palette: Palette,
  resolver: SymbolResolver,
  xf: Affine | null,
  elapsed: SymbolPlayback | number,
  opacity: number,
  depth: number,
  stageW: number,
  stageH: number,
  pxToWorld: number,
  zBack: number,
  zFront: number,
  curveTolerance: number,
  buckets: Map<string, ColorBucket>,
  bevel: PillowBevel | null,
): void {
  if (depth >= MAX_SYMBOL_DEPTH || !json || isImageContent(json)) return;
  const { layer, content } = contentCache.get(json);
  const cx = stageW * 0.5;
  const cy = stageH * 0.5;

  if (layer) {
    for (const region of layer.regions()) {
      const color = palette.colorOf(region.fill);
      if (!color) continue;
      const flatRings: Vec2[][] = [];
      for (const ring of region.rings) {
        const ptsPx = flattenRing(ring, xf, curveTolerance);
        if (ptsPx.length < 3) continue;
        // Convert pixel coords (Y-down) -> glTF world coords (Y-up, centered).
        const ptsWorld: Vec2[] = new Array(ptsPx.length);
        for (let i = 0; i < ptsPx.length; i++) {
          const p = ptsPx[i]!;
          ptsWorld[i] = [(p[0] - cx) * pxToWorld, -(p[1] - cy) * pxToWorld];
        }
        flatRings.push(ptsWorld);
      }
      if (flatRings.length === 0) continue;

      const polys = resolveEvenOddPolygons(flatRings);
      if (polys.length === 0) continue;

      const opKey = Math.round(opacity * 1000);
      const key = `${color.toLowerCase()}|${opKey}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          color,
          opacity,
          buffers: { positions: [], normals: [], indices: [] },
        };
        buckets.set(key, bucket);
      }
      for (const poly of polys) {
        appendShapeMesh(poly, zBack, zFront, bucket.buffers, bevel);
      }
    }
  }

  for (const inst of content.instances) {
    const symbol = resolver.getSymbol(inst.symbol);
    if (!symbol) continue;
    const frame = childFrameFor(inst, elapsed, symbol);
    const m = xf ? mulAffine(xf, inst.matrix) : inst.matrix;
    const nextOpacity = opacity * (inst.opacity ?? 1);
    for (const l of resolveSymbolFrame(symbol, frame, resolver)) {
      collectContentMeshes(
        l.json,
        palette,
        resolver,
        m,
        l.playback,
        nextOpacity,
        depth + 1,
        stageW,
        stageH,
        pxToWorld,
        zBack,
        zFront,
        curveTolerance,
        buckets,
        bevel,
      );
    }
  }
}

/**
 * Plain extrusion (flat caps + straight walls), or the Easy Draw pillow bevel
 * when beveling is on and the shape is extruded.
 */
function appendShapeMesh(
  poly: PolygonWithHoles,
  zBack: number,
  zFront: number,
  out: MeshBuffers,
  bevel: PillowBevel | null,
): void {
  if (bevel && bevel.depth > 0 && appendPillowMesh(poly, zBack, zFront, bevel, out)) {
    return;
  }
  appendPolygonMesh(poly, zBack, zFront, out);
}

// ------------------------------------------------------------
// glTF 2.0 binary (.glb) builder
// ------------------------------------------------------------

interface GltfBufferView {
  buffer: number;
  byteOffset: number;
  byteLength: number;
  target?: number;
}

interface GltfAccessor {
  bufferView: number;
  componentType: number;
  count: number;
  type: "SCALAR" | "VEC3";
  min?: number[];
  max?: number[];
}

interface GltfMaterial {
  name: string;
  pbrMetallicRoughness: {
    baseColorFactor: [number, number, number, number];
    metallicFactor: number;
    roughnessFactor: number;
  };
  alphaMode?: "BLEND" | "OPAQUE";
  doubleSided?: boolean;
}

interface GltfPrimitive {
  attributes: { POSITION: number; NORMAL: number };
  indices: number;
  material: number;
}

interface GltfMesh {
  name: string;
  primitives: GltfPrimitive[];
}

interface GltfNode {
  name: string;
  children?: number[];
  mesh?: number;
  scale?: [number, number, number];
}

interface GltfAnimationSampler {
  input: number;
  interpolation: "STEP";
  output: number;
}

interface GltfAnimationChannel {
  sampler: number;
  target: { node: number; path: "scale" };
}

interface GltfAnimation {
  name: string;
  samplers: GltfAnimationSampler[];
  channels: GltfAnimationChannel[];
}

const COMP_UNSIGNED_SHORT = 5123;
const COMP_UNSIGNED_INT = 5125;
const COMP_FLOAT = 5126;
const TARGET_ARRAY_BUFFER = 34962;
const TARGET_ELEMENT_ARRAY_BUFFER = 34963;

class GlbBuilder {
  private chunks: Uint8Array[] = [];
  private byteLength = 0;

  readonly bufferViews: GltfBufferView[] = [];
  readonly accessors: GltfAccessor[] = [];
  readonly materials: GltfMaterial[] = [];
  readonly meshes: GltfMesh[] = [];
  readonly nodes: GltfNode[] = [];
  readonly animations: GltfAnimation[] = [];

  private materialMap = new Map<string, number>();

  private appendBytes(bytes: Uint8Array, target?: number): number {
    // Pad current stream to 4-byte boundary.
    const pad = (4 - (this.byteLength % 4)) % 4;
    if (pad > 0) {
      this.chunks.push(new Uint8Array(pad));
      this.byteLength += pad;
    }
    const byteOffset = this.byteLength;
    this.chunks.push(bytes);
    this.byteLength += bytes.byteLength;

    const bvIndex = this.bufferViews.length;
    const bv: GltfBufferView = {
      buffer: 0,
      byteOffset,
      byteLength: bytes.byteLength,
    };
    if (target !== undefined) bv.target = target;
    this.bufferViews.push(bv);
    return bvIndex;
  }

  addFloat32Accessor(
    data: Float32Array,
    type: "SCALAR" | "VEC3",
    target?: number,
    includeMinMax = false,
  ): number {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const bv = this.appendBytes(bytes, target);
    const stride = type === "VEC3" ? 3 : 1;
    const count = data.length / stride;
    const acc: GltfAccessor = {
      bufferView: bv,
      componentType: COMP_FLOAT,
      count,
      type,
    };
    if (includeMinMax && count > 0) {
      const min = new Array<number>(stride).fill(Infinity);
      const max = new Array<number>(stride).fill(-Infinity);
      for (let i = 0; i < count; i++) {
        for (let k = 0; k < stride; k++) {
          const v = data[i * stride + k]!;
          if (v < min[k]!) min[k] = v;
          if (v > max[k]!) max[k] = v;
        }
      }
      acc.min = min;
      acc.max = max;
    }
    const idx = this.accessors.length;
    this.accessors.push(acc);
    return idx;
  }

  addIndexAccessor(indices: number[], vertexCount: number): number {
    if (vertexCount <= 65535) {
      const arr = new Uint16Array(indices);
      const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
      const bv = this.appendBytes(bytes, TARGET_ELEMENT_ARRAY_BUFFER);
      const idx = this.accessors.length;
      this.accessors.push({
        bufferView: bv,
        componentType: COMP_UNSIGNED_SHORT,
        count: arr.length,
        type: "SCALAR",
      });
      return idx;
    }
    const arr = new Uint32Array(indices);
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const bv = this.appendBytes(bytes, TARGET_ELEMENT_ARRAY_BUFFER);
    const idx = this.accessors.length;
    this.accessors.push({
      bufferView: bv,
      componentType: COMP_UNSIGNED_INT,
      count: arr.length,
      type: "SCALAR",
    });
    return idx;
  }

  getOrCreateMaterial(
    color: string,
    opacity: number,
    doubleSided: boolean,
  ): number {
    const [sr, sg, sb, sa] = parseColorRgba(color);
    const a = Math.max(0, Math.min(1, sa * opacity));
    const key = `${Math.round(sr * 255)},${Math.round(sg * 255)},${Math.round(sb * 255)},${Math.round(a * 1000)},${doubleSided ? 1 : 0}`;
    const existing = this.materialMap.get(key);
    if (existing !== undefined) return existing;

    const hexTag =
      Math.round(sr * 255).toString(16).padStart(2, "0") +
      Math.round(sg * 255).toString(16).padStart(2, "0") +
      Math.round(sb * 255).toString(16).padStart(2, "0");

    const mat: GltfMaterial = {
      name: `Color_${hexTag}`,
      pbrMetallicRoughness: {
        baseColorFactor: [
          srgbToLinear(sr),
          srgbToLinear(sg),
          srgbToLinear(sb),
          a,
        ],
        metallicFactor: 0,
        roughnessFactor: 1,
      },
      doubleSided,
    };
    if (a < 0.999) mat.alphaMode = "BLEND";

    const idx = this.materials.length;
    this.materials.push(mat);
    this.materialMap.set(key, idx);
    return idx;
  }

  addMeshFromBuckets(
    name: string,
    buckets: Map<string, ColorBucket>,
    doubleSided: boolean,
  ): number | null {
    const primitives: GltfPrimitive[] = [];
    for (const bucket of buckets.values()) {
      const { positions, normals, indices } = bucket.buffers;
      if (indices.length === 0 || positions.length === 0) continue;
      const posArr = new Float32Array(positions);
      const normArr = new Float32Array(normals);
      const posAcc = this.addFloat32Accessor(
        posArr,
        "VEC3",
        TARGET_ARRAY_BUFFER,
        true,
      );
      const normAcc = this.addFloat32Accessor(
        normArr,
        "VEC3",
        TARGET_ARRAY_BUFFER,
        false,
      );
      const idxAcc = this.addIndexAccessor(indices, positions.length / 3);
      const matIdx = this.getOrCreateMaterial(
        bucket.color,
        bucket.opacity,
        doubleSided,
      );
      primitives.push({
        attributes: { POSITION: posAcc, NORMAL: normAcc },
        indices: idxAcc,
        material: matIdx,
      });
    }
    if (primitives.length === 0) return null;
    const meshIdx = this.meshes.length;
    this.meshes.push({ name, primitives });
    return meshIdx;
  }

  addNode(node: GltfNode): number {
    const idx = this.nodes.length;
    this.nodes.push(node);
    return idx;
  }

  buildGlb(sceneName: string, rootNodeIndex: number): Uint8Array {
    // Concatenate BIN chunks and pad to 4 bytes.
    const binPad = (4 - (this.byteLength % 4)) % 4;
    const binLen = this.byteLength + binPad;
    const bin = new Uint8Array(binLen);
    let offset = 0;
    for (const c of this.chunks) {
      bin.set(c, offset);
      offset += c.byteLength;
    }

    const gltf: Record<string, unknown> = {
      asset: { version: "2.0", generator: "FlipCel" },
      scene: 0,
      scenes: [{ name: sceneName, nodes: [rootNodeIndex] }],
      nodes: this.nodes,
      meshes: this.meshes,
      materials: this.materials,
      accessors: this.accessors,
      bufferViews: this.bufferViews,
      buffers: [{ byteLength: this.byteLength }],
    };
    if (this.animations.length > 0) {
      gltf.animations = this.animations;
    }

    const rawJson = new TextEncoder().encode(JSON.stringify(gltf));
    const jsonPad = (4 - (rawJson.byteLength % 4)) % 4;
    const jsonLen = rawJson.byteLength + jsonPad;

    const totalLen = 12 + 8 + jsonLen + 8 + binLen;
    const out = new Uint8Array(totalLen);
    const dv = new DataView(out.buffer);

    // GLB Header
    dv.setUint32(0, 0x46546c67, true); // "glTF"
    dv.setUint32(4, 2, true);
    dv.setUint32(8, totalLen, true);

    // JSON Chunk
    let o = 12;
    dv.setUint32(o, jsonLen, true);
    dv.setUint32(o + 4, 0x4e4f534a, true); // "JSON"
    o += 8;
    out.set(rawJson, o);
    for (let i = 0; i < jsonPad; i++) out[o + rawJson.byteLength + i] = 0x20;
    o += jsonLen;

    // BIN Chunk
    dv.setUint32(o, binLen, true);
    dv.setUint32(o + 4, 0x004e4942, true); // "BIN\0"
    o += 8;
    out.set(bin, o);

    return out;
  }
}

// ------------------------------------------------------------
// STEP scale-swap animation helper
// ------------------------------------------------------------

interface AnimatedDrawing {
  nodeIndex: number;
  /** Length = exported frame count; true when this drawing is visible at frame index i. */
  activeByFrame: boolean[];
}

function addStepAnimationClip(
  builder: GlbBuilder,
  name: string,
  drawings: readonly AnimatedDrawing[],
  startIdx: number,
  endIdx: number,
  fps: number,
): void {
  const frameCount = endIdx - startIdx + 1;
  if (frameCount <= 0) return;

  const samplers: GltfAnimationSampler[] = [];
  const channels: GltfAnimationChannel[] = [];
  const dt = 1 / Math.max(1, fps);

  for (const drawing of drawings) {
    const times: number[] = [];
    const scales: number[] = [];
    let prev = -1;

    for (let i = 0; i < frameCount; i++) {
      const active = drawing.activeByFrame[startIdx + i] ? 1 : 0;
      if (i === 0 || active !== prev) {
        times.push(i * dt);
        scales.push(active, active, active);
        prev = active;
      }
    }

    // Hold the final frame for a full 1/fps duration so looping is clean.
    const endTime = frameCount * dt;
    times.push(endTime);
    scales.push(prev, prev, prev);

    const inputAcc = builder.addFloat32Accessor(
      new Float32Array(times),
      "SCALAR",
      undefined,
      true,
    );
    const outputAcc = builder.addFloat32Accessor(
      new Float32Array(scales),
      "VEC3",
      undefined,
      false,
    );
    const samplerIdx = samplers.length;
    samplers.push({ input: inputAcc, interpolation: "STEP", output: outputAcc });
    channels.push({
      sampler: samplerIdx,
      target: { node: drawing.nodeIndex, path: "scale" },
    });
  }

  if (channels.length > 0) {
    builder.animations.push({ name, samplers, channels });
  }
}

// ------------------------------------------------------------
// Public API
// ------------------------------------------------------------

export interface GlbLayerFrameInput {
  id: string;
  name: string;
  /** Per exported frame index `i`, the encoded content JSON and symbol playback. */
  frames: Array<{ json: string; playback: SymbolPlayback | number }>;
}

/**
 * Pure GLB builder taking pre-collected layer frame content.
 * Suitable for both runtime export and headless Node checks.
 */
export function buildGlbFromLayerFrames(opts: {
  layers: readonly GlbLayerFrameInput[];
  palette: Palette;
  resolver: SymbolResolver;
  stage: StageSettings;
  fps: number;
  documentName: string;
  frameIndices: readonly number[];
  tags?: readonly FrameTag[];
  options?: Partial<GlbExportOptions>;
}): Uint8Array {
  const options: GlbExportOptions = {
    ...DEFAULT_GLB_EXPORT_OPTIONS,
    ...opts.options,
  };
  const stageW = Math.max(1, Math.round(opts.stage.width));
  const stageH = Math.max(1, Math.round(opts.stage.height));
  const pxToWorld = 2 / Math.max(stageW, stageH);

  const extrudePx = Math.max(0, Number.isFinite(options.extrudeDepth) ? options.extrudeDepth : 0);
  const spacingPx = Math.max(0, Number.isFinite(options.layerSpacing) ? options.layerSpacing : 0);
  const extrudeWorld = extrudePx * pxToWorld;
  const spacingWorld = spacingPx * pxToWorld;
  const doubleSided = extrudeWorld <= 1e-7;
  const curveTolerance = Math.max(
    0.1,
    Number.isFinite(options.curveTolerance) ? options.curveTolerance : 0.75,
  );
  const bevelDepth = Number.isFinite(options.bevelDepth)
    ? Math.min(100, Math.max(0, options.bevelDepth))
    : DEFAULT_GLB_EXPORT_OPTIONS.bevelDepth;
  const bevel: PillowBevel | null =
    bevelDepth > 0 && extrudeWorld > 1e-7
      ? {
          depth: bevelDepth,
          roundness: Number.isFinite(options.bevelRoundness)
            ? Math.min(1, Math.max(0, options.bevelRoundness))
            : DEFAULT_GLB_EXPORT_OPTIONS.bevelRoundness,
          segments: Number.isFinite(options.bevelSegments)
            ? Math.min(64, Math.max(1, Math.round(options.bevelSegments)))
            : DEFAULT_GLB_EXPORT_OPTIONS.bevelSegments,
        }
      : null;

  const layerCount = opts.layers.length;
  const frameCount = opts.frameIndices.length;
  const multiFrame = frameCount > 1;
  const baseName = sanitizeFileBase(opts.documentName);

  // Center total Z stack around Z = 0.
  const stepZ = extrudeWorld + spacingWorld;
  const totalDepth =
    layerCount > 0 ? (layerCount - 1) * stepZ + extrudeWorld : 0;
  const zOffset = -totalDepth * 0.5;

  const builder = new GlbBuilder();
  const rootChildren: number[] = [];
  const animatedDrawings: AnimatedDrawing[] = [];

  const appendStageBackground = (buckets: Map<string, ColorBucket>) => {
    if (options.transparentStage) return;
    const hw = stageW * 0.5 * pxToWorld;
    const hh = stageH * 0.5 * pxToWorld;
    const bgZFront = zOffset - Math.max(spacingWorld, 0.002);
    const bgZBack = bgZFront - extrudeWorld;
    const bgColor = opts.stage.color || "#ffffff";
    const key = `${bgColor.toLowerCase()}|1000`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        color: bgColor,
        opacity: 1,
        buffers: { positions: [], normals: [], indices: [] },
      };
      buckets.set(key, bucket);
    }
    appendShapeMesh(
      {
        outer: [
          [-hw, -hh],
          [hw, -hh],
          [hw, hh],
          [-hw, hh],
        ],
        holes: [],
      },
      bgZBack,
      bgZFront,
      bucket.buffers,
      bevel,
    );
  };

  const buildCombinedFrameBuckets = (fi: number): Map<string, ColorBucket> => {
    const buckets = new Map<string, ColorBucket>();
    appendStageBackground(buckets);
    for (let li = 0; li < layerCount; li++) {
      const layer = opts.layers[li]!;
      const entry = layer.frames[fi];
      if (!entry || !entry.json || isImageContent(entry.json)) continue;
      const zBack = zOffset + li * stepZ;
      const zFront = zBack + extrudeWorld;
      collectContentMeshes(
        entry.json,
        opts.palette,
        opts.resolver,
        null,
        entry.playback,
        1,
        0,
        stageW,
        stageH,
        pxToWorld,
        zBack,
        zFront,
        curveTolerance,
        buckets,
        bevel,
      );
    }
    return buckets;
  };

  if (!multiFrame) {
    const buckets = buildCombinedFrameBuckets(0);
    const meshIdx = builder.addMeshFromBuckets(baseName, buckets, doubleSided);
    if (meshIdx === null) {
      throw new Error("No vector geometry to export");
    }
    const rootNodeIndex = builder.addNode({ name: baseName, mesh: meshIdx });
    return builder.buildGlb(baseName, rootNodeIndex);
  }

  // Multi-frame: deduplicate identical combined frames across all visible layers.
  const uniqueKeyToSlot = new Map<string, number>();
  const slots: Array<{
    sampleFrameIndex: number;
    activeByFrame: boolean[];
  }> = [];

  for (let fi = 0; fi < frameCount; fi++) {
    const parts: string[] = [];
    let hasContent = !options.transparentStage;
    for (let li = 0; li < layerCount; li++) {
      const entry = opts.layers[li]!.frames[fi];
      if (!entry || !entry.json || isImageContent(entry.json)) {
        parts.push("");
        continue;
      }
      hasContent = true;
      const hasInstances = contentCache.get(entry.json).content.instances.length > 0;
      parts.push(
        hasInstances
          ? `${entry.json}\x01${playbackKey(entry.playback)}`
          : entry.json,
      );
    }
    if (!hasContent) continue;

    const key = parts.join("\0");
    let slotIdx = uniqueKeyToSlot.get(key);
    if (slotIdx === undefined) {
      slotIdx = slots.length;
      uniqueKeyToSlot.set(key, slotIdx);
      slots.push({
        sampleFrameIndex: fi,
        activeByFrame: new Array<boolean>(frameCount).fill(false),
      });
    }
    slots[slotIdx]!.activeByFrame[fi] = true;
  }

  if (slots.length === 0) {
    throw new Error("No vector geometry to export");
  }

  // Static optimization: if every exported frame is identical, emit 1 single static mesh.
  if (slots.length === 1 && slots[0]!.activeByFrame.every(Boolean)) {
    const buckets = buildCombinedFrameBuckets(slots[0]!.sampleFrameIndex);
    const meshIdx = builder.addMeshFromBuckets(baseName, buckets, doubleSided);
    if (meshIdx === null) {
      throw new Error("No vector geometry to export");
    }
    const rootNodeIndex = builder.addNode({ name: baseName, mesh: meshIdx });
    return builder.buildGlb(baseName, rootNodeIndex);
  }

  for (let si = 0; si < slots.length; si++) {
    const slot = slots[si]!;
    const buckets = buildCombinedFrameBuckets(slot.sampleFrameIndex);
    const frameName = `${baseName}_frame_${si + 1}`;
    const meshIdx = builder.addMeshFromBuckets(frameName, buckets, doubleSided);
    if (meshIdx === null) continue;
    const visibleAtStart = slot.activeByFrame[0] ? 1 : 0;
    const nodeIdx = builder.addNode({
      name: frameName,
      mesh: meshIdx,
      scale: [visibleAtStart, visibleAtStart, visibleAtStart],
    });
    rootChildren.push(nodeIdx);
    animatedDrawings.push({ nodeIndex: nodeIdx, activeByFrame: slot.activeByFrame });
  }

  if (rootChildren.length === 0) {
    throw new Error("No vector geometry to export");
  }

  const rootNodeIndex = builder.addNode({
    name: baseName,
    children: rootChildren,
  });

  if (multiFrame && animatedDrawings.length > 0) {
    const fps = Math.max(1, opts.fps);
    const minFrame = opts.frameIndices[0]!;
    const maxFrame = opts.frameIndices[opts.frameIndices.length - 1]!;
    const tags = (opts.tags ?? []).filter((tag) => {
      const s = Math.min(tag.start, tag.end);
      const e = Math.max(tag.start, tag.end);
      return e >= minFrame && s <= maxFrame;
    });

    if (tags.length > 0) {
      const usedNames = new Map<string, number>();
      for (const tag of tags) {
        const rawStart = Math.max(minFrame, Math.min(tag.start, tag.end));
        const rawEnd = Math.min(maxFrame, Math.max(tag.start, tag.end));
        const startIdx = rawStart - minFrame;
        const endIdx = rawEnd - minFrame;
        if (endIdx < startIdx) continue;
        const clean = sanitizeFileBase(tag.name);
        const count = (usedNames.get(clean) ?? 0) + 1;
        usedNames.set(clean, count);
        const clipName = count === 1 ? clean : `${clean}_${count}`;
        addStepAnimationClip(
          builder,
          clipName,
          animatedDrawings,
          startIdx,
          endIdx,
          fps,
        );
      }
    }

    // Always include the full exported range clip if there are no tags (or multiple tags).
    if (tags.length === 0 || tags.length > 1) {
      addStepAnimationClip(
        builder,
        tags.length === 0 ? baseName : `${baseName}_all`,
        animatedDrawings,
        0,
        frameCount - 1,
        fps,
      );
    }
  }

  return builder.buildGlb(baseName, rootNodeIndex);
}

/**
 * Export the current document as a glTF 2.0 binary (.glb) file.
 */
export function exportDocumentGlb(opts: {
  documentManager: DocumentManager;
  stage: StageSettings;
  documentName: string;
  options?: Partial<GlbExportOptions>;
}): GlbExportResult {
  const options: GlbExportOptions = {
    ...DEFAULT_GLB_EXPORT_OPTIONS,
    ...opts.options,
  };
  const dm = opts.documentManager;
  const duration = Math.max(1, dm.getDuration());
  const { from0, to0 } = clampFrameRange(
    options.frameFrom,
    options.frameTo,
    duration,
  );
  const frameIndices: number[] = [];
  for (let f = from0; f <= to0; f++) frameIndices.push(f);

  const layers = visibleLayers();
  if (layers.length === 0) {
    throw new Error("No visible layers to export");
  }

  const layerInputs: GlbLayerFrameInput[] = layers.map((layer) => ({
    id: layer.id,
    name: layer.name,
    frames: frameIndices.map((frame) => ({
      json: dm.getLayerContentAtFrame(layer.id, frame) ?? "",
      playback: dm.getLayerPlaybackAtFrame(layer.id, frame),
    })),
  }));

  const bytes = buildGlbFromLayerFrames({
    layers: layerInputs,
    palette: dm.palette,
    resolver: dm.symbolResolver,
    stage: opts.stage,
    fps: dm.getFrameRate(),
    documentName: opts.documentName,
    frameIndices,
    tags: dm.getFrameTags(),
    options,
  });

  const baseName = sanitizeFileBase(opts.documentName);
  return {
    files: [
      {
        filename: `${baseName}.glb`,
        bytes,
        mime: "model/gltf-binary",
      },
    ],
  };
}
