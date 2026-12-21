/**
 * Offset band: outside is a frame, inside is an inner outline.
 * Run with `npm run check:offset`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  BoolOp,
  PaintMode,
  VectorLayer,
  initKernelSync,
  polygonRing,
  rectRing,
  regionOpRings,
} from "../vector/kernel";
import { ellipseRing } from "../vector/rings";
import {
  DRAG_DEADZONE_PX,
  boundaryDistance,
  offsetBand,
  offsetDragDistance,
  offsetOutsideRings,
  prepareOffset,
  signedBoundaryDistance,
} from "./offset";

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
  check("closed inset fills the shape", layer.faceAt({ x: 50, y: 50 }) === 1);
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

  // Painting the outside path with PaintMode.Behind places an outline behind existing art.
  const scene = new VectorLayer();
  scene.paint([rectRing(0, 0, 100, 100)], 1, PaintMode.Over);
  scene.paint([rectRing(90, 20, 40, 60)], 2, PaintMode.Over);
  scene.paint(path, 3, PaintMode.Behind);
  check("outside path behind keeps clicked shape on top", scene.faceAt({ x: 50, y: 50 }) === 1);
  check("outside path behind keeps neighbor on top", scene.faceAt({ x: 110, y: 50 }) === 2);
  check("outside path behind fills empty outline", scene.faceAt({ x: -10, y: 50 }) === 3);
  scene.free();
}

{
  check("tiny drag is empty", offsetBand(square, 0.2, false).length === 0);
  check("click without move is 0", offsetDragDistance(0, 1) === 0);
  check("tiny click jitter is 0", offsetDragDistance(DRAG_DEADZONE_PX, 1) === 0);
  check("drag ramps smoothly past deadzone", Math.abs(offsetDragDistance(DRAG_DEADZONE_PX + 10, 1) - 10) < 1e-9);
  check("left drag is negative", Math.abs(offsetDragDistance(-(DRAG_DEADZONE_PX + 10), 2) - -5) < 1e-9);
}

{
  // Concave crescent (eye-like shape) with offset larger than inner curve radius:
  // must produce a single clean ring with no self-intersection cutouts.
  const crescentRings = regionOpRings(
    [ellipseRing(200, 200, 80, 60)],
    [ellipseRing(230, 175, 65, 50)],
    BoolOp.Subtract,
  );
  const crescent = prepareOffset(crescentRings);
  for (const d of [10, 35, 80]) {
    const out = offsetOutsideRings(crescent, d);
    check(`crescent outside d=${d} is 1 clean ring`, out.length === 1, String(out.length));
    const layer = paint(out);
    // Point inside the concave bay well within d=80 should be solidly filled (no caustic hole).
    if (d === 80) {
      check("crescent large offset fills concave bay solidly", layer.faceAt({ x: 230, y: 175 }) === 1);
    }
    layer.free();
  }
  const inner = offsetBand(crescent, 20, true);
  const innerLayer = paint(inner);
  check("crescent inner band stays inside", innerLayer.faceAt({ x: 230, y: 175 }) === 0);
  innerLayer.free();
}

{
  // Concave U-shape with large offset closes bay cleanly without self-intersection holes.
  const uRing = polygonRing([
    { x: 0, y: 0 },
    { x: 30, y: 0 },
    { x: 30, y: 70 },
    { x: 70, y: 70 },
    { x: 70, y: 0 },
    { x: 100, y: 0 },
    { x: 100, y: 100 },
    { x: 0, y: 100 },
  ]);
  const uShape = prepareOffset(uRing ? [uRing] : []);
  const out = offsetOutsideRings(uShape, 30);
  const layer = paint(out);
  check("U-shape closed bay is 1 clean ring", out.length === 1, String(out.length));
  check("U-shape bay has no caustic hole", layer.faceAt({ x: 50, y: 35 }) === 1);
  layer.free();
}

{
  // Sharp convex corner: points outside the tip must never flip sign to negative.
  const wedgeRing = polygonRing([
    { x: 0, y: 0 },
    { x: 100, y: 0 },
    { x: 10, y: 10 },
  ]);
  const wedge = prepareOffset(wedgeRing ? [wedgeRing] : []);
  check("sharp corner outside tip stays positive", signedBoundaryDistance(wedge, { x: 105, y: 2 }) > 0);
}

{
  // Organic multi-blob shapes must never drop a corner join wedge under twip rounding.
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  let gaps = 0;
  for (let trial = 0; trial < 40; trial++) {
    const src = new VectorLayer();
    src.paint([ellipseRing(200, 200, 40 + rand() * 50, 30 + rand() * 50)], 1, PaintMode.Over);
    src.paint(
      [ellipseRing(200 + (rand() - 0.5) * 60, 200 + (rand() - 0.5) * 60, 20 + rand() * 40, 20 + rand() * 40)],
      1,
      PaintMode.Over,
    );
    if (trial % 2 === 0) {
      src.erase([
        ellipseRing(200 + (rand() - 0.5) * 70, 200 + (rand() - 0.5) * 70, 20 + rand() * 35, 20 + rand() * 35),
      ]);
    }
    const regs = src.regions();
    const d = 15 + rand() * 25;
    if (regs.length > 0) {
      const shape = prepareOffset(regs[0].rings);
      const outLayer = paint(offsetOutsideRings(shape, d));
      for (const item of shape.items) {
        if (item.area <= 0) continue;
        for (const p of item.pts) {
          for (let k = 0; k < 8; k++) {
            const ang = (k / 8) * Math.PI * 2;
            const q = { x: p.x + Math.cos(ang) * (d * 0.85), y: p.y + Math.sin(ang) * (d * 0.85) };
            if (outLayer.faceAt(q) !== 1) gaps++;
          }
        }
      }
      outLayer.free();
    }
    src.free();
  }
  check("organic shapes have zero corner wedge gaps", gaps === 0, String(gaps));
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
  // Adjacent fills unioned: offset follows the outer silhouette, not the shared edge.
  const src = new VectorLayer();
  src.paint([rectRing(0, 0, 50, 100)], 1);
  src.paint([rectRing(50, 0, 50, 100)], 2);
  const united = regionOpRings(
    src.regions().flatMap((region) => region.rings),
    [],
    BoolOp.Union,
  );
  src.free();
  const mesh = prepareOffset(united);
  const outer = offsetBand(mesh, 10, false);
  const outerLayer = paint(outer);
  check("mesh outline misses shared edge", outerLayer.faceAt({ x: 50, y: 50 }) === 0);
  check("mesh outline covers outer left", outerLayer.faceAt({ x: -5, y: 50 }) === 1);
  check("mesh outline covers outer right", outerLayer.faceAt({ x: 105, y: 50 }) === 1);
  outerLayer.free();
  const inner = offsetBand(mesh, 8, true);
  const innerLayer = paint(inner);
  check("mesh inner outline misses shared edge", innerLayer.faceAt({ x: 50, y: 50 }) === 0);
  check("mesh inner outline hugs outer edge", innerLayer.faceAt({ x: 4, y: 50 }) === 1);
  innerLayer.free();

  const lasso = polygonRing([
    { x: -10, y: -10 },
    { x: 60, y: -10 },
    { x: 60, y: 110 },
    { x: -10, y: 110 },
  ]);
  const clippedSrc = new VectorLayer();
  clippedSrc.paint([rectRing(0, 0, 50, 100)], 1);
  clippedSrc.paint([rectRing(50, 0, 50, 100)], 2);
  const copy = clippedSrc.clone();
  const lifted = lasso ? copy.splitOff([lasso]) : new VectorLayer();
  copy.free();
  const clipped = regionOpRings(
    lifted.regions().flatMap((region) => region.rings),
    [],
    BoolOp.Union,
  );
  lifted.free();
  clippedSrc.free();
  const lassoMesh = prepareOffset(clipped);
  const lassoBand = paint(offsetBand(lassoMesh, 10, false));
  check("lasso keeps the covered fill", lassoBand.faceAt({ x: -5, y: 50 }) === 1);
  check("lasso drops the shape outside", lassoBand.faceAt({ x: 105, y: 50 }) === 0);
  check("lasso outline ignores the shared edge", lassoBand.faceAt({ x: 50, y: 50 }) === 0);
  lassoBand.free();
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
