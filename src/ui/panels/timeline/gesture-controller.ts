import { clampFrameMoveDelta } from "./helpers";
import type {
  CelRef,
  HoldResizePreview,
  LayersFrameSelection,
  MarqueeRect,
  MovePreview,
} from "./types";

export type MinimapDragMode = "pan" | "resize-start" | "resize-end";

/**
 * Discriminated union for all timeline pointer gestures.
 * Exactly one gesture can be active at any time.
 */
export type ActiveGesture =
  | { kind: "idle" }
  | { kind: "scrub"; pointerId: number }
  | { kind: "pan"; pointerId: number; lastX: number; lastY: number }
  | {
      kind: "track-pending";
      pointerId: number;
      pointerType: string;
      layerId: string;
      anchorLayerIndex: number;
      anchorFrame: number;
      startX: number;
      startY: number;
      lastX: number;
      lastY: number;
      locked: boolean;
      additive: boolean;
      altDuplicate: boolean;
      /** Discrete cel under pointer (null when clicking empty track space). */
      hitCel: CelRef | null;
      /** True when `hitCel` is already in `selectedCels`. */
      hitCelSelected: boolean;
    }
  | {
      kind: "marquee";
      pointerId: number;
      anchorLayerIndex: number;
      anchorFrame: number;
      currentLayerIndex: number;
      currentFrame: number;
      additive: boolean;
    }
  | {
      kind: "move-frames";
      pointerId: number;
      pointerType: string;
      duplicate: boolean;
      layerIds: string[];
      sourceStart: number;
      sourceEnd: number;
      anchorFrame: number;
      delta: number;
      clientX: number;
      clientY: number;
    }
  | {
      kind: "resize-hold";
      pointerId: number;
      pointerType: string;
      layerId: string;
      keyframeStart: number;
      origEnd: number;
      previewEnd: number;
      targets: CelRef[];
      clientX: number;
      clientY: number;
      /** When scrubbing from the docked Hold stepper, use fixed px/frame. */
      scrubStartX?: number;
    }
  | {
      kind: "tag-pending";
      pointerId: number;
      tagId: string;
      origStart: number;
      origEnd: number;
      anchorFrame: number;
      startX: number;
      startY: number;
      selected: boolean;
    }
  | {
      kind: "resize-tag";
      pointerId: number;
      tagId: string;
      edge: "start" | "end" | "move";
      origStart: number;
      origEnd: number;
      anchorFrame: number;
      start: number;
      end: number;
    }
  | {
      kind: "drag-audio";
      pointerId: number;
      layerId: string;
      origin: number;
      startFrame: number;
      startX: number;
      durationFrames: number;
    }
  | {
      kind: "minimap";
      pointerId: number;
      mode: MinimapDragMode;
      startX: number;
      barWidth: number;
      initStartFrac: number;
      initEndFrac: number;
    };

export interface GestureCallbacks {
  frameFromClientX(clientX: number, clamp?: boolean): number;
  layerIndexFromClientY(clientY: number): number;
  frameCellWidth(): number;
  duration(): number;
  displayLayerIds(): string[];
  getSelectionBounds(): LayersFrameSelection | null;
  onScrubFrame(frame: number): void;
  onPanDelta(dx: number, dy: number): void;
  onCelTap(cel: CelRef, clickedFrame: number, additive: boolean): void;
  onEmptyTrackTap(layerId: string, frame: number, locked: boolean): void;
  onTagTap(tagId: string): void;
  onMarqueeCommit(rect: MarqueeRect, additive: boolean): void;
  onMoveStart(kind: "move" | "duplicate", layerIds: string[], start: number, end: number): void;
  onMoveCommit(kind: "move" | "duplicate", layerIds: string[], start: number, end: number, delta: number): void;
  onHoldResizeCommit(targets: CelRef[], delta: number): void;
  onTagResizeCommit(tagId: string, start: number, end: number): void;
  onAudioCommit(layerId: string, startFrame: number): void;
  onMinimapFractions(startFrac: number, endFrac: number): void;
  onEnsureFrameVisible(frame: number): void;
  onStateChanged(): void;
}

