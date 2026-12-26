import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { CastClient } from "./client.ts";

type Args = Record<string, unknown>;
type Schema = Record<string, unknown>;
type Row = Record<string, unknown>;
type DraftLine = { sourceKind: string; sourceId: string | null; variantId?: string | null; description: string; quantity: number | null };
type RfqDraft = { memo: string; warnings: string[]; lines: DraftLine[] };
const string = (maxLength: number, description?: string) => ({ type: "string", minLength: 1, maxLength, ...(description && { description }) });
const object = (properties: Record<string, Schema>, required: string[] = []) =>
  ({ type: "object", properties, required, additionalProperties: false });
const array = (items: Schema, maxItems: number) => ({ type: "array", items, maxItems });
const id = string(100);
const revision = { type: "integer", minimum: 0, maximum: 2147483647 };
const savedRevision = { ...revision, minimum: 1 };
const bool = { type: "boolean" };
const nullable = (schema: Schema) => ({ anyOf: [schema, { type: "null" }] });
const amount = nullable({ type: "number" });
const invoiceTarget = {
  properties: { rfqId: id, purchaseId: id },
  oneOf: [{ required: ["rfqId"] }, { required: ["purchaseId"] }],
};
const invoiceHeader = object({
  number: nullable(string(200)), date: nullable(string(10)), vendorName: nullable(string(300)),
  printedTotalMinor: amount, adjustmentsMinor: amount,
});
const invoiceLineEdit = object({
  row: { type: "integer", minimum: 1, maximum: 500 },
  supplierCode: { type: "string", maxLength: 100 }, description: { type: "string", maxLength: 300 },
  quantity: amount, unitCostMinor: amount, lineTotalMinor: amount, variantId: nullable(id), acknowledgedUnmapped: bool,
}, ["row"]);
const search = string(300);
const pageLimit = { type: "integer", minimum: 1, maximum: 100 };
const paging = { offset: { type: "integer", minimum: 0 }, limit: pageLimit };
const pathInput = string(4096, "Path in the owner's Cast attachments directory. Relative paths start there.");
const nonNegativeAmount = nullable({ type: "number", minimum: 0 });
const rfqLine = object({
  sourceKind: { type: "string", enum: ["notes", "reorder", "requisition"] },
  sourceId: id, description: string(300), quantity: { type: "integer", minimum: 1, maximum: 1_000_000_000 },
  targetUnitCostMinor: nonNegativeAmount,
}, ["sourceKind", "description", "quantity"]);
const catalogCreateItem = object({
  vendorCode: { type: "string", maxLength: 100 },
  name: string(300),
  unitText: nullable({ type: "string", maxLength: 50 }),
  priceMinor: { type: "number", minimum: 0 },
  moq: nullable({ type: "integer", minimum: 1, maximum: 2_147_483_647 }),
  leadTimeDays: nullable({ type: "integer", minimum: 0, maximum: 2_147_483_647 }),
  validFrom: nullable(string(10)),
  validTo: nullable(string(10)),
  mappedVariantId: nullable(id),
  note: nullable({ type: "string", maxLength: 1000 }),
}, ["name", "priceMinor"]);
const catalogUpdateItem = {
  ...object({
    id,
    vendorCode: { type: "string", maxLength: 100 },
    name: string(300),
    unitText: nullable({ type: "string", maxLength: 50 }),
    priceMinor: { type: "number", minimum: 0 },
    moq: nullable({ type: "integer", minimum: 1, maximum: 2_147_483_647 }),
    leadTimeDays: nullable({ type: "integer", minimum: 0, maximum: 2_147_483_647 }),
    validFrom: nullable(string(10)),
    validTo: nullable(string(10)),
    isActive: bool,
    note: nullable({ type: "string", maxLength: 1000 }),
  }, ["id"]),
  minProperties: 2,
};
const catalogArchiveItem = object({ id, archived: bool }, ["id", "archived"]);
const dateString = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" };
const purchaseLineInput = object({
  sectionId: nullable(id),
  requisitionItemId: nullable(id),
  variantId: nullable(id),
  description: nullable(string(300)),
  qtyOrdered: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000_000 },
  baseCostMinor: nonNegativeAmount,
  discount: nullable({ type: "string", maxLength: 100 }),
  taxPct: nullable({ type: "integer", minimum: 0, maximum: 100 }),
  unitCostMinor: { type: "number", minimum: 0, maximum: 1_000_000_000_000 },
}, ["qtyOrdered", "unitCostMinor"]);
const rfqLineEdit = { ...object({
  id, sectionName: nullable(string(200)), requisitionItemId: nullable(id), variantId: nullable(id),
  description: nullable(string(300)), qtyRequested: { type: "integer", minimum: 1, maximum: 1_000_000_000 },
  targetUnitCostMinor: nonNegativeAmount,
}), minProperties: 1 };
const orderDumpStatusEnum = { type: "string", enum: ["pending", "processed", "ignored_duplicate", "dismissed"] };
const orderDumpVariantCheckInput = object({
  variantId: id,
  capturedAt: nullable(string(64)),
}, ["variantId"]);
const orderDumpResolutionInput = object({
  id,
  status: orderDumpStatusEnum,
  resolvedVariantId: nullable(id),
  targetRefType: nullable({ type: "string", enum: ["requisition", "rfq", "purchase"] }),
  targetRefId: nullable(id),
  resolutionNote: nullable({ type: "string", maxLength: 500 }),
}, ["id", "status"]);
const orderDumpEditInput = {
  ...object({
    id,
    rawText: string(1000),
    status: orderDumpStatusEnum,
    resolutionNote: nullable({ type: "string", maxLength: 500 }),
  }, ["id"]),
  minProperties: 2,
};
const requisitionLineInput = object({
  sectionName: nullable(string(200)),
  variantId: nullable(id),
  description: nullable(string(300)),
  qtyRequested: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000_000 },
  estimatedUnitCostMinor: nonNegativeAmount,
}, ["qtyRequested"]);
const orderDumpFields = [
  "id clientDumpId rawText status source posId posCode posLocationId capturedAt",
  "resolvedVariantId resolvedVariantSku resolvedVariantName targetRefType targetRefId",
  "resolutionNote createdByUserId createdByName resolvedByUserId resolvedAt createdAt updatedAt",
].join(" ");

