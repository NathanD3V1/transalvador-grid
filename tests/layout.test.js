const test = require('node:test');
const assert = require('node:assert/strict');
const { getGridLayout, getPanelBounds } = require('../src/layout');

test('uses requested grid layouts', () => {
  assert.deepEqual(getGridLayout(1, 1280, 720), { columns: 1, rows: 1 });
  assert.deepEqual(getGridLayout(2, 1280, 720), { columns: 2, rows: 1 });
  assert.deepEqual(getGridLayout(4, 1280, 720), { columns: 2, rows: 2 });
  assert.deepEqual(getGridLayout(6, 1280, 720), { columns: 3, rows: 2 });
  assert.deepEqual(getGridLayout(8, 1280, 720), { columns: 4, rows: 2 });
});

test('uses two-column layout for narrow or vertical 8-panel windows', () => {
  assert.deepEqual(getGridLayout(8, 800, 720), { columns: 2, rows: 4 });
  assert.deepEqual(getGridLayout(8, 720, 1280), { columns: 2, rows: 4 });
});

test('panel bounds fill the available area without overlap', () => {
  const area = { x: 10, y: 60, width: 600, height: 400 };
  const rects = getPanelBounds({ count: 4, area, width: 1280, height: 720 });
  assert.equal(rects.length, 4);
  assert.equal(rects[0].x, 10);
  assert.equal(rects[1].x, 312);
  assert.ok(rects.every((rect) => rect.width > 0 && rect.height > 0));
});
