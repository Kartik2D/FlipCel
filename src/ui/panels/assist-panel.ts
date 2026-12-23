import { html, css, nothing } from "lit";
import { customElement } from "lit/decorators.js";
import {
  snapStore,
  normalizeSnapSettings,
  SNAP_TOLERANCE_MIN,
  SNAP_TOLERANCE_MAX,
  symmetryStore,
  normalizeSymmetrySettings,
  quickShapeEnabledStore,
  quickShapeShapesEnabledStore,
  quickShapeCurveStyleStore,
  quickShapeHoldMsStore,
  clampQuickShapeCurveStyle,
  clampQuickShapeHoldMs,
  QUICK_SHAPE_HOLD_MS_MIN,
  QUICK_SHAPE_HOLD_MS_MAX,
  type SnapSettings,
  type SymmetryMode,
  type SymmetrySettings,
  StoreController,
} from "../../state";
import { FloatingPanel } from "../primitives/floating-panel";
import type { FlipCelSlider } from "../primitives/slider";

@customElement("flipcel-assist-panel")
export class FlipCelAssistPanel extends FloatingPanel {
  override scrollableMinBounds = true;
  private snap = new StoreController(this, snapStore);
  private symmetry = new StoreController(this, symmetryStore);
  private quickShapeEnabled = new StoreController(this, quickShapeEnabledStore);
  private quickShapeShapesEnabled = new StoreController(
    this,
    quickShapeShapesEnabledStore,
  );
  private quickShapeCurveStyle = new StoreController(
    this,
    quickShapeCurveStyleStore,
  );
  private quickShapeHoldMs = new StoreController(this, quickShapeHoldMsStore);

  static styles = css`
    ${FloatingPanel.styles}

    :host {
      --panel-width: 460px;
    }

    .qs-slider-labels {
      display: flex;
      justify-content: space-between;
      font-size: 10px;
      color: var(--flipcel-text-muted, #666);
      margin-top: 1px;
    }
  `;

  private updateSnap(patch: Partial<SnapSettings>) {
    this.snap.update((v) => normalizeSnapSettings({ ...v, ...patch }));
  }

  private updateSymmetry(patch: Partial<SymmetrySettings>) {
    this.symmetry.update((v) =>
      normalizeSymmetrySettings({ ...v, ...patch }),
    );
  }

