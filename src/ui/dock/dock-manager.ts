import type { FloatingPanel } from "../primitives/floating-panel";
import { raisePanelZIndex } from "../primitives/panel-anchor";
import { FLIPCEL_MOTION_OVERSHOOT_MS } from "../motion";
import { TOP_BAR_PANEL_IDS } from "../panels/dock-chrome";
import {
  DOCKABLE_PANELS,
  DOCK_GAP,
  DOCK_HEADER_HEIGHT,
  DOCK_PADDING,
  isDockablePanelId,
  type ComputedDockLayout,
  type ComputedLaneLayout,
  type ComputedSlotLayout,
  type DockLane,
  type DockLayoutState,
  type DockRect,
  type DockSide,
  type DockSlot,
  type DropTarget,
} from "./types";

const DOCK_STORAGE_KEY = "flipcel.dock.v4";
const MIN_CANVAS_W = 240;
const MIN_CANVAS_H = 160;
const MIN_LANE_SIZE = 38;
const MIN_SLOT_SIZE = 38;
const EDGE_HIT_PX = 40;

const TOP_BAR_SET = new Set<string>(TOP_BAR_PANEL_IDS);

let idSeq = 1;
function nextId(prefix: string): string {
  idSeq += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSeq}`;
}

export function defaultDockLayout(): DockLayoutState {
  const isCompactViewport =
    typeof window !== "undefined" && window.innerWidth < 768;

  if (isCompactViewport) {
    return {
      version: 1,
      lanes: {
        top: [
          {
            id: "lane-top-bar",
            size: 48,
            slots: [
              {
                id: "slot-top-bar",
                panelId: "top-bar",
                weight: 1,
              },
            ],
          },
        ],
        left: [],
        right: [
          {
            id: "lane-right-tools",
            size: 52,
            slots: [
              {
                id: "slot-tools",
                panelId: "tools-panel",
                weight: 1,
              },
            ],
          },
        ],
        bottom: [
          {
            id: "lane-bottom-layers",
            size: 164,
            slots: [
              {
                id: "slot-layers",
                panelId: "layers-panel",
                weight: 1,
              },
            ],
          },
        ],
      },
      laneOrder: [
        "lane-bottom-layers",
        "lane-right-tools",
        "lane-top-bar",
      ],
    };
  }

  return {
    version: 1,
    lanes: {
      top: [
        {
          id: "lane-top-bar",
          size: 48,
          slots: [
            {
              id: "slot-top-bar",
              panelId: "top-bar",
              weight: 1,
            },
          ],
        },
      ],
      left: [],
      right: [
        {
          id: "lane-right-tools",
          size: 52,
          slots: [
            {
              id: "slot-tools",
              panelId: "tools-panel",
              weight: 1,
            },
          ],
        },
        {
          id: "lane-right-inspector",
          size: 236,
          slots: [
            {
              id: "slot-color",
              panelId: "color-panel",
              weight: 0.37,
            },
            {
              id: "slot-tool-settings",
              panelId: "tool-settings-panel",
              weight: 0.63,
            },
          ],
        },
      ],
      bottom: [
        {
          id: "lane-bottom-layers",
          size: 172,
          slots: [
            {
              id: "slot-layers",
              panelId: "layers-panel",
              weight: 1,
            },
          ],
        },
      ],
    },
    laneOrder: [
      "lane-bottom-layers",
      "lane-right-tools",
      "lane-right-inspector",
      "lane-top-bar",
    ],
  };
}

interface SavedFloatingBounds {
  blockWidth: number | null;
  blockHeight: number | null;
  left: string;
  top: string;
  right: string;
  bottom: string;
}

class DockManager {
  private state: DockLayoutState;
  private listeners = new Set<() => void>();
  private dropTarget: DropTarget | null = null;
  private draggingPanelId: string | null = null;
  private topBarHideHover = false;
  private topBarJiggleTick = 0;
  private savedFloating = new Map<string, SavedFloatingBounds>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private layoutAnimTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.state = this.loadState();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private notify() {
    this.schedulePersist();
    for (const fn of this.listeners) fn();
    window.dispatchEvent(new CustomEvent("dock-layout-change"));
  }

  getState(): DockLayoutState {
    return this.state;
  }

  getActiveDropTarget(): DropTarget | null {
    return this.dropTarget;
  }

  getDraggingPanelId(): string | null {
    return this.draggingPanelId;
  }

  isTopBarHideHover(): boolean {
    return this.topBarHideHover;
  }

  setTopBarHideHover(active: boolean) {
    if (this.topBarHideHover === active) return;
    this.topBarHideHover = active;
    for (const fn of this.listeners) fn();
  }

  getTopBarJiggleTick(): number {
    return this.topBarJiggleTick;
  }

  triggerTopBarJiggle() {
    this.topBarJiggleTick += 1;
    for (const fn of this.listeners) fn();
  }

  isPanelDocked(panelId: string): boolean {
    return this.findPanelLocation(panelId) !== null;
  }

  getDockedPanelIds(): Set<string> {
    const ids = new Set<string>();
    for (const side of ["top", "left", "right", "bottom"] as const) {
      for (const lane of this.state.lanes[side]) {
        for (const slot of lane.slots) ids.add(slot.panelId);
      }
    }
    return ids;
  }

  findPanelLocation(
    panelId: string,
  ): { side: DockSide; laneIndex: number; slotIndex: number } | null {
    for (const side of ["top", "left", "right", "bottom"] as const) {
      const lanes = this.state.lanes[side];
      for (let li = 0; li < lanes.length; li++) {
        const slots = lanes[li].slots;
        for (let si = 0; si < slots.length; si++) {
          if (slots[si].panelId === panelId) {
            return { side, laneIndex: li, slotIndex: si };
          }
        }
      }
    }
    return null;
  }

  private loadState(): DockLayoutState {
    try {
      const raw = localStorage.getItem(DOCK_STORAGE_KEY);
      if (!raw) return defaultDockLayout();
      const parsed = JSON.parse(raw) as Partial<DockLayoutState>;
      return this.sanitizeState(parsed);
    } catch {
      return defaultDockLayout();
    }
  }

  private sanitizeState(raw: Partial<DockLayoutState>): DockLayoutState {
    const seen = new Set<string>();
    const sanitizeSide = (lanesRaw: unknown): DockLane[] => {
      if (!Array.isArray(lanesRaw)) return [];
      const result: DockLane[] = [];
      for (const l of lanesRaw) {
        if (!l || typeof l !== "object") continue;
        const laneObj = l as Record<string, unknown>;
        const slots: DockSlot[] = [];

        if (Array.isArray(laneObj.slots)) {
          for (const s of laneObj.slots) {
            if (!s || typeof s !== "object") continue;
            const sObj = s as Partial<DockSlot>;
            if (
              typeof sObj.panelId !== "string" ||
              !isDockablePanelId(sObj.panelId) ||
              seen.has(sObj.panelId)
            ) {
              continue;
            }
            seen.add(sObj.panelId);
            const weight =
              typeof sObj.weight === "number" && Number.isFinite(sObj.weight) && sObj.weight > 0
                ? sObj.weight
                : 1;
            slots.push({
              id: typeof sObj.id === "string" && sObj.id ? sObj.id : nextId("slot"),
              panelId: sObj.panelId,
              weight,
            });
          }
        } else if (Array.isArray(laneObj.groups)) {
          // Migrate legacy tabbed groups into individual slots
          for (const g of laneObj.groups) {
            if (!g || typeof g !== "object") continue;
            const gObj = g as { panels?: unknown; weight?: unknown };
            const panels = (Array.isArray(gObj.panels) ? gObj.panels : []).filter(
              (id): id is string =>
                typeof id === "string" && isDockablePanelId(id) && !seen.has(id),
            );
            const baseW =
              typeof gObj.weight === "number" && Number.isFinite(gObj.weight) && gObj.weight > 0
                ? gObj.weight
                : 1;
            for (const panelId of panels) {
              seen.add(panelId);
              slots.push({
                id: nextId("slot"),
                panelId,
                weight: baseW / Math.max(1, panels.length),
              });
            }
          }
        }

        if (slots.length === 0) continue;
        const rawSize =
          typeof laneObj.size === "number" && Number.isFinite(laneObj.size)
            ? Math.max(MIN_LANE_SIZE, laneObj.size)
            : 220;
        const size =
          laneObj.id === "lane-top-bar" &&
          (rawSize === 92 || rawSize === 84 || rawSize === 76 || rawSize === 68)
            ? 48
            : (laneObj.id === "lane-left-tools" || laneObj.id === "lane-right-tools") &&
                (rawSize === 118 || rawSize === 126)
              ? 82
              : laneObj.id === "lane-right-inspector" && rawSize === 292
                ? 236
                : laneObj.id === "lane-bottom-layers" && (rawSize === 256 || rawSize === 240)
                  ? 172
                  : rawSize;
        result.push({
          id: typeof laneObj.id === "string" && laneObj.id ? laneObj.id : nextId("lane"),
          size,
          slots,
        });
      }
      return result;
    };

    const lanesRaw = raw.lanes ?? ({} as Partial<Record<DockSide, DockLane[]>>);
    const lanes: Record<DockSide, DockLane[]> = {
      top: sanitizeSide(lanesRaw.top),
      left: sanitizeSide(lanesRaw.left),
      right: sanitizeSide(lanesRaw.right),
      bottom: sanitizeSide(lanesRaw.bottom),
    };

    const legacyTopBarDocked = (raw as { topBarDocked?: unknown }).topBarDocked;
    if (legacyTopBarDocked === true && !seen.has("top-bar")) {
      lanes.top.unshift({
        id: "lane-top-bar",
        size: 48,
        slots: [
          {
            id: "slot-top-bar",
            panelId: "top-bar",
            weight: 1,
          },
        ],
      });
    }

    const allIds = new Set<string>();
    for (const side of ["top", "left", "right", "bottom"] as const) {
      for (const l of lanes[side]) allIds.add(l.id);
    }
    const rawOrder = Array.isArray(raw.laneOrder)
      ? raw.laneOrder.filter((id): id is string => typeof id === "string" && allIds.has(id))
      : [];
    const orderSet = new Set(rawOrder);
    for (const side of ["top", "bottom", "left", "right"] as const) {
      for (const l of lanes[side]) {
        if (!orderSet.has(l.id)) {
          rawOrder.push(l.id);
          orderSet.add(l.id);
        }
      }
    }

    return {
      version: 1,
      lanes,
      laneOrder: rawOrder,
    };
  }

  private schedulePersist() {
    if (this.persistTimer !== null) clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      try {
        localStorage.setItem(DOCK_STORAGE_KEY, JSON.stringify(this.state));
      } catch {
        // Ignore storage quota errors
      }
    }, 150);
  }

  private measureBorderWidth(): number {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue("--flipcel-block-border-width")
      .trim();
    const parsed = parseFloat(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  private getSlotMinFrameWidth(panelId: string, borderW = this.measureBorderWidth()): number {
    const meta = DOCKABLE_PANELS[panelId];
    const fallback = meta?.minWidth ?? MIN_SLOT_SIZE;
    const el = document.getElementById(panelId) as (FloatingPanel & HTMLElement) | null;
    if (el && typeof el.getDockMinWidth === "function") {
      return Math.max(MIN_SLOT_SIZE, el.getDockMinWidth(fallback) + borderW * 2);
    }
    return Math.max(MIN_SLOT_SIZE, fallback + borderW * 2);
  }

  private getSlotMinFrameHeight(
    panelId: string,
    frameWidth?: number,
    borderW = this.measureBorderWidth(),
  ): number {
    const meta = DOCKABLE_PANELS[panelId];
    const headerH = meta?.compactHeader ? 0 : DOCK_HEADER_HEIGHT;
    const fallback = meta?.minHeight ?? MIN_SLOT_SIZE;
    const contentW = frameWidth != null ? Math.max(40, frameWidth - borderW * 2) : undefined;
    const el = document.getElementById(panelId) as (FloatingPanel & HTMLElement) | null;
    const minContentH =
      el && typeof el.getDockMinHeight === "function"
        ? el.getDockMinHeight(contentW, fallback)
        : fallback;
    return Math.max(MIN_SLOT_SIZE, headerH + minContentH + borderW * 2);
  }

  private getLaneMinWidth(lane: DockLane, isOutermost: boolean, borderW: number): number {
    const padX = DOCK_PADDING * (isOutermost ? 2 : 1);
    let maxSlotW = MIN_LANE_SIZE;
    for (const s of lane.slots) {
      maxSlotW = Math.max(maxSlotW, this.getSlotMinFrameWidth(s.panelId, borderW) + padX);
    }
    return Math.max(MIN_LANE_SIZE, maxSlotW);
  }

  private getLaneMinHeight(
    lane: DockLane,
    isOutermost: boolean,
    availSpanW: number,
    padL: number,
    padR: number,
    borderW: number,
  ): number {
    const padY = DOCK_PADDING * (isOutermost ? 2 : 1);
    const totalGap = Math.max(0, lane.slots.length - 1) * DOCK_GAP;
    const availW = Math.max(40, availSpanW - padL - padR - totalGap);
    const weights = lane.slots.map((s) => Math.max(0.05, s.weight));
    const sumW = weights.reduce((a, b) => a + b, 0) || 1;

    let maxSlotH = MIN_LANE_SIZE;
    lane.slots.forEach((s, i) => {
      const slotW = Math.max(40, Math.round((weights[i] / sumW) * availW));
      maxSlotH = Math.max(maxSlotH, this.getSlotMinFrameHeight(s.panelId, slotW, borderW) + padY);
    });
    return Math.max(MIN_LANE_SIZE, maxSlotH);
  }

  private getOrderedLanes(): { side: DockSide; lane: DockLane }[] {
    const byId = new Map<string, { side: DockSide; lane: DockLane }>();
    for (const side of ["top", "left", "right", "bottom"] as const) {
      for (const lane of this.state.lanes[side]) {
        byId.set(lane.id, { side, lane });
      }
    }
    const ordered: { side: DockSide; lane: DockLane }[] = [];
    const used = new Set<string>();
    for (const id of this.state.laneOrder ?? []) {
      const item = byId.get(id);
      if (item && !used.has(id)) {
        ordered.push(item);
        used.add(id);
      }
    }
    for (const side of ["top", "bottom", "left", "right"] as const) {
      for (const lane of this.state.lanes[side]) {
        if (!used.has(lane.id)) {
          ordered.push({ side, lane });
          used.add(lane.id);
        }
      }
    }
    return ordered;
  }

  /** Compute pixel geometry for all docked regions and the remaining canvas rect. */
  computeLayout(
    vw = window.innerWidth,
    vh = window.innerHeight,
  ): ComputedDockLayout {
    const borderW = this.measureBorderWidth();
    const ordered = this.getOrderedLanes();

    // First pass: estimate horizontal span widths so top/bottom heights can wrap cleanly,
    // and compute viewport-level horizontal/vertical scale factors.
    const maxHoriz = Math.max(0, vw - Math.min(MIN_CANVAS_W, Math.floor(vw * 0.45)));
    const rawWidths = new Map<string, number>();
    let sumHoriz = 0;
    let leftIdx = 0;
    let rightIdx = 0;
    for (const { side, lane } of ordered) {
      if (side !== "left" && side !== "right") continue;
      const isOuter = (side === "left" ? leftIdx++ : rightIdx++) === 0;
      const w = Math.max(this.getLaneMinWidth(lane, isOuter, borderW), lane.size);
      rawWidths.set(lane.id, w);
      sumHoriz += w;
    }
    const horizScale = sumHoriz > maxHoriz && sumHoriz > 0 ? maxHoriz / sumHoriz : 1;

    const maxVert = Math.max(0, vh - Math.min(MIN_CANVAS_H, Math.floor(vh * 0.4)));
    const rawHeights = new Map<string, number>();
    let sumVert = 0;
    let simLeft = 0;
    let simRight = 0;
    let topIdx = 0;
    let bottomIdx = 0;
    for (const { side, lane } of ordered) {
      if (side === "left") {
        simLeft += Math.round((rawWidths.get(lane.id) ?? lane.size) * horizScale);
      } else if (side === "right") {
        simRight += Math.round((rawWidths.get(lane.id) ?? lane.size) * horizScale);
      } else {
        const isOuter = (side === "top" ? topIdx++ : bottomIdx++) === 0;
        const availW = Math.max(40, vw - simLeft - simRight);
        const padL = simLeft > 0 ? 0 : DOCK_PADDING;
        const padR = simRight > 0 ? 0 : DOCK_PADDING;
        const h = Math.max(
          this.getLaneMinHeight(lane, isOuter, availW, padL, padR, borderW),
          lane.size,
        );
        rawHeights.set(lane.id, h);
        sumVert += h;
      }
    }
    const vertScale = sumVert > maxVert && sumVert > 0 ? maxVert / sumVert : 1;

    const buildSlots = (
      side: DockSide,
      lane: DockLane,
      laneRect: DockRect,
      padLeft: number,
      padRight: number,
      padTop: number,
      padBottom: number,
    ): ComputedSlotLayout[] => {
      const vertical = side === "left" || side === "right";
      const innerX = laneRect.x + padLeft;
      const innerY = laneRect.y + padTop;
      const innerW = Math.max(40, laneRect.width - padLeft - padRight);
      const innerH = Math.max(40, laneRect.height - padTop - padBottom);

      const count = lane.slots.length;
      const totalGap = Math.max(0, count - 1) * DOCK_GAP;
      const totalSpan = Math.max(40, (vertical ? innerH : innerW) - totalGap);
      const weights = lane.slots.map((s) => Math.max(0.05, s.weight));
      const sumW = weights.reduce((a, b) => a + b, 0) || 1;

      const out: ComputedSlotLayout[] = [];
      const minSpans = lane.slots.map((s) =>
        vertical
          ? this.getSlotMinFrameHeight(s.panelId, innerW, borderW)
          : this.getSlotMinFrameWidth(s.panelId, borderW),
      );
      const sumMinSpans = minSpans.reduce((a, b) => a + b, 0);
      const enforceMins = totalSpan >= sumMinSpans;

      // Distribute span proportional to weights while honoring content minimums when room exists.
      const spans = lane.slots.map((_, i) =>
        Math.round((weights[i] / sumW) * totalSpan),
      );
      if (enforceMins && count > 1) {
        let deficit = 0;
        const locked = new Array<boolean>(count).fill(false);
        for (let i = 0; i < count; i++) {
          if (spans[i] < minSpans[i]) {
            deficit += minSpans[i] - spans[i];
            spans[i] = minSpans[i];
            locked[i] = true;
          }
        }
        if (deficit > 0) {
          let slack = 0;
          for (let i = 0; i < count; i++) {
            if (!locked[i]) slack += Math.max(0, spans[i] - minSpans[i]);
          }
          if (slack > 0) {
            for (let i = 0; i < count; i++) {
              if (!locked[i]) {
                const avail = Math.max(0, spans[i] - minSpans[i]);
                spans[i] -= Math.min(avail, Math.round((avail / slack) * deficit));
              }
            }
          }
        }
      }

      let cursor = vertical ? innerY : innerX;
      const endEdge = vertical ? innerY + innerH : innerX + innerW;
      for (let i = 0; i < count; i++) {
        const s = lane.slots[i];
        const isLast = i === count - 1;
        const remaining = endEdge - cursor;
        const minForSlot = enforceMins ? minSpans[i] : MIN_SLOT_SIZE;
        const span = isLast
          ? Math.max(minForSlot, remaining)
          : Math.max(minForSlot, Math.min(remaining, spans[i]));

        const frameRect: DockRect = vertical
          ? { x: innerX, y: cursor, width: innerW, height: Math.max(40, span) }
          : { x: cursor, y: innerY, width: Math.max(40, span), height: innerH };
        cursor += span + DOCK_GAP;

        const compact = Boolean(DOCKABLE_PANELS[s.panelId]?.compactHeader);
        const headerH = compact
          ? 0
          : Math.min(DOCK_HEADER_HEIGHT, Math.max(24, frameRect.height - 20));
        const headerRect: DockRect = {
          x: frameRect.x + borderW,
          y: frameRect.y + borderW,
          width: Math.max(20, frameRect.width - borderW * 2),
          height: headerH,
        };
        const contentRect: DockRect = {
          x: frameRect.x + borderW,
          y: frameRect.y + borderW + headerH,
          width: Math.max(20, frameRect.width - borderW * 2),
          height: Math.max(20, frameRect.height - borderW * 2 - headerH),
        };
        out.push({ side, laneId: lane.id, slot: s, frameRect, headerRect, contentRect });
      }
      return out;
    };

    const computedLanes: Record<DockSide, ComputedLaneLayout[]> = {
      top: [],
      left: [],
      right: [],
      bottom: [],
    };

    // Sequentially carve each lane along its edge from the remaining open canvas rect ("always fill").
    const rem: DockRect = { x: 0, y: 0, width: vw, height: vh };
    for (const { side, lane } of ordered) {
      if (side === "left") {
        const w = Math.min(rem.width, Math.round((rawWidths.get(lane.id) ?? lane.size) * horizScale));
        const rect: DockRect = { x: rem.x, y: rem.y, width: w, height: rem.height };
        const padL = rect.x > 0 ? 0 : DOCK_PADDING;
        const padR = DOCK_PADDING;
        const padT = rect.y > 0 ? 0 : DOCK_PADDING;
        const padB = rect.y + rect.height < vh ? 0 : DOCK_PADDING;
        rem.x += w;
        rem.width = Math.max(1, rem.width - w);
        computedLanes.left.push({
          side,
          lane,
          rect,
          slots: buildSlots(side, lane, rect, padL, padR, padT, padB),
        });
      } else if (side === "right") {
        const w = Math.min(rem.width, Math.round((rawWidths.get(lane.id) ?? lane.size) * horizScale));
        const rect: DockRect = { x: rem.x + rem.width - w, y: rem.y, width: w, height: rem.height };
        const padL = DOCK_PADDING;
        const padR = rect.x + rect.width < vw ? 0 : DOCK_PADDING;
        const padT = rect.y > 0 ? 0 : DOCK_PADDING;
        const padB = rect.y + rect.height < vh ? 0 : DOCK_PADDING;
        rem.width = Math.max(1, rem.width - w);
        computedLanes.right.push({
          side,
          lane,
          rect,
          slots: buildSlots(side, lane, rect, padL, padR, padT, padB),
        });
      } else if (side === "top") {
        const h = Math.min(rem.height, Math.round((rawHeights.get(lane.id) ?? lane.size) * vertScale));
        const rect: DockRect = { x: rem.x, y: rem.y, width: rem.width, height: h };
        const padL = rect.x > 0 ? 0 : DOCK_PADDING;
        const padR = rect.x + rect.width < vw ? 0 : DOCK_PADDING;
        const padT = rect.y > 0 ? 0 : DOCK_PADDING;
        const padB = DOCK_PADDING;
        rem.y += h;
        rem.height = Math.max(1, rem.height - h);
        computedLanes.top.push({
          side,
          lane,
          rect,
          slots: buildSlots(side, lane, rect, padL, padR, padT, padB),
        });
      } else {
        const h = Math.min(rem.height, Math.round((rawHeights.get(lane.id) ?? lane.size) * vertScale));
        const rect: DockRect = { x: rem.x, y: rem.y + rem.height - h, width: rem.width, height: h };
        const padL = rect.x > 0 ? 0 : DOCK_PADDING;
        const padR = rect.x + rect.width < vw ? 0 : DOCK_PADDING;
        const padT = DOCK_PADDING;
        const padB = rect.y + rect.height < vh ? 0 : DOCK_PADDING;
        rem.height = Math.max(1, rem.height - h);
        computedLanes.bottom.push({
          side,
          lane,
          rect,
          slots: buildSlots(side, lane, rect, padL, padR, padT, padB),
        });
      }
    }

    const canvasRect: DockRect = {
      x: rem.x,
      y: rem.y,
      width: Math.max(1, rem.width),
      height: Math.max(1, rem.height),
    };

    return {
      lanes: computedLanes,
      insets: {
        top: rem.y,
        right: Math.max(0, vw - (rem.x + rem.width)),
        bottom: Math.max(0, vh - (rem.y + rem.height)),
        left: rem.x,
      },
      canvasRect,
    };
  }

  getViewportInsets(): { top: number; right: number; bottom: number; left: number } {
    return this.computeLayout().insets;
  }

  /** Apply computed layout to all panels and root CSS vars. */
  syncDom() {
    const layout = this.computeLayout();
    const root = document.documentElement.style;
    root.setProperty("--flipcel-dock-top", `${layout.insets.top}px`);
    root.setProperty("--flipcel-dock-right", `${layout.insets.right}px`);
    root.setProperty("--flipcel-dock-bottom", `${layout.insets.bottom}px`);
    root.setProperty("--flipcel-dock-left", `${layout.insets.left}px`);

    const dockedIds = this.getDockedPanelIds();

    for (const side of ["top", "left", "right", "bottom"] as const) {
      for (const laneLayout of layout.lanes[side]) {
        for (const slotLayout of laneLayout.slots) {
          const { slot, contentRect } = slotLayout;
          const panelId = slot.panelId;
          const el = document.getElementById(panelId) as
            | (FloatingPanel & HTMLElement)
            | null;
          if (!el) continue;

          if (!el.hasAttribute("docked")) {
            this.captureFloatingBounds(panelId, el);
          }
          el.setAttribute("docked", "");
          el.setAttribute("dock-side", side);
          el.pinned = true;
          el.removeAttribute("docked-inactive");
          el.style.display = "";
          el.style.visibility = "";
          el.style.left = `${contentRect.x}px`;
          el.style.top = `${contentRect.y}px`;
          el.style.width = `${contentRect.width}px`;
          el.style.height = `${contentRect.height}px`;
          el.style.right = "auto";
          el.style.bottom = "auto";
          el.style.zIndex = "900";
        }
      }
    }

    // Clear docked attribute on any panel no longer in layout
    for (const panelId of Object.keys(DOCKABLE_PANELS)) {
      if (dockedIds.has(panelId)) continue;
      const el = document.getElementById(panelId) as
        | (FloatingPanel & HTMLElement)
        | null;
      if (!el) continue;
      if (el.hasAttribute("docked")) {
        el.removeAttribute("docked");
        el.removeAttribute("dock-side");
        el.removeAttribute("docked-inactive");
        el.style.removeProperty("z-index");
      }
    }
  }

  private captureFloatingBounds(panelId: string, el: FloatingPanel & HTMLElement) {
    if (this.savedFloating.has(panelId)) return;
    this.savedFloating.set(panelId, {
      blockWidth: el.blockWidth,
      blockHeight: el.blockHeight,
      left: el.style.left,
      top: el.style.top,
      right: el.style.right,
      bottom: el.style.bottom,
    });
  }

  private restoreFloatingBounds(panelId: string, el: FloatingPanel & HTMLElement) {
    const saved = this.savedFloating.get(panelId);
    this.savedFloating.delete(panelId);
    el.removeAttribute("docked");
    el.removeAttribute("dock-side");
    el.removeAttribute("docked-inactive");
    el.style.removeProperty("width");
    el.style.removeProperty("height");
    el.style.removeProperty("z-index");
    if (saved) {
      el.blockWidth = saved.blockWidth;
      el.blockHeight = saved.blockHeight;
      if (saved.blockWidth !== null) el.style.width = `${saved.blockWidth}px`;
      if (saved.blockHeight !== null) el.style.height = `${saved.blockHeight}px`;
      if (saved.left) el.style.left = saved.left;
      else el.style.removeProperty("left");
      if (saved.top) el.style.top = saved.top;
      else el.style.removeProperty("top");
      if (saved.right) el.style.right = saved.right;
      else el.style.removeProperty("right");
      if (saved.bottom) el.style.bottom = saved.bottom;
      else el.style.removeProperty("bottom");
    } else {
      const meta = DOCKABLE_PANELS[panelId];
      el.blockWidth = null;
      el.blockHeight = null;
      if (meta && panelId !== "top-bar") {
        el.style.width = `${meta.preferredWidth}px`;
      }
    }
  }

  /** Remove a panel from whichever dock lane/slot holds it. */
  private removePanelFromState(panelId: string): boolean {
    let removed = false;
    const nextLanes: Record<DockSide, DockLane[]> = {
      top: [],
      left: [],
      right: [],
      bottom: [],
    };
    for (const side of ["top", "left", "right", "bottom"] as const) {
      const lanes: DockLane[] = [];
      for (const lane of this.state.lanes[side]) {
        const remainingSlots = lane.slots.filter((s) => s.panelId !== panelId);
        if (remainingSlots.length !== lane.slots.length) {
          removed = true;
        }
        if (remainingSlots.length > 0) {
          lanes.push({ ...lane, slots: remainingSlots });
        }
      }
      nextLanes[side] = lanes;
    }
    if (removed) {
      const remainingIds = new Set<string>();
      for (const side of ["top", "left", "right", "bottom"] as const) {
        for (const l of nextLanes[side]) remainingIds.add(l.id);
      }
      const nextOrder = (this.state.laneOrder ?? []).filter((id) => remainingIds.has(id));
      this.state = { ...this.state, lanes: nextLanes, laneOrder: nextOrder };
    }
    return removed;
  }

  /** Docked panels are always visible in their slot; return true if docked. */
  revealIfDocked(panelId: string): boolean {
    return this.findPanelLocation(panelId) !== null;
  }

  /**
   * Play a fast overshoot grow-in on a newly docked panel and its slot chrome
   * without animating screen position (`left`/`top`).
   */
  private beginDockEnterAnimation(droppingPanel?: FloatingPanel & HTMLElement) {
    if (this.layoutAnimTimer !== null) {
      clearTimeout(this.layoutAnimTimer);
      this.layoutAnimTimer = null;
    }

    const workspace = document.querySelector<HTMLElement>("flipcel-dock-workspace");
    if (droppingPanel) {
      workspace?.setAttribute("animate-enter", "");
      droppingPanel.setAttribute("dock-entering", "");
    } else {
      workspace?.removeAttribute("animate-enter");
    }

    this.layoutAnimTimer = setTimeout(() => {
      this.layoutAnimTimer = null;
      workspace?.removeAttribute("animate-enter");
      droppingPanel?.removeAttribute("dock-entering");
    }, Math.round(FLIPCEL_MOTION_OVERSHOOT_MS * 0.7) + 40);
  }

  /** Close and undock a docked panel (restoring its icon in the top bar if applicable). */
  closeDockedPanel(panelId: string) {
    const el = document.getElementById(panelId) as (FloatingPanel & HTMLElement) | null;
    const removed = this.removePanelFromState(panelId);
    if (el) {
      el.removeAttribute("dock-entering");
      this.restoreFloatingBounds(panelId, el);
      el.hidePanel();
    }
    if (removed) {
      this.syncDom();
      this.notify();
    }
  }

  /** Remove panel from dock without hiding it (used when hidePanel() is called directly). */
  undockOnHide(panelId: string) {
    const el = document.getElementById(panelId) as (FloatingPanel & HTMLElement) | null;
    const removed = this.removePanelFromState(panelId);
    if (el) {
      el.removeAttribute("dock-entering");
      this.restoreFloatingBounds(panelId, el);
    }
    if (removed) {
      this.syncDom();
      this.notify();
    }
  }

  /** Tear a docked panel out into a floating window under the pointer and start dragging. */
  undockPanelToFloating(panelId: string, pointerEvent: PointerEvent) {
    const el = document.getElementById(panelId) as (FloatingPanel & HTMLElement) | null;
    if (!el) return;

    let grabOffsetX: number | null = null;
    let grabOffsetY: number | null = null;
    if (panelId === "top-bar") {
      const side = el.getAttribute("dock-side");
      const dockedRect = el.getBoundingClientRect();
      const leftEl = el.shadowRoot?.querySelector<HTMLElement>(".topbar-left-group");
      const groupEl = el.shadowRoot?.querySelector<HTMLElement>(".dock-group-panels");
      const playbackEl = el.shadowRoot?.querySelector<HTMLElement>(".topbar-playback");
      const leftW = leftEl?.getBoundingClientRect().width ?? 80;
      const playbackRect = playbackEl?.getBoundingClientRect();
      const playbackW = playbackRect?.width ?? 0;
      const groupW = groupEl?.getBoundingClientRect().width ?? 0;
      const floatingW = Math.max(160, Math.round(16 + leftW + playbackW + groupW + 24));
      if ((side === "top" || side === "bottom") && playbackRect && playbackW > 0) {
        if (pointerEvent.clientX < playbackRect.left) {
          grabOffsetX = Math.min(Math.round(leftW + 8), Math.max(15, Math.round(pointerEvent.clientX - dockedRect.left)));
        } else if (pointerEvent.clientX <= playbackRect.right) {
          grabOffsetX = Math.round(12 + leftW + (pointerEvent.clientX - playbackRect.left));
        } else {
          const fromRight = Math.max(16, Math.round(dockedRect.right - pointerEvent.clientX));
          grabOffsetX = Math.max(16, floatingW - Math.min(fromRight, Math.round(groupW + 16)));
        }
      } else {
        grabOffsetX = 24;
      }
      grabOffsetY = 28;
    }

    const removed = this.removePanelFromState(panelId);
    if (!removed) return;

    el.removeAttribute("dock-entering");
    this.restoreFloatingBounds(panelId, el);
    el.pinned = true;
    el.style.display = "";
    el.style.visibility = "";
    el.style.right = "auto";
    el.style.bottom = "auto";

    this.syncDom();
    this.notify();

    const rect = el.getBoundingClientRect();
    const width =
      panelId === "top-bar"
        ? rect.width || 240
        : rect.width || DOCKABLE_PANELS[panelId]?.preferredWidth || 260;
    const finalOffsetX = grabOffsetX ?? Math.round(width / 2);
    const finalOffsetY = grabOffsetY ?? 18;

    el.style.left = `${Math.round(pointerEvent.clientX - finalOffsetX)}px`;
    el.style.top = `${Math.round(pointerEvent.clientY - finalOffsetY)}px`;
    if (panelId === "top-bar") {
      el.setAttribute("has-float-pos", "");
    }

    raisePanelZIndex(el);
    el.beginExternalDrag(pointerEvent, {
      grabOffsetX: finalOffsetX,
      grabOffsetY: finalOffsetY,
    });
    el.playShowAnimation();
  }

  /** Minimum frame span (width for horizontal lanes, height for vertical) for a slot. */
  getSlotMinFrameSpan(
    side: DockSide,
    laneId: string,
    slotIndex: number,
  ): number {
    const lane = this.state.lanes[side].find((l) => l.id === laneId);
    const slot = lane?.slots[slotIndex];
    if (!lane || !slot) return MIN_SLOT_SIZE;
    const vertical = side === "left" || side === "right";
    if (!vertical) return this.getSlotMinFrameWidth(slot.panelId);
    const layout = this.computeLayout();
    const laneLayout = layout.lanes[side].find((l) => l.lane.id === laneId);
    const frameW = laneLayout?.slots[slotIndex]?.frameRect.width;
    return this.getSlotMinFrameHeight(slot.panelId, frameW);
  }

  /** Resize a dock lane thickness via splitter drag. */
  setLaneSize(side: DockSide, laneId: string, sizePx: number) {
    const laneIdx = this.state.lanes[side].findIndex((l) => l.id === laneId);
    const lane = laneIdx >= 0 ? this.state.lanes[side][laneIdx] : undefined;
    if (!lane) return;
    const borderW = this.measureBorderWidth();
    const vertical = side === "left" || side === "right";
    let minSize = MIN_LANE_SIZE;
    if (vertical) {
      minSize = this.getLaneMinWidth(lane, laneIdx === 0, borderW);
    } else {
      const layout = this.computeLayout();
      const laneLayout = layout.lanes[side].find((l) => l.lane.id === laneId);
      const laneRect = laneLayout?.rect;
      const vw = window.innerWidth;
      const padL = laneRect && laneRect.x > 0 ? 0 : DOCK_PADDING;
      const padR = laneRect && laneRect.x + laneRect.width < vw ? 0 : DOCK_PADDING;
      const availW = laneRect ? laneRect.width : Math.max(1, layout.canvasRect.width);
      minSize = this.getLaneMinHeight(lane, laneIdx === 0, availW, padL, padR, borderW);
    }
    const nextSize = Math.max(minSize, Math.round(sizePx));
    if (lane.size === nextSize) return;
    const nextLanes = {
      ...this.state.lanes,
      [side]: this.state.lanes[side].map((l) =>
        l.id === laneId ? { ...l, size: nextSize } : l,
      ),
    };
    this.state = { ...this.state, lanes: nextLanes };
    this.syncDom();
    this.notify();
  }

  /** Adjust flex weights between two adjacent slots in a lane via splitter drag. */
  setSlotSplitWeights(
    side: DockSide,
    laneId: string,
    slotIndex: number,
    firstWeight: number,
    secondWeight: number,
  ) {
    const lane = this.state.lanes[side].find((l) => l.id === laneId);
    if (!lane || slotIndex < 0 || slotIndex + 1 >= lane.slots.length) return;
    const w1 = Math.max(0.05, firstWeight);
    const w2 = Math.max(0.05, secondWeight);
    const nextLanes = {
      ...this.state.lanes,
      [side]: this.state.lanes[side].map((l) => {
        if (l.id !== laneId) return l;
        return {
          ...l,
          slots: l.slots.map((s, i) => {
            if (i === slotIndex) return { ...s, weight: w1 };
            if (i === slotIndex + 1) return { ...s, weight: w2 };
            return s;
          }),
        };
      }),
    };
    this.state = { ...this.state, lanes: nextLanes };
    this.syncDom();
    this.notify();
  }

  /** Deep-clone the current dock layout state (used for Tab minimize/restore). */
  cloneState(): DockLayoutState {
    return {
      version: 1,
      lanes: {
        top: this.state.lanes.top.map((l) => ({
          ...l,
          slots: l.slots.map((s) => ({ ...s })),
        })),
        left: this.state.lanes.left.map((l) => ({
          ...l,
          slots: l.slots.map((s) => ({ ...s })),
        })),
        right: this.state.lanes.right.map((l) => ({
          ...l,
          slots: l.slots.map((s) => ({ ...s })),
        })),
        bottom: this.state.lanes.bottom.map((l) => ({
          ...l,
          slots: l.slots.map((s) => ({ ...s })),
        })),
      },
      laneOrder: [...(this.state.laneOrder ?? [])],
    };
  }

  /** Remove and hide every docked panel except `top-bar` in one batch. */
  hideAllExceptTopBar(): string[] {
    const removedIds: string[] = [];
    for (const id of this.getDockedPanelIds()) {
      if (id === "top-bar") continue;
      if (this.removePanelFromState(id)) {
        removedIds.push(id);
        const el = document.getElementById(id) as (FloatingPanel & HTMLElement) | null;
        if (el) {
          el.removeAttribute("dock-entering");
          this.restoreFloatingBounds(id, el);
          el.pinned = false;
          el.style.display = "none";
        }
      }
    }
    if (removedIds.length > 0) {
      this.syncDom();
      this.notify();
    }
    return removedIds;
  }

  /** Restore a previously cloned dock layout state in one batch. */
  restoreStateSnapshot(snapshot: DockLayoutState) {
    this.state = {
      version: 1,
      lanes: {
        top: snapshot.lanes.top.map((l) => ({
          ...l,
          slots: l.slots.map((s) => ({ ...s })),
        })),
        left: snapshot.lanes.left.map((l) => ({
          ...l,
          slots: l.slots.map((s) => ({ ...s })),
        })),
        right: snapshot.lanes.right.map((l) => ({
          ...l,
          slots: l.slots.map((s) => ({ ...s })),
        })),
        bottom: snapshot.lanes.bottom.map((l) => ({
          ...l,
          slots: l.slots.map((s) => ({ ...s })),
        })),
      },
      laneOrder: [...(snapshot.laneOrder ?? [])],
    };
    const workspace = document.querySelector<HTMLElement>("flipcel-dock-workspace");
    workspace?.setAttribute("animate-enter", "");
    this.syncDom();
    this.notify();
    if (this.layoutAnimTimer !== null) clearTimeout(this.layoutAnimTimer);
    this.layoutAnimTimer = setTimeout(() => {
      this.layoutAnimTimer = null;
      workspace?.removeAttribute("animate-enter");
    }, Math.round(FLIPCEL_MOTION_OVERSHOOT_MS * 0.7) + 40);
  }

  /** Reset dock layout to defaults. */
  resetLayout() {
    for (const id of this.getDockedPanelIds()) {
      const el = document.getElementById(id) as (FloatingPanel & HTMLElement) | null;
      if (el) {
        this.restoreFloatingBounds(id, el);
      }
    }
    this.savedFloating.clear();
    this.state = defaultDockLayout();
    this.syncDom();
    this.notify();
  }

  /** Sync top-bar panelVisibility array with currently docked panels. */
  getTopBarDetachedIds(): Set<string> {
    const out = new Set<string>();
    for (const id of this.getDockedPanelIds()) {
      if (TOP_BAR_SET.has(id)) out.add(id);
    }
    return out;
  }

  // ============================================================
  // Drag Preview & Drop Execution
  // ============================================================

  updateDragPreview(panelId: string, clientX: number, clientY: number): DropTarget | null {
    this.draggingPanelId = panelId;
    const target = this.hitTestDropTarget(panelId, clientX, clientY);
    if (
      target?.kind !== this.dropTarget?.kind ||
      target?.label !== this.dropTarget?.label ||
      target?.rect.x !== this.dropTarget?.rect.x ||
      target?.rect.y !== this.dropTarget?.rect.y ||
      target?.rect.width !== this.dropTarget?.rect.width ||
      target?.rect.height !== this.dropTarget?.rect.height
    ) {
      this.dropTarget = target;
      for (const fn of this.listeners) fn();
    }
    return target;
  }

  endDragPreview() {
    const hadTarget =
      this.dropTarget !== null || this.draggingPanelId !== null || this.topBarHideHover;
    this.dropTarget = null;
    this.draggingPanelId = null;
    this.topBarHideHover = false;
    if (hadTarget) {
      for (const fn of this.listeners) fn();
    }
  }

  /** Commit current drop target for a dragged panel. Returns true if docked. */
  commitDrop(panelEl: FloatingPanel & HTMLElement): boolean {
    const panelId = panelEl.id;
    const target = this.dropTarget;
    this.endDragPreview();

    if (!target || !panelId) return false;
    if (!isDockablePanelId(panelId)) return false;

    const meta = DOCKABLE_PANELS[panelId];
    this.captureFloatingBounds(panelId, panelEl);
    this.removePanelFromState(panelId);

    const nextLanes: Record<DockSide, DockLane[]> = {
      top: [...this.state.lanes.top],
      left: [...this.state.lanes.left],
      right: [...this.state.lanes.right],
      bottom: [...this.state.lanes.bottom],
    };

    const nextOrder = [...(this.state.laneOrder ?? [])];
    if (target.kind === "edge") {
      const vertical = target.side === "left" || target.side === "right";
      const minEdgeSize = vertical
        ? this.getSlotMinFrameWidth(panelId) + DOCK_PADDING * 2
        : this.getSlotMinFrameHeight(panelId, target.rect.width) + DOCK_PADDING * 2;
      const size = Math.max(
        minEdgeSize,
        vertical ? meta.preferredWidth : meta.preferredHeight,
      );
      const newLane: DockLane = {
        id: nextId("lane"),
        size,
        slots: [
          {
            id: nextId("slot"),
            panelId,
            weight: 1,
          },
        ],
      };
      const arr = [...nextLanes[target.side]];
      const idx = Math.max(0, Math.min(arr.length, target.laneIndex));
      arr.splice(idx, 0, newLane);
      nextLanes[target.side] = arr;
      nextOrder.push(newLane.id);
    } else if (target.kind === "slot-split") {
      const vertical = target.side === "left" || target.side === "right";
      const neededSize = vertical
        ? this.getSlotMinFrameWidth(panelId) + DOCK_PADDING * 2
        : this.getSlotMinFrameHeight(panelId, target.rect.width) + DOCK_PADDING * 2;
      nextLanes[target.side] = nextLanes[target.side].map((lane) => {
        if (lane.id !== target.laneId) return lane;
        const idx = lane.slots.findIndex((s) => s.id === target.slotId);
        if (idx < 0) return lane;
        const targetSlot = lane.slots[idx];
        const splitWeight = Math.max(0.2, targetSlot.weight / 2);
        const updatedSlots = lane.slots.map((s, i) =>
          i === idx ? { ...s, weight: splitWeight } : s,
        );
        const insertAt = target.position === "before" ? idx : idx + 1;
        updatedSlots.splice(insertAt, 0, {
          id: nextId("slot"),
          panelId,
          weight: splitWeight,
        });
        return {
          ...lane,
          size: Math.max(lane.size, neededSize),
          slots: updatedSlots,
        };
      });
    }

    this.beginDockEnterAnimation(panelEl);
    this.state = { ...this.state, lanes: nextLanes, laneOrder: nextOrder };
    this.syncDom();
    this.notify();

    // Re-sync after Lit applies docked DOM/styles in case min-bounds depend on docked orientation.
    if (typeof (panelEl as { updateComplete?: Promise<unknown> }).updateComplete?.then === "function") {
      void (panelEl as { updateComplete: Promise<unknown> }).updateComplete.then(() => {
        if (!this.isPanelDocked(panelId)) return;
        this.syncDom();
        this.notify();
      });
    }

    panelEl.dispatchEvent(
      new CustomEvent("panel-visibility-change", {
        detail: { id: panelId, visible: true, detached: true },
        bubbles: true,
        composed: true,
      }),
    );

    return true;
  }

  private hitTestDropTarget(
    panelId: string,
    x: number,
    y: number,
  ): DropTarget | null {
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    if (!isDockablePanelId(panelId)) return null;

    if (panelId !== "top-bar" && this.isOverTopBarContents(x, y)) {
      return null;
    }

    const layout = this.computeLayout(vw, vh);
    const meta = DOCKABLE_PANELS[panelId];
    const cr = layout.canvasRect;

    const previewLaneW = Math.min(
      meta.preferredWidth,
      Math.max(110, Math.round(cr.width * 0.45)),
    );
    const previewLaneH = Math.min(
      meta.preferredHeight,
      Math.max(88, Math.round(cr.height * 0.45)),
    );

    // 1. Check existing docked slots for split targets
    for (const side of ["top", "left", "right", "bottom"] as const) {
      const laneLayouts = layout.lanes[side];
      const vertical = side === "left" || side === "right";
      for (const laneLayout of laneLayouts) {
        const lr = laneLayout.rect;
        if (x < lr.x || x > lr.x + lr.width || y < lr.y || y > lr.y + lr.height) {
          continue;
        }

        // Keep the 16px border facing the open canvas reserved for edge docking.
        const nearCanvasEdge =
          (side === "left" && x >= lr.x + lr.width - 14) ||
          (side === "right" && x <= lr.x + 14) ||
          (side === "top" && y >= lr.y + lr.height - 14) ||
          (side === "bottom" && y <= lr.y + 14);
        if (nearCanvasEdge) break;

        for (const slotLayout of laneLayout.slots) {
          if (slotLayout.slot.panelId === "top-bar") continue;
          const fr = slotLayout.frameRect;
          if (x < fr.x || x > fr.x + fr.width || y < fr.y || y > fr.y + fr.height) {
            continue;
          }

          const rx = (x - fr.x) / Math.max(1, fr.width);
          const ry = (y - fr.y) / Math.max(1, fr.height);

          if (vertical) {
            if (ry < 0.5) {
              return {
                kind: "slot-split",
                side,
                laneId: laneLayout.lane.id,
                slotId: slotLayout.slot.id,
                position: "before",
                rect: { x: fr.x, y: fr.y, width: fr.width, height: Math.round(fr.height * 0.5) },
                label: "Split Above",
              };
            }
            const half = Math.round(fr.height * 0.5);
            return {
              kind: "slot-split",
              side,
              laneId: laneLayout.lane.id,
              slotId: slotLayout.slot.id,
              position: "after",
              rect: { x: fr.x, y: fr.y + fr.height - half, width: fr.width, height: half },
              label: "Split Below",
            };
          }

          if (rx < 0.5) {
            return {
              kind: "slot-split",
              side,
              laneId: laneLayout.lane.id,
              slotId: slotLayout.slot.id,
              position: "before",
              rect: { x: fr.x, y: fr.y, width: Math.round(fr.width * 0.5), height: fr.height },
              label: "Split Left",
            };
          }
          const half = Math.round(fr.width * 0.5);
          return {
            kind: "slot-split",
            side,
            laneId: laneLayout.lane.id,
            slotId: slotLayout.slot.id,
            position: "after",
            rect: { x: fr.x + fr.width - half, y: fr.y, width: half, height: fr.height },
            label: "Split Right",
          };
        }
      }
    }

    // 2. Check open canvas edge drop zones (always fill available canvas edge)
    const distLeft = x - cr.x;
    const distRight = cr.x + cr.width - x;
    const distTop = y - cr.y;
    const distBottom = cr.y + cr.height - y;

    const candidates: { side: DockSide; dist: number }[] = [];
    if (distLeft >= -16 && distLeft <= EDGE_HIT_PX && y >= cr.y && y <= cr.y + cr.height) {
      candidates.push({ side: "left", dist: Math.abs(distLeft) });
    }
    if (distRight >= -16 && distRight <= EDGE_HIT_PX && y >= cr.y && y <= cr.y + cr.height) {
      candidates.push({ side: "right", dist: Math.abs(distRight) });
    }
    if (distTop >= -16 && distTop <= EDGE_HIT_PX && x >= cr.x && x <= cr.x + cr.width) {
      candidates.push({ side: "top", dist: Math.abs(distTop) });
    }
    if (distBottom >= -16 && distBottom <= EDGE_HIT_PX && x >= cr.x && x <= cr.x + cr.width) {
      candidates.push({ side: "bottom", dist: Math.abs(distBottom) });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => a.dist - b.dist);
    const side = candidates[0].side;

    if (side === "left") {
      return {
        kind: "edge",
        side: "left",
        laneIndex: this.state.lanes.left.length,
        rect: { x: cr.x, y: cr.y, width: previewLaneW, height: cr.height },
        label: "Dock Left",
      };
    }
    if (side === "right") {
      return {
        kind: "edge",
        side: "right",
        laneIndex: this.state.lanes.right.length,
        rect: {
          x: cr.x + cr.width - previewLaneW,
          y: cr.y,
          width: previewLaneW,
          height: cr.height,
        },
        label: "Dock Right",
      };
    }
    if (side === "bottom") {
      return {
        kind: "edge",
        side: "bottom",
        laneIndex: this.state.lanes.bottom.length,
        rect: { x: cr.x, y: cr.y + cr.height - previewLaneH, width: cr.width, height: previewLaneH },
        label: "Dock Bottom",
      };
    }
    return {
      kind: "edge",
      side: "top",
      laneIndex: this.state.lanes.top.length,
      rect: { x: cr.x, y: cr.y, width: cr.width, height: previewLaneH },
      label: "Dock Top",
    };
  }

  isOverTopBarContents(x: number, y: number): boolean {
    const topBar = document.getElementById("top-bar");
    if (!topBar || topBar.style.display === "none") return false;
    const pad = 8;

    if (!topBar.hasAttribute("docked")) {
      const dock = topBar.shadowRoot?.querySelector<HTMLElement>(".dock-icons") ?? topBar;
      const r = dock.getBoundingClientRect();
      return (
        r.width >= 1 &&
        r.height >= 1 &&
        x >= r.left - pad &&
        x <= r.right + pad &&
        y >= r.top - pad &&
        y <= r.bottom + pad
      );
    }

    // Entire top bar is a hide target (never split).
    const r = topBar.getBoundingClientRect();
    return (
      r.width >= 1 &&
      r.height >= 1 &&
      x >= r.left - pad &&
      x <= r.right + pad &&
      y >= r.top - pad &&
      y <= r.bottom + pad
    );
  }
}

export const dockManager = new DockManager();
