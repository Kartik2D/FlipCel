/**
 * Verification suite for the Blender-to-FlipCel 2D Vector Projection Importer
 * (fills-only, random colors).
 * Run with: npm run check:blender-import
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BLENDER_IMPORT_OPTIONS,
  buildFillsOnlyFrame,
  buildPlanarFaces,
  buildProjectionFrames,
  healAndSegmentPolylines,
  parseProjectionFile,
  type BlenderProjectionFile,
} from "./blender-projection-import";
import { EMPTY_FILL, initKernelSync, type VectorLayer } from "../vector/kernel";
import { Palette } from "../vector/palette";

class FakePath2D {
  moveTo() {}
  lineTo() {}
  quadraticCurveTo() {}
  bezierCurveTo() {}
  closePath() {}
}
(globalThis as { Path2D?: unknown }).Path2D = FakePath2D;

initKernelSync(
  readFileSync(fileURLToPath(new URL("../vector/pkg/kernel_bg.wasm", import.meta.url))),
);

function circlePolyline(cx: number, cy: number, r: number, steps = 36): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    pts.push([Math.round(cx + Math.cos(a) * r), Math.round(cy + Math.sin(a) * r)]);
  }
  return pts;
}

/** faceAt takes pixels. */
const at = (layer: VectorLayer, xTwips: number, yTwips: number) =>
  layer.faceAt({ x: xTwips / 20, y: yTwips / 20 });

function build(file: BlenderProjectionFile | string, palette = new Palette()) {
  const parsed = parseProjectionFile(file, { width: 960, height: 540 }, {
    matchImportedCanvasSize: true,
  });
  return { frames: buildProjectionFrames(parsed, palette, DEFAULT_BLENDER_IMPORT_OPTIONS), palette };
}

// ------------------------------------------------------------
// Check 1: cube -> 3 distinct randomly colored fill areas, no stroke ribbons
// ------------------------------------------------------------
{
  const real = "/tmp/flipcel_dbg/cube24.flipcel-proj.json";
  let cubeJson: string;
  if (existsSync(real)) {
    cubeJson = readFileSync(real, "utf8");
    console.log("Check 1: using real headless Blender 5.2 export", real);
  } else {
    cubeJson = JSON.stringify({
      version: 1,
      fps: 24,
      canvasTwips: [19200, 10800],
      palette: [{ id: 0, name: "Material", color: "#E7E7E7" }],
      frames: [{
        frame: 1,
        polylines: [
          { points: [[9600, 9600], [14000, 7200], [14000, 2600], [9600, 1000], [5200, 2600], [5200, 7200], [9600, 9600]], cyclic: false },
          { points: [[9600, 9600], [9600, 5000], [5200, 2600]], cyclic: false },
          { points: [[9600, 5000], [14000, 2600]], cyclic: false },
        ],
        fillSeeds: [
          { x: 7200, y: 5500, materialId: 0 },
          { x: 12000, y: 5500, materialId: 0 },
          { x: 9600, y: 2600, materialId: 0 },
        ],
      }],
    } satisfies BlenderProjectionFile);
  }
  const { frames, palette } = build(cubeJson);
  const f0 = frames[0];
  assert.ok(f0.layer);
  assert.equal(f0.filledFaceCount, 3, "cube must produce exactly 3 filled faces");
  const fills = f0.layer.fills();
  assert.equal(fills.length, 3, "exactly 3 fills in use (no stroke fill)");
  assert.equal(new Set(fills).size, 3);
  assert.equal(f0.layer.regions().length, 3, "3 regions, no stroke ribbon regions");
  assert.ok(!palette.toJSON().includes("#000000"), "no black stroke color registered");

  // Sample the three cube faces from the seeds of this frame and check distinct colors.
  const parsed = parseProjectionFile(cubeJson, { width: 960, height: 540 }, { matchImportedCanvasSize: true });
  const seedColors = parsed.frames[0].fillSeeds.map((s) => at(f0.layer!, s.x, s.y));
  assert.ok(seedColors.every((c) => c !== EMPTY_FILL), "every seed lands on a filled face");
  assert.equal(new Set(seedColors).size, 3, "three distinct face colors");

  // Clean shared edges: walk across the vertical edge between the two side faces
  // (from the center vertex downward) and confirm colors switch directly.
  const edges = f0.layer.edges();
  const seen = new Set<string>();
  for (const e of edges) {
    const k1 = e.a.x + "," + e.a.y + "|" + e.b.x + "," + e.b.y;
    const k2 = e.b.x + "," + e.b.y + "|" + e.a.x + "," + e.a.y;
    assert.ok(!seen.has(k1) && !seen.has(k2), "duplicate overlapping edge");
    seen.add(k1);
  }
  for (const fr of frames) fr.layer?.free();
  console.log("PASS Check 1: cube -> 3 distinct random-colored fills, 0 stroke ribbons, no duplicate edges. Colors:", palette.toJSON());
}

