/**
 * 3D Stamp Controller — treats a live 3D GLB viewport like a symbol in the work area.
 *
 * - Renders a live 3D preview directly inside a transformable world-space box
 *   using the GLB's default embedded camera (or auto-frame fallback).
 * - Box handles resize and rotate the viewport just like a symbol (via `drawTransformChrome`).
 * - Dragging inside orbits the 3D camera (Shift = pan, Alt = zoom, or use Tool Settings drag mode).
 * - Wheel over the box zooms the 3D camera (Shift + wheel adjusts FOV).
 * - Dragging the box edge (or Move mode) repositions the viewport box on the stage.
 * - Pressing Enter or clicking Stamp bakes the exact current 3D view into vector fills
 *   at the viewport box's exact world position, size, and rotation.
 */
import type { CanvasConfig, Point } from "../geometry/types";
import { pixelToViewport } from "../geometry/coords";
import type { Camera } from "../render/camera";
import type { ChromeLayer } from "../render/chrome-layer";
import { scheduler, Surface } from "../render/frame-scheduler";
import { drawTransformChrome } from "../render/selection-chrome";
import type { SelectionHandleId } from "../render/selection-types";
import type { StageRenderer } from "../render/stage-renderer";
import type { DocumentManager } from "../document/document";
import type { Tracer } from "../tracing/potrace-tracer";
import {
  PaintMode,
  VectorLayer,
  mulAffine,
  type Affine,
} from "../vector/kernel";
import { encodeLayerContent } from "../vector/content";
import { parseSvgRings } from "../vector/rings";
import { fitNativeQuadratics } from "./direct-select/fit-curve";
import {
  configStore,
  modifiersStore,
  stageStore,
  toolStore,
} from "../state/index";
import {
  cloneStampCamera,
  getActiveStamp3dAsset,
  orbitStampCamera,
  panStampCamera,
  pickAndImportGlbAssets,
  resetStamp3dCamera,
  stamp3dLibraryStore,
  stamp3dSessionStore,
  stampCameraToResolved,
  setStampCameraFov,
  zoomStampCamera,
  type Stamp3dCameraState,
} from "../tools/stamp-3d-library";
import {
  renderGlbColorMasks,
  renderGlbPreviewCanvas,
} from "../tools/stamp-3d-preview";

export interface Stamp3dViewportBox {
  /** Center in world/stage coordinates. */
  cx: number;
  cy: number;
  /** Size in world/stage coordinates. */
  width: number;
  height: number;
  /** Rotation in radians (clockwise in screen/stage Y-down space). */
  rotation: number;
}

type ActiveGesture =
  | { kind: "orbit"; lastScreen: Point }
  | { kind: "pan"; lastScreen: Point }
  | { kind: "zoom"; lastScreen: Point }
  | { kind: "move"; startWorld: Point; origCx: number; origCy: number }
  | {
      kind: "rotate";
      startAngle: number;
      origRotation: number;
      cursorScreen: Point;
    }
  | {
      kind: "resize";
      handle: Exclude<SelectionHandleId, "rotate" | "pivot">;
      origBox: Stamp3dViewportBox;
      anchorLocal: Point;
    };

export type Stamp3dMenuDragKind = "move" | "orbit" | "pan" | "zoom";

type MenuDragSession =
  | { kind: "move"; origCx: number; origCy: number }
  | { kind: "orbit"; origCam: Stamp3dCameraState }
  | { kind: "pan"; origCam: Stamp3dCameraState; viewportHeightPx: number }
  | { kind: "zoom"; origCam: Stamp3dCameraState };

const MIN_BOX_WORLD = 24;
const HANDLE_HIT_PX = 14;
const HANDLE_HIT_TOUCH_PX = 28;
const BORDER_HIT_PX = 13;
const BORDER_HIT_TOUCH_PX = 24;

const RESIZE_CURSORS = ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"] as const;

function resizeCursorForHandle(
  handle: Exclude<SelectionHandleId, "rotate" | "pivot">,
  rotationRad: number,
): string {
  const baseAngles: Record<Exclude<SelectionHandleId, "rotate" | "pivot">, number> = {
    e: 0,
    w: 0,
    se: Math.PI / 4,
    nw: Math.PI / 4,
    s: Math.PI / 2,
    n: Math.PI / 2,
    sw: (3 * Math.PI) / 4,
    ne: (3 * Math.PI) / 4,
  };
  const angle = baseAngles[handle] + rotationRad;
  const idx = ((Math.round(angle / (Math.PI / 4)) % 4) + 4) % 4;
  return RESIZE_CURSORS[idx]!;
}

export class Stamp3dController {
  private config: CanvasConfig;
  private renderer: StageRenderer;
  private camera: Camera;
  private chromeLayer: ChromeLayer;
  private documentManager: DocumentManager;
  private tracer: Tracer;
  private onSnapshot?: () => void;
  private onFramesStamped?: () => void;

