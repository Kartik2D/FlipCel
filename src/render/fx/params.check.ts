/**
 * Layer FX checks: GLSL uniform parsing, stage-UV matrix round-trip, and v4
 * persistence compatibility.
 * Run with `npm run check:fx`.
 */
import assert from "node:assert/strict";
import { BUILTIN_SHADERS, computeFxWorldPadding, expandBuiltinPasses } from "./builtins";
import {
  computeStageUvMatrices,
  shaderTimeDependencies,
  shaderUsesBackdrop,
} from "./fx-processor";
import { hexToRgb, parseShaderParams, resolveParams, rgbToHex } from "./params";
import { parseSerializedDocument } from "../../document/persistence";
import type { Affine } from "../../vector/kernel";

let failures = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name} — ${err instanceof Error ? err.message : String(err)}`);
  }
}

function mulMat3(a: Float32Array, b: Float32Array): Float32Array {
  // Column-major 3x3 multiply: out = a * b
  const out = new Float32Array(9);
  for (let col = 0; col < 3; col++) {
    for (let row = 0; row < 3; row++) {
      out[col * 3 + row] =
        a[0 * 3 + row]! * b[col * 3 + 0]! +
        a[1 * 3 + row]! * b[col * 3 + 1]! +
        a[2 * 3 + row]! * b[col * 3 + 2]!;
    }
  }
  return out;
}

function applyMat3(m: Float32Array, x: number, y: number): [number, number] {
  return [
    m[0]! * x + m[3]! * y + m[6]!,
    m[1]! * x + m[4]! * y + m[7]!,
  ];
}

check("parseShaderParams extracts float, vec2, color, vec3, bool and skips reserved", () => {
  const code = `
    uniform sampler2D u_tex;
    uniform float u_time;
    uniform vec2 u_resolution;
    /* uniform float u_commented_out; */
    uniform float u_amount; // default=0.35 min=-1 max=2 step=0.05 label="Strength"
    uniform vec2 u_center;  // default=0.25,0.75 min=0 max=1
    uniform vec3 u_glow_color; // default=1,0.5,0
    uniform vec3 u_axis;    // default=0,1,0 min=-5 max=5
    uniform float u_mode;   // default=1 options="Outside,Inside,Center" label="Placement"
    uniform bool u_invert;  // default=true
    uniform float plain;
  `;
  const specs = parseShaderParams(code);
  assert.deepEqual(
    specs.map((s) => [s.name, s.type, s.label]),
    [
      ["u_amount", "float", "Strength"],
      ["u_center", "vec2", "Center"],
      ["u_glow_color", "color", "Glow Color"],
      ["u_axis", "vec3", "Axis"],
      ["u_mode", "float", "Placement"],
      ["u_invert", "bool", "Invert"],
      ["plain", "float", "Plain"],
    ],
  );
  assert.equal(specs[0]!.default, 0.35);
  assert.equal(specs[0]!.min, -1);
  assert.equal(specs[0]!.max, 2);
  assert.equal(specs[0]!.step, 0.05);
  assert.deepEqual(specs[1]!.default, [0.25, 0.75]);
  assert.deepEqual(specs[2]!.default, [1, 0.5, 0]);
  assert.deepEqual(specs[4]!.options, ["Outside", "Inside", "Center"]);
  assert.equal(specs[4]!.default, 1);
  assert.equal(specs[4]!.min, 0);
  assert.equal(specs[4]!.max, 2);
  assert.equal(specs[5]!.default, 1);
  assert.equal(specs[6]!.default, 0.5);

  const resolved = resolveParams(specs, {
    u_amount: 99,
    u_axis: [-10, 3.5, 2],
    u_glow_color: [-1, 2, 0.5],
    u_mode: 1.7,
    u_invert: 0,
  });
  assert.equal(resolved.u_amount, 2);
  assert.deepEqual(resolved.u_axis, [-5, 3.5, 2]);
  assert.deepEqual(resolved.u_glow_color, [0, 1, 0.5]);
  assert.equal(resolved.u_mode, 2);
  assert.equal(resolved.u_invert, 0);
  assert.deepEqual(resolved.u_center, [0.25, 0.75]);
});

check("all built-in shaders declare parseable params", () => {
  const byId = new Map(BUILTIN_SHADERS.map((s) => [s.id, parseShaderParams(s.code)]));
  assert.deepEqual(byId.get("opacity")?.map((s) => s.name), ["u_opacity"]);
  assert.deepEqual(byId.get("blur")?.map((s) => s.name), ["u_radius", "u_angle", "u_roundness"]);
  assert.equal(byId.get("wiggle"), undefined);
  assert.equal(byId.get("ripple"), undefined);
  assert.deepEqual(byId.get("shine")?.map((s) => s.name), ["u_angle", "u_width", "u_speed", "u_intensity", "u_color"]);
  assert.equal(byId.get("shine")?.[4]?.type, "color");
  assert.deepEqual(byId.get("shadow")?.map((s) => s.name), [
    "u_angle",
    "u_distance",
    "u_blur",
    "u_spread",
    "u_opacity",
    "u_color",
  ]);
  assert.equal(byId.get("shadow")?.[5]?.type, "color");
  assert.deepEqual(byId.get("line-boil")?.map((s) => s.name), ["u_strength", "u_scale", "u_hold"]);
  assert.deepEqual(byId.get("pixelate")?.map((s) => s.name), ["u_pixel_size"]);
  assert.deepEqual(byId.get("outline")?.map((s) => s.name), [
    "u_width",
    "u_color",
    "u_opacity",
    "u_softness",
    "u_placement",
    "u_knockout",
  ]);
  assert.deepEqual(byId.get("outline")?.[4]?.options, ["Outside", "Inside", "Center"]);
  assert.deepEqual(byId.get("fire")?.map((s) => s.name), [
    "u_height",
    "u_intensity",
    "u_speed",
    "u_scale",
    "u_stylize",
    "u_hold",
    "u_core_color",
    "u_outer_color",
    "u_mode",
  ]);
  assert.deepEqual(byId.get("fire")?.[8]?.options, ["Engulf", "Behind", "Fire Only"]);
  assert.deepEqual(byId.get("liquid-glass")?.map((s) => s.name), [
    "u_bevel",
    "u_refraction",
    "u_dispersion",
    "u_frost",
    "u_highlight",
    "u_angle",
    "u_tint",
    "u_opacity",
  ]);
  assert.deepEqual(byId.get("glow")?.map((s) => s.name), [
    "u_radius",
    "u_intensity",
    "u_spread",
    "u_color",
    "u_tint_amount",
  ]);
  assert.deepEqual(byId.get("color-adjust")?.map((s) => s.name), [
    "u_hue",
    "u_saturation",
    "u_brightness",
    "u_contrast",
    "u_tint",
    "u_tint_amount",
  ]);
  assert.deepEqual(byId.get("chromatic-aberration")?.map((s) => s.name), [
    "u_distance",
    "u_angle",
    "u_intensity",
  ]);
  assert.deepEqual(byId.get("halftone")?.map((s) => s.name), [
    "u_scale",
    "u_angle",
    "u_contrast",
    "u_mix",
  ]);
});

check("rgbToHex and hexToRgb round-trip", () => {
  const hex = rgbToHex([1, 0.5, 0]);
  assert.equal(hex, "#ff8000");
  const rgb = hexToRgb(hex);
  assert.ok(Math.abs(rgb[0] - 1) < 0.01);
  assert.ok(Math.abs(rgb[1] - 0.5) < 0.01);
  assert.ok(Math.abs(rgb[2] - 0) < 0.01);
});

check("computeStageUvMatrices is exact inverse across pan, zoom, rotation, and DPR", () => {
  const angles = [0, 0.42, -1.17, Math.PI / 2];
  for (const ang of angles) {
    const scale = 2.35;
    const cos = Math.cos(ang) * scale;
    const sin = Math.sin(ang) * scale;
    const view: Affine = [cos, sin, -sin, cos, 312.5, -88.25];
    const { uvToStage, stageToUv } = computeStageUvMatrices(view, 1920, 1080, 1280, 720);
    const prod = mulMat3(uvToStage, stageToUv);
    const expected = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    for (let i = 0; i < 9; i++) {
      assert.ok(Math.abs(prod[i]! - expected[i]!) < 1e-5, `index ${i}: ${prod[i]} != ${expected[i]}`);
    }
  }

  // Identity export mapping (top-down UV): stage (0,0) -> UV (0,0); stage (1,1) -> UV (1,1).
  const id = computeStageUvMatrices([1, 0, 0, 1, 0, 0], 1280, 720, 1280, 720);
  const topLeft = applyMat3(id.stageToUv, 0, 0);
  const bottomRight = applyMat3(id.stageToUv, 1, 1);
  assert.ok(Math.abs(topLeft[0] - 0) < 1e-6 && Math.abs(topLeft[1] - 0) < 1e-6);
  assert.ok(Math.abs(bottomRight[0] - 1) < 1e-6 && Math.abs(bottomRight[1] - 1) < 1e-6);

  // Tight-crop world-space mapping: rect at (320, 180) with scale=2, 256x192 px -> stage [0.25..0.35, 0.25..0.3833].
  const scale = 2;
  const rx = 320;
  const ry = 180;
  const pw = 256;
  const ph = 192;
  const crop = computeStageUvMatrices([scale, 0, 0, scale, -rx * scale, -ry * scale], pw, ph, 1280, 720);
  const st0 = applyMat3(crop.uvToStage, 0, 0);
  const st1 = applyMat3(crop.uvToStage, 1, 1);
  assert.ok(Math.abs(st0[0] - rx / 1280) < 1e-6 && Math.abs(st0[1] - ry / 720) < 1e-6);
  assert.ok(Math.abs(st1[0] - (rx + pw / scale) / 1280) < 1e-6);
  assert.ok(Math.abs(st1[1] - (ry + ph / scale) / 720) < 1e-6);
});

check("computeFxWorldPadding computes directional built-in pads and flags custom shaders", () => {
  const staticPad = computeFxWorldPadding(
    [{ id: "1", shaderId: "opacity", enabled: true, params: { u_opacity: 0.5 } }],
    1280,
    720,
  );
  assert.deepEqual(staticPad, { left: 0, top: 0, right: 0, bottom: 0, hasCustom: false });

  const shadowPad = computeFxWorldPadding(
    [{ id: "2", shaderId: "shadow", enabled: true, params: { u_angle: 0, u_distance: 20, u_blur: 6 } }],
    1280,
    720,
  );
  assert.equal(shadowPad.hasCustom, false);
  assert.equal(shadowPad.left, 8);
  assert.equal(shadowPad.right, 28);
  assert.equal(shadowPad.top, 8);
  assert.equal(shadowPad.bottom, 8);

  const blurPasses = expandBuiltinPasses("blur", {});
  assert.equal(blurPasses?.length, 2);
  assert.equal(blurPasses?.some((p) => p.code.includes("0.78539816")), false);
  assert.equal(expandBuiltinPasses("blur", { u_radius: 0 })?.length, 0);
  assert.equal(expandBuiltinPasses("blur", { u_roundness: 0 })?.length, 1);
  const softShadow = expandBuiltinPasses("shadow", {});
  assert.equal(softShadow?.length, 2);
  assert.equal(softShadow?.[1]?.samplePrevInput, true);
  assert.equal(softShadow?.[1]?.code.includes("u_src"), true);
  assert.equal(expandBuiltinPasses("shadow", { u_blur: 0 })?.length, 1);
  assert.equal(expandBuiltinPasses("wiggle", {}), null);

  const glowPasses = expandBuiltinPasses("glow", {});
  assert.equal(glowPasses?.length, 2);
  assert.equal(glowPasses?.[1]?.samplePrevInput, true);
  assert.equal(expandBuiltinPasses("glow", { u_intensity: 0 })?.length, 0);

  const firePasses = expandBuiltinPasses("fire", {});
  assert.equal(firePasses?.length, 3);
  assert.equal(firePasses?.[0]?.holdSource, true);
  assert.equal(firePasses?.[2]?.sampleSource, true);
  assert.equal(expandBuiltinPasses("fire", { u_intensity: 0 })?.length, 0);

  const glassPasses = expandBuiltinPasses("liquid-glass", {});
  assert.equal(glassPasses?.length, 3);
  assert.equal(glassPasses?.[0]?.holdSource, true);
  assert.equal(glassPasses?.[2]?.sampleSource, true);

  const glassPad = computeFxWorldPadding(
    [{ id: "g1", shaderId: "liquid-glass", enabled: true, params: { u_bevel: 20 } }],
    1280,
    720,
  );
  assert.deepEqual(glassPad, { left: 22, top: 22, right: 22, bottom: 22, hasCustom: false });

  const outlineOutside = computeFxWorldPadding(
    [{ id: "o1", shaderId: "outline", enabled: true, params: { u_width: 10, u_placement: 0 } }],
    1280,
    720,
  );
  assert.deepEqual(outlineOutside, { left: 12, top: 12, right: 12, bottom: 12, hasCustom: false });

  const outlineInside = computeFxWorldPadding(
    [{ id: "o2", shaderId: "outline", enabled: true, params: { u_width: 10, u_placement: 1 } }],
    1280,
    720,
  );
  assert.deepEqual(outlineInside, { left: 0, top: 0, right: 0, bottom: 0, hasCustom: false });

  const outlineCenter = computeFxWorldPadding(
    [{ id: "o3", shaderId: "outline", enabled: true, params: { u_width: 10, u_placement: 2 } }],
    1280,
    720,
  );
  assert.deepEqual(outlineCenter, { left: 7, top: 7, right: 7, bottom: 7, hasCustom: false });

  const firePad = computeFxWorldPadding(
    [{ id: "f1", shaderId: "fire", enabled: true, params: { u_height: 50 } }],
    1280,
    720,
  );
  assert.equal(firePad.hasCustom, false);
  assert.ok(firePad.top >= 66 && firePad.left >= 30 && firePad.bottom >= 12);

  const caPad = computeFxWorldPadding(
    [{ id: "ca1", shaderId: "chromatic-aberration", enabled: true, params: { u_distance: 10, u_angle: 0 } }],
    1280,
    720,
  );
  assert.deepEqual(caPad, { left: 12, top: 2, right: 12, bottom: 2, hasCustom: false });

  const customPad = computeFxWorldPadding(
    [{ id: "3", shaderId: "custom-1", enabled: true, params: {} }],
    1280,
    720,
  );
  assert.equal(customPad.hasCustom, true);
  assert.ok(customPad.left >= 64 && customPad.right >= 64);
});

check("shaderTimeDependencies identifies static vs time/frame-driven shaders", () => {
  const byId = new Map(BUILTIN_SHADERS.map((s) => [s.id, shaderTimeDependencies(s.code)]));
  assert.deepEqual(byId.get("opacity"), { usesTime: false, usesFrame: false });
  assert.deepEqual(byId.get("blur"), { usesTime: false, usesFrame: false });
  assert.deepEqual(byId.get("shadow"), { usesTime: false, usesFrame: false });
  assert.deepEqual(byId.get("pixelate"), { usesTime: false, usesFrame: false });
  assert.deepEqual(byId.get("shine"), { usesTime: true, usesFrame: false });
  assert.deepEqual(byId.get("line-boil"), { usesTime: false, usesFrame: true });
  assert.deepEqual(byId.get("fire"), { usesTime: true, usesFrame: true });
  assert.deepEqual(byId.get("liquid-glass"), { usesTime: false, usesFrame: false });
  assert.equal(shaderUsesBackdrop(BUILTIN_SHADERS.find((s) => s.id === "liquid-glass")!.code), true);
  assert.equal(shaderUsesBackdrop(BUILTIN_SHADERS.find((s) => s.id === "blur")!.code), false);
  assert.equal(
    shaderUsesBackdrop("// u_backdrop sampleBackdrop\nvec4 effect(vec2 uv){return texture(u_tex,uv);}"),
    false,
  );
  const glassExpanded = expandBuiltinPasses("liquid-glass", {});
  assert.equal(glassExpanded?.some((p) => shaderUsesBackdrop(p.code)), true);
  assert.deepEqual(byId.get("outline"), { usesTime: false, usesFrame: false });
  assert.deepEqual(byId.get("glow"), { usesTime: false, usesFrame: false });
  assert.deepEqual(byId.get("color-adjust"), { usesTime: false, usesFrame: false });
  assert.deepEqual(byId.get("chromatic-aberration"), { usesTime: false, usesFrame: false });
  assert.deepEqual(byId.get("halftone"), { usesTime: false, usesFrame: false });
  assert.deepEqual(
    shaderTimeDependencies("// u_time u_frame\n/* u_time */\nvec4 effect(vec2 uv){return texture(u_tex,uv);}"),
    { usesTime: false, usesFrame: false },
  );
});

check("parseSerializedDocument preserves fx + custom shaders and remains v4-compatible", () => {
  const legacy = parseSerializedDocument({
    version: 4,
    stage: { width: 1280, height: 720, color: "#ffffff" },
    frameRate: 12,
    duration: 24,
    palette: [],
    content: { "": "" },
    tracks: [{ id: "l1", name: "Layer 1", visible: true, locked: false, keyframes: [] }],
  });
  assert.equal(legacy.shaders, undefined);
  assert.equal(legacy.tracks[0]!.fx, undefined);

  const withFx = parseSerializedDocument({
    version: 4,
    stage: { width: 1280, height: 720, color: "#ffffff" },
    frameRate: 12,
    duration: 24,
    palette: [],
    content: { "": "" },
    shaders: {
      "s1": { id: "s1", name: "Invert", code: "vec4 effect(vec2 uv) { return texture(u_tex, uv); }" },
    },
    tracks: [
      {
        id: "l1",
        name: "Layer 1",
        visible: true,
        locked: false,
        fx: [
          { id: "fx1", shaderId: "opacity", enabled: true, params: { u_opacity: 0.6 } },
          { id: "fx2", shaderId: "s1", enabled: false, params: { u_vec: [0.2, 0.8] } },
        ],
        keyframes: [],
      },
      {
        id: "a1",
        name: "Audio",
        kind: "audio",
        visible: true,
        locked: false,
        fx: [{ id: "bad", shaderId: "opacity", enabled: true, params: {} }],
        keyframes: [],
      },
    ],
  });
  assert.equal(withFx.shaders?.s1?.name, "Invert");
  assert.equal(withFx.tracks[0]!.fx?.length, 2);
  assert.equal(withFx.tracks[0]!.fx?.[0]?.params.u_opacity, 0.6);
  assert.equal(withFx.tracks[0]!.fx?.[1]?.enabled, false);
  assert.equal(withFx.tracks[1]!.fx, undefined);
});

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("all fx checks passed");
