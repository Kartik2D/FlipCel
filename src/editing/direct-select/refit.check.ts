/**
 * Node check for direct-select Simplify / Smooth (chain refitting through the
 * kernel). Run with `npm run check:refit`.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { VectorLayer, initKernelSync, rectRing, type Px } from "../../vector/kernel";
import { simplifyRings } from "./fit-curve";
import { chainsOf, rekeyPicks, simplifyChains, smoothChains, vertexKey } from "./refit";

class FakePath2D {
  subpaths: Px[][] = [];
  private current: Px[] | null = null;

  moveTo(x: number, y: number) {
    this.current = [{ x, y }];
    this.subpaths.push(this.current);
  }
  lineTo(x: number, y: number) {
    if (!this.current) this.moveTo(x, y);
    else this.current.push({ x, y });
  }
  quadraticCurveTo(cx: number, cy: number, x: number, y: number) {
    const p0 = this.current?.[this.current.length - 1] ?? { x: cx, y: cy };
    for (let i = 1; i <= 8; i++) {
      const t = i / 8;
      const mt = 1 - t;
      this.lineTo(
        mt * mt * p0.x + 2 * mt * t * cx + t * t * x,
        mt * mt * p0.y + 2 * mt * t * cy + t * t * y,
      );
    }
  }
  bezierCurveTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number) {
    const p0 = this.current?.[this.current.length - 1] ?? { x: c1x, y: c1y };
    for (let i = 1; i <= 8; i++) {
      const t = i / 8;
      const mt = 1 - t;
      this.lineTo(
        mt ** 3 * p0.x + 3 * mt ** 2 * t * c1x + 3 * mt * t ** 2 * c2x + t ** 3 * x,
        mt ** 3 * p0.y + 3 * mt ** 2 * t * c1y + 3 * mt * t ** 2 * c2y + t ** 3 * y,
      );
    }
  }
  closePath() {}
  rect() {}
  addPath() {}
}

function windingContains(path: FakePath2D, px: number, py: number): boolean {
  let winding = 0;
  for (const ring of path.subpaths) {
    const n = ring.length;
    if (n < 3) continue;
    for (let i = 0; i < n; i++) {
      const a = ring[i]!;
      const b = ring[(i + 1) % n]!;
      const cross = (b.x - a.x) * (py - a.y) - (px - a.x) * (b.y - a.y);
      if (a.y <= py) {
        if (b.y > py && cross > 0) winding++;
      } else {
        if (b.y <= py && cross < 0) winding--;
      }
    }
  }
  return winding !== 0;
}

const g = globalThis as Record<string, unknown>;
g.Path2D = FakePath2D;
g.window = { devicePixelRatio: 1 };
g.requestAnimationFrame = () => 0;
g.cancelAnimationFrame = () => {};
g.document = {
  createElement: (tag: string) => {
    if (tag === "canvas") {
      return {
        getContext: () => ({
          isPointInPath: (path: FakePath2D, x: number, y: number) => windingContains(path, x, y),
        }),
      };
    }
    return {};
  },
};

const wasmPath = fileURLToPath(new URL("../../vector/pkg/kernel_bg.wasm", import.meta.url));
initKernelSync(readFileSync(wasmPath));

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function segStats(layer: VectorLayer): { quads: number; lines: number } {
  let quads = 0;
  let lines = 0;
  for (const r of layer.regions()) for (const ring of r.rings) for (const s of ring.segs) s.kind === "Q" ? quads++ : lines++;
  return { quads, lines };
}

function pickAll(layer: VectorLayer): Map<string, Px> {
  return new Map(layer.vertices().map((v) => [vertexKey(v), v]));
}

/** A 48-gon ring 80px wide (like a traced brush loop): outer + opposite hole. */
function tracedLoop(): VectorLayer {
  const l = new VectorLayer();
  const poly = (r: number, hole = false) => {
    const pts: Px[] = [];
    for (let i = 0; i < 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      pts.push({ x: 200 + r * Math.cos(a), y: 200 + r * Math.sin(a) });
    }
    if (hole) pts.reverse();
    return { start: pts[0], segs: pts.slice(1).map((p) => ({ kind: "L" as const, to: p })) };
  };
  l.paint([poly(120), poly(80, true)], 1);
  return l;
}

// Simplify a traced loop with everything picked: far fewer vertices, all curves, fill kept.
{
  const l = tracedLoop();
  const before = l.vertices().length;
  const { changed, picks } = simplifyChains(l, pickAll(l), 1.5);
  const after = l.vertices().length;
  const stats = segStats(l);
  check("simplify changed", changed);
  check("simplify dropped most vertices", after < before / 2, `${before} -> ${after}`);
  check("simplify made curves", stats.quads > 0 && stats.lines === 0, JSON.stringify(stats));
  check("simplify kept the fill", l.faceAt({ x: 300, y: 200 }) === 1 && l.faceAt({ x: 200, y: 200 }) === 0);
  const re = rekeyPicks(l, picks);
  check("simplify re-picked surviving knots", re.size === after, `${re.size} of ${after}`);
  l.free();
}

