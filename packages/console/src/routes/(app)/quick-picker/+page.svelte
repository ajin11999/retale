<script lang="ts">
  import { beforeNavigate } from "$app/navigation";
  import { CachePolicy, graphql } from "$houdini";
  import type { QuickPickerLayout$result, QuickPickerSkuSearch$result } from "$houdini";
  import { ArrowDown, ArrowUp, GripVertical, Plus, Trash2 } from "@lucide/svelte";
  import { onMount, tick } from "svelte";
  import { dragHandleZone, dragHandle, type DndEvent } from "svelte-dnd-action";
  import Button from "$lib/components/ui/button.svelte";
  import IconButton from "$lib/components/ui/icon-button.svelte";
  import Input from "$lib/components/ui/input.svelte";
  import { i18n, t } from "$lib/i18n";
  import { formatMoney } from "$lib/utils";
  import type { PageData } from "./$types";

  graphql(`
    query QuickPickerRegisters {
      quickPickerRegisters { id code name }
    }
  `);

  const Layout = graphql(`
    query QuickPickerLayout($posId: ID!) {
      quickPickerConfig(posId: $posId) {
        revision maxVariants
        groups {
          key labelEn labelId enabled
          sections { key label variantIds }
          items {
            variantId eligible displayStyle badgeText badgeTone tileLabel
            variant { id productName sku label priceMinor thumbnailUrl }
          }
        }
      }
    }
  `);

  const SkuSearch = graphql(`
    query QuickPickerSkuSearch($search: String!) {
      quickPickerVariantSearch(search: $search) { id productName sku label priceMinor thumbnailUrl }
    }
  `);

  const SaveLayout = graphql(`
    mutation ConsoleSaveQuickPicker($posId: ID!, $expectedRevision: Int!, $groups: [QuickPickGroupInput!]!) {
      saveQuickPicker(posId: $posId, expectedRevision: $expectedRevision, groups: $groups) {
        revision maxVariants
        groups {
          key labelEn labelId enabled
          sections { key label variantIds }
          items {
            variantId eligible displayStyle badgeText badgeTone tileLabel
            variant { id productName sku label priceMinor thumbnailUrl }
          }
        }
      }
    }
  `);

  type Config = QuickPickerLayout$result["quickPickerConfig"];
  type Group = Config["groups"][number];
  type Item = Group["items"][number];
  type DraftSection = Pick<Group["sections"][number], "key" | "label">;
  type Variant = QuickPickerSkuSearch$result["quickPickerVariantSearch"][number];
  type DraftItem = Pick<Item, "variantId" | "variant" | "eligible"> & {
    id: string;
    sectionKey: string;
    displayStyle: Item["displayStyle"];
    badgeText: string;
    badgeTone: Item["badgeTone"];
    tileLabel: string;
  };
  type DraftGroup = {
    key: Group["key"];
    labelEn: string;
    labelId: string;
    enabled: boolean;
    sections: DraftSection[];
    items: DraftItem[];
  };

  const selectClass = "h-9 rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
  const tones = {
    neutral: "bg-secondary text-secondary-foreground",
    yellow: "bg-yellow-200 text-yellow-950",
    orange: "bg-orange-200 text-orange-950",
  };

  let { data }: { data: PageData } = $props();
  const registersStore = $derived(data.QuickPickerRegisters);
  const registers = $derived($registersStore.data?.quickPickerRegisters ?? []);
  let posId = $state("");
  let revision = $state(0);
  let maxVariants = $state(0);
  let groups = $state<DraftGroup[]>([]);
  let activeKey = $state<Group["key"]>("top_daily");
  let addingList = $state(false);
  let newListName = $state("");
  let newListInput = $state<HTMLInputElement | null>(null);
  let editId = $state<string | null>(null);
  let brokenPhotoUrl = $state<string | null>(null);
  let sortingItems = $state<{ sectionKey: string; items: DraftItem[] } | null>(null);
  let dirty = $state(false);
  let loading = $state(false);
  let saving = $state(false);
  let saved = $state(false);
  let problem = $state<string | null>(null);
  let draftConflict = $state(false);
  let search = $state("");
  let searchRows = $state<readonly Variant[]>([]);
  let searchBusy = $state(false);
  let searchProblem = $state<string | null>(null);

  const groupIndex = $derived(groups.findIndex((group) => group.key === activeKey));
  const activeGroup = $derived(groups[groupIndex]);
  const editedItem = $derived(activeGroup?.items.find((item) => item.id === editId));
  const usedIds = $derived(new Set(groups.flatMap((group) => group.items.map((item) => item.id))));
  const groupLabel = (group: DraftGroup) => i18n.locale === "id" ? group.labelId : group.labelEn;
  const variantName = (variant: Variant) =>
    variant.label ? `${variant.productName} · ${variant.label}` : variant.productName;

  onMount(() => {
    if (registers[0]) void loadLayout(registers[0].id);
  });

  beforeNavigate(({ cancel, willUnload }) => {
    if (dirty && (willUnload || !confirm(t("quickPicker.discard")))) cancel();
  });

  $effect(() => {
    const term = search.trim();
    searchRows = [];
    searchProblem = null;
    searchBusy = !!term;
    if (!term) return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const result = await SkuSearch.fetch({ variables: { search: term }, policy: CachePolicy.NetworkOnly });
        if (!current) return;
        searchProblem = result.errors?.[0]?.message ?? null;
        searchRows = result.data?.quickPickerVariantSearch ?? [];
      } catch {
        if (current) searchProblem = t("quickPicker.searchFailed");
      } finally {
        if (current) searchBusy = false;
      }
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  });

  function applyLayout(config: Config) {
    revision = config.revision;
    maxVariants = config.maxVariants;
    groups = config.groups.map((group) => {
      const sectionKeys = new Map(group.sections.flatMap((section) =>
        section.variantIds.map((id) => [id, section.key] as const)
      ));
      return {
        ...group,
        sections: group.sections.map(({ key, label }) => ({ key, label })),
        items: group.items.map((item) => ({
          ...item,
          id: item.variantId,
          sectionKey: sectionKeys.get(item.variantId) ?? "",
          badgeText: item.badgeText ?? "",
          tileLabel: item.tileLabel ?? "",
        })),
      };
    });
    if (!groups.some((group) => group.key === activeKey)) {
      selectGroup(groups[0]?.key ?? "");
    }
    dirty = false;
  }

  async function loadLayout(id: string) {
    if (dirty && !confirm(t("quickPicker.discard"))) return;
    loading = true;
    problem = null;
    saved = false;
    try {
      const result = await Layout.fetch({ variables: { posId: id }, policy: CachePolicy.NetworkOnly });
      if (!result.data?.quickPickerConfig) {
        problem = result.errors?.[0]?.message ?? t("quickPicker.loadFailed");
        return;
      }
      if (posId !== id) activeKey = "top_daily";
      posId = id;
      editId = null;
      sortingItems = null;
      addingList = false;
      newListName = "";
      search = "";
      draftConflict = false;
      applyLayout(result.data.quickPickerConfig);
    } catch {
      problem = t("quickPicker.loadFailed");
    } finally {
      loading = false;
    }
  }

  function markDirty() {
    dirty = true;
    saved = false;
  }

  function move<T>(items: T[], index: number, offset: number) {
    const destination = index + offset;
    if (destination < 0 || destination >= items.length) return;
    const [item] = items.splice(index, 1);
    items.splice(destination, 0, item);
    markDirty();
  }

  function selectGroup(key: Group["key"]) {
    activeKey = key;
    editId = null;
    sortingItems = null;
  }

  async function startAddingList() {
    newListName = "";
    addingList = true;
    await tick();
    newListInput?.focus();
  }

  function createList() {
    const name = newListName.trim();
    if (!name) return;
    const key = crypto.randomUUID();
    groups.push({ key, labelEn: name, labelId: name, enabled: true, sections: [], items: [] });
    addingList = false;
    selectGroup(key);
    markDirty();
  }

  function removeList(group: DraftGroup) {
    if (group.items.length && !confirm(t("quickPicker.confirmRemoveList", { name: groupLabel(group) }))) return;
    const index = groupIndex;
    groups.splice(index, 1);
    selectGroup((groups[index] ?? groups[index - 1])?.key ?? "");
    markDirty();
  }

  function canAdd(group: DraftGroup, variant: Variant) {
    return !group.items.some((item) => item.id === variant.id) &&
      (usedIds.has(variant.id) || usedIds.size < maxVariants);
  }

  function addVariant(group: DraftGroup, variant: Variant) {
    if (!canAdd(group, variant)) return;
    group.items.push({
      id: variant.id, variantId: variant.id, variant, eligible: true, sectionKey: "",
      displayStyle: group.key === "lubricants" && variant.thumbnailUrl ? "photo" : "badge",
      badgeTone: "neutral", badgeText: "", tileLabel: "",
    });
    editId = variant.id;
    markDirty();
  }

  async function addSection(group: DraftGroup) {
    const key = crypto.randomUUID();
    group.sections.push({ key, label: "" });
    markDirty();
    await tick();
    document.getElementById(`quick-picker-section-${key}`)?.focus();
  }

  function removeSection(group: DraftGroup, index: number) {
    const [section] = group.sections.splice(index, 1);
    for (const item of group.items) {
      if (item.sectionKey === section.key) item.sectionKey = "";
    }
    markDirty();
  }

  function moveSku(group: DraftGroup, items: DraftItem[], index: number, offset: number) {
    const from = group.items.indexOf(items[index]);
    const to = group.items.indexOf(items[index + offset]);
    move(group.items, from, to - from);
  }

  function finishSort(group: DraftGroup, sectionKey: string, event: CustomEvent<DndEvent<DraftItem>>) {
    sortingItems = null;
    const previous = group.items.filter((item) => item.sectionKey === sectionKey);
    const sorted = event.detail.items;
    if (sorted.length === previous.length && sorted.some((item, index) => item.id !== previous[index].id)) {
      group.items = [...group.items.filter((item) => item.sectionKey !== sectionKey), ...sorted];
      markDirty();
    }
  }

  async function save() {
    if (!dirty || saving || loading || draftConflict || sortingItems !== null) return;
    saving = true;
    problem = null;
    try {
      const result = await SaveLayout.mutate({
        posId,
        expectedRevision: revision,
        groups: groups.map(({ key, labelEn, labelId, enabled, sections, items }) => ({
          key, labelEn, labelId, enabled,
          sections: sections.map((section) => ({
            ...section,
            variantIds: items.filter((item) => item.sectionKey === section.key).map((item) => item.variantId),
          })),
          items: items.map(({ variantId, displayStyle, badgeText, badgeTone, tileLabel }) => ({
            variantId, displayStyle, badgeText, badgeTone, tileLabel,
          })),
        })),
      });
      if (!result.data?.saveQuickPicker) {
        // Houdini types errors by message, while the GraphQL payload also carries extensions.
        const issue: { message: string; extensions?: { code?: string } } | undefined = result.errors?.[0];
        draftConflict = issue?.extensions?.code === "QUICK_PICK_CONFLICT";
        problem = draftConflict ? t("quickPicker.conflict") : issue?.message ?? t("quickPicker.saveFailed");
        return;
      }
      applyLayout(result.data.saveQuickPicker);
      saved = true;
    } catch {
      problem = t("quickPicker.saveFailed");
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head><title>{t("nav.quickPicker")} · Retale</title></svelte:head>

<div class="mx-auto max-w-6xl space-y-5">
  <div class="flex flex-wrap items-end justify-between gap-3">
    <div class="space-y-3">
      <h1 class="text-2xl font-semibold">{t("nav.quickPicker")}</h1>
      {#if registers.length}
        <label class="grid gap-1 text-sm font-medium">
          {t("quickPicker.register")}
          <select
            class={selectClass} value={posId} disabled={loading || saving}
            onchange={(event) => {
              const id = event.currentTarget.value;
              event.currentTarget.value = posId;
              if (id !== posId) void loadLayout(id);
            }}
          >
            {#if !posId}<option value="" disabled>{t("quickPicker.selectRegister")}</option>{/if}
            {#each registers as register (register.id)}
              <option value={register.id}>{register.code} · {register.name}</option>
            {/each}
          </select>
        </label>
      {/if}
    </div>
    {#if posId}
      <div class="flex flex-wrap items-center gap-3">
        <span class="text-sm text-muted-foreground">{t("quickPicker.skuCount", { count: usedIds.size, max: maxVariants })}</span>
        {#if saved}<span class="text-sm text-muted-foreground" role="status">{t("quickPicker.saved")}</span>{/if}
        <Button type="submit" form="quick-picker-form" disabled={!dirty || saving || loading || draftConflict || sortingItems !== null}>
          {saving ? t("common.loading") : t("common.saveChanges")}
        </Button>
      </div>
    {/if}
  </div>

  {#if problem}
    <div class="flex flex-wrap items-center gap-3 rounded-md border p-3 text-sm" role="alert">
      <span class="text-destructive">{problem}</span>
      {#if posId}
        <Button variant="outline" size="sm" disabled={loading} onclick={() => loadLayout(posId)}>{t("quickPicker.reload")}</Button>
      {/if}
    </div>
  {/if}
  {#if loading}
    <p class="text-sm text-muted-foreground" role="status">{t("common.loading")}</p>
  {:else if $registersStore.errors?.length}
    <p class="text-sm text-destructive" role="alert">{$registersStore.errors[0].message}</p>
  {:else if registers.length === 0}
    <p class="text-sm text-muted-foreground">{t("quickPicker.noRegisters")}</p>
  {/if}

  {#if posId}
    <form id="quick-picker-form" onsubmit={(event) => { event.preventDefault(); void save(); }}>
      <fieldset disabled={saving || loading} class="grid min-w-0 gap-4 lg:grid-cols-[13rem_minmax(0,1fr)]">
        <div class="grid gap-1 self-start rounded-lg border bg-card p-2">
          {#if addingList}
            <div class="grid gap-2 p-1 text-sm">
              <label class="grid gap-1">
                {t("quickPicker.listName")}
                <Input bind:ref={newListInput} bind:value={newListName} maxlength={60} onkeydown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    createList();
                  }
                }} />
              </label>
              <div class="flex flex-wrap gap-1">
                <Button type="button" size="sm" disabled={!newListName.trim()} onclick={createList}>{t("quickPicker.createList")}</Button>
                <Button type="button" size="sm" variant="ghost" onclick={() => { addingList = false; }}>{t("common.cancel")}</Button>
              </div>
            </div>
          {:else}
            <Button type="button" variant="outline" size="sm" onclick={startAddingList}>
              <Plus class="size-4" aria-hidden="true" />{t("quickPicker.newList")}
            </Button>
          {/if}
          {#each groups as tab (tab.key)}
            <button
              type="button" aria-pressed={tab.key === activeKey}
              class="flex justify-between gap-3 rounded px-3 py-2 text-left text-sm hover:bg-accent aria-pressed:bg-accent aria-pressed:font-semibold"
              onclick={() => selectGroup(tab.key)}
            >
              <span class="min-w-0 break-words">{groupLabel(tab)}</span>
              <span class="shrink-0 text-muted-foreground">{tab.enabled ? tab.items.length : t("quickPicker.hidden")}</span>
            </button>
          {/each}
        </div>
        {#if activeGroup}
        {@const group = activeGroup}
        <section class="min-w-0 space-y-4 rounded-lg border bg-card p-4" aria-label={groupLabel(group)}>
          <div class="flex flex-wrap items-center justify-between gap-2">
            <h2 class="text-lg font-semibold">{groupLabel(group) || group.key}</h2>
            <div class="flex items-center gap-2">
              <label class="flex items-center gap-2 text-sm">
                <input type="checkbox" bind:checked={group.enabled} onchange={markDirty} />
                {t("quickPicker.showTab")}
              </label>
              <IconButton icon={ArrowUp} label={t("quickPicker.tabUp")} disabled={groupIndex === 0} onclick={() => move(groups, groupIndex, -1)} />
              <IconButton icon={ArrowDown} label={t("quickPicker.tabDown")} disabled={groupIndex === groups.length - 1} onclick={() => move(groups, groupIndex, 1)} />
              <IconButton icon={Trash2} variant="destructive" label={t("quickPicker.removeList")} disabled={sortingItems !== null} onclick={() => removeList(group)} />
            </div>
          </div>
          <details class="text-sm">
            <summary class="cursor-pointer font-medium">{t("quickPicker.tabLabels")}</summary>
            <div class="mt-2 grid gap-3 sm:grid-cols-2">
              <label class="grid gap-1">{t("quickPicker.labelEn")}<Input bind:value={group.labelEn} maxlength={60} oninput={markDirty} /></label>
              <label class="grid gap-1">{t("quickPicker.labelId")}<Input bind:value={group.labelId} maxlength={60} oninput={markDirty} /></label>
            </div>
          </details>

          <div class="space-y-2">
            <label class="grid gap-1 text-sm font-medium">
              {t("quickPicker.search")}
              <Input type="search" bind:value={search} maxlength={120} placeholder={t("quickPicker.searchHint")} onkeydown={(event) => {
                if (event.key === "Enter") event.preventDefault();
              }} />
            </label>
            {#if searchProblem}
              <p class="text-sm text-destructive" role="alert">{searchProblem}</p>
            {:else if searchBusy}
              <p class="text-sm text-muted-foreground" role="status">{t("common.loading")}</p>
            {:else if search.trim() && searchRows.length === 0}
              <p class="text-sm text-muted-foreground">{t("quickPicker.noSkus")}</p>
            {/if}
            {#if searchRows.length}
              <ul class="max-h-48 divide-y overflow-auto rounded-md border">
                {#each searchRows as variant (variant.id)}
                  <li class="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                    <span class="min-w-0 break-words">{variantName(variant)} <span class="font-mono text-xs text-muted-foreground">{variant.sku}</span></span>
                    <Button type="button" variant="outline" size="sm" aria-label={t("quickPicker.addSku", { sku: variant.sku })} disabled={!canAdd(group, variant)} onclick={() => addVariant(group, variant)}>
                      <Plus class="size-4" aria-hidden="true" />{group.items.some((item) => item.id === variant.id) ? t("quickPicker.added") : t("quickPicker.add")}
                    </Button>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>

          {#snippet skuList(sectionKey: string, label: string)}
            {@const items = group.items.filter((item) => item.sectionKey === sectionKey)}
            {@const shownItems = sortingItems?.sectionKey === sectionKey ? sortingItems.items : items}
            {#if shownItems.length}
              <ol
                aria-label={label}
                class="space-y-1"
                use:dragHandleZone={{ items: shownItems, type: `quick-picker-${sectionKey}`, dragDisabled: saving || loading || items.length < 2 }}
                onconsider={(event) => { sortingItems = { sectionKey, items: event.detail.items }; }}
                onfinalize={(event) => finishSort(group, sectionKey, event)}
              >
                {#each shownItems as item, index (item.id)}
                  <li class="flex flex-wrap items-center gap-1 rounded-md border bg-background px-2 py-1.5 sm:flex-nowrap" aria-label={item.variant.sku}>
                    <button class="p-1 text-muted-foreground disabled:opacity-30" type="button" use:dragHandle disabled={items.length < 2} aria-label={t("quickPicker.drag", { sku: item.variant.sku })}>
                      <GripVertical class="size-4" />
                    </button>
                    <div class="min-w-32 flex-1 break-words text-sm">
                      <div class="font-medium">{variantName(item.variant)}</div>
                      <div class="font-mono text-xs text-muted-foreground">{item.variant.sku}</div>
                    </div>
                    {#if group.sections.length}
                      <select class={`${selectClass} max-w-36`} bind:value={item.sectionKey} aria-label={t("quickPicker.skuSection", { sku: item.variant.sku })} disabled={sortingItems !== null} onchange={markDirty}>
                        <option value="">{t("quickPicker.unsectioned")}</option>
                        {#each group.sections as section (section.key)}
                          <option value={section.key}>{section.label || t("quickPicker.sectionName")}</option>
                        {/each}
                      </select>
                    {/if}
                    {#if !item.eligible}<span class="rounded border px-2 py-0.5 text-xs text-destructive">{t("quickPicker.unavailable")}</span>{/if}
                    <Button type="button" size="sm" variant={editId === item.id ? "outline" : "ghost"} aria-pressed={editId === item.id} aria-label={t("quickPicker.editSku", { sku: item.variant.sku })} onclick={() => { editId = editId === item.id ? null : item.id; }}>
                      {t("quickPicker.editTile")}
                    </Button>
                    <IconButton icon={ArrowUp} label={t("quickPicker.skuUp", { sku: item.variant.sku })} disabled={index === 0 || sortingItems !== null} onclick={() => moveSku(group, items, index, -1)} />
                    <IconButton icon={ArrowDown} label={t("quickPicker.skuDown", { sku: item.variant.sku })} disabled={index === items.length - 1 || sortingItems !== null} onclick={() => moveSku(group, items, index, 1)} />
                    <IconButton icon={Trash2} variant="destructive" label={t("quickPicker.removeSku", { sku: item.variant.sku })} disabled={sortingItems !== null} onclick={() => {
                      group.items = group.items.filter((row) => row.id !== item.id);
                      if (editId === item.id) editId = null;
                      markDirty();
                    }} />
                  </li>
                {/each}
              </ol>
            {/if}
          {/snippet}

          <div class="flex flex-wrap items-center justify-between gap-2">
            <h3 class="text-sm font-semibold">{t("quickPicker.picks")}</h3>
            <Button type="button" size="sm" variant="outline" disabled={sortingItems !== null || group.sections.length >= maxVariants} onclick={() => addSection(group)}>
              <Plus class="size-4" aria-hidden="true" />{t("quickPicker.newSection")}
            </Button>
          </div>
          {#if group.items.length === 0}
            <p class="rounded-md border border-dashed p-4 text-sm text-muted-foreground">{t("quickPicker.emptyTab")}</p>
          {/if}
          {#key group.key}
            {#if group.sections.length && group.items.some((item) => !item.sectionKey)}
              <h4 class="text-sm font-medium text-muted-foreground">{t("quickPicker.unsectioned")}</h4>
            {/if}
            {@render skuList("", t(group.sections.length ? "quickPicker.unsectioned" : "quickPicker.picks"))}
            {#each group.sections as section, index (section.key)}
              <div class="grid gap-2 rounded-md border p-3">
                <div class="flex flex-wrap items-end gap-2">
                  <label class="grid min-w-32 flex-1 gap-1 text-sm">
                    {t("quickPicker.sectionName")}
                    <Input id={`quick-picker-section-${section.key}`} bind:value={section.label} maxlength={60} required oninput={markDirty} />
                  </label>
                  <IconButton icon={ArrowUp} label={t("quickPicker.sectionUp")} disabled={index === 0 || sortingItems !== null} onclick={() => move(group.sections, index, -1)} />
                  <IconButton icon={ArrowDown} label={t("quickPicker.sectionDown")} disabled={index === group.sections.length - 1 || sortingItems !== null} onclick={() => move(group.sections, index, 1)} />
                  <IconButton icon={Trash2} variant="destructive" label={t("quickPicker.removeSection")} disabled={sortingItems !== null} onclick={() => removeSection(group, index)} />
                </div>
                {@render skuList(section.key, section.label || t("quickPicker.sectionName"))}
              </div>
            {/each}
          {/key}

          {#if editedItem}
            {@const item = editedItem}
            <div class="grid items-start gap-4 rounded-md border bg-background p-3 sm:grid-cols-[minmax(0,1fr)_11rem]">
              <div class="grid gap-2 text-sm">
                <h3 class="font-semibold">{t("quickPicker.editSku", { sku: item.variant.sku })}</h3>
                <label class="grid gap-1">{t("quickPicker.tileLabel")}<Input bind:value={item.tileLabel} maxlength={80} oninput={markDirty} /></label>
                <div class="grid gap-2 sm:grid-cols-2">
                  <label class="grid gap-1">
                    {t("quickPicker.style")}
                    <select class={selectClass} bind:value={item.displayStyle} onchange={markDirty}>
                      <option value="badge">{t("quickPicker.badge")}</option>
                      <option value="photo">{t("quickPicker.photo")}</option>
                    </select>
                  </label>
                  <label class="grid gap-1">
                    {t("quickPicker.tone")}
                    <select class={selectClass} bind:value={item.badgeTone} onchange={markDirty}>
                      <option value="neutral">{t("quickPicker.neutral")}</option>
                      <option value="yellow">{t("quickPicker.yellow")}</option>
                      <option value="orange">{t("quickPicker.orange")}</option>
                    </select>
                  </label>
                </div>
                <label class="grid gap-1">{t("quickPicker.badgeText")}<Input bind:value={item.badgeText} maxlength={48} oninput={markDirty} /></label>
              </div>
              <div class="space-y-1 text-sm">
                <p class="font-medium">{t("quickPicker.preview")}</p>
                <div class="space-y-1 break-words rounded-md border bg-card p-3">
                  {#if item.displayStyle === "photo" && item.variant.thumbnailUrl && item.variant.thumbnailUrl !== brokenPhotoUrl}
                    <img alt="" src={item.variant.thumbnailUrl} class="size-12 object-contain" onerror={() => { brokenPhotoUrl = item.variant.thumbnailUrl; }} />
                  {:else}
                    <span class="inline-block max-w-full rounded px-2 py-1 text-xs font-bold {tones[item.badgeTone]}">{item.badgeText.trim() || item.variant.label || item.variant.sku}</span>
                  {/if}
                  <p class="font-semibold">{item.tileLabel.trim() || variantName(item.variant)}</p>
                  <p class="font-mono text-xs text-muted-foreground">{item.variant.sku}</p>
                  <p class="font-semibold">{formatMoney(item.variant.priceMinor)}</p>
                </div>
              </div>
            </div>
          {/if}
        </section>
        {:else}
          <p class="self-start rounded-lg border border-dashed p-4 text-sm text-muted-foreground">{t("quickPicker.noLists")}</p>
        {/if}
      </fieldset>
    </form>
  {/if}
</div>
