import { html, nothing, type TemplateResult } from "lit";
import { assetCache } from "../../../document/assets";
import { TWEEN_EASE_LABEL } from "../../../document/keyframes";
import type { LayerKind } from "../../../state";
import { clampFrameMoveDelta } from "./helpers";
import { computeCelRenderItems, computeGhostItems } from "./model";
import type {
  CelRef,
  HoldResizePreview,
  LayersFrameSelection,
  MovePreview,
  TimelineSpanKeyframe,
  ZoomTier,
} from "./types";

export interface CelTrackCallbacks {
  onTrackPointerDown(layerId: string, e: PointerEvent): void;
  onTrackContextMenu(layerId: string, e: MouseEvent): void;
  onTrackDoubleClick(layerId: string, e: MouseEvent): void;
  onTrimHandleDown(layerId: string, keyframeStart: number, origEnd: number, e: PointerEvent): void;
  onGotoMarkerClick(layerId: string, frame: number, e: Event): void;
  onAudioClipDown(layerId: string, startFrame: number, durationFrames: number, e: PointerEvent): void;
}

export function renderCelTrack(params: {
  layerId: string;
  layerKind: LayerKind;
  keyframes: TimelineSpanKeyframe[];
  gotos: Array<{ frame: number; label: string }>;
  duration: number;
  frameCellW: number;
  zoomTier: ZoomTier;
  locked: boolean;
  selectedCels: readonly CelRef[];
  emfRange: LayersFrameSelection | null;
  holdResize: HoldResizePreview | null;
  movePreview: MovePreview | null;
  activeGotoFrame: number | null;
  cb: CelTrackCallbacks;
}): TemplateResult {
  const {
    layerId,
    layerKind,
    keyframes,
    gotos,
    duration,
    frameCellW,
    zoomTier,
    locked,
    selectedCels,
    emfRange,
    holdResize,
    movePreview,
    activeGotoFrame,
    cb,
  } = params;

  const cels = computeCelRenderItems({
    layerId,
    keyframes,
    duration,
    frameCellW,
    locked,
    selectedCels,
    holdResize,
    movePreview,
  });

  const moveActive =
    movePreview !== null &&
    movePreview.delta !== 0 &&
    movePreview.layerIds.includes(layerId);
  const clampedDelta = moveActive && movePreview
    ? clampFrameMoveDelta(
        movePreview.delta,
        movePreview.sourceStart,
        movePreview.sourceEnd,
        duration,
      )
    : 0;
  const isDuplicating =
    moveActive && movePreview?.kind === "duplicate" && clampedDelta !== 0;

  const ghosts =
    moveActive && movePreview && clampedDelta !== 0
      ? computeGhostItems(
          keyframes,
          movePreview.sourceStart,
          movePreview.sourceEnd,
          clampedDelta,
          duration,
        )
      : [];

  const emfHere =
    emfRange !== null && emfRange.layerIds.includes(layerId) ? emfRange : null;

  return html`
    <div
      class="cel-track tier-${zoomTier} ${locked ? "locked" : ""}"
      style="--n: ${duration}"
      @pointerdown=${(e: PointerEvent) => cb.onTrackPointerDown(layerId, e)}
      @contextmenu=${(e: MouseEvent) => cb.onTrackContextMenu(layerId, e)}
      @dblclick=${(e: MouseEvent) => cb.onTrackDoubleClick(layerId, e)}
    >
      ${cels.map((cel) => {
        const tweenClass = cel.tween
          ? cel.tween.active
            ? "cel-block--tween"
            : "cel-block--tween-broken"
          : "";
        const title = cel.tween
          ? `Frames ${cel.start + 1}–${cel.end + 1} · Tween (${TWEEN_EASE_LABEL[cel.tween.ease]})`
          : cel.len > 1
            ? `Frames ${cel.start + 1}–${cel.end + 1} (${cel.len}f)`
            : `Frame ${cel.start + 1}`;
        const pixelW = cel.len * frameCellW;
        const showHoverTrim = !locked && !cel.blank && !cel.showTrimHandle && pixelW >= 14;
        return html`
          <div
            class="cel-block ${cel.blank ? "cel-block--blank" : "cel-block--filled"} ${tweenClass} ${cel.selected ? "selected" : ""} ${cel.leaving ? "leaving" : ""} ${cel.resizing ? "resizing" : ""}"
            style="--f: ${cel.start}; --len: ${cel.len}"
            title=${title}
          >
            ${zoomTier === "micro"
              ? html`<span class="cel-dot ${cel.blank ? "blank" : ""}"></span>`
              : nothing}
            ${cel.tween && cel.len > 1 && zoomTier !== "macro"
              ? html`<span class="cel-tween-line" aria-hidden="true"></span>`
              : nothing}
            ${cel.showTrimHandle
              ? html`<button
                  type="button"
                  class="cel-trim-handle ${cel.resizing ? "active" : ""}"
                  title="Drag to resize hold (ripple-pushes later keys)"
                  aria-label="Resize keyframe hold"
                  @pointerdown=${(e: PointerEvent) => {
                    e.stopPropagation();
                    cb.onTrimHandleDown(layerId, cel.keyframeStart, cel.end, e);
                  }}
                  @click=${(e: Event) => e.stopPropagation()}
                ></button>`
              : showHoverTrim
                ? html`<button
                    type="button"
                    class="cel-hover-trim"
                    title="Drag edge to resize hold (ripple-pushes later keys)"
                    aria-label="Resize keyframe hold"
                    @pointerdown=${(e: PointerEvent) => {
                      e.stopPropagation();
                      cb.onTrimHandleDown(layerId, cel.keyframeStart, cel.end, e);
                    }}
                    @click=${(e: Event) => e.stopPropagation()}
                  ></button>`
                : nothing}
          </div>
        `;
      })}

      ${ghosts.length > 0
        ? html`
            <div class="cel-ghost-layer">
              ${ghosts.map(
                (g) => html`
                  <div
                    class="cel-block cel-ghost ${g.blank ? "cel-block--blank" : "cel-block--filled"} ${isDuplicating ? "duplicating" : ""}"
                    style="--f: ${g.start}; --len: ${g.len}"
                  ></div>
                `,
              )}
            </div>
          `
        : nothing}

      ${emfHere
        ? html`
            <div
              class="emf-range-band"
              style="--f: ${emfHere.start}; --len: ${Math.max(1, emfHere.end - emfHere.start + 1)}"
            ></div>
          `
        : nothing}

      ${layerKind === "symbol" && gotos.length > 0
        ? html`
            <div class="goto-overlay">
              ${gotos.map(
                (m) => html`
                  <button
                    type="button"
                    class="goto-marker ${activeGotoFrame === m.frame ? "on" : ""}"
                    style="--f: ${m.frame}"
                    data-frame=${m.frame}
                    data-popover-trigger
                    title=${`Frame ${m.frame + 1} · Goto ${m.label}`}
                    @pointerdown=${(e: Event) => e.stopPropagation()}
                    @click=${(e: Event) => {
                      e.stopPropagation();
                      cb.onGotoMarkerClick(layerId, m.frame, e);
                    }}
                  ></button>
                `,
              )}
            </div>
          `
        : nothing}
    </div>
  `;
}

