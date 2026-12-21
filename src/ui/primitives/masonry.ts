import { LitElement, html, css } from "lit";
import { customElement, property } from "lit/decorators.js";
import { packMasonry } from "./masonry-pack";

export { packMasonry } from "./masonry-pack";
export type { MasonryPack, MasonryPosition } from "./masonry-pack";

@customElement("flipcel-masonry")
export class FlipCelMasonry extends LitElement {
  @property({ type: Number, attribute: "min-col" }) minCol = 200;
  @property({ type: Number }) gap = 8;
  @property({ type: Boolean, reflect: true }) disabled = false;

  private layingOut = false;
  private lastHostWidth = -1;
  private hostObserver: ResizeObserver | null = null;
  private childObserver: ResizeObserver | null = null;
  private frame = 0;
  private childHeights = new Map<Element, number>();

  static styles = css`
    :host {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: var(--masonry-gap, 8px);
      width: 100%;
      min-width: 0;
      box-sizing: border-box;
    }

    :host([data-packed]) {
      display: block;
    }

    slot {
      display: contents;
    }
  `;

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.hostObserver?.disconnect();
    this.childObserver?.disconnect();
    this.hostObserver = null;
    this.childObserver = null;
    if (this.frame) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
  }

  protected override firstUpdated() {
    this.hostObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? this.clientWidth;
      if (Math.abs(width - this.lastHostWidth) < 0.5) return;
      this.scheduleLayout();
    });
    this.hostObserver.observe(this);
    this.observeChildren();
    this.layout();
  }

  protected override updated(changed: Map<PropertyKey, unknown>) {
    super.updated(changed);
    if (changed.has("minCol") || changed.has("gap") || changed.has("disabled")) {
      this.layout();
    }
  }

  /** Drop absolute placement so children flow in a single column. */
  resetLayout() {
    this.removeAttribute("data-packed");
    this.style.height = "";
    for (const el of this.assigned()) {
      el.style.position = "";
      el.style.left = "";
      el.style.top = "";
      el.style.width = "";
      el.style.margin = "";
      el.style.boxSizing = "";
    }
  }

  /**
   * Pack visible children into columns. Single-column and disabled hosts
   * stay in normal flow. Width-only host observation avoids height loops.
   */
  layout(explicitWidth?: number) {
    if (this.layingOut) return;
    this.layingOut = true;
    try {
      const items = this.visibleItems();
      const minColWidth = this.resolveMinCol();
      const gap = this.resolveGap();
      const width = explicitWidth ?? this.clientWidth;
      this.lastHostWidth = width;
      const denom = minColWidth + gap;
      const maxCols =
        width <= 0 || denom <= 0
          ? 1
          : Math.max(1, Math.floor((width + gap) / denom));
      const cols = Math.min(items.length, maxCols);

      this.resetLayout();
      if (this.disabled || width <= 0 || cols <= 1) {
        this.rememberHeights(items);
        return;
      }

      const colWidth = (width - (cols - 1) * gap) / cols;
      for (const el of items) {
        el.style.position = "absolute";
        el.style.width = `${colWidth}px`;
        el.style.margin = "0";
        el.style.boxSizing = "border-box";
      }
      const heights = items.map((el) => Math.ceil(el.offsetHeight));
      const packed = packMasonry(heights, width, minColWidth, gap);
      items.forEach((el, i) => {
        const pos = packed.positions[i];
        if (!pos) return;
        el.style.left = `${pos.x}px`;
        el.style.top = `${pos.y}px`;
      });
      this.style.height = `${packed.totalHeight}px`;
      this.setAttribute("data-packed", "");
      this.rememberHeights(items);
    } finally {
      this.layingOut = false;
    }
  }

  private scheduleLayout() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.layout();
    });
  }

  private assigned(): HTMLElement[] {
    const slot = this.renderRoot.querySelector("slot");
    if (!slot) return [];
    return slot
      .assignedElements({ flatten: true })
      .filter((el): el is HTMLElement => el instanceof HTMLElement);
  }

  private visibleItems(): HTMLElement[] {
    return this.assigned().filter((el) => {
      if (el.hidden) return false;
      return getComputedStyle(el).display !== "none";
    });
  }

  private resolveMinCol(): number {
    const raw = parseFloat(getComputedStyle(this).getPropertyValue("--masonry-min-col"));
    if (Number.isFinite(raw) && raw > 0) return raw;
    return this.minCol;
  }

  private resolveGap(): number {
    const raw = parseFloat(getComputedStyle(this).getPropertyValue("--masonry-gap"));
    if (Number.isFinite(raw) && raw >= 0) return raw;
    return this.gap;
  }

  private rememberHeights(items: HTMLElement[]) {
    this.childHeights.clear();
    for (const el of items) this.childHeights.set(el, el.offsetHeight);
  }

  private observeChildren() {
    this.childObserver?.disconnect();
    this.childObserver = new ResizeObserver((entries) => {
      if (this.layingOut) return;
      let changed = false;
      for (const entry of entries) {
        const h = (entry.target as HTMLElement).offsetHeight;
        const prev = this.childHeights.get(entry.target);
        if (prev === undefined || Math.abs(h - prev) >= 0.5) changed = true;
      }
      if (changed) this.scheduleLayout();
    });
    for (const el of this.assigned()) this.childObserver.observe(el);
  }

  private onSlotChange = () => {
    this.observeChildren();
    this.layout();
  };

  render() {
    return html`<slot @slotchange=${this.onSlotChange}></slot>`;
  }
}
