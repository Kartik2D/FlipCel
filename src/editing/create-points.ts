/**
 * Moho Add Point. Click-drag places a point; the point follows the pointer.
 * Each point has a curvature (0.3 smooth, 0 corner). Its tangent is the
 * direction from the previous neighbor to the next, and the handle length is
 * curvature times the chord. A tangent that bends away from the corner is
 * taken by an extra point on the chord beside that vertex. The rest of the
 * span only bows toward the corner. Click the first point (≥3) to close and
 * fill. Shift locks horizontal or vertical. Ctrl flips Sharp corners.
 */
import type { Point, CanvasConfig } from "../geometry/types";
import { pixelToViewport } from "../geometry/coords";
import type { StageRenderer } from "../render/stage-renderer";
import type { Px, Ring } from "../vector/kernel";
import { commitPaint, viewportToWorldAffine, worldRings } from "../vector/paint";
import type { ChromeLayer } from "../render/chrome-layer";
import type { Camera } from "../render/camera";
import { scheduler, Surface } from "../render/frame-scheduler";
import { configStore, colorStore, toolSettingsStore, modifiersStore } from "../state/index";
import { isConstrainMoveModifierHeld } from "../input/shortcuts";
import { constrainAxisScreenDelta } from "./transform-gizmo";
import { setSnapGuides, snapWorldPoint, type SnapGuide } from "./snap";
import type { PaintMode } from "../tools/paint-mode";

const CLOSE_HIT_PX = 12;
/** Ignore a click that didn't leave the previous point. */
const MIN_POINT_PX = 2;
/** Moho's default smooth curvature. 0 is a peaked corner. */
const SMOOTH_CURVATURE = 0.3;

interface DraftPoint {
  x: number;
  y: number;
  curvature: number;
}

export class CreatePointsController {
  private config: CanvasConfig;
  private renderer: StageRenderer;
  private camera: Camera;
  private chromeLayer: ChromeLayer;
  private onSnapshot?: () => void;

  /** Committed draft anchors in world space. */
  private points: DraftPoint[] = [];
  /** Point under the pointer during a press. Follows the drag. */
  private placing: DraftPoint | null = null;
  private hoverWorld: Point | null = null;
  private snapGuides: SnapGuide[] = [];
  /** Inside mode: clip target captured on the first click. */
  private insideClip: Px | null | undefined = undefined;

  constructor(
    renderer: StageRenderer,
    camera: Camera,
    chromeLayer: ChromeLayer,
  ) {
    this.renderer = renderer;
    this.camera = camera;
    this.chromeLayer = chromeLayer;
    this.config = configStore.get();
    configStore.subscribe((config) => {
      this.config = config;
    });
    const redraw = () => {
      if (this.points.length === 0 && !this.placing && !this.hoverWorld) return;
      this.drawUI();
    };
    modifiersStore.subscribe(redraw);
    toolSettingsStore.subscribe(redraw);
  }

  setSnapshotCallback(callback: () => void): void {
    this.onSnapshot = callback;
  }

  hasDraft(): boolean {
    return this.points.length > 0 || this.placing != null;
  }

  handleStart(point: Point): void {
    const raw = this.toWorld(point);
    if (this.points.length >= 3 && this.isNearFirst(raw)) {
      this.snapGuides = [];
      this.commitClosed();
      return;
    }

    const world = this.placePoint(raw);
    if (this.points.length === 0 && this.paintMode() === "inside") {
      const vp = pixelToViewport(point, this.config);
      const w = this.camera.screenToWorld(vp.x, vp.y);
      const hit = this.renderer.hitTest(w, "active");
      this.insideClip = hit && hit.kind === "face" ? w : null;
    }

    this.placing = { ...world, curvature: this.curvature() };
    this.hoverWorld = null;
    this.drawUI();
  }

  handleMove(point: Point): void {
    if (!this.placing) return;
    const world = this.placePoint(this.toWorld(point));
    this.placing = { ...world, curvature: this.curvature() };
    this.drawUI();
  }

