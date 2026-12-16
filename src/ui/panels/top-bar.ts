import { html, css, nothing, type PropertyValues } from "lit";
import { customElement, state } from "lit/decorators.js";
import { getTool } from "../../tools/registry";
import {
  colorStore,
  realTimeLockStore,
  toolStore,
  StoreController,
} from "../../state";
import { timelineStore } from "../../document/document";
import {
  editContextStore,
  type EditContextState,
} from "../../state/document-ui";
import { FloatingPanel } from "../primitives/floating-panel";
import { phosphorIcon, PANEL_ICON_MAP } from "../icons/phosphor";
import { anchorPanelBelowTrigger, raisePanelZIndex } from "../primitives/panel-anchor";
import { dockManager } from "../dock/dock-manager";
import {
  animateCenteredScaleX,
  FLIPCEL_MOTION_OVERSHOOT_EASING,
  FLIPCEL_MOTION_OVERSHOOT_MS,
} from "../motion";
import {
  PANEL_VISIBILITY_DEFAULTS,
  TOP_BAR_PANEL_IDS,
  type PanelVisibility,
  type ToggleablePanel,
} from "./dock-chrome";

const LEFT_PANEL_IDS = ["file-panel", "universal-panel"] as const;
const LEFT_PANEL_ID_SET = new Set<string>(LEFT_PANEL_IDS);

// ============================================================
// Top Bar — panel-icon dock
// ============================================================

@customElement("flipcel-top-bar-panel")
export class FlipCelTopBarPanel extends FloatingPanel {
  @state() private panelVisibility: PanelVisibility[] = PANEL_VISIBILITY_DEFAULTS.map((p) => ({
    ...p,
  }));
  /** Buttons that should play pop-in on their next paint. */
  @state() private enteringPanelIds: string[] = [];

  private dockColor = new StoreController(this, colorStore);
  private tool = new StoreController(this, toolStore);
  private timeline = new StoreController(this, timelineStore);
  private realTimeLock = new StoreController(this, realTimeLockStore);
  @state() private editContext: EditContextState = { path: [], inPlace: false };
  private unsubEditContext: (() => void) | null = null;
  private unsubDock: (() => void) | null = null;
  private readonly outsidePointerHandler = (e: PointerEvent) => this.closePanelsOnOutsideClick(e);
  private readonly panelVisibilityChangeHandler = (e: Event) =>
    this.onPanelVisibilityChange(
      e as CustomEvent<{ id: string; visible: boolean; detached?: boolean }>,
    );

  private dockResizeToken = 0;
  private knownTriggerIds = new Set<string>();
  private skipNextDockMotion = true;

  /** Pull-out drag when Top Bar is docked solo (compact mode without dock header). */
  private topBarPullGesture: {
    pointerId: number;
    startX: number;
    startY: number;
    lastEvent: PointerEvent;
  } | null = null;

  private readonly onTopBarPullMove = (e: PointerEvent) => {
    const g = this.topBarPullGesture;
    if (!g || e.pointerId !== g.pointerId) return;
    g.lastEvent = e;
    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (dx * dx + dy * dy < 8 * 8) return;
    const ev = g.lastEvent;
    this.clearTopBarPullListeners();
    this.topBarPullGesture = null;
    dockManager.undockPanelToFloating("top-bar", ev);
  };

  private readonly onTopBarPullEnd = (e: PointerEvent) => {
    const g = this.topBarPullGesture;
    if (!g || e.pointerId !== g.pointerId) return;
    this.clearTopBarPullListeners();
    this.topBarPullGesture = null;
  };

  /** In-flight dock-button drag that may spawn a floating panel on leave. */
  private dockBtnGesture: {
    id: string;
    pointerId: number;
    spawned: boolean;
    pointerDown: boolean;
    startX: number;
    startY: number;
    lastEvent: PointerEvent;
  } | null = null;
  /** After a drag-out spawn, ignore the synthetic click on the toggle. */
  private suppressDockBtnClick = false;

  private readonly onDockBtnGestureMove = (e: PointerEvent) => {
    const gesture = this.dockBtnGesture;
    if (!gesture || e.pointerId !== gesture.pointerId) return;
    gesture.lastEvent = e;
    if (gesture.spawned) return;
    const dx = e.clientX - gesture.startX;
    const dy = e.clientY - gesture.startY;
    // Clicks jitter a few px; don't treat that as pull-out (panel-under-cursor).
    if (dx * dx + dy * dy < 12 * 12) return;
    if (!this.isPointerOutsideDock(e.clientX, e.clientY)) return;
    gesture.spawned = true;
    this.suppressDockBtnClick = true;
    void this.spawnPanelFromDockButton(gesture.id);
  };

  private readonly onDockBtnGestureEnd = (e: PointerEvent) => {
    const gesture = this.dockBtnGesture;
    if (!gesture || e.pointerId !== gesture.pointerId) return;
    gesture.lastEvent = e;
    gesture.pointerDown = false;
    this.clearDockBtnGestureListeners();
    // Keep gesture while spawn is in flight so layout can use last coords.
    if (!gesture.spawned) this.dockBtnGesture = null;
  };

  protected override usesFaceScrollbar(): boolean {
    return false;
  }

  /** Dock itself is not a redock drop target preview. */
  protected override canPreviewDockHover(): boolean {
    return false;
  }

  protected override canDockToWorkspace(): boolean {
    return !this.docked;
  }

  protected override shouldApplyPercentagePositionAfterDrag(): boolean {
    return !this.docked && !dockManager.isPanelDocked("top-bar");
  }