export function renderAudioTrack(params: {
  layerId: string;
  duration: number;
  audio?: { assetId: string; startFrame: number; durationFrames: number };
  dragStartFrame: number | null;
  cb: CelTrackCallbacks;
}): TemplateResult {
  const { layerId, duration, audio, dragStartFrame, cb } = params;
  const startFrame = dragStartFrame ?? audio?.startFrame ?? 0;
  const len = Math.max(1, audio?.durationFrames ?? 1);
  const peaks = audio?.assetId ? assetCache.getAudio(audio.assetId)?.peaks : null;

  return html`
    <div class="cel-track audio-track" style="--n: ${duration}">
      ${audio
        ? html`
            <div
              class="audio-clip"
              style="--f: ${startFrame}; --len: ${len}"
              title="Drag to move audio clip"
              @pointerdown=${(e: PointerEvent) => {
                e.stopPropagation();
                cb.onAudioClipDown(layerId, startFrame, len, e);
              }}
            >
              ${peaks ? renderWaveform(peaks) : nothing}
            </div>
          `
        : nothing}
    </div>
  `;
}

function renderWaveform(peaks: Float32Array): TemplateResult {
  const buckets = peaks.length / 2;
  const w = 256;
  const h = 24;
  const mid = h / 2;
  let d = "";
  for (let i = 0; i < buckets; i++) {
    const x = (i / Math.max(1, buckets - 1)) * w;
    d += `M${x.toFixed(2)},${(mid + peaks[i * 2] * mid).toFixed(2)} L${x.toFixed(2)},${(mid + peaks[i * 2 + 1] * mid).toFixed(2)}`;
  }
  return html`<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
    <path d=${d}></path>
  </svg>`;
}
