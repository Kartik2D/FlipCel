/** Reference to a single discrete cel (keyframe span) on a layer. */
export type CelRef = {
  layerId: string;
  frame: number;
};

/** Transient marquee box drawn ONLY while dragging on empty track space. */
export type MarqueeRect = {
  startFrame: number;
  endFrame: number;
  startLayerIdx: number;
  endLayerIdx: number;
};

/** Selected frame range across one or more layer rows (inclusive). */
export type LayersFrameSelection = {
  start: number;
  end: number;
  layerIds: string[];
  /** Row where the drag started; horizontal actions use this layer only. */
  anchorLayerId: string;
};

/** Keyframe shape used by the timeline strip (panel-local view of store data). */
export type TimelineSpanKeyframe = {
  frame: number;
  blank: boolean;
  holdUntil: number;
  tween?: { ease: "linear" | "ease-in" | "ease-out" | "ease-in-out"; active: boolean };
};

export type ReverseMarker =
  | { kind: "dot"; fromF: number; blank: boolean }
  | { kind: "pill"; fromF: number; len: number };

export type FrameSelectionInput = {
  layerId?: string;
  layerIds?: string[];
  start: number;
  end: number;
};

/** Level-of-detail tier derived from pixels per frame (`frameCellW`). */
export type ZoomTier = "micro" | "medium" | "macro";

export type RulerTick = {
  frame: number;
  label: string;
  major: boolean;
};

export type HoldResizePreview = {
  layerId: string;
  keyframeStart: number;
  origEnd: number;
  previewEnd: number;
  delta: number;
  /** All cels being resized simultaneously (single or multi-selection). */
  targets: CelRef[];
};

export type MovePreview = {
  kind: "move" | "duplicate";
  layerIds: string[];
  sourceStart: number;
  sourceEnd: number;
  delta: number;
};

export type CelRenderItem = {
  keyframeStart: number;
  start: number;
  end: number;
  len: number;
  blank: boolean;
  tween?: TimelineSpanKeyframe["tween"];
  leaving: boolean;
  resizing: boolean;
  selected: boolean;
  showTrimHandle: boolean;
};

export type GhostCelItem = {
  start: number;
  len: number;
  blank: boolean;
  tween?: TimelineSpanKeyframe["tween"];
};

export type ResizableSpan = {
  layerId: string;
  kf: TimelineSpanKeyframe;
  spanEnd: number;
};

/** Unified transient menu state (at most one menu open at any time). */
export type ActiveMenu =
  | { kind: "add-layer"; x: number; y: number }
  | { kind: "timeline-options"; x: number; y: number }
  | { kind: "layer-row"; layerId: string; x: number; y: number; trigger?: HTMLElement | null }
  | { kind: "frame-context"; x: number; y: number }
  | { kind: "frame-overflow"; x: number; y: number }
  | { kind: "tween"; layerId: string; frame: number; x: number; y: number }
  | { kind: "goto"; layerId: string; frame: number; x: number; y: number };
