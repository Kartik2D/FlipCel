import { html, nothing, type TemplateResult } from "lit";
import type { FrameTag } from "../../../document/document";
import { TWEEN_EASE_LABEL } from "../../../document/keyframes";
import { isSymbolPlayMode, type SymbolPlayMode } from "../../../document/symbols";
import { phosphorIcon } from "../../icons/phosphor";
import type {
  ActiveMenu,
  LayersFrameSelection,
  ResizableSpan,
  TimelineSpanKeyframe,
} from "./types";

export interface ContextToolbarCallbacks {
  onAddLayerClick(): void;
  onAddLayerMenuOpen(trigger: HTMLElement): void;
  onKeyframeAdd(blank: boolean): void;
  onEmfToggle(): void;
  onTimelineMenuOpen(trigger: HTMLElement): void;
  // Selection mode
  onHoldStep(delta: number): void;
  onHoldScrubDown(e: PointerEvent): void;
  onDuplicate(): void;
  onReverse(): void;
  onAutoMorph(anchor: HTMLElement): void;
  onDeleteSelection(): void;
  onFrameOverflowOpen(trigger: HTMLElement): void;
  onClearSelection(): void;
  // Symbol cel actions
  onTweenClick(layerId: string, frame: number, trigger: HTMLElement): void;
  onGotoClick(layerId: string, frame: number, trigger: HTMLElement): void;
  // Tag inspector mode
  onTagNameInput(value: string): void;
  onTagNameKeydown(tagId: string, e: KeyboardEvent): void;
  onTagNameCommit(tagId: string): void;
  onTagModeChange(tagId: string, mode: SymbolPlayMode): void;
  onTagDelete(tagId: string): void;
  onTagClose(): void;
}

function tagModeLabel(mode: SymbolPlayMode | undefined): string {
  if (mode === "once") return "Once";
  if (mode === "single") return "Single";
  return "Loop";
}

/**
 * Docked context-aware top toolbar above the timeline.
 * Replaces intrusive floating popovers with a calm, zero-overlap strip:
 * - Left slot (above layer column): Add Layer (+ ▾)
 * - Right slot (above timeline): Tag Inspector | Cel/Range Actions | Default Controls
 */
export function renderContextToolbar(params: {
  emfOn: boolean;
  activeMenu: ActiveMenu | null;
  selection: LayersFrameSelection | null;
  resizableSpan: ResizableSpan | null;
  holdStepperLabel: string | null;
  canShortenHold: boolean;
  isSymbolSelection: boolean;
  coveringTween?: TimelineSpanKeyframe["tween"];
  gotoMarkerLabel?: string;
  selectedTag: FrameTag | null;
  selectedTagName: string;
  cb: ContextToolbarCallbacks;
}): TemplateResult {
  const {
    emfOn,
    activeMenu,
    selection,
    resizableSpan,
    holdStepperLabel,
    canShortenHold,
    isSymbolSelection,
    coveringTween,
    gotoMarkerLabel,
    selectedTag,
    selectedTagName,
    cb,
  } = params;

  const rightContent = selectedTag
    ? renderTagContextStrip(selectedTag, selectedTagName, cb)
    : selection
      ? renderSelectionContextStrip({
          selection,
          resizableSpan,
          holdStepperLabel,
          canShortenHold,
          isSymbolSelection,
          coveringTween,
          gotoMarkerLabel,
          activeMenu,
          cb,
        })
      : renderDefaultTimelineStrip(emfOn, activeMenu, cb);

  return html`
    <div class="tl-context-bar" data-interactive>
      <div class="tl-context-left">
        <div class="layer-add-split" data-popover-trigger>
          <button
            type="button"
            class="layer-add-main"
            data-help="layers.add"
            title="Add vector layer"
            aria-label="Add layer"
            @click=${() => cb.onAddLayerClick()}
          >${phosphorIcon("plus", 12)}</button>
          <button
            type="button"
            class="layer-add-caret ${activeMenu?.kind === "add-layer" ? "on" : ""}"
            title="More layer types (Audio, Image)"
            aria-label="More layer types"
            aria-expanded=${activeMenu?.kind === "add-layer" ? "true" : "false"}
            @click=${(e: Event) => {
              e.stopPropagation();
              cb.onAddLayerMenuOpen(e.currentTarget as HTMLElement);
            }}
          >${phosphorIcon("caret-down", 9)}</button>
        </div>
        <span class="tl-bar-sep" aria-hidden="true"></span>
        <div class="tl-strip-group">
          <button
            type="button"
            class="tl-bar-btn"
            data-help="timeline.keyframe"
            title="Insert keyframe at playhead"
            aria-label="Insert keyframe"
            @click=${() => cb.onKeyframeAdd(false)}
          >${phosphorIcon("keyframe-add", 14)}<span>Key</span></button>
          <button
            type="button"
            class="tl-bar-btn"
            data-help="timeline.blank"
            title="Insert blank keyframe at playhead"
            aria-label="Insert blank keyframe"
            @click=${() => cb.onKeyframeAdd(true)}
          >${phosphorIcon("keyframe-blank", 14)}<span>Blank</span></button>
        </div>
      </div>
      <div class="tl-context-right">
        ${rightContent}
      </div>
    </div>
  `;
}

