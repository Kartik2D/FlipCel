/**
 * In-memory session library & interactive camera state for the 3D Stamp tool.
 *
 * Imported .glb models live in memory for the current session (not persisted
 * to the document yet) and appear as preview tiles in Tool Settings.
 */
import { Store } from "../state/store";
import { parseGlb, type GlbScene } from "../import/glb-parser";
import {
  computeAutoFrameCamera,
  computeSceneBounds,
  evaluateScenePose,
  mat4CameraWorld,
  mat4Invert,
  resolveEmbeddedCamera,
  type GlbColorMode,
  type ResolvedCamera,
} from "../import/glb-import";
import { renderGlbThumbnailDataUrl } from "./stamp-3d-preview";

export type Stamp3dDragMode = "orbit" | "pan" | "zoom" | "move";

export interface Stamp3dCameraState {
  target: [number, number, number];
  /** Azimuth around +Y in radians. */
  yaw: number;
  /** Elevation in radians, clamped to (-89°, +89°). */
  pitch: number;
  /** Distance from target to eye (> 0). */
  distance: number;
  /** Vertical field of view in degrees (10°–120°). */
  fovDeg: number;
  type: "perspective" | "orthographic";
  /** Half-height for orthographic cameras (scaled by zoom). */
  orthoYmag: number;
  znear: number;
  sceneRadius: number;
  /** Embedded camera aspect ratio if provided by the GLB, else null. */
  aspectHint: number | null;
}

export interface Stamp3dAsset {
  id: string;
  name: string;
  scene: GlbScene;
  /** PNG data URL thumbnail rendered from the model's default camera. */
  thumbnail: string;
  defaultCamera: Stamp3dCameraState;
}

export interface Stamp3dLibraryState {
  assets: Stamp3dAsset[];
  activeAssetId: string | null;
}

export interface Stamp3dSessionState {
  /** Active camera for the live 3D viewport. */
  camera: Stamp3dCameraState | null;
  /** Active drag mode inside the 3D viewport box. */
  dragMode: Stamp3dDragMode;
  /** Material colors vs. stable random per mesh/material. */
  colorMode: GlbColorMode;
  /** Whether to split along N·L = 0 shadow terminator. */
  shadows: boolean;
  /** Selected embedded animation index (-1 = Static Pose). */
  animationIndex: number;
  /** Current 0-based preview frame index within the selected animation. */
  animFrame: number;
  /** Number of frames in the selected animation (at 24 fps). */
  animFrameCount: number;
}

export const STAMP_3D_MIN_FOV = 10;
export const STAMP_3D_MAX_FOV = 120;
const MAX_PITCH = (89 * Math.PI) / 180;

export const stamp3dLibraryStore = new Store<Stamp3dLibraryState>({
  assets: [],
  activeAssetId: null,
});

export const stamp3dSessionStore = new Store<Stamp3dSessionState>({
  camera: null,
  dragMode: "orbit",
  colorMode: "materials",
  shadows: true,
  animationIndex: -1,
  animFrame: 0,
  animFrameCount: 1,
});

let nextAssetSeq = 1;

export function cloneStampCamera(cam: Stamp3dCameraState): Stamp3dCameraState {
  return {
    ...cam,
    target: [cam.target[0], cam.target[1], cam.target[2]],
  };
}

/**
 * Derive an interactive orbit/pan/zoom/FOV camera from the GLB's default
 * embedded camera (`scene.cameras[0]`), or auto-frame the scene bounds if
 * the GLB has no embedded camera.
 */
