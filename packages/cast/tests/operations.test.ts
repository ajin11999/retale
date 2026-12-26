import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CastClient } from "../client.ts";
import { invoke } from "../index.ts";
import { callTool, tools } from "../operations.ts";

const apiRequire = createRequire(new URL("../../api/package.json", import.meta.url));
const { buildSchema, parse, validate, getVariableValues } = apiRequire("graphql");
const schema = buildSchema(await Bun.file(new URL("../../console/schema.graphql", import.meta.url)).text());
const task = {
  id: "review-a", revision: 2,
  rows: [{ vendorCode: "PART-1", source: { sheet: "Parts", priceCell: "E2", row: 2 } }],
  events: [{ message: "Parts!E2" }],
};
const invoice = { id: "invoice-a", revision: 2, comparisonToken: "reviewed-token", applied: false, draft: {
  number: "SYN-12", date: null, vendorName: null, printedTotalMinor: null, adjustmentsMinor: null,
  lines: [{ supplierCode: "A", description: "Clip", candidates: ["variant"], acknowledgedUnmapped: false }],
}, warnings: [] };
const number = "RFQ-SYN-12";
const rfq = { id: "rfq-a", rfqNumber: number, items: [] };
const editToken = "a".repeat(64);
let workspace: string;
const previous = process.env.RETALE_CAST_ATTACHMENTS_DIR;
beforeAll(async () => {
  workspace = await mkdtemp(join(tmpdir(), "cast-ops-"));
  process.env.RETALE_CAST_ATTACHMENTS_DIR = join(workspace, "attachments");
  await mkdir(process.env.RETALE_CAST_ATTACHMENTS_DIR);
  for (const name of ["catalog.xlsx", "a.pdf", "b.png"]) {
    await writeFile(join(process.env.RETALE_CAST_ATTACHMENTS_DIR, name), "synthetic bytes: " + name);
  }
  await writeFile(join(workspace, "outside.pdf"), "synthetic outside fixture");
  await symlink(join(workspace, "outside.pdf"), join(process.env.RETALE_CAST_ATTACHMENTS_DIR, "linked.pdf"));
});
afterAll(async () => {
  if (previous === undefined) delete process.env.RETALE_CAST_ATTACHMENTS_DIR;
  else process.env.RETALE_CAST_ATTACHMENTS_DIR = previous;
  await rm(workspace, { recursive: true, force: true });
});

function mockClient(
  query: (name: string, variables: Record<string, unknown>, operation: string) => unknown,
  upload: (path: string, form: FormData) => unknown = () => { throw new Error("Unexpected upload"); },
): CastClient {
  return {
    origin: "http://127.0.0.1:13000",
    async graphql<T>(source: string, variables = {}) {
      const document = parse(source);
      expect(validate(schema, document).map((e: Error) => e.message)).toEqual([]);
      const operation = document.definitions[0];
      const { errors } = getVariableValues(schema, operation.variableDefinitions, variables);
      expect(errors?.map((e: Error) => e.message) ?? []).toEqual([]);
      return query(operation.name.value, variables, operation.operation) as T;
    },
    async upload<T>(path: string, data: FormData) { return await upload(path, data) as T; },
  };
}

test("Retale queries and mutations use the API's schema and keep saved records portable", async () => {
  const calls = new Set<string>();
  const results: Record<string, unknown> = {
    CastVendors: { vendors: [{ id: "vendor-a", name: "Synthetic" }] },
    CastReorders: { reorderSuggestions: [] },
    CastDraft: { draftRfqWithAgent: { memo: "Please quote", warnings: [], lines: [{ sourceKind: "notes", sourceId: null, description: "Clip", quantity: 2 }] } },
    CastSave: { saveAiRfq: rfq },
    CastRfqs: { rfqs: [{ ...rfq, id: "other", rfqNumber: number + "3" }, rfq] },
    CastRfq: { rfqSnapshot: { editToken, rfq } },
    CastInvoice: { review: invoice },
    CastPricelists: { catalogTasks: [{ id: "review-a" }] },
    CastReview: { catalogTask: task },
    CastRevision: { catalogTaskRevision: { rows: task.rows, warnings: [] } },
    CastReply: { sendCatalogTaskMessage: task },
  };
  const client = mockClient((name, variables) => {
    if (name === "CastRfq") expect(variables.id).toBe(rfq.id);
    expect(name in results).toBe(true);
    calls.add(name);
    return results[name];
  });
  await callTool("find_vendors", { search: "synthetic" }, client);
  await callTool("list_reorder_suggestions", { vendorId: "vendor-a" }, client);
  const draft = await callTool("draft_rfq", { notes: "Two clips" }, client) as { lines: unknown[]; memo: string };
  await callTool("save_rfq_draft", { lines: draft.lines, memo: draft.memo, vendorId: "vendor-a" }, client);
  await callTool("find_rfqs", { search: number }, client);
  const result = await callTool("get_rfq", { rfqNumber: number.toLowerCase() }, client);
  expect(result).toMatchObject({ id: rfq.id });
  expect(await callTool("get_rfq", { rfqNumber: "RFQ-SY" }, client)).toBeNull();
  for (const target of [{ rfqId: rfq.id }, { purchaseId: "purchase-a" }]) {
    const saved = await invoke("get_invoice_review", target, client);
    expect(saved).toMatchObject({ id: invoice.id, revision: invoice.revision, draft: { lines: { items: [{ row: 1, supplierCode: "A" }] } } });
    expect(saved).not.toHaveProperty("reviewPath");
  }
  await callTool("find_pricelist_reviews", { search: "review-a" }, client);
  const current = await callTool("get_pricelist_review", { id: task.id, search: "parts!e2" }, client);
  expect(current).toMatchObject({ rows: { total: 1, items: task.rows } });
  expect(current).not.toHaveProperty("reviewPath");
  const prior = await callTool("get_pricelist_review", { id: task.id, revision: 1 }, client);
  expect(prior).toMatchObject({ revision: 1, rows: { total: 1 } });
  await callTool("message_pricelist_review", { id: task.id, revision: 2, message: "Use ON FAKTUR" }, client);
  expect(calls).toEqual(new Set(Object.keys(results)));
});

