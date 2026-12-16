/**
 * Node check for classic tweens: affine decomposition, easing, interpolation,
 * frame resolution, and legacy symbol-layer migration.
 * Run with `npm run check:tweens`.
 */
import {
  applyAffine,
  mulAffine,
  rotateAbout,
  scaleAbout,
  translation,
  type Affine,
} from "../vector/kernel";
import { decodeContent, encodeContent, type PlacedInstance } from "../vector/content";
import {
  childFrameFor,
  resolveSymbolFrame,
  resolveTrackPlaybackAtFrame,
  type SymbolDefinition,
} from "./symbols";
import {
  decomposeAffine,
  evalTweenEase,
  interpolateInstance,
  migrateTracksToSymbolLayers,
  recomposeAffine,
  resolveTrackContentAtFrame,
  shortestAngleDelta,
} from "./tweens";
import { EMPTY_CONTENT_ID, TWEEN_EASES, type TweenEase } from "./keyframes";

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function nearly(a: number, b: number, eps = 1e-5): boolean {
  return Math.abs(a - b) <= eps;
}

function affineClose(a: Affine, b: Affine, eps = 1e-5): boolean {
  return a.every((v, i) => nearly(v, b[i]!, eps));
}

function roundTrip(name: string, m: Affine): void {
  const back = recomposeAffine(decomposeAffine(m));
  check(name, affineClose(m, back), JSON.stringify(back));
}

function pose(
  matrix: Affine,
  pivot: { x: number; y: number } = { x: 0, y: 0 },
  extra: Partial<PlacedInstance> = {},
): PlacedInstance {
  return {
    symbol: "sq",
    iid: "i1",
    mode: "single",
    firstFrame: 0,
    matrix,
    pivot,
    ...extra,
  };
}

// 1. Affine decomposition round-trips.
{
  roundTrip("translation", translation(40, -15));
  roundTrip(
    "non-uniform scale",
    mulAffine(translation(3, 8), scaleAbout(2.5, 0.4, { x: 0, y: 0 })),
  );
  roundTrip(
    "rotation",
    mulAffine(translation(-6, 9), rotateAbout(37, { x: 0, y: 0 })),
  );
  const skew = 0.35;
  roundTrip("skew", [2, 0, 1.2 * Math.tan(skew), 1.2, 5, -2]);
  roundTrip("negative scale", [1.5, 0, 0, -2.25, 4, 7]);
  const pivot = { x: 12, y: -4 };
  roundTrip("off-center rotation", rotateAbout(140, pivot));
  const combined = mulAffine(
    translation(12, -7),
    mulAffine(rotateAbout(37, { x: 0, y: 0 }), scaleAbout(1.5, -0.8, { x: 0, y: 0 })),
  );
  roundTrip("scale flip + rotation + translation", combined);
}

// 2. Shortest-arc rotation and pivot-preserving interpolation.
{
  const from = (350 * Math.PI) / 180;
  const to = (10 * Math.PI) / 180;
  const delta = shortestAngleDelta(from, to);
  check("shortest arc 350° → 10° is +20°", nearly(delta, (20 * Math.PI) / 180), String(delta));

  const start = pose(rotateAbout(350, { x: 0, y: 0 }));
  const end = pose(rotateAbout(10, { x: 0, y: 0 }));
  const mid = interpolateInstance(start, end, 0.5, "linear");
  const rot = decomposeAffine(mid.matrix).rotation;
  check("mid rotation crosses 0°", nearly(rot, 0) || nearly(Math.abs(rot), Math.PI * 2), String(rot));

  const pivot = { x: 10, y: -4 };
  const orbitStart = pose([1, 0, 0, 1, 0, 0], pivot);
  const orbitEnd = pose(rotateAbout(180, pivot), pivot);
  const orbit = interpolateInstance(orbitStart, orbitEnd, 0.5, "linear");
  const world = applyAffine(orbit.matrix, orbit.pivot);
  check("world pivot stays put", nearly(world.x, pivot.x) && nearly(world.y, pivot.y), JSON.stringify(world));
  const swung = applyAffine(orbit.matrix, { x: pivot.x + 5, y: pivot.y });
  check(
    "off-center point orbits the pivot",
    nearly(swung.x, pivot.x) && nearly(swung.y, pivot.y + 5),
    JSON.stringify(swung),
  );
  check("symbol identity stays on the start pose", orbit.symbol === "sq" && orbit.iid === "i1" && orbit.mode === "single");
}