  protected override measureContentMinWidth(): number {
    const face = this.renderRoot.querySelector<HTMLElement>(".face");
    const cs = face ? getComputedStyle(face) : null;
    const padX = cs
      ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
      : 16;

    if (!this.docked) {
      const bar = this.renderRoot.querySelector<HTMLElement>(".bar");
      const block = this.renderRoot.querySelector<HTMLElement>(".block");
      if (bar) {
        return Math.ceil(bar.scrollWidth + padX);
      }
      if (block) {
        return Math.ceil(block.getBoundingClientRect().width);
      }
      return super.measureContentMinWidth();
    }

    const side = this.getAttribute("dock-side");
    if (side === "left" || side === "right") {
      const verticalEl = this.renderRoot.querySelector<HTMLElement>(".topbar-docked-vertical");
      if (!verticalEl) return super.measureContentMinWidth();
      const brandW =
        verticalEl.querySelector<HTMLElement>(".topbar-brand")?.getBoundingClientRect().width ?? 54;
      const btnW = 56;
      return Math.ceil(Math.max(brandW + 16, btnW) + padX);
    }

    // Horizontal dock wraps below 720px, so min width is widest row/group + padding.
    const leftEl = this.renderRoot.querySelector<HTMLElement>(".topbar-left");
    const centerEl = this.renderRoot.querySelector<HTMLElement>(".topbar-playback");
    const rightEl = this.renderRoot.querySelector<HTMLElement>(".dock-group-panels");
    const leftW = leftEl?.scrollWidth ?? 0;
    const centerW = centerEl?.scrollWidth ?? 0;
    const rightW = rightEl?.scrollWidth ?? 0;
    const needed = Math.max(leftW + rightW + 8, centerW) + padX;
    return Math.ceil(Math.max(160, needed));
  }

  protected override _isWhitespaceTarget(e: PointerEvent): boolean {
    if (this.docked) return false;
    const path = e.composedPath();
    for (const el of path) {
      if (el === this) break;
      if (!(el instanceof HTMLElement)) continue;
      if (el.hasAttribute("data-interactive")) return false;
      const tag = el.tagName.toLowerCase();
      if (tag === "button" || tag === "input" || tag === "blocky-button") return false;
      if (el.classList.contains("dock-btn")) return false;
      if (
        el.hasAttribute("data-drag-handle") ||
        el.classList.contains("bar") ||
        el.classList.contains("face") ||
        el.classList.contains("block")
      ) {
        return true;
      }
    }
    return false;
  }

  protected override onDragCommitted() {
    if (!this.docked) {
      if (dockManager.commitDrop(this)) {
        this.removeAttribute("has-float-pos");
      } else {
        this.setAttribute("has-float-pos", "");
      }
    }
  }

