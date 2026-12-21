export interface MasonryPosition {
  x: number;
  y: number;
  width: number;
}

export interface MasonryPack {
  columns: number;
  colWidth: number;
  totalHeight: number;
  positions: MasonryPosition[];
}

/**
 * Pack items into the fewest columns that fit, never more columns than items.
 * Places each item in the current shortest column (leftmost on a tie).
 */
export function packMasonry(
  itemHeights: number[],
  containerWidth: number,
  minColWidth: number,
  gap: number,
): MasonryPack {
  if (itemHeights.length === 0 || containerWidth <= 0) {
    return {
      columns: 1,
      colWidth: Math.max(0, containerWidth),
      totalHeight: 0,
      positions: [],
    };
  }

  const denom = minColWidth + gap;
  const maxCols =
    denom <= 0 ? 1 : Math.max(1, Math.floor((containerWidth + gap) / denom));
  const columns = Math.min(itemHeights.length, maxCols);
  const colWidth = (containerWidth - (columns - 1) * gap) / columns;
  const colY = new Array<number>(columns).fill(0);
  const positions: MasonryPosition[] = [];

  for (const h of itemHeights) {
    let column = 0;
    for (let i = 1; i < columns; i++) {
      if (colY[i] < colY[column]) column = i;
    }
    positions.push({
      x: column * (colWidth + gap),
      y: colY[column],
      width: colWidth,
    });
    colY[column] += h + gap;
  }

  const totalHeight = Math.max(
    0,
    ...colY.map((y) => (y > 0 ? y - gap : 0)),
  );

  return { columns, colWidth, totalHeight, positions };
}
