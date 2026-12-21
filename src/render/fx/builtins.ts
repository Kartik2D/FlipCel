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
const GAUSS_LIB = `vec2 worldPxToUv(vec2 worldPx) {
  return (u_stage_to_uv * vec3(worldPx / max(u_stage_size, vec2(1.0)), 0.0)).xy;
}

vec4 blurAxis(vec2 uv, vec2 axis, float radius) {
  if (radius < 0.15) return texture(u_tex, uv);
  vec2 stepUv = worldPxToUv(axis * (radius / 16.0));
  vec4 acc = vec4(0.0);
  float sum = 0.0;
  for (int i = -16; i <= 16; i++) {
    float x = float(i);
    float w = exp(-0.017578125 * x * x);
    acc += texture(u_tex, uv + stepUv * x) * w;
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
vec2 worldPxToUv(vec2 worldPx) {
  return (u_stage_to_uv * vec3(worldPx / max(u_stage_size, vec2(1.0)), 0.0)).xy;
}
${SHADOW_ALPHA}
vec4 effect(vec2 uv) {
  float ang = radians(u_angle);
  vec2 off = worldPxToUv(vec2(cos(ang), sin(ang)) * u_distance);
  return compositeShadow(texture(u_tex, uv), shadeAlpha(texture(u_tex, uv - off).a));
}`;

export interface BuiltinGpuPass {
  code: string;
  /** Sample the texture the previous pass read, so a blur can keep the sharp image. */
  samplePrevInput?: boolean;
  /** Sample the image saved by `holdSource`. Outline's last pass reads this. */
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
  // Outline is stroked from the vector contour in the renderer. No pixel pass.
  if (shaderId === "outline") return [];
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
      acc += texture(u_tex, uv + worldPxToUv(p)) * wx * wy;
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
      acc += texture(u_tex, uv + worldPxToUv(vec2(fx, fy) * (radius / 16.0))) * wx * wy;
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
    id: "outline",
    name: "Outline",
    builtin: true,
    // Slider source and "Duplicate as custom". The live effect strokes the
    // vector contour (see outlineSamples). This copy is an even pixel stroke.
    code: `uniform float u_thickness; // default=4.0 min=0.0 max=32.0 step=0.5 label="Thickness"
uniform float u_curve; // default=0.0 min=-1.0 max=1.0 step=0.01 label="Curve"
uniform vec3 u_color; // color default=0,0,0 label="Color"

vec2 worldPxToUv(vec2 worldPx) {
  return (u_stage_to_uv * vec3(worldPx / max(u_stage_size, vec2(1.0)), 0.0)).xy;
}

vec4 effect(vec2 uv) {
  vec4 src = texture(u_tex, uv);
  float thickness = max(u_thickness, 0.0);
  if (thickness < 0.05 || src.a >= 0.5) return src;
  float best = thickness + 1.0;
  for (int y = -16; y <= 16; y++) {
    for (int x = -16; x <= 16; x++) {
      vec2 o = vec2(float(x), float(y));
      if (length(o) < best && texture(u_tex, uv + worldPxToUv(o)).a >= 0.5) best = length(o);
    }
  }
  float a = 1.0 - smoothstep(max(thickness - 0.75, 0.0), thickness + 0.75, best);
  return src + vec4(u_color * a, a) * (1.0 - src.a);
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
        break;
      case "blur": {
        const r = Math.ceil(Math.max(0, paramNum(p.u_radius, 8))) + 2;
        left += r;
        top += r;
        right += r;
        bottom += r;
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
      case "outline": {
        const thickness = Math.max(0, paramNum(p.u_thickness, 4));
        if (thickness < 0.05) break;
        const curve = Math.min(1, Math.abs(paramNum(p.u_curve, 0)));
        const reach = Math.ceil(thickness * (1 + curve)) + 2;
        left += reach;
        top += reach;
        right += reach;
        bottom += reach;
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
