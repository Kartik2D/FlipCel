/**
 * Fast perceptual image posterizer (OKLab Median-Cut + K-Means + gap-free
 * label-space despeckle) for FlipCel's image import prep window.
 *
 * Pure TypeScript over raw RGBA buffers — runs in < 5ms for live 60fps
 * interactive preview and is directly testable in Node without a DOM.
 */

export interface PosterizeSwatch {
  id: number;
  /** Color used for matching pixels in the source image (#rrggbb). */
  sourceHex: string;
  /** Output fill color painted into preview and vector layer (#rrggbb). */
  outputHex: string;
  /** When false, pixels matched to this swatch become transparent (excluded). */
  enabled: boolean;
  /** When true, auto-quantization preserves this swatch as a fixed centroid. */
  locked: boolean;
  /** Opaque pixel count assigned to this swatch in the current label map. */
  pixels: number;
}

export interface PosterizeResult {
  width: number;
  height: number;
  /**
   * Per-pixel 1-based swatch index (`1..swatches.length`), or `0` for
   * transparent / excluded pixels.
   */
  labels: Uint8Array;
  /** Updated swatches with fresh pixel counts. */
  swatches: PosterizeSwatch[];
  /** Total non-empty pixels after exclusion. */
  activePixels: number;
  /** Suggested 0-based swatch index for "Drop Background", or -1. */
  backgroundIndex: number;
}

// ------------------------------------------------------------
// Fast sRGB <-> OKLab conversion with precomputed linear LUT
// ------------------------------------------------------------

const SRGB_TO_LIN = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const s = i / 255;
  SRGB_TO_LIN[i] = s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function linToSrgbByte(c: number): number {
  const clamped = c <= 0 ? 0 : c >= 1 ? 1 : c;
  const s =
    clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(s * 255)));
}

export type Lab = [number, number, number];

