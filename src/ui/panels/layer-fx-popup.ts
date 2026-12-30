import { html, css, nothing } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import {
  fxRevisionStore,
  layerStore,
  StoreController,
} from "../../state";
import { FloatingPanel } from "../primitives/floating-panel";
import type { FlipCelSlider } from "../primitives/slider";
import type { FlipCelDropdown, FlipCelDropdownGroup } from "../primitives/dropdown";
import { raisePanelZIndex } from "../primitives/panel-anchor";
import { phosphorIcon } from "../icons/phosphor";
import { BUILTIN_SHADERS, getBuiltinShader } from "../../render/fx/builtins";
import {
  parseShaderParams,
  resolveParams,
  rgbToHex,
} from "../../render/fx/params";
import type {
  CustomShaderDef,
  LayerFxEntry,
  LayerFxParamValue,
  ShaderParamSpec,
} from "../../render/fx/types";

export interface LayerFxHost {
  getLayerFx(layerId: string): LayerFxEntry[];
  listCustomShaders(): CustomShaderDef[];
  resolveShaderCode(shaderId: string): string | null;
  validateShader(code: string): string | null;
  addLayerFx(
    layerId: string,
    shaderId: string,
    params?: Record<string, LayerFxParamValue>,
  ): LayerFxEntry | null;
  removeLayerFx(layerId: string, fxId: string): void;
  toggleLayerFx(layerId: string, fxId: string): void;
  reorderLayerFx(layerId: string, fxId: string, delta: -1 | 1): void;
  setLayerFxParam(
    layerId: string,
    fxId: string,
    name: string,
    value: LayerFxParamValue,
    commit: boolean,
  ): void;
  resetLayerFxParams(layerId: string, fxId: string): void;
  createCustomShader(
    layerId: string,
    name?: string,
    code?: string,
    replaceFxId?: string,
  ): { shader: CustomShaderDef; fxId: string | null };
  updateCustomShader(
    shaderId: string,
    patch: { name?: string; code?: string },
    commit: boolean,
  ): void;
  deleteCustomShader(shaderId: string): void;
  openColorPicker(
    layerId: string,
    fxId: string,
    paramName: string,
    initialHex: string,
    anchor: HTMLElement,
  ): void;
}

/**
 * Floating panel for per-layer GLSL shader FX.
 *
 * Stays open while scrubbing/playing the timeline so users can tune uniforms
 * or edit custom GLSL live and watch the canvas update in real time.
 */
@customElement("flipcel-layer-fx-panel")
export class FlipCelLayerFxPanel extends FloatingPanel {
  @property({ type: Boolean, reflect: true }) override masonry = false;

  private layers = new StoreController(this, layerStore);
  private _fxRev = new StoreController(this, fxRevisionStore);
  private host: LayerFxHost | null = null;

  @state() private layerId: string | null = null;
  @state() private editingCodeIds = new Set<string>();
  @state() private collapsedIds = new Set<string>();

  override hidePanel(): void {
    (this.renderRoot.querySelector("flipcel-dropdown") as FlipCelDropdown | null)?.close();
    super.hidePanel();
  }

  setHost(host: LayerFxHost): void {
    this.host = host;
    this.requestUpdate();
  }

  async openForLayer(layerId: string, anchor?: HTMLElement | null): Promise<void> {
    this.layerId = layerId;
    this.pinned = true;
    this.style.display = "";
    raisePanelZIndex(this);

    if (this.style.left) {
      this.playShowAnimation();
      return;
    }

    this.style.right = "auto";
    this.style.bottom = "auto";
    await this.updateComplete;
    await new Promise<void>((r) => requestAnimationFrame(() => r()));

    const width = this.offsetWidth || 320;
    const height = this.offsetHeight || 360;
    const margin = 8;

    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      let left = rect.right + 12;
      let top = rect.top - 40;
      if (left + width > window.innerWidth - margin) {
        left = Math.max(margin, rect.left - width - 12);
      }
      if (top + height > window.innerHeight - margin) {
        top = Math.max(margin, window.innerHeight - height - margin);
      }
      this.style.left = `${Math.max(margin, left)}px`;
      this.style.top = `${Math.max(margin, top)}px`;
      this.playShowAnimation();
      return;
    }

