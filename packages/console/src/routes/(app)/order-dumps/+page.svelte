<script lang="ts">
  import { CachePolicy, graphql, type OrderDumpStatus$options } from "$houdini";
  import { page } from "$app/state";
  import type { Viewer } from "../+layout.server";
  import { matchesTokens, searchTokens } from "$lib/utils";
  import Badge from "$lib/components/ui/badge.svelte";
  import Button from "$lib/components/ui/button.svelte";
  import Input from "$lib/components/ui/input.svelte";
  import Pagination from "$lib/components/ui/pagination.svelte";
  import Textarea from "$lib/components/ui/textarea.svelte";
  import { t } from "$lib/i18n";
  import type { PageData } from "./$types";

  graphql(`
    query OrderDumpList {
      orderDumps(limit: 500) {
        id
        rawText
        status
        source
        posCode
        capturedAt
        resolvedVariantId
        resolvedVariantSku
        resolvedVariantName
        targetRefType
        targetRefId
        resolutionNote
        createdByName
        resolvedAt
      }
    }
  `);

  const AddOrderDumps = graphql(`
    mutation ConsoleAddOrderDumps($input: AddOrderDumpsInput!) {
      addOrderDumps(input: $input) {
        id
      }
    }
  `);

  const UpdateOrderDump = graphql(`
    mutation ConsoleUpdateOrderDump(
      $id: ID!
      $rawText: String
      $status: OrderDumpStatus
      $resolutionNote: String
    ) {
      updateOrderDump(
        id: $id
        rawText: $rawText
        status: $status
        resolutionNote: $resolutionNote
      ) {
        id
        rawText
        status
        resolutionNote
      }
    }
  `);

  const DeleteOrderDump = graphql(`
    mutation ConsoleDeleteOrderDump($id: ID!) {
      deleteOrderDump(id: $id)
    }
  `);

  let { data }: { data: PageData } = $props();
  const OrderDumpList = $derived(data.OrderDumpList);
  const allDumps = $derived($OrderDumpList.data?.orderDumps ?? []);

  const viewer = $derived(page.data.user as Viewer | undefined);
  const canEdit = $derived(
    !!viewer &&
      (viewer.isRoot ||
        viewer.permissions.includes("purchase.edit") ||
        viewer.permissions.includes("purchase.create")),
  );

  type FilterTab = "pending" | "processed" | "ignored_duplicate" | "dismissed" | "all";
  const TABS: FilterTab[] = ["pending", "processed", "ignored_duplicate", "dismissed", "all"];

  let statusFilter = $state<FilterTab>("pending");
  let search = $state("");
  let currentPage = $state(1);
  const perPage = 25;

  let showAdd = $state(false);
  let newDumpText = $state("");
  let savingNew = $state(false);
  let errorMsg = $state<string | null>(null);

  let editingId = $state<string | null>(null);
  let editRawText = $state("");
  let editNote = $state("");
  let busyRowId = $state<string | null>(null);
  let confirmDeleteId = $state<string | null>(null);

  const counts = $derived.by(() => {
    const map: Record<FilterTab, number> = {
      pending: 0,
      processed: 0,
      ignored_duplicate: 0,
      dismissed: 0,
      all: allDumps.length,
    };
    for (const row of allDumps) {
      const s = row.status as Exclude<FilterTab, "all">;
      if (s in map) map[s] += 1;
    }
    return map;
  });

  const filteredDumps = $derived.by(() => {
    const tokens = searchTokens(search);
    return allDumps.filter((row) => {
      if (statusFilter !== "all" && row.status !== statusFilter) return false;
      if (
        tokens.length > 0 &&
        !matchesTokens(
          tokens,
          row.rawText,
          row.resolutionNote ?? "",
          row.posCode ?? "",
          row.resolvedVariantSku ?? "",
          row.resolvedVariantName ?? "",
          row.createdByName ?? "",
        )
      ) {
        return false;
      }
      return true;
    });
  });

  const paginatedDumps = $derived(
    filteredDumps.slice((currentPage - 1) * perPage, currentPage * perPage),
  );

  const statusBadgeClass = (s: string) =>
    s === "pending"
      ? "bg-amber-100 text-amber-800"
      : s === "processed"
        ? "bg-emerald-100 text-emerald-800"
        : s === "ignored_duplicate"
          ? "bg-sky-100 text-sky-800"
          : "bg-muted text-muted-foreground";

  const targetHref = (refType: string | null, refId: string | null): string | null => {
    if (!refType || !refId) return null;
    if (refType === "requisition") return `/requisitions/${refId}`;
    if (refType === "rfq") return `/rfqs/${refId}`;
    if (refType === "purchase") return `/purchases/${refId}`;
    return null;
  };

  const formatTimestamp = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  async function refresh() {
    await OrderDumpList.fetch({ policy: CachePolicy.NetworkOnly });
  }

  async function submitNewDumps() {
    const text = newDumpText.trim();
    if (!text || savingNew) return;
    savingNew = true;
    errorMsg = null;
    try {
      const res = await AddOrderDumps.mutate({
        input: { text, source: "console" },
      });
      if (res.errors?.length) {
        errorMsg = res.errors[0]?.message ?? "Failed to save";
        return;
      }
      newDumpText = "";
      showAdd = false;
      statusFilter = "pending";
      currentPage = 1;
      await refresh();
    } finally {
      savingNew = false;
    }
  }

  function startEdit(row: (typeof allDumps)[number]) {
    editingId = row.id;
    editRawText = row.rawText;
    editNote = row.resolutionNote ?? "";
    confirmDeleteId = null;
    errorMsg = null;
  }

  function cancelEdit() {
    editingId = null;
    editRawText = "";
    editNote = "";
  }

  async function saveEdit(id: string) {
    const cleaned = editRawText.trim();
    if (!cleaned || busyRowId) return;
    busyRowId = id;
    errorMsg = null;
    try {
      const res = await UpdateOrderDump.mutate({
        id,
        rawText: cleaned,
        resolutionNote: editNote.trim() || null,
      });
      if (res.errors?.length) {
        errorMsg = res.errors[0]?.message ?? "Failed to update";
        return;
      }
      cancelEdit();
      await refresh();
    } finally {
      busyRowId = null;
    }
  }

  async function changeStatus(id: string, status: OrderDumpStatus$options) {
    if (busyRowId) return;
    busyRowId = id;
    errorMsg = null;
    try {
      const res = await UpdateOrderDump.mutate({ id, status });
      if (res.errors?.length) {
        errorMsg = res.errors[0]?.message ?? "Failed to update status";
        return;
      }
      await refresh();
    } finally {
      busyRowId = null;
    }
  }

  async function removeDump(id: string) {
    if (busyRowId) return;
    busyRowId = id;
    errorMsg = null;
    try {
      const res = await DeleteOrderDump.mutate({ id });
      if (res.errors?.length) {
        errorMsg = res.errors[0]?.message ?? "Failed to delete";
        return;
      }
      confirmDeleteId = null;
      if (editingId === id) cancelEdit();
      await refresh();
    } finally {
      busyRowId = null;
    }
  }
