// Purchases service: purchase-order header / section / item CRUD plus the
// append-only send log. Content edits (items, sections) bump `purchases.revision`
// in the same transaction. No stock is touched here — that happens at delivery
// commit (Phase 3). See docs/design-decisions.md → "Purchases & deliveries".

import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { purchaseDeliveries, purchaseDeliveryItems } from "../db/schema/deliveries.ts";
import { products, productVariants } from "../db/schema/products.ts";
import {
  type PURCHASE_SEND_CHANNELS,
  purchaseItems,
  purchaseSections,
  purchaseSends,
  purchases,
} from "../db/schema/purchases.ts";
import { purchaseRequisitionItems, purchaseRequisitions } from "../db/schema/requisitions.ts";
import { stockMovements } from "../db/schema/stock.ts";
import { vendorVariantCodes } from "../db/schema/vendor-variant-codes.ts";
import { vendors } from "../db/schema/vendors.ts";
import { db } from "../lib/db.ts";
import { allocateProportional, isMoney, roundMoney } from "../lib/money.ts";
import {
  allocateFreightByValue,
  cancelDelivery,
  commitDelivery,
  createDelivery,
  createDeliveryItem,
  deliveryLeafLandings,
  transitRateByPurchaseItem,
} from "./delivery-service.ts";
import { recordMovement } from "./stock-service.ts";
import { matchVendorIdentity, postPurchasePrepayment } from "./vendor-service.ts";

export type PurchaseErrorCode =
  | "PURCHASE_NOT_FOUND"
  | "SECTION_NOT_FOUND"
  | "ITEM_NOT_FOUND"
  | "SEND_NOT_FOUND"
  | "SEND_ALREADY_SENT"
  | "VENDOR_NOT_FOUND"
  | "VARIANT_NOT_FOUND"
  | "INVALID_INPUT"
  | "NOT_OPEN"
  | "ALREADY_PAID"
  | "ITEM_LOCKED"
  | "TOTAL_MISMATCH"
  | "UNMAPPED_LINES"
  | "ZERO_COST_LINES";

export class PurchaseError extends Error {
  constructor(
    public code: PurchaseErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "PurchaseError";
  }
}

type Purchase = typeof purchases.$inferSelect;
type Section = typeof purchaseSections.$inferSelect;
type Item = typeof purchaseItems.$inferSelect;
type Send = typeof purchaseSends.$inferSelect;
type SendChannel = (typeof PURCHASE_SEND_CHANNELS)[number];

/** A drizzle transaction handle; structurally a subset of `db`. */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

// --- Loads ---

async function loadPurchase(id: string, executor: typeof db | Tx = db): Promise<Purchase> {
  const row = await executor.query.purchases.findFirst({ where: eq(purchases.id, id) });
  if (!row) throw new PurchaseError("PURCHASE_NOT_FOUND");
  return row;
}

export { loadPurchase as getPurchase };

/** A purchase that still accepts content edits — not cancelled. */
function assertEditable(p: Purchase): void {
  if (p.status === "cancelled") {
    throw new PurchaseError("NOT_OPEN", "purchase is cancelled");
  }
}

async function loadItem(id: string): Promise<Item> {
  const row = await db.query.purchaseItems.findFirst({
    where: eq(purchaseItems.id, id),
  });
  if (!row) throw new PurchaseError("ITEM_NOT_FOUND");
  return row;
}

async function loadSection(id: string): Promise<Section> {
  const row = await db.query.purchaseSections.findFirst({
    where: eq(purchaseSections.id, id),
  });
  if (!row) throw new PurchaseError("SECTION_NOT_FOUND");
  return row;
}

async function loadSend(id: string): Promise<Send> {
  const row = await db.query.purchaseSends.findFirst({
    where: eq(purchaseSends.id, id),
  });
  if (!row) throw new PurchaseError("SEND_NOT_FOUND");
  return row;
}

/** `revision` tracks PO content — bumped by every item / section mutation. */
async function bumpRevision(tx: Tx, purchaseId: string): Promise<void> {
  await tx
    .update(purchases)
    .set({ revision: sql`${purchases.revision} + 1` })
    .where(eq(purchases.id, purchaseId));
}

// --- Header ---

export function listPurchases(opts: {
  status?: (typeof purchases.$inferSelect)["status"];
  vendorId?: string | null;
  includeCancelled?: boolean;
}): Promise<Purchase[]> {
  const filters = [];
  if (opts.status) filters.push(eq(purchases.status, opts.status));
  else if (!opts.includeCancelled) filters.push(ne(purchases.status, "cancelled"));
  if (opts.vendorId !== undefined) {
    filters.push(
      opts.vendorId === null
        ? isNull(purchases.vendorId)
        : eq(purchases.vendorId, opts.vendorId),
    );
  }
  return db
    .select()
    .from(purchases)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(desc(purchases.date), desc(purchases.createdAt));
}

export async function createPurchase(input: {
  vendorId?: string | null;
  /** Free-text vendor name. Required (and used as-is) only for ad-hoc purchases. */
  snapshotVendorName?: string | null;
  date: string;
  sourceDocument?: string | null;
  rfqId?: string | null;
  memo?: string | null;
  /** Optional "send by" deadline; drives the send_due alert. */
  sendDueDate?: string | null;
  createdByUserId: string;
}, executor: typeof db | Tx = db): Promise<Purchase> {
  if (!input.date?.trim()) throw new PurchaseError("INVALID_INPUT", "date is required");

  let snapshotVendorName: string;
  if (input.vendorId) {
    const vendor = await executor.query.vendors.findFirst({
      where: eq(vendors.id, input.vendorId),
    });
    if (!vendor) throw new PurchaseError("VENDOR_NOT_FOUND");
    snapshotVendorName = vendor.name;
  } else {
    if (!input.snapshotVendorName?.trim()) {
      throw new PurchaseError(
        "INVALID_INPUT",
        "snapshotVendorName is required for an ad-hoc purchase",
      );
    }
    snapshotVendorName = input.snapshotVendorName.trim();
  }

  const id = ulid();
  await executor.insert(purchases).values({
    id,
    vendorId: input.vendorId ?? null,
    snapshotVendorName,
    date: input.date,
    sourceDocument: input.sourceDocument ?? null,
    rfqId: input.rfqId ?? null,
    memo: input.memo ?? null,
    sendDueDate: input.sendDueDate?.trim() || null,
    createdByUserId: input.createdByUserId,
  });
  return loadPurchase(id, executor);
}

/**
 * Header edit. `vendorId` may only change while the purchase is `open`;
 * setting a vendor refreshes `snapshotVendorName` from the vendor row, and
 * clearing it back to ad-hoc requires an explicit `snapshotVendorName`.
 * Header fields are not PO content, so this does not bump `revision`.
 */
export async function updatePurchase(
  id: string,
  patch: {
    vendorId?: string | null;
    snapshotVendorName?: string | null;
    date?: string;
    sourceDocument?: string | null;
    memo?: string | null;
    sendDueDate?: string | null;
  },
): Promise<Purchase> {
  const purchase = await loadPurchase(id);
  const set: Partial<typeof purchases.$inferInsert> = {};

  if (patch.vendorId !== undefined) {
    if (purchase.status !== "open") {
      throw new PurchaseError("NOT_OPEN", "vendor can only change while the purchase is open");
    }
    if (patch.vendorId) {
      const vendor = await db.query.vendors.findFirst({
        where: eq(vendors.id, patch.vendorId),
      });
      if (!vendor) throw new PurchaseError("VENDOR_NOT_FOUND");
      set.vendorId = patch.vendorId;
      set.snapshotVendorName = vendor.name;
    } else {
      const name = patch.snapshotVendorName?.trim();
      if (!name) {
        throw new PurchaseError(
          "INVALID_INPUT",
          "clearing the vendor requires a snapshotVendorName",
        );
      }
      set.vendorId = null;
      set.snapshotVendorName = name;
    }
  } else if (patch.snapshotVendorName !== undefined) {
    // Rename the free-text label on an ad-hoc purchase.
    if (purchase.vendorId) {
      throw new PurchaseError(
        "INVALID_INPUT",
        "snapshotVendorName is owned by the vendor; cannot override it",
      );
    }
    const name = patch.snapshotVendorName?.trim();
    if (!name) throw new PurchaseError("INVALID_INPUT", "snapshotVendorName cannot be blank");
    set.snapshotVendorName = name;
  }

  if (patch.date !== undefined) {
    if (!patch.date.trim()) throw new PurchaseError("INVALID_INPUT", "date cannot be blank");
    set.date = patch.date;
  }
  if (patch.sourceDocument !== undefined) set.sourceDocument = patch.sourceDocument;
  if (patch.memo !== undefined) set.memo = patch.memo;
  if (patch.sendDueDate !== undefined) {
    set.sendDueDate = patch.sendDueDate?.trim() || null;
  }

  if (Object.keys(set).length > 0) {
    await db.update(purchases).set(set).where(eq(purchases.id, id));
  }
  return loadPurchase(id);
}

/**
 * Cancel a purchase. The "no non-cancelled delivery references its items"
 * guard is added once the deliveries domain exists; for now nothing can
 * deliver against a purchase, so cancel is always allowed.
 */
export async function cancelPurchase(id: string, userId: string): Promise<Purchase> {
  const purchase = await loadPurchase(id);
  if (purchase.status === "cancelled") return purchase;
  
  await db.transaction(async (tx) => {
    await tx
      .update(purchases)
      .set({ status: "cancelled", cancelledAt: new Date(), cancelledByUserId: userId })
      .where(eq(purchases.id, id));
      
    const items = await tx.select({ requisitionItemId: purchaseItems.requisitionItemId, qtyOrdered: purchaseItems.qtyOrdered })
      .from(purchaseItems)
      .where(and(eq(purchaseItems.purchaseId, id), isNotNull(purchaseItems.requisitionItemId)));
      
    for (const item of items) {
      if (item.requisitionItemId) {
        await syncRequisitionItemQty(tx, item.requisitionItemId, -item.qtyOrdered);
      }
    }
  });
  return loadPurchase(id);
}

/**
 * Mark an open purchase as prepaid (pay-before-send vendors). An optional
 * `vendorId` attaches a vendor to an ad-hoc PO in the same step — prepayments
 * live on the vendor ledger, so a vendorless PO cannot be marked paid (and
 * gaining a vendor also unlocks the per-vendor price history). Posts the
 * matching negative ledger row and stamps `paidAt/paidAmountMinor`; the later
 * delivery-time `purchase_on_account` charge nets against the prepayment, so
 * a prepaid PO never sits in AP as owed. Single-shot: refuses when already
 * paid. Cancelling afterwards keeps the prepayment as vendor credit (the cash
 * really left) — correct it with `adjustVendorBalance` if that was a mistake.
 * Not PO content, so `revision` is untouched.
 */
export async function markPurchasePaid(input: {
  purchaseId: string;
  vendorId?: string | null;
  /** Defaults to the current invoice total; anything less leaves the remainder owed at delivery. */
  amountMinor?: number | null;
  note?: string | null;
  createdByUserId: string;
}): Promise<Purchase> {
  const purchase = await loadPurchase(input.purchaseId);
  if (purchase.status !== "open") {
    throw new PurchaseError("NOT_OPEN", "only an open purchase can be marked as paid");
  }
  if (purchase.paidAt) {
    throw new PurchaseError("ALREADY_PAID", "purchase is already marked as paid");
  }

  let vendorId = purchase.vendorId;
  let snapshotVendorName: string | undefined;
  if (input.vendorId) {
    const vendor = await db.query.vendors.findFirst({
      where: eq(vendors.id, input.vendorId),
    });
    if (!vendor) throw new PurchaseError("VENDOR_NOT_FOUND");
    vendorId = vendor.id;
    snapshotVendorName = vendor.name;
  }
  if (!vendorId) {
    throw new PurchaseError(
      "INVALID_INPUT",
      "a vendor is required to mark a purchase as paid",
    );
  }

  const amount = input.amountMinor ?? (await invoiceTotalMinor(input.purchaseId));
  if (!isMoney(amount) || amount <= 0) {
    throw new PurchaseError("INVALID_INPUT", "payment amount must be a positive amount");
  }

  await db.transaction(async (tx) => {
    await postPurchasePrepayment(tx, {
      vendorId,
      purchaseId: input.purchaseId,
      amountMinor: amount,
      note: input.note ?? null,
      createdByUserId: input.createdByUserId,
    });
    await tx
      .update(purchases)
      .set({
        vendorId,
        ...(snapshotVendorName !== undefined ? { snapshotVendorName } : {}),
        paidAt: new Date(),
        paidAmountMinor: amount,
        paidByUserId: input.createdByUserId,
      })
      .where(eq(purchases.id, input.purchaseId));
  });
  return loadPurchase(input.purchaseId);
}

