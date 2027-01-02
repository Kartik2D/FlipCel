/**
 * Timeline / animation + document IO session.
 *
 * Owns playhead, keyframe, onion-skin, playback, and save/open/new handlers
 * extracted from App so bootstrap stays focused on wiring.
 */
import type { DocumentManager, SerializedDocument } from "../document/document";
import {
  EMPTY_CONTENT_ID,
  DEFAULT_FRAME_RATE,
  DEFAULT_DURATION,
} from "../document/document";
import type { KeyframeTween } from "../document/keyframes";
import type { GotoTarget, SymbolPlayMode } from "../document/symbols";
import { EXAMPLE_DOCUMENTS } from "../document/startup-document";
import { downloadDocument, pickDocumentFile, loadAutosave, saveAutosave } from "../document/persistence";
import { assetCache } from "../document/assets";
import type { AudioPlayback } from "../audio/audio-playback";
import type { HistoryManager } from "../document/history";
import type { SelectionController } from "../editing/object-select";
import type { DirectSelectController } from "../editing/direct-select";
import type { MagicMoveController } from "../editing/magic-move";
import type { MagicMorphController } from "../editing/magic-morph";
import type { StageRenderer } from "../render/stage-renderer";
import type { FlipCelLayersPanel } from "../ui/register";
import type { ToolId } from "../tools/registry";
import type { FrameRangeDetail } from "./panel-bridge";

/** Absorbs +/-1ms rAF jitter on integer boundaries (well under half a 120Hz tick). */
const PLAYBACK_SNAP_EPS_MS = 2;
/** ~60 Hz cap for LT-off sub-frame repaints (14.5ms paints every 60Hz tick, every 2nd 120Hz tick). */
const SUBFRAME_MIN_INTERVAL_MS = 14.5;
import {
  layerStore,
  stageStore,
  stageSelectedStore,
  toolStore,
  STAGE_LAYER_ID,
  generateLayerId,
  DEFAULT_STAGE_WIDTH,
  DEFAULT_STAGE_HEIGHT,
  documentNameStore,
  DEFAULT_DOCUMENT_NAME,
  downloadDocumentName,
} from "../state/index";

/** Fresh empty document used for New File and app launch. */
export function createBlankSerializedDocument(): SerializedDocument {
  const layerId = generateLayerId();
  return {
    version: 4,
    palette: [],
    name: DEFAULT_DOCUMENT_NAME,
    stage: {
      width: DEFAULT_STAGE_WIDTH,
      height: DEFAULT_STAGE_HEIGHT,
      color: "#ffffff",
    },
    frameRate: DEFAULT_FRAME_RATE,
    duration: DEFAULT_DURATION,
    tracks: [
      {
        id: layerId,
        name: "Layer 1",
        visible: true,
        locked: false,
        kind: "vector",
        keyframes: [{ frameIndex: 0, contentId: EMPTY_CONTENT_ID, holdUntil: 0 }],
      },
    ],
    content: { [EMPTY_CONTENT_ID]: "" },
  };
}

export interface TimelineSessionDeps {
  documentManager: DocumentManager;
  historyManager: HistoryManager;
  selectionController: SelectionController;
  directSelectController: DirectSelectController;
  magicMoveController: MagicMoveController;
  magicMorphController: MagicMorphController;
  renderer: StageRenderer;
  layersPanel: FlipCelLayersPanel;
  switchTool: (tool: ToolId) => void;
  requestRedraw: () => void;
  fitStageInView: (immediate: boolean) => void;
  closeFunctionsPanelHidden: () => void;
  closeSettingsPanel: () => void;
  closeFilePanel: () => void;
  clearOffset?: () => void;
  audioPlayback: AudioPlayback;
}

export class TimelineSession {
  private readonly deps: TimelineSessionDeps;
  /** Autosave captured at session start (before the blank launch doc overwrites IDB). */
  private sessionAutosaveCandidate: SerializedDocument | null = null;
  /** Wall-clock anchor for drift-free playback. */
  private playbackClock: {
    startMs: number;
    startFrame: number;
    fps: number;
    duration: number;
    lastIntegerFrame: number;
    loopIndex: number;
  } | null = null;
  /** Last timestamp a sub-frame LT-off repaint was queued (for 60 Hz cap). */
  private lastSubFramePaintMs = 0;

