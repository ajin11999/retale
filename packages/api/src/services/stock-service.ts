// Stock service: the one place that writes the `stock_movements` ledger and
// keeps the `stock_locations` cache and the variant's `total_qty` / `cost_minor`
// in sync. Other domains (orders, purchases, transfers) call `modifyStock` or
// `recordMovement` rather than touching stock tables directly.
//
// Money is integer minor units; qty is an integer count of the variant's
// smallest unit. See docs/design-decisions.md → "Cost accounting".

import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { locations } from "../db/schema/locations.ts";
import { products, productVariants } from "../db/schema/products.ts";
import {
  STOCK_MOVEMENT_TYPES,
  STOCK_REF_TYPES,
  stockLocations,
  stockMovements,
} from "../db/schema/stock.ts";
import { db } from "../lib/db.ts";
import { roundMoney } from "../lib/money.ts";

export type MovementType = (typeof STOCK_MOVEMENT_TYPES)[number];
export type RefType = (typeof STOCK_REF_TYPES)[number];

/** A drizzle transaction handle; structurally a subset of `db`. */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Exec = typeof db | Tx;

/** Resolve the active preferences in one query. Callers provide their own fallback. */
export async function activePreferredLocations(
  exec: Exec,
  variantIds: Iterable<string>,
): Promise<Map<string, string>> {
  const ids = [...new Set(variantIds)];
  if (!ids.length) return new Map();
  const rows = await exec.select({ variantId: productVariants.id, locationId: locations.id })
    .from(productVariants)
    .innerJoin(locations, eq(locations.id, productVariants.preferredLocationId))
    .where(and(inArray(productVariants.id, ids), isNull(locations.archivedAt)));
  return new Map(rows.map(({ variantId, locationId }) => [variantId, locationId]));
}

/** Movement types that recompute the variant's weighted-average `cost_minor`. */
const COST_AFFECTING: ReadonlySet<MovementType> = new Set([
  "purchase_receive",
  "cost_override",
  "initial_import",
]);

export type StockErrorCode =
  | "VARIANT_NOT_FOUND"
  | "INVALID_INPUT"
  | "STALE_STOCK_COUNT"
  | "NO_STOCK_TO_PULL"
  | "BUNDLE_NO_STOCK"
  | "NON_STOCK_NO_QTY";

export class StockError extends Error {
  constructor(
    public code: StockErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "StockError";
  }
}

type Variant = typeof productVariants.$inferSelect;
type Movement = typeof stockMovements.$inferSelect;
type StockRow = typeof stockLocations.$inferSelect;

async function loadVariant(exec: Exec, id: string): Promise<Variant> {
  const row = await exec.query.productVariants.findFirst({
    where: eq(productVariants.id, id),
  });
  if (!row) throw new StockError("VARIANT_NOT_FOUND");
  return row;
}

/** Match a (variant, location) stock row, treating a null location as the root bucket. */
function stockRowWhere(variantId: string, locationId: string | null) {
  return and(
    eq(stockLocations.variantId, variantId),
    locationId == null
      ? isNull(stockLocations.locationId)
      : eq(stockLocations.locationId, locationId),
  );
}

/** Serialize stock writers, including writes to buckets that do not exist yet. */
export async function lockStockVariants(tx: Tx, variantIds: Iterable<string>): Promise<void> {
  const ids = [...new Set(variantIds)];
  if (!ids.length) return;
  const rows = await tx.select({ id: productVariants.id }).from(productVariants)
    .where(inArray(productVariants.id, ids)).orderBy(asc(productVariants.id)).for("update");
  if (rows.length !== ids.length) throw new StockError("VARIANT_NOT_FOUND");
}

/** Read the latest balance after taking the variant lock, even in a transaction with an older snapshot. */
export async function lockedStockQty(tx: Tx, variantId: string, locationId: string | null): Promise<number> {
  const rows = await tx.select({ qty: stockLocations.qty }).from(stockLocations)
    .where(stockRowWhere(variantId, locationId)).for("update");
  return rows.reduce((total, row) => total + row.qty, 0);
}

export interface RecordMovementInput {
  variantId: string;
  locationId?: string | null;
  type: MovementType;
  /** Positive inbound, negative outbound, zero for `cost_override`. */
  qtyDelta: number;
  /** Per-unit cost of this movement, minor units. Required for cost-affecting types. */
  unitCost?: number;
  refType: RefType;
  refId?: string | null;
  reason?: string | null;
  createdByUserId: string;
}

