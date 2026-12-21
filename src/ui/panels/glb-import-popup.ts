import { html, css } from "lit";
import { customElement, state } from "lit/decorators.js";
import { PopupWindow } from "../primitives/popup-window";
import {
  anchorPanelBelowTrigger,
  raisePanelZIndex,
} from "../primitives/panel-anchor";
import {
  parseGlb,
  summarizeGlb,
  type GlbScene,
  type GlbSummary,
} from "../../import/glb-parser";
import {
  DEFAULT_GLB_IMPORT_OPTIONS,
  type GlbColorMode,
  type GlbImportOptions,
} from "../../import/glb-import";

export type { GlbImportOptions };

export type GlbImportDetail = {
  file: File;
  scene: GlbScene;
  options: GlbImportOptions;
};

/**
 * Options popup for importing a 3D glTF Binary (.glb) file directly into FlipCel
 * as watertight fills-only vector frames.
 */
@customElement("flipcel-glb-import-popup")
export class FlipCelGlbImportPopup extends PopupWindow {
  static styles = css`
    ${PopupWindow.styles}

    :host {
      --panel-width: 310px;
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
      white-space: nowrap;
    }

    .field select {
      flex: 1;
      min-width: 0;
      max-width: 175px;
      padding: 4px 6px;
      border-radius: 5px;
      border: 1px solid var(--flipcel-border, rgba(0, 0, 0, 0.16));
      background: var(--flipcel-surface, #fff);
      color: var(--flipcel-text-primary, #222);
      font-size: 12px;
    }

    .field input[type="number"] {
      width: 68px;
      padding: 4px 6px;
      border-radius: 5px;
      border: 1px solid var(--flipcel-border, rgba(0, 0, 0, 0.16));
      background: var(--flipcel-surface, #fff);
      color: var(--flipcel-text-primary, #222);
      font-size: 12px;
      text-align: right;
    }

    .pair {
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .pair span {
      color: var(--flipcel-text-secondary, #6b6b6b);
      font-size: 11px;
    }
  `;

  @state() private fileName = "";
  @state() private summaryText = "";
  @state() private importing = false;
  @state() private glbSummary: GlbSummary | null = null;

  @state() private cameraIndex = -1;
  @state() private animationIndex = -1;
  @state() private fps = DEFAULT_GLB_IMPORT_OPTIONS.fps;
  @state() private startFrame = 1;
  @state() private endFrame = 1;
  @state() private colorMode: GlbColorMode = DEFAULT_GLB_IMPORT_OPTIONS.colorMode;
  @state() private shadows = DEFAULT_GLB_IMPORT_OPTIONS.shadows;
  @state() private lightIndex = -1;
  @state() private lightAzimuthDeg = DEFAULT_GLB_IMPORT_OPTIONS.lightAzimuthDeg;
  @state() private lightElevationDeg = DEFAULT_GLB_IMPORT_OPTIONS.lightElevationDeg;

  private file: File | null = null;
  private parsedScene: GlbScene | null = null;

  private computeDefaultEndFrame(animIdx: number, fps: number): number {
    if (!this.glbSummary || animIdx === -1) return 1;
    let dur = 0;
    if (animIdx === -2) {
      for (const a of this.glbSummary.animations) {
        if (a.duration > dur) dur = a.duration;
      }
    } else {
      const clip = this.glbSummary.animations[animIdx];
      dur = clip ? clip.duration : 0;
    }
    return Math.max(1, Math.round(dur * fps) || 1);
  }

  async openForFile(
    file: File,
    anchor?: HTMLElement | null,
    defaultFps = 24,
  ): Promise<void> {
    this.file = file;
    this.parsedScene = null;
    this.glbSummary = null;
    this.fileName = file.name;
    this.summaryText = "Reading 3D file...";
    this.importing = false;
    this.fps = Math.max(1, Math.min(120, Math.round(defaultFps || 24)));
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
      this.style.left = Math.round(left) + "px";
      this.style.top = Math.round(top) + "px";
      this.style.right = "auto";
      this.style.bottom = "auto";
    }
    raisePanelZIndex(this);
    this.playShowAnimation();

