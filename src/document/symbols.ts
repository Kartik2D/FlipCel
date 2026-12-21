/**
 * Flash-style symbols — model types and pure resolution helpers.
 *
 * A symbol is a reusable nested timeline. Instances live in vector content as
 * plain `PlacedInstance` records (`vector/content.ts`): a `SymbolInstanceData`
 * plus a world `matrix` and local `pivot`. The stage renderer resolves and
 * draws them recursively; nothing is baked into stored content.
 */
import {
  EMPTY_CONTENT_ID,
  coveringKeyframeOf,
  normalizeKeyframeTween,
  type Keyframe,
} from "./keyframes";
import { resolveTrackContentAtFrame } from "./tweens";
import type { PlacedInstance } from "../vector/content";
import { cloneFxList, normalizeFxList, type LayerFxEntry } from "../render/fx/types";

export type SymbolPlayMode = "loop" | "once" | "single";

export const SYMBOL_PLAY_MODES: readonly SymbolPlayMode[] = ["loop", "once", "single"];

/** Minimal track shape a symbol needs (mirrors LayerTrack). */
export interface SymbolTrack {
  id: string;
  name: string;
  visible: boolean;
  locked: boolean;
  kind?: "vector" | "symbol" | "image" | "audio";
  /** Symbol placed by this track, when `kind === "symbol"`. */
  symbolId?: string;
  keyframes: Keyframe[];
  /** Host-timeline jumps for this symbol layer. Omitted when empty. */
  gotos?: GotoMarker[];
  /** Per-layer shader FX, same stack as a scene layer. Omitted when empty. */
  fx?: LayerFxEntry[];
}

export interface SymbolTag {
  id: string;
  name: string;
  start: number;
  end: number;
  /** How this tag plays. Omitted means loop. */
  mode?: SymbolPlayMode;
}

export type GotoTarget =
  | { kind: "tag"; tagId: string }
  | { kind: "frame"; frame: number };

export interface GotoMarker {
  /** Host frame where the jump is armed. */
  frame: number;
  target: GotoTarget;
}

/** How far a symbol layer has played, plus an optional jump. */
export interface SymbolPlayback {
  elapsed: number;
  goto?: GotoTarget;
}

export interface SymbolDefinition {
  id: string;
  name: string;
  /** Bottom → top. Vector and nested symbol layers. */
  tracks: SymbolTrack[];
  duration: number;
  tags: SymbolTag[];
}

/** Per-instance playback data (flat primitives; cloned by spread). */
export interface SymbolInstanceData {
  symbol: string;
  /** Stable instance identity across frames, merge rebuilds, and undo. */
  iid: string;
  mode: SymbolPlayMode;
  /** 0-based child frame shown at the covering keyframe's start. */
  firstFrame: number;
}

export interface SymbolResolver {
  getSymbol(id: string): SymbolDefinition | null;
  getContent(contentId: string): string;
}

let iidCounter = 1;
export function newInstanceId(): string {
  return `i${Date.now().toString(36)}-${(iidCounter++).toString(36)}`;
}

export function isSymbolPlayMode(value: unknown): value is SymbolPlayMode {
  return value === "loop" || value === "once" || value === "single";
}

export function normalizeInstanceData(raw: unknown): SymbolInstanceData | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Partial<Record<keyof SymbolInstanceData, unknown>>;
  if (typeof d.symbol !== "string" || !d.symbol) return null;
  const firstFrame = Math.round(Number(d.firstFrame));
  return {
    symbol: d.symbol,
    iid: typeof d.iid === "string" && d.iid ? d.iid : newInstanceId(),
    mode: isSymbolPlayMode(d.mode) ? d.mode : "loop",
    firstFrame: Number.isFinite(firstFrame) ? Math.max(0, firstFrame) : 0,
  };
}