/**
 * Weighted-average cost after receiving `recvQty` units at `recvCost` each on
 * top of `curQty` units at `curCost`. Negative-balance-safe: a non-positive
 * running balance resets the average to the received cost.
 */
function weightedAverage(
  curQty: number,
  curCost: number,
  recvQty: number,
  recvCost: number,
): number {
  if (curQty <= 0 || curQty + recvQty <= 0) return recvCost;
  return roundMoney((curQty * curCost + recvQty * recvCost) / (curQty + recvQty));
}

async function recordMovementTx(tx: Tx, input: RecordMovementInput): Promise<Movement> {
  const [variant] = await tx.select().from(productVariants)
    .where(eq(productVariants.id, input.variantId)).for("update");
  if (!variant) throw new StockError("VARIANT_NOT_FOUND");
  const locationId = input.locationId ?? null;

  // Bundle products carry no stock — reject any movement targeting them.
  const product = await tx.query.products.findFirst({ where: eq(products.id, variant.productId) });
  if (product?.kind === "bundle") {
    throw new StockError("BUNDLE_NO_STOCK", "bundle products do not carry stock — adjust the component variants instead");
  }
  // non_stock products hold no inventory — their cost is maintained via
  // cost-only movements (cost_override, qtyDelta 0, e.g. on delivery). Reject
  // anything that would move quantity (sales, adjustments, purchase receipts).
  if (product?.kind === "non_stock" && input.qtyDelta !== 0) {
    throw new StockError("NON_STOCK_NO_QTY", "non_stock products hold no stock — only their cost may change");
  }

  if (COST_AFFECTING.has(input.type) && input.unitCost == null) {
    throw new StockError("INVALID_INPUT", `${input.type} requires a unitCost`);
  }
  if (input.type === "cost_override" && input.qtyDelta !== 0) {
    throw new StockError("INVALID_INPUT", "cost_override must have qtyDelta = 0");
  }

  // --- Ledger row ---
  const movementId = ulid();
  let nextCost: number | null = null;
  let previousCost: number | null = null;

  if (input.type === "cost_override") {
    previousCost = variant.costMinor;
    nextCost = input.unitCost ?? variant.costMinor;
  } else if (COST_AFFECTING.has(input.type)) {
    nextCost = weightedAverage(
      variant.totalQty,
      variant.costMinor,
      input.qtyDelta,
      input.unitCost ?? 0,
    );
  }

  await tx.insert(stockMovements).values({
    id: movementId,
    variantId: input.variantId,
    locationId,
    type: input.type,
    qtyDelta: input.qtyDelta,
    unitCost: input.unitCost ?? 0,
    previousCost,
    refType: input.refType,
    refId: input.refId ?? null,
    reason: input.reason ?? null,
    createdByUserId: input.createdByUserId,
  });

  // --- Per-location running total cache ---
  if (input.qtyDelta !== 0) {
    // The caller may have established a snapshot before locking the variant.
    const [current] = await tx.select().from(stockLocations)
      .where(stockRowWhere(input.variantId, locationId)).for("update");
    if (current) {
      await tx
        .update(stockLocations)
        .set({ qty: current.qty + input.qtyDelta })
        .where(eq(stockLocations.id, current.id));
    } else {
      await tx.insert(stockLocations).values({
        id: ulid(),
        variantId: input.variantId,
        locationId,
        qty: input.qtyDelta,
      });
    }
  }

  // --- Denormalized totals on the variant ---
  const [totals] = await tx
    .select({ total: sql<number>`COALESCE(SUM(${stockLocations.qty}), 0)` })
    .from(stockLocations).where(eq(stockLocations.variantId, input.variantId)).for("update");
  await tx
    .update(productVariants)
    .set({
      totalQty: Number(totals?.total ?? 0),
      ...(nextCost != null && { costMinor: nextCost }),
    })
    .where(eq(productVariants.id, input.variantId));

  const row = await tx.query.stockMovements.findFirst({
    where: eq(stockMovements.id, movementId),
  });
  return row as Movement;
}

/**
 * Write one ledger movement. Pass an existing `tx` to enlist in a caller's
 * transaction (order creation, delivery commit); omit it to run standalone.
 */
export function recordMovement(input: RecordMovementInput, tx?: Tx): Promise<Movement> {
  return tx ? recordMovementTx(tx, input) : db.transaction((t) => recordMovementTx(t, input));
}

