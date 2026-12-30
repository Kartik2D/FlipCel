/**
 * Per-layer shader FX types and normalization helpers.
 */

export type LayerFxParamValue = number | number[];

export interface LayerFxEntry {
  id: string;
  /** Built-in id ("opacity", "blur", ...) or document custom shader id. */
  shaderId: string;
  enabled: boolean;
  params: Record<string, LayerFxParamValue>;
}

export interface CustomShaderDef {
  id: string;
  name: string;
  code: string;
}

export interface BuiltinShaderDef {
  id: string;
  name: string;
  code: string;
  builtin: true;
}

export type ShaderParamType = "float" | "vec2" | "vec3" | "color" | "bool";

export interface ShaderParamSpec {
  name: string;
  label: string;
  type: ShaderParamType;
  default: LayerFxParamValue;
  min: number;
  max: number;
  step: number;
  /** Optional labeled choices for discrete float uniforms (e.g. `options="Outside,Inside,Both"`). */
  options?: string[];
}

export function generateFxId(): string {
  return `fx-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function generateShaderId(): string {
  return `shader-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function cloneParamValue(v: LayerFxParamValue): LayerFxParamValue {
  return Array.isArray(v) ? [...v] : v;
}

export function cloneFxEntry(entry: LayerFxEntry): LayerFxEntry {
  const params: Record<string, LayerFxParamValue> = {};
  for (const [k, v] of Object.entries(entry.params ?? {})) {
    params[k] = cloneParamValue(v);
  }
  return {
    id: entry.id,
    shaderId: entry.shaderId,
    enabled: entry.enabled !== false,
    params,
  };
}

export function cloneFxList(fx?: readonly LayerFxEntry[]): LayerFxEntry[] | undefined {
  if (!fx || fx.length === 0) return undefined;
  return fx.map(cloneFxEntry);
}

export function cloneCustomShaders(
  shaders: ReadonlyMap<string, CustomShaderDef> | Record<string, CustomShaderDef>,
): Record<string, CustomShaderDef> {
  const out: Record<string, CustomShaderDef> = {};
  const entries =
    shaders instanceof Map ? [...shaders.entries()] : Object.entries(shaders);
  for (const [id, def] of entries) {
    out[id] = { id: def.id || id, name: def.name, code: def.code };
  }
  return out;
}

export function normalizeFxList(raw: unknown): LayerFxEntry[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: LayerFxEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<LayerFxEntry>;
    if (typeof obj.shaderId !== "string" || !obj.shaderId) continue;
    const params: Record<string, LayerFxParamValue> = {};
    if (obj.params && typeof obj.params === "object") {
      for (const [k, v] of Object.entries(obj.params)) {
        if (typeof v === "number" && Number.isFinite(v)) {
          params[k] = v;
        } else if (Array.isArray(v) && v.every((n) => typeof n === "number" && Number.isFinite(n))) {
          params[k] = [...v];
        }
      }
    }
    out.push({
      id: typeof obj.id === "string" && obj.id ? obj.id : generateFxId(),
      shaderId: obj.shaderId,
      enabled: obj.enabled !== false,
      params,
    });
  }
  return out.length > 0 ? out : undefined;
}

export function normalizeCustomShaders(
  raw: unknown,
): Record<string, CustomShaderDef> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, CustomShaderDef> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const item = value as Partial<CustomShaderDef>;
    if (typeof item.code !== "string") continue;
    const id = typeof item.id === "string" && item.id ? item.id : key;
    if (!id) continue;
    out[id] = {
      id,
      name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : "Custom Shader",
      code: item.code,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function enabledFxCount(fx?: readonly LayerFxEntry[]): number {
  if (!fx) return 0;
  let n = 0;
  for (const entry of fx) if (entry.enabled) n++;
  return n;
}