function renderDefaultTimelineStrip(
  emfOn: boolean,
  activeMenu: ActiveMenu | null,
  cb: ContextToolbarCallbacks,
): TemplateResult {
  return html`
    <div class="tl-strip-group">
      <button
        type="button"
        class="tl-bar-btn ${emfOn ? "on" : ""}"
        data-help="timeline.emf"
        title="Edit Multiple Frames"
        aria-label="Edit multiple frames"
        @click=${() => cb.onEmfToggle()}
      >${phosphorIcon("edit-multiple-frames", 14)}<span>EMF</span></button>
    </div>
    <div class="tl-strip-group">
      <button
        type="button"
        class="tl-bar-btn icon-only ${activeMenu?.kind === "timeline-options" ? "on" : ""}"
        data-popover-trigger
        title="Timeline options (Auto Hold, Create Tag, Clear)"
        aria-label="Timeline options"
        @click=${(e: Event) => {
          e.stopPropagation();
          cb.onTimelineMenuOpen(e.currentTarget as HTMLElement);
        }}
      >${phosphorIcon("dots-three", 14)}</button>
    </div>
  `;
}

function renderSelectionContextStrip(params: {
  selection: LayersFrameSelection;
  resizableSpan: ResizableSpan | null;
  holdStepperLabel: string | null;
  canShortenHold: boolean;
  isSymbolSelection: boolean;
  coveringTween?: TimelineSpanKeyframe["tween"];
  gotoMarkerLabel?: string;
  activeMenu: ActiveMenu | null;
  cb: ContextToolbarCallbacks;
}): TemplateResult {
  const {
    selection,
    resizableSpan,
    holdStepperLabel,
    canShortenHold,
    isSymbolSelection,
    coveringTween,
    gotoMarkerLabel,
    activeMenu,
    cb,
  } = params;

  const len = selection.end - selection.start + 1;

  return html`
    <div class="tl-strip-group">
      ${holdStepperLabel !== null
        ? html`
            <div
              class="hold-stepper"
              title="Hold length for selected frames (drag to scrub, or press [ / ])"
            >
              <button
                type="button"
                class="hold-stepper-btn"
                aria-label="Shorten hold by 1 frame"
                ?disabled=${!canShortenHold}
                @click=${() => cb.onHoldStep(-1)}
              >−</button>
              <span
                class="hold-stepper-val"
                @pointerdown=${(e: PointerEvent) => cb.onHoldScrubDown(e)}
              >${holdStepperLabel}</span>
              <button
                type="button"
                class="hold-stepper-btn"
                aria-label="Extend hold by 1 frame"
                @click=${() => cb.onHoldStep(1)}
              >+</button>
            </div>
          `
        : nothing}

      <button
        type="button"
        class="tl-bar-btn"
        title="Duplicate selected frames (or Alt+Drag)"
        @click=${() => cb.onDuplicate()}
      >Duplicate</button>

      ${isSymbolSelection
        ? html`
            <button
              type="button"
              class="tl-bar-btn ${coveringTween ? "on" : ""}"
              data-popover-trigger
              title=${coveringTween ? `Tween · ${TWEEN_EASE_LABEL[coveringTween.ease]}` : "Enable tween"}
              @click=${(e: Event) =>
                cb.onTweenClick(selection.anchorLayerId, selection.start, e.currentTarget as HTMLElement)}
            >Tween</button>
            <button
              type="button"
              class="tl-bar-btn ${gotoMarkerLabel ? "on" : ""}"
              data-popover-trigger
              title=${gotoMarkerLabel ? `Goto ${gotoMarkerLabel}` : "Add goto marker"}
              @click=${(e: Event) =>
                cb.onGotoClick(selection.anchorLayerId, selection.start, e.currentTarget as HTMLElement)}
            >Goto</button>
          `
        : len > 1
          ? html`
              <button
                type="button"
                class="tl-bar-btn"
                title="Auto morph holds toward next drawing"
                @click=${(e: Event) => cb.onAutoMorph(e.currentTarget as HTMLElement)}
              >Morph</button>
              ${!resizableSpan
                ? html`<button
                    type="button"
                    class="tl-bar-btn"
                    title="Reverse frame order"
                    @click=${() => cb.onReverse()}
                  >Reverse</button>`
                : nothing}
            `
          : nothing}

      <button
        type="button"
        class="tl-bar-btn icon-only negative"
        title="Delete selected frames"
        aria-label="Delete selected frames"
        @click=${() => cb.onDeleteSelection()}
      >${phosphorIcon("trash", 14)}</button>
    </div>
    <div class="tl-strip-group">
      <button
        type="button"
        class="tl-bar-btn icon-only ${activeMenu?.kind === "frame-overflow" ? "on" : ""}"
        data-popover-trigger
        title="More actions (Reverse, Create Tag, EMF, To Symbol)"
        aria-label="More frame actions"
        @click=${(e: Event) => {
          e.stopPropagation();
          cb.onFrameOverflowOpen(e.currentTarget as HTMLElement);
        }}
      >${phosphorIcon("dots-three", 14)}</button>
      <button
        type="button"
        class="tl-bar-btn icon-only"
        title="Clear selection"
        aria-label="Clear selection"
        @click=${() => cb.onClearSelection()}
      >${phosphorIcon("x", 12)}</button>
    </div>
  `;
}