export interface ModifyStockInput extends Omit<RecordMovementInput, "locationId"> {
  /**
   * Where to apply the change. For inbound moves, defaults to the root bucket.
   * For outbound moves, when omitted the location holding the most stock is
   * drained first (ProDuck parity); the root bucket is the last resort.
   */
  preferredLocationId?: string | null;
}

async function pickOutboundLocation(
  exec: Exec,
  variantId: string,
): Promise<string | null> {
  const rows = await exec
    .select()
    .from(stockLocations)
    .where(eq(stockLocations.variantId, variantId))
    .orderBy(desc(stockLocations.qty));
  const best = rows.find((r) => r.qty > 0) ?? rows[0];
  return best ? best.locationId : null;
}

async function modifyStockTx(tx: Tx, input: ModifyStockInput): Promise<Movement> {
  const { preferredLocationId, ...rest } = input;
  let locationId = preferredLocationId ?? null;
  if (preferredLocationId == null && input.qtyDelta < 0) {
    locationId = await pickOutboundLocation(tx, input.variantId);
  }
  return recordMovementTx(tx, { ...rest, locationId });
}

/**
 * Apply a stock change, choosing a location automatically for outbound moves.
 * This is the entry point order creation and returns use.
 */
export function modifyStock(input: ModifyStockInput, tx?: Tx): Promise<Movement> {
  return tx ? modifyStockTx(tx, input) : db.transaction((t) => modifyStockTx(t, input));
}

/** A manual stock write-on / write-off. Positive `qtyDelta` adds, negative removes. */
export function adjustStock(input: {
  variantId: string;
  locationId?: string | null;
  qtyDelta: number;
  reason?: string | null;
  createdByUserId: string;
}): Promise<Movement> {
  if (input.qtyDelta === 0) {
    throw new StockError("INVALID_INPUT", "adjustment qtyDelta must be non-zero");
  }
  return recordMovement({
    variantId: input.variantId,
    locationId: input.locationId ?? null,
    type: input.qtyDelta > 0 ? "adjustment_in" : "adjustment_out",
    qtyDelta: input.qtyDelta,
    refType: "adjustment",
    reason: input.reason?.trim() || null,
    createdByUserId: input.createdByUserId,
  });
}

/** Admin escape hatch: snap the variant's WAC to an exact value. */
export function overrideCost(input: {
  variantId: string;
  unitCost: number;
  reason: string;
  createdByUserId: string;
}): Promise<Movement> {
  if (input.unitCost < 0) {
    throw new StockError("INVALID_INPUT", "cost must not be negative");
  }
  return recordMovement({
    variantId: input.variantId,
    type: "cost_override",
    qtyDelta: 0,
    unitCost: input.unitCost,
    refType: "override",
    reason: input.reason.trim() || null,
    createdByUserId: input.createdByUserId,
  });
}

/** Per-location stock rows for a variant. */
export async function getVariantStock(variantId: string): Promise<StockRow[]> {
  await loadVariant(db, variantId);
  return db.select().from(stockLocations).where(eq(stockLocations.variantId, variantId));
}

/** Recent ledger entries for a variant, newest first. */
export async function listMovements(variantId: string, limit = 100): Promise<Movement[]> {
  await loadVariant(db, variantId);
  return db
    .select()
    .from(stockMovements)
    .where(eq(stockMovements.variantId, variantId))
    .orderBy(desc(stockMovements.createdAt))
    .limit(Math.min(Math.max(limit, 1), 500));
}

/** A variant's on-hand stock at one location, joined with naming for display. */
export interface LocationStockLevel {
  variantId: string;
  productId: string;
  productName: string;
  sku: string;
  label: string | null;
  barcode: string | null;
  unit: string;
  qtyDecimals: number;
  onHand: number;
  locationId: string | null;
  preferredLocationName: string | null;
}

/**
 * Every variant holding a stock_locations row at `locationId` (null = the
 * unlocated root bucket), with its on-hand and naming. Powers the bulk stock
 * editor's per-location count sheet. Rows exist wherever stock ever moved, so
 * a zero row may appear — that is intentional (confirm-the-zero during a count).
 */
