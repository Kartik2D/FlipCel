import { LitElement, html, css, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import { keyed } from "lit/directives/keyed.js";
import { repeat } from "lit/directives/repeat.js";
import { FLIPCEL_MOTION_OVERSHOOT_MS } from "../motion";
import { dockManager } from "./dock-manager";
import {
  DOCKABLE_PANELS,
  DOCK_GAP,
  DOCK_HEADER_HEIGHT,
  DOCK_PADDING,
  type ComputedLaneLayout,
  type ComputedSlotLayout,
  type DockSide,
} from "./types";

const HEADER_DETACH_SLOP_PX = 8;

@customElement("flipcel-dock-overlay")
export class FlipCelDockOverlay extends LitElement {
  @state() private renderTick = 0;
  private unsubDock: (() => void) | null = null;

  static styles = css`
    :host {
      position: fixed;
      inset: 0;
      z-index: 2500;
      pointer-events: none;
      font-family: var(--flipcel-font, system-ui, sans-serif);
    }

    .dock-drop-overlay {
      position: fixed;
      box-sizing: border-box;
      pointer-events: none;
      border: 2px solid var(--flipcel-accent, #5a74d8);
      background: color-mix(in srgb, var(--flipcel-accent, #5a74d8) 18%, transparent);
      border-radius: var(--flipcel-block-radius, 12px);
      display: flex;
      align-items: center;
      justify-content: center;
      transform-origin: center center;
      animation: flipcel-dock-overlay-in calc(var(--flipcel-motion-overshoot-duration, 420ms) * 0.65)
        var(--flipcel-motion-overshoot-easing, cubic-bezier(0.22, 1.7, 0.36, 1)) both;
    }

    @keyframes flipcel-dock-overlay-in {
      0% {
        opacity: 0;
        transform: scale(0.9);
      }
      100% {
        opacity: 1;
        transform: scale(1);
      }
    }

    .dock-drop-label {
      padding: 5px 11px;
      border-radius: var(--flipcel-content-radius, 6px);
      background: var(--flipcel-accent, #5a74d8);
      color: var(--flipcel-accent-contrast, #ffffff);
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 600;
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
      box-shadow: var(--flipcel-shadow-soft, 0 8px 20px rgba(0, 0, 0, 0.35));
      white-space: nowrap;
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    this.unsubDock = dockManager.subscribe(() => {
      this.renderTick += 1;
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.unsubDock?.();
    this.unsubDock = null;
  }

  render() {
    void this.renderTick;
    const drop = dockManager.getActiveDropTarget();
    if (!drop) return nothing;
    const dropKey =
      drop.kind === "slot-split"
        ? `split:${drop.laneId}:${drop.slotId}:${drop.position}`
        : `edge:${drop.side}:${drop.laneIndex}:${drop.label}`;
    return keyed(
      dropKey,
      html`
        <div
          class="dock-drop-overlay"
          style="left:${drop.rect.x}px;top:${drop.rect.y}px;width:${drop.rect.width}px;height:${drop.rect.height}px;"
        >
          <span class="dock-drop-label">${drop.label}</span>
        </div>
      `,
    );
  }
}

@customElement("flipcel-dock-workspace")
export class FlipCelDockWorkspace extends LitElement {
  @state() private renderTick = 0;
  @state() private activeSplitterKey: string | null = null;

  private unsubDock: (() => void) | null = null;
  private themeObserver: MutationObserver | null = null;
  private hasSeededSlots = false;
  private knownSlotIds = new Set<string>();
  private enteringSlotIds = new Set<string>();
  private enteringTimer: ReturnType<typeof setTimeout> | null = null;
  private lastTopBarJiggleTick = 0;
  private topBarJiggleTimer: ReturnType<typeof setTimeout> | null = null;
  private headerDrag: {
    panelId: string;
    pointerId: number;
    startX: number;
    startY: number;
  } | null = null;

  private splitterDrag:
    | {
        kind: "lane";
        side: DockSide;
        laneId: string;
        pointerId: number;
        startPos: number;
        startSize: number;
        sign: 1 | -1;
      }
    | {
        kind: "slot";
        side: DockSide;
        laneId: string;
        slotIndex: number;
        pointerId: number;
        startPos: number;
        firstSpan: number;
        secondSpan: number;
        firstWeight: number;
        secondWeight: number;
      }
    | null = null;

  private readonly onWindowResize = () => {
    dockManager.syncDom();
    this.renderTick += 1;
  };

  private readonly onHeaderMove = (e: PointerEvent) => {
    const g = this.headerDrag;
    if (!g || e.pointerId !== g.pointerId) return;

    const dx = e.clientX - g.startX;
    const dy = e.clientY - g.startY;
    if (dx * dx + dy * dy < HEADER_DETACH_SLOP_PX * HEADER_DETACH_SLOP_PX) return;

    const panelId = g.panelId;
    this.clearHeaderDrag();
    dockManager.undockPanelToFloating(panelId, e);
  };

  private readonly onHeaderUp = (e: PointerEvent) => {
    const g = this.headerDrag;
    if (!g || e.pointerId !== g.pointerId) return;
    this.clearHeaderDrag();
  };

  private readonly onSplitterMove = (e: PointerEvent) => {
    const s = this.splitterDrag;
    if (!s || e.pointerId !== s.pointerId) return;
    if (s.kind === "lane") {
      const vertical = s.side === "left" || s.side === "right";
      const pos = vertical ? e.clientX : e.clientY;
      const delta = (pos - s.startPos) * s.sign;
      dockManager.setLaneSize(s.side, s.laneId, s.startSize + delta);
    } else {
      const vertical = s.side === "left" || s.side === "right";
      const pos = vertical ? e.clientY : e.clientX;
      const delta = pos - s.startPos;
      const totalSpan = Math.max(1, s.firstSpan + s.secondSpan);
      const totalWeight = s.firstWeight + s.secondWeight;
      let minFirst = dockManager.getSlotMinFrameSpan(s.side, s.laneId, s.slotIndex);
      let minSecond = dockManager.getSlotMinFrameSpan(s.side, s.laneId, s.slotIndex + 1);
      if (minFirst + minSecond > totalSpan) {
        const scale = totalSpan / Math.max(1, minFirst + minSecond);
        minFirst = Math.floor(minFirst * scale);
        minSecond = Math.floor(minSecond * scale);
      }
      const nextFirstSpan = Math.max(
        minFirst,
        Math.min(totalSpan - minSecond, s.firstSpan + delta),
      );
      const frac = nextFirstSpan / totalSpan;
      dockManager.setSlotSplitWeights(
        s.side,
        s.laneId,
        s.slotIndex,
        totalWeight * frac,
        totalWeight * (1 - frac),
      );
    }
  };

  private readonly onSplitterUp = (e: PointerEvent) => {
    const s = this.splitterDrag;
    if (!s || e.pointerId !== s.pointerId) return;
    this.clearSplitterDrag();
  };

  static styles = css`
    :host {
      /* Must stay BELOW docked panels (z-index: 900) so lane backdrops & shells
         never cover docked panel content! */
      position: fixed;
      inset: 0;
      z-index: 890;
      pointer-events: none;
      font-family: var(--flipcel-font, system-ui, sans-serif);
      font-size: var(--flipcel-block-font-size, 11px);
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
      user-select: none;
      -webkit-user-select: none;
    }

    .dock-lane-bg {
      position: fixed;
      box-sizing: border-box;
      background: transparent;
      pointer-events: none;
    }

    /* Matches FlipCel's Block shell (.block) around each docked panel */
    .dock-slot-shell {
      position: fixed;
      box-sizing: border-box;
      background: var(--flipcel-panel-surface, #383838);
      border: var(--flipcel-block-border-width, 0px) solid var(--flipcel-panel-border, #8a8a8a);
      border-radius: var(--flipcel-block-radius, 12px);
      box-shadow: var(--flipcel-shadow-panel, 0 0 10px rgba(5, 0, 0, 0.3));
      pointer-events: none;
      transform-origin: center center;
    }

    .dock-slot-shell.topbar {
      box-shadow: var(--flipcel-dock-shadow, var(--flipcel-shadow-panel, 0 0 10px rgba(5, 0, 0, 0.3)));
      transition:
        box-shadow var(--flipcel-motion-quad-duration, 220ms)
          var(--flipcel-motion-quad-easing, cubic-bezier(0.45, 0, 0.55, 1)),
        background-color var(--flipcel-motion-quad-duration, 220ms)
          var(--flipcel-motion-quad-easing, cubic-bezier(0.45, 0, 0.55, 1));
    }

    .dock-slot-shell.topbar.hide-drop-hover {
      background: color-mix(
        in srgb,
        var(--flipcel-accent, #5a74d8) 16%,
        var(--flipcel-panel-surface, #383838)
      );
      box-shadow:
        inset 0 0 0 2px var(--flipcel-accent, #5a74d8),
        var(--flipcel-dock-shadow, var(--flipcel-shadow-panel, 0 0 10px rgba(5, 0, 0, 0.3)));
    }

    .dock-slot-shell.topbar.jiggling {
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

    .dock-slot-shell.entering,
    .dock-slot-header.entering {
      animation: flipcel-dock-slot-in calc(var(--flipcel-motion-overshoot-duration, 420ms) * 0.7)
        var(--flipcel-motion-overshoot-easing, cubic-bezier(0.22, 1.7, 0.36, 1)) both;
    }

    @keyframes flipcel-dock-slot-in {
      0% {
        transform: scale(0.88);
      }
      100% {
        transform: scale(1);
      }
    }

    .dock-slot-header {
      position: fixed;
      box-sizing: border-box;
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
      align-items: center;
      column-gap: 6px;
      padding: 0 var(--flipcel-block-face-padding, 8px);
      background: transparent;
      pointer-events: auto;
      cursor: grab;
      touch-action: none;
      overflow: hidden;
    }

    .dock-slot-header.no-pill {
      grid-template-columns: minmax(0, 1fr) auto;
    }

    .dock-slot-header.pill-unbalanced {
      grid-template-columns: 1fr auto;
    }

    .dock-slot-header:active {
      cursor: grabbing;
    }

    .dock-header-start {
      justify-self: start;
      display: flex;
      align-items: center;
      min-width: 0;
      max-width: 100%;
    }

    .dock-header-center {
      justify-self: center;
      display: flex;
      align-items: center;
    }

    .dock-header-end {
      justify-self: end;
      display: flex;
      align-items: center;
      gap: var(--flipcel-space-1, 4px);
      flex: 0 0 auto;
    }

    .dock-slot-title {
      margin: 0;
      font: inherit;
      font-size: var(--flipcel-title-size, 11.5px);
      font-weight: 600;
      letter-spacing: -0.015em;
      color: var(--flipcel-text-primary, #f0f0f0);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }

    .dock-drag-pill {
      width: 24px;
      height: 3px;
      border-radius: 999px;
      background: var(--flipcel-panel-border, #8a8a8a);
      opacity: 0.7;
      flex-shrink: 0;
      pointer-events: none;
    }

    /* Circular dot controls matching FloatingPanel's .panel-header-close & .panel-header-mini */
    .dock-header-actions {
      display: inline-flex;
      align-items: center;
      gap: var(--flipcel-space-1, 3px);
      flex: 0 0 auto;
    }

    .dock-dot-btn {
      width: 16px;
      height: 16px;
      box-sizing: border-box;
      border: none;
      border-radius: 50%;
      background: var(--flipcel-panel-depth, #070707);
      color: var(--flipcel-panel-border, #8a8a8a);
      line-height: 0;
      display: grid;
      place-items: center;
      cursor: pointer;
      padding: 0;
      margin: 0;
      flex-shrink: 0;
      -webkit-tap-highlight-color: transparent;
    }

    .dock-dot-btn:hover {
      filter: brightness(1.1);
    }

    .dock-dot-close::after {
      content: "";
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: currentColor;
    }

    /* Interactive resize splitters inside the 6px dock gutters */
    .dock-splitter {
      position: fixed;
      pointer-events: auto;
      touch-action: none;
      background: transparent;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .dock-splitter.vertical {
      cursor: col-resize;
    }

    .dock-splitter.horizontal {
      cursor: row-resize;
    }

    .dock-splitter::after {
      content: "";
      border-radius: 999px;
      background: var(--flipcel-panel-border, #8a8a8a);
      opacity: 0.35;
      transition:
        opacity var(--flipcel-motion-quad-duration, 220ms)
          var(--flipcel-motion-quad-easing, cubic-bezier(0.45, 0, 0.55, 1)),
        background-color var(--flipcel-motion-quad-duration, 220ms)
          var(--flipcel-motion-quad-easing, cubic-bezier(0.45, 0, 0.55, 1));
    }

    .dock-splitter.vertical::after {
      width: 3px;
      height: 28px;
    }

    .dock-splitter.horizontal::after {
      height: 3px;
      width: 28px;
    }

    .dock-splitter:hover::after,
    .dock-splitter.active::after {
      background: var(--flipcel-accent, #5a74d8);
      opacity: 1;
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    this.unsubDock = dockManager.subscribe(() => {
      this.renderTick += 1;
    });
    window.addEventListener("resize", this.onWindowResize);
    this.themeObserver = new MutationObserver(() => {
      dockManager.syncDom();
      this.renderTick += 1;
    });
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.unsubDock?.();
    this.unsubDock = null;
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    window.removeEventListener("resize", this.onWindowResize);
    if (this.enteringTimer !== null) {
      clearTimeout(this.enteringTimer);
      this.enteringTimer = null;
    }
    if (this.topBarJiggleTimer !== null) {
      clearTimeout(this.topBarJiggleTimer);
      this.topBarJiggleTimer = null;
    }
    this.clearHeaderDrag();
    this.clearSplitterDrag();
  }

  protected override willUpdate() {
    const layout = dockManager.computeLayout();
    const currentIds = new Set<string>();
    for (const side of ["top", "left", "right", "bottom"] as const) {
      for (const laneLayout of layout.lanes[side]) {
        for (const s of laneLayout.slots) {
          currentIds.add(s.slot.id);
        }
      }
    }

    if (!this.hasSeededSlots) {
      this.hasSeededSlots = true;
      this.knownSlotIds = currentIds;
      return;
    }

    const isAnimating = this.hasAttribute("animate-enter");
    let addedNew = false;
    for (const id of currentIds) {
      if (!this.knownSlotIds.has(id) && isAnimating) {
        this.enteringSlotIds.add(id);
        addedNew = true;
      }
    }
    this.knownSlotIds = currentIds;

    if (addedNew) {
      if (this.enteringTimer !== null) clearTimeout(this.enteringTimer);
      this.enteringTimer = setTimeout(() => {
        this.enteringTimer = null;
        this.enteringSlotIds.clear();
        this.renderTick += 1;
      }, Math.round(FLIPCEL_MOTION_OVERSHOOT_MS * 0.7) + 40);
    }
  }

  protected override updated() {
    const jiggleTick = dockManager.getTopBarJiggleTick();
    if (jiggleTick !== this.lastTopBarJiggleTick) {
      this.lastTopBarJiggleTick = jiggleTick;
      const shell = this.renderRoot.querySelector<HTMLElement>(".dock-slot-shell.topbar");
      if (shell) {
        shell.classList.remove("jiggling");
        void shell.offsetWidth;
        shell.classList.add("jiggling");
        if (this.topBarJiggleTimer !== null) clearTimeout(this.topBarJiggleTimer);
        this.topBarJiggleTimer = setTimeout(() => {
          this.topBarJiggleTimer = null;
          shell.classList.remove("jiggling");
        }, FLIPCEL_MOTION_OVERSHOOT_MS + 40);
      }
    }
  }

  firstUpdated() {
    requestAnimationFrame(() => {
      dockManager.syncDom();
      this.renderTick += 1;
    });
  }

  private clearHeaderDrag() {
    this.headerDrag = null;
    window.removeEventListener("pointermove", this.onHeaderMove);
    window.removeEventListener("pointerup", this.onHeaderUp);
    window.removeEventListener("pointercancel", this.onHeaderUp);
  }

  private clearSplitterDrag() {
    this.splitterDrag = null;
    this.activeSplitterKey = null;
    window.removeEventListener("pointermove", this.onSplitterMove);
    window.removeEventListener("pointerup", this.onSplitterUp);
    window.removeEventListener("pointercancel", this.onSplitterUp);
  }

  private onHeaderPointerDown(panelId: string, e: PointerEvent) {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest("button.dock-dot-btn")) {
      return;
    }
    e.preventDefault();
    this.clearHeaderDrag();
    this.headerDrag = {
      panelId,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
    };

    window.addEventListener("pointermove", this.onHeaderMove);
    window.addEventListener("pointerup", this.onHeaderUp);
    window.addEventListener("pointercancel", this.onHeaderUp);
  }

  private onLaneSplitterDown(
    laneLayout: ComputedLaneLayout,
    key: string,
    e: PointerEvent,
  ) {
    if (e.button !== 0) return;
    e.preventDefault();
    const vertical = laneLayout.side === "left" || laneLayout.side === "right";
    const startPos = vertical ? e.clientX : e.clientY;
    const startSize = vertical ? laneLayout.rect.width : laneLayout.rect.height;
    const sign: 1 | -1 =
      laneLayout.side === "left" || laneLayout.side === "top" ? 1 : -1;

    this.clearSplitterDrag();
    this.activeSplitterKey = key;
    this.splitterDrag = {
      kind: "lane",
      side: laneLayout.side,
      laneId: laneLayout.lane.id,
      pointerId: e.pointerId,
      startPos,
      startSize,
      sign,
    };

    window.addEventListener("pointermove", this.onSplitterMove);
    window.addEventListener("pointerup", this.onSplitterUp);
    window.addEventListener("pointercancel", this.onSplitterUp);
  }

  private onSlotSplitterDown(
    laneLayout: ComputedLaneLayout,
    slotIndex: number,
    key: string,
    e: PointerEvent,
  ) {
    if (e.button !== 0) return;
    e.preventDefault();
    const first = laneLayout.slots[slotIndex];
    const second = laneLayout.slots[slotIndex + 1];
    if (!first || !second) return;

    const vertical = laneLayout.side === "left" || laneLayout.side === "right";
    this.clearSplitterDrag();
    this.activeSplitterKey = key;
    this.splitterDrag = {
      kind: "slot",
      side: laneLayout.side,
      laneId: laneLayout.lane.id,
      slotIndex,
      pointerId: e.pointerId,
      startPos: vertical ? e.clientY : e.clientX,
      firstSpan: vertical ? first.frameRect.height : first.frameRect.width,
      secondSpan: vertical ? second.frameRect.height : second.frameRect.width,
      firstWeight: first.slot.weight,
      secondWeight: second.slot.weight,
    };

    window.addEventListener("pointermove", this.onSplitterMove);
    window.addEventListener("pointerup", this.onSplitterUp);
    window.addEventListener("pointercancel", this.onSplitterUp);
  }

  private static titleMeasureCtx: CanvasRenderingContext2D | null | undefined = undefined;

  private measureTitleWidth(title: string): number {
    if (!title) return 0;
    if (FlipCelDockWorkspace.titleMeasureCtx === undefined) {
      FlipCelDockWorkspace.titleMeasureCtx =
        document.createElement("canvas").getContext("2d");
    }
    const ctx = FlipCelDockWorkspace.titleMeasureCtx;
    if (!ctx) return title.length * 7.5 + 4;
    ctx.font = '600 11.5px Inter, system-ui, -apple-system, sans-serif';
    return Math.ceil(ctx.measureText(title).width) + 2;
  }

  private renderSlotHeader(slotLayout: ComputedSlotLayout) {
    const { slot, headerRect } = slotLayout;
    if (headerRect.height <= 0) return nothing;
    const panelId = slot.panelId;
    const meta = DOCKABLE_PANELS[panelId];
    const isClosable = meta?.closable !== false;
    const title = meta?.title ?? panelId;

    const actionCount = isClosable ? 1 : 0;
    const actionsW = actionCount === 0 ? 0 : actionCount * 16 + (actionCount - 1) * 3;
    const padX = 10;
    const gap = 5;
    const pillW = 24;
    const titleW = this.measureTitleWidth(title);
    const availW = headerRect.width;

    // Priority:
    // 1. Title + Centered Pill + Actions
    // 2. Title + Actions (hide pill first)
    // 3. Pill (+ Actions if room) (when title cannot fit)
    // 4. Nothing
    const tier1MinW = padX + pillW + gap * 2 + 2 * Math.max(titleW, actionsW);
    const tier2MinW = padX + titleW + (actionsW > 0 ? gap + actionsW : 0);
    const tier3CenteredMinW = padX + pillW + gap * 2 + 2 * actionsW;
    const tier3FlexMinW = padX + pillW + (actionsW > 0 ? gap + actionsW : 0);

    let showTitle = false;
    let showPill = false;
    let showActions = true;
    let layoutClass = "";

    if (availW >= tier1MinW) {
      showTitle = true;
      showPill = true;
    } else if (availW >= tier2MinW) {
      showTitle = true;
      showPill = false;
      layoutClass = "no-pill";
    } else if (availW >= tier3CenteredMinW) {
      showTitle = false;
      showPill = true;
    } else if (availW >= tier3FlexMinW) {
      showTitle = false;
      showPill = true;
      layoutClass = "pill-unbalanced";
    } else if (availW >= padX + pillW) {
      showTitle = false;
      showPill = true;
      showActions = false;
    } else {
      showTitle = false;
      showPill = false;
      showActions = false;
    }

    const actionsHtml = showActions && actionCount > 0
      ? html`
          ${isClosable
            ? html`
                <button
                  type="button"
                  class="dock-dot-btn dock-dot-close"
                  aria-label="Hide panel"
                  title="Hide panel"
                  @click=${(e: Event) => {
                    e.stopPropagation();
                    dockManager.closeDockedPanel(panelId);
                  }}
                ></button>
              `
            : nothing}
        `
      : nothing;

    return html`
      <div
        class="dock-slot-header ${layoutClass} ${this.enteringSlotIds.has(slot.id) ? "entering" : ""}"
        style="left:${headerRect.x}px;top:${headerRect.y}px;width:${headerRect.width}px;height:${DOCK_HEADER_HEIGHT}px;"
        title="Drag to undock or move panel"
        @pointerdown=${(e: PointerEvent) => this.onHeaderPointerDown(panelId, e)}
      >
        ${layoutClass === "no-pill"
          ? html`
              <div class="dock-header-start">
                <h3 class="dock-slot-title">${title}</h3>
              </div>
              <div class="dock-header-end">${actionsHtml}</div>
            `
          : layoutClass === "pill-unbalanced"
            ? html`
                <div class="dock-header-center">
                  <div class="dock-drag-pill" aria-hidden="true"></div>
                </div>
                <div class="dock-header-end">${actionsHtml}</div>
              `
            : html`
                <div class="dock-header-start">
                  ${showTitle ? html`<h3 class="dock-slot-title">${title}</h3>` : nothing}
                </div>
                <div class="dock-header-center">
                  ${showPill ? html`<div class="dock-drag-pill" aria-hidden="true"></div>` : nothing}
                </div>
                <div class="dock-header-end">${actionsHtml}</div>
              `}
      </div>
    `;
  }

  private renderLaneSplitters(laneLayout: ComputedLaneLayout) {
    const { side, lane, rect, slots } = laneLayout;
    const vertical = side === "left" || side === "right";
    const laneKey = `lane-${lane.id}`;
    const hitSize = Math.max(6, DOCK_PADDING);

    const laneSplitX =
      side === "left"
        ? rect.x + rect.width - hitSize
        : side === "right"
          ? rect.x
          : rect.x;
    const laneSplitY =
      side === "top"
        ? rect.y + rect.height - hitSize
        : side === "bottom"
          ? rect.y
          : rect.y;

    return html`
      <div
        class="dock-splitter ${vertical ? "vertical" : "horizontal"} ${this.activeSplitterKey === laneKey ? "active" : ""}"
        style=${vertical
          ? `left:${laneSplitX}px;top:${rect.y}px;width:${hitSize}px;height:${rect.height}px;`
          : `left:${rect.x}px;top:${laneSplitY}px;width:${rect.width}px;height:${hitSize}px;`}
        @pointerdown=${(e: PointerEvent) => this.onLaneSplitterDown(laneLayout, laneKey, e)}
      ></div>
      ${slots.slice(0, -1).map((s, si) => {
        const sKey = `slot-${lane.id}-${si}`;
        const sx = vertical ? s.frameRect.x : s.frameRect.x + s.frameRect.width;
        const sy = vertical ? s.frameRect.y + s.frameRect.height : s.frameRect.y;
        return html`
          <div
            class="dock-splitter ${vertical ? "horizontal" : "vertical"} ${this.activeSplitterKey === sKey ? "active" : ""}"
            style=${vertical
              ? `left:${sx}px;top:${sy}px;width:${s.frameRect.width}px;height:${DOCK_GAP}px;`
              : `left:${sx}px;top:${sy}px;width:${DOCK_GAP}px;height:${s.frameRect.height}px;`}
            @pointerdown=${(e: PointerEvent) =>
              this.onSlotSplitterDown(laneLayout, si, sKey, e)}
          ></div>
        `;
      })}
    `;
  }

  render() {
    void this.renderTick;
    const layout = dockManager.computeLayout();

    const allLanes = [
      ...layout.lanes.top,
      ...layout.lanes.left,
      ...layout.lanes.right,
      ...layout.lanes.bottom,
    ];
    const allSlots = allLanes.flatMap((laneLayout) => laneLayout.slots);

    return html`
      ${allLanes.map(
        (laneLayout) => html`
          <div
            class="dock-lane-bg"
            data-side=${laneLayout.side}
            style="left:${laneLayout.rect.x}px;top:${laneLayout.rect.y}px;width:${laneLayout.rect.width}px;height:${laneLayout.rect.height}px;"
          ></div>
        `,
      )}
      ${repeat(
        allSlots,
        (slotLayout) => slotLayout.slot.id,
        (slotLayout) => {
          const isTopBar = slotLayout.slot.panelId === "top-bar";
          const isEntering = this.enteringSlotIds.has(slotLayout.slot.id);
          const isHideHover = isTopBar && dockManager.isTopBarHideHover();
          return html`
            <div
              class="dock-slot-shell ${isTopBar ? "topbar" : ""} ${isEntering ? "entering" : ""} ${isHideHover ? "hide-drop-hover" : ""}"
              style="left:${slotLayout.frameRect.x}px;top:${slotLayout.frameRect.y}px;width:${slotLayout.frameRect.width}px;height:${slotLayout.frameRect.height}px;"
            ></div>
            ${this.renderSlotHeader(slotLayout)}
          `;
        },
      )}
      ${allLanes.map((laneLayout) => this.renderLaneSplitters(laneLayout))}
    `;
  }
}

if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