// Simplify with only part of a ring picked: anchors stay, other vertices untouched.
{
  const l = tracedLoop();
  const verts = l.vertices();
  // Pick a run of outer-ring vertices (radius 120) with angle in (0, 90°).
  const picked = new Map<string, Px>();
  for (const v of verts) {
    const r = Math.hypot(v.x - 200, v.y - 200);
    const a = Math.atan2(v.y - 200, v.x - 200);
    if (r > 100 && a > 0.05 && a < Math.PI / 2 - 0.05) picked.set(vertexKey(v), v);
  }
  const chains = chainsOf(l.edges(), picked);
  check("partial pick is one open chain", chains.length === 1 && !chains[0].closed, `${chains.length}`);
  const anchors = chains[0] ? [chains[0].verts[0], chains[0].verts[chains[0].verts.length - 1]] : [];
  const before = l.vertices().length;
  const { changed } = simplifyChains(l, picked, 1.5);
  const after = l.vertices();
  check("partial simplify changed", changed);
  check("partial simplify dropped picked vertices only", after.length < before && after.length >= before - picked.size, `${before} -> ${after.length}`);
  check(
    "anchors survive",
    anchors.every((a) => after.some((v) => Math.hypot(v.x - a.x, v.y - a.y) < 0.06)),
  );
  check("unpicked quadrant untouched", after.filter((v) => Math.hypot(v.x - 200, v.y - 200) > 100 && v.x < 200).length === 23);
  l.free();
}

// Smooth a square: vertices stay, every edge becomes a curve, fill kept.
{
  const l = new VectorLayer();
  l.paint([rectRing(0, 0, 100, 100)], 1);
  const { changed, picks } = smoothChains(l, pickAll(l), 1 / 3);
  const stats = segStats(l);
  check("smooth changed", changed);
  const corners = [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }];
  check("smooth kept the corners", corners.every((c) => l.vertices().some((v) => v.x === c.x && v.y === c.y)));
  check("smooth curved every edge", stats.quads > 0 && stats.lines === 0, JSON.stringify(stats));
  check("smooth kept the fill", l.faceAt({ x: 50, y: 50 }) === 1);
  check("smooth bulges past the chord", l.faceAt({ x: 50, y: -5 }) === 1, "midpoint of the top edge bulges outward");
  check("smooth re-picked every vertex", rekeyPicks(l, picks).size === l.vertices().length, `${rekeyPicks(l, picks).size} of ${l.vertices().length}`);
  l.free();
}

// Smooth one vertex of a square: only its two edges change.
{
  const l = new VectorLayer();
  l.paint([rectRing(0, 0, 100, 100)], 1);
  const v = l.vertices().find((p) => p.x === 100 && p.y === 0)!;
  smoothChains(l, new Map([[vertexKey(v), v]]), 1 / 3);
  const straight = l.edges().filter((e) => !e.ctrl);
  check("single smooth keeps the two far edges straight", straight.length === 2, `${straight.length}`);
  check("single smooth curves the rest", l.edges().length > 2 && l.edges().length - straight.length >= 2);
  check(
    "single smooth leaves the far corners alone",
    straight.every((e) => [e.a, e.b].every((p) => (p.x === 0 && (p.y === 0 || p.y === 100)) || (p.x === 100 && p.y === 100))),
  );
  l.free();
}

// Smooth with a shared fill boundary: the neighbour's fill follows the new curve.
{
  const l = new VectorLayer();
  l.paint([rectRing(0, 0, 100, 100)], 1);
  l.paint([rectRing(100, 0, 100, 100)], 2);
  const shared = l.edges().find((e) => e.a.x === 100 && e.b.x === 100)!;
  const mid = { x: 100, y: 50 };
  // Pick the two shared-edge endpoints: the chain is just that edge between two degree-3 anchors → no interior → no-op.
  const picked = new Map([[vertexKey(shared.a), shared.a], [vertexKey(shared.b), shared.b]]);
  const r = smoothChains(l, picked, 1 / 3);
  check("junction vertices are anchors, not interior", !r.changed);
  check("fills intact", l.faceAt({ x: 50, y: 50 }) === 1 && l.faceAt({ x: 150, y: 50 }) === 2 && l.faceAt(mid) !== undefined);
  l.free();
}