  private box: Stamp3dViewportBox | null = null;
  private gesture: ActiveGesture | null = null;
  private menuDrag: MenuDragSession | null = null;
  private hoveredBorder = false;
  private active = false;
  private stamping = false;
  private lastAssetId: string | null = null;
  private previewCacheKey = "";
  private previewCacheCanvas: HTMLCanvasElement | null = null;

  constructor(
    renderer: StageRenderer,
    camera: Camera,
    chromeLayer: ChromeLayer,
    documentManager: DocumentManager,
    tracer: Tracer,
  ) {
    this.renderer = renderer;
    this.camera = camera;
    this.chromeLayer = chromeLayer;
    this.documentManager = documentManager;
    this.tracer = tracer;
    this.config = configStore.get();

    configStore.subscribe((config) => {
      this.config = config;
      if (this.active) this.drawUI();
    });
    stamp3dLibraryStore.subscribe((lib) => {
      if (lib.activeAssetId !== this.lastAssetId) {
        this.lastAssetId = lib.activeAssetId;
        if (this.active) {
          this.ensureBoxForActiveAsset(true);
          this.drawUI();
        }
      } else if (this.active) {
        this.drawUI();
      }
    });
    stamp3dSessionStore.subscribe(() => {
      if (this.active) this.drawUI();
    });
  }

  setSnapshotCallback(cb: () => void): void {
    this.onSnapshot = cb;
  }

  setFramesStampedCallback(cb: () => void): void {
    this.onFramesStamped = cb;
  }

  setActive(active: boolean): void {
    if (this.active === active) return;
    this.active = active;
    this.gesture = null;
    this.menuDrag = null;
    this.hoveredBorder = false;
    if (active) {
      this.ensureBoxForActiveAsset(false);
      this.drawUI();
    } else {
      this.chromeLayer.clear();
    }
  }

  isActive(): boolean {
    return this.active;
  }

  hasAsset(): boolean {
    return getActiveStamp3dAsset() !== null;
  }

  isMenuDragActive(): boolean {
    return this.menuDrag !== null;
  }

  /** Reset both the 3D camera view and the viewport box position, size, and rotation. */
  resetViewAndPosition(): void {
    resetStamp3dCamera();
    this.box = null;
    this.gesture = null;
    this.menuDrag = null;
    this.hoveredBorder = false;
    this.previewCacheKey = "";
    this.ensureBoxForActiveAsset(true);
    if (this.active) this.drawUI();
  }

  /** Screen-space AABB of the (possibly rotated) 3D viewport box in viewport CSS px. */
  getScreenBounds(): { x: number; y: number; width: number; height: number } | null {
    if (!this.active) return null;
    this.ensureBoxForActiveAsset(false);
    const info = this.getScreenBoxInfo();
    if (!info) return null;
    const { centerScreen, sw, sh, totalRot } = info;
    const absC = Math.abs(Math.cos(totalRot));
    const absS = Math.abs(Math.sin(totalRot));
    const bbW = sw * absC + sh * absS;
    const bbH = sw * absS + sh * absC;
    return {
      x: centerScreen.x - bbW * 0.5,
      y: centerScreen.y - bbH * 0.5,
      width: bbW,
      height: bbH,
    };
  }

  /** Compact key representing the current box geometry for contextual menu positioning. */
  getBoxKey(): string {
    if (!this.box) return "";
    return [
      Math.round(this.box.cx),
      Math.round(this.box.cy),
      Math.round(this.box.width),
      Math.round(this.box.height),
      Math.round(this.box.rotation * 100),
    ].join(",");
  }

  // ------------------------------------------------------------
  // Contextual Menu Drags (Move, Orbit, Pan, Zoom)
  // ------------------------------------------------------------

  beginMenuDrag(kind: Stamp3dMenuDragKind): boolean {
    if (!this.active || !this.hasAsset()) return false;
    this.ensureBoxForActiveAsset(false);
    if (!this.box) return false;

    if (kind === "move") {
      this.menuDrag = {
        kind: "move",
        origCx: this.box.cx,
        origCy: this.box.cy,
      };
      return true;
    }

    const cam = stamp3dSessionStore.get().camera;
    if (!cam) return false;

    if (kind === "orbit") {
      this.menuDrag = { kind: "orbit", origCam: cloneStampCamera(cam) };
      return true;
    }

    if (kind === "pan") {
      const info = this.getScreenBoxInfo();
      this.menuDrag = {
        kind: "pan",
        origCam: cloneStampCamera(cam),
        viewportHeightPx: info?.sh ?? 240,
      };
      return true;
    }

    if (kind === "zoom") {
      this.menuDrag = { kind: "zoom", origCam: cloneStampCamera(cam) };
      return true;
    }

    return false;
  }

