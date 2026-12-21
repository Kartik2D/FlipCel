/**
 * Node check for the v4 content / symbol pipeline: instance placement,
 * content merge/translate, symbol frame resolution and recursive SVG output.
 * Run with `npm run check:symbols`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { VectorLayer, initKernelSync, rectRing } from "./kernel";
import {
  contentCache,
  contentFills,
  decodeContent,
  encodeLayerContent,
  instanceContent,
  mergeContents,
  remapContentFills,
  scanContentSymbolIds,
  translateContent,
  withFreshInstanceIds,
} from "./content";
import { Palette } from "./palette";
import { contentToSvgPaths, layerToSvgPaths } from "./svg";
import { EMPTY_CONTENT_ID } from "../document/keyframes";
import {
  childFrameFor,
  cloneSymbol,
  normalizeSymbol,
  resolveSymbolFrame,
  resolveTrackPlaybackAtFrame,
  type SymbolDefinition,
  type SymbolResolver,
} from "../document/symbols";

// Path2D stub so `faces()` can run outside a browser.
class FakePath2D {
  moveTo() {}
  lineTo() {}
  quadraticCurveTo() {}
  bezierCurveTo() {}
  closePath() {}
}
(globalThis as { Path2D?: unknown }).Path2D = FakePath2D;

const wasmPath = fileURLToPath(new URL("./pkg/kernel_bg.wasm", import.meta.url));
initKernelSync(readFileSync(wasmPath));

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

const palette = new Palette();
const red = palette.fillFor("#ff0000");
const blue = palette.fillFor("#0000ff");

// Symbol "sq": one track, two keyframes (red square at 0, blue square at 2), duration 4.
const squareJson = (fill: number) => {
  const l = new VectorLayer();
  l.paint([rectRing(-10, -10, 20, 20)], fill);
  const json = encodeLayerContent(l, []);
  l.free();
  return json;
};
const contents = new Map<string, string>([
  ["c-red", squareJson(red)],
  ["c-blue", squareJson(blue)],
]);
const symbol: SymbolDefinition = {
  id: "sq",
  name: "Square",
  duration: 4,
  tags: [],
  tracks: [
    {
      id: "t1",
      name: "Layer 1",
      visible: true,
      locked: false,
      kind: "vector",
      keyframes: [
        { frameIndex: 0, contentId: "c-red", holdUntil: 1 },
        { frameIndex: 2, contentId: "c-blue", holdUntil: 3 },
      ],
    },
  ],
};
const resolver: SymbolResolver = {
  getSymbol: (id) => (id === "sq" ? symbol : null),
  getContent: (id) => contents.get(id) ?? "",
};

// 1. Instance content round trip.
{
  const json = instanceContent({ symbol: "sq", iid: "i1", mode: "loop", firstFrame: 0 }, { x: 100, y: 50 });
  const c = decodeContent(json);
  check("instance content has no map", c.map.length === 0);
  check("instance placed at origin", c.instances.length === 1 && c.instances[0].matrix[4] === 100 && c.instances[0].matrix[5] === 50);
  check("scan symbol ids", scanContentSymbolIds(json).join() === "sq");
  const fresh = withFreshInstanceIds(json, () => "fresh");
  check("fresh instance ids", decodeContent(fresh).instances[0].iid === "fresh");
  const moved = translateContent(json, 5, -5);
  const m = decodeContent(moved).instances[0].matrix;
  check("translate moves instance", m[4] === 105 && m[5] === 45, JSON.stringify(m));
}

// 2. Merge shapes + instances; translate moves the map too.
{
  const below = squareJson(red);
  const above = instanceContent({ symbol: "sq", iid: "i2", mode: "single", firstFrame: 2 }, { x: 0, y: 0 });
  const merged = mergeContents(below, above);
  const c = decodeContent(merged);
  check("merge keeps map", c.map.length > 0);
  check("merge keeps instance", c.instances.length === 1);
  const moved = translateContent(merged, 100, 0);
  const layer = VectorLayer.fromBytes(decodeContent(moved).map);
  check("translate moves map", layer.faceAt({ x: 100, y: 0 }) === red && layer.faceAt({ x: 0, y: 0 }) === 0);
  layer.free();
  check("content fills", contentFills(merged).join() === String(red));
  const remapped = remapContentFills(merged, [[red, blue]]);
  check("remap fills", !!remapped && contentFills(remapped).join() === String(blue));
}

// 3. Tag playback and goto markers. Untagged frames loop the whole symbol.
{
  const whole = { duration: 4, tags: [] as SymbolDefinition["tags"] };
  check("untagged loops", childFrameFor({ firstFrame: 3 }, 1, whole) === 0);
  check("untagged loops across the symbol", childFrameFor({ firstFrame: 0 }, 5, whole) === 1);
  const walk = { id: "walk", name: "Walk", start: 2, end: 4 };
  const tagged = {
    duration: 8,
    tags: [{ ...walk, mode: "loop" as const }],
  };
  check(
    "tag loop stays inside the tag",
    childFrameFor({ firstFrame: 0 }, { elapsed: 3, goto: { kind: "tag", tagId: "walk" } }, tagged) === 2,
  );
  check(
    "tag once clamps at the tag end",
    childFrameFor({ firstFrame: 0 }, { elapsed: 9, goto: { kind: "tag", tagId: "walk" } }, {
      duration: 8,
      tags: [{ ...walk, mode: "once" as const }],
    }) === 4,
  );
  check(
    "tag single holds the tag start",
    childFrameFor({ firstFrame: 0 }, { elapsed: 5, goto: { kind: "tag", tagId: "walk" } }, {
      duration: 8,
      tags: [{ ...walk, mode: "single" as const }],
    }) === 2,
  );
  check(
    "deleted tag degrades to frame 0",
    childFrameFor({ firstFrame: 3 }, { elapsed: 1, goto: { kind: "tag", tagId: "gone" } }, tagged) === 0,
  );
  check(
    "frame goto plays the covering tag",
    childFrameFor({ firstFrame: 0 }, { elapsed: 1, goto: { kind: "frame", frame: 3 } }, {
      duration: 8,
      tags: [{ ...walk, mode: "once" as const }],
    }) === 4,
  );
  check(
    "frame outside every tag loops the symbol",
    childFrameFor({ firstFrame: 0 }, { elapsed: 2, goto: { kind: "frame", frame: 6 } }, tagged) === 0,
  );

  const plainTrack = {
    keyframes: [
      { frameIndex: 2, contentId: "a", holdUntil: 4 },
      { frameIndex: 5, contentId: "b", holdUntil: 8 },
      { frameIndex: 9, contentId: EMPTY_CONTENT_ID, holdUntil: 9 },
      { frameIndex: 10, contentId: "a", holdUntil: 12 },
    ],
  };
  check(
    "default playback advances from first appearance across later keyframes",
    resolveTrackPlaybackAtFrame(plainTrack, 7).elapsed === 5,
  );
  check(
    "reappearing after a blank starts a fresh run",
    resolveTrackPlaybackAtFrame(plainTrack, 11).elapsed === 1,
  );

  const track = {
    keyframes: [
      { frameIndex: 0, contentId: "a", holdUntil: 2 },
      { frameIndex: 3, contentId: "a", holdUntil: 5 },
      { frameIndex: 6, contentId: EMPTY_CONTENT_ID, holdUntil: 6 },
      { frameIndex: 7, contentId: "a", holdUntil: 9 },
    ],
    gotos: [
      { frame: 1, target: { kind: "tag" as const, tagId: "walk" } },
      { frame: 8, target: { kind: "frame" as const, frame: 2 } },
    ],
  };
  const before = resolveTrackPlaybackAtFrame(track, 0);
  const across = resolveTrackPlaybackAtFrame(track, 4);
  const afterGap = resolveTrackPlaybackAtFrame(track, 7);
  const later = resolveTrackPlaybackAtFrame(track, 9);
  check("no marker yet uses the keyframe", before.elapsed === 0 && before.goto === undefined);
  check(
    "goto continues across a contiguous run",
    across.goto?.kind === "tag" && across.elapsed === 3,
  );
  check("a blank gap clears the goto", afterGap.goto === undefined && afterGap.elapsed === 0);
  check(
    "a later marker starts a new run",
    later.goto?.kind === "frame" && later.elapsed === 1,
  );

  const at0 = resolveSymbolFrame(symbol, 0, resolver);
  const at3 = resolveSymbolFrame(symbol, 3, resolver);
  check("resolve frame 0 → red", at0.length === 1 && at0[0].contentId === "c-red");
  check("resolve frame 3 → blue (held)", at3.length === 1 && at3[0].contentId === "c-blue" && at3[0].keyframeFrame === 2);
  check("resolved layer carries playback", at0[0].playback.elapsed === 0 && at0[0].playback.goto === undefined);
}

// 4. Recursive SVG: a layer holding an instance renders the symbol's art at the instance origin.
{
  const host = instanceContent({ symbol: "sq", iid: "i3", mode: "single", firstFrame: 2 }, { x: 200, y: 300 });
  const svg = contentToSvgPaths(host, palette, resolver);
  check("svg recurses into symbol", svg.includes('fill="#0000ff"'), svg.slice(0, 120));
  check("svg applies instance matrix", svg.includes("190 290") && svg.includes("210 310"), svg);
  const direct = layerToSvgPaths(VectorLayer.fromBytes(decodeContent(squareJson(red)).map), palette);
  check("svg direct layer", direct.includes('fill="#ff0000"') && direct.includes("Z"));
}

// 5. Nested instance inside a symbol (depth 2) + cache reuse.
{
  const inner = instanceContent({ symbol: "sq", iid: "i4", mode: "single", firstFrame: 0 }, { x: 0, y: 0 });
  contents.set("c-nested", mergeContents(squareJson(blue), inner));
  const outer: SymbolDefinition = {
    ...symbol,
    id: "outer",
    tracks: [{ ...symbol.tracks[0], keyframes: [{ frameIndex: 0, contentId: "c-nested", holdUntil: 0 }] }],
    duration: 1,
  };
  const res2: SymbolResolver = {
    getSymbol: (id) => (id === "outer" ? outer : id === "sq" ? symbol : null),
    getContent: (id) => contents.get(id) ?? "",
  };
  const host = instanceContent({ symbol: "outer", iid: "i5", mode: "single", firstFrame: 0 }, { x: 0, y: 0 });
  const svg = contentToSvgPaths(host, palette, res2);
  check("nested svg has both fills", svg.includes("#0000ff") && svg.includes("#ff0000"));
  const a = contentCache.get(contents.get("c-nested")!);
  const b = contentCache.get(contents.get("c-nested")!);
  check("content cache reuses decoded layer", a.layer === b.layer && a.layer !== null);
  contentCache.clear();
}

// 5b. Instance-only JSON must not evict cached vector layers.
{
  contentCache.clear();
  const vecJson = squareJson(red);
  const first = contentCache.get(vecJson);
  for (let i = 0; i < 250; i++) {
    contentCache.get(
      instanceContent(
        { symbol: "sq", iid: `evict-${i}`, mode: "single", firstFrame: 0 },
        { x: i, y: 0 },
      ),
    );
  }
  check(
    "instance-only json does not evict vector layers",
    contentCache.get(vecJson).layer === first.layer && first.layer !== null,
  );
  contentCache.clear();
}

// 6. Instance opacity composites as one SVG group.
{
  const host = instanceContent({ symbol: "sq", iid: "i6", mode: "single", firstFrame: 0 }, { x: 0, y: 0 });
  const inst = decodeContent(host).instances[0]!;
  const faded = encodeLayerContent(null, [{ ...inst, opacity: 0.4 }]);
  const svg = contentToSvgPaths(faded, palette, resolver);
  check("svg group opacity", svg.includes('<g opacity="0.4">') && svg.includes("</g>"), svg.slice(0, 160));
  const round = decodeContent(faded).instances[0]?.opacity;
  check("opacity survives content round-trip", round === 0.4);
}

// 7. Nested goto markers and normalization.
{
  const placed = instanceContent(
    { symbol: "sq", iid: "n1", mode: "loop", firstFrame: 0 },
    { x: 0, y: 0 },
  );
  contents.set("c-inst", placed);
  const jump: SymbolDefinition = {
    id: "jump",
    name: "Jump",
    duration: 2,
    tags: [],
    tracks: [
      {
        id: "sl",
        name: "Square",
        visible: true,
        locked: false,
        kind: "symbol",
        symbolId: "sq",
        keyframes: [{ frameIndex: 0, contentId: "c-inst", holdUntil: 1 }],
        gotos: [{ frame: 0, target: { kind: "frame", frame: 2 } }],
      },
    ],
  };
  const res: SymbolResolver = {
    getSymbol: (id) => (id === "jump" ? jump : id === "sq" ? symbol : null),
    getContent: (id) => contents.get(id) ?? "",
  };
  const layers = resolveSymbolFrame(jump, 0, res);
  check("nested goto rides the symbol layer", layers[0]?.playback.goto?.kind === "frame");
  const host = instanceContent(
    { symbol: "jump", iid: "n2", mode: "loop", firstFrame: 0 },
    { x: 0, y: 0 },
  );
  const svg = contentToSvgPaths(host, palette, res);
  check("svg follows the nested goto to the blue frame", svg.includes("#0000ff"), svg.slice(0, 180));
}

{
  const loaded = normalizeSymbol(
    {
      id: "s",
      name: "S",
      duration: 4,
      tags: [
        { id: "walk", name: "Walk", start: 0, end: 1, mode: "once" },
        { id: "idle", name: "Idle", start: 2, end: 3, mode: "nope" },
      ],
      tracks: [
        {
          id: "l",
          name: "L",
          kind: "symbol",
          symbolId: "sq",
          visible: true,
          keyframes: [{ frameIndex: 0, contentId: "c", holdUntil: 3 }],
          gotos: [
            { frame: 1, target: { kind: "tag", tagId: "walk" } },
            { frame: 1, target: { kind: "frame", frame: 2 } },
            { frame: 9, target: { kind: "frame", frame: 0 } },
            { frame: 0, target: { kind: "nope" } },
          ],
        },
        {
          id: "v",
          name: "V",
          kind: "vector",
          gotos: [{ frame: 0, target: { kind: "frame", frame: 1 } }],
          keyframes: [{ frameIndex: 0, contentId: "c", holdUntil: 0 }],
        },
      ],
    },
    "s",
  );
  const symbolTrack = loaded?.tracks.find((t) => t.id === "l");
  check("tag mode survives normalization", loaded?.tags.find((t) => t.id === "walk")?.mode === "once");
  check("unknown tag mode is dropped", loaded?.tags.find((t) => t.id === "idle")?.mode === undefined);
  check(
    "one goto per frame, out of range dropped",
    symbolTrack?.gotos?.length === 1 && symbolTrack.gotos[0]?.frame === 1 && symbolTrack.gotos[0]?.target.kind === "frame",
  );
  check("vector tracks drop gotos", loaded?.tracks.find((t) => t.id === "v")?.gotos === undefined);
}

{
  const loaded = normalizeSymbol(
    {
      id: "fxs",
      name: "Fx",
      duration: 1,
      tags: [],
      tracks: [
        {
          id: "t",
          name: "L",
          visible: true,
          locked: false,
          kind: "vector",
          fx: [
            { id: "fx1", shaderId: "outline", enabled: true, params: { u_thickness: 3, u_curve: -0.25 } },
            { id: "bad", shaderId: "" },
          ],
          keyframes: [{ frameIndex: 0, contentId: "c-red", holdUntil: 0 }],
        },
      ],
    },
    "fxs",
  );
  const fx = loaded?.tracks[0]?.fx;
  check("symbol keeps layer fx", fx?.length === 1 && fx[0]?.shaderId === "outline" && fx[0]?.params.u_thickness === 3);
  const cloned = loaded ? cloneSymbol(loaded) : null;
  if (cloned?.tracks[0]?.fx?.[0]) cloned.tracks[0].fx[0].params.u_thickness = 9;
  check("cloneSymbol detaches fx", loaded?.tracks[0]?.fx?.[0]?.params.u_thickness === 3);
  const layers = loaded
    ? resolveSymbolFrame(loaded, 0, { getSymbol: () => null, getContent: (id) => contents.get(id) ?? "" })
    : [];
  check("resolved symbol layer carries fx", layers[0]?.fx?.[0]?.shaderId === "outline");
}

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("all passed");