// 3. Easing endpoints and monotonicity.
{
  for (const ease of TWEEN_EASES) {
    check(`${ease} 0 → 0`, evalTweenEase(0, ease) === 0);
    check(`${ease} 1 → 1`, evalTweenEase(1, ease) === 1);
    let prev = -1;
    let mono = true;
    for (let i = 0; i <= 20; i++) {
      const y = evalTweenEase(i / 20, ease);
      if (y + 1e-9 < prev) mono = false;
      prev = y;
    }
    check(`${ease} monotonic`, mono);
  }
  check("ease-in is slower than linear at the midpoint", evalTweenEase(0.5, "ease-in") < 0.5);
  check("ease-out is faster than linear at the midpoint", evalTweenEase(0.5, "ease-out") > 0.5);
}

// 4. Opacity serialization.
{
  const faded = encodeContent(null, [pose([1, 0, 0, 1, 0, 0], { x: 0, y: 0 }, { opacity: 0.5 })]);
  const decoded = decodeContent(faded).instances[0];
  check("opacity 0.5 round-trips", decoded?.opacity === 0.5, faded);
  const opaque = encodeContent(null, [pose([1, 0, 0, 1, 0, 0])]);
  check("opacity 1 is omitted", !opaque.includes("opacity"));
  const zero = encodeContent(null, [pose([1, 0, 0, 1, 0, 0], { x: 0, y: 0 }, { opacity: 0 })]);
  check("opacity 0 is kept", decodeContent(zero).instances[0]?.opacity === 0);
}

function stored(x: number, opacity?: number): string {
  return encodeContent(null, [pose(translation(x, 0), { x: 0, y: 0 }, opacity === undefined ? {} : { opacity })]);
}

const bag = new Map<string, string>([
  ["a", stored(0, 1)],
  ["b", stored(100, 0)],
]);
const get = (id: string) => bag.get(id) ?? "";

// 5. Frame resolution: active, broken, static.
{
  const active = {
    kind: "symbol",
    keyframes: [
      { frameIndex: 0, contentId: "a", holdUntil: 1, tween: { ease: "linear" as TweenEase } },
      { frameIndex: 2, contentId: "b", holdUntil: 2 },
    ],
  };
  const atStart = resolveTrackContentAtFrame(active, 0, get);
  check("tween start reuses stored content", !atStart.tweened && atStart.contentKey === "a");
  const atMid = resolveTrackContentAtFrame(active, 1, get);
  const midInst = decodeContent(atMid.json).instances[0];
  check("mid frame is tweened", atMid.tweened && atMid.contentKey.startsWith("tween:a:b:1:linear"));
  check("mid position and opacity", nearly(midInst?.matrix[4] ?? -1, 50, 1e-3) && nearly(midInst?.opacity ?? -1, 0.5, 1e-3));
  const atFrac = resolveTrackContentAtFrame(active, 1.5, get);
  const fracInst = decodeContent(atFrac.json).instances[0];
  check(
    "fractional frame eases inside the span",
    atFrac.tweened && nearly(fracInst?.matrix[4] ?? -1, 75, 1e-3) && nearly(fracInst?.opacity ?? -1, 0.25, 1e-3),
  );
  const bare = resolveTrackContentAtFrame(active, 1, get, false);
  check(
    "tween can skip json encoding",
    bare.json === "" && bare.tweened && nearly(bare.instance?.matrix[4] ?? -1, 50, 1e-3),
  );

  const broken = {
    kind: "symbol",
    keyframes: [
      { frameIndex: 0, contentId: "a", holdUntil: 2, tween: { ease: "ease-in" as TweenEase } },
      { frameIndex: 5, contentId: "b", holdUntil: 5 },
    ],
  };
  const held = resolveTrackContentAtFrame(broken, 2, get);
  check("broken tween stays on the start pose", !held.tweened && held.contentKey === "a" && held.json === bag.get("a"));

  const still = {
    kind: "symbol",
    keyframes: [
      { frameIndex: 0, contentId: "a", holdUntil: 4 },
      { frameIndex: 5, contentId: "b", holdUntil: 5 },
    ],
  };
  const heldStill = resolveTrackContentAtFrame(still, 3, get);
  check("static hold reuses the content id", !heldStill.tweened && heldStill.contentKey === "a");
}

