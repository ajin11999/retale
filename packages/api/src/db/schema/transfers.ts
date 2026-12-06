// Stock transfers domain: a stateful document for moving stock between
// locations. Lifecycle is draft → dispatched (stock leaves source) → received
// (stock arrives at target); a transfer may be cancelled before it is
// received. Status is derived from the timestamps, never stored. The stock
// itself moves through the `stock_movements` ledger (transfer_out / transfer_in
// rows) — see services/transfer-service.ts.

import { relations } from "drizzle-orm";
import { bigint, boolean, index, mysqlTable, timestamp, varchar } from "drizzle-orm/mysql-core";
import { users } from "./auth.ts";
import { locations } from "./locations.ts";
import { productVariants } from "./products.ts";
import { timestamps, ulidPk, ulidRef } from "./_helpers.ts";

/**
 * A stock transfer document. `dispatchedAt` / `receivedAt` / `cancelledAt`
 * encode the lifecycle; the service derives the status from them. Source and
 * target use `restrict` on delete — a location cannot be removed while a
 * transfer references it.
 */
export const stockTransfers = mysqlTable(
  "stock_transfers",
  {
    id: ulidPk(),
    targetLocationId: ulidRef()
      .notNull()
      .references(() => locations.id, { onDelete: "restrict" }),
    usePreferredLocations: boolean().notNull().default(false),
    notes: varchar({ length: 500 }),
    dispatchedAt: timestamp(),
    receivedAt: timestamp(),
    cancelledAt: timestamp(),
    cancellationReason: varchar({ length: 255 }),
    createdByUserId: ulidRef().references(() => users.id),
    dispatchedByUserId: ulidRef().references(() => users.id),
    receivedByUserId: ulidRef().references(() => users.id),
    cancelledByUserId: ulidRef().references(() => users.id),
    ...timestamps,
  },
  (t) => [
    index("stock_transfers_target_location_id_idx").on(t.targetLocationId),
  ],
);

/** One line of a transfer: a variant and the quantity to move (positive). */
export const stockTransferItems = mysqlTable(
  "stock_transfer_items",
  {
    id: ulidPk(),
    transferId: ulidRef()
      .notNull()
      .references(() => stockTransfers.id, { onDelete: "cascade" }),
    // Null after the variant's product is hard-deleted — the snapshot columns
    // below keep the history readable (mirrors order/purchase lines).
    variantId: ulidRef().references(() => productVariants.id, {
      onDelete: "set null",
    }),
    sourceLocationId: ulidRef()
      .notNull()
      .references(() => locations.id, { onDelete: "restrict" }),
    destinationLocationId: ulidRef().references(() => locations.id, { onDelete: "restrict" }),
    qty: bigint({ mode: "number" }).notNull(),
    // Immutable display snapshot taken when the line is created.
    snapshotSku: varchar({ length: 64 }).notNull(),
    snapshotProductName: varchar({ length: 300 }).notNull(),
    snapshotVariantLabel: varchar({ length: 200 }),
  },
  (t) => [
    index("stock_transfer_items_transfer_id_idx").on(t.transferId),
    index("stock_transfer_items_source_location_id_idx").on(t.sourceLocationId),
  ],
);

export const stockTransfersRelations = relations(stockTransfers, ({ one, many }) => ({
  targetLocation: one(locations, {
    fields: [stockTransfers.targetLocationId],
    references: [locations.id],
    relationName: "transfer_target",
  }),
  items: many(stockTransferItems),
}));

export const stockTransferItemsRelations = relations(stockTransferItems, ({ one }) => ({
  transfer: one(stockTransfers, {
    fields: [stockTransferItems.transferId],
    references: [stockTransfers.id],
  }),
  variant: one(productVariants, {
    fields: [stockTransferItems.variantId],
    references: [productVariants.id],
  }),
  sourceLocation: one(locations, {
    fields: [stockTransferItems.sourceLocationId],
    references: [locations.id],
    relationName: "item_transfer_source",
  }),
}));
