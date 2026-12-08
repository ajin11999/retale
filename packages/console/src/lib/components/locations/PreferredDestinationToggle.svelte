<script lang="ts">
  import { t } from "$lib/i18n";

  let { checked = $bindable(), optionalFallback = false, disabled = false }: {
    checked: boolean;
    optionalFallback?: boolean;
    disabled?: boolean;
  } = $props();
</script>

<label class="block space-y-1 text-sm">
  <span class="flex items-center gap-2">
    <input type="checkbox" bind:checked {disabled} />
    {t("stockDestination.usePreferred")}
  </span>
  {#if checked}
    <span class="block text-xs text-muted-foreground">
      {t(optionalFallback ? "stockDestination.optionalFallbackHint" : "stockDestination.fallbackHint")}
    </span>
  {/if}
</label>
