import { css } from "lit";
import { customElement, property } from "lit/decorators.js";
import { Block } from "./block";

// ============================================================
// Blocky Button (flat face chrome)
// ============================================================

@customElement("blocky-button")
export class BlockyButton extends Block {
  /** Kept for call-site compat; chrome is always flat. */
  @property({ type: Boolean, reflect: true }) flat = false;
  /** Larger control for primary chooser actions (e.g. startup window). */
  @property({ type: Boolean, reflect: true }) large = false;
  @property({ type: Boolean, reflect: true }) accent = false;
  /** Face uses positive / constructive accent (e.g. paint add mode). */
  @property({ type: Boolean, reflect: true }) positive = false;
  /** Face uses negative / destructive accent (e.g. paint subtract mode). */
  @property({ type: Boolean, reflect: true }) negative = false;
  /** Face uses neutral accent (e.g. paint inside mode). */
  @property({ type: Boolean, reflect: true }) neutral = false;
  /** Face uses timeline playhead color (theme token). */
  @property({ type: Boolean, reflect: true }) playhead = false;
  @property({ type: Boolean, reflect: true }) disabled = false;
  /** Fill flex row width (e.g. equal-width dock toggles). */
  @property({ type: Boolean, reflect: true }) stretch = false;
  /** Help catalog id — enables hover / long-press explanation popup. */
  @property({ reflect: true, attribute: "data-help" }) help = "";
  /**
   * When true, long-press is owned by the control (e.g. tool settings).
   * Help still shows on cursor hover.
   */
  @property({ type: Boolean, reflect: true, attribute: "data-owns-long-press" })
  ownsLongPress = false;

  private _touchStart: { id: number; x: number; y: number } | null = null;
  private static readonly TOUCH_TAP_SLOP_PX = 10;

  connectedCallback() {
    super.connectedCallback();
    // iOS Safari needs explicit touch tap synthesis for custom elements,
    // guarded by slop + bounds checks so scrolling/dragging never fires a click.
    this.addEventListener("touchstart", this._onTouchStart, { passive: true });
    this.addEventListener("touchmove", this._onTouchMove, { passive: true });
    this.addEventListener("touchend", this._onTouchEnd);
    this.addEventListener("touchcancel", this._onTouchCancel);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.removeEventListener("touchstart", this._onTouchStart);
    this.removeEventListener("touchmove", this._onTouchMove);
    this.removeEventListener("touchend", this._onTouchEnd);
    this.removeEventListener("touchcancel", this._onTouchCancel);
    this._touchStart = null;
  }

  private _onTouchStart = (e: TouchEvent) => {
    if (this.disabled || e.touches.length !== 1) {
      this._touchStart = null;
      return;
    }
    const t = e.touches[0];
    this._touchStart = { id: t.identifier, x: t.clientX, y: t.clientY };
  };

  private _onTouchMove = (e: TouchEvent) => {
    const start = this._touchStart;
    if (!start) return;
    if (e.touches.length !== 1) {
      this._touchStart = null;
      return;
    }
    const t = Array.from(e.touches).find((p) => p.identifier === start.id);
    if (!t) {
      this._touchStart = null;
      return;
    }
    if (
      Math.hypot(t.clientX - start.x, t.clientY - start.y) >
      BlockyButton.TOUCH_TAP_SLOP_PX
    ) {
      this._touchStart = null;
    }
  };

  private _onTouchCancel = () => {
    this._touchStart = null;
  };

  private _onTouchEnd = (e: TouchEvent) => {
    const start = this._touchStart;
    this._touchStart = null;
    if (!start || this.disabled) return;
    const t = Array.from(e.changedTouches).find((p) => p.identifier === start.id);
    if (!t) return;
    if (
      Math.hypot(t.clientX - start.x, t.clientY - start.y) >
      BlockyButton.TOUCH_TAP_SLOP_PX
    ) {
      return;
    }
    const rect = this.getBoundingClientRect();
    const pad = 6;
    if (
      t.clientX < rect.left - pad ||
      t.clientX > rect.right + pad ||
      t.clientY < rect.top - pad ||
      t.clientY > rect.bottom + pad
    ) {
      return;
    }
    e.preventDefault();
    // Help long-press sets this so the follow-up synthetic click is skipped.
    if (this.hasAttribute("data-help-suppress-click")) {
      this.removeAttribute("data-help-suppress-click");
      return;
    }
    this.click();
  };