  updateMenuDrag(kind: Stamp3dMenuDragKind, dxScreen: number, dyScreen: number): void {
    if (!this.menuDrag || this.menuDrag.kind !== kind || !this.box) return;

    if (this.menuDrag.kind === "move") {
      const worldDelta = this.camera.screenDeltaToWorld(dxScreen, dyScreen);
      let dx = worldDelta.x;
      let dy = worldDelta.y;
      if (modifiersStore.get().shift) {
        if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
        else dx = 0;
      }
      this.box = {
        ...this.box,
        cx: this.menuDrag.origCx + dx,
        cy: this.menuDrag.origCy + dy,
      };
      this.drawUI();
      return;
    }

    if (this.menuDrag.kind === "orbit") {
      const nextCam = orbitStampCamera(this.menuDrag.origCam, dxScreen, dyScreen);
      stamp3dSessionStore.update((s) => ({ ...s, camera: nextCam }));
      return;
    }

    if (this.menuDrag.kind === "pan") {
      const nextCam = panStampCamera(
        this.menuDrag.origCam,
        dxScreen,
        dyScreen,
        this.menuDrag.viewportHeightPx,
      );
      stamp3dSessionStore.update((s) => ({ ...s, camera: nextCam }));
      return;
    }

    if (this.menuDrag.kind === "zoom") {
      // Dragging right zooms in; dragging left zooms out.
      const factor = Math.pow(1.006, -dxScreen);
      const nextCam = zoomStampCamera(this.menuDrag.origCam, factor);
      stamp3dSessionStore.update((s) => ({ ...s, camera: nextCam }));
    }
  }

  endMenuDrag(): void {
    if (!this.menuDrag) return;
    this.menuDrag = null;
    if (this.active) this.drawUI();
  }

  /** Hover hit-test: updates border hover highlight and returns the CSS cursor. */
  handleHover(point: Point): string {
    if (!this.active) return "default";
    if (this.gesture) {
      if (this.gesture.kind === "move") return "move";
      if (this.gesture.kind === "zoom") return "ns-resize";
      return "grabbing";
    }

    const screen = pixelToViewport(point, this.config);
    const info = this.getScreenBoxInfo();
    const local = this.screenToBoxLocal(screen);
    let nextHoveredBorder = false;
    let cursor = "default";

    if (info && local) {
      if (!this.hasAsset()) {
        if (this.isInsideBox(local, info.sw, info.sh)) {
          cursor = "pointer";
        }
      } else {
        const handle = this.hitTestHandle(local, info.sw, info.sh);
        if (handle === "rotate") {
          cursor = "grab";
        } else if (handle && handle !== "pivot") {
          cursor = resizeCursorForHandle(handle, info.totalRot);
        } else if (this.isOnBoxBorder(local, info.sw, info.sh)) {
          nextHoveredBorder = true;
          cursor = "move";
        } else if (this.isInsideBox(local, info.sw, info.sh)) {
          const mods = modifiersStore.get();
          const dragMode = stamp3dSessionStore.get().dragMode;
          if (dragMode === "move") cursor = "move";
          else if (mods.alt || dragMode === "zoom") cursor = "ns-resize";
          else cursor = "grab";
        }
      }
    }

    if (nextHoveredBorder !== this.hoveredBorder) {
      this.hoveredBorder = nextHoveredBorder;
      this.drawUI();
    }
    return cursor;
  }

  private ensureBoxForActiveAsset(resetAspect: boolean): void {
    const asset = getActiveStamp3dAsset();
    const stage = stageStore.get();
    const sw = Math.max(64, stage.width);
    const sh = Math.max(64, stage.height);

    if (asset && !stamp3dSessionStore.get().camera) {
      stamp3dSessionStore.update((s) => ({
        ...s,
        camera: cloneStampCamera(asset.defaultCamera),
      }));
    }

    if (!this.box) {
      const aspect = asset?.defaultCamera.aspectHint ?? sw / sh;
      const clampedAspect = Math.max(0.35, Math.min(3, aspect));
      let w = sw * 0.62;
      let h = w / clampedAspect;
      if (h > sh * 0.62) {
        h = sh * 0.62;
        w = h * clampedAspect;
      }
      this.box = {
        cx: sw * 0.5,
        cy: sh * 0.5,
        width: Math.max(MIN_BOX_WORLD, w),
        height: Math.max(MIN_BOX_WORLD, h),
        rotation: 0,
      };
    } else if (resetAspect && asset?.defaultCamera.aspectHint) {
      const clampedAspect = Math.max(0.35, Math.min(3, asset.defaultCamera.aspectHint));
      const area = this.box.width * this.box.height;
      const w = Math.sqrt(area * clampedAspect);
      const h = w / clampedAspect;
      this.box = {
        ...this.box,
        width: Math.max(MIN_BOX_WORLD, w),
        height: Math.max(MIN_BOX_WORLD, h),
      };
    }
  }