test("uses the exact snapshot token for draft edits and returns the saved sections and provenance", async () => {
  const line = { id: "line-a", sectionId: "section-a", requisitionItemId: "req-item-a", variantId: "variant-a", qtyRequested: 4, targetUnitCostMinor: 24.21 };
  const savedRfq = { ...rfq, status: "draft", sections: [{ id: "section-a", name: "Brand" }], items: [line] };
  const nextToken = "b".repeat(64);
  const changes = { id: rfq.id, editToken, lines: [{ id: line.id, sectionName: "Brand", qtyRequested: 4, targetUnitCostMinor: 24.21 }] };
  const clearEstimate = { id: rfq.id, editToken, lines: [{ id: line.id, targetUnitCostMinor: null }] };
  const client = mockClient((name, variables) => {
    if (name === "CastRfq") return { rfqSnapshot: { editToken, rfq: savedRfq } };
    if (name === "CastPurchasingGuidance") return { purchasingGuidanceForVariants: [] };
    expect(name).toBe("CastEditRfq");
    const input = variables.input as { lines?: Array<{ targetUnitCostMinor?: number | null }> };
    if (input.lines?.[0]?.targetUnitCostMinor === null) {
      expect(variables).toEqual({ input: clearEstimate });
      return { editRfqDraft: { editToken: nextToken, rfq: { ...savedRfq, items: [{ ...line, targetUnitCostMinor: 0 }] } } };
    }
    expect(variables).toEqual({ input: changes });
    return { editRfqDraft: { editToken: nextToken, rfq: savedRfq } };
  });
  expect(await invoke("get_rfq", { id: rfq.id }, client)).toMatchObject({ status: "draft", editToken });
  expect(await invoke("edit_rfq_draft", { ...changes, limit: 1 }, client)).toMatchObject({
    status: "draft", editToken: nextToken, sections: savedRfq.sections, items: { total: 1, items: [line] },
  });
  expect(await invoke("edit_rfq_draft", clearEstimate, client)).toMatchObject({
    items: { items: [{ id: line.id, targetUnitCostMinor: 0 }] },
  });
  await expect(invoke("edit_rfq_draft", { ...changes, status: "sent" }, client)).rejects.toThrow();
  await expect(invoke("edit_rfq_draft", {
    ...changes, lines: [{ id: line.id, quotedUnitCostMinor: 100 }],
  }, client)).rejects.toThrow();
  await expect(invoke("edit_rfq_draft", {
    ...changes, lines: [{ id: line.id, targetUnitCostMinor: -1 }],
  }, client)).rejects.toThrow("Invalid input");
});

test("save_rfq_draft passes optional targetUnitCostMinor and rejects negative or quoted prices", async () => {
  const savedInputs: unknown[] = [];
  const client = mockClient((name, variables) => {
    expect(name).toBe("CastSave");
    savedInputs.push(variables.input);
    return { saveAiRfq: rfq };
  });
  await invoke("save_rfq_draft", {
    vendorId: "vendor-a",
    lines: [
      { sourceKind: "notes", description: "Clip", quantity: 2, targetUnitCostMinor: 15000 },
      { sourceKind: "notes", description: "Unpriced bolt", quantity: 5, targetUnitCostMinor: null },
      { sourceKind: "requisition", sourceId: "req-1", description: "Chain", quantity: 1, targetUnitCostMinor: 0 },
    ],
  }, client);
  expect(savedInputs).toEqual([{
    vendorId: "vendor-a",
    lines: [
      { sourceKind: "notes", description: "Clip", quantity: 2, targetUnitCostMinor: 15000 },
      { sourceKind: "notes", description: "Unpriced bolt", quantity: 5, targetUnitCostMinor: null },
      { sourceKind: "requisition", sourceId: "req-1", description: "Chain", quantity: 1, targetUnitCostMinor: 0 },
    ],
  }]);
  await expect(invoke("save_rfq_draft", {
    lines: [{ sourceKind: "notes", description: "Clip", quantity: 2, targetUnitCostMinor: -0.01 }],
  }, client)).rejects.toThrow("Invalid input");
  await expect(invoke("save_rfq_draft", {
    lines: [{ sourceKind: "notes", description: "Clip", quantity: 2, quotedUnitCostMinor: 15000 }],
  }, client)).rejects.toThrow("Invalid input");
});

test("vendor catalog lookup queries applied pricelist items and filters by code, variant, and paging", async () => {
  const catalogRows = [
    { id: "cat-1", vendorId: "vendor-a", vendorCode: "NGK-02", name: "NGK Spark Plug Cap", unitText: "pcs", priceMinor: 24500, isActive: true, mappedVariantId: "cap-a", isStale: false },
    { id: "cat-2", vendorId: "vendor-a", vendorCode: "NGK-020", name: "NGK Spark Plug Boot", unitText: "pcs", priceMinor: 19000, isActive: true, mappedVariantId: "cap-b", isStale: true },
    { id: "cat-3", vendorId: "vendor-a", vendorCode: "", name: "Unmapped Seal", unitText: "dus", priceMinor: 120000, isActive: true, mappedVariantId: null, isStale: false },
  ];
  const queries: Array<Record<string, unknown>> = [];
  const client = mockClient((name, variables, operation) => {
    expect(operation).toBe("query");
    expect(name).toBe("CastVendorCatalogItems");
    queries.push(variables);
    return { catalogItems: catalogRows };
  });
  expect(await invoke("find_vendor_catalog_items", { vendorId: "vendor-a", limit: 2 }, client)).toEqual({
    total: 3, offset: 0, nextOffset: 2, items: catalogRows.slice(0, 2),
  });
  expect(await invoke("find_vendor_catalog_items", { vendorId: "vendor-a", vendorCode: " ngk-02 " }, client)).toEqual({
    total: 1, offset: 0, nextOffset: null, items: [catalogRows[0]],
  });
  expect(await invoke("find_vendor_catalog_items", { vendorId: "vendor-a", variantId: "cap-b", search: "NGK", includeArchived: true }, client)).toEqual({
    total: 1, offset: 0, nextOffset: null, items: [catalogRows[1]],
  });
  expect(queries).toEqual([
    { vendorId: "vendor-a", search: null, includeArchived: false },
    { vendorId: "vendor-a", search: null, includeArchived: false },
    { vendorId: "vendor-a", search: "NGK", includeArchived: true },
  ]);
  await expect(invoke("find_vendor_catalog_items", { vendorId: "vendor-a", vendorCode: "   " }, client)).rejects.toThrow("vendor part number");
});