  /** Rubber-band while idle (no button down). */
  handleHover(point: Point): void {
    if (this.placing) return;
    if (this.points.length === 0) {
      this.hoverWorld = null;
      this.snapGuides = [];
      setSnapGuides([]);
      return;
    }
    this.hoverWorld = this.placePoint(this.toWorld(point));
    this.drawUI();
  }

  handleEnd(): void {
    const placing = this.placing;
    if (!placing) return;
    this.placing = null;
    if (this.points.length >= 3 && this.isNearFirst(placing)) {
      this.commitClosed();
      return;
    }
    const last = this.points[this.points.length - 1];
    if (last && this.screenDist2(last, placing) <= MIN_POINT_PX * MIN_POINT_PX) {
      this.drawUI();
      return;
    }
    this.points.push({ ...placing, curvature: this.curvature() });
    this.drawUI();
  }

  handleCancel(): void {
    this.clearDraft();
  }

  clearDraft(): void {
    const dirty = this.points.length > 0 || this.hoverWorld != null || this.placing != null;
    this.insideClip = undefined;
    this.snapGuides = [];
    this.placing = null;
    this.points = [];
    this.hoverWorld = null;
    setSnapGuides([]);
    if (dirty) this.drawUI();
  }

  /** Publish snap guides and mark the chrome surface dirty; `paintUI` runs next frame. */
  drawUI(): void {
    setSnapGuides(this.points.length === 0 && !this.placing ? [] : this.snapGuides);
    scheduler.invalidate(Surface.CHROME);
  }

  /** Paint the draft onto the (already cleared) chrome canvas. Scheduler only. */
  paintUI(): void {
    if (this.points.length === 0 && !this.placing) return;

    const ctx = this.chromeLayer.getContext();
    const color = colorStore.get();
    const toScreen = (p: Point) => this.camera.worldToScreen(p.x, p.y);
    const curvature = this.curvature();
    const committed: DraftPoint[] = this.points.map((p) => ({
      ...toScreen(p),
      curvature: p.curvature,
    }));
    const candidate = this.placing ?? this.hoverWorld;
    const closing =
      candidate != null && this.points.length >= 3 && this.isNearFirst(candidate);

    const preview = committed.map((p) => ({ ...p }));
    if (candidate && !closing) {
      preview.push({ ...toScreen(candidate), curvature });
    }
    const ring = preview.length >= 2 ? mohoRing(preview, closing) : null;
    if (ring) strokeRing(ctx, ring, closing, color);

    const markers = committed.map((p) => ({ ...p }));
    if (this.placing && !closing) markers.push({ ...toScreen(this.placing), curvature });

    const r = 4;
    markers.forEach((p, i) => {
      ctx.fillStyle = closing && i === 0 ? color : "#000000";
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 2;
      ctx.beginPath();
      if (p.curvature !== 0) ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      else ctx.rect(p.x - r, p.y - r, r * 2, r * 2);
      ctx.fill();
      ctx.stroke();
    });
  }

  private paintMode(): PaintMode {
    const mode = (toolSettingsStore.get()["create-points"] as { mode?: string } | undefined)?.mode;
    if (mode === "subtract" || mode === "inside") return mode;
    return "add";
  }

  /** Moho smooth, or a corner when Sharp corners is on. Ctrl/Cmd flips it. */
  private curvature(): number {
    const sharp =
      (toolSettingsStore.get()["create-points"] as { sharp?: boolean } | undefined)?.sharp === true;
    const flip = modifiersStore.get().ctrl || modifiersStore.get().meta;
    return (flip ? !sharp : sharp) ? 0 : SMOOTH_CURVATURE;
  }

  private toWorld(point: Point): Point {
    const vp = pixelToViewport(point, this.config);
    const w = this.camera.screenToWorld(vp.x, vp.y);
    return { x: w.x, y: w.y };
  }

