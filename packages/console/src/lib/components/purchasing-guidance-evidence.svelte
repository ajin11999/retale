<script lang="ts">
  import { t } from "$lib/i18n";

  let { guidance, productLink = false }: {
    guidance: {
      productId: string | null;
      productName: string;
      vendorName: string | null;
      status: string;
      scope: string;
      sourceType: string;
      source: string;
      reportedOn: string;
      notes: string | null;
      variants: readonly { sku: string; label: string | null }[];
    };
    productLink?: boolean;
  } = $props();
</script>

<div class="min-w-0 break-words">
  <p class="font-medium">
    {#if productLink && guidance.productId}
      <a class="underline underline-offset-2" href={`/products/${guidance.productId}#purchasing-guidance`}>{guidance.productName}</a>
    {:else}
      {guidance.productName}
    {/if}
    · {guidance.vendorName ?? t("purchasingGuidance.allSuppliers")}
    · {t(`purchasingGuidance.status.${guidance.status}`)}
  </p>
  <p class="text-muted-foreground">
    {#if guidance.scope === "variants"}
      {guidance.variants.map(v => v.label ? `${v.sku} · ${v.label}` : v.sku).join(", ")}
    {:else}
      {t("purchasingGuidance.allVariants")}
    {/if}
  </p>
  <p class="text-muted-foreground">{guidance.reportedOn} · {t(`purchasingGuidance.sourceType.${guidance.sourceType}`)} · {guidance.source}</p>
  {#if guidance.notes}<p class="mt-1 whitespace-pre-wrap">{guidance.notes}</p>{/if}
</div>
