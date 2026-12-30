/**
 * Built-in per-layer GLSL fragment shaders and custom shader starter template.
 *
 * Every shader runs with a prepended WebGL2 header providing:
 *   - u_tex (premultiplied RGBA sampler2D)
 *   - u_resolution (vec2 surface pixel size)
 *   - u_time (float timeline seconds = frame / fps)
 *   - u_frame (float timeline frame index)
 *   - u_stage_size (vec2 stage width, height in world px)
 *   - stageUV(uv) -> camera-invariant [0..1] stage coordinate
 *   - sampleStage(stUv) -> sample u_tex at a stage coordinate (transparent outside bounds)
 */
import type { BuiltinShaderDef, LayerFxEntry, LayerFxParamValue } from "./types";

/** 33-tap gaussian. Outermost tap sits at 3 sigma, so `radius` is the visible extent. */
const GAUSS_LIB = `vec4 blurAxis(vec2 uv, vec2 axis, float radius) {
  if (radius < 0.15) return sampleTex(u_tex, uv);
  vec2 stepUv = worldPxToUv(axis * (radius / 16.0));
  vec4 acc = vec4(0.0);
  float sum = 0.0;
  for (int i = -16; i <= 16; i++) {
    float x = float(i);
    float w = exp(-0.017578125 * x * x);
    acc += sampleTex(u_tex, uv + stepUv * x) * w;
    sum += w;
  }
  return acc / max(sum, 0.0001);
}`;

const BLUR_UNIFORMS = `uniform float u_radius; // default=8.0 min=0.0 max=80.0 step=0.5 label="Radius"
uniform float u_angle; // default=0.0 min=-180.0 max=180.0 step=1.0 label="Angle"
uniform float u_roundness; // default=1.0 min=0.0 max=1.0 step=0.01 label="Roundness"`;

const SHADOW_BLUR_UNIFORM = `uniform float u_blur; // default=6.0 min=0.0 max=80.0 step=0.5 label="Blur"`;

const SHADOW_UNIFORMS = `uniform float u_angle; // default=45.0 min=-180.0 max=180.0 step=1.0 label="Angle"
uniform float u_distance; // default=17.0 min=0.0 max=200.0 step=1.0 label="Distance"
${SHADOW_BLUR_UNIFORM}
uniform float u_spread; // default=0.0 min=0.0 max=1.0 step=0.01 label="Spread"
uniform float u_opacity; // default=0.5 min=0.0 max=1.0 step=0.01 label="Opacity"
uniform vec3 u_color; // color default=0,0,0 label="Color"`;

const SHADOW_ALPHA = `float shadeAlpha(float a) {
  a = mix(a, smoothstep(0.0, 0.08, a), clamp(u_spread, 0.0, 1.0));
  return clamp(a, 0.0, 1.0) * clamp(u_opacity, 0.0, 1.0);
}

vec4 compositeShadow(vec4 sharp, float a) {
  vec4 shadow = vec4(u_color * a, a);
  return sharp + shadow * (1.0 - sharp.a);
}`;

const BLUR_MAJOR = `${BLUR_UNIFORMS}
${GAUSS_LIB}
vec4 effect(vec2 uv) {
  float ang = radians(u_angle);
  return blurAxis(uv, vec2(cos(ang), sin(ang)), max(u_radius, 0.0));
}`;

const BLUR_MINOR = `${BLUR_UNIFORMS}
${GAUSS_LIB}
vec4 effect(vec2 uv) {
  float ang = radians(u_angle);
  vec2 major = vec2(cos(ang), sin(ang));
  return blurAxis(uv, vec2(-major.y, major.x), max(u_radius, 0.0) * clamp(u_roundness, 0.0, 1.0));
}`;

const SHADOW_BLUR_H = `${SHADOW_BLUR_UNIFORM}
${GAUSS_LIB}
vec4 effect(vec2 uv) {
  return blurAxis(uv, vec2(1.0, 0.0), max(u_blur, 0.0));
}`;

const SHADOW_BLUR_V = `${SHADOW_UNIFORMS}
uniform sampler2D u_src;
${GAUSS_LIB}
${SHADOW_ALPHA}
vec4 effect(vec2 uv) {
  float ang = radians(u_angle);
  vec2 off = worldPxToUv(vec2(cos(ang), sin(ang)) * u_distance);
  float a = shadeAlpha(blurAxis(uv - off, vec2(0.0, 1.0), max(u_blur, 0.0)).a);
  return compositeShadow(texture(u_src, uv), a);
}`;

const SHADOW_HARD = `${SHADOW_UNIFORMS}
${SHADOW_ALPHA}
vec4 effect(vec2 uv) {
  float ang = radians(u_angle);
  vec2 off = worldPxToUv(vec2(cos(ang), sin(ang)) * u_distance);
  return compositeShadow(texture(u_tex, uv), shadeAlpha(sampleTex(u_tex, uv - off).a));
}`;

const GLOW_RADIUS_UNIFORM = `uniform float u_radius; // default=16.0 min=0.0 max=80.0 step=0.5 label="Radius"`;

const GLOW_UNIFORMS = `${GLOW_RADIUS_UNIFORM}
uniform float u_intensity; // default=1.2 min=0.0 max=3.0 step=0.05 label="Intensity"
uniform float u_spread; // default=0.25 min=0.0 max=1.0 step=0.01 label="Spread"
uniform vec3 u_color; // color default=1,0.85,0.4 label="Color"
uniform float u_tint_amount; // default=0.6 min=0.0 max=1.0 step=0.01 label="Tint"`;

