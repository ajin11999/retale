import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { CastClient } from "./client.ts";
import { approveStockCount, approveTransfer, findInventoryLocations, previewTransfer, searchInventory } from "./inventory.ts";

type Args = Record<string, unknown>;
type Schema = Record<string, unknown>;
type Row = Record<string, unknown>;
type DraftLine = { sourceKind: string; sourceId: string | null; description: string; quantity: number | null };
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
const paging = { offset: { type: "integer", minimum: 0 }, limit: { type: "integer", minimum: 1, maximum: 100 } };
const pathInput = string(4096, "Path in the owner's Cast attachments directory. Relative paths start there.");
const rfqLine = object({
  sourceKind: { type: "string", enum: ["notes", "reorder", "requisition"] },
  sourceId: id, description: string(300), quantity: { type: "integer", minimum: 1, maximum: 1_000_000_000 },
}, ["sourceKind", "description", "quantity"]);
const locationPath = { ...array(string(200), 16), minItems: 1, description: "Exact, case-sensitive names from the root to the location, e.g. [\"Warehouse\", \"Rack 1\"]." };
const transferLine = object({
  productId: id, variantId: id, sourcePath: locationPath,
  quantity: { type: "integer", minimum: 1, maximum: 2147483647, description: "Omit to move all positive on-hand at this named location." },
}, ["productId", "variantId", "sourcePath"]);
const countLine = object({
  variantId: id, expectedQty: { type: "integer" }, countedQty: { type: "integer", minimum: 0 },
}, ["variantId", "expectedQty", "countedQty"]);
const approved = { const: true };

