import {
  celsIntersectingMarquee,
  computeCelRenderItems,
  computeGhostItems,
  computeRulerTicks,
  findCoveringSpan,
  formatTimeLabel,
  pruneMissingCels,
  selectionBoundsFromCels,
  shiftSelectedCels,
  toggleCelSelection,
  zoomTierForWidth,
} from "./model";
import type { TimelineSpanKeyframe } from "./types";

function assert(cond: unknown, msg: string) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`ok   ${msg}`);
}

const sampleKfs: TimelineSpanKeyframe[] = [
  { frame: 0, blank: false, holdUntil: 2 },
  { frame: 3, blank: false, holdUntil: 3 },
  { frame: 5, blank: true, holdUntil: 5 },
  { frame: 6, blank: false, holdUntil: 9 },
];
const kfsByLayer = new Map([["L1", sampleKfs]]);

// 1. Zoom tiers
assert(zoomTierForWidth(24) === "micro", "24px/f is micro tier");
assert(zoomTierForWidth(10) === "medium", "10px/f is medium tier");
assert(zoomTierForWidth(2) === "macro", "2px/f is macro tier");

// 2. Time label formatting
assert(formatTimeLabel(0, 24) === "0s", "frame 0 formats as 0s");
assert(formatTimeLabel(24, 24) === "1s", "frame 24 @ 24fps formats as 1s");
assert(formatTimeLabel(1440, 24) === "1:00", "frame 1440 @ 24fps formats as 1:00");

// 3. Ruler numbers: show all consecutive numbers when space allows, clean grouping when cramped
const groupedTicks = computeRulerTicks(240, 8, 24, 0, 50);
assert(
  groupedTicks.some((t) => t.label === "5") && groupedTicks.some((t) => t.label === "10"),
  "ruler groups evenly by 5s/10s when zoomed out",
);

const microTicks = computeRulerTicks(50, 20, 24, 0, 9);
assert(
  microTicks.length === 10 &&
    microTicks[0]!.label === "1" &&
    microTicks[1]!.label === "2" &&
    microTicks[2]!.label === "3" &&
    microTicks[9]!.label === "10",
  "ruler shows all consecutive numbers 1..10 when space allows",
);

// 4. Span lookup
const hit = findCoveringSpan(sampleKfs, 1, 20);
assert(hit !== null && hit.kf.frame === 0 && hit.spanEnd === 2, "frame 1 maps to 0..2 span");
assert(findCoveringSpan(sampleKfs, 5, 20) === null, "blank keyframe is not a fillable span");

// 5. Collision-only ripple-push preview math (empty frames absorb growth!)
// sampleKfs: [0..2], [3..3], (empty at 4!), [5..5 blank], [6..9]
const rippled = computeCelRenderItems({
  layerId: "L1",
  keyframes: sampleKfs,
  duration: 20,
  frameCellW: 20,
  locked: false,
  selectedCels: [{ layerId: "L1", frame: 0 }],
  holdResize: {
    layerId: "L1",
    keyframeStart: 0,
    origEnd: 2,
    previewEnd: 4,
    delta: 2,
    targets: [{ layerId: "L1", frame: 0 }],
  },
  movePreview: null,
});
assert(rippled[0]!.len === 5 && rippled[0]!.resizing, "first cel extends to len 5 (0..4)");
assert(rippled[1]!.start === 5, "touching cel [3..3] pushed to frame 5");
assert(rippled[2]!.start === 6, "blank cel [5..5] pushed by +1 (empty frame 4 absorbed 1 frame of growth!)");
assert(rippled[3]!.start === 7 && rippled[3]!.end === 10, "fourth cel [6..9] pushed by +1 to 7..10");

// Multi-cel simultaneous resize: [0..2] and [3..3] both grow by +1
const multiResize = computeCelRenderItems({
  layerId: "L1",
  keyframes: sampleKfs,
  duration: 20,
  frameCellW: 20,
  locked: false,
  selectedCels: [{ layerId: "L1", frame: 0 }, { layerId: "L1", frame: 3 }],
  holdResize: {
    layerId: "L1",
    keyframeStart: 0,
    origEnd: 2,
    previewEnd: 3,
    delta: 1,
    targets: [{ layerId: "L1", frame: 0 }, { layerId: "L1", frame: 3 }],
  },
  movePreview: null,
});
assert(multiResize[0]!.start === 0 && multiResize[0]!.end === 3, "multi-resize: first cel grows 0..3");
assert(multiResize[1]!.start === 4 && multiResize[1]!.end === 5, "multi-resize: second cel shifts to 4 and grows 4..5");
assert(multiResize[2]!.start === 6, "multi-resize: touching blank at 5 pushed to 6");