  static styles = css`
    ${FloatingPanel.styles}

    :host {
      /* Floating mode defaults: centered near top until dragged */
      --panel-top: max(8px, calc(env(safe-area-inset-top, 0px) + 2px));
      --panel-left: 50%;
      --panel-right: auto;
      transform: translateX(-50%);
      --panel-width: fit-content;
      --panel-min-width: 0;
      --block-face-bg: var(--flipcel-topbar-surface, var(--flipcel-panel-surface, #ffffff));
      z-index: 1200;
      width: fit-content;
      height: auto;
      max-width: calc(100vw - 16px);
      pointer-events: none;
      --flipcel-shadow-panel: var(--flipcel-dock-shadow);
      --flipcel-dock-control: 40px;
      --flipcel-dock-row-h: 56px;
    }

    :host([dragging]),
    :host([has-float-pos]) {
      transform: none;
    }

    /* Docked in any edge dock (top, bottom, left, right): keeps sleek bar styling */
    :host([docked]) {
      position: fixed;
      transform: none !important;
      max-width: none;
      max-height: none;
      min-width: 0;
      z-index: 900;
      pointer-events: auto;
      --flipcel-dock-control: 40px;
      --flipcel-dock-row-h: 56px;
    }

    .block {
      overflow: visible;
      flex: 0 0 auto;
      height: auto;
      width: fit-content;
      max-width: 100%;
      max-height: none;
      pointer-events: auto;
    }

    :host([docked]) .block {
      width: 100%;
      height: 100%;
      flex: 1 1 auto;
      overflow: hidden;
      border-radius: calc(var(--block-radius) - var(--block-border-width, 0px));
      box-shadow: none;
      border: none;
      background: transparent;
    }

    :host([docked]) .face {
      border-radius: calc(var(--block-radius) - var(--block-border-width, 0px));
      padding: var(--flipcel-block-face-padding, 8px);
      min-height: 0;
      height: 100%;
      overflow: auto;
      display: flex;
      align-items: flex-start;
      justify-content: center;
      container-type: inline-size;
    }

    :host([docked]) .bar {
      width: 100%;
      height: auto;
      min-height: var(--flipcel-dock-row-h);
      max-height: none;
      margin: auto 0;
      justify-content: center;
    }

    :host([docked]) .dock-group-panels {
      flex: 0 1 auto;
      flex-wrap: wrap;
      justify-content: center;
      height: auto;
      min-height: var(--flipcel-dock-row-h, 40px);
    }

    :host([docked]) .dock-btn {
      height: var(--flipcel-dock-control);
    }

    .topbar-docked-grid {
      display: grid;
      grid-template-columns: 1fr auto 1fr;
      align-items: center;
      width: 100%;
      gap: 8px;
      min-height: var(--flipcel-dock-row-h);
      box-sizing: border-box;
    }

    @container (max-width: 720px) {
      .topbar-docked-grid {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 6px 8px;
      }

      .topbar-center {
        order: 3;
        flex: 1 1 100%;
      }
    }

    .topbar-left {
      justify-self: start;
      display: flex;
      align-items: center;
      gap: 6px;
      height: 100%;
      min-width: 0;
    }

    .topbar-left-group,
    .dock-group-panels,
    .topbar-playback {
      box-sizing: border-box;
      border-radius: var(--flipcel-content-radius, 6px);
      background: var(
        --flipcel-panel-inset-bg,
        color-mix(
          in srgb,
          var(--flipcel-panel-depth, #d4d4d4) 45%,
          var(--block-face-bg, var(--flipcel-panel-surface, #ffffff))
        )
      );
      color: var(--flipcel-text-secondary, #333333);
    }

    .topbar-left-group {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      height: auto;
      min-height: var(--flipcel-dock-row-h, 56px);
      padding: var(--flipcel-space-2, 8px);
      flex: 0 0 auto;
      min-width: 0;
    }

    .topbar-brand {
      font-size: 18px;
      font-weight: 800;
      letter-spacing: -0.025em;
      color: var(--flipcel-text-primary, #f0f0f0);
      white-space: nowrap;
      user-select: none;
      -webkit-user-select: none;
      line-height: 1;
      padding-right: 2px;
      cursor: grab;
    }

    .topbar-brand:active {
      cursor: grabbing;
    }

    .topbar-brand-vertical {
      align-self: flex-start;
      text-align: left;
      padding: 2px;
    }

    .dock-group-left {
      display: inline-flex;
      flex: 0 0 auto;
      align-items: center;
      gap: 4px;
    }

    .topbar-center {
      justify-self: center;
      display: flex;
      align-items: center;
      justify-content: center;
      min-width: 0;
    }

    .topbar-right {
      justify-self: end;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      height: 100%;
      min-width: 0;
    }

    .topbar-playback {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex: 0 0 auto;
      min-width: 0;
      height: auto;
      min-height: var(--flipcel-dock-row-h, 56px);
      padding: var(--flipcel-space-2, 8px);
    }

    .playback-fps-group {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
    }

    .fps-field {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      color: var(--flipcel-text-muted, #8a8a8a);
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 600;
      white-space: nowrap;
    }

    .frame-counter {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      font-variant-numeric: tabular-nums;
      color: var(--flipcel-text-muted, #8a8a8a);
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 600;
      white-space: nowrap;
    }

    .fps-field input,
    .duration-input {
      width: 38px;
      box-sizing: border-box;
      font: inherit;
      padding: 4px 4px;
      border: none;
      border-radius: var(--flipcel-content-radius, 6px);
      background: var(--flipcel-panel-depth, #070707);
      color: var(--flipcel-text-primary, #f0f0f0);
      text-align: center;
    }

    .fps-field input:focus,
    .duration-input:focus {
      outline: none;
      box-shadow: 0 0 0 2px var(--panel-accent-muted, rgba(74, 111, 181, 0.35));
    }

    .pb-btn {
      appearance: none;
      min-width: 28px;
      height: 24px;
      padding: 0 7px;
      border: none;
      border-radius: var(--flipcel-content-radius, 6px);
      background: var(--flipcel-panel-depth, #070707);
      color: var(--flipcel-panel-border, #8a8a8a);
      font: inherit;
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 600;
      line-height: 1;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      -webkit-tap-highlight-color: transparent;
      flex-shrink: 0;
    }

    .pb-btn:hover {
      filter: brightness(0.95);
    }

    .pb-btn.on {
      background: var(--flipcel-accent, #4a6fb5);
      color: var(--flipcel-accent-contrast, #ffffff);
    }

    .topbar-docked-vertical {
      display: flex;
      flex-direction: column;
      align-items: center;
      width: 100%;
      gap: 8px;
    }

    .topbar-docked-vertical .topbar-left-group {
      display: flex;
      flex-direction: column;
      align-items: flex-start;
      width: 100%;
      height: auto;
      padding: var(--flipcel-space-2, 8px);
      gap: 6px;
    }

    .topbar-docked-vertical .dock-group-left {
      flex-wrap: wrap;
      width: 100%;
      justify-content: flex-start;
    }

    .topbar-docked-vertical .topbar-playback {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      width: 100%;
      height: auto;
      padding: var(--flipcel-space-2, 8px);
      gap: 6px;
    }

    .topbar-docked-vertical .fps-field input,
    .topbar-docked-vertical .duration-input {
      width: 34px;
    }

    .topbar-docked-vertical .topbar-grip {
      width: 100%;
      height: auto;
      padding: 4px 0;
    }

    .topbar-docked-vertical .topbar-drag-pill {
      width: 22px;
      height: 6px;
    }

    .dock-icons {
      position: relative;
    }

    /* Edit-in-place breadcrumb: Scene › Symbol — sits under the top dock. */
    .context-crumbs {
      position: absolute;
      left: 50%;
      top: calc(100% + 6px);
      transform: translateX(-50%);
    }

    :host([docked]) .context-crumbs {
      position: fixed;
      left: 50%;
      top: calc(var(--flipcel-dock-top, 8px) + 8px);
      transform: translateX(-50%);
      width: fit-content;
      height: auto;
      border-radius: var(--block-radius);
      box-shadow: var(--flipcel-dock-shadow);
      background: var(--block-face-bg);
      pointer-events: auto;
      z-index: 960;
    }

    :host([docked]) .context-crumbs .face {
      border-radius: calc(var(--block-radius) - var(--block-border-width, 0px));
      padding: var(--flipcel-block-face-padding, 8px);
      min-height: 0;
      height: auto;
      overflow: visible;
    }

    .topbar-grip {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 100%;
      padding: 0 4px;
      cursor: grab;
      touch-action: none;
      user-select: none;
      flex-shrink: 0;
    }

    .topbar-grip:active {
      cursor: grabbing;
    }

    /* Matches FloatingPanel's .panel-drag-pill */
    .topbar-drag-pill {
      width: 6px;
      height: 20px;
      border-radius: 999px;
      background: var(--block-border, var(--flipcel-panel-border, #8a8a8a));
      opacity: 0.72;
      pointer-events: none;
      transition: opacity var(--flipcel-motion-quad-duration, 220ms)
        var(--flipcel-motion-quad-easing, cubic-bezier(0.45, 0, 0.55, 1));
    }

    .topbar-grip:hover .topbar-drag-pill {
      opacity: 1;
    }

    .context-crumbs .bar {
      height: 28px;
      min-height: 28px;
      max-height: 28px;
      gap: 2px;
      align-items: center;
    }

    .crumb {
      appearance: none;
      margin: 0;
      border: none;
      border-radius: var(--flipcel-content-radius);
      padding: 0 8px;
      height: 100%;
      background: transparent;
      color: var(--flipcel-panel-border, #8a8a8a);
      font: inherit;
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 600;
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
      cursor: pointer;
      white-space: nowrap;
      -webkit-tap-highlight-color: transparent;
      user-select: none;
    }

    .crumb:hover {
      background: var(--flipcel-panel-depth, #070707);
      color: #ffffff;
    }

    .crumb[aria-current="location"] {
      color: #ffffff;
      cursor: default;
    }

    .crumb[aria-current="location"]:hover {
      background: transparent;
    }

    .crumb-sep {
      color: var(--flipcel-panel-border, #8a8a8a);
      opacity: 0.7;
      font-size: var(--flipcel-block-font-size, 11px);
    }

    .crumb-exit {
      margin-left: 4px;
      padding: 0 6px;
    }

    .face {
      /* Visible so entering buttons can overshoot outside the bar. */
      overflow: visible;
      min-height: calc(
        var(--flipcel-dock-row-h) + (2 * var(--flipcel-block-face-padding))
      );
    }

    .bar {
      position: relative;
      display: flex;
      flex-direction: row;
      flex-wrap: nowrap;
      align-items: center;
      gap: var(--flipcel-space-2, 8px);
      height: auto;
      min-height: var(--flipcel-dock-row-h);
      max-height: none;
      box-sizing: border-box;
    }

    .dock-group {
      display: flex;
      flex-direction: row;
      flex-wrap: nowrap;
      align-items: stretch;
      gap: 6px;
      min-width: 0;
    }

    .dock-group-panels {
      /* Keep panel buttons at their intrinsic width (no crush / overlap). */
      flex: 0 0 auto;
      height: auto;
      min-height: var(--flipcel-dock-row-h, 56px);
      padding: var(--flipcel-space-2, 8px);
      align-items: center;
    }

    .dock-btn {
      appearance: none;
      margin: 0;
      border: none;
      border-radius: var(--flipcel-content-radius);
      box-sizing: border-box;
      height: var(--flipcel-dock-control);
      min-height: var(--flipcel-dock-control);
      align-self: center;
      padding: 0 8px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0;
      background: var(--flipcel-panel-depth, #070707);
      color: var(--flipcel-panel-border, #8a8a8a);
      font: inherit;
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 500;
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
      cursor: grab;
      -webkit-tap-highlight-color: transparent;
      touch-action: none;
      user-select: none;
      transform-origin: center center;
    }

    .dock-btn:active {
      cursor: grabbing;
    }

    .dock-btn:hover {
      filter: brightness(0.97);
    }

    .dock-btn[aria-pressed="true"] {
      background: var(--flipcel-accent, #4a6fb5);
      color: var(--flipcel-accent-contrast, #ffffff);
      filter: none;
    }

    .dock-btn-flex {
      flex: 0 1 auto;
      min-width: 0;
    }

    .dock-btn-icon {
      flex: 0 0 var(--flipcel-dock-control);
      min-width: var(--flipcel-dock-control);
      max-width: var(--flipcel-dock-control);
      padding: 0;
    }

    .dock-btn-icon .btn-content {
      display: flex;
      width: 100%;
      height: 100%;
      line-height: 0;
    }

    .dock-btn-icon .btn-content svg {
      display: block;
      width: 100%;
      height: 100%;
    }

    .dock-btn-color {
      /* Ink swatch — background set inline from the color store. */
      color: transparent;
    }

    .dock-btn-color[aria-pressed="true"] {
      box-shadow: inset 0 0 0 2px var(--flipcel-accent-contrast, #ffffff);
      color: transparent;
    }

    .dock-btn-enter {
      animation: dock-btn-pop-in var(--flipcel-motion-overshoot-duration, 420ms)
        var(--flipcel-motion-overshoot-easing, cubic-bezier(0.22, 1.7, 0.36, 1)) both;
    }

    @keyframes dock-btn-pop-in {
      0% {
        transform: scale(0.55);
        opacity: 0;
      }
      100% {
        transform: scale(1);
        opacity: 1;
      }
    }

    .btn-content {
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .btn-content svg {
      flex-shrink: 0;
    }
    .btn-content-text {
      display: block;
      width: 100%;
      min-width: 0;
      box-sizing: border-box;
      padding: 0 4px;
      text-align: center;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    this.pinned = true;
    this.draggable = true;
    this.showPinnedClose = false;
    this.docked = dockManager.isPanelDocked("top-bar");
    this.unsubDock?.();
    this.unsubDock = dockManager.subscribe(() => {
      const nextDocked = dockManager.isPanelDocked("top-bar");
      this.docked = nextDocked;
      if (nextDocked) {
        this.removeAttribute("has-float-pos");
      }
      this.syncVisibilityWithDock();
      this.requestUpdate();
    });
    this.initializePanelVisibility();
    this.unsubEditContext?.();
    try {
      this.unsubEditContext = editContextStore.subscribe((value) => {
        this.editContext = value;
      });
      this.editContext = editContextStore.get();
    } catch {
      this.unsubEditContext = null;
    }
    document.addEventListener("pointerdown", this.outsidePointerHandler, true);
    document.addEventListener("panel-visibility-change", this.panelVisibilityChangeHandler as EventListener);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.unsubDock?.();
    this.unsubDock = null;
    this.unsubEditContext?.();
    this.unsubEditContext = null;
    this.clearTopBarPullListeners();
    this.topBarPullGesture = null;
    this.clearDockBtnGestureListeners();
    this.dockBtnGesture = null;
    document.removeEventListener("pointerdown", this.outsidePointerHandler, true);
    document.removeEventListener(
      "panel-visibility-change",
      this.panelVisibilityChangeHandler as EventListener,
    );
  }

  private clearTopBarPullListeners() {
    window.removeEventListener("pointermove", this.onTopBarPullMove);
    window.removeEventListener("pointerup", this.onTopBarPullEnd);
    window.removeEventListener("pointercancel", this.onTopBarPullEnd);
  }

  private onTopBarDockedPullDown(e: PointerEvent) {
    if (!this.docked || e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest("button, input, [data-interactive]")) return;
    e.preventDefault();
    this.clearTopBarPullListeners();
    this.topBarPullGesture = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      lastEvent: e,
    };
    window.addEventListener("pointermove", this.onTopBarPullMove);
    window.addEventListener("pointerup", this.onTopBarPullEnd);
    window.addEventListener("pointercancel", this.onTopBarPullEnd);
  }

  firstUpdated(_changed: PropertyValues<this>) {
    super.firstUpdated(_changed);
    dockManager.syncDom();
    this.syncVisibilityWithDock();
    this.positionAllVisiblePanels();
    for (const panel of this.visiblePanelTriggers()) {
      this.knownTriggerIds.add(panel.id);
    }
    this.skipNextDockMotion = false;
  }

  private syncVisibilityWithDock() {
    const dockedIds = dockManager.getTopBarDetachedIds();
    let changed = false;
    const next = this.panelVisibility.map((p) => {
      if (dockedIds.has(p.id) && (!p.visible || !p.detached)) {
        changed = true;
        return { ...p, visible: true, detached: true };
      }
      return p;
    });
    if (changed) {
      this.panelVisibility = next;
    }
  }

  /** Apply defaults: hide closed panels; float/dock default-open ones. */
  private initializePanelVisibility() {
    const dockedIds = dockManager.getTopBarDetachedIds();
    this.panelVisibility = this.panelVisibility.map((panel) => {
      const el = document.getElementById(panel.id) as ToggleablePanel | null;
      if (!el) return { ...panel, visible: false, detached: false };
      if (dockedIds.has(panel.id)) {
        el.pinned = true;
        return { ...panel, visible: true, detached: true };
      }
      if (panel.visible) {
        el.style.display = "";
        // Detached defaults are already floating — pinned so dock-hover / redock work immediately.
        el.pinned = true;
        return { ...panel, detached: true };
      }
      el.style.display = "none";
      el.pinned = false;
      return { ...panel, visible: false, detached: false };
    });
  }

  /** Restore dock layout and panel positions/sizes. Keeps Settings open. */
  resetUi() {
    this.removeAttribute("has-float-pos");
    super.resetLayout();
    this.pinned = true;

    for (const { id } of PANEL_VISIBILITY_DEFAULTS) {
      (document.getElementById(id) as ToggleablePanel | null)?.resetLayout();
    }
    dockManager.resetLayout();
    this.docked = dockManager.isPanelDocked("top-bar");

    const dockedIds = dockManager.getTopBarDetachedIds();
    this.panelVisibility = PANEL_VISIBILITY_DEFAULTS.map((p) => {
      if (p.id === "universal-panel") return { ...p, visible: true, detached: true };
      if (dockedIds.has(p.id)) return { ...p, visible: true, detached: true };
      return { ...p };
    });
    this.initializePanelVisibility();
    dockManager.syncDom();

    for (const id of [
      "history-panel",
      "keyboard-shortcuts-panel",
      "tool-settings-panel",
    ]) {
      const el = document.getElementById(id) as ToggleablePanel | null;
      if (!el) continue;
      el.resetLayout();
      el.hidePanel();
    }
  }

  private iconsDockEl(): HTMLElement | null {
    return this.renderRoot.querySelector(".dock-icons");
  }

  private groupSelectorFor(panelId: string): string {
    return LEFT_PANEL_ID_SET.has(panelId) ? ".topbar-left-group" : ".dock-group-panels";
  }

  private isVerticalDock(): boolean {
    if (!this.docked) return false;
    const side = this.getAttribute("dock-side");
    return side === "left" || side === "right";
  }

  /**
   * Grow/shrink the inset group background with the same overshoot as the button pop.
   * The docked bar fills its slot, so the outer shell width never changes — the group
   * that gained or lost the toggle is what has to move.
   */
  private async runDockResizeAnimation(panelId: string, mutate: () => void) {
    if (this.skipNextDockMotion) {
      mutate();
      return;
    }

    const token = ++this.dockResizeToken;
    const selector = this.groupSelectorFor(panelId);
    const before = this.renderRoot.querySelector<HTMLElement>(selector);
    const fromWidth = before?.offsetWidth ?? 0;
    const fromHeight = before?.offsetHeight ?? 0;
    const fromDockWidth = this.iconsDockEl()?.offsetWidth ?? 0;

    mutate();
    await this.updateComplete;
    if (token !== this.dockResizeToken) return;

    const group = this.renderRoot.querySelector<HTMLElement>(selector);
    if (group && (await this.animateGroupBox(group, fromWidth, fromHeight, token))) return;

    if (this.docked) return;
    const dock = this.iconsDockEl();
    if (!dock) return;
    await animateCenteredScaleX(dock, fromDockWidth, undefined, {
      baseTransform: "none",
      isCurrent: () => token === this.dockResizeToken,
    });
  }

  /** Animate the group box so its background grows/shrinks instead of snapping. Returns false if size didn't change. */
  private animateGroupBox(
    el: HTMLElement,
    fromWidth: number,
    fromHeight: number,
    token: number,
  ): Promise<boolean> {
    const vertical = this.isVerticalDock();
    el.style.transition = "none";
    el.style.width = "";
    el.style.height = "";
    const row = el.querySelector<HTMLElement>(".dock-btn")?.offsetHeight ?? 0;
    const wraps = row > 0 && el.offsetHeight > row + 16;
    if (!vertical && !wraps) el.style.flexWrap = "nowrap";
    const targetWidth = el.offsetWidth;
    const targetHeight = el.offsetHeight;

    const axes: Array<"width" | "height"> = [];
    if (targetWidth >= 0.5 && (fromWidth < 0.5 || Math.abs(targetWidth - fromWidth) >= 0.5)) {
      axes.push("width");
    }
    if (targetHeight >= 0.5 && (fromHeight < 0.5 || Math.abs(targetHeight - fromHeight) >= 0.5)) {
      axes.push("height");
    }
    if (axes.length === 0) {
      el.style.flexWrap = "";
      el.style.transition = "";
      return Promise.resolve(false);
    }

    const startWidth = fromWidth < 0.5 ? targetWidth * 0.55 : fromWidth;
    const startHeight = fromHeight < 0.5 ? targetHeight * 0.55 : fromHeight;
    el.style.overflow = "visible";
    el.style.flexShrink = "0";
    el.style.minWidth = "0";
    el.style.minHeight = "0";
    if (axes.includes("width")) el.style.width = `${startWidth}px`;
    if (axes.includes("height")) el.style.height = `${startHeight}px`;
    void el.offsetWidth;

    const pending = new Set(axes);
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        el.removeEventListener("transitionend", onEnd);
        window.clearTimeout(fallback);
        if (token === this.dockResizeToken) {
          el.style.transition = "";
          el.style.width = "";
          el.style.height = "";
          el.style.minWidth = "";
          el.style.minHeight = "";
          el.style.flexWrap = "";
          el.style.flexShrink = "";
          el.style.overflow = "";
        }
        resolve(true);
      };
      const onEnd = (e: TransitionEvent) => {
        if (e.target !== el || !pending.has(e.propertyName as "width" | "height")) return;
        pending.delete(e.propertyName as "width" | "height");
        if (pending.size === 0) finish();
      };
      el.addEventListener("transitionend", onEnd);
      const fallback = window.setTimeout(finish, FLIPCEL_MOTION_OVERSHOOT_MS + 80);
      const timing = `${FLIPCEL_MOTION_OVERSHOOT_MS}ms ${FLIPCEL_MOTION_OVERSHOOT_EASING}`;
      el.style.transition = axes.map((axis) => `${axis} ${timing}`).join(", ");
      if (axes.includes("width")) el.style.width = `${targetWidth}px`;
      if (axes.includes("height")) el.style.height = `${targetHeight}px`;
    });
  }

  private markEntering(ids: string[]) {
    if (ids.length === 0) return;
    this.enteringPanelIds = [...new Set([...this.enteringPanelIds, ...ids])];
    window.setTimeout(() => {
      this.enteringPanelIds = this.enteringPanelIds.filter((id) => !ids.includes(id));
      for (const id of ids) this.knownTriggerIds.add(id);
    }, FLIPCEL_MOTION_OVERSHOOT_MS + 40);
  }

  /** Drop the toggle immediately; dock width still animates closed. */
  private beginButtonExit(id: string, applyVisibility: () => void) {
    void this.runDockResizeAnimation(id, () => {
      applyVisibility();
      this.knownTriggerIds.delete(id);
    });
  }

  private clearDockBtnGestureListeners() {
    window.removeEventListener("pointermove", this.onDockBtnGestureMove);
    window.removeEventListener("pointerup", this.onDockBtnGestureEnd);
    window.removeEventListener("pointercancel", this.onDockBtnGestureEnd);
  }

  private isPointerOutsideDock(clientX: number, clientY: number): boolean {
    const blocks = this.renderRoot.querySelectorAll(".block");
    if (blocks.length === 0) return true;
    return [...blocks].every((el) => {
      const r = el.getBoundingClientRect();
      return (
        clientX < r.left ||
        clientX > r.right ||
        clientY < r.top ||
        clientY > r.bottom
      );
    });
  }

  private onDockBtnPointerDown(id: string, e: PointerEvent) {
    if (e.button !== 0) return;
    // New gesture — drop any stale suppress from a prior drag-out whose
    // click never fired (button was removed from the dock mid-gesture).
    this.suppressDockBtnClick = false;
    this.clearDockBtnGestureListeners();
    this.dockBtnGesture = {
      id,
      pointerId: e.pointerId,
      spawned: false,
      pointerDown: true,
      startX: e.clientX,
      startY: e.clientY,
      lastEvent: e,
    };
    window.addEventListener("pointermove", this.onDockBtnGestureMove);
    window.addEventListener("pointerup", this.onDockBtnGestureEnd);
    window.addEventListener("pointercancel", this.onDockBtnGestureEnd);
  }

  private onDockBtnClick(id: string, triggerEl: HTMLElement, e: Event) {
    if (this.suppressDockBtnClick) {
      e.preventDefault();
      e.stopPropagation();
      this.suppressDockBtnClick = false;
      return;
    }
    void this.togglePanel(id, triggerEl);
  }

  /**
   * Cursor left the dock while dragging a toggle: spawn/detach the panel under
   * the pointer and continue the gesture as a window drag.
   */
  private async spawnPanelFromDockButton(id: string) {
    const el = document.getElementById(id) as ToggleablePanel | null;
    const panel = this.panelVisibility.find((p) => p.id === id);
    if (!el || !panel || panel.detached) {
      this.suppressDockBtnClick = false;
      this.clearDockBtnGestureListeners();
      this.dockBtnGesture = null;
      return;
    }

    this.panelVisibility.forEach((p) => {
      if (p.id === id || !p.visible || p.detached) return;
      const otherEl = document.getElementById(p.id) as ToggleablePanel | null;
      if (!otherEl || otherEl.pinned) return;
      otherEl.hidePanel();
    });

    el.pinned = true;
    el.style.visibility = "";
    el.style.display = "";
    await new Promise<void>((r) => requestAnimationFrame(() => r()));

    const gesture = this.dockBtnGesture?.id === id ? this.dockBtnGesture : null;
    const pointer = gesture?.lastEvent;
    const stillDragging = gesture?.pointerDown === true;

    // Released during layout — this was a click, not a pull-out.
    if (!stillDragging || !pointer) {
      this.suppressDockBtnClick = false;
      this.clearDockBtnGestureListeners();
      this.dockBtnGesture = null;
      const trigger = this.renderRoot.querySelector<HTMLElement>(
        `[data-panel-trigger="${id}"]`,
      );
      el.pinned = false;
      if (trigger) anchorPanelBelowTrigger(el, trigger);
      raisePanelZIndex(el);
      el.playShowAnimation();
      this.panelVisibility = this.panelVisibility.map((p) =>
        p.id === id ? { ...p, visible: true, detached: false } : p,
      );
      return;
    }

    const rect = el.getBoundingClientRect();
    const grabOffsetX = rect.width / 2;
    const grabOffsetY = Math.min(28, Math.max(14, rect.height * 0.12));

    this.beginButtonExit(id, () => {
      this.panelVisibility = this.panelVisibility.map((p) =>
        p.id === id ? { ...p, visible: true, detached: true } : p,
      );
    });

    raisePanelZIndex(el);
    el.beginExternalDrag(pointer, { grabOffsetX, grabOffsetY });
    el.playShowAnimation();

    this.clearDockBtnGestureListeners();
    this.dockBtnGesture = null;
  }

  private togglePanel(id: string, triggerEl?: HTMLElement) {
    const el = document.getElementById(id) as ToggleablePanel | null;
    if (!el) return;
    const panel = this.panelVisibility.find((p) => p.id === id);
    if (!panel) return;

    // Trust the DOM, not panel.visible — a failed open used to leave
    // display set and visibility hidden, so the next click hid it again.
    const closed =
      el.style.display === "none" || el.style.visibility === "hidden";
    if (!closed) {
      el.hidePanel();
      return;
    }

    this.panelVisibility.forEach((p) => {
      if (p.id === id || !p.visible || p.detached) return;
      const otherEl = document.getElementById(p.id) as ToggleablePanel | null;
      if (!otherEl || otherEl.pinned) return;
      otherEl.hidePanel();
    });

    // Show first. Awaiting updateComplete left the panel visibility:hidden
    // forever when the timeline update rejected or never settled, and the
    // entrance animation's opacity:0 frame then ate canvas clicks.
    el.pinned = false;
    el.style.visibility = "";
    el.style.display = "";
    if (triggerEl) anchorPanelBelowTrigger(el, triggerEl);
    raisePanelZIndex(el);
    el.playShowAnimation?.();
    this.panelVisibility = this.panelVisibility.map((p) =>
      p.id === id ? { ...p, visible: true, detached: false } : p,
    );
    requestAnimationFrame(() => {
      if (el.style.display === "none" || !triggerEl) return;
      anchorPanelBelowTrigger(el, triggerEl);
    });
  }

  private onPanelVisibilityChange(
    e: CustomEvent<{ id: string; visible: boolean; detached?: boolean }>,
  ) {
    const { id, visible, detached } = e.detail;
    const prev = this.panelVisibility.find((p) => p.id === id);
    if (!prev) return;

    // Dropped back on the dock: restore the toggle and minimize the panel.
    if (prev.detached && detached === false && visible) {
      this.suppressDockBtnClick = false;
      const apply = () => {
        this.panelVisibility = this.panelVisibility.map((panel) =>
          panel.id === id ? { ...panel, visible: false, detached: false } : panel,
        );
        const el = document.getElementById(id) as ToggleablePanel | null;
        if (el) {
          el.pinned = false;
          el.style.display = "none";
        }
      };
      void this.runDockResizeAnimation(id, () => {
        apply();
        this.markEntering([id]);
      });
      return;
    }

    // Dragged free of the dock — pop the toggle out, then drop it.
    if (!prev.detached && detached === true) {
      this.beginButtonExit(id, () => {
        this.panelVisibility = this.panelVisibility.map((panel) =>
          panel.id === id ? { ...panel, visible: true, detached: true } : panel,
        );
      });
      return;
    }

    // Close / other visibility updates — animate when the toggle appears or leaves.
    const nextDetached =
      detached === true ? true : visible ? (detached ?? prev.detached) : false;
    const wasShown = !prev.detached;
    const willBeShown = !nextDetached;

    const apply = () => {
      this.panelVisibility = this.panelVisibility.map((panel) => {
        if (panel.id !== id) return panel;
        if (detached === true) {
          return { ...panel, visible: true, detached: true };
        }
        return {
          ...panel,
          visible,
          detached: visible ? (detached ?? panel.detached) : false,
        };
      });
    };

    if (!wasShown && willBeShown) {
      void this.runDockResizeAnimation(id, () => {
        apply();
        this.markEntering([id]);
      });
      return;
    }

    if (wasShown && !willBeShown) {
      this.beginButtonExit(id, apply);
      return;
    }

    apply();
  }

  private closePanelsOnOutsideClick(e: PointerEvent) {
    const path = e.composedPath();
    let changed = false;
    this.panelVisibility.forEach((panel) => {
      if (!panel.visible || panel.detached) return;
      const el = document.getElementById(panel.id) as ToggleablePanel | null;
      if (!el) return;
      // Own panel, its dock toggle, a nested popup, or the layer FX panel.
      if (path.includes(el)) return;
      const keepOpen = path.some(
        (node) =>
          node instanceof HTMLElement &&
          (node.getAttribute("data-panel-trigger") === panel.id ||
            node.hasAttribute("data-popup") ||
            (panel.id === "layers-panel" && node.id === "layer-fx-panel")),
      );
      if (keepOpen) return;
      el.hidePanel();
      changed = true;
    });

    if (changed) this.requestUpdate();
  }

  private positionAllVisiblePanels() {
    this.panelVisibility.forEach((panel) => {
      if (!panel.visible || panel.detached) return;
      const trigger = this.renderRoot.querySelector<HTMLElement>(
        `[data-panel-trigger="${panel.id}"]`,
      );
      const panelEl = document.getElementById(panel.id) as ToggleablePanel | null;
      if (!panelEl || !trigger) return;
      anchorPanelBelowTrigger(panelEl, trigger);
    });
  }

  private renderPanelTriggerContent(panelId: string) {
    if (panelId === "color-panel") return nothing;
    if (panelId === "tools-panel") {
      const currentToolName = getTool(this.tool.value)?.name ?? "Tools";
      return html`<span class="btn-content btn-content-text">${currentToolName}</span>`;
    }
    return html`<span class="btn-content">${phosphorIcon(PANEL_ICON_MAP[panelId], 14)}</span>`;
  }

  /** Panel toggle buttons in dock order (detached panels drop out until closed). */
  private visiblePanelTriggers(): PanelVisibility[] {
    return TOP_BAR_PANEL_IDS.map((id) => this.panelVisibility.find((p) => p.id === id)).filter(
      (p): p is PanelVisibility => p != null && !p.detached,
    );
  }

  private renderPanelButton(
    panel: PanelVisibility,
    entering: Set<string>,
    currentToolName: string,
  ) {
    const isTools = panel.id === "tools-panel";
    const isColor = panel.id === "color-panel";
    const className = [
      "dock-btn",
      isTools ? "dock-btn-flex" : "dock-btn-icon",
      isColor ? "dock-btn-color" : "",
      entering.has(panel.id) ? "dock-btn-enter" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const style = isColor ? `background:${this.dockColor.value}` : nothing;
    const helpId =
      panel.id === "file-panel"
        ? "dock.file"
        : panel.id === "universal-panel"
          ? "dock.settings"
          : panel.id === "layers-panel"
            ? "dock.layers"
            : panel.id === "wheel-panel"
              ? "dock.wheel"
              : panel.id === "view-panel"
                ? "dock.view"
                : panel.id === "assist-panel"
                  ? "dock.assist"
                  : panel.id === "library-panel"
                    ? "dock.library"
                    : panel.id === "tools-panel"
                      ? "dock.tools"
                      : panel.id === "color-panel"
                        ? "dock.color"
                        : nothing;
    return html`
      <button
        type="button"
        data-panel-trigger=${panel.id}
        class=${className}
        data-help=${helpId}
        data-interactive
        aria-label=${isTools ? currentToolName : panel.label}
        aria-pressed=${panel.visible ? "true" : "false"}
        style=${style}
        @pointerdown=${(e: PointerEvent) => this.onDockBtnPointerDown(panel.id, e)}
        @click=${(e: Event) =>
          this.onDockBtnClick(panel.id, e.currentTarget as HTMLElement, e)}
      >
        ${this.renderPanelTriggerContent(panel.id)}
      </button>
    `;
  }

  private renderPanelGroup(panelTriggers: PanelVisibility[]) {
    if (panelTriggers.length === 0) return nothing;

    const currentToolName = getTool(this.tool.value)?.name ?? "Tools";
    const entering = new Set(this.enteringPanelIds);
    return html`
      <div class="dock-group dock-group-panels">
        ${panelTriggers.map((panel) =>
          this.renderPanelButton(panel, entering, currentToolName),
        )}
      </div>
    `;
  }

  private emitExitTo(depth: number) {
    this.dispatchEvent(
      new CustomEvent("context-exit-to", { detail: depth, bubbles: true, composed: true }),
    );
  }

  /** Scene › Symbol A › Symbol B — tap a crumb to exit back to it; Esc exits one. */
  private renderContextCrumbs() {
    const path = this.editContext.path;
    const inPlace = this.editContext.inPlace;
    if (path.length === 0) return nothing;
    const last = path.length;
    return html`
      <div class="block context-crumbs" data-interactive>
        <div class="face">
          <div class="bar">
            <button type="button" class="crumb" data-interactive @click=${() => this.emitExitTo(0)}>
              Scene
            </button>
            ${path.map((crumb, i) => {
              const depth = i + 1;
              const current = depth === last;
              return html`
                <span class="crumb-sep" aria-hidden="true">›</span>
                <button
                  type="button"
                  class="crumb"
                  data-interactive
                  aria-current=${current ? "location" : nothing}
                  title=${current
                    ? inPlace
                      ? "Editing in place (Esc to exit)"
                      : "Editing symbol (Esc to exit)"
                    : `Back to ${crumb.name}`}
                  @click=${() => {
                    if (!current) this.emitExitTo(depth);
                  }}
                >
                  ${crumb.name}
                </button>
              `;
            })}
            <button
              type="button"
              class="crumb crumb-exit"
              data-interactive
              aria-label="Exit symbol"
              title="Exit symbol (Esc)"
              @click=${() => this.emitExitTo(last - 1)}
            >
              ${phosphorIcon("x", 12)}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  private emit(name: string, detail?: unknown) {
    this.dispatchEvent(
      new CustomEvent(name, { detail, bubbles: true, composed: true }),
    );
  }