  // ------------------------------------------------------------
  // Coordinate helpers between screen and box-local space
  // ------------------------------------------------------------

  private getScreenBoxInfo() {
    if (!this.box) return null;
    const centerScreen = this.camera.worldToScreen(this.box.cx, this.box.cy);
    const zoom = this.camera.zoom;
    const totalRot = this.box.rotation + this.camera.rotation;
    const sw = this.box.width * zoom;
    const sh = this.box.height * zoom;
    return {
      centerScreen,
      sw,
      sh,
      totalRot,
      zoom,
    };
  }

  /** Convert a viewport (CSS px) screen point into box-local pixel coords centered at (0, 0). */
  private screenToBoxLocal(screen: Point): Point | null {
    const info = this.getScreenBoxInfo();
    if (!info) return null;
    const dx = screen.x - info.centerScreen.x;
    const dy = screen.y - info.centerScreen.y;
    const c = Math.cos(-info.totalRot);
    const s = Math.sin(-info.totalRot);
    return {
      x: dx * c - dy * s,
      y: dx * s + dy * c,
    };
  }

  private hitTestHandle(
    local: Point,
    sw: number,
    sh: number,
    pointerType?: "mouse" | "touch" | "pen",
  ): SelectionHandleId | null {
    const hw = sw * 0.5;
    const hh = sh * 0.5;
    const hitPx = pointerType === "touch" ? HANDLE_HIT_TOUCH_PX : HANDLE_HIT_PX;
    const handles: Array<{ id: SelectionHandleId; x: number; y: number }> = [
      { id: "rotate", x: 0, y: -hh - 30 },
      { id: "nw", x: -hw, y: -hh },
      { id: "n", x: 0, y: -hh },
      { id: "ne", x: hw, y: -hh },
      { id: "e", x: hw, y: 0 },
      { id: "se", x: hw, y: hh },
      { id: "s", x: 0, y: hh },
      { id: "sw", x: -hw, y: hh },
      { id: "w", x: -hw, y: 0 },
    ];
    for (const h of handles) {
      if (Math.hypot(local.x - h.x, local.y - h.y) <= hitPx) {
        return h.id;
      }
    }
    return null;
  }

  private isInsideBox(local: Point, sw: number, sh: number): boolean {
    return Math.abs(local.x) <= sw * 0.5 && Math.abs(local.y) <= sh * 0.5;
  }

  private isOnBoxBorder(
    local: Point,
    sw: number,
    sh: number,
    pointerType?: "mouse" | "touch" | "pen",
  ): boolean {
    const hw = sw * 0.5;
    const hh = sh * 0.5;
    const borderPx = pointerType === "touch" ? BORDER_HIT_TOUCH_PX : BORDER_HIT_PX;
    const inOuter =
      Math.abs(local.x) <= hw + borderPx &&
      Math.abs(local.y) <= hh + borderPx;
    const inInner =
      Math.abs(local.x) < Math.max(0, hw - borderPx) &&
      Math.abs(local.y) < Math.max(0, hh - borderPx);
    return inOuter && !inInner;
  }

  // ------------------------------------------------------------
  // Pointer & Wheel Interaction
  // ------------------------------------------------------------

