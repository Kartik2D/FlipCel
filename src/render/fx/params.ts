/**
 * GLSL uniform parser & parameter resolver.
 *
 * Extracts user-declared uniforms from fragment shader code and parses optional
 * trailing comment metadata so the UI can auto-generate sliders/color pickers:
 *
 *   uniform float u_amount; // default=0.5 min=0 max=1 step=0.01
 *   uniform vec3 u_color;   // color default=1,0.8,0.2
 *   uniform vec2 u_center;  // default=0.5,0.5 min=0 max=1
 *   uniform bool u_invert;  // default=0
 */
import type {
  LayerFxParamValue,
  ShaderParamSpec,
  ShaderParamType,
} from "./types";

export const RESERVED_UNIFORMS = new Set([
  "u_tex",
  "u_resolution",
  "u_time",
  "u_frame",
  "u_stage_size",
  "u_uv_to_stage",
  "u_stage_to_uv",
  "u_src",
  "u_backdrop",
]);

function stripBlockComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "");
}

function labelFromUniformName(name: string): string {
  const trimmed = name.replace(/^u_/, "");
  return trimmed
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[_\s]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join(" ");
}

function parseNumberList(raw: string): number[] | null {
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (parts.length === 0 || parts.some((n) => !Number.isFinite(n))) return null;
  return parts;
}

const UNIFORM_RE =
  /^\s*uniform\s+(float|vec2|vec3|bool)\s+([A-Za-z_]\w*)\s*;(?:\s*\/\/([^\n]*))?/;

export function parseShaderParams(code: string): ShaderParamSpec[] {
  const cleaned = stripBlockComments(code);
  const specs: ShaderParamSpec[] = [];
  const seen = new Set<string>();

  for (const line of cleaned.split(/\r?\n/)) {
    const match = UNIFORM_RE.exec(line);
    if (!match) continue;
    const glslType = match[1] as "float" | "vec2" | "vec3" | "bool";
    const name = match[2]!;
    if (RESERVED_UNIFORMS.has(name) || seen.has(name)) continue;
    seen.add(name);

    const comment = (match[3] ?? "").trim();
    const meta: Record<string, string> = {};
    let hasColorFlag = false;

    if (comment) {
      // Support label="My Label" or key=value tokens plus bare `color`.
      const tokenRe = /([A-Za-z_]\w*)(?:=(?:"([^"]*)"|(\S+)))?/g;
      let tok: RegExpExecArray | null;
      while ((tok = tokenRe.exec(comment)) !== null) {
        const key = tok[1]!.toLowerCase();
        const val = tok[2] ?? tok[3];
        if (val === undefined) {
          if (key === "color") hasColorFlag = true;
        } else {
          meta[key] = val;
        }
      }
    }

    const type: ShaderParamType =
      glslType === "vec3" && (hasColorFlag || /color|tint/i.test(name))
        ? "color"
        : glslType;

    const rawOptions =
      type === "float" && meta.options
        ? meta.options
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    const options = rawOptions.length >= 2 ? rawOptions : undefined;

    const minNum = Number(meta.min);
    const maxNum = Number(meta.max);
    const stepNum = Number(meta.step);
    const min = options ? 0 : Number.isFinite(minNum) ? minNum : 0;
    const max = options ? options.length - 1 : Number.isFinite(maxNum) ? maxNum : 1;
    const step = options
      ? 1
      : Number.isFinite(stepNum) && stepNum > 0
        ? stepNum
        : type === "bool"
          ? 1
          : 0.01;

    let def: LayerFxParamValue;
    if (type === "bool") {
      const rawDef = meta.default?.toLowerCase();
      def = rawDef === "1" || rawDef === "true" ? 1 : 0;
    } else if (type === "float") {
      if (options) {
        const n = Number(meta.default);
        if (Number.isFinite(n)) {
          def = Math.round(Math.max(0, Math.min(options.length - 1, n)));
        } else if (meta.default) {
          const idx = options.findIndex(
            (opt) => opt.toLowerCase() === meta.default!.toLowerCase(),
          );
          def = idx >= 0 ? idx : 0;
        } else {
          def = 0;
        }
      } else {
        const n = Number(meta.default);
        def = Number.isFinite(n) ? n : Math.min(max, Math.max(min, 0.5));
      }
    } else if (type === "vec2") {
      const list = meta.default ? parseNumberList(meta.default) : null;
      def = list && list.length >= 2 ? [list[0]!, list[1]!] : [0.5, 0.5];
    } else {
      const list = meta.default ? parseNumberList(meta.default) : null;
      def =
        list && list.length >= 3
          ? [list[0]!, list[1]!, list[2]!]
          : [1, 1, 1];
    }

    specs.push({
      name,
      label: meta.label?.trim() || labelFromUniformName(name),
      type,
      default: def,
      min: Math.min(min, max),
      max: Math.max(min, max),
      step,
      ...(options ? { options } : {}),
    });
  }

  return specs;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

export function resolveParams(
  specs: readonly ShaderParamSpec[],
  overrides?: Readonly<Record<string, LayerFxParamValue>>,
): Record<string, LayerFxParamValue> {
  const out: Record<string, LayerFxParamValue> = {};
  for (const spec of specs) {
    const raw = overrides?.[spec.name];
    if (spec.type === "bool") {
      const n = typeof raw === "number" ? raw : (spec.default as number);
      out[spec.name] = n ? 1 : 0;
    } else if (spec.type === "float") {
      const n =
        typeof raw === "number" && Number.isFinite(raw)
          ? raw
          : (spec.default as number);
      const clamped = clamp(n, spec.min, spec.max);
      out[spec.name] = spec.options ? Math.round(clamped) : clamped;
    } else if (spec.type === "vec2") {
      const def = spec.default as number[];
      const arr = Array.isArray(raw) ? raw : def;
      out[spec.name] = [
        clamp(Number.isFinite(arr[0]) ? arr[0]! : def[0]!, spec.min, spec.max),
        clamp(Number.isFinite(arr[1]) ? arr[1]! : def[1]!, spec.min, spec.max),
      ];
    } else if (spec.type === "vec3") {
      const def = spec.default as number[];
      const arr = Array.isArray(raw) ? raw : def;
      out[spec.name] = [
        clamp(Number.isFinite(arr[0]) ? arr[0]! : def[0]!, spec.min, spec.max),
        clamp(Number.isFinite(arr[1]) ? arr[1]! : def[1]!, spec.min, spec.max),
        clamp(Number.isFinite(arr[2]) ? arr[2]! : def[2]!, spec.min, spec.max),
      ];
    } else {
      const def = spec.default as number[];
      const arr = Array.isArray(raw) ? raw : def;
      out[spec.name] = [
        clamp(Number.isFinite(arr[0]) ? arr[0]! : def[0]!, 0, 1),
        clamp(Number.isFinite(arr[1]) ? arr[1]! : def[1]!, 0, 1),
        clamp(Number.isFinite(arr[2]) ? arr[2]! : def[2]!, 0, 1),
      ];
    }
  }
  return out;
}

export function rgbToHex(rgb: readonly number[]): string {
  const toByte = (v: number) =>
    Math.round(clamp(v, 0, 1) * 255)
      .toString(16)
      .padStart(2, "0");
  return `#${toByte(rgb[0] ?? 1)}${toByte(rgb[1] ?? 1)}${toByte(rgb[2] ?? 1)}`;
}

export function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "");
  if (clean.length !== 6) return [1, 1, 1];
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return [1, 1, 1];
  return [r / 255, g / 255, b / 255];
}
