import { html, css, nothing, type TemplateResult } from "lit";
import { customElement } from "lit/decorators.js";
import { type ToolId, getTool } from "../../tools/registry";
import { paintModeAccent } from "../../tools/paint-mode";
import { toolStore, toolSettingsStore, StoreController } from "../../state";
import { FloatingPanel } from "../primitives/floating-panel";
import { dockManager } from "../dock/dock-manager";
import { phosphorIcon } from "../icons/phosphor";
import { helpIdForTool } from "../help/catalog";
import type { FlipCelToolSettingsPanel } from "./tool-settings-panel";

// ============================================================
// Tools Panel — compact icon rail with a custom drag header
// ============================================================

const DOUBLE_TAP_MS = 350;
const HOLD_OPEN_MS = 400;
const HOLD_SLOP_PX = 10;

@customElement("flipcel-tools-panel")
export class FlipCelToolsPanel extends FloatingPanel {
  private tool = new StoreController(this, toolStore);
  private settings = new StoreController(this, toolSettingsStore);

  /** Last tool icon tap, for double-tap → open settings (also: re-click selected). */
  private lastTap: { toolId: ToolId; time: number } | null = null;

  /** Press-and-hold on a tool icon → open settings. */
  private holdTimer: ReturnType<typeof setTimeout> | null = null;
  private holdToolId: ToolId | null = null;
  private holdOrigin: { x: number; y: number } | null = null;
  private holdOpened = false;
  private suppressNextClick = false;

  /** Panel tool order grouped by function; pan is dock-only and omitted here. */
  private static readonly TOOL_GROUPS: ToolId[][] = [
    ["select", "direct-select"],
    ["brush", "lasso", "shape", "create-points", "artistic-text", "stamp-3d"],
    ["offset", "magic-move", "magic-morph"],
    ["fill", "eyedropper"],
  ];

  connectedCallback() {
    super.connectedCallback();
    this.showPinnedClose = false;
    this.resizable = false;
  }

  protected override usesFaceScrollbar(): boolean {
    return false;
  }

  /** One square icon plus the group inset, so a docked rail can collapse to a single column. */
  protected override measureContentMinWidth(): number {
    const face = this.renderRoot.querySelector<HTMLElement>(".face");
    const cs = face ? getComputedStyle(face) : null;
    const padX = cs
      ? (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0)
      : 10;
    return Math.ceil(28 + 6 + padX);
  }

  /** Use the compact tools header instead of the standard titled bar. */
  protected override showsDragHandlePill(): boolean {
    return false;
  }

  static styles = css`
    ${FloatingPanel.styles}

    :host {
      --panel-width: 76px;
      --panel-min-width: 44px;
      --tools-header-h: 16px;
    }

    /* Compact top bar — full-width grab, not the wide-panel header chrome. */
    .tools-header {
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      box-sizing: border-box;
      width: 100%;
      height: var(--tools-header-h);
      min-height: var(--tools-header-h);
      padding: 0;
      margin: 0;
      background: var(--block-face-bg);
      border-radius: calc(var(--block-radius) - var(--block-border-width, 0px))
        calc(var(--block-radius) - var(--block-border-width, 0px)) 0 0;
      cursor: grab;
      -webkit-tap-highlight-color: transparent;
      touch-action: none;
      user-select: none;
    }

    :host([dragging]) .tools-header {
      cursor: grabbing;
    }

    .tools-drag-pill {
      width: 20px;
      height: 3px;
      border-radius: 999px;
      background: var(--block-border, #555555);
      opacity: 0.7;
      flex-shrink: 0;
      pointer-events: none;
    }

    .panel-body > .face {
      border-radius: 0 0 calc(var(--block-radius) - var(--block-border-width, 0px))
        calc(var(--block-radius) - var(--block-border-width, 0px));
    }

    .panel-form {
      gap: 4px;
    }

    .panel-group {
      padding: 3px;
      --btn-icon-size: 28px;
      --btn-gap: 3px;
    }

    .panel-group blocky-button {
      display: block;
      width: 100%;
      max-width: 31px;
      justify-self: center;
      aspect-ratio: 1;
      box-sizing: border-box;
      /* Flush icons — no face inset. */
      --flipcel-flat-button-padding: 0;
      --block-face-padding: 0;
      color: var(--block-border, #555555);
      --block-font-color: var(--block-border, #555555);
    }

    .panel-group .tool-icon {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
      line-height: 0;
      color: inherit;
    }

    .panel-group .tool-icon svg {
      display: block;
      width: 100%;
      height: 100%;
    }

    .mode-dot {
      position: absolute;
      top: 3px;
      right: 3px;
      width: 5.5px;
      height: 5.5px;
      border-radius: 50%;
      pointer-events: none;
      box-shadow: 0 0 0 1px var(--flipcel-accent-contrast, #ffffff);
    }

    .mode-dot.mode-positive {
      background: var(--flipcel-positive, #3d9a6a);
    }

    .mode-dot.mode-negative {
      background: var(--flipcel-negative, #c45a5a);
    }

    .mode-dot.mode-neutral {
      background: var(--flipcel-neutral, #6b7280);
    }

    :host([docked]) {
      --panel-min-width: 0;
    }

    :host([docked]) .tools-header {
      display: none;
    }

    :host([docked]) .panel-body > .face {
      border-radius: 0 0 calc(var(--block-radius) - var(--block-border-width, 0px))
        calc(var(--block-radius) - var(--block-border-width, 0px));
      overflow-y: auto;
    }
  `;