  /** Snap a point to H/V from `from` (screen-space). */
  private constrainFrom(from: Point, world: Point): Point {
    if (!isConstrainMoveModifierHeld(modifiersStore.get())) return world;
    const origin = this.camera.worldToScreen(from.x, from.y);
    const cur = this.camera.worldToScreen(world.x, world.y);
    const d = constrainAxisScreenDelta(cur.x - origin.x, cur.y - origin.y, true);
    const snapped = this.camera.screenToWorld(origin.x + d.x, origin.y + d.y);
    return { x: snapped.x, y: snapped.y };
  }

  /** Where the in-progress point sits. The close hotspot wins over snap. */
  private placePoint(world: Point): Point {
    if (this.points.length >= 3 && this.isNearFirst(world)) {
      this.snapGuides = [];
      return world;
    }
    const last = this.points[this.points.length - 1];
    const locked = last ? this.constrainFrom(last, world) : world;
    if (this.points.length >= 3 && this.isNearFirst(locked)) {
      this.snapGuides = [];
      return locked;
    }
    return this.snapDraftPoint(locked);
  }

  private snapDraftPoint(world: Point): Point {
    const snapped = snapWorldPoint(world, this.camera, this.renderer);
    this.snapGuides = snapped.guides;
    return { x: snapped.x, y: snapped.y };
  }

  private isNearFirst(world: Point): boolean {
    const first = this.points[0];
    if (!first) return false;
    return this.screenDist2(first, world) <= CLOSE_HIT_PX * CLOSE_HIT_PX;
  }

  private screenDist2(a: Point, b: Point): number {
    const as = this.camera.worldToScreen(a.x, a.y);
    const bs = this.camera.worldToScreen(b.x, b.y);
    const dx = as.x - bs.x;
    const dy = as.y - bs.y;
    return dx * dx + dy * dy;
  }

  private commitClosed(): void {
    if (this.points.length < 3) return;
    const screenVerts: DraftPoint[] = this.points.map((p) => ({
      ...this.camera.worldToScreen(p.x, p.y),
      curvature: p.curvature,
    }));
    this.commitFillPath(screenVerts, this.paintMode());
    this.points = [];
    this.placing = null;
    this.snapGuides = [];
    this.hoverWorld = null;
    this.insideClip = undefined;
    this.drawUI();
  }

  private commitFillPath(screenVerts: DraftPoint[], paint: PaintMode): void {
    const ring = mohoRing(screenVerts, true);
    if (!ring) return;
    const rings = worldRings([ring], viewportToWorldAffine(this.camera));
    const changed = commitPaint(this.renderer, rings, paint, colorStore.get(), this.insideClip ?? null);
    if (changed) this.onSnapshot?.();
  }
}

/**
 * Moho segment as quadratics. Tangent at a point is `nextNeighbor - prevNeighbor`
 * (an open end uses the point itself for the missing neighbor). Handles sit
 * `curvature * chord` along that tangent. When that tangent bends away from
 * the corner, the extra point sits on the chord next to the vertex and takes
 * the turn; the rest of the span does not follow it.
 */
function mohoRing(pts: readonly DraftPoint[], closed: boolean): Ring | null {
  const n = pts.length;
  const spans = closed ? n : n - 1;
  if (n < 2 || spans < 1 || (closed && n < 3)) return null;
  const segs: Ring["segs"] = [];
  for (let i = 0; i < spans; i++) {
    const j = closed ? (i + 1) % n : i + 1;
    const a = pts[i];
    const b = pts[j];
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const chord = Math.hypot(abx, aby);
    const ta = unit(neighbor(pts, i, -1, closed), neighbor(pts, i, 1, closed));
    const tb = unit(neighbor(pts, j, -1, closed), neighbor(pts, j, 1, closed));
    const cp1 = { x: a.x + ta.x * chord * a.curvature, y: a.y + ta.y * chord * a.curvature };
    const cp2 = { x: b.x - tb.x * chord * b.curvature, y: b.y - tb.y * chord * b.curvature };
    const prev = neighbor(pts, i, -1, closed);
    const next = neighbor(pts, j, 1, closed);
    appendSpan(segs, prev, a, b, next, cp1, cp2);
  }
  if (segs.length === 0) return null;
  return { start: { x: pts[0].x, y: pts[0].y }, segs };
}

