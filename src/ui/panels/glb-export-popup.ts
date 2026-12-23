import { html, css } from "lit";
import { customElement, state } from "lit/decorators.js";
import { PopupWindow } from "../primitives/popup-window";
import { timelineStore } from "../../document/document";
import type { GlbExportOptions } from "../../export/glb-export";

export type { GlbExportOptions };

/**
 * Options popup for glTF 2.0 binary (.glb) 3D vector mesh export (opened from File).
 */
@customElement("flipcel-glb-export-popup")
export class FlipCelGlbExportPopup extends PopupWindow {
  static styles = css`
    ${PopupWindow.styles}

    :host {
      --panel-width: 260px;
      font-size: 12px;
    }

    .hint {
      margin: 0;
      color: var(--flipcel-text-secondary, #6b6b6b);
      font-weight: 500;
      line-height: 1.3;
    }

    .opt-row {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .toggle-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .label {
      color: var(--flipcel-text-secondary, #6b6b6b);
      font-weight: 600;
      font-size: 11px;
      margin-bottom: 4px;
    }

    .field-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }

    .num-input {
      box-sizing: border-box;
      width: 100%;
      font: inherit;
      font-variant-numeric: tabular-nums;
      padding: 5px 6px;
      margin: 0;
      border: none;
      border-radius: var(--flipcel-content-radius);
      background-color: var(--block-depth-color, #bcbcbc);
      color: var(--block-border, #555555);
      text-align: right;
      -moz-appearance: textfield;
      appearance: textfield;
    }

    .num-input:disabled {
      opacity: 0.45;
    }

    .num-input::-webkit-outer-spin-button,
    .num-input::-webkit-inner-spin-button {
      -webkit-appearance: none;
      margin: 0;
    }

    .frame-row {
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .frame-row .num-input {
      width: 4rem;
    }

    .frame-row .sep {
      color: var(--flipcel-text-muted, #666);
      font-weight: 600;
    }
  `;

  @state() private extrudeDepth = 20;
  @state() private bevelDepth = 100;
  @state() private bevelRoundness = 0.5;
  @state() private bevelSegments = 10;
  @state() private layerSpacing = 4;
  @state() private transparentStage = true;
  @state() private frameFrom = 1;
  @state() private frameTo = 1;
  @state() private currentFrame = 1;
  @state() private duration = 1;
  @state() private exporting = false;

  override async showNearAnchor(anchor: HTMLElement) {
    const t = timelineStore.get();
    this.duration = Math.max(1, t.duration);
    this.currentFrame = Math.min(this.duration, Math.max(1, t.currentFrame + 1));
    this.frameFrom = 1;
    this.frameTo = this.duration;
    this.exporting = false;
    await super.showNearAnchor(anchor);
  }

