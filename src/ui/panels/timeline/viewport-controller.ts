import {
  DEFAULT_FRAME_CELL_W,
  EDIT_ZOOM_FRAME_CELL_W,
  MAX_FRAME_CELL_W,
  MIN_FRAME_CELL_W,
  zoomTierForWidth,
} from "./model";
import type { ZoomTier } from "./types";

export interface ViewportHost {
  getFramesViewport(): HTMLElement | null;
  getLayerScroll(): HTMLElement | null;
  getDuration(): number;
  getCurrentFrame(): number;
  setCssFrameWidth(px: number): void;
  onViewportChanged(): void;
}

/**
 * Owns timeline horizontal/vertical scroll, logarithmic zoom (1px..48px/f),
 * cursor-anchored wheel zoom, Shift+Z fit-all <-> previous edit zoom memory,
 * and scene/tag zoom-to-range.
 */
export class TimelineViewportController {
  frameCellW = DEFAULT_FRAME_CELL_W;
  private previousEditZoomW = EDIT_ZOOM_FRAME_CELL_W;
  private readonly host: ViewportHost;

  constructor(host: ViewportHost) {
    this.host = host;
  }

  get zoomTier(): ZoomTier {
    return zoomTierForWidth(this.frameCellW);
  }

  setFrameCellWidth(nextW: number): boolean {
    const clamped = Math.max(
      MIN_FRAME_CELL_W,
      Math.min(MAX_FRAME_CELL_W, Math.round(nextW * 100) / 100),
    );
    if (Math.abs(clamped - this.frameCellW) < 0.01) return false;
    this.frameCellW = clamped;
    this.host.setCssFrameWidth(clamped);
    return true;
  }

  /** Zoom logarithmically around a horizontal pixel offset inside the viewport. */
  zoomAroundViewportX(factor: number, pointerOffsetX: number) {
    const vp = this.host.getFramesViewport();
    const prevW = this.frameCellW;
    const anchorFrame = vp
      ? (vp.scrollLeft + pointerOffsetX) / Math.max(0.5, prevW)
      : this.host.getCurrentFrame();

    if (!this.setFrameCellWidth(prevW * factor)) return;

    if (vp) {
      vp.scrollLeft = Math.max(0, anchorFrame * this.frameCellW - pointerOffsetX);
    }
    this.host.onViewportChanged();
  }

  /** Set exact width from the scale slider, preserving center frame. */
  setWidthFromSlider(nextW: number) {
    const vp = this.host.getFramesViewport();
    const prevW = this.frameCellW;
    const wasAtStart = !vp || vp.scrollLeft <= 1;
    const centerFrame =
      vp && prevW > 0 ? (vp.scrollLeft + vp.clientWidth / 2) / prevW : 0;

    this.setFrameCellWidth(nextW);

    if (vp) {
      vp.scrollLeft = wasAtStart
        ? 0
        : Math.max(0, centerFrame * this.frameCellW - vp.clientWidth / 2);
    }
    this.host.onViewportChanged();
  }

  /**
   * Shift+Z / Fit toggle: switches between Fit-All-Frames and the user's
   * previous comfortable edit zoom, centered on the playhead.
   */
  toggleFitZoom() {
    const vp = this.host.getFramesViewport();
    if (!vp || vp.clientWidth <= 0) return;
    const duration = Math.max(1, this.host.getDuration());
    const fitW = Math.max(
      MIN_FRAME_CELL_W,
      Math.min(MAX_FRAME_CELL_W, (vp.clientWidth - 4) / duration),
    );
    const nearFit = Math.abs(this.frameCellW - fitW) < Math.max(0.6, fitW * 0.08);
    if (nearFit) {
      const target = Math.max(
        MIN_FRAME_CELL_W,
        Math.min(MAX_FRAME_CELL_W, this.previousEditZoomW || EDIT_ZOOM_FRAME_CELL_W),
      );
      this.setFrameCellWidth(target);
      const playheadX = (this.host.getCurrentFrame() + 0.5) * this.frameCellW;
      vp.scrollLeft = Math.max(0, playheadX - vp.clientWidth / 2);
    } else {
      if (this.frameCellW >= 10) {
        this.previousEditZoomW = this.frameCellW;
      }
      this.setFrameCellWidth(fitW);
      vp.scrollLeft = 0;
    }
    this.host.onViewportChanged();
  }