  handleStart(point: Point): void {
    if (!this.active) return;
    const screen = pixelToViewport(point, this.config);
    this.ensureBoxForActiveAsset(false);

    const asset = getActiveStamp3dAsset();
    if (!asset) {
      // Clicking the empty viewport opens the .glb file picker right away.
      const local = this.screenToBoxLocal(screen);
      const info = this.getScreenBoxInfo();
      if (local && info && this.isInsideBox(local, info.sw, info.sh)) {
        void pickAndImportGlbAssets();
      }
      return;
    }

    const info = this.getScreenBoxInfo();
    const local = this.screenToBoxLocal(screen);
    if (!info || !local || !this.box) return;

    // 1. Transform handles (resize / rotate, just like a symbol)
    const handle = this.hitTestHandle(local, info.sw, info.sh, point.pointerType);
    if (handle === "rotate") {
      const startAngle = Math.atan2(
        screen.y - info.centerScreen.y,
        screen.x - info.centerScreen.x,
      );
      this.gesture = {
        kind: "rotate",
        startAngle,
        origRotation: this.box.rotation,
        cursorScreen: screen,
      };
      this.drawUI();
      return;
    }
    if (handle && handle !== "pivot") {
      const hw = this.box.width * 0.5;
      const hh = this.box.height * 0.5;
      const anchorLocal: Point = {
        x: handle.includes("w") ? hw : handle.includes("e") ? -hw : 0,
        y: handle.includes("n") ? hh : handle.includes("s") ? -hh : 0,
      };
      this.gesture = {
        kind: "resize",
        handle,
        origBox: { ...this.box },
        anchorLocal,
      };
      return;
    }

    // 2. Border rim -> move the 3D viewport box
    if (this.isOnBoxBorder(local, info.sw, info.sh, point.pointerType)) {
      const startWorld = this.camera.screenToWorld(screen.x, screen.y);
      this.gesture = {
        kind: "move",
        startWorld,
        origCx: this.box.cx,
        origCy: this.box.cy,
      };
      return;
    }

    // 3. Inside the 3D viewport box -> camera orbit / pan / zoom or move
    if (this.isInsideBox(local, info.sw, info.sh)) {
      const mods = modifiersStore.get();
      const dragMode = stamp3dSessionStore.get().dragMode;
      if (dragMode === "move") {
        const startWorld = this.camera.screenToWorld(screen.x, screen.y);
        this.gesture = {
          kind: "move",
          startWorld,
          origCx: this.box.cx,
          origCy: this.box.cy,
        };
      } else if (mods.shift || dragMode === "pan") {
        this.gesture = { kind: "pan", lastScreen: screen };
      } else if (mods.alt || dragMode === "zoom") {
        this.gesture = { kind: "zoom", lastScreen: screen };
      } else {
        this.gesture = { kind: "orbit", lastScreen: screen };
      }
    }
  }

  handleMove(point: Point): void {
    if (!this.active || !this.gesture || !this.box) return;
    const screen = pixelToViewport(point, this.config);
    const mods = modifiersStore.get();

    if (this.gesture.kind === "orbit") {
      const dx = screen.x - this.gesture.lastScreen.x;
      const dy = screen.y - this.gesture.lastScreen.y;
      this.gesture.lastScreen = screen;
      const cam = stamp3dSessionStore.get().camera;
      if (cam) {
        stamp3dSessionStore.update((s) => ({
          ...s,
          camera: orbitStampCamera(cam, dx, dy),
        }));
      }
      return;
    }

    if (this.gesture.kind === "pan") {
      const dx = screen.x - this.gesture.lastScreen.x;
      const dy = screen.y - this.gesture.lastScreen.y;
      this.gesture.lastScreen = screen;
      const info = this.getScreenBoxInfo();
      const cam = stamp3dSessionStore.get().camera;
      if (cam && info) {
        stamp3dSessionStore.update((s) => ({
          ...s,
          camera: panStampCamera(cam, dx, dy, info.sh),
        }));
      }
      return;
    }

    if (this.gesture.kind === "zoom") {
      const dy = screen.y - this.gesture.lastScreen.y;
      this.gesture.lastScreen = screen;
      const cam = stamp3dSessionStore.get().camera;
      if (cam) {
        const factor = Math.pow(1.008, dy);
        stamp3dSessionStore.update((s) => ({
          ...s,
          camera: zoomStampCamera(cam, factor),
        }));
      }
      return;
    }

    if (this.gesture.kind === "move") {
      const world = this.camera.screenToWorld(screen.x, screen.y);
      let dx = world.x - this.gesture.startWorld.x;
      let dy = world.y - this.gesture.startWorld.y;
      if (mods.shift) {
        if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
        else dx = 0;
      }
      this.box = {
        ...this.box,
        cx: this.gesture.origCx + dx,
        cy: this.gesture.origCy + dy,
      };
      this.drawUI();
      return;
    }

    if (this.gesture.kind === "rotate") {
      const info = this.getScreenBoxInfo();
      if (!info) return;
      const curAngle = Math.atan2(
        screen.y - info.centerScreen.y,
        screen.x - info.centerScreen.x,
      );
      let nextRot = this.gesture.origRotation + (curAngle - this.gesture.startAngle);
      if (mods.shift) {
        const snap = Math.PI / 12; // 15°
        nextRot = Math.round(nextRot / snap) * snap;
      }
      this.box = { ...this.box, rotation: nextRot };
      this.gesture.cursorScreen = screen;
      this.drawUI();
      return;
    }

    if (this.gesture.kind === "resize") {
      const { handle, origBox, anchorLocal } = this.gesture;
      const world = this.camera.screenToWorld(screen.x, screen.y);
      const dx = world.x - origBox.cx;
      const dy = world.y - origBox.cy;
      const c = Math.cos(-origBox.rotation);
      const s = Math.sin(-origBox.rotation);
      const lx = dx * c - dy * s;
      const ly = dx * s + dy * c;

      let newW = origBox.width;
      let newH = origBox.height;
      const affectsX = handle.includes("e") || handle.includes("w");
      const affectsY = handle.includes("n") || handle.includes("s");

      if (handle.includes("e")) newW = Math.max(MIN_BOX_WORLD, lx - anchorLocal.x);
      else if (handle.includes("w")) newW = Math.max(MIN_BOX_WORLD, anchorLocal.x - lx);

      if (handle.includes("s")) newH = Math.max(MIN_BOX_WORLD, ly - anchorLocal.y);
      else if (handle.includes("n")) newH = Math.max(MIN_BOX_WORLD, anchorLocal.y - ly);

      if (mods.shift && affectsX && affectsY) {
        const aspect = origBox.width / Math.max(1e-6, origBox.height);
        if (newW / origBox.width >= newH / origBox.height) {
          newH = Math.max(MIN_BOX_WORLD, newW / aspect);
        } else {
          newW = Math.max(MIN_BOX_WORLD, newH * aspect);
        }
      }

      const newCenterLocalX = handle.includes("e")
        ? anchorLocal.x + newW * 0.5
        : handle.includes("w")
          ? anchorLocal.x - newW * 0.5
          : 0;
      const newCenterLocalY = handle.includes("s")
        ? anchorLocal.y + newH * 0.5
        : handle.includes("n")
          ? anchorLocal.y - newH * 0.5
          : 0;

      const cf = Math.cos(origBox.rotation);
      const sf = Math.sin(origBox.rotation);
      this.box = {
        cx: origBox.cx + newCenterLocalX * cf - newCenterLocalY * sf,
        cy: origBox.cy + newCenterLocalX * sf + newCenterLocalY * cf,
        width: newW,
        height: newH,
        rotation: origBox.rotation,
      };
      this.drawUI();
    }
  }

