import { afterEach, beforeEach, expect, test } from 'bun:test';
import { bounds, loadMap, locationPath, makeDemo, outlinePath, saveMap } from './dist/model.js';

const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
let storage;

beforeEach(() => {
  storage = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  });
});

afterEach(() => {
  if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
  else delete globalThis.localStorage;
});

test('demo has a room footprint, six interior fixtures and three direct Rack A assignments', () => {
  const state = makeDemo();
  const shop = state.locations.find(location => location.id === 'shop');
  const box = bounds(shop.cells);
  expect(shop.color).toBe('gray');
  expect(shop.cells.length).toBeGreaterThan(0);
  expect(shop.cells.length).toBeLessThan(box.width * box.height);
  expect(state.locations.filter(location => location.parentId === shop.id)).toHaveLength(6);
  expect(state.variants.filter(variant => variant.preferredLocationId === 'rack-a')).toHaveLength(3);
  expect(locationPath(state, 'bin-02b').map(location => location.name))
    .toEqual(['Shop room', 'Rack A', 'Shelf 02', 'Bin B']);
});

const place = (id, parentId, cells) => ({ id, name: id, parentId, cells, color: 'blue' });

test('multiple roots round-trip and placing a populated root keeps its interior and assignments', () => {
  const state = {
    version: 1,
    locations: [place('room', null, [[0, 0]]), place('rack', null, []), place('bin', 'rack', [[7, -3]])],
    variants: [{ id: 'bolt', name: 'Bolt', sku: 'BLT', preferredLocationId: 'bin' }],
  };
  expect(saveMap(state)).toBe(true);
  expect(loadMap()).toEqual(state);
  const rack = state.locations.find(location => location.id === 'rack');
  rack.parentId = 'room';
  rack.cells = [[-4, 1], [-4, 2]];
  expect(saveMap(state)).toBe(true);
  const saved = loadMap();
  expect(locationPath(saved, 'bin').map(location => location.id)).toEqual(['room', 'rack', 'bin']);
  expect(saved.locations.find(location => location.id === 'bin').cells).toEqual([[7, -3]]);
  expect(saved.variants[0].preferredLocationId).toBe('bin');
});

test('cycles and missing parents are rejected, and unreadable browser data falls back to the demo', () => {
  const state = makeDemo();
  expect(saveMap(state)).toBe(true);
  const shop = state.locations.find(location => location.id === 'shop');
  for (const badParent of ['rack-a', 'shop', 'missing']) {
    shop.parentId = badParent;
    expect(saveMap(state)).toBe(false);
    expect(loadMap()).toEqual(makeDemo());
  }
  for (const key of storage.keys()) storage.set(key, '{');
  expect(loadMap()).toEqual(makeDemo());
});

test('grid bounds and outlines include negative coordinates, a hole and an isolated cell', () => {
  const cells = [];
  for (let x = -2; x <= 0; x++) {
    for (let y = -2; y <= 0; y++) if (x !== -1 || y !== -1) cells.push([x, y]);
  }
  cells.push([1, 1]);
  expect(bounds(cells)).toEqual({ x: -2, y: -2, width: 4, height: 4 });
  expect(bounds([])).toBeNull();
  expect(outlinePath([])).toBe('');
  const signedAreas = [...outlinePath(cells).matchAll(/M([^Z]+)Z/g)].map(([, points]) => {
    const corners = points.split('L').map(pair => pair.split(' ').map(Number));
    return corners.reduce((sum, [x, y], i) => {
      const [nextX, nextY] = corners[(i + 1) % corners.length];
      return sum + (x * nextY - y * nextX) / 2;
    }, 0);
  });
  expect(signedAreas.sort((a, b) => a - b)).toEqual([-1, 1, 9]);
});