const GLOW_COMPOSITE_LIB = `vec4 compositeGlow(vec4 sharp, vec4 blurred) {
  float a = mix(blurred.a, smoothstep(0.0, 0.25, blurred.a), clamp(u_spread, 0.0, 1.0));
  vec3 artCol = blurred.a > 0.001 ? blurred.rgb / blurred.a : u_color;
  vec3 glowColor = mix(artCol, u_color, clamp(u_tint_amount, 0.0, 1.0));
  float strength = clamp(a * max(u_intensity, 0.0), 0.0, 2.0);
  float glowA = clamp(strength, 0.0, 1.0);
  vec3 glowRgb = glowColor * strength;
  float outA = clamp(sharp.a + glowA * (1.0 - sharp.a), 0.0, 1.0);
  vec3 outRgb = sharp.rgb + glowRgb * (1.0 - sharp.rgb * 0.35);
  return vec4(min(outRgb, vec3(outA)), outA);
}`;

const GLOW_BLUR_H = `${GLOW_RADIUS_UNIFORM}
${GAUSS_LIB}
vec4 effect(vec2 uv) {
  return blurAxis(uv, vec2(1.0, 0.0), max(u_radius, 0.0));
}`;

const GLOW_BLUR_V = `${GLOW_UNIFORMS}
uniform sampler2D u_src;
${GAUSS_LIB}
${GLOW_COMPOSITE_LIB}
vec4 effect(vec2 uv) {
  vec4 blurred = blurAxis(uv, vec2(0.0, 1.0), max(u_radius, 0.0));
  return compositeGlow(texture(u_src, uv), blurred);
}`;

const FIRE_UNIFORMS = `uniform float u_height; // default=64.0 min=8.0 max=180.0 step=1.0 label="Height"
uniform float u_intensity; // default=1.15 min=0.0 max=2.5 step=0.05 label="Intensity"
uniform float u_speed; // default=1.8 min=0.0 max=5.0 step=0.05 label="Speed"
uniform float u_scale; // default=28.0 min=6.0 max=90.0 step=1.0 label="Scale"
uniform float u_stylize; // default=0.35 min=0.0 max=1.0 step=0.01 label="Stylize"
uniform float u_hold; // default=1.0 min=1.0 max=8.0 step=1.0 label="Hold Frames"
uniform vec3 u_core_color; // color default=1,0.96,0.65 label="Core Color"
uniform vec3 u_outer_color; // color default=1,0.26,0.03 label="Outer Color"
uniform float u_mode; // default=0 options="Engulf,Behind,Fire Only" label="Mode"`;

const FIRE_NOISE_LIB = `float fireHash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float fireNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = fireHash(i);
  float b = fireHash(i + vec2(1.0, 0.0));
  float c = fireHash(i + vec2(0.0, 1.0));
  float d = fireHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fireFbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  mat2 rot = mat2(0.87758, 0.47942, -0.47942, 0.87758);
  for (int i = 0; i < 4; i++) {
    v += fireNoise(p) * amp;
    p = rot * p * 2.02 + vec2(19.7, 13.4);
    amp *= 0.5;
  }
  return v;
}

float fireTime() {
  float hold = max(1.0, floor(u_hold + 0.5));
  if (hold <= 1.0 || u_frame <= 0.001) return u_time;
  float stepped = floor(u_frame / hold) * hold;
  return u_time * (stepped / u_frame);
}

vec4 shadeFire(vec4 src, float heat, float f, float warpY) {
  float density = (heat * (0.45 + 1.45 * f) - (1.0 - heat) * (0.42 - 0.28 * warpY)) * max(u_intensity, 0.0);
  float styl = clamp(u_stylize, 0.0, 1.0);
  float edge = mix(0.16, 0.025, styl);

  float alpha = smoothstep(0.14, 0.14 + edge, density);
  float mode = floor(u_mode + 0.5);
  if (alpha <= 0.001) return mode > 1.5 ? vec4(0.0) : src;

  float tMid = smoothstep(0.32, 0.32 + mix(0.28, 0.04, styl), density);
  float tHot = smoothstep(0.62, 0.62 + mix(0.28, 0.04, styl), density);
  float tWhite = smoothstep(0.95, 0.95 + mix(0.26, 0.05, styl), density);

  vec3 deepRed = u_outer_color * vec3(0.75, 0.22, 0.12);
  vec3 midGold = mix(u_outer_color, u_core_color, 0.52);
  vec3 whiteHot = mix(u_core_color, vec3(1.0, 1.0, 0.96), 0.55);

  vec3 rgb = mix(deepRed, u_outer_color, smoothstep(0.14, 0.34, density));
  rgb = mix(rgb, midGold, tMid);
  rgb = mix(rgb, u_core_color, tHot);
  rgb = mix(rgb, whiteHot, tWhite);

  vec4 fire = vec4(rgb * alpha, alpha);
  if (mode > 1.5) {
    return fire;
  }
  if (mode > 0.5) {
    return src + fire * (1.0 - src.a);
  }
  // Engulf: luminous over-blend so bright flames lick cleanly over the art.
  float outA = clamp(fire.a + src.a * (1.0 - fire.a), 0.0, 1.0);
  vec3 screenOver = fire.rgb + src.rgb * (1.0 - fire.a * 0.68);
  return vec4(min(screenOver, vec3(outA)), outA);
}`;

const FIRE_SPREAD_H = `uniform float u_height; // default=64.0 min=8.0 max=180.0 step=1.0 label="Height"
${GAUSS_LIB}
vec4 effect(vec2 uv) {
  float r = clamp(u_height * 0.10, 2.0, 12.0);
  return blurAxis(uv, vec2(1.0, 0.0), r);
}`;

