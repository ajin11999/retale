import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db } from "../lib/db.ts";
import { invoiceReviews, invoiceReviewSources } from "../db/schema/agent-workflows.ts";
import { removeInvoiceFiles } from "./invoice-source-service.ts";
import { documentSequences } from "../db/schema/document-sequences.ts";
import {
  requestForQuotations,
  rfqSections,
  rfqItems,
  type RFQ_STATUSES,
} from "../db/schema/rfqs.ts";
import {
  purchaseRequisitions,
  purchaseRequisitionItems,
} from "../db/schema/requisitions.ts";
import { purchases, purchaseItems, purchaseSections } from "../db/schema/purchases.ts";
import { vendors } from "../db/schema/vendors.ts";

export type RfqErrorCode =
  | "RFQ_NOT_FOUND"
  | "SECTION_NOT_FOUND"
  | "ITEM_NOT_FOUND"
  | "INVALID_INPUT"
  | "NOT_EDITABLE"
  | "ALREADY_AWARDED";

export class RfqError extends Error {
  constructor(public code: RfqErrorCode, message?: string) {
    super(message ?? code);
    this.name = "RfqError";
  }
}

export type RfqTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

type Rfq = typeof requestForQuotations.$inferSelect;
type Section = typeof rfqSections.$inferSelect;
type Item = typeof rfqItems.$inferSelect;

async function loadRfq(id: string, executor: typeof db | RfqTransaction = db): Promise<Rfq> {
  const row = await executor.query.requestForQuotations.findFirst({
    where: eq(requestForQuotations.id, id),
  });
  if (!row) throw new RfqError("RFQ_NOT_FOUND");
  return row;
}

export { loadRfq as getRfq };

function assertEditable(rfq: Rfq): void {
  if (rfq.status === "awarded" || rfq.status === "cancelled") {
    throw new RfqError("NOT_EDITABLE", `RFQ is ${rfq.status}`);
  }
}

async function loadItem(id: string, executor: typeof db | RfqTransaction = db): Promise<Item> {
  const row = await executor.query.rfqItems.findFirst({
    where: eq(rfqItems.id, id),
  });
  if (!row) throw new RfqError("ITEM_NOT_FOUND");
  return row;
}

async function loadSection(id: string, executor: typeof db | RfqTransaction = db): Promise<Section> {
  const row = await executor.query.rfqSections.findFirst({
    where: eq(rfqSections.id, id),
  });
  if (!row) throw new RfqError("SECTION_NOT_FOUND");
  return row;
}

export function listRfqs(opts: {
  status?: typeof requestForQuotations.$inferSelect["status"];
}): Promise<Rfq[]> {
  const filters = [];
  if (opts.status) filters.push(eq(requestForQuotations.status, opts.status));
  return db
    .select()
    .from(requestForQuotations)
    .where(filters.length ? and(...filters) : undefined)
    .orderBy(desc(requestForQuotations.createdAt));
}

const jakartaYearMonth = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Jakarta",
  year: "numeric",
  month: "2-digit",
});

async function generateRfqNumber(tx: RfqTransaction): Promise<string> {
  const prefix = `RFQ-${jakartaYearMonth.format(new Date()).replace("-", "")}-`;
  // The upsert takes an exclusive lock even when several creators open the month.
  await tx.insert(documentSequences).values({ prefix, lastNumber: 1 })
    .onDuplicateKeyUpdate({ set: { lastNumber: sql`${documentSequences.lastNumber} + 1` } });
  const [sequence] = await tx.select({ n: documentSequences.lastNumber })
    .from(documentSequences).where(eq(documentSequences.prefix, prefix));
  return `${prefix}${String(sequence!.n).padStart(4, "0")}`;
}