/**
 * Clone a purchase as a fresh open draft — for businesses that reorder the
 * same basket. Copies the vendor, memo, sections and lines (with
 * `qtyDelivered` reset to 0); the clone dates today, starts at `revision` 1,
 * and carries no send history. `sourceDocument` is intentionally dropped — it
 * points at the original vendor invoice, which the clone is not. The source
 * may be in any status; the clone is always a fresh open purchase.
 */
export async function clonePurchase(id: string, userId: string): Promise<Purchase> {
  const source = await loadPurchase(id);
  const sourceSections = await listSections(id);
  const sourceItems = await listItems(id);

  const newId = ulid();
  await db.transaction(async (tx) => {
    await tx.insert(purchases).values({
      id: newId,
      vendorId: source.vendorId,
      snapshotVendorName: source.snapshotVendorName,
      date: new Date().toISOString().slice(0, 10),
      memo: source.memo,
      createdByUserId: userId,
    });

    // Sections get fresh ids; remember the mapping to reparent items.
    const sectionIdMap = new Map<string, string>();
    for (const s of sourceSections) {
      const sid = ulid();
      sectionIdMap.set(s.id, sid);
      await tx.insert(purchaseSections).values({
        id: sid,
        purchaseId: newId,
        name: s.name,
        sortOrder: s.sortOrder,
      });
    }

    for (const it of sourceItems) {
      await tx.insert(purchaseItems).values({
        id: ulid(),
        purchaseId: newId,
        sectionId: it.sectionId ? (sectionIdMap.get(it.sectionId) ?? null) : null,
        variantId: it.variantId,
        description: it.description,
        qtyOrdered: it.qtyOrdered,
        qtyDelivered: 0,
        unitCostMinor: it.unitCostMinor,
        sortOrder: it.sortOrder,
      });
    }
  });
  return loadPurchase(newId);
}

/**
 * Re-source selected lines of an open purchase onto another open purchase for a
 * different vendor — the pre-delivery reconciliation split. When a vendor's
 * invoice comes back short, the unavailable lines move to a substitute vendor,
 * swapping each to that vendor's own product/variant (a different brand: BBC
 * 40KWD → NSK 40KWD). Each source line is trimmed by the quantity that moved —
 * deleted when nothing remains — so the source PO matches what its vendor
 * confirmed and completes cleanly on delivery.
 *
 * The destination is **either** an existing open PO (`targetPurchaseId` — the
 * lines append to it) **or** a fresh PO created for `targetVendorId`; exactly one
 * must be given. Pre-delivery only: every re-sourced line must have
 * `qtyDelivered = 0` (cancel its delivery first otherwise), mirroring the delete
 * / qty-edit lock. A line's cost defaults to the destination vendor's
 * last-charged price for that variant (`lastVendorCosts`), overridable per line.
 * Returns the destination PO.
 */
export async function resourcePurchaseItems(input: {
  sourcePurchaseId: string;
  /** Append to this existing open PO. Mutually exclusive with targetVendorId. */
  targetPurchaseId?: string | null;
  /** Create a fresh open PO for this vendor. Mutually exclusive with targetPurchaseId. */
  targetVendorId?: string | null;
  replacements: Array<{
    sourceItemId: string;
    /** The substitute variant (target brand); null keeps a non-stock line. */
    variantId?: string | null;
    description?: string | null;
    /** How much to move; 1 ≤ qty ≤ the source line's qtyOrdered. */
    qty: number;
    /** Overrides the destination vendor's lastVendorCosts default. */
    unitCostMinor?: number | null;
  }>;
  /** New-PO date; defaults to today. Ignored when appending to an existing PO. */
  date?: string | null;
  createdByUserId: string;
}): Promise<Purchase> {
  const source = await loadPurchase(input.sourcePurchaseId);
  if (source.status !== "open") {
    throw new PurchaseError("NOT_OPEN", "only an open purchase can be re-sourced");
  }
  if (input.replacements.length === 0) {
    throw new PurchaseError("INVALID_INPUT", "no lines to re-source");
  }

  // Resolve the destination: append to an existing open PO, or create a fresh one
  // for a vendor. Exactly one of the two inputs must be supplied.
  if (input.targetPurchaseId && input.targetVendorId) {
    throw new PurchaseError(
      "INVALID_INPUT",
      "provide either a target purchase or a vendor, not both",
    );
  }
  let destId: string;
  let destVendorId: string | null;
  let newVendorName: string | null = null; // set only when creating a fresh PO
  if (input.targetPurchaseId) {
    if (input.targetPurchaseId === source.id) {
      throw new PurchaseError("INVALID_INPUT", "cannot re-source onto the same purchase");
    }
    const dest = await loadPurchase(input.targetPurchaseId);
    if (dest.status !== "open") {
      throw new PurchaseError("NOT_OPEN", "the target purchase is not open");
    }
    destId = dest.id;
    destVendorId = dest.vendorId;
  } else if (input.targetVendorId) {
    const vendor = await db.query.vendors.findFirst({
      where: eq(vendors.id, input.targetVendorId),
    });
    if (!vendor) throw new PurchaseError("VENDOR_NOT_FOUND");
    destId = ulid();
    destVendorId = vendor.id;
    newVendorName = vendor.name;
  } else {
    throw new PurchaseError("INVALID_INPUT", "a target purchase or vendor is required");
  }

  // Cost fallback: the destination vendor's last-charged price per variant. Looked
  // up once, only when some line leaves its cost to default and the destination
  // has a vendor (an ad-hoc target PO has none).
  const needsCostLookup =
    destVendorId != null &&
    input.replacements.some((r) => r.unitCostMinor == null && r.variantId);
  const lastCosts = needsCostLookup
    ? new Map(
        (await lastVendorCosts(destVendorId as string)).map((c) => [
          c.variantId,
          c.unitCostMinor,
        ]),
      )
    : new Map<string, number>();

  // Validate every replacement up front (outside the tx) so we fail before writing.
  const seen = new Set<string>();
  const prepared: Array<{
    sourceItem: Item;
    variantId: string | null;
    description: string | null;
    qty: number;
    unitCostMinor: number;
  }> = [];
  for (const r of input.replacements) {
    if (seen.has(r.sourceItemId)) {
      throw new PurchaseError("INVALID_INPUT", "a source line is listed twice");
    }
    seen.add(r.sourceItemId);

    const sourceItem = await loadItem(r.sourceItemId);
    if (sourceItem.purchaseId !== source.id) {
      throw new PurchaseError("INVALID_INPUT", "line belongs to a different purchase");
    }
    if (sourceItem.qtyDelivered > 0) {
      throw new PurchaseError("ITEM_LOCKED", "a line with deliveries cannot be re-sourced");
    }

    const variantId = r.variantId ?? null;
    const description = r.description?.trim() || null;
    assertLineTarget(variantId, description);
    if (variantId) await assertVariantExists(variantId);

    if (!Number.isInteger(r.qty) || r.qty <= 0) {
      throw new PurchaseError("INVALID_INPUT", "qty must be a positive integer");
    }
    if (r.qty > sourceItem.qtyOrdered) {
      throw new PurchaseError(
        "INVALID_INPUT",
        `qty ${r.qty} exceeds the ${sourceItem.qtyOrdered} ordered on the source line`,
      );
    }

    const unitCostMinor =
      r.unitCostMinor ?? (variantId ? lastCosts.get(variantId) : undefined) ?? 0;
    if (!isMoney(unitCostMinor) || unitCostMinor < 0) {
      throw new PurchaseError("INVALID_INPUT", "unitCostMinor must be a non-negative amount");
    }

    prepared.push({ sourceItem, variantId, description, qty: r.qty, unitCostMinor });
  }

  await db.transaction(async (tx) => {
    let sortOrder: number;
    if (newVendorName) {
      // Fresh destination PO.
      await tx.insert(purchases).values({
        id: destId,
        vendorId: destVendorId,
        snapshotVendorName: newVendorName,
        date: input.date?.trim() || new Date().toISOString().slice(0, 10),
        memo: `Re-sourced from PO ${source.id} (${source.snapshotVendorName})`,
        createdByUserId: input.createdByUserId,
      });
      sortOrder = 0;
    } else {
      // Append after the existing destination PO's last line.
      const [{ maxSort } = { maxSort: null }] = await tx
        .select({ maxSort: sql<number | null>`max(${purchaseItems.sortOrder})` })
        .from(purchaseItems)
        .where(eq(purchaseItems.purchaseId, destId));
      sortOrder = (maxSort ?? -1) + 1;
    }

    for (const p of prepared) {
      // New line on the destination PO.
      await tx.insert(purchaseItems).values({
        id: ulid(),
        purchaseId: destId,
        variantId: p.variantId,
        description: p.description,
        qtyOrdered: p.qty,
        unitCostMinor: p.unitCostMinor,
        sortOrder: sortOrder++,
      });

      // Trim the source line by what moved; delete it when nothing remains.
      if (p.qty >= p.sourceItem.qtyOrdered) {
        await tx.delete(purchaseItems).where(eq(purchaseItems.id, p.sourceItem.id));
      } else {
        await tx
          .update(purchaseItems)
          .set({ qtyOrdered: p.sourceItem.qtyOrdered - p.qty })
          .where(eq(purchaseItems.id, p.sourceItem.id));
      }
    }

    // An existing destination PO gains content → bump its revision; a fresh PO
    // stays at revision 1. The source PO always changes → bump it too.
    if (!newVendorName) await bumpRevision(tx, destId);
    await bumpRevision(tx, source.id);
  });

  return loadPurchase(destId);
}

// --- Sections ---

export async function createSection(input: {
  purchaseId: string;
  name: string;
  sortOrder?: number;
}): Promise<Section> {
  const purchase = await loadPurchase(input.purchaseId);
  assertEditable(purchase);
  if (!input.name.trim()) throw new PurchaseError("INVALID_INPUT", "section name is required");

  const id = ulid();
  await db.transaction(async (tx) => {
    await tx.insert(purchaseSections).values({
      id,
      purchaseId: input.purchaseId,
      name: input.name.trim(),
      sortOrder: input.sortOrder ?? 0,
    });
    await bumpRevision(tx, input.purchaseId);
  });
  return loadSection(id);
}

export async function updateSection(
  id: string,
  patch: { name?: string; sortOrder?: number },
): Promise<Section> {
  const section = await loadSection(id);
  const purchase = await loadPurchase(section.purchaseId);
  assertEditable(purchase);
  if (patch.name !== undefined && !patch.name.trim()) {
    throw new PurchaseError("INVALID_INPUT", "section name cannot be blank");
  }

  await db.transaction(async (tx) => {
    await tx
      .update(purchaseSections)
      .set({
        ...(patch.name !== undefined && { name: patch.name.trim() }),
        ...(patch.sortOrder !== undefined && { sortOrder: patch.sortOrder }),
      })
      .where(eq(purchaseSections.id, id));
    await bumpRevision(tx, section.purchaseId);
  });
  return loadSection(id);
}

/** Delete a section; its items reparent to the "Uncategorized" (NULL) bucket. */
export async function deleteSection(id: string): Promise<void> {
  const section = await loadSection(id);
  const purchase = await loadPurchase(section.purchaseId);
  assertEditable(purchase);

  await db.transaction(async (tx) => {
    await tx
      .update(purchaseItems)
      .set({ sectionId: null })
      .where(eq(purchaseItems.sectionId, id));
    await tx.delete(purchaseSections).where(eq(purchaseSections.id, id));
    await bumpRevision(tx, section.purchaseId);
  });
}

/** Renumber sections of a purchase to match the given id order (0-based). */
export async function reorderSections(
  purchaseId: string,
  orderedIds: string[],
): Promise<Section[]> {
  const purchase = await loadPurchase(purchaseId);
  assertEditable(purchase);

  const existing = await db
    .select()
    .from(purchaseSections)
    .where(eq(purchaseSections.purchaseId, purchaseId));
  const ids = new Set(existing.map((s) => s.id));
  if (orderedIds.length !== ids.size || !orderedIds.every((i) => ids.has(i))) {
    throw new PurchaseError("INVALID_INPUT", "orderedIds must list every section exactly once");
  }

  await db.transaction(async (tx) => {
    for (let i = 0; i < orderedIds.length; i++) {
      await tx
        .update(purchaseSections)
        .set({ sortOrder: i })
        .where(eq(purchaseSections.id, orderedIds[i] as string));
    }
    await bumpRevision(tx, purchaseId);
  });
  return db
    .select()
    .from(purchaseSections)
    .where(eq(purchaseSections.purchaseId, purchaseId))
    .orderBy(asc(purchaseSections.sortOrder));
}

// --- Items ---

/** Validate a (variantId, description) pair against the line-target CHECK. */
function assertLineTarget(variantId: string | null, description: string | null): void {
  if (!variantId && !description?.trim()) {
    throw new PurchaseError(
      "INVALID_INPUT",
      "a non-stock line (no variantId) requires a description",
    );
  }
}

