/**
 * Offset Path Controller.
 *
 * Lasso shapes to capture their silhouette, then drag right to expand outward
 * or left for an inner outline. In Edit Multiple Frames (EMF), each frame cell
 * is captured, previewed, occluded, and committed independently so frames never
 * merge together.
 */
import type { CanvasConfig, Point } from "../geometry/types";
import type { Camera } from "../render/camera";
import type { ChromeLayer } from "../render/chrome-layer";
import type { FeedbackLayer } from "../render/feedback-layer";
import { scheduler, Surface } from "../render/frame-scheduler";
import type { StageRenderer } from "../render/stage-renderer";
import { pixelToViewport } from "../geometry/coords";
import { MarqueeTracker } from "./marquee";
import {
  offsetBand,
  offsetDragDistance,
  offsetOutsideRings,
  prepareOffset,
  type OffsetShape,
} from "../geometry/offset";
import { wrapPointToTile, wrapRingsToTile } from "../geometry/tiling";
import {
  colorStore,
  configStore,
  getActiveTileRect,
  toolSettingsStore,
} from "../state/index";
import { commitPaintToCell } from "../vector/paint";
import {
  BoolOp,
  polygonRing,
  regionOpRings,
  ringBounds,
  ringsToPath2D,
  transformRing,
  translation,
  type Bounds,
  type Px,
  type Ring,
} from "../vector/kernel";

interface OffsetCellTarget {
  layerId: string;
  cellFrame: number | null;
  shape: OffsetShape;
  occluders: Array<{ rings: Ring[]; bounds: Bounds }>;
  rings: Ring[] | null;
}

export class OffsetController {
  private readonly renderer: StageRenderer;
  private readonly camera: Camera;
  private readonly chromeLayer: ChromeLayer;
  private readonly feedbackLayer: FeedbackLayer;
  private config: CanvasConfig;
  private onSnapshot?: () => void;

  private targets: OffsetCellTarget[] = [];
  private marquee = new MarqueeTracker();
  private startVp: Px | null = null;
  private behind = false;
  /** World shift from the tile under the cursor back to the canonical tile. */
  private tileShift: Px = { x: 0, y: 0 };
  private previewKey = "";
  private rafId: number | null = null;
  private pendingVp: Px | null = null;

  constructor(
    renderer: StageRenderer,
    camera: Camera,
    chromeLayer: ChromeLayer,
    feedbackLayer: FeedbackLayer,
  ) {
    this.renderer = renderer;
    this.camera = camera;
    this.chromeLayer = chromeLayer;
    this.feedbackLayer = feedbackLayer;
    this.config = configStore.get();
    configStore.subscribe((config) => {
      this.config = config;
    });
  }

  setSnapshotCallback(callback: () => void): void {
    this.onSnapshot = callback;
  }

  hasActiveCapture(): boolean {
    return this.targets.length > 0 || this.marquee.isTracking();
  }

  handleStart(point: Point): void {
    const vp = pixelToViewport(point, this.config);
    if (this.targets.length > 0) {
      this.startVp = { x: vp.x, y: vp.y };
      for (const t of this.targets) t.rings = null;
      this.previewKey = "";
      this.feedbackLayer.setDrawingState(true);
      return;
    }
    this.clear();
    this.marquee.start(vp);
    scheduler.invalidate(Surface.CHROME);
  }

