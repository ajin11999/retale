import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { RetaleClient } from "../../cast/client.ts";
import { invoke } from "../../cast/index.ts";
import { fixtureFormat, fixtureInstructions, fixturePdf, fixtureRows, fixtureTotal, fixtureVendor } from "../../api/scripts/retale-dev-fixture.ts";
import { reorderSuggestions } from "../../api/src/db/schema/reorder.ts";
import { checked, db, graphql, login, pool, useDevLiveAgent } from "./retale-dev-smoke-client.ts";

type SourceKind = "notes" | "requisition" | "reorder";
type Line = {
  supplierCode: string; description: string; variantId: string | null; quantity: number; unitCostMinor: number;
  lineTotalMinor: number; page: number | null; acknowledgedUnmapped: boolean;
};
type Draft = {
  number: string | null; date: string | null; vendorName: string | null; printedTotalMinor: number | null;
  adjustmentsMinor: number | null; lines: Line[];
};
type Review = {
  id: string; model: string; agentName: string; rfqId: string; purchaseId: string | null; revision: number; comparisonToken: string; uploadedPages: number;
  visibleTotalMinor: number; warnings: { code: string }[]; draft: Draft;
  sources: { id: string; name: string; pastedText: string | null }[];
};
const reviewFields = `id model agentName rfqId purchaseId revision comparisonToken uploadedPages visibleTotalMinor
  warnings { code } sources { id name pastedText } draft { number date vendorName printedTotalMinor adjustmentsMinor
    lines { supplierCode description variantId quantity unitCostMinor lineTotalMinor page acknowledgedUnmapped } }`;
const origin = "http://127.0.0.1:13000";
const live = process.argv.includes("--live");
const restores: (() => Promise<void>)[] = [];
function pasteFixture(sequence: string) {
  const header = `${fixtureVendor}\nInvoice SYN-${sequence} · 2026-11-23`;
  const rows = fixtureRows.map((row) =>
    `${row.supplierCode} | ${row.description} | Quantity ${row.quantity} | Rp ${row.unitCostMinor} each | Row total Rp ${row.lineTotalMinor}`);
  return [header, ...rows, `Grand total Rp ${fixtureTotal}`].join("\n");
}

const saveRfqQuery = `mutation SaveAiRfq($input: AiRfqSaveInput!) {
  saveAiRfq(input: $input) { id rfqNumber status purchaseId items { id requisitionItemId reorderSuggestionId variantId } }
}`;
const confirmQuery = `mutation Confirm($id: ID!, $revision: Int!, $token: String!, $ack: Boolean!) {
  confirmRfqInvoice(rfqId: $id, revision: $revision, comparisonToken: $token, acknowledgeWarnings: $ack) { purchaseId }
}`;
const deleteReviewQuery = "mutation DeleteInvoice($id: ID!, $revision: Int!) { deleteInvoiceReview(id: $id, revision: $revision) }";
const deleteDraftRfqQuery = "mutation DeleteDraft($id: ID!) { deleteRfq(id: $id, draftOnly: true) }";

async function upload(options: {
  rfqId?: string; purchaseId?: string; format: string; token: string; files?: [string, Uint8Array][]; text?: string; revision?: number; append?: boolean;
}) {
  const form = new FormData();
  if (options.rfqId) form.set("rfqId", options.rfqId);
  if (options.purchaseId) form.set("purchaseId", options.purchaseId);
  form.set("format", options.format);
  if (options.text) form.set("text", options.text);
  if (options.revision) form.set("replaceRevision", String(options.revision));
  if (options.append) form.set("append", "true");
  for (const [name, bytes] of options.files ?? []) form.append("file", new File([Buffer.from(bytes)], name, { type: "application/pdf" }));
  const response = await fetch(`${origin}/invoice-memory`, { method: "POST", headers: { authorization: `Bearer ${options.token}` }, body: form });
  const data = await response.json() as { purchaseId: string | null; reviewId: string; rfqId: string; reused: boolean; error?: string };
  assert(response.ok, data.error ?? `Upload HTTP ${response.status}`);
  return data;
}

async function review(rfqId: string, token: string) {
  const result = checked(await graphql<{ rfqInvoiceReview: Review }>(
    `query Review($id: ID!) { rfqInvoiceReview(rfqId: $id) { ${reviewFields} } }`,
    { id: rfqId }, token,
  ));
  return result.rfqInvoiceReview;
}

