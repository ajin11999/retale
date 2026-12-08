<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { beforeNavigate } from '$app/navigation';
  import { ChevronRight, Crosshair, Eraser, ExternalLink, Grid2X2, Hand, Layers, Maximize, Minus, MousePointer2, Move, Pencil, Plus, Redo2, Search, Undo2 } from '@lucide/svelte';
  import Button from '$lib/components/ui/button.svelte';
  import Input from '$lib/components/ui/input.svelte';
  import Combobox from '$lib/components/ui/combobox.svelte';
  import { treePathMap } from '$lib/utils';
  import { i18n } from '$lib/i18n';
  import LocationVariants from './LocationVariants.svelte';
  import { createCanvas, palette, type Tool } from './grid-canvas';
  import type { GridLocation, GridEdit } from './grid-model';
  import { gridCopy } from './grid-copy';

  let { locations, canCreate, canEdit, canAssign, saveLocation }: {
    locations: readonly GridLocation[];
    canCreate: boolean;
    canEdit: boolean;
    canAssign: boolean;
    saveLocation: (input: GridEdit) => Promise<string>;
  } = $props();
  const copy = $derived(gridCopy[i18n.locale]);
  const paths = $derived(treePathMap(locations));
  const byId = $derived(new Map(locations.map(n => [n.id, n])));
  let currentId = $state<string | null>(null);
  let selectedId = $state<string | null>(null);
  const current = $derived(currentId ? byId.get(currentId) : undefined);
  const inspected = $derived((selectedId ? byId.get(selectedId) : undefined) ?? current);
  const children = $derived(locations.filter(n => n.parentId === currentId).sort((a,b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)));
  const breadcrumbs = $derived.by(() => {
    const result: GridLocation[] = [], seen = new Set<string>();
    let node = current;
    while (node && !seen.has(node.id)) {
      result.unshift(node); seen.add(node.id); node = node.parentId ? byId.get(node.parentId) : undefined;
    }
    return result;
  });
  let search = $state('');
  const listed = $derived(search.trim()
    ? locations.filter(n => paths.get(n.id)?.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
    : children);
  const placeOptions = $derived.by(() => {
    const ancestors = new Set(breadcrumbs.map(n => n.id));
    return locations.filter(n => !n.archivedAt && !ancestors.has(n.id) && (n.parentId !== currentId || !n.gridCells.length))
      .map(n => ({value: n.id, label: paths.get(n.id) ?? n.name})).sort((a,b) => a.label.localeCompare(b.label));
  });

  let host: HTMLDivElement;
  let canvas = $state.raw<ReturnType<typeof createCanvas> | null>(null);
  let tool = $state<Tool>('select'), showGrid = $state(true);
  let percent = $state(100), coordinate = $state('0, 0');
  let busy = $state(false), error = $state(''), notice = $state('');
  let picking = $state(false), placeId = $state('');
  interface Draft extends GridEdit { name: string; originalName?: string }
  let draft = $state.raw<Draft | null>(null);
  let history = $state.raw<number[][][]>([]), future = $state.raw<number[][][]>([]);
  const conflict = $derived(!!draft?.id && byId.get(draft.id)?.gridRevision !== draft.expectedGridRevision);
  const canPlaceHere = $derived(!currentId || (!!current && !current.archivedAt));
  const toolButtons = [
    {key: 'select', icon: MousePointer2}, {key: 'pan', icon: Hand}, {key: 'move', icon: Move},
    {key: 'draw', icon: Pencil}, {key: 'erase', icon: Eraser},
  ] as const;
  const colors = ['blue','teal','amber','violet','rose','gray'] as const;

  function canLeave() {
    return !busy && (!draft || window.confirm(copy.discard));
  }
  beforeNavigate(navigation => {
    if (!navigation.willUnload && !canLeave()) navigation.cancel();
  });
  function leaveDraft() {
    if (!canLeave()) return false;
    cancel(); return true;
  }
  function cancel() {
    draft = null; history = []; future = []; tool = 'select'; error = ''; notice = ''; picking = false; placeId = '';
  }
  function openGrid(id: string | null) {
    if (!leaveDraft()) return;
    currentId = id; selectedId = null; search = '';
  }
  function inspect(node: GridLocation) {
    if (!leaveDraft()) return;
    currentId = node.parentId; selectedId = node.id; search = '';
  }
  function start(node?: GridLocation, mode: 'new' | 'edit' | 'place' = 'new') {
    const parentId = mode === 'edit' && node ? node.parentId : currentId;
    if ((parentId && byId.get(parentId)?.archivedAt) || node?.archivedAt || (node ? !canEdit : !canCreate) || !leaveDraft()) return;
    currentId = parentId; selectedId = node?.parentId === parentId ? node.id : null;
    draft = {
      id: node?.id, name: node?.name ?? '', originalName: node?.name, parentId, gridColor: node?.gridColor ?? 'blue',
      gridCells: mode === 'edit' && node ? node.gridCells.map(cell => [...cell]) : [],
      expectedGridRevision: node?.gridRevision,
    };
    tool = 'draw'; search = '';
  }
  function setTool(next: Tool) {
    if (busy) return;
    if (draft) {
      if (next === 'pan' || next === 'draw' || next === 'erase') tool = next;
    } else if (next === 'draw' || next === 'erase') {
      const selected = selectedId ? byId.get(selectedId) : undefined;
      if (selected) start(selected, 'edit');
      else if (next === 'draw') start();
      if (draft) tool = next;
    } else tool = next;
  }
  function toolDisabled(key: Tool) {
    if (busy || (draft && (key === 'select' || key === 'move'))) return true;
    if (key === 'move') return !canEdit || !canPlaceHere;
    if (!draft && (key === 'draw' || key === 'erase')) {
      return !canPlaceHere || (selectedId ? !canEdit || !!byId.get(selectedId)?.archivedAt : key === 'erase' || !canCreate);
    }
    return false;
  }
  function paint(cells: number[][], erase: boolean) {
    if (!draft || busy) return;
    error = '';
    const merged = new Map(draft.gridCells.map(cell => [cell.join(','), cell]));
    let changed = false;
    for (const cell of cells) {
      const key = cell.join(',');
      if (erase) changed = merged.delete(key) || changed;
      else if (!merged.has(key)) { merged.set(key,cell); changed = true; }
    }
    if (!changed) return;
    history = [...history.slice(-39), draft.gridCells]; future = [];
    draft = {...draft, gridCells: [...merged.values()]};
  }
  function undo(redo = false) {
    if (!draft || busy) return;
    const source = redo ? future : history;
    if (!source.length) return;
    if (redo) { history = [...history,draft.gridCells]; future = future.slice(0,-1); }
    else { future = [...future,draft.gridCells]; history = history.slice(0,-1); }
    draft = {...draft,gridCells:source[source.length-1]};
  }
  async function save() {
    if (!draft || busy || conflict) return;
    if (!draft.name.trim()) { error = copy.nameRequired; return; }
    const changed = draft;
    error = ''; notice = ''; busy = true;
    try {
      const id = await saveLocation({
        id: changed.id, name: changed.name.trim() !== changed.originalName ? changed.name.trim() : undefined,
        parentId: changed.parentId, gridCells: changed.gridCells, gridColor: changed.gridColor, expectedGridRevision: changed.expectedGridRevision,
      });
      cancel(); currentId = changed.parentId; selectedId = id; notice = copy.saved;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally { busy = false; }
  }
  function move(id: string, dx: number, dy: number) {
    const node = byId.get(id);
    if (!node || node.archivedAt || !canEdit || !canPlaceHere || busy || draft) return;
    start(node, 'edit');
    if (!draft) return;
    draft = {...(draft as Draft), gridCells: node.gridCells.map(([x,y]) => [x+dx,y+dy])};
    void save();
  }
  function restart() {
    const node = draft?.id ? byId.get(draft.id) : undefined;
    if (!leaveDraft()) return;
    if (node && !node.archivedAt) start(node,'edit');
  }
  onMount(() => {
    const editor = createCanvas(host, {
      select(id) { if (!busy && !draft) { selectedId=id; picking=false; error=''; notice=''; } },
      open:openGrid, paint, move,
      invalidStroke() { error = copy.strokeTooLarge; },
      zoom(value) { percent = value; }, cursor(x,y) { coordinate = x + ', ' + y; }
    });
    canvas = editor;
    const guard = (event: BeforeUnloadEvent) => { if (busy || draft) { event.preventDefault(); event.returnValue = ''; } };
    window.addEventListener('beforeunload',guard);
    return () => { editor.destroy(); window.removeEventListener('beforeunload',guard); };
  });
  $effect(() => {
    const config = {
      locations, locationId:currentId, selectedId:draft?.id ?? selectedId, tool, editingCells:draft?.gridCells ?? null,
      showGrid, draftName:draft?.name || copy.newLocation, surfaceLabel:copy.grid, color:draft?.gridColor ?? 'blue',
    };
    const editor = canvas;
    untrack(() => editor?.update(config));
  });
</script>

<div class="space-y-3">
  <nav aria-label={copy.grid} class="flex flex-wrap items-center gap-1 text-sm text-muted-foreground">
    <button class="inline-flex items-center gap-1 hover:underline" onclick={() => openGrid(null)}><Layers class="size-4" />{copy.workspace}</button>
    {#each breadcrumbs as ancestor (ancestor.id)}
      <ChevronRight class="size-3" />
      <button class="hover:underline" onclick={() => openGrid(ancestor.id)}>{ancestor.name}</button>
    {/each}
  </nav>

  <div class="grid min-w-0 gap-3 xl:grid-cols-[minmax(0,1fr)_19rem]">
    <div class="min-w-0 space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 class="text-lg font-semibold">{current?.name ?? copy.grid}</h2>
        <div class="flex gap-2">
          {#if canEdit && canPlaceHere}
            <Button variant="outline" size="sm" disabled={busy || !!draft || placeOptions.length === 0} onclick={() => { picking = !picking; placeId = ''; }}>{copy.place}</Button>
          {/if}
          {#if canCreate && canPlaceHere}
            <Button size="sm" disabled={busy || !!draft} onclick={() => start()}><Plus class="size-4" />{copy.newLocation}</Button>
          {/if}
        </div>
      </div>
      {#if picking}
        <div class="space-y-2 rounded-md border bg-card p-3">
          <label for="grid-place-location" class="text-sm font-medium">{copy.choosePlace}</label>
          <Combobox id="grid-place-location" options={placeOptions} bind:value={placeId} placeholder={copy.choose} />
          <p class="text-xs text-muted-foreground">{copy.placeHint}</p>
          <div class="flex gap-2">
            <Button size="sm" disabled={!placeId} onclick={() => { const node = byId.get(placeId); if (node) start(node, 'place'); }}>{copy.draw}</Button>
            <Button variant="ghost" size="sm" onclick={() => picking = false}>{copy.cancel}</Button>
          </div>
        </div>
      {/if}
      {#if draft}
        <div class="flex flex-wrap items-end gap-3 rounded-md border bg-card p-3">
          <label class="min-w-32 flex-1 space-y-1 text-sm">
            <span>{copy.name}</span>
            <Input value={draft.name} maxlength={200} disabled={busy} oninput={(e) => { if (draft) draft = {...draft, name: e.currentTarget.value}; }} />
          </label>
          <div role="group" aria-label={copy.color} class="flex items-center gap-1 pb-1">
            {#each colors as color}
              <button type="button" title={copy[color]} aria-label={copy[color]} aria-pressed={draft.gridColor === color} disabled={busy} class="size-6 rounded border-2" style:background={palette[color].fill} style:border-color={draft.gridColor === color ? palette[color].ink : palette[color].edge} onclick={() => { if (draft) draft = {...draft, gridColor: color}; }}></button>
            {/each}
          </div>
          <Button size="sm" disabled={busy || conflict || !draft.name.trim()} onclick={save}>{busy ? copy.saving : draft.gridCells.length ? copy.save : copy.saveUnplaced}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onclick={cancel}>{copy.cancel}</Button>
        </div>
        {#if conflict}<p role="alert" class="text-sm">{copy.change} <button class="underline" onclick={restart}>{copy.restart}</button></p>{/if}
      {/if}
      {#if error}<p role="alert" class="text-sm text-destructive">{error}</p>{/if}
      {#if notice}<p role="status" class="text-sm text-muted-foreground">{notice}</p>{/if}

      <div class="overflow-hidden rounded-lg border">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b bg-card p-1.5">
          <div class="flex flex-wrap gap-1" role="group" aria-label={copy.grid}>
            {#each toolButtons as entry}
              <button type="button" aria-label={copy[entry.key]} title={copy[entry.key]} aria-pressed={tool === entry.key} disabled={toolDisabled(entry.key)} class="map-tool" onclick={() => setTool(entry.key)}><entry.icon class="size-4" /></button>
            {/each}
            {#if draft}
              <button class="map-tool" disabled={busy || !history.length} title={copy.undo} aria-label={copy.undo} onclick={() => undo()}><Undo2 class="size-4" /></button>
              <button class="map-tool" disabled={busy || !future.length} title={copy.redo} aria-label={copy.redo} onclick={() => undo(true)}><Redo2 class="size-4" /></button>
            {/if}
          </div>
          <div class="flex items-center gap-1">
            <button class="map-tool" title={copy.zoomOut} aria-label={copy.zoomOut} onclick={() => canvas?.zoomBy(0.8)}><Minus class="size-4" /></button>
            <span class="min-w-9 text-center font-mono text-xs">{percent}%</span>
            <button class="map-tool" title={copy.zoomIn} aria-label={copy.zoomIn} onclick={() => canvas?.zoomBy(1.25)}><Plus class="size-4" /></button>
            <button class="map-tool" title={copy.fit} aria-label={copy.fit} onclick={() => canvas?.fit()}><Maximize class="size-4" /></button>
            <button class="map-tool" title={copy.gridLines} aria-label={copy.gridLines} aria-pressed={showGrid} onclick={() => showGrid = !showGrid}><Grid2X2 class="size-4" /></button>
          </div>
        </div>
        <div class="relative h-[clamp(45rem,120vh,95rem)] bg-background">
          <div class="absolute inset-0 overflow-hidden" bind:this={host}></div>
          {#if !draft && !children.some(node => node.gridCells.length)}
            <div class="pointer-events-none absolute inset-0 grid place-content-center gap-1 px-6 text-center text-sm text-slate-600"><strong>{copy.emptyGrid}</strong><span>{copy.emptyHint}</span></div>
          {/if}
        </div>
        <footer class="flex justify-between gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
          <span>{draft ? copy.drawHint : tool === 'move' ? copy.moveHint : tool === 'pan' ? copy.panHint : copy.hint}</span>
          <span class="inline-flex items-center gap-1 whitespace-nowrap font-mono"><Crosshair class="size-3" />{coordinate}</span>
        </footer>
      </div>

      <div class="space-y-2 rounded-lg border p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-sm font-semibold">{copy.children}</h3>
          <label class="flex items-center gap-2 rounded border px-2"><Search class="size-4 text-muted-foreground" /><input type="search" aria-label={copy.search} placeholder={copy.search} bind:value={search} class="max-w-48 bg-transparent py-1 text-sm" /></label>
        </div>
        <ul class="max-h-56 divide-y overflow-y-auto">
          {#each listed as node (node.id)}
            <li class="flex items-center gap-2 py-1">
              <button class="flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-1 text-left text-sm hover:bg-muted" onclick={() => inspect(node)}>
                <span class="size-2.5 shrink-0 rounded-sm" style:background={palette[node.gridColor]?.edge}></span>
                <span class="break-words">{search.trim() ? paths.get(node.id) : node.name}</span>
              </button>
              {#if node.archivedAt || !node.gridCells.length}<span class="text-xs text-muted-foreground">{node.archivedAt ? copy.archived : copy.unplaced}</span>{/if}
              <button class="map-tool" aria-label={copy.open + ' · ' + node.name} title={copy.open} onclick={() => openGrid(node.id)}><ChevronRight class="size-4" /></button>
            </li>
          {:else}
            <li class="py-2 text-sm text-muted-foreground">{search.trim() ? copy.noMatches : copy.empty}</li>
          {/each}
        </ul>
      </div>
    </div>

    <aside aria-label={copy.details} class="h-fit min-w-0 space-y-4 rounded-lg border bg-card p-4">
      {#if inspected}
        <div class="space-y-1">
          <h3 class="break-words text-lg font-semibold">{inspected.name}</h3>
          <p class="break-words text-xs text-muted-foreground">{paths.get(inspected.id)}</p>
        </div>
        <dl class="grid grid-cols-2 gap-2 text-sm"><div><dt class="text-muted-foreground">{copy.cells}</dt><dd>{inspected.gridCells.length}</dd></div><div><dt class="text-muted-foreground">{copy.nested}</dt><dd>{locations.filter(n => n.parentId === inspected.id).length}</dd></div></dl>
        <div class="flex flex-wrap gap-2">
          {#if currentId !== inspected.id}<Button size="sm" variant="outline" onclick={() => openGrid(inspected!.id)}><ExternalLink class="size-4" />{copy.open}</Button>{/if}
          {#if canEdit && !inspected.archivedAt && !byId.get(inspected.parentId ?? '')?.archivedAt}
            <Button size="sm" variant="outline" disabled={busy || !!draft} onclick={() => start(inspected, 'edit')}><Pencil class="size-4" />{copy.edit}</Button>
          {/if}
        </div>
        {#key inspected.id}<LocationVariants locationId={inspected.id} {locations} {canAssign} />{/key}
      {:else}
        <h3 class="text-sm font-semibold">{copy.details}</h3><p class="text-sm text-muted-foreground">{copy.selectHint}</p>
      {/if}
    </aside>
  </div>
</div>

<style>
  .map-tool { display: inline-grid; width: 2rem; height: 2rem; place-items: center; border-radius: .3rem; }
  .map-tool:hover { background: var(--muted); }
  .map-tool[aria-pressed="true"] { background: var(--accent); color: var(--primary); box-shadow: inset 0 0 0 1px var(--border); }
  .map-tool:disabled { opacity: .4; }
</style>
