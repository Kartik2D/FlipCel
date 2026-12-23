/**
 * Client preferences (theme, view overlays, jog wheel, drawing assists).
 * Persisted by `client-settings.ts`. Not part of the document file.
 */
import { type ColorSpaceId, getColorSpaceAdapter } from "../color/spaces";
import { Store } from "./store";

export type PickerGeometry = "square" | "circle";

export interface ColorPanelPrefs {
  space: ColorSpaceId;
  geometry: PickerGeometry;
  planeX: string;
  planeY: string;
}

export function normalizeColorPanelPrefs(prefs: ColorPanelPrefs): ColorPanelPrefs {
  const adapter = getColorSpaceAdapter(prefs.space);
  const ids = new Set(adapter.channels.map((c) => c.id));

  let { planeX, planeY } = prefs;
  if (!ids.has(planeX) || !ids.has(planeY) || planeX === planeY) {
    planeX = adapter.defaultPlaneX;
    planeY = adapter.defaultPlaneY;
  }

  return {
    space: prefs.space,
    geometry: prefs.geometry === "circle" ? "circle" : "square",
    planeX,
    planeY,
  };
}

export function colorPanelPrefsForSpace(
  space: ColorSpaceId,
  geometry: PickerGeometry,
): ColorPanelPrefs {
  const adapter = getColorSpaceAdapter(space);
  return normalizeColorPanelPrefs({
    space,
    geometry,
    planeX: adapter.defaultPlaneX,
    planeY: adapter.defaultPlaneY,
  });
}

export const colorPanelPrefsStore = new Store<ColorPanelPrefs>(
  normalizeColorPanelPrefs({
    space: "hsv",
    geometry: "square",
    planeX: "s",
    planeY: "v",
  }),
);

/** Which layers contribute onion-skin ghosts. */
export type OnionSkinLayers = "active" | "all";

/** Onion-skin ghost tints (Flash convention: warm past, cool future). */
export const ONION_SKIN_PREV_COLOR = "#d84a4a";
export const ONION_SKIN_NEXT_COLOR = "#3f8f5f";
export const ONION_SKIN_OPACITY = 0.45;
export const ONION_SKIN_OUTLINE_WIDTH = 6;

const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function hexColor(value: unknown, fallback: string): string {
  return typeof value === "string" && HEX_COLOR.test(value)
    ? value.toLowerCase()
    : fallback;
}

export interface ViewOverlaySettings {
  gridEnabled: boolean;
  onionSkinOutline: boolean;
  onionSkinLayers: OnionSkinLayers;
  onionSkinPrevColor: string;
  onionSkinNextColor: string;
  onionSkinOpacity: number;
  onionSkinOutlineWidth: number;
  gridSpacing: number;
  gridMajorEvery: number;
  gridMinorOpacity: number;
  gridMajorOpacity: number;
}

export function normalizeViewOverlaySettings(
  prefs: Partial<ViewOverlaySettings>,
): ViewOverlaySettings {
  return {
    gridEnabled: !!prefs.gridEnabled,
    onionSkinOutline: !!prefs.onionSkinOutline,
    onionSkinLayers: prefs.onionSkinLayers === "all" ? "all" : "active",
    onionSkinPrevColor: hexColor(prefs.onionSkinPrevColor, ONION_SKIN_PREV_COLOR),
    onionSkinNextColor: hexColor(prefs.onionSkinNextColor, ONION_SKIN_NEXT_COLOR),
    onionSkinOpacity: Math.max(0, Math.min(1, prefs.onionSkinOpacity ?? ONION_SKIN_OPACITY)),
    onionSkinOutlineWidth: Math.max(
      1,
      Math.min(24, Math.round(prefs.onionSkinOutlineWidth || ONION_SKIN_OUTLINE_WIDTH)),
    ),
    gridSpacing: Math.max(10, Math.min(500, Math.round(prefs.gridSpacing || 100))),
    gridMajorEvery: Math.max(2, Math.min(20, Math.round(prefs.gridMajorEvery || 5))),
    gridMinorOpacity: Math.max(0, Math.min(1, prefs.gridMinorOpacity ?? 0.06)),
    gridMajorOpacity: Math.max(0, Math.min(1, prefs.gridMajorOpacity ?? 0.14)),
  };
}

export const viewOverlayStore = new Store<ViewOverlaySettings>(
  normalizeViewOverlaySettings({
    gridEnabled: false,
    onionSkinOutline: false,
    onionSkinLayers: "active",
    gridSpacing: 100,
    gridMajorEvery: 5,
    gridMinorOpacity: 0.06,
    gridMajorOpacity: 0.14,
  }),
);