async function twoAttachments(sequence: string): Promise<[string, Uint8Array][]> {
  const pdf = await PDFDocument.load(await fixturePdf(sequence, true, false, 3));
  return Promise.all([0, 1].map(async (page): Promise<[string, Uint8Array]> => {
    const single = await PDFDocument.create();
    const [copy] = await single.copyPages(pdf, [page]);
    single.addPage(copy!);
    return [`daytona-page-${page + 1}.pdf`, await single.save()];
  }));
}

try {
  const ownerSession = await login("dev-owner");
  const workerSession = await login("dev-worker");
  const { accessToken: owner } = ownerSession;
  const { accessToken: worker } = workerSession;
  let liveInvoiceModel: string | undefined;
  if (live) {
    for (const task of ["rfq_drafting", "invoice_extraction"] as const) {
      const agent = await useDevLiveAgent(task, owner);
      restores.push(agent.restore);
      await agent.testConnection();
      console.log(`${agent.name} connection passed with ${agent.model}.`);
      if (task === "invoice_extraction") liveInvoiceModel = agent.model;
    }
  }
  process.env.RETALE_CAST_API_URL = origin;
  const cast = new RetaleClient(origin, undefined, worker);
  const { vendors } = checked(await graphql<{ vendors: { id: string; name: string }[] }>("query SyntheticVendors { vendors { id name } }", {}, owner));
  const vendorId = vendors.find((vendor) => vendor.name === fixtureVendor)?.id;
  assert(vendorId);
  const first = await db.query.productVariants.findFirst({ where: (table, { eq }) => eq(table.sku, "SYN-DT-001") });
  const second = await db.query.productVariants.findFirst({ where: (table, { eq }) => eq(table.sku, "SYN-DT-002") });
  assert(first && second);
  const sequence = String(randomInt(100_000, 1_000_000));

  const { createRequisition } = checked(await graphql<{ createRequisition: { id: string } }>(
    "mutation PR($name: String!) { createRequisition(name:$name) { id } }", { name: `Synthetic AI requisition ${sequence}` }, worker,
  ));
  const { createRequisitionItem } = checked(await graphql<{ createRequisitionItem: { id: string } }>(
    `mutation PRItem($id: ID!, $variant: ID!) {
      createRequisitionItem(requisitionId: $id, variantId: $variant, description: "Synthetic first part", qtyRequested: 5, estimatedUnitCostMinor: 900) { id }
    }`, { id: createRequisition.id, variant: first.id }, worker,
  ));
  const [overlap, reorder] = await db.insert(reorderSuggestions).values([first, second].map((variant) => ({
    vendorId, variantId: variant.id, currentStock: 0, reorderPoint: 3, suggestedQty: 4,
  }))).$returningId();
  assert(overlap && reorder);
  const draftQuery = `mutation Draft($input: AiRfqDraftInput!) {
    draftRfqWithAgent(input: $input) { memo warnings lines { description quantity sourceKind sourceId } }
  }`;
  const request = {
    notes: "2 Synthetic spare clamps",
    requisitionItemIds: [createRequisitionItem.id],
    reorderSuggestionIds: [overlap.id, reorder.id],
  };
  const denied = await graphql(draftQuery, { input: request }, worker);
  assert.equal(denied.errors?.[0]?.extensions?.code, "FORBIDDEN");
  type Preview = {
    memo: string; warnings: string[]; lines: { sourceKind: SourceKind; sourceId: string | null; description: string; quantity: number; variantId?: string; sku?: string }[];
  };
  type Rfq = {
    id: string; rfqNumber: string; status: string; purchaseId: string | null;
    items: { id: string; variantId: string | null; reorderSuggestionId: string | null; requisitionItemId: string | null }[];
  };
  const draft = checked(await graphql<{ draftRfqWithAgent: Preview }>(draftQuery, { input: request }, owner)).draftRfqWithAgent;
  const lines = draft.lines.filter((line) => line.sourceId !== overlap.id);
  const rfq = checked(await graphql<{ saveAiRfq: Rfq }>(saveRfqQuery, { input: { vendorId, memo: draft.memo, lines } }, owner)).saveAiRfq;
  assert.deepEqual(new Set(draft.lines.map(({ sourceKind }) => sourceKind)), new Set(["notes", "requisition", "reorder"]));
  assert(draft.lines.some((line) => line.sourceKind === "notes" && /spare clamps/i.test(line.description) && line.quantity === 2));
  assert(draft.warnings.some((warning) => warning.includes("both a requisition and a reorder")));
  assert.equal(rfq.status, "draft");
  assert.match(rfq.rfqNumber, /^RFQ-/);
  assert.equal(rfq.purchaseId, null);
  assert(rfq.items.some((item) => item.requisitionItemId === createRequisitionItem.id));
  assert(rfq.items.some((item) => item.reorderSuggestionId === reorder.id));
  console.log("RFQ draft used notes, requisition and reorder sources, flagged overlap, and created no PO.");

  const format = `${fixtureFormat} multipart`;
  checked(await graphql("mutation Layout($vendor: ID!, $format: String!, $instructions: String!) { saveVendorInvoiceProfile(vendorId: $vendor, format: $format, instructions: $instructions, expectedPages: 3) { id } }",
    { vendor: vendorId, format, instructions: fixtureInstructions }, owner));
  const files = await twoAttachments(sequence);
  const firstUpload = await upload({ rfqId: rfq.id, token: worker, files, format });
  assert.equal(firstUpload.purchaseId, null);
  const initial = await review(rfq.id, worker);
  assert.equal(initial.uploadedPages, 2);
  if (liveInvoiceModel) {
    assert.equal(initial.model, liveInvoiceModel);
    assert.equal(initial.agentName, "Invoice Worker");
    assert.equal(initial.draft.number, `SYN-${sequence}`);
  }
  assert.deepEqual(initial.draft.lines.map((line) => line.supplierCode), fixtureRows.map((row) => row.supplierCode));
  assert.equal(initial.draft.lines.filter((line) => line.variantId).length, 23);
  assert.equal(initial.warnings.filter((warning) => warning.code === "UNMAPPED_CODE").length, 9);
  assert.equal(initial.visibleTotalMinor, fixtureTotal);
  assert.equal(initial.draft.printedTotalMinor, fixtureTotal);
  assert(initial.warnings.some((warning) => warning.code === "MISSING_PAGES"));
  assert(initial.warnings.some((warning) => warning.code === "RFQ_MISSING_ITEM"));
  assert(initial.warnings.some((warning) => warning.code === "RFQ_EXTRA_ITEM"));
  assert(initial.warnings.some((warning) => warning.code === "RFQ_QUANTITY_CHANGED"));
  assert(initial.warnings.some((warning) => warning.code === "RFQ_PRICE_CHANGED"));
  assert.deepEqual(initial.sources.map((source) => source.name), files.map(([name]) => name));
  const downloadUrl = `${origin}/invoice-memory/sources/${initial.sources[0]!.id}`;
  assert.equal((await fetch(downloadUrl)).status, 401);
  const file = await fetch(downloadUrl, { headers: { authorization: `Bearer ${worker}` } });
  assert(file.ok);
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), files[0]![1]);

  const chat = `Vendor chat for SYN-${sequence}: the printed total includes all the visible items.`;
  await upload({ rfqId: rfq.id, token: worker, format, text: chat, revision: initial.revision, append: true });
  const mixed = await review(rfq.id, worker);
  assert.equal(mixed.sources.length, 3);
  assert.equal(mixed.sources[2]?.pastedText, chat);
  assert.equal(mixed.sources[0]?.id, initial.sources[0]?.id);
  const edited = await invoke("correct_invoice_review", {
    rfqId: rfq.id, revision: mixed.revision,
    rows: mixed.draft.lines.flatMap((line, index) => line.variantId ? [] : [{
      row: index + 1, acknowledgedUnmapped: true,
      ...(index === 23 && { description: "Manually confirmed non-stock" }),
    }]),
  }, cast) as { revision: number };
  assert.equal((await review(rfq.id, worker)).draft.lines[23]?.description, "Manually confirmed non-stock");
  await upload({ rfqId: rfq.id, token: worker, format, text: "Vendor confirmed the existing invoice number.", revision: edited.revision, append: true });
  const saved = await review(rfq.id, worker);
  assert.equal(saved.draft.lines[23]?.description, "Manually confirmed non-stock");
  assert.equal(saved.draft.lines[23]?.acknowledgedUnmapped, true);
  const manual = await graphql("mutation Manual($id: ID!) { convertRfqToPurchase(rfqId: $id) { id } }", { id: rfq.id }, worker);
  assert(manual.errors?.length, "Manual conversion must use an existing invoice review.");
  const confirmArgs = { id: rfq.id, revision: saved.revision, token: saved.comparisonToken };
  const noAck = await graphql(confirmQuery, { ...confirmArgs, ack: false }, worker);
  assert.equal(noAck.errors?.[0]?.extensions?.code, "REVIEW_REQUIRED");
  checked(await graphql("mutation Change($id: ID!) { updateRfqItem(id: $id, qtyRequested: 3) { id } }", { id: rfq.items[0]!.id }, worker));
  const stale = await graphql(confirmQuery, { ...confirmArgs, ack: true }, worker);
  assert.equal(stale.errors?.[0]?.extensions?.code, "CONFLICT");
  const latest = await review(rfq.id, worker);
  const confirms = await Promise.all([0, 1].map(async () => {
    const result = await invoke("approve_invoice_review", {
      rfqId: rfq.id, revision: latest.revision, comparisonToken: latest.comparisonToken, acknowledgeWarnings: true,
    }, cast) as { applied: boolean; purchaseId: string };
    assert(result.applied);
    return result.purchaseId;
  }));
  assert(confirms[0] && confirms[0] === confirms[1]);
  const again = await upload({ rfqId: rfq.id, token: worker, format, text: chat, revision: latest.revision, append: true });
  assert(again.reused && again.purchaseId === confirms[0]);
  const { purchase } = checked(await graphql<{ purchase: { items: { variantId: string | null; qtyOrdered: number; unitCostMinor: number }[] } }>(
    "query PO($id: ID!) { purchase(id:$id) { items { variantId qtyOrdered unitCostMinor } } }", { id: confirms[0] }, worker,
  ));
  assert.equal(purchase.items.length, 32);
  assert.deepEqual(purchase.items.map(({ qtyOrdered, unitCostMinor }) => [qtyOrdered, unitCostMinor]),
    fixtureRows.map(({ quantity, unitCostMinor }) => [quantity, unitCostMinor]));
  const appliedReview = await review(rfq.id, worker);
  assert.equal((await graphql(deleteReviewQuery, { id: appliedReview.id, revision: appliedReview.revision }, worker))
    .errors?.[0]?.extensions?.code, "INVALID_INPUT");
  assert.equal((await graphql(deleteDraftRfqQuery, { id: rfq.id }, worker)).errors?.[0]?.extensions?.code, "NOT_EDITABLE");
  assert.equal((await review(rfq.id, worker)).purchaseId, confirms[0]);
  const { requisition } = checked(await graphql<{ requisition: { items: { id: string; qtyOrdered: number }[] } }>(
    "query Source($id: ID!) { requisition(id: $id) { items { id qtyOrdered } } }", { id: createRequisition.id }, worker,
  ));
  assert.equal(requisition.items.find((item) => item.id === createRequisitionItem.id)?.qtyOrdered, 1);
  console.log(`Multipart Daytona verified with 23 matches and nine unmapped lines. One PO ${confirms[0]} created after reviewed differences, and preserved original sources.`);

  const chatRfq = checked(await graphql<{ saveAiRfq: { id: string } }>(saveRfqQuery, { input: {
    vendorId, lines: [{ sourceKind: "notes", description: "Synthetic chat-based invoice", quantity: 1 }],
  } }, owner)).saveAiRfq;
  const sameInvoiceDifferentSource = await upload({
    rfqId: chatRfq.id, token: worker, format, text: live ? pasteFixture(sequence) : chat,
  });
  assert(sameInvoiceDifferentSource.reused && sameInvoiceDifferentSource.purchaseId === confirms[0]);
  assert.equal(sameInvoiceDifferentSource.rfqId, rfq.id);
  const chatSequence = String(randomInt(100_000, 1_000_000));
  const pasted = pasteFixture(chatSequence);
  await upload({ rfqId: chatRfq.id, token: worker, format, text: pasted });
  const textReview = await review(chatRfq.id, worker);
  assert.equal(textReview.uploadedPages, 0);
  assert.equal(textReview.sources[0]?.pastedText, pasted);
  assert.equal(textReview.draft.lines.length, 32);
  assert(!textReview.warnings.some(({ code }) => code === "MISSING_PAGES"));
  const repeated = await upload({ rfqId: chatRfq.id, token: worker, format, text: pasted });
  assert(repeated.reused && repeated.reviewId === textReview.id && repeated.purchaseId === null);
  console.log("Text-only invoice extracted, retained its chat source, and deduplicated without creating a PO.");
  if (!live) {
    const notCurrent = await graphql(deleteReviewQuery, { id: textReview.id, revision: textReview.revision + 1 }, worker);
    assert.equal(notCurrent.errors?.[0]?.extensions?.code, "CONFLICT");
    checked(await graphql(deleteReviewQuery, { id: textReview.id, revision: textReview.revision }, worker));
    assert.equal(await review(chatRfq.id, worker), null);
    const reuploaded = await upload({ rfqId: chatRfq.id, token: worker, format, text: pasted });
    assert(!reuploaded.reused && reuploaded.reviewId !== textReview.id && reuploaded.purchaseId === null);
    checked(await graphql(deleteDraftRfqQuery, { id: chatRfq.id }, worker));
    const removed = checked(await graphql<{ rfq: { id: string } | null }>(
      "query DeletedRfq($id: ID!) { rfq(id: $id) { id } }", { id: chatRfq.id }, worker,
    ));
    assert.equal(removed.rfq, null);
    assert.equal(await review(chatRfq.id, worker), null);
    console.log("Deleted a saved invoice review, reimported the same source, then deleted its draft RFQ and associated review.");

    const { createPurchase: openPo } = checked(await graphql<{ createPurchase: { id: string } }>(
      'mutation DraftPurchase($vendor: ID!) { createPurchase(vendorId: $vendor, date: "2026-11-23", memo: "Synthetic deletion test") { id } }',
      { vendor: vendorId }, worker,
    ));
    const newSequence = String(randomInt(100_000, 1_000_000));
    await upload({ purchaseId: openPo.id, token: worker, format, files: await twoAttachments(newSequence) });
    const readPurchase = `query PurchaseAndReview($id: ID!) {
      purchase(id: $id) { id status memo items { id } }
      invoiceReview(purchaseId: $id) { id revision sources { id } }
    }`;
    type PurchaseAndReview = { purchase: unknown; invoiceReview: { id: string; revision: number; sources: { id: string }[] } | null };
    const beforeDelete = checked(await graphql<PurchaseAndReview>(readPurchase, { id: openPo.id }, worker));
    assert(beforeDelete.invoiceReview);
    const sourceId = beforeDelete.invoiceReview.sources[0]?.id;
    assert(sourceId);
    const sourceUrl = `${origin}/invoice-memory/sources/${sourceId}`;
    const auth = { headers: { authorization: `Bearer ${worker}` } };
    assert((await fetch(sourceUrl, auth)).ok);
    checked(await graphql(deleteReviewQuery, { id: beforeDelete.invoiceReview.id, revision: beforeDelete.invoiceReview.revision }, worker));
    const afterDelete = checked(await graphql<PurchaseAndReview>(readPurchase, { id: openPo.id }, worker));
    assert.equal(afterDelete.invoiceReview, null);
    assert.deepEqual(afterDelete.purchase, beforeDelete.purchase);
    assert.equal((await fetch(sourceUrl, auth)).status, 404);
    console.log("Deleted the invoice review and its attachments from an open PO while preserving the purchase.");
  }
  if (liveInvoiceModel) {
    assert.equal(textReview.model, liveInvoiceModel);
    assert.equal(textReview.agentName, "Invoice Worker");
    assert.equal(textReview.draft.number, `SYN-${chatSequence}`);
    assert.equal(textReview.visibleTotalMinor, fixtureTotal);
    assert.deepEqual(textReview.draft.lines.map(({ supplierCode, quantity, unitCostMinor }) => [supplierCode, quantity, unitCostMinor]),
      fixtureRows.map(({ supplierCode, quantity, unitCostMinor }) => [supplierCode, quantity, unitCostMinor]));
    checked(await graphql(
      "mutation SaveChatReview($input: InvoiceReviewInput!) { saveInvoiceReview(input: $input) { id } }",
      { input: { rfqId: chatRfq.id, revision: textReview.revision, ...textReview.draft, lines: textReview.draft.lines.map((line) => ({
        ...line, acknowledgedUnmapped: !line.variantId,
      })) } }, worker,
    ));
    const corrected = await review(chatRfq.id, worker);
    const approved = await invoke("approve_invoice_review", {
      rfqId: chatRfq.id, revision: corrected.revision, comparisonToken: corrected.comparisonToken, acknowledgeWarnings: true,
    }, cast) as { applied: boolean; purchaseId: string | null };
    assert(approved.applied && approved.purchaseId);
    console.log("Pasted chat invoice created a draft PO through Cast.");
  }

  const manualRfq = checked(await graphql<{ saveAiRfq: { id: string } }>(saveRfqQuery, { input: {
    vendorId, lines: [{ sourceKind: "notes", description: "Synthetic manual conversion", quantity: 1 }],
  } }, owner)).saveAiRfq;
  const manualQuery = "mutation Manual($id: ID!) { convertRfqToPurchase(rfqId: $id) { id } }";
  const manualResults = await Promise.all([0, 1].map(async () =>
    checked(await graphql<{ convertRfqToPurchase: { id: string } }>(manualQuery, { id: manualRfq.id }, worker)).convertRfqToPurchase.id));
  assert.equal(manualResults[0], manualResults[1]);
  console.log("Concurrent manual conversion retained the same RFQ-to-PO link.");
} finally {
  const results = await Promise.allSettled(restores.map((restore) => restore()));
  await pool.end();
  const failed = results.filter((result) => result.status === "rejected");
  if (failed.length) throw new AggregateError(failed.map((result) => result.reason), "Could not restore dev agents.");
}