// Splitting a curved edge with replaceChain (double-click add vertex) keeps the curve and fill.
{
  const l = new VectorLayer();
  l.paint([{ start: { x: 0, y: 0 }, segs: [{ kind: "Q", c: { x: 50, y: -60 }, to: { x: 100, y: 0 } }, { kind: "L", to: { x: 100, y: 100 } }, { kind: "L", to: { x: 0, y: 100 } }] }], 1);
  const e = l.edges().find((x) => x.ctrl)!;
  const t = 0.5;
  const lerp = (p: Px, q: Px): Px => ({ x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t });
  const c1 = lerp(e.a, e.ctrl!);
  const c2 = lerp(e.ctrl!, e.b);
  const mid = lerp(c1, c2);
  const insideBefore = l.faceAt({ x: 50, y: -25 });
  check("split accepted", l.replaceChain([e.a, e.b], [{ kind: "Q", c: c1, to: mid }, { kind: "Q", c: c2, to: e.b }]));
  check("split added a vertex", l.vertices().length === 5, `${l.vertices().length}`);
  check("split kept the curve", l.edges().filter((x) => x.ctrl).length === 2);
  check("split kept the fill", l.faceAt({ x: 50, y: -25 }) === insideBefore && l.faceAt({ x: 50, y: 50 }) === 1);
  l.free();
}

// Trace simplify runs on the rings, before paint. 0 keeps them; a loose tol drops corners.
{
  const pts: Px[] = [];
  for (let i = 0; i < 48; i++) {
    const a = (i / 48) * Math.PI * 2;
    pts.push({ x: 200 + 80 * Math.cos(a), y: 200 + 80 * Math.sin(a) });
  }
  const ring = { start: pts[0], segs: pts.slice(1).map((p) => ({ kind: "L" as const, to: p })) };
  const kept = simplifyRings([ring], 0);
  check("simplify off keeps the trace", kept[0] === ring);
  const loose = simplifyRings([ring], 1.5);
  check("simplify drops corners", loose[0].segs.length < ring.segs.length, `${ring.segs.length} -> ${loose[0].segs.length}`);
  check("simplify emits cubics", loose[0].segs.every((s) => s.kind === "C"));
  check("simplify stays closed", loose[0].segs[loose[0].segs.length - 1].to.x === ring.start.x && loose[0].segs[loose[0].segs.length - 1].to.y === ring.start.y);

  // Default sub-pixel tolerance (0.5px): Newton-Raphson must still run (tol * 4, not tol * tol).
  const tight = simplifyRings([ring], 0.5);
  check("simplify at 0.5px stays lean", tight[0].segs.length <= 8, `${ring.segs.length} -> ${tight[0].segs.length}`);

  // Single-corner teardrop: the one sharp tip must stay intact as the ring's start/end corner.
  const tip: Px = { x: 200, y: 60 };
  const dropPts: Px[] = [tip];
  for (let i = 0; i <= 24; i++) {
    const a = -0.25 * Math.PI + (i / 24) * 1.5 * Math.PI;
    dropPts.push({ x: 200 + 60 * Math.cos(a), y: 200 + 60 * Math.sin(a) });
  }
  const dropRing = { start: dropPts[0], segs: dropPts.slice(1).map((p) => ({ kind: "L" as const, to: p })) };
  const dropSimp = simplifyRings([dropRing], 0.5)[0];
  check(
    "single-corner ring preserves sharp tip",
    dropSimp.start.x === tip.x && dropSimp.start.y === tip.y && dropSimp.segs.length < dropRing.segs.length,
    `start=(${dropSimp.start.x},${dropSimp.start.y}), segs=${dropRing.segs.length} -> ${dropSimp.segs.length}`,
  );
}

