import type { ActiveMenu } from "./types";

/**
 * Single transient menu controller for the timeline panel.
 * Guarantees at most one dropdown / context menu is open at a time and
 * centralizes clamping and outside-click dismissal.
 */
export class TimelinePopoverController {
  active: ActiveMenu | null = null;
  private readonly onChange: () => void;

  constructor(onChange: () => void) {
    this.onChange = onChange;
  }

  open(menu: ActiveMenu) {
    this.active = menu;
    this.onChange();
  }

  toggle(menu: ActiveMenu, isSame: (cur: ActiveMenu) => boolean) {
    if (this.active && isSame(this.active)) {
      this.dismiss();
      return;
    }
    this.open(menu);
  }

  dismiss() {
    if (!this.active) return;
    this.active = null;
    this.onChange();
  }

  anchorBelow(el: HTMLElement, popW = 176, popH = 160): { x: number; y: number } {
    const rect = el.getBoundingClientRect();
    const margin = 8;
    const x = Math.max(
      margin,
      Math.min(window.innerWidth - margin - popW, rect.left),
    );
    const fitsBelow = rect.bottom + 4 + popH <= window.innerHeight - margin;
    const y = fitsBelow
      ? rect.bottom + 4
      : Math.max(margin, rect.top - 4 - popH);
    return { x, y };
  }

  anchorAtPoint(
    clientX: number,
    clientY: number,
    popW = 176,
    popH = 180,
  ): { x: number; y: number } {
    const margin = 8;
    return {
      x: Math.max(margin, Math.min(window.innerWidth - margin - popW, clientX)),
      y: Math.max(margin, Math.min(window.innerHeight - margin - popH, clientY)),
    };
  }

  handleOutsidePointerDown(e: PointerEvent) {
    if (!this.active) return;
    for (const node of e.composedPath()) {
      if (!(node instanceof HTMLElement)) continue;
      if (
        node.classList.contains("tl-popover-menu") ||
        node.hasAttribute("data-popover-trigger")
      ) {
        return;
      }
    }
    this.dismiss();
  }
}
