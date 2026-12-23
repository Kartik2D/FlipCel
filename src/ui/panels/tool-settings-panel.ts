import { html, css, svg, nothing, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { type ToolId, type SettingsSchema, type SettingDef, type RangeSetting, getTool } from "../../tools/registry";
import { paintModeAccent } from "../../tools/paint-mode";
import { isBrushTip, type BrushTip } from "../../tools/brush";
import { isShapeKind, shapeUnitOutline, shapeUsesPoints, type ShapeKind } from "../../tools/shape";
import {
  ARTISTIC_TEXT_FONT_FILE,
  ARTISTIC_TEXT_FONTS,
  artisticTextFontStore,
  pickAndLoadArtisticTextFont,
  selectArtisticTextFont,
} from "../../tools/artistic-text-font";
import {
  STAMP_3D_MAX_FOV,
  STAMP_3D_MIN_FOV,
  getActiveStamp3dAsset,
  pickAndImportGlbAssets,
  resetStamp3dCamera,
  selectStamp3dAsset,
  setStamp3dAnimation,
  setStampCameraFov,
  stamp3dLibraryStore,
  stamp3dSessionStore,
  type Stamp3dDragMode,
} from "../../tools/stamp-3d-library";
import {
  toolStore,
  modifiersStore,
  toolSettingsStore,
  magicMoveUiStore,
  magicMorphUiStore,
  selectionStore,
  pixelResScaleStore,
  clampPixelResScale,
  PIXEL_RES_MIN,
  PIXEL_RES_MAX,
  StoreController,
} from "../../state";
import { selectionClipboardStore } from "../../editing/selection-clipboard";
import {
  formatModifier,
  getModifierBinding,
  isPaintModeModifierHeld,
  shortcutsStore,
} from "../../input/shortcuts";
import { FloatingPanel } from "../primitives/floating-panel";
import type { FlipCelSlider } from "../primitives/slider";
import { raisePanelZIndex } from "../primitives/panel-anchor";
import { dockManager } from "../dock/dock-manager";
import { getHelp, helpIdForTool } from "../help/catalog";

// ============================================================
// Tool Settings Panel — floating panel (opened via tool hold or double-tap)
// ============================================================

@customElement("flipcel-tool-settings-panel")
export class FlipCelToolSettingsPanel extends FloatingPanel {
  @property({ type: Boolean, reflect: true }) override masonry = false;
  override scrollableMinBounds = true;
  @state() private pixelResDraft: number | null = null;

  private tool = new StoreController(this, toolStore);
  private pixelRes = new StoreController(this, pixelResScaleStore);
  private modifiers = new StoreController(this, modifiersStore);
  private settings = new StoreController(this, toolSettingsStore);
  private shortcuts = new StoreController(this, shortcutsStore);
  private magicMoveUi = new StoreController(this, magicMoveUiStore);
  private magicMorphUi = new StoreController(this, magicMorphUiStore);
  private selection = new StoreController(this, selectionStore);
  private selectionClipboard = new StoreController(this, selectionClipboardStore);
  private artisticTextFont = new StoreController(this, artisticTextFontStore);
  private stamp3dLibrary = new StoreController(this, stamp3dLibraryStore);
  private stamp3dSession = new StoreController(this, stamp3dSessionStore);

  static styles = css`
    ${FloatingPanel.styles}

    :host {
      --panel-width: 228px;
      --panel-min-width: 188px;
    }

    .tool-info {
      margin: 0 0 2px;
      padding: 0 2px;
      box-sizing: border-box;
    }

    .tool-info-body {
      margin: 0;
      font-size: 10.5px;
      font-weight: 500;
      line-height: 1.3;
      color: var(--flipcel-text-muted, #888);
    }

    .shape-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(28px, 100%), 1fr));
      gap: 4px;
      width: 100%;
      min-width: 0;
    }

    .shape-cell {
      appearance: none;
      display: grid;
      place-items: center;
      aspect-ratio: 1;
      margin: 0;
      padding: 3px;
      border: none;
      border-radius: var(--flipcel-content-radius);
      background: var(--block-depth-color, #bcbcbc);
      color: var(--block-border, #555555);
      cursor: pointer;
    }

    .shape-cell:hover {
      filter: brightness(0.97);
    }

    .shape-cell[active] {
      background: var(--flipcel-accent, #4a6fb5);
      color: var(--flipcel-accent-contrast, #ffffff);
    }

    .shape-cell svg {
      display: block;
      width: 68%;
      height: 68%;
    }

    .shape-cell img {
      display: block;
      width: 100%;
      height: 100%;
      object-fit: contain;
      pointer-events: none;
    }

    .shape-cell.add-cell {
      font-size: 15px;
      font-weight: 700;
      line-height: 1;
    }

    .glb-grid {
      grid-template-columns: repeat(auto-fill, minmax(min(40px, 100%), 1fr));
    }
  `;

  private emit(name: string, detail?: unknown) {
    this.dispatchEvent(
      new CustomEvent(name, { detail, bubbles: true, composed: true }),
    );
  }

  private updateSetting(toolId: ToolId, key: string, value: unknown) {
    this.updateSettings(toolId, { [key]: value });
  }

  private updateSettings(toolId: ToolId, patch: Record<string, unknown>) {
    this.settings.update((s) => ({
      ...s,
      [toolId]: { ...s[toolId], ...patch },
    }));
    this.emit("settings-change", this.settings.value);
  }

  /** Show beside an anchor (typically the tools rail). Not dock-toggled. */
  async showNear(anchor: HTMLElement) {
    if (this.id && dockManager.revealIfDocked(this.id)) {
      return;
    }
    this.style.display = "";
    await this.updateComplete;
    await new Promise<void>((r) => requestAnimationFrame(() => r()));

    const gap = 10;
    const anchorRect = anchor.getBoundingClientRect();
    const panelRect = this.getBoundingClientRect();
    let left = anchorRect.right + gap;
    let top = anchorRect.top;

    if (left + panelRect.width > window.innerWidth - 8) {
      left = Math.max(8, anchorRect.left - panelRect.width - gap);
    }
    if (top + panelRect.height > window.innerHeight - 8) {
      top = Math.max(8, window.innerHeight - panelRect.height - 8);
    }

    this.style.left = `${Math.round(left)}px`;
    this.style.top = `${Math.round(top)}px`;
    this.style.right = "auto";
    this.style.bottom = "auto";
    raisePanelZIndex(this);
    this.playShowAnimation();
  }

  private renderPixelRes() {
    // Apply on `change` (release), not `input`. Each write rebuilds canvases.
    const value = this.pixelResDraft ?? this.pixelRes.value;
    return html`
      <flipcel-slider
        label="Pixel resolution"
        .min=${PIXEL_RES_MIN}
        .max=${PIXEL_RES_MAX}
        .step=${1}
        .value=${value}
        .displayValue=${`${value}x`}
        @input=${(e: Event) => {
          this.pixelResDraft = clampPixelResScale(
            Math.round((e.currentTarget as FlipCelSlider).value),
          );
        }}
        @change=${(e: Event) => {
          pixelResScaleStore.set(
            clampPixelResScale(
              Math.round((e.currentTarget as FlipCelSlider).value),
            ),
          );
          this.pixelResDraft = null;
        }}
      ></flipcel-slider>
    `;
  }

  private renderSetting(
    toolId: ToolId,
    key: string,
    def: SettingDef,
    currentValue: unknown,
  ): TemplateResult {
    const paintMod = getModifierBinding("mod.paintMode", this.shortcuts.value);
    const dockKey = getTool(toolId).dockModeSetting;
    const isDockMode = key === dockKey;
    const modHeld = isDockMode && isPaintModeModifierHeld(this.modifiers.value);
    const hint = modHeld ? `(${formatModifier(paintMod)} toggled)` : "";
    const label = def.label ?? this.formatLabel(key);

    if (def.type === "toggle") {
      const options = def.options as readonly string[];
      const effectiveValue = modHeld
        ? options[(options.indexOf(String(currentValue)) + 1) % options.length]
        : currentValue;
      return html`
        <label>
          <span>${label} ${hint}</span>
          <div class=${options.length <= 4 ? "segmented" : "row"}>
            ${options.map((opt) => {
              const selected = effectiveValue === opt;
              const modeAccent =
                key === "mode" && selected ? paintModeAccent(opt) : null;
              return html`
                <blocky-button
                  flat
                  ?active=${selected}
                  ?positive=${modeAccent === "positive"}
                  ?negative=${modeAccent === "negative"}
                  ?neutral=${modeAccent === "neutral"}
                  @click=${() => this.updateSetting(toolId, key, opt)}
                  >${this.formatLabel(opt)}</blocky-button
                >
              `;
            })}
          </div>
        </label>
      `;
    }

    if (def.type === "select") {
      const selected = String(currentValue ?? def.default);
      const preview = this.previewKind(def.options);
      if (preview) {
        return html`
          <label>
            <span>${label}</span>
            ${this.renderShapeGrid(toolId, key, def.options, selected, preview)}
          </label>
        `;
      }
      return html`
        <label>
          <span>${label}</span>
          <flipcel-dropdown
            .value=${selected}
            .options=${def.options.map((opt) => ({
              value: opt,
              label: this.formatLabel(opt),
            }))}
            @change=${(e: CustomEvent<{ value: string }>) =>
              this.updateSetting(toolId, key, e.detail.value)}
          ></flipcel-dropdown>
        </label>
      `;
    }

    if (def.type === "range") {
      const numVal = Number(currentValue ?? def.default);
      const displayVal =
        def.maxLabel !== undefined && numVal >= def.max
          ? String(def.maxLabel)
          : "";
      return html`
        <flipcel-slider
          .label=${label}
          .min=${def.min}
          .max=${def.max}
          .step=${def.step}
          .value=${numVal}
          .displayValue=${displayVal}
          @input=${(e: Event) =>
            this.updateSetting(
              toolId,
              key,
              (e.currentTarget as FlipCelSlider).value,
            )}
        ></flipcel-slider>
      `;
    }

    if (def.type === "color") {
      return html`
        <label>
          <span>${label}</span>
          <input
            type="color"
            .value=${String(currentValue)}
            @input=${(e: Event) =>
              this.updateSetting(toolId, key, (e.target as HTMLInputElement).value)}
          />
        </label>
      `;
    }

    if (def.type === "checkbox") {
      return html`
        <div class="toggle">
          <span>${label}</span>
          <input
            type="checkbox"
            .checked=${Boolean(currentValue)}
            @change=${(e: Event) =>
              this.updateSetting(
                toolId,
                key,
                (e.target as HTMLInputElement).checked,
              )}
          />
        </div>
      `;
    }

    return html``;
  }

  private renderStamp3dSettings(): TemplateResult {
    const lib = this.stamp3dLibrary.value;
    const session = this.stamp3dSession.value;
    const active = getActiveStamp3dAsset();
    const cam = session.camera;
    const fov = cam ? Math.round(cam.fovDeg) : 45;
    const dragModes: Array<{ id: Stamp3dDragMode; label: string }> = [
      { id: "orbit", label: "Orbit" },
      { id: "pan", label: "Pan" },
      { id: "zoom", label: "Zoom" },
      { id: "move", label: "Move" },
    ];
    const anims = active?.scene.animations ?? [];

    return html`
      <label>
        <span>3D Models (${lib.assets.length})</span>
        <div class="shape-grid glb-grid">
          ${lib.assets.map((asset) => {
            const isSelected = active?.id === asset.id;
            return html`
              <button
                type="button"
                class="shape-cell"
                title=${asset.name}
                aria-label=${asset.name}
                aria-pressed=${isSelected ? "true" : "false"}
                ?active=${isSelected}
                @click=${() => selectStamp3dAsset(asset.id)}
              >
                ${asset.thumbnail
                  ? html`<img src=${asset.thumbnail} alt=${asset.name} />`
                  : html`<span>3D</span>`}
              </button>
            `;
          })}
          <button
            type="button"
            class="shape-cell add-cell"
            title="Import .glb model"
            aria-label="Import .glb model"
            @click=${() => void pickAndImportGlbAssets()}
          >
            +
          </button>
        </div>
      </label>

      ${active && cam
        ? html`
            <label>
              <span>Drag mode</span>
              <div class="segmented">
                ${dragModes.map(
                  (m) => html`
                    <blocky-button
                      flat
                      ?active=${session.dragMode === m.id}
                      @click=${() =>
                        stamp3dSessionStore.update((s) => ({
                          ...s,
                          dragMode: m.id,
                        }))}
                      >${m.label}</blocky-button
                    >
                  `,
                )}
              </div>
            </label>

            <flipcel-slider
              label="FOV"
              .min=${STAMP_3D_MIN_FOV}
              .max=${STAMP_3D_MAX_FOV}
              .step=${1}
              .value=${fov}
              .displayValue=${`${fov}°`}
              @input=${(e: Event) => {
                const v = (e.currentTarget as FlipCelSlider).value;
                stamp3dSessionStore.update((s) =>
                  s.camera ? { ...s, camera: setStampCameraFov(s.camera, v) } : s,
                );
              }}
            ></flipcel-slider>

            <label>
              <span>Color</span>
              <div class="segmented">
                <blocky-button
                  flat
                  ?active=${session.colorMode === "materials"}
                  @click=${() =>
                    stamp3dSessionStore.update((s) => ({
                      ...s,
                      colorMode: "materials",
                    }))}
                  >Materials</blocky-button
                >
                <blocky-button
                  flat
                  ?active=${session.colorMode === "random"}
                  @click=${() =>
                    stamp3dSessionStore.update((s) => ({
                      ...s,
                      colorMode: "random",
                    }))}
                  >Random</blocky-button
                >
              </div>
            </label>

            <div class="toggle">
              <span>Shadows</span>
              <input
                type="checkbox"
                .checked=${session.shadows}
                @change=${(e: Event) =>
                  stamp3dSessionStore.update((s) => ({
                    ...s,
                    shadows: (e.target as HTMLInputElement).checked,
                  }))}
              />
            </div>

            ${anims.length > 0
              ? html`
                  <label>
                    <span>Animation</span>
                    <flipcel-dropdown
                      .value=${String(session.animationIndex)}
                      .options=${[
                        { value: "-1", label: "Static Pose" },
                        ...anims.map((a, i) => ({
                          value: String(i),
                          label: a.name || `Animation ${i + 1}`,
                        })),
                      ]}
                      @change=${(e: CustomEvent<{ value: string }>) =>
                        setStamp3dAnimation(parseInt(e.detail.value, 10))}
                    ></flipcel-dropdown>
                  </label>
                  ${session.animationIndex >= 0 && session.animFrameCount > 1
                    ? html`
                        <flipcel-slider
                          label="Frame"
                          .min=${0}
                          .max=${session.animFrameCount - 1}
                          .step=${1}
                          .value=${session.animFrame}
                          .displayValue=${`${session.animFrame + 1}/${session.animFrameCount}`}
                          @input=${(e: Event) =>
                            stamp3dSessionStore.update((s) => ({
                              ...s,
                              animFrame: Math.round(
                                (e.currentTarget as FlipCelSlider).value,
                              ),
                            }))}
                        ></flipcel-slider>
                      `
                    : nothing}
                `
              : nothing}

            <div class="btn-group">
              <blocky-button
                flat
                stretch
                @click=${() => resetStamp3dCamera()}
                >Reset cam</blocky-button
              >
              <blocky-button
                flat
                accent
                stretch
                @click=${() => this.emit("stamp-3d-commit")}
                >Stamp</blocky-button
              >
            </div>
            ${session.animationIndex >= 0 && session.animFrameCount > 1
              ? html`
                  <blocky-button
                    flat
                    stretch
                    @click=${() => this.emit("stamp-3d-commit-anim")}
                    >Stamp animation (${session.animFrameCount}f)</blocky-button
                  >
                `
              : nothing}
          `
        : html`
            <blocky-button
              flat
              accent
              stretch
              @click=${() => void pickAndImportGlbAssets()}
              >Import .glb</blocky-button
            >
          `}
    `;
  }

  private renderArtisticTextFont(): TemplateResult {
    const current = this.artisticTextFont.value;
    const isPreset = ARTISTIC_TEXT_FONTS.some((f) => f.family === current.family);
    const selected = isPreset ? current.family : ARTISTIC_TEXT_FONT_FILE;
    return html`
      <label>
        <span>Font</span>
        <flipcel-dropdown
          .value=${selected}
          .groups=${[
            {
              options: ARTISTIC_TEXT_FONTS.map((f) => ({
                value: f.family,
                label: f.label,
              })),
            },
            {
              divider: true,
              options: [
                {
                  value: ARTISTIC_TEXT_FONT_FILE,
                  label: isPreset ? "From file…" : current.label,
                  subtle: isPreset,
                },
              ],
            },
          ]}
          @select=${(e: CustomEvent<{ value: string }>) => {
            const value = e.detail.value;
            if (value === ARTISTIC_TEXT_FONT_FILE) {
              void pickAndLoadArtisticTextFont().catch((err) => {
                console.error("Font load failed:", err);
              });
              return;
            }
            void selectArtisticTextFont(value).catch((err) => {
              console.error("Font load failed:", err);
            });
          }}
        ></flipcel-dropdown>
      </label>
    `;
  }

  /** Brush tips and the shape catalog get a preview grid instead of a menu. */
  private previewKind(options: readonly string[]): "tip" | "shape" | null {
    if (options.length > 0 && options.every((opt) => isBrushTip(opt))) return "tip";
    if (options.length > 0 && options.every((opt) => isShapeKind(opt))) return "shape";
    return null;
  }

  private renderShapeGrid(
    toolId: ToolId,
    key: string,
    options: readonly string[],
    selected: string,
    kind: "tip" | "shape",
  ): TemplateResult {
    const points = this.shapePoints(toolId);
    return html`
      <div class="shape-grid">
        ${options.map((opt) => {
          const name = this.formatLabel(opt);
          return html`
            <button
              type="button"
              class="shape-cell"
              title=${name}
              aria-label=${name}
              aria-pressed=${selected === opt ? "true" : "false"}
              ?active=${selected === opt}
              @click=${() => this.updateSetting(toolId, key, opt)}
            >
              ${kind === "tip" && isBrushTip(opt)
                ? this.tipPreviewSvg(opt)
                : isShapeKind(opt)
                  ? this.shapePreviewSvg(opt, points)
                  : nothing}
            </button>
          `;
        })}
      </div>
    `;
  }

  private shapePoints(toolId: ToolId): number {
    const settings = this.settings.value[toolId] as { points?: unknown } | undefined;
    const n = settings?.points;
    return typeof n === "number" && Number.isFinite(n) ? n : 5;
  }

  private formatLabel(key: string): string {
    return key
      .replace(/([A-Z])/g, " $1")
      .replace(/^./, (str) => str.toUpperCase())
      .trim();
  }

  private shapePreviewSvg(kind: ShapeKind, points: number): TemplateResult {
    if (kind === "circle") return this.tipPreviewSvg("circle");
    if (kind === "rect") {
      return svg`<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="2.4" y="3.4" width="11.2" height="9.2" rx="1"/></svg>`;
    }
    if (kind === "roundRect") {
      return svg`<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="2.2" y="3.2" width="11.6" height="9.6" rx="2.6"/></svg>`;
    }
    const verts = shapeUnitOutline(kind, points);
    if (!verts || verts.length === 0) return this.tipPreviewSvg("circle");
    const d =
      verts
        .map(([x, y], i) => {
          const px = (8 + x * 5.4).toFixed(2);
          const py = (8 + y * 5.4).toFixed(2);
          return `${i === 0 ? "M" : "L"}${px} ${py}`;
        })
        .join(" ") + " Z";
    return svg`<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d=${d} /></svg>`;
  }

  private tipPreviewSvg(tip: BrushTip): TemplateResult {
    switch (tip) {
      case "square":
        return svg`<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="1"/></svg>`;
      case "ellipse":
        return svg`<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><ellipse cx="8" cy="8" rx="6.5" ry="3.6"/></svg>`;
      case "diag":
        return svg`<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="1.5" y="7" width="13" height="2" rx="1" transform="rotate(-45 8 8)"/></svg>`;
      default:
        return svg`<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="8" cy="8" r="5.2"/></svg>`;
    }
  }

  /** Brush pressure range: sizeMin and sizeMax share one scrubbed bar. */
  private renderBrushSizeRange(
    toolId: ToolId,
    minDef: RangeSetting,
    maxDef: RangeSetting,
    toolSettings: Record<string, unknown>,
  ): TemplateResult {
    const lo = Number(toolSettings.sizeMin ?? minDef.default);
    const hi = Number(toolSettings.sizeMax ?? maxDef.default);
    return html`
      <flipcel-slider
        range
        label="Size"
        .min=${minDef.min}
        .max=${maxDef.max}
        .step=${minDef.step}
        .valueMin=${lo}
        .valueMax=${hi}
        @input=${(e: Event) => {
          const s = e.currentTarget as FlipCelSlider;
          this.updateSettings(toolId, {
            sizeMin: s.valueMin,
            sizeMax: s.valueMax,
          });
        }}
      ></flipcel-slider>
    `;
  }

  private renderToolSettings(): TemplateResult {
    const currentToolId = this.tool.value;
    const currentTool = getTool(currentToolId);
    const toolSettings = this.settings.value[currentToolId] as Record<string, unknown>;
    const schema = currentTool.settings as SettingsSchema;

    let schemaKeys = Object.keys(schema);
    const showsPixelRes = currentToolId === "brush" || currentToolId === "lasso";

    if (currentToolId === "magic-move") {
      const timing = toolSettings.timing === "duration" ? "duration" : "step";
      schemaKeys = schemaKeys.filter((key) => {
        if (key === "step") return timing === "step";
        if (key === "duration") return timing === "duration";
        return true;
      });
    }

    if (currentToolId === "shape") {
      const kind = isShapeKind(toolSettings.shape) ? toolSettings.shape : "circle";
      if (!shapeUsesPoints(kind)) {
        schemaKeys = schemaKeys.filter((key) => key !== "points");
      }
    }

    if (currentToolId === "lasso" || currentToolId === "shape") {
      if (toolSettings.style !== "stroke") {
        schemaKeys = schemaKeys.filter(
          (key) => key !== "width" && key !== "scaleWithStage",
        );
      }
    }

    if (currentToolId === "offset") {
      if (!toolSettings.bySharpness) {
        schemaKeys = schemaKeys.filter(
          (key) =>
            key !== "minThickness" &&
            key !== "maxThickness" &&
            key !== "smoothness" &&
            key !== "inverse",
        );
      }
      if (!toolSettings.wobble) {
        schemaKeys = schemaKeys.filter(
          (key) =>
            key !== "wobbleFrequency" &&
            key !== "wobbleRegularity" &&
            key !== "wobbleStart" &&
            key !== "wobbleSmoothness" &&
            key !== "wobbleMin" &&
            key !== "wobbleMax",
        );
      }
    }

    if (
      schemaKeys.length === 0 &&
      currentToolId !== "artistic-text" &&
      currentToolId !== "stamp-3d"
    ) {
      return showsPixelRes ? html`${this.renderPixelRes()}` : html``;
    }

    return html`
      ${schemaKeys.map((key) => {
        const minDef = schema.sizeMin;
        const maxDef = schema.sizeMax;
        if (
          key === "sizeMax" &&
          minDef?.type === "range" &&
          maxDef?.type === "range"
        ) {
          return nothing;
        }
        if (
          key === "sizeMin" &&
          minDef?.type === "range" &&
          maxDef?.type === "range"
        ) {
          return this.renderBrushSizeRange(
            currentToolId,
            minDef,
            maxDef,
            toolSettings,
          );
        }
        return this.renderSetting(currentToolId, key, schema[key], toolSettings[key]);
      })}
      ${currentToolId === "artistic-text" ? this.renderArtisticTextFont() : ""}
      ${currentToolId === "stamp-3d" ? this.renderStamp3dSettings() : ""}
      ${currentToolId === "select"
        ? html`
            <div class="btn-group">
              <blocky-button
                flat
                stretch
                ?disabled=${this.selection.value.count === 0}
                @click=${() => this.emit("select-copy")}
                >Copy</blocky-button
              >
              <blocky-button
                flat
                stretch
                ?disabled=${!this.selectionClipboard.value}
                @click=${() => this.emit("select-paste")}
                >Paste</blocky-button
              >
            </div>
          `
        : ""}
      ${currentToolId === "magic-move"
        ? html`
            <blocky-button
              flat
              accent
              stretch
              ?disabled=${!this.magicMoveUi.value.canApply}
              @click=${() => this.emit("magic-move-apply")}
              >Apply</blocky-button
            >
          `
        : ""}
      ${currentToolId === "magic-morph"
        ? html`
            <blocky-button
              flat
              accent
              stretch
              ?disabled=${!this.magicMorphUi.value.canApply}
              @click=${() => this.emit("magic-morph-apply")}
              >Apply</blocky-button
            >
          `
        : ""}
      ${showsPixelRes ? this.renderPixelRes() : ""}
    `;
  }

  render() {
    const title = getTool(this.tool.value).name;
    const help = getHelp(helpIdForTool(this.tool.value));
    return this.renderFloatingBlock(
      title,
      html`
        ${help
          ? html`
              <div class="tool-info">
                <p class="tool-info-body">${help.body}</p>
              </div>
            `
          : ""}
        <flipcel-panel-section data-interactive>
          ${this.renderToolSettings()}
        </flipcel-panel-section>
      `,
    );
  }
}
