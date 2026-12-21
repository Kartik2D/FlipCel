/**
 * Symbol tiled-mode geometry: auto-cropped tile rects, point wrapping, and
 * clip-and-wrap of rings / kernel layers into the canonical tile.
 */
import {
  BoolOp,
  IDENTITY,
  rectRing,
  regionOpRings,
  ringBounds,
  transformRing,
  translation,
  VectorLayer,
  type Bounds,
  type Px,
  type Ring,
} from "../vector/kernel";

export interface TileRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TileIndex {
  kx: number;
  ky: number;
}

export interface TileIndexRange {
  minKx: number;
  maxKx: number;
  minKy: number;
  maxKy: number;
}

export const MIN_TILE_SIZE = 16;
export const MAX_TILE_SIZE = 8192;
export const DEFAULT_TILE_SIZE = 256;
export const MAX_VISIBLE_TILES = 400;

const DEFAULT_TILE: TileRect = {
  x: -DEFAULT_TILE_SIZE / 2,
  y: -DEFAULT_TILE_SIZE / 2,
  width: DEFAULT_TILE_SIZE,
  height: DEFAULT_TILE_SIZE,
};

function clampTileSize(value: number): number {
  if (!Number.isFinite(value)) return MIN_TILE_SIZE;
  return Math.max(MIN_TILE_SIZE, Math.min(MAX_TILE_SIZE, value));
}

function usableBounds(bounds: Bounds | null): bounds is Bounds {
  return (
    !!bounds &&
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    bounds.width > 0 &&
    bounds.height > 0
  );
}

/** Tight outward crop of `bounds`, clamped and re-centered. Empty content uses a 256² tile at the origin. */
export function computeAutoTileRect(bounds: Bounds | null): TileRect {
  if (!usableBounds(bounds)) return { ...DEFAULT_TILE };
  const x0 = Math.floor(bounds.x);
  const y0 = Math.floor(bounds.y);
  const rawW = Math.ceil(bounds.x + bounds.width) - x0;
  const rawH = Math.ceil(bounds.y + bounds.height) - y0;
  const cx = x0 + rawW / 2;
  const cy = y0 + rawH / 2;
  const w = clampTileSize(rawW);
  const h = clampTileSize(rawH);
  return { x: cx - w / 2, y: cy - h / 2, width: w, height: h };
}

/** Resize around the current center. Dimensions clamp to the tile size range. */
export function resizeTileRect(rect: TileRect, nextWidth: number, nextHeight: number): TileRect {
  const w = clampTileSize(Math.round(nextWidth) || MIN_TILE_SIZE);
  const h = clampTileSize(Math.round(nextHeight) || MIN_TILE_SIZE);
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  return { x: cx - w / 2, y: cy - h / 2, width: w, height: h };
}

export function tileIndexAt(world: Px, tile: TileRect): TileIndex {
  return {
    kx: Math.floor((world.x - tile.x) / tile.width),
    ky: Math.floor((world.y - tile.y) / tile.height),
  };
}

/** Fold a world point into the canonical tile, plus the tile index it came from. */
export function wrapPointToTile(world: Px, tile: TileRect): { wrapped: Px; kx: number; ky: number } {
  const { kx, ky } = tileIndexAt(world, tile);
  return {
    wrapped: { x: world.x - kx * tile.width, y: world.y - ky * tile.height },
    kx,
    ky,
  };
}

function clampIndexSpan(
  min: number,
  max: number,
  maxSpan: number,
  center: number,
): { min: number; max: number } {
  if (max < min) return { min: center, max: center };
  const span = max - min + 1;
  if (span <= maxSpan) return { min, max };
  const half = Math.floor((maxSpan - 1) / 2);
  const c = Math.max(min, Math.min(max, center));
  let lo = c - half;
  let hi = lo + maxSpan - 1;
  if (lo < min) {
    lo = min;
    hi = min + maxSpan - 1;
  }
  if (hi > max) {
    hi = max;
    lo = max - maxSpan + 1;
  }
  return { min: lo, max: hi };
}

function centerIndex(view: Bounds, origin: number, size: number): number {
  return Math.floor((view.x + view.width / 2 - origin) / size);
}