export async function createRfq(input: {
  vendorId?: string | null;
  snapshotVendorName?: string | null;
  date: string;
  dueDate?: string | null;
  memo?: string | null;
  termsAndConditions?: string | null;
  createdByUserId: string;
}, tx?: RfqTransaction): Promise<Rfq> {
  if (!tx) return db.transaction((executor) => createRfq(input, executor));
  let snapshotVendorName: string | null = null;
  if (input.vendorId) {
    const v = await tx.query.vendors.findFirst({
      where: eq(vendors.id, input.vendorId),
    });
    if (v) snapshotVendorName = v.name;
  }
  if (!snapshotVendorName && input.snapshotVendorName?.trim()) {
    snapshotVendorName = input.snapshotVendorName.trim();
  }

  const id = ulid();
  const rfqNumber = await generateRfqNumber(tx);

  await tx.insert(requestForQuotations).values({
    id,
    rfqNumber,
    vendorId: input.vendorId ?? null,
    snapshotVendorName: snapshotVendorName ?? "Unspecified Vendor",
    date: input.date,
    dueDate: input.dueDate ?? null,
    status: "draft",
    memo: input.memo?.trim() || null,
    termsAndConditions: input.termsAndConditions?.trim() || null,
    createdByUserId: input.createdByUserId,
  });

  return loadRfq(id, tx);
}

export async function createRfqFromRequisitions(input: {
  vendorId?: string | null;
  snapshotVendorName?: string | null;
  date: string;
  dueDate?: string | null;
  memo?: string | null;
  termsAndConditions?: string | null;
  createdByUserId: string;
  requisitionItemIds: string[];
}): Promise<Rfq> {
  if (!input.requisitionItemIds || input.requisitionItemIds.length === 0) {
    throw new RfqError("INVALID_INPUT", "requisitionItemIds cannot be empty");
  }

  const prItems = await db
    .select()
    .from(purchaseRequisitionItems)
    .where(inArray(purchaseRequisitionItems.id, input.requisitionItemIds));

  if (prItems.length === 0) {
    throw new RfqError("INVALID_INPUT", "No valid requisition items found");
  }

  const rfq = await createRfq(input);

  await db.transaction(async (tx) => {
    let sort = 0;
    for (const prItem of prItems) {
      const remainingQty = prItem.qtyRequested - prItem.qtyOrdered;
      if (remainingQty <= 0) continue;

      await tx.insert(rfqItems).values({
        id: ulid(),
        rfqId: rfq.id,
        sectionId: null,
        requisitionItemId: prItem.id,
        variantId: prItem.variantId,
        description: prItem.description,
        qtyRequested: remainingQty,
        targetUnitCostMinor: prItem.estimatedUnitCostMinor,
        quotedUnitCostMinor: prItem.estimatedUnitCostMinor,
        sortOrder: sort++,
      });
    }
  });

  return loadRfq(rfq.id);
}

export async function importRfqItemsFromRequisition(input: {
  rfqId: string;
  items: Array<{
    requisitionItemId: string;
    variantId?: string | null;
    description?: string | null;
    qtyRequested: number;
    targetUnitCostMinor: number;
  }>;
}): Promise<Rfq> {

  if (!input.items || input.items.length === 0) {
    throw new RfqError("INVALID_INPUT", "items cannot be empty");
  }

  return editRfq(input.rfqId, async (tx) => {
    const existing = await tx.select({ maxSort: sql<number>`MAX(${rfqItems.sortOrder})` })
      .from(rfqItems).where(eq(rfqItems.rfqId, input.rfqId));
    let currentSort = (existing[0]?.maxSort ?? -1) + 1;
    for (const itemInput of input.items) {
      if (itemInput.qtyRequested <= 0) {
        throw new RfqError("INVALID_INPUT", "qtyRequested must be positive");
      }

      await tx.insert(rfqItems).values({
        id: ulid(),
        rfqId: input.rfqId,
        sectionId: null,
        requisitionItemId: itemInput.requisitionItemId,
        variantId: itemInput.variantId ?? null,
        description: itemInput.description?.trim() || null,
        qtyRequested: itemInput.qtyRequested,
        targetUnitCostMinor: itemInput.targetUnitCostMinor ?? 0,
        quotedUnitCostMinor: itemInput.targetUnitCostMinor ?? 0,
        sortOrder: currentSort++,
      });
    }
    return loadRfq(input.rfqId, tx);
  });
}

