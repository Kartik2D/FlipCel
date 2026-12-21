import { html, css } from "lit";
import { customElement, state } from "lit/decorators.js";
import { PopupWindow } from "../primitives/popup-window";
import {
  anchorPanelBelowTrigger,
  raisePanelZIndex,
} from "../primitives/panel-anchor";
import {
  DEFAULT_BLENDER_IMPORT_OPTIONS,
  type BlenderProjectionImportOptions,
} from "../../import/blender-projection-import";
import { TWIPS_PER_PX } from "../../vector/kernel";

const pxToTwips = (px: number): number => Math.round(px * TWIPS_PER_PX);
const twipsToPx = (twips: number): number => twips / TWIPS_PER_PX;

export type { BlenderProjectionImportOptions };

export type BlenderImportDetail = {
  file: File;
  options: BlenderProjectionImportOptions;
};

/**
 * Options popup for importing a Blender 2D Vector Projection (.flipcel-proj.json).
 * Opened by dropping a .flipcel-proj.json file.
 */
@customElement("flipcel-blender-import-popup")
export class FlipCelBlenderImportPopup extends PopupWindow {
  static styles = css`
    ${PopupWindow.styles}

    :host {
      --panel-width: 290px;
      font-size: 12px;
    }

    .hint {
      margin: 0;
      color: var(--flipcel-text-secondary, #6b6b6b);
      font-weight: 500;
      line-height: 1.3;
      word-break: break-all;
    }

    .summary {
      margin: 0;
      padding: 6px 8px;
      border-radius: var(--flipcel-content-radius, 6px);
      background: var(--flipcel-surface-subtle, rgba(0, 0, 0, 0.05));
      color: var(--flipcel-text-primary, #222);
      font-size: 11px;
      line-height: 1.4;
    }

    .opt-row {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .field {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .field label {
      color: var(--flipcel-text-primary, #222);
      font-weight: 500;
    }

    .field input[type="number"] {
      width: 76px;
      padding: 4px 6px;
      border-radius: 5px;
      border: 1px solid var(--flipcel-border, rgba(0, 0, 0, 0.16));
      background: var(--flipcel-surface, #fff);
      color: var(--flipcel-text-primary, #222);
      font-size: 12px;
      text-align: right;
    }
  `;

  @state() private fileName = "";
  @state() private summary = "";
  @state() private importing = false;
  @state() private snapTolerancePx = twipsToPx(
    DEFAULT_BLENDER_IMPORT_OPTIONS.snapToleranceTwips,
  );
  @state() private simplifyTolerancePx = twipsToPx(
    DEFAULT_BLENDER_IMPORT_OPTIONS.simplifyToleranceTwips,
  );
  @state() private matchImportedCanvasSize =
    DEFAULT_BLENDER_IMPORT_OPTIONS.matchImportedCanvasSize;

  private file: File | null = null;

  async openForFile(file: File, anchor?: HTMLElement | null): Promise<void> {
    this.file = file;
    this.fileName = file.name;
    this.summary = "Reading file...";
    this.importing = false;
    this.style.display = "";
    await this.updateComplete;
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );

    if (anchor) {
      anchorPanelBelowTrigger(this, anchor);
    } else {
      const rect = this.getBoundingClientRect();
      const left = Math.max(8, (window.innerWidth - rect.width) / 2);
      const top = Math.max(8, (window.innerHeight - rect.height) / 2);
      this.style.left = `${Math.round(left)}px`;
      this.style.top = `${Math.round(top)}px`;
      this.style.right = "auto";
      this.style.bottom = "auto";
    }
    raisePanelZIndex(this);
    this.playShowAnimation();

    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as {
        version?: number;
        fps?: number;
        canvasTwips?: [number, number];
        palette?: unknown[];
        frames?: unknown[];
      };
      if (parsed.version !== 1 || !Array.isArray(parsed.frames)) {
        this.summary = "Invalid .flipcel-proj.json (expected version 1).";
      } else {
        const w = parsed.canvasTwips?.[0] ?? 0;
        const h = parsed.canvasTwips?.[1] ?? 0;
        const nFrames = parsed.frames.length;
        const nStrokes = parsed.frames.reduce(
          (n: number, fr) =>
            n +
            (Array.isArray((fr as { polylines?: unknown[] })?.polylines)
              ? (fr as { polylines: unknown[] }).polylines.length
              : 0),
          0,
        );
        const nColors = Array.isArray(parsed.palette) ? parsed.palette.length : 0;
        const fps = parsed.fps ?? 24;
        this.summary = `${nFrames} frame${nFrames === 1 ? "" : "s"} · ${Math.round(w / 20)}x${Math.round(h / 20)} px · ${nStrokes} stroke${nStrokes === 1 ? "" : "s"}${nStrokes === 0 ? " (no Line Art strokes in this file, re-export from Blender)" : ""} · ${nColors} material${nColors === 1 ? "" : "s"} · ${fps} fps`;
      }
    } catch {
      this.summary = "Could not parse JSON file.";
    }
  }

  private import() {
    if (this.importing || !this.file) return;
    this.importing = true;
    this.dispatchEvent(
      new CustomEvent<BlenderImportDetail>("blender-import", {
        detail: {
          file: this.file,
          options: {
            snapToleranceTwips: Math.max(0, pxToTwips(this.snapTolerancePx)),
            simplifyToleranceTwips: Math.max(
              0,
              pxToTwips(this.simplifyTolerancePx),
            ),
            matchImportedCanvasSize: this.matchImportedCanvasSize,
          },
        },
        bubbles: true,
        composed: true,
      }),
    );
  }

  importFinished() {
    this.importing = false;
    this.file = null;
    this.summary = "";
    this.hidePanel();
  }

  override hidePanel() {
    if (!this.importing) {
      this.file = null;
      this.summary = "";
    }
    super.hidePanel();
  }

  render() {
    return this.renderPopupBlock(html`
      <p class="hint">Import ${this.fileName || "Blender Projection"}</p>
      ${this.summary ? html`<p class="summary">${this.summary}</p>` : ""}
      <div class="opt-row" data-interactive>
        <div class="field">
          <label for="bp-snap">Snap Tolerance (px)</label>
          <input
            id="bp-snap"
            type="number"
            min="0"
            max="10"
            step="0.05"
            .value=${String(this.snapTolerancePx)}
            @input=${(e: Event) => {
              const v = Number((e.target as HTMLInputElement).value);
              if (Number.isFinite(v)) this.snapTolerancePx = v;
            }}
          />
        </div>
        <div class="field">
          <label for="bp-simplify">Simplify Tolerance (px)</label>
          <input
            id="bp-simplify"
            type="number"
            min="0"
            max="5"
            step="0.05"
            .value=${String(this.simplifyTolerancePx)}
            @input=${(e: Event) => {
              const v = Number((e.target as HTMLInputElement).value);
              if (Number.isFinite(v)) this.simplifyTolerancePx = v;
            }}
          />
        </div>
        <blocky-button
          flat
          stretch
          ?accent=${this.matchImportedCanvasSize}
          title="Resize FlipCel stage to match the exported Blender canvas"
          @click=${() => {
            this.matchImportedCanvasSize = !this.matchImportedCanvasSize;
          }}
          >Match Imported Canvas Size: ${this.matchImportedCanvasSize ? "On" : "Off"}</blocky-button
        >
        <blocky-button
          flat
          accent
          stretch
          ?disabled=${this.importing || !this.file}
          @click=${() => this.import()}
          >${this.importing ? "Importing..." : "Import"}</blocky-button
        >
      </div>
    `);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "flipcel-blender-import-popup": FlipCelBlenderImportPopup;
  }
}