export function extractDefaultStampCamera(scene: GlbScene): Stamp3dCameraState {
  const bounds = computeSceneBounds(scene, [], 0);
  const radius = Math.max(0.05, bounds.radius);

  let resolved: ResolvedCamera;
  let aspectHint: number | null = null;
  if (scene.cameras.length > 0) {
    const glbCam = scene.cameras[0]!;
    const pose = evaluateScenePose(scene, [], 0);
    resolved = resolveEmbeddedCamera(glbCam, pose);
    aspectHint = glbCam.aspectRatio;
  } else {
    resolved = computeAutoFrameCamera(scene, [], 0, 0, 1, 1);
  }

  const m = resolved.worldMatrix;
  const eyeX = m[12]!;
  const eyeY = m[13]!;
  const eyeZ = m[14]!;
  // glTF camera looks along local -Z
  let fx = -m[8]!;
  let fy = -m[9]!;
  let fz = -m[10]!;
  const fLen = Math.hypot(fx, fy, fz) || 1;
  fx /= fLen; fy /= fLen; fz /= fLen;

  // Choose an orbit target along the camera's forward ray near the scene center
  // so the initial view is identical to the embedded camera and orbiting feels centered.
  const toCenterX = bounds.center[0] - eyeX;
  const toCenterY = bounds.center[1] - eyeY;
  const toCenterZ = bounds.center[2] - eyeZ;
  const projDist = toCenterX * fx + toCenterY * fy + toCenterZ * fz;
  const distance = projDist > radius * 0.15 ? projDist : Math.max(radius * 2.5, 1);

  const target: [number, number, number] = [
    eyeX + fx * distance,
    eyeY + fy * distance,
    eyeZ + fz * distance,
  ];

  // Vector from target to eye = -fwd * distance
  const dx = eyeX - target[0];
  const dy = eyeY - target[1];
  const dz = eyeZ - target[2];
  const yaw = Math.atan2(dx, dz);
  const pitch = Math.max(
    -MAX_PITCH,
    Math.min(MAX_PITCH, Math.asin(Math.max(-1, Math.min(1, dy / Math.max(1e-6, distance))))),
  );

  const fovDeg = Math.max(
    STAMP_3D_MIN_FOV,
    Math.min(STAMP_3D_MAX_FOV, Math.round((resolved.yfov * 180) / Math.PI)),
  );

  return {
    target,
    yaw,
    pitch,
    distance,
    fovDeg,
    type: resolved.type,
    orthoYmag: Math.max(1e-4, resolved.ymag || radius),
    znear: Math.max(1e-4, resolved.znear),
    sceneRadius: radius,
    aspectHint,
  };
}

/** Convert interactive camera state into a `ResolvedCamera` for preview & stamping. */
export function stampCameraToResolved(cam: Stamp3dCameraState): ResolvedCamera {
  const cosP = Math.cos(cam.pitch);
  const sinP = Math.sin(cam.pitch);
  const sinY = Math.sin(cam.yaw);
  const cosY = Math.cos(cam.yaw);

  const eye: [number, number, number] = [
    cam.target[0] + cam.distance * sinY * cosP,
    cam.target[1] + cam.distance * sinP,
    cam.target[2] + cam.distance * cosY * cosP,
  ];
  const worldMatrix = mat4CameraWorld(eye, cam.target);
  const viewMatrix = mat4Invert(worldMatrix);
  const yfov = (Math.max(STAMP_3D_MIN_FOV, Math.min(STAMP_3D_MAX_FOV, cam.fovDeg)) * Math.PI) / 180;
  const znear = Math.max(1e-4, Math.min(cam.znear, cam.distance * 0.01));
  return {
    type: cam.type,
    worldMatrix,
    viewMatrix,
    yfov,
    znear,
    xmag: cam.orthoYmag,
    ymag: cam.orthoYmag,
  };
}

export function orbitStampCamera(
  cam: Stamp3dCameraState,
  dxPx: number,
  dyPx: number,
): Stamp3dCameraState {
  const sensitivity = 0.008;
  return {
    ...cam,
    target: [...cam.target],
    yaw: cam.yaw - dxPx * sensitivity,
    pitch: Math.max(-MAX_PITCH, Math.min(MAX_PITCH, cam.pitch + dyPx * sensitivity)),
  };
}

export function panStampCamera(
  cam: Stamp3dCameraState,
  dxPx: number,
  dyPx: number,
  viewportHeightPx: number,
): Stamp3dCameraState {
  const resolved = stampCameraToResolved(cam);
  const m = resolved.worldMatrix;
  // Camera right (+X) and up (+Y) vectors in world space
  const rx = m[0]!, ry = m[1]!, rz = m[2]!;
  const ux = m[4]!, uy = m[5]!, uz = m[6]!;

  const h = Math.max(60, viewportHeightPx);
  const worldHeight =
    cam.type === "orthographic"
      ? cam.orthoYmag * 2
      : 2 * cam.distance * Math.tan((cam.fovDeg * Math.PI) / 360);
  const unitsPerPx = worldHeight / h;

  const shiftX = -dxPx * unitsPerPx;
  const shiftY = dyPx * unitsPerPx;
  return {
    ...cam,
    target: [
      cam.target[0] + rx * shiftX + ux * shiftY,
      cam.target[1] + ry * shiftX + uy * shiftY,
      cam.target[2] + rz * shiftX + uz * shiftY,
    ],
  };
}