test("save_vendor_catalog_items and link_vendor_catalog_item write approved catalog changes directly without server AI", async () => {
  const calls: Array<{ name: string; variables: Record<string, unknown> }> = [];
  const sampleItem = {
    id: "cat-1", vendorId: "vendor-a", vendorCode: "JB-01", name: "JB Veloz Matic 10W30",
    unitText: "botol 800ML (dus 12)", priceMinor: 63067, moq: 12, leadTimeDays: null,
    validFrom: "2026-12-20", validTo: null, isActive: true, mappedVariantId: null,
    note: "Promo: Free 2 JBF", lastSeenAt: "2026-12-20T00:00:00.000Z", archivedAt: null,
    updatedAt: "2026-12-20T00:00:00.000Z", isStale: false,
  };
  const client = mockClient((name, variables, operation) => {
    calls.push({ name, variables });
    if (name === "CastVerifyVendorCatalogItems") {
      expect(operation).toBe("query");
      return { catalogItems: [{ id: "cat-1" }, { id: "cat-2" }] };
    }
    expect(operation).toBe("mutation");
    if (name === "CastCreateCatalogItem") return { createCatalogItem: { ...sampleItem, id: "cat-new", name: String(variables.name) } };
    if (name === "CastUpdateCatalogItem") return { updateCatalogItem: { ...sampleItem, note: String(variables.note) } };
    if (name === "CastSetCatalogItemArchived") return { setCatalogItemArchived: { ...sampleItem, id: String(variables.id), archivedAt: "2026-12-20T00:00:00.000Z" } };
    if (name === "CastLinkCatalogItem") return { linkCatalogItem: { ...sampleItem, mappedVariantId: String(variables.variantId) } };
    if (name === "CastUnlinkCatalogItem") return { unlinkCatalogItem: { ...sampleItem, mappedVariantId: null } };
    throw new Error(`Unexpected operation: ${name}`);
  });

  const saved = await invoke("save_vendor_catalog_items", {
    vendorId: "vendor-a",
    creates: [{ name: "JB Garde 15W50", priceMinor: 56033, unitText: "botol 800ML (dus 12)", moq: 12, validFrom: "2026-12-20", note: "Poin" }],
    updates: [{ id: "cat-1", note: "Promo: Free 2 JBF" }],
    archives: [{ id: "cat-2", archived: true }],
  }, client);
  expect(saved).toMatchObject({
    vendorId: "vendor-a",
    counts: { created: 1, updated: 1, archived: 1 },
    created: [{ id: "cat-new", name: "JB Garde 15W50" }],
    updated: [{ id: "cat-1", note: "Promo: Free 2 JBF" }],
    archived: [{ id: "cat-2", archivedAt: "2026-12-20T00:00:00.000Z" }],
  });

  // Cross-vendor guard rejects updates/archives targeting items not owned by vendorId before any write.
  await expect(invoke("save_vendor_catalog_items", {
    vendorId: "vendor-a",
    updates: [{ id: "cat-other-vendor", priceMinor: 1000 }],
  }, client)).rejects.toThrow("not found under vendor vendor-a");

  // Validation rejects empty batches and negative prices.
  await expect(invoke("save_vendor_catalog_items", { vendorId: "vendor-a" }, client)).rejects.toThrow("at least one");
  await expect(invoke("save_vendor_catalog_items", {
    vendorId: "vendor-a",
    creates: [{ name: "Bad", priceMinor: -1 }],
  }, client)).rejects.toThrow("Invalid input");

  // Link and unlink catalog items cleanly.
  expect(await invoke("link_vendor_catalog_item", { id: "cat-1", variantId: "var-1" }, client))
    .toMatchObject({ id: "cat-1", mappedVariantId: "var-1" });
  expect(await invoke("link_vendor_catalog_item", { id: "cat-1", variantId: null }, client))
    .toMatchObject({ id: "cat-1", mappedVariantId: null });
  expect(calls.map((c) => c.name)).toContain("CastCreateCatalogItem");
});

test("uploads original staged bytes for workbook and multiple invoice files with vendor text", async () => {
  const client = mockClient((name) => name === "CastReview" ? { catalogTask: task } : { review: invoice },
    async (path, form) => {
      const files = form.getAll("file") as File[];
      for (const file of files) expect(await file.text()).toEqual("synthetic bytes: " + file.name);
      if (path === "/catalog-imports") {
        expect(form.get("task")).toBe("true");
        expect(form.get("instruction")).toBe("Use ON FAKTUR");
        expect(files.map(f => f.name)).toEqual(["catalog.xlsx"]);
        return { importId: task.id };
      }
      expect(path).toBe("/invoice-memory");
      expect(files.map(f => f.name)).toEqual(["a.pdf", "b.png"]);
      expect(form.get("text")).toBe("Vendor message");
      expect(form.get("rfqId")).toBe(rfq.id);
      return { rfqId: rfq.id, reviewId: "saved-invoice", reused: false };
    });
  expect(await callTool("start_pricelist_review", { vendorId: "vendor-a", file: "catalog.xlsx", instruction: "Use ON FAKTUR" }, client)).toMatchObject({ id: task.id });
  expect(await callTool("review_invoice", { rfqId: rfq.id, files: ["a.pdf", "b.png"], text: "Vendor message" }, client)).toMatchObject({ reviewId: "saved-invoice" });
});

