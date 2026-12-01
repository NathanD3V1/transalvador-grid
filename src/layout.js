const PANEL_COUNTS = new Set([1, 2, 4, 6, 8]);

function getGridLayout(count, width, height, mode = 'auto') {
  const safeCount = PANEL_COUNTS.has(count) ? count : 1;
  if (safeCount === 1) return { columns: 1, rows: 1 };
  if (safeCount === 2) return { columns: 2, rows: 1 };
  if (safeCount === 4) return { columns: 2, rows: 2 };
  if (safeCount === 6) return { columns: 3, rows: 2 };
  if (width < 900 || (height > width && mode === 'auto')) {
    return { columns: 2, rows: 4 };
  }
  return { columns: 4, rows: 2 };
}

function getPanelBounds({ count, area, width, height, mode = 'auto', gap = 3 }) {
  const layout = getGridLayout(count, width, height, mode);
  const cellWidth = (area.width - gap * (layout.columns - 1)) / layout.columns;
  const cellHeight = (area.height - gap * (layout.rows - 1)) / layout.rows;
  return Array.from({ length: count }, (_, index) => {
    const column = index % layout.columns;
    const row = Math.floor(index / layout.columns);
    return {
      x: Math.round(area.x + column * (cellWidth + gap)),
      y: Math.round(area.y + row * (cellHeight + gap)),
      width: Math.round(cellWidth),
      height: Math.round(cellHeight)
    };
  });
}

module.exports = { getGridLayout, getPanelBounds };
