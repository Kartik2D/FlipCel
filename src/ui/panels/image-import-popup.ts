import { html, css, nothing, type TemplateResult } from "lit";
import { customElement, state } from "lit/decorators.js";
import { FloatingPanel } from "../primitives/floating-panel";
import {
  anchorPanelBelowTrigger,
  raisePanelZIndex,
} from "../primitives/panel-anchor";
import {
  canvasToImageData,
  fileToTraceCanvas,
  nearestDocumentColor,
} from "../../import/image-import";
import {
  extractPalette,
  makeSwatch,
  posterizeWithSwatches,
  renderPosterizedRgba,
  rgbBytesToHex,
  smoothRgba,
  swatchesFromDocumentPalette,
  type PosterizeResult,
  type PosterizeSwatch,
} from "../../import/posterize";
import {
  drawTracedPreview,
  tracePosterizedToLayers,
  type TracedImageResult,
} from "../../import/posterize-trace";
import { documentColorsStore } from "../../state";

export type ImageImportDetail = {
  file: File;
  traced: TracedImageResult;
};

type PreviewMode = "posterized" | "vector" | "original";

const TRACE_DEBOUNCE_MS = 220;
const DEFAULT_COLORS = 6;
const DEFAULT_SMOOTH = 1;
const DEFAULT_CLEAN = 6;
const DEFAULT_CURVE_FIT = 45;

/**
 * Prep & trace window for importing a bitmap as a clean DCEL vector network.
 * Posterizes live in OKLab (< 5ms) with choosable/editable swatches, then
 * traces cumulative masks with Potrace on preview or import.
 */