  /** Zoom and scroll to frame a specific [start..end] range (e.g. double-clicking a Tag). */
  zoomToFrameRange(start: number, end: number, padFrames = 1) {
    const vp = this.host.getFramesViewport();
    if (!vp || vp.clientWidth <= 0) return;
    const span = Math.max(1, end - start + 1 + padFrames * 2);
    const nextW = Math.max(
      MIN_FRAME_CELL_W,
      Math.min(MAX_FRAME_CELL_W, vp.clientWidth / span),
    );
    this.setFrameCellWidth(nextW);
    const targetStart = Math.max(0, start - padFrames);
    vp.scrollLeft = targetStart * this.frameCellW;
    this.host.onViewportChanged();
  }

  /** Apply minimap window bounds (`startFrac`, `endFrac` in 0..1) directly to zoom + scroll. */
  setVisibleFractions(startFrac: number, endFrac: number) {
    const vp = this.host.getFramesViewport();
    if (!vp || vp.clientWidth <= 0) return;
    const duration = Math.max(1, this.host.getDuration());
    const clampedStart = Math.max(0, Math.min(0.99, startFrac));
    const clampedEnd = Math.max(clampedStart + 0.01, Math.min(1, endFrac));
    const visibleFrames = Math.max(1, (clampedEnd - clampedStart) * duration);
    const nextW = Math.max(
      MIN_FRAME_CELL_W,
      Math.min(MAX_FRAME_CELL_W, vp.clientWidth / visibleFrames),
    );
    this.setFrameCellWidth(nextW);
    vp.scrollLeft = clampedStart * duration * this.frameCellW;
    this.host.onViewportChanged();
  }

  /** Current visible slice of the timeline as `[startFrac, endFrac]` in `0..1`. */
  getVisibleFractions(): { startFrac: number; endFrac: number } {
    const vp = this.host.getFramesViewport();
    const duration = Math.max(1, this.host.getDuration());
    const totalW = Math.max(1, duration * this.frameCellW);
    if (!vp || vp.clientWidth <= 0) return { startFrac: 0, endFrac: 1 };
    const startFrac = Math.max(0, Math.min(1, vp.scrollLeft / totalW));
    const spanFrac = Math.max(0.02, Math.min(1, vp.clientWidth / totalW));
    const endFrac = Math.min(1, startFrac + spanFrac);
    return { startFrac: Math.min(startFrac, 1 - spanFrac), endFrac };
  }

  /** Inclusive visible frame range (plus small overscan) for adaptive ruler rendering. */
  getVisibleFrameRange(overscan = 4): { start: number; end: number } {
    const vp = this.host.getFramesViewport();
    const duration = Math.max(1, this.host.getDuration());
    if (!vp || vp.clientWidth <= 0) {
      return { start: 0, end: duration - 1 };
    }
    const start = Math.max(
      0,
      Math.floor(vp.scrollLeft / Math.max(0.5, this.frameCellW)) - overscan,
    );
    const end = Math.min(
      duration - 1,
      Math.ceil((vp.scrollLeft + vp.clientWidth) / Math.max(0.5, this.frameCellW)) + overscan,
    );
    return { start, end };
  }

  /** Nudge horizontal scroll so `frame` stays inside the viewport. */
  ensureFrameVisible(frame: number) {
    const vp = this.host.getFramesViewport();
    if (!vp || vp.clientWidth <= 0) return;
    const x = frame * this.frameCellW;
    if (x < vp.scrollLeft) {
      vp.scrollLeft = x;
    } else if (x + this.frameCellW > vp.scrollLeft + vp.clientWidth) {
      vp.scrollLeft = x + this.frameCellW - vp.clientWidth;
    }
  }

  applyScroll(dx: number, dy: number): boolean {
    const layerScroll = this.host.getLayerScroll();
    const framesVp = this.host.getFramesViewport();
    if (!layerScroll || !framesVp) return false;
    const prevLeft = framesVp.scrollLeft;
    const prevTop = layerScroll.scrollTop;
    if (dx !== 0) framesVp.scrollLeft = prevLeft + dx;
    if (dy !== 0) layerScroll.scrollTop = prevTop + dy;
    return framesVp.scrollLeft !== prevLeft || layerScroll.scrollTop !== prevTop;
  }
}
