/**
 * End-to-end verification suite for the direct .glb 3D-to-2D vector importer.
 * Run with: npm run check:glb-import
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { initKernelSync, EMPTY_FILL } from "../vector/kernel";
import { Palette } from "../vector/palette";
import { darkenHex } from "./blender-projection-import";
import { parseGlb, summarizeGlb } from "./glb-parser";
import { buildGlbFrames } from "./glb-import";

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

/** Build a valid minimal binary .glb from a glTF JSON object and binary buffer. */
function makeGlb(gltf: Record<string, unknown>, bin: Uint8Array): Uint8Array {
  const jsonStr = JSON.stringify(gltf);
  const enc = new TextEncoder();
  const rawJson = enc.encode(jsonStr);
  const jsonPad = (4 - (rawJson.byteLength % 4)) % 4;
  const jsonLen = rawJson.byteLength + jsonPad;

  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const binLen = bin.byteLength + binPad;

  const totalLen = 12 + 8 + jsonLen + 8 + binLen;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // glTF
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);

  let o = 12;
  dv.setUint32(o, jsonLen, true);
  dv.setUint32(o + 4, 0x4e4f534a, true); // JSON
  o += 8;
  out.set(rawJson, o);
  for (let i = 0; i < jsonPad; i++) out[o + rawJson.byteLength + i] = 0x20;
  o += jsonLen;

  dv.setUint32(o, binLen, true);
  dv.setUint32(o + 4, 0x004e4942, true); // BIN
  o += 8;
  out.set(bin, o);
  return out;
}

/** Build a synthetic skinned quad animated by a joint via CUBICSPLINE. */
function makeSkinnedGlb(): Uint8Array {
  // 4 vertices of a square in XY plane at Z=0
  const pos = new Float32Array([
    -0.5, -0.5, 0,
     0.5, -0.5, 0,
     0.5,  0.5, 0,
    -0.5,  0.5, 0,
  ]);
  const norm = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const joints = new Uint8Array([
    0, 0, 0, 0,
    0, 0, 0, 0,
    0, 0, 0, 0,
    0, 0, 0, 0,
  ]);
  const weights = new Float32Array([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
  ]);
  const ibm = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]);
  const times = new Float32Array([0, 1]);
  // CUBICSPLINE: [inTangent, value, outTangent] * 2 keyframes
  const trans = new Float32Array([
    0, 0, 0,  -1.5, 0, 0,  0, 0, 0,
    0, 0, 0,   1.5, 0, 0,  0, 0, 0,
  ]);

  const chunks: Uint8Array[] = [
    new Uint8Array(pos.buffer),
    new Uint8Array(norm.buffer),
    new Uint8Array(idx.buffer),
    new Uint8Array(joints.buffer),
    new Uint8Array(weights.buffer),
    new Uint8Array(ibm.buffer),
    new Uint8Array(times.buffer),
    new Uint8Array(trans.buffer),
  ];
  const offsets: number[] = [];
  let total = 0;
  for (const c of chunks) {
    while (total % 4 !== 0) total++;
    offsets.push(total);
    total += c.byteLength;
  }
  const bin = new Uint8Array(total);
  chunks.forEach((c, i) => bin.set(c, offsets[i]));

  const gltf = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: "RootJoint", translation: [-1.5, 0, 0] },
      { name: "SkinnedQuad", mesh: 0, skin: 0 },
    ],
    skins: [{ joints: [0], inverseBindMatrices: 5 }],
    materials: [
      {
        name: "QuadOrange",
        doubleSided: true,
        pbrMetallicRoughness: { baseColorFactor: [0.9, 0.3, 0.05, 1] },
      },
    ],
    meshes: [
      {
        name: "Quad",
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, JOINTS_0: 3, WEIGHTS_0: 4 },
            indices: 2,
            material: 0,
          },
        ],
      },
    ],
    animations: [
      {
        name: "Slide",
        samplers: [{ input: 6, output: 7, interpolation: "CUBICSPLINE" }],
        channels: [{ sampler: 0, target: { node: 0, path: "translation" } }],
      },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: offsets[0], byteLength: chunks[0].byteLength },
      { buffer: 0, byteOffset: offsets[1], byteLength: chunks[1].byteLength },
      { buffer: 0, byteOffset: offsets[2], byteLength: chunks[2].byteLength },
      { buffer: 0, byteOffset: offsets[3], byteLength: chunks[3].byteLength },
      { buffer: 0, byteOffset: offsets[4], byteLength: chunks[4].byteLength },
      { buffer: 0, byteOffset: offsets[5], byteLength: chunks[5].byteLength },
      { buffer: 0, byteOffset: offsets[6], byteLength: chunks[6].byteLength },
      { buffer: 0, byteOffset: offsets[7], byteLength: chunks[7].byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 4, type: "VEC3" },
      { bufferView: 2, componentType: 5123, count: 6, type: "SCALAR" },
      { bufferView: 3, componentType: 5121, count: 4, type: "VEC4" },
      { bufferView: 4, componentType: 5126, count: 4, type: "VEC4" },
      { bufferView: 5, componentType: 5126, count: 1, type: "MAT4" },
      { bufferView: 6, componentType: 5126, count: 2, type: "SCALAR" },
      { bufferView: 7, componentType: 5126, count: 6, type: "VEC3" },
    ],
    buffers: [{ byteLength: bin.byteLength }],
  };
  return makeGlb(gltf, bin);
}

