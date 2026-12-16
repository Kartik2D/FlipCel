/**
 * Classic tweens on symbol layers.
 *
 * A tween lives on a symbol-track keyframe and interpolates that instance
 * toward the next adjacent keyframe (position, scale, rotation, skew,
 * opacity). Resolution is pure: stage, onion, nested symbols, and exports
 * all ask `resolveTrackContentAtFrame` for the pose at a frame.
 */
import { applyAffine, type Affine, type Px } from "../vector/kernel";
import {
  decodeContent,
  encodeContent,
  type PlacedInstance,
} from "../vector/content";
import {
  EMPTY_CONTENT_ID,
  coveringKeyframeOf,
  type Keyframe,
  type TweenEase,
} from "./keyframes";

const EPS = 1e-8;

export interface DecomposedAffine {
  rotation: number;
  scaleX: number;
  scaleY: number;
  skewX: number;
  tx: number;
  ty: number;
}

export interface ResolvedTrackContent {
  json: string;
  /** Stored content id, or a synthetic key when the pose is interpolated. */
  contentKey: string;
  keyframeFrame: number;
  tweened: boolean;
  /** Interpolated pose when JSON encoding was skipped. */
  instance?: PlacedInstance;
}

export interface TweenPartner {
  next: Keyframe;
  start: PlacedInstance;
  end: PlacedInstance;
}

type TweenTrack = {
  kind?: string;
  keyframes: Keyframe[];
};

export function evalTweenEase(u: number, ease: TweenEase): number {
  const t = Math.max(0, Math.min(1, u));
  switch (ease) {
    case "ease-in":
      return t * t * t;
    case "ease-out":
      return 1 - (1 - t) ** 3;
    case "ease-in-out":
      return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
    case "linear":
    default:
      return t;
  }
}

/** 2D QR decomposition: rotation, then skewX, then scale. Translation kept aside. */
export function decomposeAffine(m: Affine): DecomposedAffine {
  const a = m[0];
  const b = m[1];
  const c = m[2];
  const d = m[3];
  const scaleX = Math.hypot(a, b);
  const rotation = scaleX > EPS ? Math.atan2(b, a) : 0;
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  const skewTerm = cos * c + sin * d;
  const scaleY = -sin * c + cos * d;
  let skewX = 0;
  if (Math.abs(scaleY) > EPS) skewX = Math.atan2(skewTerm, scaleY);
  return { rotation, scaleX, scaleY, skewX, tx: m[4], ty: m[5] };
}

