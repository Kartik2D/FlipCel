import { html, css, nothing, type TemplateResult } from "lit";
import { property } from "lit/decorators.js";
import { Block } from "./block";
import { sharedLayoutStyles } from "./layout-styles";
import type { FlipCelMasonry } from "./masonry";
import "./masonry";
import { dockManager } from "../dock/dock-manager";
import { isDockablePanelId } from "../dock/types";
import {
  FLIPCEL_MOTION_OVERSHOOT_MS,
  FLIPCEL_PANEL_SHOW_KEYFRAMES,
} from "../motion";

// ============================================================
// Floating Panel Base Class
// ============================================================

export class FloatingPanel extends Block {
  @property({ type: Boolean, reflect: true }) pinned = false;
  @property({ type: Boolean, reflect: true }) docked = false;
  /** When true, the header always shows a close (X) control. */
  @property({ type: Boolean }) showPinnedClose = true;
  /**
   * Arrange `flipcel-panel-section` groups in a responsive masonry (multi-column)
   * layout when the panel is wide enough. Layers/tools opt out.
   */
  @property({ type: Boolean, reflect: true }) masonry = true;
  /**
   * When true, min width and height use scrollable fallback bounds instead of
   * clamping to rendered content (enable per panel for scrollable lists/forms).
   */
  @property({ type: Boolean, reflect: true, attribute: "scrollable-min-bounds" })
  scrollableMinBounds = false;

