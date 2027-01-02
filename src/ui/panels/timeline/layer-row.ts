import { html, nothing, type TemplateResult } from "lit";
import type { LayerKind } from "../../../state";
import { phosphorIcon } from "../../icons/phosphor";

export interface LayerRowItem {
  id: string;
  name: string;
  kind?: LayerKind;
  visible: boolean;
  locked?: boolean;
  fxCount?: number;
  symbolId?: string;
}

export interface LayerRowCallbacks {
  onSelect(layerId: string): void;
  onRowDown(index: number, e: PointerEvent): void;
  onRowMove(e: PointerEvent): void;
  onRowUp(e: PointerEvent): void;
  onRowCancel(): void;
  onContextMenu(layerId: string, e: MouseEvent): void;
  onStartRename(layerId: string, name: string, e: Event): void;
  onRenameInput(value: string): void;
  onRenameKeydown(layerId: string, e: KeyboardEvent): void;
  onRenameCommit(layerId: string): void;
  onToggleLock(layerId: string, e: Event): void;
  onToggleVisibility(layerId: string, e: Event): void;
  onOpenFx(layerId: string, e: Event): void;
  onSetImage(layerId: string, e: Event): void;
  onRelink(layerId: string, assetId: string, kind: LayerKind, e: Event): void;
  onOpenMenu(layerId: string, trigger: HTMLElement): void;
}

export function renderLayerRow(params: {
  layer: LayerRowItem;
  index: number;
  active: boolean;
  effectivelyVisible: boolean;
  editing: boolean;
  editingName: string;
  missingAssetId?: string;
  cb: LayerRowCallbacks;
}): TemplateResult {
  const {
    layer,
    index,
    active,
    effectivelyVisible,
    editing,
    editingName,
    missingAssetId,
    cb,
  } = params;

  return html`
    <div
      class="layer-item ${active ? "active" : ""} ${!effectivelyVisible ? "hidden" : ""} ${layer.locked ? "locked" : ""} ${layer.kind === "symbol" ? "symbol-layer" : ""}"
      data-layer-id=${layer.id}
      data-interactive
      @pointermove=${cb.onRowMove}
      @pointerup=${cb.onRowUp}
      @pointercancel=${cb.onRowCancel}
      @contextmenu=${(e: MouseEvent) => cb.onContextMenu(layer.id, e)}
      @click=${() => cb.onSelect(layer.id)}
    >
      <div
        class="layer-control layer-drag-handle"
        title="Drag to reorder"
        @pointerdown=${(e: PointerEvent) => cb.onRowDown(index, e)}
      >
        ${phosphorIcon("dots-six-vertical", 13)}
      </div>
      <div class="layer-name-cell">
        ${editing
          ? html`
              <input
                type="text"
                class="layer-name-input"
                data-layer-edit=${layer.id}
                .value=${editingName}
                aria-label="Layer name"
                @input=${(e: Event) =>
                  cb.onRenameInput((e.target as HTMLInputElement).value)}
                @keydown=${(e: KeyboardEvent) => cb.onRenameKeydown(layer.id, e)}
                @blur=${() => cb.onRenameCommit(layer.id)}
                @click=${(e: Event) => e.stopPropagation()}
                @pointerdown=${(e: Event) => e.stopPropagation()}
              />
            `
          : html`
              <span class="layer-name-read">
                ${layer.kind === "symbol"
                  ? html`<span class="symbol-badge" title="Symbol layer">${phosphorIcon("symbol", 13)}</span>`
                  : nothing}
                <span
                  class="layer-name"
                  title="Double-click to rename"
                  @dblclick=${(e: Event) => cb.onStartRename(layer.id, layer.name, e)}
                >${layer.name}</span>
              </span>
            `}
      </div>
      <div class="layer-row-controls">
        ${missingAssetId
          ? html`
              <button
                type="button"
                class="layer-control relink-btn"
                title="Relink missing file"
                aria-label="Relink missing file"
                @click=${(e: Event) =>
                  cb.onRelink(layer.id, missingAssetId, layer.kind ?? "regular", e)}
              >${phosphorIcon("link", 13)}</button>
            `
          : nothing}
        ${layer.kind === "image"
          ? html`
              <button
                type="button"
                class="layer-control"
                title="Set image for this frame"
                aria-label="Set image for this frame"
                @click=${(e: Event) => cb.onSetImage(layer.id, e)}
              >${phosphorIcon("image-plus", 13)}</button>
            `
          : nothing}
        ${layer.kind !== "audio" && (layer.fxCount ?? 0) > 0
          ? html`
              <button
                type="button"
                class="layer-control fx-btn has-fx"
                title=${`Layer FX (${layer.fxCount} active)`}
                aria-label="Layer FX"
                @click=${(e: Event) => cb.onOpenFx(layer.id, e)}
              >FX</button>
            `
          : nothing}
        <button
          type="button"
          class="layer-control lock-btn ${layer.locked ? "on" : ""}"
          data-help="layers.lock"
          aria-label=${layer.locked ? "Unlock layer" : "Lock layer"}
          @click=${(e: Event) => cb.onToggleLock(layer.id, e)}
        >${phosphorIcon(layer.locked ? "lock" : "lock-open", 13)}</button>
        <button
          type="button"
          class="layer-control visibility-btn ${!layer.visible ? "dim" : ""}"
          data-help="layers.visibility"
          aria-label=${layer.kind === "audio"
            ? layer.visible ? "Mute layer" : "Unmute layer"
            : layer.visible ? "Hide layer" : "Show layer"}
          @click=${(e: Event) => cb.onToggleVisibility(layer.id, e)}
        >${phosphorIcon(
          layer.kind === "audio"
            ? layer.visible ? "speaker-high" : "speaker-slash"
            : layer.visible ? "eye" : "eye-slash",
          13,
        )}</button>
        <button
          type="button"
          class="layer-control layer-menu-btn"
          data-popover-trigger
          title="Layer options"
          aria-label="Layer options"
          @click=${(e: Event) => {
            e.stopPropagation();
            cb.onOpenMenu(layer.id, e.currentTarget as HTMLElement);
          }}
        >${phosphorIcon("dots-three", 13)}</button>
      </div>
    </div>
  `;
}
