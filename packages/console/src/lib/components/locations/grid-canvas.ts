import { bounds, outlinePath, type Cells, type GridLocation } from './grid-model';
type Point = { x: number; y: number };
type Box = Point & { width: number; height: number };
export type Tool = 'select' | 'pan' | 'move' | 'draw' | 'erase';
type MapShape = Pick<GridLocation, 'name' | 'gridColor'> & { id: string | null };
type Gesture =
  | { mode: 'select'; pointerId: number; start: Point; id: string | null }
  | { mode: 'pan'; pointerId: number; start: Point; originX: number; originY: number }
  | { mode: 'move'; pointerId: number; startCell: Point; id: string; dx: number; dy: number }
  | { mode: 'draw' | 'erase'; pointerId: number; startCell: Point; cell: Point }
  | { mode: 'pinch'; fixed: Point; distance: number; initialScale: number };
interface Config {
  locations: readonly GridLocation[];
  locationId: string | null | undefined;
  selectedId: string | null;
  tool: Tool;
  editingCells: Cells | null;
  showGrid: boolean;
  draftName: string;
  surfaceLabel: string;
  color: string;
}
interface Callbacks {
  select(id: string | null): void;
  open(id: string): void;
  paint(cells: number[][], subtract: boolean): void;
  invalidStroke(): void;
  move(id: string, dx: number, dy: number): void;
  zoom(percent: number): void;
  cursor(x: number, y: number): void;
}
const shapeAt = (target: EventTarget | null) => target instanceof Element ? target.closest<SVGGraphicsElement>('[data-shape]')?.dataset.shape : undefined;


