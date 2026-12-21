/**
 * Node check for masonry column packing.
 * Run with `node --import ./scripts/ts-resolve.mjs src/ui/primitives/masonry.check.ts`.
 */
import { packMasonry } from "./masonry-pack";

let failures = 0;

function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
}

function near(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps;
}

const empty = packMasonry([], 900, 200, 8);
check("empty items stay one column", empty.columns === 1 && empty.positions.length === 0);
check("empty width is preserved", empty.colWidth === 900 && empty.totalHeight === 0);

const zeroWidth = packMasonry([40], 0, 200, 8);
check("non-positive width does not pack", zeroWidth.columns === 1 && zeroWidth.positions.length === 0);

const one = packMasonry([140], 900, 200, 8);
check("one item uses one column", one.columns === 1 && one.positions.length === 1);
check("one item keeps its height", one.totalHeight === 140 && one.positions[0]?.y === 0);
check("one item spans the container", near(one.colWidth, 900) && near(one.positions[0]?.width ?? 0, 900));

const wide = packMasonry([140, 120, 200], 900, 200, 8);
const wideCol = (900 - 16) / 3;
check("wide pack uses one column per item", wide.columns === 3);
check("wide pack does not add an empty column", wide.columns === wide.positions.length);
check("wide column width fills the row", near(wide.colWidth, wideCol));
check(
  "wide items sit on the first row",
  wide.positions.every((pos, i) => near(pos.y, 0) && near(pos.x, i * (wideCol + 8))),
);

const balanced = packMasonry([140, 120, 200], 460, 200, 8);
check("narrower pack uses two columns", balanced.columns === 2);
check(
  "third item uses the shortest column",
  near(balanced.positions[2]?.x ?? -1, balanced.colWidth + 8) &&
    near(balanced.positions[2]?.y ?? -1, 128),
);
check("packed height is the taller column", balanced.totalHeight === 328);

const narrow = packMasonry([80, 90, 70], 200, 200, 8);
check("container under two columns stays single column", narrow.columns === 1);
check(
  "single column stacks with gaps",
  near(narrow.positions[1]?.y ?? -1, 88) && near(narrow.positions[2]?.y ?? -1, 88 + 90 + 8),
);
check("single column height includes every item", narrow.totalHeight === 80 + 8 + 90 + 8 + 70);

if (failures > 0) {
  console.error(`${failures} masonry check(s) failed`);
  process.exit(1);
}

console.log("masonry checks passed");