  handleEnd(): void {
    if (!this.gesture) return;
    this.gesture = null;
    if (this.active) this.drawUI();
  }

  handleCancel(): void {
    this.gesture = null;
    if (this.active) this.drawUI();
  }

  /**
   * Handle mouse wheel over the 3D viewport box:
   * - Normal wheel: zoom 3D camera
   * - Shift + wheel: change 3D camera FOV
   * Returns true if the wheel event was inside the 3D box and consumed.
   */
  handleWheel(
    viewportX: number,
    viewportY: number,
    deltaY: number,
    shiftKey: boolean,
  ): boolean {
    if (!this.active || toolStore.get() !== "stamp-3d") return false;
    if (!getActiveStamp3dAsset()) return false;
    const info = this.getScreenBoxInfo();
    const local = this.screenToBoxLocal({ x: viewportX, y: viewportY });
    if (!info || !local || !this.isInsideBox(local, info.sw, info.sh)) {
      return false;
    }
    const cam = stamp3dSessionStore.get().camera;
    if (!cam) return false;
    if (shiftKey) {
      const step = deltaY > 0 ? 2 : -2;
      stamp3dSessionStore.update((s) => ({
        ...s,
        camera: setStampCameraFov(cam, cam.fovDeg + step),
      }));
    } else {
      const factor = Math.pow(1.0015, deltaY);
      stamp3dSessionStore.update((s) => ({
        ...s,
        camera: zoomStampCamera(cam, factor),
      }));
    }
    return true;
  }

  // ------------------------------------------------------------
  // Stamping (Bake 3D View into Vector Fills)
  // ------------------------------------------------------------

  private boxLocalToWorldAffine(box: Stamp3dViewportBox): Affine {
    const c = Math.cos(box.rotation);
    const s = Math.sin(box.rotation);
    const hw = box.width * 0.5;
    const hh = box.height * 0.5;
    // x' = c*(x - hw) - s*(y - hh) + cx
    // y' = s*(x - hw) + c*(y - hh) + cy
    return [
      c,
      s,
      -s,
      c,
      box.cx - c * hw + s * hh,
      box.cy - s * hw - c * hh,
    ];
  }

