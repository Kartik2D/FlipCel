import type { ToolDefinition, SettingsSchema } from "./types";

const offsetSettings = {
  outsideOnly: {
    type: "checkbox" as const,
    label: "Outside path",
    default: false,
  },
} as const satisfies SettingsSchema;

/** Click a shape and drag right to expand outward, left for an inner outline. */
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
