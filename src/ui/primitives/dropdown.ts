import { LitElement, html, css, nothing, type PropertyValues } from "lit";
import { customElement, property, state } from "lit/decorators.js";

export interface FlipCelDropdownOption {
  value: string;
  label: string;
  /** Render with slightly muted/action styling (e.g. "+ New Custom Shader…"). */
  subtle?: boolean;
}

export interface FlipCelDropdownGroup {
  label?: string;
  divider?: boolean;
  options: FlipCelDropdownOption[];
}

/**
 * FlipCel-styled generic dropdown for both action menus (e.g. "Add Shader")
 * and value selection (replacing native OS `<select>` elements).
 *
 * Uses the native Popover API (`popover="manual"`) so the menu renders in the
 * browser top layer — never clipped by panel overflow or overlapped by panel
 * footers — while staying inside the Shadow DOM so theme tokens and ancestor
 * `composedPath()` checks keep working.
 */
@customElement("flipcel-dropdown")
export class FlipCelDropdown extends LitElement {
  /** Static trigger label (action mode) or fallback when `value` has no match. */
  @property({ type: String }) label = "";
  /** Selected option value (select mode). Omit for stateless action menus. */
  @property({ type: String }) value: string | undefined = undefined;
  /** Shorthand flat option list when grouping isn't needed. */
  @property({ attribute: false }) options: FlipCelDropdownOption[] | null = null;
  /** Grouped option sections with optional headers and dividers. */
  @property({ attribute: false }) groups: FlipCelDropdownGroup[] = [];
  @property({ type: Boolean, reflect: true }) disabled = false;
  /** Compact inline sizing (e.g. inside timeline popovers). */
  @property({ type: Boolean, reflect: true }) compact = false;

  @state() private open = false;
  @state() private activeIndex = -1;
  @state() private menuStyle = "";

  private flipped = false;

  private readonly handleOutsidePointerDown = (e: PointerEvent) => {
    if (!this.open) return;
    if (e.composedPath().includes(this)) return;
    this.close();
  };

