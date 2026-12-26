<script lang="ts">
  import { CachePolicy, graphql } from "$houdini";
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import {
    ArrowRight,
    CheckCircle2,
    CircleMinus,
    CirclePlus,
    Inbox,
    Landmark,
    PackageSearch,
    ClipboardList,
    Plus,
    TriangleAlert,
    Truck,
    Users,
    X,
  } from "@lucide/svelte";
  import type { Component } from "svelte";
  import type { Viewer } from "./+layout.server";
  import { formatMoney } from "$lib/utils";
  import { refetchOnVisible } from "$lib/refetch-on-visible.svelte";
  import Button from "$lib/components/ui/button.svelte";
  import Combobox from "$lib/components/ui/combobox.svelte";
  import Input from "$lib/components/ui/input.svelte";
  import MoneyInput from "$lib/components/ui/money-input.svelte";
  import Textarea from "$lib/components/ui/textarea.svelte";
  import { t } from "$lib/i18n";

  // ---- Informatic counts ---------------------------------------------------
  // Product + purchase alerts share the alert.acknowledge gate, so they ride a
  // single document. Reorder needs report.sales.view — its own query. Each is
  // fetched client-side, guarded by permission, so a viewer missing a gate
  // simply doesn't see (or fetch) that card rather than erroring the page.
  const DashboardAlerts = graphql(`
    query DashboardAlerts {
      productAlerts(acknowledged: false) {
        id
      }
      purchaseAlerts(acknowledged: false) {
        id
      }
    }
  `);

  const DashboardReorder = graphql(`
    query DashboardReorder {
      reorderSuggestions(status: open) {
        id
      }
    }
  `);

  const DashboardOrderDumps = graphql(`
    query DashboardOrderDumps {
      orderDumps(status: pending, limit: 500) {
        id
      }
    }
  `);

  const DashAddOrderDumps = graphql(`
    mutation DashAddOrderDumps($input: AddOrderDumpsInput!) {
      addOrderDumps(input: $input) {
        id
      }
    }
  `);

  // ---- Cash-shortcut pickers -----------------------------------------------
  // Loaded lazily the first time a card's panel opens — these lists can be
  // large and most dashboard visits never touch them.
  const DashTrackingAccounts = graphql(`
    query DashTrackingAccounts {
      trackingAccounts(includeArchived: false) {
        id
        name
        balanceMinor
      }
    }
  `);

  const DashVendors = graphql(`
    query DashVendors {
      vendors {
        id
        name
        balanceMinor
        archivedAt
      }
    }
  `);

  const DashCustomers = graphql(`
    query DashCustomers {
      customers {
        id
        name
        balanceMinor
        archivedAt
      }
    }
  `);

  // ---- Cash-shortcut mutations ---------------------------------------------
  // Distinct operation names from the detail-page documents (Houdini requires
  // unique names); they hit the same API fields.
  const RecordTrackingDeposit = graphql(`
    mutation DashRecordTrackingDeposit(
      $accountId: ID!
      $amountMinor: Float!
      $note: String
    ) {
      recordTrackingDeposit(
        accountId: $accountId
        amountMinor: $amountMinor
        note: $note
      ) {
        id
        balanceMinor
      }
    }
  `);

  const RecordTrackingPayout = graphql(`
    mutation DashRecordTrackingPayout(
      $accountId: ID!
      $amountMinor: Float!
      $note: String
    ) {
      recordTrackingPayout(
        accountId: $accountId
        amountMinor: $amountMinor
        note: $note
      ) {
        id
        balanceMinor
      }
    }
  `);

  const RecordVendorPayment = graphql(`
    mutation DashRecordVendorPayment(
      $vendorId: ID!
      $amountMinor: Float!
      $note: String
    ) {
      recordVendorPayment(
        vendorId: $vendorId
        amountMinor: $amountMinor
        note: $note
      ) {
        id
        balanceMinor
      }
    }
  `);

  const RecordDebtPayment = graphql(`
    mutation DashRecordDebtPayment(
      $customerId: ID!
      $amountMinor: Float!
      $note: String
    ) {
      recordDebtPayment(
        customerId: $customerId
        amountMinor: $amountMinor
        note: $note
      ) {
        id
        balanceMinor
      }
    }
  `);

  const AdjustCustomerBalance = graphql(`
    mutation DashAdjustCustomerBalance(
      $customerId: ID!
      $amountMinor: Float!
      $note: String!
    ) {
      adjustCustomerBalance(
        customerId: $customerId
        amountMinor: $amountMinor
        note: $note
      ) {
        id
        balanceMinor
      }
    }
  `);

  // ---- Viewer permissions --------------------------------------------------
  const viewer = $derived(page.data.user as Viewer | undefined);
  const has = (key: string) => !!viewer && viewer.permissions.includes(key);

  const canSeeAlerts = $derived(has("alert.acknowledge"));
  const canSeeReorder = $derived(has("report.sales.view"));
  const canSeeOrderDumps = $derived(
    !!viewer &&
      (viewer.isRoot || has("purchase.edit") || has("purchase.create")),
  );

  // A cash card needs both the list query's gate (for its picker) and at least
  // one action gate. Buttons inside are then gated on their own action.
  const canTrackList = $derived(has("tracking_account.edit"));
  const canTrackIn = $derived(has("tracking_account.deposit"));
  const canTrackOut = $derived(has("tracking_account.payout"));
  const showTracking = $derived(canTrackList && (canTrackIn || canTrackOut));

  const canVendorList = $derived(has("vendor.edit"));
  const canVendorOut = $derived(has("vendor.record_payment"));
  const showVendor = $derived(canVendorList && canVendorOut);

  const canCustomerList = $derived(has("customer.edit"));
  const canCustIn = $derived(has("debt.record_payment"));
  const canCustOut = $derived(has("customer.adjustment"));
  const showCustomer = $derived(canCustomerList && (canCustIn || canCustOut));

  const hasCashCard = $derived(showTracking || showVendor || showCustomer);

  // ---- Count reads ---------------------------------------------------------
  const productAlertCount = $derived(
    $DashboardAlerts.data?.productAlerts.length ?? null,
  );
  const purchaseAlertCount = $derived(
    $DashboardAlerts.data?.purchaseAlerts.length ?? null,
  );
  const reorderCount = $derived(
    $DashboardReorder.data?.reorderSuggestions.length ?? null,
  );
  const pendingDumpCount = $derived(
    $DashboardOrderDumps.data?.orderDumps.length ?? null,
  );

  function loadCounts(networkOnly = false) {
    const opts = networkOnly ? { policy: CachePolicy.NetworkOnly } : undefined;
    if (canSeeAlerts) DashboardAlerts.fetch(opts);
    if (canSeeReorder) DashboardReorder.fetch(opts);
    if (canSeeOrderDumps) DashboardOrderDumps.fetch(opts);
  }

  // ---- Order dump quick-entry ----------------------------------------------
  let dumpOpen = $state(false);
  let dumpText = $state("");
  let dumpBusy = $state(false);
  let dumpFeedback = $state<{ ok: boolean; text: string } | null>(null);

  async function submitDump() {
    const text = dumpText.trim();
    if (!text || dumpBusy) return;
    dumpBusy = true;
    dumpFeedback = null;
    try {
      const res = await DashAddOrderDumps.mutate({
        input: { text, source: "console" },
      });
      if (res.errors?.length) {
        dumpFeedback = { ok: false, text: res.errors[0].message };
        return;
      }
      const savedCount = res.data?.addOrderDumps.length ?? 1;
      dumpText = "";
      dumpOpen = false;
      dumpFeedback = {
        ok: true,
        text: t("dashboard.dumpSaved", { count: savedCount }),
      };
      await DashboardOrderDumps.fetch({ policy: CachePolicy.NetworkOnly });
    } catch (e) {
      dumpFeedback = {
        ok: false,
        text: e instanceof Error ? e.message : String(e),
      };
    } finally {
      dumpBusy = false;
    }
  }

  function focusTextarea(node: HTMLElement) {
    queueMicrotask(() => node.querySelector("textarea")?.focus());
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    if (!canSeeOrderDumps) return;
    const isOrderDumpKey =
      e.key === "F8" || ((e.ctrlKey || e.metaKey) && e.key === "'");
    if (!isOrderDumpKey) return;
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }
    e.preventDefault();
    dumpOpen = !dumpOpen;
    dumpFeedback = null;
  }

  onMount(() => loadCounts());
  // Counts drift while the tab is hidden (the nightly scan, another buyer's
  // work) — refresh from the network when the operator returns.
  refetchOnVisible(() => loadCounts(true));

  // ---- Cash quick-entry ----------------------------------------------------
  type CashKind = "tracking" | "vendor" | "customer";
  type CashDir = "in" | "out";

  let cashOpen = $state<{ kind: CashKind; dir: CashDir } | null>(null);
  let cashTargetId = $state("");
  let cashAmount = $state<number | null>(null);
  let cashNote = $state("");
  let cashBusy = $state(false);
  let cashFeedback = $state<{
    ok: boolean;
    dir?: CashDir;
    text: string;
    targetName?: string;
    before?: number;
    after?: number;
    balanceLabel?: string;
    href?: string;
  } | null>(null);

  const round2 = (n: number) => Math.round(n * 100) / 100;

  const selectedEntity = $derived.by(() => {
    if (!cashOpen || !cashTargetId) return null;
    if (cashOpen.kind === "tracking") {
      const row = ($DashTrackingAccounts.data?.trackingAccounts ?? []).find(
        (a) => a.id === cashTargetId,
      );
      return row
        ? {
            id: row.id,
            name: row.name,
            balanceMinor: row.balanceMinor,
            balanceLabel: t("dashboard.balanceLabel"),
            href: `/tracking/${row.id}`,
          }
        : null;
    }
    if (cashOpen.kind === "vendor") {
      const row = ($DashVendors.data?.vendors ?? []).find(
        (v) => v.id === cashTargetId,
      );
      return row
        ? {
            id: row.id,
            name: row.name,
            balanceMinor: row.balanceMinor,
            balanceLabel: t("dashboard.owedLabel"),
            href: `/vendors/${row.id}`,
          }
        : null;
    }
    const row = ($DashCustomers.data?.customers ?? []).find(
      (c) => c.id === cashTargetId,
    );
    return row
      ? {
          id: row.id,
          name: row.name,
          balanceMinor: row.balanceMinor,
          balanceLabel: t("dashboard.arLabel"),
          href: `/customers/${row.id}`,
        }
      : null;
  });

  const cashPreview = $derived.by(() => {
    if (!cashOpen || !selectedEntity || !cashAmount || cashAmount <= 0) {
      return null;
    }
    const amt = Math.abs(cashAmount);
    const before = selectedEntity.balanceMinor;
    // Exact ledger sign math matching API services:
    // - tracking in (deposit): +amt; tracking out (payout): -amt
    // - vendor out (payment): -amt (reduces AP owed)
    // - customer in (debt payment): -amt (reduces AR); customer out (cash loan): +amt
    const delta =
      cashOpen.kind === "tracking"
        ? cashOpen.dir === "in"
          ? amt
          : -amt
        : cashOpen.kind === "vendor"
          ? -amt
          : cashOpen.dir === "in"
            ? -amt
            : amt;
    return {
      name: selectedEntity.name,
      balanceLabel: selectedEntity.balanceLabel,
      before,
      after: round2(before + delta),
      delta,
      amt,
    };
  });

  let trackingLoaded = $state(false);
  let vendorsLoaded = $state(false);
  let customersLoaded = $state(false);

  const trackingOptions = $derived(
    ($DashTrackingAccounts.data?.trackingAccounts ?? []).map((a) => ({
      value: a.id,
      label: `${a.name} · ${formatMoney(a.balanceMinor)}`,
    })),
  );
  const vendorOptions = $derived(
    ($DashVendors.data?.vendors ?? [])
      .filter((v) => !v.archivedAt)
      .map((v) => ({
        value: v.id,
        label: `${v.name} · owe ${formatMoney(v.balanceMinor)}`,
      })),
  );
  const customerOptions = $derived(
    ($DashCustomers.data?.customers ?? [])
      .filter((c) => !c.archivedAt)
      .map((c) => ({
        value: c.id,
        label: `${c.name} · AR ${formatMoney(c.balanceMinor)}`,
      })),
  );

  const activeOptions = $derived(
    cashOpen?.kind === "tracking"
      ? trackingOptions
      : cashOpen?.kind === "vendor"
        ? vendorOptions
        : cashOpen?.kind === "customer"
          ? customerOptions
          : [],
  );
  const activeLoading = $derived(
    cashOpen?.kind === "tracking"
      ? $DashTrackingAccounts.fetching
      : cashOpen?.kind === "vendor"
        ? $DashVendors.fetching
        : cashOpen?.kind === "customer"
          ? $DashCustomers.fetching
          : false,
  );

  function openCash(kind: CashKind, dir: CashDir) {
    // Toggle the same button closed.
    if (cashOpen?.kind === kind && cashOpen?.dir === dir) {
      cashOpen = null;
      return;
    }
    const sameKind = cashOpen?.kind === kind;
    cashOpen = { kind, dir };
    if (!sameKind) {
      cashTargetId = "";
      cashAmount = null;
      cashNote = "";
    }
    cashFeedback = null;
    if (kind === "tracking" && !trackingLoaded) {
      trackingLoaded = true;
      DashTrackingAccounts.fetch();
    } else if (kind === "vendor" && !vendorsLoaded) {
      vendorsLoaded = true;
      DashVendors.fetch();
    } else if (kind === "customer" && !customersLoaded) {
      customersLoaded = true;
      DashCustomers.fetch();
    }
  }

  async function submitCash() {
    if (!cashOpen || !cashTargetId || !cashAmount || cashAmount <= 0) return;
    const { kind, dir } = cashOpen;
    const target = selectedEntity;
    const amt = Math.abs(cashAmount);
    const note = cashNote.trim();
    cashBusy = true;
    cashFeedback = null;
    try {
      let errors: readonly { message: string }[] | null | undefined;
      let afterBalance: number | undefined;
      if (kind === "tracking" && dir === "in") {
        const res = await RecordTrackingDeposit.mutate({
          accountId: cashTargetId,
          amountMinor: amt,
          note: note || null,
        });
        errors = res.errors;
        afterBalance = res.data?.recordTrackingDeposit.balanceMinor;
      } else if (kind === "tracking") {
        const res = await RecordTrackingPayout.mutate({
          accountId: cashTargetId,
          amountMinor: amt,
          note: note || null,
        });
        errors = res.errors;
        afterBalance = res.data?.recordTrackingPayout.balanceMinor;
      } else if (kind === "vendor") {
        const res = await RecordVendorPayment.mutate({
          vendorId: cashTargetId,
          amountMinor: amt,
          note: note || null,
        });
        errors = res.errors;
        afterBalance = res.data?.recordVendorPayment.balanceMinor;
      } else if (kind === "customer" && dir === "in") {
        const res = await RecordDebtPayment.mutate({
          customerId: cashTargetId,
          amountMinor: amt,
          note: note || null,
        });
        errors = res.errors;
        afterBalance = res.data?.recordDebtPayment.balanceMinor;
      } else {
        // Customer "out": cash lent to the customer with no goods — raises
        // their AR. adjustCustomerBalance needs a note, so default one in.
        const res = await AdjustCustomerBalance.mutate({
          customerId: cashTargetId,
          amountMinor: amt,
          note: note || "Cash loan",
        });
        errors = res.errors;
        afterBalance = res.data?.adjustCustomerBalance.balanceMinor;
      }
      if (errors?.length) {
        cashFeedback = { ok: false, text: errors[0].message };
        return;
      }
      const recordedMsg =
        dir === "in"
          ? t("dashboard.cashInRecorded", { amount: formatMoney(amt) })
          : t("dashboard.cashOutRecorded", { amount: formatMoney(amt) });
      cashFeedback = {
        ok: true,
        dir,
        text: recordedMsg,
        targetName: target?.name,
        before: target?.balanceMinor,
        after: afterBalance,
        balanceLabel: target?.balanceLabel,
        href: target?.href,
      };
      cashOpen = null;
      cashTargetId = "";
      cashAmount = null;
      cashNote = "";
      // Refresh the picker so the next entry shows the updated balance.
      if (kind === "tracking")
        await DashTrackingAccounts.fetch({ policy: CachePolicy.NetworkOnly });
      else if (kind === "vendor")
        await DashVendors.fetch({ policy: CachePolicy.NetworkOnly });
      else await DashCustomers.fetch({ policy: CachePolicy.NetworkOnly });
    } catch (e) {
      cashFeedback = { ok: false, text: e instanceof Error ? e.message : String(e) };
    } finally {
      cashBusy = false;
    }
  }

  const panelHint = $derived(
    !cashOpen
      ? ""
      : cashOpen.kind === "tracking"
        ? cashOpen.dir === "in"
          ? t("dashboard.hintTrackingIn")
          : t("dashboard.hintTrackingOut")
        : cashOpen.kind === "vendor"
          ? t("dashboard.hintVendor")
          : cashOpen.dir === "in"
            ? t("dashboard.hintCustomerIn")
            : t("dashboard.hintCustomerOut"),
  );

  const pickerPlaceholder = $derived(
    cashOpen?.kind === "tracking"
      ? t("dashboard.searchAccount")
      : cashOpen?.kind === "vendor"
        ? t("dashboard.searchVendor")
        : t("dashboard.searchCustomer"),
  );

  const isOpen = (kind: CashKind, dir: CashDir) =>
    cashOpen?.kind === kind && cashOpen?.dir === dir;