  constructor(deps: TimelineSessionDeps) {
    this.deps = deps;
  }

  /** Read IndexedDB autosave once at launch for "Restore previous file". */
  async captureSessionAutosaveCandidate(): Promise<void> {
    try {
      this.sessionAutosaveCandidate = await loadAutosave();
    } catch (error) {
      console.error("Failed to read autosave for restore:", error);
      this.sessionAutosaveCandidate = null;
    }
  }

  hasSessionAutosaveCandidate(): boolean {
    return this.sessionAutosaveCandidate !== null;
  }

  /** Advance the animation playhead during playback (driven by the frame loop). */
  stepPlayback(nowMs: number): void {
    const { documentManager, requestRedraw } = this.deps;
    if (!documentManager.isPlaying()) {
      this.playbackClock = null;
      this.lastSubFramePaintMs = 0;
      documentManager.previewPlayback(null);
      return;
    }

    const fps = documentManager.getFrameRate();
    const duration = Math.max(1, documentManager.getDuration());
    const current = documentManager.getCurrentFrame();
    const stepped = documentManager.isRealTimeLockEnabled();

    // Anchor on playback start, or re-anchor if FPS/duration/playhead changed externally.
    if (
      !this.playbackClock ||
      this.playbackClock.fps !== fps ||
      this.playbackClock.duration !== duration ||
      this.playbackClock.lastIntegerFrame !== current
    ) {
      this.playbackClock = {
        startMs: nowMs,
        startFrame: current,
        fps,
        duration,
        lastIntegerFrame: current,
        loopIndex: 0,
      };
      this.lastSubFramePaintMs = nowMs;
      if (stepped) documentManager.previewPlayback(null);
      return;
    }

    const clock = this.playbackClock;
    const elapsedMs = Math.max(0, nowMs - clock.startMs);

    if (stepped) {
      // LT on: snap integer frames with 2ms lead-in so 60fps never skips a refresh on +/-1ms jitter.
      const totalFrames = Math.floor(((elapsedMs + PLAYBACK_SNAP_EPS_MS) * fps) / 1000);
      const raw = clock.startFrame + totalFrames;
      const next = raw % duration;
      const loopIndex = Math.floor(raw / duration);
      if (next === current && loopIndex === clock.loopIndex) {
        documentManager.previewPlayback(null);
        return;
      }
      const wrapped = loopIndex > clock.loopIndex;
      clock.lastIntegerFrame = next;
      clock.loopIndex = loopIndex;
      documentManager.gotoFrame(next, null);
      if (wrapped) this.syncAudio();
      requestRedraw();
      return;
    }

    // LT off: continuous fractional clock, capped at ~60 Hz between integer ticks.
    const exactFrames = (elapsedMs * fps) / 1000;
    const raw = clock.startFrame + exactFrames;
    const intRaw = Math.floor(raw);
    const next = intRaw % duration;
    const loopIndex = Math.floor(intRaw / duration);
    const frac = Math.min(raw - intRaw, 0.999);
    const sample = frac > 0 ? next + frac : null;

    if (next !== current || loopIndex !== clock.loopIndex) {
      const wrapped = loopIndex > clock.loopIndex;
      clock.lastIntegerFrame = next;
      clock.loopIndex = loopIndex;
      this.lastSubFramePaintMs = nowMs;
      documentManager.gotoFrame(next, sample);
      if (wrapped) this.syncAudio();
      requestRedraw();
      return;
    }

    if (nowMs - this.lastSubFramePaintMs < SUBFRAME_MIN_INTERVAL_MS) return;
    this.lastSubFramePaintMs = nowMs;
    documentManager.previewPlayback(next + frac);
    requestRedraw();
  }

  private audibleClips() {
    return this.deps.documentManager
      .getAudioClips()
      .filter((clip) => !clip.muted)
      .flatMap((clip) => {
        const decoded = assetCache.getAudio(clip.assetId);
        return decoded
          ? [{ buffer: decoded.buffer, startFrame: clip.startFrame }]
          : [];
      });
  }

