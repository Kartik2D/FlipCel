/**
 * StageRenderer — Canvas2D view of kernel-backed layers.
 *
 * Every visible vector layer owns one or more *cells* (normally one; Edit
 * Multiple Frames composites one cell per keyframe). A cell is a kernel
 * `VectorLayer` plus placed symbol instances. Drawing tools paint into the
 * active layer's playhead cell; the select tools *lift* faces/instances out
 * of a cell into a floating `Selection`, transform it as an affine, and
 * *stamp* it back on release. Nothing here holds vector geometry outside the
 * kernel except that floating selection's transform.
 */
import type { CanvasConfig } from "../geometry/types";
import type { Camera } from "./camera";
import { stageStore } from "../state/document-ui";
import { type Keyframe } from "../document/keyframes";
import {
  childFrameFor,
  newInstanceId,
  resolveSymbolFrame,
  resolveTrackPlaybackAtFrame,
  type ResolvedSymbolLayer,
  type SymbolInstanceData,
  type SymbolPlayback,
  type SymbolResolver,
} from "../document/symbols";
import { resolveTrackContentAtFrame } from "../document/tweens";
import { parseImageContent } from "../document/image-content";
import {
  VectorLayer,
  IDENTITY,
  PaintMode,
  applyAffine,
  invertAffine,
  mulAffine,
  polygonRing,
  rectRing,
  ringsToPath2D,
  translation,
  type Affine,
  type Bounds,
  type KernelEdge,
  type Px,
  type Ring,
} from "../vector/kernel";
import {
  cloneInstance,
  contentCache,
  decodeContent,
  encodeLayerContent,
  type PlacedInstance,
} from "../vector/content";
import { Palette } from "../vector/palette";
import { drawTransformChrome } from "./selection-chrome";
import { scheduler, Surface } from "./frame-scheduler";
import type { SelectionHandle } from "./selection-types";
import { cloneFxEntry, type LayerFxEntry } from "./fx/types";
import { computeFxWorldPadding, expandBuiltinPasses } from "./fx/builtins";
import {
  LayerFxProcessor,
  shaderTimeDependencies,
  shaderUsesBackdrop,
  type FxPassInput,
} from "./fx/fx-processor";
import { GlVectorRenderer } from "./gl-vector-renderer";
import {
  overlappedTileRange,
  visibleTileRange,
  wrapPointToTile,
  wrapRingsToTile,
  wrapVectorLayerToTile,
  type TileRect,
} from "../geometry/tiling";

export type { SelectionHandle, SelectionHandleId } from "./selection-types";

export type SelectLayerScope = "all" | "active";

export const MAX_SYMBOL_DEPTH = 8;

const NULL_RESOLVER: SymbolResolver = { getSymbol: () => null, getContent: () => "" };

/** One editable bucket of artwork on a layer. */
export interface Cell {
  /** Keyframe start frame (EMF) or null for the single normal cell. */
  frame: number | null;
  art: VectorLayer;
  instances: PlacedInstance[];
}

export interface CellRef {
  layerId: string;
  cellFrame: number | null;
}

export interface EditableCell {
  layerId: string;
  cell: Cell;
}

const FX_MAX_DIM = 2048;
const FX_MAX_PIXELS = 2048 * 1536;
const FX_SIZE_QUANTUM = 64;

interface LayerFxCache {
  key: string;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  rx: number;
  ry: number;
  worldW: number;
  worldH: number;
  pw: number;
  ph: number;
}

interface SymbolFxStamp {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  rx: number;
  ry: number;
  worldW: number;
  worldH: number;
  pw: number;
  ph: number;
}

interface StageLayer {
  id: string;
  name: string;
  visible: boolean;
  cells: Cell[];
  /** Image track payload. */
  imageAsset: string | null;
  /** Per-layer shader FX stack. */
  fx: LayerFxEntry[];
  /** Cached world-space shaded bitmap for active FX. */
  fxCache: LayerFxCache | null;
  dirty: boolean;
}

export interface SelectionPart {
  layerId: string;
  cellFrame: number | null;
  /** Lifted geometry in world space at lift time. */
  base: VectorLayer;
  instances: PlacedInstance[];
  /** Live transform applied on top of `base` / `instances`. */
  xf: Affine;
}

export interface Hit {
  layerId: string;
  cellFrame: number | null;
  kind: "face" | "instance";
  /** Fill id for faces. */
  fill: number;
  instance: PlacedInstance | null;
  world: Px;
}

export interface BackdropTrack {
  id: string;
  visible: boolean;
  kind?: string;
  keyframes: Keyframe[];
  gotos?: import("../document/symbols").GotoMarker[];
}

export interface BackdropLevel {
  tracks: BackdropTrack[];
  frame: number;
  instanceIid: string | null;
  layerId: string | null;
  matrix: Affine | null;
}

export interface OnionGhost {
  jsons: string[];
  opacity: number;
  color: string;
}

function playbackStamp(playback: SymbolPlayback | number): string {
  const pb = typeof playback === "number" ? { elapsed: playback } : playback;
  const goto = !pb.goto ? "" : pb.goto.kind === "tag" ? `t${pb.goto.tagId}` : `f${pb.goto.frame}`;
  return `${pb.elapsed}:${goto}`;
}

export function composeContextToLocal(
  levels: ReadonlyArray<Pick<BackdropLevel, "instanceIid" | "matrix">>,
): Affine | null {
  const innermost = levels[levels.length - 1];
  if (!innermost || !innermost.instanceIid || !innermost.matrix) return null;
  let acc: Affine = IDENTITY;
  for (let i = levels.length - 1; i >= 0; i--) {
    const level = levels[i];
    if (!level.instanceIid || !level.matrix) break;
    acc = mulAffine(acc, invertAffine(level.matrix));
  }
  return acc;
}

/**
 * Every face of `art` in one `Path2D`, cached by kernel digest. Outline passes
 * stroke this once instead of once per face, which is what made a selected
 * tiger-sized shape cost three strokes per face per frame.
 */
const outlinePaths = new WeakMap<VectorLayer, { digest: bigint; path: Path2D }>();
function outlinePathOf(art: VectorLayer): Path2D {
  const digest = art.digest();
  const hit = outlinePaths.get(art);
  if (hit && hit.digest === digest) return hit.path;
  const path = new Path2D();
  for (const f of art.faces()) path.addPath(f.path);
  outlinePaths.set(art, { digest, path });
  return path;
}

/**
 * Same outline in view pixels. Stroking the world path under `m` puts the
 * dash pattern in shape space, so dashes grow and shrink with the selection.
 */
function viewOutlinePath(art: VectorLayer, m: Affine): Path2D {
  const path = new Path2D();
  path.addPath(outlinePathOf(art), new DOMMatrix(m));
  return path;
}

function sameGhosts(a: readonly OnionGhost[], b: readonly OnionGhost[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.color !== y.color || x.opacity !== y.opacity || x.jsons.length !== y.jsons.length) return false;
    for (let j = 0; j < x.jsons.length; j++) if (x.jsons[j] !== y.jsons[j]) return false;
  }
  return true;
}

function sameFxList(a: readonly LayerFxEntry[], b: readonly LayerFxEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (x.id !== y.id || x.shaderId !== y.shaderId || x.enabled !== y.enabled) return false;
    const xk = Object.keys(x.params);
    const yk = Object.keys(y.params);
    if (xk.length !== yk.length) return false;
    for (const k of xk) {
      const xv = x.params[k];
      const yv = y.params[k];
      if (Array.isArray(xv)) {
        if (!Array.isArray(yv) || xv.length !== yv.length) return false;
        for (let j = 0; j < xv.length; j++) if (xv[j] !== yv[j]) return false;
      } else if (xv !== yv) {
        return false;
      }
    }
  }
  return true;
}

function boundsUnion(a: Bounds | null, b: Bounds | null): Bounds | null {
  if (!a) return b;
  if (!b) return a;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.width, b.x + b.width);
  const y1 = Math.max(a.y + a.height, b.y + b.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

function transformBounds(b: Bounds | null, m: Affine): Bounds | null {
  if (!b) return null;
  const pts = [
    applyAffine(m, { x: b.x, y: b.y }),
    applyAffine(m, { x: b.x + b.width, y: b.y }),
    applyAffine(m, { x: b.x, y: b.y + b.height }),
    applyAffine(m, { x: b.x + b.width, y: b.y + b.height }),
  ];
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const x0 = Math.min(...xs);
  const y0 = Math.min(...ys);
  return { x: x0, y: y0, width: Math.max(...xs) - x0, height: Math.max(...ys) - y0 };
}

function pointInPolygon(p: Px, poly: readonly Px[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i];
    const b = poly[j];
    if (a.y > p.y !== b.y > p.y && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) {
      inside = !inside;
    }
  }
  return inside;
}

