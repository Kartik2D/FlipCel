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
import { historyStateStore } from "../../document/history";
import {
  editContextStore,
  tileModeStore,
  type EditContextState,
} from "../../state/document-ui";
import { FloatingPanel } from "../primitives/floating-panel";
import { phosphorIcon, PANEL_ICON_MAP } from "../icons/phosphor";
import { anchorPanelBelowTrigger, raisePanelZIndex } from "../primitives/panel-anchor";
import { dockManager } from "../dock/dock-manager";
import type { DockLayoutState } from "../dock/types";
import {
  animateCenteredScaleX,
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
  private history = new StoreController(this, historyStateStore);
  private tileMode = new StoreController(this, tileModeStore);
  private realTimeLock = new StoreController(this, realTimeLockStore);
  private stashedWorkspace: {
    dockState: DockLayoutState;
    panelVisibility: PanelVisibility[];
    floatingPanels: Array<{
      id: string;
      pinned: boolean;
      left: string;
      top: string;
      right: string;
      bottom: string;
      width: string;
      height: string;
      blockWidth: number | null;
      blockHeight: number | null;
    }>;
  } | null = null;
  @state() private editContext: EditContextState = { path: [], inPlace: false };
  private unsubEditContext: (() => void) | null = null;
  private unsubDock: (() => void) | null = null;
  private readonly outsidePointerHandler = (e: PointerEvent) => this.closePanelsOnOutsideClick(e);
  private readonly panelVisibilityChangeHandler = (e: Event) =>
    this.onPanelVisibilityChange(
      e as CustomEvent<{ id: string; visible: boolean; detached?: boolean }>,
    );

  private dockResizeToken = 0;
  private topBarJiggleTimer: ReturnType<typeof setTimeout> | null = null;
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

    const bar = this.renderRoot.querySelector<HTMLElement>(".topbar-masonry");
    if (!this.docked) {
      if (bar) return Math.ceil(bar.scrollWidth + padX);
      return super.measureContentMinWidth();
    }

    let widest = 0;
    bar?.querySelectorAll<HTMLElement>(":scope > .panel-group").forEach((group) => {
      widest = Math.max(widest, group.scrollWidth);
    });
    return Math.ceil(Math.max(widest, 96) + padX);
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
      --flipcel-dock-control: 28px;
      --flipcel-dock-row-h: 32px;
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
      --flipcel-dock-control: 28px;
      --flipcel-dock-row-h: 32px;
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
      padding: 3px 5px;
      min-height: 0;
      height: 100%;
      overflow: auto;
      display: flex;
      align-items: center;
      justify-content: stretch;
    }

    :host([docked]) .topbar-masonry {
      flex: 1 1 auto;
      width: 100%;
      justify-content: space-between;
    }

    :host([docked]) .dock-btn {
      height: var(--flipcel-dock-control);
    }

    .topbar-masonry {
      display: flex;
      flex-direction: row;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--flipcel-space-1, 4px);
      width: 100%;
      min-width: 0;
    }

    :host(:not([docked])) .topbar-masonry {
      width: auto;
    }

    .topbar-masonry > .panel-group {
      width: max-content;
      max-width: 100%;
      flex: 0 0 auto;
      padding: 2px 4px;
      gap: 3px;
    }

    .topbar-left-group,
    .topbar-playback,
    .dock-group-panels,
    .dock-group-left {
      flex-wrap: nowrap;
    }

    .topbar-left-group,
    .topbar-playback,
    .dock-group-panels {
      align-items: center;
      min-height: var(--flipcel-dock-row-h, 32px);
    }

    .topbar-left-group {
      justify-content: flex-start;
    }

    .topbar-playback,
    .dock-group-panels {
      justify-content: center;
    }

    .topbar-brand {
      font-size: 13px;
      font-weight: 750;
      letter-spacing: -0.025em;
      color: var(--flipcel-text-primary, #f0f0f0);
      white-space: nowrap;
      user-select: none;
      -webkit-user-select: none;
      line-height: 1;
      padding: 0 3px 0 1px;
      cursor: grab;
    }

    .topbar-brand:active {
      cursor: grabbing;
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
      width: 36px;
      height: 22px;
      box-sizing: border-box;
      font: inherit;
      padding: 2px 3px;
      border: none;
      border-radius: var(--flipcel-content-radius, 5px);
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
      min-width: 24px;
      height: 22px;
      padding: 0 5px;
      border: none;
      border-radius: var(--flipcel-content-radius, 5px);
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

    .topbar-history {
      display: inline-flex;
      align-items: center;
      gap: 3px;
      flex: 0 0 auto;
    }

    .topbar-history-btn {
      appearance: none;
      margin: 0;
      padding: 0;
      border: none;
      border-radius: var(--flipcel-content-radius);
      width: var(--flipcel-dock-control);
      height: var(--flipcel-dock-control);
      min-width: var(--flipcel-dock-control);
      min-height: var(--flipcel-dock-control);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      background: var(--flipcel-panel-depth, #070707);
      color: var(--flipcel-panel-border, #8a8a8a);
      cursor: pointer;
      -webkit-tap-highlight-color: transparent;
      flex-shrink: 0;
    }

    .topbar-history-btn:hover:not(:disabled) {
      filter: brightness(1.1);
    }

    .topbar-history-btn:disabled {
      opacity: 0.35;
      cursor: default;
    }

    .dock-icons {
      position: relative;
      transform-origin: center center;
    }

    :host(:not([docked])) .dock-icons {
      transition:
        box-shadow var(--flipcel-motion-quad-duration, 220ms)
          var(--flipcel-motion-quad-easing, cubic-bezier(0.45, 0, 0.55, 1)),
        background-color var(--flipcel-motion-quad-duration, 220ms)
          var(--flipcel-motion-quad-easing, cubic-bezier(0.45, 0, 0.55, 1));
    }

    :host(:not([docked])) .dock-icons.hide-drop-hover {
      box-shadow:
        inset 0 0 0 2px var(--flipcel-accent, #5a74d8),
        var(--flipcel-dock-shadow, var(--flipcel-shadow-panel, 0 0 10px rgba(5, 0, 0, 0.3)));
    }

    :host(:not([docked])) .dock-icons.hide-drop-hover > .face {
      background: color-mix(
        in srgb,
        var(--flipcel-accent, #5a74d8) 14%,
        var(--block-face-bg, var(--flipcel-topbar-surface, #383838))
      );
    }

    .dock-icons.topbar-jiggle {
      animation: flipcel-topbar-jiggle var(--flipcel-motion-overshoot-duration, 420ms)
        var(--flipcel-motion-overshoot-easing, cubic-bezier(0.22, 1.7, 0.36, 1)) both;
    }

    @keyframes flipcel-topbar-jiggle {
      0% {
        transform: scale(0.985, 0.92);
      }
      100% {
        transform: scale(1, 1);
      }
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
      width: 3px;
      height: 14px;
      border-radius: 999px;
      background: var(--block-border, var(--flipcel-panel-border, #8a8a8a));
      opacity: 0.7;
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

    .crumb-tile[aria-pressed="true"] {
      background: var(--flipcel-accent, #4a6fb5);
      color: var(--flipcel-accent-contrast, #ffffff);
    }

    .tile-size {
      width: 48px;
      height: 22px;
      margin: 0 2px;
      padding: 0 4px;
      box-sizing: border-box;
      border: none;
      border-radius: var(--flipcel-content-radius, 6px);
      background: var(--flipcel-panel-depth, #070707);
      color: var(--flipcel-text-primary, #f0f0f0);
      font: inherit;
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 600;
      text-align: center;
    }

    .tile-size:focus {
      outline: none;
      box-shadow: 0 0 0 2px var(--panel-accent-muted, rgba(74, 111, 181, 0.35));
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
    if (this.topBarJiggleTimer !== null) {
      clearTimeout(this.topBarJiggleTimer);
      this.topBarJiggleTimer = null;
    }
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
    const newlyDetached: string[] = [];
    let changed = false;
    const next = this.panelVisibility.map((p) => {
      if (dockedIds.has(p.id) && (!p.visible || !p.detached)) {
        changed = true;
        if (!p.detached) newlyDetached.push(p.id);
        return { ...p, visible: true, detached: true };
      }
      return p;
    });
    if (!changed) return;
    if (newlyDetached.length > 0 && !this.skipNextDockMotion) {
      void this.runDockResizeAnimation(newlyDetached[0], () => {
        this.panelVisibility = next;
        for (const id of newlyDetached) this.knownTriggerIds.delete(id);
      });
    } else {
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

  /**
   * Toggle all workspace windows (Tab shortcut):
   * - If any window (docked or floating) is open, minimize all into the top bar.
   * - Otherwise, restore the previously minimized workspace back out again.
   */
  toggleAllPanels() {
    const dockedNonTop = [...dockManager.getDockedPanelIds()].filter(
      (id) => id !== "top-bar",
    );
    const dockedSet = new Set(dockedNonTop);

    const visibleFloating: ToggleablePanel[] = [];
    document.querySelectorAll<HTMLElement>("[data-panel]").forEach((node) => {
      const id = node.id;
      if (
        !id ||
        id === "top-bar" ||
        id === "startup-panel" ||
        id === "functions-panel" ||
        node.hasAttribute("data-popup") ||
        dockedSet.has(id)
      ) {
        return;
      }
      if (node.style.display !== "none" && node.style.visibility !== "hidden") {
        visibleFloating.push(node as ToggleablePanel);
      }
    });

    if (dockedNonTop.length > 0 || visibleFloating.length > 0) {
      this.stashedWorkspace = {
        dockState: dockManager.cloneState(),
        panelVisibility: this.panelVisibility.map((p) => ({ ...p })),
        floatingPanels: visibleFloating.map((el) => ({
          id: el.id,
          pinned: el.pinned,
          left: el.style.left,
          top: el.style.top,
          right: el.style.right,
          bottom: el.style.bottom,
          width: el.style.width,
          height: el.style.height,
          blockWidth: el.blockWidth,
          blockHeight: el.blockHeight,
        })),
      };

      const entering = this.panelVisibility
        .filter((p) => p.detached)
        .map((p) => p.id);

      dockManager.hideAllExceptTopBar();
      for (const el of visibleFloating) {
        el.pinned = false;
        el.style.display = "none";
      }

      void this.runDockResizeAnimation("all", () => {
        this.panelVisibility = this.panelVisibility.map((p) => ({
          ...p,
          visible: false,
          detached: false,
        }));
        if (entering.length > 0) this.markEntering(entering);
      });
      return;
    }

    const stash = this.stashedWorkspace;
    if (!stash) return;
    this.stashedWorkspace = null;

    void this.runDockResizeAnimation("all", () => {
      this.panelVisibility = stash.panelVisibility.map((p) => ({ ...p }));
      this.knownTriggerIds = new Set(
        this.panelVisibility.filter((p) => !p.detached).map((p) => p.id),
      );
      dockManager.restoreStateSnapshot(stash.dockState);

      for (const saved of stash.floatingPanels) {
        const el = document.getElementById(saved.id) as ToggleablePanel | null;
        if (!el || dockManager.isPanelDocked(saved.id)) continue;
        el.pinned = saved.pinned;
        el.blockWidth = saved.blockWidth;
        el.blockHeight = saved.blockHeight;
        if (saved.width) el.style.width = saved.width;
        else el.style.removeProperty("width");
        if (saved.height) el.style.height = saved.height;
        else el.style.removeProperty("height");
        if (saved.left) el.style.left = saved.left;
        else el.style.removeProperty("left");
        if (saved.top) el.style.top = saved.top;
        else el.style.removeProperty("top");
        if (saved.right) el.style.right = saved.right;
        else el.style.removeProperty("right");
        if (saved.bottom) el.style.bottom = saved.bottom;
        else el.style.removeProperty("bottom");
        el.style.visibility = "";
        el.style.display = "";
        raisePanelZIndex(el);
        el.playShowAnimation?.();
      }
    });
  }

  /** Restore dock layout and panel positions/sizes. Keeps Settings open. */
  resetUi() {
    this.stashedWorkspace = null;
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
      if (dockManager.isPanelDocked(id)) continue;
      const el = document.getElementById(id) as ToggleablePanel | null;
      if (!el) continue;
      el.resetLayout();
      el.hidePanel();
    }
  }

  private iconsDockEl(): HTMLElement | null {
    return this.renderRoot.querySelector(".dock-icons");
  }

  private playTopBarJiggle() {
    const dock = this.iconsDockEl();
    if (!dock) return;
    dock.classList.remove("topbar-jiggle");
    void dock.offsetWidth;
    dock.classList.add("topbar-jiggle");
    if (this.topBarJiggleTimer !== null) {
      clearTimeout(this.topBarJiggleTimer);
    }
    this.topBarJiggleTimer = setTimeout(() => {
      this.topBarJiggleTimer = null;
      dock.classList.remove("topbar-jiggle");
    }, FLIPCEL_MOTION_OVERSHOOT_MS + 40);
  }

  /**
   * Jiggle the entire top bar with overshoot when a panel leaves or returns.
   * Floating: FLIP scaleX the whole bar across its width change (or pulse if unchanged).
   * Docked: pulse both the top bar content and its dock slot shell in lockstep.
   */
  private async runDockResizeAnimation(_panelId: string, mutate: () => void) {
    if (this.skipNextDockMotion) {
      mutate();
      return;
    }

    const token = ++this.dockResizeToken;

    if (this.docked) {
      mutate();
      await this.updateComplete;
      if (token !== this.dockResizeToken) return;
      dockManager.syncDom();
      this.playTopBarJiggle();
      dockManager.triggerTopBarJiggle();
      return;
    }

    const fromDockWidth = this.iconsDockEl()?.offsetWidth ?? 0;

    mutate();
    await this.updateComplete;
    if (token !== this.dockResizeToken) return;

    const dock = this.iconsDockEl();
    if (!dock) return;
    const toDockWidth = dock.offsetWidth;
    if (fromDockWidth >= 0.5 && toDockWidth >= 0.5 && Math.abs(toDockWidth - fromDockWidth) >= 0.5) {
      await animateCenteredScaleX(dock, fromDockWidth, toDockWidth, {
        baseTransform: "none",
        isCurrent: () => token === this.dockResizeToken,
      });
    } else {
      this.playTopBarJiggle();
    }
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
      <div class="panel-group dock-group-panels btn-group-wrap">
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
            ${this.renderTileControls()}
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

  private renderTileControls() {
    const tile = this.tileMode.value;
    const stopKeys = (e: KeyboardEvent) => e.stopPropagation();
    const emitSize = (width: number, height: number) => {
      if (Number.isFinite(width) && Number.isFinite(height)) {
        this.emit("tile-mode-size", { width, height });
      }
    };
    return html`
      <button
        type="button"
        class="crumb crumb-tile"
        data-interactive
        aria-pressed=${tile.enabled ? "true" : "false"}
        title="Repeat this symbol across the view"
        @click=${() => this.emit("tile-mode-toggle")}
      >
        Tile
      </button>
      ${tile.enabled
        ? html`
            <input
              class="tile-size"
              type="number"
              min="16"
              max="8192"
              aria-label="Tile width"
              data-interactive
              .value=${String(Math.round(tile.rect.width))}
              @keydown=${stopKeys}
              @change=${(e: Event) => {
                emitSize(Number((e.target as HTMLInputElement).value), tile.rect.height);
              }}
            />
            <span class="crumb-sep" aria-hidden="true">×</span>
            <input
              class="tile-size"
              type="number"
              min="16"
              max="8192"
              aria-label="Tile height"
              data-interactive
              .value=${String(Math.round(tile.rect.height))}
              @keydown=${stopKeys}
              @change=${(e: Event) => {
                emitSize(tile.rect.width, Number((e.target as HTMLInputElement).value));
              }}
            />
            <button
              type="button"
              class="crumb"
              data-interactive
              title="Crop the tile to the symbol artwork"
              @click=${() => this.emit("tile-mode-auto")}
            >
              Auto
            </button>
          `
        : nothing}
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
      <div class="panel-group topbar-playback btn-group-wrap" data-interactive>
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
    const floating = !this.docked;
    const hideDropHover = dockManager.isTopBarHideHover();

    return html`
      <div
        class="block dock-icons ${hideDropHover ? "hide-drop-hover" : ""}"
        @pointerdown=${(e: PointerEvent) => this.onTopBarDockedPullDown(e)}
      >
        <div class="face">
          <div class="topbar-masonry">
            <div class="panel-group topbar-left-group btn-group-wrap">
              <span
                class="topbar-grip"
                ?data-drag-handle=${floating}
                title=${floating ? "Drag to move or dock" : "Drag to undock or move"}
              >
                <span class="topbar-drag-pill" aria-hidden="true"></span>
              </span>
              <span
                class="topbar-brand"
                ?data-drag-handle=${floating}
                title=${floating ? "Drag to move or dock" : "Drag to undock or move"}
              >FlipCel</span>
              ${leftTriggers.length > 0
                ? html`<div class="btn-group-wrap dock-group-left">
                    ${leftTriggers.map((panel) =>
                      this.renderPanelButton(panel, entering, currentToolName),
                    )}
                  </div>`
                : nothing}
              <div class="topbar-history" data-interactive>
                <button
                  type="button"
                  class="topbar-history-btn"
                  aria-label="Undo"
                  title="Undo"
                  ?disabled=${!this.history.value.canUndo}
                  @click=${() => this.emit("undo")}
                >
                  ${phosphorIcon("arrow-counter-clockwise", 14)}
                </button>
                <button
                  type="button"
                  class="topbar-history-btn"
                  aria-label="Redo"
                  title="Redo"
                  ?disabled=${!this.history.value.canRedo}
                  @click=${() => this.emit("redo")}
                >
                  ${phosphorIcon("arrow-clockwise", 14)}
                </button>
              </div>
            </div>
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
