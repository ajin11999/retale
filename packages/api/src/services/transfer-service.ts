// Stock transfer service: the draft → dispatch → receive lifecycle for moving
// stock between locations, plus cancellation. Stock moves through the
// `stock_movements` ledger via the stock service — `transfer_out` debits the
// source on dispatch, `transfer_in` credits the target on receive. Cancelling
// an in-transit transfer returns the dispatched stock to the source.

import { desc, eq, and } from "drizzle-orm";
import { ulid } from "ulid";
import { locations } from "../db/schema/locations.ts";
import { products, productVariants } from "../db/schema/products.ts";
import {
  stockTransferItems,
  stockTransfers,
} from "../db/schema/transfers.ts";
import { db } from "../lib/db.ts";
import { activePreferredLocations, lockStockVariants, lockedStockQty, recordMovement, StockError } from "./stock-service.ts";

export type TransferErrorCode =
  | "TRANSFER_NOT_FOUND"
  | "LOCATION_NOT_FOUND"
  | "VARIANT_NOT_FOUND"
  | "INVALID_INPUT"
  | "SAME_LOCATION"
  | "EMPTY_TRANSFER"
  | "INSUFFICIENT_SOURCE_STOCK"
  | "STALE_TRANSFER_REVIEW"
  | "NOT_DRAFT"
  | "NOT_IN_TRANSIT"
  | "ALREADY_RECEIVED";

export class TransferError extends Error {
  constructor(
    public code: TransferErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "TransferError";
  }
}

type Transfer = typeof stockTransfers.$inferSelect;
type TransferItem = typeof stockTransferItems.$inferSelect;

type TransferLine = { variantId: string; qty: number; sourceLocationId: string };
export type DispatchReview = {
  targetLocationId: string;
  items: (TransferLine & { expectedSourceQty: number; expectedDestinationQty: number })[];
};

/** A drizzle transaction handle; structurally a subset of `db`. */
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export type TransferStatus =
  | "draft"
  | "in_transit"
  | "received"
  | "cancelled";

/** Derived lifecycle status — never stored. */
export function transferStatus(t: Transfer): TransferStatus {
  if (t.cancelledAt) return "cancelled";
  if (t.receivedAt) return "received";
  if (t.dispatchedAt) return "in_transit";
  return "draft";
}

/** Display snapshot for a new transfer line, taken from the live variant. */
async function snapshotFor(
  tx: Tx,
  variantId: string,
): Promise<{ snapshotSku: string; snapshotProductName: string; snapshotVariantLabel: string | null }> {
  const variant = await tx.query.productVariants.findFirst({
    where: eq(productVariants.id, variantId),
  });
  if (!variant) throw new TransferError("VARIANT_NOT_FOUND", variantId);
  const product = await tx.query.products.findFirst({
    where: eq(products.id, variant.productId),
  });
  if (!product) throw new TransferError("VARIANT_NOT_FOUND", variantId);
  return {
    snapshotSku: variant.sku,
    snapshotProductName: product.name,
    snapshotVariantLabel: variant.label,
  };
}

async function loadTransfer(id: string): Promise<Transfer> {
  const row = await db.query.stockTransfers.findFirst({
    where: eq(stockTransfers.id, id),
  });
  if (!row) throw new TransferError("TRANSFER_NOT_FOUND");
  return row;
}

export { loadTransfer as getTransfer };

export function listTransfers(limit = 100): Promise<Transfer[]> {
  return db
    .select()
    .from(stockTransfers)
    .orderBy(desc(stockTransfers.createdAt))
    .limit(Math.min(Math.max(limit, 1), 500));
}

export function listTransferItems(transferId: string): Promise<TransferItem[]> {
  return db
    .select()
    .from(stockTransferItems)
    .where(eq(stockTransferItems.transferId, transferId));
}

