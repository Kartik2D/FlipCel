/**
 * Direct Select Controller (kernel edition)
 *
 * Edits planar vector maps vertex by vertex. In normal mode it operates on the
 * active layer's single cell; in Edit Multiple Frames (EMF) mode each frame
 * cell keeps its own isolated `CellPickState` so clicking reveals/edits that
 * frame's curves and marqueeing picks/moves/deletes/simplifies/smooths vertices
 * across multiple frames independently without merging geometry across frames.
 *
 *   - Click a vertex → pick it (add-modifier extends). Dragging previews the
 *     move in the chrome layer; on release every picked vertex goes through
 *     each cell's `moveVertices` once, so merge semantics apply only to the
 *     final position.
 *   - Click an edge → drag bends it: on release the edge becomes a quadratic
 *     whose curve passes through the pointer (`curveEdge`).
 *   - Drag a control handle (shown for curves at picked vertices) to place
 *     the control directly. Moving a vertex carries its controls along.
 *   - Marquee (rect / lasso) picks vertices inside (across all editable EMF cells).
 *   - Click a shape to show its vertices; double-click a shape to pick all of
 *     its vertices. Click another shape to switch. Click empty space to hide
 *     them.
 *
 * Vertex / corner operations on the picked set:
 *   - delete     : collapse each picked vertex onto a neighbour (removes it).
 *   - simplify   : refit each picked run with as few cubics as fit within a
 *                  world-pixel tolerance (drops redundant vertices); drag
 *                  further for a looser fit and fewer vertices.
 *   - smooth     : refit each picked run as a Catmull-Rom cubic spline
 *                  (vertices stay, every edge becomes a curve).
 *
 * Identity is positional per `(layerId, cellFrame)`: a picked vertex is its
 * current world position inside its owning cell.
 */
import type { Point, CanvasConfig } from "../../geometry/types";
import type { EditableCell, StageRenderer } from "../../render/stage-renderer";
import type { Camera } from "../../render/camera";
import type { ChromeLayer } from "../../render/chrome-layer";
import { scheduler, Surface } from "../../render/frame-scheduler";
import {
  configStore,
  toolSettingsStore,
  selectionStore,
  EMPTY_SELECTION,
  quickShapeEnabledStore,
  quickShapeCurveStyleStore,
  quickShapeShapesEnabledStore,
  quickShapeHoldMsStore,
  modifiersStore,
  getActiveTileRect,
} from "../../state/index";
import { pixelToViewport } from "../../geometry/coords";
import { LassoQuickShapeSession } from "../../geometry/quick-shape";
import { MarqueeTracker } from "../marquee";
import {
  isAddToSelectionModifierHeld,
  isConstrainMoveModifierHeld,
  isConstrainScaleModifierHeld,
} from "../../input/shortcuts";
import { constrainAxisScreenDelta } from "../transform-gizmo";
import {
  snapLockFromConstrain,
  snapWorldTranslation,
  setSnapGuides,
  type SnapGuide,
} from "../snap";
import { pointInPolygon } from "./geometry";
import { rekeyPicks, simplifyChains, smoothChains, vertexKey as key } from "./refit";
import {
  ringsToPath2D,
  type KernelEdge,
  type Px,
  type Region,
  type Ring,
  type Seg,
  type VectorLayer,
} from "../../vector/kernel";
import { tileIndexAt, wrapPointToTile, wrapVectorLayerInPlace } from "../../geometry/tiling";

type PathEditKind = "simplify";

const ANCHOR_HIT_PX = 10;
const EDGE_HIT_PX = 8;
const ANCHOR_SIZE = 8;
const DOUBLE_CLICK_MS = 400;
const DOUBLE_CLICK_PX = 8;
/**
 * Kernel positions sit on a 0.05px twip grid, but `vertices()`/`edges()`
 * come back as f32 while `nearestVertex()` is f64, so the same vertex can
 * differ by ~1e-5. Compare well above that and well below half a twip.
 */
const EPS = 1e-3;

/** Simplify fits to within this many world pixels (1.5px = 30 twips). */
const SIMPLIFY_TOL_PX = 1.5;
const SIMPLIFY_TOL_MIN = 0.25;
const SIMPLIFY_TOL_MAX = 25;
/** Smooth handle length as a fraction of the edge chord. */
const SMOOTH_DEFAULT = 1 / 3;

const same = (a: Px, b: Px): boolean => Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS;
const sameEdgeEnds = (e: KernelEdge, f: KernelEdge): boolean =>
  (same(e.a, f.a) && same(e.b, f.b)) || (same(e.a, f.b) && same(e.b, f.a));

function cellKey(layerId: string, cellFrame: number | null): string {
  return `${layerId}:${cellFrame ?? ""}`;
}

interface CellPickState {
  layerId: string;
  cellFrame: number | null;
  /** Picked vertices, keyed by position. */
  picked: Map<string, Px>;
  /** Vertices of the shapes whose anchors are shown. */
  shown: Set<string>;
}

interface EdgeDrag {
  state: CellPickState;
  edge: KernelEdge;
  /** Pending control point; applied on release. */
  ctrl: Px | null;
  /** True when the control handle itself is being dragged (pointer = control). */
  handle: boolean;
}

/** Edge/vertex readback of one kernel state (see `geometry()`). */
interface LayerGeometry {
  art: VectorLayer;
  digest: bigint;
  edges: KernelEdge[];
  vertices: Px[];
  /** `vertexKey` of each vertex, parallel to `vertices`. */
  keys: string[];
  /** Filled faces of this map. */
  regions: Region[];
  /** Lazily cached flattened ring points per region (parallel to `regions`). */
  regionPoints: Px[][] | null;
  /** Lazily cached vertex keys per region (parallel to `regions`). */
  regionKeys: string[][] | null;
}

interface VertexDragEntry {
  state: CellPickState;
  starts: Px[];
}

/** A vertex drag in flight across one or more cells: kernels are untouched until release. */
interface VertexDrag {
  entries: VertexDragEntry[];
  /** Flattened starts across all entries for snapping. */
  allStarts: Px[];
  /** Current (snapped) world offset. */
  offset: Px;
}

export class DirectSelectController {
  private readonly dragMoveThresholdSq = 5 * 5;
  private dragPointerOrigin: Point | null = null;
  private dragPastThreshold = false;

  private config: CanvasConfig;
  private renderer: StageRenderer;
  private camera: Camera;
  private chromeLayer: ChromeLayer;
  private chromeCtx: CanvasRenderingContext2D;
  private onSnapshot?: () => void;
  private onLiveEditStart?: () => void;
  private onActivateLayer?: (layerId: string) => void;

  private selectionShape: "rect" | "lasso" = "rect";
  private lassoQuickShape = new LassoQuickShapeSession();
  private marquee = new MarqueeTracker();