test("keeps the approval mutation out of free-form corrections and rejects files outside the staging root", async () => {
  const client = mockClient(() => { throw new Error("Unexpected query"); });
  for (const message of ["Approve", "  APPROVE review. ", "Approve!"]) {
    await expect(invoke("message_pricelist_review", { id: task.id, revision: 2, message }, client)).rejects.toThrow("approve_pricelist_review");
  }
  for (const file of ["../outside.pdf", join(workspace, "outside.pdf"), "linked.pdf"]) {
    await expect(callTool("review_invoice", { rfqId: rfq.id, files: [file] }, client)).rejects.toThrow(/Cast attachments directory|symbolic link/);
  }
  expect(tools.some(tool => /^(apply|send_rfq|create_po|deploy)/.test(tool.name))).toBe(false);
});

test("invoice corrections preserve untouched fields and approvals submit the reviewed revision", async () => {
  const client = mockClient((name, variables) => {
    switch (name) {
      case "CastInvoice":
        return { review: invoice };
      case "CastCorrectInvoice":
        expect(variables.input).toEqual({
          rfqId: rfq.id, revision: 2, number: "SYN-12", vendorName: "Synthetic", date: null, printedTotalMinor: null, adjustmentsMinor: null,
          lines: [{ supplierCode: "A", description: "Corrected clip", acknowledgedUnmapped: false }],
        });
        return { saved: { ...invoice, revision: 3 } };
      case "CastConfirmInvoice":
        expect(variables).toEqual({ id: rfq.id, revision: 3, token: "reviewed-token", acknowledgeWarnings: true });
        return { approved: { ...invoice, applied: true, purchaseId: "draft-po", revision: 4 } };
      case "CastApplyInvoice":
        expect(variables).toEqual({ id: "open-po", revision: 3, acknowledgeWarnings: false });
        return { approved: { ...invoice, applied: true, purchaseId: "open-po", revision: 4 } };
      case "CastReply":
        expect(variables).toEqual({ id: task.id, revision: 2, message: "Approve" });
        return { sendCatalogTaskMessage: { ...task, status: "confirmed" } };
      default:
        throw new Error("Unexpected query");
    }
  });
  const edits = { rfqId: rfq.id, header: { vendorName: "Synthetic" }, rows: [{ row: 1, description: "Corrected clip" }] };
  expect(await invoke("correct_invoice_review", { ...edits, revision: 2 }, client)).toMatchObject({ revision: 3 });
  await expect(invoke("correct_invoice_review", { ...edits, revision: 1 }, client)).rejects.toThrow("Reopen");
  await expect(invoke("approve_invoice_review", { rfqId: rfq.id, revision: 3, acknowledgeWarnings: true }, client)).rejects.toThrow("comparison token");
  expect(await invoke("approve_invoice_review", {
    rfqId: rfq.id, revision: 3, comparisonToken: "reviewed-token", acknowledgeWarnings: true,
  }, client)).toMatchObject({ applied: true, purchaseId: "draft-po" });
  expect(await invoke("approve_invoice_review", {
    purchaseId: "open-po", revision: 3, acknowledgeWarnings: false,
  }, client)).toMatchObject({ applied: true, purchaseId: "open-po" });
  expect(await invoke("approve_pricelist_review", { id: task.id, revision: 2 }, client)).toMatchObject({ status: "confirmed" });
});

test("import-only users can look up eligible vendors through the import permission", async () => {
  const client = mockClient((name) => {
    if (name === "CastVendors") throw new Error("Missing permission: vendor.edit");
    expect(name).toBe("CastImportVendors");
    return { catalogTaskVendors: [{ id: "vendor-a", name: "Synthetic" }] };
  });
  expect(await callTool("find_vendors", {}, client)).toMatchObject({ total: 1 });
});

test("requisition lookup surfaces all exact matches across pages, including cancelled records", async () => {
  const header = { createdAt: "2026-11-23T00:00:00.000Z", updatedAt: "2026-11-24T00:00:00.000Z" };
  const rawDates = { createdAt: String(Date.parse(header.createdAt)), updatedAt: header.updatedAt };
  const client = mockClient((name, _, operation) => {
    expect(name).toBe("CastRequisitions");
    expect(operation).toBe("query");
    return { requisitions: [
      { ...rawDates, id: "req-partial", name: "Workshop Parts - July", status: "open" },
      { ...rawDates, id: "req-other", name: "Stock", status: "open" },
      { ...rawDates, id: "req-new", name: "Workshop Parts", status: "open" },
      { ...rawDates, id: "req-old", name: "Workshop parts", status: "cancelled" },
    ] };
  });
  const search = "  WORKshop    parts ";
  expect(await invoke("find_requisitions", { search, limit: 1 }, client)).toEqual({
    exactMatchCount: 2, total: 3, offset: 0, nextOffset: 1,
    items: [{ ...header, id: "req-new", name: "Workshop Parts", status: "open", match: "name" }],
  });
  expect(await invoke("find_requisitions", { search, offset: 1 }, client)).toMatchObject({
    exactMatchCount: 2, nextOffset: null,
    items: [{ id: "req-old", status: "cancelled", match: "name" }, { id: "req-partial", match: "partial" }],
  });
  expect(await invoke("find_requisitions", { search: "REQ-OLD" }, client)).toMatchObject({
    exactMatchCount: 1, items: [{ id: "req-old", match: "id" }],
  });
  expect(await invoke("find_requisitions", { search: "absent" }, client)).toMatchObject({ exactMatchCount: 0, items: [] });
  await expect(invoke("find_requisitions", { search: "   " }, client)).rejects.toThrow("Supply a requisition");
});

