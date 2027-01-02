import { LitElement, html, css, nothing, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import type { ContextualActionMenuItem } from "../../editing/contextual-actions";
import { phosphorIcon } from "../icons/phosphor";

// ============================================================
// Functions Panel (appears on selection / 3D Stamp)
// ============================================================

@customElement("flipcel-functions-panel")
export class FlipCelFunctionsPanel extends LitElement {
  @property({ type: Boolean, reflect: true }) open = false;
  @property({ type: Number }) x = 0;
  @property({ type: Number }) y = 0;
  @property({ attribute: false }) functions: ContextualActionMenuItem[] = [];
  @state() private overflowOpen = false;
  private activeDrag:
    | {
        id: string;
        pointerId: number;
        startX: number;
        startY: number;
        dragging: boolean;
      }
    | null = null;
  private suppressClickForId: string | null = null;

  private _outsideClickHandler = (e: PointerEvent) => {
    if (!this.open) return;
    const path = e.composedPath();
    if (!path.includes(this)) {
      this.dismiss();
    }
  };

  static styles = css`
    :host {
      position: fixed;
      z-index: 2000;
      display: none;
      font-family: var(--flipcel-font, system-ui, sans-serif);
      font-size: 12px;
      font-weight: 600;
      color: var(--flipcel-text-secondary, #6b6b6b);
    }

    :host([open]) {
      display: block;
    }

    .fn-shell {
      background: var(--flipcel-panel-depth, #bcbcbc);
      border: var(--flipcel-block-border-width, 0px) solid var(--flipcel-panel-border, #555555);
      border-radius: var(--flipcel-block-radius);
      padding: 0;
      box-shadow: var(--flipcel-shadow-panel, 0 0 10px rgba(5, 0, 0, 0.3));
      position: relative;
      overflow: hidden;
      min-width: 0;
      animation: fn-pop-in 180ms cubic-bezier(0.34, 1.25, 0.64, 1) both;
    }

    @keyframes fn-pop-in {
      0% { transform: scale(0.85); opacity: 0; }
      100% { transform: scale(1); opacity: 1; }
    }

    .fn-face {
      background: var(--flipcel-panel-surface, rgba(255, 253, 249, 0.94));
      border-radius: calc(
        var(--flipcel-block-radius) - var(--flipcel-block-border-width, 0px)
      );
      padding: 4px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: center;
      gap: 2px;
      max-width: calc(100vw - 16px);
      box-sizing: border-box;
    }

    .fn-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 3px;
      min-height: 28px;
      padding: 5px 8px;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: var(--flipcel-text-primary, #1a1a1a);
      font: inherit;
      line-height: 1;
      white-space: nowrap;
      cursor: pointer;
      transition: background 80ms ease;
    }

    .fn-btn.draggable {
      cursor: grab;
      touch-action: none;
    }

    .fn-btn:hover {
      background: var(--flipcel-accent-muted, rgba(77, 115, 215, 0.28));
    }

    .fn-btn.active {
      background: var(--flipcel-accent-muted, rgba(77, 115, 215, 0.28));
      color: var(--flipcel-accent, #3b62c7);
    }

    .fn-btn.negative { color: var(--flipcel-negative, #af5b5b); }
    .fn-btn.negative:hover { background: var(--flipcel-panel-active-negative, rgba(255, 122, 122, 0.58)); }

    .fn-drag-hint {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: -0.04em;
      opacity: 0.55;
    }

    .fn-btn.icon-only {
      min-width: 28px;
      padding: 5px 6px;
    }

    .fn-btn svg {
      display: block;
    }

    .fn-stack {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 4px;
    }

    .fn-overflow-shell {
      min-width: 156px;
    }

    .fn-overflow-face {
      flex-direction: column;
      align-items: stretch;
      justify-content: flex-start;
      flex-wrap: nowrap;
      gap: 1px;
      padding: 4px;
    }

    .fn-overflow-item {
      display: flex;
      align-items: center;
      gap: 7px;
      width: 100%;
      min-height: 26px;
      padding: 4px 8px;
      border: none;
      border-radius: 5px;
      background: transparent;
      color: var(--flipcel-text-primary, #1a1a1a);
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      text-align: left;
      white-space: nowrap;
      cursor: pointer;
      box-sizing: border-box;
      transition: background 80ms ease;
    }

    .fn-overflow-item svg {
      display: block;
      flex: 0 0 auto;
      opacity: 0.8;
    }

    .fn-overflow-item:hover {
      background: var(--flipcel-accent-muted, rgba(77, 115, 215, 0.28));
    }

    .fn-overflow-item.negative {
      color: var(--flipcel-negative, #af5b5b);
    }

    .fn-overflow-item.negative:hover {
      background: var(--flipcel-panel-active-negative, rgba(255, 122, 122, 0.58));
    }

    .fn-overflow-divider {
      height: 1px;
      margin: 3px 6px;
      background: color-mix(in srgb, var(--flipcel-text-primary, #888) 14%, transparent);
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener("pointerdown", this._outsideClickHandler, true);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("pointerdown", this._outsideClickHandler, true);
  }

  show(x: number, y: number) {
    this.x = x;
    this.y = y;
    this.open = true;
    requestAnimationFrame(() => this.clampPosition());
  }

  setPosition(x: number, y: number) {
    this.x = x;
    this.y = y;
    if (this.open) {
      this.clampPosition();
    }
  }

  dismiss() {
    this.close("dismissed");
  }

  close(reason: "dismissed" | "hidden" = "hidden") {
    this.open = false;
    this.overflowOpen = false;
    this.dispatchEvent(new CustomEvent("functions-close", {
      detail: { reason },
      bubbles: true,
      composed: true,
    }));
  }

  private clampPosition() {
    const margin = 8;
    const rect = this.getBoundingClientRect();
    const w = rect.width || 160;
    const h = rect.height || 120;
    let left = this.x - w / 2;
    let top = this.y;
    if (left + w > window.innerWidth - margin) left = window.innerWidth - margin - w;
    if (top + h > window.innerHeight - margin) top = window.innerHeight - margin - h;
    if (left < margin) left = margin;
    if (top < margin) top = margin;
    this.style.left = `${left}px`;
    this.style.top = `${top}px`;
  }

  updated(changed: PropertyValues) {
    super.updated(changed);
    if (changed.has("open") && !this.open && this.overflowOpen) {
      this.overflowOpen = false;
    }
    if (
      changed.has("x") ||
      changed.has("y") ||
      changed.has("open") ||
      changed.has("functions") ||
      changed.has("overflowOpen")
    ) {
      this.clampPosition();
      if (this.open) {
        requestAnimationFrame(() => this.clampPosition());
      }
    }
  }

  private onFunction(id: string) {
    if (this.suppressClickForId === id) {
      this.suppressClickForId = null;
      return;
    }
    this.dispatchEvent(new CustomEvent("function-invoke", {
      detail: { id },
      bubbles: true,
      composed: true,
    }));
    this.close("hidden");
  }

  private onFunctionPointerDown(fn: ContextualActionMenuItem, e: PointerEvent) {
    if (!fn.draggable) return;
    this.activeDrag = {
      id: fn.id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dragging: false,
    };
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  }

  private onFunctionPointerMove(fn: ContextualActionMenuItem, e: PointerEvent) {
    if (!fn.draggable || !this.activeDrag || this.activeDrag.id !== fn.id || this.activeDrag.pointerId !== e.pointerId) {
      return;
    }

    const dx = e.clientX - this.activeDrag.startX;
    const dy = e.clientY - this.activeDrag.startY;
    const dragDistanceSq = dx * dx + dy * dy;
    if (!this.activeDrag.dragging && dragDistanceSq >= 25) {
      this.activeDrag.dragging = true;
      this.dispatchEvent(new CustomEvent("function-drag-start", {
        detail: { id: fn.id, dx, dy },
        bubbles: true,
        composed: true,
      }));
    }

    if (!this.activeDrag.dragging) return;

    this.dispatchEvent(new CustomEvent("function-drag-move", {
      detail: { id: fn.id, dx, dy },
      bubbles: true,
      composed: true,
    }));
  }

  private onFunctionPointerUp(fn: ContextualActionMenuItem, e: PointerEvent) {
    if (!fn.draggable || !this.activeDrag || this.activeDrag.id !== fn.id || this.activeDrag.pointerId !== e.pointerId) {
      return;
    }

    const dx = e.clientX - this.activeDrag.startX;
    const dy = e.clientY - this.activeDrag.startY;
    const wasDragging = this.activeDrag.dragging;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    this.activeDrag = null;

    if (!wasDragging) return;

    this.suppressClickForId = fn.id;
    this.dispatchEvent(new CustomEvent("function-drag-end", {
      detail: { id: fn.id, dx, dy },
      bubbles: true,
      composed: true,
    }));
  }

  private onFunctionPointerCancel(fn: ContextualActionMenuItem, e: PointerEvent) {
    if (!fn.draggable || !this.activeDrag || this.activeDrag.id !== fn.id || this.activeDrag.pointerId !== e.pointerId) {
      return;
    }
    const wasDragging = this.activeDrag.dragging;
    const dx = e.clientX - this.activeDrag.startX;
    const dy = e.clientY - this.activeDrag.startY;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    this.activeDrag = null;
    if (!wasDragging) return;
    this.suppressClickForId = fn.id;
    this.dispatchEvent(new CustomEvent("function-drag-end", {
      detail: { id: fn.id, dx, dy },
      bubbles: true,
      composed: true,
    }));
  }

  render() {
    const primary = this.functions.filter((fn) => !fn.overflow);
    const overflow = this.functions.filter((fn) => fn.overflow);
    return html`
      <div class="fn-stack">
        <div class="fn-shell">
          <div class="fn-face">
            ${primary.map(
              (fn) => html`
                <button
                  type="button"
                  class="fn-btn ${fn.negative ? "negative" : ""} ${fn.draggable ? "draggable" : ""} ${fn.active ? "active" : ""} ${fn.iconOnly ? "icon-only" : ""}"
                  title=${fn.draggable
                    ? `${fn.name} (${fn.dragHintTitle ?? (fn.dragAxis === "1d" ? "drag to adjust" : "drag to place")})`
                    : fn.name}
                  aria-label=${fn.name}
                  aria-pressed=${fn.active ? "true" : "false"}
                  @pointerdown=${(e: PointerEvent) => this.onFunctionPointerDown(fn, e)}
                  @pointermove=${(e: PointerEvent) => this.onFunctionPointerMove(fn, e)}
                  @pointerup=${(e: PointerEvent) => this.onFunctionPointerUp(fn, e)}
                  @pointercancel=${(e: PointerEvent) => this.onFunctionPointerCancel(fn, e)}
                  @click=${() => this.onFunction(fn.id)}
                >
                  ${fn.icon && fn.iconOnly
                    ? phosphorIcon(fn.icon, 15)
                    : html`<span>${fn.name}</span>`}
                  ${fn.draggable
                    ? html`<span class="fn-drag-hint" aria-hidden="true">${
                        fn.dragAxis === "1d" ? "↔" : "↔↕"
                      }</span>`
                    : nothing}
                </button>
              `
            )}
            ${overflow.length > 0
              ? html`
                  <button
                    type="button"
                    class="fn-btn icon-only ${this.overflowOpen ? "active" : ""}"
                    title="More actions"
                    aria-label="More actions"
                    aria-expanded=${this.overflowOpen ? "true" : "false"}
                    @click=${(e: Event) => {
                      e.stopPropagation();
                      this.overflowOpen = !this.overflowOpen;
                    }}
                  >${phosphorIcon("dots-three", 15)}</button>
                `
              : nothing}
          </div>
        </div>
        ${this.overflowOpen && overflow.length > 0
          ? html`
              <div class="fn-shell fn-overflow-shell">
                <div class="fn-face fn-overflow-face">
                  ${overflow.map(
                    (fn, idx) => html`
                      ${fn.dividerBefore && idx > 0
                        ? html`<div class="fn-overflow-divider"></div>`
                        : nothing}
                      <button
                        type="button"
                        class="fn-overflow-item ${fn.negative ? "negative" : ""}"
                        title=${fn.name}
                        aria-label=${fn.name}
                        @click=${() => this.onFunction(fn.id)}
                      >
                        ${fn.icon ? phosphorIcon(fn.icon, 13) : nothing}
                        <span>${fn.name}</span>
                      </button>
                    `
                  )}
                </div>
              </div>
            `
          : nothing}
      </div>
    `;
  }
}