    this.style.left = `${Math.max(margin, window.innerWidth - width - 24)}px`;
    this.style.top = `${Math.max(margin, 72)}px`;
    this.playShowAnimation();
  }

  static styles = css`
    ${FloatingPanel.styles}

    :host {
      --panel-width: 264px;
      --panel-min-width: 224px;
    }

    .fx-root {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .add-row {
      display: flex;
      align-items: center;
      gap: 4px;
    }

    .add-row flipcel-dropdown {
      flex: 1 1 auto;
      min-width: 0;
    }

    .empty {
      margin: 0;
      padding: 4px 2px;
      color: var(--flipcel-text-muted, #999);
      font-style: italic;
    }

    .fx-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .fx-card {
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding: 5px;
      border-radius: var(--flipcel-content-radius, 5px);
      background: var(--flipcel-panel-inset-bg, #2a2a2a);
    }

    .fx-card.disabled {
      opacity: 0.6;
    }

    .fx-header {
      display: flex;
      align-items: center;
      gap: 2px;
      min-height: 20px;
    }

    .fx-title {
      flex: 1 1 auto;
      min-width: 0;
      display: inline-flex;
      align-items: center;
      gap: 3px;
      padding: 0;
      border: none;
      background: transparent;
      font: inherit;
      font-weight: 600;
      text-align: left;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--flipcel-text-primary, #f0f0f0);
      cursor: pointer;
    }

    .fx-title-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .fx-caret {
      display: inline-flex;
      flex: 0 0 auto;
      color: var(--flipcel-text-muted, #999);
      transition: transform 0.12s ease;
    }

    .fx-caret.open {
      transform: rotate(90deg);
    }

    .fx-err-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex: 0 0 auto;
      min-width: 14px;
      height: 14px;
      padding: 0 3px;
      border-radius: 7px;
      background: var(--flipcel-negative, #d9534f);
      color: var(--flipcel-negative-contrast, #ffffff);
      font-size: 9px;
      font-weight: 800;
      line-height: 1;
    }

    .fx-name-input {
      flex: 1 1 auto;
      min-width: 0;
      padding: 2px 5px;
      border: none;
      border-radius: 4px;
      background: var(--block-depth-color, var(--flipcel-panel-depth, #070707));
      color: var(--flipcel-text-primary, #f0f0f0);
      font: inherit;
      font-weight: 600;
    }

    .icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 19px;
      height: 19px;
      padding: 0 3px;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: var(--flipcel-text-secondary, #c8c8c8);
      font: inherit;
      font-size: 10px;
      font-weight: 700;
      cursor: pointer;
    }

    .icon-btn:hover:not(:disabled) {
      background: var(--flipcel-panel-active-overlay, rgba(255, 255, 255, 0.15));
      color: var(--flipcel-text-primary, #f0f0f0);
    }

    .icon-btn.active {
      background: var(--panel-accent, #5a74d8);
      color: var(--flipcel-accent-contrast, #ffffff);
    }

    .icon-btn:disabled {
      opacity: 0.35;
      cursor: default;
    }

    .icon-btn.danger:hover:not(:disabled) {
      background: var(--flipcel-panel-active-negative, rgba(255, 124, 124, 0.42));
      color: var(--flipcel-negative-contrast, #ffffff);
    }

    .params {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .param-row {
      display: flex;
      align-items: center;
      gap: 5px;
    }

    .param-label {
      flex: 0 0 68px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--flipcel-text-secondary, #c8c8c8);
    }

    .param-val {
      flex: 0 0 42px;
      text-align: right;
      font-variant-numeric: tabular-nums;
      color: var(--flipcel-text-muted, #999);
    }

    .vec2-inputs {
      flex: 1 1 auto;
      display: flex;
      gap: 4px;
    }

    .select-input {
      flex: 1 1 auto;
      min-width: 0;
      height: 22px;
      padding: 0 5px;
      border: none;
      border-radius: var(--flipcel-content-radius, 5px);
      background: var(--block-depth-color, var(--flipcel-panel-depth, #070707));
      color: var(--flipcel-text-primary, #f0f0f0);
      font: inherit;
      cursor: pointer;
    }

    .num-input {
      flex: 1 1 0;
      min-width: 0;
      width: 0;
      height: 22px;
      padding: 2px 5px;
      border: none;
      border-radius: var(--flipcel-content-radius, 5px);
      background: var(--block-depth-color, var(--flipcel-panel-depth, #070707));
      color: var(--flipcel-text-primary, #f0f0f0);
      font: inherit;
      font-variant-numeric: tabular-nums;
    }

    .color-control {
      flex: 1 1 auto;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 6px;
      min-width: 0;
    }

    .color-swatch {
      appearance: none;
      display: block;
      width: 22px;
      height: 22px;
      flex: 0 0 22px;
      padding: 0;
      border-radius: var(--flipcel-content-radius, 5px);
      border: var(--block-border-width, var(--flipcel-block-border-width, 0px)) solid
        var(--block-border, #555555);
      box-shadow: inset 0 0 0 1px
        color-mix(in srgb, var(--flipcel-panel-border, #8a8a8a) 35%, transparent);
      box-sizing: border-box;
      cursor: pointer;
    }

    .color-swatch:hover {
      filter: brightness(1.08);
    }

    .code-editor {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-top: 2px;
    }

    .glsl-textarea {
      width: 100%;
      min-height: 150px;
      padding: 6px;
      border: 1px solid var(--flipcel-panel-border, #8a8a8a);
      border-radius: 4px;
      background: var(--flipcel-panel-depth, #070707);
      color: var(--flipcel-text-primary, #f0f0f0);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      line-height: 1.35;
      resize: vertical;
      box-sizing: border-box;
      white-space: pre;
      tab-size: 2;
    }

    .glsl-help {
      font-size: 10px;
      color: var(--flipcel-text-muted, #999);
      line-height: 1.35;
      user-select: text;
    }

    .glsl-error {
      padding: 5px 6px;
      border-radius: 4px;
      background: var(--flipcel-negative-muted, rgba(198, 109, 109, 0.32));
      color: var(--flipcel-text-primary, #f0f0f0);
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 10px;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .glsl-ok {
      font-size: 10px;
      color: var(--flipcel-positive, #5ecf8e);
    }

    .custom-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
  `;

  private toggleCodeEditor(fxId: string) {
    const next = new Set(this.editingCodeIds);
    if (next.has(fxId)) next.delete(fxId);
    else next.add(fxId);
    this.editingCodeIds = next;
  }

  private toggleCollapsed(fxId: string) {
    const next = new Set(this.collapsedIds);
    if (next.has(fxId)) next.delete(fxId);
    else next.add(fxId);
    this.collapsedIds = next;
  }

  private onAddShader(layerId: string, shaderId: string) {
    if (!this.host) return;
    if (shaderId === "__new__") {
      const { fxId } = this.host.createCustomShader(layerId);
      if (fxId) {
        const next = new Set(this.editingCodeIds);
        next.add(fxId);
        this.editingCodeIds = next;
      }
      return;
    }
    this.host.addLayerFx(layerId, shaderId);
  }

  private onForkBuiltin(
    layerId: string,
    entry: LayerFxEntry,
    builtinName: string,
    code: string,
  ) {
    if (!this.host) return;
    const { fxId } = this.host.createCustomShader(
      layerId,
      `${builtinName} Copy`,
      code,
      entry.id,
    );
    if (fxId) {
      const next = new Set(this.editingCodeIds);
      next.add(fxId);
      this.editingCodeIds = next;
    }
  }

  private renderParamControl(
    layerId: string,
    entry: LayerFxEntry,
    spec: ShaderParamSpec,
    value: LayerFxParamValue,
  ) {
    if (!this.host) return nothing;

    if (spec.type === "float" && spec.options && spec.options.length >= 2) {
      const idx = Math.round(typeof value === "number" ? value : (spec.default as number));
      return html`
        <div class="param-row">
          <span class="param-label" title=${spec.name}>${spec.label}</span>
          <select
            class="select-input"
            aria-label=${spec.label}
            .value=${String(idx)}
            @change=${(e: Event) => {
              const v = Number((e.target as HTMLSelectElement).value);
              if (Number.isFinite(v)) {
                this.host?.setLayerFxParam(layerId, entry.id, spec.name, v, true);
              }
            }}
          >
            ${spec.options.map(
              (opt, i) =>
                html`<option value=${String(i)} ?selected=${i === idx}>${opt}</option>`,
            )}
          </select>
        </div>
      `;
    }

    if (spec.type === "float") {
      const num = typeof value === "number" ? value : (spec.default as number);
      const decimals = spec.step < 0.01 ? 3 : spec.step < 0.1 ? 2 : spec.step < 1 ? 1 : 0;
      return html`
        <flipcel-slider
          .label=${spec.label}
          title=${spec.name}
          .min=${spec.min}
          .max=${spec.max}
          .step=${spec.step}
          .value=${num}
          .displayValue=${num.toFixed(decimals)}
          @input=${(e: Event) => {
            const v = (e.currentTarget as FlipCelSlider).value;
            this.host?.setLayerFxParam(layerId, entry.id, spec.name, v, false);
          }}
          @change=${(e: Event) => {
            const v = (e.currentTarget as FlipCelSlider).value;
            this.host?.setLayerFxParam(layerId, entry.id, spec.name, v, true);
          }}
        ></flipcel-slider>
      `;
    }

    if (spec.type === "vec2") {
      const arr = Array.isArray(value) ? value : [0.5, 0.5];
      const update = (idx: 0 | 1, raw: string, commit: boolean) => {
        const v = Number(raw);
        if (!Number.isFinite(v)) return;
        const next: [number, number] = [arr[0] ?? 0.5, arr[1] ?? 0.5];
        next[idx] = v;
        this.host?.setLayerFxParam(layerId, entry.id, spec.name, next, commit);
      };
      return html`
        <div class="param-row">
          <span class="param-label" title=${spec.name}>${spec.label}</span>
          <div class="vec2-inputs">
            <input
              class="num-input"
              type="number"
              .step=${String(spec.step)}
              .min=${String(spec.min)}
              .max=${String(spec.max)}
              .value=${String(arr[0] ?? 0.5)}
              aria-label="${spec.label} X"
              @input=${(e: Event) =>
                update(0, (e.target as HTMLInputElement).value, false)}
              @change=${(e: Event) =>
                update(0, (e.target as HTMLInputElement).value, true)}
            />
            <input
              class="num-input"
              type="number"
              .step=${String(spec.step)}
              .min=${String(spec.min)}
              .max=${String(spec.max)}
              .value=${String(arr[1] ?? 0.5)}
              aria-label="${spec.label} Y"
              @input=${(e: Event) =>
                update(1, (e.target as HTMLInputElement).value, false)}
              @change=${(e: Event) =>
                update(1, (e.target as HTMLInputElement).value, true)}
            />
          </div>
        </div>
      `;
    }

    if (spec.type === "vec3") {
      const def = Array.isArray(spec.default) ? spec.default : [0, 0, 0];
      const arr = Array.isArray(value) ? value : def;
      const update = (idx: 0 | 1 | 2, raw: string, commit: boolean) => {
        const v = Number(raw);
        if (!Number.isFinite(v)) return;
        const next: [number, number, number] = [
          arr[0] ?? def[0] ?? 0,
          arr[1] ?? def[1] ?? 0,
          arr[2] ?? def[2] ?? 0,
        ];
        next[idx] = v;
        this.host?.setLayerFxParam(layerId, entry.id, spec.name, next, commit);
      };
      const axes: Array<["X" | "Y" | "Z", 0 | 1 | 2]> = [
        ["X", 0],
        ["Y", 1],
        ["Z", 2],
      ];
      return html`
        <div class="param-row">
          <span class="param-label" title=${spec.name}>${spec.label}</span>
          <div class="vec2-inputs">
            ${axes.map(
              ([axis, idx]) => html`
                <input
                  class="num-input"
                  type="number"
                  .step=${String(spec.step)}
                  .min=${String(spec.min)}
                  .max=${String(spec.max)}
                  .value=${String(arr[idx] ?? def[idx] ?? 0)}
                  aria-label="${spec.label} ${axis}"
                  @input=${(e: Event) =>
                    update(idx, (e.target as HTMLInputElement).value, false)}
                  @change=${(e: Event) =>
                    update(idx, (e.target as HTMLInputElement).value, true)}
                />
              `,
            )}
          </div>
        </div>
      `;
    }

    if (spec.type === "color") {
      const arr = Array.isArray(value) ? value : [1, 1, 1];
      const hex = rgbToHex(arr);
      return html`
        <div class="param-row">
          <span class="param-label" title=${spec.name}>${spec.label}</span>
          <div class="color-control">
            <button
              type="button"
              class="color-swatch"
              style="background:${hex}"
              title=${hex}
              aria-label="${spec.label} (${hex})"
              data-interactive
              @click=${(e: Event) => {
                this.host?.openColorPicker(
                  layerId,
                  entry.id,
                  spec.name,
                  hex,
                  e.currentTarget as HTMLElement,
                );
              }}
            ></button>
            <span class="param-val">${hex}</span>
          </div>
        </div>
      `;
    }

    const checked = Boolean(value);
    return html`
      <div class="toggle">
        <span title=${spec.name}>${spec.label}</span>
        <input
          type="checkbox"
          .checked=${checked}
          @change=${(e: Event) => {
            const next = (e.target as HTMLInputElement).checked ? 1 : 0;
            this.host?.setLayerFxParam(layerId, entry.id, spec.name, next, true);
          }}
        />
      </div>
    `;
  }

  render() {
    // Touch revision so Lit re-renders on any FX/shader mutation or undo/redo.
    void this._fxRev.value;
    const allLayers = this.layers.value.layers;
    const targetLayer =
      allLayers.find((l) => l.id === this.layerId && l.kind !== "stage" && l.kind !== "audio") ??
      allLayers.find(
        (l) => l.id === this.layers.value.activeLayerId && l.kind !== "stage" && l.kind !== "audio",
      ) ??
      null;

    const activeLayerId = targetLayer?.id ?? null;
    const title = targetLayer ? `FX — ${targetLayer.name}` : "Layer FX";
    const fxList = activeLayerId && this.host ? this.host.getLayerFx(activeLayerId) : [];
    const customShaders = this.host ? this.host.listCustomShaders() : [];
    const customMap = new Map(customShaders.map((s) => [s.id, s]));
    const shaderGroups: FlipCelDropdownGroup[] = [
      {
        label: "Built-in",
        options: BUILTIN_SHADERS.map((s) => ({ value: s.id, label: s.name })),
      },
      ...(customShaders.length > 0
        ? [
            {
              label: "Custom Shaders",
              divider: true,
              options: customShaders.map((s) => ({ value: s.id, label: s.name })),
            },
          ]
        : []),
      {
        divider: true,
        options: [{ value: "__new__", label: "+ New Custom Shader…", subtle: true }],
      },
    ];

    return this.renderFloatingBlock(
      title,
      html`
        <div class="fx-root" data-interactive>
          ${!activeLayerId
            ? html`<p class="empty">Select a vector or image layer to add FX.</p>`
            : html`
                <div class="add-row">
                  <flipcel-dropdown
                    label="Add Shader"
                    .groups=${shaderGroups}
                    @select=${(e: CustomEvent<{ value: string }>) => {
                      this.onAddShader(activeLayerId, e.detail.value);
                    }}
                  ></flipcel-dropdown>
                </div>

                ${fxList.length === 0
                  ? html`<p class="empty">No effects on this layer yet.</p>`
                  : html`
                      <div class="fx-list">
                        ${fxList.map((entry, idx) => {
                          const builtin = getBuiltinShader(entry.shaderId);
                          const custom = customMap.get(entry.shaderId);
                          const name = builtin?.name ?? custom?.name ?? "Missing Shader";
                          const code = this.host?.resolveShaderCode(entry.shaderId) ?? "";
                          const specs = code ? parseShaderParams(code) : [];
                          const resolved = resolveParams(specs, entry.params);
                          const isEditingCode = !!custom && this.editingCodeIds.has(entry.id);
                          const isCollapsed = this.collapsedIds.has(entry.id);
                          const compileError =
                            custom && code ? this.host?.validateShader(code) ?? null : null;
                          const hasCustomParams = Object.keys(entry.params).length > 0;

                          return html`
                            <div class="fx-card ${entry.enabled ? "" : "disabled"}">
                              <div class="fx-header">
                                <button
                                  type="button"
                                  class="icon-btn"
                                  title=${entry.enabled ? "Disable effect" : "Enable effect"}
                                  @click=${() =>
                                    this.host?.toggleLayerFx(activeLayerId, entry.id)}
                                >
                                  ${phosphorIcon(entry.enabled ? "eye" : "eye-slash", 14)}
                                </button>
                                ${isEditingCode && custom
                                  ? html`
                                      <input
                                        class="fx-name-input"
                                        type="text"
                                        .value=${custom.name}
                                        aria-label="Shader name"
                                        @change=${(e: Event) =>
                                          this.host?.updateCustomShader(
                                            custom.id,
                                            { name: (e.target as HTMLInputElement).value },
                                            true,
                                          )}
                                      />
                                    `
                                  : html`
                                      <button
                                        type="button"
                                        class="fx-title"
                                        title=${isCollapsed ? "Expand parameters" : "Collapse parameters"}
                                        @click=${() => this.toggleCollapsed(entry.id)}
                                      >
                                        <span class="fx-caret ${isCollapsed ? "" : "open"}">
                                          ${phosphorIcon("caret-right", 11)}
                                        </span>
                                        <span class="fx-title-text">${name}</span>
                                        ${compileError && !isEditingCode
                                          ? html`<span
                                              class="fx-err-badge"
                                              title=${compileError}
                                              >!</span
                                            >`
                                          : nothing}
                                      </button>
                                    `}
                                ${specs.length > 0
                                  ? html`
                                      <button
                                        type="button"
                                        class="icon-btn"
                                        title="Reset parameters to defaults"
                                        ?disabled=${!hasCustomParams}
                                        @click=${() =>
                                          this.host?.resetLayerFxParams(activeLayerId, entry.id)}
                                      >
                                        ${phosphorIcon("arrow-counter-clockwise", 12)}
                                      </button>
                                    `
                                  : nothing}
                                <button
                                  type="button"
                                  class="icon-btn"
                                  title="Move up"
                                  ?disabled=${idx === 0}
                                  @click=${() =>
                                    this.host?.reorderLayerFx(activeLayerId, entry.id, -1)}
                                >
                                  ↑
                                </button>
                                <button
                                  type="button"
                                  class="icon-btn"
                                  title="Move down"
                                  ?disabled=${idx === fxList.length - 1}
                                  @click=${() =>
                                    this.host?.reorderLayerFx(activeLayerId, entry.id, 1)}
                                >
                                  ↓
                                </button>
                                ${custom
                                  ? html`
                                      <button
                                        type="button"
                                        class="icon-btn ${isEditingCode ? "active" : ""}"
                                        title="Edit GLSL"
                                        @click=${() => this.toggleCodeEditor(entry.id)}
                                      >
                                        GLSL
                                      </button>
                                    `
                                  : builtin
                                    ? html`
                                        <button
                                          type="button"
                                          class="icon-btn"
                                          title="Duplicate as custom shader"
                                          @click=${() =>
                                            this.onForkBuiltin(
                                              activeLayerId,
                                              entry,
                                              builtin.name,
                                              builtin.code,
                                            )}
                                        >
                                          ${phosphorIcon("copy", 13)}
                                        </button>
                                      `
                                    : nothing}
                                <button
                                  type="button"
                                  class="icon-btn danger"
                                  title="Remove effect"
                                  @click=${() =>
                                    this.host?.removeLayerFx(activeLayerId, entry.id)}
                                >
                                  ${phosphorIcon("x", 13)}
                                </button>
                              </div>

                              ${!isCollapsed && specs.length > 0
                                ? html`
                                    <div class="params">
                                      ${specs.map((spec) =>
                                        this.renderParamControl(
                                          activeLayerId,
                                          entry,
                                          spec,
                                          resolved[spec.name] ?? spec.default,
                                        ),
                                      )}
                                    </div>
                                  `
                                : nothing}

                              ${isEditingCode && custom
                                ? html`
                                    <div class="code-editor">
                                      <textarea
                                        class="glsl-textarea"
                                        spellcheck="false"
                                        .value=${custom.code}
                                        @input=${(e: Event) => {
                                          const nextCode = (e.target as HTMLTextAreaElement).value;
                                          this.host?.updateCustomShader(
                                            custom.id,
                                            { code: nextCode },
                                            false,
                                          );
                                        }}
                                        @change=${(e: Event) => {
                                          const nextCode = (e.target as HTMLTextAreaElement).value;
                                          this.host?.updateCustomShader(
                                            custom.id,
                                            { code: nextCode },
                                            true,
                                          );
                                        }}
                                      ></textarea>
                                      ${compileError
                                        ? html`<div class="glsl-error">${compileError}</div>`
                                        : html`<div class="glsl-ok">Compiled OK</div>`}
                                      <div class="glsl-help">
                                        Built-ins: <code>u_tex</code>, <code>u_backdrop</code>,
                                        <code>u_time</code>, <code>u_frame</code>,
                                        <code>u_resolution</code>, <code>u_stage_size</code>,
                                        <code>stageUV(uv)</code>, <code>sampleStage(stUv)</code>,
                                        <code>sampleTex(tex, uv)</code>,
                                        <code>sampleBackdrop(uv)</code>,
                                        <code>worldPxToUv(px)</code>.<br />
                                        Params:
                                        <code>uniform float u_x; // default=0.5 min=0 max=1 step=0.01</code>
                                        or <code>options="A,B,C"</code>
                                      </div>
                                      <div class="custom-footer">
                                        <blocky-button
                                          flat
                                          negative
                                          @click=${() => this.host?.deleteCustomShader(custom.id)}
                                          >Delete Shader</blocky-button
                                        >
                                      </div>
                                    </div>
                                  `
                                : nothing}
                            </div>
                          `;
                        })}
                      </div>
                    `}
              `}
        </div>
      `,
    );
  }
}
