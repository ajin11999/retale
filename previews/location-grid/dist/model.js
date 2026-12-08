const storageKey = 'retale.location-grid-preview.v1';
const colors = new Set(['blue', 'teal', 'amber', 'violet', 'rose', 'gray']);

function rectangle(x, y, width, height) {
  const cells = [];
  for (let row = y; row < y + height; row++) {
    for (let column = x; column < x + width; column++) cells.push([column, row]);
  }
  return cells;
}

export function makeDemo() {
  function location(id, name, parentId, color, cells) {
    return { id, name, parentId, color, cells };
  }
  function variant(id, name, sku, preferredLocationId) {
    return { id, name, sku, preferredLocationId };
  }

  return {
    version: 1,
    locations: [
      location('shop', 'Shop room', null, 'gray', [
        ...rectangle(2, 2, 10, 5), ...rectangle(2, 7, 16, 5),
      ]),
      location('rack-a', 'Rack A', 'shop', 'blue', rectangle(1, 1, 8, 5)),
      location('rack-b', 'Rack B', 'shop', 'blue', rectangle(11, 1, 8, 5)),
      location('packing', 'Packing bench', 'shop', 'amber', rectangle(22, 1, 6, 5)),
      location('bulk', 'Bulk storage', 'shop', 'teal', [
        ...rectangle(0, 9, 6, 8), ...rectangle(6, 13, 5, 4),
      ]),
      location('dispatch', 'Dispatch', 'shop', 'violet', rectangle(13, 9, 7, 8)),
      location('receiving', 'Receiving', 'shop', 'teal', rectangle(22, 10, 6, 7)),
      location('shelf-01', 'Shelf 01', 'rack-a', 'blue', rectangle(1, 2, 11, 4)),
      location('shelf-02', 'Shelf 02', 'rack-a', 'blue', rectangle(1, 9, 11, 4)),
      location('bin-01a', 'Bin A', 'shelf-01', 'teal', rectangle(1, 2, 5, 5)),
      location('bin-01b', 'Bin B', 'shelf-01', 'amber', rectangle(8, 2, 5, 5)),
      location('bin-02a', 'Bin A', 'shelf-02', 'violet', rectangle(1, 2, 5, 5)),
      location('bin-02b', 'Bin B', 'shelf-02', 'rose', rectangle(8, 2, 5, 5)),
    ],
    variants: [
      variant('bolt-m8', 'M8 × 40 mm hex bolt', 'BLT-M8-040', 'rack-a'),
      variant('washer-m8', 'M8 stainless flat washer', 'WSH-M8-SS', 'rack-a'),
      variant('nut-m8', 'M8 nylon lock nut', 'NUT-M8-NYL', 'rack-a'),
      variant('screw-30', '4 × 30 mm wood screw', 'SCR-04-030', 'bin-01a'),
      variant('plug-6', '6 mm nylon wall plug', 'PLG-06-NYL', 'bin-01b'),
      variant('anchor-10', 'M10 concrete anchor', 'ANC-M10-075', 'shelf-02'),
      variant('drill-8', '8 mm masonry drill bit', 'BIT-MAS-08', 'rack-b'),
      variant('tape-48', '48 mm packing tape', 'TAP-048-CLR', 'packing'),
      variant('rod-m12', 'M12 threaded rod, 1 m', 'ROD-M12-1M', 'bulk'),
      variant('ties-200', '200 mm nylon cable ties', 'TIE-200-BLK', 'dispatch'),
      variant('glove-l', 'Nitrile work gloves, large', 'GLV-NIT-L', 'receiving'),
      variant('hinge-75', '75 mm brass butt hinge', 'HNG-BRS-075', null),
      variant('socket-13', '13 mm deep socket', 'SOC-13-DEEP', null),
    ],
  };
}

export function makeId() {
  return globalThis.crypto?.randomUUID?.() ??
    'loc-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
}