// 6. Nested symbol tween.
{
  const nested: SymbolDefinition = {
    id: "host",
    name: "Host",
    duration: 3,
    tags: [],
    tracks: [
      {
        id: "st",
        name: "Square",
        visible: true,
        locked: false,
        kind: "symbol",
        symbolId: "sq",
        keyframes: [
          { frameIndex: 0, contentId: "a", holdUntil: 1, tween: { ease: "linear" } },
          { frameIndex: 2, contentId: "b", holdUntil: 2 },
        ],
      },
    ],
  };
  const layers = resolveSymbolFrame(nested, 1, { getContent: get });
  const inst = decodeContent(layers[0]?.json ?? "").instances[0];
  check(
    "nested tween resolves inside the symbol",
    layers.length === 1 && layers[0]!.contentId.startsWith("tween:") && nearly(inst?.matrix[4] ?? -1, 50, 1e-3),
  );
  const childAt = childFrameFor({ firstFrame: 0 }, { elapsed: 1.5 }, nested);
  const fractional = resolveSymbolFrame(nested, childAt, { getContent: get });
  const fracInst = decodeContent(fractional[0]?.json ?? "").instances[0];
  check(
    "nested tween eases smoothly on fractional child frames",
    nearly(childAt, 1.5) && nearly(fracInst?.matrix[4] ?? -1, 75, 1e-3),
  );
  const bareLayers = resolveSymbolFrame(nested, 1.5, { getContent: get }, false);
  check(
    "nested tween can skip json encoding",
    bareLayers[0]?.json === "" && nearly(bareLayers[0]?.instance?.matrix[4] ?? -1, 75, 1e-3),
  );
}

// 7. Legacy mixed tracks become dedicated symbol layers.
{
  const store = new Map<string, string>();
  let n = 0;
  const put = (json: string) => {
    const id = `n${n++}`;
    store.set(id, json);
    return id;
  };
  const inst = pose(translation(8, 3));
  const mixedId = put(encodeContent(new Uint8Array([1, 2, 3]), [inst]));
  const onlyId = put(encodeContent(null, [inst]));
  const shapeOnly = put(encodeContent(new Uint8Array([9]), []));
  const migrated = migrateTracksToSymbolLayers(
    [
      {
        id: "shapes",
        name: "Shapes",
        visible: true,
        locked: false,
        kind: "vector",
        keyframes: [{ frameIndex: 0, contentId: shapeOnly, holdUntil: 0 }],
      },
      {
        id: "mixed",
        name: "Mixed",
        visible: true,
        locked: true,
        kind: "vector",
        keyframes: [{ frameIndex: 0, contentId: mixedId, holdUntil: 4 }],
      },
      {
        id: "only",
        name: "Only",
        visible: true,
        locked: false,
        kind: "vector",
        keyframes: [{ frameIndex: 0, contentId: onlyId, holdUntil: 2 }],
      },
      {
        id: "snd",
        name: "Sound",
        visible: true,
        locked: false,
        kind: "audio",
        keyframes: [{ frameIndex: 0, contentId: "empty", holdUntil: 0 }],
      },
    ],
    (id) => store.get(id) ?? "",
    put,
    () => "layer-symbol",
    (id) => `Name ${id}`,
  );
  const shapes = migrated.find((t) => t.id === "shapes");
  const mixed = migrated.find((t) => t.id === "mixed");
  const lifted = migrated.find((t) => t.kind === "symbol" && t.id === "layer-symbol");
  const only = migrated.find((t) => t.id === "only");
  const audio = migrated.find((t) => t.id === "snd");
  const mixedContent = mixed ? decodeContent(store.get(mixed.keyframes[0]!.contentId) ?? "") : null;
  const liftedContent = lifted ? decodeContent(store.get(lifted.keyframes[0]!.contentId) ?? "") : null;
  check("shape-only track stays vector", shapes?.kind === "vector");
  check("mixed track keeps its shapes", !!mixedContent && mixedContent.map.length > 0 && mixedContent.instances.length === 0);
  check(
    "mixed instance becomes a symbol layer above it",
    lifted?.symbolId === "sq" &&
      lifted.name === "Name sq" &&
      lifted.locked === false &&
      lifted.keyframes[0]?.holdUntil === 4 &&
      liftedContent?.instances.length === 1 &&
      migrated.indexOf(lifted!) > migrated.indexOf(mixed!),
  );
  check("instance-only track is promoted in place", only?.kind === "symbol" && only.symbolId === "sq" && only.id === "only");
  check("audio track is untouched", audio?.kind === "audio");
}

{
  const track = {
    keyframes: [
      { frameIndex: 0, contentId: "a", holdUntil: 4, tween: { ease: "linear" as const } },
      { frameIndex: 5, contentId: "b", holdUntil: 8 },
      { frameIndex: 10, contentId: EMPTY_CONTENT_ID, holdUntil: 10 },
      { frameIndex: 11, contentId: "a", holdUntil: 12 },
    ],
    gotos: [{ frame: 2, target: { kind: "frame" as const, frame: 1 } }],
  };
  const mid = resolveTrackPlaybackAtFrame(track, 7);
  const after = resolveTrackPlaybackAtFrame(track, 11);
  check("goto stays active across a tween span", mid.goto?.kind === "frame" && mid.elapsed === 5);
  check("goto does not cross a blank tween gap", after.goto === undefined && after.elapsed === 0);
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("all passed");
