/**
 * Offset band: outside is a frame, inside is an inner outline.
 * Run with `npm run check:offset`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PaintMode, VectorLayer, initKernelSync, rectRing } from "../vector/kernel";
import { ellipseRing } from "../vector/rings";
import { boundaryDistance, offsetBand, offsetOutsideRings, prepareOffset, signedBoundaryDistance } from "./offset";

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

function paint(rings: ReturnType<typeof offsetBand>): VectorLayer {
  const layer = new VectorLayer();
  layer.paint(rings, 1, PaintMode.Over);
  return layer;
}

const square = prepareOffset([rectRing(0, 0, 100, 100)]);

{
  const outside = boundaryDistance(square, { x: 150, y: 50 });
  check("distance to an edge", Math.abs(outside - 50) < 0.01, String(outside));
  check("outside is positive", signedBoundaryDistance(square, { x: 150, y: 50 }) > 0);
  check("inside is negative", signedBoundaryDistance(square, { x: 80, y: 50 }) < 0);
  const band = offsetBand(square, outside, false);
  const layer = paint(band);
  check("outer band misses the original", layer.faceAt({ x: 50, y: 50 }) === 0);
  check("outer band covers the gap", layer.faceAt({ x: 120, y: 50 }) === 1);
  check("outer band stops at the drag", layer.faceAt({ x: 160, y: 50 }) === 0);
  layer.free();
}

{
  const inside = boundaryDistance(square, { x: 80, y: 50 });
  check("distance inside", Math.abs(inside - 20) < 0.01, String(inside));
  const band = offsetBand(square, inside, true);
  const layer = paint(band);
  check("inner outline hugs the edge", layer.faceAt({ x: 90, y: 50 }) === 1);
  check("inner outline leaves the middle", layer.faceAt({ x: 50, y: 50 }) === 0);
  layer.free();
}

{
  const band = offsetBand(square, 80, true);
  const layer = paint(band);
  check("closed inset disappears", layer.faceAt({ x: 50, y: 50 }) === 0);
  check("closed inset stays inside", layer.faceAt({ x: 120, y: 50 }) === 0);
  layer.free();
}

{
  const path = offsetOutsideRings(square, 20);
  const layer = paint(path);
  check("outside path covers the original", layer.faceAt({ x: 50, y: 50 }) === 1);
  check("outside path reaches the offset", layer.faceAt({ x: 110, y: 50 }) === 1);
  check("outside path stops there", layer.faceAt({ x: 140, y: 50 }) === 0);
  layer.free();
}

{
  check("tiny drag is empty", offsetBand(square, 0.2, false).length === 0);
}

{
  const round = prepareOffset([ellipseRing(100, 100, 40, 40)]);
  const d = boundaryDistance(round, { x: 100, y: 160 });
  check("circle distance", Math.abs(d - 20) < 1.5, String(d));
  const band = offsetBand(round, d, false);
  const layer = paint(band);
  check("circle band is outside", layer.faceAt({ x: 100, y: 100 }) === 0 && layer.faceAt({ x: 100, y: 150 }) === 1);
  layer.free();
}

{
  const layer = new VectorLayer();
  layer.paint([rectRing(0, 0, 100, 100)], 1);
  layer.erase([rectRing(30, 30, 40, 40)]);
  const copy = layer.clone();
  const face = copy.splitOffFace({ x: 10, y: 50 });
  copy.free();
  const shape = prepareOffset(face.regions().flatMap((region) => region.rings));
  face.free();
  layer.free();
  const outer = offsetBand(shape, 50, false);
  const outerLayer = paint(outer);
  check("donut frame skips the fill", outerLayer.faceAt({ x: 15, y: 50 }) === 0 && outerLayer.faceAt({ x: 120, y: 50 }) === 1);
  outerLayer.free();
  const inner = offsetBand(shape, 10, true);
  const innerLayer = paint(inner);
  check(
    "donut inner outline",
    innerLayer.faceAt({ x: 5, y: 50 }) === 1 &&
      innerLayer.faceAt({ x: 15, y: 50 }) === 0 &&
      innerLayer.faceAt({ x: 25, y: 50 }) === 1 &&
      innerLayer.faceAt({ x: 50, y: 50 }) === 0,
  );
  innerLayer.free();
}

console.log(failures === 0 ? "\noffset.check: all passed" : `\noffset.check: ${failures} failure(s)`);
if (failures) process.exit(1);