  /**
   * Render one frame to discrete WebGL color masks (Z-buffer + smooth per-pixel
   * N·L shading), trace each mask with Potrace, fit native quadratics, and
   * paint into a native DCEL layer (or directly onto the active layer).
   */
  private async traceFrameToRings(
    timeSec: number,
  ): Promise<Array<{ fill: number; rings: ReturnType<typeof fitNativeQuadratics> }>> {
    const asset = getActiveStamp3dAsset();
    const session = stamp3dSessionStore.get();
    if (!asset || !session.camera || !this.box) return [];

    const box = this.box;
    const resolvedCam = stampCameraToResolved(session.camera);
    const animations =
      session.animationIndex >= 0 &&
      session.animationIndex < asset.scene.animations.length
        ? [asset.scene.animations[session.animationIndex]!]
        : [];

    // Supersample 2x for smooth sub-pixel contour tracing, staying safely under
    // Potrace's MAX_POTRACE_PIXELS (1,200,000) so large regions are never skipped.
    const maxDim = 960;
    let baseScale = Math.min(2, maxDim / Math.max(1, box.width, box.height));
    let renderW = Math.max(16, Math.round(box.width * baseScale));
    let renderH = Math.max(16, Math.round(box.height * baseScale));
    if (renderW * renderH > 900_000) {
      const shrink = Math.sqrt(900_000 / (renderW * renderH));
      renderW = Math.max(16, Math.floor(renderW * shrink));
      renderH = Math.max(16, Math.floor(renderH * shrink));
    }

    const masks = renderGlbColorMasks(
      asset.scene,
      resolvedCam,
      renderW,
      renderH,
      {
        colorMode: session.colorMode,
        shadows: session.shadows,
        animations,
        timeSec,
      },
      Math.max(1000, session.camera.distance * 20),
    );
    if (!masks || masks.regions.length === 0) return [];

    const boxToWorld = this.boxLocalToWorldAffine(box);
    const sx = box.width / masks.width;
    const sy = box.height / masks.height;
    const palette = this.renderer.getPalette();
    const traced: Array<{ fill: number; rings: ReturnType<typeof fitNativeQuadratics> }> = [];
    const quadTolWorld = Math.max(0.05, 0.3 * Math.max(sx, sy));

    for (const region of masks.regions) {
      const svg = await this.tracer.trace(region.canvas, {
        turdsize: 2,
        opttolerance: 0.45,
        alphamax: 1.0,
      });
      if (!svg) continue;

      // Map cropped mask pixels -> box-local coords -> rotated/scaled world coords.
      const maskToBox: Affine = [
        sx,
        0,
        0,
        sy,
        region.offsetX * sx,
        region.offsetY * sy,
      ];
      const xf = mulAffine(boxToWorld, maskToBox);
      const rawRings = parseSvgRings(svg, xf);
      if (rawRings.length === 0) continue;

      const rings = fitNativeQuadratics(rawRings, quadTolWorld);
      const fill = palette.fillFor(region.hex);
      traced.push({ fill, rings });
    }

    return traced;
  }

  /** Stamp the live 3D viewport onto the active vector layer via Potrace. */
  async stampCurrentFrame(): Promise<boolean> {
    if (this.stamping) return false;
    const asset = getActiveStamp3dAsset();
    const session = stamp3dSessionStore.get();
    if (!asset || !session.camera || !this.box) return false;

    this.stamping = true;
    try {
      const fps = Math.max(1, this.documentManager.getFrameRate());
      const timeSec = session.animationIndex >= 0 ? session.animFrame / fps : 0;
      const traced = await this.traceFrameToRings(timeSec);
      if (traced.length === 0) return false;

      let painted = false;
      if (this.renderer.isEmfActive()) {
        const cells = this.renderer.editableCells("active");
        for (const { layerId, cell } of cells) {
          for (const item of traced) {
            if (this.renderer.paintCell(layerId, cell.frame, item.rings, item.fill, PaintMode.Over)) {
              painted = true;
            }
          }
        }
      } else {
        for (const item of traced) {
          if (this.renderer.paint(item.rings, item.fill, PaintMode.Over)) {
            painted = true;
          }
        }
      }

      if (painted) {
        scheduler.invalidate(Surface.STAGE);
        this.onSnapshot?.();
      }
      return painted;
    } finally {
      this.stamping = false;
    }
  }

  /**
   * Stamp all frames of the selected embedded GLB animation onto a new native
   * DCEL vector layer starting at the current timeline frame.
   */
  async stampAnimation(): Promise<boolean> {
    if (this.stamping) return false;
    const asset = getActiveStamp3dAsset();
    const session = stamp3dSessionStore.get();
    if (!asset || !session.camera || !this.box || session.animationIndex < 0) {
      return this.stampCurrentFrame();
    }

    this.stamping = true;
    try {
      const fps = Math.max(1, this.documentManager.getFrameRate());
      const frameCount = Math.max(1, session.animFrameCount);
      const startFrame = this.documentManager.getCurrentFrame();
      const stampedFrames: Array<{ frameIndex: number; json: string | null }> = [];

      for (let i = 0; i < frameCount; i++) {
        const traced = await this.traceFrameToRings(i / fps);
        if (traced.length === 0) {
          stampedFrames.push({ frameIndex: startFrame + i, json: null });
          continue;
        }
        const worldLayer = new VectorLayer();
        try {
          for (const item of traced) {
            worldLayer.paint(item.rings, item.fill, PaintMode.Over);
          }
          stampedFrames.push({
            frameIndex: startFrame + i,
            json: encodeLayerContent(worldLayer, []),
          });
        } finally {
          worldLayer.free();
        }
      }

      this.documentManager.importVectorLayerFrames({
        name: asset.name,
        frames: stampedFrames,
      });
      scheduler.invalidate(Surface.STAGE);
      this.onFramesStamped?.();
      this.onSnapshot?.();
      return true;
    } finally {
      this.stamping = false;
    }
  }