test("requisition detail retains section and line order and distinguishes outstanding from over-ordered", async () => {
  const sections = [{ id: "did", name: "DID", sortOrder: 4 }, { id: "ngk", name: "NGK", sortOrder: 9 }];
  const items = [
    { id: "chain", variantId: "chain-v", sectionId: "did", sortOrder: 3, qtyRequested: 4, qtyOrdered: 2 },
    { id: "cap", variantId: "cap-v", sectionId: "ngk", sortOrder: 5, qtyRequested: 4, qtyOrdered: 5 },
  ];
  const client = mockClient((name, variables, operation) => {
    if (name === "CastPurchasingGuidance") return { purchasingGuidanceForVariants: [] };
    expect(name).toBe("CastRequisition");
    expect(operation).toBe("query");
    return { requisition: variables.id === "req"
      ? { id: "req", status: "partially_ordered", createdAt: "0", updatedAt: "0", sections, items }
      : null };
  });
  expect(await invoke("get_requisition", { id: "req", limit: 1 }, client)).toMatchObject({
    status: "partially_ordered", createdAt: "1970-01-01T00:00:00.000Z", sections,
    items: { nextOffset: 1, items: [{ ...items[0], remainingQty: 2 }] },
  });
  expect(await invoke("get_requisition", { id: "req", offset: 1 }, client)).toMatchObject({
    items: { nextOffset: null, items: [{ ...items[1], remainingQty: -1 }] },
  });
  expect(await invoke("get_requisition", { id: "missing" }, client)).toBeNull();
});

test("invoice comparison reads the exact PO and pages its ordered lines without changing it", async () => {
  const lines = [
    { id: "cap-line", variantId: "cap", requisitionItemId: "req-cap", qtyOrdered: 4, qtyDelivered: 2, unitCostMinor: 220 },
    { id: "fee-line", variantId: null, description: "Freight", qtyOrdered: 1, unitCostMinor: 75 },
  ];
  const header = { id: "po", rfqId: rfq.id, vendorId: "vendor", sourceDocument: "INV-12", revision: 3, hasUnsentChanges: true };
  const client = mockClient((name, variables, operation) => {
    expect(operation).toBe("query");
    expect(name).toBe("CastPurchaseOrder");
    return { purchase: variables.id === header.id ? { ...header, items: lines } : null };
  });
  expect(await invoke("get_purchase_order", { id: header.id, limit: 1 }, client)).toEqual({
    ...header, items: { total: 2, offset: 0, nextOffset: 1, items: [lines[0]] },
  });
  expect(await invoke("get_purchase_order", { id: header.id, offset: 1 }, client)).toMatchObject({
    items: { nextOffset: null, items: [lines[1]] },
  });
  expect(await invoke("get_purchase_order", { id: "missing" }, client)).toBeNull();
});

test("purchase variant lookup distinguishes catalog text from exact vendor-code evidence", async () => {
  const variant = { id: "cap-a", sku: "SKU-A", label: "Black cap", product: { name: "NGK plug cap", archivedAt: null } };
  const alternate = { ...variant, id: "cap-b", sku: "SKU-B", product: { ...variant.product, archivedAt: "2026-01-01" } };
  const mappings = [
    { id: "m1", vendorId: "vendor-a", variantId: variant.id, code: "NGK-02", variant },
    { id: "m2", vendorId: "vendor-a", variantId: alternate.id, code: "NGK-02", variant: alternate },
    { id: "m3", vendorId: "vendor-a", variantId: "cap-c", code: "NGK-020" },
  ];
  const warning = {
    guidance: { vendorId: "vendor-a", vendorName: "Synthetic supplier", sourceType: "supplier_report", status: "discontinued" },
    variantIds: [variant.id],
  };
  const client = mockClient((name, variables, operation) => {
    expect(operation).toBe("query");
    if (name === "CastPurchasingGuidance") {
      expect(variables.variantIds).toContain(variant.id);
      return { purchasingGuidanceForVariants: [warning] };
    }
    if (name === "CastSearchVariants") {
      expect(variables).toEqual({ search: "NGK cap", limit: 2 });
      return { searchVariants: [variant, alternate] };
    }
    expect(name).toBe("CastVendorCodes");
    expect(variables).toEqual({ vendorId: "vendor-a" });
    return { codesForVendor: mappings };
  });
  expect(await invoke("find_purchase_variants", { search: " NGK cap ", limit: 1 }, client)).toEqual({
    matchedBy: "productSearch", hasMore: true, items: [variant], purchasingGuidance: [warning],
  });
  const vendorCode = { vendorId: "vendor-a", vendorCode: " ngk-02 " };
  expect(await invoke("find_purchase_variants", vendorCode, client)).toEqual({
    matchedBy: "vendorCode", total: 2, hasMore: false, items: mappings.slice(0, 2), purchasingGuidance: [warning],
  });
  expect(await invoke("find_purchase_variants", { ...vendorCode, limit: 1 }, client)).toMatchObject({
    total: 2, hasMore: true, items: [mappings[0]],
  });
  expect(await invoke("find_purchase_variants", { ...vendorCode, vendorCode: "NGK-0" }, client)).toMatchObject({
    total: 0, items: [],
  });
  expect(await invoke("find_purchase_variants", { search: "NGK cap", vendorId: "vendor-a", limit: 1 }, client))
    .toMatchObject({ purchasingGuidance: [warning] });
  expect(await invoke("get_purchasing_guidance", { variantIds: [variant.id], vendorId: "vendor-a" }, client)).toEqual([warning]);
  await expect(invoke("find_purchase_variants", { ...vendorCode, search: "NGK" }, client)).rejects.toThrow("Invalid input");
});