export function zoomStampCamera(
  cam: Stamp3dCameraState,
  factor: number,
): Stamp3dCameraState {
  const clamped = Math.max(0.25, Math.min(4, factor));
  const minDist = Math.max(0.02, cam.sceneRadius * 0.15);
  const maxDist = Math.max(100, cam.sceneRadius * 50);
  if (cam.type === "orthographic") {
    return {
      ...cam,
      target: [...cam.target],
      orthoYmag: Math.max(minDist * 0.25, Math.min(maxDist, cam.orthoYmag * clamped)),
    };
  }
  return {
    ...cam,
    target: [...cam.target],
    distance: Math.max(minDist, Math.min(maxDist, cam.distance * clamped)),
  };
}

export function setStampCameraFov(
  cam: Stamp3dCameraState,
  fovDeg: number,
): Stamp3dCameraState {
  return {
    ...cam,
    target: [...cam.target],
    type: "perspective",
    fovDeg: Math.max(STAMP_3D_MIN_FOV, Math.min(STAMP_3D_MAX_FOV, Math.round(fovDeg))),
  };
}

// ------------------------------------------------------------
// Session Library Actions
// ------------------------------------------------------------

export function getActiveStamp3dAsset(): Stamp3dAsset | null {
  const { assets, activeAssetId } = stamp3dLibraryStore.get();
  if (!activeAssetId) return assets[0] ?? null;
  return assets.find((a) => a.id === activeAssetId) ?? assets[0] ?? null;
}

export function resetStamp3dCamera(): void {
  const asset = getActiveStamp3dAsset();
  if (!asset) return;
  stamp3dSessionStore.update((s) => ({
    ...s,
    camera: cloneStampCamera(asset.defaultCamera),
  }));
}

export function selectStamp3dAsset(id: string): void {
  const { assets } = stamp3dLibraryStore.get();
  const asset = assets.find((a) => a.id === id);
  if (!asset) return;
  stamp3dLibraryStore.update((s) => ({ ...s, activeAssetId: asset.id }));
  const firstAnim = asset.scene.animations.length > 0 ? 0 : -1;
  const frameCount =
    firstAnim >= 0
      ? Math.max(1, Math.round(asset.scene.animations[firstAnim]!.duration * 24) + 1)
      : 1;
  stamp3dSessionStore.update((s) => ({
    ...s,
    camera: cloneStampCamera(asset.defaultCamera),
    animationIndex: firstAnim,
    animFrame: 0,
    animFrameCount: frameCount,
  }));
}

export function setStamp3dAnimation(animationIndex: number, fps = 24): void {
  const asset = getActiveStamp3dAsset();
  if (!asset) return;
  const valid =
    animationIndex >= 0 && animationIndex < asset.scene.animations.length
      ? animationIndex
      : -1;
  const frameCount =
    valid >= 0
      ? Math.max(1, Math.round(asset.scene.animations[valid]!.duration * Math.max(1, fps)) + 1)
      : 1;
  stamp3dSessionStore.update((s) => ({
    ...s,
    animationIndex: valid,
    animFrame: 0,
    animFrameCount: frameCount,
  }));
}

export function importGlbBuffer(
  filename: string,
  buffer: ArrayBuffer,
): Stamp3dAsset {
  const scene = parseGlb(buffer);
  const defaultCamera = extractDefaultStampCamera(scene);
  const resolved = stampCameraToResolved(defaultCamera);
  const thumbnail = renderGlbThumbnailDataUrl(scene, resolved, 96);
  const cleanName = filename.replace(/\.glb$/i, "").trim() || `Model ${nextAssetSeq}`;
  const asset: Stamp3dAsset = {
    id: `glb_${nextAssetSeq++}`,
    name: cleanName,
    scene,
    thumbnail,
    defaultCamera,
  };
  stamp3dLibraryStore.update((s) => ({
    assets: [...s.assets, asset],
    activeAssetId: asset.id,
  }));
  selectStamp3dAsset(asset.id);
  return asset;
}

export function pickAndImportGlbAssets(): Promise<Stamp3dAsset[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".glb,model/gltf-binary";
    input.multiple = true;
    input.onchange = async () => {
      const files = Array.from(input.files ?? []);
      const imported: Stamp3dAsset[] = [];
      for (const file of files) {
        try {
          const buf = await file.arrayBuffer();
          imported.push(importGlbBuffer(file.name, buf));
        } catch (err) {
          console.error(`Failed to import ${file.name}:`, err);
        }
      }
      resolve(imported);
    };
    input.click();
  });
}
