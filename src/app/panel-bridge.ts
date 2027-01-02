/**
 * Panel event bridge
 *
 * Wires Lit panel custom-element events to App handler callbacks.
 * Keeps event names and HTML tags unchanged; App owns the behavior.
 */
import type { ToolId, AllToolSettings } from "../tools/registry";
import type {
  FlipCelColorPanel,
  FlipCelColorPopup,
  FlipCelToolsPanel,
  FlipCelToolSettingsPanel,
  FlipCelUniversalPanel,
  FlipCelFilePanel,
  FlipCelHistoryPanel,
  FlipCelKeyboardShortcutsPanel,
  FlipCelViewPanel,
  FlipCelLibraryPanel,
  FlipCelTopBarPanel,
  FlipCelLayersPanel,
  FlipCelWheelPanel,
  FlipCelFunctionsPanel,
} from "../ui/register";
import { timelineStore } from "../document/document";
import type { KeyframeTween } from "../document/keyframes";
import type { GotoTarget, SymbolPlayMode } from "../document/symbols";
import { resetAllShortcuts } from "../input/shortcuts";
import { resetClientSettings } from "../state/client-settings";

export type FrameRangeDetail = {
  layerId?: string;
  layerIds?: string[];
  start: number;
  end: number;
};

export type FrameRangeDeltaDetail = FrameRangeDetail & {
  delta: number;
};

export type PanelBridgeDeps = {
  colorPanel: FlipCelColorPanel;
  colorPopup: FlipCelColorPopup;
  toolsPanel: FlipCelToolsPanel;
  toolSettingsPanel: FlipCelToolSettingsPanel;
  universalPanel: FlipCelUniversalPanel;
  filePanel: FlipCelFilePanel;
  historyPanel: FlipCelHistoryPanel;
  keyboardShortcutsPanel: FlipCelKeyboardShortcutsPanel;
  viewPanel: FlipCelViewPanel;
  libraryPanel: FlipCelLibraryPanel;
  topBarPanel: FlipCelTopBarPanel;
  layersPanel: FlipCelLayersPanel;
  wheelPanel: FlipCelWheelPanel;
  functionsPanel: FlipCelFunctionsPanel;

  onColorPickerChange: (color: string) => void;
  onColorPickerChangeEnd: (color: string) => void;
  onDocumentRecolor: (from: string, to: string) => void;
  onDocumentRecolorEnd: (from: string, to: string) => void;
  onDocumentRecolorCancel: () => void;
  onStageColorPickerHidden: () => void;
  switchTool: (tool: ToolId) => void;
  onToolSettingsChange: (settings: AllToolSettings) => void;
  onUndo: () => void;
  onRedo: () => void;
  onHistoryGoTo: (index: number) => void;
  onHistoryWindowToggle: (visible: boolean) => void;
  onKeyboardShortcutsToggle: (visible: boolean) => void;
  onOnionToggle: () => void;
  onDockZoomReset: () => void;
  onModeCycle: () => void;
  onPlayToggle: () => void;
  openStageColorPicker: (anchor: HTMLElement) => void;
  openOnionSkinColorPicker: (which: "prev" | "next", anchor: HTMLElement) => void;
  onStageSizeChange: () => void;
  onExportSvgOpen: (anchor: HTMLElement) => void;
  onExportGodotOpen: (anchor: HTMLElement) => void;
  onExportGlbOpen: (anchor: HTMLElement) => void;
  onImportImageOpen: (anchor: HTMLElement) => void;
  onImportSvgOpen: (anchor: HTMLElement) => void;
  onDocSave: () => void;
  onDocOpen: () => void | Promise<void>;
  onDocNew: () => void;
  onTimelineFrameSelect: (
    frame: number,
    layerId?: string,
    options?: { navigateOnly?: boolean },
  ) => void;
  onKeyframeAdd: (blank: boolean) => void;
  onKeyframeRemove: (range?: FrameRangeDetail) => void;
  onFramesMove: (
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
    delta: number,
  ) => void;
  onFramesDuplicate: (
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
  ) => void;
  onAutoMorphOpen: (
    layerIds: string[],
    start: number,
    end: number,
    anchor: HTMLElement,
  ) => void;
  onFramesDuplicateDragStart: (
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
  ) => void;
  onFramesDuplicateDragEnd: (
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
    delta: number,
  ) => void;
  onFramesMoveDragStart: (
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
  ) => void;
  onFramesReverse: (
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
  ) => void;
  onFramesToSymbol: (
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
  ) => void;
  onEditMultipleFramesToggle: (
    enabled: boolean,
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
  ) => void;
  onKeyframeHoldToggle: (layerId: string, frame: number) => void;
  onKeyframeHoldResize: (
    layerId: string,
    keyframeStart: number,
    newHoldUntil: number,
  ) => void;
  onKeyframesHoldDelta: (
    targets: ReadonlyArray<{ layerId: string; frame: number }>,
    delta: number,
  ) => void;
  onKeyframeTweenSet: (layerId: string, frame: number, tween: KeyframeTween | null) => void;
  onTagAdd: (start: number, end: number) => void;
  onTagRename: (id: string, name: string) => void;
  onTagRemove: (id: string) => void;
  onTagResize: (id: string, start: number, end: number) => void;
  onTagModeChange: (id: string, mode: SymbolPlayMode) => void;
  onGotoMarkerSet: (layerId: string, frame: number, target: GotoTarget | null) => void;
  onDurationSet: (frames: number) => void;
  onFrameRateChange: (rate: number) => void;
  onLayerAdd: (
    id: string,
    name: string,
    kind?: "regular" | "image" | "audio",
    file?: File,
  ) => void;
  onImageFrameSet: (layerId: string, file: File) => void;
  onAudioClipMove: (layerId: string, startFrame: number) => void;
  onAssetRelink: (layerId: string, assetId: string, file: File) => void;
  onLayerDelete: (layerId: string) => void;
  onLayerSelect: (layerId: string) => void;
  onLayerVisibilityToggle: (layerId: string) => void;
  onLayerLockToggle: (layerId: string) => void;
  onLayerReorder: (order: string[], movedId: string) => void;
  onLayerRename: (id: string, name: string) => void;
  onLayerMergeDown: (layerId: string) => void;
  onLayerFxOpen: (layerId: string, anchor: HTMLElement) => void;
  onSymbolPlace: (id: string, client?: { x: number; y: number }) => void;
  onSymbolEdit: (id: string) => void;
  onSymbolRename: (id: string, name: string) => void;
  onSymbolDuplicate: (id: string) => void;
  onSymbolDelete: (id: string) => void;
  onExitSymbolTo: (depth: number) => void;
  onTileModeToggle: () => void;
  onTileModeSize: (width: number, height: number) => void;
  onTileModeAuto: () => void;
  onFunctionInvoke: (id: string) => void;
  onFunctionDragStart: (id: string) => void;
  onFunctionDragMove: (id: string, dx: number, dy: number) => void;
  onFunctionDragEnd: (id: string, dx: number, dy: number) => void;
  onFunctionsDismissed: () => void;
};