</script>

<svelte:head><title>{t("orderDumps.pageTitle")}</title></svelte:head>

<div class="space-y-4">
  <div class="flex items-start justify-between gap-4 flex-wrap">
    <div>
      <h1 class="text-xl font-semibold">{t("orderDumps.title")}</h1>
      <p class="text-xs text-muted-foreground mt-0.5">{t("orderDumps.subtitle")}</p>
    </div>

    <div class="flex items-center gap-3 flex-wrap">
      <div class="w-64">
        <Input
          type="search"
          placeholder={t("orderDumps.searchPlaceholder")}
          bind:value={search}
          oninput={() => (currentPage = 1)}
        />
      </div>
      {#if canEdit}
        <Button
          size="sm"
          variant={showAdd ? "outline" : "default"}
          onclick={() => (showAdd = !showAdd)}
        >
          {showAdd ? t("common.cancel") : t("orderDumps.addButton")}
        </Button>
      {/if}
    </div>
  </div>

  {#if errorMsg}
    <div class="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
      {errorMsg}
    </div>
  {/if}

  {#if showAdd && canEdit}
    <div class="rounded-lg border bg-card p-3 space-y-2">
      <Textarea
        rows={4}
        placeholder={t("orderDumps.addPlaceholder")}
        bind:value={newDumpText}
        onkeydown={(e: KeyboardEvent) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
            e.preventDefault();
            submitNewDumps();
          } else if (e.key === "Escape") {
            showAdd = false;
          }
        }}
      />
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs text-muted-foreground">{t("orderDumps.addHelper")}</span>
        <div class="flex items-center gap-2">
          <Button size="sm" variant="ghost" onclick={() => (showAdd = false)}>
            {t("common.cancel")}
          </Button>
          <Button
            size="sm"
            onclick={submitNewDumps}
            disabled={savingNew || !newDumpText.trim()}
          >
            {t("orderDumps.saveLines")}
          </Button>
        </div>
      </div>
    </div>
  {/if}

  <div class="flex items-center gap-1 rounded-md border p-1 bg-muted/30 w-fit flex-wrap">
    {#each TABS as tab}
      <button
        type="button"
        class="rounded px-3 py-1.5 text-xs font-medium transition-colors flex items-center gap-1.5 {statusFilter === tab
          ? 'bg-background shadow-sm text-foreground'
          : 'text-muted-foreground hover:bg-muted/50'}"
        onclick={() => {
          statusFilter = tab;
          currentPage = 1;
        }}
      >
        <span>{t(`orderDumps.status.${tab}`)}</span>
        <span class="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-semibold">
          {counts[tab]}
        </span>
      </button>
    {/each}
  </div>

  <div class="overflow-hidden rounded-lg border bg-card">
    <table class="w-full text-sm" data-testid="order-dumps-table">
      <thead class="border-b bg-muted/50 text-left text-muted-foreground">
        <tr>
          <th class="px-4 py-2 font-medium w-44">{t("orderDumps.captured")}</th>
          <th class="px-4 py-2 font-medium">{t("orderDumps.rawText")}</th>
          <th class="px-4 py-2 font-medium w-72">{t("orderDumps.resolution")}</th>
          <th class="px-4 py-2 font-medium w-28">{t("common.status")}</th>
          {#if canEdit}
            <th class="px-4 py-2 font-medium text-right w-48">{t("orderDumps.actions")}</th>
          {/if}
        </tr>
      </thead>
      <tbody>
        {#each paginatedDumps as row (row.id)}
          {@const isEditing = editingId === row.id}
          {@const isBusy = busyRowId === row.id}
          {@const href = targetHref(row.targetRefType, row.targetRefId)}
          <tr class="border-b last:border-0 hover:bg-muted/40 align-top">
            <td class="px-4 py-2.5 text-xs">
              <div class="font-medium text-foreground">{formatTimestamp(row.capturedAt)}</div>
              <div class="text-muted-foreground mt-0.5">
                {t(`orderDumps.source.${row.source}`)}{#if row.posCode} · {row.posCode}{/if}{#if row.createdByName} · {row.createdByName}{/if}
              </div>
            </td>

            <td class="px-4 py-2.5">
              {#if isEditing}
                <div class="space-y-1.5">
                  <Input
                    bind:value={editRawText}
                    onkeydown={(e: KeyboardEvent) => {
                      if (e.key === "Enter") saveEdit(row.id);
                      if (e.key === "Escape") cancelEdit();
                    }}
                  />
                  <Input
                    bind:value={editNote}
                    placeholder={t("orderDumps.notePlaceholder")}
                    class="text-xs h-7"
                    onkeydown={(e: KeyboardEvent) => {
                      if (e.key === "Enter") saveEdit(row.id);
                      if (e.key === "Escape") cancelEdit();
                    }}
                  />
                </div>
              {:else}
                <div class="font-mono text-xs text-foreground break-words">{row.rawText}</div>
              {/if}
            </td>

            <td class="px-4 py-2.5 text-xs">
              {#if row.resolvedVariantName || row.resolvedVariantSku}
                <div class="font-medium text-foreground">
                  {row.resolvedVariantName ?? row.resolvedVariantSku}
                  {#if row.resolvedVariantSku}
                    <span class="text-muted-foreground">({row.resolvedVariantSku})</span>
                  {/if}
                </div>
              {/if}
              {#if href && row.targetRefType}
                <a {href} class="text-primary font-medium hover:underline inline-block mt-0.5">
                  {t(`orderDumps.target.${row.targetRefType}`)} →
                </a>
              {/if}
              {#if row.resolutionNote}
                <div class="text-muted-foreground mt-0.5 break-words">{row.resolutionNote}</div>
              {:else if !row.resolvedVariantName && !href}
                <span class="text-muted-foreground">—</span>
              {/if}
            </td>

            <td class="px-4 py-2.5">
              <Badge class={statusBadgeClass(row.status)}>
                {t(`orderDumps.status.${row.status}`)}
              </Badge>
            </td>

            {#if canEdit}
              <td class="px-4 py-2.5 text-right">
                <div class="flex items-center justify-end gap-1.5 flex-wrap">
                  {#if isEditing}
                    <Button
                      size="sm"
                      onclick={() => saveEdit(row.id)}
                      disabled={isBusy || !editRawText.trim()}
                    >
                      {t("common.save")}
                    </Button>
                    <Button size="sm" variant="ghost" onclick={cancelEdit} disabled={isBusy}>
                      {t("common.cancel")}
                    </Button>
                  {:else}
                    <Button
                      size="sm"
                      variant="ghost"
                      onclick={() => startEdit(row)}
                      disabled={isBusy}
                    >
                      {t("common.edit")}
                    </Button>
                    {#if row.status === "pending"}
                      <Button
                        size="sm"
                        variant="ghost"
                        onclick={() => changeStatus(row.id, "dismissed")}
                        disabled={isBusy}
                      >
                        {t("orderDumps.dismiss")}
                      </Button>
                    {:else}
                      <Button
                        size="sm"
                        variant="ghost"
                        onclick={() => changeStatus(row.id, "pending")}
                        disabled={isBusy}
                      >
                        {t("orderDumps.reopen")}
                      </Button>
                    {/if}
                    {#if confirmDeleteId === row.id}
                      <Button
                        size="sm"
                        variant="destructive"
                        onclick={() => removeDump(row.id)}
                        disabled={isBusy}
                      >
                        {t("orderDumps.confirmDelete")}
                      </Button>
                    {:else}
                      <Button
                        size="sm"
                        variant="ghost"
                        class="text-destructive hover:text-destructive"
                        onclick={() => (confirmDeleteId = row.id)}
                        disabled={isBusy}
                      >
                        {t("common.delete")}
                      </Button>
                    {/if}
                  {/if}
                </div>
              </td>
            {/if}
          </tr>
        {:else}
          <tr>
            <td colspan={canEdit ? 5 : 4} class="px-4 py-8 text-center text-muted-foreground">
              {t("orderDumps.empty")}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>

  {#if filteredDumps.length > perPage}
    <div class="flex justify-center">
      <Pagination
        totalItems={filteredDumps.length}
        pageSize={perPage}
        bind:page={currentPage}
      />
    </div>
  {/if}
</div>
