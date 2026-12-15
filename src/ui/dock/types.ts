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

export const DOCK_HEADER_HEIGHT = 32;
export const DOCK_PADDING = 6;
export const DOCK_GAP = 6;

export const DOCKABLE_PANELS: Record<string, DockablePanelMeta> = {
  "top-bar": {
    id: "top-bar",
    title: "Top Bar",
    icon: "grid-four",
    preferredWidth: 84,
    preferredHeight: 84,
    minWidth: 76,
    minHeight: 80,
    closable: false,
    compactHeader: true,
  },
  "tools-panel": {
    id: "tools-panel",
    title: "Tools",
    icon: "paint-brush",
    preferredWidth: 126,
    preferredHeight: 390,
    minWidth: 68,
    minHeight: 120,
  },
  "color-panel": {
    id: "color-panel",
    title: "Color",
    icon: "color",
    preferredWidth: 248,
    preferredHeight: 256,
    minWidth: 220,
    minHeight: 200,
  },
  "layers-panel": {
    id: "layers-panel",
    title: "Layers",
    icon: "13",
    preferredWidth: 480,
    preferredHeight: 240,
    minWidth: 260,
    minHeight: 150,
  },
  "file-panel": {
    id: "file-panel",
    title: "Document",
    icon: "17",
    preferredWidth: 280,
    preferredHeight: 320,
    minWidth: 220,
    minHeight: 160,
  },
  "universal-panel": {
    id: "universal-panel",
    title: "Settings",
    icon: "12",
    preferredWidth: 280,
    preferredHeight: 320,
    minWidth: 220,
    minHeight: 160,
  },
  "view-panel": {
    id: "view-panel",
    title: "View",
    icon: "14",
    preferredWidth: 280,
    preferredHeight: 320,
    minWidth: 220,
    minHeight: 160,
  },
  "assist-panel": {
    id: "assist-panel",
    title: "Assist",
    icon: "16",
    preferredWidth: 280,
    preferredHeight: 320,
    minWidth: 220,
    minHeight: 160,
  },
  "library-panel": {
    id: "library-panel",
    title: "Library",
    icon: "shapes",
    preferredWidth: 256,
    preferredHeight: 300,
    minWidth: 200,
    minHeight: 160,
  },
  "tool-settings-panel": {
    id: "tool-settings-panel",
    title: "Tool Options",
    icon: "paint-brush",
    preferredWidth: 280,
    preferredHeight: 320,
    minWidth: 220,
    minHeight: 160,
  },
  "history-panel": {
    id: "history-panel",
    title: "History",
    icon: "arrow-counter-clockwise",
    preferredWidth: 260,
    preferredHeight: 300,
    minWidth: 200,
    minHeight: 160,
  },
  "keyboard-shortcuts-panel": {
    id: "keyboard-shortcuts-panel",
    title: "Shortcuts",
    icon: "grid-four",
    preferredWidth: 320,
    preferredHeight: 320,
    minWidth: 260,
    minHeight: 180,
  },
  "wheel-panel": {
    id: "wheel-panel",
    title: "Wheel",
    icon: "15",
    preferredWidth: 248,
    preferredHeight: 276,
    minWidth: 224,
    minHeight: 240,
  },
};

export function isDockablePanelId(id: string): boolean {
  return id in DOCKABLE_PANELS;
}
