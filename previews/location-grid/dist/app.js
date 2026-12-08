import { bounds, loadMap, locationPath, makeId, saveMap } from './model.js';
import { createCanvas } from './canvas.js';
import { icon } from './icons.js';

const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]));
const palette = { blue:'#4f83ce', teal:'#399881', amber:'#d89b36', violet:'#9779c3', rose:'#ce8293', gray:'#8c9ba8' };
const dot = c => '<span class="color-dot" style="--color:' + palette[c] + '"></span>';
const count = (n, word) => n + ' ' + word + (n === 1 ? '' : 's');
const documentIcons = root => root.querySelectorAll('i[data-icon]').forEach(el => { el.outerHTML = icon(el.dataset.icon); });
documentIcons(document);

let state = loadMap();
let locationId = state.locations.some(n => n.id === 'shop') ? 'shop' : null;
let selectedId = state.locations.find(n => n.id === 'rack-a' && n.parentId === locationId)?.id ?? null;
let expanded = new Set([locationId]);
let view = 'map', tool = 'select', showGrid = true, draft = null;
let undoStack = [], redoStack = [];
let saved = true, toastTimeout;
const byId = id => state.locations.find(n => n.id === id);
const children = id => state.locations.filter(n => n.parentId === id);
const pathOf = id => locationPath(state, id).map(n => n.name).join(' › ');
const assignments = id => state.variants.filter(v => v.preferredLocationId === id);
const focusNode = () => byId(selectedId ?? locationId);
const matches = (value, query) => query.toLowerCase().trim().split(/\s+/).every(t => value.toLowerCase().includes(t));

const canvas = createCanvas($('canvas'), {
  select(id) {
    if (draft) return;
    selectedId = id;
    render();
    if (id && tool === 'select' && window.matchMedia('(max-width:1050px)').matches) showPanel('inspector');
  },
  open: openGrid,
  paint(cells, subtract) {
    if (!draft || !cells.length) return;
    const merged = new Map(draft.cells.map(cell => [cell.join(','), cell]));
    let changed = false;
    for (const cell of cells) {
      const key = cell.join(',');
      if (subtract) changed = merged.delete(key) || changed;
      else if (!merged.has(key)) { merged.set(key, cell); changed = true; }
    }
    if (!changed) return;
    draft.past.push(draft.cells);
    draft.future = [];
    draft.cells = [...merged.values()];
    render();
  },
  move(id, dx, dy) {
    if (draft || (!dx && !dy)) return;
    change(next => {
      const n = next.locations.find(l => l.id === id);
      n.cells = n.cells.map(([x,y]) => [x+dx,y+dy]);
    });
  },
  zoom(pct) { $('zoom-label').textContent = Math.round(pct) + '%'; },
  cursor(x,y) { $('coordinate').textContent = 'X ' + x + '   Y ' + y; }
});