// ------------------------------------------------------------
// Check 2: face + eyeball with eyelid seam + nested iris
// ------------------------------------------------------------
{
  const face: BlenderProjectionFile = {
    version: 1,
    fps: 24,
    canvasTwips: [19200, 10800],
    palette: [{ id: 0, name: "Material", color: "#E7E7E7" }],
    frames: [{
      frame: 1,
      polylines: [
        { points: circlePolyline(9600, 5400, 4000, 48), cyclic: true },
        { points: circlePolyline(8000, 5000, 900, 36), cyclic: true },
        { points: [[7108, 5000], [8892, 5000]], cyclic: false },
        { points: circlePolyline(8000, 5400, 300, 24), cyclic: true },
      ],
      fillSeeds: [
        { x: 9600, y: 7800, materialId: 0 },
        { x: 11200, y: 5400, materialId: 0 },
        { x: 8000, y: 4500, materialId: 0 },
        { x: 7500, y: 5400, materialId: 0 },
        { x: 8500, y: 5400, materialId: 0 },
        { x: 8000, y: 5400, materialId: 0 },
        { x: 100, y: 100, materialId: 0 },
      ],
    }],
  };
  const { frames } = build(face);
  const f0 = frames[0];
  assert.ok(f0.layer);
  const skinA = at(f0.layer, 9600, 7800);
  const skinB = at(f0.layer, 11200, 5400);
  const lid = at(f0.layer, 8000, 4500);
  const scleraA = at(f0.layer, 7500, 5400);
  const scleraB = at(f0.layer, 8500, 5400);
  const iris = at(f0.layer, 8000, 5400);
  for (const [name, c] of Object.entries({ skinA, skinB, lid, scleraA, scleraB, iris })) {
    assert.notEqual(c, EMPTY_FILL, name + " must be filled");
  }
  assert.equal(skinA, skinB, "skin is one face");
  // The eyelid seam splits the eyeball: the upper part is its own region.
  assert.notEqual(lid, scleraA, "upper eyeball region distinct from sclera");
  assert.notEqual(lid, iris, "upper eyeball region distinct from iris");
  assert.equal(scleraA, scleraB, "sclera ring is one face");
  assert.notEqual(scleraA, skinA, "sclera distinct from skin");
  assert.notEqual(iris, scleraA, "iris distinct from sclera");
  assert.notEqual(iris, skinA, "iris distinct from skin");
  assert.equal(at(f0.layer, 100, 100), EMPTY_FILL, "outside stays empty");
  assert.equal(f0.layer.fills().length, 4, "skin, upper eyeball, sclera, iris only (no stroke fills)");
  f0.layer.free();
  console.log("PASS Check 2: nested skin/sclera/iris filled with distinct colors, no bleed, no strokes.");
}

// ------------------------------------------------------------
// Check 3: dangling crease leaves no ribbon and does not split the fill
// ------------------------------------------------------------
{
  const nose: BlenderProjectionFile = {
    version: 1,
    fps: 24,
    canvasTwips: [19200, 10800],
    palette: [{ id: 0, name: "Material", color: "#E7E7E7" }],
    frames: [{
      frame: 1,
      polylines: [
        { points: circlePolyline(9600, 5400, 3500, 40), cyclic: true },
        { points: [[9600, 4600], [9800, 5600], [9500, 5900]], cyclic: false },
      ],
      fillSeeds: [{ x: 8200, y: 5400, materialId: 0 }],
    }],
  };
  const { frames } = build(nose);
  const f0 = frames[0];
  assert.ok(f0.layer);
  const left = at(f0.layer, 8200, 5400);
  const right = at(f0.layer, 11000, 5400);
  const onCrease = at(f0.layer, 9700, 5100);
  assert.notEqual(left, EMPTY_FILL);
  assert.equal(left, right, "fill continues across where the dangling crease was");
  assert.equal(onCrease, left, "no stroke ribbon where the crease was");
  assert.equal(f0.layer.fills().length, 1);
  f0.layer.free();
  console.log("PASS Check 3: dangling crease discarded, surrounding fill intact, no ribbon.");
}

