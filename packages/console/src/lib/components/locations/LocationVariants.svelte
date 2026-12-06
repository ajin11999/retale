<script lang="ts">
  import { CachePolicy, ConsoleLocationVariantRowsStore, graphql } from "$houdini";
  import { Package, Plus, Search, X } from "@lucide/svelte";
  import Button from "$lib/components/ui/button.svelte";
  import { treePathMap, type TreePathNode } from "$lib/utils";
  import { t } from "$lib/i18n";

  graphql(`
    query ConsoleLocationVariantRows($locationId: ID, $search: String, $limit: Int!, $offset: Int!) {
      locationVariantOptions(locationId: $locationId, search: $search, limit: $limit, offset: $offset) {
        id productName label sku preferredLocationId
      }
    }
  `);
  const setPreference = graphql(`
    mutation ConsoleSetPreferredLocation($id: ID!, $locationId: ID) {
      updateVariant(id: $id, preferredLocationId: $locationId) { id preferredLocationId }
    }
  `);

  let { locationId, locations, canAssign }: {
    locationId: string;
    locations: readonly (TreePathNode & { archivedAt: string | null })[];
    canAssign: boolean;
  } = $props();

  type VariantRow = { id: string; productName: string; label: string | null; sku: string; preferredLocationId: string | null };
  const paths = $derived(treePathMap(locations));
  const archived = $derived(locations.some(n => n.id === locationId && n.archivedAt));
  const pageSize = 12;
  let picking = $state(false);
  let search = $state("");
  let offset = $state(0);
  let revision = $state(0);
  let rows = $state.raw<readonly VariantRow[]>([]);
  let hasNext = $state(false);
  let loading = $state(true);
  let saving = $state(false);
  let loadError = $state("");
  let saveError = $state("");

  $effect(() => {
    const variables = { locationId: picking ? null : locationId, search: picking ? search.trim() : null, limit: pageSize + 1, offset };
    revision;
    let current = true;
    loading = true;
    loadError = "";
    const timer = setTimeout(async () => {
      try {
        const response = await new ConsoleLocationVariantRowsStore().fetch({ variables, policy: CachePolicy.NetworkOnly });
        if (response.errors?.length) throw new Error(response.errors[0].message);
        if (!current) return;
        const result = response.data?.locationVariantOptions ?? [];
        if (!result.length && variables.offset > 0) { offset = Math.max(0, variables.offset - pageSize); return; }
        rows = result.slice(0, pageSize);
        hasNext = result.length > pageSize;
      } catch (e) {
        if (current) loadError = e instanceof Error ? e.message : String(e);
      } finally {
        if (current) loading = false;
      }
    }, picking && search.trim() ? 180 : 0);
    return () => { current = false; clearTimeout(timer); };
  });

  function pick(active: boolean) {
    picking = active;
    search = "";
    offset = 0;
    saveError = "";
  }

  async function assign(variant: VariantRow, target: string | null) {
    if (!canAssign || saving || (target && archived)) return;
    saving = true;
    saveError = "";
    try {
      const result = await setPreference.mutate({ id: variant.id, locationId: target });
      if (result.errors?.length) throw new Error(result.errors[0].message);
      if (target) pick(false);
      revision++;
    } catch (e) {
      saveError = e instanceof Error ? e.message : String(e);
    } finally {
      saving = false;
    }
  }
</script>

<section aria-label={t("locations.preferredVariants")} class="space-y-3 border-t pt-4">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <h3 class="text-sm font-semibold">{picking ? t("locations.assignVariant") : t("locations.preferredVariants")}</h3>
    {#if picking}
      <Button size="sm" variant="ghost" disabled={saving} onclick={() => pick(false)}>{t("common.cancel")}</Button>
    {:else if canAssign && !archived}
      <Button size="sm" variant="outline" onclick={() => pick(true)}><Plus class="size-3.5" />{t("locations.assignVariant")}</Button>
    {/if}
  </div>
  {#if picking}
    <label class="flex items-center gap-2 rounded-md border bg-background px-2">
      <Search class="size-4 shrink-0 text-muted-foreground" />
      <input type="search" class="w-full min-w-0 bg-transparent py-2 text-sm" aria-label={t("locations.findVariant")} placeholder={t("locations.findVariant")} bind:value={search} oninput={() => { offset = 0; }} />
    </label>
  {/if}
  {#if saveError}<p role="alert" class="text-sm text-destructive">{saveError}</p>{/if}
  {#if loading}
    <p class="text-sm text-muted-foreground" role="status">{t("common.loading")}</p>
  {:else if loadError}
    <p role="alert" class="text-sm text-destructive">{loadError}</p>
    <Button size="sm" variant="outline" onclick={() => revision++}>{t("locations.retry")}</Button>
  {:else}
    <ul class="divide-y">
      {#each rows as variant (variant.id)}
        <li class="flex min-w-0 items-start gap-2 py-2">
          <Package class="mt-1 size-4 shrink-0 text-muted-foreground" />
          <div class="min-w-0 flex-1">
            <p class="break-words text-sm font-medium">{variant.productName}{variant.label ? ' · ' + variant.label : ''}</p>
            <p class="break-all font-mono text-xs text-muted-foreground">{variant.sku}</p>
            {#if picking}
              <p class="mt-1 text-xs text-muted-foreground">{paths.get(variant.preferredLocationId ?? "") ?? t("locations.unassigned")}</p>
              <Button class="mt-1" size="sm" variant="outline" disabled={saving || archived || variant.preferredLocationId === locationId} onclick={() => assign(variant, locationId)}>
                {variant.preferredLocationId === locationId ? t("locations.assignedHere") : t("locations.assignHere")}
              </Button>
            {/if}
          </div>
          {#if !picking && canAssign}
            <button class="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground" disabled={saving} title={t("locations.clearPreference", { sku: variant.sku })} aria-label={t("locations.clearPreference", { sku: variant.sku })} onclick={() => assign(variant, null)}><X class="size-4" /></button>
          {/if}
        </li>
      {:else}
        <li class="text-sm text-muted-foreground">{picking ? t("locations.noVariantMatches") : t("locations.noPreferredVariants")}</li>
      {/each}
    </ul>
    {#if offset || hasNext}
      <div class="flex items-center justify-between gap-2">
        <Button size="sm" variant="outline" disabled={saving || offset === 0} onclick={() => offset -= pageSize}>{t("common.previous")}</Button>
        <Button size="sm" variant="outline" disabled={saving || !hasNext} onclick={() => offset += pageSize}>{t("common.next")}</Button>
      </div>
    {/if}
  {/if}
</section>
