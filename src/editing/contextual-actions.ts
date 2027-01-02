/** Contextual selection/edit actions (duplicate, flip, simplify, vertex modes). */
import type { ToolId } from "../tools/registry";
import type { StageRenderer } from "../render/stage-renderer";
import type { SelectionController } from "./object-select";
import type { DirectSelectController } from "./direct-select";
import type { HistoryManager } from "../document/history";
import type { Camera } from "../render/camera";
import { setSelectionClipboardFromSelection } from "./selection-clipboard";
import type { SelectionState } from "../state/index";
import type { Stamp3dDragMode } from "../tools/stamp-3d-library";

export interface ContextualActionContext {
  tool: ToolId;
  /** Select-tool selection summary. */
  selection: SelectionState;
  pickedAnchorCount: number;
  /** Whether a 3D Stamp GLB asset is active. */
  stamp3dHasAsset?: boolean;
  /** Active 3D Stamp canvas drag mode. */
  stamp3dDragMode?: Stamp3dDragMode;
}

export interface ContextualActionMenuItem {
  id: string;
  name: string;
  negative?: boolean;
  draggable?: boolean;
  dragAxis?: "2d" | "1d";
  dragHintTitle?: string;
  active?: boolean;
  icon?: string;
  iconOnly?: boolean;
  overflow?: boolean;
  dividerBefore?: boolean;
}

interface ContextualActionDef extends Omit<ContextualActionMenuItem, "active"> {
  isAvailable: (context: ContextualActionContext) => boolean;
  isActive?: (context: ContextualActionContext) => boolean;
  run: (context: ContextualActionContext, services: ContextualActionServices) => void;
}

export interface ContextualActionServices {
  renderer: StageRenderer;
  selectionController: SelectionController;
  directSelectController: DirectSelectController;
  historyManager: HistoryManager;
  camera: Camera;
  closePanel: () => void;
  moveSelectionToNewLayer: () => void;
  convertSelectionToSymbol: () => void;
  openSymbolInstancePopup: () => void;
  stamp3dCommit?: () => void;
  stamp3dSetDragMode?: (mode: Stamp3dDragMode) => void;
}