@customElement("flipcel-image-import-popup")
export class FlipCelImageImportPopup extends FloatingPanel {
  static styles = css`
    ${FloatingPanel.styles}

    :host {
      --panel-width: 680px;
      --panel-min-width: 460px;
      height: min(580px, calc(100vh - 16px));
      font-size: 12px;
    }

    .layout {
      position: relative;
      display: grid;
      grid-template-columns: minmax(220px, 1fr) 232px;
      gap: 10px;
      align-items: stretch;
      min-height: 260px;
      height: 100%;
    }

    .preview-col {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
      min-height: 0;
    }

    .preview-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
    }

    .seg {
      display: inline-flex;
      border-radius: var(--flipcel-content-radius, 6px);
      background: var(--flipcel-track-bg, #d8d8d8);
      padding: 2px;
      gap: 2px;
    }

    .seg button,
    .chip-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--flipcel-text-secondary, #555);
      font: inherit;
      font-size: 11px;
      font-weight: 600;
      padding: 4px 8px;
      border-radius: 4px;
      cursor: pointer;
      line-height: 1.1;
    }

    .seg button.active {
      background: var(--flipcel-surface-bg, #fff);
      color: var(--flipcel-text-primary, #111);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);
    }

    .chip-btn {
      background: var(--flipcel-track-bg, #d8d8d8);
      color: var(--flipcel-text-primary, #222);
    }

    .chip-btn.active {
      background: var(--flipcel-accent, #037ffc);
      color: #fff;
    }

    .chip-btn:disabled {
      opacity: 0.45;
      cursor: default;
    }

    .preview {
      position: relative;
      flex: 1 1 auto;
      min-height: 180px;
      box-sizing: border-box;
      touch-action: none;
      cursor: grab;
      border-radius: var(--flipcel-content-radius, 6px);
      background:
        linear-gradient(45deg, #cfcfcf 25%, transparent 25%) 0 0 / 12px 12px,
        linear-gradient(-45deg, #cfcfcf 25%, transparent 25%) 0 6px / 12px 12px,
        linear-gradient(45deg, transparent 75%, #cfcfcf 75%) 6px -6px / 12px 12px,
        linear-gradient(-45deg, transparent 75%, #cfcfcf 75%) -6px 0 / 12px 12px,
        #e8e8e8;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }

    .preview:active {
      cursor: grabbing;
    }

    .preview.picking,
    .preview.picking:active {
      cursor: crosshair;
    }

    .preview canvas {
      display: block;
      max-width: 100%;
      max-height: 100%;
      object-fit: contain;
      transform-origin: center center;
      user-select: none;
      pointer-events: none;
    }

    .preview canvas.crisp {
      image-rendering: pixelated;
    }

    .preview-empty {
      color: var(--flipcel-text-secondary, #6b6b6b);
      font-weight: 500;
    }

    .preview-spin {
      position: absolute;
      inset: 0;
      z-index: 2;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 8px;
      background: rgba(26, 26, 26, 0.35);
      color: #fff;
      font-weight: 600;
      font-size: 12px;
      pointer-events: none;
    }

    .preview-spin[hidden] {
      display: none !important;
    }

    .spin {
      width: 28px;
      height: 28px;
      border: 3px solid rgba(255, 255, 255, 0.35);
      border-top-color: #fff;
      border-radius: 50%;
      animation: flipcel-trace-spin 0.7s linear infinite;
    }

    @keyframes flipcel-trace-spin {
      to {
        transform: rotate(360deg);
      }
    }

    .opts {
      display: flex;
      flex-direction: column;
      gap: 8px;
      min-width: 0;
      min-height: 0;
    }

    .meta {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px;
      color: var(--flipcel-text-secondary, #6b6b6b);
      font-size: 11px;
    }

    .meta .name {
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .meta .dims {
      flex-shrink: 0;
      opacity: 0.8;
      font-variant-numeric: tabular-nums;
    }

    .swatches-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
      padding-top: 4px;
      border-top: 1px solid var(--flipcel-track-bg, #cfcfcf);
    }

    .swatches-title {
      font-size: 11px;
      font-weight: 700;
      color: var(--flipcel-text-secondary, #6b6b6b);
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }

    .swatches-actions {
      display: flex;
      gap: 4px;
    }

    .swatch-list {
      flex: 1 1 auto;
      min-height: 84px;
      max-height: 210px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 4px;
      padding-right: 2px;
    }

    .swatch-row {
      display: grid;
      grid-template-columns: 22px 1fr auto auto auto;
      align-items: center;
      gap: 6px;
      padding: 3px 5px;
      border-radius: 5px;
      background: var(--flipcel-track-bg, rgba(128, 128, 128, 0.12));
    }

    .swatch-row.off {
      opacity: 0.45;
    }

    .color-chip {
      position: relative;
      width: 20px;
      height: 20px;
      border-radius: 4px;
      border: 1px solid rgba(0, 0, 0, 0.25);
      overflow: hidden;
      cursor: pointer;
      flex-shrink: 0;
    }

    .color-chip input[type="color"] {
      position: absolute;
      inset: -4px;
      width: 30px;
      height: 30px;
      opacity: 0;
      cursor: pointer;
    }

    .swatch-info {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }

    .swatch-label {
      display: flex;
      justify-content: space-between;
      font-size: 10px;
      font-variant-numeric: tabular-nums;
      color: var(--flipcel-text-primary, #222);
    }

    .swatch-bar {
      height: 3px;
      border-radius: 2px;
      background: rgba(128, 128, 128, 0.25);
      overflow: hidden;
    }

    .swatch-bar > span {
      display: block;
      height: 100%;
      border-radius: 2px;
    }

    .icon-btn {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--flipcel-text-secondary, #555);
      width: 20px;
      height: 20px;
      padding: 0;
      border-radius: 4px;
      cursor: pointer;
      font-size: 11px;
      line-height: 1;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }

    .icon-btn:hover:not(:disabled) {
      background: rgba(128, 128, 128, 0.2);
      color: var(--flipcel-text-primary, #111);
    }

    .icon-btn.active {
      color: var(--flipcel-accent, #037ffc);
    }

    .icon-btn:disabled {
      opacity: 0.3;
      cursor: default;
    }

    .footer {
      margin-top: auto;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
  `;