  syncAudio(): void {
    const { documentManager, audioPlayback } = this.deps;
    if (!documentManager.isPlaying()) {
      audioPlayback.stop();
      return;
    }
    audioPlayback.start(
      this.audibleClips(),
      documentManager.getCurrentFrame(),
      documentManager.getFrameRate(),
    );
  }

  /** Scrub: hear the one-frame slice of every audible clip at the playhead. */
  previewAudio(): void {
    const { documentManager, audioPlayback } = this.deps;
    audioPlayback.preview(
      this.audibleClips(),
      documentManager.getCurrentFrame(),
      documentManager.getFrameRate(),
    );
  }

  /**
   * Move the playhead (optionally also activating a layer, when the click
   * landed on another row). Selections are always confirmed first so pending
   * transforms commit to the frame they were made on, and selection chrome
   * is cleared before the new frame loads.
   *
   * Frame-cell clicks (with `layerId`, without `navigateOnly`) mirror the
   * layers panel: switch to the select tool and select every item on the
   * active layer. Playhead scrub / jog / navigateOnly only moves the
   * playhead after confirming selection.
   */
  async onTimelineFrameSelect(
    frame: number,
    layerId?: string,
    options?: { navigateOnly?: boolean },
  ): Promise<void> {
    const {
      documentManager,
      selectionController,
      directSelectController,
      magicMoveController,
      magicMorphController,
      renderer,
      switchTool,
      requestRedraw,
      closeFunctionsPanelHidden,
    } = this.deps;

    const navigateOnly = options?.navigateOnly === true;

    // Commit EMF overlays before the playhead moves so rebuilds don't drop edits.
    if (documentManager.isEditMultipleFrames()) {
      await this.commitLiveEdits();
    }

    const hasPendingSelection =
      selectionController.hasSelection() ||
      directSelectController.hasSelection() ||
      magicMoveController.hasSelection() ||
      magicMorphController.hasTransientUI();

    if (layerId) {
      if (layerId === STAGE_LAYER_ID) return;

      const state = layerStore.get();
      const isAlreadyActive = state.activeLayerId === layerId;
      const isSameFrame = documentManager.getCurrentFrame() === frame;

      if (
        !navigateOnly &&
        isAlreadyActive &&
        isSameFrame &&
        hasPendingSelection
      ) {
        selectionController.confirmAndClearSelection();
        directSelectController.confirmAndClearSelection();
        magicMoveController.deactivate();
        magicMorphController.deactivate();
        closeFunctionsPanelHidden();
        return;
      }
    }

    // Scrub/jog (navigateOnly): only confirm/clear when something is pending.
    // Re-doing this every tick made playhead scrub feel heavy on long timelines.
    // Full frame-cell clicks still always confirm + commit.
    if (!navigateOnly || hasPendingSelection) {
      selectionController.confirmAndClearSelection();
      directSelectController.confirmAndClearSelection();
      magicMoveController.deactivate();
      magicMorphController.deactivate();
      closeFunctionsPanelHidden();
      await this.commitLiveEdits();
    }

    if (layerId && layerId !== layerStore.get().activeLayerId) {
      if (renderer.setActiveLayer(layerId)) {
        stageSelectedStore.set(false);
        layerStore.update((s) => ({ ...s, activeLayerId: layerId }));
      }
    }

    const prevFrame = documentManager.getCurrentFrame();
    documentManager.gotoFrame(frame);
    if (!documentManager.isPlaying() && documentManager.getCurrentFrame() !== prevFrame) {
      this.previewAudio();
    }

    if (layerId && !navigateOnly) {
      if (toolStore.get() !== "select") {
        switchTool("select");
      }
      selectionController.selectAll("active");
    }

    requestRedraw();
  }

  timelineTargetLayerId(): string | null {
    const active = layerStore.get().activeLayerId;
    if (active !== STAGE_LAYER_ID) return active;
    return this.deps.renderer.getActiveLayerId();
  }

  /** Pull live stage edits into the document model without a history entry. */
  async commitLiveEdits(): Promise<void> {
    this.deps.documentManager.syncFromLayerStore(layerStore.get());
    this.deps.documentManager.commitDirtyLayerContent();
  }