/** Tile indices covering `viewBounds`, capped so a zoomed-out view stays bounded. */
export function visibleTileRange(
  viewBounds: Bounds,
  tile: TileRect,
  maxTiles = MAX_VISIBLE_TILES,
): TileIndexRange {
  const minKx = Math.floor((viewBounds.x - tile.x) / tile.width);
  const maxKx = Math.floor((viewBounds.x + viewBounds.width - 1e-9 - tile.x) / tile.width);
  const minKy = Math.floor((viewBounds.y - tile.y) / tile.height);
  const maxKy = Math.floor((viewBounds.y + viewBounds.height - 1e-9 - tile.y) / tile.height);
  const cols = Math.max(1, maxKx - minKx + 1);
  const rows = Math.max(1, maxKy - minKy + 1);
  if (cols * rows <= maxTiles) return { minKx, maxKx, minKy, maxKy };

  const aspect = cols / rows;
  let nRows = Math.max(1, Math.floor(Math.sqrt(maxTiles / aspect)));
  let nCols = Math.max(1, Math.floor(maxTiles / nRows));
  while (nCols * nRows > maxTiles && nCols > 1) nCols--;
  while (nCols * nRows > maxTiles && nRows > 1) nRows--;
  const cx = centerIndex(viewBounds, tile.x, tile.width);
  const cy = centerIndex({ x: viewBounds.y, y: 0, width: viewBounds.height, height: 0 }, tile.y, tile.height);
  const xSpan = clampIndexSpan(minKx, maxKx, nCols, cx);
  const ySpan = clampIndexSpan(minKy, maxKy, nRows, cy);
  return { minKx: xSpan.min, maxKx: xSpan.max, minKy: ySpan.min, maxKy: ySpan.max };
}

/** Tile indices overlapped by `bounds`, capped per axis so a huge stroke cannot explode. */
export function overlappedTileRange(
  bounds: Bounds,
  tile: TileRect,
  maxSpanPerAxis = 64,
): TileIndexRange {
  const minKx = Math.floor((bounds.x - tile.x) / tile.width);
  const maxKx = Math.floor((bounds.x + bounds.width - tile.x) / tile.width);
  const minKy = Math.floor((bounds.y - tile.y) / tile.height);
  const maxKy = Math.floor((bounds.y + bounds.height - tile.y) / tile.height);
  const cx = Math.floor((bounds.x + bounds.width / 2 - tile.x) / tile.width);
  const cy = Math.floor((bounds.y + bounds.height / 2 - tile.y) / tile.height);
  const xSpan = clampIndexSpan(minKx, maxKx, maxSpanPerAxis, cx);
  const ySpan = clampIndexSpan(minKy, maxKy, maxSpanPerAxis, cy);
  return { minKx: xSpan.min, maxKx: xSpan.max, minKy: ySpan.min, maxKy: ySpan.max };
}

/**
 * Clip `rings` against every overlapped tile and fold the pieces into the
 * canonical rectangle. Overlaps union so seams do not punch holes.
 */
export function wrapRingsToTile(rings: readonly Ring[], tile: TileRect): Ring[] {
  if (rings.length === 0) return [];
  const b = ringBounds(rings);
  if (!b) return [];
  const tileClip = rectRing(tile.x, tile.y, tile.width, tile.height);
  const range = overlappedTileRange(b, tile);
  let acc: Ring[] = [];
  for (let ky = range.minKy; ky <= range.maxKy; ky++) {
    for (let kx = range.minKx; kx <= range.maxKx; kx++) {
      const shift = translation(-kx * tile.width, -ky * tile.height);
      const shifted = rings.map((r) => transformRing(r, shift));
      const clipped = regionOpRings(shifted, [tileClip], BoolOp.Intersect);
      if (clipped.length === 0) continue;
      acc = acc.length === 0 ? clipped : regionOpRings(acc, clipped, BoolOp.Union);
    }
  }
  return acc;
}

/** New layer: `src` clipped to each overlapped tile and stamped into the canonical tile. */
export function wrapVectorLayerToTile(src: VectorLayer, tile: TileRect): VectorLayer {
  const out = new VectorLayer();
  if (src.isEmpty()) return out;
  const b = src.bounds();
  if (!b) return out;
  const tileClip = rectRing(tile.x, tile.y, tile.width, tile.height);
  const range = overlappedTileRange(b, tile);
  for (let ky = range.minKy; ky <= range.maxKy; ky++) {
    for (let kx = range.minKx; kx <= range.maxKx; kx++) {
      const shifted = src.clone();
      try {
        shifted.transform(translation(-kx * tile.width, -ky * tile.height));
        const piece = shifted.splitOff([tileClip]);
        try {
          out.stamp(piece, IDENTITY);
        } finally {
          piece.free();
        }
      } finally {
        shifted.free();
      }
    }
  }
  return out;
}

function boundsInsideTile(b: Bounds, tile: TileRect): boolean {
  const eps = 1e-3;
  return (
    b.x >= tile.x - eps &&
    b.y >= tile.y - eps &&
    b.x + b.width <= tile.x + tile.width + eps &&
    b.y + b.height <= tile.y + tile.height + eps
  );
}

/** Replace `target` with its wrapped form when any art sits outside the tile. */
export function wrapVectorLayerInPlace(target: VectorLayer, tile: TileRect): void {
  if (target.isEmpty()) return;
  const b = target.bounds();
  if (!b || boundsInsideTile(b, tile)) return;
  const wrapped = wrapVectorLayerToTile(target, tile);
  try {
    target.restoreBytes(wrapped.toBytes());
  } finally {
    wrapped.free();
  }
}