test("lookup permission errors are reported instead of falling back to weaker matching", async () => {
  const client = mockClient((name, _, operation) => {
    expect(operation).toBe("query");
    switch (name) {
      case "CastRequisitions":
      case "CastPurchaseOrder":
      case "CastRequisition":
        throw new Error("Missing permission: purchase.edit");
      case "CastVendorCodes":
        throw new Error("Missing permission: vendor.variant_code.manage");
      case "CastSearchVariants":
        throw new Error("Missing permission: product.edit");
      case "CastVendorCatalogItems":
        throw new Error("Missing permission: vendor.catalog.manage");
      default:
        throw new Error(`Unexpected query: ${name}`);
    }
  });
  await expect(invoke("find_requisitions", { search: "Workshop" }, client)).rejects.toThrow("purchase.edit");
  await expect(invoke("get_requisition", { id: "req" }, client)).rejects.toThrow("purchase.edit");
  await expect(invoke("get_purchase_order", { id: "po" }, client)).rejects.toThrow("purchase.edit");
  await expect(invoke("find_purchase_variants", { vendorId: "vendor-a", vendorCode: "NGK-02" }, client)).rejects.toThrow("vendor.variant_code.manage");
  await expect(invoke("find_purchase_variants", { search: "NGK" }, client)).rejects.toThrow("product.edit");
  await expect(invoke("find_vendor_catalog_items", { vendorId: "vendor-a" }, client)).rejects.toThrow("vendor.catalog.manage");
});

test("AP, ledger, purchase list, stock, forecast, and sales tools query valid schema and page results", async () => {
  const client = mockClient((name, variables, operation) => {
    expect(operation).toBe("query");
    switch (name) {
      case "CastApAging":
        return { apAgingReport: { asOf: "2026-12-24T00:00:00.000Z", totalBalanceMinor: 27040, rows: [{ partyId: "v1", partyName: "Tara", balanceMinor: 17040, bucket0_30: 13360, bucket31_60: 3680, bucket61_90: 0, bucket90plus: 0 }] } };
      case "CastVendorLedger":
        return variables.vendorId === "v1"
          ? {
            vendor: { id: "v1", name: "Tara", balanceMinor: 17040, paymentTermsDays: 60, aliases: [] },
            vendorLedger: [
              { id: "e1", type: "payment", amountMinor: -20000, createdAt: "2026-12-23T16:43:19.000Z" },
              { id: "e2", type: "purchase_on_account", amountMinor: 13360, dueDate: "2027-01-19", createdAt: "2026-11-20T04:35:17.000Z" },
            ],
          }
          : { vendor: null, vendorLedger: [] };
      case "CastPurchases":
        return { purchases: [
          { id: "po-1", vendorId: "v1", snapshotVendorName: "PT Brilliant", date: "2026-12-23", sourceDocument: "DY26120031", status: "open", totalInvoiceCost: 5019.75 },
          { id: "po-2", vendorId: "v1", snapshotVendorName: "PT Brilliant", date: "2026-11-23", sourceDocument: "DY26110042", status: "complete", totalInvoiceCost: 6070.5 },
        ] };
      case "CastVariantStock":
        return {
          variantStock: [{ id: "sl-1", locationId: "loc-1", qty: 3 }, { id: "sl-2", locationId: null, qty: -1 }],
          variantStockMovements: [{ id: "sm-1", type: "sale", qtyDelta: -1, unitCost: 33.75, refType: "order", createdAt: "2026-12-23T10:00:00.000Z" }],
        };
      case "CastReorderForecast":
        return { reorderForecast: [
          { variantId: "var-1", productId: "p1", productName: "Brake Shoe KPH", sku: "SKU-1", currentQty: 3, velocityPerDay: 0.23, status: "order_now" },
          { variantId: "var-2", productId: "p2", productName: "Oil Filter", sku: "SKU-2", currentQty: 20, velocityPerDay: 0.01, status: "ok" },
        ] };
      case "CastVariantSales":
        return { variantSalesReport: [
          { variantId: "var-1", productName: "Brake Shoe KPH", variantLabel: "HGP", sku: "SKU-1", qtySold: 8, revenueMinor: 354, costMinor: 310.8 },
          { variantId: "var-2", productName: "Motul 510 2T 1L", variantLabel: null, sku: "SKU-2", qtySold: 2, revenueMinor: 290, costMinor: 268 },
        ] };
      default:
        throw new Error(`Unexpected query: ${name}`);
    }
  });

  expect(await invoke("get_ap_aging", {}, client)).toMatchObject({ totalBalanceMinor: 27040, rows: [{ partyId: "v1" }] });
  expect(await invoke("get_vendor_ledger", { vendorId: "v1", limit: 1 }, client)).toMatchObject({
    vendor: { id: "v1", paymentTermsDays: 60 },
    entries: { total: 2, nextOffset: 1, items: [{ id: "e1" }] },
  });
  expect(await invoke("get_vendor_ledger", { vendorId: "missing" }, client)).toBeNull();
  expect(await invoke("find_purchases", { vendorId: "v1", search: "dy2612" }, client)).toMatchObject({
    total: 1, items: [{ id: "po-1", sourceDocument: "DY26120031" }],
  });
  expect(await invoke("get_variant_stock", { variantId: "var-1", movementsLimit: 5 }, client)).toMatchObject({
    variantId: "var-1", totalQty: 2, locations: [{ id: "sl-1", qty: 3 }, { id: "sl-2", qty: -1 }],
  });
  expect(await invoke("get_reorder_forecast", { status: "order_now", search: "kph" }, client)).toMatchObject({
    total: 1, items: [{ variantId: "var-1", status: "order_now" }],
  });
  expect(await invoke("get_variant_sales_report", { periodStart: "2026-09-24", periodEnd: "2026-12-23", search: "motul" }, client)).toMatchObject({
    total: 1, items: [{ variantId: "var-2", qtySold: 2 }],
  });
});

