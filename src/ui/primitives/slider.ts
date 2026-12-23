import { LitElement, html, css, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";

export interface FlipCelSliderDetail {
  value: number;
  valueMin: number;
  valueMax: number;
  /** True when committed via inline text entry rather than scrubbing. */
  edited?: boolean;
}

/**
 * Flat-slab scrubbed bar slider (Blender / Figma style).
 *
 * Renders label + tabular readout inside a filled rounded bar matching
 * `blocky-button` and `<select>`. Supports single-value scrubbing, dual-edge
 * range mode (`range`), compact labelless mode (`compact`), keyboard stepping,
 * and double-click inline numeric entry.
 */
@customElement("flipcel-slider")
export class FlipCelSlider extends LitElement {
  @property({ type: String }) label = "";
  /** Optional formatted value string; defaults to step-aware formatting. */
  @property({ type: String, attribute: "display-value" }) displayValue = "";
  @property({ type: Number }) min = 0;
  @property({ type: Number }) max = 100;
  @property({ type: Number }) step = 1;
  @property({ type: Number }) value = 0;

  /** Dual-handle range mode (uses `valueMin` and `valueMax`). */
  @property({ type: Boolean, reflect: true }) range = false;
  @property({ type: Number, attribute: "value-min" }) valueMin = 0;
  @property({ type: Number, attribute: "value-max" }) valueMax = 100;

  /** Slim labelless bar for tight inline slots (e.g. timeline footer zoom). */
  @property({ type: Boolean, reflect: true }) compact = false;
  /** Allow inline text entry outside `[min, max]` / `step` (e.g. custom stage px). */
  @property({ type: Boolean, reflect: true, attribute: "free-edit" }) freeEdit = false;
  @property({ type: Number, attribute: "edit-min" }) editMin = 1;
  /** Optional preset values drawn as subtle tick marks along the bar bottom. */
  @property({ attribute: false }) ticks: readonly number[] = [];
  @property({ type: Boolean, reflect: true }) disabled = false;
  @property({ reflect: true, attribute: "data-help" }) help = "";

  @state() private scrubbing = false;
  @state() private activeEdge: "single" | "min" | "max" = "single";
  @state() private editing = false;
  @state() private editDraft = "";

  private dragPointerId: number | null = null;
  private dirtySinceDown = false;
  private pendingValueClick: { startX: number; moved: boolean } | null = null;

  static styles = css`
    :host {
      display: block;
      width: 100%;
      min-width: 0;
      box-sizing: border-box;
      user-select: none;
      -webkit-user-select: none;
      touch-action: none;
      --slider-h: 24px;
      --slider-radius: var(--flipcel-content-radius, 5px);
      --slider-bg: var(--block-depth-color, var(--flipcel-panel-depth, #070707));
      --slider-accent: var(--panel-accent, var(--flipcel-accent, #5a74d8));
    }

    :host([compact]) {
      --slider-h: 16px;
    }

    :host([disabled]) {
      opacity: 0.45;
      pointer-events: none;
    }

    .bar {
      position: relative;
      width: 100%;
      height: var(--slider-h);
      border-radius: var(--slider-radius);
      background: var(--slider-bg);
      overflow: hidden;
      cursor: ew-resize;
      display: flex;
      align-items: center;
      box-sizing: border-box;
      transition: filter 100ms ease;
    }

    .bar:hover {
      filter: brightness(1.06);
    }

    .bar:focus {
      outline: none;
    }

    .bar:focus-visible {
      box-shadow: inset 0 0 0 1.5px var(--slider-accent);
    }

    .fill {
      position: absolute;
      top: 0;
      bottom: 0;
      left: 0;
      background: color-mix(in srgb, var(--slider-accent) 40%, transparent);
      pointer-events: none;
    }

    :host([scrubbing]) .fill,
    .bar.scrubbing .fill {
      background: color-mix(in srgb, var(--slider-accent) 52%, transparent);
    }

    .edge {
      position: absolute;
      top: 2px;
      bottom: 2px;
      width: 2px;
      border-radius: 1px;
      background: var(--slider-accent);
      transform: translateX(-50%);
      pointer-events: none;
    }

    :host([compact]) .edge {
      top: 1px;
      bottom: 1px;
    }

    .content {
      position: relative;
      z-index: 2;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      width: 100%;
      min-width: 0;
      padding: 0 7px;
      pointer-events: none;
      box-sizing: border-box;
    }

    .label {
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 500;
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
      color: var(--flipcel-text-secondary, #c8c8c8);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }

    .value {
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.01em;
      color: var(--flipcel-text-primary, #f0f0f0);
      white-space: nowrap;
      flex: 0 0 auto;
      margin-left: auto;
      pointer-events: auto;
      cursor: text;
      padding: 1px 2px;
      margin-right: -2px;
      border-radius: 3px;
    }

    :host([range]) .value {
      pointer-events: none;
      cursor: inherit;
    }

    .ticks {
      position: absolute;
      left: 3px;
      right: 3px;
      bottom: 1.5px;
      height: 3px;
      pointer-events: none;
      z-index: 1;
    }

    .tick {
      position: absolute;
      bottom: 0;
      width: 1.5px;
      height: 3px;
      border-radius: 1px;
      transform: translateX(-50%);
      background: var(--flipcel-text-muted, #888888);
      opacity: 0.55;
    }

    .edit-input {
      position: relative;
      z-index: 3;
      width: 100%;
      height: 100%;
      border: none;
      border-radius: var(--slider-radius);
      padding: 0 7px;
      margin: 0;
      box-sizing: border-box;
      background: var(--slider-bg);
      color: var(--flipcel-text-primary, #f0f0f0);
      font: inherit;
      font-size: var(--flipcel-block-font-size, 11px);
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      text-align: right;
      box-shadow: inset 0 0 0 1.5px var(--slider-accent);
      outline: none;
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    this.setAttribute("data-interactive", "");
  }

  private clampAndSnap(raw: number): number {
    const lo = Math.min(this.min, this.max);
    const hi = Math.max(this.min, this.max);
    const clamped = Math.min(hi, Math.max(lo, raw));
    const s = this.step > 0 && Number.isFinite(this.step) ? this.step : 0;
    if (s <= 0) return clamped;
    const steps = Math.round((clamped - lo) / s);
    const snapped = lo + steps * s;
    const decimals = this.stepDecimals(s);
    return Math.min(hi, Math.max(lo, Number(snapped.toFixed(decimals))));
  }

  private stepDecimals(step: number): number {
    if (!Number.isFinite(step) || step <= 0 || Math.floor(step) === step) return 0;
    const str = step.toString();
    if (str.includes("e-")) {
      const exp = parseInt(str.split("e-")[1], 10);
      return Number.isFinite(exp) ? Math.min(8, exp) : 4;
    }
    const dot = str.indexOf(".");
    return dot >= 0 ? Math.min(8, str.length - dot - 1) : 0;
  }

  private formatNum(n: number): string {
    if (!Number.isFinite(n)) return "0";
    const s = this.step > 0 && Number.isFinite(this.step) ? this.step : 0.01;
    const dec = this.stepDecimals(s);
    if (dec === 0) return String(Math.round(n));
    return Number(n.toFixed(dec)).toString();
  }

  private get formattedReadout(): string {
    if (this.displayValue) return this.displayValue;
    if (this.range) {
      const a = this.formatNum(this.valueMin);
      const b = this.formatNum(this.valueMax);
      return a === b ? a : `${a}–${b}`;
    }
    return this.formatNum(this.value);
  }

  private fracFor(val: number): number {
    const span = this.max - this.min;
    if (span <= 0) return 0;
    return Math.min(1, Math.max(0, (val - this.min) / span));
  }

  private valueFromClientX(clientX: number, bar: HTMLElement): number {
    const rect = bar.getBoundingClientRect();
    if (rect.width <= 1) return this.value;
    const t = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    return this.clampAndSnap(this.min + t * (this.max - this.min));
  }

  private emitValue(type: "input" | "change", edited = false) {
    const detail: FlipCelSliderDetail = {
      value: this.value,
      valueMin: this.valueMin,
      valueMax: this.valueMax,
      edited,
    };
    this.dispatchEvent(
      new CustomEvent<FlipCelSliderDetail>(type, {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private applyPointerAt(clientX: number, bar: HTMLElement): boolean {
    const next = this.valueFromClientX(clientX, bar);
    if (this.range) {
      if (this.activeEdge === "min") {
        const clampedMin = Math.min(next, this.valueMax);
        if (clampedMin !== this.valueMin) {
          this.valueMin = clampedMin;
          return true;
        }
      } else {
        const clampedMax = Math.max(next, this.valueMin);
        if (clampedMax !== this.valueMax) {
          this.valueMax = clampedMax;
          return true;
        }
      }
      return false;
    }
    if (next !== this.value) {
      this.value = next;
      return true;
    }
    return false;
  }

  private onBarPointerDown = (e: PointerEvent) => {
    if (this.disabled || this.editing) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    e.stopPropagation();

    if (e.altKey && !this.range && !this.compact) {
      e.preventDefault();
      this.beginInlineEdit();
      return;
    }

    const bar = e.currentTarget as HTMLElement;
    bar.focus({ preventScroll: true });

    const hitValue =
      !this.range &&
      !this.compact &&
      e.composedPath().some(
        (n) => n instanceof HTMLElement && n.classList.contains("value"),
      );

    if (this.range) {
      const raw = this.valueFromClientX(e.clientX, bar);
      const dMin = Math.abs(raw - this.valueMin);
      const dMax = Math.abs(raw - this.valueMax);
      if (dMin === dMax) {
        this.activeEdge = raw < this.valueMin ? "min" : "max";
      } else {
        this.activeEdge = dMin < dMax ? "min" : "max";
      }
    } else {
      this.activeEdge = "single";
    }

    this.dragPointerId = e.pointerId;
    this.scrubbing = true;
    this.dirtySinceDown = false;
    this.pendingValueClick = hitValue ? { startX: e.clientX, moved: false } : null;
    try {
      bar.setPointerCapture(e.pointerId);
    } catch {
      /* ignore synthetic events */
    }

    if (!hitValue && this.applyPointerAt(e.clientX, bar)) {
      this.dirtySinceDown = true;
      this.emitValue("input");
    }
  };

  private onBarPointerMove = (e: PointerEvent) => {
    if (!this.scrubbing || e.pointerId !== this.dragPointerId) return;
    if (this.pendingValueClick && !this.pendingValueClick.moved) {
      if (Math.abs(e.clientX - this.pendingValueClick.startX) < 3) return;
      this.pendingValueClick.moved = true;
    }
    const bar = e.currentTarget as HTMLElement;
    if (this.applyPointerAt(e.clientX, bar)) {
      this.dirtySinceDown = true;
      this.emitValue("input");
    }
  };

  private onBarPointerEnd = (e: PointerEvent) => {
    if (!this.scrubbing || e.pointerId !== this.dragPointerId) return;
    const bar = e.currentTarget as HTMLElement;
    try {
      if (bar.hasPointerCapture(e.pointerId)) bar.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const openEdit =
      e.type === "pointerup" &&
      this.pendingValueClick !== null &&
      !this.pendingValueClick.moved;
    this.pendingValueClick = null;
    this.scrubbing = false;
    this.dragPointerId = null;
    if (openEdit) {
      this.dirtySinceDown = false;
      this.beginInlineEdit();
      return;
    }
    if (this.dirtySinceDown) {
      this.dirtySinceDown = false;
      this.emitValue("change");
    }
  };

  private onBarDblClick = (e: MouseEvent) => {
    if (this.disabled || this.range || this.compact) return;
    e.stopPropagation();
    e.preventDefault();
    this.beginInlineEdit();
  };

  private beginInlineEdit() {
    this.editing = true;
    this.editDraft = this.formatNum(this.value);
    void this.updateComplete.then(() => {
      const inp = this.renderRoot.querySelector<HTMLInputElement>(".edit-input");
      inp?.focus();
      inp?.select();
    });
  }

  private commitInlineEdit() {
    if (!this.editing) return;
    const parsed = parseFloat(this.editDraft);
    this.editing = false;
    if (!Number.isFinite(parsed)) return;
    const next = this.freeEdit
      ? Math.max(this.editMin, Math.round(parsed))
      : this.clampAndSnap(parsed);
    if (next !== this.value) {
      this.value = next;
      this.emitValue("input", true);
      this.emitValue("change", true);
    }
  }

  private cancelInlineEdit() {
    this.editing = false;
  }

  private onKeyDown = (e: KeyboardEvent) => {
    if (this.disabled || this.editing) return;
    if (e.key === "Enter" && !this.range && !this.compact) {
      e.preventDefault();
      this.beginInlineEdit();
      return;
    }
    const baseStep = this.step > 0 && Number.isFinite(this.step) ? this.step : (this.max - this.min) / 100;
    const delta = (e.shiftKey ? baseStep * 10 : baseStep) * (e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 1);
    if (
      e.key !== "ArrowLeft" &&
      e.key !== "ArrowRight" &&
      e.key !== "ArrowUp" &&
      e.key !== "ArrowDown"
    ) {
      return;
    }
    e.preventDefault();
    if (this.range) {
      if (this.activeEdge === "min") {
        const next = Math.min(this.valueMax, this.clampAndSnap(this.valueMin + delta));
        if (next !== this.valueMin) {
          this.valueMin = next;
          this.emitValue("input");
          this.emitValue("change");
        }
      } else {
        const next = Math.max(this.valueMin, this.clampAndSnap(this.valueMax + delta));
        if (next !== this.valueMax) {
          this.valueMax = next;
          this.emitValue("input");
          this.emitValue("change");
        }
      }
      return;
    }
    const next = this.clampAndSnap(this.value + delta);
    if (next !== this.value) {
      this.value = next;
      this.emitValue("input");
      this.emitValue("change");
    }
  };

  render() {
    if (this.editing) {
      return html`
        <div class="bar">
          <input
            class="edit-input"
            type="text"
            inputmode="decimal"
            .value=${this.editDraft}
            aria-label=${this.label || "Slider value"}
            @pointerdown=${(e: Event) => e.stopPropagation()}
            @input=${(e: Event) => {
              this.editDraft = (e.target as HTMLInputElement).value;
            }}
            @keydown=${(e: KeyboardEvent) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                this.commitInlineEdit();
              } else if (e.key === "Escape") {
                e.preventDefault();
                this.cancelInlineEdit();
              }
            }}
            @blur=${() => this.commitInlineEdit()}
          />
        </div>
      `;
    }

    const minPct = (this.range ? this.fracFor(this.valueMin) : 0) * 100;
    const maxPct = (this.range ? this.fracFor(this.valueMax) : this.fracFor(this.value)) * 100;
    const fillLeft = minPct;
    const fillWidth = Math.max(0, maxPct - minPct);

    return html`
      <div
        class="bar ${this.scrubbing ? "scrubbing" : ""}"
        tabindex=${this.disabled ? -1 : 0}
        role="slider"
        aria-label=${this.label || "Value"}
        aria-valuemin=${String(this.min)}
        aria-valuemax=${String(this.max)}
        aria-valuenow=${String(this.range ? this.valueMax : this.value)}
        aria-valuetext=${this.formattedReadout}
        @pointerdown=${this.onBarPointerDown}
        @pointermove=${this.onBarPointerMove}
        @pointerup=${this.onBarPointerEnd}
        @pointercancel=${this.onBarPointerEnd}
        @dblclick=${this.onBarDblClick}
        @keydown=${this.onKeyDown}
      >
        <div
          class="fill"
          style="left:${fillLeft.toFixed(2)}%;width:${fillWidth.toFixed(2)}%;"
        ></div>
        ${this.range
          ? html`
              <div class="edge" style="left:${minPct.toFixed(2)}%;"></div>
              <div class="edge" style="left:${maxPct.toFixed(2)}%;"></div>
            `
          : maxPct > 0.2
            ? html`<div class="edge" style="left:${maxPct.toFixed(2)}%;"></div>`
            : nothing}
        ${this.ticks.length > 0
          ? html`
              <div class="ticks" aria-hidden="true">
                ${this.ticks.map(
                  (t) => html`
                    <span
                      class="tick"
                      style="left:${(this.fracFor(t) * 100).toFixed(2)}%;"
                    ></span>
                  `,
                )}
              </div>
            `
          : nothing}
        ${this.compact
          ? nothing
          : html`
              <div class="content">
                ${this.label ? html`<span class="label">${this.label}</span>` : nothing}
                <span class="value">${this.formattedReadout}</span>
              </div>
            `}
      </div>
    `;
  }
}
