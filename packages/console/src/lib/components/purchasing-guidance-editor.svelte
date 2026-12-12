<script lang="ts">
  import { CachePolicy, graphql, PurchasingGuidanceHistoryStore, type PurchasingGuidanceHistory$result } from "$houdini";
  import { t } from "$lib/i18n";
  import Button from "$lib/components/ui/button.svelte";
  import Combobox from "$lib/components/ui/combobox.svelte";
  import Input from "$lib/components/ui/input.svelte";
  import Select from "$lib/components/ui/select.svelte";
  import Textarea from "$lib/components/ui/textarea.svelte";
  import Evidence from "./purchasing-guidance-evidence.svelte";

  graphql(`
    query PurchasingGuidanceHistory($productId: ID!, $canManage: Boolean!) {
      productPurchasingGuidance(productId: $productId, includeRetired: true) {
        id productId productName vendorId vendorName scope status sourceType source reportedOn notes retiredAt supersedesId
        variants { id variantId sku label }
      }
      purchasingGuidanceSuppliers @include(if: $canManage) { id name }
    }
  `);
  const SaveGuidance = graphql(`
    mutation ConsoleSavePurchasingGuidance($input: PurchasingGuidanceInput!) {
      savePurchasingGuidance(input: $input) { id }
    }
  `);
  const RetireGuidance = graphql(`
    mutation ConsoleRetirePurchasingGuidance($id: ID!) {
      retirePurchasingGuidance(id: $id)
    }
  `);

  let { productId, variants, canManage }: {
    productId: string;
    variants: readonly { id: string; sku: string; label: string | null }[];
    canManage: boolean;
  } = $props();
  const history = new PurchasingGuidanceHistoryStore();
  const statuses = ["unavailable", "backordered", "discontinued", "source_alternative"] as const;
  const sources = ["supplier_report", "manufacturer_notice", "buyer_observation"] as const;
  type Record = PurchasingGuidanceHistory$result["productPurchasingGuidance"][number];
  type Form = {
    replacesId: string | null;
    scope: "product" | "variants";
    variantIds: string[];
    vendorId: string;
    status: typeof statuses[number];
    sourceType: typeof sources[number];
    source: string;
    reportedOn: string;
    notes: string;
  };
  let form = $state<Form | null>(null);
  let showHistory = $state(false);
  let busy = $state(false);
  let feedback = $state("");
  const rows = $derived($history.data?.productPurchasingGuidance ?? []);
  const displayed = $derived(rows.filter(row => showHistory || !row.retiredAt));
  const suppliers = $derived([
    { value: "", label: t("purchasingGuidance.allSuppliers") },
    ...($history.data?.purchasingGuidanceSuppliers ?? []).map(v => ({ value: v.id, label: v.name })),
  ]);

  const reload = () => history.fetch({ variables: { productId, canManage }, policy: CachePolicy.NetworkOnly });
  $effect(() => { void reload().catch(() => { feedback = t("purchasingGuidance.loadFailed"); }); });

  function edit(row?: Record) {
    feedback = "";
    form = {
      replacesId: row?.id ?? null,
      scope: row?.scope ?? "product",
      variantIds: variants.filter(v => row?.variants.some(target => target.variantId === v.id)).map(v => v.id),
      vendorId: row?.vendorId ?? (row?.vendorName ? "missing" : ""),
      status: row?.status ?? "source_alternative",
      sourceType: row?.sourceType ?? "supplier_report",
      source: row?.source ?? "",
      reportedOn: row?.reportedOn ?? new Intl.DateTimeFormat("sv-SE", {
        timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit",
      }).format(new Date()),
      notes: row?.notes ?? "",
    };
  }

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (!form || busy) return;
    const { scope, variantIds, vendorId, ...input } = form;
    if ((scope === "variants" && !variantIds.length) || vendorId === "missing") return;
    busy = true;
    feedback = "";
    try {
      const result = await SaveGuidance.mutate({ input: {
        ...input, productId, variantIds: scope === "variants" ? variantIds : [], vendorId: vendorId || null,
      } });
      if (result.errors?.length) throw new Error(result.errors[0].message);
      form = null;
      await reload();
    } catch (error) {
      feedback = error instanceof Error ? error.message : t("purchasingGuidance.saveFailed");
    } finally {
      busy = false;
    }
  }

  async function retire(id: string) {
    if (!confirm(t("purchasingGuidance.confirmRetire"))) return;
    busy = true;
    feedback = "";
    try {
      const result = await RetireGuidance.mutate({ id });
      if (result.errors?.length) throw new Error(result.errors[0].message);
      if (form?.replacesId === id) form = null;
      await reload();
    } catch (error) {
      feedback = error instanceof Error ? error.message : t("purchasingGuidance.saveFailed");
    } finally {
      busy = false;
    }
  }
</script>