  private renderPlaybackControls() {
    void this.realTimeLock.value;
    const t = this.timeline.value;
    return html`
      <div class="topbar-playback" data-interactive>
        <span class="playback-fps-group">
          <span class="fps-field">
            fps
            <input
              type="number"
              min="1"
              max="60"
              aria-label="Frame rate (fps)"
              .value=${String(t.frameRate)}
              @change=${(e: Event) => {
                const value = Number((e.target as HTMLInputElement).value);
                if (Number.isFinite(value)) this.emit("frame-rate-change", value);
              }}
            />
          </span>
          <button
            type="button"
            class="pb-btn pb-lt ${t.realTimeLock ? "on" : ""}"
            data-help="playback.lock-time"
            aria-label="Lock Time: stretch frames when fps changes, and step tweens. Off plays tweens every canvas frame."
            title="Lock Time. On: stretch frames and step tweens. Off: tweens play smooth."
            @click=${() => realTimeLockStore.set(!realTimeLockStore.get())}
          >LT</button>
        </span>
        <button
          type="button"
          class="pb-btn pb-play ${t.playing ? "on" : ""}"
          aria-label=${t.playing ? "Stop playback" : "Play"}
          title=${t.playing ? "Stop" : "Play"}
          @click=${() => this.emit("play-toggle")}
        >${t.playing ? html`&#9632;` : html`&#9654;`}</button>
        <span class="frame-counter">
          <span class="frame-counter-current">${t.currentFrame + 1}</span>/<input
            class="duration-input"
            type="number"
            min="1"
            max="9999"
            aria-label="Total frames"
            title="Total frames (shrinking deletes trailing keyframes)"
            .value=${String(t.duration)}
            @change=${(e: Event) => {
              const value = Number((e.target as HTMLInputElement).value);
              if (Number.isFinite(value)) this.emit("duration-set", value);
            }}
          />
        </span>
      </div>
    `;
  }

  render() {
    const panelTriggers = this.visiblePanelTriggers();
    const leftTriggers = LEFT_PANEL_IDS.map((id) =>
      panelTriggers.find((p) => p.id === id),
    ).filter((p): p is PanelVisibility => p != null);
    const centerTriggers = panelTriggers.filter((p) => !LEFT_PANEL_ID_SET.has(p.id));
    const entering = new Set(this.enteringPanelIds);
    const currentToolName = getTool(this.tool.value)?.name ?? "Tools";

    const renderLeftGroup = (vertical = false, draggable = false) => html`
      <div class="topbar-left-group">
        <span
          class="topbar-brand ${vertical ? "topbar-brand-vertical" : ""}"
          ?data-drag-handle=${draggable}
          title=${draggable ? "Drag to move or dock" : "Drag to undock or move"}
        >FlipCel</span>
        ${leftTriggers.length > 0
          ? html`<div class="dock-group dock-group-left">
              ${leftTriggers.map((panel) =>
                this.renderPanelButton(panel, entering, currentToolName),
              )}
            </div>`
          : nothing}
      </div>
    `;

    if (this.docked) {
      const side = this.getAttribute("dock-side") ?? "top";
      const vertical = side === "left" || side === "right";
      return html`
        <div
          class="block dock-icons"
          @pointerdown=${(e: PointerEvent) => this.onTopBarDockedPullDown(e)}
        >
          <div class="face">
            ${vertical
              ? html`
                  <div class="topbar-docked-vertical">
                    <span class="topbar-grip" title="Drag to undock or move">
                      <span class="topbar-drag-pill" aria-hidden="true"></span>
                    </span>
                    ${renderLeftGroup(true, false)}
                    ${this.renderPlaybackControls()}
                    ${centerTriggers.length > 0
                      ? this.renderPanelGroup(centerTriggers)
                      : nothing}
                  </div>
                `
              : html`
                  <div class="topbar-docked-grid">
                    <div class="topbar-left">
                      <span class="topbar-grip" title="Drag to undock or move">
                        <span class="topbar-drag-pill" aria-hidden="true"></span>
                      </span>
                      ${renderLeftGroup(false, false)}
                    </div>
                    <div class="topbar-center">
                      ${this.renderPlaybackControls()}
                    </div>
                    <div class="topbar-right">
                      <div class="bar">
                        ${centerTriggers.length > 0
                          ? this.renderPanelGroup(centerTriggers)
                          : nothing}
                      </div>
                    </div>
                  </div>
                `}
          </div>
        </div>
        ${this.renderContextCrumbs()}
      `;
    }

    return html`
      <div class="block dock-icons">
        <div class="face">
          <div class="bar">
            <span
              class="topbar-grip"
              data-drag-handle
              title="Drag to move or dock"
            >
              <span class="topbar-drag-pill" aria-hidden="true"></span>
            </span>
            ${renderLeftGroup(false, true)}
            ${this.renderPlaybackControls()}
            ${centerTriggers.length > 0
              ? this.renderPanelGroup(centerTriggers)
              : nothing}
          </div>
        </div>
      </div>
      ${this.renderContextCrumbs()}
    `;
  }
}

if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