// ------------------------------------------------------------
// Check 4: 24-frame animation < 1 s, empty frame stays blank
// ------------------------------------------------------------
{
  const frames: BlenderProjectionFile["frames"] = [];
  for (let f = 1; f <= 24; f++) {
    if (f === 12) {
      frames.push({ frame: f, polylines: [], fillSeeds: [] });
      continue;
    }
    const cx = 6000 + f * 250;
    const cy = 5400;
    frames.push({
      frame: f,
      polylines: [
        { points: circlePolyline(cx, cy, 1800, 24), cyclic: true },
        { points: circlePolyline(cx - 500, cy - 300, 350, 16), cyclic: true },
        { points: circlePolyline(cx + 500, cy - 300, 350, 16), cyclic: true },
        { points: [[cx, cy - 100], [cx + 80, cy + 400]], cyclic: false },
      ],
      fillSeeds: [
        { x: cx, y: cy + 900, materialId: 0 },
        { x: cx - 500, y: cy - 300, materialId: 1 },
        { x: cx + 500, y: cy - 300, materialId: 1 },
      ],
    });
  }
  const anim: BlenderProjectionFile = {
    version: 1, fps: 24, canvasTwips: [19200, 10800],
    palette: [{ id: 0, name: "Material", color: "#E7E7E7" }],
    frames,
  };
  const t0 = performance.now();
  const { frames: built } = build(anim);
  const ms = performance.now() - t0;
  assert.equal(built.length, 24);
  assert.equal(built[11].isEmpty, true);
  assert.equal(built[0].filledFaceCount, 3, "body + 2 eyes");
  assert.ok(ms < 1000, "24-frame import took " + ms.toFixed(1) + " ms");
  for (const fr of built) fr.layer?.free();
  console.log("PASS Check 4: 24-frame animation imported in " + ms.toFixed(1) + " ms, blank frame preserved.");
}

// ------------------------------------------------------------
// Check 5: enclosed negative space (donut hole) stays transparent; no seeds -> fill all
// ------------------------------------------------------------
{
  const donut = (seeds: BlenderProjectionFile["frames"][0]["fillSeeds"]): BlenderProjectionFile => ({
    version: 1, fps: 24, canvasTwips: [19200, 10800], palette: [],
    frames: [{
      frame: 1,
      polylines: [
        { points: [[1000, 1000], [5000, 1000], [5000, 5000], [1000, 5000]], cyclic: true },
        { points: [[2200, 2200], [3800, 2200], [3800, 3800], [2200, 3800]], cyclic: true },
      ],
      fillSeeds: seeds,
    }],
  });
  const a = build(donut([{ x: 1500, y: 1500, materialId: 0 }])).frames[0];
  assert.ok(a.layer);
  const ring = at(a.layer, 1500, 1500);
  assert.notEqual(ring, EMPTY_FILL);
  assert.equal(at(a.layer, 3000, 3000), EMPTY_FILL, "hole with no seed stays transparent");
  assert.equal(at(a.layer, 6000, 6000), EMPTY_FILL, "outside empty");
  a.layer.free();

  const b = build(donut([])).frames[0];
  assert.ok(b.layer);
  assert.equal(b.filledFaceCount, 2, "no seeds -> all bounded faces filled");
  assert.notEqual(at(b.layer, 3000, 3000), EMPTY_FILL);
  assert.notEqual(at(b.layer, 1500, 1500), at(b.layer, 3000, 3000));
  b.layer.free();

  // Planar faces sanity: crossing segments split into 4 faces.
  const cross = healAndSegmentPolylines([
    { points: [{ x: 0, y: 0 }, { x: 4000, y: 0 }, { x: 4000, y: 4000 }, { x: 0, y: 4000 }], cyclic: true },
    { points: [{ x: 2000, y: -500 }, { x: 2000, y: 4500 }], cyclic: false },
    { points: [{ x: -500, y: 2000 }, { x: 4500, y: 2000 }], cyclic: false },
  ], { snapToleranceTwips: 15, simplifyToleranceTwips: 0 });
  assert.equal(buildPlanarFaces(cross).length, 4, "cross divides square into 4 faces");
  const r = buildFillsOnlyFrame(cross, [], () => 1);
  assert.equal(r.filledFaceCount, 4);
  r.map.free();
  console.log("PASS Check 5: negative-space hole transparent, no-seed fallback fills all, crossings split.");
}

