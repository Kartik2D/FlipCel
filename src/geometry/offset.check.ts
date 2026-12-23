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
  computeContourSharpness,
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
  addPath() {}
}
class FakeDOMMatrix {
  constructor(_init?: unknown) {}
}
const g = globalThis as Record<string, unknown>;
g.Path2D = FakePath2D;
g.DOMMatrix = FakeDOMMatrix;
g.window = { devicePixelRatio: 1 };
g.requestAnimationFrame = (cb: () => void) => {
  cb();
  return 0;
};
g.cancelAnimationFrame = () => {};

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

{
  // Sharpness progression: straight line (min) < smooth curve (mid) < sharp corner (max).
  const rect = prepareOffset([rectRing(0, 0, 120, 120)]);
  const item = rect.items[0]!;
  const cornerIdx = item.sampled.findIndex((p) => Math.hypot(p.x, p.y) < 0.1);
  const midEdgeIdx = item.sampled.reduce(
    (best, p, i) =>
      Math.abs(p.y) + Math.abs(p.x - 60) < Math.abs(item.sampled[best]!.y) + Math.abs(item.sampled[best]!.x - 60)
        ? i
        : best,
    0,
  );
  const cornerSharp = item.sharpness[cornerIdx]!;
  const edgeSharp = item.sharpness[midEdgeIdx]!;

  const circle = prepareOffset([ellipseRing(100, 100, 45, 45)]);
  const curveSharp = circle.items[0]!.sharpness[0]!;

  check("straight edge sharpness is near 0", edgeSharp < 0.05, String(edgeSharp));
  check("curve sharpness is mid-range", curveSharp > 0.25 && curveSharp < 0.75, String(curveSharp));
  check("sharp corner sharpness is near 1", cornerSharp > 0.95, String(cornerSharp));
  check("sharpness ordering: line < curve < corner", edgeSharp < curveSharp && curveSharp < cornerSharp);

  // Offset by sharpness: corner reaches near maxScale*d, straight midpoint stays near minScale*d.
  const sharpBand = offsetBand(rect, 20, false, {
    style: "curvy",
    bySharpness: true,
    minScale: 0.2,
    maxScale: 1.0,
    smoothness: 0.15,
  });
  const layer = paint(sharpBand);
  check("sharpness band covers thin straight edge", layer.faceAt({ x: 60, y: -2 }) === 1);
  check("sharpness band stops past min thickness on straight edge", layer.faceAt({ x: 60, y: -12 }) === 0);
  check("sharpness band reaches near max thickness at corner", layer.faceAt({ x: -12, y: -12 }) === 1);
  layer.free();

  // Higher smoothness widens the taper away from the corner.
  const wideRect = prepareOffset([rectRing(0, 0, 240, 240)]);
  const tight = paint(
    offsetBand(wideRect, 20, false, {
      style: "curvy",
      bySharpness: true,
      minScale: 0.1,
      maxScale: 1.0,
      smoothness: 0,
    }),
  );
  const smooth = paint(
    offsetBand(wideRect, 20, false, {
      style: "curvy",
      bySharpness: true,
      minScale: 0.1,
      maxScale: 1.0,
      smoothness: 0.9,
    }),
  );
  // 50px along the top edge from the corner: tight has already dropped near min, smooth is still tapering thick.
  check("smoothness widens corner taper", tight.faceAt({ x: 50, y: -8 }) === 0 && smooth.faceAt({ x: 50, y: -8 }) === 1);
  tight.free();
  smooth.free();
}

{
  // Straight vs curvy outline style on a square.
  const curvy = paint(offsetOutsideRings(square, 20, { style: "curvy" }));
  const straight = paint(offsetOutsideRings(square, 20, { style: "straight" }));
  // Point at (-18, -18) is at distance 25.46 > 20 from (0,0), so curvy misses it, while mitered straight covers it.
  check("curvy corner is rounded", curvy.faceAt({ x: -18, y: -18 }) === 0);
  check("straight corner is mitered", straight.faceAt({ x: -18, y: -18 }) === 1);
  check("straight corner stops past offset", straight.faceAt({ x: -22, y: -22 }) === 0);
  curvy.free();
  straight.free();

  // Straight + sharpness works cleanly without collapsing or blowing up.
  const sharpStraight = offsetBand(square, 20, false, {
    style: "straight",
    bySharpness: true,
    minScale: 0.2,
    maxScale: 1.2,
    smoothness: 0.1,
  });
  const ssLayer = paint(sharpStraight);
  check("straight + sharpness covers thin edge", ssLayer.faceAt({ x: 50, y: -2 }) === 1);
  check("straight + sharpness stops past min on edge", ssLayer.faceAt({ x: 50, y: -14 }) === 0);
  check("straight + sharpness extrudes mitered corner", ssLayer.faceAt({ x: -18, y: -18 }) === 1);
  ssLayer.free();
}