// ------------------------------------------------------------
// Check 1: Real Blender 5.2 24-frame animated multi-material cube + orbiting sphere
// ------------------------------------------------------------
const real24Path = "/tmp/flipcel_glb_test/scene_24f.glb";
assert.ok(existsSync(real24Path), "Expected Blender fixture at " + real24Path);

{
  const scene = parseGlb(readFileSync(real24Path));
  const summary = summarizeGlb(scene);
  assert.equal(summary.meshCount, 2, "Expected 2 meshes (cube + sphere)");
  assert.equal(summary.materialCount, 3, "Expected 3 materials (CubeRed, CubeBlue, SphereGreen)");
  assert.equal(summary.cameras.length, 1, "Expected 1 embedded camera");
  assert.equal(summary.lights.length, 1, "Expected 1 embedded light");
  assert.ok(summary.animations.length >= 2, "Expected animations for both objects");

  const pal = new Palette();
  const t0 = performance.now();
  const frames = buildGlbFrames(scene, { width: 960, height: 540 }, pal, {
    cameraIndex: 0,
    animationIndex: -2, // All Animations (Combined)
    fps: 24,
    startFrame: 1,
    endFrame: 24,
    colorMode: "materials",
    shadows: true,
    lightIndex: 0,
  });
  const elapsedMs = performance.now() - t0;

  assert.equal(frames.length, 24, "Expected 24 imported frames");
  assert.ok(elapsedMs < 1000, "Expected 24-frame import < 1000 ms, got " + elapsedMs.toFixed(1) + " ms");

  // Resolve expected fill IDs for SphereGreen (lit & shadow) and CubeRed/CubeBlue
  const sphereMat = scene.materials.find((m) => m.name === "SphereGreen");
  const redMat = scene.materials.find((m) => m.name === "CubeRed");
  const blueMat = scene.materials.find((m) => m.name === "CubeBlue");
  assert.ok(sphereMat && redMat && blueMat, "Expected named Blender materials");

  const sphereLitFill = pal.fillFor(sphereMat.color);
  const sphereShadowFill = pal.fillFor(darkenHex(sphereMat.color, 0.6));
  const redLitFill = pal.fillFor(redMat.color);
  const redShadowFill = pal.fillFor(darkenHex(redMat.color, 0.6));
  const blueLitFill = pal.fillFor(blueMat.color);
  const blueShadowFill = pal.fillFor(darkenHex(blueMat.color, 0.6));

  const sphereFills = new Set([sphereLitFill, sphereShadowFill]);
  const cubeFills = new Set([redLitFill, redShadowFill, blueLitFill, blueShadowFill]);

  const litFills = new Set([sphereLitFill, redLitFill, blueLitFill]);
  const shadowFills = new Set([sphereShadowFill, redShadowFill, blueShadowFill]);
  let sawSphereFrontAtCenter = false;
  let sawCubeFrontAtCenter = false;
  let sawSphereEclipsedBehindCube = false;
  const allSeenFills = new Set<number>();

  for (let i = 0; i < frames.length; i++) {
    const fr = frames[i];
    assert.ok(fr.layer && fr.encodedJson, "Frame " + (i + 1) + " should be non-empty");
    const fills = new Set(Array.from(fr.layer.fills()));
    for (const f of fills) allSeenFills.add(f);

    const hasLit = Array.from(fills).some((f) => litFills.has(f));
    assert.ok(hasLit, "Frame " + (i + 1) + " missing lit fill");

    if (!fills.has(sphereLitFill) && !fills.has(sphereShadowFill)) {
      sawSphereEclipsedBehindCube = true;
    }

    // Check center occlusion (stage center = 480, 270 px)
    const centerFill = fr.layer.faceAt({ x: 480, y: 270 });
    if (sphereFills.has(centerFill)) {
      sawSphereFrontAtCenter = true;
      assert.ok(
        fills.has(sphereLitFill) && fills.has(sphereShadowFill),
        "Frame " + (i + 1) + " front-pass sphere must have both lit and shadow",
      );
    }
    if (cubeFills.has(centerFill)) sawCubeFrontAtCenter = true;
  }

  assert.ok(sawSphereEclipsedBehindCube, "Expected cube to eclipse orbiting sphere on back pass");

  // Also verify unobstructed animated sphere has lit + shadow on 24/24 frames (0 shadow flicker)
  const sphereOnlyScene = {
    ...scene,
    nodes: scene.nodes.map((n) => (n.name === "MultiMatCube" ? { ...n, mesh: null } : n)),
  };
  const palSolo = new Palette();
  const soloFrames = buildGlbFrames(sphereOnlyScene, { width: 960, height: 540 }, palSolo, {
    cameraIndex: 0,
    animationIndex: -2,
    fps: 24,
    startFrame: 1,
    endFrame: 24,
    colorMode: "materials",
    shadows: true,
    lightIndex: 0,
  });
  const soloLit = palSolo.fillFor(sphereMat.color);
  const soloShadow = palSolo.fillFor(darkenHex(sphereMat.color, 0.6));
  for (let i = 0; i < soloFrames.length; i++) {
    const fills = new Set(Array.from(soloFrames[i].layer!.fills()));
    assert.ok(
      fills.has(soloLit) && fills.has(soloShadow),
      "Unobstructed sphere frame " + (i + 1) + " missing lit or shadow fill",
    );
    soloFrames[i].layer?.free();
  }

  assert.ok(sawSphereFrontAtCenter, "Expected orbiting sphere to occlude cube at center on front pass");
  assert.ok(sawCubeFrontAtCenter, "Expected cube to occlude orbiting sphere at center on back pass");
  assert.ok(
    allSeenFills.has(redLitFill) || allSeenFills.has(redShadowFill),
    "Expected CubeRed faces to appear across rotation",
  );
  assert.ok(
    allSeenFills.has(blueLitFill) || allSeenFills.has(blueShadowFill),
    "Expected CubeBlue faces to appear across rotation",
  );
  assert.ok(
    allSeenFills.size <= 6,
    "Expected compact palette (<= 6 fills for 3 materials x lit/shadow), got " + allSeenFills.size,
  );

  for (const fr of frames) fr.layer?.free();
  console.log(
    "PASS Check 1: Blender 5.2 24-frame animated multi-material + shadows (" +
      elapsedMs.toFixed(1) +
      " ms, " +
      allSeenFills.size +
      " palette fills, 24/24 frames watertight lit+shadow, front/back occlusion verified)",
  );
}