export function normalizeGotoTarget(raw: unknown): GotoTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as { kind?: unknown; tagId?: unknown; frame?: unknown };
  if (t.kind === "tag" && typeof t.tagId === "string" && t.tagId) {
    return { kind: "tag", tagId: t.tagId };
  }
  if (t.kind === "frame") {
    const frame = Math.round(Number(t.frame));
    if (!Number.isFinite(frame) || frame < 0) return null;
    return { kind: "frame", frame };
  }
  return null;
}

/** One marker per frame, sorted. `duration` clamps the host frame. */
export function normalizeGotos(raw: unknown, duration: number): GotoMarker[] {
  if (!Array.isArray(raw)) return [];
  const last = Math.max(0, Math.round(duration) - 1);
  const byFrame = new Map<number, GotoMarker>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const frame = Math.round(Number((item as { frame?: unknown }).frame));
    const target = normalizeGotoTarget((item as { target?: unknown }).target);
    if (!Number.isFinite(frame) || frame < 0 || frame > last || !target) continue;
    byFrame.set(frame, { frame, target });
  }
  return [...byFrame.values()].sort((a, b) => a.frame - b.frame);
}

function asPlayback(playback: SymbolPlayback | number): SymbolPlayback {
  return typeof playback === "number" ? { elapsed: playback } : playback;
}

function playInsideTag(
  tag: SymbolTag,
  start: number,
  elapsed: number,
  duration: number,
): number {
  const end = Math.max(tag.start, Math.min(duration - 1, tag.end));
  const from = Math.max(tag.start, Math.min(end, start));
  const mode = tag.mode ?? "loop";
  if (mode === "single") return from;
  if (mode === "once") return Math.min(from + elapsed, end);
  const len = end - tag.start + 1;
  const wrapped = (((from - tag.start + elapsed) % len) + len) % len;
  return Math.min(end, tag.start + wrapped);
}

/**
 * Which symbol frame an instance shows. Fractional `elapsed` passes through so
 * nested symbol tweens play smoothly when Lock Time is off.
 *
 * A goto jumps to a tag or a child frame. Otherwise playback starts at
 * `firstFrame`. A tag's mode plays inside that tag; frames outside every
 * tag loop across the whole symbol.
 */
export function childFrameFor(
  data: Pick<SymbolInstanceData, "firstFrame">,
  playback: SymbolPlayback | number,
  symbol: Pick<SymbolDefinition, "duration" | "tags">,
): number {
  const pb = asPlayback(playback);
  const duration = Math.max(1, Math.round(symbol.duration) || 1);
  const elapsed = Number.isFinite(pb.elapsed) ? Math.max(0, pb.elapsed) : 0;
  const tags = symbol.tags ?? [];
  const goto = pb.goto;
  if (goto?.kind === "tag") {
    const tag = tags.find((t) => t.id === goto.tagId);
    if (!tag) return 0;
    const start = Math.max(0, Math.min(duration - 1, tag.start));
    return playInsideTag({ ...tag, start }, start, elapsed, duration);
  }
  const raw = goto?.kind === "frame" ? goto.frame : data.firstFrame;
  const start = Math.max(0, Math.min(duration - 1, Math.round(raw) || 0));
  const tag = tags.find((t) => start >= t.start && start <= t.end);
  if (!tag) {
    const wrapped = (((start + elapsed) % duration) + duration) % duration;
    return Math.min(duration - 1, wrapped);
  }
  return playInsideTag(tag, start, elapsed, duration);
}

/**
 * Playback of a symbol track at `frame`. By default the symbol plays once
 * from its first appearance in the current contiguous non-blank run (`runStart`),
 * so later keyframes and tweens do not restart it. The latest goto in that run
 * overrides the start; a blank gap starts a fresh run.
 */