// OffsetController: double-click to select a shape, Shift+double-click to add, double-click+drag to offset.
{
  const { StageRenderer } = await import("../render/stage-renderer");
  const { OffsetController } = await import("../editing/offset");
  const { configStore, colorStore, modifiersStore } = await import("../state/index");
  const { encodeLayerContent } = await import("../vector/content");

  configStore.set({
    viewportWidth: 800,
    viewportHeight: 600,
    pixelWidth: 800,
    pixelHeight: 600,
    stageWidth: 800,
    stageHeight: 600,
  });
  colorStore.set("#0000ff");

  const fakeCanvas = {
    width: 800,
    height: 600,
    style: {} as Record<string, string>,
    getContext: () => ({}),
  } as unknown as HTMLCanvasElement;

  const r = new StageRenderer(fakeCanvas, configStore.get());
  r.getPalette().reset(["#ff0000", "#00ff00"]);
  r.createLayer("L1", "L1");
  r.setActiveLayer("L1");

  // Paint two adjacent touching squares on L1: Shape A [50..150, 50..150] (fill 1)
  // and Shape B [150..250, 50..150] (fill 2), plus a donut Shape C [350..450, 50..150] with hole [380..420, 80..120].
  const seed = new VectorLayer();
  seed.paint([rectRing(50, 50, 100, 100)], 1, PaintMode.Over);
  seed.paint([rectRing(150, 50, 100, 100)], 2, PaintMode.Over);
  seed.paint([rectRing(350, 50, 100, 100)], 1, PaintMode.Over);
  seed.erase([rectRing(380, 80, 40, 40)]);
  r.setLayerContentsByKeyframe("L1", [{ keyframeFrame: 0, json: encodeLayerContent(seed, []) }]);
  seed.free();

  const fakeCamera = {
    zoom: 1,
    screenToWorld: (x: number, y: number) => ({ x, y }),
    worldToScreen: (x: number, y: number) => ({ x, y }),
    getTransformMatrix: () => [1, 0, 0, 1, 0, 0] as [number, number, number, number, number, number],
  };
  const fakeChrome = {
    getContext: () => ({
      save() {},
      restore() {},
      setLineDash() {},
      stroke() {},
    }),
    drawLassoPreview() {},
  };
  const fakeFeedback = {
    setDrawingState() {},
    setOffsetPreview() {},
  };

  let snapshots = 0;
  const ctrl = new OffsetController(
    r,
    fakeCamera as never,
    fakeChrome as never,
    fakeFeedback as never,
  );
  ctrl.setSnapshotCallback(() => {
    snapshots++;
  });

  // 1. Single click on Shape A does not capture yet.
  ctrl.handleStart({ x: 100, y: 100 });
  ctrl.handleEnd();
  check("single click on shape does not capture", !ctrl.hasActiveCapture());

  // 2. Second click (double-click) on Shape A captures ONLY Shape A (not adjacent Shape B).
  ctrl.handleStart({ x: 101, y: 100 });
  ctrl.handleEnd();
  check("double-click captures shape A", ctrl.hasActiveCapture());

  // Drag right by (DRAG_DEADZONE_PX + 10) = 13px -> commits a 10px outer band around Shape A ONLY!
  ctrl.handleStart({ x: 100, y: 100 });
  ctrl.handleMove({ x: 100 + DRAG_DEADZONE_PX + 10, y: 100 });
  ctrl.handleEnd();
  const art1 = r.cellAt("L1", 0)!.art;
  check("offset committed and cleared capture", !ctrl.hasActiveCapture() && snapshots === 1);
  check("outer band painted left of shape A", art1.faceAt({ x: 45, y: 100 }) !== 0);
  check("outer band painted over shared seam into B (A alone was selected)", art1.faceAt({ x: 155, y: 100 }) !== 1 && art1.faceAt({ x: 155, y: 100 }) !== 2);
  check("far right of shape B was NOT offset", art1.faceAt({ x: 255, y: 100 }) === 0);

  // 3. Double-click Shape C (donut), then double-click empty space to clear capture.
  ctrl.handleStart({ x: 360, y: 100 });
  ctrl.handleEnd();
  ctrl.handleStart({ x: 360, y: 100 });
  ctrl.handleEnd();
  check("double-click donut captures it", ctrl.hasActiveCapture());

  ctrl.handleStart({ x: 10, y: 10 });
  ctrl.handleEnd();
  ctrl.handleStart({ x: 10, y: 10 });
  ctrl.handleEnd();
  check("double-click empty space clears capture", !ctrl.hasActiveCapture());

  // 4. Double-click + drag in one gesture on donut Shape C offsets both outer edge and hole.
  ctrl.handleStart({ x: 360, y: 100 });
  ctrl.handleEnd();
  ctrl.handleStart({ x: 360, y: 100 });
  ctrl.handleMove({ x: 360 - (DRAG_DEADZONE_PX + 8), y: 100 }); // 8px inner outline
  ctrl.handleEnd();
  const art2 = r.cellAt("L1", 0)!.art;
  check("double-click + drag committed inner outline", !ctrl.hasActiveCapture() && snapshots === 2);
  // Donut hole [380..420] stays empty inside; inner outline hugs x=354 and x=376 (fill != 1).
  check("donut hole center remains empty", art2.faceAt({ x: 400, y: 100 }) === 0);
  check("donut inner outline hugs outer & hole edges", art2.faceAt({ x: 354, y: 100 }) !== 1 && art2.faceAt({ x: 376, y: 100 }) !== 1);

  // 5. Double-click Shape A, then Shift+double-click Shape B to combine silhouettes, then outer offset.
  const fresh = new VectorLayer();
  fresh.paint([rectRing(50, 50, 100, 100)], 1, PaintMode.Over);
  fresh.paint([rectRing(150, 50, 100, 100)], 2, PaintMode.Over);
  r.setLayerContentsByKeyframe("L1", [{ keyframeFrame: 0, json: encodeLayerContent(fresh, []) }]);
  fresh.free();

  ctrl.handleStart({ x: 100, y: 100 });
  ctrl.handleEnd();
  ctrl.handleStart({ x: 100, y: 100 });
  ctrl.handleEnd();
  modifiersStore.set({ shift: true, alt: false, ctrl: false, meta: false });
  ctrl.handleStart({ x: 200, y: 100 });
  ctrl.handleEnd();
  ctrl.handleStart({ x: 200, y: 100 });
  ctrl.handleEnd();
  modifiersStore.set({ shift: false, alt: false, ctrl: false, meta: false });
  check("shift + double-click keeps combined capture active", ctrl.hasActiveCapture());

  ctrl.handleStart({ x: 150, y: 100 });
  ctrl.handleMove({ x: 150 + DRAG_DEADZONE_PX + 10, y: 100 });
  ctrl.handleEnd();
  const art3 = r.cellAt("L1", 0)!.art;
  check("combined silhouette offset skips shared seam at x=150", art3.faceAt({ x: 95, y: 100 }) === 1 && art3.faceAt({ x: 155, y: 100 }) === 2);
  check("combined silhouette offset wraps both left (x=45) and right (x=255)", art3.faceAt({ x: 45, y: 100 }) !== 0 && art3.faceAt({ x: 255, y: 100 }) !== 0);
}