export async function updateRfq(
  id: string,
  patch: {
    vendorId?: string | null;
    snapshotVendorName?: string | null;
    date?: string;
    dueDate?: string | null;
    status?: typeof requestForQuotations.$inferSelect["status"];
    memo?: string | null;
    termsAndConditions?: string | null;
  }
): Promise<Rfq> {
  return db.transaction(async (tx) => {
    const rfq = await lockRfqForConversion(tx, id);
    assertEditable(rfq);

    if ((patch.vendorId !== undefined && patch.vendorId !== rfq.vendorId) || patch.status === "awarded") {
      const [review] = await tx.select({ id: invoiceReviews.id }).from(invoiceReviews).where(eq(invoiceReviews.rfqId, id));
      if (review) throw new RfqError("NOT_EDITABLE", "The invoice review is linked to this vendor. Confirm it in Retale Cast, or cancel this RFQ.");
    }
    const set: Partial<typeof requestForQuotations.$inferInsert> = {};
    if (patch.date) set.date = patch.date;
    if (patch.dueDate !== undefined) set.dueDate = patch.dueDate;
    if (patch.status !== undefined) set.status = patch.status;
    if (patch.memo !== undefined) set.memo = patch.memo?.trim() || null;
    if (patch.termsAndConditions !== undefined)
      set.termsAndConditions = patch.termsAndConditions?.trim() || null;

    if (patch.vendorId !== undefined || patch.snapshotVendorName !== undefined) {
      set.vendorId = patch.vendorId === undefined ? rfq.vendorId : patch.vendorId;
      let vendorName: string | null = null;
      if (set.vendorId) {
        const v = await tx.query.vendors.findFirst({
          where: eq(vendors.id, set.vendorId),
        });
        if (v) vendorName = v.name;
      }
      if (!vendorName && patch.snapshotVendorName?.trim()) {
        vendorName = patch.snapshotVendorName.trim();
      }
      set.snapshotVendorName = vendorName ?? "Unspecified Vendor";
    }

    if (Object.keys(set).length > 0) {
      await tx
        .update(requestForQuotations)
        .set(set)
        .where(eq(requestForQuotations.id, id));
    }

    return loadRfq(id, tx);
  });
}

export async function deleteRfq(id: string, draftOnly = false): Promise<void> {
  const sourceIds = await db.transaction(async (tx) => {
    const rfq = await lockRfqForConversion(tx, id);
    if (draftOnly) {
      if (rfq.status !== "draft") throw new RfqError("NOT_EDITABLE", "Only draft RFQs can be deleted here.");
      const [purchase] = await tx.select({ id: purchases.id }).from(purchases).where(eq(purchases.rfqId, id));
      const [review] = await tx.select({ applied: invoiceReviews.applied, purchaseId: invoiceReviews.purchaseId }).from(invoiceReviews)
        .where(eq(invoiceReviews.rfqId, id));
      if (purchase || review?.applied || review?.purchaseId) {
        throw new RfqError("NOT_EDITABLE", "This RFQ is linked to a purchase or an applied invoice review.");
      }
    }
    if (rfq.status === "awarded") {
      throw new RfqError("NOT_EDITABLE", "cannot delete an awarded RFQ");
    }
    const sources = await tx.select({ id: invoiceReviewSources.id, pastedText: invoiceReviewSources.pastedText })
      .from(invoiceReviewSources).innerJoin(invoiceReviews, eq(invoiceReviews.id, invoiceReviewSources.reviewId))
      .where(eq(invoiceReviews.rfqId, id));
    await tx.delete(requestForQuotations).where(eq(requestForQuotations.id, id));
    return sources.filter((source) => source.pastedText === null).map((source) => source.id);
  });
  await removeInvoiceFiles(sourceIds);
}

function editRfq<T>(rfqId: string, edit: (tx: RfqTransaction) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    assertEditable(await lockRfqForConversion(tx, rfqId));
    return edit(tx);
  });
}

export async function createSection(
  rfqId: string,
  name: string
): Promise<Section> {
  return editRfq(rfqId, async (tx) => {
    if (!name.trim()) throw new RfqError("INVALID_INPUT", "name is required");

    const id = ulid();
    const existing = await tx
      .select({ max: sql<number>`MAX(${rfqSections.sortOrder})` })
      .from(rfqSections)
      .where(eq(rfqSections.rfqId, rfqId));
    const nextSort = existing[0]?.max != null ? existing[0].max + 1 : 0;

    await tx.insert(rfqSections).values({
      id,
      rfqId,
      name: name.trim(),
      sortOrder: nextSort,
    });
    return loadSection(id, tx);
  });
}