  async onKeyframeAdd(blank: boolean): Promise<void> {
    const { documentManager, historyManager, requestRedraw } = this.deps;
    const layerId = this.timelineTargetLayerId();
    if (!layerId) return;
    // Commit live edits first so a copied keyframe captures what's on screen.
    await this.commitLiveEdits();
    if (documentManager.addKeyframe(layerId, documentManager.getCurrentFrame(), blank)) {
      historyManager.snapshot();
      requestRedraw();
    }
  }

  async onKeyframeHoldToggle(layerId: string, frame: number): Promise<void> {
    const { documentManager, historyManager, requestRedraw } = this.deps;
    if (layerStore.get().layers.some((l) => l.id === layerId && l.locked)) {
      return;
    }
    // Commit live edits first so extending a hold doesn't clobber an
    // in-progress drawing on the tapped span.
    await this.commitLiveEdits();
    if (documentManager.toggleKeyframeHold(layerId, frame)) {
      historyManager.snapshot();
      requestRedraw();
    }
  }

  async onKeyframeHoldResize(
    layerId: string,
    keyframeStart: number,
    newHoldUntil: number,
  ): Promise<void> {
    const { documentManager, historyManager, requestRedraw } = this.deps;
    if (layerStore.get().layers.some((l) => l.id === layerId && l.locked)) {
      return;
    }
    await this.commitLiveEdits();
    if (documentManager.resizeKeyframeHoldRipple(layerId, keyframeStart, newHoldUntil)) {
      historyManager.snapshot("Resize hold");
      requestRedraw();
    }
  }

  async onKeyframesHoldDelta(
    targets: ReadonlyArray<{ layerId: string; frame: number }>,
    delta: number,
  ): Promise<void> {
    const { documentManager, historyManager, layersPanel, requestRedraw } = this.deps;
    const lockedIds = new Set(
      layerStore.get().layers.filter((l) => l.locked).map((l) => l.id),
    );
    const unlocked = targets.filter((t) => !lockedIds.has(t.layerId));
    if (unlocked.length === 0 || delta === 0) return;
    await this.commitLiveEdits();
    const updated = documentManager.resizeKeyframesHoldDelta(unlocked, delta);
    if (updated) {
      layersPanel.setSelectedCels(updated);
      historyManager.snapshot("Resize hold");
      requestRedraw();
    }
  }

  onKeyframeTweenSet(layerId: string, frame: number, tween: KeyframeTween | null): void {
    const { documentManager, historyManager, requestRedraw } = this.deps;
    if (layerStore.get().layers.some((l) => l.id === layerId && l.locked)) return;
    // Commit a live pose first so a mid-tween edit is keyed before the ease changes.
    const committed = documentManager.commitDirtyLayerContent();
    const tweened = documentManager.setKeyframeTween(layerId, frame, tween);
    if (!committed && !tweened) return;
    historyManager.snapshot();
    requestRedraw();
  }

  onTagAdd(start: number, end: number): void {
    const { documentManager, historyManager } = this.deps;
    if (documentManager.addFrameTag(start, end)) {
      historyManager.snapshot("Tag frames");
    }
  }

  onTagRename(id: string, name: string): void {
    const { documentManager, historyManager } = this.deps;
    if (documentManager.renameFrameTag(id, name)) {
      historyManager.snapshot("Rename tag");
    }
  }

  onTagRemove(id: string): void {
    const { documentManager, historyManager } = this.deps;
    if (documentManager.removeFrameTag(id)) {
      historyManager.snapshot("Delete tag");
    }
  }

  onTagResize(id: string, start: number, end: number): void {
    const { documentManager, historyManager } = this.deps;
    if (documentManager.resizeFrameTag(id, start, end)) {
      historyManager.snapshot("Resize tag");
    }
  }

  onTagModeChange(id: string, mode: SymbolPlayMode): void {
    const { documentManager, historyManager, requestRedraw } = this.deps;
    if (!documentManager.setFrameTagMode(id, mode)) return;
    historyManager.snapshot("Tag animation");
    requestRedraw();
  }

