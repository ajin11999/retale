import { type AnyMySqlColumn, date, foreignKey, index, mysqlEnum, mysqlTable, text, timestamp, unique, varchar } from "drizzle-orm/mysql-core";
import { ulidPk, ulidRef } from "./_helpers.ts";
import { users } from "./auth.ts";
import { products, productVariants } from "./products.ts";
import { vendors } from "./vendors.ts";

export const GUIDANCE_STATUSES = ["unavailable", "backordered", "discontinued", "source_alternative"] as const;
export const GUIDANCE_SOURCES = ["supplier_report", "manufacturer_notice", "buyer_observation"] as const;

export const purchasingGuidance = mysqlTable("purchasing_guidance", {
  id: ulidPk(),
  scope: mysqlEnum(["product", "variants"]).notNull(),
  productId: ulidRef().references(() => products.id, { onDelete: "set null" }),
  productName: varchar({ length: 300 }).notNull(),
  vendorId: ulidRef().references(() => vendors.id, { onDelete: "set null" }),
  vendorName: varchar({ length: 300 }),
  status: mysqlEnum(GUIDANCE_STATUSES).notNull(),
  sourceType: mysqlEnum(GUIDANCE_SOURCES).notNull(),
  source: varchar({ length: 300 }).notNull(),
  reportedOn: date({ mode: "string" }).notNull(),
  notes: text(),
  createdAt: timestamp().notNull().defaultNow(),
  createdByUserId: ulidRef().references(() => users.id, { onDelete: "set null" }),
  retiredAt: timestamp(),
  retiredByUserId: ulidRef().references(() => users.id, { onDelete: "set null" }),
  supersedesId: ulidRef().references((): AnyMySqlColumn => purchasingGuidance.id),
}, (t) => [
  index("pg_product_idx").on(t.productId, t.retiredAt),
  index("pg_vendor_idx").on(t.vendorId, t.retiredAt),
]);

export const purchasingGuidanceVariants = mysqlTable("purchasing_guidance_variants", {
  id: ulidPk(),
  guidanceId: ulidRef().notNull(),
  variantId: ulidRef().references(() => productVariants.id, { onDelete: "set null" }),
  sku: varchar({ length: 100 }).notNull(),
  label: varchar({ length: 300 }),
}, (t) => [
  foreignKey({ name: "pgv_guidance_fk", columns: [t.guidanceId], foreignColumns: [purchasingGuidance.id] }).onDelete("cascade"),
  unique("pgv_guidance_variant_unique").on(t.guidanceId, t.variantId),
  index("pgv_variant_idx").on(t.variantId),
]);