  /** Per-cell picked & shown anchor state, keyed by `cellKey(layerId, cellFrame)`. */
  private cells = new Map<string, CellPickState>();
  private shownVersion = 0;
  /** Repeat tile the vertex chrome is drawn on. */
  private tileOffset: Px = { x: 0, y: 0 };

  private isDragging = false;
  private dragStartWorld: Point | null = null;
  private didMove = false;
  private snapGuides: SnapGuide[] = [];
  private edgeDrag: EdgeDrag | null = null;
  private vertexDrag: VertexDrag | null = null;
  private lastSelectionViewport: Point | null = null;
  /** Previous edge click, for double-click-to-add-vertex. */
  private lastEdgeClick: {
    at: Point;
    timeMs: number;
    edge: KernelEdge;
    cellKey: string;
  } | null = null;
  /** Previous shape tap, for double-click-to-select-all-vertices. */
  private lastShapeClick: {
    at: Point;
    timeMs: number;
    layerId: string;
    cellFrame: number | null;
    digest: bigint;
    region: Region;
    tileOffset: Px;
  } | null = null;
  /** Previous vertex click, for double-click-to-select-all-vertices of its shape. */
  private lastVertexClick: {
    at: Point;
    timeMs: number;
    vertex: Px;
    cellKey: string;
    add: boolean;
  } | null = null;

  private pathEditDragSession: {
    kind: PathEditKind;
    entries: Array<{ state: CellPickState; picks: Px[]; bytes: Uint8Array }>;
  } | null = null;
  private pathEditRafId: number | null = null;
  private pathEditPendingAmount: number | null = null;

  /** Paint caches keyed per kernel VectorLayer. */
  private geoCaches = new WeakMap<VectorLayer, LayerGeometry>();
  private outlineCaches = new WeakMap<VectorLayer, { digest: bigint; key: string; path: Path2D }>();

  constructor(renderer: StageRenderer, camera: Camera, chromeLayer: ChromeLayer) {
    this.renderer = renderer;
    this.camera = camera;
    this.chromeLayer = chromeLayer;
    this.chromeCtx = chromeLayer.getContext();
    this.config = configStore.get();
    configStore.subscribe((config) => {
      this.config = config;
    });
    const applySettings = () => {
      const s = toolSettingsStore.get()["direct-select"] as { shape?: unknown } | undefined;
      this.selectionShape = s?.shape === "lasso" ? "lasso" : "rect";
      this.syncLassoQuickShapePrefs();
    };
    applySettings();
    toolSettingsStore.subscribe(applySettings);
    quickShapeEnabledStore.subscribe(() => this.syncLassoQuickShapePrefs());
    quickShapeCurveStyleStore.subscribe(() => this.syncLassoQuickShapePrefs());
    quickShapeShapesEnabledStore.subscribe(() => this.syncLassoQuickShapePrefs());
    quickShapeHoldMsStore.subscribe(() => this.syncLassoQuickShapePrefs());
  }

  private syncLassoQuickShapePrefs(): void {
    this.lassoQuickShape.setEnabled(quickShapeEnabledStore.get() && this.selectionShape === "lasso");
    this.lassoQuickShape.setCurveStyle(quickShapeCurveStyleStore.get());
    this.lassoQuickShape.setAllowShapes(quickShapeShapesEnabledStore.get());
    this.lassoQuickShape.setHoldMs(quickShapeHoldMsStore.get());
  }

  setSnapshotCallback(callback: () => void): void {
    this.onSnapshot = callback;
  }

  setLiveEditStartCallback(callback: () => void): void {
    this.onLiveEditStart = callback;
  }

  setActivateLayerCallback(callback: (layerId: string) => void): void {
    this.onActivateLayer = callback;
  }

  // ------------------------------------------------------------
  // Cell helpers
  // ------------------------------------------------------------

  private liveEditableCellsTopFirst(): EditableCell[] {
    return this.renderer.isEmfActive()
      ? this.renderer.editableCellsTopFirst("all")
      : this.renderer.editableCellsTopFirst("active");
  }

  private getOrCreateCell(layerId: string, cellFrame: number | null): CellPickState {
    const k = cellKey(layerId, cellFrame);
    let state = this.cells.get(k);
    if (!state) {
      state = { layerId, cellFrame, picked: new Map(), shown: new Set() };
      this.cells.set(k, state);
    }
    return state;
  }

  private artFor(state: CellPickState): VectorLayer | null {
    return this.renderer.cellAt(state.layerId, state.cellFrame)?.art ?? null;
  }

  /** Cell states ordered visually top-first (matching hit/paint order). */
  private orderedActiveStates(): Array<{ state: CellPickState; art: VectorLayer }> {
    const out: Array<{ state: CellPickState; art: VectorLayer }> = [];
    const seen = new Set<string>();
    for (const { layerId, cell } of this.liveEditableCellsTopFirst()) {
      const k = cellKey(layerId, cell.frame);
      const state = this.cells.get(k);
      if (!state || seen.has(k)) continue;
      seen.add(k);
      out.push({ state, art: cell.art });
    }
    return out;
  }

  private clearAllPicked(): void {
    for (const state of this.cells.values()) state.picked.clear();
  }

  private hideAllShapes(): void {
    let any = false;
    for (const state of this.cells.values()) {
      if (state.shown.size > 0) {
        state.shown.clear();
        any = true;
      }
    }
    this.cells.clear();
    if (any) this.shownVersion++;
  }

  private cleanupEmptyCells(): void {
    for (const [k, state] of [...this.cells.entries()]) {
      if (state.picked.size === 0 && state.shown.size === 0) {
        this.cells.delete(k);
      }
    }
  }

  // ------------------------------------------------------------
  // Queries
  // ------------------------------------------------------------

  hasSelection(): boolean {
    return this.getPickedAnchorCount() > 0;
  }

  getPickedAnchorCount(): number {
    let total = 0;
    for (const state of this.cells.values()) total += state.picked.size;
    return total;
  }

  getLastSelectionViewport(): Point | null {
    return this.lastSelectionViewport;
  }

  getSelectionScreenBounds(): { x: number; y: number; width: number; height: number } | null {
    if (this.getPickedAnchorCount() < 2) return null;
    return this.pickedScreenBounds();
  }

  getSinglePickedAnchorViewport(): Point | null {
    if (this.getPickedAnchorCount() !== 1) return null;
    for (const state of this.cells.values()) {
      if (state.picked.size === 1) {
        const p = state.picked.values().next().value as Px;
        return this.project(p);
      }
    }
    return null;
  }

  getSinglePickedAnchorScreenBounds(): { x: number; y: number; width: number; height: number } | null {
    const p = this.getSinglePickedAnchorViewport();
    if (!p) return null;
    return { x: p.x - ANCHOR_SIZE, y: p.y - ANCHOR_SIZE, width: ANCHOR_SIZE * 2, height: ANCHOR_SIZE * 2 };
  }