  onGotoMarkerSet(layerId: string, frame: number, target: GotoTarget | null): void {
    const { documentManager, historyManager, requestRedraw } = this.deps;
    if (layerStore.get().layers.some((l) => l.id === layerId && l.locked)) return;
    const committed = documentManager.commitDirtyLayerContent();
    const marked = documentManager.setGotoMarker(layerId, frame, target);
    if (!committed && !marked) return;
    historyManager.snapshot("Goto marker");
    requestRedraw();
  }

  /** Delete a frame range; without one, the playhead frame on the active layer. */
  async onKeyframeRemove(range?: FrameRangeDetail): Promise<void> {
    const {
      documentManager,
      historyManager,
      selectionController,
      directSelectController,
      requestRedraw,
    } = this.deps;
    const fallbackLayerId = this.timelineTargetLayerId();
    const targets = this.frameActionTargets(
      range?.layerIds,
      range?.layerId ?? fallbackLayerId ?? undefined,
    );
    if (targets.length === 0) return;
    selectionController.clearSelection();
    directSelectController.clearSelection();
    this.deps.magicMoveController.deactivate();
    this.deps.magicMorphController.deactivate();
    await this.commitLiveEdits();
    if (documentManager.isEditMultipleFrames()) {
      documentManager.setEditMultipleFrames(false);
    }
    const frame = documentManager.getCurrentFrame();
    const start = range?.start ?? frame;
    const end = range?.end ?? frame;
    let changed = false;
    for (const id of targets) {
      if (documentManager.removeFrameRange(id, start, end)) {
        changed = true;
      }
    }
    if (changed) {
      historyManager.snapshot();
      requestRedraw();
    }
  }

  frameActionTargets(
    layerIds: string[] | undefined,
    layerId: string | undefined,
  ): string[] {
    const locked = new Set(
      layerStore
        .get()
        .layers.filter((l) => l.locked)
        .map((l) => l.id),
    );
    const ids =
      layerIds && layerIds.length > 0
        ? layerIds
        : layerId
          ? [layerId]
          : [];
    return ids.filter((id) => {
      if (locked.has(id)) return false;
      const layer = layerStore.get().layers.find((l) => l.id === id);
      return layer?.kind !== "audio";
    });
  }

  async onFramesMove(
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
    delta: number,
  ): Promise<void> {
    const {
      documentManager,
      historyManager,
      layersPanel,
      selectionController,
      directSelectController,
      requestRedraw,
    } = this.deps;
    const targets = this.frameActionTargets(layerIds, layerId);
    if (targets.length === 0) return;
    // Commit live edits first so an in-progress drawing travels with its frame.
    await this.commitLiveEdits();
    if (documentManager.isEditMultipleFrames()) {
      documentManager.setEditMultipleFrames(false);
    }
    selectionController.clearSelection();
    directSelectController.clearSelection();
    let changed = false;
    for (const id of targets) {
      if (documentManager.moveFrameRange(id, start, end, delta)) {
        changed = true;
      }
    }
    if (changed) {
      const last = Math.max(0, documentManager.getDuration() - 1);
      const destStart = Math.max(0, Math.min(last, start + delta));
      const destEnd = Math.max(destStart, Math.min(last, end + delta));
      layersPanel.setFrameSelection(
        { layerIds: targets, start: destStart, end: destEnd },
        { openActions: false },
      );
      historyManager.snapshot();
      requestRedraw();
    }
  }

  async onFramesDuplicate(
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
  ): Promise<void> {
    const { documentManager, historyManager, layersPanel, requestRedraw } = this.deps;
    const targets = this.frameActionTargets(layerIds, layerId);
    if (targets.length === 0) return;
    await this.commitLiveEdits();
    if (documentManager.isEditMultipleFrames()) {
      documentManager.setEditMultipleFrames(false);
    }
    let changed = false;
    let destStart: number | null = null;
    let destEnd: number | null = null;
    for (const id of targets) {
      const result = documentManager.duplicateFrameRange(id, start, end);
      if (!result) continue;
      changed = true;
      destStart = result.start;
      destEnd = result.end;
    }
    if (!changed || destStart === null || destEnd === null) return;
    layersPanel.setFrameSelection({
      layerIds: targets,
      start: destStart,
      end: destEnd,
    });
    historyManager.snapshot();
    requestRedraw();
  }

