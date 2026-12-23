/**
 * End-to-end verification suite for the glTF 2.0 (.glb) 3D vector exporter.
 * Run with: npm run check:glb-export
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  initKernelSync,
  PaintMode,
  VectorLayer,
  type Ring,
} from "../vector/kernel";
import { encodeLayerContent } from "../vector/content";
import { Palette } from "../vector/palette";
import { parseGlb } from "../import/glb-parser";
import {
  appendPolygonMesh,
  resolveEvenOddPolygons,
  signedArea,
  triangulatePolygon,
  type MeshBuffers,
  type Vec2,
} from "./polygon-triangulate";
import { buildGlbFromLayerFrames } from "./glb-export";

class FakePath2D {
  moveTo() {}
  lineTo() {}
  quadraticCurveTo() {}
  bezierCurveTo() {}
  closePath() {}
}
(globalThis as { Path2D?: unknown }).Path2D = FakePath2D;

initKernelSync(
  readFileSync(
    fileURLToPath(new URL("../vector/pkg/kernel_bg.wasm", import.meta.url)),
  ),
);

function triangleAreaSum(vertices: readonly Vec2[], indices: readonly number[]): number {
  let total = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = vertices[indices[i]!]!;
    const b = vertices[indices[i + 1]!]!;
    const c = vertices[indices[i + 2]!]!;
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    assert.ok(cross >= -1e-7, `Expected CCW triangle, got cross=${cross}`);
    total += cross * 0.5;
  }
  return total;
}

function rectRing(x: number, y: number, w: number, h: number): Ring {
  return {
    start: { x, y },
    segs: [
      { kind: "L", to: { x: x + w, y } },
      { kind: "L", to: { x: x + w, y: y + h } },
      { kind: "L", to: { x, y: y + h } },
      { kind: "L", to: { x, y } },
    ],
  };
}

const emptyResolver = { getSymbol: () => undefined };
const stage = { width: 400, height: 400, color: "#f0f4f8" };

// ------------------------------------------------------------
// 1. Triangulation tests (convex, concave, holes, island-in-hole)
// ------------------------------------------------------------
{
  // Concave L-shape: area = 10*10 - 5*5 = 75
  const lShape: Vec2[] = [
    [0, 0],
    [10, 0],
    [10, 5],
    [5, 5],
    [5, 10],
    [0, 10],
  ];
  const polys = resolveEvenOddPolygons([lShape]);
  assert.equal(polys.length, 1);
  const tri = triangulatePolygon(polys[0]!);
  assert.ok(Math.abs(triangleAreaSum(tri.vertices, tri.indices) - 75) < 1e-6);

  // Square with a hole + an island inside the hole:
  // Outer 10x10 (100) - Hole 6x6 (36) + Island 2x2 (4) = 68
  const outer: Vec2[] = [[0, 0], [10, 0], [10, 10], [0, 10]];
  const hole: Vec2[] = [[2, 2], [8, 2], [8, 8], [2, 8]];
  const island: Vec2[] = [[4, 4], [6, 4], [6, 6], [4, 6]];
  const nested = resolveEvenOddPolygons([outer, hole, island]);
  assert.equal(nested.length, 2, "Outer + inner island = 2 outer polygons");
  let area = 0;
  for (const p of nested) {
    assert.ok(signedArea(p.outer) > 0);
    for (const h of p.holes) assert.ok(signedArea(h) < 0);
    const t = triangulatePolygon(p);
    area += triangleAreaSum(t.vertices, t.indices);
  }
  assert.ok(Math.abs(area - 68) < 1e-6, `Expected area 68, got ${area}`);

  // Extrusion normals & caps
  const buf: MeshBuffers = { positions: [], normals: [], indices: [] };
  appendPolygonMesh(nested[0]!, -0.1, 0.1, buf);
  assert.ok(buf.indices.length > 0);
  let hasFront = false;
  let hasBack = false;
  let hasSide = false;
  for (let i = 0; i < buf.normals.length; i += 3) {
    const nx = buf.normals[i]!;
    const ny = buf.normals[i + 1]!;
    const nz = buf.normals[i + 2]!;
    if (nz > 0.9) hasFront = true;
    else if (nz < -0.9) hasBack = true;
    else if (Math.hypot(nx, ny) > 0.9) hasSide = true;
  }
  assert.ok(hasFront && hasBack && hasSide, "Extruded mesh must have front, back, and side normals");
  console.log("PASS 1: polygon triangulation, even-odd holes/islands, and extrusion normals");
}

// ------------------------------------------------------------
// 2. Single-frame flat GLB export + parseGlb round-trip
// ------------------------------------------------------------
{
  const palette = new Palette();
  const red = palette.fillFor("#e63946");
  const blue = palette.fillFor("#457b9d");

  const layer = new VectorLayer();
  layer.paint([rectRing(50, 50, 150, 150)], red, PaintMode.Over);
  layer.paint([rectRing(100, 100, 50, 50)], 0, PaintMode.Erase); // hole!
  layer.paint([rectRing(220, 80, 100, 120)], blue, PaintMode.Over);
  const json = encodeLayerContent(layer, []);

  const glb = buildGlbFromLayerFrames({
    layers: [{ id: "l1", name: "Hero", frames: [{ json, playback: 0 }] }],
    palette,
    resolver: emptyResolver,
    stage,
    fps: 24,
    documentName: "FlatTest",
    frameIndices: [0],
    options: { extrudeDepth: 0, layerSpacing: 4, transparentStage: true },
  });

  const scene = parseGlb(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength));
  assert.equal(scene.meshes.length, 1);
  assert.equal(scene.meshes[0]!.primitives.length, 2, "Two distinct shape colors -> 2 primitives");
  assert.equal(scene.animations.length, 0, "Single frame -> no animations");
  const colors = new Set(scene.materials.map((m) => m.color.toLowerCase()));
  assert.ok(colors.has("#e63946"), `Expected #e63946 in ${[...colors]}`);
  assert.ok(colors.has("#457b9d"), `Expected #457b9d in ${[...colors]}`);
  assert.ok(scene.materials.every((m) => m.doubleSided), "Flat meshes must be doubleSided");
  console.log("PASS 2: single-frame flat GLB export + parseGlb round-trip");
}

// ------------------------------------------------------------
// 3. Multi-layer extruded GLB + non-transparent stage plane
// ------------------------------------------------------------
{
  const palette = new Palette();
  const green = palette.fillFor("#2a9d8f");
  const yellow = palette.fillFor("#e9c46a");

  const l0 = new VectorLayer();
  l0.paint([rectRing(60, 60, 200, 200)], green, PaintMode.Over);
  const l1 = new VectorLayer();
  l1.paint([rectRing(120, 120, 120, 120)], yellow, PaintMode.Over);

  const glb = buildGlbFromLayerFrames({
    layers: [
      { id: "bg", name: "Back", frames: [{ json: encodeLayerContent(l0, []), playback: 0 }] },
      { id: "fg", name: "Front", frames: [{ json: encodeLayerContent(l1, []), playback: 0 }] },
    ],
    palette,
    resolver: emptyResolver,
    stage,
    fps: 24,
    documentName: "ExtrudeTest",
    frameIndices: [0],
    options: { layerSpacing: 10, transparentStage: false },
  });

  const scene = parseGlb(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength));
  // All layers + stage merged into 1 single mesh with 3 materials (stage + Back + Front)
  assert.equal(scene.meshes.length, 1, "All layers + stage should export as 1 single mesh");
  assert.equal(scene.meshes[0]!.primitives.length, 3, "1 mesh should hold all 3 materials");
  assert.ok(scene.materials.every((m) => !m.doubleSided), "Default extrusion should be solid (doubleSided=false)");

  const zRange = (pos: Float32Array) => {
    let min = Infinity;
    let max = -Infinity;
    for (let i = 2; i < pos.length; i += 3) {
      if (pos[i]! < min) min = pos[i]!;
      if (pos[i]! > max) max = pos[i]!;
    }
    return { min, max };
  };
  const primByColor = (hex: string) =>
    scene.meshes[0]!.primitives.find(
      (p) => scene.materials[p.material]!.color.toLowerCase() === hex,
    )!;
  const zBack = zRange(primByColor("#2a9d8f").positions);
  const zFront = zRange(primByColor("#e9c46a").positions);
  assert.ok(zBack.max - zBack.min > 0.05, "Default extrusion should give Back layer depth");
  assert.ok(zFront.min > zBack.max, "Front layer must sit strictly in front of Back layer");
  console.log("PASS 3: single-mesh multi-layer default extrusion with all materials and stage");
}

// ------------------------------------------------------------
// 4. Multi-frame animated GLB (STEP scale-swap, held frames, tags)
// ------------------------------------------------------------
{
  const palette = new Palette();
  const c1 = palette.fillFor("#ff006e");
  const c2 = palette.fillFor("#3a86ff");

  const bgLayer = new VectorLayer();
  bgLayer.paint([rectRing(20, 20, 360, 360)], c2, PaintMode.Over);
  const bgJson = encodeLayerContent(bgLayer, []);

  const poseA = new VectorLayer();
  poseA.paint([rectRing(80, 80, 100, 100)], c1, PaintMode.Over);
  const poseAJson = encodeLayerContent(poseA, []);

  const poseB = new VectorLayer();
  poseB.paint([rectRing(180, 120, 100, 100)], c1, PaintMode.Over);
  const poseBJson = encodeLayerContent(poseB, []);

  // 4 frames: BG is static on all 4; Character holds poseA on 0-1, poseB on 2-3.
  const glb = buildGlbFromLayerFrames({
    layers: [
      {
        id: "bg",
        name: "BG",
        frames: [
          { json: bgJson, playback: 0 },
          { json: bgJson, playback: 1 },
          { json: bgJson, playback: 2 },
          { json: bgJson, playback: 3 },
        ],
      },
      {
        id: "char",
        name: "Character",
        frames: [
          { json: poseAJson, playback: 0 },
          { json: poseAJson, playback: 0 }, // identical key -> deduplicated
          { json: poseBJson, playback: 0 },
          { json: poseBJson, playback: 0 },
        ],
      },
    ],
    palette,
    resolver: emptyResolver,
    stage,
    fps: 12,
    documentName: "WalkCycle",
    frameIndices: [0, 1, 2, 3],
    tags: [
      { id: "t1", name: "Idle", start: 0, end: 1, color: "#ff0000" },
      { id: "t2", name: "Run", start: 2, end: 3, color: "#00ff00" },
    ],
    options: { extrudeDepth: 0, layerSpacing: 4, transparentStage: true },
  });

  const scene = parseGlb(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength));
  // 2 unique combined frames (poseA+BG, poseB+BG) = 2 meshes, each with both materials
  assert.equal(scene.meshes.length, 2, `Expected 2 deduplicated frame meshes, got ${scene.meshes.length}`);
  assert.ok(scene.meshes.every((m) => m.primitives.length === 2), "Each frame mesh should hold all layer materials");
  // 2 tag clips ("Idle", "Run") + 1 full clip ("WalkCycle_all") = 3 animations
  assert.equal(scene.animations.length, 3, `Expected 3 animation clips, got ${scene.animations.length}`);
  assert.deepEqual(
    scene.animations.map((a) => a.name),
    ["Idle", "Run", "WalkCycle_all"],
  );
  for (const anim of scene.animations) {
    assert.equal(anim.channels.length, 2, "Both unique frame nodes should have STEP scale channels");
    for (const ch of anim.channels) {
      assert.equal(ch.path, "scale");
      assert.equal(anim.samplers[ch.samplerIndex]!.interpolation, "STEP");
    }
  }
  console.log("PASS 4: multi-frame animated GLB (1 combined mesh per unique frame, STEP clips, tags)");
}

// ------------------------------------------------------------
// 5. Easy Draw pillow bevel
// ------------------------------------------------------------
{
  type Prim = { positions: Float32Array; normals: Float32Array | null; indices: Uint32Array };
  const parse = (glb: Uint8Array) =>
    parseGlb(glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength));
  const stage400 = { width: 400, height: 400, color: "#ffffff" };
  const palette = new Palette();
  const red = palette.fillFor("#e0533d");
  const circleRing = (cx: number, cy: number, r: number): Ring => {
    const k = 0.5522847498 * r;
    return {
      start: { x: cx + r, y: cy },
      segs: [
        { kind: "C", c1: { x: cx + r, y: cy + k }, c2: { x: cx + k, y: cy + r }, to: { x: cx, y: cy + r } },
        { kind: "C", c1: { x: cx - k, y: cy + r }, c2: { x: cx - r, y: cy + k }, to: { x: cx - r, y: cy } },
        { kind: "C", c1: { x: cx - r, y: cy - k }, c2: { x: cx - k, y: cy - r }, to: { x: cx, y: cy - r } },
        { kind: "C", c1: { x: cx + k, y: cy - r }, c2: { x: cx + r, y: cy - k }, to: { x: cx + r, y: cy } },
      ],
    };
  };
  const exportShape = (rings: Ring[], options: Record<string, number | boolean>) => {
    const layer = new VectorLayer();
    rings.forEach((r, i) => layer.paint([r], i === 0 ? red : 0, i === 0 ? PaintMode.Over : PaintMode.Erase));
    const json = encodeLayerContent(layer, []);
    return parse(
      buildGlbFromLayerFrames({
        layers: [{ id: "l", name: "L", frames: [{ json, playback: 0 }] }],
        palette,
        resolver: emptyResolver,
        stage: stage400,
        fps: 24,
        documentName: "bevel",
        frameIndices: [0],
        options: { extrudeDepth: 60, transparentStage: true, ...options },
      }),
    );
  };
  const primOf = (scene: ReturnType<typeof parse>): Prim => scene.meshes[0]!.primitives[0]! as Prim;

  // Square 200px -> world width 1, extrude 60px -> thickness 0.3 (half = 0.15).
  const square = [rectRing(100, 100, 200, 200)];
  // Front-half height along the horizontal mid-line, as a function of distance from the left edge.
  const profile = (p: Prim) => {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < p.positions.length; i += 3) {
      minX = Math.min(minX, p.positions[i]!);
      maxX = Math.max(maxX, p.positions[i]!);
      minY = Math.min(minY, p.positions[i + 1]!);
      maxY = Math.max(maxY, p.positions[i + 1]!);
    }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, w = maxX - minX;
    const out: Array<{ d: number; z: number }> = [];
    for (let i = 0; i < p.positions.length; i += 3) {
      const x = p.positions[i]! - cx, y = p.positions[i + 1]! - cy, z = p.positions[i + 2]!;
      if (Math.abs(y) < w * 0.08 && z >= -1e-6) out.push({ d: x + w / 2, z });
    }
    return { samples: out, half: w / 2 };
  };
  // Highest front z among vertices whose distance from the left edge is within tol of d.
  const zNear = (pr: ReturnType<typeof profile>, d: number, tol = 0.03) => {
    let best = -Infinity;
    for (const s of pr.samples) if (Math.abs(s.d - d) < tol) best = Math.max(best, s.z);
    return best;
  };

  const p100 = profile(primOf(exportShape(square, { bevelDepth: 100 })));
  const p50 = profile(primOf(exportShape(square, { bevelDepth: 50 })));
  const p0 = profile(primOf(exportShape(square, { bevelDepth: 0 })));

  // Bevel changes the Z profile: near the edge the 100% pillow is lower than its centre.
  const edge100 = zNear(p100, 0.1);
  const centre100 = zNear(p100, 0.5);
  assert.ok(centre100 > 0.149 && centre100 < 0.151, "100% pillow centre should reach half thickness, got " + centre100);
  assert.ok(edge100 < centre100 * 0.6, "100% pillow should slope down toward the outline: edge " + edge100 + " centre " + centre100);

  // 100% has no flat top: the surface keeps rising from the quarter point to the centre.
  const quarter100 = zNear(p100, 0.25);
  assert.ok(centre100 - quarter100 > 0.01, "100% bevel should have no flat top");

  // 50% has a flat top: quarter point and centre are both at full half-thickness, edge rim is above 0.
  const quarter50 = zNear(p50, 0.25);
  const centre50 = zNear(p50, 0.5);
  assert.ok(Math.abs(quarter50 - centre50) < 1e-4, "50% bevel should have a flat top");
  // Small bevel depth keeps a straight side wall (rim above the middle plane).
  const p20 = profile(primOf(exportShape(square, { bevelDepth: 20 })));
  const rim20 = Math.min(...p20.samples.filter((s) => s.d < 1e-6).map((s) => s.z));
  assert.ok(rim20 > 1e-3, "20% bevel should keep a straight side wall (rim above the middle plane), got " + rim20);
  const rim100 = Math.min(...p100.samples.filter((s) => s.d < 1e-6).map((s) => s.z));
  assert.ok(Math.abs(rim100) < 1e-6, "100% bevel outline should sit on the middle plane, got " + rim100);

  // 0% is the straight extrusion: every front vertex is at +half thickness.
  const prim0 = primOf(exportShape(square, { bevelDepth: 0 }));
  let straight = true;
  for (let i = 2; i < prim0.positions.length; i += 3) if (Math.abs(Math.abs(prim0.positions[i]!) - 0.15) > 1e-6) straight = false;
  assert.ok(straight && prim0.positions.length / 3 === 24, "0% bevel should be the straight extrusion (flat caps, 24 vertices)");
  void p0;

  // Roundness changes the profile: pinched (0) is lower near the edge than round (0.5), boxy (1) is higher.
  const pinched = zNear(profile(primOf(exportShape(square, { bevelDepth: 100, bevelRoundness: 0 }))), 0.1);
  const boxy = zNear(profile(primOf(exportShape(square, { bevelDepth: 100, bevelRoundness: 1 }))), 0.1);
  assert.ok(pinched < edge100 - 0.02, "Roundness 0 should be pinched (lower near the edge)");
  assert.ok(boxy > edge100 + 0.02, "Roundness 1 should be boxy (higher near the edge)");

  // Segments change tessellation density.
  const s3 = primOf(exportShape(square, { bevelDepth: 50, bevelSegments: 3 })).positions.length;
  const s10 = primOf(exportShape(square, { bevelDepth: 50, bevelSegments: 10 })).positions.length;
  assert.ok(s10 > s3, "More bevel segments should add vertices");

  // Closed / watertight: every directed edge has its opposite exactly once.
  const topology = (p: Prim) => {
    const P = p.positions;
    const weld = new Map<string, number>();
    const id = (i: number) => {
      const k = [P[i * 3]!, P[i * 3 + 1]!, P[i * 3 + 2]!].map((v) => Math.round(v * 1e6)).join(",");
      let w = weld.get(k);
      if (w === undefined) { w = weld.size; weld.set(k, w); }
      return w;
    };
    const dir = new Map<string, number>();
    for (let t = 0; t < p.indices.length; t += 3) {
      const k = [id(p.indices[t]!), id(p.indices[t + 1]!), id(p.indices[t + 2]!)];
      for (let e = 0; e < 3; e++) {
        const key = k[e] + "_" + k[(e + 1) % 3];
        dir.set(key, (dir.get(key) ?? 0) + 1);
      }
    }
    let missing = 0;
    for (const [key, n] of dir) {
      const [a, b] = key.split("_");
      if (n !== 1 || !dir.has(b + "_" + a)) missing++;
    }
    return missing;
  };
  const coversXY = (p: Prim, x: number, y: number) => {
    const P = p.positions;
    for (let t = 0; t < p.indices.length; t += 3) {
      const [a, b, c] = [p.indices[t]!, p.indices[t + 1]!, p.indices[t + 2]!];
      const ax = P[a * 3]!, ay = P[a * 3 + 1]!, bx = P[b * 3]!, by = P[b * 3 + 1]!, cx = P[c * 3]!, cy = P[c * 3 + 1]!;
      const s1 = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
      const s2 = (cx - bx) * (y - by) - (cy - by) * (x - bx);
      const s3 = (ax - cx) * (y - cy) - (ay - cy) * (x - cx);
      if ((s1 >= 0 && s2 >= 0 && s3 >= 0) || (s1 <= 0 && s2 <= 0 && s3 <= 0)) {
        if (Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) > 1e-12) return true;
      }
    }
    return false;
  };

  for (const depth of [20, 50, 100]) {
    for (const roundness of [0, 0.5, 1]) {
      const p = primOf(exportShape(square, { bevelDepth: depth, bevelRoundness: roundness }));
      assert.equal(topology(p), 0, "Beveled square should be closed (depth " + depth + ", roundness " + roundness + ")");
    }
  }

  // Holes stay open (ring: outer radius 120px, hole radius 55px; stage centre is world origin).
  for (const depth of [30, 100]) {
    const ringPrim = primOf(exportShape([circleRing(200, 200, 120), circleRing(200, 200, 55)], { bevelDepth: depth }));
    assert.equal(topology(ringPrim), 0, "Beveled ring should be closed (depth " + depth + ")");
    assert.ok(!coversXY(ringPrim, 0, 0), "Hole centre must stay open");
    assert.ok(!coversXY(ringPrim, 0.15, 0.1), "Hole interior must stay open");
    assert.ok(coversXY(ringPrim, 0.45, 0), "Ring band must be covered");
    // Hole rim is beveled too: vertices near the hole edge are lower than the band middle.
    let rimMax = -Infinity, bandMax = -Infinity;
    for (let i = 0; i < ringPrim.positions.length; i += 3) {
      const r = Math.hypot(ringPrim.positions[i]!, ringPrim.positions[i + 1]!);
      const z = ringPrim.positions[i + 2]!;
      if (z < 0) continue;
      if (Math.abs(r - 0.275) < 0.01) rimMax = Math.max(rimMax, z);
      if (r > 0.275 + 0.02 && r < 0.6 - 0.02) bandMax = Math.max(bandMax, z);
    }
    assert.ok(bandMax > rimMax + 0.01, "Hole rim should be beveled (depth " + depth + "): rim " + rimMax + " band " + bandMax);
  }

  // Concave shape stays closed.
  const lLayer = new VectorLayer();
  lLayer.paint(
    [{ start: { x: 60, y: 60 }, segs: [
      { kind: "L", to: { x: 340, y: 60 } }, { kind: "L", to: { x: 340, y: 150 } },
      { kind: "L", to: { x: 150, y: 150 } }, { kind: "L", to: { x: 150, y: 340 } },
      { kind: "L", to: { x: 60, y: 340 } }, { kind: "L", to: { x: 60, y: 60 } }] }],
    red,
    PaintMode.Over,
  );
  const lPrim = primOf(parse(buildGlbFromLayerFrames({
    layers: [{ id: "l", name: "L", frames: [{ json: encodeLayerContent(lLayer, []), playback: 0 }] }],
    palette, resolver: emptyResolver, stage: stage400, fps: 24, documentName: "L", frameIndices: [0],
    options: { extrudeDepth: 40, bevelDepth: 100 },
  })));
  assert.equal(topology(lPrim), 0, "Beveled concave L should be closed");

  // Animated export with bevel keeps STEP scale-swap clips.
  const poseB = new VectorLayer();
  poseB.paint([rectRing(180, 120, 100, 100)], red, PaintMode.Over);
  const poseA = new VectorLayer();
  poseA.paint([rectRing(80, 80, 100, 100)], red, PaintMode.Over);
  const anim = parse(buildGlbFromLayerFrames({
    layers: [{ id: "c", name: "C", frames: [
      { json: encodeLayerContent(poseA, []), playback: 0 },
      { json: encodeLayerContent(poseB, []), playback: 0 },
      { json: encodeLayerContent(poseA, []), playback: 0 },
    ] }],
    palette, resolver: emptyResolver, stage: stage400, fps: 12, documentName: "anim", frameIndices: [0, 1, 2],
    options: { extrudeDepth: 30, bevelDepth: 100 },
  }));
  assert.equal(anim.meshes.length, 2, "Two unique beveled frames");
  assert.ok(anim.animations.length >= 1 && anim.animations.every((a) => a.channels.every((c) => c.path === "scale")));
  for (const m of anim.meshes) assert.equal(topology(m.primitives[0]! as Prim), 0, "Animated beveled frame should be closed");

  console.log("PASS 5: Easy Draw pillow bevel (profile, flat top, roundness, segments, holes, watertight, animation)");
}

console.log("ALL GLB EXPORT CHECKS PASSED");