async function assertVariantExists(variantId: string, executor: typeof db | Tx = db): Promise<void> {
  const v = await executor.query.productVariants.findFirst({
    where: eq(productVariants.id, variantId),
  });
  if (!v) throw new PurchaseError("VARIANT_NOT_FOUND");
}

/** Confirm a section exists and belongs to the given purchase. */
async function assertSectionInPurchase(sectionId: string, purchaseId: string): Promise<void> {
  const section = await loadSection(sectionId);
  if (section.purchaseId !== purchaseId) {
    throw new PurchaseError("INVALID_INPUT", "section belongs to a different purchase");
  }
}

export async function createItem(input: {
  purchaseId: string;
  sectionId?: string | null;
  requisitionItemId?: string | null;
  variantId?: string | null;
  description?: string | null;
  qtyOrdered: number;
  baseCostMinor?: number | null;
  discount?: string | null;
  taxPct?: number | null;
  unitCostMinor: number;
  sortOrder?: number;
}): Promise<Item> {
  const purchase = await loadPurchase(input.purchaseId);
  assertEditable(purchase);

  const variantId = input.variantId ?? null;
  const description = input.description?.trim() || null;
  assertLineTarget(variantId, description);
  if (variantId) await assertVariantExists(variantId);
  if (input.sectionId) await assertSectionInPurchase(input.sectionId, input.purchaseId);
  if (!Number.isInteger(input.qtyOrdered) || input.qtyOrdered <= 0) {
    throw new PurchaseError("INVALID_INPUT", "qtyOrdered must be a positive integer");
  }
  if (!isMoney(input.unitCostMinor) || input.unitCostMinor < 0) {
    throw new PurchaseError("INVALID_INPUT", "unitCostMinor must be a non-negative amount");
  }

  const id = ulid();
  await db.transaction(async (tx) => {
    await tx.insert(purchaseItems).values({
      id,
      purchaseId: input.purchaseId,
      sectionId: input.sectionId ?? null,
      requisitionItemId: input.requisitionItemId ?? null,
      variantId,
      description,
      qtyOrdered: input.qtyOrdered,
      baseCostMinor: input.baseCostMinor ?? input.unitCostMinor,
      discount: input.discount ?? null,
      taxPct: input.taxPct ?? null,
      unitCostMinor: input.unitCostMinor,
      sortOrder: input.sortOrder ?? 0,
    });
    if (input.requisitionItemId) {
      await syncRequisitionItemQty(tx, input.requisitionItemId, input.qtyOrdered);
    }
    await bumpRevision(tx, input.purchaseId);
  });
  return loadItem(id);
}

/**
 * Append several lines to a purchase in one transaction — the bulk-add picker
 * (reorder suggestions / by-stock) calls this so a multi-row add is a single
 * round-trip with one `revision` bump. Lines append after the current max
 * `sortOrder`, preserving the order they arrive in. All-or-nothing: any invalid
 * line rolls the whole batch back.
 */
export async function createItems(input: {
  purchaseId: string;
  lines: Array<{
    sectionId?: string | null;
    requisitionItemId?: string | null;
    variantId?: string | null;
    description?: string | null;
    qtyOrdered: number;
    baseCostMinor?: number | null;
    discount?: string | null;
    taxPct?: number | null;
    unitCostMinor: number;
  }>;
}, transaction?: Tx): Promise<Item[]> {
  const executor = transaction ?? db;
  const purchase = await loadPurchase(input.purchaseId, executor);
  assertEditable(purchase);
  if (input.lines.length === 0) {
    throw new PurchaseError("INVALID_INPUT", "no lines to add");
  }

  // Validate every line up front (outside the tx) so we fail before writing.
  const prepared: Array<{
    id: string;
    purchaseId: string;
    sectionId: string | null;
    requisitionItemId: string | null;
    variantId: string | null;
    description: string | null;
    qtyOrdered: number;
    baseCostMinor: number;
    discount: string | null;
    taxPct: number | null;
    unitCostMinor: number;
  }> = [];
  for (const line of input.lines) {
    const variantId = line.variantId ?? null;
    const description = line.description?.trim() || null;
    assertLineTarget(variantId, description);
    if (variantId) await assertVariantExists(variantId, executor);
    if (line.sectionId) await assertSectionInPurchase(line.sectionId, input.purchaseId);
    if (!Number.isInteger(line.qtyOrdered) || line.qtyOrdered <= 0) {
      throw new PurchaseError("INVALID_INPUT", "qtyOrdered must be a positive integer");
    }
    if (!isMoney(line.unitCostMinor) || line.unitCostMinor < 0) {
      throw new PurchaseError("INVALID_INPUT", "unitCostMinor must be a non-negative amount");
    }
    prepared.push({
      id: ulid(),
      purchaseId: input.purchaseId,
      sectionId: line.sectionId ?? null,
      requisitionItemId: line.requisitionItemId ?? null,
      variantId,
      description,
      qtyOrdered: line.qtyOrdered,
      baseCostMinor: line.baseCostMinor ?? line.unitCostMinor,
      discount: line.discount ?? null,
      taxPct: line.taxPct ?? null,
      unitCostMinor: line.unitCostMinor,
    });
  }

  const append = async (tx: Tx) => {
    const [{ maxSort } = { maxSort: null }] = await tx
      .select({ maxSort: sql<number | null>`max(${purchaseItems.sortOrder})` })
      .from(purchaseItems)
      .where(eq(purchaseItems.purchaseId, input.purchaseId));
    let next = (maxSort ?? -1) + 1;
    const rows = prepared.map((p) => ({ ...p, sortOrder: next++ }));
    await tx.insert(purchaseItems).values(rows);
    for (const r of rows) {
      if (r.requisitionItemId) {
        await syncRequisitionItemQty(tx, r.requisitionItemId, r.qtyOrdered);
      }
    }
    await bumpRevision(tx, input.purchaseId);
    return rows.map((r) => r.id);
  };
  const ids = transaction ? await append(transaction) : await db.transaction(append);

  return executor.query.purchaseItems.findMany({
    where: inArray(purchaseItems.id, ids),
    orderBy: asc(purchaseItems.sortOrder),
  });
}

/**
 * Edit a line. `qtyOrdered` / `unitCostMinor` are locked once any quantity has
 * been delivered against the item (`qtyDelivered > 0`) — cancel the delivery
 * first. Section / description / sort changes are always allowed while open.
 */
export async function updateItem(
  id: string,
  patch: {
    sectionId?: string | null;
    variantId?: string | null;
    description?: string | null;
    qtyOrdered?: number;
    baseCostMinor?: number | null;
    discount?: string | null;
    taxPct?: number | null;
    unitCostMinor?: number;
    sortOrder?: number;
  },
): Promise<Item> {
  const item = await loadItem(id);
  const purchase = await loadPurchase(item.purchaseId);
  assertEditable(purchase);

  const costEdit = patch.qtyOrdered !== undefined || patch.unitCostMinor !== undefined;
  if (costEdit && item.qtyDelivered > 0) {
    throw new PurchaseError(
      "ITEM_LOCKED",
      "qtyOrdered / unitCostMinor cannot change after a delivery",
    );
  }

  const nextVariantId = patch.variantId !== undefined ? patch.variantId : item.variantId;
  const nextDescription =
    patch.description !== undefined ? patch.description?.trim() || null : item.description;
  assertLineTarget(nextVariantId, nextDescription);
  if (patch.variantId) await assertVariantExists(patch.variantId);
  if (patch.sectionId) await assertSectionInPurchase(patch.sectionId, item.purchaseId);
  if (
    patch.qtyOrdered !== undefined &&
    (!Number.isInteger(patch.qtyOrdered) || patch.qtyOrdered <= 0)
  ) {
    throw new PurchaseError("INVALID_INPUT", "qtyOrdered must be a positive integer");
  }
  if (
    patch.unitCostMinor !== undefined &&
    (!isMoney(patch.unitCostMinor) || patch.unitCostMinor < 0)
  ) {
    throw new PurchaseError("INVALID_INPUT", "unitCostMinor must be a non-negative amount");
  }

    const nextBaseCostMinor =
      patch.baseCostMinor !== undefined
        ? patch.baseCostMinor ?? patch.unitCostMinor ?? item.unitCostMinor
        : patch.unitCostMinor !== undefined && !item.discount && !item.taxPct
          ? patch.unitCostMinor
          : undefined;

    await db.transaction(async (tx) => {
      await tx
        .update(purchaseItems)
        .set({
          ...(patch.sectionId !== undefined && { sectionId: patch.sectionId }),
          ...(patch.variantId !== undefined && { variantId: patch.variantId }),
          ...(patch.description !== undefined && { description: nextDescription }),
          ...(patch.qtyOrdered !== undefined && { qtyOrdered: patch.qtyOrdered }),
          ...(nextBaseCostMinor !== undefined && { baseCostMinor: nextBaseCostMinor }),
          ...(patch.discount !== undefined && { discount: patch.discount }),
          ...(patch.taxPct !== undefined && { taxPct: patch.taxPct }),
          ...(patch.unitCostMinor !== undefined && { unitCostMinor: patch.unitCostMinor }),
          ...(patch.sortOrder !== undefined && { sortOrder: patch.sortOrder }),
        })
        .where(eq(purchaseItems.id, id));
      
    if (patch.qtyOrdered !== undefined && patch.qtyOrdered !== item.qtyOrdered && item.requisitionItemId) {
      await syncRequisitionItemQty(tx, item.requisitionItemId, patch.qtyOrdered - item.qtyOrdered);
    }
    await bumpRevision(tx, item.purchaseId);
  });
  return loadItem(id);
}

/** Delete a line. Refused once any quantity has been delivered against it. */
export async function deleteItem(id: string): Promise<void> {
  const item = await loadItem(id);
  const purchase = await loadPurchase(item.purchaseId);
  assertEditable(purchase);
  if (item.qtyDelivered > 0) {
    throw new PurchaseError("ITEM_LOCKED", "an item with deliveries cannot be deleted");
  }

  await db.transaction(async (tx) => {
    await tx.delete(purchaseItems).where(eq(purchaseItems.id, id));
    if (item.requisitionItemId) {
      await syncRequisitionItemQty(tx, item.requisitionItemId, -item.qtyOrdered);
    }
    await bumpRevision(tx, item.purchaseId);
  });
}

/** Renumber items of a purchase to match the given id order (0-based). */
export async function reorderItems(
  purchaseId: string,
  orderedIds: string[],
): Promise<Item[]> {
  const purchase = await loadPurchase(purchaseId);
  assertEditable(purchase);

  const existing = await db
    .select()
    .from(purchaseItems)
    .where(eq(purchaseItems.purchaseId, purchaseId));
  const ids = new Set(existing.map((i) => i.id));
  if (orderedIds.length !== ids.size || !orderedIds.every((i) => ids.has(i))) {
    throw new PurchaseError("INVALID_INPUT", "orderedIds must list every item exactly once");
  }

  await db.transaction(async (tx) => {
    for (let i = 0; i < orderedIds.length; i++) {
      await tx
        .update(purchaseItems)
        .set({ sortOrder: i })
        .where(eq(purchaseItems.id, orderedIds[i] as string));
    }
    await bumpRevision(tx, purchaseId);
  });
  return db
    .select()
    .from(purchaseItems)
    .where(eq(purchaseItems.purchaseId, purchaseId))
    .orderBy(asc(purchaseItems.sortOrder));
}

// --- Reads for resolvers ---

export function listSections(purchaseId: string): Promise<Section[]> {
  return db
    .select()
    .from(purchaseSections)
    .where(eq(purchaseSections.purchaseId, purchaseId))
    .orderBy(asc(purchaseSections.sortOrder));
}

export function listItems(purchaseId: string): Promise<Item[]> {
  return db
    .select()
    .from(purchaseItems)
    .where(eq(purchaseItems.purchaseId, purchaseId))
    .orderBy(asc(purchaseItems.sortOrder));
}

export function listSectionItems(sectionId: string): Promise<Item[]> {
  return db
    .select()
    .from(purchaseItems)
    .where(eq(purchaseItems.sectionId, sectionId))
    .orderBy(asc(purchaseItems.sortOrder));
}

export function listSends(purchaseId: string): Promise<Send[]> {
  return db
    .select()
    .from(purchaseSends)
    .where(eq(purchaseSends.purchaseId, purchaseId))
    .orderBy(desc(purchaseSends.createdAt));
}

/** Σ(qtyOrdered × unitCostMinor) — the vendor invoice total, pre-landed-cost. */
export async function invoiceTotalMinor(purchaseId: string): Promise<number> {
  const rows = await db
    .select({
      total: sql<number>`COALESCE(SUM(${purchaseItems.qtyOrdered} * ${purchaseItems.unitCostMinor}), 0)`,
    })
    .from(purchaseItems)
    .where(eq(purchaseItems.purchaseId, purchaseId));
  return roundMoney(Number(rows[0]?.total ?? 0));
}