export function rgbToOklab(r: number, g: number, b: number): Lab {
  const lr = SRGB_TO_LIN[r & 255]!;
  const lg = SRGB_TO_LIN[g & 255]!;
  const lb = SRGB_TO_LIN[b & 255]!;
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

export function oklabToRgb(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    linToSrgbByte(+4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    linToSrgbByte(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    linToSrgbByte(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

export function rgbBytesToHex(r: number, g: number, b: number): string {
  const hex = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

export function hexToRgbBytes(hex: string): [number, number, number] {
  const h = hex.startsWith("#") ? hex.slice(1) : hex;
  if (h.length < 6) return [0, 0, 0];
  const n = parseInt(h.slice(0, 6), 16);
  if (Number.isNaN(n)) return [0, 0, 0];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function oklabDistSq(a: Lab, b: Lab): number {
  const dL = a[0] - b[0];
  const da = a[1] - b[1];
  const db = a[2] - b[2];
  return dL * dL + da * da + db * db;
}

// ------------------------------------------------------------
// Separable alpha-aware box blur (pre-smoothing)
// ------------------------------------------------------------

/**
 * Smooth RGBA image with an alpha-weighted separable box blur (`radius` 0..5).
 * Two passes approximate a clean tent/Gaussian pre-filter that removes JPEG
 * noise and color fringing without darkening transparent edges.
 */
export function smoothRgba(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
): Uint8ClampedArray {
  const r = Math.max(0, Math.min(8, Math.round(radius)));
  if (r === 0) return src;
  const len = width * height * 4;
  let cur = new Uint8ClampedArray(src);
  let tmp = new Uint8ClampedArray(len);

  for (let pass = 0; pass < 2; pass++) {
    // Horizontal pass
    for (let y = 0; y < height; y++) {
      const row = y * width;
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      let count = 0;
      for (let x = 0; x <= Math.min(r, width - 1); x++) {
        const i = (row + x) * 4;
        const a = cur[i + 3]!;
        sr += cur[i]! * a;
        sg += cur[i + 1]! * a;
        sb += cur[i + 2]! * a;
        sa += a;
        count++;
      }
      for (let x = 0; x < width; x++) {
        const o = (row + x) * 4;
        if (sa > 0) {
          tmp[o] = Math.round(sr / sa);
          tmp[o + 1] = Math.round(sg / sa);
          tmp[o + 2] = Math.round(sb / sa);
          tmp[o + 3] = Math.round(sa / count);
        } else {
          tmp[o] = 0;
          tmp[o + 1] = 0;
          tmp[o + 2] = 0;
          tmp[o + 3] = 0;
        }
        const addX = x + r + 1;
        if (addX < width) {
          const i = (row + addX) * 4;
          const a = cur[i + 3]!;
          sr += cur[i]! * a;
          sg += cur[i + 1]! * a;
          sb += cur[i + 2]! * a;
          sa += a;
          count++;
        }
        const remX = x - r;
        if (remX >= 0) {
          const i = (row + remX) * 4;
          const a = cur[i + 3]!;
          sr -= cur[i]! * a;
          sg -= cur[i + 1]! * a;
          sb -= cur[i + 2]! * a;
          sa -= a;
          count--;
        }
      }
    }
    // Vertical pass
    for (let x = 0; x < width; x++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      let count = 0;
      for (let y = 0; y <= Math.min(r, height - 1); y++) {
        const i = (y * width + x) * 4;
        const a = tmp[i + 3]!;
        sr += tmp[i]! * a;
        sg += tmp[i + 1]! * a;
        sb += tmp[i + 2]! * a;
        sa += a;
        count++;
      }
      for (let y = 0; y < height; y++) {
        const o = (y * width + x) * 4;
        if (sa > 0) {
          cur[o] = Math.round(sr / sa);
          cur[o + 1] = Math.round(sg / sa);
          cur[o + 2] = Math.round(sb / sa);
          cur[o + 3] = Math.round(sa / count);
        } else {
          cur[o] = 0;
          cur[o + 1] = 0;
          cur[o + 2] = 0;
          cur[o + 3] = 0;
        }
        const addY = y + r + 1;
        if (addY < height) {
          const i = (addY * width + x) * 4;
          const a = tmp[i + 3]!;
          sr += tmp[i]! * a;
          sg += tmp[i + 1]! * a;
          sb += tmp[i + 2]! * a;
          sa += a;
          count++;
        }
        const remY = y - r;
        if (remY >= 0) {
          const i = (remY * width + x) * 4;
          const a = tmp[i + 3]!;
          sr -= tmp[i]! * a;
          sg -= tmp[i + 1]! * a;
          sb -= tmp[i + 2]! * a;
          sa -= a;
          count--;
        }
      }
    }
  }
  return cur;
}

// ------------------------------------------------------------
// Palette Extraction (OKLab Median-Cut + K-Means polish)
// ------------------------------------------------------------

let nextSwatchId = 1;

export function makeSwatch(
  sourceHex: string,
  opts: Partial<Pick<PosterizeSwatch, "outputHex" | "enabled" | "locked">> = {},
): PosterizeSwatch {
  return {
    id: nextSwatchId++,
    sourceHex: sourceHex.toLowerCase(),
    outputHex: (opts.outputHex ?? sourceHex).toLowerCase(),
    enabled: opts.enabled ?? true,
    locked: opts.locked ?? false,
    pixels: 0,
  };
}

/**
 * Extract `targetCount` perceptual palette swatches in OKLab.
 * Any `locked` swatches are preserved as fixed centroids; remaining slots
 * are discovered via Median-Cut + K-Means over a deterministic pixel sample.
 */
export function extractPalette(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  targetCount: number,
  locked: readonly PosterizeSwatch[] = [],
): PosterizeSwatch[] {
  const k = Math.max(1, Math.min(24, Math.round(targetCount)));
  const totalPixels = width * height;
  if (totalPixels === 0) return locked.map((s) => ({ ...s }));

  // Deterministic uniform subsample (~16k pixels max) in OKLab.
  const stride = Math.max(1, Math.floor(totalPixels / 16384));
  const samples: Lab[] = [];
  for (let p = 0; p < totalPixels; p += stride) {
    const i = p * 4;
    if (rgba[i + 3]! < 128) continue;
    samples.push(rgbToOklab(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!));
  }
  if (samples.length === 0) return locked.map((s) => ({ ...s }));

  const fixedLabs: Lab[] = locked.map((s) => {
    const [r, g, b] = hexToRgbBytes(s.sourceHex);
    return rgbToOklab(r, g, b);
  });

  const extraNeeded = Math.max(0, k - locked.length);
  const centroids: Lab[] = [...fixedLabs];

  if (extraNeeded > 0) {
    // Median-Cut seeding over samples.
    type Bucket = Lab[];
    const buckets: Bucket[] = [samples.slice()];
    while (buckets.length < extraNeeded + fixedLabs.length) {
      let bestIdx = -1;
      let bestScore = -1;
      let bestAxis = 0;
      for (let bi = 0; bi < buckets.length; bi++) {
        const b = buckets[bi]!;
        if (b.length < 2) continue;
        let min0 = Infinity, max0 = -Infinity;
        let min1 = Infinity, max1 = -Infinity;
        let min2 = Infinity, max2 = -Infinity;
        for (let j = 0; j < b.length; j++) {
          const s = b[j]!;
          if (s[0] < min0) min0 = s[0];
          if (s[0] > max0) max0 = s[0];
          if (s[1] < min1) min1 = s[1];
          if (s[1] > max1) max1 = s[1];
          if (s[2] < min2) min2 = s[2];
          if (s[2] > max2) max2 = s[2];
        }
        const r0 = max0 - min0;
        const r1 = max1 - min1;
        const r2 = max2 - min2;
        const axis = r0 >= r1 && r0 >= r2 ? 0 : r1 >= r2 ? 1 : 2;
        const span = axis === 0 ? r0 : axis === 1 ? r1 : r2;
        // Weight span slightly by sqrt(size) so huge regions split cleanly too.
        const score = span * Math.sqrt(b.length);
        if (span > 1e-4 && score > bestScore) {
          bestScore = score;
          bestIdx = bi;
          bestAxis = axis;
        }
      }
      if (bestIdx < 0) break;
      const bucket = buckets.splice(bestIdx, 1)[0]!;
      bucket.sort((a, b) => a[bestAxis]! - b[bestAxis]!);
      const mid = bucket.length >> 1;
      buckets.push(bucket.slice(0, mid), bucket.slice(mid));
    }

    // Rank bucket means by distance from existing locked centroids.
    const candidates: Array<{ lab: Lab; count: number }> = buckets.map((b) => {
      let s0 = 0, s1 = 0, s2 = 0;
      for (const p of b) {
        s0 += p[0];
        s1 += p[1];
        s2 += p[2];
      }
      const n = Math.max(1, b.length);
      return { lab: [s0 / n, s1 / n, s2 / n] as Lab, count: b.length };
    });
    candidates.sort((a, b) => b.count - a.count);

    for (const c of candidates) {
      if (centroids.length >= k) break;
      let tooClose = false;
      for (const existing of centroids) {
        if (oklabDistSq(c.lab, existing) < 0.0004) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) centroids.push(c.lab);
    }
  }

  // K-Means refinement in OKLab (fixed centroids stay pinned).
  const fixedCount = fixedLabs.length;
  const cCount = centroids.length;
  if (cCount > fixedCount) {
    const sumL = new Float64Array(cCount);
    const sumA = new Float64Array(cCount);
    const sumB = new Float64Array(cCount);
    const counts = new Int32Array(cCount);

    for (let iter = 0; iter < 8; iter++) {
      sumL.fill(0);
      sumA.fill(0);
      sumB.fill(0);
      counts.fill(0);
      for (let j = 0; j < samples.length; j++) {
        const s = samples[j]!;
        let best = 0;
        let bestD = Infinity;
        for (let ci = 0; ci < cCount; ci++) {
          const d = oklabDistSq(s, centroids[ci]!);
          if (d < bestD) {
            bestD = d;
            best = ci;
          }
        }
        sumL[best] += s[0];
        sumA[best] += s[1];
        sumB[best] += s[2];
        counts[best]++;
      }
      let moved = 0;
      for (let ci = fixedCount; ci < cCount; ci++) {
        const n = counts[ci]!;
        if (n === 0) continue;
        const nL = sumL[ci]! / n;
        const nA = sumA[ci]! / n;
        const nB = sumB[ci]! / n;
        const prev = centroids[ci]!;
        moved = Math.max(moved, Math.abs(nL - prev[0]) + Math.abs(nA - prev[1]) + Math.abs(nB - prev[2]));
        centroids[ci] = [nL, nA, nB];
      }
      if (moved < 1e-4) break;
    }
  }

  const out: PosterizeSwatch[] = locked.map((s) => ({ ...s, pixels: 0 }));
  const seenHex = new Set(out.map((s) => s.sourceHex));
  for (let ci = fixedCount; ci < cCount; ci++) {
    const lab = centroids[ci]!;
    const [r, g, b] = oklabToRgb(lab[0], lab[1], lab[2]);
    const hex = rgbBytesToHex(r, g, b);
    if (seenHex.has(hex)) continue;
    seenHex.add(hex);
    out.push(makeSwatch(hex));
  }
  return out;
}

/**
 * Build swatches restricted to a document palette, keeping only colors that
 * actually receive pixels in the image.
 */
export function swatchesFromDocumentPalette(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  docColors: readonly string[],
): PosterizeSwatch[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const hex of docColors) {
    const n = hex.trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(n) || seen.has(n)) continue;
    seen.add(n);
    unique.push(n);
  }
  if (unique.length === 0) return [];
  const all = unique.map((hex) => makeSwatch(hex, { locked: true }));
  const res = posterizeWithSwatches(rgba, width, height, all, 0, false);
  return res.swatches.filter((s) => s.pixels > 0);
}

// ------------------------------------------------------------
// Fast Label Map Assignment + Majority Polish + Despeckle
// ------------------------------------------------------------

/** Map `clean` slider (0..64) to minimum connected region area in pixels. */
export function cleanToMinPixels(clean: number): number {
  const c = Math.max(0, Math.round(clean));
  if (c === 0) return 0;
  return Math.round(c * c * 0.15 + c);
}

/**
 * Assign every pixel to its nearest swatch in OKLab (using a fast lazy 5-bit
 * RGB lookup table), apply optional edge majority polish & gap-free despeckle,
 * and zero out disabled swatches.
 */
export function posterizeWithSwatches(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  swatches: readonly PosterizeSwatch[],
  clean: number,
  edgePolish = false,
): PosterizeResult {
  const total = width * height;
  const labels = new Uint8Array(total);
  const outSwatches = swatches.map((s) => ({ ...s, pixels: 0 }));

  if (total === 0 || outSwatches.length === 0) {
    return { width, height, labels, swatches: outSwatches, activePixels: 0, backgroundIndex: -1 };
  }

  const swatchLabs: Lab[] = outSwatches.map((s) => {
    const [r, g, b] = hexToRgbBytes(s.sourceHex);
    return rgbToOklab(r, g, b);
  });

  // Lazy 32x32x32 RGB -> 1-based swatch index cache (0 = uncomputed).
  const lut = new Uint8Array(32768);
  const sCount = swatchLabs.length;

  for (let p = 0; p < total; p++) {
    const i = p * 4;
    if (rgba[i + 3]! < 128) continue;
    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
    let idx = lut[key]!;
    if (idx === 0) {
      const lab = rgbToOklab((r & 0xf8) | 4, (g & 0xf8) | 4, (b & 0xf8) | 4);
      let best = 0;
      let bestD = Infinity;
      for (let si = 0; si < sCount; si++) {
        const d = oklabDistSq(lab, swatchLabs[si]!);
        if (d < bestD) {
          bestD = d;
          best = si;
        }
      }
      idx = best + 1;
      lut[key] = idx;
    }
    labels[p] = idx;
  }

  // Optional 3x3 majority polish cleans 1px AA stair-step fringes along edges.
  if (edgePolish && width >= 3 && height >= 3) {
    majorityPolish(labels, width, height, sCount);
  }

  // Gap-free connected-component despeckle: tiny islands absorb into their
  // most frequent bordering neighbor instead of punching transparent holes.
  const minPx = cleanToMinPixels(clean);
  if (minPx > 1) {
    despeckleLabels(labels, width, height, minPx, sCount);
  }

  // Count pixels per swatch (before excluding disabled swatches so UI can still
  // show coverage for disabled swatches) and detect border background swatch.
  const borderCounts = new Int32Array(sCount + 1);
  let borderOpaque = 0;
  for (let p = 0; p < total; p++) {
    const lbl = labels[p]!;
    if (lbl === 0) continue;
    outSwatches[lbl - 1]!.pixels++;
  }
  for (let x = 0; x < width; x++) {
    const top = labels[x]!;
    if (top > 0) { borderCounts[top]++; borderOpaque++; }
    const bot = labels[(height - 1) * width + x]!;
    if (bot > 0) { borderCounts[bot]++; borderOpaque++; }
  }
  for (let y = 1; y < height - 1; y++) {
    const left = labels[y * width]!;
    if (left > 0) { borderCounts[left]++; borderOpaque++; }
    const right = labels[y * width + width - 1]!;
    if (right > 0) { borderCounts[right]++; borderOpaque++; }
  }

  let backgroundIndex = -1;
  if (borderOpaque > 0) {
    let bestLabel = 0;
    let bestCount = 0;
    for (let lbl = 1; lbl <= sCount; lbl++) {
      if (borderCounts[lbl]! > bestCount) {
        bestCount = borderCounts[lbl]!;
        bestLabel = lbl;
      }
    }
    if (bestLabel > 0 && bestCount / borderOpaque >= 0.35) {
      backgroundIndex = bestLabel - 1;
    }
  }

  // Zero out disabled swatches so downstream preview & Potrace treat them as empty.
  let anyDisabled = false;
  for (const s of outSwatches) {
    if (!s.enabled) {
      anyDisabled = true;
      break;
    }
  }
  let activePixels = 0;
  if (anyDisabled) {
    for (let p = 0; p < total; p++) {
      const lbl = labels[p]!;
      if (lbl === 0) continue;
      if (!outSwatches[lbl - 1]!.enabled) {
        labels[p] = 0;
      } else {
        activePixels++;
      }
    }
  } else {
    for (const s of outSwatches) activePixels += s.pixels;
  }

  return { width, height, labels, swatches: outSwatches, activePixels, backgroundIndex };
}

function majorityPolish(
  labels: Uint8Array,
  width: number,
  height: number,
  maxLabel: number,
): void {
  const copy = new Uint8Array(labels);
  const hist = new Uint8Array(maxLabel + 1);
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const p = row + x;
      const center = copy[p]!;
      if (center === 0) continue;
      // Fast check: if all 4 cardinal neighbors match center, skip.
      const n = copy[p - width]!;
      const s = copy[p + width]!;
      const w = copy[p - 1]!;
      const e = copy[p + 1]!;
      if (n === center && s === center && w === center && e === center) continue;

      hist.fill(0);
      let opaque = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const r = (y + dy) * width;
        for (let dx = -1; dx <= 1; dx++) {
          const v = copy[r + x + dx]!;
          if (v > 0) {
            hist[v]++;
            opaque++;
          }
        }
      }
      if (opaque < 5) continue;
      let best = center;
      let bestCount = hist[center]!;
      for (let lbl = 1; lbl <= maxLabel; lbl++) {
        if (hist[lbl]! > bestCount) {
          bestCount = hist[lbl]!;
          best = lbl;
        }
      }
      if (best !== center && bestCount >= 5) {
        labels[p] = best;
      }
    }
  }
}

function despeckleLabels(
  labels: Uint8Array,
  width: number,
  height: number,
  minPx: number,
  maxLabel: number,
): void {
  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const neighborCounts = new Int32Array(maxLabel + 1);

  for (let start = 0; start < total; start++) {
    const lbl = labels[start]!;
    if (lbl === 0 || visited[start]) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;
    neighborCounts.fill(0);
    let touchesEmpty = 0;

    while (head < tail) {
      const p = queue[head++]!;
      const x = p % width;
      const y = (p - x) / width;

      // 4-connected neighbors
      if (x > 0) {
        const q = p - 1;
        const nl = labels[q]!;
        if (nl === lbl) {
          if (!visited[q]) { visited[q] = 1; queue[tail++] = q; }
        } else if (nl > 0) neighborCounts[nl]++;
        else touchesEmpty++;
      }
      if (x + 1 < width) {
        const q = p + 1;
        const nl = labels[q]!;
        if (nl === lbl) {
          if (!visited[q]) { visited[q] = 1; queue[tail++] = q; }
        } else if (nl > 0) neighborCounts[nl]++;
        else touchesEmpty++;
      }
      if (y > 0) {
        const q = p - width;
        const nl = labels[q]!;
        if (nl === lbl) {
          if (!visited[q]) { visited[q] = 1; queue[tail++] = q; }
        } else if (nl > 0) neighborCounts[nl]++;
        else touchesEmpty++;
      }
      if (y + 1 < height) {
        const q = p + width;
        const nl = labels[q]!;
        if (nl === lbl) {
          if (!visited[q]) { visited[q] = 1; queue[tail++] = q; }
        } else if (nl > 0) neighborCounts[nl]++;
        else touchesEmpty++;
      }
    }

    if (tail >= minPx) continue;

    // Pick the most frequent opaque neighbor; only drop to 0 if floating in empty space.
    let replacement = 0;
    let bestCount = 0;
    for (let nl = 1; nl <= maxLabel; nl++) {
      if (neighborCounts[nl]! > bestCount) {
        bestCount = neighborCounts[nl]!;
        replacement = nl;
      }
    }
    if (replacement === 0 && touchesEmpty === 0) continue;
    for (let k = 0; k < tail; k++) {
      labels[queue[k]!] = replacement;
    }
  }
}

/** Render a `PosterizeResult` into an RGBA byte buffer for instant canvas preview. */
export function renderPosterizedRgba(
  result: PosterizeResult,
  target: Uint8ClampedArray<ArrayBuffer> = new Uint8ClampedArray(result.width * result.height * 4),
): Uint8ClampedArray<ArrayBuffer> {
  const { labels, swatches } = result;
  const paletteR = new Uint8Array(swatches.length + 1);
  const paletteG = new Uint8Array(swatches.length + 1);
  const paletteB = new Uint8Array(swatches.length + 1);
  for (let i = 0; i < swatches.length; i++) {
    const [r, g, b] = hexToRgbBytes(swatches[i]!.outputHex);
    paletteR[i + 1] = r;
    paletteG[i + 1] = g;
    paletteB[i + 1] = b;
  }

  for (let p = 0; p < labels.length; p++) {
    const lbl = labels[p]!;
    const i = p * 4;
    if (lbl === 0) {
      target[i] = 0;
      target[i + 1] = 0;
      target[i + 2] = 0;
      target[i + 3] = 0;
    } else {
      target[i] = paletteR[lbl]!;
      target[i + 1] = paletteG[lbl]!;
      target[i + 2] = paletteB[lbl]!;
      target[i + 3] = 255;
    }
  }
  return target;
}