export class StageRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private config: CanvasConfig;
  private camera: Camera | null = null;
  private palette = new Palette();

  private layers = new Map<string, StageLayer>();
  private order: string[] = [];
  private activeLayerId: string | null = null;
  private emfPlayheadFrame: number | null = null;
  private emfLayerIds: ReadonlySet<string> | null = null;

  private imageResolver: (assetId: string) => HTMLImageElement | null = () => null;
  private resolver: SymbolResolver = NULL_RESOLVER;
  private shaderResolver: (shaderId: string) => string | null = () => null;
  private fxProcessor = new LayerFxProcessor();
  /** Depth-indexed so a symbol layer FX pass can nest inside another. */
  private fxScratches: HTMLCanvasElement[] = [];
  private fxScratchDepth = 0;
  private symbolFxCache = new Map<string, SymbolFxStamp>();
  private timelineFrame = 0;
  private timelineTime = 0;
  private layerPlayback = new Map<string, SymbolPlayback>();

  private selection: SelectionPart[] = [];
  private ghosts: OnionGhost[] = [];
  private ghostOutline = true;
  private ghostOutlineWidth = 6;
  private backdrop: { below: Array<{ json: string; xf: Affine; elapsed: SymbolPlayback }>; above: Array<{ json: string; xf: Affine; elapsed: SymbolPlayback }> } | null = null;
  /** Bumped when symbol definitions change (instance bounds depend on them). */
  private symbolEpoch = 0;
  private onAfterRender: (() => void) | null = null;
  /** Canonical tile while symbol tiled mode is on. Null repeats nothing. */
  private tileRect: TileRect | null = null;
  private tileScratch: HTMLCanvasElement | null = null;
  private tileScratchCtx: CanvasRenderingContext2D | null = null;
  private glVector = new GlVectorRenderer();
  /** When true, reuse a transformed viewport snapshot while the camera moves. */
  private deferCameraRaster = false;
  private cameraTransformActive = false;
  private deferredCrispPending = false;
  private lastCrispView: Affine | null = null;
  private lastCrispWidth = 0;
  private lastCrispHeight = 0;
  private cameraSnapshotCanvas: HTMLCanvasElement | null = null;
  private cameraSnapshotCtx: CanvasRenderingContext2D | null = null;
  private cameraSnapshotView: Affine | null = null;

  constructor(canvas: HTMLCanvasElement, config: CanvasConfig) {
    this.canvas = canvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("2D context unavailable");
    this.ctx = ctx;
    this.config = config;
    this.syncResolution();
  }

  // ------------------------------------------------------------
  // Wiring
  // ------------------------------------------------------------

  setPalette(palette: Palette): void {
    this.palette = palette;
    this.requestRender();
  }

  getPalette(): Palette {
    return this.palette;
  }

  setImageResolver(resolver: (assetId: string) => HTMLImageElement | null): void {
    this.imageResolver = resolver;
  }

  setSymbolResolver(resolver: SymbolResolver): void {
    this.resolver = resolver;
  }

  getSymbolResolver(): SymbolResolver {
    return this.resolver;
  }

  setShaderResolver(resolver: (shaderId: string) => string | null): void {
    this.shaderResolver = resolver;
  }

  validateShader(code: string): string | null {
    return this.fxProcessor.validateShader(code);
  }

  setTimelineTime(frame: number, frameRate: number): void {
    const nextTime = frame / Math.max(1, frameRate);
    if (frame === this.timelineFrame && nextTime === this.timelineTime) return;
    this.timelineFrame = frame;
    this.timelineTime = nextTime;
    if (this.hasAnyTimeDependentFx()) this.requestRender();
  }

  setLayerFx(id: string, fx: readonly LayerFxEntry[]): void {
    const layer = this.layers.get(id);
    if (!layer) return;
    layer.fx = fx.map(cloneFxEntry);
    if (!layer.fx.some((e) => e.enabled)) this.dropLayerFxCache(layer);
    this.requestRender();
  }

  private fxListHasTimeDependency(fx?: readonly LayerFxEntry[]): boolean {
    if (!fx || fx.length === 0) return false;
    for (const entry of fx) {
      if (!entry.enabled) continue;
      const code = this.shaderResolver(entry.shaderId);
      if (!code) continue;
      const deps = shaderTimeDependencies(code);
      if (deps.usesTime || deps.usesFrame) return true;
    }
    return false;
  }

  private symbolHasTimeDependentFx(symbolId: string, seen: Set<string>): boolean {
    if (seen.has(symbolId)) return false;
    seen.add(symbolId);
    const symbol = this.resolver.getSymbol(symbolId);
    if (!symbol) return false;
    for (const track of symbol.tracks) {
      if (!track.visible) continue;
      if (this.fxListHasTimeDependency(track.fx)) return true;
      if (track.symbolId && this.symbolHasTimeDependentFx(track.symbolId, seen)) {
        return true;
      }
    }
    return false;
  }

  private hasAnyTimeDependentFx(): boolean {
    let seenSymbols: Set<string> | null = null;
    for (const id of this.order) {
      const layer = this.layers.get(id);
      if (!layer?.visible) continue;
      if (this.fxListHasTimeDependency(layer.fx)) return true;
      for (const cell of layer.cells) {
        for (const inst of cell.instances) {
          seenSymbols ??= new Set();
          if (this.symbolHasTimeDependentFx(inst.symbol, seenSymbols)) return true;
        }
      }
    }
    return false;
  }

  private dropLayerFxCache(layer: StageLayer): void {
    if (!layer.fxCache) return;
    layer.fxCache.canvas.width = 0;
    layer.fxCache.canvas.height = 0;
    layer.fxCache = null;
  }

  setLayerPlayback(playback: Map<string, SymbolPlayback>): void {
    this.layerPlayback = playback;
    this.requestRender();
  }

  getLayerPlayback(layerId: string): SymbolPlayback {
    return this.layerPlayback.get(layerId) ?? { elapsed: 0 };
  }

  setAfterRenderCallback(cb: (() => void) | null): void {
    this.onAfterRender = cb;
  }

  updateConfig(config: CanvasConfig): void {
    this.config = config;
    this.syncResolution();
    this.requestRender();
  }

  setCamera(camera: Camera): void {
    this.camera = camera;
    this.requestRender();
  }

  setTileRect(rect: TileRect | null): void {
    const prev = this.tileRect;
    if (
      prev === rect ||
      (prev &&
        rect &&
        prev.x === rect.x &&
        prev.y === rect.y &&
        prev.width === rect.width &&
        prev.height === rect.height)
    ) {
      return;
    }
    this.tileRect = rect ? { ...rect } : null;
    this.requestRender();
  }

  getTileRect(): TileRect | null {
    return this.tileRect;
  }

  private wrapWorld(world: Px): Px {
    return this.tileRect ? wrapPointToTile(world, this.tileRect).wrapped : world;
  }

  /** World bounds of the device rectangle under `view` (world → device). */
  private worldBoundsForView(view: Affine, width: number, height: number): Bounds {
    const inv = invertAffine(view);
    const corners = [
      applyAffine(inv, { x: 0, y: 0 }),
      applyAffine(inv, { x: width, y: 0 }),
      applyAffine(inv, { x: width, y: height }),
      applyAffine(inv, { x: 0, y: height }),
    ];
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of corners) {
      if (p.x < x0) x0 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.x > x1) x1 = p.x;
      if (p.y > y1) y1 = p.y;
    }
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }

  setDeferCameraRaster(enabled: boolean): void {
    if (this.deferCameraRaster === enabled) return;
    this.deferCameraRaster = enabled;
    if (!enabled) {
      this.cameraSnapshotView = null;
      if (this.deferredCrispPending) {
        this.deferredCrispPending = false;
        scheduler.invalidate(Surface.PAPER);
      }
    }
  }

  setCameraTransformActive(active: boolean): void {
    if (this.cameraTransformActive === active) return;
    this.cameraTransformActive = active;
    if (!active) {
      this.cameraSnapshotView = null;
      if (this.deferredCrispPending) {
        this.deferredCrispPending = false;
        scheduler.invalidate(Surface.PAPER);
      }
    }
  }

  private invalidateCameraSnapshot(): void {
    this.cameraSnapshotView = null;
    this.lastCrispView = null;
  }

  private captureCameraSnapshot(view: Affine): void {
    if (typeof document === "undefined") return;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (w <= 0 || h <= 0) return;
    if (!this.cameraSnapshotCanvas) {
      this.cameraSnapshotCanvas = document.createElement("canvas");
      this.cameraSnapshotCtx = this.cameraSnapshotCanvas.getContext("2d");
    }
    if (!this.cameraSnapshotCtx) return;
    if (this.cameraSnapshotCanvas.width !== w || this.cameraSnapshotCanvas.height !== h) {
      this.cameraSnapshotCanvas.width = w;
      this.cameraSnapshotCanvas.height = h;
    } else {
      this.cameraSnapshotCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.cameraSnapshotCtx.clearRect(0, 0, w, h);
    }
    this.cameraSnapshotCtx.setTransform(1, 0, 0, 1, 0, 0);
    this.cameraSnapshotCtx.drawImage(this.canvas, 0, 0);
    this.cameraSnapshotView = [...view] as Affine;
  }

  applyCamera(): void {
    scheduler.invalidate(Surface.PAPER);
  }

  updateView(): void {
    scheduler.invalidate(Surface.PAPER);
  }

  /** Symbol content changed: drop parsed templates. */
  invalidateContentCache(): void {
    contentCache.clear();
    this.symbolEpoch++;
    this.requestRender();
  }

  private syncResolution(): void {
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.round(this.config.viewportWidth * dpr));
    this.canvas.height = Math.max(1, Math.round(this.config.viewportHeight * dpr));
    this.canvas.style.width = `${this.config.viewportWidth}px`;
    this.canvas.style.height = `${this.config.viewportHeight}px`;
    this.invalidateCameraSnapshot();
  }

  screenToWorld(x: number, y: number): Px {
    return this.camera ? this.camera.screenToWorld(x, y) : { x, y };
  }

  worldToScreen(x: number, y: number): Px {
    return this.camera ? this.camera.worldToScreen(x, y) : { x, y };
  }

  private cameraMatrix(): Affine {
    return this.camera ? this.camera.getTransformMatrix() : IDENTITY;
  }

  // ------------------------------------------------------------
  // Layers
  // ------------------------------------------------------------

  private newCell(frame: number | null = null): Cell {
    return { frame, art: new VectorLayer(), instances: [] };
  }

  private freeCell(cell: Cell): void {
    cell.art.free();
  }

  createLayer(id: string, name: string): void {
    if (this.layers.has(id)) return;
    this.layers.set(id, {
      id,
      name,
      visible: true,
      cells: [this.newCell()],
      imageAsset: null,
      fx: [],
      fxCache: null,
      dirty: false,
    });
    this.order.push(id);
    this.activeLayerId = id;
    this.requestRender();
  }

  initializeDefaultLayer(id: string, name: string): void {
    this.createLayer(id, name);
  }

  deleteLayer(id: string): boolean {
    const layer = this.layers.get(id);
    if (!layer) return false;
    this.selection = this.selection.filter((p) => {
      if (p.layerId !== id) return true;
      p.base.free();
      return false;
    });
    for (const c of layer.cells) this.freeCell(c);
    this.dropLayerFxCache(layer);
    this.layers.delete(id);
    this.order = this.order.filter((x) => x !== id);
    if (this.activeLayerId === id) this.activeLayerId = this.order[this.order.length - 1] ?? null;
    this.requestRender();
    return true;
  }

  setActiveLayer(id: string): boolean {
    if (!this.layers.has(id)) return false;
    this.activeLayerId = id;
    return true;
  }

  getActiveLayerId(): string | null {
    return this.activeLayerId;
  }

  setLayerVisibility(id: string, visible: boolean): void {
    const layer = this.layers.get(id);
    if (!layer || layer.visible === visible) return;
    layer.visible = visible;
    this.requestRender();
  }

  getLayerVisibility(id: string): boolean {
    return this.layers.get(id)?.visible ?? false;
  }

  setLayerName(id: string, name: string): boolean {
    const layer = this.layers.get(id);
    if (!layer) return false;
    layer.name = name;
    return true;
  }

  getLayerName(id: string): string | null {
    return this.layers.get(id)?.name ?? null;
  }

  getLayerIds(): string[] {
    return [...this.order];
  }

  reorderLayers(bottomToTop: string[]): boolean {
    const next = bottomToTop.filter((id) => this.layers.has(id));
    for (const id of this.order) if (!next.includes(id)) next.push(id);
    const changed = next.some((id, i) => this.order[i] !== id);
    this.order = next;
    if (changed) this.requestRender();
    return changed;
  }

  markLayerDirty(layerId: string): void {
    const layer = this.layers.get(layerId);
    if (layer) layer.dirty = true;
    this.requestRender();
  }

  consumeDirtyLayerIds(): string[] {
    const out: string[] = [];
    for (const layer of this.layers.values()) {
      if (layer.dirty) {
        out.push(layer.id);
        layer.dirty = false;
      }
    }
    return out;
  }

  isLayerDirty(layerId: string): boolean {
    return this.layers.get(layerId)?.dirty ?? false;
  }

  /** Layers that carry the selection are implicitly dirty. */
  getSelectionLayerIds(): string[] {
    return [...new Set(this.selection.map((p) => p.layerId))];
  }

  isLayerEmpty(id: string): boolean {
    const layer = this.layers.get(id);
    if (!layer) return true;
    if (layer.imageAsset) return false;
    if (this.selection.some((p) => p.layerId === id)) return false;
    return layer.cells.every((c) => c.art.isEmpty() && c.instances.length === 0);
  }

  /** Current content string for a layer (selection is placed virtually). */
  /**
   * Fill ids used by a layer's live art, including floating selection parts
   * lifted from it. Reads the kernel directly: no export, no re-decode.
   */
  layerFills(id: string): number[] {
    const layer = this.layers.get(id);
    if (!layer || layer.imageAsset) return [];
    const out = new Set<number>();
    for (const cell of layer.cells) for (const f of cell.art.fills()) out.add(f);
    for (const p of this.selection) {
      if (p.layerId === id) for (const f of p.base.fills()) out.add(f);
    }
    return [...out];
  }

  exportLayerJSON(id: string): string {
    const layer = this.layers.get(id);
    if (!layer) return "";
    if (layer.imageAsset) return JSON.stringify({ asset: layer.imageAsset });
    const cell = layer.cells[0];
    if (!cell) return "";
    return this.exportCell(cell, this.selection.filter((p) => p.layerId === id && p.cellFrame === cell.frame));
  }

  private exportCell(cell: Cell, parts: SelectionPart[]): string {
    if (parts.length === 0) return encodeLayerContent(cell.art, cell.instances);
    const merged = cell.art.clone();
    const instances = cell.instances.map(cloneInstance);
    for (const p of parts) {
      merged.stamp(p.base, p.xf);
      for (const inst of p.instances) {
        instances.push({ ...cloneInstance(inst), matrix: mulAffine(p.xf, inst.matrix) });
      }
    }
    const json = encodeLayerContent(merged, instances);
    merged.free();
    return json;
  }

  /**
   * Replace layer structure/content. `json === undefined` keeps the cell as
   * is (hold frames are free).
   */
  restoreLayersSnapshot(
    layers: Array<{
      id: string;
      name: string;
      visible: boolean;
      fx?: LayerFxEntry[];
      json?: string;
      instances?: PlacedInstance[];
    }>,
    activeLayerId: string,
  ): void {
    // Only something that changes pixels queues a paint: a pure hold frame
    // (every `json` omitted, same visibility and order) is free.
    let changed = false;
    const wanted = new Set(layers.map((l) => l.id));
    for (const id of [...this.layers.keys()]) {
      if (!wanted.has(id) && this.deleteLayer(id)) changed = true;
    }
    for (const w of layers) {
      let layer = this.layers.get(w.id);
      if (!layer) {
        this.createLayer(w.id, w.name);
        layer = this.layers.get(w.id)!;
        changed = true;
      }
      layer.name = w.name;
      if (layer.visible !== w.visible) {
        layer.visible = w.visible;
        changed = true;
      }
      const nextFx = w.fx ? w.fx.map(cloneFxEntry) : [];
      if (!sameFxList(layer.fx, nextFx)) {
        layer.fx = nextFx;
        changed = true;
      }
      if (w.instances !== undefined) {
        this.setLayerInstances(layer, w.instances);
        changed = true;
      } else if (w.json !== undefined) {
        this.loadLayerContent(layer, w.json);
        changed = true;
      }
      layer.dirty = false;
    }
    if (this.reorderLayers(layers.map((l) => l.id))) changed = true;
    const prevActive = this.activeLayerId;
    if (this.layers.has(activeLayerId)) this.activeLayerId = activeLayerId;
    else if (!this.activeLayerId || !this.layers.has(this.activeLayerId)) {
      this.activeLayerId = this.order[this.order.length - 1] ?? null;
    }
    // Filled onion ghosts are drawn under the active layer.
    if (this.activeLayerId !== prevActive && this.ghosts.length > 0) changed = true;
    if (changed) this.requestRender();
  }

  private loadLayerContent(layer: StageLayer, json: string): void {
    // Drop any floating parts from this layer: the document is authoritative.
    this.selection = this.selection.filter((p) => {
      if (p.layerId !== layer.id) return true;
      p.base.free();
      return false;
    });
    for (const c of layer.cells) this.freeCell(c);
    layer.cells = [this.newCell()];
    layer.imageAsset = null;
    if (!json) return;
    const asset = parseImageContent(json);
    if (asset) {
      layer.imageAsset = asset;
      return;
    }
    const content = decodeContent(json);
    const cell = layer.cells[0];
    if (content.map.length > 0) {
      try {
        cell.art.free();
        cell.art = VectorLayer.fromBytes(content.map);
      } catch {
        cell.art = new VectorLayer();
      }
    }
    cell.instances = content.instances;
  }

  /** Fast in-place update for tweened symbol layers (no JSON parse or WASM alloc). */
  private setLayerInstances(layer: StageLayer, instances: PlacedInstance[]): void {
    this.selection = this.selection.filter((p) => {
      if (p.layerId !== layer.id) return true;
      p.base.free();
      return false;
    });
    layer.imageAsset = null;
    if (layer.cells.length === 1 && layer.cells[0]!.art.isEmpty()) {
      layer.cells[0]!.instances = instances;
      return;
    }
    for (const c of layer.cells) this.freeCell(c);
    const cell = this.newCell();
    cell.instances = instances;
    layer.cells = [cell];
  }

  // ------------------------------------------------------------
  // Edit Multiple Frames cells
  // ------------------------------------------------------------

  setLayerContentsByKeyframe(
    layerId: string,
    contents: Array<{ keyframeFrame: number; json: string }>,
  ): void {
    const layer = this.layers.get(layerId);
    if (!layer) return;
    this.selection = this.selection.filter((p) => {
      if (p.layerId !== layerId) return true;
      p.base.free();
      return false;
    });
    for (const c of layer.cells) this.freeCell(c);
    layer.cells = [];
    for (const { keyframeFrame, json } of contents) {
      const cell = this.newCell(keyframeFrame);
      const content = decodeContent(json);
      if (content.map.length > 0) {
        try {
          cell.art.free();
          cell.art = VectorLayer.fromBytes(content.map);
        } catch {
          cell.art = new VectorLayer();
        }
      }
      cell.instances = content.instances;
      layer.cells.push(cell);
    }
    layer.cells.sort((a, b) => (a.frame ?? 0) - (b.frame ?? 0));
    layer.dirty = false;
    this.requestRender();
  }

  /** Export each EMF cell. Cells missing for `playhead` are created lazily. */
  exportLayerContentsByKeyframe(layerId: string, playhead: number): Map<number, string> {
    const layer = this.layers.get(layerId);
    const out = new Map<number, string>();
    if (!layer) return out;
    for (const cell of layer.cells) {
      if (cell.frame == null) continue;
      out.set(
        cell.frame,
        this.exportCell(cell, this.selection.filter((p) => p.layerId === layerId && p.cellFrame === cell.frame)),
      );
    }
    const strays = this.selection.filter(
      (p) => p.layerId === layerId && p.cellFrame != null && !out.has(p.cellFrame),
    );
    for (const p of strays) {
      const frame = p.cellFrame ?? playhead;
      const tmp = this.newCell(frame);
      out.set(frame, this.exportCell(tmp, [p]));
      this.freeCell(tmp);
    }
    return out;
  }

  setEmfPlayheadFrame(frame: number | null): void {
    if (this.emfPlayheadFrame === frame) return;
    this.emfPlayheadFrame = frame;
    if (this.isEmfActive()) this.requestRender();
  }

  getEmfPlayheadFrame(): number | null {
    return this.emfPlayheadFrame;
  }

  setEmfLayerIds(layerIds: Iterable<string> | null): void {
    const next = layerIds ? new Set(layerIds) : null;
    const normalized = next && next.size > 0 ? next : null;
    const prev = this.emfLayerIds;
    const same =
      prev === normalized ||
      (prev !== null &&
        normalized !== null &&
        prev.size === normalized.size &&
        [...prev].every((id) => normalized.has(id)));
    if (same) return;
    this.emfLayerIds = normalized;
    this.requestRender();
  }

  isEmfActive(): boolean {
    return this.emfLayerIds !== null && this.emfLayerIds.size > 0;
  }

  isEmfLayer(layerId: string): boolean {
    return this.emfLayerIds?.has(layerId) ?? false;
  }

  cellAt(layerId: string, cellFrame: number | null): Cell | null {
    const layer = this.layers.get(layerId);
    if (!layer || layer.imageAsset) return null;
    return layer.cells.find((c) => c.frame === cellFrame) ?? null;
  }

  /** Cell covering the EMF playhead on `layer`, or null when none. */
  private emfPlayheadCell(layer: StageLayer): Cell | null {
    if (!this.isEmfLayer(layer.id) || layer.cells.length === 0) return null;
    const frame = this.emfPlayheadFrame;
    if (frame == null) return layer.cells[layer.cells.length - 1] ?? null;
    let best: Cell | null = null;
    for (const c of layer.cells) {
      if (c.frame != null && c.frame <= frame && (!best || (best.frame ?? -1) < c.frame)) {
        best = c;
      }
    }
    return best;
  }

  /** Cells ordered top-to-bottom visually (playhead cell first in EMF). */
  private layerCellsTopFirst(layer: StageLayer): Cell[] {
    if (layer.cells.length <= 1) return [...layer.cells];
    const playhead = this.emfPlayheadCell(layer);
    const out: Cell[] = [];
    if (playhead) out.push(playhead);
    for (let i = layer.cells.length - 1; i >= 0; i--) {
      const c = layer.cells[i]!;
      if (c !== playhead) out.push(c);
    }
    return out;
  }

  /** All editable cells in scope (bottom-to-top layer order, ascending frame order). */
  editableCells(scope: SelectLayerScope = "all"): EditableCell[] {
    const layers = this.selectableLayersTopFirst(scope, this.selectableFilter).reverse();
    const out: EditableCell[] = [];
    for (const layer of layers) {
      for (const cell of layer.cells) {
        out.push({ layerId: layer.id, cell });
      }
    }
    return out;
  }

  /** All editable cells in visual top-to-bottom hit order (playhead cell first per EMF layer). */
  editableCellsTopFirst(scope: SelectLayerScope = "all"): EditableCell[] {
    const layers = this.selectableLayersTopFirst(scope, this.selectableFilter);
    const out: EditableCell[] = [];
    for (const layer of layers) {
      for (const cell of this.layerCellsTopFirst(layer)) {
        out.push({ layerId: layer.id, cell });
      }
    }
    return out;
  }

  /** Cell new strokes go into on `layerId` (EMF: the playhead bucket). */
  targetCell(layerId: string): Cell | null {
    const layer = this.layers.get(layerId);
    if (!layer || layer.imageAsset) return null;
    if (layer.cells.length === 1 && layer.cells[0].frame == null) return layer.cells[0];
    const frame = this.emfPlayheadFrame;
    if (frame == null) {
      // Outside the range: paint into the last cell covering nothing — fall back to first.
      return layer.cells[0] ?? null;
    }
    let best: Cell | null = null;
    for (const c of layer.cells) {
      if (c.frame != null && c.frame <= frame && (!best || (best.frame ?? -1) < c.frame)) best = c;
    }
    if (best && best.frame === frame) return best;
    if (best) return best;
    const cell = this.newCell(frame);
    layer.cells.push(cell);
    layer.cells.sort((a, b) => (a.frame ?? 0) - (b.frame ?? 0));
    return cell;
  }

  cellsOf(layerId: string): Cell[] {
    return this.layers.get(layerId)?.cells ?? [];
  }

  // ------------------------------------------------------------
  // Painting
  // ------------------------------------------------------------

  /** Paint rings (world px) onto a specific `(layerId, cellFrame)` cell. */
  paintCell(
    layerId: string,
    cellFrame: number | null,
    rings: Ring[],
    fill: number,
    mode: PaintMode = PaintMode.Over,
    target = 0,
  ): boolean {
    if (rings.length === 0) return false;
    const cell = this.cellAt(layerId, cellFrame);
    if (!cell) return false;
    cell.art.paint(rings, fill, mode, target);
    this.markLayerDirty(layerId);
    return true;
  }

  eraseCell(layerId: string, cellFrame: number | null, rings: Ring[]): boolean {
    return this.paintCell(layerId, cellFrame, rings, 0, PaintMode.Erase, 0);
  }

  paintBehindCell(layerId: string, cellFrame: number | null, rings: Ring[], fill: number): boolean {
    return this.paintCell(layerId, cellFrame, rings, fill, PaintMode.Behind, 0);
  }

  paintInsideCell(layerId: string, cellFrame: number | null, rings: Ring[], fill: number, at: Px): boolean {
    if (rings.length === 0) return false;
    const cell = this.cellAt(layerId, cellFrame);
    if (!cell) return false;
    const target = cell.art.faceAt(at);
    if (target === 0) return this.paintCell(layerId, cellFrame, rings, fill, PaintMode.Behind, 0);
    return this.paintCell(layerId, cellFrame, rings, fill, PaintMode.Inside, target);
  }

  fillFaceAtCell(layerId: string, cellFrame: number | null, at: Px, fill: number): boolean {
    const cell = this.cellAt(layerId, cellFrame);
    if (!cell) return false;
    if (!cell.art.fillAt(at, fill)) return false;
    this.markLayerDirty(layerId);
    return true;
  }

  stampOntoCell(
    layerId: string,
    cellFrame: number | null,
    art: VectorLayer,
    instances: PlacedInstance[],
    xf: Affine = IDENTITY,
  ): boolean {
    const cell = this.cellAt(layerId, cellFrame);
    if (!cell) return false;
    cell.art.stamp(art, xf);
    for (const inst of instances) {
      cell.instances.push({ ...cloneInstance(inst), matrix: mulAffine(xf, inst.matrix) });
    }
    this.markLayerDirty(layerId);
    return true;
  }

  /** Paint rings (world px) onto the active layer. */
  paint(rings: Ring[], fill: number, mode: PaintMode = PaintMode.Over, target = 0, layerId = this.activeLayerId): boolean {
    if (!layerId || rings.length === 0) return false;
    const cell = this.targetCell(layerId);
    if (!cell) return false;
    cell.art.paint(rings, fill, mode, target);
    this.markLayerDirty(layerId);
    return true;
  }

  erase(rings: Ring[], layerId = this.activeLayerId): boolean {
    return this.paint(rings, 0, PaintMode.Erase, 0, layerId);
  }

  /** Paint under existing art (Flash "paint behind"). */
  paintBehind(rings: Ring[], fill: number, layerId = this.activeLayerId): boolean {
    return this.paint(rings, fill, PaintMode.Behind, 0, layerId);
  }

  /** Clip new paint to the face under `at` (Flash "paint inside"). */
  paintInside(rings: Ring[], fill: number, at: Px, layerId = this.activeLayerId): boolean {
    if (!layerId) return false;
    const cell = this.targetCell(layerId);
    if (!cell) return false;
    const target = cell.art.faceAt(at);
    if (target === 0) return this.paint(rings, fill, PaintMode.Behind, 0, layerId);
    return this.paint(rings, fill, PaintMode.Inside, target, layerId);
  }

  /** Flood the face under `at` on the active layer. */
  fillFaceAt(at: Px, fill: number, layerId = this.activeLayerId): boolean {
    if (!layerId) return false;
    const cell = this.targetCell(layerId);
    if (!cell) return false;
    if (!cell.art.fillAt(at, fill)) return false;
    this.markLayerDirty(layerId);
    return true;
  }

  /** Add a symbol instance to a layer at a world point. */
  addInstanceToLayer(layerId: string, data: SymbolInstanceData, world: Px, matrix?: Affine, pivot?: Px): PlacedInstance | null {
    const cell = this.targetCell(layerId);
    if (!cell) return null;
    const inst: PlacedInstance = {
      ...data,
      matrix: matrix ? ([...matrix] as Affine) : translation(world.x, world.y),
      pivot: pivot ? { ...pivot } : { x: 0, y: 0 },
    };
    cell.instances.push(inst);
    this.markLayerDirty(layerId);
    return inst;
  }

  /** Replace a layer's cell art wholesale (import / paste). */
  stampOntoLayer(layerId: string, art: VectorLayer, instances: PlacedInstance[], xf: Affine = IDENTITY): void {
    const cell = this.targetCell(layerId);
    if (!cell) return;
    cell.art.stamp(art, xf);
    for (const inst of instances) {
      cell.instances.push({ ...cloneInstance(inst), matrix: mulAffine(xf, inst.matrix) });
    }
    this.markLayerDirty(layerId);
  }

  // ------------------------------------------------------------
  // Hit testing
  // ------------------------------------------------------------

  private selectableLayersTopFirst(scope: SelectLayerScope, selectable: (id: string) => boolean): StageLayer[] {
    let ids: string[];
    if (this.isEmfActive()) {
      const emf = this.emfLayerIds!;
      if (scope === "active" && this.activeLayerId && emf.has(this.activeLayerId)) {
        ids = [this.activeLayerId];
      } else {
        ids = [...this.order].reverse().filter((id) => emf.has(id));
      }
    } else {
      ids = scope === "active" && this.activeLayerId ? [this.activeLayerId] : [...this.order].reverse();
    }
    const out: StageLayer[] = [];
    for (const id of ids) {
      const layer = this.layers.get(id);
      if (!layer || !layer.visible || layer.imageAsset) continue;
      if (!selectable(id)) continue;
      out.push(layer);
    }
    return out;
  }

  /** Can this layer be edited by select tools (visible, unlocked)? Set by the app. */
  private selectableFilter: (layerId: string) => boolean = () => true;

  setSelectableFilter(fn: (layerId: string) => boolean): void {
    this.selectableFilter = fn;
  }

  /** Topmost face or instance under a world point. */
  hitTest(world: Px, scope: SelectLayerScope = "all"): Hit | null {
    world = this.wrapWorld(world);
    for (const layer of this.selectableLayersTopFirst(scope, this.selectableFilter)) {
      for (const cell of this.layerCellsTopFirst(layer)) {
        for (let i = cell.instances.length - 1; i >= 0; i--) {
          const inst = cell.instances[i];
          if (this.instanceContains(inst, world, 0)) {
            return { layerId: layer.id, cellFrame: cell.frame, kind: "instance", fill: 0, instance: inst, world };
          }
        }
        const fill = cell.art.faceAt(world);
        if (fill !== 0) {
          return { layerId: layer.id, cellFrame: cell.frame, kind: "face", fill, instance: null, world };
        }
      }
    }
    return null;
  }

  /** Face hit ignoring lock state (fill tools on the active layer). */
  faceFillAt(world: Px, layerId = this.activeLayerId): number {
    if (!layerId) return 0;
    world = this.wrapWorld(world);
    const cell = this.targetCell(layerId);
    return cell ? cell.art.faceAt(world) : 0;
  }

  /** Topmost visible color under a point (eyedropper). Same order as `drawScene`. */
  colorAt(world: Px): string | null {
    world = this.wrapWorld(world);
    for (const id of [...this.order].reverse()) {
      const layer = this.layers.get(id);
      if (!layer || !layer.visible || layer.imageAsset) continue;
      for (const p of this.shownSelection()) {
        if (p.layerId !== id) continue;
        const local = applyAffine(invertAffine(p.xf), world);
        const fill = p.base.faceAt(local);
        if (fill !== 0) return this.palette.colorOf(fill);
      }
      for (const cell of this.layerCellsTopFirst(layer)) {
        for (let i = cell.instances.length - 1; i >= 0; i--) {
          const c = this.instanceColorAt(cell.instances[i], world, 0);
          if (c) return c;
        }
        const fill = cell.art.faceAt(world);
        if (fill !== 0) return this.palette.colorOf(fill);
      }
    }
    return null;
  }

  private instanceContains(inst: PlacedInstance, world: Px, depth: number, elapsed = 0): boolean {
    return this.instanceColorAt(inst, world, depth, elapsed) !== null;
  }

  private instanceColorAt(inst: PlacedInstance, world: Px, depth: number, elapsed: SymbolPlayback | number = 0): string | null {
    if (depth >= MAX_SYMBOL_DEPTH) return null;
    const symbol = this.resolver.getSymbol(inst.symbol);
    if (!symbol) return null;
    const local = applyAffine(invertAffine(inst.matrix), world);
    const frame = childFrameFor(inst, elapsed, symbol);
    const layers = resolveSymbolFrame(symbol, frame, this.resolver);
    for (let i = layers.length - 1; i >= 0; i--) {
      const { layer, content } = contentCache.get(layers[i].json);
      const childElapsed = layers[i].playback;
      for (let k = content.instances.length - 1; k >= 0; k--) {
        const c = this.instanceColorAt(content.instances[k], local, depth + 1, childElapsed);
        if (c) return c;
      }
      if (layer) {
        const fill = layer.faceAt(local);
        if (fill !== 0) return this.palette.colorOf(fill) ?? "#000000";
      }
    }
    return null;
  }

  // ------------------------------------------------------------
  // Selection (lift / transform / stamp)
  // ------------------------------------------------------------

  getSelection(): readonly SelectionPart[] {
    return this.selection;
  }

  hasSelection(): boolean {
    return this.selection.length > 0;
  }

  /** Lifted parts whose layer is showing. Hidden layers keep the selection, they just don't draw it. */
  private shownSelection(): SelectionPart[] {
    return this.selection.filter((p) => this.layers.get(p.layerId)?.visible);
  }

  selectionInstances(): PlacedInstance[] {
    return this.selection.flatMap((p) => p.instances);
  }

  /** Is `world` over the floating selection, and not covered by a higher layer? */
  selectionContains(world: Px): boolean {
    world = this.wrapWorld(world);
    const order = this.order;
    for (const p of this.shownSelection()) {
      const local = applyAffine(invertAffine(p.xf), world);
      if (p.base.faceAt(local) === 0 && !p.instances.some((inst) => this.instanceContains(inst, local, 0))) continue;
      const at = order.indexOf(p.layerId);
      if (order.slice(at + 1).some((id) => this.layerCovers(id, world))) continue;
      return true;
    }
    return false;
  }

  /** A higher layer's paint, including its own lifted parts, covers `world`. */
  private layerCovers(id: string, world: Px): boolean {
    const layer = this.layers.get(id);
    if (!layer?.visible || layer.imageAsset) return false;
    for (const p of this.shownSelection()) {
      if (p.layerId !== id) continue;
      const local = applyAffine(invertAffine(p.xf), world);
      if (p.base.faceAt(local) !== 0) return true;
      if (p.instances.some((inst) => this.instanceContains(inst, local, 0))) return true;
    }
    for (const cell of layer.cells) {
      if (cell.art.faceAt(world) !== 0) return true;
      if (cell.instances.some((inst) => this.instanceContains(inst, world, 0))) return true;
    }
    return false;
  }

  private partFor(layerId: string, cellFrame: number | null): SelectionPart {
    let part = this.selection.find((p) => p.layerId === layerId && p.cellFrame === cellFrame && this.isIdentity(p.xf));
    if (!part) {
      part = { layerId, cellFrame, base: new VectorLayer(), instances: [], xf: IDENTITY };
      this.selection.push(part);
    }
    return part;
  }

  private isIdentity(m: Affine): boolean {
    return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
  }

  /** Lift the face / instance under `world`. Returns false when nothing hit. */
  liftAt(world: Px, scope: SelectLayerScope = "all"): Hit | null {
    const hit = this.hitTest(this.wrapWorld(world), scope);
    if (!hit) return null;
    const layer = this.layers.get(hit.layerId)!;
    const cell = layer.cells.find((c) => c.frame === hit.cellFrame)!;
    const part = this.partFor(hit.layerId, hit.cellFrame);
    if (hit.kind === "instance" && hit.instance) {
      cell.instances = cell.instances.filter((i) => i !== hit.instance);
      part.instances.push(hit.instance);
    } else {
      const lifted = cell.art.splitOffFace(world);
      part.base.stamp(lifted, IDENTITY);
      lifted.free();
    }
    layer.dirty = true;
    this.requestRender();
    return hit;
  }

  /** Lift everything inside a world polygon (faces clipped, instances by pivot/bounds centre). */
  liftInPolygon(poly: Px[], scope: SelectLayerScope = "all", targetCellOnly = false): boolean {
    const ring = polygonRing(poly);
    if (!ring) return false;
    const tile = this.tileRect;
    const splitRings = tile ? wrapRingsToTile([ring], tile) : [ring];
    let polyRange: ReturnType<typeof overlappedTileRange> | null = null;
    if (tile) {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const p of poly) {
        if (p.x < x0) x0 = p.x;
        if (p.y < y0) y0 = p.y;
        if (p.x > x1) x1 = p.x;
        if (p.y > y1) y1 = p.y;
      }
      if (x0 !== Infinity) {
        polyRange = overlappedTileRange({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, tile);
      }
    }
    let any = false;
    for (const layer of this.selectableLayersTopFirst(scope, this.selectableFilter)) {
      const target = targetCellOnly ? this.targetCell(layer.id) : null;
      for (const cell of layer.cells) {
        if (targetCellOnly && cell !== target) continue;
        const keep: PlacedInstance[] = [];
        const taken: PlacedInstance[] = [];
        for (const inst of cell.instances) {
          const b = this.instanceBounds(inst, 0);
          const c = b ? { x: b.x + b.width / 2, y: b.y + b.height / 2 } : applyAffine(inst.matrix, inst.pivot);
          let inside = pointInPolygon(c, poly);
          if (!inside && tile && polyRange) {
            for (let ky = polyRange.minKy; ky <= polyRange.maxKy && !inside; ky++) {
              for (let kx = polyRange.minKx; kx <= polyRange.maxKx; kx++) {
                if (pointInPolygon(
                  { x: c.x + kx * tile.width, y: c.y + ky * tile.height },
                  poly,
                )) {
                  inside = true;
                  break;
                }
              }
            }
          }
          (inside ? taken : keep).push(inst);
        }
        let lifted: VectorLayer | null = null;
        if (!cell.art.isEmpty() && splitRings.length > 0) {
          lifted = cell.art.splitOff(splitRings);
          if (lifted.isEmpty()) {
            lifted.free();
            lifted = null;
          }
        }
        if (taken.length === 0 && !lifted) continue;
        const part = this.partFor(layer.id, cell.frame);
        cell.instances = keep;
        part.instances.push(...taken);
        if (lifted) {
          part.base.stamp(lifted, IDENTITY);
          lifted.free();
        }
        layer.dirty = true;
        any = true;
      }
    }
    if (any) this.requestRender();
    return any;
  }

  liftInRect(a: Px, b: Px, scope: SelectLayerScope = "all"): boolean {
    const x0 = Math.min(a.x, b.x);
    const y0 = Math.min(a.y, b.y);
    const x1 = Math.max(a.x, b.x);
    const y1 = Math.max(a.y, b.y);
    return this.liftInPolygon([{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }], scope);
  }

  /** Lift every shape and instance on the given layers (select all). */
  liftAll(scope: SelectLayerScope = "all"): boolean {
    let any = false;
    for (const layer of this.selectableLayersTopFirst(scope, this.selectableFilter)) {
      for (const cell of layer.cells) {
        if (cell.art.isEmpty() && cell.instances.length === 0) continue;
        const part = this.partFor(layer.id, cell.frame);
        part.base.stamp(cell.art, IDENTITY);
        cell.art.free();
        cell.art = new VectorLayer();
        part.instances.push(...cell.instances);
        cell.instances = [];
        layer.dirty = true;
        any = true;
      }
    }
    if (any) this.requestRender();
    return any;
  }

  /** Lift with explicit parts (paste / duplicate): floats a copy of the given content. */
  liftContent(layerId: string, art: VectorLayer, instances: PlacedInstance[], xf: Affine = IDENTITY): void {
    const cellFrame = this.targetCell(layerId)?.frame ?? null;
    const part: SelectionPart = { layerId, cellFrame, base: art, instances, xf };
    this.selection.push(part);
    const layer = this.layers.get(layerId);
    if (layer) layer.dirty = true;
    this.requestRender();
  }

  /** Apply an incremental world-space affine to the floating selection. */
  transformSelection(m: Affine): void {
    for (const p of this.selection) p.xf = mulAffine(m, p.xf);
    this.requestRender();
  }

  /** Stamp the selection back into its layers. */
  placeSelection(): string[] {
    const touched = new Set<string>();
    for (const p of this.selection) {
      const layer = this.layers.get(p.layerId);
      if (!layer) {
        p.base.free();
        continue;
      }
      let cell = layer.cells.find((c) => c.frame === p.cellFrame);
      if (!cell) {
        cell = this.targetCell(p.layerId) ?? layer.cells[0];
        if (!cell) {
          p.base.free();
          continue;
        }
      }
      const tile = this.tileRect;
      if (tile && (!p.base.isEmpty() || p.instances.length > 0)) {
        if (!p.base.isEmpty()) {
          const moved = p.base.clone();
          try {
            moved.transform(p.xf);
            const wrapped = wrapVectorLayerToTile(moved, tile);
            try {
              cell.art.stamp(wrapped, IDENTITY);
            } finally {
              wrapped.free();
            }
          } finally {
            moved.free();
          }
        }
        for (const inst of p.instances) {
          const m = mulAffine(p.xf, inst.matrix);
          const wrapped = wrapPointToTile({ x: m[4], y: m[5] }, tile).wrapped;
          cell.instances.push({
            ...inst,
            matrix: [m[0], m[1], m[2], m[3], wrapped.x, wrapped.y],
          });
        }
      } else {
        cell.art.stamp(p.base, p.xf);
        for (const inst of p.instances) {
          cell.instances.push({ ...inst, matrix: mulAffine(p.xf, inst.matrix) });
        }
      }
      p.base.free();
      layer.dirty = true;
      touched.add(p.layerId);
    }
    this.selection = [];
    this.requestRender();
    return [...touched];
  }

  /** Drop the selection without stamping (delete). */
  deleteSelection(): string[] {
    const touched = new Set<string>();
    for (const p of this.selection) {
      p.base.free();
      touched.add(p.layerId);
      const layer = this.layers.get(p.layerId);
      if (layer) layer.dirty = true;
    }
    this.selection = [];
    this.requestRender();
    return [...touched];
  }

  /**
   * Move each instance-only selection part onto the layer `assign` returns.
   * Used so a duplicated symbol instance lands on its own symbol layer.
   */
  rehomeSymbolSelection(
    assign: (inst: PlacedInstance, fromLayerId: string) => string,
  ): void {
    for (const p of this.selection) {
      if (!p.base.isEmpty() || p.instances.length !== 1) continue;
      const inst = p.instances[0]!;
      const nextId = assign(inst, p.layerId);
      if (!nextId || nextId === p.layerId) continue;
      const from = this.layers.get(p.layerId);
      if (from) from.dirty = true;
      p.layerId = nextId;
      p.cellFrame = this.targetCell(nextId)?.frame ?? null;
      const to = this.layers.get(nextId);
      if (to) to.dirty = true;
    }
    this.requestRender();
  }

  /** Move the whole selection onto another layer (stamp there on place). */
  moveSelectionToLayer(layerId: string): void {
    const to = this.layers.get(layerId);
    const hasEmfParts = this.isEmfActive() && this.selection.some((p) => p.cellFrame !== null);
    if (hasEmfParts && to && !to.imageAsset) {
      // Preserve per-frame isolation when extracting a multi-frame selection.
      if (to.cells.length === 1 && to.cells[0]!.frame === null && to.cells[0]!.art.isEmpty() && to.cells[0]!.instances.length === 0) {
        this.freeCell(to.cells[0]!);
        to.cells = [];
      }
      const fallbackFrame = this.emfPlayheadFrame ?? 0;
      for (const p of this.selection) {
        const from = this.layers.get(p.layerId);
        if (from) from.dirty = true;
        const frame = p.cellFrame ?? fallbackFrame;
        if (!to.cells.some((c) => c.frame === frame)) {
          to.cells.push(this.newCell(frame));
        }
        p.layerId = layerId;
        p.cellFrame = frame;
      }
      to.cells.sort((a, b) => (a.frame ?? 0) - (b.frame ?? 0));
      to.dirty = true;
      this.requestRender();
      return;
    }

    const cellFrame = this.targetCell(layerId)?.frame ?? null;
    for (const p of this.selection) {
      const from = this.layers.get(p.layerId);
      if (from) from.dirty = true;
      p.layerId = layerId;
      p.cellFrame = cellFrame;
    }
    if (to) to.dirty = true;
    this.requestRender();
  }

  /** Recolor every filled face in the selection. */
  recolorSelection(fill: number): boolean {
    let changed = false;
    for (const p of this.selection) {
      const fills = p.base.fills().filter((f) => f !== 0 && f !== fill);
      if (fills.length === 0) continue;
      p.base.remapFills(fills.map((f) => [f, fill] as const));
      changed = true;
    }
    if (changed) this.requestRender();
    return changed;
  }

  /** Duplicate the floating selection in place (offset in world px). */
  duplicateSelection(dx: number, dy: number): void {
    const copies: SelectionPart[] = this.selection.map((p) => ({
      layerId: p.layerId,
      cellFrame: p.cellFrame,
      base: p.base.clone(),
      instances: p.instances.map((i) => ({ ...cloneInstance(i), iid: newInstanceId() })),
      xf: mulAffine(translation(dx, dy), p.xf),
    }));
    this.placeSelection();
    this.selection = copies;
    for (const p of copies) {
      const layer = this.layers.get(p.layerId);
      if (layer) layer.dirty = true;
    }
    this.requestRender();
  }

  /** Snapshot the selection as content parts (clipboard / symbols). */
  selectionSnapshot(): Array<{ layerId: string; art: VectorLayer; instances: PlacedInstance[] }> {
    return this.selection.map((p) => {
      const art = p.base.clone();
      art.transform(p.xf);
      return {
        layerId: p.layerId,
        art,
        instances: p.instances.map((i) => ({ ...cloneInstance(i), matrix: mulAffine(p.xf, i.matrix) })),
      };
    });
  }

  /** World-space bounds of the selection (tight for shapes). */
  selectionBounds(): Bounds | null {
    let acc: Bounds | null = null;
    for (const p of this.selection) acc = boundsUnion(acc, this.partBounds(p));
    return acc;
  }

  private partBounds(p: Pick<SelectionPart, "base" | "instances" | "xf">, elapsed: SymbolPlayback | number = 0): Bounds | null {
    let acc: Bounds | null = null;
    if (!p.base.isEmpty()) {
      if (this.isIdentity(p.xf)) acc = p.base.bounds();
      else {
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        const add = (q: Px) => {
          const w = applyAffine(p.xf, q);
          if (w.x < x0) x0 = w.x;
          if (w.x > x1) x1 = w.x;
          if (w.y < y0) y0 = w.y;
          if (w.y > y1) y1 = w.y;
        };
        for (const e of p.base.edges()) {
          add(e.a);
          add(e.b);
          if (e.ctrl) add(e.ctrl);
        }
        if (x0 !== Infinity) acc = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
      }
    }
    for (const inst of p.instances) {
      acc = boundsUnion(acc, this.instanceBounds({ ...inst, matrix: mulAffine(p.xf, inst.matrix) }, 0, elapsed));
    }
    return acc;
  }

  selectionScreenBounds(tileOffset: Px = { x: 0, y: 0 }): Bounds | null {
    const b = this.partsBounds(this.shownSelection());
    if (!b) return null;
    const shifted =
      tileOffset.x === 0 && tileOffset.y === 0
        ? b
        : { x: b.x + tileOffset.x, y: b.y + tileOffset.y, width: b.width, height: b.height };
    return transformBounds(shifted, this.cameraMatrix());
  }

  /** Rotation pivot: single instance → its pivot; else bounds centre. */
  selectionPivotWorld(tileOffset: Px = { x: 0, y: 0 }): Px | null {
    const insts = this.selectionInstances();
    if (insts.length === 1 && this.selection.length === 1 && this.selection[0].base.isEmpty()) {
      const p = this.selection[0];
      const w = applyAffine(mulAffine(p.xf, insts[0].matrix), insts[0].pivot);
      return { x: w.x + tileOffset.x, y: w.y + tileOffset.y };
    }
    const b = this.selectionBounds();
    return b
      ? { x: b.x + b.width / 2 + tileOffset.x, y: b.y + b.height / 2 + tileOffset.y }
      : null;
  }

  /** The single selected instance (pivot handle, instance panel). */
  singleSelectedInstance(): { part: SelectionPart; instance: PlacedInstance } | null {
    if (this.selection.length !== 1) return null;
    const p = this.selection[0];
    if (!p.base.isEmpty() || p.instances.length !== 1) return null;
    return { part: p, instance: p.instances[0] };
  }

  /** Move an instance's pivot to a world point without moving the artwork. */
  setInstancePivotWorld(world: Px): boolean {
    const single = this.singleSelectedInstance();
    if (!single) return false;
    const full = mulAffine(single.part.xf, single.instance.matrix);
    single.instance.pivot = applyAffine(invertAffine(full), world);
    this.requestRender();
    return true;
  }

  resetInstancePivot(): boolean {
    const single = this.singleSelectedInstance();
    if (!single) return false;
    single.instance.pivot = { x: 0, y: 0 };
    this.requestRender();
    return true;
  }

  updateSelectedInstances(
    patch: Partial<Omit<SymbolInstanceData, "iid">> & { opacity?: number },
  ): boolean {
    let changed = false;
    for (const p of this.selection) {
      for (const inst of p.instances) {
        if (patch.symbol !== undefined && inst.symbol !== patch.symbol) {
          inst.symbol = patch.symbol;
          changed = true;
        }
        if (patch.mode !== undefined && inst.mode !== patch.mode) {
          inst.mode = patch.mode;
          changed = true;
        }
        if (patch.firstFrame !== undefined && inst.firstFrame !== patch.firstFrame) {
          inst.firstFrame = patch.firstFrame;
          changed = true;
        }
        if (patch.opacity !== undefined && inst.opacity !== patch.opacity) {
          if (patch.opacity >= 1) delete inst.opacity;
          else inst.opacity = Math.max(0, Math.min(1, patch.opacity));
          changed = true;
        }
      }
    }
    if (changed) this.requestRender();
    return changed;
  }

  instanceBounds(inst: PlacedInstance, depth: number, elapsed: SymbolPlayback | number = 0): Bounds | null {
    if (depth >= MAX_SYMBOL_DEPTH) return null;
    const symbol = this.resolver.getSymbol(inst.symbol);
    if (!symbol) return null;
    const frame = childFrameFor(inst, elapsed, symbol);
    let acc: Bounds | null = null;
    for (const l of resolveSymbolFrame(symbol, frame, this.resolver, false)) {
      if (l.instance) {
        acc = boundsUnion(acc, this.instanceBounds(l.instance, depth + 1, l.playback));
      } else {
        const { layer, content } = contentCache.get(l.json);
        if (layer) acc = boundsUnion(acc, layer.bounds());
        for (const c of content.instances) {
          acc = boundsUnion(acc, this.instanceBounds(c, depth + 1, l.playback));
        }
      }
    }
    return transformBounds(acc, inst.matrix);
  }

  /** Bounds of all visible vector art (export / fit). */
  getContentBounds(): Bounds | null {
    let acc: Bounds | null = null;
    for (const id of this.order) {
      const layer = this.layers.get(id);
      if (!layer || !layer.visible) continue;
      for (const cell of layer.cells) {
        acc = boundsUnion(acc, cell.art.bounds());
        for (const inst of cell.instances) acc = boundsUnion(acc, this.instanceBounds(inst, 0, this.getLayerPlayback(id)));
      }
    }
    return boundsUnion(acc, this.partsBounds(this.shownSelection()));
  }

  /** World bounds of a layer's art. */
  getLayerBounds(layerId: string): Bounds | null {
    const layer = this.layers.get(layerId);
    if (!layer) return null;
    let acc: Bounds | null = null;
    for (const cell of layer.cells) {
      acc = boundsUnion(acc, cell.art.bounds());
      for (const inst of cell.instances) acc = boundsUnion(acc, this.instanceBounds(inst, 0));
    }
    for (const p of this.selection) if (p.layerId === layerId) acc = boundsUnion(acc, this.partBounds(p));
    return acc;
  }

  // ------------------------------------------------------------
  // Snap geometry access
  // ------------------------------------------------------------

  /** Vertices of committed art on selectable layers (world px). */
  snapVertices(scope: SelectLayerScope = "all"): Px[] {
    const out: Px[] = [];
    for (const layer of this.selectableLayersTopFirst(scope, this.selectableFilter)) {
      for (const cell of layer.cells) out.push(...cell.art.vertices());
    }
    return out;
  }

  /** Selectable (visible, unlocked) vector layer ids, bottom → top. */
  snapLayerIds(): string[] {
    return this.selectableLayersTopFirst("all", this.selectableFilter)
      .map((l) => l.id)
      .reverse();
  }

  /**
   * Cheap identity of everything `snapLayerIds` / `getLayerBounds` /
   * `snapEdges` read: layer set and order, each cell's kernel digest and
   * instances, and the floating selection. Lets snap-target collection be
   * memoized across pointer moves while the scene is unchanged.
   */
  snapSceneKey(): string {
    let k = `${this.symbolEpoch}#`;
    for (const layer of this.selectableLayersTopFirst("all", this.selectableFilter)) {
      k += `${layer.id}:${layer.imageAsset ?? ""}`;
      for (const cell of layer.cells) {
        k += `,${cell.art.digest()}`;
        for (const inst of cell.instances) k += `/${inst.symbol}${inst.matrix.join(",")}`;
      }
      k += ";";
    }
    for (const p of this.selection) {
      k += `|${p.layerId}:${p.base.digest()}:${p.xf.join(",")}`;
      for (const inst of p.instances) k += `/${inst.symbol}${inst.matrix.join(",")}`;
    }
    return k;
  }

  /** Committed edges on a layer (world px), capped for snapping cost. */
  snapEdges(layerId: string, cap = 4096): KernelEdge[] {
    const layer = this.layers.get(layerId);
    if (!layer) return [];
    const out: KernelEdge[] = [];
    for (const cell of layer.cells) {
      for (const e of cell.art.edges()) {
        out.push(e);
        if (out.length >= cap) return out;
      }
    }
    return out;
  }

  /** The active layer's playhead kernel (fallback for single-cell callers). */
  activeArt(): VectorLayer | null {
    return this.activeLayerId ? (this.targetCell(this.activeLayerId)?.art ?? null) : null;
  }

  // ------------------------------------------------------------
  // Onion skin / backdrop
  // ------------------------------------------------------------

  setOnionSkin(ghosts: OnionGhost[], outline = true, outlineWidth = 6): void {
    // Ghost content strings come straight from the document's content store,
    // so an unchanged ghost set compares equal by reference (O(1) per json).
    if (
      outline === this.ghostOutline &&
      outlineWidth === this.ghostOutlineWidth &&
      sameGhosts(ghosts, this.ghosts)
    ) {
      return;
    }
    this.ghosts = ghosts;
    this.ghostOutline = outline;
    this.ghostOutlineWidth = outlineWidth;
    this.requestRender();
  }

  clearOnionSkin(): void {
    if (this.ghosts.length === 0) return;
    this.ghosts = [];
    this.requestRender();
  }

  setContextBackdrop(levels: BackdropLevel[]): void {
    const innermost = levels[levels.length - 1];
    if (!innermost || !innermost.instanceIid || !innermost.matrix) {
      this.clearContextBackdrop();
      return;
    }
    const below: Array<{ json: string; xf: Affine; elapsed: SymbolPlayback }> = [];
    const above: Array<{ json: string; xf: Affine; elapsed: SymbolPlayback }> = [];
    let acc: Affine = IDENTITY;
    for (let i = levels.length - 1; i >= 0; i--) {
      const level = levels[i];
      if (!level.instanceIid || !level.matrix) break;
      acc = mulAffine(acc, invertAffine(level.matrix));
      const frame = Math.max(0, Math.round(level.frame));
      const entryIndex = level.tracks.findIndex((t) => t.id === level.layerId);
      level.tracks.forEach((track, index) => {
        if (!track.visible || track.kind === "audio" || track.kind === "image") return;
        const resolved = resolveTrackContentAtFrame(track, frame, (id) =>
          this.resolver.getContent(id),
        );
        if (!resolved.json) return;
        const elapsed = resolveTrackPlaybackAtFrame(track, frame);
        const json = resolved.json;
        const isEntry = index === entryIndex;
        if (isEntry) {
          // Entry layer: strip the entered instance, the rest goes below.
          const c = decodeContent(json);
          const rest = c.instances.filter((inst) => inst.iid !== level.instanceIid);
          const stripped = encodeLayerContent(
            c.map.length > 0 ? VectorLayer.fromBytes(c.map) : null,
            rest,
          );
          if (stripped) below.push({ json: stripped, xf: acc, elapsed });
          return;
        }
        const goesAbove = entryIndex >= 0 && index > entryIndex;
        (goesAbove ? above : below).push({ json, xf: acc, elapsed });
      });
    }
    this.backdrop = { below, above };
    this.requestRender();
  }

  clearContextBackdrop(): void {
    if (!this.backdrop) return;
    this.backdrop = null;
    this.requestRender();
  }

  hasContextBackdrop(): boolean {
    return this.backdrop !== null;
  }

  // ------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------

  /** Mark the paper surface dirty; the scheduler calls `render()` once next frame. */
  requestRender(): void {
    this.invalidateCameraSnapshot();
    scheduler.invalidate(Surface.PAPER);
  }

  /** Synchronous draw — the scheduler's PAPER painter (also export / tests). */
  render(): void {
    const ctx = this.ctx;
    const dpr = window.devicePixelRatio || 1;
    const cam = this.cameraMatrix();
    const view: Affine = mulAffine([dpr, 0, 0, dpr, 0, 0], cam);

    if (this.deferCameraRaster && this.cameraTransformActive) {
      if (
        !this.cameraSnapshotView &&
        this.lastCrispView &&
        this.lastCrispWidth === this.canvas.width &&
        this.lastCrispHeight === this.canvas.height
      ) {
        this.captureCameraSnapshot(this.lastCrispView);
      }
      if (this.cameraSnapshotView && this.cameraSnapshotCanvas) {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        const delta = mulAffine(view, invertAffine(this.cameraSnapshotView));
        ctx.setTransform(delta[0], delta[1], delta[2], delta[3], delta[4], delta[5]);
        ctx.drawImage(this.cameraSnapshotCanvas, 0, 0);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        this.deferredCrispPending = true;
        this.onAfterRender?.();
        return;
      }
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.drawScene(ctx, view);
    this.lastCrispView = [...view] as Affine;
    this.lastCrispWidth = this.canvas.width;
    this.lastCrispHeight = this.canvas.height;
    this.deferredCrispPending = false;
    if (this.deferCameraRaster && this.cameraTransformActive) {
      this.captureCameraSnapshot(view);
    }
    this.onAfterRender?.();
  }

  /** Draw the whole scene with a given world→device matrix. */
  drawScene(
    ctx: CanvasRenderingContext2D,
    view: Affine,
    opts: { skipChrome?: boolean; skipGhosts?: boolean; layerIds?: Set<string>; skipTiling?: boolean } = {},
  ): void {
    const zoom = Math.hypot(view[0], view[1]) || 1;
    const tile = this.tileRect;
    if (tile && !opts.skipTiling) {
      this.drawTiledScene(ctx, view, zoom, opts, tile);
    } else {
      if (this.backdrop && !opts.skipGhosts) {
        for (const b of this.backdrop.below) this.drawContent(ctx, b.json, mulAffine(view, b.xf), b.elapsed, 0, 0.3);
      }
      this.drawSceneLayers(ctx, view, zoom, opts, null);
      if (this.backdrop && !opts.skipGhosts) {
        for (const b of this.backdrop.above) this.drawContent(ctx, b.json, mulAffine(view, b.xf), b.elapsed, 0, 0.3);
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  /** Repeat the canonical tile across the visible world. Backdrop is omitted. */
  private drawTiledScene(
    ctx: CanvasRenderingContext2D,
    view: Affine,
    zoom: number,
    opts: { skipChrome?: boolean; skipGhosts?: boolean; layerIds?: Set<string> },
    tile: TileRect,
  ): void {
    const world = this.worldBoundsForView(view, ctx.canvas.width, ctx.canvas.height);
    const range = visibleTileRange(world, tile);
    const cols = range.maxKx - range.minKx + 1;
    const rows = range.maxKy - range.minKy + 1;
    const tileCount = cols * rows;
    const tileDevW = Math.ceil(tile.width * zoom);
    const tileDevH = Math.ceil(tile.height * zoom);
    const useScratch =
      tileCount > 16 && tileDevW >= 1 && tileDevH >= 1 && tileDevW <= 1024 && tileDevH <= 1024;
    if (useScratch) {
      const scratch = this.ensureTileScratch(tileDevW, tileDevH);
      if (scratch && this.tileScratch) {
        const sx = tileDevW / tile.width;
        const sy = tileDevH / tile.height;
        const localView: Affine = [sx, 0, 0, sy, -tile.x * sx, -tile.y * sy];
        this.drawSceneLayers(scratch, localView, Math.hypot(sx, 0) || 1, opts, tile);
        scratch.setTransform(1, 0, 0, 1, 0, 0);
        ctx.setTransform(view[0], view[1], view[2], view[3], view[4], view[5]);
        for (let ky = range.minKy; ky <= range.maxKy; ky++) {
          for (let kx = range.minKx; kx <= range.maxKx; kx++) {
            ctx.drawImage(
              this.tileScratch,
              tile.x + kx * tile.width,
              tile.y + ky * tile.height,
              tile.width,
              tile.height,
            );
          }
        }
        return;
      }
    }
    for (let ky = range.minKy; ky <= range.maxKy; ky++) {
      for (let kx = range.minKx; kx <= range.maxKx; kx++) {
        const shifted = mulAffine(view, translation(kx * tile.width, ky * tile.height));
        ctx.save();
        ctx.setTransform(shifted[0], shifted[1], shifted[2], shifted[3], shifted[4], shifted[5]);
        ctx.beginPath();
        ctx.rect(tile.x, tile.y, tile.width, tile.height);
        ctx.clip();
        this.drawSceneLayers(ctx, shifted, zoom, opts, tile);
        ctx.restore();
      }
    }
  }

  private ensureTileScratch(w: number, h: number): CanvasRenderingContext2D | null {
    if (!this.tileScratch) {
      this.tileScratch = document.createElement("canvas");
      this.tileScratchCtx = this.tileScratch.getContext("2d");
    }
    if (!this.tileScratchCtx) return null;
    if (this.tileScratch.width !== w || this.tileScratch.height !== h) {
      this.tileScratch.width = w;
      this.tileScratch.height = h;
    } else {
      this.tileScratchCtx.setTransform(1, 0, 0, 1, 0, 0);
      this.tileScratchCtx.clearRect(0, 0, w, h);
    }
    return this.tileScratchCtx;
  }

  /** Layers, ghosts, and (when tiled) the floating selection folded into `tileClip`. */
  private drawSceneLayers(
    ctx: CanvasRenderingContext2D,
    view: Affine,
    zoom: number,
    opts: { skipGhosts?: boolean; layerIds?: Set<string> },
    tileClip: TileRect | null,
  ): void {
    const activeIndex = this.activeLayerId ? this.order.indexOf(this.activeLayerId) : -1;
    const filledGhosts = !this.ghostOutline && this.ghosts.length > 0 && !opts.skipGhosts;

    this.order.forEach((id, index) => {
      const layer = this.layers.get(id);
      if (!layer || !layer.visible) return;
      if (opts.layerIds && !opts.layerIds.has(id)) return;
      if (filledGhosts && index === Math.max(0, activeIndex)) this.drawGhosts(ctx, view, zoom);
      const elapsed = this.getLayerPlayback(id);
      const drawLayer = (target: CanvasRenderingContext2D, layerView: Affine, layerZoom: number) => {
        if (layer.imageAsset) {
          this.drawImage(target, layerView, layer.imageAsset);
          return;
        }
        const dimSiblings = this.isEmfLayer(layer.id) && layer.cells.length > 1;
        const playheadCell = dimSiblings ? this.emfPlayheadCell(layer) : null;
        const drawCell = (cell: Cell, alpha: number) => {
          target.setTransform(layerView[0], layerView[1], layerView[2], layerView[3], layerView[4], layerView[5]);
          this.drawArt(target, cell.art, layerZoom, alpha);
          for (const inst of cell.instances) this.drawInstance(target, inst, layerView, elapsed, 0, alpha);
        };
        if (dimSiblings) {
          for (const cell of layer.cells) {
            if (cell !== playheadCell) drawCell(cell, 0.55);
          }
          if (playheadCell) drawCell(playheadCell, 1);
        } else {
          for (const cell of layer.cells) drawCell(cell, 1);
        }
        const playheadFrame = playheadCell?.frame ?? null;
        for (const p of this.shownSelection()) {
          if (p.layerId !== id) continue;
          const partAlpha = dimSiblings && p.cellFrame !== playheadFrame ? 0.72 : 1;
          if (!tileClip) {
            const m = mulAffine(layerView, p.xf);
            target.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
            this.drawArt(target, p.base, layerZoom, partAlpha);
            for (const inst of p.instances) this.drawInstance(target, inst, m, elapsed, 0, partAlpha);
            continue;
          }
          const b = this.partBounds(p, elapsed);
          const range = b
            ? overlappedTileRange(b, tileClip)
            : { minKx: 0, maxKx: 0, minKy: 0, maxKy: 0 };
          for (let ky = range.minKy; ky <= range.maxKy; ky++) {
            for (let kx = range.minKx; kx <= range.maxKx; kx++) {
              const fold = translation(-kx * tileClip.width, -ky * tileClip.height);
              const m = mulAffine(layerView, mulAffine(fold, p.xf));
              target.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
              this.drawArt(target, p.base, layerZoom, partAlpha);
              for (const inst of p.instances) this.drawInstance(target, inst, m, elapsed, 0, partAlpha);
            }
          }
        }
      };
      this.drawCachedLayerWithFx(ctx, layer, elapsed, drawLayer, view, zoom, this.timelineTime, this.timelineFrame);
    });
    if (filledGhosts && activeIndex < 0) this.drawGhosts(ctx, view, zoom);
    if (this.ghostOutline && !opts.skipGhosts) this.drawGhosts(ctx, view, zoom);
  }

  private resolveEnabledPasses(fx: readonly LayerFxEntry[]): FxPassInput[] {
    if (fx.length === 0) return [];
    const passes: FxPassInput[] = [];
    for (const entry of fx) {
      if (!entry.enabled) continue;
      const expanded = expandBuiltinPasses(entry.shaderId, entry.params);
      if (expanded !== null) {
        for (const pass of expanded) {
          passes.push({
            code: pass.code,
            params: entry.params,
            samplePrevInput: pass.samplePrevInput,
            sampleSource: pass.sampleSource,
            holdSource: pass.holdSource,
          });
        }
        continue;
      }
      const code = this.shaderResolver(entry.shaderId);
      if (!code) continue;
      passes.push({ code, params: entry.params });
    }
    return passes;
  }

  private borrowFxScratch(
    w: number,
    h: number,
  ): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null {
    if (typeof document === "undefined") return null;
    let canvas = this.fxScratches[this.fxScratchDepth];
    if (!canvas) {
      canvas = document.createElement("canvas");
      this.fxScratches[this.fxScratchDepth] = canvas;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    this.fxScratchDepth++;
    return { canvas, ctx };
  }

  private releaseFxScratch(): void {
    this.fxScratchDepth = Math.max(0, this.fxScratchDepth - 1);
  }

  private getFxLayerBounds(layer: StageLayer, elapsed: SymbolPlayback | number, stageW: number, stageH: number): Bounds | null {
    if (layer.imageAsset) {
      const img = this.imageResolver(layer.imageAsset);
      if (!img || !img.naturalWidth || !img.naturalHeight) return null;
      const scale = Math.min(stageW / img.naturalWidth, stageH / img.naturalHeight);
      const w = img.naturalWidth * scale;
      const h = img.naturalHeight * scale;
      return { x: (stageW - w) / 2, y: (stageH - h) / 2, width: w, height: h };
    }
    let acc: Bounds | null = null;
    for (const cell of layer.cells) {
      acc = boundsUnion(acc, cell.art.bounds());
      for (const inst of cell.instances) {
        acc = boundsUnion(acc, this.instanceBounds(inst, 0, elapsed));
      }
    }
    for (const p of this.shownSelection()) {
      if (p.layerId === layer.id) acc = boundsUnion(acc, this.partBounds(p, elapsed));
    }
    return acc;
  }

  private fxLodScale(deviceScale: number, needW: number, needH: number): number {
    // Quantize to discrete LOD buckets so pan/rotate never miss and smooth zoom
    // only re-rasterizes at major resolution steps.
    let scale = deviceScale <= 0.65 ? 0.5 : deviceScale <= 1.25 ? 1 : deviceScale <= 2.3 ? 2 : 4;
    const maxByDim = Math.min(FX_MAX_DIM / Math.max(1, needW), FX_MAX_DIM / Math.max(1, needH));
    const maxByPixels = Math.sqrt(FX_MAX_PIXELS / Math.max(1, needW * needH));
    const cap = Math.min(maxByDim, maxByPixels);
    if (scale > cap) scale = cap;
    return Math.max(1 / Math.max(needW, needH, 1), scale);
  }

  private buildLayerFxCacheKey(
    layer: StageLayer,
    elapsed: SymbolPlayback | number,
    passes: readonly FxPassInput[],
    stageW: number,
    stageH: number,
    rx: number,
    ry: number,
    pw: number,
    ph: number,
    scale: number,
    time: number,
    frame: number,
  ): string {
    let usesTime = false;
    let usesFrame = false;
    let passKey = "";
    for (const pass of passes) {
      const deps = shaderTimeDependencies(pass.code);
      if (deps.usesTime) usesTime = true;
      if (deps.usesFrame) usesFrame = true;
      passKey += `#${pass.code.length}:${pass.code}`;
      const keys = Object.keys(pass.params).sort();
      for (const k of keys) {
        const v = pass.params[k];
        passKey += `,${k}=${Array.isArray(v) ? v.join("/") : String(v)}`;
      }
    }

    let contentKey = "";
    if (layer.imageAsset) {
      const img = this.imageResolver(layer.imageAsset);
      contentKey = `img:${layer.imageAsset}:${img?.naturalWidth ?? 0}x${img?.naturalHeight ?? 0}`;
    } else {
      let hasInstances = false;
      for (const cell of layer.cells) {
        contentKey += `c:${cell.art.digest()}`;
        for (const inst of cell.instances) {
          hasInstances = true;
          contentKey += `/${inst.symbol}:${inst.mode}:${inst.firstFrame}:${inst.matrix.join(",")}`;
        }
        contentKey += ";";
      }
      for (const p of this.shownSelection()) {
        if (p.layerId !== layer.id) continue;
        contentKey += `|s:${p.base.digest()}:${p.xf.join(",")}`;
        for (const inst of p.instances) {
          hasInstances = true;
          contentKey += `/${inst.symbol}:${inst.mode}:${inst.firstFrame}:${inst.matrix.join(",")}`;
        }
      }
      if (hasInstances) contentKey += `@e${playbackStamp(elapsed)}@se${this.symbolEpoch}`;
    }

    const emfKey = this.isEmfLayer(layer.id) ? `emf:${this.emfPlayheadFrame ?? "n"}` : "";
    const timeKey = `${usesTime ? time : ""}|${usesFrame ? frame : ""}`;
    return `${stageW}x${stageH}|${rx},${ry},${pw}x${ph}@${scale}|p${this.palette.getVersion()}|${timeKey}|${emfKey}|${contentKey}|${passKey}`;
  }

  private drawCachedLayerWithFx(
    targetCtx: CanvasRenderingContext2D,
    layer: StageLayer,
    elapsed: SymbolPlayback | number,
    drawInto: (ctx: CanvasRenderingContext2D, layerView: Affine, layerZoom: number) => void,
    view: Affine,
    zoom: number,
    time: number,
    frame: number,
  ): void {
    const passes = this.resolveEnabledPasses(layer.fx);
    if (passes.length === 0) {
      this.dropLayerFxCache(layer);
      drawInto(targetCtx, view, zoom);
      return;
    }

    if (passes.some((p) => shaderUsesBackdrop(p.code))) {
      this.dropLayerFxCache(layer);
      this.drawUncachedWithFx(
        targetCtx,
        (c) => drawInto(c, view, zoom),
        view,
        layer.fx,
        time,
        frame,
        targetCtx.canvas,
      );
      return;
    }

    const stage = stageStore.get();
    const rawBounds = this.getFxLayerBounds(layer, elapsed, stage.width, stage.height);
    const pad = computeFxWorldPadding(layer.fx, stage.width, stage.height);

    // Empty layer with built-in FX produces only transparent pixels.
    if (!rawBounds && !pad.hasCustom) return;

    const minMargin = 4;
    let rect: Bounds | null = rawBounds
      ? {
          x: rawBounds.x - Math.max(minMargin, pad.left),
          y: rawBounds.y - Math.max(minMargin, pad.top),
          width: rawBounds.width + Math.max(minMargin, pad.left) + Math.max(minMargin, pad.right),
          height: rawBounds.height + Math.max(minMargin, pad.top) + Math.max(minMargin, pad.bottom),
        }
      : null;

    if (pad.hasCustom) {
      rect = boundsUnion(rect, { x: 0, y: 0, width: stage.width, height: stage.height });
    }
    if (!rect) return;

    const rx = Math.floor(rect.x);
    const ry = Math.floor(rect.y);
    const needW = Math.max(1, Math.ceil(rect.x + rect.width) - rx);
    const needH = Math.max(1, Math.ceil(rect.y + rect.height) - ry);

    const scale = this.fxLodScale(zoom, needW, needH);
    const pw = Math.min(
      FX_MAX_DIM,
      Math.max(FX_SIZE_QUANTUM, Math.ceil((needW * scale) / FX_SIZE_QUANTUM) * FX_SIZE_QUANTUM),
    );
    const ph = Math.min(
      FX_MAX_DIM,
      Math.max(FX_SIZE_QUANTUM, Math.ceil((needH * scale) / FX_SIZE_QUANTUM) * FX_SIZE_QUANTUM),
    );
    const worldW = pw / scale;
    const worldH = ph / scale;

    const key = this.buildLayerFxCacheKey(
      layer,
      elapsed,
      passes,
      stage.width,
      stage.height,
      rx,
      ry,
      pw,
      ph,
      scale,
      time,
      frame,
    );

    let cache = layer.fxCache;
    if (!cache || cache.key !== key) {
      const borrowed = this.borrowFxScratch(pw, ph);
      if (!borrowed) {
        drawInto(targetCtx, view, zoom);
        return;
      }
      try {
      const localView: Affine = [scale, 0, 0, scale, -rx * scale, -ry * scale];
      drawInto(borrowed.ctx, localView, scale);
      borrowed.ctx.setTransform(1, 0, 0, 1, 0, 0);

      const processed = this.fxProcessor.apply(borrowed.canvas, passes, {
        time,
        frame,
        view: localView,
        stageWidth: stage.width,
        stageHeight: stage.height,
      });
      const src = processed ?? borrowed.canvas;

      if (!cache) {
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          targetCtx.setTransform(view[0], view[1], view[2], view[3], view[4], view[5]);
          targetCtx.drawImage(src, 0, 0, pw, ph, rx, ry, worldW, worldH);
          return;
        }
        cache = { key: "", canvas, ctx, rx, ry, worldW, worldH, pw, ph };
        layer.fxCache = cache;
      }

      if (
        cache.canvas.width < pw ||
        cache.canvas.height < ph ||
        cache.canvas.width > pw * 2 ||
        cache.canvas.height > ph * 2
      ) {
        cache.canvas.width = pw;
        cache.canvas.height = ph;
      }
      cache.ctx.setTransform(1, 0, 0, 1, 0, 0);
      cache.ctx.clearRect(0, 0, pw, ph);
      cache.ctx.drawImage(src, 0, 0, pw, ph, 0, 0, pw, ph);
      cache.key = key;
      cache.rx = rx;
      cache.ry = ry;
      cache.worldW = worldW;
      cache.worldH = worldH;
      cache.pw = pw;
      cache.ph = ph;
      } finally {
        this.releaseFxScratch();
      }
    }

    targetCtx.setTransform(view[0], view[1], view[2], view[3], view[4], view[5]);
    targetCtx.drawImage(cache.canvas, 0, 0, cache.pw, cache.ph, cache.rx, cache.ry, cache.worldW, cache.worldH);
  }

  private drawUncachedWithFx(
    targetCtx: CanvasRenderingContext2D,
    drawInto: (ctx: CanvasRenderingContext2D) => void,
    view: Affine,
    fx: readonly LayerFxEntry[],
    time: number,
    frame: number,
    backdrop: HTMLCanvasElement | null = null,
  ): void {
    const passes = this.resolveEnabledPasses(fx);
    if (passes.length === 0) {
      drawInto(targetCtx);
      return;
    }
    const w = targetCtx.canvas.width;
    const h = targetCtx.canvas.height;
    const borrowed = this.borrowFxScratch(w, h);
    if (!borrowed) {
      drawInto(targetCtx);
      return;
    }
    try {
      drawInto(borrowed.ctx);
      borrowed.ctx.setTransform(1, 0, 0, 1, 0, 0);
      const stage = stageStore.get();
      const processed = this.fxProcessor.apply(borrowed.canvas, passes, {
        time,
        frame,
        view,
        stageWidth: stage.width,
        stageHeight: stage.height,
        backdrop: backdrop ?? targetCtx.canvas,
      });
      targetCtx.setTransform(1, 0, 0, 1, 0, 0);
      targetCtx.drawImage(processed ?? borrowed.canvas, 0, 0, w, h, 0, 0, w, h);
    } finally {
      this.releaseFxScratch();
    }
  }

  /** Draw a content string with an optional per-layer FX chain (offscreen export). */
  drawContentWithFx(
    ctx: CanvasRenderingContext2D,
    json: string,
    view: Affine,
    elapsed: SymbolPlayback | number,
    fx: readonly LayerFxEntry[],
    time: number,
    frame: number,
  ): void {
    this.drawUncachedWithFx(
      ctx,
      (target) => this.drawContent(target, json, view, elapsed, 0, 1),
      view,
      fx,
      time,
      frame,
    );
  }

  /** Draw selectable layers (bottom → top) for raster fill analysis. */
  drawFillScope(ctx: CanvasRenderingContext2D, view: Affine, scope: SelectLayerScope): void {
    this.drawFillScopeInternal(ctx, view, scope, null);
  }

  /**
   * Draw selectable layers isolated to a single frame for per-cell EMF raster
   * fill: each layer renders only its cell covering `atFrame` (or its normal cell).
   */
  drawCellFillScope(
    ctx: CanvasRenderingContext2D,
    view: Affine,
    scope: SelectLayerScope,
    atFrame: number | null,
  ): void {
    this.drawFillScopeInternal(ctx, view, scope, atFrame);
  }

  private drawFillScopeInternal(
    ctx: CanvasRenderingContext2D,
    view: Affine,
    scope: SelectLayerScope,
    atFrame: number | null,
  ): void {
    const layers = this.selectableLayersTopFirst(scope, this.selectableFilter).reverse();
    const zoom = Math.hypot(view[0], view[1]) || 1;
    const cellForFrame = (layer: StageLayer): Cell[] => {
      if (atFrame == null) return layer.cells;
      if (layer.cells.length === 1 && layer.cells[0]!.frame == null) return layer.cells;
      let best: Cell | null = null;
      for (const c of layer.cells) {
        if (c.frame != null && c.frame <= atFrame && (!best || (best.frame ?? -1) < c.frame)) {
          best = c;
        }
      }
      return best ? [best] : [];
    };
    const paintLayers = (layerView: Affine) => {
      for (const layer of layers) {
        ctx.setTransform(layerView[0], layerView[1], layerView[2], layerView[3], layerView[4], layerView[5]);
        for (const cell of cellForFrame(layer)) {
          this.drawArt(ctx, cell.art, zoom, 1);
          for (const inst of cell.instances) {
            this.drawInstance(ctx, inst, layerView, this.getLayerPlayback(layer.id), 0, 1);
          }
          ctx.setTransform(layerView[0], layerView[1], layerView[2], layerView[3], layerView[4], layerView[5]);
        }
      }
    };
    const tile = this.tileRect;
    if (!tile) {
      paintLayers(view);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      return;
    }
    const world = this.worldBoundsForView(view, ctx.canvas.width, ctx.canvas.height);
    const range = visibleTileRange(world, tile);
    for (let ky = range.minKy; ky <= range.maxKy; ky++) {
      for (let kx = range.minKx; kx <= range.maxKx; kx++) {
        const shifted = mulAffine(view, translation(kx * tile.width, ky * tile.height));
        ctx.save();
        ctx.setTransform(shifted[0], shifted[1], shifted[2], shifted[3], shifted[4], shifted[5]);
        ctx.beginPath();
        ctx.rect(tile.x, tile.y, tile.width, tile.height);
        ctx.clip();
        paintLayers(shifted);
        ctx.restore();
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  private drawArt(ctx: CanvasRenderingContext2D, art: VectorLayer, _zoom: number, alpha: number, tint: string | null = null): void {
    if (art.isEmpty()) return;
    const bounds = art.bounds();
    if (!bounds) return;
    const t = ctx.getTransform();
    const m: Affine = [t.a, t.b, t.c, t.d, t.e, t.f];
    const dev = transformBounds(bounds, m);
    if (!dev) return;
    const pad = 2;
    const x0 = Math.max(0, Math.floor(dev.x) - pad);
    const y0 = Math.max(0, Math.floor(dev.y) - pad);
    const x1 = Math.min(ctx.canvas.width, Math.ceil(dev.x + dev.width) + pad);
    const y1 = Math.min(ctx.canvas.height, Math.ceil(dev.y + dev.height) + pad);
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) return;
    const devScale = Math.max(Math.hypot(m[0], m[1]), Math.hypot(m[2], m[3]), 0.0625);
    const lod = Math.pow(2, Math.floor(Math.log2(devScale)));
    const tolPx = 0.25 / lod;
    const resolved = this.glVector.render(art, this.palette, m, x0, y0, w, h, tolPx, tint);
    if (!resolved) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = alpha;
    ctx.drawImage(resolved, 0, 0, w, h, x0, y0, w, h);
    ctx.restore();
  }

  private symbolScratch: HTMLCanvasElement[] = [];
  private symbolScratchDepth = 0;

  /** Reused offscreen canvas so a symbol fades as one group. */
  private borrowSymbolScratch(): HTMLCanvasElement | null {
    if (typeof document === "undefined") return null;
    let scratch = this.symbolScratch[this.symbolScratchDepth];
    if (!scratch) {
      scratch = document.createElement("canvas");
      this.symbolScratch[this.symbolScratchDepth] = scratch;
    }
    const ctx = scratch.getContext("2d");
    if (!ctx) return null;
    this.symbolScratchDepth++;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (scratch.width !== w || scratch.height !== h) {
      scratch.width = w;
      scratch.height = h;
    } else {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, w, h);
    }
    return scratch;
  }

  private drawInstance(
    ctx: CanvasRenderingContext2D,
    inst: PlacedInstance,
    parent: Affine,
    elapsed: SymbolPlayback | number,
    depth: number,
    alpha: number,
    tint: string | null = null,
  ): void {
    if (depth >= MAX_SYMBOL_DEPTH) return;
    const opacity = inst.opacity ?? 1;
    if (opacity <= 0) return;
    if (opacity < 1 && !tint) {
      const scratch = this.borrowSymbolScratch();
      const sctx = scratch?.getContext("2d");
      if (scratch && sctx) {
        try {
          const flat: PlacedInstance = { ...inst };
          delete flat.opacity;
          this.drawInstance(sctx, flat, parent, elapsed, depth, 1, null);
          const prev = ctx.globalAlpha;
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.globalAlpha = alpha * opacity;
          ctx.drawImage(scratch, 0, 0);
          ctx.globalAlpha = prev;
        } finally {
          this.symbolScratchDepth = Math.max(0, this.symbolScratchDepth - 1);
        }
        return;
      }
    }
    const symbol = this.resolver.getSymbol(inst.symbol);
    if (!symbol) return;
    const frame = childFrameFor(inst, elapsed, symbol);
    const m = mulAffine(parent, inst.matrix);
    const fade = tint ? alpha : alpha * opacity;
    for (const l of resolveSymbolFrame(symbol, frame, this.resolver, false)) {
      this.drawResolvedSymbolLayer(ctx, l, m, depth, fade, tint);
    }
  }

  private drawResolvedSymbolLayer(
    ctx: CanvasRenderingContext2D,
    l: ResolvedSymbolLayer,
    m: Affine,
    depth: number,
    alpha: number,
    tint: string | null,
  ): void {
    const passes = !tint && l.fx ? this.resolveEnabledPasses(l.fx) : [];
    if (passes.length === 0) {
      if (l.instance) this.drawInstance(ctx, l.instance, m, l.playback, depth + 1, alpha, tint);
      else this.drawContent(ctx, l.json, m, l.playback, depth + 1, alpha, tint);
      return;
    }
    this.drawSymbolLayerWithFx(ctx, l, m, depth, alpha, passes);
  }

  private resolvedLayerBounds(l: ResolvedSymbolLayer, depth: number): Bounds | null {
    if (l.instance) return this.instanceBounds(l.instance, depth, l.playback);
    const { layer, content } = contentCache.get(l.json);
    let acc: Bounds | null = layer?.bounds() ?? null;
    for (const inst of content.instances) {
      acc = boundsUnion(acc, this.instanceBounds(inst, depth, l.playback));
    }
    return acc;
  }

  private symbolFxKey(
    l: ResolvedSymbolLayer,
    passes: readonly FxPassInput[],
    rx: number,
    ry: number,
    pw: number,
    ph: number,
    scale: number,
  ): string {
    let usesTime = false;
    let usesFrame = false;
    let passKey = "";
    for (const pass of passes) {
      const deps = shaderTimeDependencies(pass.code);
      if (deps.usesTime) usesTime = true;
      if (deps.usesFrame) usesFrame = true;
      passKey += `#${pass.code.length}:${pass.code}`;
      for (const k of Object.keys(pass.params).sort()) {
        const v = pass.params[k];
        passKey += `,${k}=${Array.isArray(v) ? v.join("/") : String(v)}`;
      }
    }
    const inst = l.instance;
    const instKey = inst
      ? `${inst.symbol}:${inst.mode}:${inst.firstFrame}:${inst.opacity ?? 1}:${inst.matrix.join(",")}`
      : "";
    const nested = !!inst || l.json.includes('"symbol":');
    const anim = nested ? `@${this.symbolEpoch}:${playbackStamp(l.playback)}` : "";
    const timeKey = `${usesTime ? this.timelineTime : ""}|${usesFrame ? this.timelineFrame : ""}`;
    return `${l.contentId}|${instKey}${anim}|${rx},${ry},${pw}x${ph}@${scale}|p${this.palette.getVersion()}|${timeKey}|${passKey}`;
  }

  /** Rasterize one symbol layer in local space, run its FX, and blit through `m`. */
  private drawSymbolLayerWithFx(
    ctx: CanvasRenderingContext2D,
    l: ResolvedSymbolLayer,
    m: Affine,
    depth: number,
    alpha: number,
    passes: readonly FxPassInput[],
  ): void {
    if (passes.some((p) => shaderUsesBackdrop(p.code))) {
      const prev = ctx.globalAlpha;
      ctx.globalAlpha = alpha;
      this.drawUncachedWithFx(
        ctx,
        (target) => {
          if (l.instance) this.drawInstance(target, l.instance, m, l.playback, depth + 1, 1, null);
          else this.drawContent(target, l.json, m, l.playback, depth + 1, 1, null);
        },
        m,
        l.fx ?? [],
        this.timelineTime,
        this.timelineFrame,
        ctx.canvas,
      );
      ctx.globalAlpha = prev;
      return;
    }
    const stage = stageStore.get();
    const rawBounds = this.resolvedLayerBounds(l, depth + 1);
    const pad = computeFxWorldPadding(l.fx ?? [], stage.width, stage.height);
    if (!rawBounds && !pad.hasCustom) return;

    const minMargin = 4;
    let rect: Bounds | null = rawBounds
      ? {
          x: rawBounds.x - Math.max(minMargin, pad.left),
          y: rawBounds.y - Math.max(minMargin, pad.top),
          width: rawBounds.width + Math.max(minMargin, pad.left) + Math.max(minMargin, pad.right),
          height: rawBounds.height + Math.max(minMargin, pad.top) + Math.max(minMargin, pad.bottom),
        }
      : null;
    if (pad.hasCustom) {
      rect = boundsUnion(rect, { x: 0, y: 0, width: stage.width, height: stage.height });
    }
    if (!rect) return;

    const rx = Math.floor(rect.x);
    const ry = Math.floor(rect.y);
    const needW = Math.max(1, Math.ceil(rect.x + rect.width) - rx);
    const needH = Math.max(1, Math.ceil(rect.y + rect.height) - ry);
    const zoom = Math.hypot(m[0], m[1]) || 1;
    const scale = this.fxLodScale(zoom, needW, needH);
    const pw = Math.min(
      FX_MAX_DIM,
      Math.max(FX_SIZE_QUANTUM, Math.ceil((needW * scale) / FX_SIZE_QUANTUM) * FX_SIZE_QUANTUM),
    );
    const ph = Math.min(
      FX_MAX_DIM,
      Math.max(FX_SIZE_QUANTUM, Math.ceil((needH * scale) / FX_SIZE_QUANTUM) * FX_SIZE_QUANTUM),
    );
    const worldW = pw / scale;
    const worldH = ph / scale;
    const key = this.symbolFxKey(l, passes, rx, ry, pw, ph, scale);

    let stamp = this.symbolFxCache.get(key);
    if (stamp) {
      this.symbolFxCache.delete(key);
      this.symbolFxCache.set(key, stamp);
    } else {
      const borrowed = this.borrowFxScratch(pw, ph);
      if (!borrowed) {
        if (l.instance) this.drawInstance(ctx, l.instance, m, l.playback, depth + 1, alpha, null);
        else this.drawContent(ctx, l.json, m, l.playback, depth + 1, alpha, null);
        return;
      }
      try {
        const localView: Affine = [scale, 0, 0, scale, -rx * scale, -ry * scale];
        if (l.instance) {
          this.drawInstance(borrowed.ctx, l.instance, localView, l.playback, depth + 1, 1, null);
        } else {
          this.drawContent(borrowed.ctx, l.json, localView, l.playback, depth + 1, 1, null);
        }
        borrowed.ctx.setTransform(1, 0, 0, 1, 0, 0);
        const processed = this.fxProcessor.apply(borrowed.canvas, passes, {
          time: this.timelineTime,
          frame: this.timelineFrame,
          view: localView,
          stageWidth: stage.width,
          stageHeight: stage.height,
        });
        const src = processed ?? borrowed.canvas;
        const canvas = document.createElement("canvas");
        const sctx = canvas.getContext("2d");
        if (!sctx) {
          const prev = ctx.globalAlpha;
          ctx.globalAlpha = alpha;
          ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
          ctx.drawImage(src, 0, 0, pw, ph, rx, ry, worldW, worldH);
          ctx.globalAlpha = prev;
          return;
        }
        canvas.width = pw;
        canvas.height = ph;
        sctx.drawImage(src, 0, 0, pw, ph, 0, 0, pw, ph);
        if (this.symbolFxCache.size >= 16) {
          const oldest = this.symbolFxCache.keys().next().value;
          if (oldest !== undefined) {
            const evicted = this.symbolFxCache.get(oldest);
            if (evicted) {
              evicted.canvas.width = 0;
              evicted.canvas.height = 0;
            }
            this.symbolFxCache.delete(oldest);
          }
        }
        stamp = { canvas, ctx: sctx, rx, ry, worldW, worldH, pw, ph };
        this.symbolFxCache.set(key, stamp);
      } finally {
        this.releaseFxScratch();
      }
    }
    if (!stamp) return;
    const prev = ctx.globalAlpha;
    ctx.globalAlpha = alpha;
    ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
    ctx.drawImage(stamp.canvas, 0, 0, stamp.pw, stamp.ph, stamp.rx, stamp.ry, stamp.worldW, stamp.worldH);
    ctx.globalAlpha = prev;
  }

  /** Draw a content string under a world→device matrix. */
  drawContent(
    ctx: CanvasRenderingContext2D,
    json: string,
    m: Affine,
    elapsed: SymbolPlayback | number,
    depth: number,
    alpha: number,
    tint: string | null = null,
  ): void {
    const { layer, content } = contentCache.get(json);
    ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
    const zoom = Math.hypot(m[0], m[1]) || 1;
    if (layer) this.drawArt(ctx, layer, zoom, alpha, tint);
    for (const inst of content.instances) this.drawInstance(ctx, inst, m, elapsed, depth, alpha, tint);
  }

  private drawGhosts(ctx: CanvasRenderingContext2D, view: Affine, zoom: number): void {
    for (const g of this.ghosts) {
      for (const json of g.jsons) {
        if (this.ghostOutline) this.strokeContent(ctx, json, view, g.color, g.opacity, this.ghostOutlineWidth / zoom, 0);
        else this.drawContent(ctx, json, view, 0, 0, g.opacity, g.color);
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  private strokeContent(ctx: CanvasRenderingContext2D, json: string, m: Affine, color: string, alpha: number, width: number, depth: number): void {
    if (depth >= MAX_SYMBOL_DEPTH) return;
    const { layer, content } = contentCache.get(json);
    ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
    const prev = ctx.globalAlpha;
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.lineJoin = "round";
    if (layer) for (const f of layer.faces()) ctx.stroke(f.path);
    ctx.globalAlpha = prev;
    for (const inst of content.instances) {
      const symbol = this.resolver.getSymbol(inst.symbol);
      if (!symbol) continue;
      const frame = childFrameFor(inst, 0, symbol);
      const mm = mulAffine(m, inst.matrix);
      for (const l of resolveSymbolFrame(symbol, frame, this.resolver)) {
        this.strokeContent(ctx, l.json, mm, color, alpha, width, depth + 1);
      }
    }
  }

  private drawImage(ctx: CanvasRenderingContext2D, view: Affine, assetId: string): void {
    const img = this.imageResolver(assetId);
    if (!img || !img.naturalWidth) return;
    const { width, height } = stageStore.get();
    const scale = Math.min(width / img.naturalWidth, height / img.naturalHeight);
    const w = img.naturalWidth * scale;
    const h = img.naturalHeight * scale;
    ctx.setTransform(view[0], view[1], view[2], view[3], view[4], view[5]);
    ctx.drawImage(img, (width - w) / 2, (height - h) / 2, w, h);
  }

  // ------------------------------------------------------------
  // Chrome
  // ------------------------------------------------------------

  /** Dashed outline of the floating selection on the chrome canvas (screen space). */
  strokeSelectionOutline(
    ctx: CanvasRenderingContext2D,
    accent: string | null = null,
    tileOffset: Px = { x: 0, y: 0 },
  ): void {
    this.strokePartsOutline(ctx, this.shownSelection(), accent, tileOffset);
  }

  /** Dashed outline for arbitrary floating parts (world art + instances under `xf`). */
  strokePartsOutline(
    ctx: CanvasRenderingContext2D,
    parts: ReadonlyArray<Pick<SelectionPart, "base" | "instances" | "xf">>,
    accent: string | null = null,
    tileOffset: Px = { x: 0, y: 0 },
  ): void {
    const cam = mulAffine(this.cameraMatrix(), translation(tileOffset.x, tileOffset.y));
    const passes = accent
      ? [
          { style: accent, width: 10, alpha: 0.22, dash: [] as number[] },
          { style: accent, width: 5, alpha: 0.35, dash: [] as number[] },
          { style: "#ffffff", width: 3, alpha: 1, dash: [3, 2] },
          { style: accent, width: 1.5, alpha: 1, dash: [3, 2] },
        ]
      : [
          { style: "rgba(0, 0, 0, 0.45)", width: 5, alpha: 1, dash: [6, 5] },
          { style: "#ffffff", width: 3.5, alpha: 1, dash: [6, 5] },
          { style: "#000000", width: 1.5, alpha: 1, dash: [6, 5] },
        ];
    // View-space paths, once per part. Dash length is in the stroke's user
    // space, which on the chrome canvas is CSS pixels (DPR is already set).
    const outlines = parts.map((p) =>
      p.base.isEmpty() ? null : viewOutlinePath(p.base, mulAffine(cam, p.xf)),
    );
    ctx.save();
    ctx.lineJoin = "round";
    for (const pass of passes) {
      ctx.setLineDash(pass.dash);
      ctx.strokeStyle = pass.style;
      ctx.lineWidth = pass.width;
      ctx.globalAlpha = pass.alpha;
      for (let i = 0; i < parts.length; i++) {
        const path = outlines[i];
        if (path) ctx.stroke(path);
        const p = parts[i]!;
        for (const inst of p.instances) {
          const b = this.instanceBounds({ ...inst, matrix: mulAffine(p.xf, inst.matrix) }, 0);
          if (!b) continue;
          const sb = transformBounds(b, cam)!;
          ctx.strokeRect(sb.x, sb.y, sb.width, sb.height);
        }
      }
    }
    ctx.restore();
  }

  /** World bounds of arbitrary parts (same rule as `selectionBounds`). */
  partsBounds(parts: ReadonlyArray<Pick<SelectionPart, "base" | "instances" | "xf">>): Bounds | null {
    let acc: Bounds | null = null;
    for (const p of parts) acc = boundsUnion(acc, this.partBounds(p));
    return acc;
  }

  /** Outline + transform handles. Returns handle positions (screen px). */
  drawSelection(
    ctx: CanvasRenderingContext2D,
    rotating?: { cursor: Px; pivot: Px } | null,
    tileOffset: Px = { x: 0, y: 0 },
  ): SelectionHandle[] {
    if (this.shownSelection().length === 0) return [];
    this.strokeSelectionOutline(ctx, null, tileOffset);
    const sb = this.selectionScreenBounds(tileOffset);
    if (!sb) return [];
    const single = this.singleSelectedInstance();
    let pivotScreen: Px | null = null;
    if (single) {
      const w = applyAffine(mulAffine(single.part.xf, single.instance.matrix), single.instance.pivot);
      pivotScreen = this.worldToScreen(w.x + tileOffset.x, w.y + tileOffset.y);
    }
    return drawTransformChrome(sb, ctx, rotating, pivotScreen);
  }

  // ------------------------------------------------------------
  // Offscreen helpers
  // ------------------------------------------------------------

  /** Render a content string into an offscreen canvas (thumbnails). */
  renderContentToCanvas(
    jsons: string[],
    bounds: Bounds,
    size: { width: number; height: number },
    background: string | null = null,
  ): HTMLCanvasElement {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(size.width));
    canvas.height = Math.max(1, Math.round(size.height));
    const ctx = canvas.getContext("2d")!;
    if (background) {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    const scale = Math.min(size.width / Math.max(1e-6, bounds.width), size.height / Math.max(1e-6, bounds.height));
    const ox = (size.width - bounds.width * scale) / 2 - bounds.x * scale;
    const oy = (size.height - bounds.height * scale) / 2 - bounds.y * scale;
    const m: Affine = [scale, 0, 0, scale, ox, oy];
    for (const json of jsons) this.drawContent(ctx, json, m, 0, 0, 1);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    return canvas;
  }

  /** Bounds of a list of content strings (world px). */
  contentBounds(jsons: string[]): Bounds | null {
    let acc: Bounds | null = null;
    for (const json of jsons) {
      const { layer, content } = contentCache.get(json);
      if (layer) acc = boundsUnion(acc, layer.bounds());
      for (const inst of content.instances) acc = boundsUnion(acc, this.instanceBounds(inst, 0));
    }
    return acc;
  }

  /** Build a Path2D of a world rect (helper for tools). */
  static rectPath(b: Bounds): Path2D {
    return ringsToPath2D([rectRing(b.x, b.y, b.width, b.height)]);
  }
}
