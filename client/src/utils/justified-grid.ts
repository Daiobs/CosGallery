export interface JustifiedDimensions {
  width?: number | null;
  height?: number | null;
}

export interface JustifiedTile {
  width: number;
  height: number;
}

export interface JustifiedRow {
  start: number;
  end: number;
  top: number;
  height: number;
}

export interface JustifiedLayout {
  tiles: JustifiedTile[];
  rows: JustifiedRow[];
  totalHeight: number;
}

// Keep item order and aspect ratios, filling complete rows without stretching
// the unfinished final row. Reserve a small rounding allowance for flex layout.
export function justifiedRowLayout(
  items: readonly JustifiedDimensions[],
  width: number,
  target: number,
  gap: number
): JustifiedLayout {
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(target) || target <= 0) {
    return { tiles: [], rows: [], totalHeight: 0 };
  }
  const tiles: JustifiedTile[] = [];
  const rows: JustifiedRow[] = [];
  let row: number[] = [];
  let rowStart = 0;
  let sum = 0;
  let top = 0;
  const heightFor = (count: number, total: number) => Math.max(0.01, width - gap * (count - 1) - 0.5) / total;
  const finish = (complete: boolean) => {
    if (!row.length) return;
    const availableHeight = heightFor(row.length, sum);
    const height = complete ? availableHeight : Math.min(target, availableHeight);
    for (const ratio of row) tiles.push({ width: ratio * height, height });
    const end = rowStart + row.length;
    rows.push({ start: rowStart, end, top, height });
    top += height + gap;
    rowStart = end;
    row = [];
    sum = 0;
  };
  for (const item of items) {
    const itemWidth = item.width ?? 0;
    const itemHeight = item.height ?? 0;
    const aspect = itemWidth / itemHeight;
    const ratio = itemWidth > 0 && itemHeight > 0 && Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
    if (
      row.length &&
      (row.length * gap + 0.5 >= width ||
        (heightFor(row.length + 1, sum + ratio) < target &&
          Math.abs(heightFor(row.length, sum) - target) < Math.abs(heightFor(row.length + 1, sum + ratio) - target)))
    ) {
      finish(true);
    }
    row.push(ratio);
    sum += ratio;
    if (heightFor(row.length, sum) <= target) finish(true);
  }
  finish(false);
  const totalHeight = rows.length > 0 ? Math.max(0, top - gap) : 0;
  return { tiles, rows, totalHeight };
}

export function justifiedTiles(
  items: readonly JustifiedDimensions[],
  width: number,
  target: number,
  gap: number
): JustifiedTile[] {
  return justifiedRowLayout(items, width, target, gap).tiles;
}