/**
 * Unified Logic Pro Piano Roll pointer gesture controller:
 * - Click empty track -> deselect all + move playhead
 * - Drag empty track -> transient marquee box (disappears on pointer-up, selects intersecting cels)
 * - Click cel -> select cel (Shift+click toggles)
 * - Drag cel -> move selected cels (Alt-drag duplicates)
 * - Drag trailing grip -> ripple-resize hold
 */
export class TimelineGestureController {
  gesture: ActiveGesture = { kind: "idle" };
  private longPressTimer: ReturnType<typeof setTimeout> | null = null;
  private bound = false;
  private readonly cb: GestureCallbacks;
  private readonly longPressMs = 360;
  private readonly touchPanSlopPx = 12;

  constructor(cb: GestureCallbacks) {
    this.cb = cb;
  }

  get isActive(): boolean {
    return this.gesture.kind !== "idle";
  }

  /** Non-null ONLY while actively dragging a marquee box on empty track space. */
  get marqueeRect(): MarqueeRect | null {
    if (this.gesture.kind !== "marquee") return null;
    return {
      startFrame: Math.min(this.gesture.anchorFrame, this.gesture.currentFrame),
      endFrame: Math.max(this.gesture.anchorFrame, this.gesture.currentFrame),
      startLayerIdx: Math.min(this.gesture.anchorLayerIndex, this.gesture.currentLayerIndex),
      endLayerIdx: Math.max(this.gesture.anchorLayerIndex, this.gesture.currentLayerIndex),
    };
  }

  get holdResizePreview(): HoldResizePreview | null {
    if (this.gesture.kind !== "resize-hold") return null;
    return {
      layerId: this.gesture.layerId,
      keyframeStart: this.gesture.keyframeStart,
      origEnd: this.gesture.origEnd,
      previewEnd: this.gesture.previewEnd,
      delta: this.gesture.previewEnd - this.gesture.origEnd,
      targets: this.gesture.targets,
    };
  }

  get movePreview(): MovePreview | null {
    if (this.gesture.kind !== "move-frames") return null;
    return {
      kind: this.gesture.duplicate ? "duplicate" : "move",
      layerIds: this.gesture.layerIds,
      sourceStart: this.gesture.sourceStart,
      sourceEnd: this.gesture.sourceEnd,
      delta: this.gesture.delta,
    };
  }

  get tagResizePreview(): { id: string; edge: "start" | "end" | "move"; start: number; end: number } | null {
    if (this.gesture.kind !== "resize-tag") return null;
    return {
      id: this.gesture.tagId,
      edge: this.gesture.edge,
      start: this.gesture.start,
      end: this.gesture.end,
    };
  }

  get audioDragPreview(): { layerId: string; startFrame: number } | null {
    if (this.gesture.kind !== "drag-audio") return null;
    return {
      layerId: this.gesture.layerId,
      startFrame: this.gesture.startFrame,
    };
  }

  startScrub(e: PointerEvent) {
    this.cancel();
    this.gesture = { kind: "scrub", pointerId: e.pointerId };
    this.bind();
    const frame = this.cb.frameFromClientX(e.clientX, true);
    this.cb.onScrubFrame(frame);
    this.cb.onEnsureFrameVisible(frame);
    this.cb.onStateChanged();
  }

