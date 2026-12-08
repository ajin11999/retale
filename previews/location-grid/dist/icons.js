const paths = {
  plus: 'M12 5v14M5 12h14', minus: 'M5 12h14', close: 'm6 6 12 12M18 6 6 18',
  map: 'm3 5 6-2 6 2 6-2v16l-6 2-6-2-6 2zM9 3v16m6-14v16',
  layers: 'm12 3 9 5-9 5-9-5zM3 12l9 5 9-5M3 16l9 5 9-5',
  boxes: 'm12 2 5 3-5 3-5-3zM7 5v5l5 3 5-3V5M12 8v5M6.5 11 2 14l5 3 5-3m-10 0v5l5 3 5-3v-5m-5 3v5m10-11 5 3-5 3-5-3m10 0v5l-5 3-5-3m5-2v5',
  box: 'm12 3 9 5-9 5-9-5zM3 8v9l9 5 9-5V8M12 13v9M7.5 5.5l9 5',
  local: 'M5 3h14v12H5zM2 19h20m-13 2h6', help: 'M9.3 9a2.9 2.9 0 1 1 4.5 2.5c-1.1.7-1.8 1.4-1.8 3M12 17h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
  tree: 'M4 4v14h5M4 8h5M11 5h8v5h-8zM11 15h8v5h-8z',
  panel: 'M3 4h18v16H3zM14 4v16', search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 5 5',
  right: 'm9 6 6 6-6 6', down: 'm6 9 6 6 6-6', dot: 'M12 12h.01',
  grid: 'M3 3h18v18H3zM3 9h18M3 15h18M9 3v18M15 3v18',
  tile: 'M3 3h18v18H3zM3 9h18M9 3v18', home: 'm3 10 9-7 9 7v11h-7v-7h-4v7H3z',
  pointer: 'm5 3 15 10-7 1-3 7z', hand: 'M8 13V6a1.5 1.5 0 0 1 3 0v6-8a1.5 1.5 0 0 1 3 0v8-7a1.5 1.5 0 0 1 3 0v8-5a1.5 1.5 0 0 1 3 0v6c0 4-2 7-6 7h-1c-2 0-4-1-5-3l-4-5a1.6 1.6 0 0 1 2.3-2.2z',
  move: 'M12 3v18M3 12h18M9 6l3-3 3 3m-6 12 3 3 3-3M6 9l-3 3 3 3m12-6 3 3-3 3',
  draw: 'm4 16-1 5 5-1L21 7l-4-4zM14 6l4 4', erase: 'm3 13 10-10 8 8-10 10H8zM8 8l8 8M11 21h10',
  undo: 'M4 5v6h6M4 11c3-5 11-6 14-2 3 4 1 9-3 11', redo: 'M20 5v6h-6m6 0c-3-5-11-6-14-2-3 4-1 9 3 11',
  crosshair: 'M12 2v4m0 12v4M2 12h4m12 0h4M18 12a6 6 0 1 1-12 0 6 6 0 0 1 12 0',
  fit: 'M9 3H3v6m12-6h6v6M3 15v6h6m12-6v6h-6',
  dimensions: 'M3 7h18v10H3zM7 7v5m4-5v3m4-3v5', open: 'M14 3h7v7m0-7L10 14M11 5H4v15h15v-7',
  pin: 'M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0m-5.5 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0',
  check: 'm4 12 5 5L20 6', link: 'm10 13 4-4M9 16l-2 2a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 0 2-2a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0',
  mouse: 'M6 11V8a6 6 0 0 1 12 0v7a6 6 0 0 1-12 0zM12 5v5',
  folder: 'M3 6h7l2 2h9v12H3z', keyboard: 'M2 5h20v14H2zM6 9h.1m3.9 0h.1m3.9 0h.1m3.9 0h.1M7 14h10',
};
export function icon(key) {
  return '<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="' + (paths[key] || paths.tile) + '"/></svg>';
}
