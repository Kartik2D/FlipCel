import { html, css, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import { guard } from "lit/directives/guard.js";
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
import { assetCache, assetStatusStore, pickMediaFile } from "../../document/assets";
import { FloatingPanel } from "../primitives/floating-panel";
import type { FlipCelSlider } from "../primitives/slider";
import { phosphorIcon } from "../icons/phosphor";
import { timelinePanelStyles } from "./timeline/styles";
import type { LayersFrameSelection, ReverseMarker, TimelineSpanKeyframe } from "./timeline/types";
import { TWEEN_EASE_LABEL, TWEEN_EASES, type TweenEase } from "../../document/keyframes";
import { isSymbolPlayMode, type GotoTarget, type SymbolPlayMode } from "../../document/symbols";
import {
  clampFrameMoveDelta,
  clampFrameToDuration,
  collectReverseMarkers,
  keyframeSpanEnd,
  layerActionDetail,
  normalizeLayersFrameSelection,
  shiftedFrameRange,
} from "./timeline/helpers";
import {
  eventHasModifier,
  getModifierBinding,
} from "../../input/shortcuts";

// ============================================================
// Layers Panel
// ============================================================

const DEFAULT_FRAME_CELL_W = 20;
const MIN_FRAME_CELL_W = 6;
const MAX_FRAME_CELL_W = 48;

@customElement("flipcel-layers-panel")
export class FlipCelLayersPanel extends FloatingPanel {
  @property({ type: Boolean, reflect: true }) override masonry = false;
  override scrollableMinBounds = true;

  private layers = new StoreController(this, layerStore);
  private timeline = new StoreController(this, timelineStore);
  private symbolContext = new StoreController(this, editContextStore);
  private symbols = new StoreController(this, symbolLibraryStore);
  private assetStatus = new StoreController(this, assetStatusStore);
  /** Last frame whose ruler chrome was patched outside guards. */
  private chromePlayheadFrame = -1;
  @state() private editingLayerId: string | null = null;
  @state() private editingName = "";
  @state() private audioDrag: {
    layerId: string;
    origin: number;
    startFrame: number;
    pointerId: number;
    startX: number;
  } | null = null;
  /** Selected tag id for the tag quick-actions popover. */
  @state() private tagActionsId: string | null = null;
  @state() private tagActionsName = "";
  @state() private tagActionsAnchor: { x: number; y: number } | null = null;
  /** Goto editor for one frame of a symbol layer. */
  @state() private gotoEditor: { layerId: string; frame: number; trigger?: HTMLElement | null } | null = null;
  @state() private gotoAnchor: { x: number; y: number } | null = null;
  /** Tween editor for the covering keyframe of a symbol layer. */
  @state() private tweenEditor: { layerId: string; frame: number; trigger?: HTMLElement | null } | null = null;
  @state() private tweenAnchor: { x: number; y: number } | null = null;
  /** Compact fixed menus for Add Layer (+ ▾), Timeline options (⋯), and Layer row (⋯ / right-click). */
  @state() private addLayerMenuAnchor: { x: number; y: number } | null = null;
  @state() private timelineMenuAnchor: { x: number; y: number } | null = null;
  @state() private layerMenu: {
    layerId: string;
    x: number;
    y: number;
    trigger?: HTMLElement | null;
  } | null = null;
  /** Whether the Frame Actions overflow submenu (⋯) is expanded. */
  @state() private frameActionsOverflowOpen = false;
  /** Live ripple-push hold resize state (preview until pointerup). */
  @state() private holdResize: {
    layerId: string;
    keyframeStart: number;
    origEnd: number;
    previewEnd: number;
    pointerId: number;
  } | null = null;
  private addLayerLongPressTimer: ReturnType<typeof setTimeout> | null = null;
  private suppressAddLayerClick = false;
  /** Live edge-drag resize for a frame tag (preview until pointerup). */
  @state() private tagResize: {
    id: string;
    edge: "start" | "end";
    start: number;
    end: number;
    pointerId: number;
  } | null = null;
  /** Swallows the tag click that fires right after a completed resize. */
  private suppressTagClick = false;
  /**
   * Custom pointer-drag reorder for layer rows. The preview is pure CSS
   * transforms — the DOM is never reordered mid-drag, so Lit's keyed repeat
   * stays the sole owner of the list and re-renders the committed order
   * from the store on release.
   */
  private rowDrag: {
    pointerId: number;
    fromIndex: number;
    toIndex: number;
    startY: number;
    /** Drag activated (moved past a small threshold from the handle). */
    active: boolean;
    /** The row being dragged (preview class + transform target). */
    el: HTMLElement;
  } | null = null;
  /** Swallows the row click that fires right after a completed drag. */
  private suppressRowClick = false;
  /** Variable frame column width (`--frame-cell-w`), controlled by the footer scale slider. */
  @state() private frameCellW = DEFAULT_FRAME_CELL_W;
  private viewRangeDrag: {
    pointerId: number;
    startX: number;
    barWidth: number;
    startFrac: number;
    startTotalW: number;
    spanFrac: number;
  } | null = null;
  private framesResizeObserver: ResizeObserver | null = null;

  protected override usesFaceScrollbar(): boolean {
    return false;
  }

  /** Full-width footer: frame view scale slider (left) + custom pan scrollbar aligned to scrubber bar (right). */
  protected override renderPanelFooterContent() {
    return html`
      <div class="frame-scale-control" data-interactive title="Frame view scale (Ctrl/Cmd+Wheel to zoom)">
        <button
          type="button"
          class="frame-scale-fit-btn"
          title="Toggle Fit All Frames / Edit Zoom"
          aria-label="Toggle Fit All Frames or Edit Zoom"
          @click=${() => this.toggleFrameScaleFit()}
        >
          ${phosphorIcon("arrows-left-right", 12)}
        </button>
        <flipcel-slider
          compact
          class="frame-scale-slider"
          label="Frame view scale"
          .min=${MIN_FRAME_CELL_W}
          .max=${MAX_FRAME_CELL_W}
          .step=${0.5}
          .value=${this.frameCellW}
          @input=${this.onFrameScaleInput}
          @dblclick=${() => this.toggleFrameScaleFit()}
        ></flipcel-slider>
      </div>
      <div
        class="view-range-bar"
        data-interactive
        title="Click track to jump view"
        @pointerdown=${this.onViewRangeBarDown}
      >
        <div
          class="view-range-thumb"
          title="Drag to pan timeline view"
          @pointerdown=${this.onViewRangeThumbDown}
        ></div>
      </div>
    `;
  }

  static styles = css`
    ${FloatingPanel.styles}
    ${timelinePanelStyles}

    :host {
      --panel-width: 460px;
      /* Row/frame pitch (layer rows, row controls, timeline cells). */
      --layers-row-size: 23px;
      /* Compact chrome: add/delete, keyframe tools, playback buttons. */
      --layers-control-size: 19px;
      --layers-side-width: 210px;
    }

    @media (max-width: 640px) {
      :host {
        --layers-side-width: clamp(144px, 40vw, 210px);
      }
    }

    @media (pointer: coarse) {
      :host {
        --layers-row-size: 28px;
        --layers-control-size: 24px;
      }
    }

    /* Full-width footer: frame scale slider on left, scrubber-aligned scrollbar on right. */
    .panel-footer {
      height: auto;
      min-height: 20px;
      max-height: none;
      padding-top: 2px;
      padding-bottom: 5px;
      padding-left: var(--flipcel-block-face-padding, 5px);
      padding-right: var(--flipcel-block-face-padding, 5px);
      align-items: center;
    }

    .panel-footer-content {
      flex: 1 1 auto;
      max-width: none;
      justify-content: flex-start;
      align-items: center;
      gap: 4px;
      width: 100%;
      pointer-events: none;
    }

    .panel-footer .view-range-bar {
      pointer-events: auto;
    }

    .frame-scale-control {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex: 0 0 auto;
      width: var(--layers-side-width, 168px);
      min-width: 0;
      box-sizing: border-box;
      pointer-events: auto;
      color: var(--flipcel-text-muted, #9a9a9a);
    }

    .frame-scale-fit-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      width: 18px;
      height: 16px;
      padding: 0;
      border: none;
      border-radius: 3px;
      background: transparent;
      color: inherit;
      opacity: 0.78;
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
    }

    .header-group {
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
    }

    .layer-list {
      display: flex;
      flex-direction: column;
      gap: 2px;
      flex: 0 0 auto;
      overflow: visible;
      margin: 0;
      min-width: 0;
    }

    .layer-item {
      display: grid;
      grid-template-columns:
        var(--layers-control-size)
        minmax(0, 1fr)
        auto;
      align-items: center;
      gap: 4px;
      height: var(--layers-row-size);
      min-width: 0;
      flex: 0 0 auto;
      cursor: pointer;
      color: var(--block-border, var(--flipcel-panel-border));
    }

    .layer-row-controls {
      display: flex;
      align-items: stretch;
      gap: 3px;
      height: 100%;
      min-width: 0;
    }

    .layer-row-controls .layer-control {
      width: var(--layers-control-size);
      flex: 0 0 auto;
    }

    .layer-drag-handle {
      width: 100%;
      height: 100%;
      cursor: grab;
      touch-action: none;
    }

    .layer-drag-handle:active,
    .layer-item.dragging .layer-drag-handle {
      cursor: grabbing;
    }

    .layer-item.hidden .layer-name {
      opacity: 0.45;
    }

    .layer-item.symbol-layer {
      border-radius: 6px;
      background: color-mix(in srgb, var(--flipcel-symbol-accent, #6b5cff) 14%, transparent);
      box-shadow: inset 3px 0 0 var(--flipcel-symbol-accent, #6b5cff);
    }

    .layer-item.symbol-layer .layer-name-cell {
      justify-content: flex-start;
      gap: 4px;
      padding-left: 4px;
    }

    .symbol-badge {
      display: inline-flex;
      flex: 0 0 auto;
      color: var(--flipcel-symbol-accent, #6b5cff);
    }

    .layer-item.symbol-layer .symbol-edit-btn {
      color: var(--flipcel-symbol-accent, #6b5cff);
      font-weight: 700;
    }

    /* Row being drag-reordered: lifted above its siblings, which animate
       out of the way (transitions only while a drag is live so committed
       re-renders snap instantly). */
    .layer-item.dragging {
      position: relative;
      z-index: 5;
      cursor: grabbing;
      filter: brightness(0.96);
      box-shadow: var(--flipcel-shadow-soft, 0 6px 18px rgba(0, 0, 0, 0.18));
    }

    .layer-list.reordering .layer-item:not(.dragging) {
      transition: transform 120ms ease;
    }

    .layer-action-button,
    .layer-control,
    .layer-name-cell {
      display: flex;
      align-items: center;
      justify-content: center;
      min-width: 0;
      border-radius: 4px;
      background: var(--block-depth-color, var(--flipcel-panel-depth));
      color: var(--block-border, var(--flipcel-panel-border));
    }

    .layer-control,
    .layer-name-cell {
      min-height: var(--layers-row-size);
    }

    .layer-action-button {
      min-height: var(--layers-control-size);
    }

    .layer-action-button,
    .layer-control {
      padding: 0;
      border: none;
      cursor: pointer;
    }

    .layer-action-button {
      width: var(--layers-control-size);
      height: var(--layers-control-size);
      flex: 0 0 auto;
      font: inherit;
      font-size: 14px;
      font-weight: 500;
      line-height: 1;
      color: var(--flipcel-text-muted, #666);
    }

    .layer-action-button:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .layer-delete-current:hover:not(:disabled) {
      background: var(--flipcel-negative, #9a4545);
      color: var(--flipcel-negative-contrast, #ffffff);
      filter: none;
    }

    .layer-name-cell {
      justify-content: flex-start;
      padding: 0 6px;
      grid-column: 2;
      min-width: 0;
    }

    .layer-item:hover:not(.active) .layer-control,
    .layer-item:hover:not(.active) .layer-name-cell,
    .layer-action-button:hover:not(:disabled) {
      filter: brightness(0.97);
    }

    .layer-item.active .layer-name-cell {
      background: var(--flipcel-accent, var(--panel-accent, #b5a04a));
      color: var(--flipcel-accent-contrast, #ffffff);
    }

    .layer-name-cell {
      overflow: hidden;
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
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }

    .layer-item.active .layer-name {
      color: var(--flipcel-accent-contrast, #ffffff);
    }

    .layer-name-input {
      flex: 1;
      min-width: 0;
      margin: 0;
      box-sizing: border-box;
      font: inherit;
      color: inherit;
      background: color-mix(in srgb, var(--flipcel-panel-surface) 55%, transparent);
      border: 1px solid color-mix(in srgb, currentColor 28%, transparent);
      border-radius: 4px;
      padding: 1px 5px;
    }

    .layer-item.active .layer-name-input {
      background: color-mix(in srgb, var(--flipcel-accent-contrast, #fff) 14%, transparent);
      border-color: color-mix(in srgb, var(--flipcel-accent-contrast, #fff) 42%, transparent);
    }

    .visibility-btn,
    .lock-btn,
    .merge-down-btn,
    .fx-btn,
    .relink-btn,
    .layer-menu-btn {
      width: 100%;
      height: 100%;
      color: inherit;
    }

    .merge-down-btn,
    .fx-btn {
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 600;
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
    }

    .layer-control.fx-btn {
      font-size: 9px;
      font-weight: 700;
    }

    .lock-btn.on,
    .fx-btn.has-fx {
      background: var(--flipcel-accent-muted, rgba(90, 116, 216, 0.35));
      color: var(--flipcel-text-primary, #f0f0f0);
    }

    .merge-down-btn:disabled,
    .relink-btn:disabled {
      color: color-mix(in srgb, var(--flipcel-text-muted, #999) 40%, transparent);
      cursor: default;
    }

    .visibility-btn svg,
    .lock-btn svg,
    .relink-btn svg,
    .layer-menu-btn svg,
    .layer-action-button svg {
      display: block;
    }

    .layer-item .visibility-btn:hover:not(:disabled),
    .layer-item .lock-btn:hover:not(:disabled),
    .layer-item .merge-down-btn:hover:not(:disabled),
    .layer-item .relink-btn:hover:not(:disabled),
    .layer-item .layer-menu-btn:hover:not(:disabled),
    .layer-item .fx-btn:hover:not(:disabled) {
      filter: brightness(1.18);
    }

    .visibility-btn.dim {
      color: color-mix(in srgb, var(--flipcel-text-muted, #999) 45%, transparent);
    }
  `;

  /** True while the playhead (or ruler) is being scrubbed. */
  private scrubbing = false;
  /** Timestamp of the last tap inside the frame-range highlight (for double-tap dismiss). */
  private lastSelectionTapTime: number | null = null;
  /** Selected frame range across one or more layer rows (inclusive). */
  @state() private frameSelection: LayersFrameSelection | null = null;
  /** Whether the range actions popover is visible (highlight can persist without it). */
  @state() private frameActionsOpen = false;
  /** Overshoot pop on the range highlight after a touch long-press. */
  @state() private selectionHoldPop = false;
  /** Spinning keyframe markers while a frame-range reverse is previewed. */
  @state() private reverseAnimation: {
    layerIds: string[];
    start: number;
    end: number;
    markersByLayerId: Record<string, ReverseMarker[]>;
  } | null = null;
  private reverseSpinLayersRemaining = 0;
  /** Live frame offset while dragging Move / Duplicate from the actions popover. */
  @state() private moveDelta = 0;
  /**
   * Frame-cell gesture state.
   * - hold: waiting for long-press (mouse + touch). Hold → one-frame select
   *   with overshoot. Before that: mouse drag → range select; touch drag → pan.
   * - select: dragging to expand the range.
   * - move-pending: pointer went down inside an existing selection; dragging
   *   directly moves (or Alt-duplicates) the selected frames, while a quick
   *   release toggles the frame actions popover.
   * - move: actively dragging selected frames to a new position.
   * - tap: resolved on pointer-up as a quick click (silent navigate).
   */
  private cellDrag: {
    layerId: string;
    anchorLayerIndex: number;
    anchor: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    mode: "tap" | "select" | "hold" | "pan" | "move-pending" | "move";
    pointerId: number;
    pointerType: string;
    /** Locked rows: playhead navigate only — no range select. */
    lockedNav?: boolean;
    /** Add-to-selection modifier was held at pointer-down. */
    additive?: boolean;
    /** Alt/Option held at pointer-down inside a selection → drag-duplicate. */
    altDuplicate?: boolean;
    /** Whether an active direct drag is moving or duplicating. */
    directMoveKind?: "move" | "duplicate";
  } | null = null;
  /** Prior range kept while additive drag-select expands. */
  private selectionExpandBase: LayersFrameSelection | null = null;
  private cellLongPressTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly cellLongPressMs = 400;
  private readonly cellTouchPanSlopPx = 12;
  /** Live duplicate preview while dragging from the frame-actions popover. */
  private duplicatePlacement: {
    layerIds: string[];
    sourceStart: number;
    sourceEnd: number;
    anchor: number;
    pointerId: number;
  } | null = null;
  /** Live move preview while dragging from the Move quick action. */
  private movePlacement: {
    layerIds: string[];
    sourceStart: number;
    sourceEnd: number;
    anchor: number;
    pointerId: number;
  } | null = null;
  private frameActionDrag: {
    kind: "duplicate" | "move";
    pointerId: number;
    startX: number;
    startY: number;
    dragging: boolean;
    anchorFrame: number;
    layerIds: string[];
    sourceStart: number;
    sourceEnd: number;
  } | null = null;
  private readonly frameActionDragCapture = { capture: true };
  private suppressFrameActionClick: string | null = null;
  /** Screen position for the frame-actions popover (fixed; avoids overflow clipping). */
  @state() private frameActionsAnchor: { x: number; y: number } | null = null;
  /** Last frame seen in updated(), to auto-scroll the playhead into view. */
  private lastSeenFrame = -1;

  private emit(name: string, detail?: unknown) {
    this.dispatchEvent(
      new CustomEvent(name, { detail, bubbles: true, composed: true })
    );
  }

  /** Called by the app after a non-drag duplicate or keyboard nudge. */
  setFrameSelection(
    sel: { layerId?: string; layerIds?: string[]; start: number; end: number } | null,
    options?: { openActions?: boolean },
  ) {
    this.frameSelection = normalizeLayersFrameSelection(sel);
    this.pruneLockedFromFrameSelection();
    this.duplicatePlacement = null;
    this.movePlacement = null;
    this.moveDelta = 0;
    const shouldOpen = options?.openActions ?? true;
    this.frameActionsOpen = shouldOpen && this.frameSelection !== null;
    if (this.frameActionsOpen) this.dismissTagActions();
  }

  private displayLayerIds(): string[] {
    return this.layers.value.layers
      .filter((layer) => layer.kind !== "stage")
      .reverse()
      .map((layer) => layer.id);
  }

  private isLayerLocked(layerId: string): boolean {
    return !!this.layers.value.layers.find((l) => l.id === layerId)?.locked;
  }

  /** Drop locked layers from the frame-range selection (or clear it). */
  private pruneLockedFromFrameSelection() {
    const sel = this.frameSelection;
    if (!sel) return;
    const layerIds = sel.layerIds.filter((id) => !this.isLayerLocked(id));
    if (layerIds.length === 0) {
      this.clearFrameSelection();
      return;
    }
    if (
      layerIds.length === sel.layerIds.length &&
      !this.isLayerLocked(sel.anchorLayerId)
    ) {
      return;
    }
    const anchorLayerId = layerIds.includes(sel.anchorLayerId)
      ? sel.anchorLayerId
      : layerIds[0]!;
    this.frameSelection = { ...sel, layerIds, anchorLayerId };
    if (this.timeline.value.editMultipleFrames) {
      this.syncEmfToSelection();
    }
  }

  private layerRowPitch(): number {
    const row = this.renderRoot.querySelector<HTMLElement>(".strip-row");
    if (row) {
      const list = row.parentElement;
      const rowRect = row.getBoundingClientRect();
      if (list) {
        const gap = Number.parseFloat(getComputedStyle(list).rowGap || "0") || 2;
        return rowRect.height + gap;
      }
      return rowRect.height + 2;
    }
    const raw = getComputedStyle(this).getPropertyValue("--layers-row-size");
    const parsed = Number.parseFloat(raw);
    return (Number.isFinite(parsed) ? parsed : 28) + 2;
  }

  private layerIndexFromPointer(e: PointerEvent): number {
    const rows = Array.from(this.renderRoot.querySelectorAll<HTMLElement>(".strip-row"));
    if (rows.length === 0) return 0;
    for (let i = 0; i < rows.length; i++) {
      const rect = rows[i].getBoundingClientRect();
      if (e.clientY < rect.bottom) return i;
    }
    return rows.length - 1;
  }

  /** Begin a drag-duplicate preview (no document change until release). */
  beginDuplicateDragPreview(
    layerIds: string[],
    sourceStart: number,
    sourceEnd: number,
    anchorFrame: number,
    pointerId: number,
  ) {
    this.movePlacement = null;
    this.duplicatePlacement = {
      layerIds: [...layerIds],
      sourceStart,
      sourceEnd,
      anchor: anchorFrame,
      pointerId,
    };
    this.moveDelta = 0;
    this.requestUpdate();
  }

  /** Begin a drag-move preview (no document change until release). */
  beginMoveDragPreview(
    layerIds: string[],
    sourceStart: number,
    sourceEnd: number,
    anchorFrame: number,
    pointerId: number,
  ) {
    this.duplicatePlacement = null;
    this.movePlacement = {
      layerIds: [...layerIds],
      sourceStart,
      sourceEnd,
      anchor: anchorFrame,
      pointerId,
    };
    this.moveDelta = 0;
    this.requestUpdate();
  }

  private bindFrameActionDragListeners() {
    window.addEventListener(
      "pointermove",
      this.onFrameActionDragMove,
      this.frameActionDragCapture,
    );
    window.addEventListener(
      "pointerup",
      this.onFrameActionDragUp,
      this.frameActionDragCapture,
    );
    window.addEventListener(
      "pointercancel",
      this.onFrameActionDragCancel,
      this.frameActionDragCapture,
    );
  }

  private unbindFrameActionDragListeners() {
    window.removeEventListener(
      "pointermove",
      this.onFrameActionDragMove,
      this.frameActionDragCapture,
    );
    window.removeEventListener(
      "pointerup",
      this.onFrameActionDragUp,
      this.frameActionDragCapture,
    );
    window.removeEventListener(
      "pointercancel",
      this.onFrameActionDragCancel,
      this.frameActionDragCapture,
    );
  }

  private cancelFrameActionDrag() {
    this.unbindFrameActionDragListeners();
    this.frameActionDrag = null;
    this.duplicatePlacement = null;
    this.movePlacement = null;
    this.moveDelta = 0;
  }

  private showFrameActionsForSelection(): boolean {
    return (
      this.frameActionsOpen &&
      this.frameSelection !== null &&
      this.cellDrag === null &&
      this.frameActionDrag === null &&
      this.duplicatePlacement === null &&
      this.movePlacement === null &&
      this.reverseAnimation === null &&
      this.moveDelta === 0
    );
  }

  /** Pin the popover above the selection box in viewport coordinates. */
  private syncFrameActionsAnchor() {
    if (!this.showFrameActionsForSelection()) {
      if (this.frameActionsAnchor !== null) this.frameActionsAnchor = null;
      return;
    }
    const sel = this.frameSelection;
    if (!sel) return;
    const el = this.renderRoot.querySelector<HTMLElement>(
      `.strip-row[data-layer-id="${sel.anchorLayerId}"] .frame-selection`,
    );
    if (!el) {
      if (this.frameActionsAnchor !== null) this.frameActionsAnchor = null;
      return;
    }
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const popEl = this.renderRoot.querySelector<HTMLElement>(".frame-actions-fixed");
    const popRect = popEl?.getBoundingClientRect();
    const popW =
      popRect && popRect.width > 0
        ? popRect.width
        : Math.min(340, Math.max(160, window.innerWidth - margin * 2));
    const popH = popRect && popRect.height > 0 ? popRect.height : 44;
    let x = rect.left + rect.width / 2;
    let y = rect.top - 4;
    const minX = margin + popW / 2;
    const maxX = window.innerWidth - margin - popW / 2;
    x = minX <= maxX ? Math.max(minX, Math.min(maxX, x)) : window.innerWidth / 2;
    y = Math.max(margin + popH, Math.min(window.innerHeight - margin, y));
    const next = { x, y };
    if (
      this.frameActionsAnchor?.x === next.x &&
      this.frameActionsAnchor?.y === next.y
    ) {
      return;
    }
    this.frameActionsAnchor = next;
  }

  private onFrameActionDuplicateClick() {
    const sel = this.frameSelection;
    if (!sel || sel.layerIds.length === 0) return;
    this.emit("frames-duplicate", layerActionDetail(sel));
  }

  private onFrameActionAutoMorphClick(anchor: HTMLElement) {
    const sel = this.frameSelection;
    if (!sel || sel.layerIds.length === 0) return;
    this.emit("frames-auto-morph", { ...layerActionDetail(sel), anchor });
  }

  private onFrameActionToSymbolClick() {
    const sel = this.frameSelection;
    if (!sel || sel.layerIds.length === 0) return;
    this.emit("frames-to-symbol", layerActionDetail(sel));
  }

  private inSymbol(): boolean {
    return !!this.symbolContext.value?.path.length;
  }

  private onFrameActionReverseClick() {
    const sel = this.frameSelection;
    if (!sel || this.reverseAnimation) return;
    if (sel.end <= sel.start) return;
    this.beginReverseAnimation(sel);
  }

  private beginReverseAnimation(sel: LayersFrameSelection) {
    const markersByLayerId: Record<string, ReverseMarker[]> = {};
    for (const layerId of sel.layerIds) {
      const track = this.timeline.value.tracks.find((t) => t.id === layerId);
      const markers = collectReverseMarkers(
        track?.keyframes ?? [],
        sel.start,
        sel.end,
        this.timeline.value.duration,
      );
      if (markers.length > 0) {
        markersByLayerId[layerId] = markers;
      }
    }
    const layersWithMarkers = Object.keys(markersByLayerId);
    if (layersWithMarkers.length === 0) {
      this.emit("frames-reverse", layerActionDetail(sel));
      return;
    }
    this.reverseSpinLayersRemaining = layersWithMarkers.length;
    this.reverseAnimation = {
      layerIds: sel.layerIds,
      start: sel.start,
      end: sel.end,
      markersByLayerId,
    };
  }

  private onReverseSpinEnd = (e: AnimationEvent) => {
    if (e.animationName !== "timeline-reverse-spin" || e.target !== e.currentTarget) return;
    this.reverseSpinLayersRemaining = Math.max(0, this.reverseSpinLayersRemaining - 1);
    if (this.reverseSpinLayersRemaining > 0) return;
    const anim = this.reverseAnimation;
    if (!anim) return;
    this.reverseAnimation = null;
    this.emit("frames-reverse", {
      layerIds: anim.layerIds,
      start: anim.start,
      end: anim.end,
    });
  };

  private renderReverseSpinOverlay(layerId: string) {
    const anim = this.reverseAnimation;
    if (!anim || !anim.layerIds.includes(layerId)) return nothing;
    const markers = anim.markersByLayerId[layerId];
    if (!markers?.length) return nothing;

    const pivotF = (anim.start + anim.end + 1) / 2;
    const markerEls = markers.map((marker) => {
      const centerF =
        marker.kind === "dot" ? marker.fromF : marker.fromF + (marker.len - 1) / 2;
      const style = `--center-f: ${centerF}; --pivot-f: ${pivotF}; --sel-start: ${anim.start}; --sel-end: ${anim.end}`;
      if (marker.kind === "dot") {
        return html`<div
          class="span-dot ${marker.blank ? "" : "span-dot--filled"}"
          style=${`${style}`}
        ></div>`;
      }
      return html`<div
        class="span-pill"
        style=${`${style}; --len: ${marker.len}`}
      ></div>`;
    });

    return html`
      <div class="span-overlay reverse-overlay">
        <div
          class="reverse-spin"
          style="--pivot-f: ${pivotF}; --sel-start: ${anim.start}; --sel-end: ${anim.end}"
          @animationend=${this.onReverseSpinEnd}
        >
          ${markerEls}
        </div>
      </div>
    `;
  }

  private onFrameActionDeleteClick() {
    const sel = this.frameSelection;
    if (!sel) return;
    this.clearFrameSelection();
    this.emit("keyframe-remove", {
      layerIds: sel.layerIds,
      start: sel.start,
      end: sel.end,
    });
  }

  private onFrameActionDuplicateDown(e: PointerEvent) {
    this.beginFrameActionDrag("duplicate", e);
  }

  private beginFrameActionDrag(kind: "duplicate" | "move", e: PointerEvent) {
    const sel = this.frameSelection;
    if (!sel || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    this.frameActionDrag = {
      kind,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dragging: false,
      anchorFrame: Math.max(
        sel.start,
        Math.min(sel.end, this.frameFromPointer(e)),
      ),
      layerIds: [...sel.layerIds],
      sourceStart: sel.start,
      sourceEnd: sel.end,
    };
    this.bindFrameActionDragListeners();
    this.requestUpdate();
  }

  private updateActionPlacementFromPointer(
    e: PointerEvent,
    placement: {
      anchor: number;
      sourceStart: number;
      sourceEnd: number;
      pointerId: number;
    } | null,
  ) {
    if (!placement) return;
    if (e.pointerId !== placement.pointerId) return;

    e.preventDefault();
    const frame = this.frameFromPointer(e);
    const duration = this.timeline.value.duration;
    const raw = frame - placement.anchor;
    const next = clampFrameMoveDelta(
      raw,
      placement.sourceStart,
      placement.sourceEnd,
      duration,
    );
    if (next !== this.moveDelta) {
      this.moveDelta = next;
    }
    this.ensureFrameVisible(frame);
  }

  private onFrameActionDragMove = (e: PointerEvent) => {
    const drag = this.frameActionDrag;
    if (drag) {
      if (e.pointerId !== drag.pointerId) return;
      const dx = Math.abs(e.clientX - drag.startX);
      const dy = Math.abs(e.clientY - drag.startY);
      const thresholdX = this.frameCellWidth() * 0.6;
      const thresholdY = this.layerRowPitch() * 0.6;
      if (!drag.dragging) {
        if (dx < thresholdX && dy < thresholdY) return;
        drag.dragging = true;
        if (drag.kind === "duplicate") {
          this.emit("frames-duplicate-drag-start", {
            layerIds: drag.layerIds,
            start: drag.sourceStart,
            end: drag.sourceEnd,
          });
          this.beginDuplicateDragPreview(
            drag.layerIds,
            drag.sourceStart,
            drag.sourceEnd,
            drag.anchorFrame,
            drag.pointerId,
          );
        } else {
          this.emit("frames-move-drag-start", {
            layerIds: drag.layerIds,
            start: drag.sourceStart,
            end: drag.sourceEnd,
          });
          this.beginMoveDragPreview(
            drag.layerIds,
            drag.sourceStart,
            drag.sourceEnd,
            drag.anchorFrame,
            drag.pointerId,
          );
        }
        this.frameActionDrag = null;
      } else {
        return;
      }
    }

    if (this.duplicatePlacement) {
      this.updateActionPlacementFromPointer(e, this.duplicatePlacement);
      return;
    }
    if (this.movePlacement) {
      this.updateActionPlacementFromPointer(e, this.movePlacement);
    }
  };

  private onFrameActionDragUp = (e: PointerEvent) => {
    const drag = this.frameActionDrag;
    if (drag) {
      if (e.pointerId !== drag.pointerId) return;
      if (!drag.dragging) {
        if (drag.kind === "duplicate") {
          this.suppressFrameActionClick = "duplicate";
          this.onFrameActionDuplicateClick();
        } else {
          // Move requires a drag destination — tap alone is a no-op.
          this.suppressFrameActionClick = "move";
        }
      }
      this.frameActionDrag = null;
      this.unbindFrameActionDragListeners();
      this.requestUpdate();
      return;
    }

    if (this.duplicatePlacement) {
      if (e.pointerId !== this.duplicatePlacement.pointerId) return;
      this.suppressFrameActionClick = "duplicate";
      this.finalizeDuplicatePlacement();
    } else if (this.movePlacement) {
      if (e.pointerId !== this.movePlacement.pointerId) return;
      this.suppressFrameActionClick = "move";
      this.finalizeMovePlacement();
    }
    this.frameActionDrag = null;
    this.unbindFrameActionDragListeners();
    this.requestUpdate();
  };

  private onFrameActionDragCancel = (e: PointerEvent) => {
    const activePointerId =
      this.duplicatePlacement?.pointerId ??
      this.movePlacement?.pointerId ??
      this.frameActionDrag?.pointerId;
    if (activePointerId !== undefined && e.pointerId !== activePointerId) return;
    this.duplicatePlacement = null;
    this.movePlacement = null;
    this.moveDelta = 0;
    this.frameActionDrag = null;
    this.unbindFrameActionDragListeners();
    this.requestUpdate();
  };

  private readonly globalFrameDuplicateDragEndHandler = (e: Event) => {
    if (!this.duplicatePlacement && !this.movePlacement) return;
    this.onFrameActionDragUp(e as PointerEvent);
  };

  private finalizeDuplicatePlacement() {
    const placement = this.duplicatePlacement;
    if (!placement) return;
    const delta = this.moveDelta;
    this.duplicatePlacement = null;
    this.moveDelta = 0;
    if (delta === 0) return;
    this.emit("frames-duplicate-drag-end", {
      layerIds: placement.layerIds,
      start: placement.sourceStart,
      end: placement.sourceEnd,
      delta,
    });
  }

  private finalizeMovePlacement(openActionsAfter = false) {
    const placement = this.movePlacement;
    if (!placement) return;
    const delta = this.moveDelta;
    this.movePlacement = null;
    this.moveDelta = 0;
    if (delta === 0) {
      if (openActionsAfter && this.frameSelection) this.frameActionsOpen = true;
      return;
    }
    const anchorLayerId =
      this.frameSelection?.anchorLayerId ?? placement.layerIds[0];
    this.emit("frames-move", {
      layerIds: placement.layerIds,
      start: placement.sourceStart,
      end: placement.sourceEnd,
      delta,
    });
    const shifted = shiftedFrameRange(
      placement.sourceStart,
      placement.sourceEnd,
      delta,
      this.timeline.value.duration,
    );
    this.frameSelection = {
      ...shifted,
      layerIds: placement.layerIds,
      anchorLayerId,
    };
    this.frameActionsOpen = openActionsAfter;
    this.syncEmfToSelection();
  }

  private layerKindOf(layerId: string): LayerKind | undefined {
    return this.layers.value.layers.find((l) => l.id === layerId)?.kind;
  }

  private coveringTween(layerId: string, frame: number): TimelineSpanKeyframe["tween"] {
    const track = this.timeline.value.tracks.find((t) => t.id === layerId);
    return track?.keyframes.find((k) => k.frame <= frame && k.holdUntil >= frame)?.tween;
  }

  private emitTween(layerId: string, frame: number, ease: TweenEase | null) {
    this.emit("keyframe-tween-set", {
      layerId,
      frame,
      tween: ease ? { ease } : null,
    });
  }

  private tweenMark(kf: TimelineSpanKeyframe): string {
    if (!kf.tween) return "";
    return kf.tween.active ? "span-pill--tween" : "span-pill--tween-broken";
  }

  private coveringSpanAt(
    layerId: string,
    frame: number,
  ): { kf: TimelineSpanKeyframe; spanEnd: number } | null {
    const track = this.timeline.value.tracks.find((t) => t.id === layerId);
    if (!track) return null;
    const duration = this.timeline.value.duration;
    for (const kf of track.keyframes) {
      if (kf.blank) continue;
      const spanEnd = keyframeSpanEnd(kf, duration);
      if (kf.frame <= frame && spanEnd >= frame) {
        return { kf, spanEnd };
      }
    }
    return null;
  }

  /**
   * Returns the single non-blank keyframe span represented by `sel`, if `sel`
   * targets a single unlocked layer and covers one keyframe span.
   */
  private singleResizableKeyframeForSelection(
    sel: LayersFrameSelection | null,
  ): { layerId: string; kf: TimelineSpanKeyframe; spanEnd: number } | null {
    if (!sel || sel.layerIds.length !== 1) return null;
    const layerId = sel.layerIds[0]!;
    if (this.isLayerLocked(layerId)) return null;
    const span = this.coveringSpanAt(layerId, sel.end);
    if (!span) return null;
    // Ensure the selection belongs to this single span (not spanning multiple keys).
    if (sel.start < span.kf.frame) return null;
    return { layerId, kf: span.kf, spanEnd: span.spanEnd };
  }

  private stepKeyframeHold(
    layerId: string,
    kf: TimelineSpanKeyframe,
    spanEnd: number,
    delta: number,
  ) {
    const nextEnd = Math.max(kf.frame, Math.min(9998, spanEnd + delta));
    if (nextEnd === spanEnd) return;
    this.emit("keyframe-hold-resize", {
      layerId,
      keyframeStart: kf.frame,
      newHoldUntil: nextEnd,
    });
    if (
      this.frameSelection &&
      this.frameSelection.layerIds.length === 1 &&
      this.frameSelection.layerIds[0] === layerId &&
      this.frameSelection.start >= kf.frame &&
      this.frameSelection.end === spanEnd
    ) {
      this.frameSelection = {
        ...this.frameSelection,
        end: nextEnd,
      };
    }
  }

  private onHoldStepperScrubDown(
    layerId: string,
    kf: TimelineSpanKeyframe,
    spanEnd: number,
    e: PointerEvent,
  ) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (this.isLayerLocked(layerId) || this.holdResize) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const pointerId = e.pointerId;
    this.holdResize = {
      layerId,
      keyframeStart: kf.frame,
      origEnd: spanEnd,
      previewEnd: spanEnd,
      pointerId,
    };
    const pxPerFrame = 14;
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId || !this.holdResize) return;
      ev.preventDefault();
      const delta = Math.round((ev.clientX - startX) / pxPerFrame);
      const nextEnd = Math.max(kf.frame, Math.min(9998, spanEnd + delta));
      if (nextEnd !== this.holdResize.previewEnd) {
        this.holdResize = { ...this.holdResize, previewEnd: nextEnd };
      }
    };
    const finish = (ev: PointerEvent, commit: boolean) => {
      if (ev.pointerId !== pointerId) return;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      const drag = this.holdResize;
      this.holdResize = null;
      if (commit && drag && drag.previewEnd !== drag.origEnd) {
        this.stepKeyframeHold(layerId, kf, drag.origEnd, drag.previewEnd - drag.origEnd);
      }
    };
    const onUp = (ev: PointerEvent) => finish(ev, true);
    const onCancel = (ev: PointerEvent) => finish(ev, false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }

  private renderFrameActionsPopover(sel: { start: number; end: number; anchorLayerId?: string }) {
    if (!this.frameActionsAnchor) return nothing;
    const len = sel.end - sel.start + 1;
    const { x, y } = this.frameActionsAnchor;
    const anchorLayerId = sel.anchorLayerId ?? this.frameSelection?.anchorLayerId;
    const isSymbol = anchorLayerId ? this.layerKindOf(anchorLayerId) === "symbol" : false;
    const isSingleCell =
      len === 1 && (this.frameSelection?.layerIds.length ?? 1) === 1;
    const resizable = this.singleResizableKeyframeForSelection(this.frameSelection);
    const holdLen = resizable ? resizable.spanEnd - resizable.kf.frame + 1 : 0;
    return html`
      <div
        class="frame-actions-fixed"
        style="left: ${x}px; top: ${y}px"
        data-interactive
        @pointerdown=${(e: Event) => e.stopPropagation()}
      >
        ${this.frameActionsOverflowOpen
          ? html`
              <div class="frame-actions-shell frame-actions-overflow">
                <div class="frame-actions-face">
                  <button
                    type="button"
                    class="tl-menu-item"
                    ?disabled=${len < 2 || this.reverseAnimation !== null}
                    @click=${() => {
                      this.frameActionsOverflowOpen = false;
                      this.onFrameActionReverseClick();
                    }}
                  >
                    <span class="tl-menu-item-left">Reverse Frames</span>
                  </button>
                  <button
                    type="button"
                    class="tl-menu-item"
                    @click=${() => {
                      this.frameActionsOverflowOpen = false;
                      this.dismissFrameActionsPopup();
                      this.onCreateTagClick();
                    }}
                  >
                    <span class="tl-menu-item-left">
                      ${phosphorIcon("tag", 13)}
                      <span>Create Frame Tag</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    class="tl-menu-item"
                    @click=${() => {
                      this.frameActionsOverflowOpen = false;
                      this.dismissFrameActionsPopup();
                      this.onEmfToggle();
                    }}
                  >
                    <span class="tl-menu-item-left">
                      ${phosphorIcon("edit-multiple-frames", 13)}
                      <span>Edit Multiple Frames</span>
                    </span>
                    ${this.timeline.value.editMultipleFrames
                      ? html`<span class="tl-menu-check">${phosphorIcon("check", 12)}</span>`
                      : nothing}
                  </button>
                  <div class="tl-menu-divider"></div>
                  <button
                    type="button"
                    class="tl-menu-item"
                    data-help="timeline.to-symbol"
                    @click=${() => {
                      this.frameActionsOverflowOpen = false;
                      this.dismissFrameActionsPopup();
                      this.onFrameActionToSymbolClick();
                    }}
                  >
                    <span class="tl-menu-item-left">
                      ${phosphorIcon("symbol", 13)}
                      <span>Convert to Symbol</span>
                    </span>
                  </button>
                </div>
              </div>
            `
          : nothing}
        <div class="frame-actions-shell">
          <div class="frame-actions-face">
            ${resizable
              ? html`
                  <div class="hold-stepper" title="Adjust hold length (ripple-pushes later keys; drag number to scrub)">
                    <button
                      type="button"
                      class="hold-stepper-btn"
                      aria-label="Shorten hold by 1 frame"
                      ?disabled=${holdLen <= 1}
                      @click=${() =>
                        this.stepKeyframeHold(resizable.layerId, resizable.kf, resizable.spanEnd, -1)}
                    >−</button>
                    <span
                      class="hold-stepper-val"
                      @pointerdown=${(e: PointerEvent) =>
                        this.onHoldStepperScrubDown(resizable.layerId, resizable.kf, resizable.spanEnd, e)}
                    >${holdLen}f</span>
                    <button
                      type="button"
                      class="hold-stepper-btn"
                      aria-label="Extend hold by 1 frame"
                      @click=${() =>
                        this.stepKeyframeHold(resizable.layerId, resizable.kf, resizable.spanEnd, 1)}
                    >+</button>
                  </div>
                `
              : nothing}
            ${isSymbol && anchorLayerId
              ? this.renderSymbolFrameActions(anchorLayerId, sel.start)
              : isSingleCell
                ? html`
                    <button
                      type="button"
                      class="frame-action-btn icon-only"
                      data-help="timeline.keyframe"
                      title="Insert keyframe"
                      aria-label="Insert keyframe"
                      @click=${() => {
                        this.dismissFrameActionsPopup();
                        this.emit("keyframe-add", { blank: false });
                      }}
                    >${phosphorIcon("keyframe-add", 15)}</button>
                    <button
                      type="button"
                      class="frame-action-btn icon-only"
                      data-help="timeline.blank"
                      title="Insert blank keyframe"
                      aria-label="Insert blank keyframe"
                      @click=${() => {
                        this.dismissFrameActionsPopup();
                        this.emit("keyframe-add", { blank: true });
                      }}
                    >${phosphorIcon("keyframe-blank", 15)}</button>
                  `
                : html`
                    <button
                      type="button"
                      class="frame-action-btn"
                      title="Fill holds toward the next drawing"
                      aria-label="Auto morph"
                      @click=${(e: Event) => {
                        this.frameActionsOverflowOpen = false;
                        this.onFrameActionAutoMorphClick(e.currentTarget as HTMLElement);
                      }}
                    >Morph</button>
                  `}
            <button
              type="button"
              class="frame-action-btn draggable"
              title="Duplicate (click or drag to place)"
              aria-label="Duplicate"
              @pointerdown=${this.onFrameActionDuplicateDown}
              @click=${() => {
                if (this.suppressFrameActionClick === "duplicate") {
                  this.suppressFrameActionClick = null;
                  return;
                }
                if (this.frameActionDrag) return;
                this.onFrameActionDuplicateClick();
              }}
            ><span>Duplicate</span><span class="frame-action-drag-hint" aria-hidden="true">↔</span></button>
            <button
              type="button"
              class="frame-action-btn icon-only negative"
              title="Delete keyframes"
              aria-label="Delete"
              @click=${() => this.onFrameActionDeleteClick()}
            >${phosphorIcon("trash", 14)}</button>
            <button
              type="button"
              class="frame-action-btn icon-only ${this.frameActionsOverflowOpen ? "active" : ""}"
              title="More frame actions"
              aria-label="More frame actions"
              aria-expanded=${this.frameActionsOverflowOpen ? "true" : "false"}
              @click=${() => {
                this.frameActionsOverflowOpen = !this.frameActionsOverflowOpen;
              }}
            >${phosphorIcon("dots-three", 15)}</button>
          </div>
        </div>
      </div>
    `;
  }

  private gotoAt(layerId: string, frame: number) {
    return this.timeline.value.tracks
      .find((t) => t.id === layerId)
      ?.gotos?.find((g) => g.frame === frame);
  }

  private renderSymbolFrameActions(layerId: string, frame: number) {
    const tween = this.coveringTween(layerId, frame);
    const marker = this.gotoAt(layerId, frame);
    return html`<span class="symbol-frame-actions">
      <button
        type="button"
        class="frame-action-btn ${tween ? "active" : ""}"
        title=${tween ? `Tween · ${TWEEN_EASE_LABEL[tween.ease]}` : "Enable tween to the next keyframe"}
        aria-label="Tween"
        @click=${() => {
          if (!tween) {
            this.emitTween(layerId, frame, "linear");
            return;
          }
          this.dismissFrameActionsPopup();
          this.openTweenEditor(layerId, frame);
        }}
      >Tween</button>
      <button
        type="button"
        class="frame-action-btn ${marker ? "active" : ""}"
        title=${marker ? `Goto ${marker.label}` : "Add goto marker"}
        aria-label="Goto"
        @click=${() => {
          if (!marker) {
            this.emitGoto(layerId, frame, { kind: "frame", frame: 0 });
            return;
          }
          this.dismissFrameActionsPopup();
          this.openGotoEditor(layerId, frame);
        }}
      >Goto</button>
    </span>`;
  }

  private onEmfToggle() {
    if (this.timeline.value.editMultipleFrames) {
      const sel = this.frameSelection;
      this.emit("frames-edit-multiple", {
        ...(sel ? layerActionDetail(sel) : { start: 0, end: 0 }),
        enabled: false,
      });
      return;
    }

    let sel = this.frameSelection;
    if (!sel) {
      const { layers, activeLayerId } = this.layers.value;
      const vectorIds = layers
        .filter((l) => l.kind === "regular" && !l.locked && l.visible)
        .reverse()
        .map((l) => l.id);
      if (vectorIds.length === 0) return;
      const layerIds =
        activeLayerId && vectorIds.includes(activeLayerId)
          ? [activeLayerId]
          : vectorIds;
      const duration = Math.max(1, this.timeline.value.duration);
      const cur = clampFrameToDuration(this.timeline.value.currentFrame, duration);
      const start = duration <= 8 ? 0 : Math.max(0, cur - 2);
      const end = duration <= 8 ? duration - 1 : Math.min(duration - 1, cur + 2);
      sel = {
        layerIds,
        anchorLayerId: layerIds[0]!,
        start,
        end,
      };
      this.frameSelection = sel;
      this.frameActionsOpen = false;
    }

    this.emit("frames-edit-multiple", {
      ...layerActionDetail(sel),
      enabled: true,
    });
  }

  /** Current timeline frame-range selection, if any. */
  getFrameSelection(): LayersFrameSelection | null {
    return this.frameSelection;
  }

  /** Clear a frame-range selection and return it, for the Delete key. */
  consumeFrameSelection(): LayersFrameSelection | null {
    const sel = this.frameSelection;
    if (!sel) return null;
    this.clearFrameSelection();
    return sel;
  }

  /** Keep an active EMF session synced to the current cross-layer frame selection. */
  private syncEmfToSelection() {
    if (!this.timeline.value.editMultipleFrames) return;
    const sel = this.frameSelection;
    if (!sel) {
      this.emit("frames-edit-multiple", { start: 0, end: 0, enabled: false });
      return;
    }
    this.emit("frames-edit-multiple", {
      ...layerActionDetail(sel),
      enabled: true,
    });
  }

  private selectLayer(layerId: string) {
    this.emit("layer-select", layerId);
  }

  protected firstUpdated() {
    this.style.setProperty("--frame-cell-w", `${this.frameCellW}px`);
    this.setupFramesResizeObserver();
    this.syncTimelineStrip();
  }

  private setupFramesResizeObserver() {
    this.framesResizeObserver?.disconnect();
    this.framesResizeObserver = new ResizeObserver(() => {
      this.syncTimelineStrip();
    });
    const vp = this.framesViewportEl();
    const bar = this.renderRoot.querySelector<HTMLElement>(".view-range-bar");
    if (vp) this.framesResizeObserver.observe(vp);
    if (bar) this.framesResizeObserver.observe(bar);
  }

  updated(changedProperties: Map<string, unknown>) {
    super.updated(changedProperties);

    // Locked layers cannot stay in a frame-range selection.
    this.pruneLockedFromFrameSelection();

    // Follow the playhead during playback.
    const frame = this.timeline.value.currentFrame;
    if (frame !== this.lastSeenFrame) {
      this.lastSeenFrame = frame;
      if (!this.scrubbing) this.ensureFrameVisible(frame);
    }

    // Ruler marks are duration-guarded; patch playhead chrome.
    this.syncPlayheadChrome(this.chromePlayheadFrame, frame);

    // Duration and frame changes move the strip's ruler/flag; scrolling is
    // handled by the viewport's @scroll listener.
    this.syncTimelineStrip();

    void this.updateComplete.then(() => this.syncFrameActionsAnchor());

    if (changedProperties.has("editingLayerId") && this.editingLayerId) {
      void this.updateComplete.then(() => {
        const input = this.renderRoot.querySelector<HTMLInputElement>(
          `[data-layer-edit="${this.editingLayerId}"]`,
        );
        input?.focus();
        input?.select();
      });
    }

    void this.updateComplete.then(() => this.syncTagActionsAnchor());
    void this.updateComplete.then(() => this.syncGotoAnchor());
    void this.updateComplete.then(() => this.syncTweenAnchor());

    if (changedProperties.has("tagActionsId") && this.tagActionsId) {
      void this.updateComplete.then(() => {
        const input = this.renderRoot.querySelector<HTMLInputElement>(
          `[data-tag-edit="${this.tagActionsId}"]`,
        );
        input?.focus();
        input?.select();
      });
    }

    // Drop the menu if the tag was deleted / carved away.
    if (
      this.tagActionsId &&
      !this.timeline.value.tags.some((t) => t.id === this.tagActionsId)
    ) {
      this.dismissTagActions();
    }
    if (this.gotoEditor && !this.gotoAt(this.gotoEditor.layerId, this.gotoEditor.frame)) {
      this.dismissGotoEditor();
    }
    if (this.tweenEditor && !this.coveringTween(this.tweenEditor.layerId, this.tweenEditor.frame)) {
      this.dismissTweenEditor();
    }
  }

  // ---- Playhead scrubbing --------------------------------------------

  private framesViewportEl(): HTMLElement | null {
    return this.renderRoot.querySelector<HTMLElement>(".frames-viewport");
  }

  private layerScrollEl(): HTMLElement | null {
    return this.renderRoot.querySelector<HTMLElement>(".layer-scroll");
  }

  /** One-finger touch pan started outside frame cells (e.g. layer list / empty strip). */
  private wrapTouchPan: { pointerId: number; lastX: number; lastY: number } | null =
    null;
  /**
   * Apple Pencil tap that may need a synthetic click. iPadOS often delivers
   * pointer events for a pencil but never the click buttons are bound to.
   */
  private penTap: {
    pointerId: number;
    x: number;
    y: number;
    clicked: boolean;
  } | null = null;

  /**
   * Scroll layers (dy) and frames (dx). Returns true if either axis moved.
   * Positive dy scrolls down; positive dx scrolls right (content leftward).
   */
  private applyLayersScroll(dx: number, dy: number): boolean {
    const layerScroll = this.layerScrollEl();
    const framesVp = this.framesViewportEl();
    if (!layerScroll || !framesVp) return false;

    let handled = false;
    if (dy !== 0) {
      const prev = layerScroll.scrollTop;
      const max = Math.max(0, layerScroll.scrollHeight - layerScroll.clientHeight);
      const next = Math.max(0, Math.min(max, prev + dy));
      if (next !== prev) {
        layerScroll.scrollTop = next;
        handled = true;
      }
    }
    if (dx !== 0) {
      const prev = framesVp.scrollLeft;
      const max = Math.max(0, framesVp.scrollWidth - framesVp.clientWidth);
      const next = Math.max(0, Math.min(max, prev + dx));
      if (next !== prev) {
        framesVp.scrollLeft = next;
        handled = true;
      }
    }
    return handled;
  }

  private clearCellLongPress() {
    if (this.cellLongPressTimer !== null) {
      clearTimeout(this.cellLongPressTimer);
      this.cellLongPressTimer = null;
    }
  }

  /**
   * Apply vertical delta to the layer list and horizontal delta to the
   * frames strip in one gesture (trackpad diagonals, shift+wheel, etc.).
   */
  private onLayersWheel = (e: WheelEvent) => {
    const layerScroll = this.layerScrollEl();
    const framesVp = this.framesViewportEl();
    if (!layerScroll || !framesVp) return;

    let dx = e.deltaX;
    let dy = e.deltaY;
    if (e.deltaMode === 1) {
      dx *= 16;
      dy *= 16;
    } else if (e.deltaMode === 2) {
      dx *= framesVp.clientWidth;
      dy *= layerScroll.clientHeight;
    }

    // Ctrl/Cmd + Wheel (and trackpad pinch): cursor-anchored timeline zoom.
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      const prevW = this.frameCellW;
      const vpRect = framesVp.getBoundingClientRect();
      const pointerOffsetX = Math.max(0, Math.min(vpRect.width, e.clientX - vpRect.left));
      const anchorFrame = (framesVp.scrollLeft + pointerOffsetX) / Math.max(1, prevW);
      const factor = Math.exp(-dy * 0.004);
      this.setFrameCellWidth(prevW * factor);
      framesVp.scrollLeft = Math.max(0, anchorFrame * this.frameCellW - pointerOffsetX);
      this.syncTimelineStrip();
      return;
    }

    // Mouse wheels often report shift+vertical as horizontal intent.
    if (e.shiftKey && Math.abs(dy) >= Math.abs(dx)) {
      dx = dy;
      dy = 0;
    }

    if (this.applyLayersScroll(dx, dy)) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  private onLayersWrapPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== "touch") return;
    if (
      this.cellDrag ||
      this.rowDrag ||
      this.frameActionDrag ||
      this.duplicatePlacement ||
      this.movePlacement ||
      this.audioDrag ||
      this.scrubbing
    ) {
      return;
    }
    const top = e.composedPath().find((n): n is Element => n instanceof Element);
    if (
      top?.closest(
        "button, input, textarea, select, .layer-drag-handle, .audio-clip, flipcel-scrollbar",
      )
    ) {
      return;
    }
    this.clearWrapTouchPan();
    this.wrapTouchPan = {
      pointerId: e.pointerId,
      lastX: e.clientX,
      lastY: e.clientY,
    };
    window.addEventListener("pointermove", this.onWrapTouchPanMove);
    window.addEventListener("pointerup", this.onWrapTouchPanEnd);
    window.addEventListener("pointercancel", this.onWrapTouchPanEnd);
  };

  private onWrapTouchPanMove = (e: PointerEvent) => {
    const pan = this.wrapTouchPan;
    if (!pan || e.pointerId !== pan.pointerId) return;
    const dx = pan.lastX - e.clientX;
    const dy = pan.lastY - e.clientY;
    pan.lastX = e.clientX;
    pan.lastY = e.clientY;
    if (dx !== 0 || dy !== 0) {
      this.applyLayersScroll(dx, dy);
    }
  };

  private onWrapTouchPanEnd = (e: PointerEvent) => {
    if (!this.wrapTouchPan || e.pointerId !== this.wrapTouchPan.pointerId) return;
    this.clearWrapTouchPan();
  };

  private clearWrapTouchPan() {
    this.wrapTouchPan = null;
    window.removeEventListener("pointermove", this.onWrapTouchPanMove);
    window.removeEventListener("pointerup", this.onWrapTouchPanEnd);
    window.removeEventListener("pointercancel", this.onWrapTouchPanEnd);
  }

  /**
   * html/body use touch-action: none so the canvas doesn't scroll. iPadOS
   * Scribble then drops Apple Pencil pointer and click events on that region
   * unless touchmove is cancelled. Finger taps already work with this.
   */
  private onPencilTouchMove = (e: TouchEvent) => {
    const top = e.composedPath()[0];
    if (top instanceof Element && top.closest("input, textarea, select")) return;
    if (e.cancelable) e.preventDefault();
  };

  private onPenPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== "pen" || e.button !== 0) return;
    this.penTap = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, clicked: false };
  };

  private onPenClick = () => {
    if (this.penTap) this.penTap.clicked = true;
  };

  private onPenPointerCancel = (e: PointerEvent) => {
    if (this.penTap?.pointerId === e.pointerId) this.penTap = null;
  };

  private penClickControl(e: PointerEvent): HTMLElement | null {
    const top = e.composedPath().find((n): n is Element => n instanceof Element);
    if (!top || top.closest("input, textarea, select")) return null;
    const button = top.closest("button, a");
    if (button instanceof HTMLButtonElement) return button.disabled ? null : button;
    if (button instanceof HTMLElement) return button;
    const row = top.closest(".layer-item");
    return row instanceof HTMLElement ? row : null;
  }

  private onPenPointerUp = (e: PointerEvent) => {
    const tap = this.penTap;
    if (!tap || tap.pointerId !== e.pointerId) return;
    const moved =
      this.rowDrag?.active === true ||
      Math.hypot(e.clientX - tap.x, e.clientY - tap.y) >= 8;
    const control = moved ? null : this.penClickControl(e);
    if (control?.hasAttribute("data-help-suppress-click")) tap.clicked = true;
    requestAnimationFrame(() => {
      if (this.penTap === tap) this.penTap = null;
      if (tap.clicked || !control?.isConnected) return;
      control.click();
    });
  };

  private clearCellDragListeners() {
    window.removeEventListener("pointermove", this.onCellMove);
    window.removeEventListener("pointerup", this.onCellUp);
    window.removeEventListener("pointercancel", this.onCellCancel);
    window.removeEventListener("pointerdown", this.onCellMultiTouchCancel, true);
  }

  private bindCellDragListeners() {
    this.clearCellDragListeners();
    window.addEventListener("pointermove", this.onCellMove);
    window.addEventListener("pointerup", this.onCellUp);
    window.addEventListener("pointercancel", this.onCellCancel);
    window.addEventListener("pointerdown", this.onCellMultiTouchCancel, true);
  }

  private onCellMultiTouchCancel = (e: PointerEvent) => {
    if (!this.cellDrag || e.pointerId === this.cellDrag.pointerId) return;
    if (e.pointerType !== "touch") return;
    this.clearCellLongPress();
    this.clearCellDragListeners();
    this.cellDrag = null;
    this.requestUpdate();
  };

  /**
   * Keeps the fixed timeline strip mirroring the frames viewport: the
   * ruler numbers are translated by the scroll offset and the playhead
   * flag is placed over the current frame. Imperative so horizontal
   * scrolling never forces a Lit re-render.
   */
  private syncTimelineStrip = () => {
    const vp = this.framesViewportEl();
    if (!vp) return;
    const scrollLeft = vp.scrollLeft;
    const ruler = this.renderRoot.querySelector<HTMLElement>(".strip-ruler-content");
    if (ruler) ruler.style.transform = `translateX(${-scrollLeft}px)`;
    const tags = this.renderRoot.querySelector<HTMLElement>(".timeline-tags-content");
    if (tags) tags.style.transform = `translateX(${-scrollLeft}px)`;
    const flag = this.renderRoot.querySelector<HTMLElement>(".strip-playhead");
    if (flag) {
      const x =
        (this.timeline.value.currentFrame + 0.5) * this.frameCellWidth() - scrollLeft;
      flag.style.left = `${x}px`;
    }
    this.syncViewRangeChrome();
  };

  /** Updates the grey view/scale range thumb to reflect current scroll and `--frame-cell-w`. */
  private syncViewRangeChrome() {
    const vp = this.framesViewportEl();
    const bar = this.renderRoot.querySelector<HTMLElement>(".view-range-bar");
    const thumb = this.renderRoot.querySelector<HTMLElement>(".view-range-thumb");
    if (!vp || !bar || !thumb) return;

    const duration = Math.max(1, this.timeline.value.duration);
    const cellW = this.frameCellWidth();
    const totalW = Math.max(1, duration * cellW);
    const vpW = Math.max(1, vp.clientWidth);
    const spanFrac = Math.min(1, vpW / totalW);
    const maxScroll = Math.max(0, totalW - vpW);
    const startFrac = maxScroll > 0 ? Math.min(1 - spanFrac, vp.scrollLeft / totalW) : 0;

    const barW = Math.max(1, bar.clientWidth);
    const minThumbPx = Math.min(barW, 24);
    const thumbPx = Math.max(minThumbPx, Math.min(barW, spanFrac * barW));
    const maxLeftPx = Math.max(0, barW - thumbPx);
    const leftPx =
      spanFrac >= 1 || maxScroll <= 0
        ? 0
        : (startFrac / Math.max(1e-6, 1 - spanFrac)) * maxLeftPx;

    thumb.style.left = `${leftPx}px`;
    thumb.style.width = `${thumbPx}px`;
  }

  private setFrameCellWidth(nextW: number) {
    const clamped = Math.max(
      MIN_FRAME_CELL_W,
      Math.min(MAX_FRAME_CELL_W, Math.round(nextW * 10) / 10),
    );
    if (clamped === this.frameCellW) return;
    this.frameCellW = clamped;
    this.style.setProperty("--frame-cell-w", `${clamped}px`);
    this.syncPlayheadChrome(this.chromePlayheadFrame, this.timeline.value.currentFrame);
  }

  private onViewRangeBarDown = (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if ((e.target as HTMLElement | null)?.closest(".view-range-thumb")) return;
    const vp = this.framesViewportEl();
    const bar = e.currentTarget as HTMLElement;
    if (!vp) return;

    e.preventDefault();
    e.stopPropagation();
    const barRect = bar.getBoundingClientRect();
    const duration = Math.max(1, this.timeline.value.duration);
    const cellW = this.frameCellWidth();
    const totalW = Math.max(1, duration * cellW);
    const vpW = Math.max(1, vp.clientWidth);
    const spanFrac = Math.min(1, vpW / totalW);
    const clickFrac = (e.clientX - barRect.left) / Math.max(1, barRect.width);
    const nextStart = Math.max(0, Math.min(1 - spanFrac, clickFrac - spanFrac / 2));
    vp.scrollLeft = nextStart * totalW;
    this.syncTimelineStrip();
  };

  private onFrameScaleInput = (e: Event) => {
    const slider = e.currentTarget as FlipCelSlider;
    const nextW = Number(slider.value);
    if (!Number.isFinite(nextW)) return;
    const vp = this.framesViewportEl();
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
    this.syncTimelineStrip();
  };

  private toggleFrameScaleFit() {
    const vp = this.framesViewportEl();
    const duration = Math.max(1, this.timeline.value.duration);
    if (!vp) return;
    const fitW = Math.max(
      MIN_FRAME_CELL_W,
      Math.min(MAX_FRAME_CELL_W, Math.floor((vp.clientWidth / duration) * 2) / 2),
    );
    const editZoomW = 24;
    const nearFit = Math.abs(this.frameCellW - fitW) < 1.5;
    const nextW = nearFit ? editZoomW : fitW;
    this.setFrameCellWidth(nextW);
    if (nextW === fitW) {
      vp.scrollLeft = 0;
    } else {
      const playheadX = (this.timeline.value.currentFrame + 0.5) * this.frameCellW;
      vp.scrollLeft = Math.max(0, playheadX - vp.clientWidth / 2);
    }
    this.syncTimelineStrip();
  }

  private onViewRangeThumbDown = (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const vp = this.framesViewportEl();
    const bar = this.renderRoot.querySelector<HTMLElement>(".view-range-bar");
    const thumb = this.renderRoot.querySelector<HTMLElement>(".view-range-thumb");
    if (!vp || !bar || !thumb) return;

    e.preventDefault();
    e.stopPropagation();
    this.clearViewRangeDrag();

    const barRect = bar.getBoundingClientRect();
    const duration = Math.max(1, this.timeline.value.duration);
    const startTotalW = Math.max(1, duration * this.frameCellWidth());
    const startVpW = Math.max(1, vp.clientWidth);
    const spanFrac = Math.min(1, startVpW / startTotalW);
    const maxScroll = Math.max(0, startTotalW - startVpW);
    const startFrac = maxScroll > 0 ? Math.min(1 - spanFrac, vp.scrollLeft / startTotalW) : 0;

    this.viewRangeDrag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      barWidth: Math.max(1, barRect.width),
      startFrac,
      startTotalW,
      spanFrac,
    };
    thumb.classList.add("dragging");
    window.addEventListener("pointermove", this.onViewRangeMove);
    window.addEventListener("pointerup", this.onViewRangeUp);
    window.addEventListener("pointercancel", this.onViewRangeUp);
  };

  private readonly onViewRangeMove = (e: PointerEvent) => {
    const d = this.viewRangeDrag;
    if (!d || e.pointerId !== d.pointerId) return;
    const vp = this.framesViewportEl();
    if (!vp) return;

    e.preventDefault();
    const dFrac = (e.clientX - d.startX) / d.barWidth;
    const maxStart = Math.max(0, 1 - d.spanFrac);
    const nextStart = Math.max(0, Math.min(maxStart, d.startFrac + dFrac));
    vp.scrollLeft = nextStart * d.startTotalW;
    this.syncTimelineStrip();
  };

  private readonly onViewRangeUp = (e: PointerEvent) => {
    const d = this.viewRangeDrag;
    if (!d || e.pointerId !== d.pointerId) return;
    this.clearViewRangeDrag();
  };

  private clearViewRangeDrag() {
    this.viewRangeDrag = null;
    this.renderRoot.querySelector<HTMLElement>(".view-range-thumb")?.classList.remove("dragging");
    window.removeEventListener("pointermove", this.onViewRangeMove);
    window.removeEventListener("pointerup", this.onViewRangeUp);
    window.removeEventListener("pointercancel", this.onViewRangeUp);
  }

  /** Whether a ruler cell shows its frame number without being current. */
  private rulerShowsNumber(frame: number): boolean {
    const cellW = this.frameCellW;
    const step = cellW < 9 ? 20 : cellW < 14 ? 10 : 5;
    return frame === 0 || (frame + 1) % step === 0;
  }

  /**
   * Ruler marks are duration-guarded; playhead chrome is patched here so
   * scrub/playback doesn't rebuild those lists. Ruler cell text is owned
   * imperatively (cells render empty) — writing textContent into Lit-bound
   * children ejects ChildParts and freezes the panel.
   */
  private syncPlayheadChrome(_prevFrame: number, frame: number) {
    const cells = this.renderRoot.querySelectorAll<HTMLElement>(
      ".strip-ruler-content .ruler-cell",
    );
    cells.forEach((cell, f) => {
      const isCurrent = f === frame;
      cell.classList.toggle("current", isCurrent);
      cell.textContent =
        isCurrent || this.rulerShowsNumber(f) ? String(f + 1) : "";
    });

    this.chromePlayheadFrame = frame;
  }

  private onFramesViewportScroll = () => {
    this.syncTimelineStrip();
    // Scroll dismisses the actions popup but keeps the range highlight.
    if (this.frameActionsOpen && !this.cellDrag) {
      this.dismissFrameActionsPopup();
    } else {
      this.syncFrameActionsAnchor();
    }
    if (this.tagActionsId) this.dismissTagActions();
    if (this.gotoEditor) this.dismissGotoEditor();
    if (this.tweenEditor) this.dismissTweenEditor();
    this.dismissDropdownMenus();
  };

  private onLayerScroll = () => {
    if (this.frameActionsOpen && !this.cellDrag) {
      this.dismissFrameActionsPopup();
    } else {
      this.syncFrameActionsAnchor();
    }
    if (this.tagActionsId) this.dismissTagActions();
    if (this.gotoEditor) this.dismissGotoEditor();
    if (this.tweenEditor) this.dismissTweenEditor();
    this.dismissDropdownMenus();
  };

  private dismissDropdownMenus() {
    if (this.addLayerMenuAnchor) this.addLayerMenuAnchor = null;
    if (this.timelineMenuAnchor) this.timelineMenuAnchor = null;
    if (this.layerMenu) this.layerMenu = null;
  }

  private dismissFrameActionsPopup() {
    if (
      !this.frameActionsOpen &&
      this.frameActionsAnchor === null &&
      !this.frameActionsOverflowOpen
    ) {
      return;
    }
    this.frameActionsOpen = false;
    this.frameActionsOverflowOpen = false;
    this.frameActionsAnchor = null;
  }

  private onFrameActionsOutsidePointerDown = (e: PointerEvent) => {
    const path = e.composedPath();
    if (this.addLayerMenuAnchor || this.timelineMenuAnchor || this.layerMenu) {
      let inPopover = false;
      for (const node of path) {
        if (!(node instanceof HTMLElement)) continue;
        if (
          node.classList.contains("tl-popover-menu") ||
          node.hasAttribute("data-add-layer-menu") ||
          node.hasAttribute("data-timeline-menu") ||
          node.hasAttribute("data-layer-menu")
        ) {
          inPopover = true;
          break;
        }
      }
      if (!inPopover) this.dismissDropdownMenus();
    }
    if (this.tagActionsId && !this.tagResize) {
      let inTagUi = false;
      for (const node of path) {
        if (!(node instanceof HTMLElement)) continue;
        if (
          node.classList.contains("tag-actions-fixed") ||
          node.classList.contains("frame-tag")
        ) {
          inTagUi = true;
          break;
        }
      }
      if (!inTagUi) this.dismissTagActions();
    }
    if (this.gotoEditor) {
      let inGotoUi = false;
      for (const node of path) {
        if (!(node instanceof HTMLElement)) continue;
        if (
          node.classList.contains("goto-actions-fixed") ||
          node.classList.contains("goto-marker") ||
          node.hasAttribute("data-goto-trigger")
        ) {
          inGotoUi = true;
          break;
        }
      }
      if (!inGotoUi) this.dismissGotoEditor();
    }
    if (this.tweenEditor) {
      let inTweenUi = false;
      for (const node of path) {
        if (!(node instanceof HTMLElement)) continue;
        if (
          node.classList.contains("tween-actions-fixed") ||
          node.hasAttribute("data-tween-trigger")
        ) {
          inTweenUi = true;
          break;
        }
      }
      if (!inTweenUi) this.dismissTweenEditor();
    }
    if (!this.frameActionsOpen || this.cellDrag || this.frameActionDrag) return;
    for (const node of path) {
      if (
        node instanceof HTMLElement &&
        node.classList.contains("frame-actions-fixed")
      ) {
        return;
      }
    }
    this.dismissFrameActionsPopup();
  };

  /** Clear the frame-range selection (and leave EMF if it was on). */
  private clearFrameSelection() {
    const sel = this.frameSelection;
    if (sel && this.timeline.value.editMultipleFrames) {
      this.emit("frames-edit-multiple", {
        ...layerActionDetail(sel),
        enabled: false,
      });
    }
    this.frameSelection = null;
    this.selectionExpandBase = null;
    this.frameActionsOpen = false;
    this.frameActionsAnchor = null;
    this.lastSelectionTapTime = null;
    this.selectionHoldPop = false;
    this.duplicatePlacement = null;
    this.movePlacement = null;
    this.moveDelta = 0;
  }

  private isAddToSelectionEvent(e: PointerEvent): boolean {
    return eventHasModifier(e, getModifierBinding("mod.addToSelection"));
  }

  /** Expand an existing range to include a frame + layer (display order preserved). */
  private expandFrameSelectionTo(
    base: LayersFrameSelection,
    frame: number,
    layerId: string,
  ): LayersFrameSelection {
    const displayIds = this.displayLayerIds();
    const layerIds = displayIds.filter(
      (id) =>
        !this.isLayerLocked(id) &&
        (base.layerIds.includes(id) || id === layerId),
    );
    return {
      start: Math.min(base.start, frame),
      end: Math.max(base.end, frame),
      layerIds: layerIds.length > 0 ? layerIds : [layerId],
      anchorLayerId: base.anchorLayerId,
    };
  }

  private frameCellWidth(): number {
    const raw = getComputedStyle(this).getPropertyValue("--frame-cell-w");
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : this.frameCellW;
  }

  private frameFromPointer(e: PointerEvent): number {
    const content = this.renderRoot.querySelector<HTMLElement>(".frames-content");
    if (!content) return 0;
    const rect = content.getBoundingClientRect();
    const frame = Math.floor((e.clientX - rect.left) / this.frameCellWidth());
    return clampFrameToDuration(frame, this.timeline.value.duration);
  }

  private scrubTo(e: PointerEvent) {
    const frame = this.frameFromPointer(e);
    if (frame !== this.timeline.value.currentFrame) {
      this.emit("frame-select", { frame, navigateOnly: true });
    }
    this.ensureFrameVisible(frame);
  }

  /** Nudge the frames viewport so `frame` is fully visible. */
  private ensureFrameVisible(frame: number) {
    const vp = this.framesViewportEl();
    if (!vp) return;
    const cellW = this.frameCellWidth();
    const x = frame * cellW;
    if (x < vp.scrollLeft) {
      vp.scrollLeft = x;
    } else if (x + cellW > vp.scrollLeft + vp.clientWidth) {
      vp.scrollLeft = x + cellW - vp.clientWidth;
    }
  }

  private onScrubDown = (e: PointerEvent) => {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    this.scrubbing = true;
    this.scrubTo(e);
  };

  private onScrubMove = (e: PointerEvent) => {
    if (!this.scrubbing) return;
    e.preventDefault();
    this.scrubTo(e);
  };

  private onScrubUp = (e: PointerEvent) => {
    if (!this.scrubbing) return;
    this.scrubbing = false;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
  };

  // ---- Frame range selection -------------------------------------------

  private beginCellSelectionFromHold(drag: NonNullable<typeof this.cellDrag>) {
    // Long-press armed: start a one-frame selection the user can drag-expand.
    this.frameActionsOpen = false;
    drag.mode = "select";
    if (drag.additive && this.frameSelection) {
      this.selectionExpandBase = {
        ...this.frameSelection,
        layerIds: [...this.frameSelection.layerIds],
      };
      this.frameSelection = this.expandFrameSelectionTo(
        this.selectionExpandBase,
        drag.anchor,
        drag.layerId,
      );
    } else {
      this.selectionExpandBase = null;
      this.frameSelection = {
        start: drag.anchor,
        end: drag.anchor,
        layerIds: [drag.layerId],
        anchorLayerId: drag.layerId,
      };
    }
    this.selectionHoldPop = true;
    try {
      navigator.vibrate?.(10);
    } catch {
      // ignore
    }
    this.requestUpdate();
  }

  private onSelectionHoldPopEnd = (e: AnimationEvent) => {
    if (e.animationName !== "frame-selection-hold-pop") return;
    this.selectionHoldPop = false;
  };

  private onCellDown(layerId: string, frame: number, e: PointerEvent) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.stopPropagation();
    this.clearWrapTouchPan();
    this.dismissDropdownMenus();
    const displayIds = this.displayLayerIds();
    const anchorLayerIndex = displayIds.indexOf(layerId);

    const additive = this.isAddToSelectionEvent(e);

    if (this.isLayerLocked(layerId)) {
      this.clearCellLongPress();
      this.cellDrag = {
        layerId,
        anchorLayerIndex: anchorLayerIndex >= 0 ? anchorLayerIndex : 0,
        anchor: frame,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        mode: "tap",
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        lockedNav: true,
        additive,
      };
      this.bindCellDragListeners();
      return;
    }

    const sel = this.frameSelection;
    const inExistingSelection =
      !additive &&
      sel !== null &&
      sel.layerIds.includes(layerId) &&
      frame >= sel.start &&
      frame <= sel.end;

    this.clearCellLongPress();

    // Pointer down inside an existing selection: dragging moves the selection
    // directly (Alt-drag duplicates); a quick tap toggles the actions popover.
    if (inExistingSelection) {
      this.cellDrag = {
        layerId,
        anchorLayerIndex: anchorLayerIndex >= 0 ? anchorLayerIndex : 0,
        anchor: frame,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        mode: "move-pending",
        pointerId: e.pointerId,
        pointerType: e.pointerType,
        additive: false,
        altDuplicate: e.altKey,
      };
      this.bindCellDragListeners();
      return;
    }

    // Unified pointer state machine (window-bound so touch release/drag never
    // gets lost when leaving a 20px cell):
    // - tap selects the frame silently on release (no auto-popup)
    // - mouse/pen drag expands a range
    // - touch drag before long-press pans the timeline; touch long-press arms drag-select
    this.cellDrag = {
      layerId,
      anchorLayerIndex: anchorLayerIndex >= 0 ? anchorLayerIndex : 0,
      anchor: frame,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      mode: "hold",
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      additive,
    };
    this.bindCellDragListeners();
    if (e.pointerType === "touch") {
      this.cellLongPressTimer = setTimeout(() => {
        this.cellLongPressTimer = null;
        const drag = this.cellDrag;
        if (!drag || drag.mode !== "hold") return;
        this.beginCellSelectionFromHold(drag);
      }, this.cellLongPressMs);
    }
  }

  private onCellContextMenu(layerId: string, frame: number, e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (this.isLayerLocked(layerId)) return;
    this.dismissDropdownMenus();
    const sel = this.frameSelection;
    const inSelection =
      sel !== null &&
      sel.layerIds.includes(layerId) &&
      frame >= sel.start &&
      frame <= sel.end;
    if (!inSelection) {
      this.frameSelection = {
        start: frame,
        end: frame,
        layerIds: [layerId],
        anchorLayerId: layerId,
      };
      this.emit("frame-select", {
        frame,
        layerId,
        navigateOnly: true,
      });
      this.syncEmfToSelection();
    }
    this.frameActionsOpen = true;
    this.frameActionsOverflowOpen = false;
    this.requestUpdate();
  }

  private onCellMove = (e: PointerEvent) => {
    const drag = this.cellDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;

    if (drag.mode === "move-pending") {
      const dx = Math.abs(e.clientX - drag.startX);
      const dy = Math.abs(e.clientY - drag.startY);
      const threshold = Math.max(5, this.frameCellWidth() * 0.4);
      if (dx < threshold && dy < threshold) return;
      const sel = this.frameSelection;
      if (!sel) {
        drag.mode = "tap";
        return;
      }
      e.preventDefault();
      this.frameActionsOpen = false;
      this.frameActionsOverflowOpen = false;
      drag.mode = "move";
      const useDuplicate = drag.altDuplicate || e.altKey;
      if (useDuplicate) {
        drag.directMoveKind = "duplicate";
        this.emit("frames-duplicate-drag-start", {
          layerIds: sel.layerIds,
          start: sel.start,
          end: sel.end,
        });
        this.beginDuplicateDragPreview(
          sel.layerIds,
          sel.start,
          sel.end,
          drag.anchor,
          drag.pointerId,
        );
      } else {
        drag.directMoveKind = "move";
        this.emit("frames-move-drag-start", {
          layerIds: sel.layerIds,
          start: sel.start,
          end: sel.end,
        });
        this.beginMoveDragPreview(
          sel.layerIds,
          sel.start,
          sel.end,
          drag.anchor,
          drag.pointerId,
        );
      }
      this.updateActionPlacementFromPointer(
        e,
        drag.directMoveKind === "duplicate"
          ? this.duplicatePlacement
          : this.movePlacement,
      );
      return;
    }

    if (drag.mode === "move") {
      this.updateActionPlacementFromPointer(
        e,
        drag.directMoveKind === "duplicate"
          ? this.duplicatePlacement
          : this.movePlacement,
      );
      return;
    }

    if (drag.mode === "pan") {
      const dx = drag.lastX - e.clientX;
      const dy = drag.lastY - e.clientY;
      drag.lastX = e.clientX;
      drag.lastY = e.clientY;
      if (dx !== 0 || dy !== 0) {
        this.applyLayersScroll(dx, dy);
      }
      return;
    }

    if (drag.lockedNav) {
      if (drag.pointerType === "touch") {
        const dist = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
        if (dist >= this.cellTouchPanSlopPx) {
          drag.mode = "pan";
          drag.lastX = e.clientX;
          drag.lastY = e.clientY;
        }
      }
      return;
    }

    if (drag.mode === "hold") {
      if (drag.pointerType === "touch") {
        // Touch drag past slop before long-press → pan the timeline.
        const dist = Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY);
        if (dist >= this.cellTouchPanSlopPx) {
          this.clearCellLongPress();
          drag.mode = "pan";
          drag.lastX = e.clientX;
          drag.lastY = e.clientY;
        }
        return;
      }

      // Mouse / pen: drag past half a cell → range select (skip waiting for hold).
      const dx = Math.abs(e.clientX - drag.startX);
      const dy = Math.abs(e.clientY - drag.startY);
      const thresholdX = this.frameCellWidth() * 0.6;
      const thresholdY = this.layerRowPitch() * 0.6;
      if (dx < thresholdX && dy < thresholdY) return;
      this.clearCellLongPress();
      drag.mode = "select";
      this.frameActionsOpen = false;
      // Seed a one-frame selection so expand has an anchor.
      if (drag.additive && this.frameSelection) {
        this.selectionExpandBase = {
          ...this.frameSelection,
          layerIds: [...this.frameSelection.layerIds],
        };
      } else {
        this.selectionExpandBase = null;
        this.frameSelection = {
          start: drag.anchor,
          end: drag.anchor,
          layerIds: [drag.layerId],
          anchorLayerId: drag.layerId,
        };
      }
    }

    if (drag.mode === "tap") {
      const dx = Math.abs(e.clientX - drag.startX);
      const dy = Math.abs(e.clientY - drag.startY);
      const thresholdX = this.frameCellWidth() * 0.6;
      const thresholdY = this.layerRowPitch() * 0.6;
      if (dx < thresholdX && dy < thresholdY) return;
      drag.mode = "select";
      this.frameActionsOpen = false;
      if (drag.additive && this.frameSelection) {
        this.selectionExpandBase = {
          ...this.frameSelection,
          layerIds: [...this.frameSelection.layerIds],
        };
      } else {
        this.selectionExpandBase = null;
      }
    }
    e.preventDefault();

    if (drag.mode !== "select") return;

    const frame = this.frameFromPointer(e);
    const displayIds = this.displayLayerIds();
    if (displayIds.length === 0) return;
    const layerIndex = this.layerIndexFromPointer(e);
    const layerStart = Math.min(drag.anchorLayerIndex, layerIndex);
    const layerEnd = Math.max(drag.anchorLayerIndex, layerIndex);
    const dragLayerIds = displayIds
      .slice(layerStart, layerEnd + 1)
      .filter((id) => !this.isLayerLocked(id));
    if (dragLayerIds.length === 0) return;
    const base = this.selectionExpandBase;
    const layerIds = base
      ? displayIds.filter(
          (id) =>
            !this.isLayerLocked(id) &&
            (dragLayerIds.includes(id) || base.layerIds.includes(id)),
        )
      : dragLayerIds;
    const start = base
      ? Math.min(drag.anchor, frame, base.start, base.end)
      : Math.min(drag.anchor, frame);
    const end = base
      ? Math.max(drag.anchor, frame, base.start, base.end)
      : Math.max(drag.anchor, frame);
    const cur = this.frameSelection;
    const anchorLayerId = base?.anchorLayerId ?? drag.layerId;
    if (
      !cur ||
      cur.anchorLayerId !== anchorLayerId ||
      cur.start !== start ||
      cur.end !== end ||
      cur.layerIds.length !== layerIds.length ||
      cur.layerIds.some((id, i) => id !== layerIds[i])
    ) {
      this.frameSelection = {
        start,
        end,
        layerIds,
        anchorLayerId,
      };
    }
    // Keep the playhead under the pointer while drag-selecting a range.
    if (frame !== this.timeline.value.currentFrame) {
      this.emit("frame-select", { frame, navigateOnly: true });
    }
    this.ensureFrameVisible(frame);
  };

  private onCellUp = (e: PointerEvent) => {
    const drag = this.cellDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    this.clearCellLongPress();
    this.clearCellDragListeners();
    this.cellDrag = null;

    if (drag.mode === "move") {
      if (drag.directMoveKind === "duplicate") {
        this.finalizeDuplicatePlacement();
      } else {
        this.finalizeMovePlacement(false);
      }
      this.requestUpdate();
      return;
    }

    if (drag.mode === "pan") {
      this.requestUpdate();
      return;
    }

    if (drag.lockedNav) {
      // Locked layers: move the playhead only — no range select / hold toggle.
      this.emit("frame-select", {
        frame: drag.anchor,
        navigateOnly: true,
      });
      this.requestUpdate();
      return;
    }

    // Released before dragging inside an existing selection: toggle actions popover.
    if (drag.mode === "move-pending") {
      const now = performance.now();
      if (
        this.lastSelectionTapTime !== null &&
        now - this.lastSelectionTapTime < 320 &&
        this.frameActionsOpen
      ) {
        this.clearFrameSelection();
      } else {
        this.lastSelectionTapTime = now;
        this.frameActionsOpen = !this.frameActionsOpen;
        this.frameActionsOverflowOpen = false;
      }
      this.emit("frame-select", {
        frame: drag.anchor,
        layerId: drag.layerId,
        navigateOnly: true,
      });
      this.requestUpdate();
      return;
    }

    // Released before long-press: treat as a quick tap (silent navigate + select).
    if (drag.mode === "hold") {
      drag.mode = "tap";
    }

    if (drag.mode === "tap") {
      if (drag.additive) {
        // Add-to-selection: extend the range (or start a one-frame selection).
        const base = this.frameSelection;
        this.frameSelection = base
          ? this.expandFrameSelectionTo(base, drag.anchor, drag.layerId)
          : {
              start: drag.anchor,
              end: drag.anchor,
              layerIds: [drag.layerId],
              anchorLayerId: drag.layerId,
            };
        this.selectionExpandBase = null;
        this.frameActionsOpen = false;
        this.frameActionsOverflowOpen = false;
        this.lastSelectionTapTime = null;
        this.emit("frame-select", {
          frame: drag.anchor,
          layerId: drag.layerId,
          navigateOnly: true,
        });
        this.syncEmfToSelection();
      } else {
        // Span-first selection: clicking a held drawing selects its whole span
        // for easy dragging/retiming, while still placing the playhead on the
        // exact clicked frame so +Keyframe / +Blank splits right where clicked.
        const covering = this.coveringSpanAt(drag.layerId, drag.anchor);
        this.frameSelection = covering
          ? {
              start: covering.kf.frame,
              end: covering.spanEnd,
              layerIds: [drag.layerId],
              anchorLayerId: drag.layerId,
            }
          : {
              start: drag.anchor,
              end: drag.anchor,
              layerIds: [drag.layerId],
              anchorLayerId: drag.layerId,
            };
        this.selectionExpandBase = null;
        this.frameActionsOpen = false;
        this.frameActionsOverflowOpen = false;
        this.lastSelectionTapTime = performance.now();
        this.emit("frame-select", {
          frame: drag.anchor,
          layerId: drag.layerId,
          navigateOnly: true,
        });
        this.syncEmfToSelection();
      }
    } else if (drag.mode === "select") {
      this.selectionExpandBase = null;
      this.frameActionsOpen = false;
      this.frameActionsOverflowOpen = false;
      this.lastSelectionTapTime = null;
      // Multi-layer range: activate the layer under the pointer at release
      // (the last layer the selection reached). Single-layer keeps the anchor.
      if (this.frameSelection) {
        const displayIds = this.displayLayerIds();
        const endIndex = this.layerIndexFromPointer(e);
        const endLayerId =
          displayIds[endIndex] ?? this.frameSelection.anchorLayerId;
        const activateId = this.isLayerLocked(endLayerId)
          ? this.frameSelection.anchorLayerId
          : endLayerId;
        const frame = this.frameFromPointer(e);
        this.emit("frame-select", {
          frame,
          layerId: activateId,
          navigateOnly: true,
        });
        this.syncEmfToSelection();
      }
    }

    // cellDrag is not @state — re-render so selection highlight updates.
    this.requestUpdate();
  };

  private onCellCancel = (e: PointerEvent) => {
    const drag = this.cellDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    this.clearCellLongPress();
    this.clearCellDragListeners();
    this.cellDrag = null;
    this.duplicatePlacement = null;
    this.movePlacement = null;
    this.moveDelta = 0;
    this.requestUpdate();
  };

  // ---- Direct span right-edge drag (ripple-push hold resize) -----------

  private onHoldResizeDown(
    layerId: string,
    keyframeStart: number,
    origEnd: number,
    e: PointerEvent,
  ) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (this.isLayerLocked(layerId) || this.holdResize) return;
    e.preventDefault();
    e.stopPropagation();
    this.dismissFrameActionsPopup();
    this.dismissDropdownMenus();
    this.holdResize = {
      layerId,
      keyframeStart,
      origEnd,
      previewEnd: origEnd,
      pointerId: e.pointerId,
    };
    window.addEventListener("pointermove", this.onHoldResizeMove);
    window.addEventListener("pointerup", this.onHoldResizeUp);
    window.addEventListener("pointercancel", this.onHoldResizeCancel);
  }

  private onHoldResizeMove = (e: PointerEvent) => {
    const drag = this.holdResize;
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    const content = this.renderRoot.querySelector<HTMLElement>(".frames-content");
    if (!content) return;
    const rect = content.getBoundingClientRect();
    const rawFrame = Math.floor((e.clientX - rect.left) / this.frameCellWidth());
    const nextEnd = Math.max(drag.keyframeStart, Math.min(9998, rawFrame));
    if (nextEnd !== drag.previewEnd) {
      this.holdResize = { ...drag, previewEnd: nextEnd };
    }
    this.ensureFrameVisible(Math.min(nextEnd, this.timeline.value.duration - 1));
  };

  private onHoldResizeUp = (e: PointerEvent) => {
    const drag = this.holdResize;
    if (!drag || e.pointerId !== drag.pointerId) return;
    this.clearHoldResizeListeners();
    if (drag.previewEnd !== drag.origEnd) {
      this.emit("keyframe-hold-resize", {
        layerId: drag.layerId,
        keyframeStart: drag.keyframeStart,
        newHoldUntil: drag.previewEnd,
      });
      if (
        this.frameSelection &&
        this.frameSelection.layerIds.length === 1 &&
        this.frameSelection.layerIds[0] === drag.layerId &&
        this.frameSelection.start >= drag.keyframeStart &&
        this.frameSelection.end === drag.origEnd
      ) {
        this.frameSelection = {
          ...this.frameSelection,
          end: drag.previewEnd,
        };
      }
    }
  };

  private onHoldResizeCancel = (e: PointerEvent) => {
    const drag = this.holdResize;
    if (!drag || e.pointerId !== drag.pointerId) return;
    this.clearHoldResizeListeners();
  };

  private clearHoldResizeListeners() {
    window.removeEventListener("pointermove", this.onHoldResizeMove);
    window.removeEventListener("pointerup", this.onHoldResizeUp);
    window.removeEventListener("pointercancel", this.onHoldResizeCancel);
    this.holdResize = null;
  }

  private startLayerRename(layerId: string, currentName: string, e: Event) {
    e.stopPropagation();
    this.editingLayerId = layerId;
    this.editingName = currentName;
  }

  private onCreateTagClick() {
    const sel = this.frameSelection;
    if (sel) {
      this.emit("tag-add", { start: sel.start, end: sel.end });
      return;
    }
    // No selection: prefer 3 frames from the playhead, stopping short of
    // any existing tag (or the end of the timeline).
    const range = this.defaultTagRangeFromPlayhead();
    if (!range) return;
    this.emit("tag-add", range);
  }

  /**
   * Default untagged span starting at the playhead: up to 3 frames, or
   * fewer if another tag / the duration cuts it short. Null if the
   * playhead frame is already tagged.
   */
  private defaultTagRangeFromPlayhead(): { start: number; end: number } | null {
    const start = this.timeline.value.currentFrame;
    const last = this.timeline.value.duration - 1;
    const tags = this.timeline.value.tags;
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

  /** Tags for render, with live carve preview while resizing. */
  private displayTags(): FrameTag[] {
    const tags = this.timeline.value.tags;
    const drag = this.tagResize;
    if (!drag) return tags;
    let n = 0;
    return (
      applyFrameTagResize(
        tags,
        drag.id,
        drag.start,
        drag.end,
        () => `tag-preview-${drag.id}-${n++}`,
      ) ?? tags
    );
  }

  private frameFromStripPointer(e: PointerEvent): number {
    const strip = this.renderRoot.querySelector<HTMLElement>(".timeline-strip");
    if (!strip) return 0;
    const vp = this.framesViewportEl();
    const scrollLeft = vp?.scrollLeft ?? 0;
    const rect = strip.getBoundingClientRect();
    const frame = Math.floor(
      (e.clientX - rect.left + scrollLeft) / this.frameCellWidth(),
    );
    return clampFrameToDuration(frame, this.timeline.value.duration);
  }

  private onTagClick(tag: FrameTag) {
    if (this.suppressTagClick || this.tagResize) return;
    this.dismissFrameActionsPopup();
    this.dismissGotoEditor();
    this.dismissTweenEditor();
    this.tagActionsId = tag.id;
    this.tagActionsName = tag.name;
    this.syncTagActionsAnchor();
    this.emit("frame-select", { frame: tag.start, navigateOnly: true });
  }

  private dismissTagActions() {
    if (this.tagActionsId === null && this.tagActionsAnchor === null) return;
    this.tagActionsId = null;
    this.tagActionsName = "";
    this.tagActionsAnchor = null;
  }

  private showTagActions(): boolean {
    return (
      this.tagActionsId !== null &&
      this.tagResize === null &&
      this.tagActionsAnchor !== null
    );
  }

  private syncTagActionsAnchor() {
    if (!this.tagActionsId || this.tagResize) {
      if (this.tagActionsAnchor !== null) this.tagActionsAnchor = null;
      return;
    }
    const el = this.renderRoot.querySelector<HTMLElement>(
      `.frame-tag[data-tag-id="${this.tagActionsId}"]`,
    );
    if (!el) {
      if (this.tagActionsAnchor !== null) this.tagActionsAnchor = null;
      return;
    }
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const popW = 220;
    const popH = 88;
    let x = rect.left + rect.width / 2;
    let y = rect.top - 4;
    x = Math.max(margin + popW / 2, Math.min(window.innerWidth - margin - popW / 2, x));
    y = Math.max(margin + popH, Math.min(window.innerHeight - margin, y));
    const next = { x, y };
    if (
      this.tagActionsAnchor?.x === next.x &&
      this.tagActionsAnchor?.y === next.y
    ) {
      return;
    }
    this.tagActionsAnchor = next;
  }

  private renderTagActionsPopover() {
    if (!this.showTagActions() || !this.tagActionsId) return nothing;
    const { x, y } = this.tagActionsAnchor!;
    const tagId = this.tagActionsId;
    return html`
      <div
        class="tag-actions-fixed"
        style="left: ${x}px; top: ${y}px"
        data-interactive
        @pointerdown=${(e: Event) => e.stopPropagation()}
      >
        <div class="frame-actions-shell">
          <div class="frame-actions-face">
            <input
              type="text"
              class="tag-action-name"
              data-tag-edit=${tagId}
              .value=${this.tagActionsName}
              aria-label="Tag name"
              @input=${(e: Event) => {
                this.tagActionsName = (e.target as HTMLInputElement).value;
              }}
              @keydown=${(e: KeyboardEvent) => this.onTagActionsNameKeydown(tagId, e)}
              @blur=${() => this.commitTagActionsRename(tagId)}
            />
            <flipcel-dropdown
              compact
              aria-label="Animation type"
              .value=${this.timeline.value.tags.find((t) => t.id === tagId)?.mode ?? "loop"}
              .options=${(["loop", "once", "single"] as const).map((mode) => ({
                value: mode,
                label: this.tagModeLabel(mode),
              }))}
              @change=${(e: CustomEvent<{ value: string }>) => {
                const mode = e.detail.value;
                if (!isSymbolPlayMode(mode)) return;
                this.emit("tag-mode-change", { id: tagId, mode });
              }}
            ></flipcel-dropdown>
            <button
              type="button"
              class="frame-action-btn negative"
              title="Delete tag"
              aria-label="Delete tag"
              @click=${() => this.onTagActionsDeleteClick(tagId)}
            >Delete</button>
          </div>
        </div>
      </div>
    `;
  }

  private onTagEdgeDown(
    tag: FrameTag,
    edge: "start" | "end",
    e: PointerEvent,
  ) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    if (this.tagResize) return;
    // Only resize real document tags (not live-preview split fragments).
    if (!this.timeline.value.tags.some((t) => t.id === tag.id)) return;
    e.preventDefault();
    e.stopPropagation();
    this.dismissTagActions();
    const source = this.timeline.value.tags.find((t) => t.id === tag.id)!;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    this.tagResize = {
      id: source.id,
      edge,
      start: source.start,
      end: source.end,
      pointerId: e.pointerId,
    };
    window.addEventListener("pointermove", this.onTagResizeMove);
    window.addEventListener("pointerup", this.onTagResizeUp);
    window.addEventListener("pointercancel", this.onTagResizeUp);
  }

  private onTagResizeMove = (e: PointerEvent) => {
    const drag = this.tagResize;
    if (!drag || e.pointerId !== drag.pointerId) return;
    e.preventDefault();
    const frame = this.frameFromStripPointer(e);
    if (drag.edge === "start") {
      const start = Math.min(frame, drag.end);
      if (start === drag.start) return;
      this.tagResize = { ...drag, start };
    } else {
      const end = Math.max(frame, drag.start);
      if (end === drag.end) return;
      this.tagResize = { ...drag, end };
    }
    this.ensureFrameVisible(frame);
  };

  private onTagResizeUp = (e: PointerEvent) => {
    const drag = this.tagResize;
    if (!drag || e.pointerId !== drag.pointerId) return;
    window.removeEventListener("pointermove", this.onTagResizeMove);
    window.removeEventListener("pointerup", this.onTagResizeUp);
    window.removeEventListener("pointercancel", this.onTagResizeUp);
    this.suppressTagClick = true;
    queueMicrotask(() => {
      this.suppressTagClick = false;
    });
    const original = this.timeline.value.tags.find((t) => t.id === drag.id);
    if (
      original &&
      (original.start !== drag.start || original.end !== drag.end)
    ) {
      this.emit("tag-resize", {
        id: drag.id,
        start: drag.start,
        end: drag.end,
      });
    }
    this.tagResize = null;
  };

  private clearTagResizeListeners() {
    window.removeEventListener("pointermove", this.onTagResizeMove);
    window.removeEventListener("pointerup", this.onTagResizeUp);
    window.removeEventListener("pointercancel", this.onTagResizeUp);
    this.tagResize = null;
  }

  private commitTagActionsRename(tagId: string) {
    if (this.tagActionsId !== tagId) return;
    const tag = this.timeline.value.tags.find((t) => t.id === tagId);
    const next = this.tagActionsName.trim();
    if (!next) {
      this.tagActionsName = tag?.name ?? "";
      return;
    }
    if (tag && next === tag.name) return;
    this.emit("tag-rename", { id: tagId, name: next });
  }

  private onTagActionsNameKeydown(tagId: string, e: KeyboardEvent) {
    if (e.key === "Enter") {
      e.preventDefault();
      (e.currentTarget as HTMLInputElement).blur();
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      const tag = this.timeline.value.tags.find((t) => t.id === tagId);
      this.tagActionsName = tag?.name ?? "";
      this.dismissTagActions();
    }
  }

  private onTagActionsDeleteClick(tagId: string) {
    this.emit("tag-remove", { id: tagId });
    this.dismissTagActions();
  }

  private commitLayerRename(layerId: string) {
    if (this.editingLayerId !== layerId) return;
    const prev =
      this.layers.value.layers.find((l) => l.id === layerId)?.name ?? "";
    const next = this.editingName.trim();
    this.editingLayerId = null;
    this.editingName = "";
    if (!next || next === prev) return;
    this.emit("layer-rename", { id: layerId, name: next });
  }

  private onRenameKeydown(_layerId: string, e: KeyboardEvent) {
    if (e.key === "Enter") {
      e.preventDefault();
      (e.target as HTMLInputElement).blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.editingLayerId = null;
      this.editingName = "";
    }
  }

  private cancelLayerRename() {
    this.editingLayerId = null;
    this.editingName = "";
  }

  private toggleVisibility(layerId: string, e: Event) {
    e.stopPropagation();
    this.emit("layer-visibility-toggle", layerId);
  }

  private toggleLock(layerId: string, e: Event) {
    e.stopPropagation();
    this.emit("layer-lock-toggle", layerId);
  }

  private mergeDown(layerId: string, e: Event) {
    e.stopPropagation();
    this.emit("layer-merge-down", layerId);
  }

  private openLayerFx(layerId: string, e: Event) {
    e.stopPropagation();
    this.emit("layer-fx-open", {
      layerId,
      anchor: e.currentTarget as HTMLElement,
    });
  }

  private addLayer() {
    const newId = generateLayerId();
    const nonStage = this.layers.value.layers.filter((l) => l.kind !== "stage");
    const layerNumber = nonStage.length + 1;
    this.emit("layer-add", { id: newId, name: `Layer ${layerNumber}`, kind: "regular" });
    this.growAfterAddLayer();
  }

  private async addAudioLayer() {
    const file = await pickMediaFile("audio/*");
    if (!file) return;
    const name = file.name.replace(/\.[^.]+$/, "").trim() || "Audio";
    this.emit("layer-add", { id: generateLayerId(), name, kind: "audio", file });
    this.growAfterAddLayer();
  }

  private async addImageLayer() {
    const file = await pickMediaFile("image/*");
    if (!file) return;
    const name = file.name.replace(/\.[^.]+$/, "").trim() || "Image";
    this.emit("layer-add", { id: generateLayerId(), name, kind: "image", file });
    this.growAfterAddLayer();
  }

  private clearAddLayerLongPress() {
    if (this.addLayerLongPressTimer !== null) {
      clearTimeout(this.addLayerLongPressTimer);
      this.addLayerLongPressTimer = null;
    }
  }

  private menuAnchorBelow(el: HTMLElement, popW = 168, popH = 140) {
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const x = Math.max(
      margin,
      Math.min(window.innerWidth - margin - popW, rect.left),
    );
    const fitsBelow = rect.bottom + 4 + popH <= window.innerHeight - margin;
    const y = fitsBelow
      ? rect.bottom + 4
      : Math.max(margin, rect.top - 4 - popH);
    return { x, y };
  }

  private openAddLayerMenu(trigger: HTMLElement) {
    if (this.addLayerMenuAnchor) {
      this.addLayerMenuAnchor = null;
      return;
    }
    this.dismissFrameActionsPopup();
    this.dismissTagActions();
    this.dismissGotoEditor();
    this.dismissTweenEditor();
    this.timelineMenuAnchor = null;
    this.layerMenu = null;
    this.addLayerMenuAnchor = this.menuAnchorBelow(trigger, 168, 108);
  }

  private openTimelineMenu(trigger: HTMLElement) {
    if (this.timelineMenuAnchor) {
      this.timelineMenuAnchor = null;
      return;
    }
    this.dismissFrameActionsPopup();
    this.dismissTagActions();
    this.dismissGotoEditor();
    this.dismissTweenEditor();
    this.addLayerMenuAnchor = null;
    this.layerMenu = null;
    this.timelineMenuAnchor = this.menuAnchorBelow(trigger, 186, 120);
  }

  private openLayerMenu(layerId: string, trigger: HTMLElement) {
    if (this.layerMenu?.layerId === layerId) {
      this.layerMenu = null;
      return;
    }
    this.dismissFrameActionsPopup();
    this.dismissTagActions();
    this.dismissGotoEditor();
    this.dismissTweenEditor();
    this.addLayerMenuAnchor = null;
    this.timelineMenuAnchor = null;
    const pt = this.menuAnchorBelow(trigger, 176, 180);
    this.layerMenu = { layerId, x: pt.x, y: pt.y, trigger };
  }

  private onLayerContextMenu(layerId: string, e: MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    this.dismissFrameActionsPopup();
    this.dismissTagActions();
    this.dismissGotoEditor();
    this.dismissTweenEditor();
    this.addLayerMenuAnchor = null;
    this.timelineMenuAnchor = null;
    const margin = 8;
    const popW = 176;
    const popH = 180;
    const x = Math.max(margin, Math.min(window.innerWidth - margin - popW, e.clientX));
    const y = Math.max(margin, Math.min(window.innerHeight - margin - popH, e.clientY));
    this.layerMenu = {
      layerId,
      x,
      y,
      trigger: e.currentTarget as HTMLElement,
    };
  }

  private deleteLayerById(layerId: string) {
    const nonStage = this.layers.value.layers.filter((l) => l.kind !== "stage");
    if (layerId === STAGE_LAYER_ID || nonStage.length <= 1) return;
    this.emit("layer-delete", layerId);
  }

  private growAfterAddLayer() {
    const current = this.blockHeight ?? this.getBoundingClientRect().height;
    this.blockHeight = current + this.rowPitch();
    this.fitToViewport();
  }

  private async setImageOnLayer(layerId: string, e: Event) {
    e.stopPropagation();
    const file = await pickMediaFile("image/*");
    if (!file) return;
    this.emit("image-frame-set", { layerId, file });
  }

  private async relinkLayerAsset(layerId: string, assetId: string, kind: LayerKind, e: Event) {
    e.stopPropagation();
    const file = await pickMediaFile(kind === "audio" ? "audio/*" : "image/*");
    if (!file) return;
    this.emit("asset-relink", { layerId, assetId, file });
  }

  private onAudioClipDown(layerId: string, startFrame: number, e: PointerEvent) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.stopPropagation();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    this.audioDrag = {
      layerId,
      origin: startFrame,
      startFrame,
      pointerId: e.pointerId,
      startX: e.clientX,
    };
  }

  private onAudioClipMove = (e: PointerEvent) => {
    const drag = this.audioDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const delta = Math.round((e.clientX - drag.startX) / this.frameCellWidth());
    const track = this.timeline.value.tracks.find((t) => t.id === drag.layerId);
    const len = Math.max(1, track?.audio?.durationFrames ?? 1);
    // Keep at least one frame of the clip inside the timeline.
    const min = -(len - 1);
    const max = Math.max(0, this.timeline.value.duration - 1);
    this.audioDrag = {
      ...drag,
      startFrame: Math.max(min, Math.min(max, drag.origin + delta)),
    };
  };

  private onAudioClipUp = (e: PointerEvent) => {
    const drag = this.audioDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    this.audioDrag = null;
    if (drag.startFrame !== drag.origin) {
      this.emit("audio-clip-move", { layerId: drag.layerId, startFrame: drag.startFrame });
    }
  };

  connectedCallback() {
    super.connectedCallback();
    this.addEventListener("touchmove", this.onPencilTouchMove, { capture: true, passive: false });
    this.addEventListener("pointerdown", this.onPenPointerDown, true);
    this.addEventListener("pointerup", this.onPenPointerUp, true);
    this.addEventListener("pointercancel", this.onPenPointerCancel, true);
    this.addEventListener("click", this.onPenClick, true);
    window.addEventListener("pointerup", this.globalFrameDuplicateDragEndHandler);
    window.addEventListener("pointercancel", this.globalFrameDuplicateDragEndHandler);
    window.addEventListener("blur", this.globalFrameDuplicateDragEndHandler);
    window.addEventListener("pointerdown", this.onFrameActionsOutsidePointerDown, true);
  }

  disconnectedCallback() {
    this.framesResizeObserver?.disconnect();
    this.framesResizeObserver = null;
    this.clearViewRangeDrag();
    this.clearTagResizeListeners();
    this.clearHoldResizeListeners();
    this.clearAddLayerLongPress();
    this.clearCellLongPress();
    this.clearCellDragListeners();
    this.clearWrapTouchPan();
    this.removeEventListener("touchmove", this.onPencilTouchMove, { capture: true });
    this.removeEventListener("pointerdown", this.onPenPointerDown, true);
    this.removeEventListener("pointerup", this.onPenPointerUp, true);
    this.removeEventListener("pointercancel", this.onPenPointerCancel, true);
    this.removeEventListener("click", this.onPenClick, true);
    window.removeEventListener("pointerup", this.globalFrameDuplicateDragEndHandler);
    window.removeEventListener("pointercancel", this.globalFrameDuplicateDragEndHandler);
    window.removeEventListener("blur", this.globalFrameDuplicateDragEndHandler);
    window.removeEventListener("pointerdown", this.onFrameActionsOutsidePointerDown, true);
    this.cancelFrameActionDrag();
    this.cancelRowDrag();
    super.disconnectedCallback();
  }

  // ---- Layer row drag-reorder ------------------------------------------

  /** Row pitch in the list: row height + the list's 2px gap. */
  private rowPitch(): number {
    const raw = getComputedStyle(this).getPropertyValue("--layers-row-size");
    const size = Number.parseFloat(raw);
    return (Number.isFinite(size) && size > 0 ? size : 28) + 2;
  }

  private layerRowEls(): HTMLElement[] {
    return Array.from(
      this.renderRoot.querySelectorAll<HTMLElement>(".layer-list .layer-item"),
    );
  }

  /** Starts from the row's dedicated drag handle. */
  private onRowDown(index: number, e: PointerEvent) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const handle = e.currentTarget as HTMLElement;
    const row = handle.closest<HTMLElement>(".layer-item");
    if (!row) return;
    // Capture on the row: its move/up handlers then receive the whole drag.
    // Assign first so a pencil capture failure still leaves the gesture live.
    this.rowDrag = {
      pointerId: e.pointerId,
      fromIndex: index,
      toIndex: index,
      startY: e.clientY,
      active: false,
      el: row,
    };
    try {
      row.setPointerCapture(e.pointerId);
    } catch {
      // Pointer capture can throw for Apple Pencil; moves over the list still hit each row.
    }
  }

  private activateRowDrag() {
    const drag = this.rowDrag;
    if (!drag || drag.active) return;
    drag.active = true;
    this.cancelLayerRename();
    drag.el.classList.add("dragging");
    drag.el.closest(".layer-list")?.classList.add("reordering");
  }

  private onRowMove = (e: PointerEvent) => {
    const drag = this.rowDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const dy = e.clientY - drag.startY;

    if (!drag.active) {
      if (Math.abs(dy) < 4) return;
      this.activateRowDrag();
    }
    e.preventDefault();

    const rows = this.layerRowEls();
    const pitch = this.rowPitch();
    drag.toIndex = Math.max(
      0,
      Math.min(rows.length - 1, drag.fromIndex + Math.round(dy / pitch)),
    );

    // Preview: the dragged row follows the pointer, displaced rows shift by
    // one pitch. DOM order never changes.
    rows.forEach((row, i) => {
      if (i === drag.fromIndex) {
        row.style.transform = `translateY(${dy}px)`;
      } else if (drag.fromIndex < drag.toIndex && i > drag.fromIndex && i <= drag.toIndex) {
        row.style.transform = `translateY(${-pitch}px)`;
      } else if (drag.fromIndex > drag.toIndex && i >= drag.toIndex && i < drag.fromIndex) {
        row.style.transform = `translateY(${pitch}px)`;
      } else {
        row.style.transform = "";
      }
    });
  };

  private onRowUp = (e: PointerEvent) => {
    const drag = this.rowDrag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const { active, fromIndex, toIndex } = drag;
    this.cancelRowDrag();
    if (!active) return; // plain tap: let the row's @click select the layer

    this.suppressRowClick = true;
    setTimeout(() => (this.suppressRowClick = false), 0);
    if (toIndex === fromIndex) return;

    // The list holds regular layers only, top layer first; Stage renders
    // outside it and always sits at the bottom of the stack.
    const ids = this.layers.value.layers
      .filter((l) => l.kind !== "stage")
      .reverse()
      .map((l) => l.id);
    if (fromIndex >= ids.length || toIndex >= ids.length) return;
    const [moved] = ids.splice(fromIndex, 1);
    ids.splice(toIndex, 0, moved);
    this.emit("layer-reorder", {
      order: [...ids, STAGE_LAYER_ID],
      movedId: moved,
    });
  };

  /** Tear down drag state and the transform/class preview. */
  private cancelRowDrag = () => {
    const drag = this.rowDrag;
    if (!drag) return;
    this.rowDrag = null;
    drag.el.releasePointerCapture?.(drag.pointerId);
    drag.el.classList.remove("dragging");
    drag.el.closest(".layer-list")?.classList.remove("reordering");
    for (const row of this.layerRowEls()) row.style.transform = "";
  };

  /**
   * A layer's frames: a flat row of clickable squares, with the span
   * markers (a dot per single-frame keyframe, a pill per held span; hollow /
   * outlined when blank) drawn in a single overlay on top. `keyframes` is
   * sorted ascending and may be empty (all frames empty).
   */
  private renderFrameStrip(
    layerId: string,
    keyframes: TimelineSpanKeyframe[],
    duration: number,
  ) {
    const sel = this.frameSelection;
    const selected =
      sel !== null && sel.layerIds.includes(layerId)
        ? { start: sel.start, end: sel.end }
        : null;
    const tweenAt = new Map<number, NonNullable<TimelineSpanKeyframe["tween"]>>();
    for (const kf of keyframes) {
      if (!kf.tween) continue;
      const spanEnd = keyframeSpanEnd(kf, duration);
      for (let f = kf.frame; f <= spanEnd; f++) tweenAt.set(f, kf.tween);
    }
    const locked = this.isLayerLocked(layerId);
    const cells = Array.from({ length: duration }, (_, f) => html`
      <button
        type="button"
        class="frame-cell ${
          selected && f >= selected.start && f <= selected.end ? "in-selection" : ""
        }"
        title=${tweenAt.has(f)
          ? `Frame ${f + 1} · Tween (${TWEEN_EASE_LABEL[tweenAt.get(f)!.ease]})`
          : `Frame ${f + 1}`}
        @pointerdown=${(e: PointerEvent) => this.onCellDown(layerId, f, e)}
        @contextmenu=${(e: MouseEvent) => this.onCellContextMenu(layerId, f, e)}
        @click=${(e: Event) => {
          // Don't bubble into the row's layer-select (which switches tools);
          // taps are handled in onCellUp.
          e.stopPropagation();
        }}
      ></button>
    `);

    const dup =
      this.duplicatePlacement?.layerIds.includes(layerId) ? this.duplicatePlacement : null;
    const reversing =
      this.reverseAnimation?.layerIds.includes(layerId) ? this.reverseAnimation : null;
    const cellMoving = selected !== null && this.moveDelta !== 0 && dup === null;
    const dupDelta = dup ? this.moveDelta : 0;
    const dupPreviewing = dup !== null && dupDelta !== 0;
    const resize = this.holdResize?.layerId === layerId ? this.holdResize : null;
    const resizeDelta = resize ? resize.previewEnd - resize.origEnd : 0;

    const moving = cellMoving;
    const spans = keyframes.map((kf) => {
      const baseEnd = keyframeSpanEnd(kf, duration);
      const isResizedKf = resize !== null && kf.frame === resize.keyframeStart;
      const isRippleShifted = resize !== null && kf.frame > resize.keyframeStart;
      const displayStart = isRippleShifted ? kf.frame + resizeDelta : kf.frame;
      const displayEnd = isResizedKf
        ? resize.previewEnd
        : isRippleShifted
          ? baseEnd + resizeDelta
          : baseEnd;
      const spanEnd = baseEnd;
      const len = Math.max(1, displayEnd - displayStart + 1);
      // While the selection is being dragged, the part of the artwork that
      // is leaving fades out (its would-be position renders as a ghost).
      const leaving =
        moving && selected && kf.frame <= selected.end && spanEnd >= selected.start
          ? "moving-out"
          : "";
      const reverseHidden =
        reversing &&
        kf.frame <= reversing.end &&
        spanEnd >= reversing.start
          ? "reverse-hidden"
          : "";
      const resizingClass = isResizedKf ? "resizing-hold" : "";
      // A one-frame span is just a keyframe: a dot (hollow when blank —
      // blank keyframes are always single-frame).
      if (len === 1) {
        const broken = kf.tween ? "span-dot--tween-broken" : "";
        return html`<div class="span-dot ${kf.blank ? "" : "span-dot--filled"} ${broken} ${leaving} ${reverseHidden} ${resizingClass}" style="--f: ${displayStart}"></div>`;
      }
      // Held span: pill from the keyframe to its hold end. Tweens point at the next pose.
      return html`<div class="span-pill ${this.tweenMark(kf)} ${leaving} ${reverseHidden} ${resizingClass}" style="--f: ${displayStart}; --len: ${len}"></div>`;
    });

    // Would-be frames while dragging the selection: the selected slice of
    // each span, shifted by the current delta and clipped to the timeline.
    const ghosts = cellMoving && selected
      ? keyframes.flatMap((kf) => {
          const spanEnd = keyframeSpanEnd(kf, duration);
          const from = Math.max(kf.frame, selected.start);
          const to = Math.min(spanEnd, selected.end);
          if (to < from) return [];
          const shiftedFrom = clampFrameToDuration(from + this.moveDelta, duration);
          const shiftedTo = clampFrameToDuration(to + this.moveDelta, duration);
          if (shiftedTo < shiftedFrom) return [];
          const len = shiftedTo - shiftedFrom + 1;
          if (len === 1) {
            return [
              html`<div class="span-dot ${kf.blank ? "" : "span-dot--filled"}" style="--f: ${shiftedFrom}"></div>`,
            ];
          }
          return [
            html`<div class="span-pill ${this.tweenMark(kf)}" style="--f: ${shiftedFrom}; --len: ${len}"></div>`,
          ];
        })
      : null;

    const dupGhosts = dupPreviewing && dup
      ? keyframes.flatMap((kf) => {
          const spanEnd = keyframeSpanEnd(kf, duration);
          const from = Math.max(kf.frame, dup.sourceStart);
          const to = Math.min(spanEnd, dup.sourceEnd);
          if (to < from) return [];
          const shiftedFrom = clampFrameToDuration(from + dupDelta, duration);
          const shiftedTo = clampFrameToDuration(to + dupDelta, duration);
          if (shiftedTo < shiftedFrom) return [];
          const len = shiftedTo - shiftedFrom + 1;
          if (len === 1) {
            return [
              html`<div class="span-dot ${kf.blank ? "" : "span-dot--filled"}" style="--f: ${shiftedFrom}"></div>`,
            ];
          }
          return [
            html`<div class="span-pill ${this.tweenMark(kf)}" style="--f: ${shiftedFrom}; --len: ${len}"></div>`,
          ];
        })
      : null;

    const gotos =
      this.layerKindOf(layerId) === "symbol"
        ? (this.timeline.value.tracks.find((t) => t.id === layerId)?.gotos ?? [])
        : [];
    const markers = gotos.map(
      (m) => html`<button
        type="button"
        class="goto-marker ${this.gotoEditor?.layerId === layerId && this.gotoEditor.frame === m.frame ? "on" : ""}"
        style="--f: ${m.frame}"
        data-frame=${m.frame}
        title=${`Frame ${m.frame + 1} · Goto ${m.label}`}
        @pointerdown=${(e: Event) => e.stopPropagation()}
        @click=${(e: Event) => {
          e.stopPropagation();
          this.openGotoEditor(layerId, m.frame);
        }}
      ></button>`,
    );

    const resizable =
      !locked && selected && sel?.layerIds.length === 1 && sel.layerIds[0] === layerId
        ? this.singleResizableKeyframeForSelection(sel)
        : null;
    const selDisplayEnd =
      selected && resize && resizable && resizable.kf.frame === resize.keyframeStart
        ? resize.previewEnd
        : selected?.end ?? 0;

    return html`
      <div class="frame-strip">
        <div class="frame-cells">${cells}</div>
        <div class="span-overlay">${spans}</div>
        <div class="span-overlay goto-overlay">${markers}</div>
        ${this.renderReverseSpinOverlay(layerId)}
        ${ghosts ? html`<div class="span-overlay ghost-overlay">${ghosts}</div>` : nothing}
        ${dupGhosts ? html`<div class="span-overlay ghost-overlay">${dupGhosts}</div>` : nothing}
        ${selected && !dupPreviewing
          ? html`<div
              class="frame-selection ${cellMoving ? "moving" : ""} ${reversing ? "reversing" : ""} ${
                this.timeline.value.editMultipleFrames ? "emf-on" : ""
              } ${this.selectionHoldPop ? "hold-pop" : ""}"
              style="--f: ${selected.start + (cellMoving ? this.moveDelta : 0)}; --len: ${
                Math.max(1, selDisplayEnd - selected.start + 1)
              }"
              @animationend=${this.onSelectionHoldPopEnd}
            >${resizable && !cellMoving && !reversing
              ? html`<button
                  type="button"
                  class="frame-selection-grab-ear ${resize ? "active" : ""}"
                  title="Drag to extend or shorten hold (ripple-pushes later keyframes)"
                  aria-label="Resize keyframe hold"
                  @pointerdown=${(e: PointerEvent) =>
                    this.onHoldResizeDown(layerId, resizable.kf.frame, resizable.spanEnd, e)}
                  @click=${(e: Event) => e.stopPropagation()}
                ></button>`
              : nothing}</div>`
          : nothing}
        ${selected && dupPreviewing
          ? html`<div
              class="frame-selection"
              style="--f: ${selected.start}; --len: ${selected.end - selected.start + 1}"
            ></div>`
          : nothing}
        ${dupPreviewing && dup
          ? html`<div
              class="frame-selection duplicating"
              style="--f: ${dup.sourceStart + dupDelta}; --len: ${
                dup.sourceEnd - dup.sourceStart + 1
              }"
            ></div>`
          : nothing}
      </div>
    `;
  }

  private renderAudioStrip(layerId: string, duration: number) {
    const track = this.timeline.value.tracks.find((t) => t.id === layerId);
    const audio = track?.audio;
    const drag = this.audioDrag?.layerId === layerId ? this.audioDrag : null;
    const startFrame = drag?.startFrame ?? audio?.startFrame ?? 0;
    const len = Math.max(1, audio?.durationFrames ?? 1);
    const peaks = audio?.assetId ? assetCache.getAudio(audio.assetId)?.peaks : null;
    return html`
      <div class="frame-strip audio-strip" style="--n: ${duration}">
        ${audio
          ? html`
              <div
                class="audio-clip"
                style="--f: ${startFrame}; --len: ${len}"
                title="Drag to move clip"
                @pointerdown=${(e: PointerEvent) =>
                  this.onAudioClipDown(layerId, startFrame, e)}
                @pointermove=${this.onAudioClipMove}
                @pointerup=${this.onAudioClipUp}
                @pointercancel=${this.onAudioClipUp}
              >
                ${peaks ? this.renderWaveform(peaks) : nothing}
              </div>
            `
          : nothing}
      </div>
    `;
  }

  private renderWaveform(peaks: Float32Array) {
    const buckets = peaks.length / 2;
    const w = 256;
    const h = 20;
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

  private renderLayerActionButtons() {
    return html`
      <div class="layer-add-split" data-add-layer-menu>
        <button
          type="button"
          class="layer-add-main"
          data-help="layers.add"
          title="Add vector layer (hold for more layer types)"
          aria-label="Add layer"
          @pointerdown=${(e: PointerEvent) => {
            if (e.button !== 0 && e.pointerType === "mouse") return;
            const trigger = e.currentTarget as HTMLElement;
            this.clearAddLayerLongPress();
            this.addLayerLongPressTimer = setTimeout(() => {
              this.addLayerLongPressTimer = null;
              this.suppressAddLayerClick = true;
              this.openAddLayerMenu(trigger);
            }, 380);
          }}
          @pointerup=${() => this.clearAddLayerLongPress()}
          @pointercancel=${() => this.clearAddLayerLongPress()}
          @pointerleave=${() => this.clearAddLayerLongPress()}
          @click=${() => {
            if (this.suppressAddLayerClick) {
              this.suppressAddLayerClick = false;
              return;
            }
            this.addLayerMenuAnchor = null;
            this.addLayer();
          }}
        >${phosphorIcon("plus", 12)}</button>
        <button
          type="button"
          class="layer-add-caret"
          title="More layer types"
          aria-label="More layer types"
          aria-expanded=${this.addLayerMenuAnchor ? "true" : "false"}
          @click=${(e: Event) => {
            e.stopPropagation();
            this.openAddLayerMenu(e.currentTarget as HTMLElement);
          }}
        >${phosphorIcon("caret-down", 9)}</button>
      </div>
    `;
  }

  private renderKeyframeEditButtons() {
    return html`
      <button type="button" class="tl-btn"
        data-help="timeline.keyframe"
        title="Insert keyframe"
        aria-label="Turn this frame into a keyframe"
        @click=${() => this.emit("keyframe-add", { blank: false })}>${phosphorIcon("keyframe-add", 14)}</button>
      <button type="button" class="tl-btn"
        data-help="timeline.blank"
        title="Insert blank keyframe"
        aria-label="Convert to blank"
        @click=${() => this.emit("keyframe-add", { blank: true })}>${phosphorIcon("keyframe-blank", 14)}</button>
    `;
  }

  private tagModeLabel(mode: SymbolPlayMode | undefined): string {
    if (mode === "once") return "Once";
    if (mode === "single") return "Single";
    return "Loop";
  }

  private symbolForLayer(layerId: string) {
    const symbolId = this.timeline.value.tracks.find((t) => t.id === layerId)?.symbolId;
    if (!symbolId) return null;
    return this.symbols.value.symbols.find((s) => s.id === symbolId) ?? null;
  }

  private anchorPointFor(el: HTMLElement | null, popW: number, popH: number) {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const x = Math.max(
      margin + popW / 2,
      Math.min(window.innerWidth - margin - popW / 2, rect.left + rect.width / 2),
    );
    const y = Math.max(
      margin + popH,
      Math.min(window.innerHeight - margin, rect.top - 4),
    );
    return { x, y };
  }

  private openGotoEditor(layerId: string, frame: number, trigger?: HTMLElement | null) {
    if (this.layerKindOf(layerId) !== "symbol") return;
    if (this.gotoEditor?.layerId === layerId && this.gotoEditor.frame === frame) {
      this.dismissGotoEditor();
      return;
    }
    this.dismissTagActions();
    this.dismissTweenEditor();
    this.gotoEditor = { layerId, frame, trigger: trigger ?? null };
    this.syncGotoAnchor();
  }

  private dismissGotoEditor() {
    if (!this.gotoEditor && !this.gotoAnchor) return;
    this.gotoEditor = null;
    this.gotoAnchor = null;
  }

  private syncGotoAnchor() {
    const ed = this.gotoEditor;
    if (!ed) {
      if (this.gotoAnchor) this.gotoAnchor = null;
      return;
    }
    const row = this.renderRoot.querySelector<HTMLElement>(
      `.strip-row[data-layer-id="${CSS.escape(ed.layerId)}"]`,
    );
    const marker = row?.querySelector<HTMLElement>(`.goto-marker[data-frame="${ed.frame}"]`);
    const cell = row?.querySelectorAll<HTMLElement>(".frame-cell")[ed.frame] ?? null;
    const trigger = ed.trigger?.isConnected ? ed.trigger : null;
    const next = this.anchorPointFor(trigger ?? marker ?? cell, 220, 140);
    if (!next) {
      if (this.gotoAnchor) this.gotoAnchor = null;
      return;
    }
    if (this.gotoAnchor?.x === next.x && this.gotoAnchor?.y === next.y) return;
    this.gotoAnchor = next;
  }

  private openTweenEditor(layerId: string, frame: number, trigger?: HTMLElement | null) {
    if (this.layerKindOf(layerId) !== "symbol") return;
    if (this.tweenEditor?.layerId === layerId && this.tweenEditor.frame === frame) {
      this.dismissTweenEditor();
      return;
    }
    this.dismissTagActions();
    this.dismissGotoEditor();
    this.tweenEditor = { layerId, frame, trigger: trigger ?? null };
    this.syncTweenAnchor();
  }

  private dismissTweenEditor() {
    if (!this.tweenEditor && !this.tweenAnchor) return;
    this.tweenEditor = null;
    this.tweenAnchor = null;
  }

  private syncTweenAnchor() {
    const ed = this.tweenEditor;
    if (!ed) {
      if (this.tweenAnchor) this.tweenAnchor = null;
      return;
    }
    const row = this.renderRoot.querySelector<HTMLElement>(
      `.strip-row[data-layer-id="${CSS.escape(ed.layerId)}"]`,
    );
    const cell = row?.querySelectorAll<HTMLElement>(".frame-cell")[ed.frame] ?? null;
    const trigger = ed.trigger?.isConnected ? ed.trigger : null;
    const next = this.anchorPointFor(trigger ?? cell, 280, 56);
    if (!next) {
      if (this.tweenAnchor) this.tweenAnchor = null;
      return;
    }
    if (this.tweenAnchor?.x === next.x && this.tweenAnchor?.y === next.y) return;
    this.tweenAnchor = next;
  }

  private emitGoto(layerId: string, frame: number, target: GotoTarget | null) {
    this.emit("goto-marker-set", { layerId, frame, target });
  }

  private renderTweenActionsPopover() {
    const ed = this.tweenEditor;
    if (!ed || !this.tweenAnchor) return nothing;
    const tween = this.coveringTween(ed.layerId, ed.frame);
    if (!tween) return nothing;
    const { x, y } = this.tweenAnchor;
    return html`
      <div
        class="tween-actions-fixed"
        style="left: ${x}px; top: ${y}px"
        data-interactive
        @pointerdown=${(e: Event) => e.stopPropagation()}
      >
        <div class="frame-actions-shell">
          <div class="frame-actions-face">
            ${TWEEN_EASES.map(
              (ease) => html`<button
                type="button"
                class="frame-action-btn ${tween.ease === ease ? "active" : ""}"
                @click=${() => this.emitTween(ed.layerId, ed.frame, ease)}
              >${TWEEN_EASE_LABEL[ease]}</button>`,
            )}
            <button
              type="button"
              class="frame-action-btn negative"
              title="Delete tween"
              aria-label="Delete tween"
              @click=${() => {
                this.emitTween(ed.layerId, ed.frame, null);
                this.dismissTweenEditor();
              }}
            >Delete</button>
          </div>
        </div>
      </div>
    `;
  }

  private renderGotoActionsPopover() {
    const ed = this.gotoEditor;
    if (!ed || !this.gotoAnchor) return nothing;
    const symbol = this.symbolForLayer(ed.layerId);
    const marker = this.gotoAt(ed.layerId, ed.frame);
    if (!marker) return nothing;
    const { x, y } = this.gotoAnchor;
    const tagValue = marker.target.kind === "tag" ? marker.target.tagId : "";
    const frameValue = marker.target.kind === "frame" ? marker.target.frame + 1 : 1;
    const maxFrame = Math.max(1, symbol?.duration ?? 1);
    return html`
      <div
        class="goto-actions-fixed"
        style="left: ${x}px; top: ${y}px"
        data-interactive
        @pointerdown=${(e: Event) => e.stopPropagation()}
      >
        <div class="frame-actions-shell">
          <div class="frame-actions-face goto-actions-face">
            <flipcel-dropdown
              compact
              label="Tag"
              aria-label="Goto tag"
              .value=${tagValue}
              .options=${(symbol?.tags ?? []).map((tag) => ({
                value: tag.id,
                label: `${tag.name} (F${tag.start + 1} · ${this.tagModeLabel(tag.mode)})`,
              }))}
              @change=${(e: CustomEvent<{ value: string }>) => {
                const tagId = e.detail.value;
                if (!tagId) return;
                this.emitGoto(ed.layerId, ed.frame, { kind: "tag", tagId });
              }}
            ></flipcel-dropdown>
            <label class="goto-frame">
              Frame
              <input
                type="number"
                min="1"
                max=${maxFrame}
                step="1"
                placeholder="1"
                .value=${marker.target.kind === "frame" ? String(frameValue) : ""}
                aria-label="Goto frame"
                @change=${(e: Event) => {
                  const value = Math.round(Number((e.target as HTMLInputElement).value));
                  if (!Number.isFinite(value)) return;
                  const frame = Math.max(0, Math.min(maxFrame - 1, value - 1));
                  this.emitGoto(ed.layerId, ed.frame, { kind: "frame", frame });
                }}
              />
            </label>
            <button
              type="button"
              class="frame-action-btn negative"
              title="Delete goto marker"
              aria-label="Delete goto marker"
              @click=${() => {
                this.emitGoto(ed.layerId, ed.frame, null);
                this.dismissGotoEditor();
              }}
            >Delete</button>
          </div>
        </div>
      </div>
    `;
  }

  private renderKeyframeActions() {
    const t = this.timeline.value;
    return html`
      <div class="timeline-keyframe-actions">
        ${this.renderKeyframeEditButtons()}
        <button type="button" class="tl-btn ${t.editMultipleFrames ? "on" : ""}"
          data-help="timeline.emf"
          title="Edit Multiple Frames"
          aria-label="Edit multiple frames at once"
          @click=${() => this.onEmfToggle()}>${phosphorIcon("edit-multiple-frames", 14)}</button>
        <button type="button" class="tl-btn ${this.timelineMenuAnchor ? "on" : ""}"
          data-timeline-menu
          title="Timeline options"
          aria-label="Timeline options"
          aria-expanded=${this.timelineMenuAnchor ? "true" : "false"}
          @click=${(e: Event) => {
            e.stopPropagation();
            this.openTimelineMenu(e.currentTarget as HTMLElement);
          }}>${phosphorIcon("dots-three", 14)}</button>
      </div>
    `;
  }

  private renderAddLayerMenu() {
    const pos = this.addLayerMenuAnchor;
    if (!pos) return nothing;
    return html`
      <div
        class="tl-popover-menu"
        style="left: ${pos.x}px; top: ${pos.y}px"
        data-interactive
        @pointerdown=${(e: Event) => e.stopPropagation()}
      >
        <div class="frame-actions-shell">
          <div class="frame-actions-face">
            <button
              type="button"
              class="tl-menu-item"
              @click=${() => {
                this.addLayerMenuAnchor = null;
                this.addLayer();
              }}
            >
              <span class="tl-menu-item-left">
                ${phosphorIcon("plus", 13)}
                <span>Vector Layer</span>
              </span>
            </button>
            ${this.inSymbol()
              ? nothing
              : html`
                  <button
                    type="button"
                    class="tl-menu-item"
                    data-help="layers.add-audio"
                    @click=${() => {
                      this.addLayerMenuAnchor = null;
                      void this.addAudioLayer();
                    }}
                  >
                    <span class="tl-menu-item-left">
                      ${phosphorIcon("speaker-high", 13)}
                      <span>Audio Layer…</span>
                    </span>
                  </button>
                `}
            <button
              type="button"
              class="tl-menu-item"
              @click=${() => {
                this.addLayerMenuAnchor = null;
                void this.addImageLayer();
              }}
            >
              <span class="tl-menu-item-left">
                ${phosphorIcon("image-plus", 13)}
                <span>Image Layer…</span>
              </span>
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private renderTimelineMenu() {
    const pos = this.timelineMenuAnchor;
    if (!pos) return nothing;
    const t = this.timeline.value;
    return html`
      <div
        class="tl-popover-menu"
        style="left: ${pos.x}px; top: ${pos.y}px"
        data-interactive
        @pointerdown=${(e: Event) => e.stopPropagation()}
      >
        <div class="frame-actions-shell">
          <div class="frame-actions-face">
            <button
              type="button"
              class="tl-menu-item"
              data-help="timeline.auto-hold"
              @click=${() => {
                autoHoldStore.set(!autoHoldStore.get());
                this.timelineMenuAnchor = null;
              }}
            >
              <span class="tl-menu-item-left">Auto Hold</span>
              ${t.autoHold
                ? html`<span class="tl-menu-check">${phosphorIcon("check", 12)}</span>`
                : nothing}
            </button>
            <button
              type="button"
              class="tl-menu-item"
              data-help="timeline.tag"
              @click=${() => {
                this.timelineMenuAnchor = null;
                this.onCreateTagClick();
              }}
            >
              <span class="tl-menu-item-left">
                ${phosphorIcon("tag", 13)}
                <span>Create Frame Tag</span>
              </span>
            </button>
            <div class="tl-menu-divider"></div>
            <button
              type="button"
              class="tl-menu-item negative"
              data-help="timeline.clear"
              @click=${() => {
                this.timelineMenuAnchor = null;
                const sel = this.frameSelection;
                this.clearFrameSelection();
                if (!sel) {
                  this.emit("keyframe-remove", null);
                  return;
                }
                this.emit("keyframe-remove", {
                  layerIds: sel.layerIds,
                  start: sel.start,
                  end: sel.end,
                });
              }}
            >
              <span class="tl-menu-item-left">
                ${phosphorIcon("trash", 13)}
                <span>Clear Frames</span>
              </span>
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private renderLayerMenu() {
    const menu = this.layerMenu;
    if (!menu) return nothing;
    const displayLayers = this.layers.value.layers
      .filter((l) => l.kind !== "stage")
      .reverse();
    const idx = displayLayers.findIndex((l) => l.id === menu.layerId);
    if (idx < 0) return nothing;
    const layer = displayLayers[idx]!;
    const below = displayLayers[idx + 1];
    const canMergeDown =
      idx < displayLayers.length - 1 &&
      layer.kind === "regular" &&
      below?.kind === "regular";
    const canDelete = layer.id !== STAGE_LAYER_ID && displayLayers.length > 1;
    const track = this.timeline.value.tracks.find((tr) => tr.id === layer.id);
    const missingId = (track?.assetIds ?? []).find(
      (id) => this.assetStatus.value[id] === "missing",
    );

    return html`
      <div
        class="tl-popover-menu"
        style="left: ${menu.x}px; top: ${menu.y}px"
        data-interactive
        @pointerdown=${(e: Event) => e.stopPropagation()}
      >
        <div class="frame-actions-shell">
          <div class="frame-actions-face">
            <button
              type="button"
              class="tl-menu-item"
              @click=${(e: Event) => {
                this.layerMenu = null;
                this.startLayerRename(layer.id, layer.name, e);
              }}
            >
              <span class="tl-menu-item-left">Rename</span>
            </button>
            ${layer.kind !== "audio"
              ? html`
                  <button
                    type="button"
                    class="tl-menu-item"
                    @click=${(e: Event) => {
                      const anchor = menu.trigger ?? (e.currentTarget as HTMLElement);
                      this.layerMenu = null;
                      this.emit("layer-fx-open", { layerId: layer.id, anchor });
                    }}
                  >
                    <span class="tl-menu-item-left">
                      <span>Layer FX…</span>
                    </span>
                    ${(layer.fxCount ?? 0) > 0
                      ? html`<span class="tl-menu-check">${layer.fxCount}</span>`
                      : nothing}
                  </button>
                `
              : nothing}
            ${layer.kind === "symbol" && layer.symbolId
              ? html`
                  <button
                    type="button"
                    class="tl-menu-item"
                    @click=${() => {
                      const symbolId = layer.symbolId!;
                      this.layerMenu = null;
                      this.emit("symbol-edit", { id: symbolId });
                    }}
                  >
                    <span class="tl-menu-item-left">
                      ${phosphorIcon("symbol", 13)}
                      <span>Edit Symbol</span>
                    </span>
                  </button>
                `
              : nothing}
            ${layer.kind === "regular"
              ? html`
                  <button
                    type="button"
                    class="tl-menu-item"
                    data-help="layers.merge-down"
                    ?disabled=${!canMergeDown}
                    @click=${(e: Event) => {
                      this.layerMenu = null;
                      this.mergeDown(layer.id, e);
                    }}
                  >
                    <span class="tl-menu-item-left">Merge Down</span>
                  </button>
                `
              : nothing}
            ${missingId
              ? html`
                  <button
                    type="button"
                    class="tl-menu-item"
                    @click=${(e: Event) => {
                      this.layerMenu = null;
                      void this.relinkLayerAsset(
                        layer.id,
                        missingId,
                        layer.kind ?? "regular",
                        e,
                      );
                    }}
                  >
                    <span class="tl-menu-item-left">
                      ${phosphorIcon("link", 13)}
                      <span>Relink File…</span>
                    </span>
                  </button>
                `
              : nothing}
            <div class="tl-menu-divider"></div>
            <button
              type="button"
              class="tl-menu-item negative"
              data-help="layers.delete"
              ?disabled=${!canDelete}
              @click=${() => {
                this.layerMenu = null;
                this.deleteLayerById(layer.id);
              }}
            >
              <span class="tl-menu-item-left">
                ${phosphorIcon("trash", 13)}
                <span>Delete Layer</span>
              </span>
            </button>
          </div>
        </div>
      </div>
    `;
  }

  render() {
    const { layers, activeLayerId, soloLayerId } = this.layers.value;
    const t = this.timeline.value;
    // Regular layers only, top layer first; the Stage layer stays in the
    // document as the fixed background but has no row in the panel.
    const displayLayers = layers.filter((l) => l.kind !== "stage").reverse();
    const stripLayers = displayLayers;
    const frames = Array.from({ length: t.duration }, (_, i) => i);
    const keyframesByTrack = new Map(
      t.tracks.map((track) => [track.id, track.keyframes]),
    );

    const title = this.symbolContext.value?.path.at(-1)?.name ?? "Layers";
    return html`
      <div class="block">
        ${this.renderDragHandlePill(title)}
        <div class="panel-body">
          <div class="face">
            <div class="panel-form">
            <div class="timeline-row">
              <div class="header-group timeline-actions">
                <div class="timeline-layer-actions">
                  ${this.renderLayerActionButtons()}
                </div>
                ${this.renderKeyframeActions()}
              </div>
                    <div
                      class="timeline-strip"
                      data-interactive
                      @pointerdown=${this.onScrubDown}
                      @pointermove=${this.onScrubMove}
                      @pointerup=${this.onScrubUp}
                      @pointercancel=${this.onScrubUp}
                    >
                      <div class="timeline-tags-layer" aria-label="Frame tags">
                        <div class="timeline-tags-content">
                          ${this.displayTags().map(
                            (tag) => html`
                              <div
                                class="frame-tag ${this.tagActionsId === tag.id
                                  ? "selected"
                                  : ""} ${this.tagResize?.id === tag.id
                                  ? "resizing"
                                  : ""}"
                                data-tag-id=${tag.id}
                                style="left:calc(${tag.start} * var(--frame-cell-w));width:calc(${tag.end - tag.start + 1} * var(--frame-cell-w))"
                                title=${`${tag.name} (frames ${tag.start + 1}–${tag.end + 1} · ${this.tagModeLabel(tag.mode)})`}
                                @click=${() => this.onTagClick(tag)}
                                @pointerdown=${(e: Event) => e.stopPropagation()}
                              >
                                <div
                                  class="frame-tag-edge start"
                                  title="Drag to resize"
                                  @pointerdown=${(e: PointerEvent) =>
                                    this.onTagEdgeDown(tag, "start", e)}
                                ></div>
                                <span class="frame-tag-name">${tag.name}</span>
                                <div
                                  class="frame-tag-edge end"
                                  title="Drag to resize"
                                  @pointerdown=${(e: PointerEvent) =>
                                    this.onTagEdgeDown(tag, "end", e)}
                                ></div>
                              </div>
                            `,
                          )}
                        </div>
                      </div>
                      <div class="strip-ruler">
                        <div class="strip-ruler-content">
                          ${guard([t.duration], () =>
                            frames.map(
                              (_f) => html`<div class="ruler-cell"></div>`,
                            ),
                          )}
                        </div>
                      </div>
                      <div
                        class="strip-playhead"
                        title="Drag to scrub"
                        @pointerdown=${this.onScrubDown}
                        @pointermove=${this.onScrubMove}
                        @pointerup=${this.onScrubUp}
                        @pointercancel=${this.onScrubUp}
                      ></div>
                    </div>
            </div>
            <div
              class="layer-scroll-wrap"
              @wheel=${this.onLayersWheel}
              @pointerdown=${this.onLayersWrapPointerDown}
            >
              <div class="layer-scroll" @scroll=${this.onLayerScroll}>
              <div class="layers-body">
                <div class="side-column">
                  <div class="layer-list">
                    ${repeat(
                      displayLayers,
                      (layer) => layer.id,
                      (layer, i) => {
                        const effectivelyVisible = isLayerEffectivelyVisible(
                          layer,
                          soloLayerId,
                        );
                        const track = t.tracks.find((tr) => tr.id === layer.id);
                        const missingId = (track?.assetIds ?? []).find(
                          (id) => this.assetStatus.value[id] === "missing",
                        );
                        return html`
                        <div
                          class="layer-item ${layer.id === activeLayerId ? "active" : ""} ${!effectivelyVisible ? "hidden" : ""} ${layer.locked ? "locked" : ""} ${layer.kind === "symbol" ? "symbol-layer" : ""}"
                          data-layer-id=${layer.id}
                          data-interactive
                          @pointermove=${this.onRowMove}
                          @pointerup=${this.onRowUp}
                          @pointercancel=${this.cancelRowDrag}
                          @contextmenu=${(e: MouseEvent) => this.onLayerContextMenu(layer.id, e)}
                          @click=${() => {
                            if (this.suppressRowClick) return;
                            this.selectLayer(layer.id);
                          }}
                        >
                          <div
                            class="layer-control layer-drag-handle"
                            title="Drag to reorder"
                            @pointerdown=${(e: PointerEvent) => this.onRowDown(i, e)}
                          >
                            ${phosphorIcon("dots-six-vertical", 14)}
                          </div>
                          <div class="layer-name-cell">
                            ${this.editingLayerId === layer.id
                              ? html`
                                  <input
                                    type="text"
                                    class="layer-name-input"
                                    data-layer-edit=${layer.id}
                                    .value=${this.editingName}
                                    aria-label="Layer name"
                                    @input=${(e: Event) => {
                                      this.editingName = (e.target as HTMLInputElement).value;
                                    }}
                                    @keydown=${(e: KeyboardEvent) =>
                                      this.onRenameKeydown(layer.id, e)}
                                    @blur=${() => this.commitLayerRename(layer.id)}
                                    @click=${(e: Event) => e.stopPropagation()}
                                    @pointerdown=${(e: Event) => e.stopPropagation()}
                                  />
                                `
                              : html`
                                  <span class="layer-name-read">
                                    ${layer.kind === "symbol"
                                      ? html`<span class="symbol-badge" title="Symbol layer">${phosphorIcon("symbol", 14)}</span>`
                                      : nothing}
                                    <span
                                      class="layer-name"
                                      title="Double-click to rename"
                                      @dblclick=${(e: Event) =>
                                        this.startLayerRename(layer.id, layer.name, e)}
                                      >${layer.name}</span
                                    >
                                  </span>
                                `}
                          </div>
                          <div class="layer-row-controls">
                            ${missingId
                              ? html`
                                  <button
                                    type="button"
                                    class="layer-control relink-btn"
                                    title="Relink missing file"
                                    aria-label="Relink missing file"
                                    @click=${(e: Event) =>
                                      this.relinkLayerAsset(layer.id, missingId, layer.kind ?? "regular", e)}
                                  >
                                    ${phosphorIcon("link", 14)}
                                  </button>
                                `
                              : nothing}
                            ${layer.kind === "image"
                              ? html`
                                  <button
                                    type="button"
                                    class="layer-control"
                                    title="Set image for this frame"
                                    aria-label="Set image for this frame"
                                    @click=${(e: Event) => this.setImageOnLayer(layer.id, e)}
                                  >
                                    ${phosphorIcon("image-plus", 14)}
                                  </button>
                                `
                              : nothing}
                            ${layer.kind !== "audio" && (layer.fxCount ?? 0) > 0
                              ? html`
                                  <button
                                    type="button"
                                    class="layer-control fx-btn has-fx"
                                    title=${`Layer FX (${layer.fxCount} active)`}
                                    aria-label="Layer FX"
                                    @click=${(e: Event) => this.openLayerFx(layer.id, e)}
                                  >FX</button>
                                `
                              : nothing}
                            <button
                              type="button"
                              class="layer-control lock-btn ${layer.locked ? "on" : ""}"
                              data-help="layers.lock"
                              aria-label=${layer.locked ? "Unlock layer" : "Lock layer"}
                              @click=${(e: Event) => this.toggleLock(layer.id, e)}
                            >
                              ${phosphorIcon(layer.locked ? "lock" : "lock-open", 14)}
                            </button>
                            <button
                              type="button"
                              class="layer-control visibility-btn ${!layer.visible ? "dim" : ""}"
                              data-help="layers.visibility"
                              aria-label=${layer.kind === "audio"
                                ? layer.visible
                                  ? "Mute layer"
                                  : "Unmute layer"
                                : layer.visible
                                  ? "Hide layer"
                                  : "Show layer"}
                              @click=${(e: Event) => this.toggleVisibility(layer.id, e)}
                            >
                              ${phosphorIcon(
                                layer.kind === "audio"
                                  ? layer.visible
                                    ? "speaker-high"
                                    : "speaker-slash"
                                  : layer.visible
                                    ? "eye"
                                    : "eye-slash",
                                14,
                              )}
                            </button>
                            <button
                              type="button"
                              class="layer-control layer-menu-btn"
                              data-layer-menu
                              title="Layer options"
                              aria-label="Layer options"
                              @click=${(e: Event) => {
                                e.stopPropagation();
                                this.openLayerMenu(layer.id, e.currentTarget as HTMLElement);
                              }}
                            >
                              ${phosphorIcon("dots-three", 14)}
                            </button>
                          </div>
                        </div>
                      `;
                      }
                    )}
                  </div>
                </div>
                <div class="frames-group">
                <div class="frames-viewport" @scroll=${this.onFramesViewportScroll}>
                  <div
                    class="frames-content ${this.frameCellW < 12 ? "compact-frames" : ""}"
                    style="--playhead-f: ${t.currentFrame}"
                  >
                    ${guard(
                      [
                        t.tracks,
                        t.duration,
                        t.editMultipleFrames,
                        this.frameSelection,
                        this.moveDelta,
                        this.reverseAnimation,
                        this.duplicatePlacement,
                        this.movePlacement,
                        this.selectionHoldPop,
                        activeLayerId,
                        soloLayerId,
                        layers,
                        this.audioDrag,
                        this.holdResize,
                        this.frameActionsOpen,
                        this.assetStatus.value,
                      ],
                      () => html`
                        <div class="strip-list">
                          ${repeat(
                            stripLayers,
                            (layer) => layer.id,
                            (layer) => html`
                              <div
                                class="strip-row ${layer.id === activeLayerId ? "active" : ""} ${!isLayerEffectivelyVisible(layer, soloLayerId) ? "hidden" : ""} ${layer.locked ? "locked" : ""} ${layer.kind === "symbol" ? "symbol-layer" : ""}"
                                data-layer-id=${layer.id}
                              >
                                ${layer.kind === "audio"
                                  ? this.renderAudioStrip(layer.id, t.duration)
                                  : this.renderFrameStrip(
                                      layer.id,
                                      keyframesByTrack.get(layer.id) ?? [],
                                      t.duration,
                                    )}
                              </div>
                            `,
                          )}
                        </div>
                      `,
                    )}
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
        ${this.frameSelection && this.showFrameActionsForSelection()
          ? this.renderFrameActionsPopover(this.frameSelection)
          : nothing}
        ${this.renderTagActionsPopover()}
        ${this.renderGotoActionsPopover()}
        ${this.renderTweenActionsPopover()}
        ${this.renderAddLayerMenu()}
        ${this.renderTimelineMenu()}
        ${this.renderLayerMenu()}
      </div>
    `;
  }
}
