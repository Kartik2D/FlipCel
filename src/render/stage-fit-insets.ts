import { dockManager } from "../ui/dock/dock-manager";

/**
 * Viewport margins for framing the stage so docked panels and top-bar do not cover it.
 * Dynamically incorporates active dock lane & top-bar sizes from `dockManager`.
 */

const DOCK_FLOATING_TOP_FALLBACK_PX = 8 + 70;
const FIT_MARGIN_PX = 16;
const DOCK_SIDE_RESERVE_PX = 24;
const TOP_INSET_MAX_FRAC = 0.55;
const SIDE_INSET_MAX_FRAC = 0.48;
const BOTTOM_INSET_MAX_FRAC = 0.48;

/**
 * Pixels to reserve on each side of the viewport when fitting the stage rect.
 */
export function getStageFitViewportInsets(viewportWidth: number, viewportHeight: number): {
  top: number;
  right: number;
  bottom: number;
  left: number;
} {
  const dock = dockManager.computeLayout(viewportWidth, viewportHeight).insets;

  const topRaw =
    dock.top > 0 ? dock.top + FIT_MARGIN_PX : DOCK_FLOATING_TOP_FALLBACK_PX;
  const top = Math.min(viewportHeight * TOP_INSET_MAX_FRAC, topRaw);

  const leftRaw = dock.left > 0 ? dock.left + FIT_MARGIN_PX : DOCK_SIDE_RESERVE_PX;
  const rightRaw = dock.right > 0 ? dock.right + FIT_MARGIN_PX : DOCK_SIDE_RESERVE_PX;
  const bottomRaw = dock.bottom > 0 ? dock.bottom + FIT_MARGIN_PX : FIT_MARGIN_PX;

  const sideMax = Math.floor(viewportWidth * SIDE_INSET_MAX_FRAC);
  const left = Math.min(sideMax, Math.max(0, leftRaw));
  const right = Math.min(sideMax, Math.max(0, rightRaw));
  const bottom = Math.min(viewportHeight * BOTTOM_INSET_MAX_FRAC, Math.max(0, bottomRaw));

  return { top, right, bottom, left };
}
