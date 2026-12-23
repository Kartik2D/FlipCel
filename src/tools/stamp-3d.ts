import type { ToolDefinition, SettingsSchema } from "./types";

const stamp3dSettings = {} as const satisfies SettingsSchema;

export const stamp3d: ToolDefinition<typeof stamp3dSettings, "stamp-3d"> = {
  id: "stamp-3d",
  name: "3D Stamp",
  hotkey: "d",
  icon: "cube-3d",
  settings: stamp3dSettings,

  onStart() {},
  onMove() {},
  onEnd() {
    return null;
  },
};