const FIRE_RISE_V = `uniform float u_height; // default=64.0 min=8.0 max=180.0 step=1.0 label="Height"
vec4 effect(vec2 uv) {
  float h = max(6.0, u_height);
  float maxHeat = 0.0;
  // Sample below current pixel (+y in stage space) so flames rise upward (-y).
  for (int i = -2; i <= 28; i++) {
    float t = float(i) / 28.0;
    float a = sampleTex(u_tex, uv + worldPxToUv(vec2(0.0, t * h))).a;
    float falloff = t < 0.0 ? exp(t * 16.0) * 0.7 : pow(max(0.0, 1.0 - t), 1.35);
    maxHeat = max(maxHeat, a * falloff);
  }
  return vec4(maxHeat, maxHeat, maxHeat, maxHeat);
}`;

const FIRE_COMPOSITE = `${FIRE_UNIFORMS}
uniform sampler2D u_src;
${FIRE_NOISE_LIB}
vec4 effect(vec2 uv) {
  vec4 src = texture(u_src, uv);
  float t = fireTime() * u_speed;
  vec2 world = stageUV(uv) * u_stage_size;
  float sc = max(4.0, u_scale);
  vec2 p = world / vec2(sc * 0.75, sc * 1.15);

  // Two-stage Inigo Quilez domain warping scrolled upward.
  vec2 q = vec2(
    fireFbm(p + vec2(0.0, t * 1.45)),
    fireFbm(p + vec2(5.2, 1.3 + t * 1.85))
  );
  vec2 r = vec2(
    fireFbm(p + 1.8 * q + vec2(1.7, 9.2 + t * 2.2)),
    fireFbm(p + 1.8 * q + vec2(8.3, 2.8 + t * 1.9))
  );
  float f = fireFbm(p + 1.6 * r + vec2(0.0, t * 1.55));

  float baseHeat = sampleTex(u_tex, uv).a;
  float sway = mix(0.45, 0.12, baseHeat);
  vec2 warpPx = vec2((q.x + r.x - 1.0) * u_height * sway, (r.y - 0.45) * u_height * 0.18);
  float heat = sampleTex(u_tex, uv + worldPxToUv(warpPx)).a;
  return shadeFire(src, heat, f, r.y);
}`;

const LIQUID_GLASS_BEVEL_UNIFORM = `uniform float u_bevel; // default=18.0 min=4.0 max=60.0 step=1.0 label="Bevel"`;

const LIQUID_GLASS_UNIFORMS = `${LIQUID_GLASS_BEVEL_UNIFORM}
uniform float u_refraction; // default=0.85 min=0.0 max=2.5 step=0.05 label="Refraction"
uniform float u_dispersion; // default=0.55 min=0.0 max=1.5 step=0.05 label="Dispersion"
uniform float u_frost; // default=0.18 min=0.0 max=1.0 step=0.01 label="Frost"
uniform float u_highlight; // default=1.0 min=0.0 max=2.0 step=0.05 label="Highlight"
uniform float u_angle; // default=-135.0 min=-180.0 max=180.0 step=1.0 label="Light Angle"
uniform vec3 u_tint; // color default=0.92,0.97,1.0 label="Glass Tint"
uniform float u_opacity; // default=0.22 min=0.0 max=1.0 step=0.01 label="Tint Opacity"`;

const LIQUID_GLASS_LIB = `vec4 sampleBackdropFrosted(vec2 uv, float frostPx) {
  vec4 c = sampleBackdrop(uv);
  if (frostPx < 0.25) return c;
  vec4 acc = c * 0.2;
  float sum = 0.2;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.78539816;
    vec2 dir = vec2(cos(a), sin(a));
    acc += sampleBackdrop(uv + worldPxToUv(dir * frostPx)) * 0.1;
    sum += 0.1;
  }
  return acc / sum;
}

vec4 shadeLiquidGlass(vec2 uv, vec4 src, vec2 grad, float centerField) {
  if (src.a <= 0.001) return vec4(0.0);

  float rim = clamp(1.0 - smoothstep(0.42, 0.99, centerField), 0.0, 1.0);
  vec3 N = normalize(vec3(grad * (2.6 + u_refraction * 3.2), 0.40));

  // Refract and chromatically disperse the already-composited backdrop beneath this layer.
  vec2 baseRefract = worldPxToUv(-N.xy * u_bevel * u_refraction * 1.15);
  vec2 dispOff = worldPxToUv(-N.xy * u_bevel * u_dispersion * 0.24);
  float frostPx = clamp(u_frost, 0.0, 1.0) * 14.0;

  vec4 bR = sampleBackdropFrosted(uv + baseRefract + dispOff, frostPx);
  vec4 bG = sampleBackdropFrosted(uv + baseRefract, frostPx);
  vec4 bB = sampleBackdropFrosted(uv + baseRefract - dispOff, frostPx);
  float bgA = max(bG.a, max(bR.a, bB.a));
  vec3 bgRgb = vec3(
    bR.a > 0.001 ? bR.r / bR.a : 0.0,
    bG.a > 0.001 ? bG.g / bG.a : 0.0,
    bB.a > 0.001 ? bB.b / bB.a : 0.0
  );

  // Blend refracted backdrop with glass tint & layer color.
  vec3 srcRgb = src.rgb / src.a;
  vec3 glassColor = mix(srcRgb, u_tint, 0.5);
  float tintMix = clamp(u_opacity, 0.0, 1.0);
  vec3 body = bgA > 0.001
    ? mix(bgRgb, glassColor, tintMix * (0.65 + 0.35 * rim))
    : glassColor;

  float ang = radians(u_angle);
  vec3 L1 = normalize(vec3(cos(ang), sin(ang), 0.85));
  vec3 L2 = normalize(vec3(-cos(ang), -sin(ang), 0.62));
  vec3 V = vec3(0.0, 0.0, 1.0);
  vec3 H1 = normalize(L1 + V);
  vec3 H2 = normalize(L2 + V);

  float fresnel = pow(clamp(1.0 - N.z, 0.0, 1.0), 1.65);
  float spec1 = pow(max(dot(N, H1), 0.0), 28.0);
  float sheen = pow(max(dot(N, H1), 0.0), 4.5) * 0.22;
  float spec2 = pow(max(dot(N, H2), 0.0), 16.0) * 0.52;
  float rimLight = fresnel * (0.42 + 0.58 * max(dot(N.xy, L1.xy), 0.0));
  float innerShade = max(dot(N, -L1), 0.0) * rim * 0.16;

  // Subtle iridescent caustic tint along the Fresnel rim when dispersion > 0.
  vec3 caustic = vec3(
    0.5 + 0.5 * cos(N.x * 4.2 + 0.0),
    0.5 + 0.5 * cos(N.x * 4.2 + 2.1),
    0.5 + 0.5 * cos(N.x * 4.2 + 4.2)
  );
  float hi = max(u_highlight, 0.0);
  vec3 specCol = mix(vec3(1.0), u_tint, 0.25);
  vec3 rgb = body * (1.0 - innerShade)
    + specCol * ((spec1 * 1.15 + spec2 + sheen + rimLight * 0.72) * hi)
    + caustic * (fresnel * clamp(u_dispersion, 0.0, 1.5) * 0.22 * hi);
  rgb = clamp(rgb, 0.0, 1.0);

  // Replace the unrefracted backdrop cleanly where the glass sits (src.a), while staying
  // translucent over empty transparent exports (bgA == 0).
  float glassA = clamp(max(bgA, clamp(tintMix + fresnel * 0.85 + spec1 * 0.9, 0.0, 1.0)), 0.0, 1.0);
  float outA = src.a * glassA;
  return vec4(rgb * outA, outA);
}`;