export async function updateSection(
  id: string,
  name: string
): Promise<Section> {
  const section = await loadSection(id);
  return editRfq(section.rfqId, async (tx) => {
    if (!name.trim()) throw new RfqError("INVALID_INPUT", "name is required");
    await tx
      .update(rfqSections)
      .set({ name: name.trim() })
      .where(eq(rfqSections.id, id));
    return loadSection(id, tx);
  });
}

export async function deleteSection(id: string): Promise<void> {
  const section = await loadSection(id);
  return editRfq(section.rfqId, async (tx) => {
    await tx.delete(rfqSections).where(eq(rfqSections.id, id));
  });
}

export async function reorderSections(
  rfqId: string,
  orderedIds: string[]
): Promise<Section[]> {
  return editRfq(rfqId, async (tx) => {
    const existing = await tx
      .select()
      .from(rfqSections)
      .where(eq(rfqSections.rfqId, rfqId));
    const ids = new Set(existing.map((s) => s.id));
    if (orderedIds.length !== ids.size || !orderedIds.every((i) => ids.has(i))) {
      throw new RfqError("INVALID_INPUT", "orderedIds must list every section");
    }
    for (let i = 0; i < orderedIds.length; i++) {
      await tx
        .update(rfqSections)
        .set({ sortOrder: i })
        .where(eq(rfqSections.id, orderedIds[i] as string));
    }
    return listSections(rfqId, tx);
  });
}

export async function createItem(input: {
  rfqId: string;
  sectionId?: string | null;
  requisitionItemId?: string | null;
  variantId?: string | null;
  description?: string | null;
  qtyRequested: number;
  targetUnitCostMinor?: number;
  quotedUnitCostMinor?: number;
  sortOrder?: number;
}): Promise<Item> {
  return editRfq(input.rfqId, async (tx) => {
    if (input.qtyRequested <= 0)
      throw new RfqError("INVALID_INPUT", "qtyRequested must be positive");
    const description = input.description?.trim() || null;
    if (!input.variantId && !description) {
      throw new RfqError("INVALID_INPUT", "non-stock lines must have a description");
    }

    const id = ulid();
    await tx.insert(rfqItems).values({
      id,
      rfqId: input.rfqId,
      sectionId: input.sectionId ?? null,
      requisitionItemId: input.requisitionItemId ?? null,
      variantId: input.variantId ?? null,
      description,
      qtyRequested: input.qtyRequested,
      targetUnitCostMinor: input.targetUnitCostMinor ?? 0,
      quotedUnitCostMinor: input.quotedUnitCostMinor ?? 0,
      sortOrder: input.sortOrder ?? 0,
    });
    return loadItem(id, tx);
  });
}

export async function updateItem(
  id: string,
  patch: {
    sectionId?: string | null;
    variantId?: string | null;
    description?: string | null;
    qtyRequested?: number;
    targetUnitCostMinor?: number;
    quotedUnitCostMinor?: number;
    sortOrder?: number;
  }
): Promise<Item> {
  const item = await loadItem(id);
  return editRfq(item.rfqId, async (tx) => {
    const nextDescription =
      patch.description !== undefined ? patch.description?.trim() || null : undefined;
    if (patch.qtyRequested !== undefined && patch.qtyRequested <= 0) {
      throw new RfqError("INVALID_INPUT", "qtyRequested must be positive");
    }

    await tx
      .update(rfqItems)
      .set({
        ...(patch.sectionId !== undefined && { sectionId: patch.sectionId }),
        ...(patch.variantId !== undefined && { variantId: patch.variantId }),
        ...(patch.description !== undefined && { description: nextDescription }),
        ...(patch.qtyRequested !== undefined && { qtyRequested: patch.qtyRequested }),
        ...(patch.targetUnitCostMinor !== undefined && {
          targetUnitCostMinor: patch.targetUnitCostMinor,
        }),
        ...(patch.quotedUnitCostMinor !== undefined && {
          quotedUnitCostMinor: patch.quotedUnitCostMinor,
        }),
        ...(patch.sortOrder !== undefined && { sortOrder: patch.sortOrder }),
      })
      .where(eq(rfqItems.id, id));

    return loadItem(id, tx);
  });
}