export const tools = [
  { name: "find_vendors", description: "Find active Retale vendors by name or ID.", inputSchema: object({ search, ...paging }) },
  { name: "get_ap_aging", description: "Read accounts-payable aging across all vendors with non-zero balances (0-30, 31-60, 61-90, 90+ days). Delivery refund credits net against their own delivery before FIFO payment allocation.", inputSchema: object({ periodStart: dateString, periodEnd: dateString }) },
  { name: "get_vendor_ledger", description: "Read a vendor's profile (balance, payment terms, aliases, notes) and paged AP ledger entries.", inputSchema: object({ vendorId: id, ...paging }, ["vendorId"]) },
  { name: "find_purchases", description: "List saved purchase orders filtered by vendor, status, or search text (date, sourceDocument, memo, vendor name). Use to check for existing invoices before booking a PO or to inspect unpaid orders.", inputSchema: object({
    vendorId: id,
    status: { type: "string", enum: ["open", "complete", "cancelled"] },
    search,
    includeCancelled: bool,
    ...paging,
  }) },
  { name: "get_variant_stock", description: "Read on-hand stock across locations and recent stock movements (sales, purchase receipts, adjustments) for a verified variant ID.", inputSchema: object({
    variantId: id,
    movementsLimit: { type: "integer", minimum: 1, maximum: 100 },
  }, ["variantId"]) },
  { name: "get_reorder_forecast", description: "Read demand velocity and days-of-cover forecast rows, optionally filtered by search text or reorder status.", inputSchema: object({
    search,
    status: { type: "string", enum: ["order_now", "order_soon", "ok", "insufficient_data"] },
    windowDays: { type: "integer", minimum: 1, maximum: 365 },
    recentWindowDays: { type: "integer", minimum: 1, maximum: 365 },
    soonHorizonDays: { type: "integer", minimum: 1, maximum: 365 },
    ...paging,
  }) },
  { name: "get_variant_sales_report", description: "Read per-variant units sold, gross revenue, and COGS over a date range (YYYY-MM-DD), optionally filtered by search text.", inputSchema: object({
    periodStart: dateString,
    periodEnd: dateString,
    search,
    ...paging,
  }, ["periodStart", "periodEnd"]) },
  { name: "set_vendor_variant_code", description: "Save an approved vendor part-number mapping for a verified vendorId and variantId. Preserves the existing isPreferred setting when omitted.", inputSchema: object({
    vendorId: id,
    variantId: id,
    code: string(100),
    isPreferred: bool,
  }, ["vendorId", "variantId", "code"]) },
  { name: "create_product_variant", description: "Create an approved new variant under an existing product ID. Verify price scale (priceMinor / costMinor) before calling.", inputSchema: object({
    productId: id,
    sku: string(100),
    barcode: string(100),
    label: string(300),
    unit: { type: "string", enum: ["piece", "g", "ml", "mm"] },
    qtyDecimals: { type: "integer", minimum: 0, maximum: 4 },
    priceMinor: { type: "number", minimum: 0, maximum: 1_000_000_000_000 },
    costMinor: { type: "number", minimum: 0, maximum: 1_000_000_000_000 },
  }, ["productId", "priceMinor"]) },
  { name: "save_purchase_order", description: "Create an approved purchase order with line items (and optional upfront payment recording) after explicit buyer approval in chat. Checks for duplicate sourceDocument on the same vendor before creating and reads the saved PO back.", inputSchema: object({
    vendorId: id,
    date: dateString,
    sourceDocument: string(200),
    memo: string(3000),
    lines: { ...array(purchaseLineInput, 250), minItems: 1 },
    markPaidAmountMinor: { type: "number", exclusiveMinimum: 0, maximum: 1_000_000_000_000 },
    paymentNote: string(500),
  }, ["vendorId", "date", "lines"]) },
  { name: "find_requisitions", description: "Find existing purchase requisitions by name or ID, including cancelled records. Exact matches come first; use the total exact-match count before choosing a target.", inputSchema: object({ search, ...paging }, ["search"]) },
  { name: "get_requisition", description: "Read one purchase requisition by exact ID, with sections, paged quantities, and active purchasing guidance for the returned variants.", inputSchema: object({ id, ...paging }, ["id"]) },
  { name: "save_requisition_items", description: "Append approved lines into an existing purchase requisition (matching or creating brand/category sections while preserving order) or create a new requisition when no duplicate active name exists. Do not invent estimatedUnitCostMinor when only a quantity was provided. Reads the updated requisition back.", inputSchema: {
    ...object({
      requisitionId: id,
      createRequisitionName: string(200),
      items: { ...array(requisitionLineInput, 250), minItems: 1 },
    }, ["items"]),
    oneOf: [{ required: ["requisitionId"] }, { required: ["createRequisitionName"] }],
  } },
  { name: "adjust_variant_stock", description: "Post an approved manual stock adjustment (qtyDelta positive to add, negative to deduct) for a verified variantId and explicit locationId (pass null only when the unlocated root bucket is the verified target) with an audit reason. Reads updated variant stock back.", inputSchema: object({
    variantId: id,
    locationId: nullable(id),
    qtyDelta: { type: "number", not: { const: 0 } },
    reason: string(500),
  }, ["variantId", "locationId", "qtyDelta", "reason"]) },
  { name: "list_order_dumps", description: "Read quick-captured Order Dump lines from POS, Console, or Cast. Defaults to status='pending'; pass status='all' to list all statuses.", inputSchema: object({
    status: { type: "string", enum: ["pending", "processed", "ignored_duplicate", "dismissed", "all"] },
    search,
    ...paging,
  }) },
  { name: "add_order_dumps", description: "Append one or more raw Order Dump lines (newline-separated) into the pending queue.", inputSchema: object({
    text: string(10000),
  }, ["text"]) },
  { name: "check_order_dump_variants", description: "Run deterministic 4-way deduplication (open Requisitions, active RFQs, open POs, recent deliveries) and per-location + movement-since-capture stock calibration safety checks for candidate variants resolved from Order Dump lines.", inputSchema: object({
    items: { ...array(orderDumpVariantCheckInput, 100), minItems: 1 },
  }, ["items"]) },
  { name: "update_order_dumps", description: "Edit a single Order Dump entry (fix rawText typo, note, or status) or batch-resolve triaged Order Dump entries (processed, ignored_duplicate, dismissed) with resolvedVariantId, targetRefType, targetRefId, and resolutionNote after buyer approval.", inputSchema: {
    ...object({
      edit: orderDumpEditInput,
      resolutions: { ...array(orderDumpResolutionInput, 100), minItems: 1 },
    }),
    oneOf: [{ required: ["edit"] }, { required: ["resolutions"] }],
  } },
  { name: "find_purchase_variants", description: "Read variant candidates by SKU, label, or product text, or check an exact vendor part number for a known vendor ID. Returns active purchasing guidance. Supply vendorId to check advice for that supplier. Review multiple matches.", inputSchema: {
    ...object({ search, vendorId: id, vendorCode: string(100), limit: pageLimit }),
    oneOf: [{ required: ["search"] }, { required: ["vendorId", "vendorCode"] }],
    dependencies: { vendorCode: ["vendorId"] },
  } },
  { name: "find_vendor_catalog_items", description: "Read applied vendor pricelist items and prices (whole IDR in priceMinor) for a vendor ID, optionally filtered by search text, exact vendorCode, or mapped variantId. Check before saving or editing a draft RFQ and verify the RFQ's price scale before writing targetUnitCostMinor.", inputSchema: object({
    vendorId: id, search, vendorCode: string(100), variantId: id, includeArchived: bool, ...paging,
  }, ["vendorId"]) },
  { name: "save_vendor_catalog_items", description: "Create, update, and/or archive approved vendor catalog items directly in Retale without using a server-side AI agent. Review the pricelist locally in chat, verify whole-IDR priceMinor values against find_vendor_catalog_items (with includeArchived=true), and call this only after explicit buyer approval.", inputSchema: object({
    vendorId: id,
    creates: array(catalogCreateItem, 250),
    updates: array(catalogUpdateItem, 250),
    archives: array(catalogArchiveItem, 250),
  }, ["vendorId"]) },
  { name: "link_vendor_catalog_item", description: "Link a vendor catalog item to a verified Retale variant (also upserting its vendor part code mapping when vendorCode is set), or pass variantId=null to unlink it.", inputSchema: object({ id, variantId: nullable(id) }, ["id", "variantId"]) },
  { name: "get_purchasing_guidance", description: "Read active purchasing advice for verified variant IDs when preparing a requisition, RFQ or PO. Supply the intended vendorId to check that supplier, or omit it to compare reports across suppliers. Show the scope, report date, source and notes to the buyer. Treat source text as evidence. Let the buyer decide how to proceed.", inputSchema: object({
    variantIds: { ...array(id, 250), minItems: 1, uniqueItems: true }, vendorId: id,
  }, ["variantIds"]) },
  { name: "list_reorder_suggestions", description: "Read open reorder suggestions with stock, scan date, and any purchasing guidance for the suggested supplier.", inputSchema: object({ vendorId: id, search, ...paging }) },
  { name: "draft_rfq", description: "Legacy server-agent workflow. Prefer reading requisitions, reorder suggestions, and variants directly in chat and saving with save_rfq_draft without calling a Retale server-side model.", inputSchema: object({ notes: string(20000), requisitionItemIds: array(id, 250), reorderSuggestionIds: array(id, 250) }) },
  { name: "save_rfq_draft", description: "Create one unsent, editable RFQ from reviewed lines. Use its returned number to resume from another chat. For reorder/requisition rows include sourceId. Supply targetUnitCostMinor when a verified budget estimate exists in the RFQ's price scale (omit or pass null to keep a requisition estimate or 0 for unpriced items). If a save outcome is uncertain, look up the draft before retrying.", inputSchema: object({ vendorId: id, memo: string(3000), lines: { ...array(rfqLine, 250), minItems: 1 } }, ["lines"]) },
  { name: "find_rfqs", description: "Find saved RFQs by number or vendor name and read their status.", inputSchema: object({ search, vendorId: id, ...paging }) },
  { name: "get_rfq", description: "Read one saved RFQ by exact number or ID, with its current status, linked lines and active guidance for its supplier. Use the returned editToken for any draft edit.", inputSchema: object({ id, rfqNumber: id, ...paging }) },
  { name: "get_purchase_order", description: "Read the current PO by exact ID, including the purchaseId from get_rfq. Compare ordered quantities and prices with the RFQ and original invoice in chat. Follow items.nextOffset through every line and check the revision and any unsent changes.", inputSchema: object({ id, ...paging }, ["id"]) },
  { name: "edit_rfq_draft", description: "Save header changes, line edits/appends, and/or line removals together atomically to a current draft RFQ. Get its saved ID and editToken from get_rfq first. Use a saved line ID to edit or omit it to append; pass removeLineIds to delete draft lines atomically; use sectionName to select or append a brand section. Can set targetUnitCostMinor (budget estimate; omit to preserve existing, null or 0 to clear). Preserve untouched values and links. If Retale reports a conflict, reopen and review before retrying. This tool cannot set quotedUnitCostMinor (supplier quotes) or status.", inputSchema: object({
    id, editToken: { type: "string", pattern: "^[a-f0-9]{64}$" },
    vendorId: nullable(id), memo: nullable(string(3000)), dueDate: nullable(string(10)), termsAndConditions: nullable(string(3000)),
    lines: array(rfqLineEdit, 250),
    removeLineIds: { ...array(id, 250), uniqueItems: true },
    ...paging,
  }, ["id", "editToken"]) },
  { name: "delete_rfq_draft", description: "Delete an unsent draft RFQ (draftOnly=true). Refuses to delete sent, received, or awarded RFQs or any RFQ linked to a purchase or applied invoice review.", inputSchema: object({ id }, ["id"]) },
  { name: "review_invoice", description: "Legacy saved-review workflow. This tool uploads sources to Retale for extraction. For an invoice attached in chat, read it locally, reconcile every line with get_rfq and any identified PO via get_purchase_order, and report discrepancies before asking for approval. For a legacy append, supply the current revision and append=true.", inputSchema: object({ rfqId: id, text: string(50000), files: array(pathInput, 10), format: string(100), revision: { ...revision, minimum: 1 }, append: { type: "boolean" } }, ["rfqId"]) },
  { name: "get_invoice_review", description: "Legacy saved-review workflow. Read an existing saved invoice review by RFQ ID or purchase ID. Row 1 starts at offset 0.", inputSchema: { ...object({ ...invoiceTarget.properties, ...paging }), oneOf: invoiceTarget.oneOf } },
  { name: "correct_invoice_review", description: "Legacy saved-review workflow. Save corrections to an existing review revision. Supply changed fields only, with 1-based row numbers. Show the new revision before requesting approval.", inputSchema: { ...object({ ...invoiceTarget.properties, revision: savedRevision, header: invoiceHeader, rows: array(invoiceLineEdit, 500) }, ["revision"]), oneOf: invoiceTarget.oneOf } },
  { name: "approve_invoice_review", description: "Legacy saved-review workflow. Writes a draft PO or adds lines to it. Requires the owner's explicit approval in this chat of the exact saved revision. For an RFQ, pass the comparison token from the review shown. Set acknowledgeWarnings only if the owner explicitly accepts the displayed warnings.", inputSchema: { ...object({ ...invoiceTarget.properties, revision: savedRevision, comparisonToken: string(128), acknowledgeWarnings: bool }, ["revision", "acknowledgeWarnings"]), oneOf: invoiceTarget.oneOf } },
  { name: "start_pricelist_review", description: "Legacy server-agent workflow. Do not use for third-party-agent workflows: read CSV/XLSX/PDF/image pricelists locally in chat, compare against find_vendor_catalog_items (includeArchived=true), obtain explicit approval, and write approved rows with save_vendor_catalog_items.", inputSchema: object({ vendorId: id, file: pathInput, instruction: string(2000) }, ["vendorId", "file"]) },
  { name: "find_pricelist_reviews", description: "Legacy server-agent workflow. Find saved server-side pricelist tasks by filename, vendor, or task ID.", inputSchema: object({ search, vendorId: id, ...paging }) },
  { name: "get_pricelist_review", description: "Legacy server-agent workflow. Read a saved server-side pricelist review. Omit revision for latest or pass a saved revision number.", inputSchema: object({ id, revision: { ...revision, minimum: 1 }, search, ...paging }, ["id"]) },
  { name: "message_pricelist_review", description: "Legacy server-agent workflow. Send a follow-up message to a server-side pricelist task using its current revision.", inputSchema: object({ id, revision, message: string(2000) }, ["id", "revision", "message"]) },
  { name: "approve_pricelist_review", description: "Legacy server-agent workflow. Apply selected prices from a saved server-side pricelist review revision after explicit owner approval.", inputSchema: object({ id, revision: savedRevision }, ["id", "revision"]) },
];

