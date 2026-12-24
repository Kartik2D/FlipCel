/**
 * Tool definition types — settings schemas and behavior hooks.
 */
import type { Point } from "../geometry/types";

export interface ToggleSetting {
  type: "toggle";
  /** At least two options (e.g. add / subtract / inside) */
  options: readonly string[];
  default: string;
  /** Overrides auto-generated label from the settings key */
  label?: string;
}

export interface SelectSetting {
  type: "select";
  /** At least two options (e.g. circle / square) */
  options: readonly string[];
  default: string;
  label?: string;
}

export interface RangeSetting {
  type: "range";
  min: number;
  max: number;
  step: number;
  default: number;
  label?: string;
  /** Shown instead of the numeric value when the slider is at `max`. */
  maxLabel?: string;
}

export interface ColorSetting {
  type: "color";
  default: string;
  label?: string;
}

export interface CheckboxSetting {
  type: "checkbox";
  default: boolean;
  label?: string;
}

export type SettingDef =
  | ToggleSetting
  | SelectSetting
  | RangeSetting
  | ColorSetting
  | CheckboxSetting;

export type SettingsSchema = Record<string, SettingDef>;

export type InferSettings<T extends SettingsSchema> = {
  [K in keyof T]: T[K] extends { type: "checkbox" }
    ? boolean
    : T[K] extends {
        type: "toggle" | "select";
        options: readonly (infer O)[];
      }
      ? O
      : T[K]["default"];
};

/** Context passed to tool behavior hooks. */
export interface ToolContext {
  ctx: CanvasRenderingContext2D;
  stroke: Point[];
  clear: () => void;
  config: { pixelWidth: number; pixelHeight: number };
  /** Live constrain-scale modifier (PixelCanvas updates each gesture). */
  constrainScale: boolean;
  /**
   * Multiplier for brush / stroke sizes (1 = viewport-relative).
   * Frozen at gesture start when stage-scaling is on.
   */
  paintSizeScale: number;
}

/**
 * Declarative touch gesture contract for a tool on the canvas.
 * Keeps touch interaction rules centralized instead of hardcoded by tool ID
 * inside the pointer gesture manager.
 */
export interface ToolTouchPolicy {
  /**
   * What a quick single-finger tap (released before drag threshold) does:
   * - "ignore": swallow tap (prevents accidental dots on freehand paint tools)
   * - "commit": emit TOOL_START + TOOL_END at the tap origin (pick/fill/import/place)
   */
  tap: "ignore" | "commit";
  /**
   * Where a committed touch drag emits TOOL_START:
   * - "current": at the point where drag threshold was crossed (smooth freehand stroke)
   * - "origin": at the exact touch-down point (accurate handle/border/object hit-test)
   */
  dragStart: "current" | "origin";
  /**
   * How single-finger touch drags behave:
   * - "tool": drag drives the tool (2-finger gesture navigates camera)
   * - "pan-or-tool": drag manipulates active handles/selection if hit, else pans camera
   */
  touchDrag: "tool" | "pan-or-tool";
}

/** Tool definition: metadata, settings schema, and pixel-canvas behavior. */
export interface ToolDefinition<
  T extends SettingsSchema = SettingsSchema,
  Id extends string = string,
> {
  id: Id;
  name: string;
  hotkey: string;
  /** Phosphor icon key for the tools rail (omit for dock-only tools). */
  icon?: string;
  settings: T;
  /** Settings key (must be a toggle) surfaced in the dock "mode" widget. */
  dockModeSetting?: string;
  /** Optional touch gesture policy override (defaults derived in registry). */
  touchPolicy?: Partial<ToolTouchPolicy>;

  onStart(tc: ToolContext, point: Point, settings: InferSettings<T>): void;
  onMove(tc: ToolContext, point: Point, settings: InferSettings<T>): void;
  onEnd(tc: ToolContext, settings: InferSettings<T>): { points: Point[] } | null;
}