export function getLocationStockLevels(
  locationId: string | null,
  usePreferredLocations = false,
): Promise<LocationStockLevel[]> {
  if (usePreferredLocations) {
    const destination = sql<string | null>`coalesce(${locations.id}, ${locationId})`;
    return db.select({
      variantId: productVariants.id,
      productId: products.id,
      productName: products.name,
      sku: productVariants.sku,
      label: productVariants.label,
      barcode: productVariants.barcode,
      unit: productVariants.unit,
      qtyDecimals: productVariants.qtyDecimals,
      onHand: sql<number>`coalesce(${stockLocations.qty}, 0)`.mapWith(Number),
      locationId: destination,
      preferredLocationName: locations.name,
    }).from(productVariants)
      .innerJoin(products, eq(productVariants.productId, products.id))
      .leftJoin(locations, and(eq(locations.id, productVariants.preferredLocationId), isNull(locations.archivedAt)))
      .leftJoin(stockLocations, and(
        eq(stockLocations.variantId, productVariants.id),
        sql`${stockLocations.locationId} <=> ${destination}`,
      ))
      .where(and(eq(products.kind, "physical"), or(isNotNull(locations.id), isNotNull(stockLocations.id))))
      .orderBy(asc(products.name), asc(productVariants.sku));
  }
  return db
    .select({
      variantId: productVariants.id,
      productId: products.id,
      productName: products.name,
      sku: productVariants.sku,
      label: productVariants.label,
      barcode: productVariants.barcode,
      unit: productVariants.unit,
      qtyDecimals: productVariants.qtyDecimals,
      onHand: stockLocations.qty,
      locationId: stockLocations.locationId,
      preferredLocationName: sql<null>`null`,
    })
    .from(stockLocations)
    .innerJoin(productVariants, eq(stockLocations.variantId, productVariants.id))
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(
      locationId == null
        ? isNull(stockLocations.locationId)
        : eq(stockLocations.locationId, locationId),
    )
    .orderBy(asc(products.name), asc(productVariants.sku));
}

export interface BulkCountLine {
  variantId: string;
  /** The counted on-hand quantity at the location, in the variant's smallest unit. */
  countedQty: number;
  /** On-hand quantity shown to the counter before entering the count. */
  expectedQty: number;
  expectedLocationId?: string | null;
}

/**
 * Reconcile several variants' on-hand at one location to counted values in a
 * single transaction. Per line, `delta = counted − current`; zero-deltas are
 * skipped. Each non-zero delta becomes an `adjustment_in`/`adjustment_out`
 * ledger row sharing the one `reason`. Returns the count of lines adjusted.
 */
export function bulkAdjustStock(input: {
  locationId?: string | null;
  reason: string;
  usePreferredLocations?: boolean;
  lines: BulkCountLine[];
  createdByUserId: string;
}): Promise<number> {
  const reason = input.reason.trim();
  if (!reason) throw new StockError("INVALID_INPUT", "a reason is required");
  const fallback = input.locationId ?? null;
  const variantIds = new Set(input.lines.map(line => line.variantId));
  if (variantIds.size !== input.lines.length) {
    throw new StockError("INVALID_INPUT", "a variant may appear only once in a count sheet");
  }
  return db.transaction(async (tx) => {
    await lockStockVariants(tx, variantIds);
    const preferences = input.usePreferredLocations
      ? await activePreferredLocations(tx, input.lines.map(line => line.variantId))
      : new Map<string, string>();
    let adjusted = 0;
    for (const line of input.lines) {
      if (!Number.isFinite(line.countedQty) || line.countedQty < 0) {
        throw new StockError("INVALID_INPUT", "counted quantity must be a non-negative number");
      }
      const locationId = preferences.get(line.variantId) ?? fallback;
      if (input.usePreferredLocations && line.expectedLocationId !== locationId) {
        throw new StockError("INVALID_INPUT", "A preferred location changed. Reload the count sheet before applying counts.");
      }
      const counted = Math.round(line.countedQty);
      const current = await lockedStockQty(tx, line.variantId, locationId);
      if (!Number.isSafeInteger(line.expectedQty) || current !== line.expectedQty) {
        throw new StockError("STALE_STOCK_COUNT",
          `Stock changed for variant ${line.variantId}: reviewed ${line.expectedQty}, current ${current}. Reload the count sheet and review again.`);
      }
      const delta = counted - current;
      if (delta === 0) continue;
      await recordMovement(
        {
          variantId: line.variantId,
          locationId,
          type: delta > 0 ? "adjustment_in" : "adjustment_out",
          qtyDelta: delta,
          refType: "adjustment",
          reason,
          createdByUserId: input.createdByUserId,
        },
        tx,
      );
      adjusted++;
    }
    return adjusted;
  });
}
