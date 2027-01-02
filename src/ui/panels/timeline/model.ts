import type { FrameTag } from "../../../document/document";
import {
  clampFrameMoveDelta,
  clampFrameToDuration,
  keyframeSpanEnd,
} from "./helpers";
import type {
  CelRef,
  CelRenderItem,
  GhostCelItem,
  HoldResizePreview,
  LayersFrameSelection,
  MarqueeRect,
  MovePreview,
  ResizableSpan,
  RulerTick,
  TimelineSpanKeyframe,
  ZoomTier,
} from "./types";

export const MIN_FRAME_CELL_W = 1;
export const MAX_FRAME_CELL_W = 48;
export const DEFAULT_FRAME_CELL_W = 20;
export const EDIT_ZOOM_FRAME_CELL_W = 24;

/** Derive visual Level-of-Detail tier from pixels per frame. */
export function zoomTierForWidth(frameCellW: number): ZoomTier {
  if (frameCellW >= 14) return "micro";
  if (frameCellW >= 5) return "medium";
  return "macro";
}

/** Format a frame index as seconds or mm:ss for macro overview rulers. */
export function formatTimeLabel(frame: number, fps: number): string {
  const safeFps = Math.max(1, fps);
  const totalSec = frame / safeFps;
  if (totalSec < 60) {
    const rounded = Math.round(totalSec * 10) / 10;
    return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = Math.floor(totalSec % 60);
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

/**
 * Compute ruler numbers for `[visibleStartFrame..visibleEndFrame]`.
 * Shows ALL consecutive frame numbers (1, 2, 3, 4...) whenever every frame
 * column fits its digits; when zoomed out further, groups evenly (5, 10, 15...
 * or 10, 20, 30...) without awkward 1, 2, 4, 6 jumps.
 */
export function computeRulerTicks(
  duration: number,
  frameCellW: number,
  _fps: number,
  visibleStartFrame = 0,
  visibleEndFrame = duration - 1,
): RulerTick[] {
  const safeDuration = Math.max(1, duration);
  const safeW = Math.max(0.5, frameCellW);
  const start = Math.max(0, Math.floor(visibleStartFrame));
  const end = Math.min(safeDuration - 1, Math.ceil(visibleEndFrame));

  const maxDigits = String(end + 1).length;
  const minCellWForAllNumbers = maxDigits <= 2 ? 14 : maxDigits === 3 ? 20 : 26;

  // Room for every number -> show 1, 2, 3, 4, 5...
  if (safeW >= minCellWForAllNumbers) {
    const ticks: RulerTick[] = [];
    for (let f = start; f <= end; f++) {
      ticks.push({ frame: f, label: String(f + 1), major: true });
    }
    return ticks;
  }

  // Not enough space for all numbers -> group cleanly (5, 10, 15... or 10, 20, 30...).
  const minLabelPx = Math.max(26, maxDigits * 8 + 10);
  const minStep = Math.ceil(minLabelPx / safeW);
  const candidateSteps = [5, 10, 20, 25, 50, 100, 250, 500];
  let step = candidateSteps[candidateSteps.length - 1]!;
  for (const s of candidateSteps) {
    if (s >= minStep) {
      step = s;
      break;
    }
  }

  const ticks: RulerTick[] = [];
  if (start === 0 && step * safeW >= minLabelPx + 10) {
    ticks.push({ frame: 0, label: "1", major: true });
  }
  const firstFrame = Math.max(step - 1, Math.floor((start + 1) / step) * step - 1);
  for (let f = firstFrame; f <= end; f += step) {
    if (f < start || f === 0) continue;
    ticks.push({ frame: f, label: String(f + 1), major: true });
  }
  return ticks;
}

/** Find ANY keyframe (filled or blank) whose span covers `frame`. */
export function findCoveringKeyframe(
  keyframes: TimelineSpanKeyframe[],
  frame: number,
  duration: number,
): { kf: TimelineSpanKeyframe; spanEnd: number } | null {
  for (const kf of keyframes) {
    const spanEnd = keyframeSpanEnd(kf, duration);
    if (kf.frame <= frame && spanEnd >= frame) {
      return { kf, spanEnd };
    }
  }
  return null;
}

/** Find the non-blank keyframe whose span covers `frame`. */
export function findCoveringSpan(
  keyframes: TimelineSpanKeyframe[],
  frame: number,
  duration: number,
): { kf: TimelineSpanKeyframe; spanEnd: number } | null {
  const hit = findCoveringKeyframe(keyframes, frame, duration);
  if (!hit || hit.kf.blank) return null;
  return hit;
}

export function celRefEquals(a: CelRef, b: CelRef): boolean {
  return a.layerId === b.layerId && a.frame === b.frame;
}

export function hasCelRef(list: readonly CelRef[], ref: CelRef): boolean {
  return list.some((c) => celRefEquals(c, ref));
}

export function toggleCelSelection(list: readonly CelRef[], ref: CelRef): CelRef[] {
  if (hasCelRef(list, ref)) {
    return list.filter((c) => !celRefEquals(c, ref));
  }
  return [...list, ref];
}

/** Collect every cel (filled or blank) intersecting a transient marquee box. */
export function celsIntersectingMarquee(
  rect: MarqueeRect,
  displayLayerIds: readonly string[],
  keyframesByLayer: Map<string, TimelineSpanKeyframe[]>,
  isLocked: (layerId: string) => boolean,
  duration: number,
): CelRef[] {
  const lStart = Math.max(0, Math.min(rect.startLayerIdx, rect.endLayerIdx));
  const lEnd = Math.min(displayLayerIds.length - 1, Math.max(rect.startLayerIdx, rect.endLayerIdx));
  const fStart = Math.min(rect.startFrame, rect.endFrame);
  const fEnd = Math.max(rect.startFrame, rect.endFrame);
  const result: CelRef[] = [];

  for (let i = lStart; i <= lEnd; i++) {
    const layerId = displayLayerIds[i]!;
    if (isLocked(layerId)) continue;
    const kfs = keyframesByLayer.get(layerId) ?? [];
    for (const kf of kfs) {
      const spanEnd = keyframeSpanEnd(kf, duration);
      if (kf.frame <= fEnd && spanEnd >= fStart) {
        result.push({ layerId, frame: kf.frame });
      }
    }
  }
  return result;
}

/** Derive a bounding LayersFrameSelection from discrete selected cels. */
export function selectionBoundsFromCels(
  selectedCels: readonly CelRef[],
  keyframesByLayer: Map<string, TimelineSpanKeyframe[]>,
  duration: number,
): LayersFrameSelection | null {
  if (selectedCels.length === 0) return null;
  let start = Infinity;
  let end = -Infinity;
  const layerIdSet = new Set<string>();
  let anchorLayerId = selectedCels[0]!.layerId;

  for (const ref of selectedCels) {
    const kfs = keyframesByLayer.get(ref.layerId);
    const kf = kfs?.find((k) => k.frame === ref.frame);
    if (!kf) continue;
    const spanEnd = keyframeSpanEnd(kf, duration);
    if (kf.frame < start) start = kf.frame;
    if (spanEnd > end) end = spanEnd;
    layerIdSet.add(ref.layerId);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || layerIdSet.size === 0) {
    return null;
  }
  const layerIds = Array.from(layerIdSet);
  if (!layerIdSet.has(anchorLayerId)) anchorLayerId = layerIds[0]!;
  return { start, end, layerIds, anchorLayerId };
}

/** Convert a frame-range selection into discrete CelRefs (for external callers). */
export function celsFromFrameSelection(
  sel: LayersFrameSelection | null,
  keyframesByLayer: Map<string, TimelineSpanKeyframe[]>,
  isLocked: (layerId: string) => boolean,
  duration: number,
): CelRef[] {
  if (!sel) return [];
  const out: CelRef[] = [];
  for (const layerId of sel.layerIds) {
    if (isLocked(layerId)) continue;
    const kfs = keyframesByLayer.get(layerId) ?? [];
    for (const kf of kfs) {
      const spanEnd = keyframeSpanEnd(kf, duration);
      if (kf.frame <= sel.end && spanEnd >= sel.start) {
        out.push({ layerId, frame: kf.frame });
      }
    }
  }
  return out;
}

/** Shift all selected cel references by `delta` frames (clamped to timeline). */
export function shiftSelectedCels(
  selectedCels: readonly CelRef[],
  delta: number,
  duration: number,
): CelRef[] {
  return selectedCels.map((c) => ({
    layerId: c.layerId,
    frame: clampFrameToDuration(c.frame + delta, duration),
  }));
}

/** Drop any CelRefs whose layer is locked/deleted or whose keyframe no longer exists. */
export function pruneMissingCels(
  selectedCels: readonly CelRef[],
  keyframesByLayer: Map<string, TimelineSpanKeyframe[]>,
  isLocked: (layerId: string) => boolean,
): CelRef[] {
  if (selectedCels.length === 0) return [];
  const kept = selectedCels.filter((ref) => {
    if (isLocked(ref.layerId)) return false;
    const kfs = keyframesByLayer.get(ref.layerId);
    return !!kfs?.some((k) => k.frame === ref.frame);
  });
  return kept.length === selectedCels.length ? (selectedCels as CelRef[]) : kept;
}

/**
 * If exactly one non-blank cel on an unlocked layer is selected, return it
 * for hold resizing / stepping.
 */
export function findSingleResizableCel(
  selectedCels: readonly CelRef[],
  keyframesByLayer: Map<string, TimelineSpanKeyframe[]>,
  isLocked: (layerId: string) => boolean,
  duration: number,
): ResizableSpan | null {
  if (selectedCels.length !== 1) return null;
  const ref = selectedCels[0]!;
  if (isLocked(ref.layerId)) return null;
  const kfs = keyframesByLayer.get(ref.layerId);
  const kf = kfs?.find((k) => k.frame === ref.frame);
  if (!kf || kf.blank) return null;
  return { layerId: ref.layerId, kf, spanEnd: keyframeSpanEnd(kf, duration) };
}

/**
 * Compute pure render items for a layer's cel blocks, applying live
 * ripple-push hold resize preview and move-out fade state.
 */
export function computeCelRenderItems(params: {
  layerId: string;
  keyframes: TimelineSpanKeyframe[];
  duration: number;
  frameCellW: number;
  locked: boolean;
  selectedCels: readonly CelRef[];
  holdResize: HoldResizePreview | null;
  movePreview: MovePreview | null;
}): CelRenderItem[] {
  const {
    layerId,
    keyframes,
    duration,
    frameCellW,
    locked,
    selectedCels,
    holdResize,
    movePreview,
  } = params;

  const isMovingThisLayer =
    movePreview !== null &&
    movePreview.kind === "move" &&
    movePreview.delta !== 0 &&
    movePreview.layerIds.includes(layerId);

  // Multi-cel collision-only live preview: mirrors DocumentManager.resizeKeyframesHoldDelta
  // exactly so dragging any selected cel's trim handle previews all selected cels at once.
  const previewStart = new Map<number, number>();
  const previewEnd = new Map<number, number>();
  const resizingSet = new Set<number>();

  if (holdResize && holdResize.delta !== 0) {
    const layerTargets = holdResize.targets
      .filter((t) => t.layerId === layerId)
      .map((t) => t.frame);
    if (layerTargets.length > 0) {
      const targetSet = new Set(layerTargets);
      const sim = keyframes.map((kf) => ({
        origFrame: kf.frame,
        blank: kf.blank,
        start: kf.frame,
        end: keyframeSpanEnd(kf, duration),
      }));

      for (let i = 0; i < sim.length; i++) {
        const cur = sim[i]!;
        if (!targetSet.has(cur.origFrame) || cur.blank) continue;
        resizingSet.add(cur.origFrame);
        const oldEnd = cur.end;
        const nextEnd = Math.max(cur.start, Math.min(9998, oldEnd + holdResize.delta));
        cur.end = nextEnd;
        if (nextEnd > oldEnd) {
          let prevEnd = nextEnd;
          for (let j = i + 1; j < sim.length; j++) {
            const later = sim[j]!;
            if (later.start <= prevEnd) {
              const push = prevEnd + 1 - later.start;
              later.start += push;
              later.end += push;
              prevEnd = later.end;
            } else {
              break;
            }
          }
        }
      }

      for (const s of sim) {
        previewStart.set(s.origFrame, s.start);
        previewEnd.set(s.origFrame, s.end);
      }
    }
  }

  return keyframes.map((kf) => {
    const baseEnd = keyframeSpanEnd(kf, duration);
    const start = previewStart.get(kf.frame) ?? kf.frame;
    const end = previewEnd.get(kf.frame) ?? baseEnd;
    const len = Math.max(1, end - start + 1);
    const leaving =
      isMovingThisLayer &&
      movePreview !== null &&
      kf.frame <= movePreview.sourceEnd &&
      baseEnd >= movePreview.sourceStart;
    const selected = selectedCels.some(
      (c) => c.layerId === layerId && c.frame === kf.frame,
    );
    const pixelWidth = len * frameCellW;
    // Internal trim handle appears on any selected non-blank cel >= 22px wide.
    const showTrimHandle =
      !locked &&
      selected &&
      !kf.blank &&
      !isMovingThisLayer &&
      pixelWidth >= 22;

    return {
      keyframeStart: kf.frame,
      start,
      end,
      len,
      blank: kf.blank,
      tween: kf.tween,
      leaving,
      resizing: resizingSet.has(kf.frame),
      selected,
      showTrimHandle,
    };
  });
}

/** Compute ghost cel blocks for live move or duplicate drag preview. */
export function computeGhostItems(
  keyframes: TimelineSpanKeyframe[],
  sourceStart: number,
  sourceEnd: number,
  delta: number,
  duration: number,
): GhostCelItem[] {
  if (delta === 0) return [];
  const clampedDelta = clampFrameMoveDelta(delta, sourceStart, sourceEnd, duration);
  if (clampedDelta === 0) return [];

  const ghosts: GhostCelItem[] = [];
  for (const kf of keyframes) {
    const spanEnd = keyframeSpanEnd(kf, duration);
    const from = Math.max(kf.frame, sourceStart);
    const to = Math.min(spanEnd, sourceEnd);
    if (to < from) continue;
    const shiftedFrom = clampFrameToDuration(from + clampedDelta, duration);
    const shiftedTo = clampFrameToDuration(to + clampedDelta, duration);
    if (shiftedTo < shiftedFrom) continue;
    ghosts.push({
      start: shiftedFrom,
      len: shiftedTo - shiftedFrom + 1,
      blank: kf.blank,
      tween: kf.tween,
    });
  }
  return ghosts;
}

/** Default untagged span starting at `currentFrame` (up to 3 frames). */
export function defaultTagRangeFromFrame(
  currentFrame: number,
  duration: number,
  tags: FrameTag[],
): { start: number; end: number } | null {
  const start = clampFrameToDuration(currentFrame, duration);
  const last = Math.max(0, duration - 1);
  if (tags.some((t) => t.start <= start && start <= t.end)) return null;
  let end = Math.min(start + 2, last);
  for (const t of tags) {
    if (t.start > start && t.start <= end) {
      end = t.start - 1;
    }
  }
  if (end < start) return null;
  return { start, end };
}