export function resolveTrackPlaybackAtFrame(
  track: { keyframes: Keyframe[]; gotos?: GotoMarker[] },
  frame: number,
): SymbolPlayback {
  const at = Math.max(0, frame);
  const covering = coveringKeyframeOf(track, Math.floor(at));
  if (!covering || covering.contentId === EMPTY_CONTENT_ID) return { elapsed: 0 };
  const kfs = track.keyframes;
  let runStart = covering.frameIndex;
  const idx = kfs.indexOf(covering);
  for (let i = idx - 1; i >= 0; i--) {
    const prev = kfs[i]!;
    const next = kfs[i + 1]!;
    if (prev.contentId === EMPTY_CONTENT_ID) break;
    if (prev.holdUntil + 1 < next.frameIndex) break;
    runStart = prev.frameIndex;
  }
  let marker: GotoMarker | null = null;
  for (const m of track.gotos ?? []) {
    if (m.frame < runStart || m.frame > at) continue;
    if (!marker || m.frame >= marker.frame) marker = m;
  }
  if (!marker) return { elapsed: at - runStart };
  return { elapsed: at - marker.frame, goto: marker.target };
}

/** True when scrubbing within a hold changes what this instance shows. */
export function instanceAnimates(
  data: Pick<SymbolInstanceData, "mode">,
  duration: number,
): boolean {
  return data.mode !== "single" && duration > 1;
}

export type ResolvedSymbolLayer = {
  contentId: string;
  json: string;
  /** Interpolated pose when JSON encoding was skipped. */
  instance?: PlacedInstance;
  /** Start of the covering keyframe (for nested elapsed). */
  keyframeFrame: number;
  /** Goto + elapsed of this symbol track at the resolved child frame. */
  playback: SymbolPlayback;
  /** Layer FX stack, when this symbol layer has one. */
  fx?: LayerFxEntry[];
};

/** Visible symbol layers at `childFrame`, bottom → top. Tweens resolve here. */
export function resolveSymbolFrame(
  symbol: SymbolDefinition,
  childFrame: number,
  resolver: Pick<SymbolResolver, "getContent">,
  encodeJson = true,
): ResolvedSymbolLayer[] {
  const out: ResolvedSymbolLayer[] = [];
  const frame = Number.isFinite(childFrame)
    ? Math.max(0, Math.min(symbol.duration - 1, childFrame))
    : 0;
  for (const track of symbol.tracks) {
    if (!track.visible) continue;
    if (track.kind === "image" || track.kind === "audio") continue;
    const resolved = resolveTrackContentAtFrame(
      track,
      frame,
      (id) => resolver.getContent(id),
      encodeJson,
    );
    if (!resolved.json && !resolved.instance) continue;
    const fx = track.fx?.length ? track.fx : undefined;
    out.push({
      contentId: resolved.contentKey,
      json: resolved.json,
      instance: resolved.instance,
      keyframeFrame: resolved.keyframeFrame,
      playback: resolveTrackPlaybackAtFrame(track, frame),
      ...(fx ? { fx } : {}),
    });
  }
  return out;
}

const SYMBOL_REF_RE = /"symbol":"([^"\\]+)"/g;

/** Symbol ids referenced by instance groups inside layer JSON (string scan). */
export function scanInstanceSymbolIds(json: string): string[] {
  if (!json || json.indexOf('"symbol":"') === -1) return [];
  const ids = new Set<string>();
  for (const m of json.matchAll(SYMBOL_REF_RE)) ids.add(m[1]!);
  return [...ids];
}

export function cloneSymbol(symbol: SymbolDefinition): SymbolDefinition {
  return {
    id: symbol.id,
    name: symbol.name,
    duration: symbol.duration,
    tracks: symbol.tracks.map((t) => {
      const fx = cloneFxList(t.fx);
      return {
        ...t,
        ...(fx ? { fx } : { fx: undefined }),
        keyframes: t.keyframes.map((k) => ({
          ...k,
          ...(k.tween ? { tween: { ...k.tween } } : {}),
        })),
        ...(t.gotos?.length
          ? { gotos: t.gotos.map((g) => ({ frame: g.frame, target: { ...g.target } })) }
          : { gotos: undefined }),
      };
    }),
    tags: symbol.tags.map((t) => ({ ...t })),
  };
}