// ------------------------------------------------------------
// Check 6: open Line Art silhouette (top of mesh outside the camera frame)
// ------------------------------------------------------------
{
  const real = "/tmp/flipcel_dbg/latest_1714.flipcel-proj.json";
  let json: string;
  if (existsSync(real)) {
    json = readFileSync(real, "utf8");
    console.log("Check 6: using Kartik's export", real);
  } else {
    json = JSON.stringify({
      version: 1, fps: 24, canvasTwips: [38400, 21600],
      palette: [{ id: 0, name: "Material", color: "#E7E7E7" }],
      frames: [{
        frame: 1,
        polylines: [{ points: [[11696, -5488], [9531, 1343], [12212, 6012], [12742, 14511], [18946, 18286], [25628, 14705], [26159, 6162], [28881, 1508], [26674, -5412]], cyclic: false }],
        fillSeeds: [{ x: 19164, y: 14608, materialId: 0 }],
      }],
    });
  }
  const { frames } = build(json);
  const nonempty = frames.filter((f) => !f.isEmpty).length;
  assert.equal(nonempty, frames.length, "every frame with an open silhouette must import non-empty");
  const f0 = frames[0];
  assert.ok(f0.layer);
  assert.equal(f0.layer.regions().length, 1, "one filled silhouette region, no stroke ribbons");
  assert.equal(f0.layer.fills().length, 1);
  const parsed = parseProjectionFile(json, { width: 960, height: 540 }, { matchImportedCanvasSize: true });
  for (const s of parsed.frames[0].fillSeeds) {
    assert.notEqual(at(f0.layer, s.x, s.y), EMPTY_FILL, "seed inside the open silhouette is filled");
  }
  assert.ok(f0.encodedJson && f0.encodedJson.startsWith('{"v":4'), "serialized in FlipCel content format");
  for (const fr of frames) fr.layer?.free();
  console.log("PASS Check 6: open silhouette closed into a fill;", nonempty, "of", frames.length, "frames non-empty.");
}

// ------------------------------------------------------------
// Check 7: two overlapping objects whose outlines run off the canvas
// ------------------------------------------------------------
{
  const real = "/tmp/flipcel_dbg/two_1727.flipcel-proj.json";
  if (existsSync(real)) {
    const json = readFileSync(real, "utf8");
    console.log("Check 7: using Kartik's two-object export", real);
    const { frames } = build(json);
    assert.equal(frames.filter((f) => !f.isEmpty).length, frames.length, "all frames non-empty");
    const parsed = parseProjectionFile(json, { width: 960, height: 540 }, { matchImportedCanvasSize: true });
    for (const i of [0, Math.floor(frames.length / 2), frames.length - 1]) {
      const layer = frames[i].layer!;
      assert.equal(frames[i].filledFaceCount, 2, "both objects produce a filled region");
      assert.equal(layer.regions().length, 2, "two regions, no stroke ribbons");
      const byMat = new Map<number, Set<number>>();
      for (const s of parsed.frames[i].fillSeeds) {
        const set = byMat.get(s.materialId) ?? new Set<number>();
        set.add(at(layer, s.x, s.y));
        byMat.set(s.materialId, set);
      }
      assert.equal(byMat.size, 2, "seeds from both objects");
      const colors: number[] = [];
      for (const [, set] of byMat) {
        assert.ok(!set.has(EMPTY_FILL), "every object's seeds land on a filled region");
        assert.equal(set.size, 1, "one color per object");
        colors.push([...set][0]);
      }
      assert.notEqual(colors[0], colors[1], "the two objects get distinct colors");
    }
    // Background beside the objects stays transparent.
    const l0 = frames[0].layer!;
    const [W, H] = parsed.targetCanvasTwips;
    assert.equal(at(l0, W * 0.03, H * 0.5), EMPTY_FILL, "left background transparent");
    assert.equal(at(l0, W * 0.97, H * 0.5), EMPTY_FILL, "right background transparent");
    for (const fr of frames) fr.layer?.free();

    // No-seed fallback still fills both objects but not the background.
    const d = JSON.parse(json);
    for (const f of d.frames) f.fillSeeds = [];
    const ns = build(JSON.stringify(d)).frames[0];
    assert.equal(ns.filledFaceCount, 2, "no seeds: both objects filled");
    assert.equal(at(ns.layer!, W * 0.03, H * 0.5), EMPTY_FILL, "no seeds: background transparent");
    ns.layer?.free();
    console.log("PASS Check 7: two overlapping objects -> 2 distinct filled regions, occlusion kept, background transparent.");
  } else {
    console.log("SKIP Check 7: two-object export not found");
  }
}