  @state() private fileName = "";
  @state() private imgDims = "";
  @state() private importing = false;
  @state() private tracing = false;
  @state() private viewMode: PreviewMode = "posterized";
  @state() private pickingColor = false;

  @state() private colorCount = DEFAULT_COLORS;
  @state() private smooth = DEFAULT_SMOOTH;
  @state() private clean = DEFAULT_CLEAN;
  @state() private curveFit = DEFAULT_CURVE_FIT;
  @state() private useDocPalette = false;

  @state() private swatches: PosterizeSwatch[] = [];
  @state() private backgroundIndex = -1;
  @state() private activePixels = 0;

  private file: File | null = null;
  private sourceCanvas: HTMLCanvasElement | null = null;
  private sourceRgba: Uint8ClampedArray | null = null;
  private smoothedCache: { radius: number; rgba: Uint8ClampedArray } | null = null;
  private posterized: PosterizeResult | null = null;
  private posterizedRgba: Uint8ClampedArray<ArrayBuffer> | null = null;

  private traced: TracedImageResult | null = null;
  private tracedKey = "";
  private traceTimer: number | null = null;
  private traceGen = 0;

  private previewWellEl: HTMLElement | null = null;
  private view = { x: 0, y: 0, s: 1 };
  private drag: { x: number; y: number } | null = null;
  private pinch: { d: number; cx: number; cy: number } | null = null;
  private pointers = new Map<number, { x: number; y: number }>();

  private resetState() {
    if (this.traceTimer !== null) {
      window.clearTimeout(this.traceTimer);
      this.traceTimer = null;
    }
    this.traceGen += 1;
    this.sourceCanvas = null;
    this.sourceRgba = null;
    this.smoothedCache = null;
    this.posterized = null;
    this.posterizedRgba = null;
    this.traced = null;
    this.tracedKey = "";
    this.swatches = [];
    this.backgroundIndex = -1;
    this.activePixels = 0;
    this.imgDims = "";
    this.tracing = false;
    this.pickingColor = false;
    this.viewMode = "posterized";
    this.view = { x: 0, y: 0, s: 1 };
    this.drag = null;
    this.pinch = null;
    this.pointers.clear();
  }

  private workingRgba(): Uint8ClampedArray | null {
    if (!this.sourceCanvas || !this.sourceRgba) return null;
    if (this.smooth === 0) return this.sourceRgba;
    if (this.smoothedCache && this.smoothedCache.radius === this.smooth) {
      return this.smoothedCache.rgba;
    }
    const rgba = smoothRgba(
      this.sourceRgba,
      this.sourceCanvas.width,
      this.sourceCanvas.height,
      this.smooth,
    );
    this.smoothedCache = { radius: this.smooth, rgba };
    return rgba;
  }

  private traceStateKey(): string {
    const sw = this.swatches
      .map((s) => `${s.sourceHex}>${s.outputHex}:${s.enabled ? 1 : 0}`)
      .join(",");
    return `${this.smooth}|${this.clean}|${this.curveFit}|${sw}`;
  }

  /** Re-extract unlocked swatches from the working image and re-posterize. */
  private reextractSwatches(keepLocked = true) {
    const rgba = this.workingRgba();
    if (!rgba || !this.sourceCanvas) return;
    const { width, height } = this.sourceCanvas;
    if (this.useDocPalette) {
      const docColors = documentColorsStore.get();
      if (docColors.length > 0) {
        this.swatches = swatchesFromDocumentPalette(rgba, width, height, docColors);
        this.reposterize();
        return;
      }
    }
    const locked = keepLocked ? this.swatches.filter((s) => s.locked) : [];
    const target = Math.max(this.colorCount, locked.length);
    this.swatches = extractPalette(rgba, width, height, target, locked);
    this.reposterize();
  }