const LIQUID_GLASS_BLUR_H = `${LIQUID_GLASS_BEVEL_UNIFORM}
${GAUSS_LIB}
vec4 effect(vec2 uv) {
  return blurAxis(uv, vec2(1.0, 0.0), max(2.0, u_bevel));
}`;

const LIQUID_GLASS_BLUR_V = `${LIQUID_GLASS_BEVEL_UNIFORM}
${GAUSS_LIB}
vec4 effect(vec2 uv) {
  return blurAxis(uv, vec2(0.0, 1.0), max(2.0, u_bevel));
}`;

const LIQUID_GLASS_COMPOSITE = `${LIQUID_GLASS_UNIFORMS}
uniform sampler2D u_src;
${LIQUID_GLASS_LIB}
vec4 effect(vec2 uv) {
  vec4 src = texture(u_src, uv);
  if (src.a <= 0.001) return vec4(0.0);
  float centerField = sampleTex(u_tex, uv).a;
  float eps = max(1.5, u_bevel * 0.14);
  vec2 dx = worldPxToUv(vec2(eps, 0.0));
  vec2 dy = worldPxToUv(vec2(0.0, eps));
  float aL = sampleTex(u_tex, uv - dx).a;
  float aR = sampleTex(u_tex, uv + dx).a;
  float aT = sampleTex(u_tex, uv - dy).a;
  float aB = sampleTex(u_tex, uv + dy).a;
  vec2 grad = vec2(aL - aR, aT - aB);
  return shadeLiquidGlass(uv, src, grad, centerField);
}`;

export interface BuiltinGpuPass {
  code: string;
  /** Sample the texture the previous pass read, so a blur can keep the sharp image. */
  samplePrevInput?: boolean;
  /** Sample the image saved by `holdSource`. */
  sampleSource?: boolean;
  /** Copy this pass's input for a later `sampleSource` pass. */
  holdSource?: boolean;
}

/**
 * Built-ins that run as more than one draw. `null` means "use the shader source".
 * An empty list is an identity (radius 0) and emits no pass.
 */
export function expandBuiltinPasses(
  shaderId: string,
  params: Record<string, LayerFxParamValue>,
): BuiltinGpuPass[] | null {
  if (shaderId === "blur") {
    const radius = paramNum(params.u_radius, 8);
    if (radius < 0.15) return [];
    const passes: BuiltinGpuPass[] = [{ code: BLUR_MAJOR }];
    if (radius * Math.max(0, paramNum(params.u_roundness, 1)) >= 0.15) {
      passes.push({ code: BLUR_MINOR });
    }
    return passes;
  }
  if (shaderId === "shadow") {
    if (paramNum(params.u_blur, 6) < 0.15) return [{ code: SHADOW_HARD }];
    return [{ code: SHADOW_BLUR_H }, { code: SHADOW_BLUR_V, samplePrevInput: true }];
  }
  if (shaderId === "glow") {
    const radius = paramNum(params.u_radius, 16);
    if (radius < 0.15 || paramNum(params.u_intensity, 1.2) <= 0.001) return [];
    return [{ code: GLOW_BLUR_H }, { code: GLOW_BLUR_V, samplePrevInput: true }];
  }
  if (shaderId === "fire") {
    if (paramNum(params.u_intensity, 1.15) <= 0.001) return [];
    return [
      { code: FIRE_SPREAD_H, holdSource: true },
      { code: FIRE_RISE_V },
      { code: FIRE_COMPOSITE, sampleSource: true },
    ];
  }
  if (shaderId === "liquid-glass") {
    return [
      { code: LIQUID_GLASS_BLUR_H, holdSource: true },
      { code: LIQUID_GLASS_BLUR_V },
      { code: LIQUID_GLASS_COMPOSITE, sampleSource: true },
    ];
  }
  return null;
}