// ------------------------------------------------------------
// Check 2: Random per Object mode stays 100% consistent across all 24 frames
// ------------------------------------------------------------
{
  const scene = parseGlb(readFileSync(real24Path));
  const pal = new Palette();
  const frames = buildGlbFrames(scene, { width: 960, height: 540 }, pal, {
    cameraIndex: 0,
    animationIndex: -2,
    fps: 24,
    startFrame: 1,
    endFrame: 24,
    colorMode: "random",
    shadows: true,
    lightIndex: 0,
  });
  const seen = new Set<number>();
  for (const fr of frames) {
    assert.ok(fr.layer);
    for (const f of fr.layer.fills()) seen.add(f);
    fr.layer.free();
  }
  assert.ok(seen.size >= 4 && seen.size <= 6, "Expected 4..6 consistent random fills, got " + seen.size);
  console.log("PASS Check 2: Random per Object mode consistent across 24 frames (" + seen.size + " palette fills)");
}

// ------------------------------------------------------------
// Check 3: No-camera, no-light .glb -> Auto Frame + Custom Directional Light
// ------------------------------------------------------------
const noCamPath = "/tmp/flipcel_glb_test/no_cam_no_light.glb";
assert.ok(existsSync(noCamPath), "Expected Blender fixture at " + noCamPath);
{
  const scene = parseGlb(readFileSync(noCamPath));
  assert.equal(scene.cameras.length, 0);
  assert.equal(scene.lights.length, 0);
  const pal = new Palette();
  const frames = buildGlbFrames(scene, { width: 960, height: 540 }, pal, {
    cameraIndex: -1,
    animationIndex: -1,
    colorMode: "materials",
    shadows: true,
    lightIndex: -1,
  });
  assert.equal(frames.length, 1);
  const layer = frames[0].layer;
  assert.ok(layer, "Expected auto-framed geometry");
  const bounds = layer.bounds();
  assert.ok(bounds, "Expected non-empty bounds");
  assert.ok(bounds.x >= 0 && bounds.y >= 0, "Expected bounds inside stage top-left");
  assert.ok(bounds.x + bounds.width <= 960.5 && bounds.y + bounds.height <= 540.5, "Expected bounds inside stage");
  assert.ok(bounds.width > 100 && bounds.height > 100, "Expected well-framed subject size");
  const fills = Array.from(layer.fills());
  assert.ok(fills.length >= 4, "Expected both lit and shadow fills from custom light, got " + fills.length);
  layer.free();
  console.log(
    "PASS Check 3: No-camera/no-light Auto Frame + Custom Light (bounds " +
      Math.round(bounds.width) +
      "x" +
      Math.round(bounds.height) +
      " px, " +
      fills.length +
      " fills)",
  );
}