  render() {
    const s = this.snap.value;
    const on = s.enabled;
    const sym = this.symmetry.value;
    const qsOn = this.quickShapeEnabled.value;
    const modes: { id: SymmetryMode; label: string }[] = [
      { id: "vertical", label: "Vertical" },
      { id: "horizontal", label: "Horizontal" },
      { id: "radial", label: "Radial" },
    ];
    return this.renderFloatingBlock(
      "Assist",
      html`
        <flipcel-panel-section title="Snapping" data-interactive>
          <div class="toggle">
            <span>Enable snapping</span>
            <input
              type="checkbox"
              .checked=${on}
              @change=${(e: Event) => {
                this.updateSnap({
                  enabled: (e.target as HTMLInputElement).checked,
                });
              }}
            />
          </div>
          <flipcel-slider
            label="Tolerance"
            .min=${SNAP_TOLERANCE_MIN}
            .max=${SNAP_TOLERANCE_MAX}
            .step=${1}
            .value=${s.tolerancePx}
            .displayValue=${`${s.tolerancePx}px`}
            ?disabled=${!on}
            @input=${(e: Event) => {
              this.updateSnap({
                tolerancePx: Math.round((e.currentTarget as FlipCelSlider).value),
              });
            }}
          ></flipcel-slider>
          <flipcel-disclosure label="Advanced" data-interactive>
            <div class="toggle">
              <span>Snap to grid</span>
              <input
                type="checkbox"
                .checked=${s.grid}
                ?disabled=${!on}
                @change=${(e: Event) => {
                  this.updateSnap({ grid: (e.target as HTMLInputElement).checked });
                }}
              />
            </div>
            <div class="toggle">
              <span>Snap to stage</span>
              <input
                type="checkbox"
                .checked=${s.stage}
                ?disabled=${!on}
                @change=${(e: Event) => {
                  this.updateSnap({ stage: (e.target as HTMLInputElement).checked });
                }}
              />
            </div>
            <div class="toggle">
              <span>Stage midpoints</span>
              <input
                type="checkbox"
                .checked=${s.stageMidpoints}
                ?disabled=${!on || !s.stage}
                @change=${(e: Event) => {
                  this.updateSnap({
                    stageMidpoints: (e.target as HTMLInputElement).checked,
                  });
                }}
              />
            </div>
            <div class="toggle">
              <span>Object bounding boxes</span>
              <input
                type="checkbox"
                .checked=${s.bounds}
                ?disabled=${!on}
                @change=${(e: Event) => {
                  this.updateSnap({ bounds: (e.target as HTMLInputElement).checked });
                }}
              />
            </div>
            <div class="toggle">
              <span>Box midpoints</span>
              <input
                type="checkbox"
                .checked=${s.boundsMidpoints}
                ?disabled=${!on || !s.bounds}
                @change=${(e: Event) => {
                  this.updateSnap({
                    boundsMidpoints: (e.target as HTMLInputElement).checked,
                  });
                }}
              />
            </div>
            <div class="toggle">
              <span>Object geometry</span>
              <input
                type="checkbox"
                .checked=${s.geometry}
                ?disabled=${!on}
                @change=${(e: Event) => {
                  this.updateSnap({
                    geometry: (e.target as HTMLInputElement).checked,
                  });
                }}
              />
            </div>
            <div class="toggle">
              <span>Self geometry</span>
              <input
                type="checkbox"
                .checked=${s.selfGeometry}
                ?disabled=${!on || !s.geometry}
                @change=${(e: Event) => {
                  this.updateSnap({
                    selfGeometry: (e.target as HTMLInputElement).checked,
                  });
                }}
              />
            </div>
          </flipcel-disclosure>
        </flipcel-panel-section>
        <flipcel-panel-section title="Symmetry" data-interactive>
          <div class="toggle">
            <span>Enable symmetry</span>
            <input
              type="checkbox"
              .checked=${sym.enabled}
              @change=${(e: Event) => {
                this.updateSymmetry({
                  enabled: (e.target as HTMLInputElement).checked,
                });
              }}
            />
          </div>
          <div class="segmented">
            ${modes.map(
              (m) => html`
                <blocky-button
                  flat
                  stretch
                  ?active=${sym.mode === m.id}
                  ?disabled=${!sym.enabled}
                  @click=${() => this.updateSymmetry({ mode: m.id })}
                  >${m.label}</blocky-button
                >
              `,
            )}
          </div>
          ${sym.mode === "radial"
            ? html`
                <flipcel-slider
                  label="Count"
                  .min=${2}
                  .max=${12}
                  .step=${1}
                  .value=${sym.radialCount}
                  ?disabled=${!sym.enabled}
                  @input=${(e: Event) => {
                    this.updateSymmetry({
                      radialCount: Math.round(
                        (e.currentTarget as FlipCelSlider).value,
                      ),
                    });
                  }}
                ></flipcel-slider>
              `
            : nothing}
          <p style="margin: 2px 0 0; font-size: 10.5px; opacity: 0.7;">
            Drag the handle on the canvas to move the axis.
          </p>
        </flipcel-panel-section>
        <flipcel-panel-section title="Quick Shape" data-interactive>
          <div class="toggle">
            <span>Enable quick shape</span>
            <input
              type="checkbox"
              .checked=${qsOn}
              @change=${(e: Event) => {
                this.quickShapeEnabled.set(
                  (e.target as HTMLInputElement).checked,
                );
              }}
            />
          </div>
          <div class="toggle">
            <span>Enable shapes</span>
            <input
              type="checkbox"
              .checked=${this.quickShapeShapesEnabled.value}
              ?disabled=${!qsOn}
              @change=${(e: Event) => {
                this.quickShapeShapesEnabled.set(
                  (e.target as HTMLInputElement).checked,
                );
              }}
            />
          </div>
          <flipcel-slider
            label="Hold delay"
            .min=${QUICK_SHAPE_HOLD_MS_MIN}
            .max=${QUICK_SHAPE_HOLD_MS_MAX}
            .step=${50}
            .value=${this.quickShapeHoldMs.value}
            .displayValue=${`${(this.quickShapeHoldMs.value / 1000).toFixed(1)}s`}
            ?disabled=${!qsOn}
            @input=${(e: Event) => {
              const ms = Math.round((e.currentTarget as FlipCelSlider).value);
              this.quickShapeHoldMs.set(clampQuickShapeHoldMs(ms));
            }}
          ></flipcel-slider>
          <div>
            <flipcel-slider
              label="Style"
              .min=${0}
              .max=${100}
              .step=${1}
              .value=${Math.round(this.quickShapeCurveStyle.value * 100)}
              .displayValue=${`${Math.round(this.quickShapeCurveStyle.value * 100)}%`}
              ?disabled=${!qsOn}
              @input=${(e: Event) => {
                const pct = Math.round((e.currentTarget as FlipCelSlider).value);
                this.quickShapeCurveStyle.set(
                  clampQuickShapeCurveStyle(pct / 100),
                );
              }}
            ></flipcel-slider>
            <div class="qs-slider-labels">
              <span>Straight</span>
              <span>Curvy</span>
            </div>
          </div>
        </flipcel-panel-section>
      `,
    );
  }
}