const ns = 'http://www.w3.org/2000/svg';
const baseScale = 22;
export const palette: Record<string, { fill: string; edge: string; ink: string }> = {
  blue:   { fill: '#e1edfa', edge: '#81a8cf', ink: '#2a527e' },
  teal:   { fill: '#ddf0e9', edge: '#7baea0', ink: '#2d6259' },
  amber:  { fill: '#f9edcf', edge: '#c9ab72', ink: '#795c2c' },
  violet: { fill: '#ebe4f6', edge: '#a799c8', ink: '#665182' },
  rose:   { fill: '#f6e2e6', edge: '#c697a4', ink: '#865463' },
  gray:   { fill: '#e7ebef', edge: '#9ba8b3', ink: '#536473' },
};
const activeInk = '#2275df';
let canvasSequence = 0;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}) {
  const node = document.createElementNS(ns, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}

function caption(value: string, attrs: Record<string, string | number>) {
  const element = svg('text', attrs);
  element.textContent = value;
  return element;
}

// Largest filled rectangle keeps labels inside concave and disconnected footprints.
function labelArea(cells: Cells): Box | null {
  const rows = new Map<number, number[]>();
  for (const [x, y] of cells) {
    if (!rows.has(y)) rows.set(y, []);
    rows.get(y)!.push(x);
  }
  let previousY: number | undefined, best: Box | null = null, score = -1;
  let heights = new Map<number, number>();
  for (const y of [...rows.keys()].sort((a, b) => a - b)) {
    if (previousY !== y - 1) heights.clear();
    previousY = y;
    const nextHeights = new Map<number, number>();
    const stack: { start: number; height: number }[] = [];
    const flush = (x: number, height: number) => {
      let start = x;
      while (stack.length && stack.at(-1)!.height > height) {
        const item = stack.pop()!;
        start = item.start;
        const width = x - start;
        const weight = width * item.height * Math.min(width / 4, 1);
        if (weight > score) {
          score = weight;
          best = { x: start, y: y - item.height + 1, width, height: item.height };
        }
      }
      if (height && stack.at(-1)?.height !== height) stack.push({ start, height });
    };
    let previousX: number | undefined;
    for (const x of rows.get(y)!.sort((a, b) => a - b)) {
      if (previousX != null && x !== previousX + 1) flush(previousX + 1, 0);
      const height = (heights.get(x) || 0) + 1;
      nextHeights.set(x, height);
      flush(x, height);
      previousX = x;
    }
    if (previousX !== undefined) flush(previousX + 1, 0);
    heights = nextHeights;
  }
  return best;
}

export function createCanvas(host: HTMLElement, callbacks: Callbacks) {
  const instance = 'retale-grid-' + ++canvasSequence;
  const ref = (key: string) => 'url(#' + instance + '-' + key + ')';
  const surface = svg('svg', {
    width: '100%', height: '100%', tabindex: '0', role: 'group',
    'aria-label': 'Interactive location grid',
    style: 'display:block;position:absolute;inset:0;touch-action:none;user-select:none;-webkit-user-select:none;background:#f8fafb',
  });
  const definitions = svg('defs');
  const minorPattern = svg('pattern', { id: instance + '-minor', patternUnits: 'userSpaceOnUse', width: 1, height: 1 });
  const majorPattern = svg('pattern', { id: instance + '-major', patternUnits: 'userSpaceOnUse', width: 5, height: 5 });
  const minorLine = svg('path', { d: 'M1 0H0V1', fill: 'none', stroke: '#dce3e8' });
  const majorLine = svg('path', { d: 'M5 0H0V5', fill: 'none', stroke: '#c7d3dd' });
  minorPattern.append(minorLine);
  majorPattern.append(majorLine);
  const insidePattern = svg('pattern', { id: instance + '-cells', patternUnits: 'userSpaceOnUse', width: 1, height: 1 });
  const insideLine = svg('path', { d: 'M1 0H0V1', fill: 'none', stroke: '#4d697c', 'stroke-opacity': 0.17 });
  insidePattern.append(insideLine);
  const hatching = svg('pattern', { id: instance + '-hatch', patternUnits: 'userSpaceOnUse', width: 0.27, height: 0.27 });
  const hatchLine = svg('path', { d: 'M-.135 .135L.135 -.135M0 .27L.27 0M.135 .405L.405 .135', stroke: '#344f61', 'stroke-opacity': 0.32 });
  hatching.append(hatchLine);
  definitions.append(minorPattern, majorPattern, insidePattern, hatching);
  const scene = svg('g');
  const graphPaper = svg('g', { 'pointer-events': 'none', 'aria-hidden': 'true' });
  const fine = svg('rect', { fill: ref('minor') }), coarse = svg('rect', { fill: ref('major') });
  graphPaper.append(fine, coarse);
  const footprintLayer = svg('g');
  const ghostLayer = svg('g', { 'pointer-events': 'none', 'aria-hidden': 'true' });
  scene.append(graphPaper, footprintLayer, ghostLayer);
  surface.append(definitions, scene);
  host.append(surface);

  let config: Config = { locations: [], color: 'blue', draftName: '', surfaceLabel: '', locationId: undefined, selectedId: null, tool: 'select', editingCells: null, showGrid: true };
  let camera = { x: 0, y: 0, scale: baseScale };
  let fitted = false, spaceHeld = false;
  let gesture: Gesture | null = null, hoverCell: Point | null = null;
  let lastTap: (Point & { id: string | null; at: number }) | null = null;
  const pointers = new Map<number, Point>();
  const geometry = new WeakMap<Cells, { box: Box | null; label: Box | null; path: string; points: Set<string> }>();
  const abort = new AbortController();
  function listen<K extends keyof GlobalEventHandlersEventMap>(node: EventTarget, event: K, handler: (event: GlobalEventHandlersEventMap[K]) => void, options?: AddEventListenerOptions) {
    node.addEventListener(event, handler as EventListener, { ...options, signal: abort.signal });
  }

  function footprint(cells: Cells) {
    if (!geometry.has(cells)) {
      geometry.set(cells, { box: bounds(cells), label: labelArea(cells), path: outlinePath(cells), points: new Set(cells.map(cell => cell.join(','))) });
    }
    return geometry.get(cells)!;
  }

  function children() {
    return config.locations.filter(location => location.parentId === config.locationId);
  }

  function visibleCells(location: GridLocation) {
    return location.id === config.selectedId && config.editingCells !== null ? config.editingCells : location.gridCells;
  }

  function dimensions() { return { width: host.clientWidth, height: host.clientHeight }; }
  function world(point: Point) { return { x: (point.x - camera.x) / camera.scale, y: (point.y - camera.y) / camera.scale }; }
  function cellAt(point: Point) { const p = world(point); return { x: Math.floor(p.x), y: Math.floor(p.y) }; }
  function pointAt(event: MouseEvent) {
    const rect = surface.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  function paintCamera() {
    scene.setAttribute('transform', 'translate(' + camera.x + ' ' + camera.y + ') scale(' + camera.scale + ')');
    // Pattern tiles use grid units. Keep their rules thin in screen pixels at every zoom.
    minorLine.setAttribute('stroke-width', String(1.45 / camera.scale));
    majorLine.setAttribute('stroke-width', String(2 / camera.scale));
    insideLine.setAttribute('stroke-width', String(1.5 / camera.scale));
    hatchLine.setAttribute('stroke-width', String(0.85 / camera.scale));
    const { width, height } = dimensions();
    for (const rect of [fine, coarse]) {
      rect.setAttribute('x', String(-camera.x / camera.scale));
      rect.setAttribute('y', String(-camera.y / camera.scale));
      rect.setAttribute('width', String(width / camera.scale));
      rect.setAttribute('height', String(height / camera.scale));
    }
    graphPaper.style.display = config.showGrid ? '' : 'none';
    fine.style.display = camera.scale >= 7 ? '' : 'none';
  }

  function drawShape(location: MapShape, cells: Cells, selected: boolean, draft = false) {
    if (!cells.length) return;
    const { path, box, label, points } = footprint(cells);
    if (!box || !label) return;
    const colors = palette[draft ? config.color : location.gridColor] || palette.gray;
    const g = svg('g', { 'data-shape': location.id ?? '', role: 'button', 'aria-label': location.name, tabindex: draft && !location.id ? '-1' : '0' });
    if (gesture?.mode === 'move' && gesture.id === location.id) {
      g.setAttribute('transform', 'translate(' + gesture.dx + ' ' + gesture.dy + ')');
    }
    const title = svg('title');
    title.textContent = location.name;
    g.append(title);
    g.append(svg('path', { d: path, fill: colors.fill, 'fill-rule': 'evenodd' }));
    if (config.showGrid && camera.scale >= 7) {
      g.append(svg('path', { d: path, fill: ref('cells'), 'fill-rule': 'evenodd', 'pointer-events': 'none' }));
    }
    const clipId = instance + '-cut-' + footprintLayer.childElementCount;
    const clip = svg('clipPath', { id: clipId });
    clip.append(svg('path', { d: path, 'clip-rule': 'evenodd' }));
    g.append(clip);
    g.append(svg('rect', { x: box.x, y: box.y, width: box.width, height: 0.28, fill: ref('hatch'), 'clip-path': 'url(#' + clipId + ')', 'pointer-events': 'none' }));
    g.append(svg('path', { d: path, fill: 'none', stroke: selected ? activeInk : colors.edge, 'stroke-width': selected ? 2.5 : 1.6, 'vector-effect': 'non-scaling-stroke', 'stroke-linejoin': 'round' }));

    const available = label.width * camera.scale - 12;
    const maxFont = Math.min(14, label.height * camera.scale * 0.43);
    if (maxFont >= 8 && available >= 16) {
      const font = Math.min(maxFont, Math.max(10, available / (Math.max(1, location.name.length) * 0.57)));
      const count = Math.floor(available / (font * 0.57));
      const name = count >= location.name.length ? location.name : location.name.slice(0, Math.max(1, count - 1)).trimEnd() + '…';
      const showSize = available > 56 && label.height * camera.scale >= 55;
      const x = label.x + label.width / 2, y = label.y + label.height / 2;
      const labels = svg('g', {
        'text-anchor': 'middle', 'dominant-baseline': 'middle', 'pointer-events': 'none',
        'clip-path': 'url(#' + clipId + ')', fill: selected ? '#23518a' : colors.ink,
        'font-family': 'Inter, ui-sans-serif, system-ui, sans-serif',
      });
      labels.append(caption(name, { x, y: y - (showSize ? 7 : 0) / camera.scale, 'font-weight': 650, 'font-size': font / camera.scale }));
      if (showSize) labels.append(caption(box.width + ' × ' + box.height, { x, y: y + 11 / camera.scale, 'font-size': 10 / camera.scale, 'font-family': 'ui-monospace, SFMono-Regular, Consolas, monospace', 'fill-opacity': 0.85 }));
      g.append(labels);
    }
    if (selected && camera.scale >= 9) {
      const side = 6 / camera.scale;
      const corners = [[box.x, box.y, 0, 0], [box.x + box.width, box.y, -1, 0], [box.x, box.y + box.height, 0, -1], [box.x + box.width, box.y + box.height, -1, -1]];
      for (const [x, y, dx, dy] of corners) {
        if (points.has([x + dx, y + dy].join(','))) g.append(svg('rect', { x: x - side / 2, y: y - side / 2, width: side, height: side, rx: side * 0.12, fill: '#fff', stroke: activeInk, 'stroke-width': 1.6, 'vector-effect': 'non-scaling-stroke', 'pointer-events': 'none' }));
      }
    }
    footprintLayer.append(g);
  }

  function paintShapes() {
    const focused = document.activeElement?.closest<SVGGraphicsElement>('[data-shape]');
    const focusId = focused && footprintLayer.contains(focused) ? focused.dataset.shape : null;
    footprintLayer.replaceChildren();
    let selected;
    for (const location of children()) {
      if (config.selectedId === location.id) selected = location;
      else drawShape(location, location.gridCells, false);
    }
    if (selected) drawShape(selected, visibleCells(selected), true, config.editingCells !== null);
    else if (config.editingCells?.length) drawShape({ id: null, name: config.draftName, gridColor: config.color }, config.editingCells, true, true);
    if (focusId) {
      const replacement = [...footprintLayer.children].find(node => node.getAttribute('data-shape') === focusId);
      if (replacement) (replacement as SVGGraphicsElement).focus({ preventScroll: true });
    }
  }

  function extent(a: Point, b: Point) {
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x) + 1, height: Math.abs(a.y - b.y) + 1 };
  }

  function paintGhost() {
    ghostLayer.replaceChildren();
    const brush = gesture?.mode === 'draw' || gesture?.mode === 'erase' ? gesture : null;
    if (!brush && (gesture || spaceHeld || !hoverCell || !['draw', 'erase'].includes(config.tool))) return;
    const rect = brush ? extent(brush.startCell, brush.cell) : extent(hoverCell!, hoverCell!);
    const ink = (brush ? brush.mode : config.tool) === 'erase' ? '#bc4e4b' : activeInk;
    ghostLayer.append(svg('rect', { ...rect, fill: ink, 'fill-opacity': 0.16, stroke: ink, 'stroke-width': 1.6, 'stroke-dasharray': '4 3', 'vector-effect': 'non-scaling-stroke' }));
  }

  function setCursor() {
    surface.style.cursor = gesture?.mode === 'pan' || gesture?.mode === 'pinch' ? 'grabbing' : spaceHeld || config.tool === 'pan' ? 'grab' : ['draw', 'erase'].includes(config.tool) ? 'crosshair' : config.tool === 'move' ? 'move' : 'default';
    footprintLayer.style.cursor = config.tool === 'select' && !spaceHeld ? 'pointer' : '';
  }

  function fit() {
    const { width, height } = dimensions();
    if (!width || !height) return;
    const placed = children();
    const boxes = placed.map(location => footprint(visibleCells(location)).box).filter((box): box is Box => box !== null);
    if (config.editingCells?.length && !placed.some(location => location.id === config.selectedId)) {
      boxes.push(footprint(config.editingCells).box!);
    }
    const left = boxes.length ? Math.min(...boxes.map(box => box.x)) : 0;
    const top = boxes.length ? Math.min(...boxes.map(box => box.y)) : 0;
    const right = boxes.length ? Math.max(...boxes.map(box => box.x + box.width)) : 12;
    const bottom = boxes.length ? Math.max(...boxes.map(box => box.y + box.height)) : 8;
    const padx = Math.min(64, Math.max(22, width * 0.08));
    const padtop = Math.min(96, height * 0.19), padbottom = Math.min(78, height * 0.15);
    const scale = Math.min(27, Math.max(1, width - 2 * padx) / (right - left), Math.max(1, height - padtop - padbottom) / (bottom - top));
    camera = { scale, x: (width - (left + right) * scale) / 2, y: (height + padtop - padbottom - (top + bottom) * scale) / 2 };
    fitted = true;
    paintCamera(); paintShapes(); paintGhost();
    callbacks.zoom?.(Math.round(scale / baseScale * 100));
  }

  function zoomAt(scale: number, anchor: Point, fixed = world(anchor)) {
    scale = Math.max(Math.min(4, camera.scale), Math.min(132, scale));
    camera = { scale, x: anchor.x - fixed.x * scale, y: anchor.y - fixed.y * scale };
    paintCamera(); paintShapes(); paintGhost();
    callbacks.zoom?.(Math.round(scale / baseScale * 100));
  }

  function zoomBy(factor: number) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    const { width, height } = dimensions();
    zoomAt(camera.scale * factor, { x: width / 2, y: height / 2 });
  }

  function pinchInfo() {
    const [a, b] = pointers.values();
    return { anchor: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)) };
  }

  function panFrom(point: Point, id: number): Gesture {
    return { mode: 'pan', pointerId: id, start: point, originX: camera.x, originY: camera.y };
  }

  listen(surface, 'pointerdown', event => {
    if (event.button !== 0 && event.button !== 1) return;
    event.preventDefault();
    surface.focus({ preventScroll: true });
    const point = pointAt(event), cell = cellAt(point);
    pointers.set(event.pointerId, point);
    surface.setPointerCapture(event.pointerId);
    if (pointers.size >= 2) {
      const { anchor, distance } = pinchInfo();
      gesture = { mode: 'pinch', fixed: world(anchor), distance, initialScale: camera.scale };
      lastTap = null;
    } else if (event.button === 1 || spaceHeld || config.tool === 'pan') {
      gesture = panFrom(point, event.pointerId);
    } else if (config.tool === 'draw' || config.tool === 'erase') {
      gesture = { mode: config.tool, pointerId: event.pointerId, startCell: cell, cell };
    } else {
      const id = shapeAt(event.target) || null;
      if (config.tool === 'move' && id) {
        gesture = { mode: 'move', id, pointerId: event.pointerId, startCell: cell, dx: 0, dy: 0 };
        if (id !== config.selectedId) callbacks.select?.(id);
      } else {
        gesture = { mode: 'select', id, pointerId: event.pointerId, start: point };
      }
    }
    setCursor(); paintGhost();
  });

  listen(surface, 'pointermove', event => {
    const point = pointAt(event), cell = cellAt(point);
    if (pointers.has(event.pointerId)) pointers.set(event.pointerId, point);
    if (!hoverCell || hoverCell.x !== cell.x || hoverCell.y !== cell.y) {
      hoverCell = cell;
      callbacks.cursor?.(cell.x, cell.y);
    }
    if (gesture?.mode === 'pinch' && pointers.size >= 2) {
      const { anchor, distance } = pinchInfo();
      zoomAt(gesture.initialScale * distance / gesture.distance, anchor, gesture.fixed);
    } else if (gesture && 'pointerId' in gesture && gesture.pointerId === event.pointerId) {
      if (gesture.mode === 'select' && (!gesture.id || event.pointerType === 'touch') &&
          Math.hypot(point.x - gesture.start.x, point.y - gesture.start.y) > 5) {
        gesture = panFrom(gesture.start, event.pointerId);
        lastTap = null;
        setCursor();
      }
      if (gesture.mode === 'pan') {
        camera.x = gesture.originX + point.x - gesture.start.x;
        camera.y = gesture.originY + point.y - gesture.start.y;
        paintCamera();
      } else if (gesture.mode === 'move') {
        gesture.dx = cell.x - gesture.startCell.x;
        gesture.dy = cell.y - gesture.startCell.y;
        paintShapes();
      } else if (gesture.mode === 'draw' || gesture.mode === 'erase') {
        gesture.cell = cell;
      }
    }
    paintGhost();
  });

  function endPointer(event: PointerEvent, cancel: boolean) {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    if (surface.hasPointerCapture(event.pointerId)) surface.releasePointerCapture(event.pointerId);
    const ended = gesture;
    if (!ended) return;
    if (ended.mode === 'pinch') {
      if (pointers.size >= 2) {
        const { anchor, distance } = pinchInfo();
        gesture = { mode: 'pinch', distance, fixed: world(anchor), initialScale: camera.scale };
      } else if (pointers.size) {
        const [id, point] = [...pointers][0];
        gesture = panFrom(point, id);
      } else gesture = null;
    } else if (ended.pointerId === event.pointerId) {
      gesture = null;
      const point = pointAt(event), cell = cellAt(point);
      if (!cancel && (ended.mode === 'draw' || ended.mode === 'erase')) {
        const rect = extent(ended.startCell, cell);
        // Fit-to-view can span distant locations. Bound the allocation for a single gesture.
        if (rect.width * rect.height > 16384 || rect.x < -2147483648 || rect.y < -2147483648 ||
            rect.x + rect.width - 1 > 2147483647 || rect.y + rect.height - 1 > 2147483647) {
          callbacks.invalidStroke();
        } else {
          const cells: number[][] = [];
          for (let y = rect.y; y < rect.y + rect.height; y++) {
            for (let x = rect.x; x < rect.x + rect.width; x++) cells.push([x, y]);
          }
          callbacks.paint(cells, ended.mode === 'erase');
        }
      } else if (!cancel && ended.mode === 'move') {
        const dx = cell.x - ended.startCell.x, dy = cell.y - ended.startCell.y;
        if (dx || dy) callbacks.move?.(ended.id, dx, dy);
      } else if (!cancel && ended.mode === 'select' && Math.hypot(point.x - ended.start.x, point.y - ended.start.y) < 7) {
        const now = performance.now();
        if (ended.id && lastTap?.id === ended.id && now - lastTap.at < 450 && Math.hypot(point.x - lastTap.x, point.y - lastTap.y) < 12) {
          lastTap = null;
          callbacks.open?.(ended.id);
        } else {
          lastTap = { id: ended.id, at: now, ...point };
          callbacks.select?.(ended.id);
        }
      }
      if (ended.mode === 'move') paintShapes();
    }
    setCursor(); paintGhost();
  }
  listen(surface, 'pointerup', event => endPointer(event, false));
  listen(surface, 'pointercancel', event => endPointer(event, true));
  listen(surface, 'lostpointercapture', event => endPointer(event, true));
  listen(surface, 'pointerleave', () => { if (!gesture) { hoverCell = null; paintGhost(); } });
  listen(surface, 'wheel', event => {
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 280 : 1;
    zoomAt(camera.scale * Math.exp(-Math.max(-400, Math.min(400, event.deltaY * unit)) * 0.0018), pointAt(event));
  }, { passive: false });
  listen(surface, 'keydown', event => {
    const shape = shapeAt(event.target);
    if (shape && ['Enter', ' '].includes(event.key)) {
      event.preventDefault();
      if (event.key === ' ') callbacks.select?.(shape);
      else callbacks.open?.(shape);
    }
  });
  listen(window, 'keydown', event => {
    if (event.defaultPrevented || event.code !== 'Space' || (event.target instanceof Element && event.target.closest('input, textarea, select, button, [contenteditable="true"]'))) return;
    if ((event.target instanceof Node && surface.contains(event.target)) || surface.matches(':hover')) {
      event.preventDefault(); spaceHeld = true; setCursor(); paintGhost();
    }
  });
  const releaseSpace = () => { spaceHeld = false; setCursor(); paintGhost(); };
  listen(window, 'keyup', event => { if (event.code === 'Space') releaseSpace(); });
  listen(window, 'blur', releaseSpace);
  const observer = new ResizeObserver(() => {
    if (!fitted && config.locationId !== undefined) fit();
    else paintCamera();
  });
  observer.observe(host);

  function update(next: Config) {
    const changedParent = next.locationId !== config.locationId;
    config = next;
    surface.setAttribute('aria-label', String(next.surfaceLabel));
    if (changedParent) {
      gesture = null; hoverCell = null; lastTap = null;
      fitted = false;
    }
    if (!fitted) fit();
    else { paintCamera(); paintShapes(); paintGhost(); }
    setCursor();
  }

  return { update, zoomBy, fit, destroy() { observer.disconnect(); abort.abort(); surface.remove(); } };
}
