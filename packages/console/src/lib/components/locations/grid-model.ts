export type Cells = readonly (readonly number[])[];
export interface GridLocation {
  id: string;
  name: string;
  parentId: string | null;
  archivedAt: string | null;
  gridColor: string;
  gridCells: Cells;
  gridRevision: number;
  sortOrder: number;
}
export interface GridEdit {
  id?: string;
  name?: string;
  parentId: string | null;
  gridColor: string;
  gridCells: number[][];
  expectedGridRevision?: number;
}
interface Edge {
  x: number; y: number; end: string; direction: number; visited: boolean;
}

export function bounds(cells: Cells) {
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

const pointKey = (x: number, y: number) => x + ',' + y;

export function outlinePath(cells: Cells) {
  const occupied = new Map<string, readonly number[]>();
  for (const cell of cells) occupied.set(pointKey(cell[0], cell[1]), cell);
  const edges: Edge[] = [];
  const outgoing = new Map<string, Edge[]>();

  // Keep the filled cell to the right when following its exposed edges.
  function edge(x: number, y: number, endX: number, endY: number, direction: number) {
    const start = pointKey(x, y);
    const segment = { x, y, end: pointKey(endX, endY), direction, visited: false };
    if (!outgoing.has(start)) outgoing.set(start, []);
    outgoing.get(start)!.push(segment);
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
    const loop: Edge[] = [];
    let current = first;
    do {
      loop.push(current);
      current.visited = true;
      const options = outgoing.get(current.end)!;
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