  private pickedScreenBounds(): { x: number; y: number; width: number; height: number } | null {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const state of this.cells.values()) {
      for (const p of state.picked.values()) {
        const s = this.project(p);
        minX = Math.min(minX, s.x); minY = Math.min(minY, s.y);
        maxX = Math.max(maxX, s.x); maxY = Math.max(maxY, s.y);
      }
    }
    if (!Number.isFinite(minX)) return null;
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }

  // ------------------------------------------------------------
  // Selection lifecycle
  // ------------------------------------------------------------

  clearSelection(): void {
    this.clearAllPicked();
    this.hideAllShapes();
    this.tileOffset = { x: 0, y: 0 };
    this.edgeDrag = null;
    this.vertexDrag = null;
    this.pathEditDragSession = null;
    this.clearClickHistory();
    this.resetGesture();
    selectionStore.set(EMPTY_SELECTION);
    this.drawUI();
  }

  private clearClickHistory(): void {
    this.lastEdgeClick = null;
    this.lastShapeClick = null;
    this.lastVertexClick = null;
  }

  confirmAndClearSelection(): void {
    this.clearSelection();
  }

  private resetGesture(): void {
    this.isDragging = false;
    this.dragStartWorld = null;
    this.dragPointerOrigin = null;
    this.dragPastThreshold = false;
    this.snapGuides = [];
    this.lassoQuickShape.reset();
    this.marquee.reset();
    setSnapGuides([]);
  }

  private publish(): void {
    const layerIds = new Set<string>();
    let n = 0;
    for (const state of this.cells.values()) {
      if (state.picked.size > 0) {
        n += state.picked.size;
        layerIds.add(state.layerId);
      }
    }
    selectionStore.set(
      n > 0
        ? { count: 1, hasShapes: true, instances: [], layerIds: [...layerIds] }
        : EMPTY_SELECTION,
    );
  }

  /** Drop picks that no longer exist in their owning map (after kernel edits). */
  private prunePicks(): void {
    for (const state of this.cells.values()) {
      const art = this.artFor(state);
      if (!art) {
        state.picked.clear();
        state.shown.clear();
        continue;
      }
      const live = new Set(art.vertices().map(key));
      for (const k of [...state.picked.keys()]) if (!live.has(k)) state.picked.delete(k);
    }
    this.cleanupEmptyCells();
  }

  // ------------------------------------------------------------
  // Pointer events
  // ------------------------------------------------------------

  /** Vertex keys belonging to `regions` in `art`. */
  private regionVertexKeys(art: VectorLayer, regions: readonly Region[]): Set<string> {
    const out = new Set<string>();
    const g = this.geometry(art);
    if (g.regions.length > 0) {
      if (!g.regionKeys) {
        const ptsByRegion = this.ensureRegionPoints(g);
        g.regionKeys = ptsByRegion.map((pts) => pts.map(key));
      }
      const indexByRegion = new Map<Region, number>();
      for (let i = 0; i < g.regions.length; i++) indexByRegion.set(g.regions[i]!, i);
      for (const region of regions) {
        const idx = indexByRegion.get(region);
        if (idx !== undefined) {
          for (const k of g.regionKeys[idx]!) out.add(k);
        } else {
          for (const ring of region.rings) for (const p of ringPoints(ring)) out.add(key(p));
        }
      }
    } else {
      for (const region of regions) {
        for (const ring of region.rings) for (const p of ringPoints(ring)) out.add(key(p));
      }
    }
    return out;
  }

  /** Show these faces' vertices in `state`. A plain click replaces shown sets. */
  private showRegions(
    state: CellPickState,
    art: VectorLayer,
    regions: readonly Region[],
    add: boolean,
  ): void {
    if (regions.length === 0) {
      if (!add) this.hideAllShapes();
      return;
    }
    if (!add) {
      for (const other of this.cells.values()) {
        if (other !== state) other.shown.clear();
      }
      state.shown.clear();
    }
    for (const k of this.regionVertexKeys(art, regions)) {
      state.shown.add(k);
    }
    this.shownVersion++;
  }

  /** Show and pick all vertices of `regions` in `state`. */
  private pickRegions(
    state: CellPickState,
    art: VectorLayer,
    regions: readonly Region[],
    add: boolean,
  ): void {
    if (!add) this.clearAllPicked();
    this.showRegions(state, art, regions, add);
    const wanted = this.regionVertexKeys(art, regions);
    const g = this.geometry(art);
    for (let i = 0; i < g.vertices.length; i++) {
      const k = g.keys[i]!;
      if (wanted.has(k)) {
        state.picked.set(k, g.vertices[i]!);
      }
    }
  }

  /** Pick all vertices of the shape(s) owning vertex `v` (on vertex double-click). */
  private pickShapeAtVertex(
    state: CellPickState,
    art: VectorLayer,
    v: Px,
    world: Px,
    add: boolean,
  ): void {
    const g = this.geometry(art);
    const ptsByRegion = this.ensureRegionPoints(g);
    if (!g.regionKeys) {
      g.regionKeys = ptsByRegion.map((pts) => pts.map(key));
    }
    const touchingIndices: number[] = [];
    for (let i = 0; i < g.regions.length; i++) {
      if (ptsByRegion[i]!.some((p) => same(p, v))) touchingIndices.push(i);
    }

    if (touchingIndices.length > 0) {
      const shownIndices = touchingIndices.filter((i) =>
        g.regionKeys![i]!.every((k) => state.shown.has(k)),
      );
      const candidateIndices = shownIndices.length > 0 ? shownIndices : touchingIndices;
      const candidates = candidateIndices.map((i) => g.regions[i]!);
      const under = candidates.length > 1 ? this.regionAt(art, world) : null;
      const target = under && candidates.includes(under) ? [under] : candidates;
      this.pickRegions(state, art, target, add);
      return;
    }

    // Fallback for unfilled wireframe edges with no enclosing face: pick connected component.
    if (!add) this.clearAllPicked();
    const byKey = new Map<string, Px>();
    for (let i = 0; i < g.vertices.length; i++) byKey.set(g.keys[i]!, g.vertices[i]!);
    const adj = new Map<string, string[]>();
    for (const e of g.edges) {
      const ka = key(e.a);
      const kb = key(e.b);
      let la = adj.get(ka);
      if (!la) adj.set(ka, (la = []));
      la.push(kb);
      let lb = adj.get(kb);
      if (!lb) adj.set(kb, (lb = []));
      lb.push(ka);
    }
    const startKey = key(v);
    const queue = [startKey];
    const visited = new Set<string>([startKey]);
    while (queue.length > 0) {
      const cur = queue.pop()!;
      for (const next of adj.get(cur) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    for (const k of visited) {
      const pt = byKey.get(k);
      if (pt) {
        state.shown.add(k);
        state.picked.set(k, pt);
      }
    }
    this.shownVersion++;
  }

  private startVertexDrag(): void {
    const entries: VertexDragEntry[] = [];
    const allStarts: Px[] = [];
    for (const s of this.cells.values()) {
      if (s.picked.size === 0) continue;
      const starts = [...s.picked.values()];
      entries.push({ state: s, starts });
      allStarts.push(...starts);
    }
    this.vertexDrag = {
      entries,
      allStarts,
      offset: { x: 0, y: 0 },
    };
  }

  /** The filled face under `world`, preferring the smallest one. */
  private regionAt(art: VectorLayer, world: Px): Region | null {
    let best: Region | null = null;
    let bestArea = Infinity;
    for (const region of this.geometry(art).regions) {
      if (!faceContains(world, region.rings)) continue;
      const area = Math.abs(ringArea(region.rings[0]));
      if (area < bestArea) {
        best = region;
        bestArea = area;
      }
    }
    return best;
  }

  private ensureRegionPoints(g: LayerGeometry): Px[][] {
    if (!g.regionPoints) {
      g.regionPoints = g.regions.map((r) => r.rings.flatMap(ringPoints));
    }
    return g.regionPoints;
  }

  private regionsTouching(art: VectorLayer, hit: (pts: Px[]) => boolean): Region[] {
    const g = this.geometry(art);
    const ptsByRegion = this.ensureRegionPoints(g);
    const out: Region[] = [];
    for (let i = 0; i < g.regions.length; i++) {
      if (hit(ptsByRegion[i]!)) out.push(g.regions[i]!);
    }
    return out;
  }

  /** World translation of the tile under `world`, or zero when tiling is off. */
  private shiftFor(world: Px): Px {
    const tile = getActiveTileRect();
    if (!tile) return { x: 0, y: 0 };
    const { kx, ky } = tileIndexAt(world, tile);
    return { x: kx * tile.width, y: ky * tile.height };
  }

  private toCanonical(world: Px): { pt: Px; offset: Px } {
    const offset = this.shiftFor(world);
    return { pt: { x: world.x - offset.x, y: world.y - offset.y }, offset };
  }

  private project(p: Px): Px {
    return this.camera.worldToScreen(p.x + this.tileOffset.x, p.y + this.tileOffset.y);
  }

  handleStart(point: Point): void {
    const vp = pixelToViewport(point, this.config);
    const raw = this.camera.screenToWorld(vp.x, vp.y);
    const canon = this.toCanonical(raw);
    const world = canon.pt;
    const prevOffset = this.tileOffset;
    this.tileOffset = canon.offset;
    const add = isAddToSelectionModifierHeld(modifiersStore.get());
    this.lastSelectionViewport = vp;

    const tol = ANCHOR_HIT_PX / this.camera.zoom;
    const activeStates = this.orderedActiveStates();
    const prevShapeClick = this.lastShapeClick;
    this.lastShapeClick = null;

    // 1. Control handles of curved edges touching picked vertices come first.
    let bestHandle: { state: CellPickState; edge: KernelEdge; dist: number } | null = null;
    for (const { state, art } of activeStates) {
      if (state.picked.size === 0) continue;
      for (const e of this.handleEdges(state, art)) {
        const d = Math.hypot(e.ctrl!.x - world.x, e.ctrl!.y - world.y);
        if (d < tol && (!bestHandle || d < bestHandle.dist)) {
          bestHandle = { state, edge: e, dist: d };
        }
      }
    }
    if (bestHandle) {
      this.lastVertexClick = null;
      this.lastEdgeClick = null;
      this.edgeDrag = {
        state: bestHandle.state,
        edge: bestHandle.edge,
        ctrl: bestHandle.edge.ctrl,
        handle: true,
      };
      this.beginDrag(vp, world);
      this.drawUI();
      return;
    }

    // 1b. Second click of a double-click on a shape: pick all of its vertices.
    if (prevShapeClick) {
      const now = performance.now();
      if (
        now - prevShapeClick.timeMs <= DOUBLE_CLICK_MS &&
        Math.hypot(vp.x - prevShapeClick.at.x, vp.y - prevShapeClick.at.y) <= DOUBLE_CLICK_PX
      ) {
        const cell = this.renderer.cellAt(prevShapeClick.layerId, prevShapeClick.cellFrame);
        if (cell && cell.art.digest() === prevShapeClick.digest) {
          this.lastVertexClick = null;
          this.lastEdgeClick = null;
          this.tileOffset = prevShapeClick.tileOffset;
          const state = this.getOrCreateCell(prevShapeClick.layerId, prevShapeClick.cellFrame);
          this.pickRegions(state, cell.art, [prevShapeClick.region], add);
          this.onActivateLayer?.(prevShapeClick.layerId);
          this.beginDrag(vp, {
            x: raw.x - this.tileOffset.x,
            y: raw.y - this.tileOffset.y,
          });
          this.startVertexDrag();
          this.publish();
          this.drawUI();
          return;
        }
      }
    }

    // 2. Shown vertices (top-first across active cells).
    for (const { state, art } of activeStates) {
      if (state.shown.size === 0) continue;
      const v = art.nearestVertex(world, tol);
      if (v && state.shown.has(key(v))) {
        this.lastEdgeClick = null;
        const ck = cellKey(state.layerId, state.cellFrame);
        const now = performance.now();
        const prevVert = this.lastVertexClick;
        const isDoubleVert =
          !!prevVert &&
          prevVert.cellKey === ck &&
          prevVert.add === add &&
          now - prevVert.timeMs <= DOUBLE_CLICK_MS &&
          same(prevVert.vertex, v) &&
          Math.hypot(vp.x - prevVert.at.x, vp.y - prevVert.at.y) <= DOUBLE_CLICK_PX;
        if (isDoubleVert) {
          this.lastVertexClick = null;
          this.pickShapeAtVertex(state, art, v, world, add);
          this.onActivateLayer?.(state.layerId);
          this.beginDrag(vp, world);
          this.startVertexDrag();
          this.publish();
          this.drawUI();
          return;
        }

        const k = key(v);
        if (!state.picked.has(k)) {
          if (!add) this.clearAllPicked();
          state.picked.set(k, v);
        } else if (add) {
          this.lastVertexClick = null;
          state.picked.delete(k);
          this.publish();
          this.drawUI();
          return;
        }
        this.lastVertexClick = { at: vp, timeMs: now, vertex: v, cellKey: ck, add };
        this.beginDrag(vp, world);
        this.startVertexDrag();
        this.publish();
        this.drawUI();
        return;
      }
    }

    // 3. Shown edges (top-first across active cells).
    const edgeTol = EDGE_HIT_PX / this.camera.zoom;
    for (const { state, art } of activeStates) {
      if (state.shown.size === 0) continue;
      const e = art.nearestEdge(world, edgeTol);
      if (e && state.shown.has(key(e.a)) && state.shown.has(key(e.b))) {
        this.lastVertexClick = null;
        const ck = cellKey(state.layerId, state.cellFrame);
        const now = performance.now();
        const last = this.lastEdgeClick;
        const isDouble =
          !!last &&
          last.cellKey === ck &&
          now - last.timeMs <= DOUBLE_CLICK_MS &&
          sameEdgeEnds(last.edge, e) &&
          Math.hypot(vp.x - last.at.x, vp.y - last.at.y) <= DOUBLE_CLICK_PX;
        this.lastEdgeClick = isDouble ? null : { at: vp, timeMs: now, edge: e, cellKey: ck };
        if (isDouble) {
          this.addVertexOnEdge(state, art, e, world);
          return;
        }
        if (!add) this.clearAllPicked();
        this.edgeDrag = { state, edge: e, ctrl: e.ctrl, handle: false };
        this.beginDrag(vp, world);
        this.publish();
        this.drawUI();
        return;
      }
    }

    // Empty space or an unrevealed shape: marquee (a tap resolves in handleEnd).
    this.lastVertexClick = null;
    this.lastEdgeClick = null;
    this.tileOffset = prevOffset;
    this.marquee.start(vp);
    if (this.selectionShape === "lasso") {
      this.syncLassoQuickShapePrefs();
      this.lassoQuickShape.begin(
        vp,
        () => this.marquee.getLassoPoints(),
        (path) => {
          this.marquee.setLassoPoints(path);
          this.drawUI();
        },
      );
    }
    this.drawUI();
  }

  /** Edges whose control handles are visible (curved, touching a picked vertex in `state`). */
  private handleEdges(state: CellPickState, art: VectorLayer): KernelEdge[] {
    return this.geometry(art).edges.filter(
      (e) => e.ctrl && (state.picked.has(key(e.a)) || state.picked.has(key(e.b))),
    );
  }

  /** Split `e` at the point nearest `world`, keeping its shape, and pick the new vertex. */
  private addVertexOnEdge(state: CellPickState, art: VectorLayer, e: KernelEdge, world: Px): void {
    const t = nearestT(e, world);
    if (t <= 0.02 || t >= 0.98) return;
    const lerp = (p: Px, q: Px): Px => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
    let mid: Px;
    let segs: Seg[];
    if (e.ctrl) {
      // de Casteljau: both halves stay on the original curve.
      const c1 = lerp(e.a, e.ctrl);
      const c2 = lerp(e.ctrl, e.b);
      mid = lerp(c1, c2);
      segs = [{ kind: "Q", c: c1, to: mid }, { kind: "Q", c: c2, to: e.b }];
    } else {
      mid = lerp(e.a, e.b);
      segs = [{ kind: "L", to: mid }, { kind: "L", to: e.b }];
    }
    if (!art.replaceChain([e.a, e.b], segs)) return;
    state.shown.add(key(mid));
    this.shownVersion++;
    this.clearAllPicked();
    state.picked = rekeyPicks(art, [mid]);
    this.commitEdit([state.layerId]);
    this.publish();
    this.drawUI();
  }

  private beginDrag(vp: Point, world: Point): void {
    this.isDragging = true;
    this.dragStartWorld = world;
    this.dragPointerOrigin = vp;
    this.dragPastThreshold = false;
    this.didMove = false;
  }

  handleMove(point: Point): void {
    const vp = pixelToViewport(point, this.config);

    if (this.marquee.isTracking()) {
      if (this.selectionShape === "lasso") {
        const mode = this.lassoQuickShape.noteMove(vp);
        if (mode === "adjust") {
          const path = this.lassoQuickShape.getPath();
          if (path) this.marquee.setLassoPoints(path);
          this.drawUI();
          return;
        }
      }
      this.marquee.update(vp, this.selectionShape, isConstrainScaleModifierHeld(modifiersStore.get()));
      this.drawUI();
      return;
    }

    if (!this.isDragging || !this.dragStartWorld || !this.dragPointerOrigin) return;
    if (!this.dragPastThreshold) {
      const dx = vp.x - this.dragPointerOrigin.x;
      const dy = vp.y - this.dragPointerOrigin.y;
      if (dx * dx + dy * dy < this.dragMoveThresholdSq) return;
      this.dragPastThreshold = true;
      this.clearClickHistory();
    }

    const raw = this.camera.screenToWorld(vp.x, vp.y);
    const world = { x: raw.x - this.tileOffset.x, y: raw.y - this.tileOffset.y };

    if (this.edgeDrag) {
      const { a, b } = this.edgeDrag.edge;
      this.edgeDrag.ctrl = this.edgeDrag.handle
        ? world
        : { x: 2 * world.x - (a.x + b.x) / 2, y: 2 * world.y - (a.y + b.y) / 2 };
      this.noteEdit();
      this.drawUI();
      return;
    }

    const drag = this.vertexDrag;
    if (!drag || drag.allStarts.length === 0) return;
    const total = {
      x: vp.x - this.dragPointerOrigin.x,
      y: vp.y - this.dragPointerOrigin.y,
    };
    const constrain = isConstrainMoveModifierHeld(modifiersStore.get());
    const constrained = constrainAxisScreenDelta(total.x, total.y, constrain);
    const desired = this.camera.screenDeltaToWorld(constrained.x, constrained.y);
    const snapped = snapWorldTranslation(
      { xs: [], ys: [], points: drag.allStarts },
      desired,
      this.camera,
      this.renderer,
      snapLockFromConstrain(constrained, constrain),
      drag.allStarts,
      false,
    );
    this.snapGuides = snapped.guides;
    setSnapGuides(this.snapGuides);
    if (snapped.dx !== drag.offset.x || snapped.dy !== drag.offset.y) {
      drag.offset = { x: snapped.dx, y: snapped.dy };
      this.noteEdit();
      this.drawUI();
    }
  }

  /** Commit the in-flight drag to each affected cell's kernel (once, on release). */
  private applyDrag(): string[] {
    const dirtyLayers = new Set<string>();

    if (this.edgeDrag) {
      const { state, edge, ctrl } = this.edgeDrag;
      const art = this.artFor(state);
      if (!art || !ctrl || (edge.ctrl && same(edge.ctrl, ctrl))) return [];
      if (art.curveEdge(edge, ctrl)) {
        dirtyLayers.add(state.layerId);
      }
      return [...dirtyLayers];
    }

    const drag = this.vertexDrag;
    if (!drag || (drag.offset.x === 0 && drag.offset.y === 0)) return [];

    const tile = getActiveTileRect();
    let tileFolded: { kx: number; ky: number } | null = null;

    for (const entry of drag.entries) {
      const { state, starts } = entry;
      const art = this.artFor(state);
      if (!art || starts.length === 0) continue;

      const moves = starts.map((p) => ({
        from: p,
        to: { x: p.x + drag.offset.x, y: p.y + drag.offset.y },
      }));
      if (!art.moveVertices(moves)) continue;

      dirtyLayers.add(state.layerId);
      const previous = new Set(state.shown);
      state.picked = rekeyPicks(art, moves.map((m) => m.to));

      if (tile) {
        const before = [...state.picked.values()];
        wrapVectorLayerInPlace(art, tile);
        const next = new Map<string, Px>();
        for (const p of before) {
          const wrapped = wrapPointToTile(p, tile);
          const hit = art.nearestVertex(wrapped.wrapped, 2);
          if (hit) next.set(key(hit), hit);
        }
        if (!tileFolded && before[0]) {
          const folded = wrapPointToTile(before[0], tile);
          tileFolded = { kx: folded.kx, ky: folded.ky };
        }
        state.picked = next;
      }

      const landed = [...state.picked.values()];
      for (const m of moves) state.shown.delete(key(m.from));
      const live = new Set(art.vertices().map(key));
      for (const k of [...state.shown]) if (!live.has(k)) state.shown.delete(k);
      const regions = this.regionsTouching(
        art,
        (pts) => pts.some((p) => previous.has(key(p)) || landed.some((v) => same(v, p))),
      );
      if (regions.length > 0) {
        this.showRegions(state, art, regions, true);
      } else {
        for (const k of state.picked.keys()) state.shown.add(k);
        this.shownVersion++;
      }
    }

    if (tile && tileFolded) {
      this.tileOffset = {
        x: this.tileOffset.x + tileFolded.kx * tile.width,
        y: this.tileOffset.y + tileFolded.ky * tile.height,
      };
    }

    return [...dirtyLayers];
  }

  handleEnd(): void {
    if (this.marquee.isTracking()) {
      const start = this.marquee.getStartPoint();
      const cur = this.marquee.getCurrentPoint();
      const lasso = this.marquee.getLassoPoints();
      const add = isAddToSelectionModifierHeld(modifiersStore.get());
      const active = this.marquee.hasActiveMarquee(this.selectionShape);
      this.lassoQuickShape.reset();
      this.marquee.reset();
      if (!start || !cur) {
        this.drawUI();
        return;
      }
      if (!add) {
        this.clearAllPicked();
        this.hideAllShapes();
      }
      const editable = this.liveEditableCellsTopFirst();
      if (!active) {
        const raw = this.camera.screenToWorld(cur.x, cur.y);
        const canon = this.toCanonical(raw);
        this.tileOffset = canon.offset;
        let hitShape = false;
        for (const { layerId, cell } of editable) {
          if (cell.art.isEmpty()) continue;
          const region = this.regionAt(cell.art, canon.pt);
          if (region) {
            const state = this.getOrCreateCell(layerId, cell.frame);
            this.showRegions(state, cell.art, [region], add);
            this.onActivateLayer?.(layerId);
            this.lastShapeClick = {
              at: cur,
              timeMs: performance.now(),
              layerId,
              cellFrame: cell.frame,
              digest: cell.art.digest(),
              region,
              tileOffset: canon.offset,
            };
            hitShape = true;
            break;
          }
        }
        if (!hitShape) this.lastShapeClick = null;
      } else {
        this.lastShapeClick = null;
        const toWorld = (p: Point) => this.camera.screenToWorld(p.x, p.y);
        const poly =
          this.selectionShape === "lasso"
            ? lasso.map(toWorld)
            : [
                toWorld(start),
                toWorld({ x: cur.x, y: start.y }),
                toWorld(cur),
                toWorld({ x: start.x, y: cur.y }),
              ];
        if (poly.length >= 3) {
          let sx = 0;
          let sy = 0;
          for (const p of poly) {
            sx += p.x;
            sy += p.y;
          }
          const shift = this.shiftFor({ x: sx / poly.length, y: sy / poly.length });
          this.tileOffset = shift;
          const polyCanon = poly.map((p) => ({ x: p.x - shift.x, y: p.y - shift.y }));

          let topmostHitLayer: string | null = null;
          for (const { layerId, cell } of editable) {
            if (cell.art.isEmpty()) continue;
            const hits: Px[] = [];
            for (const v of cell.art.vertices()) {
              if (pointInPolygon(v, polyCanon)) hits.push(v);
            }
            if (hits.length === 0) continue;
            if (!topmostHitLayer) topmostHitLayer = layerId;
            const state = this.getOrCreateCell(layerId, cell.frame);
            for (const v of hits) state.picked.set(key(v), v);
            const regions: Region[] = [];
            for (const v of hits) {
              regions.push(...this.regionsTouching(cell.art, (pts) => pts.some((q) => same(q, v))));
            }
            this.showRegions(state, cell.art, regions, true);
          }
          if (topmostHitLayer) this.onActivateLayer?.(topmostHitLayer);
        }
      }
      this.cleanupEmptyCells();
      this.publish();
      this.drawUI();
      return;
    }

    if (this.isDragging) {
      if (this.didMove) {
        const dirtyLayers = this.applyDrag();
        if (dirtyLayers.length > 0) {
          this.prunePicks();
          for (const id of dirtyLayers) this.renderer.markLayerDirty(id);
          this.renderer.requestRender();
          this.publish();
          this.onSnapshot?.();
        }
      }
      this.edgeDrag = null;
      this.vertexDrag = null;
      this.resetGesture();
      this.drawUI();
    }
  }

  handleCancel(): void {
    this.edgeDrag = null;
    this.vertexDrag = null;
    this.clearClickHistory();
    this.resetGesture();
    this.drawUI();
  }

  private noteEdit(): void {
    if (!this.didMove) {
      this.didMove = true;
      this.onLiveEditStart?.();
    }
  }

  // ------------------------------------------------------------
  // Vertex operations
  // ------------------------------------------------------------

  /** Delete all picked vertices cleanly per cell in a single undo step. */
  deletePickedVertices(): void {
    const dirtyLayers = new Set<string>();
    for (const state of this.cells.values()) {
      if (state.picked.size === 0) continue;
      const art = this.artFor(state);
      if (!art) {
        state.picked.clear();
        continue;
      }
      const changed = art.deleteVertices([...state.picked.values()]);
      state.picked.clear();
      if (changed) {
        dirtyLayers.add(state.layerId);
        if (art.isEmpty()) {
          state.shown.clear();
          this.shownVersion++;
        } else if (state.shown.size > 0) {
          const live = new Set(art.vertices().map(key));
          let pruned = false;
          for (const k of [...state.shown]) {
            if (!live.has(k)) {
              state.shown.delete(k);
              pruned = true;
            }
          }
          if (pruned) this.shownVersion++;
        }
      }
    }
    this.cleanupEmptyCells();
    if (dirtyLayers.size > 0) this.commitEdit([...dirtyLayers]);
    this.publish();
    this.drawUI();
  }

  /**
   * Replace every picked run with a least-squares cubic fit, dropping
   * redundant vertices. `tol` is the max deviation in world pixels.
   */
  simplifyPickedVertices(tol = SIMPLIFY_TOL_PX): void {
    const dirtyLayers = new Set<string>();
    for (const state of this.cells.values()) {
      if (state.picked.size === 0) continue;
      const art = this.artFor(state);
      if (!art) continue;
      const { changed, picks } = simplifyChains(art, state.picked, tol);
      state.picked = rekeyPicks(art, picks);
      if (changed) dirtyLayers.add(state.layerId);
    }
    if (dirtyLayers.size > 0) this.commitEdit([...dirtyLayers]);
    this.publish();
    this.drawUI();
  }

  /**
   * Make every picked run a cubic spline through its vertices. `amount` is
   * the handle length as a fraction of each edge's chord (1/3 ≈ Catmull-Rom).
   */
  smoothPickedVertices(amount = SMOOTH_DEFAULT): void {
    const dirtyLayers = new Set<string>();
    for (const state of this.cells.values()) {
      if (state.picked.size === 0) continue;
      const art = this.artFor(state);
      if (!art) continue;
      const { changed, picks } = smoothChains(art, state.picked, amount);
      state.picked = rekeyPicks(art, picks);
      if (changed) dirtyLayers.add(state.layerId);
    }
    if (dirtyLayers.size > 0) this.commitEdit([...dirtyLayers]);
    this.drawUI();
  }

  private commitEdit(layerIds: Iterable<string>): void {
    for (const id of layerIds) this.renderer.markLayerDirty(id);
    this.renderer.requestRender();
    this.onLiveEditStart?.();
    this.onSnapshot?.();
  }

  // ------------------------------------------------------------
  // Draggable "simplify"
  // ------------------------------------------------------------

  beginPathEditDrag(kind: PathEditKind): boolean {
    if (this.pathEditDragSession) return false;
    const entries: Array<{ state: CellPickState; picks: Px[]; bytes: Uint8Array }> = [];
    for (const state of this.cells.values()) {
      if (state.picked.size === 0) continue;
      const art = this.artFor(state);
      if (!art) continue;
      entries.push({ state, picks: [...state.picked.values()], bytes: art.toBytes() });
    }
    if (entries.length === 0) return false;
    this.pathEditDragSession = { kind, entries };
    return true;
  }

  updatePathEditDrag(amount: number): void {
    if (!this.pathEditDragSession) return;
    this.pathEditPendingAmount = amount;
    if (this.pathEditRafId !== null) return;
    this.pathEditRafId = requestAnimationFrame(() => {
      this.pathEditRafId = null;
      const pending = this.pathEditPendingAmount;
      this.pathEditPendingAmount = null;
      if (pending !== null) this.applyPathEditDrag(pending);
    });
  }

  private applyPathEditDrag(amount: number): void {
    const session = this.pathEditDragSession;
    if (!session) return;
    // amount is a world drag distance: a fit tolerance (further = fewer vertices).
    const tol = Math.min(SIMPLIFY_TOL_MAX, Math.max(SIMPLIFY_TOL_MIN, amount / 10));
    const dirtyLayers = new Set<string>();
    for (const entry of session.entries) {
      const art = this.artFor(entry.state);
      if (!art) continue;
      art.restoreBytes(entry.bytes);
      entry.state.picked = new Map(entry.picks.map((p) => [key(p), p]));
      entry.state.picked = rekeyPicks(art, simplifyChains(art, entry.state.picked, tol).picks);
      dirtyLayers.add(entry.state.layerId);
    }
    for (const id of dirtyLayers) this.renderer.markLayerDirty(id);
    this.renderer.requestRender();
    this.drawUI();
  }

  endPathEditDrag(): void {
    if (this.pathEditRafId !== null) {
      cancelAnimationFrame(this.pathEditRafId);
      this.pathEditRafId = null;
    }
    if (this.pathEditPendingAmount !== null) {
      const pending = this.pathEditPendingAmount;
      this.pathEditPendingAmount = null;
      this.applyPathEditDrag(pending);
    }
    if (!this.pathEditDragSession) return;
    this.pathEditDragSession = null;
    this.onLiveEditStart?.();
    this.onSnapshot?.();
    this.drawUI();
  }

  isPathEditDragActive(): boolean {
    return this.pathEditDragSession !== null;
  }

  // ------------------------------------------------------------
  // Chrome
  // ------------------------------------------------------------

  /** Mark the chrome surface dirty; `paintUI` runs once on the next frame. */
  drawUI(): void {
    scheduler.invalidate(Surface.CHROME);
  }

  /**
   * Paint outline, handles and vertices onto the (already cleared) chrome
   * canvas. Called by the frame scheduler's CHROME painter, never directly.
   */
  paintUI(): void {
    const ctx = this.chromeCtx;

    if (this.marquee.isTracking()) {
      const start = this.marquee.getStartPoint();
      const cur = this.marquee.getCurrentPoint();
      if (start && cur) {
        if (this.selectionShape === "lasso") this.chromeLayer.drawLassoPreview(this.marquee.getLassoPoints());
        else this.chromeLayer.drawMarqueeRect(start, cur);
      }
      return;
    }

    const activeStates = this.orderedActiveStates().reverse();
    if (activeStates.length === 0) return;

    const controlFill = "#000000";
    const controlStroke = "#ffffff";

    for (const { state, art } of activeStates) {
      if (art.isEmpty() || state.shown.size === 0) continue;
      const geo = this.geometry(art);
      this.drawOutline(ctx, state, geo);

      const dragEntry = this.vertexDrag?.entries.find((e) => e.state === state) ?? null;
      const dragOffset = this.vertexDrag?.offset ?? { x: 0, y: 0 };
      const shift = (p: Px): Px =>
        dragEntry && dragEntry.starts.some((s) => same(s, p))
          ? { x: p.x + dragOffset.x, y: p.y + dragOffset.y }
          : p;

      ctx.save();
      ctx.setLineDash([]);
      const handles = this.handleEdges(state, art).map((e) => this.pendingEdge(state, e));
      if (
        this.edgeDrag &&
        this.edgeDrag.state === state &&
        this.edgeDrag.ctrl &&
        !handles.some((h) => sameEdgeEnds(h, this.edgeDrag!.edge))
      ) {
        handles.push({ ...this.edgeDrag.edge, ctrl: this.edgeDrag.ctrl });
      }
      for (const e of handles) {
        if (!e.ctrl) continue;
        const c = this.project(e.ctrl);
        const a = this.project(e.a);
        const b = this.project(e.b);
        for (const pass of [{ style: controlStroke, width: 3 }, { style: controlFill, width: 1.5 }]) {
          ctx.strokeStyle = pass.style;
          ctx.lineWidth = pass.width;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(c.x, c.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
        ctx.beginPath();
        ctx.arc(c.x, c.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = controlFill;
        ctx.strokeStyle = controlStroke;
        ctx.lineWidth = 2;
        ctx.fill();
        ctx.stroke();
      }

      ctx.lineWidth = 2;
      const pickedPath = new Path2D();
      const freePath = new Path2D();
      for (let i = 0; i < geo.vertices.length; i++) {
        const k = geo.keys[i]!;
        if (!state.shown.has(k)) continue;
        const v = shift(geo.vertices[i]!);
        const s = this.project(v);
        const into = state.picked.has(k) ? pickedPath : freePath;
        into.rect(s.x - ANCHOR_SIZE / 2, s.y - ANCHOR_SIZE / 2, ANCHOR_SIZE, ANCHOR_SIZE);
      }
      ctx.fillStyle = controlStroke;
      ctx.strokeStyle = controlFill;
      ctx.fill(freePath);
      ctx.stroke(freePath);
      ctx.fillStyle = controlFill;
      ctx.strokeStyle = controlStroke;
      ctx.fill(pickedPath);
      ctx.stroke(pickedPath);
      ctx.restore();
    }
  }

  /**
   * Edge/vertex readback for `art`, cached by kernel digest so idle repaints
   * (camera moves, hover) do not cross into wasm or rebuild vertex keys.
   */
  private geometry(art: VectorLayer): LayerGeometry {
    const digest = art.digest();
    let g = this.geoCaches.get(art);
    if (!g || g.digest !== digest) {
      const vertices = art.vertices();
      g = {
        art,
        digest,
        edges: art.edges(),
        vertices,
        keys: vertices.map(key),
        regions: art.regions(),
        regionPoints: null,
        regionKeys: null,
      };
      this.geoCaches.set(art, g);
    }
    return g;
  }

  /**
   * `e` as it will be after the in-flight drag: endpoints shifted, the
   * control carried by the full offset when both ends move, half when one
   * does (matching the kernel's `moveVertices`), or replaced by the pending
   * control of an edge/handle drag.
   */
  private pendingEdge(state: CellPickState, e: KernelEdge): KernelEdge {
    if (this.edgeDrag && this.edgeDrag.state === state && sameEdgeEnds(e, this.edgeDrag.edge)) {
      return { ...e, ctrl: this.edgeDrag.ctrl };
    }
    const d = this.vertexDrag;
    const entry = d?.entries.find((x) => x.state === state);
    if (!d || !entry) return e;
    const moved = (p: Px) => entry.starts.some((s) => same(s, p));
    const shift = (p: Px): Px => (moved(p) ? { x: p.x + d.offset.x, y: p.y + d.offset.y } : p);
    const ends = Number(moved(e.a)) + Number(moved(e.b));
    const ctrl =
      e.ctrl && ends
        ? { x: e.ctrl.x + (d.offset.x * ends) / 2, y: e.ctrl.y + (d.offset.y * ends) / 2 }
        : e.ctrl;
    return { a: shift(e.a), b: shift(e.b), ctrl };
  }

  private drawOutline(ctx: CanvasRenderingContext2D, state: CellPickState, geo: LayerGeometry): void {
    const path = this.outlinePath(state, geo);
    ctx.save();
    ctx.lineJoin = "round";
    ctx.setLineDash([6, 5]);
    for (const pass of [
      { style: "rgba(0, 0, 0, 0.45)", width: 5 },
      { style: "#ffffff", width: 3.5 },
      { style: "#000000", width: 1.5 },
    ]) {
      ctx.strokeStyle = pass.style;
      ctx.lineWidth = pass.width;
      ctx.stroke(path);
    }
    ctx.restore();
  }

  private outlinePath(state: CellPickState, geo: LayerGeometry): Path2D {
    const d = this.vertexDrag;
    const entry = d?.entries.find((x) => x.state === state);
    const e = this.edgeDrag && this.edgeDrag.state === state ? this.edgeDrag : null;
    const cacheKey = [
      this.camera.getTransformMatrix().join(","),
      d && entry ? `${d.offset.x},${d.offset.y},${entry.starts.length}` : "",
      e?.ctrl ? `${e.ctrl.x},${e.ctrl.y}` : "",
      this.shownVersion,
    ].join("|");
    const c = this.outlineCaches.get(geo.art);
    if (c && c.digest === geo.digest && c.key === cacheKey) return c.path;

    const path = new Path2D();
    for (const e0 of geo.edges) {
      if (!state.shown.has(key(e0.a)) || !state.shown.has(key(e0.b))) continue;
      const edge = this.pendingEdge(state, e0);
      const a = this.project(edge.a);
      const b = this.project(edge.b);
      path.moveTo(a.x, a.y);
      if (edge.ctrl) {
        const cp = this.project(edge.ctrl);
        path.quadraticCurveTo(cp.x, cp.y, b.x, b.y);
      } else {
        path.lineTo(b.x, b.y);
      }
    }
    this.outlineCaches.set(geo.art, { digest: geo.digest, key: cacheKey, path });
    return path;
  }
}

function ringPoints(ring: Ring): Px[] {
  const pts = [ring.start];
  for (const seg of ring.segs) pts.push(seg.to);
  if (pts.length > 1 && same(pts[0], pts[pts.length - 1])) pts.pop();
  return pts;
}

function ringArea(ring: Ring | undefined): number {
  const pts = ring ? ringPoints(ring) : [];
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    area += p.x * q.y - q.x * p.y;
  }
  return area * 0.5;
}

let shapeHit: CanvasRenderingContext2D | null | undefined;

/** Nonzero fill of the face's rings, in world pixels. */
function faceContains(p: Px, rings: readonly Ring[]): boolean {
  if (rings.length === 0) return false;
  if (shapeHit === undefined) shapeHit = document.createElement("canvas").getContext("2d");
  return !!shapeHit && shapeHit.isPointInPath(ringsToPath2D(rings), p.x, p.y, "nonzero");
}

/** Parameter on `e` (line or quadratic) closest to `p`. */
function nearestT(e: KernelEdge, p: Px): number {
  const at = (t: number): Px => {
    if (!e.ctrl) return { x: e.a.x + (e.b.x - e.a.x) * t, y: e.a.y + (e.b.y - e.a.y) * t };
    const mt = 1 - t;
    return {
      x: mt * mt * e.a.x + 2 * mt * t * e.ctrl.x + t * t * e.b.x,
      y: mt * mt * e.a.y + 2 * mt * t * e.ctrl.y + t * t * e.b.y,
    };
  };
  const d2 = (t: number) => {
    const q = at(t);
    return (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
  };
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i <= 32; i++) {
    const t = i / 32;
    const d = d2(t);
    if (d < bestD) {
      bestD = d;
      best = t;
    }
  }
  let step = 1 / 32;
  for (let i = 0; i < 20; i++) {
    step /= 2;
    for (const t of [best - step, best + step]) {
      if (t < 0 || t > 1) continue;
      const d = d2(t);
      if (d < bestD) {
        bestD = d;
        best = t;
      }
    }
  }
  return best;
}