  /** Fast synchronous label-map + instant canvas update (< 5ms). */
  private reposterize() {
    const rgba = this.workingRgba();
    if (!rgba || !this.sourceCanvas) return;
    const { width, height } = this.sourceCanvas;
    const res = posterizeWithSwatches(
      rgba,
      width,
      height,
      this.swatches,
      this.clean,
      this.smooth > 0,
    );
    this.posterized = res;
    this.swatches = res.swatches;
    this.backgroundIndex = res.backgroundIndex;
    this.activePixels = res.activePixels;
    this.posterizedRgba = renderPosterizedRgba(res, this.posterizedRgba ?? undefined);

    if (this.tracedKey !== this.traceStateKey()) {
      this.traced = null;
    }

    this.paintPreviewCanvas();
    if (this.viewMode === "vector") {
      this.scheduleVectorPreview();
    }
  }

  private paintPreviewCanvas() {
    const canvas = this.renderRoot.querySelector(
      ".preview canvas",
    ) as HTMLCanvasElement | null;
    if (!canvas || !this.sourceCanvas) return;
    const { width, height } = this.sourceCanvas;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    if (this.viewMode === "original") {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(this.sourceCanvas, 0, 0);
    } else if (this.viewMode === "vector" && this.traced) {
      drawTracedPreview(ctx, this.traced);
    } else if (this.posterizedRgba) {
      const img = new ImageData(this.posterizedRgba, width, height);
      ctx.putImageData(img, 0, 0);
    }
    this.applyView();
  }

  private scheduleVectorPreview() {
    if (this.traceTimer !== null) window.clearTimeout(this.traceTimer);
    if (this.traced && this.tracedKey === this.traceStateKey()) {
      this.paintPreviewCanvas();
      return;
    }
    this.traceTimer = window.setTimeout(() => {
      this.traceTimer = null;
      void this.runVectorTrace();
    }, TRACE_DEBOUNCE_MS);
  }

  private async runVectorTrace(): Promise<TracedImageResult | null> {
    if (!this.posterized) return null;
    const key = this.traceStateKey();
    if (this.traced && this.tracedKey === key) return this.traced;

    const gen = ++this.traceGen;
    this.tracing = true;
    try {
      const result = await tracePosterizedToLayers(this.posterized, {
        smoothness: this.curveFit,
        shouldCancel: () => gen !== this.traceGen,
      });
      if (gen !== this.traceGen || !result) return null;
      this.traced = result;
      this.tracedKey = key;
      if (this.viewMode === "vector") {
        this.paintPreviewCanvas();
      }
      return result;
    } catch (err) {
      console.error("Image trace failed", err);
      return null;
    } finally {
      if (gen === this.traceGen) this.tracing = false;
    }
  }

  async openForFile(file: File, anchor?: HTMLElement | null): Promise<void> {
    this.file = file;
    this.fileName = file.name;
    this.importing = false;
    this.resetState();
    this.style.display = "";

    const place = () => {
      this.bindPreviewCam();
      if (!this.style.left) {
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
      }
      raisePanelZIndex(this);
      this.playShowAnimation();
      if (this.blockHeight == null) {
        const h = this.getBoundingClientRect().height;
        if (h > 0) this.blockHeight = Math.round(h);
      }
    };
    requestAnimationFrame(place);

    try {
      const canvas = await fileToTraceCanvas(file);
      this.sourceCanvas = canvas;
      this.sourceRgba = canvasToImageData(canvas).data;
      this.imgDims = `${canvas.width}×${canvas.height}`;
      this.reextractSwatches(false);
      await this.updateComplete;
      this.bindPreviewCam();
      this.paintPreviewCanvas();
    } catch (err) {
      console.error("Image open failed", err);
      this.resetState();
    }
  }

  private async importNow() {
    if (this.importing || !this.file || !this.posterized || this.activePixels === 0) return;
    this.importing = true;
    try {
      const traced = await this.runVectorTrace();
      if (!this.file || !traced || traced.layers.length === 0) {
        this.importing = false;
        return;
      }
      this.dispatchEvent(
        new CustomEvent<ImageImportDetail>("image-import", {
          detail: { file: this.file, traced },
          bubbles: true,
          composed: true,
        }),
      );
    } catch (err) {
      console.error("Image import failed", err);
      this.importing = false;
    }
  }

