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
    code: `uniform float u_radius; // default=8.0 min=0.0 max=64.0 step=0.5

vec4 effect(vec2 uv) {
  if (u_radius <= 0.001) return texture(u_tex, uv);
  vec2 st = stageUV(uv);
  vec2 stepUv = vec2(u_radius) / max(u_stage_size, vec2(1.0));
  vec4 acc = texture(u_tex, uv);
  float total = 1.0;
  for (int r = 1; r <= 3; r++) {
    float frac = float(r) / 3.0;
    float w = exp(-2.0 * frac * frac);
    float phase = float(r) * 0.39269908;
    for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.78539816 + phase;
      vec2 off = vec2(cos(a), sin(a)) * frac * stepUv;
      acc += sampleStage(st + off) * w;
      total += w;
    }
  }
  return acc / total;
}`,
  },
  {
    id: "wiggle",
    name: "Wiggle",
    builtin: true,
    code: `uniform float u_amplitude; // default=0.008 min=0.0 max=0.05 step=0.001
uniform float u_frequency; // default=12.0 min=1.0 max=40.0 step=0.5
uniform float u_speed;     // default=4.0 min=0.0 max=20.0 step=0.25

vec4 effect(vec2 uv) {
  vec2 st = stageUV(uv);
  float t = u_time * u_speed;
  vec2 offset = vec2(
    sin(st.y * u_frequency + t) + 0.5 * cos(st.x * u_frequency * 0.7 - t * 1.3),
    cos(st.x * u_frequency - t * 0.9) + 0.5 * sin(st.y * u_frequency * 0.8 + t * 1.1)
  ) * u_amplitude;
  return sampleStage(st + offset);
}`,
  },
  {
    id: "ripple",
    name: "Ripple",
    builtin: true,
    code: `uniform float u_amplitude; // default=0.012 min=0.0 max=0.06 step=0.001
uniform float u_frequency; // default=28.0 min=2.0 max=80.0 step=1.0
uniform float u_speed;     // default=6.0 min=0.0 max=24.0 step=0.25
uniform vec2 u_center;     // default=0.5,0.5 min=0.0 max=1.0 step=0.01

vec4 effect(vec2 uv) {
  vec2 st = stageUV(uv);
  float aspect = u_stage_size.x / max(1.0, u_stage_size.y);
  vec2 delta = st - u_center;
  vec2 scaled = vec2(delta.x * aspect, delta.y);
  float dist = length(scaled);
  vec2 dir = dist > 1e-4 ? scaled / dist : vec2(0.0);
  float wave = sin(dist * u_frequency - u_time * u_speed) * exp(-dist * 1.5);
  vec2 offset = vec2(dir.x / aspect, dir.y) * wave * u_amplitude;
  return sampleStage(st + offset);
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
    code: `uniform vec2 u_offset;   // default=12,12 min=-100 max=100 step=1
uniform float u_blur;    // default=6.0 min=0 max=32 step=0.5
uniform float u_opacity; // default=0.5 min=0 max=1 step=0.01
uniform vec3 u_color;    // color default=0,0,0

vec4 effect(vec2 uv) {
  vec4 col = texture(u_tex, uv);
  vec2 st = stageUV(uv);
  vec2 invStage = 1.0 / max(u_stage_size, vec2(1.0));
  vec2 baseSt = st - u_offset * invStage;

  float shadowA = sampleStage(baseSt).a;
  if (u_blur > 0.001) {
    vec2 rad = vec2(u_blur) * invStage;
    float total = 1.0;
    for (int r = 1; r <= 2; r++) {
      float frac = float(r) * 0.5;
      float w = exp(-2.0 * frac * frac);
      float phase = float(r) * 0.39269908;
      for (int i = 0; i < 8; i++) {
        float a = float(i) * 0.78539816 + phase;
        shadowA += sampleStage(baseSt + vec2(cos(a), sin(a)) * frac * rad).a * w;
        total += w;
      }
    }
    shadowA /= total;
  }

  float a = clamp(shadowA * u_opacity, 0.0, 1.0);
  vec4 shadow = vec4(u_color * a, a);
  return col + shadow * (1.0 - col.a);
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

function paramVec2(v: LayerFxParamValue | undefined, fx: number, fy: number): [number, number] {
  if (Array.isArray(v) && v.length >= 2) {
    const x = Number.isFinite(v[0]) ? v[0]! : fx;
    const y = Number.isFinite(v[1]) ? v[1]! : fy;
    return [x, y];
  }
  return [fx, fy];
}

/**
 * Conservative world-space padding needed around a layer's artwork bounds so
 * stacked FX passes (blur, drop shadow, wiggle, ripple, etc.) never clip.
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
      case "wiggle": {
        const amp = Math.max(0, paramNum(p.u_amplitude, 0.008));
        const px = Math.ceil(1.5 * amp * sw) + 2;
        const py = Math.ceil(1.5 * amp * sh) + 2;
        left += px;
        right += px;
        top += py;
        bottom += py;
        break;
      }
      case "ripple": {
        const amp = Math.max(0, paramNum(p.u_amplitude, 0.012));
        const pad = Math.ceil(amp * Math.max(sw, sh)) + 2;
        left += pad;
        top += pad;
        right += pad;
        bottom += pad;
        break;
      }
      case "shadow": {
        const [ox, oy] = paramVec2(p.u_offset, 12, 12);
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