export const BUILTIN_SHADERS: readonly BuiltinShaderDef[] = [
  {
    id: "opacity",
    name: "Opacity",
    builtin: true,
    code: `uniform float u_opacity; // default=0.5 min=0.0 max=1.0 step=0.01

vec4 effect(vec2 uv) {
  return texture(u_tex, uv) * clamp(u_opacity, 0.0, 1.0);
}`,
  },
  {
    id: "blur",
    name: "Blur",
    builtin: true,
    // Slider source and the "Duplicate as custom" shader. The live effect runs
    // BLUR_MAJOR then BLUR_MINOR (separable) instead of this single pass.
    code: `${BLUR_UNIFORMS}
${GAUSS_LIB}
vec4 blurDisk(vec2 uv, vec2 major, float radiusMajor, vec2 minor, float radiusMinor) {
  if (radiusMajor < 0.15 && radiusMinor < 0.15) return texture(u_tex, uv);
  vec4 acc = vec4(0.0);
  float sum = 0.0;
  for (int y = -16; y <= 16; y++) {
    float fy = float(y);
    float wy = exp(-0.017578125 * fy * fy);
    for (int x = -16; x <= 16; x++) {
      float fx = float(x);
      float wx = exp(-0.017578125 * fx * fx);
      vec2 p = major * (radiusMajor / 16.0) * fx + minor * (radiusMinor / 16.0) * fy;
      acc += sampleTex(u_tex, uv + worldPxToUv(p)) * wx * wy;
      sum += wx * wy;
    }
  }
  return acc / max(sum, 0.0001);
}

vec4 effect(vec2 uv) {
  float rad = max(u_radius, 0.0);
  float ang = radians(u_angle);
  vec2 major = vec2(cos(ang), sin(ang));
  return blurDisk(uv, major, rad, vec2(-major.y, major.x), rad * clamp(u_roundness, 0.0, 1.0));
}`,
  },
  {
    id: "shine",
    name: "Shine",
    builtin: true,
    code: `uniform float u_angle;     // default=35.0 min=-180.0 max=180.0 step=1.0
uniform float u_width;     // default=0.14 min=0.02 max=0.6 step=0.01
uniform float u_speed;     // default=0.7 min=0.0 max=4.0 step=0.05
uniform float u_intensity; // default=0.75 min=0.0 max=2.0 step=0.05
uniform vec3 u_color;      // color default=1,1,1

vec4 effect(vec2 uv) {
  vec4 col = texture(u_tex, uv);
  if (col.a <= 0.001) return col;
  vec2 st = stageUV(uv) - 0.5;
  float rad = radians(u_angle);
  vec2 dir = vec2(cos(rad), sin(rad));
  float proj = dot(st, dir);
  float pos = fract(u_time * u_speed * 0.5) * 2.4 - 1.2;
  float band = smoothstep(u_width, 0.0, abs(proj - pos));
  vec3 rgb = col.rgb + u_color * (band * u_intensity * col.a);
  return vec4(min(rgb, vec3(col.a)), col.a);
}`,
  },
  {
    id: "shadow",
    name: "Shadow",
    builtin: true,
    code: `${SHADOW_UNIFORMS}
${GAUSS_LIB}
vec4 blurDisk(vec2 uv, float radius) {
  if (radius < 0.15) return texture(u_tex, uv);
  vec4 acc = vec4(0.0);
  float sum = 0.0;
  for (int y = -16; y <= 16; y++) {
    float fy = float(y);
    float wy = exp(-0.017578125 * fy * fy);
    for (int x = -16; x <= 16; x++) {
      float fx = float(x);
      float wx = exp(-0.017578125 * fx * fx);
      acc += sampleTex(u_tex, uv + worldPxToUv(vec2(fx, fy) * (radius / 16.0))) * wx * wy;
      sum += wx * wy;
    }
  }
  return acc / max(sum, 0.0001);
}
${SHADOW_ALPHA}
vec4 effect(vec2 uv) {
  float ang = radians(u_angle);
  vec2 off = worldPxToUv(vec2(cos(ang), sin(ang)) * u_distance);
  return compositeShadow(texture(u_tex, uv), shadeAlpha(blurDisk(uv - off, max(u_blur, 0.0)).a));
}`,
  },
  {
    id: "line-boil",
    name: "Line Boil",
    builtin: true,
    code: `uniform float u_strength; // default=0.004 min=0 max=0.02 step=0.001
uniform float u_scale;    // default=18.0 min=2 max=60 step=1
uniform float u_hold;     // default=2.0 min=1 max=8 step=1

vec2 hash2(vec2 p) {
  p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
  return fract(sin(p) * 43758.5453) * 2.0 - 1.0;
}

vec4 effect(vec2 uv) {
  vec2 st = stageUV(uv);
  float stepF = floor(u_frame / max(1.0, u_hold));
  vec2 cell = floor(st * u_scale);
  vec2 f = smoothstep(0.0, 1.0, fract(st * u_scale));
  vec2 a = hash2(cell + stepF * 13.7);
  vec2 b = hash2(cell + vec2(1.0, 0.0) + stepF * 13.7);
  vec2 c = hash2(cell + vec2(0.0, 1.0) + stepF * 13.7);
  vec2 d = hash2(cell + vec2(1.0, 1.0) + stepF * 13.7);
  vec2 n = mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
  return sampleStage(st + n * u_strength);
}`,
  },
  {
    id: "pixelate",
    name: "Pixelate",
    builtin: true,
    code: `uniform float u_pixel_size; // default=8.0 min=1 max=64 step=1

vec4 effect(vec2 uv) {
  float s = max(1.0, u_pixel_size);
  vec2 st = stageUV(uv);
  vec2 grid = u_stage_size / s;
  vec2 snapped = (floor(st * grid) + 0.5) / grid;
  return sampleStage(snapped);
}`,
  },
  {
    id: "outline",
    name: "Outline",
    builtin: true,
    code: `uniform float u_width; // default=4.0 min=0.0 max=40.0 step=0.5 label="Width"
uniform vec3 u_color; // color default=0,0,0 label="Color"
uniform float u_opacity; // default=1.0 min=0.0 max=1.0 step=0.01 label="Opacity"
uniform float u_softness; // default=0.15 min=0.0 max=1.0 step=0.01 label="Softness"
uniform float u_placement; // default=0 options="Outside,Inside,Center" label="Placement"
uniform bool u_knockout; // default=0 label="Outline Only"

vec4 effect(vec2 uv) {
  vec4 src = texture(u_tex, uv);
  float w = max(u_width, 0.0);
  if (w < 0.1 || u_opacity <= 0.001) {
    return u_knockout ? vec4(0.0) : src;
  }

  float mode = floor(u_placement + 0.5);
  bool doOuter = mode < 0.5 || mode > 1.5;
  bool doInner = mode > 0.5;
  float rad = mode > 1.5 ? w * 0.5 : w;
  float soft = clamp(u_softness, 0.0, 1.0);

  float outerA = 0.0;
  float innerA = 0.0;
  const int RINGS = 4;
  const int DIRS = 16;

  for (int r = 1; r <= RINGS; r++) {
    float frac = float(r) / float(RINGS);
    float ringW = 1.0 - smoothstep(1.0 - soft, 1.001, frac);
    float angOffset = mod(float(r), 2.0) * (3.14159265 / float(DIRS));
    float dist = rad * frac;
    for (int i = 0; i < DIRS; i++) {
      float ang = float(i) * (6.2831853 / float(DIRS)) + angOffset;
      vec2 off = worldPxToUv(vec2(cos(ang), sin(ang)) * dist);
      float a = sampleTex(u_tex, uv + off).a;
      if (doOuter) outerA = max(outerA, a * ringW);
      if (doInner) innerA = max(innerA, (1.0 - a) * ringW);
    }
  }

  float op = clamp(u_opacity, 0.0, 1.0);
  float oa = doOuter ? clamp(outerA, 0.0, 1.0) * op : 0.0;
  float ia = doInner ? clamp(innerA, 0.0, 1.0) * op : 0.0;

  if (u_knockout) {
    float kA = clamp(oa * (1.0 - src.a) + ia * src.a, 0.0, 1.0);
    return vec4(u_color * kA, kA);
  }

  vec4 res = src;
  if (doInner && src.a > 0.001) {
    res.rgb = mix(res.rgb, u_color * src.a, ia);
  }
  if (doOuter && oa > 0.001) {
    vec4 stroke = vec4(u_color * oa, oa);
    res = res + stroke * (1.0 - res.a);
  }
  return res;
}`,
  },
  {
    id: "fire",
    name: "Fire",
    builtin: true,
    // Single-pass source for uniform extraction and "Duplicate as custom shader".
    // Live rendering expands to FIRE_SPREAD_H -> FIRE_RISE_V -> FIRE_COMPOSITE.
    code: `${FIRE_UNIFORMS}
${FIRE_NOISE_LIB}
vec4 effect(vec2 uv) {
  vec4 src = texture(u_tex, uv);
  float t = fireTime() * u_speed;
  vec2 world = stageUV(uv) * u_stage_size;
  float sc = max(4.0, u_scale);
  vec2 p = world / vec2(sc * 0.75, sc * 1.15);
  vec2 q = vec2(
    fireFbm(p + vec2(0.0, t * 1.45)),
    fireFbm(p + vec2(5.2, 1.3 + t * 1.85))
  );
  vec2 r = vec2(
    fireFbm(p + 1.8 * q + vec2(1.7, 9.2 + t * 2.2)),
    fireFbm(p + 1.8 * q + vec2(8.3, 2.8 + t * 1.9))
  );
  float f = fireFbm(p + 1.6 * r + vec2(0.0, t * 1.55));
  vec2 warpPx = vec2((q.x + r.x - 1.0) * u_height * 0.28, (r.y - 0.45) * u_height * 0.16);
  float maxHeat = 0.0;
  for (int i = 0; i <= 16; i++) {
    float ft = float(i) / 16.0;
    float a = sampleTex(u_tex, uv + worldPxToUv(warpPx + vec2(0.0, ft * u_height))).a;
    maxHeat = max(maxHeat, a * pow(max(0.0, 1.0 - ft), 1.35));
  }
  return shadeFire(src, maxHeat, f, r.y);
}`,
  },
  {
    id: "liquid-glass",
    name: "Liquid Glass",
    builtin: true,
    // Single-pass source for uniform extraction and "Duplicate as custom shader".
    // Live rendering expands to LIQUID_GLASS_BLUR_H -> LIQUID_GLASS_BLUR_V -> LIQUID_GLASS_COMPOSITE.
    code: `${LIQUID_GLASS_UNIFORMS}
${LIQUID_GLASS_LIB}
vec4 effect(vec2 uv) {
  vec4 src = texture(u_tex, uv);
  if (src.a <= 0.001) return vec4(0.0);
  float rad = max(2.0, u_bevel);
  float field = 0.0;
  vec2 grad = vec2(0.0);
  for (int i = 0; i < 16; i++) {
    float a = float(i) * 0.39269908;
    vec2 dir = vec2(cos(a), sin(a));
    float sa = sampleTex(u_tex, uv + worldPxToUv(dir * rad * 0.6)).a;
    field += sa;
    grad -= dir * sa;
  }
  field /= 16.0;
  grad /= 4.0;
  return shadeLiquidGlass(uv, src, grad, field);
}`,
  },
  {
    id: "glow",
    name: "Glow",
    builtin: true,
    // Live rendering expands to separable GLOW_BLUR_H -> GLOW_BLUR_V.
    code: `${GLOW_UNIFORMS}
${GAUSS_LIB}
vec4 blurDisk(vec2 uv, float radius) {
  if (radius < 0.15) return sampleTex(u_tex, uv);
  vec4 acc = vec4(0.0);
  float sum = 0.0;
  for (int y = -12; y <= 12; y++) {
    float fy = float(y);
    float wy = exp(-0.03125 * fy * fy);
    for (int x = -12; x <= 12; x++) {
      float fx = float(x);
      float wx = exp(-0.03125 * fx * fx);
      acc += sampleTex(u_tex, uv + worldPxToUv(vec2(fx, fy) * (radius / 12.0))) * wx * wy;
      sum += wx * wy;
    }
  }
  return acc / max(sum, 0.0001);
}
${GLOW_COMPOSITE_LIB}
vec4 effect(vec2 uv) {
  return compositeGlow(texture(u_tex, uv), blurDisk(uv, max(u_radius, 0.0)));
}`,
  },
  {
    id: "color-adjust",
    name: "Color Adjust",
    builtin: true,
    code: `uniform float u_hue; // default=0.0 min=-180.0 max=180.0 step=1.0 label="Hue"
uniform float u_saturation; // default=1.0 min=0.0 max=2.0 step=0.01 label="Saturation"
uniform float u_brightness; // default=0.0 min=-1.0 max=1.0 step=0.01 label="Brightness"
uniform float u_contrast; // default=1.0 min=0.0 max=2.0 step=0.01 label="Contrast"
uniform vec3 u_tint; // color default=1,1,1 label="Tint"
uniform float u_tint_amount; // default=0.0 min=0.0 max=1.0 step=0.01 label="Tint Mix"

vec3 rotateHue(vec3 c, float deg) {
  float a = radians(deg);
  vec3 k = vec3(0.577350269);
  float cosA = cos(a);
  return c * cosA + cross(k, c) * sin(a) + k * dot(k, c) * (1.0 - cosA);
}

vec4 effect(vec2 uv) {
  vec4 col = texture(u_tex, uv);
  if (col.a <= 0.001) return col;
  vec3 rgb = col.rgb / col.a;
  if (abs(u_hue) > 0.01) rgb = rotateHue(rgb, u_hue);
  float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  rgb = mix(vec3(luma), rgb, max(0.0, u_saturation));
  rgb = (rgb - 0.5) * max(0.0, u_contrast) + 0.5 + u_brightness;
  rgb = mix(rgb, u_tint, clamp(u_tint_amount, 0.0, 1.0));
  rgb = clamp(rgb, 0.0, 1.0);
  return vec4(rgb * col.a, col.a);
}`,
  },
  {
    id: "chromatic-aberration",
    name: "Chromatic Aberration",
    builtin: true,
    code: `uniform float u_distance; // default=6.0 min=0.0 max=40.0 step=0.5 label="Distance"
uniform float u_angle; // default=0.0 min=-180.0 max=180.0 step=1.0 label="Angle"
uniform float u_intensity; // default=1.0 min=0.0 max=1.0 step=0.01 label="Intensity"

vec4 effect(vec2 uv) {
  vec4 base = sampleTex(u_tex, uv);
  float d = max(0.0, u_distance);
  float mixAmt = clamp(u_intensity, 0.0, 1.0);
  if (d < 0.05 || mixAmt <= 0.001) return base;
  float ang = radians(u_angle);
  vec2 off = worldPxToUv(vec2(cos(ang), sin(ang)) * d);
  vec4 r = sampleTex(u_tex, uv + off);
  vec4 b = sampleTex(u_tex, uv - off);
  float a = max(base.a, max(r.a, b.a));
  vec4 splitCol = vec4(r.r, base.g, b.b, a);
  return mix(base, splitCol, mixAmt);
}`,
  },
  {
    id: "halftone",
    name: "Halftone",
    builtin: true,
    code: `uniform float u_scale; // default=10.0 min=4.0 max=40.0 step=0.5 label="Dot Size"
uniform float u_angle; // default=45.0 min=-180.0 max=180.0 step=1.0 label="Angle"
uniform float u_contrast; // default=0.5 min=0.0 max=1.0 step=0.01 label="Contrast"
uniform float u_mix; // default=0.85 min=0.0 max=1.0 step=0.01 label="Mix"

vec4 effect(vec2 uv) {
  vec4 col = texture(u_tex, uv);
  if (col.a <= 0.001) return col;
  vec3 rgb = col.rgb / col.a;
  float luma = dot(rgb, vec3(0.2126, 0.7152, 0.0722));
  vec2 world = stageUV(uv) * u_stage_size;
  float ang = radians(u_angle);
  float c = cos(ang);
  float s = sin(ang);
  vec2 rot = vec2(c * world.x - s * world.y, s * world.x + c * world.y);
  float cell = max(2.0, u_scale);
  vec2 local = fract(rot / cell) - 0.5;
  float dist = length(local) * 1.41421356;
  float radius = clamp(1.0 - luma, 0.0, 1.0);
  float aa = mix(0.22, 0.04, clamp(u_contrast, 0.0, 1.0));
  float dotMask = 1.0 - smoothstep(radius - aa, radius + aa, dist);
  vec3 shaded = mix(rgb, rgb * (1.0 - 0.72 * dotMask), clamp(u_mix, 0.0, 1.0));
  return vec4(clamp(shaded, 0.0, 1.0) * col.a, col.a);
}`,
  },
];