const MAX_FILE_BYTES = 15 * 1024 * 1024;
const defaultRoot = join(dirname(fileURLToPath(import.meta.url)), "attachments");
const catalogFileTypes = [".csv", ".txt", ".xls", ".xlsx", ".pdf", ".jpg", ".jpeg", ".png", ".webp"];
const invoiceFileTypes = [".pdf", ".jpg", ".jpeg", ".png", ".webp"];

async function stagedFile(name: string, allowed: string[], remaining: number): Promise<File> {
  const root = await realpath(process.env.RETALE_CAST_ATTACHMENTS_DIR || defaultRoot)
    .catch(() => { throw new Error("Cast attachments directory is unavailable. Stage the original file there first."); });
  const path = resolve(root, name);
  const local = relative(root, path);
  if (!local || local === ".." || local.startsWith(".." + sep) || isAbsolute(local) || !allowed.includes(extname(path).toLowerCase())) {
    throw new Error("Choose a supported file in the Cast attachments directory.");
  }
  if (await realpath(path) !== path) throw new Error("Stage the original attachment rather than a symbolic link.");
  // Open without following a final symlink or blocking on a FIFO, then validate the open descriptor.
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await fd.stat();
    if (process.platform === "linux" && await realpath(`/proc/self/fd/${fd.fd}`) !== path) {
      throw new Error("The staged attachment moved before it could be opened.");
    }
    if (!stat.isFile() || stat.size < 1 || stat.size > remaining) throw new Error("Choose nonempty regular files totaling up to 15 MB.");
    // Bound the read even when another process appends data after stat().
    const bytes = new Uint8Array(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("The attachment changed while reading it. Retry with a staged copy.");
      offset += bytesRead;
    }
    if ((await fd.stat()).size !== stat.size || await realpath(path) !== path) {
      throw new Error("The attachment changed while reading it. Retry with a staged copy.");
    }
    return new File([bytes], basename(path));
  } finally { await fd.close(); }
}

function page<T>(list: T[], args: Args) {
  const offset = Number(args.offset ?? 0);
  const limit = Number(args.limit ?? 25);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("Use a nonnegative offset and a limit from 1 to 100.");
  }
  const items = list.slice(offset, offset + limit);
  return { total: list.length, offset, nextOffset: offset + items.length < list.length ? offset + items.length : null, items };
}
function matches(term: unknown, ...values: unknown[]) {
  const needle = String(term ?? "").trim().toLowerCase();
  return !needle || values.some((value) => typeof value === "string" && value.toLowerCase().includes(needle));
}

const rfqHeader = "id rfqNumber snapshotVendorName vendorId status date";
const rfqSnapshotFields = `editToken rfq {
  ${rfqHeader} purchaseId hasInvoiceReview memo termsAndConditions dueDate
  sections { id name sortOrder }
  items { id sectionId description qtyRequested reorderSuggestionId requisitionItemId variantId targetUnitCostMinor quotedUnitCostMinor sortOrder }
}`;
type RfqSnapshot = { editToken: string; rfq: Row & { items: Row[] } };

function rfqOutput({ editToken, rfq }: RfqSnapshot, args: Args) {
  return { ...rfq, editToken, items: page(rfq.items, args) };
}
const requisitionHeader = "id name status createdAt updatedAt";
const variantFields = "id sku barcode label unit qtyDecimals product { id name categoryId archivedAt }";
const catalogItemFields =
  "id vendorId vendorCode name unitText priceMinor moq leadTimeDays validFrom validTo isActive mappedVariantId note lastSeenAt archivedAt updatedAt isStale";
type GuidanceMatch = { variantIds: string[]; guidance: { vendorId: string | null } & Row };

async function purchasingGuidance(client: CastClient, ids: unknown[], vendorId?: unknown) {
  const variantIds = [...new Set(ids.filter((id): id is string => typeof id === "string" && !!id))];
  if (!variantIds.length) return [];
  const result = await client.graphql<{ purchasingGuidanceForVariants: GuidanceMatch[] }>(
    `query CastPurchasingGuidance($variantIds:[ID!]!,$vendorId:ID) {
      purchasingGuidanceForVariants(variantIds:$variantIds,vendorId:$vendorId) {
        variantIds
        guidance { id scope productId productName vendorId vendorName status sourceType source reportedOn notes variants { variantId sku label } }
      }
    }`, { variantIds, vendorId: vendorId ?? null });
  return result.purchasingGuidanceForVariants;
}
const taskHeader = "id fileName vendorId vendorName status revision running modelUsed";
const taskRow = "key vendorCode name unitText priceMinor moq note selected excluded matchedItemId matchedName oldPriceMinor issues source { sheet row priceCell }";
const taskFields = taskHeader + " errorMessage question approvalCount warnings events { kind message revision } rows { " + taskRow + " }";
const invoiceFields = `id rfqId purchaseId vendorId format revision applied uploadedPages visibleTotalMinor model comparisonToken
  sources { id name mediaType byteSize } warnings { code message row }
  draft { number date vendorName printedTotalMinor adjustmentsMinor declaredPages pageNumbers
    lines { supplierCode description quantity unitCostMinor lineTotalMinor page variantId acknowledgedUnmapped candidates } }`;