test("draft RFQ line removal, draft deletion, vendor code mapping, variant creation, and guarded PO booking", async () => {
  const seen: string[] = [];
  const client = mockClient((name, variables, operation) => {
    seen.push(name);
    switch (name) {
      case "CastEditRfq":
        expect(operation).toBe("mutation");
        expect(variables.input).toEqual({ id: rfq.id, editToken, removeLineIds: ["line-old"] });
        return { editRfqDraft: { editToken: "c".repeat(64), rfq: { ...rfq, status: "draft", items: [] } } };
      case "CastDeleteRfqDraft":
        expect(operation).toBe("mutation");
        expect(variables).toEqual({ id: rfq.id });
        return { deleteRfq: true };
      case "CastVariantCodesForCheck":
        return { codesForVariant: [{ id: "vc-1", vendorId: "v1", code: "OLD", isPreferred: true }] };
      case "CastSetVendorVariantCode":
        expect(variables).toEqual({ vendorId: "v1", variantId: "var-1", code: "5060", isPreferred: true });
        return { setVendorVariantCode: { id: "vc-1", vendorId: "v1", variantId: "var-1", code: "5060", isPreferred: true } };
      case "CastAddVariant":
        expect(variables).toEqual({ productId: "prod-1", variant: { label: "6203 2RS", unit: "piece", qtyDecimals: 0, priceMinor: 25, costMinor: 18.75 } });
        return { addVariant: { id: "var-new", productId: "prod-1", sku: "SKU-NEW", label: "6203 2RS", unit: "piece", qtyDecimals: 0, priceMinor: 25, costMinor: 18.75 } };
      case "CastCheckDuplicatePurchase":
        return { purchases: [{ id: "po-existing", sourceDocument: "DY26110042" }] };
      case "CastCreatePurchase":
        return { createPurchase: { id: "po-new" } };
      case "CastCreatePurchaseItems":
        expect(variables.purchaseId).toBe("po-new");
        return { createPurchaseItems: [{ id: "item-1" }] };
      case "CastMarkPurchasePaid":
        expect(variables).toEqual({ purchaseId: "po-new", vendorId: "v1", amountMinor: 506.25, note: "Paid upfront" });
        return { markPurchasePaid: { id: "po-new", paidAt: "2026-12-24T05:00:00.000Z", paidAmountMinor: 506.25 } };
      case "CastPurchaseOrder":
        return { purchase: { id: "po-new", vendorId: "v1", sourceDocument: "DY26120031", status: "open", paidAmountMinor: 506.25, totalInvoiceCost: 506.25, items: [{ id: "item-1", variantId: "var-1", qtyOrdered: 15, unitCostMinor: 33.75 }] } };
      default:
        throw new Error(`Unexpected operation: ${name}`);
    }
  });

  expect(await invoke("edit_rfq_draft", { id: rfq.id, editToken, removeLineIds: ["line-old"] }, client)).toMatchObject({
    items: { total: 0, items: [] },
  });
  expect(await invoke("delete_rfq_draft", { id: rfq.id }, client)).toEqual({ id: rfq.id, deleted: true });
  // Preserves existing isPreferred=true when omitted.
  expect(await invoke("set_vendor_variant_code", { vendorId: "v1", variantId: "var-1", code: "5060" }, client)).toMatchObject({
    code: "5060", isPreferred: true,
  });
  expect(await invoke("create_product_variant", {
    productId: "prod-1", label: "6203 2RS", unit: "piece", qtyDecimals: 0, priceMinor: 25, costMinor: 18.75,
  }, client)).toMatchObject({ id: "var-new", priceMinor: 25 });

  // Duplicate sourceDocument guard blocks re-booking an existing invoice.
  await expect(invoke("save_purchase_order", {
    vendorId: "v1", date: "2026-11-23", sourceDocument: " dy26110042 ",
    lines: [{ variantId: "var-1", qtyOrdered: 1, unitCostMinor: 33.75 }],
  }, client)).rejects.toThrow("already exists");

  // Clean PO booking creates PO, adds items, records payment, and reads back.
  expect(await invoke("save_purchase_order", {
    vendorId: "v1", date: "2026-12-23", sourceDocument: "DY26120031",
    lines: [{ variantId: "var-1", qtyOrdered: 15, baseCostMinor: 45, discount: "25", unitCostMinor: 33.75 }],
    markPaidAmountMinor: 506.25, paymentNote: "Paid upfront",
  }, client)).toMatchObject({ id: "po-new", paidAmountMinor: 506.25, totalInvoiceCost: 506.25, items: { total: 1 } });
  expect(seen).toContain("CastMarkPurchasePaid");
});