  importFinished() {
    this.importing = false;
    this.file = null;
    this.resetState();
    this.hidePanel();
  }

  override hidePanel() {
    if (!this.importing) {
      this.file = null;
      this.resetState();
    }
    super.hidePanel();
  }

  override connectedCallback() {
    super.connectedCallback();
    this.pinned = true;
    this.showPinnedClose = true;
    this.draggable = true;
    this.resizable = true;
    this.masonry = false;
  }

  protected override canPreviewDockHover(): boolean {
    return false;
  }

  protected override onDragCommitted() {
    this.pinned = true;
  }

  override disconnectedCallback() {
    this.unbindPreviewCam();
    super.disconnectedCallback();
  }

  // ------------------------------------------------------------
  // Swatch Actions
  // ------------------------------------------------------------

  private toggleSwatch(id: number) {
    this.swatches = this.swatches.map((s) =>
      s.id === id ? { ...s, enabled: !s.enabled } : s,
    );
    this.reposterize();
  }

  private toggleLock(id: number) {
    this.swatches = this.swatches.map((s) =>
      s.id === id ? { ...s, locked: !s.locked } : s,
    );
  }

  private recolorSwatch(id: number, hex: string) {
    const next = hex.toLowerCase();
    this.swatches = this.swatches.map((s) =>
      s.id === id ? { ...s, outputHex: next } : s,
    );
    if (this.posterized) {
      this.posterized = { ...this.posterized, swatches: this.swatches };
      this.posterizedRgba = renderPosterizedRgba(
        this.posterized,
        this.posterizedRgba ?? undefined,
      );
      this.traced = null;
      this.paintPreviewCanvas();
      if (this.viewMode === "vector") this.scheduleVectorPreview();
    }
  }

  private deleteSwatch(id: number) {
    if (this.swatches.length <= 1) return;
    this.swatches = this.swatches.filter((s) => s.id !== id);
    this.reposterize();
  }

  private toggleDropBackground() {
    if (this.backgroundIndex < 0 || !this.swatches[this.backgroundIndex]) return;
    const bg = this.swatches[this.backgroundIndex]!;
    this.toggleSwatch(bg.id);
  }

  private toggleDocPalette() {
    this.useDocPalette = !this.useDocPalette;
    this.reextractSwatches(false);
  }

  private snapSwatchesToDocPalette() {
    const docColors = documentColorsStore.get();
    if (docColors.length === 0) return;
    this.swatches = this.swatches.map((s) => ({
      ...s,
      outputHex: nearestDocumentColor(s.outputHex, docColors),
    }));
    if (this.posterized) {
      this.posterized = { ...this.posterized, swatches: this.swatches };
      this.posterizedRgba = renderPosterizedRgba(
        this.posterized,
        this.posterizedRgba ?? undefined,
      );
      this.traced = null;
      this.paintPreviewCanvas();
      if (this.viewMode === "vector") this.scheduleVectorPreview();
    }
  }

  private pickColorAtPointer(e: PointerEvent) {
    const canvas = this.renderRoot.querySelector(
      ".preview canvas",
    ) as HTMLCanvasElement | null;
    if (!canvas || !this.sourceCanvas || !this.sourceRgba) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const px = Math.floor(((e.clientX - rect.left) / rect.width) * this.sourceCanvas.width);
    const py = Math.floor(((e.clientY - rect.top) / rect.height) * this.sourceCanvas.height);
    if (px < 0 || py < 0 || px >= this.sourceCanvas.width || py >= this.sourceCanvas.height) {
      return;
    }
    const i = (py * this.sourceCanvas.width + px) * 4;
    if (this.sourceRgba[i + 3]! < 128) return;
    const hex = rgbBytesToHex(this.sourceRgba[i]!, this.sourceRgba[i + 1]!, this.sourceRgba[i + 2]!);
    if (this.swatches.some((s) => s.sourceHex === hex)) {
      this.pickingColor = false;
      return;
    }
    this.useDocPalette = false;
    this.swatches = [...this.swatches, makeSwatch(hex, { locked: true })];
    this.colorCount = Math.min(16, Math.max(this.colorCount, this.swatches.length));
    this.pickingColor = false;
    this.reposterize();
  }