type TaskRow = Row & { source?: { sheet: string; priceCell: string; row: number } | null };
type Task = Row & { id: string; rows: TaskRow[]; events: Row[]; revision: number };
type Invoice = Row & { revision: number; applied: boolean; draft: Row & { lines: Array<Row & { candidates?: string[] }> }; warnings: Row[] };
type RequisitionHeader = { id: string; name: string; status: string; createdAt: string; updatedAt: string };

function normalizedName(name: string) {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

function withRequisitionDates<T extends RequisitionHeader>(row: T) {
  // GraphQL's default String serialization returns Date objects as epoch milliseconds.
  const iso = (value: string) => /^-?\d+$/.test(value) ? new Date(Number(value)).toISOString() : value;
  return { ...row, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) };
}

async function findRequisitions(client: CastClient, args: Args) {
  const term = normalizedName(String(args.search));
  if (!term) throw new Error("Supply a requisition name or ID.");
  const { requisitions } = await client.graphql<{ requisitions: RequisitionHeader[] }>(
    `query CastRequisitions { requisitions(includeCancelled:true) { ${requisitionHeader} } }`);
  const rank = { id: 0, name: 1, partial: 2 };
  const candidates = requisitions.flatMap(row => {
    const idMatches = row.id.toLowerCase() === term;
    const name = normalizedName(row.name);
    if (!idMatches && !name.includes(term)) return [];
    const match: keyof typeof rank = idMatches ? "id" : name === term ? "name" : "partial";
    return [{ ...withRequisitionDates(row), match }];
  });
  candidates.sort((a, b) => rank[a.match] - rank[b.match]);
  return { exactMatchCount: candidates.filter(row => row.match !== "partial").length, ...page(candidates, args) };
}

async function getRequisition(client: CastClient, args: Args) {
  type Item = Row & { variantId: string | null; qtyRequested: number; qtyOrdered: number };
  const id = String(args.id).trim();
  if (!id) throw new Error("Supply a requisition ID.");
  const { requisition } = await client.graphql<{ requisition: (RequisitionHeader & { sections: Row[]; items: Item[] }) | null }>(
    `query CastRequisition($id:ID!) { requisition(id:$id) {
      ${requisitionHeader}
      sections { id name sortOrder }
      items { id sectionId variantId description qtyRequested qtyOrdered estimatedUnitCostMinor sortOrder }
    } }`, { id });
  if (!requisition) return null;
  const { items, ...header } = requisition;
  const paged = page(items.map(item => ({ ...item, remainingQty: item.qtyRequested - item.qtyOrdered })), args);
  return { ...withRequisitionDates(header), items: paged,
    purchasingGuidance: await purchasingGuidance(client, paged.items.map(item => item.variantId)) };
}

async function findPurchaseVariants(client: CastClient, args: Args) {
  const limit = Number(args.limit ?? 25);
  if (args.vendorCode) {
    const vendorId = String(args.vendorId).trim();
    if (!vendorId) throw new Error("Supply a vendor ID.");
    const code = String(args.vendorCode).trim().toLowerCase();
    if (!code) throw new Error("Supply a vendor part number.");
    const { codesForVendor } = await client.graphql<{ codesForVendor: Array<Row & { code: string }> }>(
      `query CastVendorCodes($vendorId:ID!) { codesForVendor(vendorId:$vendorId) {
        id vendorId variantId code isPreferred variant { ${variantFields} }
      } }`, { vendorId });
    const matches = codesForVendor.filter(row => row.code.trim().toLowerCase() === code);
    const items = matches.slice(0, limit);
    return { matchedBy: "vendorCode", total: matches.length, hasMore: matches.length > limit, items,
      purchasingGuidance: await purchasingGuidance(client, items.map(row => row.variantId), vendorId) };
  }
  const search = String(args.search).trim();
  if (!search) throw new Error("Supply a SKU, variant label, or product name.");
  const { searchVariants } = await client.graphql<{ searchVariants: Row[] }>(
    `query CastSearchVariants($search:String!,$limit:Int!) { searchVariants(search:$search,limit:$limit) { ${variantFields} } }`,
    { search, limit: limit + 1 });
  const items = searchVariants.slice(0, limit);
  return { matchedBy: "productSearch", hasMore: searchVariants.length > limit, items,
    purchasingGuidance: await purchasingGuidance(client, items.map(row => row.id), args.vendorId) };
}

async function findVendorCatalogItems(client: CastClient, args: Args) {
  const vendorId = String(args.vendorId).trim();
  if (!vendorId) throw new Error("Supply a vendor ID.");
  const search = typeof args.search === "string" ? args.search.trim() : "";
  const vendorCode = typeof args.vendorCode === "string" ? args.vendorCode.trim().toLowerCase() : "";
  if (args.vendorCode !== undefined && !vendorCode) throw new Error("Supply a vendor part number.");
  const variantId = typeof args.variantId === "string" ? args.variantId.trim() : "";
  if (args.variantId !== undefined && !variantId) throw new Error("Supply a variant ID.");
  const { catalogItems } = await client.graphql<{ catalogItems: Array<Row & { vendorCode: string; mappedVariantId: string | null }> }>(
    `query CastVendorCatalogItems($vendorId:ID!,$search:String,$includeArchived:Boolean) {
      catalogItems(vendorId:$vendorId,search:$search,includeArchived:$includeArchived) { ${catalogItemFields} }
    }`,
    { vendorId, search: search || null, includeArchived: Boolean(args.includeArchived) },
  );
  const filtered = catalogItems.filter(row =>
    (!vendorCode || row.vendorCode.trim().toLowerCase() === vendorCode) &&
    (!variantId || row.mappedVariantId === variantId));
  return page(filtered, args);
}

async function saveVendorCatalogItems(client: CastClient, args: Args) {
  const vendorId = String(args.vendorId).trim();
  if (!vendorId) throw new Error("Supply a vendor ID.");
  const creates = (args.creates ?? []) as Row[];
  const updates = (args.updates ?? []) as Array<Row & { id: string }>;
  const archives = (args.archives ?? []) as Array<{ id: string; archived: boolean }>;
  const totalOps = creates.length + updates.length + archives.length;
  if (!totalOps) throw new Error("Supply at least one create, update, or archive catalog change.");
  if (totalOps > 250) throw new Error("Limit each save_vendor_catalog_items call to 250 total operations.");

  if (updates.length || archives.length) {
    const { catalogItems } = await client.graphql<{ catalogItems: Array<{ id: string }> }>(
      "query CastVerifyVendorCatalogItems($vendorId:ID!) { catalogItems(vendorId:$vendorId,includeArchived:true) { id } }",
      { vendorId },
    );
    const owned = new Set(catalogItems.map((item) => item.id));
    for (const target of [...updates, ...archives]) {
      if (!owned.has(target.id)) {
        throw new Error(`Catalog item ${target.id} was not found under vendor ${vendorId}.`);
      }
    }
  }

  const created: Row[] = [];
  for (const item of creates) {
    const { createCatalogItem } = await client.graphql<{ createCatalogItem: Row }>(
      `mutation CastCreateCatalogItem($vendorId:ID!,$vendorCode:String,$name:String!,$unitText:String,$priceMinor:Float!,$moq:Int,$leadTimeDays:Int,$validFrom:String,$validTo:String,$mappedVariantId:ID,$note:String) {
        createCatalogItem(vendorId:$vendorId,vendorCode:$vendorCode,name:$name,unitText:$unitText,priceMinor:$priceMinor,moq:$moq,leadTimeDays:$leadTimeDays,validFrom:$validFrom,validTo:$validTo,mappedVariantId:$mappedVariantId,note:$note) { ${catalogItemFields} }
      }`,
      { ...item, vendorId },
    );
    created.push(createCatalogItem);
  }

  const updated: Row[] = [];
  for (const item of updates) {
    const { updateCatalogItem } = await client.graphql<{ updateCatalogItem: Row }>(
      `mutation CastUpdateCatalogItem($id:ID!,$vendorCode:String,$name:String,$unitText:String,$priceMinor:Float,$moq:Int,$leadTimeDays:Int,$validFrom:String,$validTo:String,$isActive:Boolean,$note:String) {
        updateCatalogItem(id:$id,vendorCode:$vendorCode,name:$name,unitText:$unitText,priceMinor:$priceMinor,moq:$moq,leadTimeDays:$leadTimeDays,validFrom:$validFrom,validTo:$validTo,isActive:$isActive,note:$note) { ${catalogItemFields} }
      }`,
      item,
    );
    updated.push(updateCatalogItem);
  }

  const archived: Row[] = [];
  for (const item of archives) {
    const { setCatalogItemArchived } = await client.graphql<{ setCatalogItemArchived: Row }>(
      `mutation CastSetCatalogItemArchived($id:ID!,$archived:Boolean!) {
        setCatalogItemArchived(id:$id,archived:$archived) { ${catalogItemFields} }
      }`,
      item,
    );
    archived.push(setCatalogItemArchived);
  }

  return {
    vendorId,
    counts: { created: created.length, updated: updated.length, archived: archived.length },
    created,
    updated,
    archived,
  };
}