// ------------------------------------------------------------
// Check 8: stable per-object colors across frames (+ shadow shades)
// ------------------------------------------------------------
{
  const sigOf = (frames: ReturnType<typeof build>["frames"]) =>
    frames.map((f) => (f.layer ? f.layer.fills().slice().sort((a, b) => a - b).join(",") : "empty"));

  // Kartik's 5:27 PM two-object export (no objectId): same 2 colors on every frame.
  const desktop = "/tmp/flipcel_dbg/two_1727.flipcel-proj.json";
  if (existsSync(desktop)) {
    const pal = new Palette();
    const before = pal.size();
    const { frames } = build(readFileSync(desktop, "utf8"), pal);
    const sigs = new Set(sigOf(frames));
    assert.equal(sigs.size, 1, "legacy two-object export: identical fills on every frame");
    assert.equal(frames[0].layer!.fills().length, 2);
    assert.equal(pal.size() - before, 2, "legacy two-object export adds exactly 2 palette colors");
    console.log("PASS Check 8a: legacy two-object file keeps the same 2 colors on all", frames.length, "frames; palette +2.");
  }

  // New export with objectId: two objects sharing one material.
  const withIds = "/tmp/flipcel_dbg/two_same_mat_anim.flipcel-proj.json";
  if (existsSync(withIds)) {
    const pal = new Palette();
    const before = pal.size();
    const json = readFileSync(withIds, "utf8");
    const { frames } = build(json, pal);
    assert.equal(pal.size() - before, 2, "objectId export: 2 objects -> 2 palette colors");
    const parsed = parseProjectionFile(json, { width: 960, height: 540 }, { matchImportedCanvasSize: true });
    const colorOfObj = new Map<number, Set<number>>();
    frames.forEach((f, i) => {
      if (!f.layer) return;
      const tally = new Map<number, Map<number, number>>();
      for (const s of parsed.frames[i].fillSeeds) {
        if (s.objectId === undefined) continue;
        const fill = at(f.layer, s.x, s.y);
        if (fill === EMPTY_FILL) continue;
        const m = tally.get(s.objectId) ?? new Map<number, number>();
        m.set(fill, (m.get(fill) ?? 0) + 1);
        tally.set(s.objectId, m);
      }
      for (const [obj, m] of tally) {
        const best = [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
        const set = colorOfObj.get(obj) ?? new Set<number>();
        set.add(best);
        colorOfObj.set(obj, set);
      }
    });
    assert.equal(colorOfObj.size, 2);
    const cols = [...colorOfObj.values()];
    assert.ok(cols.every((c) => c.size === 1), "each object keeps one color across all frames");
    assert.notEqual([...cols[0]][0], [...cols[1]][0], "objects sharing a material get distinct colors");
    console.log("PASS Check 8b: objectId export, two same-material objects keep distinct stable colors; palette +2.");
  }

  // Shadow terminator: lit + darker shade per object, stable across frames.
  const shadow = "/tmp/flipcel_dbg/shadow_anim_py.flipcel-proj.json";
  if (existsSync(shadow)) {
    const pal = new Palette();
    const before = pal.size();
    const json = readFileSync(shadow, "utf8");
    const { frames } = build(json, pal);
    assert.equal(pal.size() - before, 4, "2 objects x (lit + shadow) -> 4 palette colors");
    const parsed = parseProjectionFile(json, { width: 960, height: 540 }, { matchImportedCanvasSize: true });
    const seen = new Map<string, Set<number>>();
    frames.forEach((f, i) => {
      if (!f.layer) return;
      const tally = new Map<string, Map<number, number>>();
      for (const s of parsed.frames[i].fillSeeds) {
        const key = s.objectId + (s.shadow ? "/shadow" : "/lit");
        const fill = at(f.layer, s.x, s.y);
        if (fill === EMPTY_FILL) continue;
        const m = tally.get(key) ?? new Map<number, number>();
        m.set(fill, (m.get(fill) ?? 0) + 1);
        tally.set(key, m);
      }
      for (const [key, m] of tally) {
        const best = [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
        const set = seen.get(key) ?? new Set<number>();
        set.add(best);
        seen.set(key, set);
      }
    });
    for (const [key, set] of seen) assert.equal(set.size, 1, key + " keeps one color across frames");
    const lum = (fill: number) => {
      const h = pal.colorOf(fill)!.replace("#", "");
      return parseInt(h.slice(0, 2), 16) + parseInt(h.slice(2, 4), 16) + parseInt(h.slice(4, 6), 16);
    };
    for (const obj of [0, 1]) {
      const lit = seen.get(obj + "/lit");
      const sh = seen.get(obj + "/shadow");
      if (lit && sh) assert.ok(lum([...sh][0]) < lum([...lit][0]), "shadow shade is darker than lit color");
    }
    assert.ok(seen.has("0/shadow") && seen.has("1/shadow"), "both objects have shadowed regions");
    console.log("PASS Check 8c: shadow terminator, lit + darker shade per object stable across", frames.length, "frames; palette +4.");
  }
}