export function bindPanelEvents(deps: PanelBridgeDeps): void {
  const {
    colorPanel,
    colorPopup,
    toolsPanel,
    universalPanel,
    filePanel,
    historyPanel,
    keyboardShortcutsPanel,
    viewPanel,
    libraryPanel,
    topBarPanel,
    layersPanel,
    wheelPanel,
    functionsPanel,
  } = deps;

  for (const picker of [colorPanel, colorPopup]) {
    picker.addEventListener("color-change", (e: Event) => {
      deps.onColorPickerChange((e as CustomEvent<string>).detail);
    });
    picker.addEventListener("color-change-end", (e: Event) => {
      deps.onColorPickerChangeEnd((e as CustomEvent<string>).detail);
    });
    picker.addEventListener("document-recolor", (e: Event) => {
      const { from, to } = (e as CustomEvent<{ from: string; to: string }>).detail;
      deps.onDocumentRecolor(from, to);
    });
    picker.addEventListener("document-recolor-end", (e: Event) => {
      const { from, to } = (e as CustomEvent<{ from: string; to: string }>).detail;
      deps.onDocumentRecolorEnd(from, to);
    });
    picker.addEventListener("document-recolor-cancel", () => {
      deps.onDocumentRecolorCancel();
    });
  }

  colorPopup.addEventListener("panel-visibility-change", (e: Event) => {
    const { visible } = (e as CustomEvent<{ id: string; visible: boolean }>).detail;
    if (!visible) deps.onStageColorPickerHidden();
  });

  // Tools panel events - sync to inputManager and handle selection placement
  toolsPanel.addEventListener("tool-change", (e: Event) => {
    const tool = (e as CustomEvent<ToolId>).detail;
    deps.switchTool(tool);
  });

  // Tool settings panel (opened via hold/double-tap on a tool icon; not dock-toggled)
  const { toolSettingsPanel } = deps;
  toolSettingsPanel.addEventListener("settings-change", (e: Event) => {
    const settings = (e as CustomEvent<AllToolSettings>).detail;
    deps.onToolSettingsChange(settings);
  });

  // Universal panel events
  universalPanel.addEventListener("history-window-toggle", (e: Event) => {
    deps.onHistoryWindowToggle((e as CustomEvent<boolean>).detail);
  });
  universalPanel.addEventListener("keyboard-shortcuts-toggle", (e: Event) => {
    deps.onKeyboardShortcutsToggle((e as CustomEvent<boolean>).detail);
  });
  universalPanel.addEventListener("reset-ui", () => {
    deps.topBarPanel.resetUi();
  });
  universalPanel.addEventListener("reset-all-settings", () => {
    resetClientSettings();
    resetAllShortcuts();
    deps.topBarPanel.resetUi();
  });
  historyPanel.addEventListener("history-goto", (e: Event) => {
    deps.onHistoryGoTo((e as CustomEvent<number>).detail);
  });
  historyPanel.addEventListener("panel-visibility-change", (e: Event) => {
    const { visible } = (e as CustomEvent<{ id: string; visible: boolean }>).detail;
    if (!visible) deps.onHistoryWindowToggle(false);
  });
  keyboardShortcutsPanel.addEventListener("panel-visibility-change", (e: Event) => {
    const { visible } = (e as CustomEvent<{ id: string; visible: boolean }>).detail;
    if (!visible) deps.onKeyboardShortcutsToggle(false);
  });
  viewPanel.addEventListener("onion-toggle", () => deps.onOnionToggle());
  viewPanel.addEventListener("onion-color-picker-open", (e: Event) => {
    const { which, anchor } = (
      e as CustomEvent<{ which: "prev" | "next"; anchor: HTMLElement }>
    ).detail;
    deps.openOnionSkinColorPicker(which, anchor);
  });
  topBarPanel.addEventListener("context-exit-to", (e: Event) => {
    deps.onExitSymbolTo((e as CustomEvent<number>).detail);
  });
  topBarPanel.addEventListener("tile-mode-toggle", () => deps.onTileModeToggle());
  topBarPanel.addEventListener("tile-mode-size", (e: Event) => {
    const { width, height } = (e as CustomEvent<{ width: number; height: number }>).detail;
    deps.onTileModeSize(width, height);
  });
  topBarPanel.addEventListener("tile-mode-auto", () => deps.onTileModeAuto());
  topBarPanel.addEventListener("zoom-reset", () => deps.onDockZoomReset());
  topBarPanel.addEventListener("mode-cycle", () => deps.onModeCycle());
  topBarPanel.addEventListener("play-toggle", () => deps.onPlayToggle());
  topBarPanel.addEventListener("duration-set", (e: Event) => {
    deps.onDurationSet((e as CustomEvent<number>).detail);
  });
  topBarPanel.addEventListener("frame-rate-change", (e: Event) => {
    deps.onFrameRateChange((e as CustomEvent<number>).detail);
  });
  topBarPanel.addEventListener("undo", () => deps.onUndo());
  topBarPanel.addEventListener("redo", () => deps.onRedo());
  filePanel.addEventListener("stage-color-picker-open", (e: Event) => {
    const anchor = (e as CustomEvent<HTMLElement>).detail;
    deps.openStageColorPicker(anchor);
  });
  filePanel.addEventListener("stage-size-change", () => {
    deps.onStageSizeChange();
  });
  filePanel.addEventListener("export-svg-open", (e: Event) => {
    deps.onExportSvgOpen((e as CustomEvent<HTMLElement>).detail);
  });
  filePanel.addEventListener("export-godot-open", (e: Event) => {
    deps.onExportGodotOpen((e as CustomEvent<HTMLElement>).detail);
  });
  filePanel.addEventListener("export-glb-open", (e: Event) => {
    deps.onExportGlbOpen((e as CustomEvent<HTMLElement>).detail);
  });
  filePanel.addEventListener("import-image-open", (e: Event) => {
    deps.onImportImageOpen((e as CustomEvent<HTMLElement>).detail);
  });
  filePanel.addEventListener("import-svg-open", (e: Event) => {
    deps.onImportSvgOpen((e as CustomEvent<HTMLElement>).detail);
  });
  filePanel.addEventListener("doc-save", () => deps.onDocSave());
  filePanel.addEventListener("doc-open", () => void deps.onDocOpen());
  filePanel.addEventListener("doc-new", () => deps.onDocNew());

  // Timeline events (frames grid merged into the layers panel)
  layersPanel.addEventListener("frame-select", (e: Event) => {
    const { frame, layerId, navigateOnly } = (
      e as CustomEvent<{ frame: number; layerId?: string; navigateOnly?: boolean }>
    ).detail;
    deps.onTimelineFrameSelect(frame, layerId, { navigateOnly });
  });
  layersPanel.addEventListener("duration-set", (e: Event) => {
    deps.onDurationSet((e as CustomEvent<number>).detail);
  });
  layersPanel.addEventListener("frame-rate-change", (e: Event) => {
    deps.onFrameRateChange((e as CustomEvent<number>).detail);
  });
  // Jog wheel: signed frame steps, wrapping around the timeline ends.
  wheelPanel.addEventListener("frame-step", (e: Event) => {
    const delta = (e as CustomEvent<number>).detail;
    const t = timelineStore.get();
    const next = (((t.currentFrame + delta) % t.duration) + t.duration) % t.duration;
    // Same as layers scrub — don't clear/commit selection on every notch.
    deps.onTimelineFrameSelect(next, undefined, { navigateOnly: true });
  });
  wheelPanel.addEventListener("play-toggle", () => deps.onPlayToggle());
  layersPanel.addEventListener("keyframe-add", (e: Event) => {
    const { blank } = (e as CustomEvent<{ blank: boolean }>).detail;
    deps.onKeyframeAdd(blank);
  });
  layersPanel.addEventListener("keyframe-remove", (e: Event) => {
    const range = (
      e as CustomEvent<FrameRangeDetail | null>
    ).detail;
    deps.onKeyframeRemove(range ?? undefined);
  });
  layersPanel.addEventListener("frames-move", (e: Event) => {
    const { layerId, layerIds, start, end, delta } = (
      e as CustomEvent<FrameRangeDeltaDetail>
    ).detail;
    deps.onFramesMove(layerIds, layerId, start, end, delta);
  });
  layersPanel.addEventListener("frames-move-drag-start", (e: Event) => {
    const { layerId, layerIds, start, end } = (
      e as CustomEvent<FrameRangeDetail>
    ).detail;
    deps.onFramesMoveDragStart(layerIds, layerId, start, end);
  });
  layersPanel.addEventListener("frames-duplicate", (e: Event) => {
    const { layerId, layerIds, start, end } = (
      e as CustomEvent<FrameRangeDetail>
    ).detail;
    deps.onFramesDuplicate(layerIds, layerId, start, end);
  });
  layersPanel.addEventListener("frames-duplicate-drag-start", (e: Event) => {
    const { layerId, layerIds, start, end } = (
      e as CustomEvent<FrameRangeDetail>
    ).detail;
    deps.onFramesDuplicateDragStart(layerIds, layerId, start, end);
  });
  layersPanel.addEventListener("frames-duplicate-drag-end", (e: Event) => {
    const { layerId, layerIds, start, end, delta } = (
      e as CustomEvent<FrameRangeDeltaDetail>
    ).detail;
    deps.onFramesDuplicateDragEnd(layerIds, layerId, start, end, delta);
  });
  layersPanel.addEventListener("frames-auto-morph", (e: Event) => {
    const { layerIds, start, end, anchor } = (
      e as CustomEvent<FrameRangeDetail & { anchor: HTMLElement }>
    ).detail;
    deps.onAutoMorphOpen(layerIds ?? [], start, end, anchor);
  });
  layersPanel.addEventListener("frames-reverse", (e: Event) => {
    const { layerId, layerIds, start, end } = (
      e as CustomEvent<FrameRangeDetail>
    ).detail;
    deps.onFramesReverse(layerIds, layerId, start, end);
  });
  layersPanel.addEventListener("frames-to-symbol", (e: Event) => {
    const { layerId, layerIds, start, end } = (
      e as CustomEvent<FrameRangeDetail>
    ).detail;
    deps.onFramesToSymbol(layerIds, layerId, start, end);
  });
  layersPanel.addEventListener("frames-edit-multiple", (e: Event) => {
    const { enabled, layerId, layerIds, start, end } = (
      e as CustomEvent<FrameRangeDetail & { enabled: boolean }>
    ).detail;
    deps.onEditMultipleFramesToggle(enabled, layerIds, layerId, start, end);
  });
  layersPanel.addEventListener("keyframe-hold-toggle", (e: Event) => {
    const { frame, layerId } = (e as CustomEvent<{ frame: number; layerId: string }>).detail;
    deps.onKeyframeHoldToggle(layerId, frame);
  });
  layersPanel.addEventListener("keyframe-hold-resize", (e: Event) => {
    const { layerId, keyframeStart, newHoldUntil } = (
      e as CustomEvent<{ layerId: string; keyframeStart: number; newHoldUntil: number }>
    ).detail;
    deps.onKeyframeHoldResize(layerId, keyframeStart, newHoldUntil);
  });
  layersPanel.addEventListener("keyframes-hold-delta", (e: Event) => {
    const { targets, delta } = (
      e as CustomEvent<{
        targets: ReadonlyArray<{ layerId: string; frame: number }>;
        delta: number;
      }>
    ).detail;
    deps.onKeyframesHoldDelta(targets, delta);
  });
  layersPanel.addEventListener("keyframe-tween-set", (e: Event) => {
    const { layerId, frame, tween } = (
      e as CustomEvent<{ layerId: string; frame: number; tween: KeyframeTween | null }>
    ).detail;
    deps.onKeyframeTweenSet(layerId, frame, tween);
  });
  layersPanel.addEventListener("symbol-edit", (e: Event) => {
    deps.onSymbolEdit((e as CustomEvent<{ id: string }>).detail.id);
  });
  layersPanel.addEventListener("tag-add", (e: Event) => {
    const { start, end } = (e as CustomEvent<{ start: number; end: number }>).detail;
    deps.onTagAdd(start, end);
  });
  layersPanel.addEventListener("tag-rename", (e: Event) => {
    const { id, name } = (e as CustomEvent<{ id: string; name: string }>).detail;
    deps.onTagRename(id, name);
  });
  layersPanel.addEventListener("tag-remove", (e: Event) => {
    const { id } = (e as CustomEvent<{ id: string }>).detail;
    deps.onTagRemove(id);
  });
  layersPanel.addEventListener("tag-resize", (e: Event) => {
    const { id, start, end } = (
      e as CustomEvent<{ id: string; start: number; end: number }>
    ).detail;
    deps.onTagResize(id, start, end);
  });
  layersPanel.addEventListener("tag-mode-change", (e: Event) => {
    const { id, mode } = (e as CustomEvent<{ id: string; mode: SymbolPlayMode }>).detail;
    deps.onTagModeChange(id, mode);
  });
  layersPanel.addEventListener("goto-marker-set", (e: Event) => {
    const { layerId, frame, target } = (
      e as CustomEvent<{ layerId: string; frame: number; target: GotoTarget | null }>
    ).detail;
    deps.onGotoMarkerSet(layerId, frame, target);
  });

  // Layers panel events
  layersPanel.addEventListener("layer-add", (e: Event) => {
    const { id, name, kind, file } = (
      e as CustomEvent<{
        id: string;
        name: string;
        kind?: "regular" | "image" | "audio";
        file?: File;
      }>
    ).detail;
    deps.onLayerAdd(id, name, kind, file);
  });
  layersPanel.addEventListener("image-frame-set", (e: Event) => {
    const { layerId, file } = (e as CustomEvent<{ layerId: string; file: File }>).detail;
    deps.onImageFrameSet(layerId, file);
  });
  layersPanel.addEventListener("audio-clip-move", (e: Event) => {
    const { layerId, startFrame } = (
      e as CustomEvent<{ layerId: string; startFrame: number }>
    ).detail;
    deps.onAudioClipMove(layerId, startFrame);
  });
  layersPanel.addEventListener("asset-relink", (e: Event) => {
    const { layerId, assetId, file } = (
      e as CustomEvent<{ layerId: string; assetId: string; file: File }>
    ).detail;
    deps.onAssetRelink(layerId, assetId, file);
  });
  layersPanel.addEventListener("layer-delete", (e: Event) => {
    const layerId = (e as CustomEvent<string>).detail;
    deps.onLayerDelete(layerId);
  });
  layersPanel.addEventListener("layer-select", (e: Event) => {
    const layerId = (e as CustomEvent<string>).detail;
    deps.onLayerSelect(layerId);
  });
  layersPanel.addEventListener("layer-visibility-toggle", (e: Event) => {
    const layerId = (e as CustomEvent<string>).detail;
    deps.onLayerVisibilityToggle(layerId);
  });
  layersPanel.addEventListener("layer-lock-toggle", (e: Event) => {
    const layerId = (e as CustomEvent<string>).detail;
    deps.onLayerLockToggle(layerId);
  });
  layersPanel.addEventListener("layer-reorder", (e: Event) => {
    const { order, movedId } = (
      e as CustomEvent<{ order: string[]; movedId: string }>
    ).detail;
    deps.onLayerReorder(order, movedId);
  });
  libraryPanel.addEventListener("symbol-place", (e: Event) => {
    const detail = (e as CustomEvent<{ id: string; clientX?: number; clientY?: number }>).detail;
    const client =
      detail.clientX != null && detail.clientY != null
        ? { x: detail.clientX, y: detail.clientY }
        : undefined;
    deps.onSymbolPlace(detail.id, client);
  });
  libraryPanel.addEventListener("symbol-edit", (e: Event) => {
    deps.onSymbolEdit((e as CustomEvent<{ id: string }>).detail.id);
  });
  libraryPanel.addEventListener("symbol-rename", (e: Event) => {
    const { id, name } = (e as CustomEvent<{ id: string; name: string }>).detail;
    deps.onSymbolRename(id, name);
  });
  libraryPanel.addEventListener("symbol-duplicate", (e: Event) => {
    deps.onSymbolDuplicate((e as CustomEvent<{ id: string }>).detail.id);
  });
  libraryPanel.addEventListener("symbol-delete", (e: Event) => {
    deps.onSymbolDelete((e as CustomEvent<{ id: string }>).detail.id);
  });
  layersPanel.addEventListener("layer-rename", (e: Event) => {
    const { id, name } = (e as CustomEvent<{ id: string; name: string }>).detail;
    deps.onLayerRename(id, name);
  });
  layersPanel.addEventListener("layer-merge-down", (e: Event) => {
    const layerId = (e as CustomEvent<string>).detail;
    deps.onLayerMergeDown(layerId);
  });
  layersPanel.addEventListener("layer-fx-open", (e: Event) => {
    const { layerId, anchor } = (
      e as CustomEvent<{ layerId: string; anchor: HTMLElement }>
    ).detail;
    deps.onLayerFxOpen(layerId, anchor);
  });

  // Functions panel events
  functionsPanel.addEventListener("function-invoke", (e: Event) => {
    const { id } = (e as CustomEvent<{ id: string }>).detail;
    deps.onFunctionInvoke(id);
  });
  functionsPanel.addEventListener("function-drag-start", (e: Event) => {
    const { id } = (e as CustomEvent<{ id: string; dx: number; dy: number }>).detail;
    deps.onFunctionDragStart(id);
  });
  functionsPanel.addEventListener("function-drag-move", (e: Event) => {
    const { id, dx, dy } = (e as CustomEvent<{ id: string; dx: number; dy: number }>).detail;
    deps.onFunctionDragMove(id, dx, dy);
  });
  functionsPanel.addEventListener("function-drag-end", (e: Event) => {
    const { id, dx, dy } = (e as CustomEvent<{ id: string; dx: number; dy: number }>).detail;
    deps.onFunctionDragEnd(id, dx, dy);
  });
  functionsPanel.addEventListener("functions-close", (e: Event) => {
    const { reason } = (e as CustomEvent<{ reason?: "dismissed" | "hidden" }>).detail ?? {};
    if (reason === "dismissed") {
      deps.onFunctionsDismissed();
    }
  });
}