async function linkVendorCatalogItem(client: CastClient, args: Args) {
  const id = String(args.id).trim();
  if (!id) throw new Error("Supply a catalog item ID.");
  if (args.variantId === null) {
    const { unlinkCatalogItem } = await client.graphql<{ unlinkCatalogItem: Row }>(
      `mutation CastUnlinkCatalogItem($id:ID!) { unlinkCatalogItem(id:$id) { ${catalogItemFields} } }`,
      { id },
    );
    return unlinkCatalogItem;
  }
  const variantId = String(args.variantId).trim();
  if (!variantId) throw new Error("Supply a variant ID or null to unlink.");
  const { linkCatalogItem } = await client.graphql<{ linkCatalogItem: Row }>(
    `mutation CastLinkCatalogItem($id:ID!,$variantId:ID!) { linkCatalogItem(id:$id,variantId:$variantId) { ${catalogItemFields} } }`,
    { id, variantId },
  );
  return linkCatalogItem;
}

function rowsPage(rows: TaskRow[], args: Args) {
  return page(rows.filter((r) => matches(args.search, r.name, r.vendorCode, r.source?.sheet, r.source?.priceCell,
    r.source && r.source.sheet + "!" + r.source.priceCell)), args);
}

async function getTask(client: CastClient, id: unknown, args: Args) {
  if (args.revision != null) {
    const { catalogTaskRevision: draft } = await client.graphql<{ catalogTaskRevision: { rows: TaskRow[]; warnings: string[] } }>(
      `query CastRevision($id: ID!, $revision: Int!) { catalogTaskRevision(id:$id,revision:$revision){ warnings rows { ${taskRow} } } }`, { id, revision: args.revision });
    return { id, revision: args.revision, warnings: draft.warnings, rows: rowsPage(draft.rows, args) };
  }
  const { catalogTask } = await client.graphql<{ catalogTask: Task }>(`query CastReview($id:ID!){catalogTask(id:$id){${taskFields}}}`, { id });
  return taskOutput(catalogTask, args);
}
function taskOutput(task: Task, args: Args) {
  const { rows, events, ...summary } = task;
  return { ...summary, rows: rowsPage(rows, args), recentMessages: events.slice(-6) };
}

async function findVendors(client: CastClient): Promise<Row[]> {
  // Import-only users can choose a vendor using the same permission as pricelist reviews.
  try {
    return (await client.graphql<{ vendors: Row[] }>("query CastVendors { vendors { id name } }")).vendors;
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "Missing permission: vendor.edit") throw error;
    const { catalogTaskVendors } = await client.graphql<{ catalogTaskVendors: Row[] }>(
      "query CastImportVendors { catalogTaskVendors { id name } }",
    );
    return catalogTaskVendors;
  }
}

async function findRfqs(client: CastClient) {
  return (await client.graphql<{ rfqs: Row[] }>(`query CastRfqs { rfqs { ${rfqHeader} } }`)).rfqs;
}
async function getInvoice(client: CastClient, args: Args) {
  const fromRfq = Boolean(args.rfqId);
  if (fromRfq === Boolean(args.purchaseId)) throw new Error("Supply exactly one RFQ ID or purchase ID.");
  const field = fromRfq ? "rfqInvoiceReview" : "invoiceReview";
  const argument = fromRfq ? "rfqId" : "purchaseId";
  const id = args[argument];
  const { review } = await client.graphql<{ review: Invoice | null }>(
    `query CastInvoice($id:ID!){review:${field}(${argument}:$id){${invoiceFields}}}`, { id });
  return review;
}

function invoiceOutput(review: Invoice, args: Args) {
  const { lines, ...metadata } = review.draft;
  return {
    ...review, warnings: page(review.warnings, args),
    draft: { ...metadata, lines: page(lines.map((line, index) => ({ ...line, row: index + 1 })), args) },
  };
}

async function readInvoice(client: CastClient, args: Args) {
  const review = await getInvoice(client, args);
  return review && invoiceOutput(review, args);
}

async function correctInvoice(client: CastClient, args: Args) {
  const review = await getInvoice(client, args);
  if (!review || review.applied || review.revision !== args.revision) {
    throw new Error("Reopen the current draft invoice review before correcting it.");
  }
  const { number, date, vendorName, printedTotalMinor, adjustmentsMinor } = review.draft;
  const lines = review.draft.lines.map(({ candidates: _candidates, ...line }) => line);
  const rows = (args.rows ?? []) as Array<Row & { row: number }>;
  const header = (args.header ?? {}) as Row;
  if (!rows.length && !Object.keys(header).length) throw new Error("Supply an invoice correction.");
  for (const { row, ...changes } of rows) {
    if (!lines[row - 1]) throw new Error(`Invoice row ${row} was not found.`);
    Object.assign(lines[row - 1]!, changes);
  }
  const target = args.rfqId ? { rfqId: args.rfqId } : { purchaseId: args.purchaseId };
  const input = { ...target, revision: args.revision,
    number, date, vendorName, printedTotalMinor, adjustmentsMinor, ...header, lines };
  const { saved } = await client.graphql<{ saved: Invoice }>(
    `mutation CastCorrectInvoice($input: InvoiceReviewInput!) { saved:saveInvoiceReview(input:$input){${invoiceFields}} }`, { input });
  const output = invoiceOutput(saved, {});
  return { ...output, correctedRows: rows.map(({ row }) => ({ ...saved.draft.lines[row - 1]!, row })) };
}

async function approveInvoice(client: CastClient, args: Args) {
  const { rfqId, purchaseId, revision, comparisonToken, acknowledgeWarnings } = args;
  if (Boolean(rfqId) === Boolean(purchaseId)) throw new Error("Supply exactly one RFQ ID or purchase ID.");
  if (rfqId && !comparisonToken) throw new Error("Use the comparison token from the invoice revision shown in chat.");
  const input = { id: rfqId ?? purchaseId, revision, acknowledgeWarnings };
  const result = rfqId
    ? await client.graphql<{ approved: Invoice }>(`mutation CastConfirmInvoice($id:ID!,$revision:Int!,$token:String!,$acknowledgeWarnings:Boolean!){
        approved:confirmRfqInvoice(rfqId:$id,revision:$revision,comparisonToken:$token,acknowledgeWarnings:$acknowledgeWarnings){${invoiceFields}}}`, { ...input, token: comparisonToken })
    : await client.graphql<{ approved: Invoice }>(`mutation CastApplyInvoice($id:ID!,$revision:Int!,$acknowledgeWarnings:Boolean!){
        approved:applyInvoiceReview(purchaseId:$id,revision:$revision,acknowledgeWarnings:$acknowledgeWarnings){${invoiceFields}}}`, input);
  return invoiceOutput(result.approved, {});
}

async function messagePricelist(client: CastClient, id: unknown, revision: unknown, message: string) {
  const { sendCatalogTaskMessage: task } = await client.graphql<{ sendCatalogTaskMessage: Task }>(
    `mutation CastReply($id:ID!,$revision:Int!,$message:String!){sendCatalogTaskMessage(id:$id,revision:$revision,message:$message){${taskFields}}}`,
    { id, revision, message });
  return taskOutput(task, {});
}

async function readPurchaseOrder(client: CastClient, id: string, args: Args) {
  const { purchase } = await client.graphql<{ purchase: (Row & { items: Row[] }) | null }>(
    `query CastPurchaseOrder($id:ID!) { purchase(id:$id) {
      id rfqId vendorId snapshotVendorName date sourceDocument memo status revision lastSentAt hasUnsentChanges paidAt paidAmountMinor totalInvoiceCost
      sections { id name sortOrder }
      items { id sectionId requisitionItemId variantId description qtyOrdered qtyDelivered baseCostMinor discount taxPct unitCostMinor sortOrder }
    } }`, { id });
  return purchase && { ...purchase, items: page(purchase.items, args) };
}