export type ThemeMode =
  | "slab"
  | "light-slab"
  | "bubblegum"
  | "notebook"
  | "velvet"
  | "lagoon"
  | "neon";

export const THEME_STORAGE_KEY = "flipcel.theme";

export const THEME_OPTIONS: readonly ThemeMode[] = [
  "slab",
  "light-slab",
  "bubblegum",
  "notebook",
  "velvet",
  "lagoon",
  "neon",
];

/** Compact palette used by the settings theme preview glyph. */
export interface ThemePreviewColors {
  app: string;
  panel: string;
  border: string;
  accent: string;
}

export interface ThemeInfo {
  id: ThemeMode;
  label: string;
  /** Native UI color-scheme hint for form controls / scrollbars. */
  colorScheme: "light" | "dark";
  preview: ThemePreviewColors;
}

export const THEMES: Record<ThemeMode, ThemeInfo> = {
  slab: {
    id: "slab",
    label: "Slab",
    colorScheme: "dark",
    preview: {
      app: "#000000",
      panel: "#383838",
      border: "#8a8a8a",
      accent: "#5a74d8",
    },
  },
  "light-slab": {
    id: "light-slab",
    label: "Light Slab",
    colorScheme: "light",
    preview: {
      app: "#8a8a8a",
      panel: "#e6e6e6",
      border: "#484848",
      accent: "#4d73d7",
    },
  },
  bubblegum: {
    id: "bubblegum",
    label: "Bubblegum",
    colorScheme: "light",
    preview: {
      app: "#e8a0c0",
      panel: "#fff0f6",
      border: "#8a3d62",
      accent: "#e23d8b",
    },
  },
  notebook: {
    id: "notebook",
    label: "Notebook",
    colorScheme: "light",
    preview: {
      app: "#6e6458",
      panel: "#fffdf6",
      border: "#3d4f7a",
      accent: "#2f4f9a",
    },
  },
  velvet: {
    id: "velvet",
    label: "Velvet",
    colorScheme: "dark",
    preview: {
      app: "#120a10",
      panel: "#2a1822",
      border: "#c890a0",
      accent: "#e8a0b8",
    },
  },
  lagoon: {
    id: "lagoon",
    label: "Lagoon",
    colorScheme: "dark",
    preview: {
      app: "#071214",
      panel: "#162a30",
      border: "#6a9aa8",
      accent: "#3ecfbf",
    },
  },
  neon: {
    id: "neon",
    label: "Neon",
    colorScheme: "dark",
    preview: {
      app: "#05060c",
      panel: "#222a42",
      border: "#3dffe0",
      accent: "#39ff9a",
    },
  },
};

/** Map retired theme ids onto the current set. */
const THEME_MIGRATIONS: Record<string, ThemeMode> = {
  berry: "neon",
  dark: "slab",
  light: "light-slab",
  twilight: "neon",
  synth: "neon",
  banana: "notebook",
  matcha: "notebook",
  ocean: "lagoon",
  bamboo: "notebook",
  mist: "lagoon",
  ink: "lagoon",
  ember: "velvet",
  neumorphic: "slab",
  glass: "slab",
};

export function isThemeMode(value: unknown): value is ThemeMode {
  return typeof value === "string" && (THEME_OPTIONS as readonly string[]).includes(value);
}

export function readStoredTheme(): ThemeMode {
  try {
    const stored =
      localStorage.getItem(THEME_STORAGE_KEY) ??
      localStorage.getItem("inkwell.theme");
    if (isThemeMode(stored)) return stored;
    if (stored && stored in THEME_MIGRATIONS) return THEME_MIGRATIONS[stored];
  } catch {
    // ignore quota / privacy mode
  }
  return "slab";
}

export const themeModeStore = new Store<ThemeMode>(readStoredTheme());

export type WheelFriction = "low" | "medium" | "high";

export const WHEEL_FRICTION_OPTIONS: readonly WheelFriction[] = [
  "low",
  "medium",
  "high",
];

export interface WheelFrictionMotion {
  tauMs: number;
  settleDurationMs: number;
  settleEasing: string;
}

export const WHEEL_FRICTION_MOTION: Record<WheelFriction, WheelFrictionMotion> = {
  low: {
    tauMs: 300,
    settleDurationMs: 520,
    settleEasing: "cubic-bezier(0.175, 0.885, 0.32, 1.85)",
  },
  medium: {
    tauMs: 90,
    settleDurationMs: 350,
    settleEasing: "cubic-bezier(0.175, 0.885, 0.32, 1.6)",
  },
  high: {
    tauMs: 25,
    settleDurationMs: 220,
    settleEasing: "cubic-bezier(0.25, 0.9, 0.35, 1.25)",
  },
};