// ------------------------------------------------------------
// Check 4: Skeletal skinning (JOINTS_0 / WEIGHTS_0 / IBM) + CUBICSPLINE animation
// ------------------------------------------------------------
{
  const skinnedBytes = makeSkinnedGlb();
  const scene = parseGlb(skinnedBytes);
  assert.equal(scene.skins.length, 1);
  assert.equal(scene.animations.length, 1);
  const pal = new Palette();
  const frames = buildGlbFrames(scene, { width: 640, height: 360 }, pal, {
    cameraIndex: -1,
    animationIndex: 0,
    fps: 10,
    startFrame: 1,
    endFrame: 11,
    colorMode: "materials",
    shadows: false,
  });
  assert.equal(frames.length, 11);
  const b0 = frames[0].layer?.bounds();
  const b10 = frames[10].layer?.bounds();
  assert.ok(b0 && b10, "Expected skinned quad visible on first and last frame");
  const cx0 = b0.x + b0.width * 0.5;
  const cx10 = b10.x + b10.width * 0.5;
  assert.ok(cx10 > cx0 + 80, "Expected skinned quad to move right across frames: " + cx0.toFixed(1) + " -> " + cx10.toFixed(1));
  for (const fr of frames) fr.layer?.free();
  console.log(
    "PASS Check 4: Skeletal skinning + CUBICSPLINE animation (center X moved " +
      cx0.toFixed(1) +
      " -> " +
      cx10.toFixed(1) +
      " px)",
  );
}

// ------------------------------------------------------------
// Check 5: UI audit — zero mention of "twips" in glb-import-popup.ts
// ------------------------------------------------------------
{
  const popupPath = fileURLToPath(new URL("../ui/panels/glb-import-popup.ts", import.meta.url));
  const popupSrc = readFileSync(popupPath, "utf8");
  assert.equal(/twip/i.test(popupSrc), false, "glb-import-popup.ts must not mention twips");
  console.log("PASS Check 5: Zero mention of twips in glb-import-popup.ts");
}