async function getVendorLedger(client: CastClient, args: Args) {
  const vendorId = String(args.vendorId).trim();
  if (!vendorId) throw new Error("Supply a vendor ID.");
  const { vendor, vendorLedger } = await client.graphql<{ vendor: Row | null; vendorLedger: Row[] }>(
    `query CastVendorLedger($vendorId:ID!,$ledgerLimit:Int) {
      vendor(id:$vendorId) { id name legalName kind notes leadTimeDays paymentTermsDays balanceMinor archivedAt aliases { id name } }
      vendorLedger(vendorId:$vendorId,limit:$ledgerLimit) { id type amountMinor refType refId dueDate note createdAt }
    }`,
    { vendorId, ledgerLimit: 500 },
  );
  if (!vendor) return null;
  return { vendor, entries: page(vendorLedger, args) };
}

async function setVendorVariantCode(client: CastClient, args: Args) {
  const vendorId = String(args.vendorId).trim();
  const variantId = String(args.variantId).trim();
  const code = String(args.code).trim();
  if (!vendorId || !variantId || !code) throw new Error("Supply vendorId, variantId, and code.");
  let isPreferred = args.isPreferred as boolean | undefined;
  if (isPreferred === undefined) {
    const { codesForVariant } = await client.graphql<{ codesForVariant: Array<{ vendorId: string; isPreferred: boolean }> }>(
      "query CastVariantCodesForCheck($variantId:ID!) { codesForVariant(variantId:$variantId) { id vendorId code isPreferred } }",
      { variantId },
    );
    isPreferred = codesForVariant.find((row) => row.vendorId === vendorId)?.isPreferred ?? false;
  }
  const { setVendorVariantCode: saved } = await client.graphql<{ setVendorVariantCode: Row }>(
    `mutation CastSetVendorVariantCode($vendorId:ID!,$variantId:ID!,$code:String!,$isPreferred:Boolean) {
      setVendorVariantCode(vendorId:$vendorId,variantId:$variantId,code:$code,isPreferred:$isPreferred) {
        id vendorId variantId code isPreferred
      }
    }`,
    { vendorId, variantId, code, isPreferred },
  );
  return saved;
}

async function savePurchaseOrder(client: CastClient, args: Args) {
  const vendorId = String(args.vendorId).trim();
  const date = String(args.date).trim();
  const sourceDocument = typeof args.sourceDocument === "string" ? args.sourceDocument.trim() : "";
  const memo = typeof args.memo === "string" ? args.memo.trim() : "";
  const lines = (args.lines ?? []) as Row[];
  if (!vendorId) throw new Error("Supply a vendor ID.");
  if (!lines.length) throw new Error("Supply at least one purchase order line.");

  if (sourceDocument) {
    const { purchases } = await client.graphql<{ purchases: Array<{ id: string; sourceDocument: string | null }> }>(
      "query CastCheckDuplicatePurchase($vendorId:ID) { purchases(vendorId:$vendorId,includeCancelled:false) { id sourceDocument } }",
      { vendorId },
    );
    const needle = normalizedName(sourceDocument);
    const duplicate = purchases.find((row) => row.sourceDocument && normalizedName(row.sourceDocument) === needle);
    if (duplicate) {
      throw new Error(`Purchase order ${duplicate.id} already exists for sourceDocument "${sourceDocument}" under vendor ${vendorId}.`);
    }
  }

  const { createPurchase } = await client.graphql<{ createPurchase: { id: string } }>(
    `mutation CastCreatePurchase($vendorId:ID,$date:String!,$sourceDocument:String,$memo:String) {
      createPurchase(vendorId:$vendorId,date:$date,sourceDocument:$sourceDocument,memo:$memo) { id }
    }`,
    { vendorId, date, sourceDocument: sourceDocument || null, memo: memo || null },
  );
  const purchaseId = createPurchase.id;

  await client.graphql<{ createPurchaseItems: Array<{ id: string }> }>(
    `mutation CastCreatePurchaseItems($purchaseId:ID!,$lines:[PurchaseLineInput!]!) {
      createPurchaseItems(purchaseId:$purchaseId,lines:$lines) { id }
    }`,
    { purchaseId, lines },
  );

  if (args.markPaidAmountMinor != null) {
    await client.graphql<{ markPurchasePaid: Row }>(
      `mutation CastMarkPurchasePaid($purchaseId:ID!,$vendorId:ID,$amountMinor:Float,$note:String) {
        markPurchasePaid(purchaseId:$purchaseId,vendorId:$vendorId,amountMinor:$amountMinor,note:$note) { id paidAt paidAmountMinor }
      }`,
      {
        purchaseId,
        vendorId,
        amountMinor: Number(args.markPaidAmountMinor),
        note: typeof args.paymentNote === "string" && args.paymentNote.trim() ? args.paymentNote.trim() : null,
      },
    );
  }

  return readPurchaseOrder(client, purchaseId, { limit: Math.min(100, Math.max(25, lines.length)) });
}

async function saveRequisitionItems(client: CastClient, args: Args) {
  let requisitionId = typeof args.requisitionId === "string" ? args.requisitionId.trim() : "";
  const createName = typeof args.createRequisitionName === "string" ? args.createRequisitionName.trim() : "";
  const items = (args.items ?? []) as Array<{
    sectionName?: string | null;
    variantId?: string | null;
    description?: string | null;
    qtyRequested: number;
    estimatedUnitCostMinor?: number | null;
  }>;
  if (Boolean(requisitionId) === Boolean(createName)) {
    throw new Error("Supply either requisitionId or createRequisitionName.");
  }
  if (!items.length) throw new Error("Supply at least one requisition line.");

  if (createName) {
    const existing = await findRequisitions(client, { search: createName, limit: 100 });
    const activeExact = (existing.items as Array<{ id: string; match: string; status: string }>)
      .find((r) => r.match === "name" && r.status !== "cancelled");
    if (activeExact) {
      throw new Error(`Requisition "${createName}" already exists (${activeExact.id}, status=${activeExact.status}). Pass requisitionId instead.`);
    }
    const { createRequisition } = await client.graphql<{ createRequisition: { id: string } }>(
      "mutation CastCreateRequisition($name:String!) { createRequisition(name:$name) { id } }",
      { name: createName },
    );
    requisitionId = createRequisition.id;
  }

  const { requisition } = await client.graphql<{
    requisition: { id: string; sections: Array<{ id: string; name: string }> } | null;
  }>(
    "query CastRequisitionSections($id:ID!) { requisition(id:$id) { id sections { id name sortOrder } } }",
    { id: requisitionId },
  );
  if (!requisition) throw new Error(`Requisition ${requisitionId} was not found.`);

  const sectionByKey = new Map<string, string>();
  for (const sec of requisition.sections) {
    sectionByKey.set(normalizedName(sec.name), sec.id);
  }

  const createdItems: Row[] = [];
  for (const line of items) {
    let sectionId: string | null = null;
    const rawSec = line.sectionName?.trim() || "";
    if (rawSec) {
      const key = normalizedName(rawSec);
      let foundId = sectionByKey.get(key);
      if (!foundId) {
        const { createRequisitionSection } = await client.graphql<{ createRequisitionSection: { id: string; name: string } }>(
          "mutation CastCreateRequisitionSection($requisitionId:ID!,$name:String!) { createRequisitionSection(requisitionId:$requisitionId,name:$name) { id name } }",
          { requisitionId, name: rawSec },
        );
        foundId = createRequisitionSection.id;
        sectionByKey.set(key, foundId);
      }
      sectionId = foundId;
    }

    const { createRequisitionItem } = await client.graphql<{ createRequisitionItem: Row }>(
      `mutation CastCreateRequisitionItem($requisitionId:ID!,$sectionId:ID,$variantId:ID,$description:String,$qtyRequested:Float!,$estimatedUnitCostMinor:Float) {
        createRequisitionItem(requisitionId:$requisitionId,sectionId:$sectionId,variantId:$variantId,description:$description,qtyRequested:$qtyRequested,estimatedUnitCostMinor:$estimatedUnitCostMinor) {
          id requisitionId sectionId variantId description qtyRequested qtyOrdered estimatedUnitCostMinor sortOrder
        }
      }`,
      {
        requisitionId,
        sectionId,
        variantId: line.variantId ?? null,
        description: line.description ?? null,
        qtyRequested: line.qtyRequested,
        estimatedUnitCostMinor: line.estimatedUnitCostMinor ?? null,
      },
    );
    createdItems.push(createRequisitionItem);
  }

  return {
    requisition: await getRequisition(client, { id: requisitionId, limit: Math.min(100, Math.max(25, items.length)) }),
    addedCount: createdItems.length,
    addedItems: createdItems,
  };
}