    try {
      const buf = await file.arrayBuffer();
      const scene = parseGlb(buf);
      const summary = summarizeGlb(scene);
      this.parsedScene = scene;
      this.glbSummary = summary;

      this.cameraIndex = summary.cameras.length > 0 ? 0 : -1;
      this.lightIndex = summary.lights.length > 0 ? 0 : -1;
      if (summary.animations.length > 1) {
        this.animationIndex = -2;
      } else if (summary.animations.length === 1) {
        this.animationIndex = 0;
      } else {
        this.animationIndex = -1;
      }
      this.startFrame = 1;
      this.endFrame = this.computeDefaultEndFrame(this.animationIndex, this.fps);

      const parts = [
        summary.meshCount + " mesh" + (summary.meshCount === 1 ? "" : "es"),
        summary.triangleCount.toLocaleString() + " tris",
        summary.materialCount + " material" + (summary.materialCount === 1 ? "" : "s"),
        summary.cameras.length + " cam" + (summary.cameras.length === 1 ? "" : "s"),
        summary.lights.length + " light" + (summary.lights.length === 1 ? "" : "s"),
        summary.animations.length > 0
          ? summary.animations.length + " anim" + (summary.animations.length === 1 ? "" : "s")
          : "static",
      ];
      this.summaryText = parts.join(" · ");
    } catch (err) {
      this.summaryText =
        "Could not parse .glb: " +
        (err instanceof Error ? err.message : String(err));
    }
  }

  private onAnimationChange(nextIdx: number) {
    this.animationIndex = nextIdx;
    this.startFrame = 1;
    this.endFrame = this.computeDefaultEndFrame(nextIdx, this.fps);
  }

  private onFpsChange(nextFps: number) {
    const clamped = Math.max(1, Math.min(120, Math.round(nextFps)));
    this.fps = clamped;
    this.endFrame = this.computeDefaultEndFrame(this.animationIndex, clamped);
  }

  private import() {
    if (this.importing || !this.file || !this.parsedScene) return;
    this.importing = true;
    const isAnimated = this.animationIndex !== -1;
    const startFrame = Math.max(1, Math.round(this.startFrame));
    const endFrame = isAnimated ? Math.max(startFrame, Math.round(this.endFrame)) : startFrame;
    this.dispatchEvent(
      new CustomEvent<GlbImportDetail>("glb-import", {
        detail: {
          file: this.file,
          scene: this.parsedScene,
          options: {
            cameraIndex: this.cameraIndex,
            animationIndex: this.animationIndex,
            fps: this.fps,
            startFrame,
            endFrame,
            colorMode: this.colorMode,
            shadows: this.shadows,
            lightIndex: this.lightIndex,
            lightAzimuthDeg: this.lightAzimuthDeg,
            lightElevationDeg: this.lightElevationDeg,
            shadowDarkenFactor: DEFAULT_GLB_IMPORT_OPTIONS.shadowDarkenFactor,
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
    this.parsedScene = null;
    this.glbSummary = null;
    this.summaryText = "";
    this.hidePanel();
  }

  override hidePanel() {
    if (!this.importing) {
      this.file = null;
      this.parsedScene = null;
      this.glbSummary = null;
      this.summaryText = "";
    }
    super.hidePanel();
  }

  render() {
    const s = this.glbSummary;
    const isAnimated = this.animationIndex !== -1;
    const frameCount = isAnimated
      ? Math.max(1, Math.round(this.endFrame) - Math.max(1, Math.round(this.startFrame)) + 1)
      : 1;

    return this.renderPopupBlock(html`
      <p class="hint">Import ${this.fileName || "3D Model (.glb)"}</p>
      ${this.summaryText ? html`<p class="summary">${this.summaryText}</p>` : ""}
      <div class="opt-row" data-interactive>
        <div class="field">
          <label for="glb-cam">Camera</label>
          <select
            id="glb-cam"
            .value=${String(this.cameraIndex)}
            @change=${(e: Event) => {
              this.cameraIndex = Number((e.target as HTMLSelectElement).value);
            }}
          >
            <option value="-1">Auto Frame</option>
            ${(s?.cameras ?? []).map(
              (c) => html`<option value=${String(c.index)}>${c.name}</option>`,
            )}
          </select>
        </div>

        <div class="field">
          <label for="glb-anim">Animation</label>
          <select
            id="glb-anim"
            .value=${String(this.animationIndex)}
            @change=${(e: Event) => {
              this.onAnimationChange(Number((e.target as HTMLSelectElement).value));
            }}
          >
            <option value="-1">Static Pose</option>
            ${(s?.animations.length ?? 0) > 1
              ? html`<option value="-2">All Animations (Combined)</option>`
              : ""}
            ${(s?.animations ?? []).map(
              (a) => html`<option value=${String(a.index)}>${a.name}</option>`,
            )}
          </select>
        </div>

        ${isAnimated
          ? html`
              <div class="field">
                <label for="glb-fps">FPS</label>
                <input
                  id="glb-fps"
                  type="number"
                  min="1"
                  max="120"
                  step="1"
                  .value=${String(this.fps)}
                  @input=${(e: Event) => {
                    const v = Number((e.target as HTMLInputElement).value);
                    if (Number.isFinite(v) && v >= 1) this.onFpsChange(v);
                  }}
                />
              </div>
              <div class="field">
                <label for="glb-start">Frames</label>
                <div class="pair">
                  <input
                    id="glb-start"
                    type="number"
                    min="1"
                    max="9999"
                    step="1"
                    .value=${String(this.startFrame)}
                    @input=${(e: Event) => {
                      const v = Number((e.target as HTMLInputElement).value);
                      if (Number.isFinite(v) && v >= 1) this.startFrame = Math.round(v);
                    }}
                  />
                  <span>to</span>
                  <input
                    id="glb-end"
                    type="number"
                    min="1"
                    max="9999"
                    step="1"
                    .value=${String(this.endFrame)}
                    @input=${(e: Event) => {
                      const v = Number((e.target as HTMLInputElement).value);
                      if (Number.isFinite(v) && v >= 1) this.endFrame = Math.round(v);
                    }}
                  />
                </div>
              </div>
            `
          : ""}

        <div class="field">
          <label for="glb-color">Color Mode</label>
          <select
            id="glb-color"
            .value=${this.colorMode}
            @change=${(e: Event) => {
              this.colorMode = (e.target as HTMLSelectElement).value as GlbColorMode;
            }}
          >
            <option value="materials">Material Colors</option>
            <option value="random">Random per Object</option>
          </select>
        </div>

        <blocky-button
          flat
          stretch
          ?accent=${this.shadows}
          title="Split surfaces along the shadow terminator into lit and shaded areas"
          @click=${() => {
            this.shadows = !this.shadows;
          }}
          >Shadows: ${this.shadows ? "On" : "Off"}</blocky-button
        >

        ${this.shadows
          ? html`
              <div class="field">
                <label for="glb-light">Light Source</label>
                <select
                  id="glb-light"
                  .value=${String(this.lightIndex)}
                  @change=${(e: Event) => {
                    this.lightIndex = Number((e.target as HTMLSelectElement).value);
                  }}
                >
                  <option value="-1">Custom Light</option>
                  ${(s?.lights ?? []).map(
                    (l) => html`<option value=${String(l.index)}>${l.name}</option>`,
                  )}
                </select>
              </div>
              ${this.lightIndex === -1
                ? html`
                    <div class="field">
                      <label for="glb-az">Light Angle</label>
                      <div class="pair">
                        <input
                          id="glb-az"
                          type="number"
                          min="-180"
                          max="180"
                          step="5"
                          title="Azimuth degrees"
                          .value=${String(this.lightAzimuthDeg)}
                          @input=${(e: Event) => {
                            const v = Number((e.target as HTMLInputElement).value);
                            if (Number.isFinite(v)) this.lightAzimuthDeg = v;
                          }}
                        />
                        <span>° /</span>
                        <input
                          id="glb-el"
                          type="number"
                          min="-90"
                          max="90"
                          step="5"
                          title="Elevation degrees"
                          .value=${String(this.lightElevationDeg)}
                          @input=${(e: Event) => {
                            const v = Number((e.target as HTMLInputElement).value);
                            if (Number.isFinite(v)) this.lightElevationDeg = v;
                          }}
                        />
                        <span>°</span>
                      </div>
                    </div>
                  `
                : ""}
            `
          : ""}

        <blocky-button
          flat
          accent
          stretch
          ?disabled=${this.importing || !this.parsedScene}
          @click=${() => this.import()}
          >${this.importing
            ? "Importing..."
            : "Import (" + frameCount + " frame" + (frameCount === 1 ? "" : "s") + ")"}</blocky-button
        >
      </div>
    `);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "flipcel-glb-import-popup": FlipCelGlbImportPopup;
  }
}