  static styles = css`
    ${Block.styles}

    :host {
      /* Don't inherit panel face padding / shell radius — buttons have their own. */
      --block-face-padding: var(--flipcel-flat-button-padding, 5px 8px);
      --block-radius: var(--flipcel-content-radius);
      --block-font-weight: 500;
      --block-face-bg: var(--block-depth-color, #bcbcbc);
      --block-font-color: var(--block-border, #555555);
      color: var(--block-font-color);
      display: inline-block;
      cursor: pointer;
      text-align: center;
      -webkit-tap-highlight-color: transparent;
      touch-action: manipulation;
      user-select: none;
      -webkit-user-select: none;
      min-width: 0;
      max-width: 100%;
    }

    :host([disabled]) {
      opacity: 0.45;
      pointer-events: none;
      cursor: not-allowed;
    }

    :host([stretch]) {
      display: block;
      width: 100%;
      box-sizing: border-box;
    }

    :host([stretch]) .block {
      width: 100%;
      box-sizing: border-box;
    }

    .block {
      border: none;
      background: transparent;
      box-shadow: none;
      min-width: 0;
      max-width: 100%;
    }

    .face {
      overflow: hidden;
      min-width: 0;
      max-width: 100%;
      box-sizing: border-box;
    }

    :host([large]) {
      --block-face-padding: var(--flipcel-flat-button-large-padding, 14px 16px);
      --block-font-size: var(--flipcel-flat-button-large-font-size, 14px);
    }

    :host(:hover) .face {
      filter: brightness(0.97);
    }

    :host([active]) .face {
      background: var(--flipcel-accent, #4a6fb5);
      color: var(--flipcel-accent-contrast, #ffffff);
      --block-font-color: var(--flipcel-accent-contrast, #ffffff);
    }

    :host([accent]) {
      --block-face-bg: var(--flipcel-accent, #4a6fb5);
      --block-font-color: var(--flipcel-accent-contrast, #ffffff);
      color: var(--flipcel-accent-contrast, #ffffff);
    }

    :host([accent]:not([active]):hover) .face {
      filter: brightness(0.95);
    }

    :host([accent][active]) .face {
      background: var(--flipcel-accent-hover, #3d5e9a);
      color: var(--flipcel-accent-contrast, #ffffff);
      --block-font-color: var(--flipcel-accent-contrast, #ffffff);
    }

    :host([positive]) {
      --block-face-bg: var(--flipcel-positive, #3d9a6a);
      --block-font-color: var(--flipcel-positive-contrast, #ffffff);
      color: var(--flipcel-positive-contrast, #ffffff);
    }

    :host([positive]:not([active]):hover) .face {
      filter: brightness(0.95);
    }

    :host([positive][active]) .face {
      background: var(--flipcel-positive-hover, #328555);
      color: var(--flipcel-positive-contrast, #ffffff);
      --block-font-color: var(--flipcel-positive-contrast, #ffffff);
    }

    :host([negative]) {
      --block-face-bg: var(--flipcel-negative, #c45a5a);
      --block-font-color: var(--flipcel-negative-contrast, #ffffff);
      color: var(--flipcel-negative-contrast, #ffffff);
    }

    :host([negative]:not([active]):hover) .face {
      filter: brightness(0.95);
    }

    :host([negative][active]) .face {
      background: var(--flipcel-negative-hover, #a84848);
      color: var(--flipcel-negative-contrast, #ffffff);
      --block-font-color: var(--flipcel-negative-contrast, #ffffff);
    }

    :host([neutral]) {
      --block-face-bg: var(--flipcel-neutral, #6b7280);
      --block-font-color: var(--flipcel-neutral-contrast, #ffffff);
      color: var(--flipcel-neutral-contrast, #ffffff);
    }

    :host([neutral]:not([active]):hover) .face {
      filter: brightness(0.95);
    }

    :host([neutral][active]) .face {
      background: var(--flipcel-neutral-hover, #565d6b);
      color: var(--flipcel-neutral-contrast, #ffffff);
      --block-font-color: var(--flipcel-neutral-contrast, #ffffff);
    }

    :host([playhead]) {
      --block-face-bg: var(--flipcel-playhead, #f2c14e);
      --block-font-color: var(--flipcel-text-primary, #1a1a1a);
      color: var(--flipcel-text-primary, #1a1a1a);
    }

    :host([playhead]:not([active]):hover) .face {
      filter: brightness(0.96);
    }

    :host([playhead][active]) .face {
      background: color-mix(in srgb, var(--flipcel-playhead, #f2c14e) 88%, #000000);
      color: var(--flipcel-text-primary, #1a1a1a);
      --block-font-color: var(--flipcel-text-primary, #1a1a1a);
    }
  `;
}