  async onFramesDuplicateDragStart(
    _layerIds: string[] | undefined,
    _layerId: string | undefined,
    _start: number,
    _end: number,
  ): Promise<void> {
    await this.commitLiveEdits();
  }

  async onFramesMoveDragStart(
    _layerIds: string[] | undefined,
    _layerId: string | undefined,
    _start: number,
    _end: number,
  ): Promise<void> {
    await this.commitLiveEdits();
  }

  async onFramesDuplicateDragEnd(
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
    delta: number,
  ): Promise<void> {
    const { documentManager, historyManager, layersPanel, requestRedraw } = this.deps;
    const targets = this.frameActionTargets(layerIds, layerId);
    if (targets.length === 0) return;
    await this.commitLiveEdits();
    if (documentManager.isEditMultipleFrames()) {
      documentManager.setEditMultipleFrames(false);
    }
    if (delta === 0) {
      this.onFramesDuplicate(layerIds, layerId, start, end);
      return;
    }
    const destStart = start + delta;
    let changed = false;
    let resultStart: number | null = null;
    let resultEnd: number | null = null;
    for (const id of targets) {
      const result = documentManager.duplicateFrameRange(
        id,
        start,
        end,
        destStart,
      );
      if (!result) continue;
      changed = true;
      resultStart = result.start;
      resultEnd = result.end;
    }
    if (!changed || resultStart === null || resultEnd === null) return;
    layersPanel.setFrameSelection({
      layerIds: targets,
      start: resultStart,
      end: resultEnd,
    });
    historyManager.snapshot();
    requestRedraw();
  }

  async onFramesReverse(
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
  ): Promise<void> {
    const { documentManager, historyManager, requestRedraw } = this.deps;
    const targets = this.frameActionTargets(layerIds, layerId);
    if (targets.length === 0) return;
    await this.commitLiveEdits();
    if (documentManager.isEditMultipleFrames()) {
      documentManager.setEditMultipleFrames(false);
    }
    let changed = false;
    for (const id of targets) {
      if (documentManager.reverseFrameRange(id, start, end)) {
        changed = true;
      }
    }
    if (changed) {
      historyManager.snapshot();
      requestRedraw();
    }
  }

  /**
   * Flash-style Edit Multiple Frames: show range contents on stage for
   * select/transform/recolor. New drawing still targets the playhead.
   */
  async onEditMultipleFramesToggle(
    enabled: boolean,
    layerIds: string[] | undefined,
    layerId: string | undefined,
    start: number,
    end: number,
  ): Promise<void> {
    const { documentManager, selectionController, directSelectController, requestRedraw } =
      this.deps;
    await this.commitLiveEdits();
    selectionController.clearSelection();
    directSelectController.clearSelection();
    this.deps.clearOffset?.();

    if (!enabled) {
      documentManager.setEditMultipleFrames(false);
      requestRedraw();
      return;
    }

    const targets = this.frameActionTargets(layerIds, layerId);
    if (targets.length === 0) return;
    documentManager.setEditMultipleFrames(true, {
      layerIds: targets,
      start,
      end,
    });
    requestRedraw();
  }

  async onOnionToggle(): Promise<void> {
    const { documentManager, requestRedraw } = this.deps;
    // Commit live edits first so the ghosts compare against what's on screen.
    await this.commitLiveEdits();
    documentManager.setOnionSkin(!documentManager.isOnionSkinEnabled());
    requestRedraw();
  }

  async onPlayToggle(): Promise<void> {
    const {
      documentManager,
      selectionController,
      directSelectController,
      requestRedraw,
      closeFunctionsPanelHidden,
    } = this.deps;
    const playing = !documentManager.isPlaying();
    if (playing) {
      // Confirm pending transforms, then drop selection UI for clean playback.
      selectionController.confirmAndClearSelection();
      directSelectController.confirmAndClearSelection();
      this.deps.clearOffset?.();
      this.deps.magicMoveController.deactivate();
      this.deps.magicMorphController.deactivate();
      await this.commitLiveEdits();
      closeFunctionsPanelHidden();
      this.playbackClock = null;
      this.lastSubFramePaintMs = 0;
    }
    documentManager.setPlaying(playing);
    this.syncAudio();
    requestRedraw();
  }