  private readonly handleWindowKeyDown = (e: KeyboardEvent) => {
    if (!this.open) return;
    const flat = this.flatOptions();
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      this.close();
      (this.renderRoot.querySelector(".trigger") as HTMLButtonElement | null)?.focus();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (flat.length === 0) return;
      this.activeIndex = (this.activeIndex + 1) % flat.length;
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flat.length === 0) return;
      this.activeIndex = (this.activeIndex - 1 + flat.length) % flat.length;
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      if (this.activeIndex >= 0 && this.activeIndex < flat.length) {
        e.preventDefault();
        this.selectValue(flat[this.activeIndex].value);
      }
    }
  };

  private readonly handleViewportChange = (e: Event) => {
    if (!this.open) return;
    if (e.type === "scroll") {
      const menu = this.renderRoot.querySelector(".menu");
      if (menu && e.composedPath().includes(menu)) return;
    }
    this.close();
  };

  static styles = css`
    :host {
      display: block;
      width: 100%;
      min-width: 0;
      box-sizing: border-box;
      font-family: var(--flipcel-font, system-ui, sans-serif);
      font-size: var(--flipcel-block-font-size, 11px);
      line-height: var(--flipcel-line-height, 1.2);
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
    }

    :host([compact]) {
      display: inline-block;
      width: auto;
    }

    :host([disabled]) {
      opacity: 0.45;
      pointer-events: none;
    }

    .trigger {
      appearance: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      width: 100%;
      min-width: 0;
      height: var(--dropdown-height, 26px);
      padding: 0 8px;
      border: none;
      border-radius: var(--flipcel-content-radius, 5px);
      background: var(--block-depth-color, var(--flipcel-panel-depth, #070707));
      color: var(--flipcel-text-primary, #f0f0f0);
      font: inherit;
      font-weight: 500;
      text-align: left;
      cursor: pointer;
      box-sizing: border-box;
      user-select: none;
      -webkit-user-select: none;
      transition: background-color 100ms ease, box-shadow 100ms ease;
    }

    :host([compact]) .trigger {
      height: var(--dropdown-height, 22px);
      padding: 0 6px;
      gap: 4px;
    }

    .trigger:hover {
      background: color-mix(
        in srgb,
        var(--block-depth-color, var(--flipcel-panel-depth, #070707)) 84%,
        var(--flipcel-text-primary, #f0f0f0)
      );
    }

    .trigger[aria-expanded="true"] {
      box-shadow: 0 0 0 1.5px var(--panel-accent, var(--flipcel-accent, #5a74d8));
    }

    .trigger-label {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .caret {
      flex: 0 0 auto;
      width: 12px;
      height: 12px;
      opacity: 0.72;
      transition: transform 140ms ease, opacity 120ms ease;
    }

    .trigger[aria-expanded="true"] .caret {
      transform: rotate(180deg);
      opacity: 1;
    }

    .menu {
      position: fixed;
      inset: auto;
      margin: 0;
      z-index: 9999;
      display: flex;
      flex-direction: column;
      gap: 1px;
      padding: 4px;
      box-sizing: border-box;
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-width: none;
      font-family: var(--flipcel-font, system-ui, sans-serif);
      font-size: var(--flipcel-block-font-size, 11px);
      line-height: var(--flipcel-line-height, 1.2);
      letter-spacing: var(--flipcel-letter-spacing, -0.011em);
      border-radius: var(--flipcel-block-radius, 9px);
      background: var(--flipcel-panel-surface, #383838);
      color: var(--flipcel-text-primary, #f0f0f0);
      border: var(--flipcel-block-border-width, 0px) solid
        var(--flipcel-panel-border, #8a8a8a);
      box-shadow:
        var(--flipcel-shadow-soft, 0 12px 28px rgba(0, 0, 0, 0.45)),
        0 0 0 1px
          color-mix(
            in srgb,
            var(--flipcel-panel-border, #8a8a8a) 22%,
            transparent
          );
      transform-origin: top center;
      animation: flipcel-dropdown-in 110ms cubic-bezier(0.2, 0.9, 0.3, 1) both;
    }

    .menu::-webkit-scrollbar {
      display: none;
    }

    .menu.flipped {
      transform-origin: bottom center;
    }

    @keyframes flipcel-dropdown-in {
      from {
        opacity: 0;
        transform: scale(0.97) translateY(-2px);
      }
      to {
        opacity: 1;
        transform: scale(1) translateY(0);
      }
    }

    .group-divider {
      height: 1px;
      margin: 4px 4px;
      background: color-mix(
        in srgb,
        var(--flipcel-panel-border, #8a8a8a) 24%,
        transparent
      );
    }

    .group-label {
      padding: 4px 7px 2px;
      font-size: 9.5px;
      font-weight: 600;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: var(--flipcel-text-muted, #999999);
      user-select: none;
    }

    .item {
      appearance: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      width: 100%;
      min-width: 0;
      padding: 5px 7px;
      border: none;
      border-radius: var(--flipcel-content-radius, 5px);
      background: transparent;
      color: var(--flipcel-text-primary, #f0f0f0);
      font: inherit;
      font-weight: 500;
      text-align: left;
      cursor: pointer;
      box-sizing: border-box;
      user-select: none;
      -webkit-user-select: none;
    }

    .item.subtle {
      color: var(--flipcel-text-secondary, #c8c8c8);
    }

    .item:hover,
    .item.active {
      background: var(--panel-accent, var(--flipcel-accent, #5a74d8));
      color: var(--flipcel-accent-contrast, #ffffff);
    }

    .item-label {
      flex: 1 1 auto;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .check {
      flex: 0 0 auto;
      width: 11px;
      height: 11px;
      opacity: 0.85;
    }
  `;

  connectedCallback() {
    super.connectedCallback();
    this.setAttribute("data-interactive", "");
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.detachGlobalListeners();
  }

  protected override updated(changed: PropertyValues) {
    if (changed.has("open") && this.open) {
      const menu = this.renderRoot.querySelector(".menu") as
        | (HTMLElement & { showPopover?: () => void })
        | null;
      if (menu && typeof menu.showPopover === "function") {
        try {
          menu.showPopover();
        } catch {
          // Already open or unsupported
        }
      }
    }
  }

  close() {
    if (!this.open) return;
    const menu = this.renderRoot.querySelector(".menu") as
      | (HTMLElement & { hidePopover?: () => void })
      | null;
    if (menu && typeof menu.hidePopover === "function") {
      try {
        menu.hidePopover();
      } catch {
        // Already hidden
      }
    }
    this.open = false;
    this.activeIndex = -1;
    this.detachGlobalListeners();
  }

  private resolvedGroups(): FlipCelDropdownGroup[] {
    if (this.options && this.options.length > 0) {
      return [{ options: this.options }];
    }
    return this.groups;
  }

  private flatOptions(): FlipCelDropdownOption[] {
    const out: FlipCelDropdownOption[] = [];
    for (const group of this.resolvedGroups()) {
      for (const opt of group.options) out.push(opt);
    }
    return out;
  }

  private triggerText(): string {
    if (this.value !== undefined) {
      const match = this.flatOptions().find((opt) => opt.value === this.value);
      if (match) return match.label;
    }
    return this.label;
  }

  private attachGlobalListeners() {
    document.addEventListener("pointerdown", this.handleOutsidePointerDown, true);
    window.addEventListener("keydown", this.handleWindowKeyDown, true);
    window.addEventListener("resize", this.handleViewportChange);
    window.addEventListener("scroll", this.handleViewportChange, true);
  }

  private detachGlobalListeners() {
    document.removeEventListener("pointerdown", this.handleOutsidePointerDown, true);
    window.removeEventListener("keydown", this.handleWindowKeyDown, true);
    window.removeEventListener("resize", this.handleViewportChange);
    window.removeEventListener("scroll", this.handleViewportChange, true);
  }

  private toggleOpen() {
    if (this.disabled) return;
    if (this.open) {
      this.close();
      return;
    }
    const trigger = this.renderRoot.querySelector(".trigger") as HTMLElement | null;
    if (!trigger) return;

    const rect = trigger.getBoundingClientRect();
    const gap = 4;
    const margin = 8;
    const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openUp = spaceBelow < 180 && spaceAbove > spaceBelow;
    this.flipped = openUp;

    const minWidth = Math.max(rect.width, this.compact ? 110 : 140);
    const maxWidth = Math.min(280, window.innerWidth - margin * 2);
    const width = Math.min(Math.max(rect.width, minWidth), maxWidth);
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin));
    const maxHeight = Math.max(96, Math.min(320, openUp ? spaceAbove : spaceBelow));

    this.menuStyle = openUp
      ? `left:${Math.round(left)}px;bottom:${Math.round(window.innerHeight - rect.top + gap)}px;min-width:${Math.round(width)}px;max-width:${Math.round(maxWidth)}px;max-height:${Math.round(maxHeight)}px;`
      : `left:${Math.round(left)}px;top:${Math.round(rect.bottom + gap)}px;min-width:${Math.round(width)}px;max-width:${Math.round(maxWidth)}px;max-height:${Math.round(maxHeight)}px;`;

    this.activeIndex = -1;
    this.open = true;
    this.attachGlobalListeners();
  }

  private selectValue(value: string) {
    const isSelectMode = this.value !== undefined;
    if (isSelectMode) {
      this.value = value;
    }
    this.close();
    this.dispatchEvent(
      new CustomEvent("select", {
        detail: { value },
        bubbles: true,
        composed: true,
      }),
    );
    if (isSelectMode) {
      this.dispatchEvent(
        new CustomEvent("change", {
          detail: { value },
          bubbles: true,
          composed: true,
        }),
      );
    }
  }

  render() {
    const groups = this.resolvedGroups();
    const isSelectMode = this.value !== undefined;
    let optionIdx = 0;

    return html`
      <button
        type="button"
        class="trigger"
        data-interactive
        ?disabled=${this.disabled}
        aria-haspopup=${isSelectMode ? "listbox" : "menu"}
        aria-expanded=${this.open ? "true" : "false"}
        @click=${this.toggleOpen}
      >
        <span class="trigger-label">${this.triggerText()}</span>
        <svg
          class="caret"
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M4 6l4 4 4-4"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>

      ${this.open
        ? html`
            <div
              class="menu ${this.flipped ? "flipped" : ""}"
              popover="manual"
              role=${isSelectMode ? "listbox" : "menu"}
              data-interactive
              style=${this.menuStyle}
              @pointerleave=${() => {
                this.activeIndex = -1;
              }}
            >
              ${groups.map((group) => {
                if (group.options.length === 0) return nothing;
                return html`
                  ${group.divider ? html`<div class="group-divider" role="separator"></div>` : nothing}
                  ${group.label ? html`<div class="group-label">${group.label}</div>` : nothing}
                  ${group.options.map((opt) => {
                    const idx = optionIdx++;
                    const isSelected = isSelectMode && opt.value === this.value;
                    return html`
                      <button
                        type="button"
                        role=${isSelectMode ? "option" : "menuitem"}
                        aria-selected=${isSelectMode ? (isSelected ? "true" : "false") : nothing}
                        class="item ${opt.subtle ? "subtle" : ""} ${this.activeIndex === idx ? "active" : ""}"
                        @pointerenter=${() => {
                          this.activeIndex = idx;
                        }}
                        @click=${() => this.selectValue(opt.value)}
                      >
                        <span class="item-label">${opt.label}</span>
                        ${isSelected
                          ? html`
                              <svg
                                class="check"
                                viewBox="0 0 16 16"
                                fill="none"
                                aria-hidden="true"
                              >
                                <path
                                  d="M3.5 8.5l3 3 6-7"
                                  stroke="currentColor"
                                  stroke-width="1.8"
                                  stroke-linecap="round"
                                  stroke-linejoin="round"
                                />
                              </svg>
                            `
                          : nothing}
                      </button>
                    `;
                  })}
                `;
              })}
            </div>
          `
        : nothing}
    `;
  }
}