export function locationPath(state, id) {
  const byId = new Map(state.locations.map(location => [location.id, location]));
  const path = [];
  const visited = new Set();
  while (id != null) {
    const location = byId.get(id);
    if (!location || visited.has(id)) return [];
    visited.add(id);
    path.push(location);
    id = location.parentId;
  }
  return path.reverse();
}

export function bounds(cells) {
  if (!cells.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of cells) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

const pointKey = (x, y) => x + ',' + y;

export function outlinePath(cells) {
  const occupied = new Map();
  for (const cell of cells) occupied.set(pointKey(...cell), cell);
  const edges = [];
  const outgoing = new Map();

  // Keep the filled cell to the right when following its exposed edges.
  function edge(x, y, endX, endY, direction) {
    const start = pointKey(x, y);
    const segment = { x, y, end: pointKey(endX, endY), direction, visited: false };
    if (!outgoing.has(start)) outgoing.set(start, []);
    outgoing.get(start).push(segment);
    edges.push(segment);
  }
  for (const [x, y] of occupied.values()) {
    if (!occupied.has(pointKey(x, y - 1))) edge(x, y, x + 1, y, 0);
    if (!occupied.has(pointKey(x + 1, y))) edge(x + 1, y, x + 1, y + 1, 1);
    if (!occupied.has(pointKey(x, y + 1))) edge(x + 1, y + 1, x, y + 1, 2);
    if (!occupied.has(pointKey(x - 1, y))) edge(x, y + 1, x, y, 3);
  }

  const paths = [];
  for (const first of edges) {
    if (first.visited) continue;
    const loop = [];
    let current = first;
    do {
      loop.push(current);
      current.visited = true;
      const options = outgoing.get(current.end);
      // At a corner shared by diagonal cells, turn right to trace one outline.
      const right = (current.direction + 1) % 4;
      current = options.find(option => option.direction === right) ?? options[0];
    } while (current !== first);
    const corners = loop.filter((segment, i) =>
      segment.direction !== loop[(i + loop.length - 1) % loop.length].direction);
    const vertices = corners.map(({ x, y }) => x + ' ' + y);
    paths.push('M' + vertices.join('L') + 'Z');
  }
  return paths.join(' ');
}

function validState(state) {
  if (state?.version !== 1 || !Array.isArray(state.locations) || !Array.isArray(state.variants)) return false;
  const named = value => typeof value === 'string' && value.trim().length > 0;
  const parents = new Map();
  for (const location of state.locations) {
    if (!location || !named(location.id) || !named(location.name) ||
        parents.has(location.id) || !colors.has(location.color) || !Array.isArray(location.cells)) return false;
    if (location.parentId !== null && !named(location.parentId)) return false;
    const cells = new Set();
    for (const cell of location.cells) {
      if (!Array.isArray(cell) || cell.length !== 2 ||
          !cell.every(n => Number.isSafeInteger(n) && Number.isSafeInteger(n + 1) && Number.isSafeInteger(n - 1))) return false;
      const key = pointKey(...cell);
      if (cells.has(key)) return false;
      cells.add(key);
    }
    parents.set(location.id, location.parentId);
  }
  const rooted = new Set([null]);
  for (let id of parents.keys()) {
    const visited = new Set();
    while (!rooted.has(id)) {
      if (visited.has(id) || !parents.has(id)) return false;
      visited.add(id);
      id = parents.get(id);
    }
    for (const linked of visited) rooted.add(linked);
  }
  const variantIds = new Set();
  for (const variant of state.variants) {
    if (!variant || !named(variant.id) || variantIds.has(variant.id) || !named(variant.name) ||
        typeof variant.sku !== 'string' ||
        !(variant.preferredLocationId === null || parents.has(variant.preferredLocationId))) return false;
    variantIds.add(variant.id);
  }
  return true;
}

export function loadMap() {
  try {
    const saved = JSON.parse(globalThis.localStorage.getItem(storageKey));
    if (validState(saved)) return saved;
  } catch {
    // Storage may be unavailable or contain a partial or outdated save.
  }
  return makeDemo();
}

export function saveMap(state) {
  try {
    if (!validState(state)) return false;
    globalThis.localStorage.setItem(storageKey, JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}
