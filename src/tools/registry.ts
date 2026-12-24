/**
 * Centralized tool registry — metadata + pixel paint tools + stub tools.
 * Controllers (select / direct-select / etc.) live under editing/; tool modules
 * register hotkeys, icons, and settings schemas for the UI.
 */
import type { InferSettings, SettingsSchema, ToolTouchPolicy } from "./types";
import { brush } from "./brush";
import { lasso } from "./lasso";
import { shape } from "./shape";
import { select } from "./select";
import { directSelect } from "./direct-select";
import { createPoints } from "./create-points";
import { artisticText } from "./artistic-text";
import { stamp3d } from "./stamp-3d";
import { magicMove } from "./magic-move";
import { magicMorph } from "./magic-morph";
import { pan } from "./pan";
import { eyedropper } from "./eyedropper";
import { fill } from "./fill";
import { offset } from "./offset";

export type {
  ToggleSetting,
  RangeSetting,
  ColorSetting,
  CheckboxSetting,
  SettingDef,
  SettingsSchema,
  InferSettings,
  ToolContext,
  ToolDefinition,
  ToolTouchPolicy,
} from "./types";

export { brush } from "./brush";
export { lasso } from "./lasso";
export { shape } from "./shape";
export { select } from "./select";
export { directSelect } from "./direct-select";
export { createPoints } from "./create-points";
export { artisticText } from "./artistic-text";
export { stamp3d } from "./stamp-3d";
export { magicMove } from "./magic-move";
export { magicMorph } from "./magic-morph";
export { pan } from "./pan";
export { eyedropper } from "./eyedropper";
export { fill } from "./fill";
export { offset } from "./offset";

// ============================================================
// Tool Registry
// ============================================================

export const tools = [
  brush,
  lasso,
  shape,
  offset,
  fill,
  select,
  directSelect,
  createPoints,
  artisticText,
  stamp3d,
  magicMove,
  magicMorph,
  pan,
  eyedropper,
] as const;

export type ToolId = (typeof tools)[number]["id"];
export type DrawMode = "add" | "subtract" | "inside";

/**
 * Get a tool definition by id
 */
export function getTool(id: ToolId): (typeof tools)[number] {
  return tools.find((t) => t.id === id)!;
}

/**
 * Get a tool by hotkey
 */
export function getToolByHotkey(key: string): (typeof tools)[number] | undefined {
  return tools.find((t) => t.hotkey === key.toLowerCase());
}

/**
 * Cycle a tool's dock-mode toggle to its next option.
 * Returns the updated settings key/value, or null if the tool has no dock mode.
 */
export function cycleDockMode(
  toolId: ToolId,
  currentSettings: Record<string, unknown>,
): { key: string; value: string } | null {
  const tool = getTool(toolId);
  const key = tool.dockModeSetting;
  if (!key) return null;
  const def = (tool.settings as SettingsSchema)[key];
  if (!def || def.type !== "toggle") return null;
  const options = def.options as readonly string[];
  const current = String(currentSettings[key] ?? def.default);
  const next = options[(options.indexOf(current) + 1) % options.length];
  return { key, value: next };
}

/**
 * Build default settings object from all tools' schemas
 */
export function buildDefaultSettings(): Record<ToolId, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const tool of tools) {
    const toolSettings: Record<string, unknown> = {};
    for (const [key, def] of Object.entries(tool.settings)) {
      toolSettings[key] = def.default;
    }
    result[tool.id] = toolSettings;
  }
  return result as Record<ToolId, Record<string, unknown>>;
}

/**
 * Type for the full settings store (all tools' settings)
 */
export type AllToolSettings = {
  [T in (typeof tools)[number] as T["id"]]: InferSettings<T["settings"]>;
};

const DEFAULT_TOUCH_POLICIES: Record<ToolId, ToolTouchPolicy> = {
  brush: { tap: "ignore", dragStart: "current", touchDrag: "tool" },
  lasso: { tap: "ignore", dragStart: "current", touchDrag: "tool" },
  pan: { tap: "ignore", dragStart: "current", touchDrag: "tool" },
  select: { tap: "commit", dragStart: "origin", touchDrag: "pan-or-tool" },
  "direct-select": { tap: "commit", dragStart: "origin", touchDrag: "pan-or-tool" },
  shape: { tap: "commit", dragStart: "origin", touchDrag: "tool" },
  offset: { tap: "commit", dragStart: "origin", touchDrag: "tool" },
  fill: { tap: "commit", dragStart: "origin", touchDrag: "tool" },
  "create-points": { tap: "commit", dragStart: "origin", touchDrag: "tool" },
  "artistic-text": { tap: "commit", dragStart: "origin", touchDrag: "tool" },
  "stamp-3d": { tap: "commit", dragStart: "origin", touchDrag: "tool" },
  "magic-move": { tap: "commit", dragStart: "origin", touchDrag: "tool" },
  "magic-morph": { tap: "commit", dragStart: "origin", touchDrag: "tool" },
  eyedropper: { tap: "commit", dragStart: "origin", touchDrag: "tool" },
};

/** Resolve the declarative touch gesture contract for a tool. */
export function getToolTouchPolicy(id: ToolId): ToolTouchPolicy {
  const base = DEFAULT_TOUCH_POLICIES[id];
  const override = getTool(id)?.touchPolicy;
  return override ? { ...base, ...override } : base;
}
