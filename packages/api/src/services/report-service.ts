// Report service: read-only aggregations over the existing ledgers, orders,
// and sessions — sales volume, cost/margin, AR/AP aging, cash-drawer variance.
// No schema of its own; nothing here writes. Retail data volumes are small,
// so each report loads the rows it needs and aggregates in JS.

import { and, eq, gte, isNull, lte } from "drizzle-orm";
import { customerLedger, customers } from "../db/schema/customers.ts";
import { orderItems, orders } from "../db/schema/orders.ts";
import { pointsOfSale, posSessions } from "../db/schema/pos.ts";
import { vendorLedger, vendors } from "../db/schema/vendors.ts";
import { db } from "../lib/db.ts";
import { roundMoney } from "../lib/money.ts";

const MS_PER_DAY = 86_400_000;

/** A reporting period given as inclusive `YYYY-MM-DD` date strings. */
export interface DateRange {
  periodStart: string;
  periodEnd: string;
}

/** Resolve a date-string range to inclusive timestamp bounds. */
function rangeBounds(range: DateRange): { start: Date; end: Date } {
  return {
    start: new Date(`${range.periodStart}T00:00:00.000`),
    end: new Date(`${range.periodEnd}T23:59:59.999`),
  };
}

// --- Sales / cost / margin (one shared scan over the period) ---

interface PeriodAggregate {
  orderCount: number;
  itemsSoldQty: number;
  revenueMinor: number;
  cogsMinor: number;
  byDay: Map<
    string,
    { orderIds: Set<string>; revenueMinor: number; cogsMinor: number }
  >;
}

/**
 * Scan non-voided line items of non-cancelled orders closed within the
 * period; the basis for the sales and profit reports.
 */