export async function deleteItem(id: string): Promise<void> {
  const item = await loadItem(id);
  return editRfq(item.rfqId, async (tx) => {
    await tx.delete(rfqItems).where(eq(rfqItems.id, id));
  });
}

export async function reorderItems(
  rfqId: string,
  orderedIds: string[]
): Promise<Item[]> {
  return editRfq(rfqId, async (tx) => {
    const existing = await tx
      .select()
      .from(rfqItems)
      .where(eq(rfqItems.rfqId, rfqId));
    const ids = new Set(existing.map((i) => i.id));
    if (orderedIds.length !== ids.size || !orderedIds.every((i) => ids.has(i))) {
      throw new RfqError("INVALID_INPUT", "orderedIds must list every item");
    }
    for (let i = 0; i < orderedIds.length; i++) {
      await tx
        .update(rfqItems)
        .set({ sortOrder: i })
        .where(eq(rfqItems.id, orderedIds[i] as string));
    }
    return listItems(rfqId, tx);
  });
}

export function listSections(rfqId: string, executor: typeof db | RfqTransaction = db): Promise<Section[]> {
  return executor
    .select()
    .from(rfqSections)
    .where(eq(rfqSections.rfqId, rfqId))
    .orderBy(asc(rfqSections.sortOrder));
}

export function listItems(rfqId: string, executor: typeof db | RfqTransaction = db): Promise<Item[]> {
  return executor
    .select()
    .from(rfqItems)
    .where(eq(rfqItems.rfqId, rfqId))
    .orderBy(asc(rfqItems.sortOrder));
}

export function listSectionItems(sectionId: string): Promise<Item[]> {
  return db
    .select()
    .from(rfqItems)
    .where(eq(rfqItems.sectionId, sectionId))
    .orderBy(asc(rfqItems.sortOrder));
}

/**
 * Convert and award an active RFQ, or return its existing PO.
 * Updates source purchase_requisition_items.qtyOrdered transactionally.
 */
