import { html, css } from "lit";
import { customElement } from "lit/decorators.js";
import {
  documentNameStore,
  displayDocumentName,
  DEFAULT_DOCUMENT_NAME,
  stageStore,
  normalizeStageDimensionInput,
  snapStageDimension,
  STAGE_SIZE_MIN,
  STAGE_SIZE_MAX,
  STAGE_SIZE_STEP,
  STAGE_SIZE_PRESETS,
  StoreController,
} from "../../state";
import { FloatingPanel } from "../primitives/floating-panel";
import type { FlipCelSlider, FlipCelSliderDetail } from "../primitives/slider";

@customElement("flipcel-file-panel")
export class FlipCelFilePanel extends FloatingPanel {
  override scrollableMinBounds = true;
  private documentName = new StoreController(this, documentNameStore);
  private stage = new StoreController(this, stageStore);

  static styles = css`
    ${FloatingPanel.styles}

    :host {
      --panel-width: 236px;
    }

    .name-input {
      box-sizing: border-box;
      width: 100%;
      min-width: 0;
      height: 24px;
      font: inherit;
      padding: 3px 7px;
      margin: 0;
      border: none;
      border-radius: var(--flipcel-content-radius);
      background-color: var(--block-depth-color, #bcbcbc);
      color: var(--flipcel-text-primary, var(--block-border, #555555));
    }

    .name-input:focus {
      outline: none;
      box-shadow: 0 0 0 2px var(--panel-accent-muted, rgba(74, 111, 181, 0.35));
    }

    .stage-color-row {
      display: flex;
      flex-direction: row;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      margin: 0;
      min-height: 22px;
    }

    .stage-color-row > span {
      flex: 0 0 auto;
      color: var(--flipcel-text-secondary, #333333);
    }

    .stage-color-swatch {
      appearance: none;
      display: block;
      width: 22px;
      height: 22px;
      flex: 0 0 22px;
      margin-left: auto;
      padding: 0;
      border-radius: var(--flipcel-content-radius);
      border: var(--block-border-width, var(--flipcel-block-border-width, 2px)) solid
        var(--block-border, #555555);
      box-sizing: border-box;
      cursor: pointer;
    }

    .stage-color-swatch:hover {
      filter: brightness(1.05);
    }
  `;

  private emit(name: string, detail?: unknown) {
    this.dispatchEvent(
      new CustomEvent(name, { detail, bubbles: true, composed: true }),
    );
  }

  private commitName(raw: string) {
    const next = displayDocumentName(raw);
    if (next === displayDocumentName(this.documentName.value)) return;
    documentNameStore.set(next || DEFAULT_DOCUMENT_NAME);
  }

  private setStageDimension(key: "width" | "height", raw: string) {
    const parsed = parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return;
    const value = normalizeStageDimensionInput(parsed);
    if (this.stage.value[key] === value) return;
    stageStore.update((s) => ({ ...s, [key]: value }));
  }

  private commitStageDimension(key: "width" | "height", raw: string) {
    const before = this.stage.value[key];
    this.setStageDimension(key, raw);
    if (this.stage.value[key] !== before) {
      this.emit("stage-size-change");
    }
  }

  private onStageSizeSliderInput(key: "width" | "height", e: Event) {
    const slider = e.currentTarget as FlipCelSlider;
    const detail = (e as CustomEvent<FlipCelSliderDetail>).detail;
    const parsed = Math.round(slider.value);
    if (!Number.isFinite(parsed)) return;
    const value = detail?.edited
      ? normalizeStageDimensionInput(parsed)
      : snapStageDimension(parsed);
    if (slider.value !== value) slider.value = value;
    if (this.stage.value[key] !== value) {
      stageStore.update((s) => ({ ...s, [key]: value }));
    }
  }

  private onStageSizeSliderChange(key: "width" | "height", e: Event) {
    const slider = e.currentTarget as FlipCelSlider;
    const detail = (e as CustomEvent<FlipCelSliderDetail>).detail;
    const parsed = Math.round(slider.value);
    if (!Number.isFinite(parsed)) return;
    const value = detail?.edited
      ? normalizeStageDimensionInput(parsed)
      : snapStageDimension(parsed);
    slider.value = value;
    this.commitStageDimension(key, String(value));
  }