export const tools = [
  { name: "search_inventory", description: "Search active products by name and see exact variant IDs, category paths, and signed stock balances at every location, including unlocated. Use category and product identity to distinguish tires from repair supplies.", inputSchema: object({ search, categoryId: id, ...paging }, ["search"]) },
  { name: "find_inventory_locations", description: "Find Retale locations by their full path, including empty locations. Use the returned path segments for exact inventory actions.", inputSchema: object({ search, ...paging }) },
  { name: "preview_stock_transfer", description: "Preview selected variants moving from exact named source paths to one exact destination. Shows source quantities, negative and unlocated balances, existing destination stock, and totals. Makes no writes. Show the preview in chat and get explicit approval.", inputSchema: object({ destinationPath: locationPath, lines: { ...array(transferLine, 50), minItems: 1 } }, ["destinationPath", "lines"]) },
  { name: "approve_stock_transfer", description: "Only after explicit approval in chat, draft, dispatch, and receive the exact reviewed transfer. Use the original review token unchanged for retries. Returns the transfer ID and observed stock at and outside the destination.", inputSchema: object({ reviewToken: string(300000), approved }, ["reviewToken", "approved"]) },
  { name: "approve_stock_count", description: "Only after explicit approval in chat, reconcile counted quantities at an exact path (null for unlocated). Each expectedQty must be the reviewed on-hand; a mismatch rejects the entire count.", inputSchema: object({ locationPath: nullable(locationPath), reason: string(500), lines: { ...array(countLine, 50), minItems: 1 }, approved }, ["locationPath", "reason", "lines", "approved"]) },
  { name: "find_vendors", description: "Find active Retale vendors by name or ID.", inputSchema: object({ search, ...paging }) },
  { name: "list_reorder_suggestions", description: "Read existing open reorder suggestions, optionally for one vendor. Includes the stock snapshot and scan date.", inputSchema: object({ vendorId: id, search, ...paging }) },
  { name: "draft_rfq", description: "Preview a request for quotation from notes or selected source IDs with Retale's configured model. Supply at least one input. Preview does not send or save an RFQ.", inputSchema: object({ notes: string(20000), requisitionItemIds: array(id, 250), reorderSuggestionIds: array(id, 250) }) },
  { name: "save_rfq_draft", description: "Create one unsent, editable RFQ from reviewed lines. Use its returned number to resume from another chat. For reorder/requisition rows include sourceId. If a save outcome is uncertain, look up the draft before retrying.", inputSchema: object({ vendorId: id, memo: string(3000), lines: { ...array(rfqLine, 250), minItems: 1 } }, ["lines"]) },
  { name: "find_rfqs", description: "Find saved RFQs by number or vendor name and read their status.", inputSchema: object({ search, vendorId: id, ...paging }) },
  { name: "get_rfq", description: "Reopen one saved RFQ by exact rfqNumber or id and read its items. Supply exactly one identifier.", inputSchema: object({ id, rfqNumber: id, ...paging }) },
  { name: "review_invoice", description: "Extract an invoice into an RFQ's saved draft review. Supply vendor chat text, staged PDF/image files, or both. To add sources to an existing review, pass its revision and append=true. This does not create a PO.", inputSchema: object({ rfqId: id, text: string(50000), files: array(pathInput, 10), format: string(100), revision: { ...revision, minimum: 1 }, append: { type: "boolean" } }, ["rfqId"]) },
  { name: "get_invoice_review", description: "Read a saved invoice review by RFQ ID or purchase ID. Show the reviewed rows, totals, and warnings in chat. Row 1 starts at offset 0.", inputSchema: { ...object({ ...invoiceTarget.properties, ...paging }), oneOf: invoiceTarget.oneOf } },
  { name: "correct_invoice_review", description: "Save corrections to the specified invoice revision. Supply only the changed header fields or line fields, keyed by 1-based row number. Show the new revision in chat for approval.", inputSchema: { ...object({ ...invoiceTarget.properties, revision: savedRevision, header: invoiceHeader, rows: array(invoiceLineEdit, 500) }, ["revision"]), oneOf: invoiceTarget.oneOf } },
  { name: "approve_invoice_review", description: "Approve the exact invoice revision the owner explicitly approved in this chat. An RFQ creates a draft PO; a purchase adds the reviewed lines to its draft. For an RFQ, pass the comparison token from the review you showed. Set acknowledgeWarnings only if the owner explicitly accepts the displayed warnings.", inputSchema: { ...object({ ...invoiceTarget.properties, revision: savedRevision, comparisonToken: string(128), acknowledgeWarnings: bool }, ["revision", "acknowledgeWarnings"]), oneOf: invoiceTarget.oneOf } },
  { name: "start_pricelist_review", description: "Upload original staged XLS/XLSX, CSV/TXT, PDF, or image bytes to Retale for a versioned review. Include an optional opening instruction. Returns a persistent task ID.", inputSchema: object({ vendorId: id, file: pathInput, instruction: string(2000) }, ["vendorId", "file"]) },
  { name: "find_pricelist_reviews", description: "Find saved pricelist tasks by filename, vendor, or task ID.", inputSchema: object({ search, vendorId: id, ...paging }) },
  { name: "get_pricelist_review", description: "Read a saved pricelist review. Omit revision for latest or pass a saved revision number. Search rows by product, code or source cell.", inputSchema: object({ id, revision: { ...revision, minimum: 1 }, search, ...paging }, ["id"]) },
  { name: "message_pricelist_review", description: "Ask about a saved review or correct its draft using its current revision, e.g. 'Which cell did the price come from?' or 'Use ON FAKTUR'. Show any revised prices in chat.", inputSchema: object({ id, revision, message: string(2000) }, ["id", "revision", "message"]) },
  { name: "approve_pricelist_review", description: "Apply selected prices from a saved review revision only after the owner explicitly approves the proposed changes shown in this chat. Unresolved rows remain held.", inputSchema: object({ id, revision: savedRevision }, ["id", "revision"]) },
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

export async function callTool(name: string, args: Args, client: CastClient): Promise<unknown> {
  switch (name) {
    case "search_inventory":
      return searchInventory(client, args as Parameters<typeof searchInventory>[1]);
    case "find_inventory_locations":
      return findInventoryLocations(client, args);
    case "preview_stock_transfer":
      return previewTransfer(client, args as Parameters<typeof previewTransfer>[1]);
    case "approve_stock_transfer":
      return approveTransfer(client, String(args.reviewToken));
    case "approve_stock_count":
      return approveStockCount(client, args as Parameters<typeof approveStockCount>[1]);
    case "find_vendors": {
      const vendors = await findVendors(client);
      return page(vendors.filter(row => matches(args.search, row.id, row.name)), args);
    }
    case "list_reorder_suggestions": {
      const { reorderSuggestions } = await client.graphql<{ reorderSuggestions: Row[] }>(`query CastReorders {reorderSuggestions(status:open){
        id vendorId vendorName sku variantLabel productName currentStock reorderPoint suggestedQty generatedAt }}`);
      return page(reorderSuggestions.filter(row => (!args.vendorId || row.vendorId === args.vendorId) &&
        matches(args.search, row.vendorName, row.productName, row.sku, row.variantLabel)), args);
    }
    case "draft_rfq": {
      const { draftRfqWithAgent } = await client.graphql<{ draftRfqWithAgent: RfqDraft }>(`mutation CastDraft($input:AiRfqDraftInput!){
        draftRfqWithAgent(input:$input){memo warnings lines {sourceKind sourceId description quantity}}}`, { input: args });
      return {
        ...draftRfqWithAgent,
        lines: draftRfqWithAgent.lines.map(({ sourceId, ...line }) => sourceId ? { ...line, sourceId } : line),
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
      const { rfq } = await client.graphql<{ rfq: (Row & { items: Row[] }) | null }>(`query CastRfq($id:ID!){rfq(id:$id){
        ${rfqHeader} purchaseId hasInvoiceReview memo items {id description qtyRequested reorderSuggestionId requisitionItemId variantId}}}`, { id });
      return rfq && { ...rfq, items: page(rfq.items, args) };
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
