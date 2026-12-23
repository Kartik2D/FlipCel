/**
 * Cumulative Potrace -> DCEL Vector Network tracer.
 *
 * Traces a posterized label map back-to-front (largest swatch -> smallest) as
 * cumulative union masks `M_i = {c_i .. c_K}`. Layers `i >= 1` bleed 1px into
 * empty background pixels (`label == 0`) and are clipped razor-clean against
 * `M_0`'s exact silhouette via `PaintMode.InsideAny`, yielding a gap-free
 * planar DCEL vector network in just `K` kernel paints.
 */
import { potrace } from "esm-potrace-wasm";
import type { StageRenderer } from "../render/stage-renderer";
import {
  PaintMode,
  ringBounds,
  ringsToPath2D,
  transformRing,
  translation,
  type Affine,
  type Bounds,
  type Ring,
} from "../vector/kernel";
import { parseSvgRings } from "../vector/rings";
import type { PosterizeResult } from "./posterize";

export interface TracedColorLayer {
  /** Output fill hex (#rrggbb). */
  hex: string;
  /** Traced closed rings in source-image pixel space. */
  rings: Ring[];
}

export interface TracedImageResult {
  width: number;
  height: number;
  /** Ordered bottom -> top; layer 0 is the exact base silhouette. */
  layers: TracedColorLayer[];
}

export interface TraceCurveOptions {
  /** 0 (tight/faithful) .. 100 (smooth/clean curves). */
  smoothness: number;
  /** Optional cancellation check polled between color masks. */
  shouldCancel?: () => boolean;
}

function curveParams(smoothness: number): { opttolerance: number; alphamax: number } {
  const t = Math.max(0, Math.min(1, smoothness / 100));
  return {
    opttolerance: 0.08 + t * t * 1.12,
    alphamax: 0.55 + t * 0.78,
  };
}

let maskCanvas: HTMLCanvasElement | null = null;
let maskCtx: CanvasRenderingContext2D | null = null;

function getMaskCanvas(w: number, h: number): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  if (!maskCanvas) {
    maskCanvas = document.createElement("canvas");
    maskCtx = maskCanvas.getContext("2d");
  }
  if (!maskCtx) throw new Error("2D context unavailable for trace mask");
  if (maskCanvas.width !== w || maskCanvas.height !== h) {
    maskCanvas.width = w;
    maskCanvas.height = h;
  }
  return { canvas: maskCanvas, ctx: maskCtx };
}

/**
 * Trace a posterized label map into `K` cumulative Potrace layers.
 * Returns `null` if cancelled or if there are no active pixels.
 */
export async function tracePosterizedToLayers(
  posterized: PosterizeResult,
  options: TraceCurveOptions,
): Promise<TracedImageResult | null> {
  const { width, height, labels, swatches } = posterized;
  if (width <= 0 || height <= 0 || posterized.activePixels === 0) {
    return { width, height, layers: [] };
  }

  // Order enabled swatches largest -> smallest pixel count.
  const ordered = swatches
    .map((s, idx) => ({ label: idx + 1, hex: s.outputHex, pixels: s.pixels, enabled: s.enabled }))
    .filter((s) => s.enabled && s.pixels > 0)
    .sort((a, b) => b.pixels - a.pixels);

  if (ordered.length === 0) {
    return { width, height, layers: [] };
  }

  const { opttolerance, alphamax } = curveParams(options.smoothness);
  const inSet = new Uint8Array(swatches.length + 1);
  const layers: TracedColorLayer[] = [];

  for (let i = 0; i < ordered.length; i++) {
    if (options.shouldCancel?.()) return null;

    inSet.fill(0);
    for (let j = i; j < ordered.length; j++) {
      inSet[ordered[j]!.label] = 1;
    }

    const bleedIntoEmpty = i > 0;

    // Pass 1: find tight bounding box of active mask pixels.
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        if (!inSet[labels[row + x]!]) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (maxX < minX || maxY < minY) continue;

    if (bleedIntoEmpty) {
      minX = Math.max(0, minX - 1);
      minY = Math.max(0, minY - 1);
      maxX = Math.min(width - 1, maxX + 1);
      maxY = Math.min(height - 1, maxY + 1);
    }

    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    // 1px white border around cropped box ensures Potrace closes edge contours cleanly.
    const mw = bw + 2;
    const mh = bh + 2;
    const imgData = new ImageData(mw, mh);
    const data = imgData.data;
    data.fill(255); // opaque white background

    for (let y = minY; y <= maxY; y++) {
      const row = y * width;
      const outRow = (y - minY + 1) * mw;
      for (let x = minX; x <= maxX; x++) {
        const lbl = labels[row + x]!;
        let on = inSet[lbl] === 1;
        if (!on && bleedIntoEmpty && lbl === 0) {
          // 8-neighbor check: bleed 1px only into empty space, never into other colors.
          outer: for (let dy = -1; dy <= 1; dy++) {
            const ny = y + dy;
            if (ny < 0 || ny >= height) continue;
            const nRow = ny * width;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = x + dx;
              if (nx < 0 || nx >= width) continue;
              if (inSet[labels[nRow + nx]!] === 1) {
                on = true;
                break outer;
              }
            }
          }
        }
        if (on) {
          const o = (outRow + (x - minX + 1)) * 4;
          data[o] = 0;
          data[o + 1] = 0;
          data[o + 2] = 0;
        }
      }
    }

    const { canvas, ctx } = getMaskCanvas(mw, mh);
    ctx.putImageData(imgData, 0, 0);
    const bitmap = await createImageBitmap(canvas);
    let svg = "";
    try {
      svg = await potrace(bitmap, {
        turdsize: 2,
        turnpolicy: 4,
        alphamax,
        opticurve: 1,
        opttolerance,
        threshold: 0.5,
        pathonly: false,
        extractcolors: false,
      });
    } finally {
      bitmap.close();
    }

    if (options.shouldCancel?.()) return null;

    const rings = parseSvgRings(svg, translation(minX - 1, minY - 1));
    if (rings.length > 0) {
      layers.push({ hex: ordered[i]!.hex, rings });
    }
  }

  return { width, height, layers };
}