  private renderStageSizeSlider(
    key: "width" | "height",
    label: string,
    value: number,
  ) {
    return html`
      <flipcel-slider
        free-edit
        .label=${label}
        .min=${STAGE_SIZE_MIN}
        .max=${STAGE_SIZE_MAX}
        .step=${STAGE_SIZE_STEP}
        .value=${value}
        .displayValue=${`${value} px`}
        .ticks=${STAGE_SIZE_PRESETS}
        @input=${(e: Event) => this.onStageSizeSliderInput(key, e)}
        @change=${(e: Event) => this.onStageSizeSliderChange(key, e)}
      ></flipcel-slider>
    `;
  }

  private onNameKeydown(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      (e.target as HTMLInputElement).blur();
    } else if (e.key === "Escape") {
      e.preventDefault();
      (e.target as HTMLInputElement).value = displayDocumentName(
        this.documentName.value,
      );
      (e.target as HTMLInputElement).blur();
    }
  }

  render() {
    const filename = displayDocumentName(this.documentName.value);
    const { width, height, color } = this.stage.value;
    return this.renderFloatingBlock(
      "Document",
      html`
        <flipcel-panel-section title="File" data-interactive>
          <label>
            <span>Name</span>
            <input
              type="text"
              class="name-input"
              data-help="dock.filename"
              data-interactive
              .value=${filename}
              aria-label="Document name"
              spellcheck="false"
              autocomplete="off"
              @change=${(e: Event) =>
                this.commitName((e.target as HTMLInputElement).value)}
              @keydown=${(e: KeyboardEvent) => this.onNameKeydown(e)}
            />
          </label>
          <div class="btn-group">
            <blocky-button flat accent @click=${() => this.emit("doc-new")}
              >New</blocky-button
            >
            <blocky-button flat @click=${() => this.emit("doc-save")}
              >Save JSON</blocky-button
            >
            <blocky-button flat @click=${() => this.emit("doc-open")}
              >Open JSON</blocky-button
            >
          </div>
          <div class="btn-group">
            <blocky-button
              flat
              data-panel-trigger="image-import-popup"
              @click=${(e: Event) =>
                this.emit("import-image-open", e.currentTarget as HTMLElement)}
              >Import Image</blocky-button
            >
            <blocky-button
              flat
              data-panel-trigger="svg-import-popup"
              @click=${(e: Event) =>
                this.emit("import-svg-open", e.currentTarget as HTMLElement)}
              >Import SVG</blocky-button
            >
          </div>
          <div class="btn-group">
            <blocky-button
              flat
              data-panel-trigger="svg-export-popup"
              @click=${(e: Event) =>
                this.emit("export-svg-open", e.currentTarget as HTMLElement)}
              >Export SVG</blocky-button
            >
            <blocky-button
              flat
              data-panel-trigger="godot-export-popup"
              @click=${(e: Event) =>
                this.emit("export-godot-open", e.currentTarget as HTMLElement)}
              >Export Godot</blocky-button
            >
            <blocky-button
              flat
              data-panel-trigger="glb-export-popup"
              @click=${(e: Event) =>
                this.emit("export-glb-open", e.currentTarget as HTMLElement)}
              >Export GLB</blocky-button
            >
          </div>
        </flipcel-panel-section>
        <flipcel-panel-section title="Stage" data-interactive>
          <div class="stage-color-row">
            <span>Color</span>
            <button
              type="button"
              class="stage-color-swatch"
              style="background:${color}"
              title=${color}
              data-interactive
              @click=${(e: Event) => {
                this.emit("stage-color-picker-open", e.currentTarget as HTMLElement);
              }}
            ></button>
          </div>
          ${this.renderStageSizeSlider("width", "Width", width)}
          ${this.renderStageSizeSlider("height", "Height", height)}
        </flipcel-panel-section>
      `,
    );
  }
}

if (import.meta.hot) {
  import.meta.hot.accept(() => import.meta.hot?.invalidate());
}
