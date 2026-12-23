import {
  extractPalette,
  makeSwatch,
  posterizeWithSwatches,
  renderPosterizedRgba,
  smoothRgba,
} from "./posterize";

function assert(cond: unknown, msg: string) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok   ${msg}`);
}

function makeTestImage(w: number, h: number): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      // White background, red left box, blue right box, tiny 2x2 yellow speckle inside red.
      let r = 255, g = 255, b = 255;
      if (x >= 10 && x < 45 && y >= 10 && y < 50) {
        r = 220; g = 30; b = 40;
      } else if (x >= 45 && x < 80 && y >= 10 && y < 50) {
        r = 30; g = 90; b = 230;
      }
      if (x >= 20 && x < 22 && y >= 20 && y < 22) {
        r = 240; g = 220; b = 20;
      }
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
      buf[i + 3] = 255;
    }
  }
  return buf;
}

const W = 90;
const H = 60;
const img = makeTestImage(W, H);

// 1. Extract 3 primary colors
const swatches = extractPalette(img, W, H, 3);
assert(swatches.length === 3, `extracted 3 swatches (got ${swatches.length})`);

// 2. Posterize + background detection + despeckle
const res = posterizeWithSwatches(img, W, H, swatches, 8, false);
assert(res.backgroundIndex >= 0, `detected border background index (${res.backgroundIndex})`);
assert(
  res.swatches[res.backgroundIndex]!.sourceHex === "#ffffff",
  `background swatch is white (${res.swatches[res.backgroundIndex]!.sourceHex})`,
);

// 3. Disabling background swatch zeroes out white pixels without stealing red/blue
const noBgSwatches = swatches.map((s, idx) =>
  idx === res.backgroundIndex ? { ...s, enabled: false } : s,
);
const noBg = posterizeWithSwatches(img, W, H, noBgSwatches, 8, false);
assert(noBg.labels[0] === 0, "corner background pixel excluded");
assert(noBg.labels[25 * W + 25] !== 0, "interior red box remains active");
assert(noBg.labels[25 * W + 60] !== 0, "interior blue box remains active");
// 2x2 yellow speckle at (20,20) should be absorbed into red (not become a hole!)
assert(
  noBg.labels[20 * W + 20] === noBg.labels[25 * W + 25],
  "tiny speckle absorbed into surrounding red without punching a hole",
);

// 4. Locked swatch preservation
const lockedYellow = makeSwatch("#f0dc14", { locked: true });
const withLocked = extractPalette(img, W, H, 4, [lockedYellow]);
assert(
  withLocked[0]!.sourceHex === "#f0dc14" && withLocked[0]!.locked,
  "locked swatch preserved at index 0",
);

// 5. Smoothing + preview render
const smoothed = smoothRgba(img, W, H, 2);
assert(smoothed.length === img.length, "smoothed buffer preserves dimensions");
const preview = renderPosterizedRgba(noBg);
assert(preview[3] === 0 && preview[(25 * W + 25) * 4 + 3] === 255, "preview alpha reflects excluded vs active swatches");

console.log("all posterize checks passed");
