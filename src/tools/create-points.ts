import type { ToolDefinition, SettingsSchema } from "./types";
import { paintModeSetting } from "./paint-mode";

const createPointsSettings = {
  mode: paintModeSetting,
  sharp: {
    type: "checkbox" as const,
    label: "Sharp corners",
    default: false,
  },
} as const satisfies SettingsSchema;

export const createPoints: ToolDefinition<typeof createPointsSettings, "create-points"> = {
  id: "create-points",
  name: "Create Points",
  hotkey: "p",
  icon: "03",
  settings: createPointsSettings,

  onStart() {},
  onMove() {},
  onEnd() {
    return null;
  },
};
