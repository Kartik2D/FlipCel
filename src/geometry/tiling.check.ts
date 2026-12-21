/**
 * Node check for symbol tile math: auto-crop, point wrapping, and
 * clip-and-wrap of rings and vector art into the canonical tile.
 * Run with `npm run check:tiling`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { BoolOp, VectorLayer, initKernelSync, rectRing, regionOpRings, ringBounds } from "../vector/kernel";
import {
  computeAutoTileRect,
  resizeTileRect,
  tileIndexAt,
  wrapPointToTile,
  wrapRingsToTile,
  wrapVectorLayerInPlace,
  wrapVectorLayerToTile,
  type TileRect,
} from "./tiling";

class FakePath2D {
  moveTo() {}
  lineTo() {}
  quadraticCurveTo() {}
  bezierCurveTo() {}
  closePath() {}
}
(globalThis as { Path2D?: unknown }).Path2D = FakePath2D;

const wasmPath = fileURLToPath(new URL("../vector/pkg/kernel_bg.wasm", import.meta.url));
initKernelSync(readFileSync(wasmPath));

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function near(a: number, b: number, eps = 1e-3): boolean {
  return Math.abs(a - b) <= eps;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const TILE: TileRect = { x: 0, y: 0, width: 100, height: 100 };

function covers(rings: ReturnType<typeof wrapRingsToTile>, x: number, y: number): boolean {
  if (rings.length === 0) return false;
  const probe = rectRing(x - 0.5, y - 0.5, 1, 1);
  return regionOpRings(rings, [probe], BoolOp.Intersect).length > 0;
}

// --- auto crop ---
const empty = computeAutoTileRect(null);
check(
  "empty content uses the default tile centered on the origin",
  empty.x === -128 && empty.y === -128 && empty.width === 256 && empty.height === 256,
);
const tight = computeAutoTileRect({ x: 10.2, y: 20.4, width: 30.1, height: 40.3 });
check(
  "auto crop floors the origin and ceils the far edge",
  near(tight.x, 10) && near(tight.y, 20) && tight.width === 31 && tight.height === 41,
);
const tiny = computeAutoTileRect({ x: 0, y: 0, width: 1, height: 1 });
check(
  "auto crop clamps a tiny bounds to the minimum tile and recenters",
  tiny.width === 16 && tiny.height === 16 && near(tiny.x, -7.5) && near(tiny.y, -7.5),
);
const grown = resizeTileRect(TILE, 40.2, 9000);
check(
  "resize keeps the center and clamps the size",
  grown.width === 40 && grown.height === 8192 && near(grown.x, 30) && near(grown.y + grown.height / 2, 50),
);

// --- points ---
const inside = wrapPointToTile({ x: 50, y: 25 }, TILE);
check("a point inside the tile stays put", inside.kx === 0 && inside.ky === 0 && inside.wrapped.x === 50);
const pos = wrapPointToTile({ x: 250, y: 10 }, TILE);
check("a point two tiles over folds back", pos.kx === 2 && pos.ky === 0 && near(pos.wrapped.x, 50));
const neg = wrapPointToTile({ x: -1, y: -150 }, TILE);
check(
  "a point left and above the tile folds back",
  neg.kx === -1 && neg.ky === -2 && near(neg.wrapped.x, 99) && near(neg.wrapped.y, 50),
);
const edge = tileIndexAt({ x: 100, y: 0 }, TILE);
const edgeWrapped = wrapPointToTile({ x: 100, y: 0 }, TILE);
check(
  "the far edge belongs to the next tile and lands on the near edge",
  edge.kx === 1 && edge.ky === 0 && near(edgeWrapped.wrapped.x, 0) && near(edgeWrapped.wrapped.y, 0),
);

// --- rings ---
const local = wrapRingsToTile([rectRing(10, 10, 20, 20)], TILE);
const localBounds = ringBounds(local);
check(
  "a ring already inside the tile is unchanged",
  local.length === 1 &&
    !!localBounds &&
    near(localBounds.x, 10) &&
    near(localBounds.y, 10) &&
    near(localBounds.width, 20),
);

const remote = wrapRingsToTile([rectRing(210, -90, 20, 20)], TILE);
const remoteBounds = ringBounds(remote);
check(
  "a ring on tile (2, -1) folds into the canonical tile",
  !!remoteBounds &&
    near(remoteBounds.x, 10) &&
    near(remoteBounds.y, 10) &&
    near(remoteBounds.width, 20) &&
    near(remoteBounds.height, 20),
);

const seam = wrapRingsToTile([rectRing(90, 10, 20, 20)], TILE);
check(
  "a ring crossing the right edge splits into two pieces",
  seam.length === 2 && covers(seam, 95, 20) && covers(seam, 5, 20) && !covers(seam, 50, 20),
);

const corner = wrapRingsToTile([rectRing(90, 90, 20, 20)], TILE);
check(
  "a ring crossing a corner splits into four pieces",
  corner.length === 4 &&
    covers(corner, 95, 95) &&
    covers(corner, 5, 95) &&
    covers(corner, 95, 5) &&
    covers(corner, 5, 5),
);

const wide = wrapRingsToTile([rectRing(-10, 40, 220, 20)], TILE);
check(
  "a ring wider than the tile unions into one full-width strip",
  covers(wide, 5, 50) && covers(wide, 50, 50) && covers(wide, 95, 50) && !covers(wide, 50, 10),
);

// --- vector layers ---
const RED = 1;
const BLUE = 2;
const split = new VectorLayer();
split.paint([rectRing(10, 10, 20, 20)], RED);
split.paint([rectRing(150, 40, 20, 20)], BLUE);
const wrapped = wrapVectorLayerToTile(split, TILE);
const wrappedBounds = wrapped.bounds();
check("red stays in the canonical tile", wrapped.faceAt({ x: 20, y: 20 }) === RED);
check("blue from the next tile folds beside it", wrapped.faceAt({ x: 60, y: 50 }) === BLUE);
check(
  "wrapped art sits inside the tile",
  !!wrappedBounds &&
    wrappedBounds.x >= TILE.x - 1e-3 &&
    wrappedBounds.y >= TILE.y - 1e-3 &&
    wrappedBounds.x + wrappedBounds.width <= TILE.x + TILE.width + 1e-3 &&
    wrappedBounds.y + wrappedBounds.height <= TILE.y + TILE.height + 1e-3,
);

const seamLayer = new VectorLayer();
seamLayer.paint([rectRing(80, 40, 40, 20)], RED);
const seamWrapped = wrapVectorLayerToTile(seamLayer, TILE);
check(
  "a face crossing the seam keeps its color on both pieces",
  seamWrapped.faceAt({ x: 90, y: 50 }) === RED && seamWrapped.faceAt({ x: 10, y: 50 }) === RED,
);

const fitted = new VectorLayer();
fitted.paint([rectRing(10, 10, 20, 20)], BLUE);
const before = fitted.toBytes();
wrapVectorLayerInPlace(fitted, TILE);
check("art already inside the tile is left untouched", sameBytes(fitted.toBytes(), before));
fitted.paint([rectRing(180, 10, 20, 20)], RED);
wrapVectorLayerInPlace(fitted, TILE);
const fittedBounds = fitted.bounds();
check("in-place wrap keeps both colors", fitted.faceAt({ x: 20, y: 20 }) === BLUE && fitted.faceAt({ x: 80, y: 20 }) === RED);
check(
  "in-place wrap leaves nothing outside the tile",
  !!fittedBounds && fittedBounds.x + fittedBounds.width <= TILE.x + TILE.width + 1e-3,
);

split.free();
wrapped.free();
seamLayer.free();
seamWrapped.free();
fitted.free();

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("tiling checks passed");