  // ------------------------------------------------------------
  // Rendering on ChromeLayer
  // ------------------------------------------------------------

  drawUI(): void {
    scheduler.invalidate(Surface.CHROME);
  }

  paintUI(): void {
    this.chromeLayer.clear();
    if (!this.active) return;
    const ctx = this.chromeLayer.getContext();

    this.ensureBoxForActiveAsset(false);
    const info = this.getScreenBoxInfo();
    if (!info || !this.box) return;

    const asset = getActiveStamp3dAsset();
    const session = stamp3dSessionStore.get();
    const { centerScreen, sw, sh, totalRot } = info;

    ctx.save();
    ctx.translate(centerScreen.x, centerScreen.y);
    ctx.rotate(totalRot);

    const rect = { x: -sw * 0.5, y: -sh * 0.5, width: sw, height: sh };

    // Subtle tinted viewport backdrop so the 3D frame reads clearly like a symbol viewport
    ctx.fillStyle = "rgba(128, 128, 128, 0.06)";
    ctx.fillRect(rect.x, rect.y, rect.width, rect.height);

    if (asset && session.camera) {
      const cam = session.camera;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const pw = Math.max(16, Math.round(sw * dpr));
      const ph = Math.max(16, Math.round(sh * dpr));
      const key = `${asset.id}|${cam.yaw.toFixed(4)}|${cam.pitch.toFixed(4)}|${cam.distance.toFixed(4)}|${cam.target[0].toFixed(4)},${cam.target[1].toFixed(4)},${cam.target[2].toFixed(4)}|${cam.fovDeg}|${cam.orthoYmag.toFixed(4)}|${session.animationIndex}|${session.animFrame}|${session.colorMode}|${session.shadows ? 1 : 0}|${pw}x${ph}`;

      let previewCanvas = this.previewCacheCanvas;
      if (this.previewCacheKey !== key || !previewCanvas) {
        const resolvedCam = stampCameraToResolved(cam);
        const animations =
          session.animationIndex >= 0 &&
          session.animationIndex < asset.scene.animations.length
            ? [asset.scene.animations[session.animationIndex]!]
            : [];
        const fps = Math.max(1, this.documentManager.getFrameRate());
        const timeSec = animations.length > 0 ? session.animFrame / fps : 0;

        const rendered = renderGlbPreviewCanvas(
          asset.scene,
          resolvedCam,
          pw,
          ph,
          {
            colorMode: session.colorMode,
            shadows: session.shadows,
            animations,
            timeSec,
          },
          Math.max(1000, cam.distance * 20),
        );
        if (rendered) {
          if (!this.previewCacheCanvas) {
            this.previewCacheCanvas = document.createElement("canvas");
          }
          this.previewCacheCanvas.width = rendered.width;
          this.previewCacheCanvas.height = rendered.height;
          const pctx = this.previewCacheCanvas.getContext("2d");
          if (pctx) {
            pctx.clearRect(0, 0, rendered.width, rendered.height);
            pctx.drawImage(rendered, 0, 0);
          }
          this.previewCacheKey = key;
          previewCanvas = this.previewCacheCanvas;
        }
      }

      if (previewCanvas) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(rect.x, rect.y, rect.width, rect.height);
        ctx.clip();
        ctx.drawImage(previewCanvas, rect.x, rect.y, rect.width, rect.height);
        ctx.restore();
      }
    } else {
      // Empty state prompt inside the viewport box
      ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
      ctx.font = "600 13px system-ui, -apple-system, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("Click to import .glb", 0, -8);
      ctx.font = "500 11px system-ui, -apple-system, sans-serif";
      ctx.fillStyle = "rgba(0, 0, 0, 0.42)";
      ctx.fillText("or drop a .glb file here", 0, 12);
    }

    // Native symbol-like transform chrome (dashed box + 8 resize handles + rotate handle)
    const rotating =
      this.gesture?.kind === "rotate"
        ? {
            cursor: this.screenToBoxLocal(this.gesture.cursorScreen) ?? { x: 0, y: 0 },
            pivot: { x: 0, y: 0 },
          }
        : null;
    if (this.hoveredBorder || this.gesture?.kind === "move" || this.menuDrag?.kind === "move") {
      ctx.save();
      ctx.strokeStyle = "rgba(77, 115, 215, 0.45)";
      ctx.lineWidth = 7;
      ctx.strokeRect(rect.x, rect.y, rect.width, rect.height);
      ctx.restore();
    }
    drawTransformChrome(rect, ctx, rotating, null);

    ctx.restore();
  }
}
