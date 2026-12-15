import { html, css, nothing, type TemplateResult } from "lit";
import { customElement, property } from "lit/decorators.js";
import { type ToolId, getTool } from "../../tools/registry";
import { paintModeAccent } from "../../tools/paint-mode";
import { toolStore, toolSettingsStore, StoreController } from "../../state";
import { FloatingPanel } from "../primitives/floating-panel";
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
  @property({ type: Boolean, reflect: true }) override masonry = false;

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
    ["brush", "lasso", "shape", "create-points", "artistic-text"],
    ["offset", "magnet", "magic-move", "magic-morph"],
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

  /** Use the compact tools header instead of the standard titled bar. */
  protected override showsDragHandlePill(): boolean {
    return false;
  }

  static styles = css`
    ${FloatingPanel.styles}

    :host {
      --panel-width: 116px;
      --panel-min-width: 96px;
      --tools-header-h: 28px;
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
      width: 1.75rem;
      height: 5px;
      border-radius: 999px;
      background: var(--block-border, #555555);
      flex-shrink: 0;
      pointer-events: none;
    }

    .panel-body > .face {
      border-radius: 0 0 calc(var(--block-radius) - var(--block-border-width, 0px))
        calc(var(--block-radius) - var(--block-border-width, 0px));
    }

    .tools-rail {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--flipcel-space-2, 8px);
      width: 100%;
      min-width: 0;
      container-type: inline-size;
    }

    .tool-group {
      display: grid;
      grid-template-columns: repeat(2, 38px);
      gap: 6px;
      width: fit-content;
      max-width: 100%;
      min-width: 0;
      box-sizing: border-box;
      padding: var(--flipcel-space-2, 8px);
      border-radius: var(--flipcel-content-radius, 6px);
      background: var(
        --flipcel-panel-inset-bg,
        color-mix(
          in srgb,
          var(--flipcel-panel-depth, #d4d4d4) 45%,
          var(--block-face-bg, var(--flipcel-panel-surface, #ffffff))
        )
      );
    }

    @container (max-width: 97px) {
      .tool-group {
        grid-template-columns: 38px;
      }
    }

    .tools-rail blocky-button {
      display: block;
      width: 100%;
      max-width: 38px;
      max-height: 38px;
      justify-self: center;
      aspect-ratio: 1;
      box-sizing: border-box;
      /* Flush icons — no face inset. */
      --flipcel-flat-button-padding: 0;
      --block-face-padding: 0;
      color: var(--block-border, #555555);
      --block-font-color: var(--block-border, #555555);
    }

    .tools-rail .tool-icon {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 100%;
      height: 100%;
      line-height: 0;
      color: inherit;
    }

    .tools-rail .tool-icon svg {
      display: block;
      width: 100%;
      height: 100%;
    }

    .mode-dot {
      position: absolute;
      top: 5px;
      right: 5px;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      pointer-events: none;
      box-shadow: 0 0 0 1.5px var(--flipcel-accent-contrast, #ffffff);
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

    :host([docked]) .tool-group {
      justify-content: center;
    }

    :host([docked][dock-side="top"]) .tools-rail,
    :host([docked][dock-side="bottom"]) .tools-rail {
      flex-direction: row;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
    }

    :host([docked][dock-side="top"]) .tool-group,
    :host([docked][dock-side="bottom"]) .tool-group {
      display: inline-flex;
      flex-wrap: wrap;
      width: auto;
      justify-content: center;
    }

    :host([docked][dock-side="top"]) .tools-rail blocky-button,
    :host([docked][dock-side="bottom"]) .tools-rail blocky-button {
      width: 38px;
      height: 38px;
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
      if (panel && panel.style.display !== "none") panel.hidePanel();
      else this.openToolSettings();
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
          <div class="face">
            <div class="panel-form">${content}</div>
          </div>
        </div>
      </div>
    `;
  }

  render() {
    return this.renderToolsBlock(html`
      <div class="tools-rail" data-interactive>
        ${FlipCelToolsPanel.TOOL_GROUPS.map(
          (group) => html`
            <div class="tool-group">
              ${group.map((toolId) => this.renderToolButton(toolId))}
            </div>
          `,
        )}
      </div>
    `);
  }
}