  private emit(name: string, detail?: unknown) {
    this.dispatchEvent(
      new CustomEvent(name, { detail, bubbles: true, composed: true }),
    );
  }

  private setTool(tool: ToolId) {
    this.tool.set(tool);
    this.emit("tool-change", tool);
  }

  private openToolSettings() {
    const panel = document.getElementById(
      "tool-settings-panel",
    ) as FlipCelToolSettingsPanel | null;
    if (!panel) return;
    void panel.showNear(this);
  }

  private clearHoldTimer() {
    if (this.holdTimer !== null) {
      clearTimeout(this.holdTimer);
      this.holdTimer = null;
    }
    this.holdToolId = null;
    this.holdOrigin = null;
  }

  private onToolPointerDown(toolId: ToolId, e: PointerEvent) {
    if (e.button !== 0 && e.pointerType === "mouse") return;

    this.clearHoldTimer();
    this.holdOpened = false;
    this.holdToolId = toolId;
    this.holdOrigin = { x: e.clientX, y: e.clientY };

    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      if (this.holdToolId !== toolId) return;
      this.holdOpened = true;
      this.suppressNextClick = true;
      this.lastTap = null;
      this.setTool(toolId);
      this.openToolSettings();
      try {
        navigator.vibrate?.(10);
      } catch {
        /* ignore */
      }
    }, HOLD_OPEN_MS);

    const onMove = (ev: PointerEvent) => {
      const origin = this.holdOrigin;
      if (!origin || this.holdOpened) return;
      const dx = ev.clientX - origin.x;
      const dy = ev.clientY - origin.y;
      if (dx * dx + dy * dy >= HOLD_SLOP_PX * HOLD_SLOP_PX) {
        this.clearHoldTimer();
      }
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
      if (!this.holdOpened) this.clearHoldTimer();
    };
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
  }

  private onToolActivate(toolId: ToolId) {
    if (this.suppressNextClick) {
      this.suppressNextClick = false;
      return;
    }

    const alreadySelected = this.tool.value === toolId;
    const now = performance.now();
    const prev = this.lastTap;
    const isDouble =
      prev !== null &&
      prev.toolId === toolId &&
      now - prev.time <= DOUBLE_TAP_MS;

    this.setTool(toolId);

    if (alreadySelected) {
      this.lastTap = null;
      const panel = document.getElementById(
        "tool-settings-panel",
      ) as FlipCelToolSettingsPanel | null;
      if (panel && panel.style.display !== "none") {
        // Don't auto-close/undock Tool Options when it is docked in the workspace.
        if (!panel.docked && !dockManager.isPanelDocked("tool-settings-panel")) {
          panel.hidePanel();
        }
      } else {
        this.openToolSettings();
      }
      return;
    }

    if (isDouble) {
      this.lastTap = null;
      this.openToolSettings();
      return;
    }

    this.lastTap = { toolId, time: now };
  }

  private renderToolButton(toolId: ToolId): TemplateResult {
    const t = getTool(toolId);
    const icon = t.icon ?? "paint-brush";
    const helpId = helpIdForTool(toolId) ?? "";
    const selected = this.tool.value === toolId;
    const mode = (this.settings.value[toolId] as { mode?: string } | undefined)?.mode;
    const accent = selected && mode ? paintModeAccent(mode) : null;
    return html`
      <blocky-button
        flat
        .help=${helpId}
        .ownsLongPress=${true}
        data-owns-long-press
        aria-label=${t.name}
        ?active=${selected}
        @pointerdown=${(e: PointerEvent) => this.onToolPointerDown(toolId, e)}
        @click=${() => this.onToolActivate(toolId)}
      >
        <span class="tool-icon">
          ${phosphorIcon(icon, 40)}
          ${accent
            ? html`<span class="mode-dot mode-${accent}"></span>`
            : nothing}
        </span>
      </blocky-button>
    `;
  }

  /** Narrow-rail shell: custom top drag bar + square tool icons. */
  private renderToolsBlock(content: TemplateResult) {
    return html`
      <div class="block">
        <div
          class="tools-header"
          data-drag-handle
          title="Drag to move"
        >
          <div class="tools-drag-pill" aria-hidden="true"></div>
        </div>
        <div class="panel-body">
          <div class="face">${content}</div>
        </div>
      </div>
    `;
  }

  render() {
    return this.renderToolsBlock(html`
      <flipcel-masonry class="panel-form" min-col="62" data-interactive>
        ${FlipCelToolsPanel.TOOL_GROUPS.map(
          (group) => html`
            <div class="panel-group btn-group-icons">
              ${group.map((toolId) => this.renderToolButton(toolId))}
            </div>
          `,
        )}
      </flipcel-masonry>
    `);
  }
}