  private clampFrame(raw: string): number {
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n)) return 1;
    return Math.min(this.duration, Math.max(1, n));
  }

  private clampNonNegative(raw: string, fallback: number): number {
    const n = parseFloat(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(0, Math.round(n * 100) / 100);
  }

  private clampRange(raw: string, min: number, max: number, fallback: number, digits = 2): number {
    const n = parseFloat(raw);
    if (!Number.isFinite(n)) return fallback;
    const f = 10 ** digits;
    return Math.min(max, Math.max(min, Math.round(n * f) / f));
  }

  private options(): GlbExportOptions {
    let from = this.frameFrom;
    let to = this.frameTo;
    if (to < from) [from, to] = [to, from];
    return {
      extrudeDepth: this.extrudeDepth,
      layerSpacing: this.layerSpacing,
      transparentStage: this.transparentStage,
      frameFrom: from,
      frameTo: to,
      curveTolerance: 0.75,
      bevelDepth: this.extrudeDepth > 0 ? this.bevelDepth : 0,
      bevelRoundness: this.bevelRoundness,
      bevelSegments: this.bevelSegments,
    };
  }

  private export() {
    if (this.exporting) return;
    this.exporting = true;
    this.dispatchEvent(
      new CustomEvent<GlbExportOptions>("glb-export", {
        detail: this.options(),
        bubbles: true,
        composed: true,
      }),
    );
  }

  /** Called by the app when the download finishes (success or fail). */
  exportFinished() {
    this.exporting = false;
    this.hidePanel();
  }

  render() {
    const isCurrentOnly =
      this.frameFrom === this.currentFrame && this.frameTo === this.currentFrame;
    const isAllFrames = this.frameFrom === 1 && this.frameTo === this.duration;

    return this.renderPopupBlock(html`
      <p class="hint">Export 3D (.glb)</p>
      <div class="opt-row">
        <div class="field-grid">
          <div>
            <div class="label">Extrude (px)</div>
            <input
              class="num-input"
              type="number"
              min="0"
              step="1"
              .value=${String(this.extrudeDepth)}
              aria-label="Extrude depth in pixels"
              title="0 for flat meshes, >0 to extrude 3D thickness"
              @change=${(e: Event) => {
                this.extrudeDepth = this.clampNonNegative(
                  (e.target as HTMLInputElement).value,
                  20,
                );
              }}
            />
          </div>
          <div>
            <div class="label">Layer gap (px)</div>
            <input
              class="num-input"
              type="number"
              min="0"
              step="1"
              .value=${String(this.layerSpacing)}
              aria-label="Layer Z spacing in pixels"
              title="Z distance between adjacent layers"
              @change=${(e: Event) => {
                this.layerSpacing = this.clampNonNegative(
                  (e.target as HTMLInputElement).value,
                  4,
                );
              }}
            />
          </div>
        </div>

        <div class="field-grid">
          <div>
            <div class="label">Bevel Depth (%)</div>
            <input
              class="num-input"
              type="number"
              min="0"
              max="100"
              step="1"
              ?disabled=${this.extrudeDepth <= 0}
              .value=${String(this.bevelDepth)}
              aria-label="Bevel Depth percent"
              title="How far the bevel reaches inward. 100% = fully puffed pillow with no flat top, 0% = straight sides"
              @change=${(e: Event) => {
                this.bevelDepth = this.clampRange(
                  (e.target as HTMLInputElement).value,
                  0,
                  100,
                  100,
                );
              }}
            />
          </div>
          <div>
            <div class="label">Bevel Roundness</div>
            <input
              class="num-input"
              type="number"
              min="0"
              max="1"
              step="0.05"
              ?disabled=${this.extrudeDepth <= 0 || this.bevelDepth <= 0}
              .value=${String(this.bevelRoundness)}
              aria-label="Bevel Roundness"
              title="0.5 = round, toward 1 = boxy, toward 0 = pinched"
              @change=${(e: Event) => {
                this.bevelRoundness = this.clampRange(
                  (e.target as HTMLInputElement).value,
                  0,
                  1,
                  0.5,
                );
              }}
            />
          </div>
        </div>

        <div class="field-grid">
          <div>
            <div class="label">Bevel Segments</div>
            <input
              class="num-input"
              type="number"
              min="1"
              max="64"
              step="1"
              ?disabled=${this.extrudeDepth <= 0 || this.bevelDepth <= 0}
              .value=${String(this.bevelSegments)}
              aria-label="Bevel Segments"
              title="Number of steps across the bevel (1–64)"
              @change=${(e: Event) => {
                this.bevelSegments = Math.round(
                  this.clampRange(
                    (e.target as HTMLInputElement).value,
                    1,
                    64,
                    10,
                    0,
                  ),
                );
              }}
            />
          </div>
        </div>

        <div class="toggle-row">
          <blocky-button
            flat
            stretch
            ?accent=${this.transparentStage}
            title="Skip the stage background plane"
            @click=${() => (this.transparentStage = !this.transparentStage)}
            >Transparent stage</blocky-button
          >
        </div>

        <div>
          <div class="label">Frames (1–${this.duration})</div>
          ${this.duration > 1
            ? html`
                <div class="toggle-row" style="margin-bottom: 6px;">
                  <blocky-button
                    flat
                    stretch
                    ?accent=${isAllFrames}
                    title="Export all frames as an animated GLB"
                    @click=${() => {
                      this.frameFrom = 1;
                      this.frameTo = this.duration;
                    }}
                    >All frames</blocky-button
                  >
                  <blocky-button
                    flat
                    stretch
                    ?accent=${isCurrentOnly}
                    title="Export only the current frame"
                    @click=${() => {
                      this.frameFrom = this.currentFrame;
                      this.frameTo = this.currentFrame;
                    }}
                    >Current</blocky-button
                  >
                </div>
              `
            : ""}
          <div class="frame-row">
            <input
              class="num-input"
              type="number"
              min="1"
              max=${this.duration}
              step="1"
              .value=${String(this.frameFrom)}
              aria-label="From frame"
              @change=${(e: Event) => {
                this.frameFrom = this.clampFrame(
                  (e.target as HTMLInputElement).value,
                );
              }}
            />
            <span class="sep">to</span>
            <input
              class="num-input"
              type="number"
              min="1"
              max=${this.duration}
              step="1"
              .value=${String(this.frameTo)}
              aria-label="To frame"
              @change=${(e: Event) => {
                this.frameTo = this.clampFrame(
                  (e.target as HTMLInputElement).value,
                );
              }}
            />
          </div>
        </div>
      </div>

      <blocky-button
        flat
        accent
        stretch
        ?disabled=${this.exporting}
        @click=${() => this.export()}
        >${this.exporting ? "Exporting…" : "Export"}</blocky-button
      >
    `);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "flipcel-glb-export-popup": FlipCelGlbExportPopup;
  }
}