async function aggregatePeriod(range: DateRange): Promise<PeriodAggregate> {
  const { start, end } = rangeBounds(range);
  const rows = await db
    .select({
      orderId: orderItems.orderId,
      closedAt: orders.closedAt,
      priceMinor: orderItems.snapshotPriceMinor,
      costMinor: orderItems.snapshotCostMinor,
      qty: orderItems.qty,
      discountMinor: orderItems.discountMinor,
      attributionMinor: orderItems.attributionAmountMinor,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(
      and(
        isNull(orders.cancelledAt),
        isNull(orderItems.voidedAt),
        gte(orders.closedAt, start),
        lte(orders.closedAt, end),
      ),
    );

  const agg: PeriodAggregate = {
    orderCount: 0,
    itemsSoldQty: 0,
    revenueMinor: 0,
    cogsMinor: 0,
    byDay: new Map(),
  };
  const orderIds = new Set<string>();
  for (const r of rows) {
    // Net the tracking-account cut out of the shop's own revenue: a full-mode
    // attributed line nets to 0, a percent line keeps the shop's share. COGS is
    // untouched — the product cost the shop paid is real either way. Return
    // lines carry negative qty *and* attribution, so this reverses cleanly.
    const lineRevenue = r.priceMinor * r.qty - r.discountMinor - r.attributionMinor;
    const lineCogs = r.costMinor * r.qty;
    agg.revenueMinor += lineRevenue;
    agg.cogsMinor += lineCogs;
    agg.itemsSoldQty += r.qty;
    orderIds.add(r.orderId);

    const day = (r.closedAt ?? start).toISOString().slice(0, 10);
    const bucket =
      agg.byDay.get(day) ?? { orderIds: new Set(), revenueMinor: 0, cogsMinor: 0 };
    bucket.orderIds.add(r.orderId);
    bucket.revenueMinor += lineRevenue;
    bucket.cogsMinor += lineCogs;
    agg.byDay.set(day, bucket);
  }
  agg.orderCount = orderIds.size;
  return agg;
}

export interface SalesReport {
  periodStart: string;
  periodEnd: string;
  orderCount: number;
  itemsSoldQty: number;
  revenueMinor: number;
  byDay: { date: string; orderCount: number; revenueMinor: number }[];
}

/** Sales volume: order count, units sold, revenue — total and by day. */
export async function salesReport(range: DateRange): Promise<SalesReport> {
  const agg = await aggregatePeriod(range);
  const byDay = [...agg.byDay.entries()]
    .map(([date, b]) => ({
      date,
      orderCount: b.orderIds.size,
      revenueMinor: b.revenueMinor,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return {
    periodStart: range.periodStart,
    periodEnd: range.periodEnd,
    orderCount: agg.orderCount,
    itemsSoldQty: agg.itemsSoldQty,
    revenueMinor: agg.revenueMinor,
    byDay,
  };
}

export interface ProfitReport {
  periodStart: string;
  periodEnd: string;
  revenueMinor: number;
  cogsMinor: number;
  grossMarginMinor: number;
  /** Gross margin as basis points of revenue; 0 when revenue is 0. */
  marginBps: number;
  byDay: { date: string; revenueMinor: number; cogsMinor: number }[];
}

/** Cost / margin: revenue vs COGS (snapshot WAC) and the resulting margin. */
export async function profitReport(range: DateRange): Promise<ProfitReport> {
  const agg = await aggregatePeriod(range);
  const grossMarginMinor = agg.revenueMinor - agg.cogsMinor;
  const byDay = [...agg.byDay.entries()]
    .map(([date, b]) => ({
      date,
      revenueMinor: b.revenueMinor,
      cogsMinor: b.cogsMinor,
    }))
    .sort((a, b) => a.date.localeCompare(b.date));
  return {
    periodStart: range.periodStart,
    periodEnd: range.periodEnd,
    revenueMinor: agg.revenueMinor,
    cogsMinor: agg.cogsMinor,
    grossMarginMinor,
    marginBps:
      agg.revenueMinor === 0
        ? 0
        : Math.round((grossMarginMinor / agg.revenueMinor) * 10000),
    byDay,
  };
}

// --- Per-session variant breakdown ---

export interface SessionVariantSaleRow {
  /** Null when the variant was hard-deleted; snapshot fields still identify it. */
  variantId: string | null;
  productName: string;
  variantLabel: string | null;
  sku: string;
  /** Units sold in the variant's smallest unit; nets returns. */
  qtySold: number;
  /** Gross revenue — the sale price (price×qty − discount), before any worker cut. */
  revenueMinor: number;
  /** COGS — snapshot WAC × qty. */
  costMinor: number;
}

/**
 * Per-variant units / revenue / cost for one POS session. Scans non-voided lines
 * of the session's non-cancelled orders and groups by variant — return lines
 * (negative qty/revenue/cost) net cleanly, bundle lines arrive pre-exploded per
 * component variant. This is a quick lookup of what each variant rang up for, so
 * revenue is the gross sale price (price×qty − discount); unlike the aggregate
 * sales/profit reports, it does NOT net out the tracking-account attribution.
 * Sorted by revenue, descending.
 */
export async function sessionVariantSales(
  sessionId: string,
): Promise<SessionVariantSaleRow[]> {
  const rows = await db
    .select({
      variantId: orderItems.variantId,
      productName: orderItems.snapshotProductName,
      variantLabel: orderItems.snapshotVariantLabel,
      sku: orderItems.snapshotProductSku,
      priceMinor: orderItems.snapshotPriceMinor,
      costMinor: orderItems.snapshotCostMinor,
      qty: orderItems.qty,
      discountMinor: orderItems.discountMinor,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(
      and(
        eq(orders.posSessionId, sessionId),
        isNull(orders.cancelledAt),
        isNull(orderItems.voidedAt),
      ),
    );

  return groupVariantRows(rows);
}

/**
 * Per-variant units / revenue / cost for every non-cancelled order closed
 * within the period — the same gross-sale-price grouping as
 * {@link sessionVariantSales}, but scoped to a date range instead of one POS
 * session, so the shop can see which variant sold the most. Sorted by revenue,
 * descending.
 */
export async function variantSalesReport(
  range: DateRange,
): Promise<SessionVariantSaleRow[]> {
  const { start, end } = rangeBounds(range);
  const rows = await db
    .select({
      variantId: orderItems.variantId,
      productName: orderItems.snapshotProductName,
      variantLabel: orderItems.snapshotVariantLabel,
      sku: orderItems.snapshotProductSku,
      priceMinor: orderItems.snapshotPriceMinor,
      costMinor: orderItems.snapshotCostMinor,
      qty: orderItems.qty,
      discountMinor: orderItems.discountMinor,
    })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(
      and(
        isNull(orders.cancelledAt),
        isNull(orderItems.voidedAt),
        gte(orders.closedAt, start),
        lte(orders.closedAt, end),
      ),
    );

  return groupVariantRows(rows);
}

interface VariantLineRow {
  variantId: string | null;
  productName: string;
  variantLabel: string | null;
  sku: string;
  priceMinor: number;
  costMinor: number;
  qty: number;
  discountMinor: number;
}

/** Group gross-sale-price lines by variant; shared by both variant reports. */
function groupVariantRows(rows: VariantLineRow[]): SessionVariantSaleRow[] {
  const byVariant = new Map<string, SessionVariantSaleRow>();
  for (const r of rows) {
    // A hard-deleted variant leaves variantId null; bucket those by sku so they
    // don't all collapse into one row.
    const key = r.variantId ?? `sku:${r.sku}`;
    const entry = byVariant.get(key) ?? {
      variantId: r.variantId,
      productName: r.productName,
      variantLabel: r.variantLabel,
      sku: r.sku,
      qtySold: 0,
      revenueMinor: 0,
      costMinor: 0,
    };
    entry.qtySold += r.qty;
    // Gross sale price — a quick lookup of what the variant rang up for. The
    // worker's cut (attribution) is netted out only by the aggregate reports.
    entry.revenueMinor += r.priceMinor * r.qty - r.discountMinor;
    entry.costMinor += r.costMinor * r.qty;
    byVariant.set(key, entry);
  }

  return [...byVariant.values()].sort((a, b) => b.revenueMinor - a.revenueMinor);
}

// --- AR / AP aging ---

export interface AgingRow {
  partyId: string;
  partyName: string;
  balanceMinor: number;
  bucket0_30: number;
  bucket31_60: number;
  bucket61_90: number;
  bucket90plus: number;
}

export interface AgingReport {
  asOf: string;
  rows: AgingRow[];
  totalBalanceMinor: number;
}

/**
 * One ledger row for aging: `createdAt` drives FIFO payment application (oldest
 * charge paid first); `ageAt` is the timestamp the charge is bucketed by — its
 * due date for AP, or simply `createdAt` where there are no terms.
 *
 * When `isReversal` is set alongside a `refKey` (e.g. a `refund_credit`
 * cancelling a `purchase_delivery`), the negative amount cancels positive
 * charges sharing the same `refKey` first so cancelled or repriced deliveries
 * do not consume older invoices during FIFO allocation.
 */
interface AgingEntry {
  amountMinor: number;
  createdAt: Date;
  ageAt: Date;
  refKey?: string | null;
  isReversal?: boolean;
}

/**
 * Age the outstanding balance of one party's ledger. Targeted reversals cancel
 * matching `refKey` charges first; remaining credits (negative amounts) consume
 * the oldest charges first; each still-unpaid charge is bucketed by how many
 * days past its `ageAt` it is.
 */
function ageLedger(
  entries: AgingEntry[],
  now: number,
): Omit<AgingRow, "partyId" | "partyName"> | null {
  const charges = entries
    .filter((e) => e.amountMinor > 0)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((e) => ({
      remaining: roundMoney(e.amountMinor),
      at: e.ageAt.getTime(),
      refKey: e.refKey ?? null,
    }));

  let credit = 0;
  for (const e of entries) {
    if (e.amountMinor >= 0) continue;
    let amount = roundMoney(-e.amountMinor);
    if (e.isReversal && e.refKey) {
      for (const charge of charges) {
        if (amount <= 0) break;
        if (charge.refKey !== e.refKey || charge.remaining <= 0) continue;
        const applied = Math.min(amount, charge.remaining);
        charge.remaining = roundMoney(charge.remaining - applied);
        amount = roundMoney(amount - applied);
      }
    }
    if (amount > 0) {
      credit = roundMoney(credit + amount);
    }
  }

  for (const charge of charges) {
    if (credit <= 0) break;
    if (charge.remaining <= 0) continue;
    const applied = Math.min(credit, charge.remaining);
    charge.remaining = roundMoney(charge.remaining - applied);
    credit = roundMoney(credit - applied);
  }

  const row = {
    balanceMinor: 0,
    bucket0_30: 0,
    bucket31_60: 0,
    bucket61_90: 0,
    bucket90plus: 0,
  };
  for (const charge of charges) {
    if (charge.remaining <= 0) continue;
    const ageDays = (now - charge.at) / MS_PER_DAY;
    row.balanceMinor = roundMoney(row.balanceMinor + charge.remaining);
    if (ageDays <= 30) row.bucket0_30 = roundMoney(row.bucket0_30 + charge.remaining);
    else if (ageDays <= 60) row.bucket31_60 = roundMoney(row.bucket31_60 + charge.remaining);
    else if (ageDays <= 90) row.bucket61_90 = roundMoney(row.bucket61_90 + charge.remaining);
    else row.bucket90plus = roundMoney(row.bucket90plus + charge.remaining);
  }
  // Credit left after settling every charge is an unapplied credit — the party
  // overpaid or holds store credit. Surface it as a negative current-bucket
  // balance so these accounts aren't silently dropped from the report.
  if (credit > 0) {
    row.balanceMinor = roundMoney(row.balanceMinor - credit);
    row.bucket0_30 = roundMoney(row.bucket0_30 - credit);
  }
  row.balanceMinor = row.balanceMinor || 0;
  row.bucket0_30 = row.bucket0_30 || 0;
  row.bucket31_60 = row.bucket31_60 || 0;
  row.bucket61_90 = row.bucket61_90 || 0;
  row.bucket90plus = row.bucket90plus || 0;
  return row.balanceMinor !== 0 ? row : null;
}

/** Build an aging report from a party-keyed set of ledger entries. */
function buildAging(
  parties: Map<string, { name: string; entries: AgingEntry[] }>,
  asOfTimestamp: number = Date.now(),
): AgingReport {
  const rows: AgingRow[] = [];
  for (const [partyId, party] of parties) {
    const aged = ageLedger(party.entries, asOfTimestamp);
    if (aged) rows.push({ partyId, partyName: party.name, ...aged });
  }
  rows.sort((a, b) => b.balanceMinor - a.balanceMinor);
  return {
    asOf: new Date(asOfTimestamp).toISOString(),
    rows,
    totalBalanceMinor: roundMoney(rows.reduce((s, r) => s + r.balanceMinor, 0)) || 0,
  };
}

/** Customer debt aging — who owes us, and how overdue.
 *  When `range` is provided, only ledger entries created within the period are
 *  considered — useful for answering "how much did AR accrue this month?" */
export async function arAgingReport(range?: DateRange): Promise<AgingReport> {
  const conditions = [/* always join */];
  if (range) {
    const { start, end } = rangeBounds(range);
    conditions.push(gte(customerLedger.createdAt, start));
    conditions.push(lte(customerLedger.createdAt, end));
  }

  const rows = await db
    .select({
      customerId: customerLedger.customerId,
      name: customers.name,
      amountMinor: customerLedger.amountMinor,
      createdAt: customerLedger.createdAt,
    })
    .from(customerLedger)
    .innerJoin(customers, eq(customerLedger.customerId, customers.id))
    .where(conditions.length ? and(...conditions) : undefined);

  const parties = new Map<string, { name: string; entries: AgingEntry[] }>();
  for (const r of rows) {
    const p = parties.get(r.customerId) ?? { name: r.name, entries: [] };
    // Customers carry no terms — age from when the charge was incurred.
    p.entries.push({
      amountMinor: r.amountMinor,
      createdAt: r.createdAt,
      ageAt: r.createdAt,
    });
    parties.set(r.customerId, p);
  }
  
  const asOfTimestamp = range ? rangeBounds(range).end.getTime() : Date.now();
  return buildAging(parties, asOfTimestamp);
}

/** Vendor debt aging — who we owe, and how overdue (by each charge's due date).
 *  When `range` is provided, only ledger entries created within the period are
 *  considered — useful for answering "how much did AP accrue this month?" */
export async function apAgingReport(range?: DateRange): Promise<AgingReport> {
  const conditions = [/* always join */];
  if (range) {
    const { start, end } = rangeBounds(range);
    conditions.push(gte(vendorLedger.createdAt, start));
    conditions.push(lte(vendorLedger.createdAt, end));
  }

  const rows = await db
    .select({
      vendorId: vendorLedger.vendorId,
      name: vendors.name,
      type: vendorLedger.type,
      amountMinor: vendorLedger.amountMinor,
      refType: vendorLedger.refType,
      refId: vendorLedger.refId,
      createdAt: vendorLedger.createdAt,
      dueDate: vendorLedger.dueDate,
    })
    .from(vendorLedger)
    .innerJoin(vendors, eq(vendorLedger.vendorId, vendors.id))
    .where(conditions.length ? and(...conditions) : undefined);

  const parties = new Map<string, { name: string; entries: AgingEntry[] }>();
  for (const r of rows) {
    const p = parties.get(r.vendorId) ?? { name: r.name, entries: [] };
    const refKey = r.refType && r.refId ? `${r.refType}:${r.refId}` : null;
    // Bucket by due date when the charge has terms; else by when incurred.
    p.entries.push({
      amountMinor: r.amountMinor,
      createdAt: r.createdAt,
      ageAt: r.dueDate ? new Date(`${r.dueDate}T00:00:00.000`) : r.createdAt,
      refKey,
      isReversal:
        r.type === "refund_credit" &&
        r.refType === "purchase_delivery" &&
        r.refId !== null,
    });
    parties.set(r.vendorId, p);
  }
  
  const asOfTimestamp = range ? rangeBounds(range).end.getTime() : Date.now();
  return buildAging(parties, asOfTimestamp);
}

// --- Session variance ---

export interface SessionVarianceRow {
  sessionId: string;
  posCode: string;
  openedAt: string;
  closedAt: string | null;
  openingCashMinor: number;
  closingCashMinor: number | null;
  varianceMinor: number | null;
  forceClosed: boolean;
}

export interface SessionVarianceReport {
  periodStart: string;
  periodEnd: string;
  sessions: SessionVarianceRow[];
  /** Sum of variance over reconciled (non-force-closed) sessions. */
  totalVarianceMinor: number;
  /** Force-closed sessions have no variance figure. */
  unreconciledCount: number;
}

/** Cash-drawer variance for sessions closed within the period. */
export async function sessionVarianceReport(
  range: DateRange,
): Promise<SessionVarianceReport> {
  const { start, end } = rangeBounds(range);
  const rows = await db
    .select({
      sessionId: posSessions.id,
      posCode: pointsOfSale.code,
      openedAt: posSessions.openedAt,
      closedAt: posSessions.closedAt,
      openingCashMinor: posSessions.openingCashMinor,
      closingCashMinor: posSessions.closingCashMinor,
      varianceMinor: posSessions.varianceMinor,
      forceClosed: posSessions.forceClosed,
    })
    .from(posSessions)
    .innerJoin(pointsOfSale, eq(posSessions.posId, pointsOfSale.id))
    .where(and(gte(posSessions.closedAt, start), lte(posSessions.closedAt, end)));

  const sessions: SessionVarianceRow[] = rows.map((r) => ({
    sessionId: r.sessionId,
    posCode: r.posCode,
    openedAt: r.openedAt.toISOString(),
    closedAt: r.closedAt ? r.closedAt.toISOString() : null,
    openingCashMinor: r.openingCashMinor,
    closingCashMinor: r.closingCashMinor,
    varianceMinor: r.varianceMinor,
    forceClosed: r.forceClosed,
  }));

  return {
    periodStart: range.periodStart,
    periodEnd: range.periodEnd,
    sessions,
    totalVarianceMinor: sessions.reduce((s, r) => s + (r.varianceMinor ?? 0), 0),
    unreconciledCount: sessions.filter((r) => r.forceClosed).length,
  };
}
