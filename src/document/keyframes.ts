/**
 * Pure keyframe-span helpers shared by the DocumentManager, symbol
 * resolution, and offscreen exports. No Paper, no stores.
 */

/** Classic-tween easing from this keyframe toward the next pose. */
export type TweenEase = "linear" | "ease-in" | "ease-out" | "ease-in-out";

export const TWEEN_EASES: readonly TweenEase[] = [
  "linear",
  "ease-in",
  "ease-out",
  "ease-in-out",
];

export const TWEEN_EASE_LABEL: Record<TweenEase, string> = {
  linear: "Linear",
  "ease-in": "Ease In",
  "ease-out": "Ease Out",
  "ease-in-out": "Ease In-Out",
};

export function isTweenEase(value: unknown): value is TweenEase {
  return (
    value === "linear" ||
    value === "ease-in" ||
    value === "ease-out" ||
    value === "ease-in-out"
  );
}

/** Present on a symbol-layer keyframe that tweens into the next keyframe. */
export interface KeyframeTween {
  ease: TweenEase;
}

export function normalizeKeyframeTween(raw: unknown): KeyframeTween | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const ease = (raw as { ease?: unknown }).ease;
  return isTweenEase(ease) ? { ease } : undefined;
}

export interface Keyframe {
  frameIndex: number;
  contentId: string;
  /**
   * Last frame (inclusive) this keyframe stays visible. Always in
   * [frameIndex, nextKeyframe.frameIndex - 1]. A plain keyframe has
   * holdUntil === frameIndex (one frame); larger values are explicit holds.
   * Blank keyframes are always single-frame (holdUntil === frameIndex).
   * Frames not covered by any keyframe's span render empty.
   */
  holdUntil: number;
  /**
   * Classic tween toward the next non-blank keyframe. Only meaningful on
   * symbol tracks; ignored (and cleared) on blank keyframes.
   */
  tween?: KeyframeTween;
}

/** Shared id for "empty layer" content, so blank layers/keyframes dedupe. */
export const EMPTY_CONTENT_ID = "empty";

/** Last keyframe with frameIndex <= frame, or null when none exists. */
export function previousKeyframeOf(
  track: { keyframes: Keyframe[] },
  frame: number,
): Keyframe | null {
  let previous: Keyframe | null = null;
  for (const kf of track.keyframes) {
    if (kf.frameIndex > frame) break;
    previous = kf;
  }
  return previous;
}

/**
 * The keyframe whose span (frameIndex..holdUntil) covers this frame, or
 * null when the frame is empty.
 */
export function coveringKeyframeOf(
  track: { keyframes: Keyframe[] },
  frame: number,
): Keyframe | null {
  const kf = previousKeyframeOf(track, frame);
  return kf && kf.holdUntil >= frame ? kf : null;
}

/** Content visible at a frame (empty when no keyframe span covers it). */
export function contentIdAtFrame(
  track: { keyframes: Keyframe[] },
  frame: number,
): string {
  return coveringKeyframeOf(track, frame)?.contentId ?? EMPTY_CONTENT_ID;
}
