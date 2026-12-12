<script lang="ts">
  import { CachePolicy, graphql, PurchasingGuidanceMatchesStore, type PurchasingGuidanceMatches$result } from "$houdini";
  import { t } from "$lib/i18n";
  import Evidence from "./purchasing-guidance-evidence.svelte";

  graphql(`
    query PurchasingGuidanceMatches($variantIds: [ID!]!, $vendorId: ID) {
      purchasingGuidanceForVariants(variantIds: $variantIds, vendorId: $vendorId) {
        variantIds
        guidance {
          id productId productName vendorId vendorName status scope sourceType source reportedOn notes
          variants { sku label }
        }
      }
    }
  `);

  let { variantIds, vendorId = null, vendorByVariant }: {
    variantIds: readonly (string | null | undefined)[];
    vendorId?: string | null;
    vendorByVariant?: Record<string, string | null>;
  } = $props();
  const key = $derived(JSON.stringify([vendorId || null, [...new Set(variantIds.filter(Boolean) as string[])].sort()]));
  type Match = PurchasingGuidanceMatches$result["purchasingGuidanceForVariants"][number];
  let loaded = $state<{ key: string; matches: Match[]; failed: boolean }>();

  $effect(() => {
    const current = key;
    const [vendor, ids] = JSON.parse(current) as [string | null, string[]];
    if (!ids.length) return;
    let active = true;
    const batches: Promise<Match[]>[] = [];
    for (let start = 0; start < ids.length; start += 250) {
      batches.push(new PurchasingGuidanceMatchesStore().fetch({
        variables: { variantIds: ids.slice(start, start + 250), vendorId: vendor },
        policy: CachePolicy.NetworkOnly,
      }).then(result => {
        if (result.errors?.length || !result.data) throw new Error("Unable to load warnings");
        return [...result.data.purchasingGuidanceForVariants];
      }));
    }
    void Promise.all(batches).then(results => {
      const grouped = new Map<string, Match>();
      for (const match of results.flat()) {
        const existing = grouped.get(match.guidance.id);
        grouped.set(match.guidance.id, existing
          ? { ...match, variantIds: [...existing.variantIds, ...match.variantIds] }
          : match);
      }
      if (active) loaded = { key: current, matches: [...grouped.values()], failed: false };
    }, () => {
      if (active) loaded = { key: current, matches: [], failed: true };
    });
    return () => { active = false; };
  });

  const matches = $derived(loaded?.key === key ? loaded.matches.filter(({ guidance, variantIds }) =>
    !guidance.vendorId || variantIds.some(id => !vendorByVariant?.[id] || vendorByVariant[id] === guidance.vendorId)
  ) : []);
</script>

{#if matches.length}
  <aside class="space-y-2 rounded-md border border-amber-500/50 bg-amber-500/5 p-3 text-sm" aria-label={t("purchasingGuidance.title")}>
    <h3 class="font-semibold">{t("purchasingGuidance.title")}</h3>
    {#each matches as { guidance } (guidance.id)}
      <Evidence {guidance} productLink />
    {/each}
  </aside>
{:else if loaded?.key === key && loaded.failed}
  <p class="text-sm text-muted-foreground" role="status">{t("purchasingGuidance.loadFailed")}</p>
{/if}