// Extending into an empty gap without colliding does NOT push later cels
const gapAbsorb = computeCelRenderItems({
  layerId: "L1",
  keyframes: sampleKfs,
  duration: 20,
  frameCellW: 20,
  locked: false,
  selectedCels: [{ layerId: "L1", frame: 3 }],
  holdResize: {
    layerId: "L1",
    keyframeStart: 3,
    origEnd: 3,
    previewEnd: 4,
    delta: 1,
    targets: [{ layerId: "L1", frame: 3 }],
  },
  movePreview: null,
});
assert(gapAbsorb[1]!.len === 2, "cel [3..3] extends into empty frame 4");
assert(gapAbsorb[2]!.start === 5 && gapAbsorb[3]!.start === 6, "empty gap absorbed growth — later cels unmoved");

// Shortening a cel does NOT pull later cels
const shrunk = computeCelRenderItems({
  layerId: "L1",
  keyframes: sampleKfs,
  duration: 20,
  frameCellW: 20,
  locked: false,
  selectedCels: [{ layerId: "L1", frame: 0 }],
  holdResize: {
    layerId: "L1",
    keyframeStart: 0,
    origEnd: 2,
    previewEnd: 0,
    delta: -2,
    targets: [{ layerId: "L1", frame: 0 }],
  },
  movePreview: null,
});
assert(shrunk[0]!.len === 1, "first cel shrinks to 1 frame");
assert(shrunk[1]!.start === 3 && shrunk[3]!.start === 6, "shortening leaves empty space without pulling later cels");

// 6. Internal trim handle visibility (only on selected cel >= 22px wide)
const narrowCels = computeCelRenderItems({
  layerId: "L1",
  keyframes: sampleKfs,
  duration: 20,
  frameCellW: 12,
  locked: false,
  selectedCels: [{ layerId: "L1", frame: 3 }],
  holdResize: null,
  movePreview: null,
});
assert(!narrowCels[1]!.showTrimHandle, "narrow 12px selected cel hides internal trim handle");
assert(rippled[0]!.showTrimHandle, "wide 100px selected cel shows internal trim handle");

// 7. Cel-object selection: marquee, toggle, bounds, shift, prune
const marqueeHits = celsIntersectingMarquee(
  { startFrame: 2, endFrame: 6, startLayerIdx: 0, endLayerIdx: 0 },
  ["L1"],
  kfsByLayer,
  () => false,
  20,
);
assert(marqueeHits.length === 4, "marquee 2..6 intersects all 4 overlapping cels");

const emptyMarquee = celsIntersectingMarquee(
  { startFrame: 12, endFrame: 16, startLayerIdx: 0, endLayerIdx: 0 },
  ["L1"],
  kfsByLayer,
  () => false,
  20,
);
assert(emptyMarquee.length === 0, "marquee over empty frames selects nothing");

const toggled = toggleCelSelection([{ layerId: "L1", frame: 0 }], { layerId: "L1", frame: 6 });
assert(toggled.length === 2, "Shift+click adds non-contiguous cel");
const bounds = selectionBoundsFromCels(toggled, kfsByLayer, 20);
assert(bounds !== null && bounds.start === 0 && bounds.end === 9, "bounds spans 0..9");

const shifted = shiftSelectedCels(toggled, 3, 20);
assert(shifted[0]!.frame === 3 && shifted[1]!.frame === 9, "shiftSelectedCels moves cel refs by +3");

const pruned = pruneMissingCels([{ layerId: "L1", frame: 0 }, { layerId: "L1", frame: 99 }], kfsByLayer, () => false);
assert(pruned.length === 1 && pruned[0]!.frame === 0, "pruneMissingCels drops deleted keyframes");

// 8. Ghost items during move preview
const ghosts = computeGhostItems(sampleKfs, 0, 3, 4, 20);
assert(ghosts.length === 2 && ghosts[0]!.start === 4 && ghosts[1]!.start === 7, "ghosts shift cleanly by +4");

console.log("\ntimeline model.check: all passed");