export async function convertRfqToPurchase(input: {
  rfqId: string;
  vendorId?: string | null;
  createdByUserId: string;
}): Promise<typeof purchases.$inferSelect> {
  return db.transaction(async (tx) => {
    const rfq = await lockRfqForConversion(tx, input.rfqId);
    const existing = await tx.query.purchases.findFirst({ where: eq(purchases.rfqId, rfq.id) });
    if (existing) return existing;
    if (rfq.status === "awarded") throw new RfqError("ALREADY_AWARDED", "This RFQ has already been converted to a PO");
    assertEditable(rfq);
    const [review] = await tx.select({ id: invoiceReviews.id }).from(invoiceReviews)
      .where(eq(invoiceReviews.rfqId, rfq.id)).for("update");
    if (review) throw new RfqError("NOT_EDITABLE", "Confirm the invoice review in Retale Cast to create this PO.");

    const targetVendorId = input.vendorId ?? rfq.vendorId;
    let snapshotVendorName = rfq.snapshotVendorName ?? "Ad-hoc Vendor";
    if (input.vendorId && input.vendorId !== rfq.vendorId) {
      const v = await tx.query.vendors.findFirst({ where: eq(vendors.id, input.vendorId) });
      if (!v) throw new RfqError("INVALID_INPUT", "Vendor not found.");
      snapshotVendorName = v.name;
    }
    const items = await tx.select().from(rfqItems).where(eq(rfqItems.rfqId, rfq.id))
      .orderBy(asc(rfqItems.sortOrder), asc(rfqItems.id)).for("update");
    if (!items.length) throw new RfqError("INVALID_INPUT", "Cannot convert an empty RFQ to a Purchase Order");

    const purchaseId = ulid();
    // 1. Create Purchase (PO) Header
    await tx.insert(purchases).values({
      id: purchaseId,
      rfqId: rfq.id,
      vendorId: targetVendorId ?? null,
      snapshotVendorName,
      date: new Date().toISOString().slice(0, 10),
      sourceDocument: `RFQ: ${rfq.rfqNumber}`,
      memo: rfq.memo,
      status: "open",
      revision: 1,
      createdByUserId: input.createdByUserId,
    });

    // 2. Create Purchase Sections if RFQ has sections
    const rfqSecList = await tx
      .select()
      .from(rfqSections)
      .where(eq(rfqSections.rfqId, rfq.id))
      .orderBy(asc(rfqSections.sortOrder));
    const sectionMap = new Map<string, string>();
    for (const sec of rfqSecList) {
      const poSecId = ulid();
      await tx.insert(purchaseSections).values({
        id: poSecId,
        purchaseId,
        name: sec.name,
        sortOrder: sec.sortOrder,
      });
      sectionMap.set(sec.id, poSecId);
    }

    // 3. Create Purchase Items & Update PR qtyOrdered
    let sort = 0;
    for (const item of items) {
      const unitCostMinor =
        item.quotedUnitCostMinor > 0
          ? item.quotedUnitCostMinor
          : item.targetUnitCostMinor;

      const targetSectionId = item.sectionId ? (sectionMap.get(item.sectionId) ?? null) : null;

      await tx.insert(purchaseItems).values({
        id: ulid(),
        purchaseId,
        sectionId: targetSectionId,
        requisitionItemId: item.requisitionItemId ?? null,
        variantId: item.variantId ?? null,
        description: item.description,
        qtyOrdered: item.qtyRequested,
        qtyDelivered: 0,
        unitCostMinor,
        baseCostMinor: unitCostMinor,
        sortOrder: sort++,
      });

      // 3. Update PR item's qtyOrdered if linked
      if (item.requisitionItemId) {
        const [prItem] = await tx
          .select()
          .from(purchaseRequisitionItems)
          .where(eq(purchaseRequisitionItems.id, item.requisitionItemId));

        if (prItem) {
          const nextQtyOrdered = prItem.qtyOrdered + item.qtyRequested;
          await tx
            .update(purchaseRequisitionItems)
            .set({ qtyOrdered: nextQtyOrdered })
            .where(eq(purchaseRequisitionItems.id, item.requisitionItemId));

          // Check if PR is fully or partially ordered
          const allPrItems = await tx
            .select()
            .from(purchaseRequisitionItems)
            .where(
              eq(
                purchaseRequisitionItems.requisitionId,
                prItem.requisitionId
              )
            );

          const isFullyOrdered = allPrItems.every((i) =>
            i.id === prItem.id
              ? nextQtyOrdered >= i.qtyRequested
              : i.qtyOrdered >= i.qtyRequested
          );
          const isPartiallyOrdered = allPrItems.some((i) =>
            i.id === prItem.id
              ? nextQtyOrdered > 0
              : i.qtyOrdered > 0
          );

          const nextStatus = isFullyOrdered
            ? "fully_ordered"
            : isPartiallyOrdered
            ? "partially_ordered"
            : "open";

          await tx
            .update(purchaseRequisitions)
            .set({ status: nextStatus })
            .where(eq(purchaseRequisitions.id, prItem.requisitionId));
        }
      }
    }

    // 4. Mark RFQ as awarded
    await tx
      .update(requestForQuotations)
      .set({
        status: "awarded",
        vendorId: targetVendorId ?? null,
        snapshotVendorName,
      })
      .where(eq(requestForQuotations.id, rfq.id));
    const [po] = await tx.select().from(purchases).where(eq(purchases.id, purchaseId));
    return po!;
  });
}

export async function lockRfqForConversion(tx: RfqTransaction, rfqId: string): Promise<Rfq> {
  const [rfq] = await tx.select().from(requestForQuotations)
    .where(eq(requestForQuotations.id, rfqId)).for("update");
  if (!rfq) throw new RfqError("RFQ_NOT_FOUND");
  return rfq;
}

export async function findRfqPurchaseId(id: string): Promise<string | null> {
  const [purchase] = await db.select({ id: purchases.id }).from(purchases).where(eq(purchases.rfqId, id));
  return purchase?.id ?? null;
}
