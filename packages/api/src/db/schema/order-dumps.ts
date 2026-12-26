// Order Dump domain: zero-AI, low-friction capture queue for reorder / low-stock
// notes typed quickly from the POS topbar, Console, or Cast.
//
// Each line captures its exact `captured_at` wall-clock timestamp (including
// entries queued while POS was offline, deduplicated via `client_dump_id`) so
// the Cast agent can later resolve variants, run 4-way deduplication against
// open Requisitions / RFQs / POs / recent deliveries, and verify per-location
// stock movements since `captured_at` without any server-side LLM or API key.

import { relations } from "drizzle-orm";
import {
  index,
  mysqlEnum,
  mysqlTable,
  timestamp,
  unique,
  varchar,
} from "drizzle-orm/mysql-core";
import { users } from "./auth.ts";
import { pointsOfSale } from "./pos.ts";
import { productVariants } from "./products.ts";
import { timestamps, ulidPk, ulidRef } from "./_helpers.ts";

export const ORDER_DUMP_STATUSES = [
  "pending",
  "processed",
  "ignored_duplicate",
  "dismissed",
] as const;

export const ORDER_DUMP_SOURCES = ["pos", "console", "cast"] as const;

export const ORDER_DUMP_TARGET_TYPES = [
  "requisition",
  "rfq",
  "purchase",
] as const;

export const orderDumps = mysqlTable(
  "order_dumps",
  {
    id: ulidPk(),
    // Optional client-supplied idempotency key (e.g. from POS offline queue).
    // NULLs never collide in MySQL/MariaDB UNIQUE indexes.
    clientDumpId: varchar({ length: 64 }),
    rawText: varchar({ length: 1000 }).notNull(),
    status: mysqlEnum(ORDER_DUMP_STATUSES).notNull().default("pending"),
    source: mysqlEnum(ORDER_DUMP_SOURCES).notNull().default("pos"),
    posId: ulidRef().references(() => pointsOfSale.id, { onDelete: "set null" }),
    capturedAt: timestamp()
      .notNull()
      .$defaultFn(() => new Date()),
    resolvedVariantId: ulidRef().references(() => productVariants.id, {
      onDelete: "set null",
    }),
    targetRefType: mysqlEnum(ORDER_DUMP_TARGET_TYPES),
    targetRefId: ulidRef(),
    resolutionNote: varchar({ length: 500 }),
    createdByUserId: ulidRef().references(() => users.id, {
      onDelete: "set null",
    }),
    resolvedByUserId: ulidRef().references(() => users.id, {
      onDelete: "set null",
    }),
    resolvedAt: timestamp(),
    ...timestamps,
  },
  (t) => [
    unique("order_dumps_client_id_unique").on(t.clientDumpId),
    index("order_dumps_status_captured_idx").on(t.status, t.capturedAt),
    index("order_dumps_variant_idx").on(t.resolvedVariantId),
  ],
);

export const orderDumpsRelations = relations(orderDumps, ({ one }) => ({
  pos: one(pointsOfSale, {
    fields: [orderDumps.posId],
    references: [pointsOfSale.id],
  }),
  resolvedVariant: one(productVariants, {
    fields: [orderDumps.resolvedVariantId],
    references: [productVariants.id],
  }),
  createdBy: one(users, {
    fields: [orderDumps.createdByUserId],
    references: [users.id],
    relationName: "orderDumpCreatedBy",
  }),
  resolvedBy: one(users, {
    fields: [orderDumps.resolvedByUserId],
    references: [users.id],
    relationName: "orderDumpResolvedBy",
  }),
}));