{
  // Inverse sharpness: straight edges get max weight, corners pinch toward min weight.
  const rect = prepareOffset([rectRing(0, 0, 140, 140)]);
  const invLayer = paint(
    offsetBand(rect, 20, false, {
      style: "curvy",
      bySharpness: true,
      minScale: 0.15,
      maxScale: 1.0,
      smoothness: 0.1,
      inverse: 1,
    }),
  );
  check("inverse sharpness makes straight edge thick", invLayer.faceAt({ x: 70, y: -16 }) === 1);
  check("inverse sharpness thins sharp corner", invLayer.faceAt({ x: -10, y: -10 }) === 0);
  invLayer.free();
}

{
  // Wobble modulates thickness smoothly along a straight run and shifts with wobbleStart.
  const rect = prepareOffset([rectRing(0, 0, 200, 200)]);
  const w0 = paint(
    offsetBand(rect, 20, false, {
      wobble: true,
      wobbleFrequency: 4,
      wobbleRegularity: 1,
      wobbleStart: 0,
      wobbleSmoothness: 0.5,
      wobbleMin: 0.2,
      wobbleMax: 1.4,
    }),
  );
  const w5 = paint(
    offsetBand(rect, 20, false, {
      wobble: true,
      wobbleFrequency: 4,
      wobbleRegularity: 1,
      wobbleStart: 5,
      wobbleSmoothness: 0.5,
      wobbleMin: 0.2,
      wobbleMax: 1.4,
    }),
  );
  // Sample along top edge at y = -16 (between min=4 and max=28): should hit both filled peaks and empty troughs.
  let hits0 = 0;
  let diffs = 0;
  for (let x = 10; x <= 190; x += 10) {
    const a = w0.faceAt({ x, y: -16 });
    const b = w5.faceAt({ x, y: -16 });
    if (a === 1) hits0++;
    if (a !== b) diffs++;
  }
  check("wobble varies thickness along straight edge", hits0 > 0 && hits0 < 19, `hits=${hits0}`);
  check("wobbleStart shifts the boil pattern", diffs > 0, `diffs=${diffs}`);
  w0.free();
  w5.free();
}

{
  // Curve fitting keeps final committed vertex count compact (not hundreds of tiny L segments).
  const circle = prepareOffset([ellipseRing(100, 100, 60, 60)]);
  const out = offsetOutsideRings(circle, 15, {
    bySharpness: true,
    minScale: 0.2,
    maxScale: 1.0,
    smoothness: 0.5,
  });
  const totalSegs = out.reduce((acc, r) => acc + r.segs.length, 0);
  const hasCurves = out.some((r) => r.segs.some((s) => s.kind === "C"));
  check("fitted circle offset has compact segment count", totalSegs > 0 && totalSegs <= 30, `segs=${totalSegs}`);
  check("fitted circle offset uses cubic curves", hasCurves);
}

console.log(failures === 0 ? "\noffset.check: all passed" : `\noffset.check: ${failures} failure(s)`);
if (failures) process.exit(1);