/**
 * Most recent unit cost per variant across a vendor's non-cancelled purchases.
 * This is what the vendor actually charges — unlike `productVariants.costMinor`,
 * which landed-cost delivery inflates with allocated freight. Used to prefill
 * new PO lines and to flag price changes on the PO editor. Newest purchase
 * wins (by document date, then creation time). Pass `excludePurchaseId` to
 * ignore the PO being edited, so its own lines don't shadow prior history.
 */
export async function lastVendorCosts(
  vendorId: string,
  opts?: { excludePurchaseId?: string | null },
): Promise<{ variantId: string; unitCostMinor: number }[]> {
  const conditions = [
    eq(purchases.vendorId, vendorId),
    ne(purchases.status, "cancelled"),
    isNotNull(purchaseItems.variantId),
  ];
  if (opts?.excludePurchaseId) {
    conditions.push(ne(purchases.id, opts.excludePurchaseId));
  }
  const rows = await db
    .select({
      variantId: purchaseItems.variantId,
      unitCostMinor: purchaseItems.unitCostMinor,
    })
    .from(purchaseItems)
    .innerJoin(purchases, eq(purchaseItems.purchaseId, purchases.id))
    .where(and(...conditions))
    .orderBy(
      desc(purchases.date),
      desc(purchases.createdAt),
      desc(purchaseItems.id),
    );
  const latest = new Map<string, number>();
  for (const r of rows) {
    const id = r.variantId as string;
    if (!latest.has(id)) latest.set(id, r.unitCostMinor);
  }
  return [...latest].map(([variantId, unitCostMinor]) => ({ variantId, unitCostMinor }));
}

/**
 * Stock lines whose variant the purchase's vendor has no `vendor_variant_codes`
 * mapping for — the vendor will not recognize those parts. The send screen
 * surfaces these as a pre-send warning and offers to map them inline. An
 * ad-hoc purchase (no vendor) and non-stock lines (no variant) have no
 * mapping to miss, so both are excluded.
 */
export async function unmappedLines(purchaseId: string): Promise<Item[]> {
  const purchase = await loadPurchase(purchaseId);
  if (!purchase.vendorId) return [];

  const stockLines = (await listItems(purchaseId)).filter((i) => i.variantId);
  if (stockLines.length === 0) return [];

  const mapped = await db
    .select({ variantId: vendorVariantCodes.variantId })
    .from(vendorVariantCodes)
    .where(
      and(
        eq(vendorVariantCodes.vendorId, purchase.vendorId),
        inArray(
          vendorVariantCodes.variantId,
          stockLines.map((i) => i.variantId as string),
        ),
      ),
    );
  const mappedVariants = new Set(mapped.map((m) => m.variantId));
  return stockLines.filter((i) => !mappedVariants.has(i.variantId as string));
}

// --- Send log ---

/**
 * Open a send: log that a purchase-order deep link was generated. Append-only
 * — re-sending adds another row. Snapshots the current `revision` (sending is
 * not a content change, so `revision` is not bumped). A `whatsapp` / `email`
 * row starts `prepared` and is finished by `confirmPurchaseSend`; a `manual`
 * row is sent off-system with nothing to confirm, so it is `sent` at once and
 * stamps `purchases.lastSentAt` immediately.
 */
export async function recordPurchaseSend(input: {
  purchaseId: string;
  channel: SendChannel;
  recipient: string;
  note?: string | null;
  createdByUserId: string;
}): Promise<Send> {
  const purchase = await loadPurchase(input.purchaseId);
  if (!input.recipient.trim()) {
    throw new PurchaseError("INVALID_INPUT", "recipient is required");
  }

  const id = ulid();
  const now = new Date();
  const isManual = input.channel === "manual";
  await db.transaction(async (tx) => {
    await tx.insert(purchaseSends).values({
      id,
      purchaseId: input.purchaseId,
      channel: input.channel,
      recipient: input.recipient.trim(),
      revision: purchase.revision,
      status: isManual ? "sent" : "prepared",
      sentAt: isManual ? now : null,
      note: input.note ?? null,
      createdByUserId: input.createdByUserId,
    });
    if (isManual) {
      await tx
        .update(purchases)
        .set({ lastSentAt: now })
        .where(eq(purchases.id, input.purchaseId));
    }
  });
  return loadSend(id);
}

/**
 * Confirm a `prepared` send — the clerk has verified the vendor received the
 * PO. Flips the row to `sent`, stamps `sentAt` and `purchases.lastSentAt`, and
 * optionally records the vendor's expected-delivery date. A send can only be
 * confirmed once.
 */
export async function confirmPurchaseSend(input: {
  id: string;
  expectedDeliveryDate?: string | null;
}): Promise<Send> {
  const send = await loadSend(input.id);
  if (send.status === "sent") {
    throw new PurchaseError("SEND_ALREADY_SENT", "this send is already confirmed");
  }
  const expectedDeliveryDate = input.expectedDeliveryDate?.trim() || null;

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(purchaseSends)
      .set({ status: "sent", sentAt: now, expectedDeliveryDate })
      .where(eq(purchaseSends.id, input.id));
    await tx
      .update(purchases)
      .set({ lastSentAt: now })
      .where(eq(purchases.id, send.purchaseId));
  });
  return loadSend(input.id);
}

async function syncRequisitionItemQty(tx: Tx, requisitionItemId: string, delta: number) {
  if (delta === 0) return;
  
  await tx.update(purchaseRequisitionItems)
    .set({ qtyOrdered: sql`${purchaseRequisitionItems.qtyOrdered} + ${delta}` })
    .where(eq(purchaseRequisitionItems.id, requisitionItemId));
    
  const reqItemRows = await tx.select({ requisitionId: purchaseRequisitionItems.requisitionId })
    .from(purchaseRequisitionItems)
    .where(eq(purchaseRequisitionItems.id, requisitionItemId));
    
  const reqItem = reqItemRows[0];
  if (!reqItem) return;
  const requisitionId = reqItem.requisitionId;

  const pending = await tx.select({ id: purchaseRequisitionItems.id })
    .from(purchaseRequisitionItems)
    .where(and(
      eq(purchaseRequisitionItems.requisitionId, requisitionId),
      sql`${purchaseRequisitionItems.qtyOrdered} < ${purchaseRequisitionItems.qtyRequested}`
    ))
    .limit(1);
    
  const ordered = await tx.select({ id: purchaseRequisitionItems.id })
    .from(purchaseRequisitionItems)
    .where(and(
      eq(purchaseRequisitionItems.requisitionId, requisitionId),
      sql`${purchaseRequisitionItems.qtyOrdered} > 0`
    ))
    .limit(1);

  let status: typeof purchaseRequisitions.$inferSelect.status = "open";
  if (ordered.length === 0) {
    status = "open";
  } else if (pending.length > 0) {
    status = "partially_ordered";
  } else {
    status = "fully_ordered";
  }

  await tx.update(purchaseRequisitions)
    .set({ status })
    .where(eq(purchaseRequisitions.id, requisitionId));
}

export async function updateItemsCosts(
  purchaseId: string,
  updates: Array<{
    id: string;
    baseCostMinor: number;
    discount?: string | null;
    taxPct?: number | null;
    unitCostMinor: number;
  }>
): Promise<Item[]> {
  const purchase = await loadPurchase(purchaseId);
  assertEditable(purchase);

  if (updates.length === 0) return [];

  // Validate inputs
  for (const update of updates) {
    if (!isMoney(update.baseCostMinor) || update.baseCostMinor < 0) {
      throw new PurchaseError("INVALID_INPUT", "baseCostMinor must be a non-negative amount");
    }
    if (!isMoney(update.unitCostMinor) || update.unitCostMinor < 0) {
      throw new PurchaseError("INVALID_INPUT", "unitCostMinor must be a non-negative amount");
    }
  }

  const ids = updates.map((u) => u.id);
  const items = await db.query.purchaseItems.findMany({
    where: inArray(purchaseItems.id, ids),
  });

  if (items.length !== updates.length) {
    throw new PurchaseError("INVALID_INPUT", "some items were not found");
  }

  for (const item of items) {
    if (item.purchaseId !== purchaseId) {
      throw new PurchaseError("INVALID_INPUT", "item belongs to a different purchase");
    }
    if (item.qtyDelivered > 0) {
      throw new PurchaseError(
        "ITEM_LOCKED",
        "costs cannot change after a delivery"
      );
    }
  }

  await db.transaction(async (tx) => {
    for (const update of updates) {
      await tx
        .update(purchaseItems)
        .set({
          baseCostMinor: update.baseCostMinor,
          discount: update.discount ?? null,
          taxPct: update.taxPct ?? null,
          unitCostMinor: update.unitCostMinor,
        })
        .where(eq(purchaseItems.id, update.id));
    }
    await bumpRevision(tx, purchaseId);
  });

  return db.query.purchaseItems.findMany({
    where: inArray(purchaseItems.id, ids),
  });
}

// --- A. Reprice purchase (unreceived or already-received PO) ---

export interface PurchaseRepriceLineInput {
  itemId: string;
  qty?: number | null;
  unitCostMinor: number;
  taxPct?: number | null;
}

export interface PurchaseRepriceCostInput {
  description: string;
  costMinor: number;
  vendorId?: string | null;
  parentIndex?: number | null;
}

export interface PurchaseRepriceLineDiff {
  itemId: string;
  description: string | null;
  variantId: string | null;
  oldQty: number;
  newQty: number;
  oldUnitCostMinor: number;
  newUnitCostMinor: number;
  unitCostDeltaMinor: number;
  oldLineTotalMinor: number;
  newLineTotalMinor: number;
  lineTotalDeltaMinor: number;
  oldLandedUnitCostMinor: number;
  newLandedUnitCostMinor: number;
  landedUnitCostDeltaMinor: number;
  oldLandedCostMinor: number;
  newLandedCostMinor: number;
  landedCostDeltaMinor: number;
}

export interface PurchaseRepriceResult {
  purchase: Purchase;
  reason: string;
  oldTotalMinor: number;
  newTotalMinor: number;
  totalDeltaMinor: number;
  oldFreightMinor: number;
  newFreightMinor: number;
  freightDeltaMinor: number;
  lines: PurchaseRepriceLineDiff[];
  lineDiffs: PurchaseRepriceLineDiff[];
  deliveryId: string | null;
  supersededDeliveryIds: string[];
}

/**
 * Correct a purchase order's line prices/quantities and optional freight cost
 * nodes in a single transaction, whether the PO is still open or has already
 * been received.
 *
 * - Validates not cancelled, every `itemId` belongs to the PO, `qty` defaults
 *   to `qtyOrdered`, `unitCostMinor > 0`, and `Σ(qty × unitCostMinor) === expectedTotalMinor`
 *   after 2-dp rounding (throwing `TOTAL_MISMATCH` with the exact diff on mismatch).
 * - If unreceived (no committed deliveries): updates PO line costs and any
 *   draft delivery freight cost nodes, bumps `revision`, and returns the diff.
 * - If already received: reverses the live arrival + transit delivery tree via
 *   `cancelDelivery` (stock back, pre-receipt WAC restored, AP reversed), updates
 *   PO line costs, recreates transit + arrival deliveries with the same dates and
 *   cost-node structure (or replacement `costNodes`), re-allocates freight by
 *   line value (`allocateProportional`), and commits them.
 */