export const BUILTIN_SHADER_MAP = new Map<string, BuiltinShaderDef>(
  BUILTIN_SHADERS.map((s) => [s.id, s]),
);

export function getBuiltinShader(id: string): BuiltinShaderDef | undefined {
  return BUILTIN_SHADER_MAP.get(id);
}

export const CUSTOM_SHADER_TEMPLATE = `uniform float u_amount; // default=0.5 min=0.0 max=1.0 step=0.01
uniform vec3 u_tint;    // color default=1,0.5,0.2

vec4 effect(vec2 uv) {
  vec4 col = texture(u_tex, uv);
  vec3 tinted = mix(col.rgb, u_tint * col.a, u_amount);
  return vec4(tinted, col.a);
}`;

export interface FxWorldPadding {
  left: number;
  top: number;
  right: number;
  bottom: number;
  /** True when at least one enabled pass is a custom (non-built-in) shader. */
  hasCustom: boolean;
}

function paramNum(v: LayerFxParamValue | undefined, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/**
 * Conservative world-space padding needed around a layer's artwork bounds so
 * stacked FX passes (blur, drop shadow, line boil, etc.) never clip.
 */
export function computeFxWorldPadding(
  fx: readonly LayerFxEntry[],
  stageWidth: number,
  stageHeight: number,
): FxWorldPadding {
  const sw = Math.max(1, stageWidth);
  const sh = Math.max(1, stageHeight);
  let left = 0;
  let top = 0;
  let right = 0;
  let bottom = 0;
  let hasCustom = false;

  for (const entry of fx) {
    if (!entry.enabled) continue;
    const p = entry.params;
    switch (entry.shaderId) {
      case "opacity":
      case "shine":
      case "color-adjust":
      case "halftone":
        break;
      case "blur": {
        const r = Math.ceil(Math.max(0, paramNum(p.u_radius, 8))) + 2;
        left += r;
        top += r;
        right += r;
        bottom += r;
        break;
      }
      case "glow": {
        const r = Math.ceil(Math.max(0, paramNum(p.u_radius, 16))) + 2;
        left += r;
        top += r;
        right += r;
        bottom += r;
        break;
      }
      case "outline": {
        const placement = Math.round(paramNum(p.u_placement, 0));
        if (placement === 1) break; // Inside only
        const w = Math.max(0, paramNum(p.u_width, 4));
        const r = Math.ceil(placement === 2 ? w * 0.5 : w) + 2;
        left += r;
        top += r;
        right += r;
        bottom += r;
        break;
      }
      case "fire": {
        const h = Math.max(8, paramNum(p.u_height, 64));
        const side = Math.ceil(h * 0.45) + 12;
        left += side;
        right += side;
        top += Math.ceil(h) + 16;
        bottom += 12;
        break;
      }
      case "liquid-glass": {
        const b = Math.ceil(Math.max(4, paramNum(p.u_bevel, 18))) + 2;
        left += b;
        right += b;
        top += b;
        bottom += b;
        break;
      }
      case "chromatic-aberration": {
        const ang = (paramNum(p.u_angle, 0) * Math.PI) / 180;
        const dist = Math.max(0, paramNum(p.u_distance, 6));
        const px = Math.ceil(Math.abs(Math.cos(ang) * dist)) + 2;
        const py = Math.ceil(Math.abs(Math.sin(ang) * dist)) + 2;
        left += px;
        right += px;
        top += py;
        bottom += py;
        break;
      }
      case "shadow": {
        const ang = (paramNum(p.u_angle, 45) * Math.PI) / 180;
        const dist = Math.max(0, paramNum(p.u_distance, 17));
        const ox = Math.cos(ang) * dist;
        const oy = Math.sin(ang) * dist;
        const blur = Math.ceil(Math.max(0, paramNum(p.u_blur, 6)));
        left += Math.max(0, Math.ceil(-ox)) + blur + 2;
        right += Math.max(0, Math.ceil(ox)) + blur + 2;
        top += Math.max(0, Math.ceil(-oy)) + blur + 2;
        bottom += Math.max(0, Math.ceil(oy)) + blur + 2;
        break;
      }
      case "line-boil": {
        const s = Math.max(0, paramNum(p.u_strength, 0.004));
        const px = Math.ceil(s * sw) + 2;
        const py = Math.ceil(s * sh) + 2;
        left += px;
        right += px;
        top += py;
        bottom += py;
        break;
      }
      case "pixelate": {
        const s = Math.ceil(Math.max(1, paramNum(p.u_pixel_size, 8))) + 2;
        left += s;
        top += s;
        right += s;
        bottom += s;
        break;
      }
      default: {
        hasCustom = true;
        const pad = Math.ceil(Math.max(64, 0.08 * Math.max(sw, sh)));
        left += pad;
        top += pad;
        right += pad;
        bottom += pad;
        break;
      }
    }
  }

  return { left, top, right, bottom, hasCustom };
}