  startTrackPointer(
    layerId: string,
    frame: number,
    e: PointerEvent,
    opts: {
      locked: boolean;
      additive: boolean;
      hitCel: CelRef | null;
      hitCelSelected: boolean;
    },
  ) {
    this.cancel();
    const displayIds = this.cb.displayLayerIds();
    const anchorLayerIndex = Math.max(0, displayIds.indexOf(layerId));
    this.gesture = {
      kind: "track-pending",
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      layerId,
      anchorLayerIndex,
      anchorFrame: frame,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      locked: opts.locked,
      additive: opts.additive,
      altDuplicate: e.altKey,
      hitCel: opts.hitCel,
      hitCelSelected: opts.hitCelSelected,
    };
    this.bind();

    // Touch long-press on empty unlocked track arms transient marquee box.
    if (e.pointerType === "touch" && !opts.locked && !opts.hitCel) {
      this.longPressTimer = setTimeout(() => {
        this.longPressTimer = null;
        if (this.gesture.kind !== "track-pending") return;
        const g = this.gesture;
        this.gesture = {
          kind: "marquee",
          pointerId: g.pointerId,
          anchorLayerIndex: g.anchorLayerIndex,
          anchorFrame: g.anchorFrame,
          currentLayerIndex: g.anchorLayerIndex,
          currentFrame: g.anchorFrame,
          additive: g.additive,
        };
        try {
          navigator.vibrate?.(10);
        } catch {
          // ignore
        }
        this.cb.onStateChanged();
      }, this.longPressMs);
    }
  }

  startHoldResize(
    layerId: string,
    keyframeStart: number,
    origEnd: number,
    targets: CelRef[],
    e: PointerEvent,
    scrubFromStepper = false,
  ) {
    this.cancel();
    this.gesture = {
      kind: "resize-hold",
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      layerId,
      keyframeStart,
      origEnd,
      previewEnd: origEnd,
      targets: targets.length > 0 ? [...targets] : [{ layerId, frame: keyframeStart }],
      clientX: e.clientX,
      clientY: e.clientY,
      scrubStartX: scrubFromStepper ? e.clientX : undefined,
    };
    this.bind();
    this.cb.onStateChanged();
  }

  startTagPointer(
    tagId: string,
    start: number,
    end: number,
    selected: boolean,
    e: PointerEvent,
  ) {
    this.cancel();
    this.gesture = {
      kind: "tag-pending",
      pointerId: e.pointerId,
      tagId,
      origStart: start,
      origEnd: end,
      anchorFrame: this.cb.frameFromClientX(e.clientX, true),
      startX: e.clientX,
      startY: e.clientY,
      selected,
    };
    this.bind();
  }

  startTagResize(
    tagId: string,
    edge: "start" | "end",
    start: number,
    end: number,
    e: PointerEvent,
  ) {
    this.cancel();
    this.gesture = {
      kind: "resize-tag",
      pointerId: e.pointerId,
      tagId,
      edge,
      origStart: start,
      origEnd: end,
      anchorFrame: this.cb.frameFromClientX(e.clientX, true),
      start,
      end,
    };
    this.bind();
    this.cb.onStateChanged();
  }

  startAudioDrag(
    layerId: string,
    startFrame: number,
    durationFrames: number,
    e: PointerEvent,
  ) {
    this.cancel();
    this.gesture = {
      kind: "drag-audio",
      pointerId: e.pointerId,
      layerId,
      origin: startFrame,
      startFrame,
      startX: e.clientX,
      durationFrames: Math.max(1, durationFrames),
    };
    this.bind();
    this.cb.onStateChanged();
  }

  startMinimapDrag(
    mode: MinimapDragMode,
    barWidth: number,
    initStartFrac: number,
    initEndFrac: number,
    e: PointerEvent,
  ) {
    this.cancel();
    this.gesture = {
      kind: "minimap",
      pointerId: e.pointerId,
      mode,
      startX: e.clientX,
      barWidth: Math.max(1, barWidth),
      initStartFrac,
      initEndFrac,
    };
    this.bind();
    this.cb.onStateChanged();
  }

  cancel() {
    this.clearLongPress();
    this.unbind();
    if (this.gesture.kind !== "idle") {
      this.gesture = { kind: "idle" };
      this.cb.onStateChanged();
    }
  }