</script>

<svelte:head><title>{t("dashboard.pageTitle")}</title></svelte:head>
<svelte:window onkeydown={handleWindowKeydown} />

<div class="space-y-5">
  <div>
    <h1 class="text-xl font-semibold">{t("dashboard.title")}</h1>
    <p class="text-sm text-muted-foreground">
      {t("dashboard.subtitle")}
    </p>
  </div>

  <div class="grid gap-5 lg:grid-cols-2">
    <!-- Column: needs attention --------------------------------------------->
    <section class="space-y-3">
      <h2
        class="px-1 text-xs font-medium tracking-wider text-muted-foreground uppercase"
      >
        {t("dashboard.needsAttention")}
      </h2>

      {#if !canSeeAlerts && !canSeeReorder && !canSeeOrderDumps}
        <p class="rounded-lg border bg-card p-4 text-sm text-muted-foreground">
          {t("dashboard.noAccess")}
        </p>
      {/if}

      {#if canSeeOrderDumps}
        <div
          class="rounded-lg border bg-card overflow-hidden"
          data-testid="dashboard-order-dump-card"
        >
          <div class="flex items-center gap-3 p-4">
            <a
              href="/order-dumps"
              class="flex flex-1 min-w-0 items-center gap-4 transition-opacity hover:opacity-80"
            >
              <span
                class="flex size-10 shrink-0 items-center justify-center rounded-md
                  {pendingDumpCount && pendingDumpCount > 0
                  ? 'bg-amber-100 text-amber-700'
                  : 'bg-muted text-muted-foreground'}"
              >
                <Inbox class="size-5" />
              </span>
              <div class="flex-1 min-w-0">
                <p class="text-sm font-medium">{t("dashboard.orderDumps")}</p>
                <p class="text-xs text-muted-foreground">
                  {t("dashboard.reviewOrderDumps")}
                </p>
              </div>
              <span class="text-2xl font-semibold tabular-nums">
                {#if pendingDumpCount === null}
                  <span class="text-base text-muted-foreground">
                    {$DashboardOrderDumps.fetching ? "…" : "—"}
                  </span>
                {:else}
                  {pendingDumpCount}
                {/if}
              </span>
            </a>
            <Button
              size="sm"
              variant={dumpOpen ? "default" : "outline"}
              disabled={dumpBusy}
              onclick={() => {
                dumpOpen = !dumpOpen;
                dumpFeedback = null;
              }}
            >
              <Plus class="size-4" />
              {t("dashboard.quickDump")}
            </Button>
          </div>

          {#if dumpFeedback}
            <p
              class="border-t px-4 py-2 text-xs {dumpFeedback.ok
                ? 'bg-emerald-50/60 text-emerald-700'
                : 'bg-destructive/10 text-destructive'}"
            >
              {dumpFeedback.text}
            </p>
          {/if}

          {#if dumpOpen}
            <div use:focusTextarea class="border-t bg-muted/40 p-3 space-y-2">
              <Textarea
                rows={3}
                placeholder={t("orderDumps.addPlaceholder")}
                bind:value={dumpText}
                disabled={dumpBusy}
                onkeydown={(e: KeyboardEvent) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                    e.preventDefault();
                    submitDump();
                  } else if (e.key === "Escape") {
                    dumpOpen = false;
                  }
                }}
              />
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs text-muted-foreground">
                  {t("orderDumps.addHelper")}
                </span>
                <div class="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={dumpBusy}
                    onclick={() => (dumpOpen = false)}
                  >
                    {t("common.cancel")}
                  </Button>
                  <Button
                    size="sm"
                    disabled={dumpBusy || !dumpText.trim()}
                    onclick={submitDump}
                  >
                    {t("orderDumps.saveLines")}
                  </Button>
                </div>
              </div>
            </div>
          {/if}
        </div>
      {/if}

      {#if canSeeAlerts}
        {@render infoCard(
          TriangleAlert,
          t("dashboard.productAlerts"),
          t("dashboard.openAlerts"),
          "/alerts",
          productAlertCount,
          $DashboardAlerts.fetching,
        )}
        {@render infoCard(
          ClipboardList,
          t("dashboard.purchaseAlerts"),
          t("dashboard.openAlerts"),
          "/alerts",
          purchaseAlertCount,
          $DashboardAlerts.fetching,
        )}
      {/if}

      {#if canSeeReorder}
        {@render infoCard(
          PackageSearch,
          t("dashboard.reorderSuggestions"),
          t("dashboard.reviewReorder"),
          "/reorder",
          reorderCount,
          $DashboardReorder.fetching,
        )}
      {/if}
    </section>

    <!-- Column: cash shortcuts ---------------------------------------------->
    <section class="space-y-3">
      <h2
        class="px-1 text-xs font-medium tracking-wider text-muted-foreground uppercase"
      >
        {t("dashboard.cashShortcuts")}
      </h2>

      {#if cashFeedback}
        <div
          data-testid="dashboard-cash-feedback"
          class="rounded-lg border px-3.5 py-2.5 text-xs flex items-start justify-between gap-3 {!cashFeedback.ok
            ? 'border-destructive/40 bg-destructive/10 text-destructive'
            : cashFeedback.dir === 'in'
              ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
              : 'border-rose-300 bg-rose-50 text-rose-950'}"
        >
          <div class="flex items-start gap-2 min-w-0">
            {#if cashFeedback.ok}
              <CheckCircle2
                class="size-4 shrink-0 mt-0.5 {cashFeedback.dir === 'in'
                  ? 'text-emerald-600'
                  : 'text-rose-600'}"
              />
            {/if}
            <div class="space-y-0.5 min-w-0">
              <p class="font-semibold">{cashFeedback.text}</p>
              {#if cashFeedback.ok && cashFeedback.targetName && cashFeedback.after !== undefined}
                <p class="text-xs opacity-90 flex items-center gap-1.5 flex-wrap">
                  <span class="font-medium">{cashFeedback.targetName}</span>
                  <span>· {cashFeedback.balanceLabel ?? t("dashboard.balanceLabel")}:</span>
                  {#if cashFeedback.before !== undefined}
                    <span class="tabular-nums opacity-75">{formatMoney(cashFeedback.before)}</span>
                    <ArrowRight class="size-3 inline shrink-0" />
                  {/if}
                  <span class="font-semibold tabular-nums">{formatMoney(cashFeedback.after)}</span>
                  {#if cashFeedback.href}
                    <a
                      href={cashFeedback.href}
                      class="ml-1 underline font-semibold hover:opacity-80"
                    >
                      {t("dashboard.viewLedger")}
                    </a>
                  {/if}
                </p>
              {/if}
            </div>
          </div>
          <button
            type="button"
            class="rounded p-0.5 opacity-60 hover:opacity-100 shrink-0"
            aria-label={t("common.close")}
            onclick={() => (cashFeedback = null)}
          >
            <X class="size-3.5" />
          </button>
        </div>
      {/if}

      {#if !hasCashCard}
        <p class="rounded-lg border bg-card p-4 text-sm text-muted-foreground">
          {t("dashboard.noPermission")}
        </p>
      {/if}

      {#if showTracking}
        {@render cashCard(Landmark, t("dashboard.trackingAccounts"), "tracking", canTrackIn, canTrackOut)}
      {/if}
      {#if showVendor}
        {@render cashCard(Truck, t("dashboard.vendorPayment"), "vendor", false, true)}
      {/if}
      {#if showCustomer}
        {@render cashCard(Users, t("dashboard.customerCash"), "customer", canCustIn, canCustOut)}
      {/if}
    </section>
  </div>
</div>

<!-- Informatic count card: icon + label, big count, links to its screen. -->
{#snippet infoCard(
  Icon: Component<{ class?: string }>,
  label: string,
  hint: string,
  href: string,
  count: number | null,
  fetching: boolean,
)}
  <a
    {href}
    class="flex items-center gap-4 rounded-lg border bg-card p-4 transition-colors hover:bg-accent/50"
  >
    <span
      class="flex size-10 shrink-0 items-center justify-center rounded-md
        {count && count > 0
        ? 'bg-amber-100 text-amber-700'
        : 'bg-muted text-muted-foreground'}"
    >
      <Icon class="size-5" />
    </span>
    <div class="flex-1">
      <p class="text-sm font-medium">{label}</p>
      <p class="text-xs text-muted-foreground">{hint}</p>
    </div>
    <span class="text-2xl font-semibold tabular-nums">
      {#if count === null}
        <span class="text-base text-muted-foreground">{fetching ? "…" : "—"}</span>
      {:else}
        {count}
      {/if}
    </span>
  </a>
{/snippet}

<!-- Cash card: header + In/Out buttons; clicking one expands a quick-entry
     panel below for picking the entity, amount, and note. -->
{#snippet cashCard(
  Icon: Component<{ class?: string }>,
  title: string,
  kind: CashKind,
  showIn: boolean,
  showOut: boolean,
  )}
  <div class="rounded-lg border bg-card p-4">
    <div class="flex items-center gap-3">
      <span
        class="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
      >
        <Icon class="size-5" />
      </span>
      <p class="flex-1 text-sm font-medium">{title}</p>
      <div class="flex gap-2">
        {#if showIn}
          <Button
            size="sm"
            variant="outline"
            class={isOpen(kind, "in")
              ? "border-emerald-600 bg-emerald-600 text-white hover:bg-emerald-700 hover:text-white shadow-xs"
              : "border-emerald-300 bg-emerald-50/70 text-emerald-800 hover:bg-emerald-100 hover:text-emerald-900"}
            disabled={cashBusy}
            onclick={() => openCash(kind, "in")}
          >
            <CirclePlus class="size-4" /> {t("dashboard.cashIn")}
          </Button>
        {/if}
        {#if showOut}
          <Button
            size="sm"
            variant="outline"
            class={isOpen(kind, "out")
              ? "border-rose-600 bg-rose-600 text-white hover:bg-rose-700 hover:text-white shadow-xs"
              : "border-rose-300 bg-rose-50/70 text-rose-800 hover:bg-rose-100 hover:text-rose-900"}
            disabled={cashBusy}
            onclick={() => openCash(kind, "out")}
          >
            <CircleMinus class="size-4" /> {t("dashboard.cashOut")}
          </Button>
        {/if}
      </div>
    </div>

    {#if cashOpen?.kind === kind}
      {@const isIn = cashOpen.dir === "in"}
      <div
        data-testid="dashboard-cash-panel"
        class="mt-3 space-y-2.5 rounded-md border border-l-4 p-3 {isIn
          ? 'border-emerald-300 border-l-emerald-500 bg-emerald-50/50'
          : 'border-rose-300 border-l-rose-500 bg-rose-50/50'}"
      >
        <div class="flex items-center gap-2 flex-wrap">
          <span
            class="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-white {isIn
              ? 'bg-emerald-600'
              : 'bg-rose-600'}"
          >
            {#if isIn}
              <CirclePlus class="size-3" /> {t("dashboard.cashIn")}
            {:else}
              <CircleMinus class="size-3" /> {t("dashboard.cashOut")}
            {/if}
          </span>
          <p class="text-xs {isIn ? 'text-emerald-900/80' : 'text-rose-900/80'}">
            {panelHint}
          </p>
        </div>

        <div class="space-y-2">
          <Combobox
            options={activeOptions}
            bind:value={cashTargetId}
            placeholder={activeLoading ? t("common.loading") : pickerPlaceholder}
            disabled={cashBusy}
          />

          {#if cashPreview}
            <div
              data-testid="dashboard-cash-preview"
              class="rounded border px-2.5 py-1.5 text-xs flex items-center justify-between gap-2 flex-wrap bg-background/90 {isIn
                ? 'border-emerald-200 text-emerald-950'
                : 'border-rose-200 text-rose-950'}"
            >
              <span class="font-medium truncate">
                {cashPreview.name} · {cashPreview.balanceLabel}
              </span>
              <span class="flex items-center gap-1.5 tabular-nums shrink-0">
                <span class="text-muted-foreground">{formatMoney(cashPreview.before)}</span>
                <ArrowRight class="size-3 text-muted-foreground" />
                <span class="font-semibold">{formatMoney(cashPreview.after)}</span>
                <span
                  class="rounded px-1.5 py-0.5 text-[11px] font-semibold {cashPreview.delta >= 0
                    ? 'bg-emerald-100 text-emerald-800'
                    : 'bg-rose-100 text-rose-800'}"
                >
                  {cashPreview.delta >= 0 ? "+" : "−"}{formatMoney(Math.abs(cashPreview.delta))}
                </span>
              </span>
            </div>
          {/if}

          <div class="flex items-end gap-2 flex-wrap">
            <label class="space-y-1">
              <span class="text-xs font-medium">{t("dashboard.amountLabel")}</span>
              <MoneyInput bind:value={cashAmount} class="w-40 bg-background" disabled={cashBusy} />
            </label>
            <label class="flex-1 min-w-36 space-y-1">
              <span class="text-xs font-medium">
                {cashOpen.kind === "customer" && cashOpen.dir === "out"
                  ? t("dashboard.noteDefaultLoan")
                  : t("dashboard.noteOptional")}
              </span>
              <Input bind:value={cashNote} class="bg-background" disabled={cashBusy} />
            </label>
            <Button
              size="sm"
              class={isIn
                ? "bg-emerald-600 text-white hover:bg-emerald-700"
                : "bg-rose-600 text-white hover:bg-rose-700"}
              disabled={cashBusy || !cashTargetId || !cashAmount || cashAmount <= 0}
              onclick={submitCash}
            >
              {isIn ? t("dashboard.recordCashIn") : t("dashboard.recordCashOut")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={cashBusy}
              onclick={() => (cashOpen = null)}
            >
              {t("common.cancel")}
            </Button>
          </div>
        </div>
      </div>
    {/if}
  </div>
{/snippet}