function renderTagContextStrip(
  tag: FrameTag,
  tagName: string,
  cb: ContextToolbarCallbacks,
): TemplateResult {
  return html`
    <div class="tl-strip-group">
      <input
        type="text"
        class="tag-action-name"
        data-tag-edit=${tag.id}
        .value=${tagName}
        aria-label="Tag name"
        @input=${(e: Event) => cb.onTagNameInput((e.target as HTMLInputElement).value)}
        @keydown=${(e: KeyboardEvent) => cb.onTagNameKeydown(tag.id, e)}
        @blur=${() => cb.onTagNameCommit(tag.id)}
      />
      <flipcel-dropdown
        compact
        aria-label="Animation type"
        .value=${tag.mode ?? "loop"}
        .options=${(["loop", "once", "single"] as const).map((mode) => ({
          value: mode,
          label: tagModeLabel(mode),
        }))}
        @change=${(e: CustomEvent<{ value: string }>) => {
          const mode = e.detail.value;
          if (!isSymbolPlayMode(mode)) return;
          cb.onTagModeChange(tag.id, mode);
        }}
      ></flipcel-dropdown>
      <button
        type="button"
        class="tl-bar-btn icon-only negative"
        title="Delete tag"
        aria-label="Delete tag"
        @click=${() => cb.onTagDelete(tag.id)}
      >${phosphorIcon("trash", 14)}</button>
    </div>
    <div class="tl-strip-group">
      <button
        type="button"
        class="tl-bar-btn icon-only"
        title="Done editing tag"
        aria-label="Close tag editor"
        @click=${() => cb.onTagClose()}
      >${phosphorIcon("x", 12)}</button>
    </div>
  `;
}