  destroy() {
    this.clearLongPress();
    this.unbind();
    this.gesture = { kind: "idle" };
  }

  private clearLongPress() {
    if (this.longPressTimer !== null) {
      clearTimeout(this.longPressTimer);
      this.longPressTimer = null;
    }
  }

  private bind() {
    if (this.bound) return;
    this.bound = true;
    window.addEventListener("pointermove", this.onMove, { capture: true });
    window.addEventListener("pointerup", this.onUp, { capture: true });
    window.addEventListener("pointercancel", this.onCancel, { capture: true });
  }

  private unbind() {
    if (!this.bound) return;
    this.bound = false;
    window.removeEventListener("pointermove", this.onMove, { capture: true });
    window.removeEventListener("pointerup", this.onUp, { capture: true });
    window.removeEventListener("pointercancel", this.onCancel, { capture: true });
  }

  private readonly onMove = (e: PointerEvent) => {
    const g = this.gesture;
    if (g.kind === "idle" || e.pointerId !== g.pointerId) return;

    if (g.kind === "scrub") {
      e.preventDefault();
      const frame = this.cb.frameFromClientX(e.clientX, true);
      this.cb.onScrubFrame(frame);
      this.cb.onEnsureFrameVisible(frame);
      return;
    }

    if (g.kind === "pan") {
      const dx = g.lastX - e.clientX;
      const dy = g.lastY - e.clientY;
      g.lastX = e.clientX;
      g.lastY = e.clientY;
      if (dx !== 0 || dy !== 0) {
        this.cb.onPanDelta(dx, dy);
      }
      return;
    }

    if (g.kind === "track-pending") {
      const dx = Math.abs(e.clientX - g.startX);
      const dy = Math.abs(e.clientY - g.startY);

      // Touch drag on empty space (or unselected cel before tap) pans timeline.
      if (g.pointerType === "touch" && !g.hitCelSelected) {
        if (Math.hypot(dx, dy) >= this.touchPanSlopPx) {
          this.clearLongPress();
          this.gesture = {
            kind: "pan",
            pointerId: g.pointerId,
            lastX: e.clientX,
            lastY: e.clientY,
          };
        }
        return;
      }

      if (g.locked) return;

      const threshold = Math.max(5, Math.min(12, this.cb.frameCellWidth() * 0.45));
      if (dx < threshold && dy < threshold) return;
      this.clearLongPress();
      e.preventDefault();

      // Only move when dragging an ALREADY-SELECTED cel; dragging anywhere
      // unselected (even inside an unselected cel) starts a marquee selection!
      if (g.hitCelSelected) {
        const bounds = this.cb.getSelectionBounds();
        if (!bounds) return;
        const duplicate = g.altDuplicate || e.altKey;
        this.cb.onMoveStart(
          duplicate ? "duplicate" : "move",
          bounds.layerIds,
          bounds.start,
          bounds.end,
        );
        const frame = this.cb.frameFromClientX(e.clientX, true);
        const delta = clampFrameMoveDelta(
          frame - g.anchorFrame,
          bounds.start,
          bounds.end,
          this.cb.duration(),
        );
        this.gesture = {
          kind: "move-frames",
          pointerId: g.pointerId,
          pointerType: g.pointerType,
          duplicate,
          layerIds: [...bounds.layerIds],
          sourceStart: bounds.start,
          sourceEnd: bounds.end,
          anchorFrame: g.anchorFrame,
          delta,
          clientX: e.clientX,
          clientY: e.clientY,
        };
        this.cb.onStateChanged();
        return;
      }

      // Dragging anywhere unselected -> transient marquee box.
      this.gesture = {
        kind: "marquee",
        pointerId: g.pointerId,
        anchorLayerIndex: g.anchorLayerIndex,
        anchorFrame: g.anchorFrame,
        currentLayerIndex: this.cb.layerIndexFromClientY(e.clientY),
        currentFrame: this.cb.frameFromClientX(e.clientX, true),
        additive: g.additive,
      };
      this.cb.onStateChanged();
      return;
    }

    if (g.kind === "tag-pending") {
      const dx = Math.abs(e.clientX - g.startX);
      const dy = Math.abs(e.clientY - g.startY);
      if (dx < 5 && dy < 5) return;
      e.preventDefault();
      if (g.selected) {
        // Selected tag + drag -> move tag across timeline.
        const frame = this.cb.frameFromClientX(e.clientX, true);
        const len = g.origEnd - g.origStart;
        const maxStart = Math.max(0, this.cb.duration() - 1 - len);
        const nextStart = Math.max(0, Math.min(maxStart, g.origStart + (frame - g.anchorFrame)));
        this.gesture = {
          kind: "resize-tag",
          pointerId: g.pointerId,
          tagId: g.tagId,
          edge: "move",
          origStart: g.origStart,
          origEnd: g.origEnd,
          anchorFrame: g.anchorFrame,
          start: nextStart,
          end: nextStart + len,
        };
        this.cb.onStateChanged();
      } else {
        // Unselected tag + drag -> normal ruler playhead scrub.
        this.gesture = { kind: "scrub", pointerId: g.pointerId };
        const frame = this.cb.frameFromClientX(e.clientX, true);
        this.cb.onScrubFrame(frame);
        this.cb.onEnsureFrameVisible(frame);
        this.cb.onStateChanged();
      }
      return;
    }

    if (g.kind === "marquee") {
      e.preventDefault();
      const frame = this.cb.frameFromClientX(e.clientX, true);
      const layerIdx = this.cb.layerIndexFromClientY(e.clientY);
      if (frame !== g.currentFrame || layerIdx !== g.currentLayerIndex) {
        g.currentFrame = frame;
        g.currentLayerIndex = layerIdx;
        this.cb.onStateChanged();
      }
      this.cb.onEnsureFrameVisible(frame);
      return;
    }

    if (g.kind === "move-frames") {
      e.preventDefault();
      g.clientX = e.clientX;
      g.clientY = e.clientY;
      const frame = this.cb.frameFromClientX(e.clientX, true);
      g.delta = clampFrameMoveDelta(
        frame - g.anchorFrame,
        g.sourceStart,
        g.sourceEnd,
        this.cb.duration(),
      );
      this.cb.onStateChanged();
      this.cb.onEnsureFrameVisible(frame);
      return;
    }

    if (g.kind === "resize-hold") {
      e.preventDefault();
      g.clientX = e.clientX;
      g.clientY = e.clientY;
      let nextEnd: number;
      if (g.scrubStartX !== undefined) {
        const delta = Math.round((e.clientX - g.scrubStartX) / 14);
        nextEnd = Math.max(g.keyframeStart, Math.min(9998, g.origEnd + delta));
      } else {
        const raw = this.cb.frameFromClientX(e.clientX, false);
        nextEnd = Math.max(g.keyframeStart, Math.min(9998, raw));
      }
      g.previewEnd = nextEnd;
      this.cb.onStateChanged();
      this.cb.onEnsureFrameVisible(Math.min(nextEnd, this.cb.duration() - 1));
      return;
    }

    if (g.kind === "resize-tag") {
      e.preventDefault();
      const frame = this.cb.frameFromClientX(e.clientX, true);
      if (g.edge === "move") {
        const len = g.origEnd - g.origStart;
        const maxStart = Math.max(0, this.cb.duration() - 1 - len);
        const nextStart = Math.max(0, Math.min(maxStart, g.origStart + (frame - g.anchorFrame)));
        if (nextStart !== g.start) {
          g.start = nextStart;
          g.end = nextStart + len;
          this.cb.onStateChanged();
        }
      } else if (g.edge === "start") {
        const next = Math.min(frame, g.end);
        if (next !== g.start) {
          g.start = next;
          this.cb.onStateChanged();
        }
      } else {
        const next = Math.max(frame, g.start);
        if (next !== g.end) {
          g.end = next;
          this.cb.onStateChanged();
        }
      }
      this.cb.onEnsureFrameVisible(frame);
      return;
    }

    if (g.kind === "drag-audio") {
      e.preventDefault();
      const delta = Math.round((e.clientX - g.startX) / Math.max(1, this.cb.frameCellWidth()));
      const min = -(g.durationFrames - 1);
      const max = Math.max(0, this.cb.duration() - 1);
      const next = Math.max(min, Math.min(max, g.origin + delta));
      if (next !== g.startFrame) {
        g.startFrame = next;
        this.cb.onStateChanged();
      }
      return;
    }

    if (g.kind === "minimap") {
      e.preventDefault();
      const dFrac = (e.clientX - g.startX) / g.barWidth;
      const minSpan = 0.025;
      if (g.mode === "pan") {
        const span = g.initEndFrac - g.initStartFrac;
        const start = Math.max(0, Math.min(1 - span, g.initStartFrac + dFrac));
        this.cb.onMinimapFractions(start, start + span);
      } else if (g.mode === "resize-start") {
        const start = Math.max(0, Math.min(g.initEndFrac - minSpan, g.initStartFrac + dFrac));
        this.cb.onMinimapFractions(start, g.initEndFrac);
      } else {
        const end = Math.min(1, Math.max(g.initStartFrac + minSpan, g.initEndFrac + dFrac));
        this.cb.onMinimapFractions(g.initStartFrac, end);
      }
    }
  };

