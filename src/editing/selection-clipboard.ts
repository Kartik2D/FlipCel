/**
 * In-app clipboard for select-tool copy/paste.
 * Stores encoded v4 content strings (world coordinates) so paste works
 * across layers, frames and symbol edits.
 */
import { Store } from "../state";
import type { StageRenderer } from "../render/stage-renderer";
import { VectorLayer } from "../vector/kernel";
import { decodeContent, encodeLayerContent, type PlacedInstance } from "../vector/content";
import { newInstanceId } from "../document/symbols";

let clipboard: string[] = [];

/** True when the in-app selection clipboard has content. */
export const selectionClipboardStore = new Store(false);

export function hasSelectionClipboard(): boolean {
  return clipboard.length > 0;
}

export function getSelectionClipboard(): readonly string[] {
  return clipboard;
}

/** Copy the renderer's floating selection (shapes + instances). */
export function setSelectionClipboardFromSelection(renderer: StageRenderer): boolean {
  const parts = renderer.selectionSnapshot();
  const jsons: string[] = [];
  for (const part of parts) {
    const json = encodeLayerContent(part.art, part.instances);
    part.art.free();
    if (json) jsons.push(json);
  }
  if (jsons.length === 0) return false;
  clipboard = jsons;
  selectionClipboardStore.set(true);
  return true;
}

/**
 * Float the clipboard content as a new selection on `layerId`.
 * Returns false when the clipboard is empty.
 */
export function pasteClipboardOntoLayer(
  renderer: StageRenderer,
  layerId: string,
  placeSymbol?: (inst: PlacedInstance) => string | null,
): boolean {
  if (clipboard.length === 0) return false;
  let any = false;
  for (const json of clipboard) {
    const content = decodeContent(json);
    const instances = content.instances.map((i) => ({ ...i, iid: newInstanceId() }));
    const art = content.map.length > 0 ? VectorLayer.fromBytes(content.map) : new VectorLayer();
    if (!art.isEmpty()) {
      renderer.liftContent(layerId, art, placeSymbol ? [] : instances);
      any = true;
    } else {
      art.free();
    }
    if (placeSymbol) {
      for (const inst of instances) {
        const id = placeSymbol(inst);
        if (!id) continue;
        renderer.liftContent(id, new VectorLayer(), [inst]);
        any = true;
      }
    } else if (art.isEmpty() && instances.length > 0) {
      renderer.liftContent(layerId, new VectorLayer(), instances);
      any = true;
    }
  }
  return any;
}

export function clearSelectionClipboard(): void {
  clipboard = [];
  selectionClipboardStore.set(false);
}
