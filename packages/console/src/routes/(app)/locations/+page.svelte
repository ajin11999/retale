<script lang="ts">
  import NumericInput from "$lib/components/ui/numeric-input.svelte";
  import { CachePolicy, graphql } from "$houdini";
  import { page } from "$app/state";
  import { goto } from "$app/navigation";
  import LocationGrid from "$lib/components/locations/LocationGrid.svelte";
  import { Archive, ArchiveRestore, Boxes, List, Map as MapIcon, Pencil, Trash2 } from "@lucide/svelte";
  import IconButton from "$lib/components/ui/icon-button.svelte";
  import type { Viewer } from "../+layout.server";
  import Badge from "$lib/components/ui/badge.svelte";
  import Button from "$lib/components/ui/button.svelte";
  import Combobox from "$lib/components/ui/combobox.svelte";
  import Input from "$lib/components/ui/input.svelte";
  import Pagination from "$lib/components/ui/pagination.svelte";
  import Textarea from "$lib/components/ui/textarea.svelte";
  import { matchesTokens, searchTokens } from "$lib/utils";
  import { t } from "$lib/i18n";
  import type { PageData } from "./$types";

  // Query document — Houdini scans this for codegen. The live store is
  // supplied by +page.ts through `data` (route-store wiring is unavailable).
  graphql(`
    query LocationList {
      locations(includeArchived: true) {
        id
        name
        parentId
        code
        notes
        sortOrder
        archivedAt
        gridCells
        gridColor
        gridRevision
      }
    }
  `);

  const CreateLocation = graphql(`
    mutation ConsoleCreateLocation(
      $name: String!
      $parentId: ID
      $code: String
      $notes: String
      $sortOrder: Int
      $gridCells: [[Int!]!]
      $gridColor: String
    ) {
      createLocation(
        name: $name
        parentId: $parentId
        code: $code
        notes: $notes
        sortOrder: $sortOrder
        gridCells: $gridCells
        gridColor: $gridColor
      ) {
        id
      }
    }
  `);

  const UpdateLocation = graphql(`
    mutation ConsoleUpdateLocation(
      $id: ID!
      $name: String
      $parentId: ID
      $code: String
      $notes: String
      $sortOrder: Int
      $gridCells: [[Int!]!]
      $gridColor: String
      $expectedGridRevision: Int
    ) {
      updateLocation(
        id: $id
        name: $name
        parentId: $parentId
        code: $code
        notes: $notes
        sortOrder: $sortOrder
        gridCells: $gridCells
        gridColor: $gridColor
        expectedGridRevision: $expectedGridRevision
      ) {
        id
        name
        parentId
        code
        notes
        sortOrder
        gridCells
        gridColor
        gridRevision
      }
    }
  `);

  const SetLocationArchived = graphql(`
    mutation ConsoleSetLocationArchived($id: ID!, $archived: Boolean!) {
      setLocationArchived(id: $id, archived: $archived) {
        id
        archivedAt
      }
    }
  `);

  const HardDeleteLocation = graphql(`
    mutation ConsoleHardDeleteLocation($id: ID!) {
      hardDeleteLocation(id: $id)
    }
  `);

  let { data }: { data: PageData } = $props();
  const LocationList = $derived(data.LocationList);
  const locations = $derived($LocationList.data?.locations ?? []);

  // ---- Viewer permissions --------------------------------------------------
  const viewer = $derived(page.data.user as Viewer | undefined);
  const has = (key: string) => !!viewer && viewer.permissions.includes(key);
  const canCreate = $derived(has("location.create"));
  const canEdit = $derived(has("location.edit"));
  const canArchive = $derived(has("location.archive"));
  const canHardDelete = $derived(has("location.hard_delete"));
  const canViewStock = $derived(has("stock.adjust"));

  const mapView = $derived(page.url.searchParams.get("view") === "map");
  const canAssign = $derived(has("product.edit"));
  let needsRefresh = $state(false);
  async function refreshMap() {
    try {
      const result = await LocationList.fetch({ policy: CachePolicy.NetworkOnly });
      needsRefresh = !!result.errors?.length;
    } catch {
      needsRefresh = true;
    }
  }

  async function saveMapLocation(input: {
    id?: string; name?: string; parentId: string | null;
    gridColor: string; gridCells: number[][]; expectedGridRevision?: number;
  }): Promise<string> {
    const { id, expectedGridRevision, ...placement } = input;
    const result = id
      ? await UpdateLocation.mutate({ id, ...placement, expectedGridRevision })
      : await CreateLocation.mutate({ ...placement, name: placement.name ?? "" });
    if (result.errors?.length) {
      if (id) await refreshMap();
      throw new Error(result.errors[0].message);
    }
    const row = result.data && ("updateLocation" in result.data ? result.data.updateLocation : result.data.createLocation);
    if (!row) throw new Error(t("locations.noSaveResult"));
    // A committed create must never be retried as a new location if the subsequent read fails.
    await refreshMap();
    return row.id;
  }

  // ---- Hierarchy ordering --------------------------------------------------
  // Flatten the self-referential forest into a depth-tagged, parent-before-
  // child list so the table can indent rows.
  interface Node {
    id: string;
    name: string;
    parentId: string | null;
    code: string | null;
    notes: string | null;
    sortOrder: number;
    archived: boolean;
    depth: number;
  }

  const tree = $derived.by<Node[]>(() => {
    const children = new Map<string | null, typeof locations>();
    for (const l of locations) {
      const key = l.parentId ?? null;
      const list = children.get(key) ?? [];
      list.push(l);
      children.set(key, list);
    }
    for (const list of children.values()) {
      list.sort(
        (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
      );
    }
    const out: Node[] = [];
    const walk = (parentId: string | null, depth: number) => {
      for (const l of children.get(parentId) ?? []) {
        out.push({
          id: l.id,
          name: l.name,
          parentId: l.parentId ?? null,
          code: l.code ?? null,
          notes: l.notes ?? null,
          sortOrder: l.sortOrder,
          archived: l.archivedAt != null,
          depth,
        });
        walk(l.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  });

  // ---- Search --------------------------------------------------------------
  // Match by name or code; keep each match's ancestors so the tree still reads.
  let search = $state("");
  const visibleTree = $derived.by<Node[]>(() => {
    const tokens = searchTokens(search.trim());
    if (!tokens.length) return tree;
    const byId = new Map(tree.map((n) => [n.id, n]));
    const visible = new Set<string>();
    for (const n of tree) {
      if (!matchesTokens(tokens, n.name, n.code)) continue;
      let cur: Node | undefined = n;
      while (cur && !visible.has(cur.id)) {
        visible.add(cur.id);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
    }
    return tree.filter((n) => visible.has(n.id));
  });

  let pageNumber = $state(1);
  const pageSize = 50;
  $effect(() => {
    search;
    pageNumber = 1;
  });
  const paginatedTree = $derived(visibleTree.slice((pageNumber - 1) * pageSize, pageNumber * pageSize));

  // ---- Editor --------------------------------------------------------------
  interface LocationDraft {
    id: string | null; // null → a new location
    name: string;
    parentId: string;
    code: string;
    notes: string;
    sortOrder: number;
  }

  let draft = $state<LocationDraft | null>(null);
  let busy = $state(false);
  let feedback = $state<{ ok: boolean; text: string } | null>(null);

  // Parent options for a draft — a location cannot be its own descendant.
  const parentOptions = $derived.by(() => {
    if (!draft || !draft.id) return tree;
    const id = draft.id;
    const banned = new Set<string>([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const n of tree) {
        if (n.parentId && banned.has(n.parentId) && !banned.has(n.id)) {
          banned.add(n.id);
          grew = true;
        }
      }
    }
    return tree.filter((n) => !banned.has(n.id));
  });

  // Full ancestry path per node ("Warehouse › Aisle 3 › Bin A"), so the parent
  // Combobox shows hierarchy context in a flat, searchable list. `tree` is
  // parent-before-child, so each node's parent path is already computed.
  const pathById = $derived.by(() => {
    const m = new Map<string, string>();
    for (const n of tree) {
      const parentPath = n.parentId ? m.get(n.parentId) : undefined;
      m.set(n.id, parentPath ? `${parentPath} › ${n.name}` : n.name);
    }
    return m;
  });

  // { value, label } parent options: a leading "Top level" row, then each
  // allowed parent (descendants of the edited node are excluded) by full path.
  const parentComboOptions = $derived([
    { value: "", label: t("categories.topLevel") },
    ...parentOptions.map((n) => ({
      value: n.id,
      label: pathById.get(n.id) ?? n.name,
    })),
  ]);

  function newLocation() {
    draft = {
      id: null,
      name: "",
      parentId: "",
      code: "",
      notes: "",
      sortOrder: 0,
    };
  }

  function editLocation(n: Node) {
    draft = {
      id: n.id,
      name: n.name,
      parentId: n.parentId ?? "",
      code: n.code ?? "",
      notes: n.notes ?? "",
      sortOrder: n.sortOrder,
    };
  }

  /** Run a mutation, surfacing the first GraphQL error as feedback. */
  async function run(
    label: string,
    fn: () => Promise<{ errors?: readonly { message: string }[] | null }>,
  ): Promise<boolean> {
    busy = true;
    feedback = null;
    try {
      const res = await fn();
      if (res.errors?.length) {
        feedback = { ok: false, text: res.errors[0].message };
        return false;
      }
      feedback = { ok: true, text: t("common.saved", { label }) };
      return true;
    } catch (e) {
      feedback = { ok: false, text: e instanceof Error ? e.message : String(e) };
      return false;
    } finally {
      busy = false;
    }
  }

  async function saveLocation() {
    const d = draft;
    if (!d || !d.name.trim()) return;
    const ok = await run(t("products.location"), () =>
      d.id
        ? UpdateLocation.mutate({
            id: d.id,
            name: d.name.trim(),
            parentId: d.parentId || null,
            code: d.code.trim() || null,
            notes: d.notes.trim() || null,
            sortOrder: d.sortOrder,
          })
        : CreateLocation.mutate({
            name: d.name.trim(),
            parentId: d.parentId || null,
            code: d.code.trim() || null,
            notes: d.notes.trim() || null,
            sortOrder: d.sortOrder,
          }),
    );
    if (ok) {
      draft = null;
      await LocationList.fetch({ policy: CachePolicy.NetworkOnly });
    }
  }

  async function toggleArchived(n: Node) {
    const ok = await run(t("products.location"), () =>
      SetLocationArchived.mutate({ id: n.id, archived: !n.archived }),
    );
    if (ok) await LocationList.fetch({ policy: CachePolicy.NetworkOnly });
  }

  async function hardDelete(n: Node) {
    if (!confirm(t("locations.confirmDelete", { name: n.name })))
      return;
    const ok = await run(t("products.location"), () =>
      HardDeleteLocation.mutate({ id: n.id }),
    );
    if (ok) {
      if (draft?.id === n.id) draft = null;
      await LocationList.fetch({ policy: CachePolicy.NetworkOnly });
    }
  }
</script>

<svelte:head><title>{t("locations.pageTitle")}</title></svelte:head>

<div class="space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div class="flex items-center gap-4">
      <h1 class="text-xl font-semibold">{t("locations.title")}</h1>
      <nav class="inline-flex gap-1 rounded-md border bg-muted/40 p-1" aria-label={t("locations.title")}>
        <a href="?view=list" aria-current={!mapView ? "page" : undefined} class="inline-flex items-center gap-1.5 rounded px-2 py-1 text-sm" class:bg-background={!mapView} class:shadow-sm={!mapView}><List class="size-4" />{t("locations.listView")}</a>
        <a href="?view=map" aria-current={mapView ? "page" : undefined} class="inline-flex items-center gap-1.5 rounded px-2 py-1 text-sm" class:bg-background={mapView} class:shadow-sm={mapView}><MapIcon class="size-4" />{t("locations.mapView")}</a>
      </nav>
    </div>
    {#if !mapView}
    <div class="flex items-center gap-2">
      <div class="w-64">
        <Input
          type="search"
          placeholder={t("locations.searchLocations")}
          bind:value={search}
        />
      </div>
      <Button size="sm" disabled={busy || !canCreate} onclick={newLocation}>
        {t("locations.newLocation")}
      </Button>
    </div>
    {/if}
  </div>

  {#if mapView}
    {#if needsRefresh}
      <div class="flex items-center gap-3 rounded-md border p-2 text-sm" role="status">
        {t("locations.refreshFailed")} <Button size="sm" variant="outline" onclick={refreshMap}>{t("locations.retry")}</Button>
      </div>
    {/if}
    {#if $LocationList.errors?.length && !$LocationList.data}
      <p class="text-sm text-destructive" role="alert">{$LocationList.errors[0].message}</p>
      <Button size="sm" variant="outline" onclick={refreshMap}>{t("locations.retry")}</Button>
    {:else}
      <LocationGrid {locations} {canCreate} {canEdit} {canAssign} saveLocation={saveMapLocation} />
    {/if}
  {:else}
  {#if feedback}
    <p class="text-sm {feedback.ok ? 'text-emerald-700' : 'text-destructive'}">
      {feedback.text}
    </p>
  {/if}

  {#if !canEdit}
    <p
      class="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800"
    >
      {t("locations.readOnlyNotice")}
    </p>
  {/if}

  {#if draft}
    <div class="space-y-3 rounded-lg border bg-card p-5">
      <h2 class="text-sm font-semibold">
        {draft.id ? t("locations.editLocation") : t("locations.newLocation")}
      </h2>
      <div class="grid grid-cols-2 gap-4">
        <label class="space-y-1">
          <span class="text-sm font-medium">{t("common.name")}</span>
          <Input bind:value={draft.name} disabled={!canEdit} />
        </label>
        <label class="space-y-1">
          <span class="text-sm font-medium">{t("categories.parent")}</span>
          <Combobox
            options={parentComboOptions}
            bind:value={draft.parentId}
            placeholder={t("locations.searchParent")}
            disabled={!canEdit}
          />
        </label>
        <label class="space-y-1">
          <span class="text-sm font-medium">{t("locations.code")}</span>
          <Input bind:value={draft.code} disabled={!canEdit} />
        </label>
        <label class="space-y-1">
          <span class="text-sm font-medium">{t("locations.sortOrder")}</span>
          <NumericInput
            bind:value={draft.sortOrder}
            disabled={!canEdit}
          />
        </label>
      </div>
      <label class="space-y-1">
        <span class="text-sm font-medium">{t("common.notes")}</span>
        <Textarea
          bind:value={draft.notes}
          disabled={!canEdit}
          class="h-20 resize-none"
        />
      </label>
      <div class="flex justify-end gap-2">
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onclick={() => (draft = null)}>{t("common.cancel")}</Button
        >
        <Button
          size="sm"
          disabled={busy || !canEdit || !draft.name.trim()}
          onclick={saveLocation}
        >
          {draft.id ? t("locations.saveLocation") : t("locations.createLocation")}
        </Button>
      </div>
    </div>
  {/if}

  {#if $LocationList.fetching && locations.length === 0}
    <p class="text-sm text-muted-foreground">{t("common.loading")}</p>
  {:else if $LocationList.errors?.length}
    <p class="text-sm text-destructive">{$LocationList.errors[0].message}</p>
  {:else}
    <div class="overflow-hidden rounded-lg border bg-card">
      <table class="w-full text-sm">
        <thead class="border-b bg-muted/50 text-left text-muted-foreground">
          <tr>
            <th class="px-4 py-2 font-medium">{t("nav.locations")}</th>
            <th class="px-4 py-2 font-medium">{t("locations.code")}</th>
            <th class="px-4 py-2 font-medium">{t("common.status")}</th>
            <th class="px-4 py-2"></th>
          </tr>
        </thead>
        <tbody>
          {#each paginatedTree as n (n.id)}
            <tr class="border-b last:border-0 hover:bg-muted/40">
              <td class="px-4 py-2">
                <span style:padding-left={`${n.depth * 1.25}rem`}>
                  {n.depth > 0 ? "└ " : ""}<span class="font-medium"
                    >{n.name}</span
                  >
                </span>
              </td>
              <td class="px-4 py-2 font-mono text-xs text-muted-foreground">
                {n.code ?? "—"}
              </td>
              <td class="px-4 py-2">
                <Badge
                  class={n.archived
                    ? "bg-muted text-muted-foreground"
                    : "bg-emerald-100 text-emerald-700"}
                >
                  {n.archived ? t("common.archived") : t("common.active")}
                </Badge>
              </td>
              <td class="px-4 py-2 text-right whitespace-nowrap">
                <span class="inline-flex items-center gap-0.5">
                  {#if canViewStock}
                    <IconButton
                      icon={Boxes}
                      label={t("products.stock")}
                      disabled={busy}
                      onclick={() => goto(`/stock?location=${n.id}`)}
                    />
                  {/if}
                  <IconButton
                    icon={Pencil}
                    label={t("common.edit")}
                    variant="primary"
                    disabled={busy || !canEdit}
                    onclick={() => editLocation(n)}
                  />
                  <IconButton
                    icon={n.archived ? ArchiveRestore : Archive}
                    label={n.archived ? t("addresses.restore") : t("addresses.archive")}
                    disabled={busy || !canArchive}
                    onclick={() => toggleArchived(n)}
                  />
                  {#if canHardDelete}
                    <IconButton
                      icon={Trash2}
                      label={t("common.delete")}
                      variant="destructive"
                      disabled={busy}
                      onclick={() => hardDelete(n)}
                    />
                  {/if}
                </span>
              </td>
            </tr>
          {/each}
          {#if visibleTree.length === 0}
            <tr>
              <td colspan="4" class="px-4 py-10 text-center text-muted-foreground">
                {search.trim() ? t("locations.noMatch") : t("locations.noLocations")}
              </td>
            </tr>
          {/if}
        </tbody>
      </table>
    </div>
    <div class="mt-2 flex items-center justify-between">
      <p class="text-sm text-muted-foreground">
        {t("locations.locationCount", { count: visibleTree.length })}
      </p>
      <Pagination bind:page={pageNumber} {pageSize} totalItems={visibleTree.length} />
    </div>
  {/if}
  {/if}
</div>
