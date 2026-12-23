export type DockSide = "top" | "left" | "right" | "bottom";

export interface DockRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DockSlot {
  id: string;
  /** Panel element ID occupying this slot. */
  panelId: string;
  /** Flex weight along the lane's primary axis. */
  weight: number;
}

export interface DockLane {
  id: string;
  /** Lane thickness in px (width for left/right, height for top/bottom). */
  size: number;
  slots: DockSlot[];
}

export interface DockLayoutState {
  version: 1;
  lanes: Record<DockSide, DockLane[]>;
  /** Insertion order (outermost → innermost) for sequential canvas-edge carving. */
  laneOrder?: string[];
}

export interface DockablePanelMeta {
  id: string;
  title: string;
  icon: string;
  preferredWidth: number;
  preferredHeight: number;
  minWidth: number;
  minHeight: number;
  closable?: boolean;
  /** Render without a separate dock title header. */
  compactHeader?: boolean;
}

export type DropTarget =
  | {
      kind: "edge";
      side: DockSide;
      /** 0 = outermost edge, lanes.length = innermost (next to canvas). */
      laneIndex: number;
      rect: DockRect;
      label: string;
    }
  | {
      kind: "slot-split";
      side: DockSide;
      laneId: string;
      slotId: string;
      position: "before" | "after";
      rect: DockRect;
      label: string;
    };

export interface ComputedSlotLayout {
  side: DockSide;
  laneId: string;
  slot: DockSlot;
  /** Full outer box (header + panel content). */
  frameRect: DockRect;
  /** Header box at the top of the slot (height 0 for compactHeader panels). */
  headerRect: DockRect;
  /** Panel host box below the header. */
  contentRect: DockRect;
}

export interface ComputedLaneLayout {
  side: DockSide;
  lane: DockLane;
  rect: DockRect;
  slots: ComputedSlotLayout[];
}

export interface ComputedDockLayout {
  lanes: Record<DockSide, ComputedLaneLayout[]>;
  insets: { top: number; right: number; bottom: number; left: number };
  canvasRect: DockRect;
}

export const DOCK_HEADER_HEIGHT = 24;
export const DOCK_PADDING = 4;
export const DOCK_GAP = 4;

export const DOCKABLE_PANELS: Record<string, DockablePanelMeta> = {
  "top-bar": {
    id: "top-bar",
    title: "Top Bar",
    icon: "grid-four",
    preferredWidth: 52,
    preferredHeight: 42,
    minWidth: 46,
    minHeight: 38,
    closable: false,
    compactHeader: true,
  },
  "tools-panel": {
    id: "tools-panel",
    title: "Tools",
    icon: "paint-brush",
    preferredWidth: 52,
    preferredHeight: 310,
    minWidth: 42,
    minHeight: 100,
  },
  "color-panel": {
    id: "color-panel",
    title: "Color",
    icon: "color",
    preferredWidth: 224,
    preferredHeight: 224,
    minWidth: 196,
    minHeight: 172,
  },
  "layers-panel": {
    id: "layers-panel",
    title: "Layers",
    icon: "13",
    preferredWidth: 440,
    preferredHeight: 164,
    minWidth: 240,
    minHeight: 116,
  },
  "file-panel": {
    id: "file-panel",
    title: "Document",
    icon: "17",
    preferredWidth: 236,
    preferredHeight: 270,
    minWidth: 196,
    minHeight: 140,
  },
  "universal-panel": {
    id: "universal-panel",
    title: "Settings",
    icon: "12",
    preferredWidth: 236,
    preferredHeight: 270,
    minWidth: 196,
    minHeight: 140,
  },
  "view-panel": {
    id: "view-panel",
    title: "View",
    icon: "14",
    preferredWidth: 236,
    preferredHeight: 270,
    minWidth: 196,
    minHeight: 140,
  },
  "assist-panel": {
    id: "assist-panel",
    title: "Assist",
    icon: "16",
    preferredWidth: 236,
    preferredHeight: 270,
    minWidth: 196,
    minHeight: 140,
  },
  "library-panel": {
    id: "library-panel",
    title: "Library",
    icon: "shapes",
    preferredWidth: 224,
    preferredHeight: 260,
    minWidth: 184,
    minHeight: 140,
  },
  "tool-settings-panel": {
    id: "tool-settings-panel",
    title: "Tool Options",
    icon: "paint-brush",
    preferredWidth: 228,
    preferredHeight: 260,
    minWidth: 196,
    minHeight: 140,
  },
  "history-panel": {
    id: "history-panel",
    title: "History",
    icon: "arrow-counter-clockwise",
    preferredWidth: 224,
    preferredHeight: 250,
    minWidth: 180,
    minHeight: 140,
  },
  "keyboard-shortcuts-panel": {
    id: "keyboard-shortcuts-panel",
    title: "Shortcuts",
    icon: "grid-four",
    preferredWidth: 280,
    preferredHeight: 280,
    minWidth: 232,
    minHeight: 160,
  },
};

export function isDockablePanelId(id: string): boolean {
  return id in DOCKABLE_PANELS;
}