/**
 * Draw a `TracedImageResult` onto a 2D preview canvas, clipping layers `1..K-1`
 * to layer `0`'s exact silhouette so the preview matches the final DCEL result
 * with zero seams.
 */
export function drawTracedPreview(
  ctx: CanvasRenderingContext2D,
  traced: TracedImageResult,
): void {
  const { width, height, layers } = traced;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (layers.length === 0) return;

  const basePath = ringsToPath2D(layers[0]!.rings);
  ctx.save();
  ctx.fillStyle = layers[0]!.hex;
  ctx.fill(basePath, "evenodd");
  if (layers.length > 1) {
    ctx.clip(basePath, "evenodd");
    for (let i = 1; i < layers.length; i++) {
      ctx.fillStyle = layers[i]!.hex;
      ctx.fill(ringsToPath2D(layers[i]!.rings), "evenodd");
    }
  }
  ctx.restore();
}

function unionBounds(a: Bounds | null, b: Bounds | null): Bounds | null {
  if (!a) return b;
  if (!b) return a;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.width, b.x + b.width);
  const y1 = Math.max(a.y + a.height, b.y + b.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/**
 * Commit `TracedImageResult` directly into the active layer's DCEL vector
 * network, fitted and centered on the stage.
 *
 * Layer 0 establishes the exact outer silhouette (`PaintMode.Over`), and layers
 * `1..K-1` paint with `PaintMode.InsideAny` so the 1px exterior bleed trims
 * cleanly to layer 0's boundary with zero gaps or edge fringes.
 */
export function commitTracedImageToActiveLayer(
  renderer: StageRenderer,
  traced: TracedImageResult,
  options: { stageWidth: number; stageHeight: number },
): boolean {
  const palette = renderer.getPalette();
  const layerId = renderer.getActiveLayerId();
  if (!palette || !layerId || traced.layers.length === 0) return false;

  let bounds: Bounds | null = null;
  for (const layer of traced.layers) {
    bounds = unionBounds(bounds, ringBounds(layer.rings));
  }
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return false;

  const scale = Math.min(options.stageWidth / bounds.width, options.stageHeight / bounds.height);
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const tx = options.stageWidth / 2 - cx * scale;
  const ty = options.stageHeight / 2 - cy * scale;
  const fit: Affine = [scale, 0, 0, scale, tx, ty];

  let painted = false;
  for (let i = 0; i < traced.layers.length; i++) {
    const layer = traced.layers[i]!;
    const rings = layer.rings.map((r) => transformRing(r, fit));
    const fill = palette.fillFor(layer.hex);
    const mode = i === 0 ? PaintMode.Over : PaintMode.InsideAny;
    if (renderer.paint(rings, fill, mode, 0, layerId)) {
      painted = true;
    }
  }
  return painted;
}