function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => { $('toast').hidden = true; }, 2700);
}
function persist() {
  saved = saveMap(state);
  if (!saved) toast('Browser storage is unavailable. Changes last for this session.');
}
function change(edit) {
  const next = structuredClone(state);
  edit(next);
  undoStack.push(state);
  if (undoStack.length > 40) undoStack.shift();
  redoStack = [];
  state = next;
  persist();
  render();
}
function historyStep(forward) {
  if (draft) {
    const from = forward ? draft.future : draft.past, to = forward ? draft.past : draft.future;
    if (!from.length) return;
    to.push(draft.cells); draft.cells = from.pop(); render(); return;
  }
  const from = forward ? redoStack : undoStack, to = forward ? undoStack : redoStack;
  if (!from.length) return;
  to.push(state); state = from.pop();
  if (!byId(locationId)) locationId = null;
  if (!byId(selectedId) || byId(selectedId).parentId !== locationId) selectedId = null;
  persist(); render(); toast(forward ? 'Redid change' : 'Undid change');
}
function discardDraft() {
  if (draft && !window.confirm('Discard this footprint edit?')) return false;
  draft = null; tool = 'select'; return true;
}
function closePanels() { $('workspace').classList.remove('show-tree','show-inspector'); }
function showPanel(name) { closePanels(); $('workspace').classList.add('show-' + name); }
function reveal(id) { for (const n of locationPath(state,id)) expanded.add(n.id); }
function openGrid(id) {
  if (!discardDraft()) return;
  locationId = id; selectedId = null;
  reveal(id); closePanels(); render();
}
function inspectOnMap(id) {
  const n = byId(id);
  if (!n || !discardDraft()) return;
  locationId = n.parentId; selectedId = id; view = 'map';
  reveal(n.parentId); closePanels(); render();
}
function setView(next) {
  if (view === next || !discardDraft()) return;
  view = next; closePanels(); render();
}
function renderTree() {
  const query = $('tree-search').value.trim();
  let include = null;
  if (query) {
    include = new Set();
    state.locations.filter(n => matches(n.name,query)).forEach(n => locationPath(state,n.id).forEach(p => include.add(p.id)));
  }
  function branch(id, depth) {
    return children(id).filter(n => !include || include.has(n.id)).map(n => {
      const kids = children(n.id), isOpen = expanded.has(n.id) || !!query;
      const arrow = kids.length ? '<button class="tree-chevron" data-expand="' + esc(n.id) + '" aria-expanded="' + isOpen + '" aria-label="' + (isOpen?'Collapse ':'Expand ') + esc(n.name) + '">' + icon(isOpen?'down':'right') + '</button>' : '<span class="tree-chevron"></span>';
      return '<div class="tree-row ' + (n.id === selectedId ? 'selected' : n.id === locationId ? 'current' : '') + '" style="--depth:' + depth + '">' + arrow +
        '<button class="tree-name" data-node="' + esc(n.id) + '" title="Inspect ' + esc(pathOf(n.id)) + '">' + dot(n.color) + '<span class="row-label">' + esc(n.name) + '</span>' +
        (kids.length ? '<span class="row-count">' + kids.length + '</span>' : '') + '</button></div>' + (isOpen ? branch(n.id,depth+1) : '');
    }).join('');
  }
  $('tree').innerHTML = branch(null,0) || '<p class="empty tree-empty">No matching locations.</p>';
  $('tree-total').textContent = count(state.locations.length,'location') + ' in workspace';
}
function renderInspector() {
  const n = focusNode();
  if (!n) { $('inspector').innerHTML = '<div class="location-summary"><span class="location-badge">' + icon('pointer') + '</span><h3>Select a location</h3><p class="path">Click a footprint to see its locations and preferred variants.</p></div>'; return; }
  const variants = assignments(n.id), kids = children(n.id);
  const size = bounds(n.cells);
  const btn = (action, title, glyph, extra='') => '<button class="btn ' + extra + '" data-action="' + action + '">' + icon(glyph) + ' ' + title + '</button>';
  $('inspector').innerHTML =
    '<div class="location-summary"><div class="inspector-identity"><span class="location-badge" style="--color:' + palette[n.color] + '">' + icon('tile') + '</span><button class="icon-btn" data-action="rename" aria-label="Edit location name and color" title="Edit location name and color">' + icon('draw') + '</button></div>' +
    '<h3>' + esc(n.name) + '</h3><p class="path">' + icon('layers') + esc(pathOf(n.id)) + '</p>' +
    '<div class="location-stats"><div><small>Footprint</small><strong>' + (size?size.width+' × '+size.height:'Unplaced') + '</strong></div><div><small>Nested locations</small><strong>' + kids.length + '</strong></div></div>' +
    (locationId !== n.id ? btn('open-focus','Open grid','open','outline wide') : '') + '</div>' +
    '<div class="section-head"><h3>Preferred variants</h3><small>' + variants.length + '</small></div><div class="variant-list">' +
    (variants.map(v => '<div class="variant-row"><span class="variant-icon">' + icon('box') + '</span><div class="variant-copy"><strong>' + esc(v.name) + '</strong><small>' + esc(v.sku) + '</small></div><button class="icon-btn" data-variant="' + esc(v.id) + '" title="Change preferred location" aria-label="Change preferred location for ' + esc(v.name) + '">' + icon('right') + '</button></div>').join('') || '<p class="empty">No variants assigned here yet.</p>') + btn('assign','Assign variant','plus','outline wide assign-btn') + '</div>' +
    '<div class="footprint-section"><div class="section-head"><h3>Footprint</h3></div><p>' + (size ? count(n.cells.length,'grid cell') + ' in ' + esc(byId(n.parentId)?.name ?? 'the workspace') + '.' : 'Draw this location on its parent grid.') + '</p>' + btn('edit-footprint',size?'Edit footprint':'Draw footprint','draw','outline small') + '</div>';
}
function renderStage() {
  const here = byId(locationId), kids = children(locationId), mapped = kids.filter(n=>n.cells.length);
  const crumbs = locationPath(state,locationId);
  $('breadcrumbs').innerHTML = '<button data-grid="" aria-label="Open workspace overview">' + icon('layers') + ' Workspace</button>' + crumbs.map(n => icon('right') + '<button data-grid="' + esc(n.id) + '">' + esc(n.name) + '</button>').join('');
  $('grid-title').textContent = here?.name ?? 'Workspace';
  $('grid-meta').innerHTML = icon('layers') + ' ' + count(kids.length,'nested location') + '<span class="meta-dot">·</span>' + icon('grid') + ' 2D grid';
  $('empty-grid').hidden = !!mapped.length || !!draft;
  const hint = draft ? (tool === 'erase' ? 'Drag over cells to erase them.' : tool === 'pan' ? 'Drag to pan the grid.' : 'Drag to add cells. Join strokes to draw any footprint.') : tool === 'pan' ? 'Drag to pan. Scroll to zoom.' : tool === 'move' ? 'Drag a footprint to move it on this grid.' : 'Click to inspect · Double-click to open a grid';
  $('map-hint').innerHTML = icon('mouse') + ' ' + hint;
  for (const b of document.querySelectorAll('[data-tool]')) {
    b.classList.toggle('active',b.dataset.tool===tool);
    b.setAttribute('aria-pressed',String(b.dataset.tool===tool));
    b.disabled = !!draft && ['select','move'].includes(b.dataset.tool);
  }
  document.querySelector('[data-action="undo"]').disabled = !(draft ? draft.past : undoStack).length;
  document.querySelector('[data-action="redo"]').disabled = !(draft ? draft.future : redoStack).length;
  document.querySelector('[data-action="toggle-grid"]').setAttribute('aria-pressed',String(showGrid));
  $('draft-bar').hidden = !draft;
  if (draft) {
    $('draft-bar').innerHTML = '<span class="draft-label"><strong>' + esc(draft.node.name) + '</strong><small>' + count(draft.cells.length,'cell') + '</small></span><button class="btn subtle small" data-action="cancel-draft">Cancel</button><button class="btn primary small" data-action="save-draft" ' + (!draft.cells.length && !draft.allowEmpty ? 'disabled' : '') + '>Save footprint</button>';
  }
  canvas.update({state,locationId,selectedId:draft?.node.id ?? selectedId,tool,editingCells:draft?.cells ?? null,draftName:draft?.node.name,color:draft?.node.color ?? focusNode()?.color ?? 'blue',showGrid});
}
function renderCatalog() {
  const rows = state.variants.filter(v => matches(v.name+' '+v.sku,$('variant-search').value));
  $('catalog-rows').innerHTML = rows.map(v => '<tr><td><strong>' + esc(v.name) + '</strong></td><td class="sku">' + esc(v.sku) + '</td><td>' +
    (v.preferredLocationId ? '<button class="path-link" data-locate="' + esc(v.preferredLocationId) + '">' + dot(byId(v.preferredLocationId).color) + esc(pathOf(v.preferredLocationId)) + '</button>' : '<span class="empty">Unassigned</span>') +
    '</td><td><button class="btn subtle small" data-variant="' + esc(v.id) + '">Edit</button></td></tr>').join('') || '<tr><td colspan="4" class="empty">No matching variants.</td></tr>';
}
function render() {
  $('workspace').hidden = view !== 'map';
  $('catalog').hidden = view !== 'catalog';
  for (const b of document.querySelectorAll('.topnav button')) {
    const active = b.dataset.action === view+'-view';
    b.classList.toggle('active', active);
    if (active) b.setAttribute('aria-current','page'); else b.removeAttribute('aria-current');
  }
  $('save-state').innerHTML = icon('local') + (saved ? ' Local preview' : ' Session only');
  if (view === 'map') { renderTree(); renderInspector(); renderStage(); }
  else renderCatalog();
}