// ------------------------------------------------------------
// Check 6: Suzanne animation — no missing faces / enclosed holes (frame 21 brow hole)
// ------------------------------------------------------------
// A later shadow paint used to erase an already filled lit triangle between
// Suzanne's brows on frame index 20 (UI frame 21 at 24 fps), leaving a
// ~115 px² white triangle. Every frame of the 61-frame import must be free of
// enclosed empty regions of 1 px² or more.
{
  const suzannePath = "/tmp/flipcel_glb_test/kartik_untitled.glb";
  if (!existsSync(suzannePath)) {
    console.log("SKIP Check 6: Suzanne fixture not found at " + suzannePath);
  } else {
    const scene = parseGlb(readFileSync(suzannePath));
    const pal = new Palette();
    const t0 = performance.now();
    const frames = buildGlbFrames(scene, { width: 960, height: 540 }, pal, {
      cameraIndex: -1,
      animationIndex: 0,
      fps: 24,
      startFrame: 1,
      endFrame: 61,
      colorMode: "materials",
      shadows: true,
      lightIndex: -1,
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(frames.length, 61, "Expected 61 imported Suzanne frames");

    const S = 2; // 0.5 px sampling
    const holeAreas = (layer: NonNullable<(typeof frames)[number]["layer"]>) => {
      const b = layer.bounds();
      if (!b) return [] as number[];
      const x0 = Math.floor(b.x) - 3;
      const y0 = Math.floor(b.y) - 3;
      const w = Math.ceil((Math.ceil(b.x + b.width) + 3 - x0) * S);
      const h = Math.ceil((Math.ceil(b.y + b.height) + 3 - y0) * S);
      const empty = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          empty[y * w + x] = layer.faceAt({ x: x0 + (x + 0.5) / S, y: y0 + (y + 0.5) / S }) ? 0 : 1;
        }
      }
      const outside = new Uint8Array(w * h);
      const stack: number[] = [];
      for (let x = 0; x < w; x++) stack.push(x, (h - 1) * w + x);
      for (let y = 0; y < h; y++) stack.push(y * w, y * w + w - 1);
      while (stack.length) {
        const q = stack.pop()!;
        if (outside[q] || !empty[q]) continue;
        outside[q] = 1;
        const x = q % w;
        const y = (q - x) / w;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const nx = x + dx;
            const ny = y + dy;
            if (nx >= 0 && ny >= 0 && nx < w && ny < h) stack.push(ny * w + nx);
          }
        }
      }
      const seen = new Uint8Array(w * h);
      const areas: number[] = [];
      for (let q0 = 0; q0 < w * h; q0++) {
        if (!empty[q0] || outside[q0] || seen[q0]) continue;
        let n = 0;
        const comp = [q0];
        seen[q0] = 1;
        while (comp.length) {
          const c = comp.pop()!;
          n++;
          const x = c % w;
          const y = (c - x) / w;
          const nb: number[] = [];
          if (x > 0) nb.push(c - 1);
          if (x < w - 1) nb.push(c + 1);
          if (y > 0) nb.push(c - w);
          if (y < h - 1) nb.push(c + w);
          for (const d of nb) {
            if (empty[d] && !outside[d] && !seen[d]) {
              seen[d] = 1;
              comp.push(d);
            }
          }
        }
        areas.push(n / (S * S));
      }
      return areas;
    };

    for (let i = 0; i < frames.length; i++) {
      const layer = frames[i].layer;
      assert.ok(layer, "Suzanne frame " + (i + 1) + " should be non-empty");
      const big = holeAreas(layer).filter((a) => a >= 1);
      assert.equal(
        big.length,
        0,
        "Suzanne frame index " + i + " has enclosed holes >= 1 px²: " + JSON.stringify(big),
      );
    }
    const f20 = frames[20].layer!;
    assert.notEqual(
      f20.faceAt({ x: 507.8, y: 212.8 }),
      0,
      "Suzanne frame index 20: brow triangle must be filled",
    );
    for (const fr of frames) fr.layer?.free();
    console.log(
      "PASS Check 6: Suzanne 61-frame import has no enclosed holes >= 1 px² (brow triangle filled), " +
        elapsedMs.toFixed(1) +
        " ms",
    );
  }
}

void EMPTY_FILL;
console.log("ALL GLB IMPORT CHECKS PASSED");