export function cloneSymbols(
  symbols: Record<string, SymbolDefinition> | Map<string, SymbolDefinition>,
): Record<string, SymbolDefinition> {
  const out: Record<string, SymbolDefinition> = {};
  const entries = symbols instanceof Map ? symbols.entries() : Object.entries(symbols);
  for (const [id, sym] of entries) out[id] = cloneSymbol(sym);
  return out;
}

/** Normalize an untrusted symbol record; null when unusable. */
export function normalizeSymbol(raw: unknown, fallbackId: string): SymbolDefinition | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<SymbolDefinition>;
  const id = typeof s.id === "string" && s.id ? s.id : fallbackId;
  const name =
    typeof s.name === "string" && s.name.trim() ? s.name.trim().slice(0, 64) : "Symbol";
  const duration = Math.max(1, Math.min(9999, Math.round(Number(s.duration)) || 1));
  const tracks: SymbolTrack[] = [];
  for (const t of Array.isArray(s.tracks) ? s.tracks : []) {
    if (!t || typeof t.id !== "string" || !Array.isArray(t.keyframes)) continue;
    const keyframes: Keyframe[] = [];
    for (const k of t.keyframes) {
      const frameIndex = Math.round(Number(k?.frameIndex));
      if (!Number.isFinite(frameIndex) || frameIndex < 0 || frameIndex >= duration) continue;
      const contentId =
        typeof k.contentId === "string" && k.contentId ? k.contentId : EMPTY_CONTENT_ID;
      const tween = normalizeKeyframeTween(k?.tween);
      keyframes.push({
        frameIndex,
        contentId,
        holdUntil: Number(k.holdUntil),
        ...(tween && contentId !== EMPTY_CONTENT_ID ? { tween } : {}),
      });
    }
    keyframes.sort((a, b) => a.frameIndex - b.frameIndex);
    for (let i = 0; i < keyframes.length; i++) {
      const kf = keyframes[i]!;
      if (kf.contentId === EMPTY_CONTENT_ID) {
        kf.holdUntil = kf.frameIndex;
        delete kf.tween;
        continue;
      }
      const spanEnd = (keyframes[i + 1]?.frameIndex ?? duration) - 1;
      kf.holdUntil = Number.isFinite(kf.holdUntil)
        ? Math.max(kf.frameIndex, Math.min(kf.holdUntil, spanEnd))
        : spanEnd;
    }
    if (keyframes.length === 0) {
      keyframes.push({ frameIndex: 0, contentId: EMPTY_CONTENT_ID, holdUntil: 0 });
    }
    const kind = t.kind === "symbol" ? "symbol" : "vector";
    const symbolId =
      kind === "symbol" && typeof t.symbolId === "string" && t.symbolId
        ? t.symbolId
        : undefined;
    const gotos = kind === "symbol" ? normalizeGotos(t.gotos, duration) : [];
    const fx = normalizeFxList(t.fx);
    tracks.push({
      id: t.id,
      name: typeof t.name === "string" ? t.name : "Layer",
      visible: t.visible !== false,
      locked: !!t.locked,
      kind,
      ...(symbolId ? { symbolId } : {}),
      keyframes,
      ...(gotos.length > 0 ? { gotos } : {}),
      ...(fx ? { fx } : {}),
    });
  }
  const tags: SymbolTag[] = [];
  for (const t of Array.isArray(s.tags) ? s.tags : []) {
    if (!t || typeof t !== "object") continue;
    let start = Math.round(Number(t.start));
    let end = Math.round(Number(t.end));
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    if (start > end) [start, end] = [end, start];
    start = Math.max(0, Math.min(duration - 1, start));
    end = Math.max(0, Math.min(duration - 1, end));
    if (start > end) continue;
    const mode = isSymbolPlayMode(t.mode) ? t.mode : undefined;
    tags.push({
      id: typeof t.id === "string" && t.id ? t.id : `tag-${tags.length + 1}`,
      name: typeof t.name === "string" && t.name.trim() ? t.name.trim().slice(0, 64) : "Tag",
      start,
      end,
      ...(mode && mode !== "loop" ? { mode } : {}),
    });
  }
  return { id, name, duration, tracks, tags };
}