const CONTEXTUAL_ACTION_REGISTRY: ContextualActionDef[] = [
  {
    id: "duplicate",
    name: "Duplicate",
    draggable: true,
    dragAxis: "2d",
    dragHintTitle: "drag to place",
    isAvailable: (context) => context.tool === "select" && context.selection.count > 0,
    run: (_context, services) => {
      const worldOffset = 10 / services.camera.zoom;
      services.selectionController.duplicateSelection(worldOffset, worldOffset);
    },
  },
  {
    id: "flip-horizontal",
    name: "Flip Horizontal",
    icon: "flip-horizontal",
    iconOnly: true,
    isAvailable: (context) => context.tool === "select" && context.selection.count > 0,
    run: (_context, services) => {
      services.selectionController.flipSelection("horizontal");
    },
  },
  {
    id: "flip-vertical",
    name: "Flip Vertical",
    icon: "flip-vertical",
    iconOnly: true,
    isAvailable: (context) => context.tool === "select" && context.selection.count > 0,
    run: (_context, services) => {
      services.selectionController.flipSelection("vertical");
    },
  },
  {
    id: "delete",
    name: "Delete",
    icon: "trash",
    iconOnly: true,
    negative: true,
    isAvailable: (context) => context.tool === "select" && context.selection.count > 0,
    run: (_context, services) => {
      services.directSelectController.clearSelection();
      services.selectionController.deleteSelection();
      services.closePanel();
    },
  },
  {
    id: "copy",
    name: "Copy",
    icon: "copy",
    overflow: true,
    isAvailable: (context) => context.tool === "select" && context.selection.count > 0,
    run: (_context, services) => {
      setSelectionClipboardFromSelection(services.renderer);
    },
  },
  {
    id: "extract-layer",
    name: "Extract Layer",
    overflow: true,
    dividerBefore: true,
    isAvailable: (context) =>
      context.tool === "select"
      && context.selection.count > 0
      && context.selection.instances.length !== context.selection.count,
    run: (_context, services) => {
      services.moveSelectionToNewLayer();
    },
  },
  {
    id: "to-symbol",
    name: "To Symbol",
    icon: "symbol",
    overflow: true,
    isAvailable: (context) => context.tool === "select" && context.selection.count > 0,
    run: (_context, services) => {
      services.convertSelectionToSymbol();
    },
  },
  {
    id: "symbol-settings",
    name: "Symbol…",
    overflow: true,
    isAvailable: (context) =>
      context.tool === "select"
      && context.selection.count === 1
      && context.selection.instances.length === 1,
    run: (_context, services) => {
      services.openSymbolInstancePopup();
    },
  },
  {
    id: "simplify",
    name: "Simplify",
    draggable: true,
    dragAxis: "1d",
    dragHintTitle: "drag for intensity",
    isAvailable: (context) =>
      context.tool === "direct-select"
      && context.selection.count > 0
      && context.pickedAnchorCount > 0,
    run: (_context, services) => {
      services.directSelectController.simplifyPickedVertices();
    },
  },
  {
    id: "smooth",
    name: "Smooth",
    isAvailable: (context) =>
      context.tool === "direct-select"
      && context.selection.count > 0
      && context.pickedAnchorCount > 0,
    run: (_context, services) => {
      services.directSelectController.smoothPickedVertices();
    },
  },
  {
    id: "delete-vertices",
    name: "Delete",
    negative: true,
    isAvailable: (context) =>
      context.tool === "direct-select"
      && context.selection.count > 0
      && context.pickedAnchorCount > 0,
    run: (_context, services) => {
      services.directSelectController.deletePickedVertices();
      services.closePanel();
    },
  },
  {
    id: "stamp-3d-move",
    name: "Move",
    draggable: true,
    dragAxis: "2d",
    dragHintTitle: "drag to move, click for Move mode",
    isAvailable: (context) => context.tool === "stamp-3d" && Boolean(context.stamp3dHasAsset),
    isActive: (context) => context.stamp3dDragMode === "move",
    run: (_context, services) => {
      services.stamp3dSetDragMode?.("move");
    },
  },
  {
    id: "stamp-3d-orbit",
    name: "Orbit",
    draggable: true,
    dragAxis: "2d",
    dragHintTitle: "drag to orbit, click for Orbit mode",
    isAvailable: (context) => context.tool === "stamp-3d" && Boolean(context.stamp3dHasAsset),
    isActive: (context) => context.stamp3dDragMode === "orbit",
    run: (_context, services) => {
      services.stamp3dSetDragMode?.("orbit");
    },
  },
  {
    id: "stamp-3d-pan",
    name: "Pan",
    draggable: true,
    dragAxis: "2d",
    dragHintTitle: "drag to pan, click for Pan mode",
    isAvailable: (context) => context.tool === "stamp-3d" && Boolean(context.stamp3dHasAsset),
    isActive: (context) => context.stamp3dDragMode === "pan",
    run: (_context, services) => {
      services.stamp3dSetDragMode?.("pan");
    },
  },
  {
    id: "stamp-3d-zoom",
    name: "Zoom",
    draggable: true,
    dragAxis: "1d",
    dragHintTitle: "drag to zoom, click for Zoom mode",
    isAvailable: (context) => context.tool === "stamp-3d" && Boolean(context.stamp3dHasAsset),
    isActive: (context) => context.stamp3dDragMode === "zoom",
    run: (_context, services) => {
      services.stamp3dSetDragMode?.("zoom");
    },
  },
  {
    id: "stamp-3d-paste",
    name: "Paste",
    isAvailable: (context) => context.tool === "stamp-3d" && Boolean(context.stamp3dHasAsset),
    run: (_context, services) => {
      services.stamp3dCommit?.();
    },
  },
];

export function getAvailableContextualActions(context: ContextualActionContext): ContextualActionMenuItem[] {
  return CONTEXTUAL_ACTION_REGISTRY
    .filter((fn) => fn.isAvailable(context))
    .map(({ id, name, negative, draggable, dragAxis, dragHintTitle, isActive, icon, iconOnly, overflow, dividerBefore }) => ({
      id,
      name,
      negative,
      draggable,
      dragAxis,
      dragHintTitle,
      icon,
      iconOnly,
      overflow,
      dividerBefore,
      active: isActive ? isActive(context) : false,
    }));
}

export function runContextualAction(
  functionId: string,
  context: ContextualActionContext,
  services: ContextualActionServices,
): boolean {
  const fn = CONTEXTUAL_ACTION_REGISTRY.find((candidate) => candidate.id === functionId);
  if (!fn || !fn.isAvailable(context)) return false;
  fn.run(context, services);
  return true;
}