export async function createTransfer(input: {
  draftId?: string | null;
  targetLocationId: string;
  items?: TransferLine[];
  usePreferredLocations?: boolean;
  notes?: string | null;
  createdByUserId: string;
}): Promise<Transfer> {
  if (input.items?.length === 0) throw new TransferError("EMPTY_TRANSFER");
  if (input.draftId != null && !/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(input.draftId)) {
    throw new TransferError("INVALID_INPUT", "draftId must be a ULID");
  }
  const items = input.items ?? [];

  return db.transaction(async (tx) => {
    const loc = await tx.query.locations.findFirst({
      where: eq(locations.id, input.targetLocationId),
    });
    if (!loc) throw new TransferError("LOCATION_NOT_FOUND", input.targetLocationId);

    for (const item of items) {
      if (!input.usePreferredLocations && item.sourceLocationId === input.targetLocationId) {
        throw new TransferError("SAME_LOCATION");
      }
      if (!Number.isInteger(item.qty) || item.qty <= 0) {
        throw new TransferError("INVALID_INPUT", "item qty must be a positive integer");
      }
      const sloc = await tx.query.locations.findFirst({
        where: eq(locations.id, item.sourceLocationId),
      });
      if (!sloc) throw new TransferError("LOCATION_NOT_FOUND", item.sourceLocationId);
      // Throws VARIANT_NOT_FOUND when missing; also captures the display
      // snapshot stored on the line.
      await snapshotFor(tx, item.variantId);
    }

    const transferId = input.draftId ?? ulid();
    await tx.insert(stockTransfers).values({
      id: transferId,
      targetLocationId: input.targetLocationId,
      usePreferredLocations: input.usePreferredLocations ?? false,
      notes: input.notes ?? null,
      createdByUserId: input.createdByUserId,
    });
    if (items.length > 0) {
      await tx.insert(stockTransferItems).values(
        await Promise.all(
          items.map(async (item) => ({
            id: ulid(),
            transferId,
            sourceLocationId: item.sourceLocationId,
            variantId: item.variantId,
            qty: item.qty,
            ...(await snapshotFor(tx, item.variantId)),
          })),
        ),
      );
    }
    const row = await tx.query.stockTransfers.findFirst({
      where: eq(stockTransfers.id, transferId),
    });
    return row as Transfer;
  });
}

/** Move every line of a transfer through the ledger. */
async function moveLines(
  tx: Tx,
  transfer: Transfer,
  direction: "out" | "in",
  createdByUserId: string,
  review?: DispatchReview | null,
): Promise<void> {
  const items = await tx
    .select()
    .from(stockTransferItems)
    .where(eq(stockTransferItems.transferId, transfer.id));
  if (!items.length) throw new TransferError("EMPTY_TRANSFER");
  const variantIds = items.map(item => {
    if (!item.variantId) {
      throw new TransferError("VARIANT_NOT_FOUND", `transfer line ${item.id} references a deleted variant`);
    }
    return item.variantId;
  });
  try {
    await lockStockVariants(tx, variantIds);
  } catch (error) {
    if (error instanceof StockError && error.code === "VARIANT_NOT_FOUND") {
      throw new TransferError("VARIANT_NOT_FOUND");
    }
    throw error;
  }
  if (review) await checkDispatchReview(tx, transfer, items, review);
  const type = direction === "out" ? "transfer_out" : "transfer_in";
  const sign = direction === "out" ? -1 : 1;
  const preferences = transfer.usePreferredLocations
    ? await activePreferredLocations(tx, items.flatMap(item => item.variantId ? [item.variantId] : []))
    : new Map<string, string>();
  if ((direction === "in" || review) && variantIds.some(id => !preferences.has(id))) {
    const [fallback] = await tx.select().from(locations)
      .where(eq(locations.id, transfer.targetLocationId)).for("update");
    if (!fallback || fallback.archivedAt) {
      throw new TransferError("LOCATION_NOT_FOUND", "The fallback location is archived or missing.");
    }
  }
  for (const [index, item] of items.entries()) {
    const variantId = variantIds[index]!;
    const destination = preferences.get(variantId) ?? transfer.targetLocationId;
    if (direction === "out" && destination === item.sourceLocationId) {
      throw new TransferError("SAME_LOCATION", `${item.snapshotSku}: the destination matches the source.`);
    }
    const locationId = direction === "out" ? item.sourceLocationId : destination;
    if (direction === "out") {
      const available = await lockedStockQty(tx, variantId, locationId);
      if (available < item.qty) {
        throw new TransferError("INSUFFICIENT_SOURCE_STOCK",
          `${item.snapshotSku} at source ${locationId}: need ${item.qty}, available ${available}.`);
      }
    }
    await recordMovement(
      {
        variantId,
        locationId,
        type,
        qtyDelta: sign * item.qty,
        refType: "transfer",
        refId: transfer.id,
        createdByUserId,
      },
      tx,
    );
    if (direction === "in") {
      await tx.update(stockTransferItems).set({ destinationLocationId: locationId })
        .where(eq(stockTransferItems.id, item.id));
    }
  }
}