/** How close to the vertex the turn is allowed to sit, as a fraction of the span. */
const LEAD = 0.16;

/** One line, or a short turn on the chord beside one vertex plus the rest of the span. */
function appendSpan(
  segs: Ring["segs"],
  prev: Point,
  a: Point,
  b: Point,
  next: Point,
  cp1: Point,
  cp2: Point,
): void {
  const to = { x: b.x, y: b.y };
  const chord = Math.hypot(b.x - a.x, b.y - a.y);
  if (
    chord < 1e-4 ||
    (offChord(a, b, cp1) <= 1e-3 * chord && offChord(a, b, cp2) <= 1e-3 * chord)
  ) {
    segs.push({ kind: "L", to });
    return;
  }

  const insideA = samePoint(prev, a) ? 0 : cross(a, b, prev);
  const insideB = samePoint(next, b) ? 0 : cross(a, b, next);
  const wrongA = insideA !== 0 && cross(a, b, cp1) * insideA < 0 && offChord(a, b, cp1) > 2 * chord;
  const wrongB = insideB !== 0 && cross(a, b, cp2) * insideB < 0 && offChord(a, b, cp2) > 2 * chord;
  const perpA = offChord(a, b, cp1) / chord;
  const perpB = offChord(a, b, cp2) / chord;
  let near: "a" | "b" | null = null;
  if (wrongA || wrongB) near = wrongA && (!wrongB || perpA >= perpB) ? "a" : "b";
  else if (Math.max(perpA, perpB) > Math.max(6, chord * 0.04)) near = perpA >= perpB ? "a" : "b";
  if (!near) {
    segs.push(quadOrLine(a, quadCtrl(a, cp1, cp2, b), b));
    return;
  }

  const vertex = near === "a" ? a : b;
  const far = near === "a" ? b : a;
  const h = lerp(vertex, far, LEAD);
  const farHandle = near === "a" ? cp2 : cp1;
  const insideFar = near === "a" ? insideB : insideA;
  const leadCtrl = filletControl(vertex, h, prev, a, b, next);
  const restFrom = near === "a" ? h : a;
  const restTo = near === "a" ? b : h;
  const leadSeg = quadOrLine(near === "a" ? a : h, leadCtrl, near === "a" ? h : b);
  const restCtrl = longControl(restFrom, restTo, farHandle, insideFar);
  const restSeg = restCtrl
    ? quadOrLine(restFrom, restCtrl, restTo)
    : ({ kind: "L" as const, to: { x: restTo.x, y: restTo.y } });

  if (leadSeg.kind === "L" && restSeg.kind === "L") {
    segs.push({ kind: "L", to });
    return;
  }
  if (near === "a") segs.push(leadSeg, restSeg);
  else segs.push(restSeg, leadSeg);
}

/** Quadratic control for the short piece: travel direction, never outside the corner. */
function filletControl(vertex: Point, h: Point, prev: Point, a: Point, b: Point, next: Point): Point {
  const atStart = samePoint(vertex, a);
  const far = atStart ? b : a;
  const corner = atStart ? prev : next;
  const inside = samePoint(corner, vertex) ? 0 : cross(vertex, far, corner);
  const before = atStart ? prev : a;
  const after = atStart ? b : next;
  const axis = unit(a, b);
  let dir = clampToInside(axis, travelDir(before, vertex, after), inside);
  if (dir.x * axis.x + dir.y * axis.y <= 0) dir = axis;
  const lead = Math.hypot(h.x - vertex.x, h.y - vertex.y);
  const m = Math.hypot(dir.x, dir.y) || 1;
  const scale = (lead * 0.5) / m;
  const sign = atStart ? 1 : -1;
  return { x: vertex.x + dir.x * scale * sign, y: vertex.y + dir.y * scale * sign };
}