  // ============================================================
  // Document Export / Open / New
  // ============================================================

  serializeDocument(): SerializedDocument {
    return {
      ...this.deps.documentManager.serialize(stageStore.get()),
      name: documentNameStore.get(),
    };
  }

  async onDocSave(): Promise<void> {
    // Commit any live Paper edits into the document model first.
    await this.commitLiveEdits();
    const doc = this.serializeDocument();
    downloadDocument(doc, downloadDocumentName(documentNameStore.get()));
    void saveAutosave(doc).catch((err) => {
      console.error("Save restore slot failed:", err);
    });
  }

  async onDocOpen(): Promise<boolean> {
    const { historyManager, requestRedraw } = this.deps;
    try {
      const picked = await pickDocumentFile();
      if (!picked) return false;
      this.applyLoadedDocument(picked.doc);
      documentNameStore.set(picked.doc.name ?? picked.filename);
      historyManager.clear();
      historyManager.snapshot();
      requestRedraw();
      return true;
    } catch (error) {
      console.error("Failed to open document:", error);
      alert(`Could not open file: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /** Restore the autosave snapshot from before this session's blank launch doc. */
  async restoreAutosaveDocument(): Promise<boolean> {
    const { historyManager, requestRedraw } = this.deps;
    const doc = this.sessionAutosaveCandidate;
    if (!doc) return false;
    try {
      this.applyLoadedDocument(doc);
      documentNameStore.set(doc.name ?? "Previous file");
      this.sessionAutosaveCandidate = null;
      historyManager.clear();
      historyManager.snapshot();
      requestRedraw();
      return true;
    } catch (error) {
      console.error("Failed to restore autosave:", error);
      alert(
        `Could not restore previous file: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  /** Start a blank document. Returns false if the user cancels. */
  async onDocNew(): Promise<boolean> {
    const { historyManager, requestRedraw } = this.deps;
    if (!confirm("Start a new document? Unsaved changes will be lost.")) return false;
    // Keep the current doc available for startup "Restore previous file".
    await this.commitLiveEdits();
    this.sessionAutosaveCandidate = this.serializeDocument();
    this.applyLoadedDocument(createBlankSerializedDocument());
    documentNameStore.set(DEFAULT_DOCUMENT_NAME);
    historyManager.clear();
    historyManager.snapshot();
    requestRedraw();
    return true;
  }

  /** Load a bundled demo document from the welcome panel. */
  loadExampleDocument(id: string): void {
    const example = EXAMPLE_DOCUMENTS.find((item) => item.id === id);
    if (!example) return;
    const { historyManager, requestRedraw } = this.deps;
    this.applyLoadedDocument(example.document);
    documentNameStore.set(example.label);
    historyManager.clear();
    historyManager.snapshot();
    requestRedraw();
  }

  /** Swap in a document (from file or autosave) and reset editor state. */
  applyLoadedDocument(doc: SerializedDocument): void {
    const {
      selectionController,
      directSelectController,
      documentManager,
      fitStageInView,
      requestRedraw,
      closeFunctionsPanelHidden,
      closeSettingsPanel,
      closeFilePanel,
    } = this.deps;

    selectionController.discardSelection();
    directSelectController.clearSelection();
    this.deps.magicMoveController.deactivate();
    this.deps.magicMorphController.deactivate();
    closeFunctionsPanelHidden();
    closeSettingsPanel();
    closeFilePanel();

    stageStore.set({ ...doc.stage });
    documentManager.loadSerialized(doc);
    this.primeDocumentAssets();
    fitStageInView(true);
    requestRedraw();
  }

  primeDocumentAssets(): void {
    const { documentManager } = this.deps;
    const refs: Array<{ id: string; kind: "image" | "audio" }> = [];
    const seen = new Set<string>();
    for (const track of documentManager.getAudioClips()) {
      if (seen.has(track.assetId)) continue;
      seen.add(track.assetId);
      refs.push({ id: track.assetId, kind: "audio" });
    }
    for (const id of documentManager.getReferencedAssetIds()) {
      if (seen.has(id)) continue;
      seen.add(id);
      refs.push({ id, kind: "image" });
    }
    void assetCache.prime(refs);
  }
}
