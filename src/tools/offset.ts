import type { ToolDefinition, SettingsSchema } from "./types";

const offsetSettings = {
  outsideOnly: {
    type: "checkbox" as const,
    label: "Outside path",
    default: false,
  },
  outlineStyle: {
    type: "toggle" as const,
    label: "Outline",
    options: ["curvy", "straight"] as const,
    default: "curvy",
  },
  bySharpness: {
    type: "checkbox" as const,
    label: "By sharpness",
    default: false,
  },
  minThickness: {
    type: "range" as const,
    label: "Min",
    min: 0,
    max: 1,
    step: 0.05,
    default: 0.15,
  },
  maxThickness: {
    type: "range" as const,
    label: "Max",
    min: 0,
    max: 2,
    step: 0.05,
    default: 1.0,
  },
  smoothness: {
    type: "range" as const,
    label: "Smoothness",
    min: 0,
    max: 1,
    step: 0.05,
    default: 0.5,
  },
  inverse: {
    type: "range" as const,
    label: "Inverse",
    min: 0,
    max: 1,
    step: 0.05,
    default: 0,
  },
  wobble: {
    type: "checkbox" as const,
    label: "Wobble",
    default: false,
  },
  wobbleFrequency: {
    type: "range" as const,
    label: "Frequency",
    min: 0.5,
    max: 10,
    step: 0.25,
    default: 3,
  },
  wobbleRegularity: {
    type: "range" as const,
    label: "Regularity",
    min: 0,
    max: 1,
    step: 0.05,
    default: 0.5,
  },
  wobbleStart: {
    type: "range" as const,
    label: "Start",
    min: 0,
    max: 100,
    step: 1,
    default: 0,
  },
  wobbleSmoothness: {
    type: "range" as const,
    label: "Smoothness",
    min: 0,
    max: 1,
    step: 0.05,
    default: 0.5,
  },
  wobbleMin: {
    type: "range" as const,
    label: "Min",
    min: 0,
    max: 1,
    step: 0.05,
    default: 0.4,
  },
  wobbleMax: {
    type: "range" as const,
    label: "Max",
    min: 0,
    max: 2,
    step: 0.05,
    default: 1.2,
  },
} as const satisfies SettingsSchema;

/** Double-click a shape or lasso shapes, then drag right to expand outward or left for an inner outline. */
export const offset: ToolDefinition<typeof offsetSettings, "offset"> = {
  id: "offset",
  name: "Offset",
  hotkey: "o",
  icon: "offset",
  settings: offsetSettings,

  onStart() {},
  onMove() {},
  onEnd() {
    return null;
  },
};