export function wheelFrictionMotion(level: WheelFriction): WheelFrictionMotion {
  return WHEEL_FRICTION_MOTION[level];
}

export function wheelFrictionTauMs(level: WheelFriction): number {
  return WHEEL_FRICTION_MOTION[level].tauMs;
}

export const wheelFrictionStore = new Store<WheelFriction>("medium");

/** Which barrel rotation advances the playhead. */
export type WheelDirection = "clockwise" | "counterclockwise";

export const WHEEL_DIRECTION_OPTIONS: readonly WheelDirection[] = [
  "clockwise",
  "counterclockwise",
];

export function wheelDirectionSign(direction: WheelDirection): 1 | -1 {
  return direction === "clockwise" ? 1 : -1;
}

export const wheelDirectionStore = new Store<WheelDirection>("clockwise");

// ============================================================
// Quick Shape (global)
// ============================================================

/** Hold-to-snap freehand strokes into primitives / cleaned paths. */
export const quickShapeEnabledStore = new Store<boolean>(true);

/**
 * When off, Quick Shape still cleans to lines/polylines but never
 * snaps to circles, ellipses, rects, or semicircles.
 */
export const quickShapeShapesEnabledStore = new Store<boolean>(true);

/**
 * Bias for straight vs curved cleanup.
 * 0 = straight segments, 1 = curvy (aggressive semicircles).
 */
export const quickShapeCurveStyleStore = new Store<number>(0.55);

/** Still-hold delay before Quick Shape snaps (milliseconds). */
export const QUICK_SHAPE_HOLD_MS_MIN = 100;
export const QUICK_SHAPE_HOLD_MS_MAX = 1000;
export const QUICK_SHAPE_HOLD_MS_DEFAULT = 400;

export const quickShapeHoldMsStore = new Store<number>(QUICK_SHAPE_HOLD_MS_DEFAULT);

export function clampQuickShapeCurveStyle(value: number): number {
  if (!Number.isFinite(value)) return 0.55;
  return Math.max(0, Math.min(1, value));
}

export function clampQuickShapeHoldMs(value: number): number {
  if (!Number.isFinite(value)) return QUICK_SHAPE_HOLD_MS_DEFAULT;
  return Math.max(
    QUICK_SHAPE_HOLD_MS_MIN,
    Math.min(QUICK_SHAPE_HOLD_MS_MAX, Math.round(value)),
  );
}

// ============================================================
// Snapping
// ============================================================

export const SNAP_TOLERANCE_MIN = 4;
export const SNAP_TOLERANCE_MAX = 20;
export const SNAP_TOLERANCE_DEFAULT = 8;

export interface SnapSettings {
  enabled: boolean;
  tolerancePx: number;
  grid: boolean;
  stage: boolean;
  stageMidpoints: boolean;
  bounds: boolean;
  boundsMidpoints: boolean;
  geometry: boolean;
  selfGeometry: boolean;
}

export function normalizeSnapSettings(prefs: SnapSettings): SnapSettings {
  const tolerance = Math.round(prefs.tolerancePx || SNAP_TOLERANCE_DEFAULT);
  return {
    enabled: !!prefs.enabled,
    tolerancePx: Math.max(SNAP_TOLERANCE_MIN, Math.min(SNAP_TOLERANCE_MAX, tolerance)),
    grid: !!prefs.grid,
    stage: !!prefs.stage,
    stageMidpoints: !!prefs.stageMidpoints,
    bounds: !!prefs.bounds,
    boundsMidpoints: !!prefs.boundsMidpoints,
    geometry: !!prefs.geometry,
    selfGeometry: !!prefs.selfGeometry,
  };
}

export const snapStore = new Store<SnapSettings>(
  normalizeSnapSettings({
    enabled: true,
    tolerancePx: SNAP_TOLERANCE_DEFAULT,
    grid: false,
    stage: true,
    stageMidpoints: true,
    bounds: true,
    boundsMidpoints: true,
    geometry: true,
    selfGeometry: true,
  }),
);

export const onionSkinStore = new Store<boolean>(true);
export const autoHoldStore = new Store<boolean>(true);
export const realTimeLockStore = new Store<boolean>(false);
export const brushSizeIndicatorStore = new Store<boolean>(true);
/** Defer vector re-rasterization/tessellation until camera pan/zoom/rotate completes. */
export const deferCameraRasterStore = new Store<boolean>(false);

export const PIXEL_RES_MIN = 1;
export const PIXEL_RES_MAX = 8;

export function clampPixelResScale(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(PIXEL_RES_MIN, Math.min(PIXEL_RES_MAX, Math.round(value)));
}

export const pixelResScaleStore = new Store<number>(1);
