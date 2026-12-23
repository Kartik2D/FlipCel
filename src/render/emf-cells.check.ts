/**
 * Edit Multiple Frames: each frame cell is its own object.
 * Run with `npm run check:emf`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PaintMode, VectorLayer, initKernelSync, rectRing } from "../vector/kernel";
import { encodeLayerContent } from "../vector/content";

class FakePath2D {
  moveTo() {}
  lineTo() {}
  quadraticCurveTo() {}
  bezierCurveTo() {}
  closePath() {}
  addPath() {}
  rect() {}
}
const g = globalThis as Record<string, unknown>;
g.Path2D = FakePath2D;
g.window = { devicePixelRatio: 1 };

const wasmPath = fileURLToPath(new URL("../vector/pkg/kernel_bg.wasm", import.meta.url));
initKernelSync(readFileSync(wasmPath));

const { StageRenderer } = await import("./stage-renderer");
const { commitPaint } = await import("../vector/paint");

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const fakeCanvas = {
  width: 0,
  height: 0,
  style: {} as Record<string, string>,
  getContext: () => ({}),
} as unknown as HTMLCanvasElement;

function squareJson(x: number, fill = 1): string {
  const art = new VectorLayer();
  art.paint([rectRing(x, 0, 50, 50)], fill, PaintMode.Over);
  const json = encodeLayerContent(art, []);
  art.free();
  return json;
}

function makeRenderer() {
  const r = new StageRenderer(fakeCanvas, {
    viewportWidth: 100,
    viewportHeight: 100,
    pixelWidth: 100,
    pixelHeight: 100,
  } as never);
  r.createLayer("A", "A");
  r.createLayer("B", "B");
  // Frame 0: square at x=0. Frame 5: square at x=200 (it moved).
  r.setLayerContentsByKeyframe("A", [
    { keyframeFrame: 0, json: squareJson(0) },
    { keyframeFrame: 5, json: squareJson(200) },
  ]);
  r.setLayerContentsByKeyframe("B", [{ keyframeFrame: 0, json: squareJson(400) }]);
  r.setEmfLayerIds(["A", "B"]);
  r.setEmfPlayheadFrame(5);
  r.setActiveLayer("A");
  return r;
}

{
  const r = makeRenderer();
  check("EMF is active", r.isEmfActive());
  const all = r.editableCells("all");
  check("all scope sees every frame cell", all.length === 3, String(all.length));
  const active = r.editableCells("active");
  check(
    "active scope sees only the active layer's frames",
    active.length === 2 && active.every((c) => c.layerId === "A"),
  );
  const top = r.editableCellsTopFirst("active");
  check("playhead cell is hit first", top[0]?.cell.frame === 5);

  const hit = r.hitTest({ x: 25, y: 25 }, "all");
  check("hit test finds the non-playhead frame's object", hit?.cellFrame === 0);
}

{
  const r = makeRenderer();
  const changed = r.paintCell("A", 0, [rectRing(60, 0, 10, 10)], 2, PaintMode.Over);
  check("paintCell changed frame 0", changed);
  check("frame 0 got the paint", r.cellAt("A", 0)!.art.faceAt({ x: 65, y: 5 }) !== 0);
  check("frame 5 untouched", r.cellAt("A", 5)!.art.faceAt({ x: 65, y: 5 }) === 0);
}

{
  const r = makeRenderer();
  // Inside-clip at x=25 only hits a face on frame 0; frame 5 paints behind.
  const ringA = [rectRing(20, 20, 300, 10)];
  r.paintInsideCell("A", 0, ringA, 3, { x: 25, y: 25 });
  r.paintInsideCell("A", 5, ringA, 3, { x: 25, y: 25 });
  const f0 = r.cellAt("A", 0)!.art;
  const f5 = r.cellAt("A", 5)!.art;
  check("frame 0 inside paint clipped to its square", f0.faceAt({ x: 100, y: 25 }) === 0);
  check("frame 5 paints behind (no face at clip point)", f5.faceAt({ x: 100, y: 25 }) !== 0);
}

{
  const r = makeRenderer();
  const ok = commitPaint(r, [rectRing(0, 100, 10, 10)], "add", "#ff0000", null);
  check("commitPaint in EMF reports a change", ok);
  const painted = r.editableCells("all").filter((c) => c.cell.art.faceAt({ x: 5, y: 105 }) !== 0);
  check(
    "commitPaint hits every frame of the active layer, not other layers",
    painted.length === 2 && painted.every((c) => c.layerId === "A"),
    String(painted.map((c) => `${c.layerId}:${c.cell.frame}`)),
  );
}

{
  const r = makeRenderer();
  const filled = r.fillFaceAtCell("A", 5, { x: 225, y: 25 }, 7);
  check("fillFaceAtCell recolors frame 5's face", filled);
  check("frame 0 color unchanged", r.cellAt("A", 0)!.art.faceAt({ x: 25, y: 25 }) === 1);
}

{
  const r = makeRenderer();
  r.liftAll("active");
  const parts = r.getSelection();
  check("lift keeps one part per frame", parts.length === 2, String(parts.length));
  check(
    "parts remember their frames",
    parts.some((p) => p.cellFrame === 0) && parts.some((p) => p.cellFrame === 5),
  );
  r.transformSelection([1, 0, 0, 1, 0, 100]);
  r.placeSelection();
  const f0 = r.cellAt("A", 0)!.art;
  const f5 = r.cellAt("A", 5)!.art;
  check("frame 0 moved within its own cell", f0.faceAt({ x: 25, y: 125 }) !== 0 && f0.faceAt({ x: 225, y: 125 }) === 0);
  check("frame 5 moved within its own cell", f5.faceAt({ x: 225, y: 125 }) !== 0 && f5.faceAt({ x: 25, y: 125 }) === 0);
  const out = r.exportLayerContentsByKeyframe("A", 5);
  check("export writes both frames back", out.has(0) && out.has(5));
}

{
  const r = makeRenderer();
  r.setEmfLayerIds(null);
  check("leaving EMF deactivates it", !r.isEmfActive());
}

// Multi-frame Extract Layer preserves per-frame cells on the destination layer.
{
  const r = makeRenderer();
  r.createLayer("C", "C");
  r.liftAll("active"); // lifts A:0 and A:5
  r.moveSelectionToLayer("C");
  r.placeSelection();
  check("extract layer created 2 frame cells on C", r.cellsOf("C").length === 2);
  check("C frame 0 has frame 0 art only", r.cellAt("C", 0)!.art.faceAt({ x: 25, y: 25 }) !== 0 && r.cellAt("C", 0)!.art.faceAt({ x: 225, y: 25 }) === 0);
  check("C frame 5 has frame 5 art only", r.cellAt("C", 5)!.art.faceAt({ x: 225, y: 25 }) !== 0 && r.cellAt("C", 5)!.art.faceAt({ x: 25, y: 25 }) === 0);
}

// DocumentManager: straddling-hold commit + Undo/Redo EMF persistence.
{
  const { DocumentManager } = await import("../document/document");
  const { decodeContent } = await import("../vector/content");
  const r = new StageRenderer(fakeCanvas, {
    viewportWidth: 100,
    viewportHeight: 100,
    pixelWidth: 100,
    pixelHeight: 100,
  } as never);
  const doc = new DocumentManager(r);
  doc.loadSerialized({
    version: 4,
    stage: { width: 800, height: 600, color: "#ffffff" },
    frameRate: 12,
    duration: 10,
    palette: ["#ff0000", "#00ff00"],
    tracks: [
      {
        id: "L1",
        name: "Layer 1",
        visible: true,
        locked: false,
        kind: "vector",
        keyframes: [
          // Holds across frames 0..4 (straddles EMF range [2, 6]!)
          { frameIndex: 0, contentId: "c0", holdUntil: 4 },
          { frameIndex: 5, contentId: "c5", holdUntil: 9 },
        ],
      },
    ],
    content: {
      c0: squareJson(0, 1),
      c5: squareJson(200, 1),
    },
  });

  const beforeState = doc.captureState();
  doc.gotoFrame(3);
  doc.setEditMultipleFrames(true, { layerIds: ["L1"], start: 2, end: 6 });
  check("DocumentManager entered EMF", doc.isEditMultipleFrames());
  check("straddling keyframe at frame 0 loaded into overlay", r.cellAt("L1", 0) !== null);
  check("in-range keyframe at frame 5 loaded into overlay", r.cellAt("L1", 5) !== null);

  // Move both frames down by +80 in Y and commit.
  r.liftAll("all");
  r.transformSelection([1, 0, 0, 1, 0, 80]);
  r.placeSelection();
  const committed = doc.commitDirtyLayerContent();
  check("straddling + in-range EMF edit committed", committed);

  // Verify frame 0's straddling keyframe was NOT dropped!
  const kf0Json = doc.getExactKeyframeContentAtFrame("L1", 0) ?? "";
  const kf5Json = doc.getExactKeyframeContentAtFrame("L1", 5) ?? "";
  const art0 = VectorLayer.fromBytes(decodeContent(kf0Json).map);
  const art5 = VectorLayer.fromBytes(decodeContent(kf5Json).map);
  check("straddling hold keyframe (frame 0) saved moved geometry", art0.faceAt({ x: 25, y: 105 }) !== 0);
  check("in-range keyframe (frame 5) saved moved geometry", art5.faceAt({ x: 225, y: 105 }) !== 0);
  art0.free();
  art5.free();

  // Undo (`applyState`) while EMF is active keeps EMF active and restores cells.
  doc.applyState(beforeState, "L1");
  check("Undo keeps EMF active", doc.isEditMultipleFrames());
  check("Undo restored frame 0 cell position", r.cellAt("L1", 0)!.art.faceAt({ x: 25, y: 25 }) !== 0);
  check("Undo restored frame 5 cell position", r.cellAt("L1", 5)!.art.faceAt({ x: 225, y: 25 }) !== 0);
}

console.log(failures === 0 ? "\nemf.check: all passed" : `\nemf.check: ${failures} FAILED`);
if (failures > 0) process.exit(1);