  private readonly onUp = (e: PointerEvent) => {
    const g = this.gesture;
    if (g.kind === "idle" || e.pointerId !== g.pointerId) return;
    this.clearLongPress();
    this.unbind();
    this.gesture = { kind: "idle" };

    if (g.kind === "track-pending") {
      if (g.hitCel && !g.locked) {
        this.cb.onCelTap(g.hitCel, g.anchorFrame, g.additive);
      } else {
        this.cb.onEmptyTrackTap(g.layerId, g.anchorFrame, g.locked);
      }
    } else if (g.kind === "tag-pending") {
      this.cb.onTagTap(g.tagId);
    } else if (g.kind === "marquee") {
      const rect: MarqueeRect = {
        startFrame: Math.min(g.anchorFrame, g.currentFrame),
        endFrame: Math.max(g.anchorFrame, g.currentFrame),
        startLayerIdx: Math.min(g.anchorLayerIndex, g.currentLayerIndex),
        endLayerIdx: Math.max(g.anchorLayerIndex, g.currentLayerIndex),
      };
      this.cb.onMarqueeCommit(rect, g.additive);
    } else if (g.kind === "move-frames") {
      this.cb.onMoveCommit(
        g.duplicate ? "duplicate" : "move",
        g.layerIds,
        g.sourceStart,
        g.sourceEnd,
        g.delta,
      );
    } else if (g.kind === "resize-hold") {
      const delta = g.previewEnd - g.origEnd;
      if (delta !== 0) {
        this.cb.onHoldResizeCommit(g.targets, delta);
      }
    } else if (g.kind === "resize-tag") {
      if (g.start !== g.origStart || g.end !== g.origEnd) {
        this.cb.onTagResizeCommit(g.tagId, g.start, g.end);
      }
    } else if (g.kind === "drag-audio") {
      if (g.startFrame !== g.origin) {
        this.cb.onAudioCommit(g.layerId, g.startFrame);
      }
    }

    this.cb.onStateChanged();
  };

  private readonly onCancel = (e: PointerEvent) => {
    if (this.gesture.kind === "idle" || e.pointerId !== this.gesture.pointerId) return;
    this.cancel();
  };
}