  // ------------------------------------------------------------
  // Preview Camera
  // ------------------------------------------------------------

  private bindPreviewCam() {
    const well = this.renderRoot.querySelector(".preview") as HTMLElement | null;
    if (!well || well === this.previewWellEl) return;
    this.unbindPreviewCam();
    this.previewWellEl = well;
    well.addEventListener("wheel", this.onPreviewWheel, { passive: false });
    well.addEventListener("pointerdown", this.onPreviewPointerDown);
    well.addEventListener("pointermove", this.onPreviewPointerMove);
    well.addEventListener("pointerup", this.onPreviewPointerUp);
    well.addEventListener("pointercancel", this.onPreviewPointerUp);
  }

  private unbindPreviewCam() {
    const well = this.previewWellEl;
    if (!well) return;
    well.removeEventListener("wheel", this.onPreviewWheel);
    well.removeEventListener("pointerdown", this.onPreviewPointerDown);
    well.removeEventListener("pointermove", this.onPreviewPointerMove);
    well.removeEventListener("pointerup", this.onPreviewPointerUp);
    well.removeEventListener("pointercancel", this.onPreviewPointerUp);
    this.previewWellEl = null;
  }

  private applyView() {
    const canvas = this.renderRoot.querySelector(
      ".preview canvas",
    ) as HTMLCanvasElement | null;
    if (!canvas) return;
    canvas.style.transform = `translate(${this.view.x}px, ${this.view.y}px) scale(${this.view.s})`;
  }

  private onPreviewWheel = (e: WheelEvent) => {
    e.preventDefault();
    const well = this.previewWellEl;
    if (!well) return;
    const r = well.getBoundingClientRect();
    const mx = e.clientX - r.left - r.width / 2;
    const my = e.clientY - r.top - r.height / 2;
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    const dx = e.deltaMode === 1 ? e.deltaX * 16 : e.deltaX;
    if (e.shiftKey) {
      this.view.x -= dx || dy;
      this.view.y -= dy;
    } else {
      const next = Math.min(16, Math.max(0.1, this.view.s * (1 - dy * 0.001)));
      const k = next / this.view.s;
      this.view.x = mx - (mx - this.view.x) * k;
      this.view.y = my - (my - this.view.y) * k;
      this.view.s = next;
    }
    this.applyView();
  };