export async function repricePurchase(input: {
  purchaseId: string;
  lines: PurchaseRepriceLineInput[];
  costNodes?: PurchaseRepriceCostInput[] | null;
  reason: string;
  expectedTotalMinor?: number | null;
  userId?: string;
}): Promise<PurchaseRepriceResult> {
  const reasonText = input.reason?.trim();
  if (!reasonText) {
    throw new PurchaseError("INVALID_INPUT", "reason is required");
  }
  if (!input.lines || input.lines.length === 0) {
    throw new PurchaseError("INVALID_INPUT", "lines cannot be empty");
  }

  return db.transaction(async (tx) => {
    const purchase = await tx.query.purchases.findFirst({
      where: eq(purchases.id, input.purchaseId),
    });
    if (!purchase) throw new PurchaseError("PURCHASE_NOT_FOUND");
    assertEditable(purchase);

    const actorUserId = input.userId ?? purchase.createdByUserId ?? "";

    const poItems = await tx
      .select()
      .from(purchaseItems)
      .where(eq(purchaseItems.purchaseId, purchase.id))
      .orderBy(asc(purchaseItems.sortOrder));
    const poItemById = new Map(poItems.map((it) => [it.id, it]));

    const seenItems = new Set<string>();
    const updatesByItemId = new Map<
      string,
      { qty: number; unitCostMinor: number; taxPct: number | null }
    >();

    for (const line of input.lines) {
      if (seenItems.has(line.itemId)) {
        throw new PurchaseError("INVALID_INPUT", `duplicate itemId ${line.itemId}`);
      }
      seenItems.add(line.itemId);

      const existing = poItemById.get(line.itemId);
      if (!existing) {
        throw new PurchaseError(
          "ITEM_NOT_FOUND",
          `item ${line.itemId} does not belong to purchase ${purchase.id}`,
        );
      }

      const qty = line.qty ?? existing.qtyOrdered;
      if (!Number.isInteger(qty) || qty <= 0) {
        throw new PurchaseError(
          "INVALID_INPUT",
          `qty for item ${line.itemId} must be a positive integer`,
        );
      }
      if (!isMoney(line.unitCostMinor)) {
        throw new PurchaseError(
          "INVALID_INPUT",
          `unitCostMinor for item ${line.itemId} must be a valid money amount`,
        );
      }
      if (line.unitCostMinor <= 0) {
        throw new PurchaseError(
          "ZERO_COST_LINES",
          `unitCostMinor for item ${line.itemId} must be > 0`,
        );
      }

      updatesByItemId.set(line.itemId, {
        qty,
        unitCostMinor: roundMoney(line.unitCostMinor),
        taxPct: line.taxPct !== undefined ? line.taxPct : existing.taxPct,
      });
    }

    if (input.costNodes) {
      for (let i = 0; i < input.costNodes.length; i++) {
        const cn = input.costNodes[i]!;
        if (!isMoney(cn.costMinor) || cn.costMinor < 0) {
          throw new PurchaseError(
            "INVALID_INPUT",
            `costNode[${i}] costMinor must be a non-negative money amount`,
          );
        }
        if (cn.parentIndex != null) {
          if (
            !Number.isInteger(cn.parentIndex) ||
            cn.parentIndex < 0 ||
            cn.parentIndex >= input.costNodes.length ||
            cn.parentIndex === i
          ) {
            throw new PurchaseError(
              "INVALID_INPUT",
              `costNode[${i}] has invalid parentIndex ${cn.parentIndex}`,
            );
          }
        }
      }
    }

    const oldTotalMinor = roundMoney(
      poItems.reduce((sum, it) => sum + roundMoney(it.qtyOrdered * it.unitCostMinor), 0),
    );
    const newTotalMinor = roundMoney(
      poItems.reduce((sum, it) => {
        const upd = updatesByItemId.get(it.id);
        const q = upd ? upd.qty : it.qtyOrdered;
        const c = upd ? upd.unitCostMinor : it.unitCostMinor;
        return sum + roundMoney(q * c);
      }, 0),
    );

    if (input.expectedTotalMinor != null) {
      if (!isMoney(input.expectedTotalMinor)) {
        throw new PurchaseError(
          "INVALID_INPUT",
          "expectedTotalMinor must be a valid money amount",
        );
      }
      const expected = roundMoney(input.expectedTotalMinor);
      if (newTotalMinor !== expected) {
        const diff = roundMoney(newTotalMinor - expected);
        const signed = diff > 0 ? `+${diff}` : `${diff}`;
        throw new PurchaseError(
          "TOTAL_MISMATCH",
          `recomputed total ${newTotalMinor} does not match expectedTotalMinor ${expected} (diff: ${signed})`,
        );
      }
    }

    // Discover all deliveries linked to this PO (by header purchaseId or via leaves).
    const poItemIds = poItems.map((it) => it.id);
    const deliveryIds = new Set<string>();
    const directDeliveries = await tx
      .select({ id: purchaseDeliveries.id })
      .from(purchaseDeliveries)
      .where(eq(purchaseDeliveries.purchaseId, purchase.id));
    for (const d of directDeliveries) deliveryIds.add(d.id);

    if (poItemIds.length > 0) {
      const leafDeliveries = await tx
        .select({ deliveryId: purchaseDeliveryItems.deliveryId })
        .from(purchaseDeliveryItems)
        .where(inArray(purchaseDeliveryItems.purchaseItemId, poItemIds));
      for (const l of leafDeliveries) deliveryIds.add(l.deliveryId);
    }

    const allDeliveries =
      deliveryIds.size > 0
        ? await tx
            .select()
            .from(purchaseDeliveries)
            .where(inArray(purchaseDeliveries.id, [...deliveryIds]))
            .orderBy(asc(purchaseDeliveries.createdAt), asc(purchaseDeliveries.id))
        : [];

    const liveDeliveries = allDeliveries.filter((d) => d.status === "delivered");
    const liveTransits = liveDeliveries.filter((d) => d.kind === "transit");
    const liveArrivals = liveDeliveries.filter((d) => d.kind === "arrival");
    const draftDeliveries = allDeliveries.filter((d) => d.status === "draft");

    // Capture old per-item landed costs and old total freight before modifying anything.
    const oldLandedCostByItem = new Map<string, number>();
    const oldLandedQtyByItem = new Map<string, number>();
    let oldFreightMinor = 0;

    const referenceDeliveries =
      liveArrivals.length > 0 ? liveArrivals : draftDeliveries;
    for (const del of referenceDeliveries) {
      const delItems = await tx
        .select()
        .from(purchaseDeliveryItems)
        .where(eq(purchaseDeliveryItems.deliveryId, del.id))
        .orderBy(asc(purchaseDeliveryItems.sortOrder));
      const leafIdToPurchaseItem = new Map<string, string>();
      for (const di of delItems) {
        if (di.purchaseItemId) leafIdToPurchaseItem.set(di.id, di.purchaseItemId);
        else oldFreightMinor = roundMoney(oldFreightMinor + di.costMinor);
      }
      const landings = await deliveryLeafLandings(del.id, tx);
      for (const l of landings) {
        const pid = leafIdToPurchaseItem.get(l.itemId);
        if (!pid) continue;
        oldLandedCostByItem.set(
          pid,
          roundMoney((oldLandedCostByItem.get(pid) ?? 0) + l.landedCostMinor),
        );
        oldLandedQtyByItem.set(pid, (oldLandedQtyByItem.get(pid) ?? 0) + l.qty);
        oldFreightMinor = roundMoney(oldFreightMinor + l.transitFreightMinor);
      }
    }

    for (const it of poItems) {
      if (!oldLandedCostByItem.has(it.id)) {
        oldLandedCostByItem.set(it.id, roundMoney(it.qtyOrdered * it.unitCostMinor));
        oldLandedQtyByItem.set(it.id, it.qtyOrdered);
      }
    }

    const supersededDeliveryIds: string[] = [];
    let finalDeliveryId: string | null = null;
    const newLandedCostByItem = new Map<string, number>();
    const newLandedQtyByItem = new Map<string, number>();
    let newFreightMinor = 0;

    // Helper: create cost nodes from `PurchaseRepriceCostInput[]` inside `deliveryId`
    // and return the created node IDs by index.
    const insertCostNodesInput = async (
      deliveryId: string,
      nodes: PurchaseRepriceCostInput[],
    ): Promise<string[]> => {
      const createdIds: string[] = new Array(nodes.length);
      const remaining = new Set(nodes.map((_, idx) => idx));
      while (remaining.size > 0) {
        let progressed = false;
        for (const idx of [...remaining]) {
          const cn = nodes[idx]!;
          if (cn.parentIndex != null && !createdIds[cn.parentIndex]) continue;
          const parentItemId =
            cn.parentIndex != null ? (createdIds[cn.parentIndex] ?? null) : null;
          const item = await createDeliveryItem(
            {
              deliveryId,
              parentItemId,
              vendorId: cn.vendorId ?? null,
              description: cn.description || "Freight",
              costMinor: roundMoney(cn.costMinor),
              sortOrder: idx,
            },
            tx,
          );
          createdIds[idx] = item.id;
          remaining.delete(idx);
          progressed = true;
        }
        if (!progressed) {
          throw new PurchaseError(
            "INVALID_INPUT",
            "cycle detected in costNodes parentIndex",
          );
        }
      }
      return createdIds;
    };

    if (liveDeliveries.length === 0) {
      // --- Unreceived PO ---
      for (const it of poItems) {
        const upd = updatesByItemId.get(it.id);
        if (!upd) continue;
        await tx
          .update(purchaseItems)
          .set({
            qtyOrdered: upd.qty,
            baseCostMinor: upd.unitCostMinor,
            unitCostMinor: upd.unitCostMinor,
            taxPct: upd.taxPct,
          })
          .where(eq(purchaseItems.id, it.id));
        if (upd.qty !== it.qtyOrdered && it.requisitionItemId) {
          await syncRequisitionItemQty(tx, it.requisitionItemId, upd.qty - it.qtyOrdered);
        }
      }

      // Update any existing draft delivery's leaves and cost nodes.
      if (draftDeliveries.length > 0) {
        const draft = draftDeliveries[0]!;
        finalDeliveryId = draft.id;
        const draftItems = await tx
          .select()
          .from(purchaseDeliveryItems)
          .where(eq(purchaseDeliveryItems.deliveryId, draft.id))
          .orderBy(asc(purchaseDeliveryItems.sortOrder));

        for (const di of draftItems) {
          if (!di.purchaseItemId) continue;
          const upd = updatesByItemId.get(di.purchaseItemId);
          const orig = poItemById.get(di.purchaseItemId);
          const unitCost = upd?.unitCostMinor ?? orig?.unitCostMinor ?? 0;
          const nextLeafQty =
            upd && di.qty === orig?.qtyOrdered ? upd.qty : (di.qty ?? upd?.qty ?? 1);
          await tx
            .update(purchaseDeliveryItems)
            .set({
              qty: nextLeafQty,
              costMinor: roundMoney(nextLeafQty * unitCost),
            })
            .where(eq(purchaseDeliveryItems.id, di.id));
        }

        if (input.costNodes) {
          // Detach leaves from old cost nodes, remove old cost nodes, and insert new ones.
          await tx
            .update(purchaseDeliveryItems)
            .set({ parentItemId: null })
            .where(
              and(
                eq(purchaseDeliveryItems.deliveryId, draft.id),
                isNotNull(purchaseDeliveryItems.purchaseItemId),
              ),
            );
          await tx
            .delete(purchaseDeliveryItems)
            .where(
              and(
                eq(purchaseDeliveryItems.deliveryId, draft.id),
                isNull(purchaseDeliveryItems.purchaseItemId),
              ),
            );
          const createdIds = await insertCostNodesInput(draft.id, input.costNodes);
          const hasHierarchy = input.costNodes.some((cn) => cn.parentIndex != null);
          if (hasHierarchy && createdIds[0]) {
            await tx
              .update(purchaseDeliveryItems)
              .set({ parentItemId: createdIds[0] })
              .where(
                and(
                  eq(purchaseDeliveryItems.deliveryId, draft.id),
                  isNotNull(purchaseDeliveryItems.purchaseItemId),
                ),
              );
          }
          const nextCostSum = roundMoney(
            input.costNodes.reduce((s, cn) => s + roundMoney(cn.costMinor), 0),
          );
          await tx
            .update(purchaseDeliveries)
            .set({ totalCostMinor: nextCostSum })
            .where(eq(purchaseDeliveries.id, draft.id));
        }

        const landings = await deliveryLeafLandings(draft.id, tx);
        const refreshedDraftItems = await tx
          .select()
          .from(purchaseDeliveryItems)
          .where(eq(purchaseDeliveryItems.deliveryId, draft.id));
        const leafMap = new Map<string, string>();
        for (const di of refreshedDraftItems) {
          if (di.purchaseItemId) leafMap.set(di.id, di.purchaseItemId);
          else newFreightMinor = roundMoney(newFreightMinor + di.costMinor);
        }
        for (const l of landings) {
          const pid = leafMap.get(l.itemId);
          if (!pid) continue;
          newLandedCostByItem.set(
            pid,
            roundMoney((newLandedCostByItem.get(pid) ?? 0) + l.landedCostMinor),
          );
          newLandedQtyByItem.set(pid, (newLandedQtyByItem.get(pid) ?? 0) + l.qty);
          newFreightMinor = roundMoney(newFreightMinor + l.transitFreightMinor);
        }
      } else {
        // No draft delivery yet: compute freight allocation directly via allocateProportional
        // if costNodes were provided, and persist a draft delivery if costNodes are non-empty.
        const updatedPoItems = await tx
          .select()
          .from(purchaseItems)
          .where(eq(purchaseItems.purchaseId, purchase.id))
          .orderBy(asc(purchaseItems.sortOrder));
        const totalCostNodes = roundMoney(
          (input.costNodes ?? []).reduce((s, cn) => s + roundMoney(cn.costMinor), 0),
        );
        newFreightMinor = totalCostNodes;

        if (input.costNodes && input.costNodes.length > 0) {
          const draftId = ulid();
          await tx.insert(purchaseDeliveries).values({
            id: draftId,
            kind: "arrival",
            date: purchase.date,
            purchaseId: purchase.id,
            totalCostMinor: totalCostNodes,
            createdByUserId: actorUserId,
          });
          const createdIds = await insertCostNodesInput(draftId, input.costNodes);
          const hasHierarchy = input.costNodes.some((cn) => cn.parentIndex != null);
          const leafParentId = hasHierarchy ? (createdIds[0] ?? null) : null;
          for (let i = 0; i < updatedPoItems.length; i++) {
            const pi = updatedPoItems[i]!;
            await createDeliveryItem(
              {
                deliveryId: draftId,
                parentItemId: leafParentId,
                purchaseItemId: pi.id,
                description: pi.description || "PO Line",
                qty: pi.qtyOrdered,
                costMinor: roundMoney(pi.qtyOrdered * pi.unitCostMinor),
                sortOrder: input.costNodes.length + i,
              },
              tx,
            );
          }
          finalDeliveryId = draftId;
        }

        const stockItems = updatedPoItems.filter((i) => i.variantId != null);
        const weights = stockItems.map((i) => roundMoney(i.qtyOrdered * i.unitCostMinor));
        const shares =
          totalCostNodes > 0 && stockItems.length > 0
            ? allocateProportional(totalCostNodes, weights)
            : stockItems.map(() => 0);
        const shareByItem = new Map<string, number>();
        stockItems.forEach((it, idx) => shareByItem.set(it.id, shares[idx] ?? 0));

        for (const it of updatedPoItems) {
          const base = roundMoney(it.qtyOrdered * it.unitCostMinor);
          const freight = shareByItem.get(it.id) ?? 0;
          newLandedCostByItem.set(it.id, roundMoney(base + freight));
          newLandedQtyByItem.set(it.id, it.qtyOrdered);
        }
      }
    } else {
      // --- Already-received PO ---
      // 1. Snapshot live transit + arrival deliveries and their items before cancelling.
      type DeliverySnapshot = {
        delivery: typeof purchaseDeliveries.$inferSelect;
        items: Array<typeof purchaseDeliveryItems.$inferSelect>;
      };
      const transitSnapshots: DeliverySnapshot[] = [];
      for (const tr of liveTransits) {
        const items = await tx
          .select()
          .from(purchaseDeliveryItems)
          .where(eq(purchaseDeliveryItems.deliveryId, tr.id))
          .orderBy(asc(purchaseDeliveryItems.sortOrder), asc(purchaseDeliveryItems.id));
        transitSnapshots.push({ delivery: tr, items });
      }
      const arrivalSnapshots: DeliverySnapshot[] = [];
      for (const arr of liveArrivals) {
        const items = await tx
          .select()
          .from(purchaseDeliveryItems)
          .where(eq(purchaseDeliveryItems.deliveryId, arr.id))
          .orderBy(asc(purchaseDeliveryItems.sortOrder), asc(purchaseDeliveryItems.id));
        arrivalSnapshots.push({ delivery: arr, items });
      }

      // Capture purchase_receive movements from the live arrivals so we can
      // unwind their WAC contribution if pre-existing stock remains after cancel.
      const liveArrivalIds = liveArrivals.map((a) => a.id);
      const oldReceiveMovements =
        liveArrivalIds.length > 0
          ? await tx
              .select()
              .from(stockMovements)
              .where(
                and(
                  eq(stockMovements.refType, "purchase"),
                  inArray(stockMovements.refId, liveArrivalIds),
                  eq(stockMovements.type, "purchase_receive"),
                ),
              )
          : [];
      const oldRecvByVariant = new Map<string, { qty: number; totalCost: number }>();
      for (const mv of oldReceiveMovements) {
        const cur = oldRecvByVariant.get(mv.variantId) ?? { qty: 0, totalCost: 0 };
        cur.qty += mv.qtyDelta;
        cur.totalCost = roundMoney(
          cur.totalCost + roundMoney(mv.qtyDelta * (mv.unitCost ?? 0)),
        );
        oldRecvByVariant.set(mv.variantId, cur);
      }

      const auditNote = `Reprice PO ${purchase.id}: ${reasonText}`;

      // 2. Cancel live arrivals and live transit hops using cancelDelivery.
      for (const arr of liveArrivals) {
        await cancelDelivery(arr.id, actorUserId, tx, auditNote);
        supersededDeliveryIds.push(arr.id);
      }
      for (const tr of liveTransits) {
        await cancelDelivery(tr.id, actorUserId, tx, auditNote);
        supersededDeliveryIds.push(tr.id);
      }

      // 3. Re-value WAC back to pre-receipt cost for any variant that had
      //    pre-existing stock (totalQty > 0 after cancel) so the re-receipt blends
      //    against the true pre-receipt cost rather than double-counting old receipt cost.
      for (const [variantId, oldRecv] of oldRecvByVariant) {
        const v = await tx.query.productVariants.findFirst({
          where: eq(productVariants.id, variantId),
        });
        if (!v || v.totalQty <= 0) continue;
        const preCancelQty = v.totalQty + oldRecv.qty;
        const preReceiptPool = preCancelQty * v.costMinor - oldRecv.totalCost;
        const preReceiptUnitCost = Math.max(0, roundMoney(preReceiptPool / v.totalQty));
        if (preReceiptUnitCost !== v.costMinor) {
          await recordMovement(
            {
              variantId,
              type: "cost_override",
              qtyDelta: 0,
              unitCost: preReceiptUnitCost,
              refType: "purchase",
              refId: purchase.id,
              reason: auditNote,
              createdByUserId: actorUserId,
            },
            tx,
          );
        }
      }

      // 4. Update PO lines (costs + quantities).
      for (const it of poItems) {
        const upd = updatesByItemId.get(it.id);
        if (!upd) continue;
        await tx
          .update(purchaseItems)
          .set({
            qtyOrdered: upd.qty,
            baseCostMinor: upd.unitCostMinor,
            unitCostMinor: upd.unitCostMinor,
            taxPct: upd.taxPct,
          })
          .where(eq(purchaseItems.id, it.id));
        if (upd.qty !== it.qtyOrdered && it.requisitionItemId) {
          await syncRequisitionItemQty(tx, it.requisitionItemId, upd.qty - it.qtyOrdered);
        }
      }

      const refreshedItems = await tx
        .select()
        .from(purchaseItems)
        .where(eq(purchaseItems.purchaseId, purchase.id))
        .orderBy(asc(purchaseItems.sortOrder));
      const refreshedById = new Map(refreshedItems.map((it) => [it.id, it]));

      // Helper to clone a delivery's item tree (cost nodes + leaves) into `newDeliveryId`,
      // updating leaf costs (and leaf qty when the PO line's qtyOrdered changed).
      const recreateDeliveryItems = async (
        newDeliveryId: string,
        oldItems: Array<typeof purchaseDeliveryItems.$inferSelect>,
        overrideCostNodes?: PurchaseRepriceCostInput[] | null,
      ) => {
        if (overrideCostNodes) {
          const createdIds = await insertCostNodesInput(newDeliveryId, overrideCostNodes);
          const hasHierarchy = overrideCostNodes.some((cn) => cn.parentIndex != null);
          const leafParentId = hasHierarchy ? (createdIds[0] ?? null) : null;
          const oldLeaves = oldItems.filter((i) => i.purchaseItemId != null);
          for (let i = 0; i < oldLeaves.length; i++) {
            const leaf = oldLeaves[i]!;
            const pi = refreshedById.get(leaf.purchaseItemId as string);
            const origPi = poItemById.get(leaf.purchaseItemId as string);
            if (!pi) continue;
            const leafQty =
              origPi && leaf.qty === origPi.qtyOrdered
                ? pi.qtyOrdered
                : Math.min(leaf.qty ?? pi.qtyOrdered, pi.qtyOrdered);
            await createDeliveryItem(
              {
                deliveryId: newDeliveryId,
                parentItemId: leafParentId,
                purchaseItemId: pi.id,
                description: leaf.description,
                qty: leafQty,
                costMinor: roundMoney(leafQty * pi.unitCostMinor),
                sortOrder: overrideCostNodes.length + i,
              },
              tx,
            );
          }
          return;
        }

        const oldToNewId = new Map<string, string>();
        const remaining = new Set(oldItems.map((it) => it.id));
        while (remaining.size > 0) {
          let progressed = false;
          for (const oldItem of oldItems) {
            if (!remaining.has(oldItem.id)) continue;
            if (oldItem.parentItemId && !oldToNewId.has(oldItem.parentItemId)) {
              continue;
            }
            const newParentId = oldItem.parentItemId
              ? (oldToNewId.get(oldItem.parentItemId) ?? null)
              : null;

            if (oldItem.purchaseItemId) {
              const pi = refreshedById.get(oldItem.purchaseItemId);
              const origPi = poItemById.get(oldItem.purchaseItemId);
              if (!pi) {
                remaining.delete(oldItem.id);
                progressed = true;
                continue;
              }
              const leafQty =
                origPi && oldItem.qty === origPi.qtyOrdered
                  ? pi.qtyOrdered
                  : Math.min(oldItem.qty ?? pi.qtyOrdered, pi.qtyOrdered);
              const created = await createDeliveryItem(
                {
                  deliveryId: newDeliveryId,
                  parentItemId: newParentId,
                  purchaseItemId: pi.id,
                  description: oldItem.description,
                  qty: leafQty,
                  costMinor: roundMoney(leafQty * pi.unitCostMinor),
                  sortOrder: oldItem.sortOrder,
                },
                tx,
              );
              oldToNewId.set(oldItem.id, created.id);
            } else {
              const created = await createDeliveryItem(
                {
                  deliveryId: newDeliveryId,
                  parentItemId: newParentId,
                  vendorId: oldItem.vendorId,
                  description: oldItem.description,
                  costMinor: oldItem.costMinor,
                  sortOrder: oldItem.sortOrder,
                },
                tx,
              );
              oldToNewId.set(oldItem.id, created.id);
            }
            remaining.delete(oldItem.id);
            progressed = true;
          }
          if (!progressed) break;
        }
      };

      // 5. Recreate and commit transit hops first so the transit pool reflects new line values.
      for (const trSnap of transitSnapshots) {
        const newTr = await createDelivery(
          {
            kind: "transit",
            date: trSnap.delivery.date,
            biller: trSnap.delivery.biller,
            purchaseId: trSnap.delivery.purchaseId,
            createdByUserId: actorUserId,
          },
          tx,
        );
        await recreateDeliveryItems(newTr.id, trSnap.items, null);
        await commitDelivery(newTr.id, actorUserId, { reason: auditNote }, tx);
      }

      // 6. Recreate and commit arrival deliveries with the same dates and cost-node structure
      //    (or override with `input.costNodes` if provided).
      for (let idx = 0; idx < arrivalSnapshots.length; idx++) {
        const arrSnap = arrivalSnapshots[idx]!;
        const newArr = await createDelivery(
          {
            kind: "arrival",
            date: arrSnap.delivery.date,
            biller: arrSnap.delivery.biller,
            targetLocationId: arrSnap.delivery.targetLocationId,
            usePreferredLocations: arrSnap.delivery.usePreferredLocations,
            purchaseId: arrSnap.delivery.purchaseId,
            createdByUserId: actorUserId,
          },
          tx,
        );
        const overrideNodes = idx === 0 && input.costNodes ? input.costNodes : null;
        await recreateDeliveryItems(newArr.id, arrSnap.items, overrideNodes);
        await commitDelivery(
          newArr.id,
          actorUserId,
          {
            acknowledgeUnmapped: true,
            acknowledgeZeroCost: false,
            originalDestinations: new Map(oldReceiveMovements
              .filter(movement => movement.refId === arrSnap.delivery.id)
              .map(movement => [movement.variantId, movement.locationId])),
            reason: auditNote,
          },
          tx,
        );
        finalDeliveryId = newArr.id;

        const newArrItems = await tx
          .select()
          .from(purchaseDeliveryItems)
          .where(eq(purchaseDeliveryItems.deliveryId, newArr.id));
        const leafIdToPid = new Map<string, string>();
        for (const di of newArrItems) {
          if (di.purchaseItemId) leafIdToPid.set(di.id, di.purchaseItemId);
          else newFreightMinor = roundMoney(newFreightMinor + di.costMinor);
        }
        const landings = await deliveryLeafLandings(newArr.id, tx);
        for (const l of landings) {
          const pid = leafIdToPid.get(l.itemId);
          if (!pid) continue;
          newLandedCostByItem.set(
            pid,
            roundMoney((newLandedCostByItem.get(pid) ?? 0) + l.landedCostMinor),
          );
          newLandedQtyByItem.set(pid, (newLandedQtyByItem.get(pid) ?? 0) + l.qty);
          newFreightMinor = roundMoney(newFreightMinor + l.transitFreightMinor);
        }
      }
    }

    // 7. Bump PO revision and record audit reason on the PO header.
    const nextMemo = purchase.memo?.trim()
      ? `${purchase.memo.trim()}\n[Reprice] ${reasonText}`
      : `[Reprice] ${reasonText}`;
    await tx
      .update(purchases)
      .set({ memo: nextMemo })
      .where(eq(purchases.id, purchase.id));
    await bumpRevision(tx, purchase.id);

    const updatedPurchase = (await tx.query.purchases.findFirst({
      where: eq(purchases.id, purchase.id),
    })) as Purchase;
    const finalItems = await tx
      .select()
      .from(purchaseItems)
      .where(eq(purchaseItems.purchaseId, purchase.id))
      .orderBy(asc(purchaseItems.sortOrder));

    const lineDiffs: PurchaseRepriceLineDiff[] = finalItems.map((newIt) => {
      const oldIt = poItemById.get(newIt.id)!;
      const oldQty = oldIt.qtyOrdered;
      const newQty = newIt.qtyOrdered;
      const oldUnitCostMinor = oldIt.unitCostMinor;
      const newUnitCostMinor = newIt.unitCostMinor;
      const oldLineTotalMinor = roundMoney(oldQty * oldUnitCostMinor);
      const newLineTotalMinor = roundMoney(newQty * newUnitCostMinor);

      const oldLandedCostMinor =
        oldLandedCostByItem.get(newIt.id) ?? oldLineTotalMinor;
      const oldLQty = oldLandedQtyByItem.get(newIt.id) ?? oldQty;
      const oldLandedUnitCostMinor =
        oldLQty > 0 ? roundMoney(oldLandedCostMinor / oldLQty) : oldUnitCostMinor;

      const newLandedCostMinor =
        newLandedCostByItem.get(newIt.id) ?? newLineTotalMinor;
      const newLQty = newLandedQtyByItem.get(newIt.id) ?? newQty;
      const newLandedUnitCostMinor =
        newLQty > 0 ? roundMoney(newLandedCostMinor / newLQty) : newUnitCostMinor;

      return {
        itemId: newIt.id,
        description: newIt.description,
        variantId: newIt.variantId,
        oldQty,
        newQty,
        oldUnitCostMinor,
        newUnitCostMinor,
        unitCostDeltaMinor: roundMoney(newUnitCostMinor - oldUnitCostMinor),
        oldLineTotalMinor,
        newLineTotalMinor,
        lineTotalDeltaMinor: roundMoney(newLineTotalMinor - oldLineTotalMinor),
        oldLandedUnitCostMinor,
        newLandedUnitCostMinor,
        landedUnitCostDeltaMinor: roundMoney(
          newLandedUnitCostMinor - oldLandedUnitCostMinor,
        ),
        oldLandedCostMinor,
        newLandedCostMinor,
        landedCostDeltaMinor: roundMoney(newLandedCostMinor - oldLandedCostMinor),
      };
    });

    return {
      purchase: updatedPurchase,
      reason: reasonText,
      oldTotalMinor,
      newTotalMinor,
      totalDeltaMinor: roundMoney(newTotalMinor - oldTotalMinor),
      oldFreightMinor,
      newFreightMinor,
      freightDeltaMinor: roundMoney(newFreightMinor - oldFreightMinor),
      lines: lineDiffs,
      lineDiffs,
      deliveryId: finalDeliveryId,
      supersededDeliveryIds,
    };
  });
}

