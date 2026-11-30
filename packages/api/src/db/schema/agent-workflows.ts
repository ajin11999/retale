import { boolean, customType, int, longtext, mysqlEnum, mysqlTable, primaryKey, text, unique, varchar } from "drizzle-orm/mysql-core";
import { timestamps, ulidPk, ulidRef } from "./_helpers.ts";
import { users } from "./auth.ts";
import { purchases } from "./purchases.ts";
import { requestForQuotations } from "./rfqs.ts";
import { vendors } from "./vendors.ts";

export const agentTasks = ["invoice_extraction", "improvement_prompt_generation", "rfq_drafting", "vendor_pricelist_extraction"] as const;
export const agentApiKinds = ["openai_chat_completions"] as const;

export const agents = mysqlTable("agents", {
  id: ulidPk(),
  name: varchar({ length: 100 }).notNull().unique(),
  apiKind: mysqlEnum(agentApiKinds).notNull(),
  baseUrl: varchar({ length: 500 }).notNull(),
  model: varchar({ length: 200 }).notNull(),
  credentialRef: varchar({ length: 100 }).notNull(),
  apiKeyEncrypted: text(),
  vision: boolean().notNull().default(false),
  text: boolean().notNull().default(true),
  ...timestamps,
});

export const agentAssignments = mysqlTable("agent_assignments", {
  task: mysqlEnum(agentTasks).primaryKey(),
  agentId: ulidRef().notNull().references(() => agents.id),
  ...timestamps,
});

export const vendorInvoiceProfiles = mysqlTable("vendor_invoice_profiles", {
  id: ulidPk(),
  vendorId: ulidRef().notNull().references(() => vendors.id, { onDelete: "cascade" }),
  format: varchar({ length: 100 }).notNull(),
  version: int().notNull(),
  instructions: text().notNull(),
  expectedPages: int(),
  createdByUserId: ulidRef().references(() => users.id, { onDelete: "set null" }),
  ...timestamps,
}, (t) => [unique("invoice_layout_version").on(t.vendorId, t.format, t.version)]);

export type InvoiceDraftLine = {
  supplierCode: string;
  description: string;
  quantity: number | null;
  unitCostMinor: number | null;
  lineTotalMinor: number | null;
  page: number | null;
  variantId: string | null;
  acknowledgedUnmapped: boolean;
};

export type InvoiceExtraction = {
  number: string | null;
  date: string | null;
  vendorName: string | null;
  printedTotalMinor: number | null;
  adjustmentsMinor: number | null;
  declaredPages: number | null;
  pageNumbers: (number | null)[];
  lines: InvoiceDraftLine[];
};

// MariaDB reports JSON columns as text, while MySQL drivers can decode them.
const invoiceDocument = customType<{ data: InvoiceExtraction; driverData: string | InvoiceExtraction }>({
  dataType: () => "json",
  toDriver: (value) => JSON.stringify(value),
  fromDriver: (value) => typeof value === "string" ? JSON.parse(value) as InvoiceExtraction : value,
});

export const invoiceReviews = mysqlTable("invoice_reviews", {
  id: ulidPk(),
  purchaseId: ulidRef().unique().references(() => purchases.id, { onDelete: "cascade" }),
  rfqId: ulidRef().unique().references(() => requestForQuotations.id, { onDelete: "cascade" }),
  vendorId: ulidRef().notNull().references(() => vendors.id),
  profileId: ulidRef().references(() => vendorInvoiceProfiles.id, { onDelete: "set null" }),
  format: varchar({ length: 100 }).notNull(),
  profileVersion: int(),
  profileExpectedPages: int(),
  agentId: ulidRef().notNull().references(() => agents.id),
  agentName: varchar({ length: 100 }).notNull(),
  model: varchar({ length: 200 }).notNull(),
  fileHash: varchar({ length: 64 }).notNull(),
  invoiceKey: varchar({ length: 64 }),
  uploadedPages: int().notNull(),
  extracted: invoiceDocument().notNull(),
  draft: invoiceDocument().notNull(),
  revision: int().notNull().default(1),
  applied: boolean().notNull().default(false),
  ...timestamps,
}, (t) => [
  unique("invoice_review_vendor_file").on(t.vendorId, t.fileHash),
  unique("invoice_review_vendor_number").on(t.vendorId, t.invoiceKey),
]);

export const invoiceReviewSources = mysqlTable("invoice_review_sources", {
  id: ulidPk(),
  reviewId: ulidRef().notNull().references(() => invoiceReviews.id, { onDelete: "cascade" }),
  position: int().notNull(),
  name: varchar({ length: 255 }).notNull(),
  mediaType: varchar({ length: 100 }).notNull(),
  digest: varchar({ length: 64 }).notNull(),
  byteSize: int().notNull(),
  pastedText: longtext(),
}, (t) => [unique("invoice_review_source_position").on(t.reviewId, t.position)]);

export const invoiceImportFiles = mysqlTable("invoice_import_files", {
  vendorId: ulidRef().notNull().references(() => vendors.id),
  fileHash: varchar({ length: 64 }).notNull(),
  reviewId: ulidRef().notNull().references(() => invoiceReviews.id, { onDelete: "cascade" }),
}, (t) => [primaryKey({ columns: [t.vendorId, t.fileHash] })]);

export const appImprovements = mysqlTable("app_improvements", {
  id: ulidPk(),
  fingerprint: varchar({ length: 64 }).notNull().unique(),
  failure: varchar({ length: 300 }).notNull(),
  expected: text().notNull(),
  reproduction: text().notNull(),
  status: mysqlEnum(["open", "dismissed", "resolved"]).notNull().default("open"),
  occurrences: int().notNull().default(1),
  prompt: text(),
  ...timestamps,
});