test("order dump triage, 4-way variant check, requisition item append, and location-targeted stock adjustment", async () => {
  const dumpRow = {
    id: "dump-1", clientDumpId: "pos-1", rawText: "injector pcx = 5, sisa 1",
    status: "pending", source: "pos", posId: "pos-1", posCode: "C1", posLocationId: "loc-main",
    capturedAt: "2026-12-25T03:00:00.000Z", resolvedVariantId: null, resolvedVariantSku: null,
    resolvedVariantName: null, targetRefType: null, targetRefId: null, resolutionNote: null,
    createdByUserId: "u-1", createdByName: "Clerk", resolvedByUserId: null, resolvedAt: null,
    createdAt: "2026-12-25T03:00:00.000Z", updatedAt: "2026-12-25T03:00:00.000Z",
  };
  const calls: Array<{ name: string; variables: Record<string, unknown> }> = [];
  const client = mockClient((name, variables) => {
    calls.push({ name, variables });
    switch (name) {
      case "CastOrderDumps":
        return { orderDumps: [dumpRow] };
      case "CastAddOrderDumps":
        return { addOrderDumps: [{ ...dumpRow, id: "dump-2", source: "cast", rawText: "clutch weight kwb = 10" }] };
      case "CastOrderDumpVariantChecks":
        return {
          orderDumpVariantChecks: [{
            variantId: "var-1", capturedAt: dumpRow.capturedAt, productId: "p-1",
            productName: "Injector PCX 160", variantLabel: "Keihin", sku: "INJ-PCX",
            primaryVendorId: "v-1", primaryVendorName: "HGP", totalQty: 7,
            preferredLocationId: "loc-main", preferredLocationName: "Main Shop",
            locations: [{ locationId: "loc-main", locationName: "Main Shop", qty: 7 }],
            movementsSinceCaptureCount: 0, netQtyDeltaSinceCapture: 0, movementsSinceCapture: [],
            safeAutoAdjust: true, safeAutoAdjustLocationId: "loc-main", stockCalibrationHoldReason: null,
            openRequisitions: [], activeRfqs: [], openPurchases: [], recentDeliveries: [],
          }],
        };
      case "CastRequisitionSections":
        return { requisition: { id: "req-hgp", sections: [{ id: "sec-keihin", name: "Keihin", sortOrder: 0 }] } };
      case "CastCreateRequisitionSection":
        return { createRequisitionSection: { id: "sec-new", name: String(variables.name) } };
      case "CastCreateRequisitionItem":
        return { createRequisitionItem: { id: "ri-1", ...variables, qtyOrdered: 0, sortOrder: 1 } };
      case "CastRequisition":
        return {
          requisition: {
            id: "req-hgp", name: "HGP", status: "open", createdByUserId: "u-1",
            createdAt: "1796636125000", updatedAt: "1796636125000",
            sections: [{ id: "sec-keihin", name: "Keihin", sortOrder: 0 }, { id: "sec-new", name: "AHM", sortOrder: 1 }],
            items: [{ id: "ri-1", sectionId: "sec-keihin", variantId: "var-1", description: null, qtyRequested: 5, qtyOrdered: 0, estimatedUnitCostMinor: 0, sortOrder: 1 }],
          },
        };
      case "CastPurchasingGuidance":
        return { purchasingGuidanceForVariants: [] };
      case "CastAdjustStock":
        expect(variables).toEqual({ variantId: "var-1", locationId: "loc-main", qtyDelta: -6, reason: "spot count from order dump dump-1" });
        return { adjustStock: { id: "mov-1", variantId: "var-1", locationId: "loc-main", type: "adjustment_out", qtyDelta: -6, reason: variables.reason, createdAt: "2026-12-25T04:00:00.000Z" } };
      case "CastReadAdjustedStock":
        return { variantStock: [{ id: "sl-1", locationId: "loc-main", qty: 1 }] };
      case "CastUpdateOrderDump":
        expect(variables).toEqual({ id: "dump-1", rawText: "injector pcx 160 = 5, sisa 1" });
        return { updateOrderDump: { ...dumpRow, rawText: "injector pcx 160 = 5, sisa 1" } };
      case "CastResolveOrderDumps":
        return { resolveOrderDumps: [{ ...dumpRow, status: "processed", resolvedVariantId: "var-1", targetRefType: "requisition", targetRefId: "req-hgp", resolutionNote: "Added 5 pcs to HGP" }] };
      default:
        throw new Error(`Unexpected operation: ${name}`);
    }
  });

  expect(await invoke("list_order_dumps", {}, client)).toMatchObject({ total: 1, items: [{ id: "dump-1", status: "pending" }] });
  expect(calls[0]?.variables.status).toBe("pending");
  expect(await invoke("list_order_dumps", { status: "all" }, client)).toMatchObject({ total: 1 });
  expect(calls[1]?.variables.status).toBeNull();

  expect(await invoke("add_order_dumps", { text: "clutch weight kwb = 10" }, client)).toMatchObject({ addedCount: 1 });
  expect(await invoke("check_order_dump_variants", {
    items: [{ variantId: "var-1", capturedAt: dumpRow.capturedAt }],
  }, client)).toMatchObject({ items: [{ variantId: "var-1", safeAutoAdjust: true, safeAutoAdjustLocationId: "loc-main" }] });

  expect(await invoke("save_requisition_items", {
    requisitionId: "req-hgp",
    items: [
      { sectionName: "keihin", variantId: "var-1", qtyRequested: 5 },
      { sectionName: "AHM", description: "New AHM clip", qtyRequested: 10 },
    ],
  }, client)).toMatchObject({ addedCount: 2, requisition: { id: "req-hgp" } });
  // Matched existing "Keihin" case-insensitively and only created "AHM"
  expect(calls.filter(c => c.name === "CastCreateRequisitionSection")).toHaveLength(1);

  await expect(invoke("adjust_variant_stock", {
    variantId: "var-1", locationId: "loc-main", qtyDelta: 0, reason: "noop",
  }, client)).rejects.toThrow("Invalid input");
  expect(await invoke("adjust_variant_stock", {
    variantId: "var-1", locationId: "loc-main", qtyDelta: -6, reason: "spot count from order dump dump-1",
  }, client)).toMatchObject({ totalQty: 1, movement: { qtyDelta: -6 } });

  // Single edit omits untouched resolutionNote instead of clearing it to null
  expect(await invoke("update_order_dumps", {
    edit: { id: "dump-1", rawText: "injector pcx 160 = 5, sisa 1" },
  }, client)).toMatchObject({ rawText: "injector pcx 160 = 5, sisa 1" });

  expect(await invoke("update_order_dumps", {
    resolutions: [{
      id: "dump-1", status: "processed", resolvedVariantId: "var-1",
      targetRefType: "requisition", targetRefId: "req-hgp", resolutionNote: "Added 5 pcs to HGP",
    }],
  }, client)).toMatchObject({ resolvedCount: 1, items: [{ status: "processed" }] });
});