export async function callTool(name: string, args: Args, client: CastClient): Promise<unknown> {
  switch (name) {
    case "find_vendors": {
      const vendors = await findVendors(client);
      return page(vendors.filter(row => matches(args.search, row.id, row.name)), args);
    }
    case "get_ap_aging": {
      const { apAgingReport } = await client.graphql<{ apAgingReport: Row }>(
        `query CastApAging($periodStart:String,$periodEnd:String) {
          apAgingReport(periodStart:$periodStart,periodEnd:$periodEnd) {
            asOf totalBalanceMinor
            rows { partyId partyName balanceMinor bucket0_30 bucket31_60 bucket61_90 bucket90plus }
          }
        }`,
        { periodStart: args.periodStart ?? null, periodEnd: args.periodEnd ?? null },
      );
      return apAgingReport;
    }
    case "get_vendor_ledger":
      return getVendorLedger(client, args);
    case "find_purchases": {
      const { purchases } = await client.graphql<{ purchases: Row[] }>(
        `query CastPurchases($status:PurchaseStatus,$vendorId:ID,$includeCancelled:Boolean) {
          purchases(status:$status,vendorId:$vendorId,includeCancelled:$includeCancelled) {
            id rfqId vendorId snapshotVendorName date sourceDocument memo status revision lastSentAt hasUnsentChanges paidAt paidAmountMinor totalInvoiceCost createdAt
          }
        }`,
        {
          status: args.status ?? null,
          vendorId: args.vendorId ?? null,
          includeCancelled: Boolean(args.includeCancelled),
        },
      );
      return page(purchases.filter(row => matches(args.search, row.id, row.sourceDocument, row.snapshotVendorName, row.memo, row.date)), args);
    }
    case "get_variant_stock": {
      const variantId = String(args.variantId).trim();
      if (!variantId) throw new Error("Supply a variant ID.");
      const { variantStock, variantStockMovements } = await client.graphql<{
        variantStock: Array<{ id: string; locationId: string | null; qty: number }>;
        variantStockMovements: Row[];
      }>(
        `query CastVariantStock($variantId:ID!,$movementsLimit:Int) {
          variantStock(variantId:$variantId) { id locationId qty }
          variantStockMovements(variantId:$variantId,limit:$movementsLimit) { id locationId type qtyDelta unitCost previousCost refType refId reason createdAt }
        }`,
        { variantId, movementsLimit: Number(args.movementsLimit ?? 15) },
      );
      const totalQty = variantStock.reduce((sum, row) => sum + row.qty, 0);
      return { variantId, totalQty, locations: variantStock, movements: variantStockMovements };
    }
    case "get_reorder_forecast": {
      const { reorderForecast } = await client.graphql<{ reorderForecast: Row[] }>(
        `query CastReorderForecast($windowDays:Int,$recentWindowDays:Int,$soonHorizonDays:Int) {
          reorderForecast(windowDays:$windowDays,recentWindowDays:$recentWindowDays,soonHorizonDays:$soonHorizonDays) {
            variantId productId productName sku currentQty velocityPerDay baselineVelocityPerDay recentVelocityPerDay velocityBasis daysOfCover leadTimeDays orderByDate status
          }
        }`,
        {
          windowDays: args.windowDays ?? null,
          recentWindowDays: args.recentWindowDays ?? null,
          soonHorizonDays: args.soonHorizonDays ?? null,
        },
      );
      const filtered = reorderForecast.filter(row =>
        (!args.status || row.status === args.status) &&
        matches(args.search, row.productName, row.sku, row.variantId),
      );
      return page(filtered, args);
    }
    case "get_variant_sales_report": {
      const { variantSalesReport } = await client.graphql<{ variantSalesReport: Row[] }>(
        `query CastVariantSales($periodStart:String!,$periodEnd:String!) {
          variantSalesReport(periodStart:$periodStart,periodEnd:$periodEnd) {
            variantId productName variantLabel sku qtySold revenueMinor costMinor
          }
        }`,
        { periodStart: args.periodStart, periodEnd: args.periodEnd },
      );
      return page(variantSalesReport.filter(row => matches(args.search, row.productName, row.variantLabel, row.sku, row.variantId)), args);
    }
    case "set_vendor_variant_code":
      return setVendorVariantCode(client, args);
    case "create_product_variant": {
      const { productId, ...variant } = args;
      const { addVariant } = await client.graphql<{ addVariant: Row }>(
        `mutation CastAddVariant($productId:ID!,$variant:VariantInput!) {
          addVariant(productId:$productId,variant:$variant) { id productId sku barcode label unit qtyDecimals priceMinor costMinor }
        }`,
        { productId, variant },
      );
      return addVariant;
    }
    case "save_purchase_order":
      return savePurchaseOrder(client, args);
    case "find_requisitions":
      return findRequisitions(client, args);
    case "get_requisition":
      return getRequisition(client, args);
    case "save_requisition_items":
      return saveRequisitionItems(client, args);
    case "adjust_variant_stock": {
      const variantId = String(args.variantId).trim();
      const qtyDelta = Number(args.qtyDelta);
      const reason = String(args.reason ?? "").trim();
      if (!variantId) throw new Error("Supply a variant ID.");
      if (!Number.isFinite(qtyDelta) || qtyDelta === 0) throw new Error("qtyDelta must be a non-zero number.");
      if (!reason) throw new Error("Supply an audit reason for the stock adjustment.");
      const locationId = args.locationId == null ? null : String(args.locationId).trim() || null;
      const { adjustStock } = await client.graphql<{ adjustStock: Row }>(
        `mutation CastAdjustStock($variantId:ID!,$locationId:ID,$qtyDelta:Float!,$reason:String) {
          adjustStock(variantId:$variantId,locationId:$locationId,qtyDelta:$qtyDelta,reason:$reason) {
            id variantId locationId type qtyDelta reason createdAt
          }
        }`,
        { variantId, locationId, qtyDelta, reason },
      );
      const { variantStock } = await client.graphql<{ variantStock: Array<{ id: string; locationId: string | null; qty: number }> }>(
        "query CastReadAdjustedStock($variantId:ID!) { variantStock(variantId:$variantId) { id locationId qty } }",
        { variantId },
      );
      return {
        movement: adjustStock,
        totalQty: variantStock.reduce((sum, row) => sum + row.qty, 0),
        locations: variantStock,
      };
    }
    case "list_order_dumps": {
      const rawStatus = typeof args.status === "string" ? args.status : "pending";
      const status = rawStatus === "all" ? null : rawStatus;
      const searchStr = typeof args.search === "string" && args.search.trim() ? args.search.trim() : null;
      const { orderDumps } = await client.graphql<{ orderDumps: Row[] }>(
        `query CastOrderDumps($status:OrderDumpStatus,$search:String,$limit:Int) {
          orderDumps(status:$status,search:$search,limit:$limit) { ${orderDumpFields} }
        }`,
        { status, search: searchStr, limit: 500 },
      );
      return page(orderDumps, args);
    }
    case "add_order_dumps": {
      const text = String(args.text ?? "").trim();
      if (!text) throw new Error("Supply at least one order dump line.");
      const { addOrderDumps } = await client.graphql<{ addOrderDumps: Row[] }>(
        `mutation CastAddOrderDumps($input:AddOrderDumpsInput!) {
          addOrderDumps(input:$input) { ${orderDumpFields} }
        }`,
        { input: { text, source: "cast" } },
      );
      return { addedCount: addOrderDumps.length, items: addOrderDumps };
    }
    case "check_order_dump_variants": {
      const items = (args.items ?? []) as Array<{ variantId: string; capturedAt?: string | null }>;
      if (!items.length) throw new Error("Supply at least one variant check item.");
      const { orderDumpVariantChecks } = await client.graphql<{ orderDumpVariantChecks: Row[] }>(
        `query CastOrderDumpVariantChecks($items:[OrderDumpVariantCheckInput!]!) {
          orderDumpVariantChecks(items:$items) {
            variantId capturedAt productId productName variantLabel sku primaryVendorId primaryVendorName
            totalQty preferredLocationId preferredLocationName
            locations { locationId locationName qty }
            movementsSinceCaptureCount netQtyDeltaSinceCapture
            movementsSinceCapture { type qtyDelta locationId reason createdAt }
            safeAutoAdjust safeAutoAdjustLocationId stockCalibrationHoldReason
            openRequisitions { requisitionId requisitionName status requisitionItemId qtyRequested qtyOrdered remainingQty }
            activeRfqs { rfqId rfqNumber status vendorId vendorName rfqItemId qtyRequested }
            openPurchases { purchaseId sourceDocument vendorId vendorName date qtyOrdered qtyDelivered remainingQty }
            recentDeliveries { deliveryId purchaseId vendorName qtyReceived deliveredAt afterCapture }
          }
        }`,
        { items },
      );
      return { items: orderDumpVariantChecks };
    }
    case "update_order_dumps": {
      if (args.edit) {
        const edit = args.edit as { id: string; rawText?: string; status?: string; resolutionNote?: string | null };
        const variables: Record<string, unknown> = { id: edit.id };
        if (edit.rawText !== undefined) variables.rawText = edit.rawText;
        if (edit.status !== undefined) variables.status = edit.status;
        if (edit.resolutionNote !== undefined) variables.resolutionNote = edit.resolutionNote;
        const { updateOrderDump } = await client.graphql<{ updateOrderDump: Row }>(
          `mutation CastUpdateOrderDump($id:ID!,$rawText:String,$status:OrderDumpStatus,$resolutionNote:String) {
            updateOrderDump(id:$id,rawText:$rawText,status:$status,resolutionNote:$resolutionNote) { ${orderDumpFields} }
          }`,
          variables,
        );
        return updateOrderDump;
      }
      const resolutions = (args.resolutions ?? []) as Row[];
      if (!resolutions.length) throw new Error("Supply edit or resolutions.");
      const { resolveOrderDumps } = await client.graphql<{ resolveOrderDumps: Row[] }>(
        `mutation CastResolveOrderDumps($resolutions:[ResolveOrderDumpInput!]!) {
          resolveOrderDumps(resolutions:$resolutions) { ${orderDumpFields} }
        }`,
        { resolutions },
      );
      return { resolvedCount: resolveOrderDumps.length, items: resolveOrderDumps };
    }
    case "get_purchase_order":
      return readPurchaseOrder(client, String(args.id), args);
    case "find_purchase_variants":
      return findPurchaseVariants(client, args);
    case "find_vendor_catalog_items":
      return findVendorCatalogItems(client, args);
    case "save_vendor_catalog_items":
      return saveVendorCatalogItems(client, args);
    case "link_vendor_catalog_item":
      return linkVendorCatalogItem(client, args);
    case "get_purchasing_guidance":
      return purchasingGuidance(client, args.variantIds as string[], args.vendorId);
    case "list_reorder_suggestions": {
      const { reorderSuggestions } = await client.graphql<{ reorderSuggestions: Row[] }>(`query CastReorders {reorderSuggestions(status:open){
        id variantId vendorId vendorName sku variantLabel productName currentStock reorderPoint suggestedQty generatedAt }}`);
      const paged = page(reorderSuggestions.filter(row => (!args.vendorId || row.vendorId === args.vendorId) &&
        matches(args.search, row.vendorName, row.productName, row.sku, row.variantLabel)), args);
      try {
        const guidance = await purchasingGuidance(client, paged.items.map(row => row.variantId), args.vendorId);
        return { ...paged, purchasingGuidance: guidance.flatMap(match => {
          const variantIds = match.variantIds.filter(id => paged.items.some(row => row.variantId === id &&
            (!row.vendorId || !match.guidance.vendorId || row.vendorId === match.guidance.vendorId)));
          return variantIds.length ? [{ ...match, variantIds }] : [];
        }) };
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("Missing permission:")) throw error;
        return { ...paged, purchasingGuidanceUnavailable: error.message };
      }
    }
    case "draft_rfq": {
      const { draftRfqWithAgent } = await client.graphql<{ draftRfqWithAgent: RfqDraft }>(`mutation CastDraft($input:AiRfqDraftInput!){
        draftRfqWithAgent(input:$input){memo warnings lines {sourceKind sourceId variantId description quantity}}}`, { input: args });
      return {
        ...draftRfqWithAgent,
        lines: draftRfqWithAgent.lines.map(({ sourceId, variantId: _variantId, ...line }) => sourceId ? { ...line, sourceId } : line),
        purchasingGuidance: await purchasingGuidance(client, draftRfqWithAgent.lines.map(line => line.variantId)),
      };
    }
    case "save_rfq_draft": {
      const { saveAiRfq } = await client.graphql<{ saveAiRfq: Row }>(`mutation CastSave($input:AiRfqSaveInput!){saveAiRfq(input:$input){${rfqHeader}}}`, { input: args });
      return saveAiRfq;
    }
    case "find_rfqs": {
      const rfqs = await findRfqs(client);
      return page(rfqs.filter(row => (!args.vendorId || row.vendorId === args.vendorId) && matches(args.search, row.rfqNumber, row.snapshotVendorName, row.id)), args);
    }
    case "get_rfq": {
      if (Boolean(args.id) === Boolean(args.rfqNumber)) throw new Error("Supply exactly one RFQ ID or number.");
      const id = args.id ?? (await findRfqs(client)).find(row => String(row.rfqNumber).toLowerCase() === String(args.rfqNumber).trim().toLowerCase())?.id;
      if (!id) return null;
      const { rfqSnapshot } = await client.graphql<{ rfqSnapshot: RfqSnapshot | null }>(
        `query CastRfq($id:ID!){rfqSnapshot(id:$id){${rfqSnapshotFields}}}`, { id });
      if (!rfqSnapshot) return null;
      const output = rfqOutput(rfqSnapshot, args);
      return { ...output, purchasingGuidance: await purchasingGuidance(client, output.items.items.map(item => item.variantId), rfqSnapshot.rfq.vendorId) };
    }
    case "edit_rfq_draft": {
      const { offset, limit, ...input } = args;
      const { editRfqDraft } = await client.graphql<{ editRfqDraft: RfqSnapshot }>(
        `mutation CastEditRfq($input:RfqDraftEdit!){editRfqDraft(input:$input){${rfqSnapshotFields}}}`, { input });
      return rfqOutput(editRfqDraft, { offset, limit });
    }
    case "delete_rfq_draft": {
      const id = String(args.id).trim();
      if (!id) throw new Error("Supply an RFQ ID.");
      const { deleteRfq } = await client.graphql<{ deleteRfq: boolean }>(
        "mutation CastDeleteRfqDraft($id:ID!) { deleteRfq(id:$id,draftOnly:true) }",
        { id },
      );
      return { id, deleted: deleteRfq };
    }
    case "get_invoice_review":
      return readInvoice(client, args);
    case "correct_invoice_review":
      return correctInvoice(client, args);
    case "approve_invoice_review":
      return approveInvoice(client, args);
    case "review_invoice": {
      const files = (args.files ?? []) as string[];
      const text = String(args.text ?? "").trim();
      if (!files.length && !text) throw new Error("Attach a staged invoice file or paste the vendor's message.");
      if (args.append && !args.revision) throw new Error("Appending sources requires the saved invoice revision.");
      let remaining = MAX_FILE_BYTES - Buffer.byteLength(text);
      const form = new FormData();
      form.set("rfqId", String(args.rfqId));
      if (text) form.set("text", text);
      if (args.format) form.set("format", String(args.format));
      if (args.revision != null) form.set("replaceRevision", String(args.revision));
      if (args.append) form.set("append", "true");
      for (const name of files) {
        const file = await stagedFile(name, invoiceFileTypes, remaining);
        remaining -= file.size;
        form.append("file", file);
      }
      const result = await client.upload<{ rfqId: string | null; purchaseId: string | null; reviewId: string; reused: boolean }>("/invoice-memory", form);
      const target = result.rfqId ? { rfqId: result.rfqId } : { purchaseId: result.purchaseId };
      return { ...result, review: await readInvoice(client, target) };
    }
    case "start_pricelist_review": {
      const form = new FormData();
      form.set("task", "true");
      form.set("vendorId", String(args.vendorId));
      form.set("file", await stagedFile(String(args.file), catalogFileTypes, MAX_FILE_BYTES));
      if (args.instruction) form.set("instruction", String(args.instruction));
      const { importId } = await client.upload<{ importId: string }>("/catalog-imports", form);
      return getTask(client, importId, {});
    }
    case "find_pricelist_reviews": {
      const { catalogTasks } = await client.graphql<{ catalogTasks: Row[] }>(`query CastPricelists {catalogTasks{${taskHeader}}}`);
      return page(catalogTasks.filter(row => (!args.vendorId || row.vendorId === args.vendorId) && matches(args.search, row.fileName, row.vendorName, row.id)), args);
    }
    case "get_pricelist_review":
      return getTask(client, args.id, args);
    case "message_pricelist_review": {
      const message = String(args.message).trim();
      if (/^approve\b/i.test(message)) throw new Error("Use approve_pricelist_review after the owner approves the revision shown in chat.");
      return messagePricelist(client, args.id, args.revision, message);
    }
    case "approve_pricelist_review":
      return messagePricelist(client, args.id, args.revision, "Approve");
    default: throw new Error("Unknown Cast tool: " + name);
  }
}