<section id="purchasing-guidance" class="space-y-3 rounded-lg border bg-card p-4">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <h2 class="font-semibold">{t("purchasingGuidance.title")}</h2>
    <div class="flex items-center gap-3 text-sm">
      {#if rows.some(row => row.retiredAt)}
        <label class="flex items-center gap-2"><input type="checkbox" bind:checked={showHistory} />{t("purchasingGuidance.showHistory")}</label>
      {/if}
      {#if canManage}
        <Button size="sm" variant="outline" disabled={busy || !!form} onclick={() => edit()}>{t("purchasingGuidance.add")}</Button>
      {/if}
    </div>
  </div>
  {#if feedback || $history.errors?.length}
    <p role="alert" class="text-sm text-destructive">{feedback || $history.errors?.[0]?.message}</p>
  {/if}

  {#if form}
    <form class="space-y-3 rounded-md border p-3" onsubmit={save}>
      <div class="grid gap-3 sm:grid-cols-2">
        <label class="space-y-1 text-sm">
          <span>{t("purchasingGuidance.affected")}</span>
          <Select bind:value={form.scope}>
            <option value="product">{t("purchasingGuidance.allVariants")}</option>
            <option value="variants">{t("purchasingGuidance.selectedVariants")}</option>
          </Select>
        </label>
        <div class="space-y-1 text-sm">
          <label for="guidance-supplier">{t("common.vendor")}</label>
          <Combobox id="guidance-supplier" options={suppliers} bind:value={form.vendorId} placeholder={t("purchasingGuidance.selectSupplier")} />
        </div>
        {#if form.scope === "variants"}
          <fieldset class="max-h-44 space-y-1 overflow-auto rounded border p-2 text-sm sm:col-span-2">
            <legend>{t("purchasingGuidance.selectedVariants")}</legend>
            {#each variants as variant (variant.id)}
              <label class="flex items-start gap-2"><input type="checkbox" value={variant.id} bind:group={form.variantIds} />{variant.sku} {variant.label ?? ""}</label>
            {/each}
          </fieldset>
        {/if}
        <label class="space-y-1 text-sm">
          <span>{t("common.status")}</span>
          <Select bind:value={form.status}>{#each statuses as status}<option value={status}>{t(`purchasingGuidance.status.${status}`)}</option>{/each}</Select>
        </label>
        <label class="space-y-1 text-sm">
          <span>{t("purchasingGuidance.sourceType")}</span>
          <Select bind:value={form.sourceType}>{#each sources as source}<option value={source}>{t(`purchasingGuidance.sourceType.${source}`)}</option>{/each}</Select>
        </label>
        <label class="space-y-1 text-sm">
          <span>{t("purchasingGuidance.source")}</span>
          <Input bind:value={form.source} maxlength={300} required />
        </label>
        <label class="space-y-1 text-sm">
          <span>{t("purchasingGuidance.reportedOn")}</span>
          <Input type="date" bind:value={form.reportedOn} required />
        </label>
        <label class="space-y-1 text-sm sm:col-span-2">
          <span>{t("purchasingGuidance.notes")}</span>
          <Textarea bind:value={form.notes} maxlength={3000} rows={2} />
        </label>
      </div>
      {#if (form.sourceType === "supplier_report" && !form.vendorId) || form.vendorId === "missing"}
        <p class="text-sm text-muted-foreground">{t("purchasingGuidance.selectSupplier")}</p>
      {:else if form.status === "discontinued" && !form.vendorId && form.sourceType !== "manufacturer_notice"}
        <p class="text-sm text-muted-foreground">{t("purchasingGuidance.manufacturerEvidence")}</p>
      {/if}
      <div class="flex justify-end gap-2">
        <Button variant="outline" size="sm" disabled={busy} onclick={() => { form = null; feedback = ""; }}>{t("common.cancel")}</Button>
        <Button type="submit" size="sm" disabled={busy || form.vendorId === "missing"
          || (form.sourceType === "supplier_report" && !form.vendorId)
          || (form.scope === "variants" && !form.variantIds.length)
          || (form.status === "discontinued" && !form.vendorId && form.sourceType !== "manufacturer_notice")}>
          {t(form.replacesId ? "purchasingGuidance.saveCorrection" : "common.save")}
        </Button>
      </div>
    </form>
  {/if}

  {#each displayed as guidance (guidance.id)}
    <div class="flex flex-wrap items-start justify-between gap-3 rounded-md border p-3 text-sm">
      <div>
        <Evidence {guidance} />
        {#if guidance.retiredAt}
          <p class="mt-1 text-muted-foreground">{t("purchasingGuidance.retiredOn", { date: guidance.retiredAt.slice(0, 10) })}</p>
        {/if}
      </div>
      {#if canManage && !guidance.retiredAt}
        <div class="flex gap-2">
          <Button variant="outline" size="sm" disabled={busy || !!form} onclick={() => edit(guidance)}>{t("purchasingGuidance.correct")}</Button>
          <Button variant="outline" size="sm" disabled={busy} onclick={() => retire(guidance.id)}>{t("purchasingGuidance.retire")}</Button>
        </div>
      {/if}
    </div>
  {:else}
    {#if !$history.fetching && !$history.errors?.length}
      <p class="text-sm text-muted-foreground">{t("purchasingGuidance.noActive")}</p>
    {/if}
  {/each}
</section>