// --- B. Purchase receipt preview ---

export interface PurchaseReceiptPreviewLine {
  itemId: string;
  purchaseItem: Item;
  variantId: string | null;
  description: string | null;
  qtyOrdered: number;
  qtyDelivered: number;
  plannedQty: number;
  unitCostMinor: number;
  baseCostMinor: number;
  freightMinor: number;
  transitFreightMinor: number;
  landedCostMinor: number;
  landedUnitCostMinor: number;
  isStock: boolean;
}

export interface PurchaseReceiptPreview {
  purchaseId: string;
  deliveryId: string | null;
  targetLocationId: string | null;
  totalBaseCostMinor: number;
  totalFreightMinor: number;
  totalLandedCostMinor: number;
  lines: PurchaseReceiptPreviewLine[];
  unmappedLines: Item[];
  zeroCostLines: Item[];
  canCommit: boolean;
}

/**
 * Preview the receipt of a purchase order before committing: per-line planned
 * quantity, target location, landed cost after freight + transit pool, plus
 * `unmappedLines` (lines with `variantId = null`) and `zeroCostLines` (lines
 * with `unitCostMinor <= 0`) that would trigger receipt guards on `commitDelivery`.
 */
export async function purchaseReceiptPreview(
  purchaseId: string,
): Promise<PurchaseReceiptPreview> {
  const purchase = await loadPurchase(purchaseId);
  const poItems = await listItems(purchase.id);
  const poItemById = new Map(poItems.map((it) => [it.id, it]));
  const poItemIds = poItems.map((it) => it.id);

  // Locate an open draft arrival delivery (or the latest committed arrival if already complete).
  const deliveryIds = new Set<string>();
  const direct = await db
    .select({ id: purchaseDeliveries.id })
    .from(purchaseDeliveries)
    .where(eq(purchaseDeliveries.purchaseId, purchase.id));
  for (const d of direct) deliveryIds.add(d.id);
  if (poItemIds.length > 0) {
    const viaLeaves = await db
      .select({ deliveryId: purchaseDeliveryItems.deliveryId })
      .from(purchaseDeliveryItems)
      .where(inArray(purchaseDeliveryItems.purchaseItemId, poItemIds));
    for (const l of viaLeaves) deliveryIds.add(l.deliveryId);
  }

  const candidateDeliveries =
    deliveryIds.size > 0
      ? await db
          .select()
          .from(purchaseDeliveries)
          .where(
            and(
              inArray(purchaseDeliveries.id, [...deliveryIds]),
              eq(purchaseDeliveries.kind, "arrival"),
            ),
          )
          .orderBy(desc(purchaseDeliveries.createdAt))
      : [];

  const activeDelivery =
    candidateDeliveries.find((d) => d.status === "draft") ??
    candidateDeliveries.find((d) => d.status === "delivered") ??
    null;

  const targetLocationId = activeDelivery?.targetLocationId ?? null;
  const pool = await transitRateByPurchaseItem(db, poItemIds);

  const previewByItem = new Map<
    string,
    {
      plannedQty: number;
      baseCostMinor: number;
      freightMinor: number;
      transitFreightMinor: number;
      landedCostMinor: number;
    }
  >();

  if (activeDelivery) {
    const delItems = await db
      .select()
      .from(purchaseDeliveryItems)
      .where(eq(purchaseDeliveryItems.deliveryId, activeDelivery.id))
      .orderBy(asc(purchaseDeliveryItems.sortOrder));
    const leaves = delItems.filter((i) => i.purchaseItemId != null);

    if (leaves.length > 0) {
      const leafIdToPid = new Map<string, string>();
      for (const l of leaves) {
        if (l.purchaseItemId) leafIdToPid.set(l.id, l.purchaseItemId);
      }
      const landings = await deliveryLeafLandings(activeDelivery.id);
      for (const l of landings) {
        const pid = leafIdToPid.get(l.itemId);
        if (!pid) continue;
        const cur = previewByItem.get(pid) ?? {
          plannedQty: 0,
          baseCostMinor: 0,
          freightMinor: 0,
          transitFreightMinor: 0,
          landedCostMinor: 0,
        };
        cur.plannedQty += l.qty;
        cur.baseCostMinor = roundMoney(cur.baseCostMinor + l.baseCostMinor);
        cur.freightMinor = roundMoney(cur.freightMinor + l.freightMinor);
        cur.transitFreightMinor = roundMoney(
          cur.transitFreightMinor + l.transitFreightMinor,
        );
        cur.landedCostMinor = roundMoney(cur.landedCostMinor + l.landedCostMinor);
        previewByItem.set(pid, cur);
      }
    } else {
      // Draft has cost nodes only; simulate receiving all remaining PO quantities.
      const virtualLeaves = poItems.map((pi, idx) => {
        const rem = Math.max(0, pi.qtyOrdered - pi.qtyDelivered);
        return {
          id: `virtual_${pi.id}`,
          deliveryId: activeDelivery.id,
          parentItemId: null,
          purchaseItemId: pi.id,
          vendorId: null,
          description: pi.description ?? "",
          qty: rem,
          costMinor: roundMoney(rem * pi.unitCostMinor),
          allocatedFreightMinor: null,
          sortOrder: idx,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
      });
      const freightByLeaf = allocateFreightByValue(
        [...delItems, ...virtualLeaves],
        virtualLeaves,
        poItemById,
      );
      for (const vl of virtualLeaves) {
        const pid = vl.purchaseItemId;
        const pi = poItemById.get(pid)!;
        const isStock = pi.variantId != null;
        const freight = freightByLeaf.get(vl.id) ?? 0;
        const rate = pool.get(pid)?.ratePerUnit ?? 0;
        const transit = isStock ? roundMoney(vl.qty * rate) : 0;
        const landed = roundMoney(vl.costMinor + freight + transit);
        previewByItem.set(pid, {
          plannedQty: vl.qty,
          baseCostMinor: vl.costMinor,
          freightMinor: freight,
          transitFreightMinor: transit,
          landedCostMinor: landed,
        });
      }
    }
  }

  const lines: PurchaseReceiptPreviewLine[] = poItems.map((pi) => {
    const isStock = pi.variantId != null;
    const staged = previewByItem.get(pi.id);
    const plannedQty = staged
      ? staged.plannedQty
      : activeDelivery
        ? 0
        : Math.max(0, pi.qtyOrdered - pi.qtyDelivered);
    const baseCostMinor = staged
      ? staged.baseCostMinor
      : roundMoney(plannedQty * pi.unitCostMinor);
    const freightMinor = staged ? staged.freightMinor : 0;
    const rate = pool.get(pi.id)?.ratePerUnit ?? 0;
    const transitFreightMinor = staged
      ? staged.transitFreightMinor
      : isStock
        ? roundMoney(plannedQty * rate)
        : 0;
    const landedCostMinor = staged
      ? staged.landedCostMinor
      : roundMoney(baseCostMinor + freightMinor + transitFreightMinor);
    const landedUnitCostMinor =
      plannedQty > 0 ? roundMoney(landedCostMinor / plannedQty) : 0;

    return {
      itemId: pi.id,
      purchaseItem: pi,
      variantId: pi.variantId,
      description: pi.description,
      qtyOrdered: pi.qtyOrdered,
      qtyDelivered: pi.qtyDelivered,
      plannedQty,
      unitCostMinor: pi.unitCostMinor,
      baseCostMinor,
      freightMinor,
      transitFreightMinor,
      landedCostMinor,
      landedUnitCostMinor,
      isStock,
    };
  });

  const unmappedPoLines = poItems.filter((pi) => pi.variantId == null);
  const zeroCostPoLines = poItems.filter((pi) => pi.unitCostMinor <= 0);

  const totalBaseCostMinor = roundMoney(
    lines.reduce((s, l) => s + l.baseCostMinor, 0),
  );
  const totalFreightMinor = roundMoney(
    lines.reduce((s, l) => s + l.freightMinor + l.transitFreightMinor, 0),
  );
  const totalLandedCostMinor = roundMoney(
    lines.reduce((s, l) => s + l.landedCostMinor, 0),
  );

  return {
    purchaseId: purchase.id,
    deliveryId: activeDelivery?.id ?? null,
    targetLocationId,
    totalBaseCostMinor,
    totalFreightMinor,
    totalLandedCostMinor,
    lines,
    unmappedLines: unmappedPoLines,
    zeroCostLines: zeroCostPoLines,
    canCommit: unmappedPoLines.length === 0 && zeroCostPoLines.length === 0,
  };
}

// --- C. Invoice identity + matching ---

export interface InvoiceLineInput {
  vendorCode: string;
  qty: number;
  unitCostMinor: number;
  taxPct?: number | null;
  lineTotalMinor?: number | null;
}

export interface InvoiceInput {
  number: string;
  date: string;
  vendorName: string;
  freightMinor?: number | null;
  totalMinor?: number | null;
  lines: InvoiceLineInput[];
}

export interface InvoiceMatchedLine {
  invoiceLineIndex: number;
  vendorCode: string;
  itemId: string;
  purchaseItem: Item;
  matchedVia: "vendor_code" | "sku" | "description";
  oldQty: number;
  newQty: number;
  qtyDiff: number;
  oldUnitCostMinor: number;
  newUnitCostMinor: number;
  unitCostDiffMinor: number;
  taxPct: number | null;
  oldLineTotalMinor: number;
  recomputedLineTotalMinor: number;
  printedLineTotalMinor: number;
  lineRoundingDeltaMinor: number;
}

export interface InvoiceUnmatchedLine {
  invoiceLineIndex: number;
  vendorCode: string;
  qty: number;
  unitCostMinor: number;
  lineTotalMinor: number;
  reason: string;
}

export interface InvoiceAmbiguousLine {
  invoiceLineIndex: number;
  vendorCode: string;
  qty: number;
  unitCostMinor: number;
  candidateItemIds: string[];
  candidateItems: Item[];
}

export interface InvoiceRepricePreview {
  purchaseId: string;
  invoiceNumber: string;
  invoiceDate: string;
  invoiceVendorName: string;
  vendorMatched: boolean;
  vendorMatchVia: "name" | "legal_name" | "alias" | null;
  vendorWarning: string | null;
  matchedLines: InvoiceMatchedLine[];
  unmatchedLines: InvoiceUnmatchedLine[];
  ambiguousLines: InvoiceAmbiguousLine[];
  oldTotalMinor: number;
  recomputedTotalMinor: number;
  invoiceTotalMinor: number;
  roundingDeltaMinor: number;
  freightMinor: number;
  canApply: boolean;
}

/**
 * Deterministic invoice-to-PO matcher.
 *
 * - Checks `invoice.vendorName` against the PO vendor's `name`, `legalName`, and
 *   `vendor_aliases`; warns when unmatched without blocking.
 * - Matches each invoice line to a PO line by `vendor_variant_codes` for the
 *   PO's vendor, falling back to variant SKU/barcode and line description.
 * - Returns matched/unmatched/ambiguous lines, qty/price diffs, recomputed 2-dp
 *   total, and `roundingDeltaMinor` so the caller can reconcile rounding before
 *   applying.
 */
export async function previewInvoiceReprice(
  purchaseId: string,
  invoice: InvoiceInput,
): Promise<InvoiceRepricePreview> {
  const purchase = await loadPurchase(purchaseId);
  const poItems = await listItems(purchase.id);

  // 1. Vendor identity check (warn, do not block).
  let vendorMatched = false;
  let vendorMatchVia: "name" | "legal_name" | "alias" | null = null;
  let vendorWarning: string | null = null;

  if (purchase.vendorId) {
    const match = await matchVendorIdentity(purchase.vendorId, invoice.vendorName);
    vendorMatched = match.matched;
    vendorMatchVia = match.matchedVia;
    if (!vendorMatched) {
      vendorWarning = `Invoice vendor "${invoice.vendorName}" does not match vendor "${purchase.snapshotVendorName}", its legal name, or any alias`;
    }
  } else {
    const a = invoice.vendorName.trim().toLowerCase();
    const b = purchase.snapshotVendorName.trim().toLowerCase();
    vendorMatched = Boolean(a && a === b);
    vendorMatchVia = vendorMatched ? "name" : null;
    if (!vendorMatched) {
      vendorWarning = `Invoice vendor "${invoice.vendorName}" does not match PO vendor "${purchase.snapshotVendorName}"`;
    }
  }

  // 2. Load vendor codes and variant/product metadata for deterministic matching.
  const variantIds = [
    ...new Set(
      poItems.map((it) => it.variantId).filter((v): v is string => v != null),
    ),
  ];

  const codesByLower = new Map<string, Set<string>>(); // lower(code) → Set<variantId>
  if (purchase.vendorId) {
    const vvcRows = await db
      .select()
      .from(vendorVariantCodes)
      .where(eq(vendorVariantCodes.vendorId, purchase.vendorId));
    for (const r of vvcRows) {
      const k = r.code.trim().toLowerCase();
      const set = codesByLower.get(k) ?? new Set<string>();
      set.add(r.variantId);
      codesByLower.set(k, set);
    }
  }

  const variantsById = new Map<
    string,
    { sku: string; barcode: string | null; label: string | null; productName: string }
  >();
  if (variantIds.length > 0) {
    const vRows = await db
      .select({
        id: productVariants.id,
        sku: productVariants.sku,
        barcode: productVariants.barcode,
        label: productVariants.label,
        productName: products.name,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .where(inArray(productVariants.id, variantIds));
    for (const r of vRows) {
      variantsById.set(r.id, {
        sku: r.sku,
        barcode: r.barcode,
        label: r.label,
        productName: r.productName,
      });
    }
  }

  const matchedLines: InvoiceMatchedLine[] = [];
  const unmatchedLines: InvoiceUnmatchedLine[] = [];
  const ambiguousLines: InvoiceAmbiguousLine[] = [];

  for (let idx = 0; idx < invoice.lines.length; idx++) {
    const invLine = invoice.lines[idx]!;
    const rawCode = (invLine.vendorCode ?? "").trim();
    const normCode = rawCode.toLowerCase();

    let candidates: Item[] = [];
    let matchedVia: "vendor_code" | "sku" | "description" = "vendor_code";

    // Priority 1: vendor_variant_codes for this PO's vendor.
    if (normCode && codesByLower.has(normCode)) {
      const matchedVariantIds = codesByLower.get(normCode)!;
      candidates = poItems.filter(
        (it) => it.variantId != null && matchedVariantIds.has(it.variantId),
      );
      matchedVia = "vendor_code";
    }

    // Priority 2: variant SKU or barcode.
    if (candidates.length === 0 && normCode) {
      candidates = poItems.filter((it) => {
        if (!it.variantId) return false;
        const meta = variantsById.get(it.variantId);
        if (!meta) return false;
        return (
          meta.sku.trim().toLowerCase() === normCode ||
          (meta.barcode != null && meta.barcode.trim().toLowerCase() === normCode)
        );
      });
      if (candidates.length > 0) matchedVia = "sku";
    }

    // Priority 3: PO line description / variant label / product name (exact, then substring).
    if (candidates.length === 0 && normCode) {
      candidates = poItems.filter((it) => {
        const desc = it.description?.trim().toLowerCase() ?? "";
        const meta = it.variantId ? variantsById.get(it.variantId) : undefined;
        const label = meta?.label?.trim().toLowerCase() ?? "";
        const pname = meta?.productName?.trim().toLowerCase() ?? "";
        const full = `${pname} ${label}`.trim();
        return (
          desc === normCode ||
          label === normCode ||
          pname === normCode ||
          full === normCode
        );
      });
      if (candidates.length === 0 && normCode.length >= 3) {
        candidates = poItems.filter((it) => {
          const desc = it.description?.trim().toLowerCase() ?? "";
          const meta = it.variantId ? variantsById.get(it.variantId) : undefined;
          const label = meta?.label?.trim().toLowerCase() ?? "";
          const pname = meta?.productName?.trim().toLowerCase() ?? "";
          const full = `${pname} ${label} ${desc}`.trim();
          return (
            (desc.length > 0 && (desc.includes(normCode) || normCode.includes(desc))) ||
            (full.length > 0 && full.includes(normCode))
          );
        });
      }
      if (candidates.length > 0) matchedVia = "description";
    }

    if (candidates.length === 1) {
      const poItem = candidates[0]!;
      const oldQty = poItem.qtyOrdered;
      const newQty = invLine.qty;
      const oldUnitCostMinor = poItem.unitCostMinor;
      const newUnitCostMinor = roundMoney(invLine.unitCostMinor);
      const oldLineTotalMinor = roundMoney(oldQty * oldUnitCostMinor);
      const recomputedLineTotalMinor = roundMoney(newQty * newUnitCostMinor);
      const printedLineTotalMinor =
        invLine.lineTotalMinor != null
          ? roundMoney(invLine.lineTotalMinor)
          : roundMoney(newQty * invLine.unitCostMinor);
      const lineRoundingDeltaMinor = roundMoney(
        printedLineTotalMinor - recomputedLineTotalMinor,
      );

      matchedLines.push({
        invoiceLineIndex: idx,
        vendorCode: rawCode,
        itemId: poItem.id,
        purchaseItem: poItem,
        matchedVia,
        oldQty,
        newQty,
        qtyDiff: newQty - oldQty,
        oldUnitCostMinor,
        newUnitCostMinor,
        unitCostDiffMinor: roundMoney(newUnitCostMinor - oldUnitCostMinor),
        taxPct: invLine.taxPct !== undefined ? invLine.taxPct : poItem.taxPct,
        oldLineTotalMinor,
        recomputedLineTotalMinor,
        printedLineTotalMinor,
        lineRoundingDeltaMinor,
      });
    } else if (candidates.length === 0) {
      unmatchedLines.push({
        invoiceLineIndex: idx,
        vendorCode: rawCode,
        qty: invLine.qty,
        unitCostMinor: roundMoney(invLine.unitCostMinor),
        lineTotalMinor:
          invLine.lineTotalMinor != null
            ? roundMoney(invLine.lineTotalMinor)
            : roundMoney(invLine.qty * invLine.unitCostMinor),
        reason: `No PO line matched vendor code or description "${rawCode}"`,
      });
    } else {
      ambiguousLines.push({
        invoiceLineIndex: idx,
        vendorCode: rawCode,
        qty: invLine.qty,
        unitCostMinor: roundMoney(invLine.unitCostMinor),
        candidateItemIds: candidates.map((c) => c.id),
        candidateItems: candidates,
      });
    }
  }

  const oldTotalMinor = roundMoney(
    poItems.reduce((s, it) => s + roundMoney(it.qtyOrdered * it.unitCostMinor), 0),
  );

  // Recomputed 2-dp total across the invoice lines vs. printed invoice total.
  const recomputedTotalMinor = roundMoney(
    invoice.lines.reduce(
      (s, l) => s + roundMoney(l.qty * roundMoney(l.unitCostMinor)),
      0,
    ),
  );
  const printedLinesSum = roundMoney(
    invoice.lines.reduce(
      (s, l) =>
        s +
        (l.lineTotalMinor != null
          ? roundMoney(l.lineTotalMinor)
          : roundMoney(l.qty * l.unitCostMinor)),
      0,
    ),
  );
  const invoiceTotalMinor =
    invoice.totalMinor != null ? roundMoney(invoice.totalMinor) : printedLinesSum;
  const roundingDeltaMinor = roundMoney(invoiceTotalMinor - recomputedTotalMinor);

  return {
    purchaseId: purchase.id,
    invoiceNumber: invoice.number,
    invoiceDate: invoice.date,
    invoiceVendorName: invoice.vendorName,
    vendorMatched,
    vendorMatchVia,
    vendorWarning,
    matchedLines,
    unmatchedLines,
    ambiguousLines,
    oldTotalMinor,
    recomputedTotalMinor,
    invoiceTotalMinor,
    roundingDeltaMinor,
    freightMinor: invoice.freightMinor != null ? roundMoney(invoice.freightMinor) : 0,
    canApply:
      matchedLines.length > 0 &&
      unmatchedLines.length === 0 &&
      ambiguousLines.length === 0 &&
      roundingDeltaMinor === 0,
  };
}

/**
 * Apply an invoice reprice through `repricePurchase` (Section A).
 * Accepts either an options object `{ purchaseId, invoice, invoiceId?, reason, userId? }`
 * or positional arguments `(purchaseId, invoice, reason, userId?)`.
 */
export async function applyInvoiceReprice(
  purchaseIdOrInput:
    | string
    | {
        purchaseId: string;
        invoice: InvoiceInput;
        invoiceId?: string | null;
        reason: string;
        userId?: string;
      },
  invoice?: InvoiceInput,
  reason?: string,
  userId?: string,
): Promise<PurchaseRepriceResult> {
  const params =
    typeof purchaseIdOrInput === "string"
      ? {
          purchaseId: purchaseIdOrInput,
          invoice: invoice as InvoiceInput,
          invoiceId: null,
          reason: reason ?? "Invoice reprice",
          userId,
        }
      : purchaseIdOrInput;

  const preview = await previewInvoiceReprice(params.purchaseId, params.invoice);
  if (preview.unmatchedLines.length > 0) {
    throw new PurchaseError(
      "INVALID_INPUT",
      `cannot apply invoice with unmatched lines: ${preview.unmatchedLines.map((u) => u.vendorCode).join(", ")}`,
    );
  }
  if (preview.ambiguousLines.length > 0) {
    throw new PurchaseError(
      "INVALID_INPUT",
      `cannot apply invoice with ambiguous lines: ${preview.ambiguousLines.map((a) => a.vendorCode).join(", ")}`,
    );
  }

  const lines: PurchaseRepriceLineInput[] = preview.matchedLines.map((m) => ({
    itemId: m.itemId,
    qty: m.newQty,
    unitCostMinor: m.newUnitCostMinor,
    taxPct: m.taxPct,
  }));

  const costNodes: PurchaseRepriceCostInput[] | undefined =
    params.invoice.freightMinor != null
      ? params.invoice.freightMinor > 0
        ? [
            {
              description: "Invoice freight",
              costMinor: roundMoney(params.invoice.freightMinor),
            },
          ]
        : []
      : undefined;

  const expectedTotalMinor =
    params.invoice.totalMinor != null
      ? roundMoney(params.invoice.totalMinor)
      : preview.roundingDeltaMinor !== 0
        ? preview.invoiceTotalMinor
        : preview.recomputedTotalMinor;

  const result = await repricePurchase({
    purchaseId: params.purchaseId,
    lines,
    costNodes,
    reason: params.reason,
    expectedTotalMinor,
    userId: params.userId,
  });

  const docRef = params.invoiceId?.trim() || params.invoice.number?.trim();
  if (docRef) {
    await db
      .update(purchases)
      .set({ sourceDocument: docRef })
      .where(eq(purchases.id, params.purchaseId));
    result.purchase = await loadPurchase(params.purchaseId);
  }

  return result;
}