  private onPreviewPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 && e.button !== 1) return;
    if (this.pickingColor && e.button === 0) {
      e.preventDefault();
      this.pickColorAtPointer(e);
      return;
    }
    const well = this.previewWellEl;
    if (!well) return;
    e.preventDefault();
    well.setPointerCapture(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pointers.size >= 2) {
      const pts = [...this.pointers.values()];
      const a = pts[0]!;
      const b = pts[1]!;
      this.pinch = {
        d: Math.hypot(b.x - a.x, b.y - a.y),
        cx: (a.x + b.x) / 2,
        cy: (a.y + b.y) / 2,
      };
      this.drag = null;
      return;
    }
    this.drag = { x: e.clientX, y: e.clientY };
  };

  private onPreviewPointerMove = (e: PointerEvent) => {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (this.pinch && this.pointers.size >= 2) {
      const pts = [...this.pointers.values()];
      const a = pts[0]!;
      const b = pts[1]!;
      const d = Math.hypot(b.x - a.x, b.y - a.y);
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      if (this.pinch.d > 0) {
        this.view.s = Math.min(16, Math.max(0.1, this.view.s * (d / this.pinch.d)));
      }
      this.view.x += cx - this.pinch.cx;
      this.view.y += cy - this.pinch.cy;
      this.pinch = { d, cx, cy };
      this.applyView();
      return;
    }
    if (this.drag) {
      this.view.x += e.clientX - this.drag.x;
      this.view.y += e.clientY - this.drag.y;
      this.drag = { x: e.clientX, y: e.clientY };
      this.applyView();
    }
  };

  private onPreviewPointerUp = (e: PointerEvent) => {
    this.pointers.delete(e.pointerId);
    const well = this.previewWellEl;
    if (well?.hasPointerCapture(e.pointerId)) well.releasePointerCapture(e.pointerId);
    if (this.pointers.size >= 2) {
      const pts = [...this.pointers.values()];
      const a = pts[0]!;
      const b = pts[1]!;
      this.pinch = {
        d: Math.hypot(b.x - a.x, b.y - a.y),
        cx: (a.x + b.x) / 2,
        cy: (a.y + b.y) / 2,
      };
      this.drag = null;
      return;
    }
    this.pinch = null;
    const leftover = [...this.pointers.values()][0];
    this.drag = leftover ? { x: leftover.x, y: leftover.y } : null;
  };

  private setViewMode(mode: PreviewMode) {
    this.viewMode = mode;
    this.paintPreviewCanvas();
    if (mode === "vector") {
      void this.runVectorTrace();
    }
  }

  private slider(
    label: string,
    value: number,
    min: number,
    max: number,
    step: number,
    display: string,
    onChange: (n: number) => void,
  ): TemplateResult {
    return html`
      <flipcel-slider
        .label=${label}
        .min=${min}
        .max=${max}
        .step=${step}
        .value=${value}
        .displayValue=${display}
        @input=${(e: Event) => {
          onChange(Number((e.currentTarget as HTMLElement & { value: number }).value));
        }}
      ></flipcel-slider>
    `;
  }

  render() {
    const totalOpaque = this.swatches.reduce((acc, s) => acc + s.pixels, 0) || 1;
    const bgSwatch =
      this.backgroundIndex >= 0 ? this.swatches[this.backgroundIndex] : null;
    const bgDropped = bgSwatch ? !bgSwatch.enabled : false;
    const hasDocColors = documentColorsStore.get().length > 0;
    const sortedSwatches = [...this.swatches].sort((a, b) => b.pixels - a.pixels);

    return this.renderFloatingBlock(
      "Import image",
      html`
        <div class="layout">
          <div class="preview-col">
            <div class="preview-bar">
              <div class="seg" role="tablist">
                <button
                  type="button"
                  class=${this.viewMode === "posterized" ? "active" : ""}
                  @click=${() => this.setViewMode("posterized")}
                >Posterized</button>
                <button
                  type="button"
                  class=${this.viewMode === "vector" ? "active" : ""}
                  @click=${() => this.setViewMode("vector")}
                >Vector</button>
                <button
                  type="button"
                  class=${this.viewMode === "original" ? "active" : ""}
                  @click=${() => this.setViewMode("original")}
                >Original</button>
              </div>
              <button
                type="button"
                class="chip-btn ${this.pickingColor ? "active" : ""}"
                title="Click on the image to add a color swatch"
                ?disabled=${!this.sourceCanvas}
                @click=${() => {
                  this.pickingColor = !this.pickingColor;
                }}
              >${this.pickingColor ? "Click image…" : "+ Pick color"}</button>
            </div>

            <div class="preview ${this.pickingColor ? "picking" : ""}">
              ${this.sourceCanvas
                ? html`<canvas class=${this.viewMode === "posterized" ? "crisp" : ""}></canvas>`
                : html`<span class="preview-empty">Loading…</span>`}
              <div class="preview-spin" ?hidden=${!this.tracing}>
                <div class="spin"></div>
                <span>Tracing vectors…</span>
              </div>
            </div>
          </div>

          <div class="opts">
            <div class="meta">
              <span class="name" title=${this.fileName}>${this.fileName || "image"}</span>
              ${this.imgDims ? html`<span class="dims">${this.imgDims}</span>` : nothing}
            </div>

            ${this.slider(
              "Colors",
              this.colorCount,
              2,
              16,
              1,
              String(this.colorCount),
              (n) => {
                this.useDocPalette = false;
                this.colorCount = n;
                this.reextractSwatches(true);
              },
            )}
            ${this.slider(
              "Smooth",
              this.smooth,
              0,
              5,
              1,
              this.smooth === 0 ? "off" : String(this.smooth),
              (n) => {
                this.smooth = n;
                this.reposterize();
              },
            )}
            ${this.slider(
              "Clean",
              this.clean,
              0,
              64,
              1,
              this.clean === 0 ? "off" : String(this.clean),
              (n) => {
                this.clean = n;
                this.reposterize();
              },
            )}
            ${this.slider(
              "Curve fit",
              this.curveFit,
              0,
              100,
              1,
              `${this.curveFit}%`,
              (n) => {
                this.curveFit = n;
                this.traced = null;
                if (this.viewMode === "vector") this.scheduleVectorPreview();
              },
            )}

            <div class="swatches-header">
              <span class="swatches-title">Colors (${this.swatches.filter((s) => s.enabled).length}/${this.swatches.length})</span>
              <div class="swatches-actions">
                ${bgSwatch
                  ? html`<button
                      type="button"
                      class="chip-btn ${bgDropped ? "active" : ""}"
                      title="Exclude detected border background color"
                      @click=${() => this.toggleDropBackground()}
                    >${bgDropped ? "Keep BG" : "Drop BG"}</button>`
                  : nothing}
                ${hasDocColors
                  ? html`<button
                      type="button"
                      class="chip-btn ${this.useDocPalette ? "active" : ""}"
                      title="Quantize using document palette colors"
                      @click=${() => this.toggleDocPalette()}
                    >Doc</button>`
                  : nothing}
                ${hasDocColors && !this.useDocPalette
                  ? html`<button
                      type="button"
                      class="chip-btn"
                      title="Snap output swatch colors to nearest document color"
                      @click=${() => this.snapSwatchesToDocPalette()}
                    >Snap</button>`
                  : nothing}
              </div>
            </div>

            <div class="swatch-list">
              ${sortedSwatches.map((s) => {
                const pct = Math.max(0, Math.round((s.pixels / totalOpaque) * 100));
                return html`
                  <div class="swatch-row ${s.enabled ? "" : "off"}">
                    <label class="color-chip" style="background:${s.outputHex}" title="Change fill color">
                      <input
                        type="color"
                        .value=${s.outputHex}
                        @input=${(e: Event) => {
                          this.recolorSwatch(s.id, (e.currentTarget as HTMLInputElement).value);
                        }}
                      />
                    </label>
                    <div class="swatch-info">
                      <div class="swatch-label">
                        <span>${s.outputHex.toUpperCase()}</span>
                        <span>${pct}%</span>
                      </div>
                      <div class="swatch-bar">
                        <span style="width:${pct}%;background:${s.outputHex}"></span>
                      </div>
                    </div>
                    <button
                      type="button"
                      class="icon-btn ${s.locked ? "active" : ""}"
                      title=${s.locked ? "Unlock swatch" : "Lock swatch"}
                      @click=${() => this.toggleLock(s.id)}
                    >${s.locked ? "★" : "☆"}</button>
                    <button
                      type="button"
                      class="icon-btn ${s.enabled ? "active" : ""}"
                      title=${s.enabled ? "Exclude color (transparent)" : "Include color"}
                      @click=${() => this.toggleSwatch(s.id)}
                    >${s.enabled ? "●" : "○"}</button>
                    <button
                      type="button"
                      class="icon-btn"
                      title="Merge into nearest color"
                      ?disabled=${this.swatches.length <= 1}
                      @click=${() => this.deleteSwatch(s.id)}
                    >×</button>
                  </div>
                `;
              })}
            </div>

            <div class="footer">
              <blocky-button
                flat
                accent
                stretch
                ?disabled=${this.importing || this.activePixels === 0}
                @click=${() => void this.importNow()}
              >${this.importing ? "Tracing…" : "Import"}</blocky-button>
            </div>
          </div>
        </div>
      `,
    );
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "flipcel-image-import-popup": FlipCelImageImportPopup;
  }
}