const modal = $('modal');
function dialog(title, body, actions='') {
  modal.innerHTML = '<div class="dialog-heading"><h2 id="dialog-title">' + esc(title) + '</h2><button class="icon-btn" data-dismiss aria-label="Close dialog">' + icon('close') + '</button></div><div class="dialog-body">' + body + '</div>' + (actions ? '<div class="dialog-actions">' + actions + '</div>' : '');
  modal.setAttribute('aria-labelledby','dialog-title');
  if (!modal.open) modal.showModal();
  modal.querySelectorAll('[data-dismiss]').forEach(b => b.onclick = () => modal.close());
  const input = modal.querySelector('input:not([type=radio])');
  if (input) input.focus();
}
const cancelBtn = '<button class="btn subtle" data-dismiss>Cancel</button>';
function nameFields(name,color) {
  return '<label class="form-field">Location name<input id="location-name" maxlength="100" autocomplete="off" value="' + esc(name) + '" placeholder="e.g. Rack C" required></label><div class="form-field"><span>Map color</span><div class="color-options" role="group" aria-label="Map color">' +
    Object.keys(palette).map(c => '<button class="swatch" data-swatch="' + c + '" style="--color:' + palette[c] + '" title="' + c + '" aria-label="' + c + '" aria-pressed="' + (c===color) + '"></button>').join('') + '</div></div>';
}
function wireFields(submit) {
  const field = $('location-name');
  modal.querySelectorAll('[data-swatch]').forEach(b => b.onclick = () => modal.querySelectorAll('[data-swatch]').forEach(s => s.setAttribute('aria-pressed',String(s===b))));
  const read = () => {
    if (!field.value.trim()) { field.setCustomValidity('Enter a location name.'); field.reportValidity(); return; }
    return {name:field.value.trim(),color:modal.querySelector('[data-swatch][aria-pressed="true"]').dataset.swatch};
  };
  field.oninput = () => field.setCustomValidity('');
  $('confirm-location').onclick = () => { const data = read(); if (data) submit(data,false); };
  if ($('unplaced-location')) $('unplaced-location').onclick = () => { const data = read(); if (data) submit(data,true); };
  field.onkeydown = e => { if (e.key==='Enter') { e.preventDefault(); $('confirm-location').click(); } };
}
function startFootprint(node,parentId,cells,allowEmpty=false) {
  locationId = parentId;
  selectedId = byId(node.id)?.parentId === parentId ? node.id : null;
  draft = {node:{...node},parentId,cells:cells.slice(),allowEmpty,past:[],future:[]};
  tool = 'draw'; reveal(parentId); closePanels(); render();
}
function saveDraft() {
  if (!draft || (!draft.cells.length && !draft.allowEmpty)) return;
  const d = draft; draft = null; tool = 'select';
  selectedId = d.node.id;
  change(next => {
    const existing = next.locations.find(n => n.id === d.node.id);
    const placed = {...d.node,parentId:d.parentId,cells:d.cells};
    if (existing) Object.assign(existing,placed); else next.locations.push(placed);
  });
  toast('Saved footprint for ' + d.node.name);
}
function addDialog(parentId,existing=false) {
  if (draft && !discardDraft()) return;
  render();
  const parentName = byId(parentId)?.name ?? 'Workspace';
  const tabs = '<div class="view-tabs"><button id="create-tab" class="' + (!existing?'active':'') + '">Create new</button><button id="place-tab" class="' + (existing?'active':'') + '">Place existing</button></div>';
  if (!existing) {
    dialog('Add location', tabs + '<p class="dialog-context">Parent grid <strong>' + esc(parentName) + '</strong></p>' + nameFields('','blue'),
      '<button class="btn subtle" id="unplaced-location">Create unplaced</button><button class="btn primary" id="confirm-location">' + icon('draw') + ' Draw footprint</button>');
    wireFields((data,unplaced) => {
      const node = {id:makeId(),parentId,cells:[],...data};
      modal.close();
      if (unplaced) {
        locationId = parentId; selectedId = node.id; reveal(parentId); closePanels();
        change(next => next.locations.push(node)); toast('Created ' + node.name);
      } else startFootprint(node,parentId,[]);
    });
  } else {
    const forbidden = new Set(locationPath(state,parentId).map(n => n.id));
    const options = state.locations.filter(n => !forbidden.has(n.id) && !(n.parentId === parentId && n.cells.length));
    dialog('Add location', tabs + '<p class="dialog-context">Draw a new footprint in <strong>' + esc(parentName) + '</strong>. Its contents travel with it.</p><label class="form-field">Find a location<input id="place-search" type="search" placeholder="Search by name or path"></label><div class="search-results" id="place-results"></div>');
    const list = () => {
      const filtered = options.filter(n=>matches(pathOf(n.id),$('place-search').value));
      $('place-results').innerHTML = filtered.map(n=>'<button class="result-row" data-place="' + esc(n.id) + '">' + dot(n.color) + '<span class="result-info"><strong>' + esc(n.name) + '</strong><small>' + esc(pathOf(n.id)) + (n.cells.length?'':' · Unplaced') + '</small></span>' + icon('draw') + '</button>').join('') || '<p class="empty dialog-empty">No matching locations to place.</p>';
    };
    $('place-search').oninput = list; list();
    $('place-results').onclick = e => {
      const pick = e.target.closest('[data-place]'); if (!pick) return;
      const n = byId(pick.dataset.place); modal.close(); startFootprint(n,parentId,[]);
    };
  }
  $('create-tab').onclick = () => addDialog(parentId,false);
  $('place-tab').onclick = () => addDialog(parentId,true);
}
function renameLocation() {
  const n = focusNode(); if (!n || !discardDraft()) return; render();
  dialog('Edit location',nameFields(n.name,n.color),cancelBtn+'<button class="btn primary" id="confirm-location">Save changes</button>');
  wireFields(data => { modal.close(); change(next=>Object.assign(next.locations.find(l=>l.id===n.id),data)); toast('Location updated'); });
}
function assignDialog() {
  const n = focusNode(); if (!n || !discardDraft()) return; render();
  dialog('Assign variant', '<p class="dialog-context">Preferred location <strong>' + esc(pathOf(n.id)) + '</strong></p><label class="form-field">Find a variant<input type="search" id="assign-search" placeholder="Search by name or SKU"></label><div class="search-results" id="assign-results"></div>', cancelBtn+'<button class="btn primary" id="apply-assignment" disabled>Assign variant</button>');
  let pick = null;
  const list = () => {
    const options = state.variants.filter(v=>matches(v.name+' '+v.sku,$('assign-search').value));
    $('assign-results').innerHTML = options.map(v=>'<label class="choice-row"><input type="radio" name="assign-variant" value="' + esc(v.id) + '" ' + (v.preferredLocationId===n.id?'disabled':v.id===pick?'checked':'') + '><span class="result-info"><strong>' + esc(v.name) + '</strong><small>' + esc(v.sku) + ' · ' + (v.preferredLocationId===n.id?'Already assigned here':esc(pathOf(v.preferredLocationId)||'Unassigned')) + '</small></span></label>').join('') || '<p class="empty dialog-empty">No matching variants.</p>';
  };
  $('assign-search').oninput = () => { pick=null; $('apply-assignment').disabled=true; list(); }; list();
  $('assign-results').onchange = e => { pick=e.target.value; $('apply-assignment').disabled=false; };
  $('apply-assignment').onclick = () => {
    if (!pick) return;
    modal.close();
    change(next=> { next.variants.find(v=>v.id===pick).preferredLocationId=n.id; });
    toast('Variant assigned to ' + n.name);
  };
}
function editVariant(id) {
  const variant = state.variants.find(v=>v.id===id); if (!variant || !discardDraft()) return; render();
  let target = variant.preferredLocationId;
  dialog('Edit preferred location','<div class="variant-copy"><strong>' + esc(variant.name) + '</strong><small>' + esc(variant.sku) + '</small></div><label class="form-field">Find a location<input id="target-search" type="search" placeholder="Search by name or path"></label><div class="search-results" id="target-results"></div>',cancelBtn+'<button class="btn primary" id="save-preference">Save preference</button>');
  const list = () => {
    const options=state.locations.filter(n=>matches(pathOf(n.id),$('target-search').value));
    const row=(id,label)=>'<label class="choice-row"><input type="radio" name="target" value="' + esc(id) + '" ' + ((target??'')===id?'checked':'') + '><span>' + esc(label) + '</span></label>';
    $('target-results').innerHTML = row('','Unassigned') + options.map(n=>row(n.id,pathOf(n.id))).join('');
  };
  $('target-search').oninput=list; list();
  $('target-results').onchange = e => {target=e.target.value||null;};
  $('save-preference').onclick=()=> { modal.close(); if (target!==variant.preferredLocationId) change(next=> {next.variants.find(v=>v.id===id).preferredLocationId=target;}); toast('Preferred location saved'); };
}
function setTool(next) {
  if (draft) {
    if (['pan','draw','erase'].includes(next)) { tool=next; renderStage(); }
    return;
  }
  if (next==='draw' || next==='erase') {
    const n=byId(selectedId);
    if (!n) { if (next==='draw') addDialog(locationId); else toast('Select a footprint to erase cells.'); return; }
    startFootprint(n,n.parentId,n.cells,true); tool=next; renderStage(); return;
  }
  tool=next; renderStage();
}
function guide() {
  dialog('Workspace guide','<div class="guide-copy"><p><strong>Inspect and explore</strong>Click a footprint to see its preferred variants. Double-click it, or choose Open grid, to draw inside.</p><p><strong>Draw a footprint</strong>Use Add location, then drag to add rectangles of cells. Use the eraser to carve out corners or holes. Save when the shape looks right.</p><p><strong>Place an existing location</strong>Open the destination grid and choose Add location → Place existing. Its internal grid and variant assignments move with it.</p><p><strong>Navigate the canvas</strong>Scroll to zoom, hold Space and drag to pan, or use the map tools. Changes are saved in this browser.</p></div>', '<button class="btn primary" data-dismiss>Got it</button>');
}
const actions = {
  'map-view':()=>setView('map'), 'catalog-view':()=>setView('catalog'), guide,
  'show-tree':()=>showPanel('tree'), 'show-inspector':()=>showPanel('inspector'), 'close-panels':closePanels,
  add:()=>addDialog(locationId), 'new-root':()=>addDialog(null),
  'open-focus':()=>{const n=focusNode(); if(n) openGrid(n.id);}, rename:renameLocation,assign:assignDialog,
  'edit-footprint':()=>{const n=focusNode(); if(n && discardDraft()) startFootprint(n,n.parentId,n.cells,true);},
  'zoom-in':()=>canvas.zoomBy(1.25), 'zoom-out':()=>canvas.zoomBy(0.8), fit:()=>canvas.fit(),
  'toggle-grid':()=>{showGrid=!showGrid; renderStage();},undo:()=>historyStep(false),redo:()=>historyStep(true),
  'cancel-draft':()=>{draft=null;tool='select';render();},'save-draft':saveDraft
};
document.addEventListener('click', e => {
  const b = e.target.closest('button');
  if (!b || b.disabled || b.closest('dialog')) return;
  if (b.dataset.action) return actions[b.dataset.action]?.();
  if (b.dataset.tool) return setTool(b.dataset.tool);
  if (b.hasAttribute('data-grid')) return openGrid(b.dataset.grid || null);
  if (b.dataset.expand) { const id=b.dataset.expand; if(expanded.has(id))expanded.delete(id);else expanded.add(id);renderTree();return; }
  if (b.dataset.node) return inspectOnMap(b.dataset.node);
  if (b.dataset.locate) return inspectOnMap(b.dataset.locate);
  if (b.dataset.variant) return editVariant(b.dataset.variant);
});
$('tree-search').addEventListener('input',renderTree);
$('variant-search').addEventListener('input',renderCatalog);
modal.addEventListener('click', e=>{ if(e.target===modal){const b=modal.getBoundingClientRect(); if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom) modal.close();} });
document.addEventListener('keydown',e=>{
  if (modal.open || ['INPUT','TEXTAREA','SELECT'].includes(e.target.tagName) || view!=='map') return;
  const key=e.key.toLowerCase();
  if ((e.ctrlKey||e.metaKey) && key==='z') { e.preventDefault();historyStep(e.shiftKey);return; }
  if (e.ctrlKey||e.metaKey||e.altKey) return;
  if (key==='escape') { if (draft && !discardDraft()) return; closePanels();tool='select';render();return; }
  const keys={v:'select',h:'pan',m:'move',d:'draw',e:'erase'};
  if(keys[key]){ e.preventDefault();setTool(keys[key]); }
});
render();