// DirectSelectController: single-click shows vertices, double-click selects all vertices of that shape.
{
  const { DirectSelectController } = await import("./controller");
  const { configStore, modifiersStore, snapStore } = await import("../../state/index");
  snapStore.update((s) => ({ ...s, enabled: false }));
  configStore.set({
    viewportWidth: 800,
    viewportHeight: 600,
    pixelWidth: 800,
    pixelHeight: 600,
    stageWidth: 800,
    stageHeight: 600,
  });

  const art = new VectorLayer();
  // Shape A: square [0..100, 0..100] (4 vertices)
  art.paint([rectRing(0, 0, 100, 100)], 1);
  // Shape B: adjacent square [100..200, 0..100] sharing edge x=100 (total 6 vertices in map, 4 per square)
  art.paint([rectRing(100, 0, 100, 100)], 2);
  // Shape C: separate thin stroke [300..306, 0..100] (6px wide — narrower than EDGE_HIT_PX=8)
  art.paint([rectRing(300, 0, 6, 100)], 3);

  const cell = { frame: null as number | null, art, instances: [] };
  const fakeRenderer = {
    isEmfActive: () => false,
    editableCellsTopFirst: () => [{ layerId: "L1", cell }],
    cellAt: (layerId: string) => (layerId === "L1" ? cell : null),
    markLayerDirty: () => {},
    requestRender: () => {},
    snapTargets: () => ({ xs: [], ys: [], points: [] }),
  };
  const fakeCamera = {
    zoom: 1,
    screenToWorld: (x: number, y: number) => ({ x, y }),
    worldToScreen: (x: number, y: number) => ({ x, y }),
    screenDeltaToWorld: (dx: number, dy: number) => ({ x: dx, y: dy }),
    getTransformMatrix: () => [1, 0, 0, 1, 0, 0] as [number, number, number, number, number, number],
  };
  const fakeChrome = {
    getContext: () => ({
      save() {},
      restore() {},
      setLineDash() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
      fill() {},
      arc() {},
    }),
    drawLassoPreview() {},
    drawMarqueeRect() {},
  };

  const ctrl = new DirectSelectController(
    fakeRenderer as never,
    fakeCamera as never,
    fakeChrome as never,
  );

  // 1. Single click on Shape A reveals its vertices without picking any.
  ctrl.handleStart({ x: 50, y: 50 });
  ctrl.handleEnd();
  check("single click picks 0 vertices", ctrl.getPickedAnchorCount() === 0, `${ctrl.getPickedAnchorCount()}`);

  // 2. Second click (double-click) on Shape A picks all 4 of Shape A's vertices (not Shape B's far corners).
  ctrl.handleStart({ x: 51, y: 50 });
  ctrl.handleEnd();
  check("double click shape A picks all 4 vertices of shape A", ctrl.getPickedAnchorCount() === 4, `${ctrl.getPickedAnchorCount()}`);

  // 3. Shift + double-click on Shape B adds Shape B's vertices (total 6 in combined planar map).
  modifiersStore.set({ shift: true, alt: false, ctrl: false, meta: false });
  ctrl.handleStart({ x: 150, y: 50 });
  ctrl.handleEnd();
  ctrl.handleStart({ x: 150, y: 51 });
  ctrl.handleEnd();
  modifiersStore.set({ shift: false, alt: false, ctrl: false, meta: false });
  check("shift + double click shape B adds its vertices", ctrl.getPickedAnchorCount() === 6, `${ctrl.getPickedAnchorCount()}`);

  // 4. Double-click on unrevealed thin 6px shape C (< EDGE_HIT_PX) still selects all 4 vertices of C.
  ctrl.clearSelection();
  ctrl.handleStart({ x: 303, y: 50 });
  ctrl.handleEnd();
  check("first click on thin shape picks 0", ctrl.getPickedAnchorCount() === 0);
  ctrl.handleStart({ x: 303, y: 50 });
  ctrl.handleEnd();
  check("double click on thin shape C picks all 4 vertices", ctrl.getPickedAnchorCount() === 4, `${ctrl.getPickedAnchorCount()}`);

  // 5. Reveal Shape A (single click), wait past double-click window or click a shared vertex twice:
  //    double-clicking shared vertex (100, 0) when only Shape A is revealed picks Shape A (4 vertices), not B.
  ctrl.clearSelection();
  ctrl.handleStart({ x: 50, y: 50 });
  ctrl.handleEnd();
  // Move > DOUBLE_CLICK_PX to shared corner (100, 0) and double-click it:
  ctrl.handleStart({ x: 100, y: 0 });
  ctrl.handleEnd();
  check("first click on shared vertex picks 1", ctrl.getPickedAnchorCount() === 1);
  ctrl.handleStart({ x: 100, y: 0 });
  ctrl.handleEnd();
  check("double click on shared vertex picks revealed shape A (4)", ctrl.getPickedAnchorCount() === 4, `${ctrl.getPickedAnchorCount()}`);

  // 6. Double-click on a shown edge of Shape A still inserts a new vertex on that edge (5 vertices on A, 1 picked).
  ctrl.handleStart({ x: 50, y: 0 });
  ctrl.handleEnd();
  ctrl.handleStart({ x: 50, y: 0 });
  ctrl.handleEnd();
  check("double click on shown edge adds and picks 1 new vertex", ctrl.getPickedAnchorCount() === 1 && art.vertices().length === 11, `picked=${ctrl.getPickedAnchorCount()}, verts=${art.vertices().length}`);

  // 7. Double-click and drag on Shape C moves the entire shape.
  ctrl.clearSelection();
  ctrl.handleStart({ x: 303, y: 50 });
  ctrl.handleEnd();
  ctrl.handleStart({ x: 303, y: 50 });
  ctrl.handleMove({ x: 353, y: 50 });
  ctrl.handleEnd();
  check(
    "double click + drag moves all vertices of shape C by +50px",
    art.faceAt({ x: 353, y: 50 }) === 3 && art.faceAt({ x: 303, y: 50 }) === 0,
  );

  art.free();
}

console.log(failures === 0 ? "\nrefit.check: all passed" : `\nrefit.check: ${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