async function checkDispatchReview(tx: Tx, transfer: Transfer, items: TransferItem[], review: DispatchReview) {
  const changedDraft = () => new TransferError("STALE_TRANSFER_REVIEW", "The draft differs from the reviewed transfer.");
  if (transfer.usePreferredLocations || transfer.targetLocationId !== review.targetLocationId ||
      items.length !== review.items.length) throw changedDraft();

  const key = (variantId: string | null, sourceLocationId: string) => JSON.stringify([variantId, sourceLocationId]);
  const expected = new Map(review.items.map(item => [key(item.variantId, item.sourceLocationId), item]));
  for (const item of items) {
    const itemKey = key(item.variantId, item.sourceLocationId);
    const reviewed = expected.get(itemKey);
    if (!reviewed || reviewed.qty !== item.qty) throw changedDraft();
    expected.delete(itemKey);
    const source = await lockedStockQty(tx, reviewed.variantId, reviewed.sourceLocationId);
    const destination = await lockedStockQty(tx, reviewed.variantId, transfer.targetLocationId);
    if (source !== reviewed.expectedSourceQty || destination !== reviewed.expectedDestinationQty) {
      throw new TransferError("STALE_TRANSFER_REVIEW",
        `${item.snapshotSku}: reviewed source/destination ${reviewed.expectedSourceQty}/${reviewed.expectedDestinationQty}, current ${source}/${destination}. Preview and review again.`);
    }
  }
}

export async function dispatchTransfer(
  id: string,
  dispatchedByUserId: string,
  review?: DispatchReview | null,
): Promise<Transfer> {
  return db.transaction(async (tx) => {
    const [transfer] = await tx.select().from(stockTransfers).where(eq(stockTransfers.id, id)).for("update");
    if (!transfer) throw new TransferError("TRANSFER_NOT_FOUND");
    if (transferStatus(transfer) !== "draft") {
      throw new TransferError("NOT_DRAFT");
    }
    await moveLines(
      tx,
      transfer,
      "out",
      dispatchedByUserId,
      review,
    );
    await tx
      .update(stockTransfers)
      .set({ dispatchedAt: new Date(), dispatchedByUserId })
      .where(eq(stockTransfers.id, id));
    const row = await tx.query.stockTransfers.findFirst({
      where: eq(stockTransfers.id, id),
    });
    return row as Transfer;
  });
}

export async function receiveTransfer(
  id: string,
  receivedByUserId: string,
  usePreferredLocations?: boolean | null,
): Promise<Transfer> {
  return db.transaction(async (tx) => {
    const [transfer] = await tx.select().from(stockTransfers).where(eq(stockTransfers.id, id)).for("update");
    if (!transfer) throw new TransferError("TRANSFER_NOT_FOUND");
    if (transferStatus(transfer) !== "in_transit") {
      throw new TransferError("NOT_IN_TRANSIT");
    }
    const routeToPreferences = usePreferredLocations ?? transfer.usePreferredLocations;
    await moveLines(tx, { ...transfer, usePreferredLocations: routeToPreferences }, "in", receivedByUserId);
    await tx
      .update(stockTransfers)
      .set({ receivedAt: new Date(), receivedByUserId, usePreferredLocations: routeToPreferences })
      .where(eq(stockTransfers.id, id));
    const row = await tx.query.stockTransfers.findFirst({
      where: eq(stockTransfers.id, id),
    });
    return row as Transfer;
  });
}

