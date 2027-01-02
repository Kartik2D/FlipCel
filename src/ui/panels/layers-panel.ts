import { html, css, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import {
  layerStore,
  generateLayerId,
  STAGE_LAYER_ID,
  StoreController,
  isLayerEffectivelyVisible,
  autoHoldStore,
  editContextStore,
  symbolLibraryStore,
  type LayerKind,
} from "../../state";
import {
  applyFrameTagResize,
  timelineStore,
  type FrameTag,
} from "../../document/document";
import { assetStatusStore, pickMediaFile } from "../../document/assets";
import { FloatingPanel } from "../primitives/floating-panel";
import type { FlipCelSlider } from "../primitives/slider";
import { phosphorIcon } from "../icons/phosphor";
import { TWEEN_EASE_LABEL, TWEEN_EASES, type TweenEase } from "../../document/keyframes";
import type { GotoTarget, SymbolPlayMode } from "../../document/symbols";
import {
  eventHasModifier,
  getModifierBinding,
} from "../../input/shortcuts";
import { timelinePanelStyles } from "./timeline/styles";
import {
  clampFrameToDuration,
  layerActionDetail,
  normalizeLayersFrameSelection,
} from "./timeline/helpers";
import {
  celsFromFrameSelection,
  celsIntersectingMarquee,
  computeRulerTicks,
  defaultTagRangeFromFrame,
  findCoveringKeyframe,
  findCoveringSpan,
  findSingleResizableCel,
  hasCelRef,
  MAX_FRAME_CELL_W,
  MIN_FRAME_CELL_W,
  pruneMissingCels,
  selectionBoundsFromCels,
  toggleCelSelection,
} from "./timeline/model";
import { TimelinePopoverController } from "./timeline/popover-controller";
import { TimelineViewportController } from "./timeline/viewport-controller";
import { TimelineGestureController } from "./timeline/gesture-controller";
import { renderAudioTrack, renderCelTrack, type CelTrackCallbacks } from "./timeline/cel-track";
import { renderLayerRow, type LayerRowCallbacks } from "./timeline/layer-row";
import { renderContextToolbar, type ContextToolbarCallbacks } from "./timeline/context-toolbar";
import type {
  CelRef,
  FrameSelectionInput,
  LayersFrameSelection,
  TimelineSpanKeyframe,
} from "./timeline/types";

// ============================================================
// Layers & Timeline Panel (Thin Shell Composing timeline/*)
// ============================================================

@customElement("flipcel-layers-panel")
export class FlipCelLayersPanel extends FloatingPanel {
  @property({ type: Boolean, reflect: true }) override masonry = false;
  override scrollableMinBounds = true;

  private layers = new StoreController(this, layerStore);
  private timeline = new StoreController(this, timelineStore);
  private symbolContext = new StoreController(this, editContextStore);
  private symbols = new StoreController(this, symbolLibraryStore);
  private assetStatus = new StoreController(this, assetStatusStore);

  @state() private selectedCels: CelRef[] = [];
  @state() private emfRange: LayersFrameSelection | null = null;
  @state() private editingLayerId: string | null = null;
  @state() private editingName = "";
  @state() private selectedTagId: string | null = null;
  @state() private selectedTagName = "";
  @state() private viewportTick = 0;

  private lastSeenFrame = -1;
  private framesResizeObserver: ResizeObserver | null = null;
  private rowDrag: {
    pointerId: number;
    fromIndex: number;
    toIndex: number;
    startY: number;
    active: boolean;
    el: HTMLElement;
  } | null = null;
  private suppressRowClick = false;

  private readonly popovers = new TimelinePopoverController(() => this.requestUpdate());

  private readonly viewport = new TimelineViewportController({
    getFramesViewport: () => this.renderRoot.querySelector<HTMLElement>(".frames-viewport"),
    getLayerScroll: () => this.renderRoot.querySelector<HTMLElement>(".layer-scroll"),
    getDuration: () => Math.max(1, this.timeline.value.duration),
    getCurrentFrame: () => this.timeline.value.currentFrame,
    setCssFrameWidth: (px) => {
      this.style.setProperty("--frame-cell-w", `${px}px`);
    },
    onViewportChanged: () => {
      this.syncRulerScroll();
      this.viewportTick++;
      this.requestUpdate();
    },
  });

  private readonly gestures = new TimelineGestureController({
    frameFromClientX: (clientX, clamp = true) => this.frameFromClientX(clientX, clamp),
    layerIndexFromClientY: (clientY) => this.layerIndexFromClientY(clientY),
    frameCellWidth: () => this.viewport.frameCellW,
    duration: () => Math.max(1, this.timeline.value.duration),
    displayLayerIds: () => this.displayLayerIds(),
    getSelectionBounds: () => this.getFrameSelection(),
    onScrubFrame: (frame) => {
      if (frame !== this.timeline.value.currentFrame) {
        this.emit("frame-select", { frame, navigateOnly: true });
      }
    },
    onPanDelta: (dx, dy) => {
      if (this.viewport.applyScroll(dx, dy)) {
        this.syncRulerScroll();
        this.viewportTick++;
      }
    },
    onCelTap: (cel, clickedFrame, additive) => {
      this.selectedTagId = null;
      this.selectedCels = additive ? toggleCelSelection(this.selectedCels, cel) : [cel];
      this.emit("frame-select", {
        frame: clickedFrame,
        layerId: cel.layerId,
        navigateOnly: true,
      });
      this.syncEmfToSelection();
    },
    onEmptyTrackTap: (layerId, frame, locked) => {
      this.selectedTagId = null;
      // Logic Pro rule: clicking empty track space deselects all cels cleanly!
      if (this.selectedCels.length > 0) {
        this.selectedCels = [];
      }
      this.emit("frame-select", {
        frame,
        layerId: locked ? undefined : layerId,
        navigateOnly: true,
      });
    },
    onTagTap: (tagId) => {
      if (this.selectedTagId === tagId) {
        this.selectedTagId = null;
        return;
      }
      const tag = this.timeline.value.tags.find((x) => x.id === tagId);
      if (!tag) return;
      this.selectedTagId = tag.id;
      this.selectedTagName = tag.name;
    },
    onMarqueeCommit: (rect, additive) => {
      this.selectedTagId = null;
      const hits = celsIntersectingMarquee(
        rect,
        this.displayLayerIds(),
        this.keyframesByLayerMap(),
        (id) => this.isLayerLocked(id),
        this.timeline.value.duration,
      );
      if (additive) {
        const merged = [...this.selectedCels];
        for (const h of hits) {
          if (!hasCelRef(merged, h)) merged.push(h);
        }
        this.selectedCels = merged;
      } else {
        this.selectedCels = hits;
      }
      this.syncEmfToSelection();
    },
    onMoveStart: (kind, layerIds, start, end) => {
      this.emit(
        kind === "duplicate" ? "frames-duplicate-drag-start" : "frames-move-drag-start",
        { layerIds, start, end },
      );
    },
    onMoveCommit: (kind, layerIds, start, end, delta) => {
      if (delta === 0) return;
      if (kind === "duplicate") {
        this.emit("frames-duplicate-drag-end", { layerIds, start, end, delta });
        return;
      }
      this.emit("frames-move", { layerIds, start, end, delta });
    },
    onHoldResizeCommit: (targets, delta) => {
      this.emit("keyframes-hold-delta", { targets, delta });
    },
    onTagResizeCommit: (tagId, start, end) => {
      this.emit("tag-resize", { id: tagId, start, end });
    },
    onAudioCommit: (layerId, startFrame) => {
      this.emit("audio-clip-move", { layerId, startFrame });
    },
    onMinimapFractions: (startFrac, endFrac) => {
      this.viewport.setVisibleFractions(startFrac, endFrac);
    },
    onEnsureFrameVisible: (frame) => {
      this.viewport.ensureFrameVisible(frame);
      this.syncRulerScroll();
    },
    onStateChanged: () => this.requestUpdate(),
  });

  // ---- Public API (preserved for timeline-session & bootstrap) ---------

  setFrameSelection(
    sel: FrameSelectionInput | null,
    _options?: { openActions?: boolean },
  ) {
    const norm = normalizeLayersFrameSelection(sel);
    this.selectedCels = celsFromFrameSelection(
      norm,
      this.keyframesByLayerMap(),
      (id) => this.isLayerLocked(id),
      this.timeline.value.duration,
    );
    if (this.selectedCels.length > 0) this.selectedTagId = null;
  }

  getSelectedCels(): CelRef[] {
    return [...this.selectedCels];
  }

  setSelectedCels(cels: readonly CelRef[]) {
    this.selectedCels = cels.map((c) => ({ layerId: c.layerId, frame: c.frame }));
    if (this.selectedCels.length > 0) this.selectedTagId = null;
  }

  getFrameSelection(): LayersFrameSelection | null {
    return selectionBoundsFromCels(
      this.selectedCels,
      this.keyframesByLayerMap(),
      this.timeline.value.duration,
    );
  }

  consumeFrameSelection(): LayersFrameSelection | null {
    const sel = this.getFrameSelection();
    if (!sel) return null;
    this.clearFrameSelection();
    return sel;
  }

  /** Shift+Z macro <-> micro zoom toggle. */
  toggleFitZoom() {
    this.viewport.toggleFitZoom();
  }

  protected override usesFaceScrollbar(): boolean {
    return false;
  }

  static styles = css`
    ${FloatingPanel.styles}
    ${timelinePanelStyles}

    :host {
      --panel-width: 520px;
    }

    .block {
      height: 100%;
      min-height: 0;
    }

    .panel-body > .face {
      display: flex;
      flex-direction: column;
      height: 100%;
      overflow: hidden;
    }

    .panel-form {
      flex: 1 1 auto;
      height: auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
    }

    .panel-footer {
      height: auto;
      min-height: 26px;
      max-height: none;
      padding: 3px var(--flipcel-block-face-padding, 6px) 5px;
      align-items: center;
    }

    .panel-footer-content {
      flex: 1 1 auto;
      max-width: none;
      justify-content: flex-start;
      align-items: center;
      gap: 6px;
      width: 100%;
      pointer-events: none;
    }

    .panel-footer-content > * {
      pointer-events: auto;
    }

    .frame-scale-control {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex: 0 0 auto;
      width: var(--layers-side-width);
      min-width: 0;
      box-sizing: border-box;
      color: var(--flipcel-text-muted, #9a9a9a);
    }

    .frame-scale-fit-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      width: 20px;
      height: 18px;
      padding: 0;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: inherit;
      opacity: 0.8;
      cursor: pointer;
    }

    .frame-scale-fit-btn:hover {
      opacity: 1;
      background: color-mix(in srgb, var(--flipcel-text-primary, #fff) 12%, transparent);
    }

    .frame-scale-slider {
      flex: 1 1 auto;
      min-width: 0;
      --slider-h: 10px;
      --slider-radius: 999px;
    }

    /* Layer rows */
    .layer-list {
      display: flex;
      flex-direction: column;
      gap: 3px;
      flex: 0 0 auto;
      margin: 0;
      min-width: 0;
    }

    .layer-item {
      display: grid;
      grid-template-columns: 18px minmax(0, 1fr) auto;
      align-items: center;
      gap: 4px;
      height: var(--layers-row-size);
      min-width: 0;
      cursor: pointer;
      color: var(--block-border, var(--flipcel-panel-border));
    }

    .layer-item.hidden .layer-name {
      opacity: 0.45;
    }

    .layer-item.symbol-layer {
      border-radius: 6px;
      background: color-mix(in srgb, var(--flipcel-symbol-accent, #6b5cff) 14%, transparent);
      box-shadow: inset 3px 0 0 var(--flipcel-symbol-accent, #6b5cff);
    }

    .layer-item.dragging {
      position: relative;
      z-index: 5;
      cursor: grabbing;
      filter: brightness(0.96);
      box-shadow: var(--flipcel-shadow-soft, 0 6px 18px rgba(0, 0, 0, 0.2));
    }

    .layer-list.reordering .layer-item:not(.dragging) {
      transition: transform 120ms ease;
    }

    .layer-row-controls {
      display: flex;
      align-items: stretch;
      gap: 2px;
      height: 100%;
    }

    .layer-control,
    .layer-name-cell {
      display: flex;
      align-items: center;
      justify-content: center;
      min-width: 0;
      height: 100%;
      border-radius: 5px;
      background: var(--block-depth-color, var(--flipcel-panel-depth));
      color: var(--block-border, var(--flipcel-panel-border));
    }

    .layer-control {
      width: var(--layers-control-size);
      padding: 0;
      border: none;
      cursor: pointer;
    }

    .layer-drag-handle {
      width: 100%;
      cursor: grab;
      touch-action: none;
    }

    .layer-name-cell {
      justify-content: flex-start;
      padding: 0 7px;
      overflow: hidden;
    }

    .layer-item.active .layer-name-cell {
      background: var(--flipcel-accent, #5a74d8);
      color: var(--flipcel-accent-contrast, #ffffff);
    }

    .layer-name-read {
      display: flex;
      align-items: center;
      gap: 4px;
      flex: 1;
      min-width: 0;
    }

    .layer-name {
      flex: 1;
      font-weight: 500;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }

    .layer-name-input {
      flex: 1;
      min-width: 0;
      font: inherit;
      color: inherit;
      background: color-mix(in srgb, var(--flipcel-panel-surface) 55%, transparent);
      border: 1px solid color-mix(in srgb, currentColor 32%, transparent);
      border-radius: 4px;
      padding: 1px 5px;
    }

    .symbol-badge {
      display: inline-flex;
      color: var(--flipcel-symbol-accent, #6b5cff);
    }

    .lock-btn.on,
    .fx-btn.has-fx {
      background: var(--flipcel-accent-muted, rgba(90, 116, 216, 0.35));
      color: var(--flipcel-text-primary, #f0f0f0);
    }

    .fx-btn {
      font-size: 9px;
      font-weight: 700;
    }

    .visibility-btn.dim {
      color: color-mix(in srgb, var(--flipcel-text-muted, #999) 45%, transparent);
    }

    .layer-control svg {
      display: block;
    }

    .layer-control:hover:not(:disabled) {
      filter: brightness(1.18);
    }
  `;

  // ---- Lifecycle -------------------------------------------------------

  private readonly onOutsidePointerDown = (e: PointerEvent) => {
    this.popovers.handleOutsidePointerDown(e);
  };

  override connectedCallback() {
    super.connectedCallback();
    this.style.setProperty("--frame-cell-w", `${this.viewport.frameCellW}px`);
    window.addEventListener("pointerdown", this.onOutsidePointerDown, true);
  }

  override disconnectedCallback() {
    this.framesResizeObserver?.disconnect();
    this.framesResizeObserver = null;
    this.gestures.destroy();
    this.cancelRowDrag();
    window.removeEventListener("pointerdown", this.onOutsidePointerDown, true);
    super.disconnectedCallback();
  }

  override firstUpdated() {
    const vp = this.renderRoot.querySelector<HTMLElement>(".frames-viewport");
    if (vp && typeof ResizeObserver !== "undefined") {
      this.framesResizeObserver = new ResizeObserver(() => {
        this.syncRulerScroll();
        this.viewportTick++;
      });
      this.framesResizeObserver.observe(vp);
    }
    this.syncRulerScroll();
  }

  override updated(changed: Map<string, unknown>) {
    super.updated(changed);
    this.pruneLockedFromFrameSelection();

    const frame = this.timeline.value.currentFrame;
    if (frame !== this.lastSeenFrame) {
      this.lastSeenFrame = frame;
      if (this.gestures.gesture.kind !== "scrub") {
        this.viewport.ensureFrameVisible(frame);
      }
    }
    this.syncRulerScroll();

    if (changed.has("editingLayerId") && this.editingLayerId) {
      void this.updateComplete.then(() => {
        const input = this.renderRoot.querySelector<HTMLInputElement>(
          `[data-layer-edit="${this.editingLayerId}"]`,
        );
        input?.focus();
        input?.select();
      });
    }
    if (changed.has("selectedTagId") && this.selectedTagId) {
      void this.updateComplete.then(() => {
        const input = this.renderRoot.querySelector<HTMLInputElement>(
          `[data-tag-edit="${this.selectedTagId}"]`,
        );
        input?.focus();
        input?.select();
      });
    }
    if (
      this.selectedTagId &&
      !this.timeline.value.tags.some((t) => t.id === this.selectedTagId)
    ) {
      this.selectedTagId = null;
    }
  }

  // ---- Helpers ---------------------------------------------------------

  private emit(name: string, detail?: unknown) {
    this.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
  }

  private inSymbol(): boolean {
    return !!this.symbolContext.value?.path.length;
  }

  private displayLayerIds(): string[] {
    return this.layers.value.layers
      .filter((l) => l.kind !== "stage")
      .reverse()
      .map((l) => l.id);
  }

  private isLayerLocked(layerId: string): boolean {
    return !!this.layers.value.layers.find((l) => l.id === layerId)?.locked;
  }

  private layerKindOf(layerId: string): LayerKind | undefined {
    return this.layers.value.layers.find((l) => l.id === layerId)?.kind;
  }

  private keyframesByLayerMap(): Map<string, TimelineSpanKeyframe[]> {
    return new Map(this.timeline.value.tracks.map((tr) => [tr.id, tr.keyframes]));
  }

  private frameFromClientX(clientX: number, clamp = true): number {
    const content = this.renderRoot.querySelector<HTMLElement>(".frames-content");
    const strip = this.renderRoot.querySelector<HTMLElement>(".timeline-strip");
    const vp = this.renderRoot.querySelector<HTMLElement>(".frames-viewport");
    let raw = 0;
    if (content) {
      const rect = content.getBoundingClientRect();
      raw = Math.floor((clientX - rect.left) / Math.max(0.5, this.viewport.frameCellW));
    } else if (strip) {
      const rect = strip.getBoundingClientRect();
      raw = Math.floor(
        (clientX - rect.left + (vp?.scrollLeft ?? 0)) / Math.max(0.5, this.viewport.frameCellW),
      );
    }
    return clamp ? clampFrameToDuration(raw, this.timeline.value.duration) : raw;
  }

  private layerIndexFromClientY(clientY: number): number {
    const rows = Array.from(this.renderRoot.querySelectorAll<HTMLElement>(".strip-row"));
    for (let i = 0; i < rows.length; i++) {
      if (clientY < rows[i]!.getBoundingClientRect().bottom) return i;
    }
    return Math.max(0, rows.length - 1);
  }

  private rowPitch(): number {
    const raw = getComputedStyle(this).getPropertyValue("--layers-row-size");
    const size = Number.parseFloat(raw);
    return (Number.isFinite(size) && size > 0 ? size : 28) + 3;
  }

  private syncRulerScroll() {
    const vp = this.renderRoot.querySelector<HTMLElement>(".frames-viewport");
    const scrollLeft = vp?.scrollLeft ?? 0;
    const ruler = this.renderRoot.querySelector<HTMLElement>(".strip-ruler-content");
    const tags = this.renderRoot.querySelector<HTMLElement>(".timeline-tags-content");
    const flag = this.renderRoot.querySelector<HTMLElement>(".strip-playhead");
    if (ruler) ruler.style.transform = `translateX(${-scrollLeft}px)`;
    if (tags) tags.style.transform = `translateX(${-scrollLeft}px)`;
    if (flag) {
      const x = (this.timeline.value.currentFrame + 0.5) * this.viewport.frameCellW - scrollLeft;
      flag.style.left = `${x}px`;
    }
  }

  private pruneLockedFromFrameSelection() {
    if (this.selectedCels.length > 0) {
      const pruned = pruneMissingCels(
        this.selectedCels,
        this.keyframesByLayerMap(),
        (id) => this.isLayerLocked(id),
      );
      if (pruned !== this.selectedCels) {
        this.selectedCels = pruned;
      }
    }
    if (!this.timeline.value.editMultipleFrames && this.emfRange !== null) {
      this.emfRange = null;
    }
  }

  private clearFrameSelection() {
    if (this.emfRange && this.timeline.value.editMultipleFrames) {
      this.emit("frames-edit-multiple", { ...layerActionDetail(this.emfRange), enabled: false });
    }
    this.selectedCels = [];
    this.emfRange = null;
    this.popovers.dismiss();
  }

  private syncEmfToSelection() {
    if (!this.timeline.value.editMultipleFrames) return;
    const sel = this.getFrameSelection();
    if (!sel) {
      this.emfRange = null;
      this.emit("frames-edit-multiple", { start: 0, end: 0, enabled: false });
      return;
    }
    this.emfRange = sel;
    this.emit("frames-edit-multiple", { ...layerActionDetail(sel), enabled: true });
  }

  // ---- Interactions ----------------------------------------------------

  private onLayersWheel = (e: WheelEvent) => {
    const vp = this.renderRoot.querySelector<HTMLElement>(".frames-viewport");
    const layerScroll = this.renderRoot.querySelector<HTMLElement>(".layer-scroll");
    if (!vp || !layerScroll) return;

    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.deltaMode === 1) { dx *= 16; dy *= 16; }
    else if (e.deltaMode === 2) { dx *= vp.clientWidth; dy *= layerScroll.clientHeight; }

    // Ctrl/Cmd + Wheel (and trackpad pinch): logarithmic cursor-anchored zoom!
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      const vpRect = vp.getBoundingClientRect();
      const offsetX = Math.max(0, Math.min(vpRect.width, e.clientX - vpRect.left));
      this.viewport.zoomAroundViewportX(Math.exp(-dy * 0.004), offsetX);
      return;
    }

    if (e.shiftKey && Math.abs(dy) >= Math.abs(dx)) {
      dx = dy;
      dy = 0;
    }
    if (this.viewport.applyScroll(dx, dy)) {
      e.preventDefault();
      e.stopPropagation();
      this.syncRulerScroll();
      this.viewportTick++;
    }
  };

  private onEmfToggle() {
    if (this.timeline.value.editMultipleFrames) {
      const range = this.emfRange ?? this.getFrameSelection();
      this.emfRange = null;
      this.emit("frames-edit-multiple", {
        ...(range ? layerActionDetail(range) : { start: 0, end: 0 }),
        enabled: false,
      });
      return;
    }
    let range = this.getFrameSelection();
    if (!range) {
      const { layers, activeLayerId } = this.layers.value;
      const vectorIds = layers
        .filter((l) => l.kind === "regular" && !l.locked && l.visible)
        .reverse()
        .map((l) => l.id);
      if (vectorIds.length === 0) return;
      const layerIds = activeLayerId && vectorIds.includes(activeLayerId) ? [activeLayerId] : vectorIds;
      const duration = Math.max(1, this.timeline.value.duration);
      const cur = clampFrameToDuration(this.timeline.value.currentFrame, duration);
      range = {
        layerIds,
        anchorLayerId: layerIds[0]!,
        start: duration <= 8 ? 0 : Math.max(0, cur - 2),
        end: duration <= 8 ? duration - 1 : Math.min(duration - 1, cur + 2),
      };
    }
    this.emfRange = range;
    this.emit("frames-edit-multiple", { ...layerActionDetail(range), enabled: true });
  }

  private onCreateTagClick() {
    const sel = this.getFrameSelection();
    if (sel) {
      this.emit("tag-add", { start: sel.start, end: sel.end });
      return;
    }
    const range = defaultTagRangeFromFrame(
      this.timeline.value.currentFrame,
      this.timeline.value.duration,
      this.timeline.value.tags,
    );
    if (range) this.emit("tag-add", range);
  }

  private stepSelectedHold(delta: number) {
    if (this.selectedCels.length === 0 || delta === 0) return;
    this.emit("keyframes-hold-delta", {
      targets: [...this.selectedCels],
      delta,
    });
  }

  // ---- Layer Actions & Drag-Reorder ------------------------------------

  private addLayer() {
    const nonStage = this.layers.value.layers.filter((l) => l.kind !== "stage");
    this.emit("layer-add", {
      id: generateLayerId(),
      name: `Layer ${nonStage.length + 1}`,
      kind: "regular",
    });
  }

  private async addAudioLayer() {
    const file = await pickMediaFile("audio/*");
    if (!file) return;
    const name = file.name.replace(/\.[^.]+$/, "").trim() || "Audio";
    this.emit("layer-add", { id: generateLayerId(), name, kind: "audio", file });
  }

  private async addImageLayer() {
    const file = await pickMediaFile("image/*");
    if (!file) return;
    const name = file.name.replace(/\.[^.]+$/, "").trim() || "Image";
    this.emit("layer-add", { id: generateLayerId(), name, kind: "image", file });
  }

  private deleteLayerById(layerId: string) {
    const nonStage = this.layers.value.layers.filter((l) => l.kind !== "stage");
    if (layerId === STAGE_LAYER_ID || nonStage.length <= 1) return;
    this.emit("layer-delete", layerId);
  }

  private layerRowEls(): HTMLElement[] {
    return Array.from(this.renderRoot.querySelectorAll<HTMLElement>(".layer-list .layer-item"));
  }

  private onRowDown = (index: number, e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const row = (e.currentTarget as HTMLElement).closest<HTMLElement>(".layer-item");
    if (!row) return;
    this.rowDrag = {
      pointerId: e.pointerId,
      fromIndex: index,
      toIndex: index,
      startY: e.clientY,
      active: false,
      el: row,
    };
    try { row.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  };

  private onRowMove = (e: PointerEvent) => {
    const drag = this.rowDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dy = e.clientY - drag.startY;
    if (!drag.active) {
      if (Math.abs(dy) < 4) return;
      drag.active = true;
      this.editingLayerId = null;
      drag.el.classList.add("dragging");
      drag.el.closest(".layer-list")?.classList.add("reordering");
    }
    e.preventDefault();
    const rows = this.layerRowEls();
    const pitch = this.rowPitch();
    drag.toIndex = Math.max(0, Math.min(rows.length - 1, drag.fromIndex + Math.round(dy / pitch)));
    rows.forEach((row, i) => {
      if (i === drag.fromIndex) row.style.transform = `translateY(${dy}px)`;
      else if (drag.fromIndex < drag.toIndex && i > drag.fromIndex && i <= drag.toIndex) row.style.transform = `translateY(${-pitch}px)`;
      else if (drag.fromIndex > drag.toIndex && i >= drag.toIndex && i < drag.fromIndex) row.style.transform = `translateY(${pitch}px)`;
      else row.style.transform = "";
    });
  };

  private onRowUp = (e: PointerEvent) => {
    const drag = this.rowDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const { active, fromIndex, toIndex } = drag;
    this.cancelRowDrag();
    if (!active) return;
    this.suppressRowClick = true;
    setTimeout(() => (this.suppressRowClick = false), 0);
    if (toIndex === fromIndex) return;
    const ids = this.displayLayerIds();
    const [moved] = ids.splice(fromIndex, 1);
    if (!moved) return;
    ids.splice(toIndex, 0, moved);
    this.emit("layer-reorder", { order: [...ids, STAGE_LAYER_ID], movedId: moved });
  };

  private cancelRowDrag = () => {
    const drag = this.rowDrag;
    if (!drag) return;
    this.rowDrag = null;
    drag.el.releasePointerCapture?.(drag.pointerId);
    drag.el.classList.remove("dragging");
    drag.el.closest(".layer-list")?.classList.remove("reordering");
    for (const row of this.layerRowEls()) row.style.transform = "";
  };

  // ---- Symbol Tween / Goto helpers -------------------------------------

  private coveringTween(layerId: string, frame: number) {
    const track = this.timeline.value.tracks.find((t) => t.id === layerId);
    return track?.keyframes.find((k) => k.frame <= frame && k.holdUntil >= frame)?.tween;
  }

  private gotoAt(layerId: string, frame: number) {
    return this.timeline.value.tracks.find((t) => t.id === layerId)?.gotos?.find((g) => g.frame === frame);
  }

  private symbolForLayer(layerId: string) {
    const sid = this.timeline.value.tracks.find((t) => t.id === layerId)?.symbolId;
    return sid ? this.symbols.value.symbols.find((s) => s.id === sid) ?? null : null;
  }

  private emitTween(layerId: string, frame: number, ease: TweenEase | null) {
    this.emit("keyframe-tween-set", { layerId, frame, tween: ease ? { ease } : null });
  }

  private emitGoto(layerId: string, frame: number, target: GotoTarget | null) {
    this.emit("goto-marker-set", { layerId, frame, target });
  }

  // ---- Footer (Frame Scale Slider + Horizontal Pan Scrollbar) ----------

  protected override renderPanelFooterContent() {
    void this.viewportTick;
    const { startFrac, endFrac } = this.viewport.getVisibleFractions();
    const leftPct = startFrac * 100;
    const widthPct = Math.max(4, (endFrac - startFrac) * 100);

    return html`
      <div class="frame-scale-control" data-interactive title="Frame view scale (Ctrl/Cmd+Wheel to zoom, Shift+Z to Fit)">
        <button
          type="button"
          class="frame-scale-fit-btn"
          title="Toggle Fit All Frames / Edit Zoom (Shift+Z)"
          aria-label="Toggle Fit All Frames or Edit Zoom"
          @click=${() => this.viewport.toggleFitZoom()}
        >${phosphorIcon("arrows-left-right", 12)}</button>
        <flipcel-slider
          compact
          class="frame-scale-slider"
          label="Frame view scale"
          .min=${MIN_FRAME_CELL_W}
          .max=${MAX_FRAME_CELL_W}
          .step=${0.5}
          .value=${this.viewport.frameCellW}
          @input=${(e: Event) => {
            const v = Number((e.currentTarget as FlipCelSlider).value);
            if (Number.isFinite(v)) this.viewport.setWidthFromSlider(v);
          }}
          @dblclick=${() => this.viewport.toggleFitZoom()}
        ></flipcel-slider>
      </div>
      <div
        class="view-range-bar"
        data-interactive
        title="Click track to jump view"
        @pointerdown=${(e: PointerEvent) => {
          if (e.button !== 0 && e.pointerType === "mouse") return;
          if ((e.target as HTMLElement | null)?.closest(".view-range-thumb")) return;
          e.preventDefault();
          e.stopPropagation();
          const bar = e.currentTarget as HTMLElement;
          const rect = bar.getBoundingClientRect();
          const clickFrac = (e.clientX - rect.left) / Math.max(1, rect.width);
          const span = endFrac - startFrac;
          const nextStart = Math.max(0, Math.min(1 - span, clickFrac - span / 2));
          this.viewport.setVisibleFractions(nextStart, nextStart + span);
        }}
      >
        <div
          class="view-range-thumb ${this.gestures.gesture.kind === "minimap" ? "dragging" : ""}"
          style="left: ${leftPct.toFixed(3)}%; width: ${widthPct.toFixed(3)}%"
          title="Drag to pan timeline view"
          @pointerdown=${(e: PointerEvent) => {
            if (e.button !== 0 && e.pointerType === "mouse") return;
            e.preventDefault();
            e.stopPropagation();
            const bar = this.renderRoot.querySelector<HTMLElement>(".view-range-bar");
            if (!bar) return;
            this.gestures.startMinimapDrag(
              "pan",
              bar.getBoundingClientRect().width,
              startFrac,
              endFrac,
              e,
            );
          }}
        ></div>
      </div>
    `;
  }

  // ---- Transient Menus (Single Unified Renderer) -----------------------

  private renderActivePopover() {
    const menu = this.popovers.active;
    if (!menu) return nothing;
    const t = this.timeline.value;

    if (menu.kind === "add-layer") {
      return html`
        <div class="tl-popover-menu" style="left:${menu.x}px;top:${menu.y}px" data-interactive @pointerdown=${(e: Event) => e.stopPropagation()}>
          <div class="tl-menu-shell"><div class="tl-menu-face">
            <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); this.addLayer(); }}>
              <span class="tl-menu-item-left">${phosphorIcon("plus", 13)}<span>Vector Layer</span></span>
            </button>
            ${this.inSymbol() ? nothing : html`
              <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); void this.addAudioLayer(); }}>
                <span class="tl-menu-item-left">${phosphorIcon("speaker-high", 13)}<span>Audio Layer…</span></span>
              </button>
            `}
            <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); void this.addImageLayer(); }}>
              <span class="tl-menu-item-left">${phosphorIcon("image-plus", 13)}<span>Image Layer…</span></span>
            </button>
          </div></div>
        </div>
      `;
    }

    if (menu.kind === "timeline-options") {
      return html`
        <div class="tl-popover-menu" style="left:${menu.x}px;top:${menu.y}px" data-interactive @pointerdown=${(e: Event) => e.stopPropagation()}>
          <div class="tl-menu-shell"><div class="tl-menu-face">
            <button type="button" class="tl-menu-item" @click=${() => { autoHoldStore.set(!autoHoldStore.get()); this.popovers.dismiss(); }}>
              <span class="tl-menu-item-left">Auto Hold</span>
              ${t.autoHold ? html`<span class="tl-menu-check">${phosphorIcon("check", 12)}</span>` : nothing}
            </button>
            <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); this.onCreateTagClick(); }}>
              <span class="tl-menu-item-left">${phosphorIcon("tag", 13)}<span>Create Frame Tag</span></span>
            </button>
            <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); this.viewport.toggleFitZoom(); }}>
              <span class="tl-menu-item-left">${phosphorIcon("arrows-left-right", 13)}<span>Fit / Edit Zoom</span></span>
            </button>
            <div class="tl-menu-divider"></div>
            <button type="button" class="tl-menu-item negative" @click=${() => {
              this.popovers.dismiss();
              const sel = this.getFrameSelection();
              this.clearFrameSelection();
              this.emit("keyframe-remove", sel ? { layerIds: sel.layerIds, start: sel.start, end: sel.end } : null);
            }}>
              <span class="tl-menu-item-left">${phosphorIcon("trash", 13)}<span>Clear Frames</span></span>
            </button>
          </div></div>
        </div>
      `;
    }

    if (menu.kind === "frame-overflow" || menu.kind === "frame-context") {
      const sel = this.getFrameSelection();
      if (!sel) return nothing;
      const len = sel.end - sel.start + 1;
      return html`
        <div class="tl-popover-menu" style="left:${menu.x}px;top:${menu.y}px" data-interactive @pointerdown=${(e: Event) => e.stopPropagation()}>
          <div class="tl-menu-shell"><div class="tl-menu-face">
            ${menu.kind === "frame-context" ? html`
              <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); this.emit("keyframe-add", { blank: false }); }}>
                <span class="tl-menu-item-left">${phosphorIcon("keyframe-add", 13)}<span>Insert Keyframe</span></span>
              </button>
              <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); this.emit("keyframe-add", { blank: true }); }}>
                <span class="tl-menu-item-left">${phosphorIcon("keyframe-blank", 13)}<span>Insert Blank</span></span>
              </button>
              <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); this.emit("frames-duplicate", layerActionDetail(sel)); }}>
                <span class="tl-menu-item-left">${phosphorIcon("copy", 13)}<span>Duplicate</span></span>
              </button>
              <div class="tl-menu-divider"></div>
            ` : nothing}
            <button type="button" class="tl-menu-item" ?disabled=${len < 2} @click=${() => { this.popovers.dismiss(); this.emit("frames-reverse", layerActionDetail(sel)); }}>
              <span class="tl-menu-item-left">Reverse Frames</span>
            </button>
            <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); this.onCreateTagClick(); }}>
              <span class="tl-menu-item-left">${phosphorIcon("tag", 13)}<span>Create Frame Tag</span></span>
            </button>
            <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); this.onEmfToggle(); }}>
              <span class="tl-menu-item-left">${phosphorIcon("edit-multiple-frames", 13)}<span>Edit Multiple Frames</span></span>
              ${t.editMultipleFrames ? html`<span class="tl-menu-check">${phosphorIcon("check", 12)}</span>` : nothing}
            </button>
            <div class="tl-menu-divider"></div>
            <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); this.emit("frames-to-symbol", layerActionDetail(sel)); }}>
              <span class="tl-menu-item-left">${phosphorIcon("symbol", 13)}<span>Convert to Symbol</span></span>
            </button>
            ${menu.kind === "frame-context" ? html`
              <div class="tl-menu-divider"></div>
              <button type="button" class="tl-menu-item negative" @click=${() => {
                this.popovers.dismiss();
                this.clearFrameSelection();
                this.emit("keyframe-remove", { layerIds: sel.layerIds, start: sel.start, end: sel.end });
              }}>
                <span class="tl-menu-item-left">${phosphorIcon("trash", 13)}<span>Delete Frames</span></span>
              </button>
            ` : nothing}
          </div></div>
        </div>
      `;
    }

    if (menu.kind === "layer-row") {
      const displayLayers = this.layers.value.layers.filter((l) => l.kind !== "stage").reverse();
      const idx = displayLayers.findIndex((l) => l.id === menu.layerId);
      if (idx < 0) return nothing;
      const layer = displayLayers[idx]!;
      const below = displayLayers[idx + 1];
      const canMergeDown = idx < displayLayers.length - 1 && layer.kind === "regular" && below?.kind === "regular";
      const canDelete = layer.id !== STAGE_LAYER_ID && displayLayers.length > 1;
      const track = t.tracks.find((tr) => tr.id === layer.id);
      const missingId = (track?.assetIds ?? []).find((id) => this.assetStatus.value[id] === "missing");
      return html`
        <div class="tl-popover-menu" style="left:${menu.x}px;top:${menu.y}px" data-interactive @pointerdown=${(e: Event) => e.stopPropagation()}>
          <div class="tl-menu-shell"><div class="tl-menu-face">
            <button type="button" class="tl-menu-item" @click=${() => { this.popovers.dismiss(); this.editingLayerId = layer.id; this.editingName = layer.name; }}>
              <span class="tl-menu-item-left">Rename</span>
            </button>
            ${layer.kind !== "audio" ? html`
              <button type="button" class="tl-menu-item" @click=${(e: Event) => {
                const anchor = menu.trigger ?? (e.currentTarget as HTMLElement);
                this.popovers.dismiss();
                this.emit("layer-fx-open", { layerId: layer.id, anchor });
              }}>
                <span class="tl-menu-item-left">Layer FX…</span>
                ${(layer.fxCount ?? 0) > 0 ? html`<span class="tl-menu-check">${layer.fxCount}</span>` : nothing}
              </button>
            ` : nothing}
            ${layer.kind === "symbol" && layer.symbolId ? html`
              <button type="button" class="tl-menu-item" @click=${() => { const sid = layer.symbolId!; this.popovers.dismiss(); this.emit("symbol-edit", { id: sid }); }}>
                <span class="tl-menu-item-left">${phosphorIcon("symbol", 13)}<span>Edit Symbol</span></span>
              </button>
            ` : nothing}
            ${layer.kind === "regular" ? html`
              <button type="button" class="tl-menu-item" ?disabled=${!canMergeDown} @click=${() => { this.popovers.dismiss(); this.emit("layer-merge-down", layer.id); }}>
                <span class="tl-menu-item-left">Merge Down</span>
              </button>
            ` : nothing}
            ${missingId ? html`
              <button type="button" class="tl-menu-item" @click=${async () => {
                this.popovers.dismiss();
                const file = await pickMediaFile(layer.kind === "audio" ? "audio/*" : "image/*");
                if (file) this.emit("asset-relink", { layerId: layer.id, assetId: missingId, file });
              }}>
                <span class="tl-menu-item-left">${phosphorIcon("link", 13)}<span>Relink File…</span></span>
              </button>
            ` : nothing}
            <div class="tl-menu-divider"></div>
            <button type="button" class="tl-menu-item negative" ?disabled=${!canDelete} @click=${() => { this.popovers.dismiss(); this.deleteLayerById(layer.id); }}>
              <span class="tl-menu-item-left">${phosphorIcon("trash", 13)}<span>Delete Layer</span></span>
            </button>
          </div></div>
        </div>
      `;
    }

    if (menu.kind === "tween") {
      const tween = this.coveringTween(menu.layerId, menu.frame);
      if (!tween) return nothing;
      return html`
        <div class="tl-popover-menu" style="left:${menu.x}px;top:${menu.y}px" data-interactive @pointerdown=${(e: Event) => e.stopPropagation()}>
          <div class="tl-menu-shell"><div class="tl-menu-face">
            ${TWEEN_EASES.map((ease) => html`
              <button type="button" class="tl-menu-item ${tween.ease === ease ? "active" : ""}" @click=${() => { this.emitTween(menu.layerId, menu.frame, ease); this.popovers.dismiss(); }}>
                <span class="tl-menu-item-left">${TWEEN_EASE_LABEL[ease]}</span>
              </button>
            `)}
            <div class="tl-menu-divider"></div>
            <button type="button" class="tl-menu-item negative" @click=${() => { this.emitTween(menu.layerId, menu.frame, null); this.popovers.dismiss(); }}>
              <span class="tl-menu-item-left">Remove Tween</span>
            </button>
          </div></div>
        </div>
      `;
    }

    if (menu.kind === "goto") {
      const symbol = this.symbolForLayer(menu.layerId);
      const marker = this.gotoAt(menu.layerId, menu.frame);
      if (!marker) return nothing;
      const tagValue = marker.target.kind === "tag" ? marker.target.tagId : "";
      const frameValue = marker.target.kind === "frame" ? marker.target.frame + 1 : 1;
      const maxFrame = Math.max(1, symbol?.duration ?? 1);
      return html`
        <div class="tl-popover-menu" style="left:${menu.x}px;top:${menu.y}px" data-interactive @pointerdown=${(e: Event) => e.stopPropagation()}>
          <div class="tl-menu-shell"><div class="tl-menu-face row">
            <flipcel-dropdown
              compact
              label="Tag"
              .value=${tagValue}
              .options=${(symbol?.tags ?? []).map((tag) => ({ value: tag.id, label: `${tag.name} (F${tag.start + 1})` }))}
              @change=${(e: CustomEvent<{ value: string }>) => {
                if (e.detail.value) this.emitGoto(menu.layerId, menu.frame, { kind: "tag", tagId: e.detail.value });
              }}
            ></flipcel-dropdown>
            <label class="goto-frame">F
              <input type="number" min="1" max=${maxFrame} .value=${marker.target.kind === "frame" ? String(frameValue) : ""}
                @change=${(e: Event) => {
                  const v = Math.round(Number((e.target as HTMLInputElement).value));
                  if (Number.isFinite(v)) this.emitGoto(menu.layerId, menu.frame, { kind: "frame", frame: Math.max(0, Math.min(maxFrame - 1, v - 1)) });
                }} />
            </label>
            <button type="button" class="tl-bar-btn icon-only negative" title="Delete goto" @click=${() => { this.emitGoto(menu.layerId, menu.frame, null); this.popovers.dismiss(); }}>
              ${phosphorIcon("trash", 13)}
            </button>
          </div></div>
        </div>
      `;
    }

    return nothing;
  }

  // ---- Main Render -----------------------------------------------------

  render() {
    void this.viewportTick;
    const { layers, activeLayerId, soloLayerId } = this.layers.value;
    const t = this.timeline.value;
    const displayLayers = layers.filter((l) => l.kind !== "stage").reverse();
    const keyframesByLayer = this.keyframesByLayerMap();
    const selectionBounds = selectionBoundsFromCels(
      this.selectedCels,
      keyframesByLayer,
      t.duration,
    );
    const resizableSpan = findSingleResizableCel(
      this.selectedCels,
      keyframesByLayer,
      (id) => this.isLayerLocked(id),
      t.duration,
    );
    const resizableSelectedLens = this.selectedCels.flatMap((ref) => {
      if (this.isLayerLocked(ref.layerId)) return [];
      const kf = keyframesByLayer.get(ref.layerId)?.find((k) => k.frame === ref.frame);
      if (!kf || kf.blank) return [];
      return [Math.max(1, Math.min(kf.holdUntil, t.duration - 1) - kf.frame + 1)];
    });
    const holdStepperLabel =
      resizableSelectedLens.length === 0
        ? null
        : resizableSelectedLens.every((n) => n === resizableSelectedLens[0])
          ? `${resizableSelectedLens[0]}f`
          : "±f";
    const canShortenHold = resizableSelectedLens.some((n) => n > 1);
    const isSymbolSel =
      selectionBounds !== null &&
      this.layerKindOf(selectionBounds.anchorLayerId) === "symbol";
    const selectedTag = this.selectedTagId
      ? t.tags.find((tag) => tag.id === this.selectedTagId) ?? null
      : null;

    const tagResize = this.gestures.tagResizePreview;
    const displayTags: FrameTag[] = tagResize
      ? (() => {
          let n = 0;
          return (
            applyFrameTagResize(
              t.tags,
              tagResize.id,
              tagResize.start,
              tagResize.end,
              () => `pv-${++n}`,
            ) ?? t.tags
          );
        })()
      : t.tags;

    const visRange = this.viewport.getVisibleFrameRange(6);
    const rulerTicks = computeRulerTicks(
      t.duration,
      this.viewport.frameCellW,
      t.frameRate,
      visRange.start,
      visRange.end,
    );

    const toolbarCb: ContextToolbarCallbacks = {
      onAddLayerClick: () => { this.popovers.dismiss(); this.addLayer(); },
      onAddLayerMenuOpen: (trigger) => {
        const pt = this.popovers.anchorBelow(trigger, 164, 110);
        this.popovers.toggle({ kind: "add-layer", ...pt }, (m) => m.kind === "add-layer");
      },
      onKeyframeAdd: (blank) => this.emit("keyframe-add", { blank }),
      onEmfToggle: () => this.onEmfToggle(),
      onTimelineMenuOpen: (trigger) => {
        const pt = this.popovers.anchorBelow(trigger, 184, 140);
        this.popovers.toggle({ kind: "timeline-options", ...pt }, (m) => m.kind === "timeline-options");
      },
      onHoldStep: (delta) => this.stepSelectedHold(delta),
      onHoldScrubDown: (e) => {
        e.preventDefault();
        e.stopPropagation();
        const first = this.selectedCels[0];
        if (!first) return;
        const kf = keyframesByLayer.get(first.layerId)?.find((k) => k.frame === first.frame);
        const origEnd = kf ? Math.min(kf.holdUntil, t.duration - 1) : first.frame;
        this.gestures.startHoldResize(
          first.layerId,
          first.frame,
          origEnd,
          this.selectedCels,
          e,
          true,
        );
      },
      onDuplicate: () => {
        if (selectionBounds) this.emit("frames-duplicate", layerActionDetail(selectionBounds));
      },
      onReverse: () => {
        if (selectionBounds) this.emit("frames-reverse", layerActionDetail(selectionBounds));
      },
      onAutoMorph: (anchor) => {
        if (selectionBounds) this.emit("frames-auto-morph", { ...layerActionDetail(selectionBounds), anchor });
      },
      onDeleteSelection: () => {
        if (!selectionBounds) return;
        this.clearFrameSelection();
        this.emit("keyframe-remove", {
          layerIds: selectionBounds.layerIds,
          start: selectionBounds.start,
          end: selectionBounds.end,
        });
      },
      onFrameOverflowOpen: (trigger) => {
        const pt = this.popovers.anchorBelow(trigger, 180, 150);
        this.popovers.toggle({ kind: "frame-overflow", ...pt }, (m) => m.kind === "frame-overflow");
      },
      onClearSelection: () => this.clearFrameSelection(),
      onTweenClick: (layerId, frame, trigger) => {
        if (!this.coveringTween(layerId, frame)) {
          this.emitTween(layerId, frame, "linear");
          return;
        }
        const pt = this.popovers.anchorBelow(trigger, 160, 170);
        this.popovers.toggle(
          { kind: "tween", layerId, frame, ...pt },
          (m) => m.kind === "tween" && m.layerId === layerId && m.frame === frame,
        );
      },
      onGotoClick: (layerId, frame, trigger) => {
        if (!this.gotoAt(layerId, frame)) {
          this.emitGoto(layerId, frame, { kind: "frame", frame: 0 });
          return;
        }
        const pt = this.popovers.anchorBelow(trigger, 210, 64);
        this.popovers.toggle(
          { kind: "goto", layerId, frame, ...pt },
          (m) => m.kind === "goto" && m.layerId === layerId && m.frame === frame,
        );
      },
      onTagNameInput: (v) => { this.selectedTagName = v; },
      onTagNameKeydown: (_tagId, e) => {
        if (e.key === "Enter") { e.preventDefault(); (e.currentTarget as HTMLInputElement).blur(); }
        else if (e.key === "Escape") { e.preventDefault(); this.selectedTagId = null; }
      },
      onTagNameCommit: (tagId) => {
        const next = this.selectedTagName.trim();
        const prev = t.tags.find((x) => x.id === tagId)?.name ?? "";
        if (next && next !== prev) this.emit("tag-rename", { id: tagId, name: next });
      },
      onTagModeChange: (tagId, mode: SymbolPlayMode) => this.emit("tag-mode-change", { id: tagId, mode }),
      onTagDelete: (tagId) => { this.emit("tag-remove", { id: tagId }); this.selectedTagId = null; },
      onTagClose: () => { this.selectedTagId = null; },
    };

    const layerRowCb: LayerRowCallbacks = {
      onSelect: (id) => {
        if (this.suppressRowClick) return;
        this.emit("layer-select", id);
      },
      onRowDown: this.onRowDown,
      onRowMove: this.onRowMove,
      onRowUp: this.onRowUp,
      onRowCancel: this.cancelRowDrag,
      onContextMenu: (layerId, e) => {
        e.preventDefault();
        e.stopPropagation();
        const pt = this.popovers.anchorAtPoint(e.clientX, e.clientY, 176, 180);
        this.popovers.open({ kind: "layer-row", layerId, ...pt, trigger: e.currentTarget as HTMLElement });
      },
      onStartRename: (layerId, name, e) => {
        e.stopPropagation();
        this.editingLayerId = layerId;
        this.editingName = name;
      },
      onRenameInput: (v) => { this.editingName = v; },
      onRenameKeydown: (_id, e) => {
        if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLInputElement).blur(); }
        else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.editingLayerId = null; }
      },
      onRenameCommit: (layerId) => {
        if (this.editingLayerId !== layerId) return;
        const next = this.editingName.trim();
        const prev = layers.find((l) => l.id === layerId)?.name ?? "";
        this.editingLayerId = null;
        if (next && next !== prev) this.emit("layer-rename", { id: layerId, name: next });
      },
      onToggleLock: (id, e) => { e.stopPropagation(); this.emit("layer-lock-toggle", id); },
      onToggleVisibility: (id, e) => { e.stopPropagation(); this.emit("layer-visibility-toggle", id); },
      onOpenFx: (id, e) => { e.stopPropagation(); this.emit("layer-fx-open", { layerId: id, anchor: e.currentTarget as HTMLElement }); },
      onSetImage: async (id, e) => {
        e.stopPropagation();
        const file = await pickMediaFile("image/*");
        if (file) this.emit("image-frame-set", { layerId: id, file });
      },
      onRelink: async (id, assetId, kind, e) => {
        e.stopPropagation();
        const file = await pickMediaFile(kind === "audio" ? "audio/*" : "image/*");
        if (file) this.emit("asset-relink", { layerId: id, assetId, file });
      },
      onOpenMenu: (layerId, trigger) => {
        const pt = this.popovers.anchorBelow(trigger, 176, 180);
        this.popovers.toggle(
          { kind: "layer-row", layerId, ...pt, trigger },
          (m) => m.kind === "layer-row" && m.layerId === layerId,
        );
      },
    };

    const celTrackCb: CelTrackCallbacks = {
      onTrackPointerDown: (layerId, e) => {
        if (e.button !== 0 && e.pointerType === "mouse") return;
        e.stopPropagation();
        this.popovers.dismiss();
        const frame = this.frameFromClientX(e.clientX, true);
        const additive = eventHasModifier(e, getModifierBinding("mod.addToSelection"));
        const locked = this.isLayerLocked(layerId);
        const covering = !locked
          ? findCoveringKeyframe(keyframesByLayer.get(layerId) ?? [], frame, t.duration)
          : null;
        const hitCel: CelRef | null = covering
          ? { layerId, frame: covering.kf.frame }
          : null;
        const hitCelSelected = hitCel !== null && hasCelRef(this.selectedCels, hitCel);
        this.gestures.startTrackPointer(layerId, frame, e, {
          locked,
          additive,
          hitCel,
          hitCelSelected,
        });
      },
      onTrackContextMenu: (layerId, e) => {
        e.preventDefault();
        e.stopPropagation();
        if (this.isLayerLocked(layerId)) return;
        const frame = this.frameFromClientX(e.clientX, true);
        const covering = findCoveringKeyframe(keyframesByLayer.get(layerId) ?? [], frame, t.duration);
        if (covering) {
          const cel: CelRef = { layerId, frame: covering.kf.frame };
          if (!hasCelRef(this.selectedCels, cel)) {
            this.selectedCels = [cel];
          }
        }
        this.emit("frame-select", { frame, layerId, navigateOnly: true });
        if (this.selectedCels.length === 0) return;
        const pt = this.popovers.anchorAtPoint(e.clientX, e.clientY, 186, 220);
        this.popovers.open({ kind: "frame-context", ...pt });
      },
      onTrackDoubleClick: (layerId, e) => {
        // When zoomed out in macro/medium view, double-clicking a cel zooms right into it!
        if (this.viewport.frameCellW >= 12) return;
        const frame = this.frameFromClientX(e.clientX, true);
        const kfs = keyframesByLayer.get(layerId) ?? [];
        const span = findCoveringSpan(kfs, frame, t.duration);
        if (span) {
          this.viewport.zoomToFrameRange(span.kf.frame, span.spanEnd, 4);
        } else {
          this.viewport.zoomToFrameRange(Math.max(0, frame - 6), Math.min(t.duration - 1, frame + 6), 0);
        }
      },
      onTrimHandleDown: (layerId, keyframeStart, origEnd, e) => {
        if (e.button !== 0 && e.pointerType === "mouse") return;
        e.preventDefault();
        this.popovers.dismiss();
        const ref: CelRef = { layerId, frame: keyframeStart };
        const targets = hasCelRef(this.selectedCels, ref) ? this.selectedCels : [ref];
        this.gestures.startHoldResize(layerId, keyframeStart, origEnd, targets, e, false);
      },
      onGotoMarkerClick: (layerId, frame, e) => {
        const pt = this.popovers.anchorBelow(e.currentTarget as HTMLElement, 210, 64);
        this.popovers.toggle(
          { kind: "goto", layerId, frame, ...pt },
          (m) => m.kind === "goto" && m.layerId === layerId && m.frame === frame,
        );
      },
      onAudioClipDown: (layerId, startFrame, durationFrames, e) => {
        if (e.button !== 0 && e.pointerType === "mouse") return;
        e.preventDefault();
        this.gestures.startAudioDrag(layerId, startFrame, durationFrames, e);
      },
    };

    const title = this.symbolContext.value?.path.at(-1)?.name ?? "Layers";
    const activeGotoFrame =
      this.popovers.active?.kind === "goto" ? this.popovers.active.frame : null;

    return html`
      <div class="block">
        ${this.renderDragHandlePill(title)}
        <div class="panel-body">
          <div class="face">
            <div class="panel-form">
              ${renderContextToolbar({
                emfOn: t.editMultipleFrames,
                activeMenu: this.popovers.active,
                selection: selectionBounds,
                resizableSpan,
                holdStepperLabel,
                canShortenHold,
                isSymbolSelection: isSymbolSel,
                coveringTween: isSymbolSel && selectionBounds
                  ? this.coveringTween(selectionBounds.anchorLayerId, selectionBounds.start)
                  : undefined,
                gotoMarkerLabel: isSymbolSel && selectionBounds
                  ? this.gotoAt(selectionBounds.anchorLayerId, selectionBounds.start)?.label
                  : undefined,
                selectedTag,
                selectedTagName: this.selectedTagName,
                cb: toolbarCb,
              })}

              <div class="timeline-ruler-row">
                <div class="timeline-ruler-spacer" data-interactive>
                  <span class="tl-meta-group">
                    <input
                      class="tl-meta-input"
                      type="number"
                      min="1"
                      max=${t.duration}
                      aria-label="Current frame"
                      title="Current frame"
                      .value=${String(t.currentFrame + 1)}
                      @change=${(e: Event) => {
                        const v = Math.round(Number((e.target as HTMLInputElement).value));
                        if (!Number.isFinite(v)) return;
                        const clamped = clampFrameToDuration(v - 1, t.duration);
                        this.emit("frame-select", { frame: clamped, navigateOnly: true });
                      }}
                    />/<input
                      class="tl-meta-input"
                      type="number"
                      min="1"
                      max="9999"
                      aria-label="Total frames"
                      title="Total frames (shrinking deletes trailing keyframes)"
                      .value=${String(t.duration)}
                      @change=${(e: Event) => {
                        const v = Number((e.target as HTMLInputElement).value);
                        if (Number.isFinite(v)) this.emit("duration-set", v);
                      }}
                    />
                  </span>
                  <span class="tl-meta-group">
                    <input
                      class="tl-meta-input fps"
                      type="number"
                      min="1"
                      max="60"
                      aria-label="Frame rate (fps)"
                      title="Frame rate (fps)"
                      .value=${String(t.frameRate)}
                      @change=${(e: Event) => {
                        const v = Number((e.target as HTMLInputElement).value);
                        if (Number.isFinite(v)) this.emit("frame-rate-change", v);
                      }}
                    /><span>fps</span>
                  </span>
                </div>
                <div
                  class="timeline-strip"
                  data-interactive
                  @pointerdown=${(e: PointerEvent) => {
                    if (e.button !== 0 && e.pointerType === "mouse") return;
                    e.preventDefault();
                    e.stopPropagation();
                    this.selectedTagId = null;
                    this.gestures.startScrub(e);
                  }}
                >
                  <div class="timeline-tags-layer" aria-label="Frame tags">
                    <div class="timeline-tags-content">
                      ${displayTags.map(
                        (tag) => html`
                          <div
                            class="frame-tag ${this.selectedTagId === tag.id ? "selected" : ""}"
                            style="left:calc(${tag.start} * var(--frame-cell-w));width:calc(${tag.end - tag.start + 1} * var(--frame-cell-w))"
                            title=${this.selectedTagId === tag.id
                              ? `${tag.name} (drag to move, drag edges to resize)`
                              : `${tag.name} (click to select, drag to scrub, double-click to zoom)`}
                            @pointerdown=${(e: PointerEvent) => {
                              if (e.button !== 0 && e.pointerType === "mouse") return;
                              e.stopPropagation();
                              e.preventDefault();
                              this.gestures.startTagPointer(
                                tag.id,
                                tag.start,
                                tag.end,
                                this.selectedTagId === tag.id,
                                e,
                              );
                            }}
                            @dblclick=${(e: Event) => {
                              e.stopPropagation();
                              this.viewport.zoomToFrameRange(tag.start, tag.end, 2);
                            }}
                          >
                            ${this.selectedTagId === tag.id
                              ? html`
                                  <div
                                    class="frame-tag-edge start"
                                    @pointerdown=${(e: PointerEvent) => {
                                      e.stopPropagation();
                                      e.preventDefault();
                                      this.gestures.startTagResize(tag.id, "start", tag.start, tag.end, e);
                                    }}
                                  ></div>
                                `
                              : nothing}
                            <span class="frame-tag-name">${tag.name}</span>
                            ${this.selectedTagId === tag.id
                              ? html`
                                  <div
                                    class="frame-tag-edge end"
                                    @pointerdown=${(e: PointerEvent) => {
                                      e.stopPropagation();
                                      e.preventDefault();
                                      this.gestures.startTagResize(tag.id, "end", tag.start, tag.end, e);
                                    }}
                                  ></div>
                                `
                              : nothing}
                          </div>
                        `,
                      )}
                    </div>
                  </div>
                  <div class="strip-ruler">
                    <div class="strip-ruler-content">
                      ${rulerTicks.map(
                        (tick) => html`
                          <div class="ruler-tick" style="--f: ${tick.frame}">${tick.label}</div>
                        `,
                      )}
                    </div>
                  </div>
                  <div
                    class="strip-playhead"
                    title="Drag to scrub"
                    @pointerdown=${(e: PointerEvent) => {
                      if (e.button !== 0 && e.pointerType === "mouse") return;
                      e.preventDefault();
                      e.stopPropagation();
                      this.gestures.startScrub(e);
                    }}
                  ></div>
                </div>
              </div>

              <div class="layer-scroll-wrap" @wheel=${this.onLayersWheel}>
                <div class="layer-scroll" @scroll=${() => this.popovers.dismiss()}>
                  <div class="layers-body">
                    <div class="side-column">
                      <div class="layer-list">
                        ${repeat(
                          displayLayers,
                          (layer) => layer.id,
                          (layer, i) => {
                            const track = t.tracks.find((tr) => tr.id === layer.id);
                            const missingAssetId = (track?.assetIds ?? []).find(
                              (id) => this.assetStatus.value[id] === "missing",
                            );
                            return renderLayerRow({
                              layer,
                              index: i,
                              active: layer.id === activeLayerId,
                              effectivelyVisible: isLayerEffectivelyVisible(layer, soloLayerId),
                              editing: this.editingLayerId === layer.id,
                              editingName: this.editingName,
                              missingAssetId,
                              cb: layerRowCb,
                            });
                          },
                        )}
                      </div>
                    </div>
                    <div class="frames-group">
                      <div
                        class="frames-viewport"
                        @scroll=${() => {
                          this.syncRulerScroll();
                          this.popovers.dismiss();
                          this.viewportTick++;
                        }}
                      >
                        <div class="frames-content" style="--playhead-f: ${t.currentFrame}; --n: ${t.duration}">
                          <div class="strip-list">
                            ${repeat(
                              displayLayers,
                              (layer) => layer.id,
                              (layer) => {
                                const track = t.tracks.find((tr) => tr.id === layer.id);
                                const audioPreview = this.gestures.audioDragPreview;
                                return html`
                                  <div
                                    class="strip-row ${layer.id === activeLayerId ? "active" : ""} ${!isLayerEffectivelyVisible(layer, soloLayerId) ? "hidden" : ""} ${layer.locked ? "locked" : ""}"
                                    data-layer-id=${layer.id}
                                  >
                                    ${layer.kind === "audio"
                                      ? renderAudioTrack({
                                          layerId: layer.id,
                                          duration: t.duration,
                                          audio: track?.audio,
                                          dragStartFrame:
                                            audioPreview?.layerId === layer.id
                                              ? audioPreview.startFrame
                                              : null,
                                          cb: celTrackCb,
                                        })
                                      : renderCelTrack({
                                          layerId: layer.id,
                                          layerKind: layer.kind ?? "regular",
                                          keyframes: track?.keyframes ?? [],
                                          gotos: track?.gotos ?? [],
                                          duration: t.duration,
                                          frameCellW: this.viewport.frameCellW,
                                          zoomTier: this.viewport.zoomTier,
                                          locked: !!layer.locked,
                                          selectedCels: this.selectedCels,
                                          emfRange: t.editMultipleFrames ? this.emfRange : null,
                                          holdResize: this.gestures.holdResizePreview,
                                          movePreview: this.gestures.movePreview,
                                          activeGotoFrame:
                                            this.popovers.active?.kind === "goto" &&
                                            this.popovers.active.layerId === layer.id
                                              ? activeGotoFrame
                                              : null,
                                          cb: celTrackCb,
                                        })}
                                  </div>
                                `;
                              },
                            )}
                          </div>
                          ${this.gestures.marqueeRect
                            ? (() => {
                                const m = this.gestures.marqueeRect!;
                                const pitch = this.rowPitch();
                                const top = m.startLayerIdx * pitch;
                                const height = (m.endLayerIdx - m.startLayerIdx + 1) * pitch - 3;
                                const left = m.startFrame * this.viewport.frameCellW;
                                const width = Math.max(
                                  6,
                                  (m.endFrame - m.startFrame + 1) * this.viewport.frameCellW,
                                );
                                return html`<div
                                  class="tl-marquee-box"
                                  style="left:${left}px;top:${top}px;width:${width}px;height:${height}px"
                                ></div>`;
                              })()
                            : nothing}
                          <div class="timeline-end-marker" aria-hidden="true"></div>
                          <div class="playhead"></div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
                <flipcel-scrollbar
                  class="layers-vscroll"
                  orientation="vertical"
                  for=".layer-scroll"
                  data-interactive
                ></flipcel-scrollbar>
              </div>
            </div>
          </div>
        </div>
        ${this.renderPanelFooter()}
        ${this.renderActivePopover()}
      </div>
    `;
  }
}