export function recomposeAffine(d: DecomposedAffine): Affine {
  const cos = Math.cos(d.rotation);
  const sin = Math.sin(d.rotation);
  const tan = Math.tan(d.skewX);
  const sy = d.scaleY;
  return [
    cos * d.scaleX,
    sin * d.scaleX,
    cos * sy * tan - sin * sy,
    sin * sy * tan + cos * sy,
    d.tx,
    d.ty,
  ];
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/** Shortest signed delta from `from` to `to`, in (-PI, PI]. */
export function shortestAngleDelta(from: number, to: number): number {
  let d = to - from;
  const tau = Math.PI * 2;
  d = ((d % tau) + tau) % tau;
  if (d > Math.PI) d -= tau;
  return d;
}

function lerpAngle(from: number, to: number, t: number): number {
  return from + shortestAngleDelta(from, to) * t;
}

function instanceOpacity(inst: PlacedInstance): number {
  const o = inst.opacity;
  return o === undefined ? 1 : Math.max(0, Math.min(1, o));
}

/**
 * Interpolate two poses. `u` is the raw 0..1 span position; `ease` shapes it.
 * Symbol identity and playback (`symbol`, `iid`, `mode`, `firstFrame`) stay
 * on the start pose so a tween does not retarget the instance.
 */
export function interpolateInstance(
  start: PlacedInstance,
  end: PlacedInstance,
  u: number,
  ease: TweenEase,
): PlacedInstance {
  const t = evalTweenEase(u, ease);
  const a = decomposeAffine(start.matrix);
  const b = decomposeAffine(end.matrix);
  const rotation = lerpAngle(a.rotation, b.rotation, t);
  const skewX = lerpAngle(a.skewX, b.skewX, t);
  const scaleX = lerp(a.scaleX, b.scaleX, t);
  const scaleY = lerp(a.scaleY, b.scaleY, t);
  const pivot: Px = {
    x: lerp(start.pivot.x, end.pivot.x, t),
    y: lerp(start.pivot.y, end.pivot.y, t),
  };
  const startWorld = applyAffine(start.matrix, start.pivot);
  const endWorld = applyAffine(end.matrix, end.pivot);
  const world: Px = {
    x: lerp(startWorld.x, endWorld.x, t),
    y: lerp(startWorld.y, endWorld.y, t),
  };
  const linear = recomposeAffine({ rotation, scaleX, scaleY, skewX, tx: 0, ty: 0 });
  const tx = world.x - (linear[0] * pivot.x + linear[2] * pivot.y);
  const ty = world.y - (linear[1] * pivot.x + linear[3] * pivot.y);
  const opacity = lerp(instanceOpacity(start), instanceOpacity(end), t);
  const inst: PlacedInstance = {
    symbol: start.symbol,
    iid: start.iid,
    mode: start.mode,
    firstFrame: start.firstFrame,
    matrix: [linear[0], linear[1], linear[2], linear[3], tx, ty],
    pivot,
  };
  if (opacity < 1 - 1e-4) inst.opacity = opacity;
  return inst;
}

/** The one instance in an instance-only content string, or null. */
export function soleSymbolInstance(json: string): PlacedInstance | null {
  if (!json) return null;
  const content = decodeContent(json);
  if (content.map.length > 0 || content.instances.length !== 1) return null;
  return content.instances[0] ?? null;
}

/**
 * Active tween partner: a non-blank symbol pose whose next keyframe sits
 * immediately after this hold and places the same symbol.
 */
export function findTweenPartner(
  track: TweenTrack,
  kf: Keyframe,
  getContent: (contentId: string) => string,
): TweenPartner | null {
  if (track.kind !== "symbol" || !kf.tween) return null;
  if (kf.contentId === EMPTY_CONTENT_ID || kf.holdUntil <= kf.frameIndex) return null;
  const next = track.keyframes.find((k) => k.frameIndex > kf.frameIndex);
  if (!next || next.frameIndex !== kf.holdUntil + 1) return null;
  if (next.contentId === EMPTY_CONTENT_ID) return null;
  const start = soleSymbolInstance(getContent(kf.contentId));
  const end = soleSymbolInstance(getContent(next.contentId));
  if (!start || !end || start.symbol !== end.symbol) return null;
  return { next, start, end };
}

export function tweenIsActive(
  track: TweenTrack,
  kf: Keyframe,
  getContent: (contentId: string) => string,
): boolean {
  return findTweenPartner(track, kf, getContent) !== null;
}

/**
 * Pose stored for `frame`. Integer frames step once per tick. A fractional
 * frame (playback with Lock Time off) eases inside the same span.
 * Static holds reuse the keyframe content id so scrubbing a hold stays free.
 * In-between tween frames get a synthetic key so the stage reloads the pose.
 */
export function resolveTrackContentAtFrame(
  track: TweenTrack,
  frame: number,
  getContent: (contentId: string) => string,
  encodeJson = true,
): ResolvedTrackContent {
  const at = Math.max(0, frame);
  const index = Math.floor(at);
  const kf = coveringKeyframeOf(track, index);
  if (!kf || kf.contentId === EMPTY_CONTENT_ID) {
    return { json: "", contentKey: EMPTY_CONTENT_ID, keyframeFrame: index, tweened: false };
  }
  const partner = findTweenPartner(track, kf, getContent);
  if (!partner || at <= kf.frameIndex) {
    return {
      json: getContent(kf.contentId) ?? "",
      contentKey: kf.contentId,
      keyframeFrame: kf.frameIndex,
      tweened: false,
    };
  }
  const span = partner.next.frameIndex - kf.frameIndex;
  const u = span <= 0 ? 1 : (at - kf.frameIndex) / span;
  const inst = interpolateInstance(partner.start, partner.end, u, kf.tween!.ease);
    const sample = Math.round(at * 1000) / 1000;
    return {
      json: encodeJson ? encodeContent(null, [inst]) : "",
      contentKey: `tween:${kf.contentId}:${partner.next.contentId}:${sample}:${kf.tween!.ease}`,
      keyframeFrame: kf.frameIndex,
      tweened: true,
      instance: inst,
    };
  }

type MigrateTrack = {
  id: string;
  name: string;
  visible: boolean;
  locked: boolean;
  kind?: string;
  symbolId?: string;
  keyframes: Keyframe[];
};

/**
 * Promote instance-only vector tracks to symbol layers, and split mixed
 * shape+instance tracks so each symbol gets a layer of its own.
 * `putContent` stores a json string and returns its content id.
 */
export function migrateTracksToSymbolLayers<T extends MigrateTrack>(
  tracks: T[],
  getContent: (contentId: string) => string,
  putContent: (json: string) => string,
  newLayerId: () => string,
  symbolName: (symbolId: string) => string = () => "Symbol",
): T[] {
  const out: T[] = [];
  for (const track of tracks) {
    if (track.kind === "image" || track.kind === "audio") {
      out.push(track);
      continue;
    }
    if (track.kind === "symbol") {
      const symbolId = track.symbolId || symbolIdOfTrack(track, getContent);
      out.push(symbolId ? { ...track, symbolId } : track);
      continue;
    }
    const poses = track.keyframes.map((kf) => {
      const json =
        kf.contentId === EMPTY_CONTENT_ID ? "" : getContent(kf.contentId) ?? "";
      return { kf, json, content: json ? decodeContent(json) : null };
    });
    const nonempty = poses.filter((p) => p.json && p.content);
    const instanceOnly =
      nonempty.length > 0 &&
      nonempty.every(
        (p) => p.content!.map.length === 0 && p.content!.instances.length === 1,
      );
    const symbolIds = new Set(
      nonempty.flatMap((p) => p.content!.instances.map((i) => i.symbol)),
    );
    if (instanceOnly && symbolIds.size === 1) {
      const symbolId = [...symbolIds][0]!;
      out.push({ ...track, kind: "symbol", symbolId });
      continue;
    }
    const anyInstance = nonempty.some((p) => p.content!.instances.length > 0);
    if (!anyInstance) {
      out.push(track);
      continue;
    }

    const vectorKeyframes: Keyframe[] = poses.map(({ kf, json, content }) => {
      if (!content || content.instances.length === 0) return { ...kf };
      const shapes = encodeContent(content.map.length > 0 ? content.map : null, []);
      if (!shapes) {
        return { frameIndex: kf.frameIndex, contentId: EMPTY_CONTENT_ID, holdUntil: kf.frameIndex };
      }
      if (shapes === json) return { ...kf, tween: undefined };
      return { ...kf, contentId: putContent(shapes), tween: undefined };
    });
    const vectorHasArt = vectorKeyframes.some((k) => k.contentId !== EMPTY_CONTENT_ID);
    if (vectorHasArt) {
      out.push({ ...track, kind: "vector", symbolId: undefined, keyframes: vectorKeyframes });
    }

    const slots = new Map<string, { symbolId: string; order: number; frames: Map<number, PlacedInstance> }>();
    let order = 0;
    for (const { kf, content } of poses) {
      if (!content) continue;
      for (const inst of content.instances) {
        const key = inst.iid || `${inst.symbol}:${order}`;
        let slot = slots.get(key);
        if (!slot) {
          slot = { symbolId: inst.symbol, order: order++, frames: new Map() };
          slots.set(key, slot);
        }
        slot.frames.set(kf.frameIndex, inst);
      }
    }
    const lifted = [...slots.values()].sort((a, b) => a.order - b.order);
    for (const slot of lifted) {
      const keyframes: Keyframe[] = [];
      for (const { kf } of poses) {
        const inst = slot.frames.get(kf.frameIndex);
        if (!inst) continue;
        const json = encodeContent(null, [inst]);
        keyframes.push({
          frameIndex: kf.frameIndex,
          contentId: json ? putContent(json) : EMPTY_CONTENT_ID,
          holdUntil: kf.holdUntil,
        });
      }
      if (keyframes.length === 0) continue;
      out.push({
        ...track,
        id: newLayerId(),
        name: symbolName(slot.symbolId),
        kind: "symbol",
        symbolId: slot.symbolId,
        locked: false,
        keyframes,
      });
    }
  }
  return out;
}

function symbolIdOfTrack(track: MigrateTrack, getContent: (id: string) => string): string | null {
  for (const kf of track.keyframes) {
    if (kf.contentId === EMPTY_CONTENT_ID) continue;
    const inst = soleSymbolInstance(getContent(kf.contentId));
    if (inst) return inst.symbol;
  }
  return null;
}