export async function cancelTransfer(
  id: string,
  reason: string,
  cancelledByUserId: string,
): Promise<Transfer> {
  if (!reason.trim()) {
    throw new TransferError("INVALID_INPUT", "cancellation reason is required");
  }
  return db.transaction(async (tx) => {
    const [transfer] = await tx.select().from(stockTransfers).where(eq(stockTransfers.id, id)).for("update");
    if (!transfer) throw new TransferError("TRANSFER_NOT_FOUND");
    const status = transferStatus(transfer);
    if (status === "received") throw new TransferError("ALREADY_RECEIVED");
    if (status === "cancelled") return transfer;

    if (status === "in_transit") {
      // Stock already left the source — put it back.
      // `moveLines` with "in" will normally credit target location, 
      // but wait, for cancellation we need to credit the source location!
      // I should write a custom loop here.
      const items = await tx
        .select()
        .from(stockTransferItems)
        .where(eq(stockTransferItems.transferId, transfer.id));
      for (const item of items) {
        if (!item.variantId) {
          throw new TransferError("VARIANT_NOT_FOUND", `transfer line ${item.id} references a deleted variant`);
        }
        await recordMovement(
          {
            variantId: item.variantId,
            locationId: item.sourceLocationId,
            type: "transfer_in",
            qtyDelta: item.qty,
            refType: "transfer",
            refId: transfer.id,
            createdByUserId: cancelledByUserId,
          },
          tx,
        );
      }
    }
    await tx
      .update(stockTransfers)
      .set({
        cancelledAt: new Date(),
        cancelledByUserId,
        cancellationReason: reason.trim(),
      })
      .where(eq(stockTransfers.id, id));
    const row = await tx.query.stockTransfers.findFirst({
      where: eq(stockTransfers.id, id),
    });
    return row as Transfer;
  });
}

/** Add lines to a draft transfer. Combines quantities if variant and source match. */
export async function addTransferItems(
  id: string,
  items: { variantId: string; qty: number; sourceLocationId: string }[],
): Promise<Transfer> {
  if (!items.length) throw new TransferError("EMPTY_TRANSFER");
  
  return db.transaction(async (tx) => {
    const [transfer] = await tx.select().from(stockTransfers).where(eq(stockTransfers.id, id)).for("update");
    if (!transfer) throw new TransferError("TRANSFER_NOT_FOUND");
    if (transferStatus(transfer) !== "draft") {
      throw new TransferError("NOT_DRAFT", "can only add items to a draft transfer");
    }

    for (const item of items) {
      if (!transfer.usePreferredLocations && item.sourceLocationId === transfer.targetLocationId) {
        throw new TransferError("SAME_LOCATION", "source and target must differ");
      }
      if (!Number.isInteger(item.qty) || item.qty <= 0) {
        throw new TransferError("INVALID_INPUT", "item qty must be a positive integer");
      }
      const sloc = await tx.query.locations.findFirst({
        where: eq(locations.id, item.sourceLocationId),
      });
      if (!sloc) throw new TransferError("LOCATION_NOT_FOUND", item.sourceLocationId);
      await snapshotFor(tx, item.variantId);
    }

    for (const item of items) {
      const existing = await tx.query.stockTransferItems.findFirst({
        where: and(
          eq(stockTransferItems.transferId, id),
          eq(stockTransferItems.variantId, item.variantId),
          eq(stockTransferItems.sourceLocationId, item.sourceLocationId)
        )
      });
      if (existing) {
        await tx.update(stockTransferItems)
          .set({ qty: existing.qty + item.qty })
          .where(eq(stockTransferItems.id, existing.id));
      } else {
        await tx.insert(stockTransferItems).values({
          id: ulid(),
          transferId: id,
          sourceLocationId: item.sourceLocationId,
          variantId: item.variantId,
          qty: item.qty,
          ...(await snapshotFor(tx, item.variantId)),
        });
      }
    }

    return transfer;
  });
}

/** Remove a line from a draft transfer. */
export async function removeTransferItem(
  id: string,
  itemId: string,
): Promise<Transfer> {
  return db.transaction(async (tx) => {
    const [transfer] = await tx.select().from(stockTransfers).where(eq(stockTransfers.id, id)).for("update");
    if (!transfer) throw new TransferError("TRANSFER_NOT_FOUND");
    if (transferStatus(transfer) !== "draft") {
      throw new TransferError("NOT_DRAFT", "can only remove items from a draft transfer");
    }

    const item = await tx.query.stockTransferItems.findFirst({
      where: eq(stockTransferItems.id, itemId),
    });
    if (!item || item.transferId !== id) {
      throw new TransferError("INVALID_INPUT", "item not found in this transfer");
    }

    await tx.delete(stockTransferItems).where(eq(stockTransferItems.id, itemId));

    return transfer;
  });
}