  handleMove(point: Point): void {
    const vp = pixelToViewport(point, this.config);
    if (this.marquee.isTracking()) {
      this.marquee.update(vp, "lasso");
      scheduler.invalidate(Surface.CHROME);
      return;
    }
    if (this.targets.length === 0 || !this.startVp) return;
    this.pendingVp = vp;
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      const pending = this.pendingVp;
      this.pendingVp = null;
      if (pending) this.applyPreview(pending);
    });
  }

  handleEnd(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.pendingVp) {
      const pending = this.pendingVp;
      this.pendingVp = null;
      this.applyPreview(pending);
    }
    if (this.marquee.isTracking()) {
      this.commitLasso();
      return;
    }
    const ready = this.targets.filter((t) => t.rings && t.rings.length > 0);
    const behind = this.behind;
    if (ready.length === 0) {
      this.startVp = null;
      for (const t of this.targets) t.rings = null;
      this.previewKey = "";
      this.feedbackLayer.setOffsetPreview(null);
      this.feedbackLayer.setDrawingState(false);
      return;
    }

    const commits = ready.map((t) => ({
      layerId: t.layerId,
      cellFrame: t.cellFrame,
      rings: t.rings!,
    }));
    this.clear();

    const color = colorStore.get();
    const mode = behind ? "behind" : "add";
    let changed = false;
    for (const item of commits) {
      if (
        commitPaintToCell(
          this.renderer,
          item.layerId,
          item.cellFrame,
          item.rings,
          mode,
          color,
          null,
        )
      ) {
        changed = true;
      }
    }
    if (changed) this.onSnapshot?.();
  }

  handleCancel(): void {
    this.clear();
  }

  clear(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.pendingVp = null;
    this.targets = [];
    this.marquee.reset();
    this.startVp = null;
    this.behind = false;
    this.previewKey = "";
    this.tileShift = { x: 0, y: 0 };
    this.feedbackLayer.setOffsetPreview(null);
    this.feedbackLayer.setDrawingState(false);
    scheduler.invalidate(Surface.CHROME);
  }

  /** Live lasso while drawing; the captured per-cell outlines after release. */
  paintUI(): void {
    if (this.marquee.isTracking()) {
      const points = this.marquee.getLassoPoints();
      if (points.length >= 2) this.chromeLayer.drawLassoPreview(points);
      return;
    }
    if (this.targets.length === 0) return;

    const shift = this.tileShift;
    const camMatrix = new DOMMatrix(this.camera.getTransformMatrix());
    const path = new Path2D();
    let any = false;
    for (const target of this.targets) {
      const rings = target.shape.rings;
      if (rings.length === 0) continue;
      const shown =
        shift.x !== 0 || shift.y !== 0
          ? rings.map((ring) => transformRing(ring, translation(shift.x, shift.y)))
          : rings;
      path.addPath(ringsToPath2D(shown), camMatrix);
      any = true;
    }
    if (!any) return;

    const ctx = this.chromeLayer.getContext();
    ctx.save();
    ctx.lineJoin = "round";
    for (const pass of [
      { style: "rgba(0, 0, 0, 0.45)", width: 5 },
      { style: "#ffffff", width: 3.5 },
      { style: "#000000", width: 1.5 },
    ]) {
      ctx.setLineDash([6, 5]);
      ctx.strokeStyle = pass.style;
      ctx.lineWidth = pass.width;
      ctx.stroke(path);
    }
    ctx.restore();
  }

  private applyPreview(vp: Px): void {
    const startVp = this.startVp;
    if (this.targets.length === 0 || !startVp) return;
    const zoom = this.camera.zoom || 1;
    const signed = offsetDragDistance(vp.x - startVp.x, zoom);
    const outsideOnly = toolSettingsStore.get().offset.outsideOnly === true;
    const effective = outsideOnly ? Math.max(0, signed) : signed;
    const key = `${outsideOnly ? 1 : 0}:${Math.round(effective * zoom)}`;
    if (key === this.previewKey) return;
    this.previewKey = key;

    const distance = Math.abs(effective);
    this.behind = outsideOnly;

    const shift = this.tileShift;
    const combined = new Path2D();
    let anyPreview = false;

    for (const target of this.targets) {
      const rings =
        distance === 0
          ? []
          : outsideOnly
            ? offsetOutsideRings(target.shape, distance)
            : offsetBand(target.shape, distance, effective < 0);
      target.rings = rings.length ? rings : null;

      let previewRings = target.rings;
      if (previewRings && outsideOnly) {
        const b = ringBounds(previewRings);
        if (b) {
          const occluders: Ring[] = [];
          for (const r of target.occluders) {
            if (boundsOverlap(b, r.bounds)) occluders.push(...r.rings);
          }
          if (occluders.length > 0) {
            const clipped = regionOpRings(previewRings, occluders, BoolOp.Subtract);
            previewRings = clipped.length ? clipped : null;
          }
        }
      }

      if (!previewRings || previewRings.length === 0) continue;
      const shown =
        shift.x !== 0 || shift.y !== 0
          ? previewRings.map((r) => transformRing(r, translation(shift.x, shift.y)))
          : previewRings;
      combined.addPath(ringsToPath2D(shown));
      anyPreview = true;
    }

    this.feedbackLayer.setOffsetPreview(
      anyPreview ? combined : null,
      colorStore.get(),
    );
  }

  private commitLasso(): void {
    const points = this.marquee.getLassoPoints().map((p) => ({ x: p.x, y: p.y }));
    const active = this.marquee.hasActiveMarquee("lasso");
    this.marquee.reset();
    if (!active || points.length < 3) {
      scheduler.invalidate(Surface.CHROME);
      return;
    }
    const world = points.map((p) => this.camera.screenToWorld(p.x, p.y));
    const ring = polygonRing(world);
    if (!ring) {
      scheduler.invalidate(Surface.CHROME);
      return;
    }
    const tile = getActiveTileRect();
    const split = tile ? wrapRingsToTile([ring], tile) : [ring];
    if (split.length === 0) {
      scheduler.invalidate(Surface.CHROME);
      return;
    }

    // In EMF, capture every editable cell across the selected EMF layers independently;
    // in normal mode, capture the active layer's cell.
    const cells = this.renderer.isEmfActive()
      ? this.renderer.editableCells("all")
      : this.renderer.editableCells("active");

    const captured: OffsetCellTarget[] = [];
    for (const { layerId, cell } of cells) {
      if (cell.art.isEmpty()) continue;
      const copy = cell.art.clone();
      let raw: Ring[] = [];
      try {
        const lifted = copy.splitOff(split);
        try {
          raw = lifted.regions().flatMap((region) => region.rings);
        } finally {
          lifted.free();
        }
      } finally {
        copy.free();
      }
      if (raw.length === 0) continue;
      const united = regionOpRings(raw, [], BoolOp.Union);
      if (united.length === 0) continue;

      const occluders: Array<{ rings: Ring[]; bounds: Bounds }> = [];
      for (const region of cell.art.regions()) {
        const bounds = ringBounds(region.rings);
        if (bounds) occluders.push({ rings: region.rings, bounds });
      }
      captured.push({
        layerId,
        cellFrame: cell.frame,
        shape: prepareOffset(united),
        occluders,
        rings: null,
      });
    }

    this.targets = captured;
    if (captured.length > 0 && tile) {
      const anchor = world[Math.floor(world.length / 2)]!;
      const wrapped = wrapPointToTile(anchor, tile);
      this.tileShift = { x: wrapped.kx * tile.width, y: wrapped.ky * tile.height };
    } else {
      this.tileShift = { x: 0, y: 0 };
    }
    scheduler.invalidate(Surface.CHROME);
  }
}

function boundsOverlap(a: Bounds, b: Bounds): boolean {
  return (
    a.x <= b.x + b.width &&
    a.x + a.width >= b.x &&
    a.y <= b.y + b.height &&
    a.y + a.height >= b.y
  );
}