  static styles = css`
    ${Block.styles}
    ${sharedLayoutStyles}

    :host {
      position: fixed;
      z-index: 1000;
      top: var(--panel-top, auto);
      right: var(--panel-right, auto);
      bottom: var(--panel-bottom, auto);
      left: var(--panel-left, auto);
      /* Stable default width so content changes (toggles, tool schema) do not reflow the shell */
      width: var(--panel-width, 236px);
      min-width: var(--panel-min-width, 184px);
      max-width: calc(100vw - 16px);
      max-height: calc(100vh - 16px);
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      touch-action: auto;
      overscroll-behavior: none;

      --block-font-color: var(--flipcel-text-primary, #1a1a1a);
      --panel-accent: var(--flipcel-accent, #4a6fb5);
      --panel-accent-hover: var(--flipcel-accent-hover, #3d5e9a);
      --panel-accent-muted: var(--flipcel-accent-muted, rgba(74, 111, 181, 0.35));
      --panel-track-bg: var(--flipcel-track-bg, #cfcfcf);
      --panel-track-focus: var(--flipcel-track-bg, #b8b8b8);
    }

    .block {
      display: flex;
      flex-direction: column;
      flex: 1 1 auto;
      min-height: 0;
      max-height: 100%;
      height: auto;
      transform-origin: center center;
      transition: transform var(--flipcel-motion-quad-duration, 220ms)
        var(--flipcel-motion-quad-easing, cubic-bezier(0.45, 0, 0.55, 1));
    }

    /* Grabbed + over dock: shrink with quad in-out to show it can re-dock / minimize. */
    :host([dragging][dock-hover]) .block {
      transform: scale(var(--flipcel-panel-dock-hover-scale, 0.88));
    }

    /* Shown from dock / reveal — overshoot pop-in on the shell. */
    :host([showing]) .block {
      transition: none;
      animation: flipcel-panel-show var(--flipcel-motion-overshoot-duration, 420ms)
        var(--flipcel-motion-overshoot-easing, cubic-bezier(0.22, 1.7, 0.36, 1)) both;
    }

    @keyframes flipcel-panel-show {
      0% {
        transform: scale(0.88);
      }
      100% {
        transform: scale(1);
      }
    }

    .face {
      flex: 1 1 auto;
      min-height: 0;
      height: auto;
      overflow-x: auto;
      overflow-y: auto;
      overscroll-behavior: none;
    }

    /* Fixed title bar; only .face scrolls beneath it. Footer sits below. */
    .panel-body {
      position: relative;
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .panel-body > .face {
      flex: 1 1 auto;
      min-height: 0;
      /* Footer owns the bottom corners. */
      border-radius: 0;
    }

    .panel-body > .face-scrollbar {
      top: 6px;
      bottom: 6px;
    }

    /*
     * Compact bottom chrome — houses the horizontal face scrollbar with a
     * little inset around the track (same idea as the vertical gutter).
     */
    .panel-footer {
      position: relative;
      z-index: 20;
      flex: 0 0 auto;
      display: flex;
      flex-direction: row;
      align-items: center;
      justify-content: flex-start;
      gap: 4px;
      width: 100%;
      min-width: 0;
      height: var(--scrollbar-gutter);
      min-height: var(--scrollbar-gutter);
      max-height: var(--scrollbar-gutter);
      box-sizing: border-box;
      margin: 0;
      padding: 0 5px;
      background: var(--block-face-bg);
      border-radius: 0 0 calc(var(--block-radius) - var(--block-border-width, 0px))
        calc(var(--block-radius) - var(--block-border-width, 0px));
    }

    /* Collapse empty footer when no horizontal overflow and no custom footer content. */
    .panel-footer:not(:has(.panel-footer-content)):not(:has(.face-hscrollbar:not([data-hidden]))) {
      height: 3px;
      min-height: 3px;
      max-height: 3px;
      padding: 0;
    }

    :host([docked]) .panel-footer:not(:has(.panel-footer-content)):not(:has(.face-hscrollbar:not([data-hidden]))) {
      height: 0;
      min-height: 0;
      max-height: 0;
    }

    .panel-footer-content {
      position: relative;
      z-index: 2;
      display: flex;
      flex-direction: row;
      align-items: center;
      justify-content: center;
      gap: 4px;
      flex: 0 0 auto;
      min-width: 0;
      max-width: 40%;
    }

    .panel-footer > .face-hscrollbar {
      position: relative;
      z-index: 2;
      flex: 1 1 auto;
      align-self: center;
      min-width: 0;
      height: var(--scrollbar-size);
      margin: 0;
    }

    /* Resize hits extend upward so collapsed 3px footers stay easy to grab. */
    .panel-footer > .resize-left,
    .panel-footer > .resize-right {
      height: var(--block-resize-hit, 18px);
      width: max(24px, 22%);
    }

    /* Form stack: use inside .face for sliders, fields, toggles.
       Wide panels pack this element via <flipcel-masonry>. */
    .panel-form {
      display: flex;
      flex-direction: column;
      gap: var(--flipcel-space-2, 8px);
      width: 100%;
      min-width: 0;
    }

    .panel-form section {
      display: flex;
      flex-direction: column;
      gap: var(--flipcel-space-2, 8px);
      margin: 0;
    }

    .panel-form > section {
      margin: 0;
    }

    .panel-form > flipcel-panel-section {
      flex: 0 0 auto;
    }

    section {
      margin-bottom: var(--flipcel-space-2, 8px);
    }
    section:last-child {
      margin-bottom: 0;
    }

    h3 {
      margin: 0;
      font: inherit;
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 500;
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
      color: var(--flipcel-text-primary, #1a1a1a);
    }

    .panel-title {
      display: flex;
      align-items: center;
      justify-content: flex-start;
      margin: 0;
      min-width: 0;
      min-height: 1.25em;
      font: inherit;
      font-size: var(--flipcel-title-size, 13px);
      font-weight: 600;
      letter-spacing: -0.02em;
      line-height: var(--flipcel-line-height, 1.25);
    }

    .panel-title span {
      display: block;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      line-height: inherit;
    }

    /* Title bar row: title (left), drag pill (center), close (right).
       Sized from the close control, not the title — untitled panels match. */
    .panel-header {
      --panel-header-control-size: 16px;
      --panel-header-control-gap: var(--flipcel-space-1, 3px);
      position: relative;
      z-index: 20;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto minmax(
          var(--panel-header-end-min, var(--panel-header-control-size)),
          1fr
        );
      align-items: center;
      column-gap: var(--flipcel-space-2, 5px);
      width: 100%;
      min-width: 0;
      flex-shrink: 0;
      box-sizing: border-box;
      margin: 0;
      min-height: calc(
        var(--panel-header-control-size) + (2 * var(--flipcel-block-face-padding, 5px))
      );
      padding: 4px var(--flipcel-block-face-padding, 5px) 2px;
      background: var(--block-face-bg);
      border-radius: calc(var(--block-radius) - var(--block-border-width, 2px))
        calc(var(--block-radius) - var(--block-border-width, 2px)) 0 0;
    }

    .panel-header-slot {
      display: flex;
      align-items: center;
      min-width: 0;
    }

    .panel-header-start {
      justify-self: start;
    }

    .panel-header-center {
      justify-self: center;
    }

    .panel-header-end {
      justify-self: end;
      display: flex;
      flex-direction: row;
      align-items: center;
      justify-content: flex-end;
      gap: var(--panel-header-control-gap, 6px);
      width: auto;
      min-width: var(--panel-header-control-size, 18px);
      height: var(--panel-header-control-size, 18px);
    }

    .panel-header-close-spacer {
      display: block;
      width: var(--panel-header-control-size, 18px);
      height: var(--panel-header-control-size, 18px);
      flex-shrink: 0;
    }

    .panel-header.has-close .panel-title {
      max-width: 100%;
      padding-right: 0;
    }

    .panel-header.is-drag-handle {
      cursor: grab;
    }

    :host([dragging]) .panel-header.is-drag-handle {
      cursor: grabbing;
    }

    /* Horizontal grab pill — flat, hairline */
    .panel-drag-pill {
      width: 24px;
      height: 3px;
      border-radius: 999px;
      background: var(--block-border, #555555);
      opacity: 0.7;
      box-shadow: none;
      flex-shrink: 0;
      cursor: inherit;
      pointer-events: auto;
    }

    .panel-header-close {
      width: var(--panel-header-control-size, 16px);
      height: var(--panel-header-control-size, 16px);
      box-sizing: border-box;
      border: none;
      border-radius: 50%;
      background: var(--block-depth-color, #bcbcbc);
      color: var(--block-border, #555555);
      line-height: 0;
      display: grid;
      place-items: center;
      cursor: pointer;
      padding: 0;
      margin: 0;
      flex-shrink: 0;
      -webkit-tap-highlight-color: transparent;
    }

    .panel-header-close::after {
      content: "";
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: currentColor;
    }

    .panel-header-close:hover {
      filter: brightness(0.96);
    }

    .panel-header-close:focus {
      outline: none;
    }

    .panel-form label {
      display: flex;
      flex-direction: column;
      gap: var(--flipcel-space-1, 4px);
      margin: 0;
      min-width: 0;
    }

    .panel-form label > span:first-child {
      color: var(--flipcel-text-secondary, #333333);
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 500;
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
    }

    /* Native selects: match flat panel buttons (depth grey, no shadow) */
    .panel-form select {
      width: 100%;
      min-width: 0;
      height: 24px;
      box-sizing: border-box;
      font: inherit;
      padding: 3px 1.5rem 3px 7px;
      margin: 0;
      border: none;
      border-radius: var(--flipcel-content-radius);
      background-color: var(--block-depth-color, #bcbcbc);
      color: var(--flipcel-text-primary, var(--block-border, #555555));
      cursor: pointer;
      appearance: none;
      -webkit-appearance: none;
      box-shadow: none;
      background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 256 256'%3E%3Cpath fill='%23888888' d='M215.39 92.94a8 8 0 0 0-11.32 0L128 164 51.93 92.94a8 8 0 0 0-11.32 11.32l80 80a8 8 0 0 0 11.32 0l80-80a8 8 0 0 0 0-11.32Z'/%3E%3C/svg%3E");
      background-repeat: no-repeat;
      background-position: right 7px center;
      background-size: 9px;
    }

    .panel-form select:hover {
      filter: brightness(0.97);
    }

    .panel-form select:focus {
      outline: none;
    }

    .panel-form select:focus-visible {
      box-shadow: 0 0 0 2px var(--panel-accent-muted, rgba(74, 111, 181, 0.35));
    }

    .panel-form input[type="range"] {
      width: 100%;
      min-width: 0;
      height: 20px;
      margin: 0;
      -webkit-appearance: none;
      appearance: none;
      background: transparent;
      cursor: pointer;
    }

    .panel-form input[type="range"]:focus {
      outline: none;
    }

    .panel-form input[type="range"]:focus-visible::-webkit-slider-thumb,
    .panel-form input[type="range"]:focus-visible::-moz-range-thumb {
      outline: none;
      box-shadow: none;
    }

    .panel-form input[type="range"]::-webkit-slider-runnable-track {
      height: 6px;
      border-radius: 999px;
      background: var(--block-depth-color, var(--panel-track-bg));
    }

    .panel-form input[type="range"]::-webkit-slider-thumb {
      -webkit-appearance: none;
      width: 10px;
      height: 16px;
      margin-top: -5px;
      border-radius: 4px;
      background: var(--panel-accent);
      border: none;
      box-shadow: none;
    }

    .panel-form input[type="range"]:hover::-webkit-slider-thumb {
      background: var(--panel-accent-hover);
    }

    .panel-form input[type="range"]::-moz-range-track {
      height: 6px;
      border-radius: 999px;
      background: var(--block-depth-color, var(--panel-track-bg));
    }

    .panel-form input[type="range"]::-moz-range-thumb {
      width: 10px;
      height: 16px;
      border-radius: 4px;
      background: var(--panel-accent);
      border: none;
      box-shadow: none;
    }

    .panel-form input[type="range"]:hover::-moz-range-thumb {
      background: var(--panel-accent-hover);
    }

    .toggle {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: var(--flipcel-space-2, 5px);
      margin: 0;
      min-height: 20px;
    }

    .toggle span {
      flex: 1;
      min-width: 0;
      color: var(--flipcel-text-secondary, #333333);
    }

    .toggle input[type="checkbox"] {
      appearance: none;
      -webkit-appearance: none;
      position: relative;
      width: 32px;
      height: 18px;
      margin: 0;
      flex: 0 0 auto;
      box-sizing: border-box;
      /* Don't clip: WebKit often drops input::after thumbs when overflow is hidden. */
      overflow: visible;
      border-radius: var(--flipcel-content-radius, 5px);
      border: none;
      background: var(--block-depth-color, var(--flipcel-toggle-track, #d4d4d4));
      cursor: pointer;
      transition: background-color 120ms ease, box-shadow 120ms ease;
    }

    .toggle input[type="checkbox"]::after {
      content: "";
      display: block;
      position: absolute;
      top: 2px;
      left: 2px;
      width: 14px;
      height: 14px;
      border-radius: max(2.5px, calc(var(--flipcel-content-radius, 5px) - 2px));
      background: var(--flipcel-toggle-thumb, #ffffff);
      box-shadow: none;
      transform: translateX(0);
      transition: transform 120ms ease, background-color 120ms ease;
      pointer-events: none;
    }

    .toggle input[type="checkbox"]:checked {
      background: var(--panel-accent, #4a6fb5);
    }

    .toggle input[type="checkbox"]:checked::after {
      transform: translateX(14px);
      background: var(--flipcel-accent-contrast, #ffffff);
    }

    .toggle input[type="checkbox"]:focus {
      outline: none;
    }

    .toggle input[type="checkbox"]:focus-visible {
      box-shadow: inset 0 0 0 2px var(--panel-accent-muted, rgba(74, 111, 181, 0.35));
    }

    .toggle:has(input:disabled) {
      opacity: 0.45;
    }

    .toggle input[type="checkbox"]:disabled {
      cursor: default;
    }

    .panel-form label:has(input:disabled) {
      opacity: 0.45;
    }

    .panel-form input[type="range"]:disabled {
      cursor: default;
      pointer-events: none;
    }

    .hint {
      color: var(--flipcel-text-muted, #666);
      font-style: italic;
      margin: 0;
    }

    /* Docked mode — panel sits inside .dock-group-shell with FlipCel rounded bottom */
    :host([docked]) {
      max-width: none;
      max-height: none;
      min-width: 0;
      --panel-min-width: 0;
      z-index: 900;
    }

    :host([docked][dock-entering]) .block {
      transition: none;
      animation: flipcel-panel-show calc(var(--flipcel-motion-overshoot-duration, 420ms) * 0.7)
        var(--flipcel-motion-overshoot-easing, cubic-bezier(0.22, 1.7, 0.36, 1)) both;
    }

    :host([docked]) .block {
      border-radius: 0 0 calc(var(--block-radius) - var(--block-border-width, 0px))
        calc(var(--block-radius) - var(--block-border-width, 0px));
      box-shadow: none;
      border: none;
      background: transparent;
    }

    :host([docked]) .panel-header {
      display: none;
    }

    :host([docked]) .panel-body > .face {
      border-radius: 0 0 calc(var(--block-radius) - var(--block-border-width, 0px))
        calc(var(--block-radius) - var(--block-border-width, 0px));
    }

    :host([docked]) .panel-footer {
      border-radius: 0 0 calc(var(--block-radius) - var(--block-border-width, 0px))
        calc(var(--block-radius) - var(--block-border-width, 0px));
    }

    :host([docked]) .resize-left,
    :host([docked]) .resize-right {
      display: none;
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    this.setAttribute('data-panel', '');
  }

  /** Scrollable panel bodies use the shared face scrollbar gutter. */
  protected override usesFaceScrollbar(): boolean {
    return true;
  }

  /** Horizontal face bar lives in the compact footer strip. */
  protected override usesFaceHScrollbar(): boolean {
    return this.usesFaceScrollbar();
  }

  protected dragUsesMinimumMovementThreshold(): boolean {
    return !this.pinned;
  }

  protected onDragCommitted() {
    if (!this.pinned) {
      if (this.canDockToWorkspace() && dockManager.commitDrop(this)) {
        this.pinned = true;
        return;
      }
      // Pulling away from the dock — hide the dock toggle until closed or re-docked.
      // Don't replay the show animation: the panel is already visible.
      this.pinned = true;
      this.dispatchPanelDockState({ visible: true, detached: true });
      return;
    }

    // Drop on top-bar icon pill = minimize back into the top bar.
    if (this.canPreviewDockHover() && this.isOverTopDock()) {
      this.hidePanel();
      return;
    }

    if (this.canDockToWorkspace()) {
      dockManager.commitDrop(this);
    }
  }

  protected override onDragMove() {
    if (this.canPreviewDockHover() && this.isOverTopDock()) {
      this.setDockHover(true);
      dockManager.endDragPreview();
      return;
    }
    this.setDockHover(false);

    if (this.canDockToWorkspace() && this.id) {
      dockManager.updateDragPreview(this.id, this.dragClient.x, this.dragClient.y);
    }
  }

  protected override onDragEnded() {
    this.clearDockHover();
    dockManager.endDragPreview();
  }

  /** Whether this panel can dock into Adobe edge docks / tab groups. */
  protected canDockToWorkspace(): boolean {
    return (
      !this.hasAttribute("data-popup") &&
      this.id !== "startup-panel" &&
      (isDockablePanelId(this.id) || this.id === "top-bar")
    );
  }

  /** Floating (pinned) non-popup panels preview a shrink when dragged over the dock. */
  protected canPreviewDockHover(): boolean {
    return this.pinned && !this.hasAttribute("data-popup");
  }

  private setDockHover(over: boolean) {
    if (over) this.setAttribute("dock-hover", "");
    else this.removeAttribute("dock-hover");
  }

  private clearDockHover() {
    this.removeAttribute("dock-hover");
  }

  private dispatchPanelDockState(detail: {
    visible: boolean;
    detached: boolean;
  }) {
    if (!this.id) return;
    this.dispatchEvent(
      new CustomEvent("panel-visibility-change", {
        detail: { id: this.id, ...detail },
        bubbles: true,
        composed: true,
      }),
    );
  }

  /** Hit-test the drag pointer against the top dock icon strip for re-dock/minimize drops. */
  protected isOverTopDock(): boolean {
    const dock = document.querySelector<HTMLElement>("flipcel-top-bar-panel");
    if (!dock || dock.style.display === "none") return false;

    const pad = 8;
    const { x, y } = this.dragClient;
    const targets = dock.hasAttribute("docked")
      ? [...(dock.shadowRoot?.querySelectorAll<HTMLElement>(".dock-group-panels, .topbar-left-group") ?? [])]
      : [...(dock.shadowRoot?.querySelectorAll<HTMLElement>(".dock-icons") ?? [])];
    if (targets.length === 0 && dock.hasAttribute("docked")) {
      const fallback = dock.shadowRoot?.querySelector<HTMLElement>(".dock-icons");
      if (fallback) targets.push(fallback);
    }
    return targets.some((target) => {
      const r = target.getBoundingClientRect();
      return (
        r.width >= 1 &&
        r.height >= 1 &&
        x >= r.left - pad &&
        x <= r.right + pad &&
        y >= r.top - pad &&
        y <= r.bottom + pad
      );
    });
  }

  /** Clear drag/resize chrome so HTML `--panel-*` anchors apply again. */
  resetLayout() {
    this.docked = false;
    this.removeAttribute("docked");
    this.removeAttribute("dock-side");
    this.removeAttribute("docked-inactive");
    this.blockWidth = null;
    this.blockHeight = null;
    this.style.removeProperty("width");
    this.style.removeProperty("height");
    this.style.removeProperty("left");
    this.style.removeProperty("right");
    this.style.removeProperty("top");
    this.style.removeProperty("bottom");
    this.style.removeProperty("z-index");
    this.style.removeProperty("visibility");
  }

  hidePanel() {
    this.clearShowAnimation();
    if (this.id && dockManager.isPanelDocked(this.id)) {
      dockManager.undockOnHide(this.id);
    }
    this.docked = false;
    this.pinned = false;
    // Keep blockWidth/blockHeight so a resized panel restores its size on reopen.
    this.style.display = "none";
    this.dispatchEvent(
      new CustomEvent("panel-visibility-change", {
        detail: { id: this.id, visible: false, detached: false },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private showAnimationClearTimeout: ReturnType<typeof setTimeout> | null = null;
  private showAnimationTarget: HTMLElement | null = null;

  private onShowAnimationEnd = (e: AnimationEvent) => {
    if (e.animationName !== FLIPCEL_PANEL_SHOW_KEYFRAMES) return;
    this.clearShowAnimation();
  };

  private clearShowAnimation() {
    if (this.showAnimationClearTimeout !== null) {
      clearTimeout(this.showAnimationClearTimeout);
      this.showAnimationClearTimeout = null;
    }
    this.showAnimationTarget?.removeEventListener("animationend", this.onShowAnimationEnd);
    this.showAnimationTarget = null;
    this.removeAttribute("showing");
  }

  /**
   * Shrink the panel if it exceeds the viewport, and nudge pixel-positioned
   * hosts back on-screen. Called when panels spawn via {@link playShowAnimation}.
   */
  fitToViewport(margin = 8) {
    if (this.style.display === "none" || this.docked) return;

    const maxW = Math.max(120, window.innerWidth - margin * 2);
    const maxH = Math.max(120, window.innerHeight - margin * 2);
    const rect = this.getBoundingClientRect();
    if (rect.width < 1 && rect.height < 1) return;

    const width = this.blockWidth ?? rect.width;
    const height = this.blockHeight ?? rect.height;

    if (width > maxW) this.blockWidth = maxW;
    if (height > maxH) this.blockHeight = maxH;

    const fittedW = Math.min(width, maxW);
    const fittedH = Math.min(height, maxH);

    // Only adjust explicit pixel placement (dock CSS vars stay alone).
    if (this.style.left) {
      const left = parseFloat(this.style.left);
      if (!Number.isNaN(left)) {
        const maxLeft = window.innerWidth - fittedW - margin;
        if (left > maxLeft) this.style.left = `${Math.max(margin, maxLeft)}px`;
        else if (left < margin) this.style.left = `${margin}px`;
      }
    }
    if (this.style.top) {
      const top = parseFloat(this.style.top);
      if (!Number.isNaN(top)) {
        const maxTop = window.innerHeight - fittedH - margin;
        if (top > maxTop) this.style.top = `${Math.max(margin, maxTop)}px`;
        else if (top < margin) this.style.top = `${margin}px`;
      }
    }
  }

  /**
   * Play the overshoot entrance on a newly visible panel.
   * Call after setting `display` (and any anchoring) so the first paint can animate.
   */
  playShowAnimation() {
    if (!this.playsShowAnimation()) return;
    if (this.style.display === "none") return;

    this.fitToViewport();

    this.clearShowAnimation();
    // Force restart if shown again quickly.
    void this.offsetWidth;
    this.setAttribute("showing", "");

    const block = this.renderRoot.querySelector<HTMLElement>(".block");
    if (block) {
      this.showAnimationTarget = block;
      block.addEventListener("animationend", this.onShowAnimationEnd);
    }
    this.showAnimationClearTimeout = setTimeout(() => {
      this.showAnimationClearTimeout = null;
      this.clearShowAnimation();
    }, FLIPCEL_MOTION_OVERSHOOT_MS + 80);
  }

  /** Docks / always-on chrome can opt out. */
  protected playsShowAnimation(): boolean {
    return true;
  }

  /** Subclass hook for scrollable-content panels that can shrink smaller than content. */
  protected allowsScrollableMinBounds(): boolean {
    return this.scrollableMinBounds;
  }

  protected getScrollableMinWidth(): number {
    const raw = parseFloat(getComputedStyle(this).getPropertyValue("--panel-min-width"));
    if (Number.isFinite(raw) && raw > 0) return Math.ceil(raw);
    return 180;
  }

  protected getScrollableMinHeight(): number {
    return 120;
  }

  /** Measure minimum content width without clipping children. */
  protected measureContentMinWidth(): number {
    if (!this.isConnected || this.style.display === "none") {
      return this.getScrollableMinWidth();
    }
    const block = this.renderRoot.querySelector<HTMLElement>(".block");
    if (!block) return this.getScrollableMinWidth();
    const face = this.renderRoot.querySelector<HTMLElement>(".face");
    const containedEls = [...this.renderRoot.querySelectorAll<HTMLElement>(".face")];
    const masonries = [
      ...this.renderRoot.querySelectorAll<FlipCelMasonry>("flipcel-masonry"),
    ];
    for (const masonry of masonries) masonry.resetLayout();

    const prevHost = {
      width: this.style.width,
      minWidth: this.style.minWidth,
      maxWidth: this.style.maxWidth,
    };
    const prevFaceOverflow = face?.style.overflowX ?? "";
    const prevContainerTypes = containedEls.map((el) => el.style.containerType);

    try {
      for (const el of containedEls) el.style.containerType = "normal";
      if (face) face.style.overflowX = "visible";
      this.style.width = "min-content";
      this.style.minWidth = "0px";
      this.style.maxWidth = "none";
      void block.offsetWidth;

      const measured = Math.ceil(
        Math.max(
          block.getBoundingClientRect().width,
          block.scrollWidth,
          face ? face.scrollWidth : 0,
        ),
      );
      return measured > 0 ? measured : this.getScrollableMinWidth();
    } finally {
      this.style.width = prevHost.width;
      this.style.minWidth = prevHost.minWidth;
      this.style.maxWidth = prevHost.maxWidth;
      if (face) face.style.overflowX = prevFaceOverflow;
      containedEls.forEach((el, i) => {
        el.style.containerType = prevContainerTypes[i];
      });
      for (const masonry of masonries) masonry.layout();
    }
  }

  /** Measure minimum content height when constrained to `targetWidth`. */
  protected measureContentMinHeight(targetWidth?: number): number {
    if (!this.isConnected || this.style.display === "none") {
      return this.getScrollableMinHeight();
    }
    const block = this.renderRoot.querySelector<HTMLElement>(".block");
    if (!block) return this.getScrollableMinHeight();
    const face = this.renderRoot.querySelector<HTMLElement>(".face");
    const body = this.renderRoot.querySelector<HTMLElement>(".panel-body");
    const masonries = [
      ...this.renderRoot.querySelectorAll<FlipCelMasonry>("flipcel-masonry"),
    ];

    const prevHost = {
      width: this.style.width,
      minWidth: this.style.minWidth,
      maxWidth: this.style.maxWidth,
      height: this.style.height,
      minHeight: this.style.minHeight,
      maxHeight: this.style.maxHeight,
    };
    const prevBlock = {
      height: block.style.height,
      minHeight: block.style.minHeight,
      maxHeight: block.style.maxHeight,
      flex: block.style.flex,
    };
    const prevBody = body
      ? { height: body.style.height, minHeight: body.style.minHeight, flex: body.style.flex }
      : null;
    const prevFace = face
      ? {
          height: face.style.height,
          minHeight: face.style.minHeight,
          flex: face.style.flex,
          overflowY: face.style.overflowY,
        }
      : null;

    try {
      if (targetWidth != null && targetWidth > 0) {
        this.style.width = `${Math.round(targetWidth)}px`;
        this.style.minWidth = "0px";
        this.style.maxWidth = "none";
      }
      this.style.height = "auto";
      this.style.minHeight = "0px";
      this.style.maxHeight = "none";
      block.style.height = "auto";
      block.style.minHeight = "0px";
      block.style.maxHeight = "none";
      block.style.flex = "0 0 auto";
      if (body) {
        body.style.height = "auto";
        body.style.minHeight = "0px";
        body.style.flex = "0 0 auto";
      }
      if (face) {
        face.style.height = "auto";
        face.style.minHeight = "0px";
        face.style.flex = "0 0 auto";
        face.style.overflowY = "visible";
      }
      void block.offsetWidth;
      for (const masonry of masonries) masonry.layout();
      void block.offsetHeight;
      const measured = Math.ceil(block.getBoundingClientRect().height);
      return measured > 0 ? measured : this.getScrollableMinHeight();
    } finally {
      this.style.width = prevHost.width;
      this.style.minWidth = prevHost.minWidth;
      this.style.maxWidth = prevHost.maxWidth;
      this.style.height = prevHost.height;
      this.style.minHeight = prevHost.minHeight;
      this.style.maxHeight = prevHost.maxHeight;
      block.style.height = prevBlock.height;
      block.style.minHeight = prevBlock.minHeight;
      block.style.maxHeight = prevBlock.maxHeight;
      block.style.flex = prevBlock.flex;
      if (body && prevBody) {
        body.style.height = prevBody.height;
        body.style.minHeight = prevBody.minHeight;
        body.style.flex = prevBody.flex;
      }
      if (face && prevFace) {
        face.style.height = prevFace.height;
        face.style.minHeight = prevFace.minHeight;
        face.style.flex = prevFace.flex;
        face.style.overflowY = prevFace.overflowY;
      }
      for (const masonry of masonries) masonry.layout();
    }
  }

  protected override getResizeMinWidth(): number {
    if (this.allowsScrollableMinBounds()) {
      return this.getScrollableMinWidth();
    }
    return Math.max(80, this.measureContentMinWidth());
  }

  protected override getResizeMinHeight(width: number): number {
    if (this.allowsScrollableMinBounds()) {
      return this.getScrollableMinHeight();
    }
    return Math.max(48, this.measureContentMinHeight(width));
  }

  /** Minimum panel width when docked (excludes outer dock padding). */
  getDockMinWidth(fallback = 160): number {
    if (this.allowsScrollableMinBounds()) {
      return fallback;
    }
    return Math.max(48, this.measureContentMinWidth());
  }

  /** Minimum panel height at `contentWidth` when docked (excludes dock header/padding). */
  getDockMinHeight(contentWidth?: number, fallback = 120): number {
    if (this.allowsScrollableMinBounds()) {
      return fallback;
    }
    return Math.max(40, this.measureContentMinHeight(contentWidth));
  }

  protected override getFaceScrollbarMount(): HTMLElement | null {
    return (
      this.renderRoot.querySelector<HTMLElement>(".panel-body") ??
      super.getFaceScrollbarMount()
    );
  }

  protected override getFaceHScrollbarMount(): HTMLElement | null {
    return this.renderRoot.querySelector<HTMLElement>(".panel-footer");
  }

  protected override getFaceScrollTarget(): HTMLElement | null {
    return (
      this.renderRoot.querySelector<HTMLElement>(".panel-body > .face") ??
      super.getFaceScrollTarget()
    );
  }

  /** Standard floating-panel shell: chrome header + scrollable body + footer. */
  protected renderFloatingBlock(
    title: string | undefined,
    content: TemplateResult,
    footer?: TemplateResult | typeof nothing,
  ) {
    return html`
      <div class="block">
        ${this.renderDragHandlePill(title)}
        <div class="panel-body">
          <div class="face">
            ${this.masonry
              ? html`<flipcel-masonry class="panel-form">${content}</flipcel-masonry>`
              : html`<div class="panel-form">${content}</div>`}
          </div>
        </div>
        ${this.renderPanelFooter(footer)}
      </div>
    `;
  }

  /**
   * Compact bottom chrome under the scrollable face (scrollbar-gutter tall).
   * Hosts resize handles + the horizontal face scrollbar; subclasses can
   * pass extra content or override `renderPanelFooterContent()`.
   */
  protected renderPanelFooter(content?: TemplateResult | typeof nothing) {
    const inner = content === undefined ? this.renderPanelFooterContent() : content;
    return html`
      <div class="panel-footer">
        ${this.renderResizeHandles()}
        ${inner !== nothing
          ? html`<div class="panel-footer-content">${inner}</div>`
          : nothing}
      </div>
    `;
  }

  /** Optional footer actions / status. Default is chrome-only (+ h-scrollbar). */
  protected renderPanelFooterContent(): TemplateResult | typeof nothing {
    return nothing;
  }

  /** Floating panels show a center grab pill; popups use the title bar instead. */
  protected showsDragHandlePill(): boolean {
    return true;
  }

  /** When true, the whole title bar is the drag handle (e.g. no dedicated pill). */
  protected headerActsAsDragHandle(): boolean {
    return false;
  }

  /**
   * Only the title bar / explicit `data-drag-handle` moves the panel — never the face.
   */
  protected override _isWhitespaceTarget(e: PointerEvent): boolean {
    const path = e.composedPath();
    for (const el of path) {
      if (el === this) break;
      if (!(el instanceof HTMLElement)) continue;
      if (el.hasAttribute("data-interactive")) return false;
      const tag = el.tagName.toLowerCase();
      if (tag === "button" || tag === "input" || tag === "blocky-button") return false;
      if (el.hasAttribute("data-drag-handle")) return true;
    }
    return false;
  }

  /**
   * Title bar row: title (left), drag pill (center), close (right).
   * Close is always shown when `showPinnedClose` is set (not gated on detach).
   */
  protected renderDragHandlePill(title?: string) {
    const showClose = this.showPinnedClose;
    const showPill = this.draggable && this.showsDragHandlePill();
    // Whole top bar (pill + title chrome) is the move handle when draggable.
    const headerDraggable =
      this.draggable && (showPill || this.headerActsAsDragHandle());
    if (!showPill && !headerDraggable && !title && !showClose) {
      return html``;
    }

    return html`
      <div
        class="panel-header ${title ? "has-title" : ""} ${showClose ? "has-close" : ""} ${headerDraggable ? "is-drag-handle" : ""}"
        ?data-drag-handle=${headerDraggable}
        title=${headerDraggable ? "Drag to move" : nothing}
      >
        <div class="panel-header-slot panel-header-start">
          ${title ? this.renderPanelTitle(title) : nothing}
        </div>
        <div class="panel-header-slot panel-header-center">
          ${showPill
            ? html`<div class="panel-drag-pill" title="Drag to move panel" aria-hidden="true"></div>`
            : nothing}
        </div>
        <div class="panel-header-slot panel-header-end">
          ${showClose ? this.renderPanelClose() : nothing}
        </div>
      </div>
    `;
  }

  protected renderPanelTitle(title: string) {
    return html`<h3 class="panel-title"><span>${title}</span></h3>`;
  }

  protected renderPanelClose() {
    return html`
      <button
        type="button"
        class="panel-header-close"
        title="Hide panel"
        aria-label="Hide panel"
        data-interactive
        @click=${(e: Event) => {
          e.stopPropagation();
          this.hidePanel();
        }}
      >
      </button>
    `;
  }
}