/** Far handle as the long control, or nothing if it would bow outside the corner. */
function longControl(h: Point, far: Point, handle: Point, inside: number): Point | null {
  const span = Math.hypot(far.x - h.x, far.y - h.y);
  if (offChord(h, far, handle) <= 1e-3 * span) return null;
  if (inside !== 0 && cross(h, far, handle) * inside < 0) return null;
  return handle;
}

function travelDir(prev: Point, vertex: Point, next: Point): Point {
  const inn = samePoint(prev, vertex) ? { x: 0, y: 0 } : unit(prev, vertex);
  const out = samePoint(next, vertex) ? { x: 0, y: 0 } : unit(vertex, next);
  const sx = inn.x + out.x;
  const sy = inn.y + out.y;
  if (Math.hypot(sx, sy) < 1e-8) return Math.hypot(out.x, out.y) > 0 ? out : inn;
  return { x: sx, y: sy };
}

function clampToInside(axis: Point, dir: Point, inside: number): Point {
  const c = axis.x * dir.y - axis.y * dir.x;
  if (inside === 0 || c * inside >= 0) return dir;
  const along = dir.x * axis.x + dir.y * axis.y;
  return { x: axis.x * along, y: axis.y * along };
}

function samePoint(p: Point, q: Point): boolean {
  return Math.hypot(p.x - q.x, p.y - q.y) < 1e-6;
}

/** Degree reduction whose midpoint is the cubic's midpoint. */
function quadCtrl(p0: Point, p1: Point, p2: Point, p3: Point): Point {
  return {
    x: 0.75 * (p1.x + p2.x) - 0.25 * (p0.x + p3.x),
    y: 0.75 * (p1.y + p2.y) - 0.25 * (p0.y + p3.y),
  };
}

function quadOrLine(from: Point, c: Point, to: Point): Ring["segs"][number] {
  const abx = to.x - from.x;
  const aby = to.y - from.y;
  const chord = Math.hypot(abx, aby);
  const cross = Math.abs(abx * (c.y - from.y) - aby * (c.x - from.x));
  const end = { x: to.x, y: to.y };
  if (chord === 0 || cross <= 1e-3 * chord) return { kind: "L", to: end };
  return { kind: "Q", c, to: end };
}

function offChord(a: Point, b: Point, p: Point): number {
  return Math.abs(cross(a, b, p));
}

function cross(a: Point, b: Point, p: Point): number {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

function lerp(p: Point, q: Point, t: number): Point {
  return { x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t };
}

function neighbor(
  pts: readonly DraftPoint[],
  i: number,
  delta: -1 | 1,
  closed: boolean,
): DraftPoint {
  const n = pts.length;
  const j = i + delta;
  if (j >= 0 && j < n) return pts[j];
  if (closed) return pts[(j + n) % n];
  return pts[i];
}

function unit(from: Point, to: Point): Point {
  const x = to.x - from.x;
  const y = to.y - from.y;
  const m = Math.hypot(x, y);
  return m < 1e-8 ? { x: 0, y: 0 } : { x: x / m, y: y / m };
}

function strokeRing(
  ctx: CanvasRenderingContext2D,
  ring: Ring,
  closed: boolean,
  fillColor: string,
): void {
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.beginPath();
  ctx.moveTo(ring.start.x, ring.start.y);
  for (const s of ring.segs) {
    if (s.kind === "Q") ctx.quadraticCurveTo(s.c.x, s.c.y, s.to.x, s.to.y);
    else ctx.lineTo(s.to.x, s.to.y);
  }
  if (closed) ctx.closePath();
  if (closed) {
    ctx.fillStyle = fillColor;
    ctx.globalAlpha = 0.14;
    ctx.fill();
    ctx.globalAlpha = 1;
  }
  ctx.setLineDash([6, 4]);
  ctx.strokeStyle = "#ffffff";
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.strokeStyle = "#000000";
  ctx.lineWidth = 1.5;
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();
}
