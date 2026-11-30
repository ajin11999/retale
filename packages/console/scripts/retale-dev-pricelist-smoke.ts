import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";
import sharp from "sharp";
import { fixtureAmbiguousPricelistWorkbook, fixtureHeldRowsPricelistWorkbook, fixturePricelistWorkbook } from "../../api/scripts/retale-dev-fixture.ts";
import { checked, db, graphql, login, pool } from "./retale-dev-smoke-client.ts";

type Row = {
  source: { sheet: string; priceCell: string } | null; key: string; vendorCode: string; name: string; unitText: string; priceMinor: number | null;
  moq: number | null; note: string; selected: boolean; excluded: boolean | null; matchedItemId: string | null; issues: string[];
};
type Task = {
  id: string; status: string; revision: number; modelUsed: string | null; errorMessage: string | null;
  running: boolean; activeRunId: string | null;
  approvalCount: number; question: string | null;
  rows: Row[]; warnings: string[]; events: { kind: string; message: string; revision: number | null }[];
};

const api = "http://127.0.0.1:13000";
const assignment = "vendor_pricelist_extraction";
const fixtureToken = process.env.RETALE_AGENT_FIXTURE_KEY;
const taskFields = `id status revision modelUsed errorMessage running activeRunId approvalCount question warnings
  rows { key vendorCode name unitText priceMinor moq note selected excluded matchedItemId issues source { sheet priceCell } }
  events { kind message revision }`;
const taskQuery = `query Task($id: ID!) { catalogTask(id: $id) { ${taskFields} } }`;
const apply = `mutation Apply($id: ID!, $revision: Int!) { applyCatalogTask(id: $id, revision: $revision) { ${taskFields} } }`;
const cancel = `mutation Cancel($id: ID!, $runId: ID!) { cancelCatalogTask(id: $id, runId: $runId) { ${taskFields} } }`;
const removeTask = "mutation DeleteTask($id: ID!, $revision: Int!) { deleteCatalogTask(id: $id, revision: $revision) }";
const assign = "mutation Assign($id: ID!) { assignAgent(task: vendor_pricelist_extraction, agentId: $id) { agentId } }";
let agentId: string | undefined;
let owner: string | undefined;
const previous = await db.query.agentAssignments.findFirst({ where: (table, { eq }) => eq(table.task, assignment) });

async function getTask(id: string) {
  return checked(await graphql<{ catalogTask: Task }>(taskQuery, { id }, owner)).catalogTask;
}
async function getTraces() {
  const response = await fetch("http://127.0.0.1:13002/requests", { headers: { authorization: `Bearer ${fixtureToken}` } });
  assert(response.ok);
  return (await response.json() as { kind: string; model: string; report?: string }[]).filter((entry) => entry.kind === "pricelist");
}
async function upload(vendorId: string, name: string, mimeType: string, data: Uint8Array) {
  const body = new FormData();
  body.set("vendorId", vendorId);
  body.set("task", "true");
  body.set("file", new File([Buffer.from(data)], name, { type: mimeType }));
  const response = await fetch(`${api}/catalog-imports`, { method: "POST", headers: { authorization: `Bearer ${owner}` }, body });
  assert(response.ok, `Catalog upload returned HTTP ${response.status}.`);
  return ((await response.json()) as { importId: string }).importId;
}

async function send(id: string, message: string) {
  const revision = (await getTask(id)).revision;
  return checked(await graphql<{ sendCatalogTaskMessage: Task }>(
    `mutation Message($id:ID!,$revision:Int!,$message:String!) {
      sendCatalogTaskMessage(id:$id,revision:$revision,message:$message){${taskFields}}
    }`, { id, revision, message }, owner,
  )).sendCatalogTaskMessage;
}

async function afterExtraction(id: string) {
  await expect.poll(async () => (await getTask(id)).running, { timeout: 45_000 }).toBe(false);
  return getTask(id);
}

try {
  assert(fixtureToken, "Use the isolated retale-dev environment.");
  const tokens = await login("dev-owner");
  owner = tokens.accessToken;
  const worker = (await login("dev-worker")).accessToken;
  const vendorName = `Synthetic pricelist ${randomUUID()}`;
  const { createVendor: vendor } = checked(await graphql<{ createVendor: { id: string } }>(
    "mutation Vendor($name: String!) { createVendor(name: $name) { id } }",
    { name: vendorName }, owner,
  ));
  const catalogItems = async () => checked(await graphql<{ catalogItems: { id: string; vendorCode: string; priceMinor: number }[] }>(
    "query Catalog($vendor: ID!) { catalogItems(vendorId: $vendor) { id vendorCode priceMinor } }", { vendor: vendor.id }, owner,
  )).catalogItems;
  for (const [code, name] of [["PL-UPDATE", "Synthetic washer"], ["PL-AMBIGUOUS", "Clamp A"], ["PL-AMBIGUOUS", "Clamp B"], ["PL-UNIT", "Synthetic spacer"]]) {
    checked(await graphql(
      `mutation Item($vendor: ID!, $code: String!, $name: String!) {
        createCatalogItem(vendorId: $vendor, vendorCode: $code, name: $name, unitText: "pcs", priceMinor: 1000) { id }
      }`, { vendor: vendor.id, code, name }, owner,
    ));
  }
  const traceCount = (await getTraces()).length;
  const workbook = fixturePricelistWorkbook();
  const sheet = await upload(vendor.id, "synthetic-dealer-prices.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", workbook);
  const extracted = await getTask(sheet);
  assert.equal(extracted.modelUsed, "xlsx");
  assert.equal(extracted.rows.length, 8);
  assert.equal((await getTraces()).length, traceCount);
  assert(extracted.warnings.some((warning) => warning.includes("Worksheet Dealer prices")));
  assert(extracted.warnings.some((warning) => warning.includes("Worksheet Other prices")));
  assert.equal(extracted.rows[1]?.priceMinor, 1_250_000.25);
  assert(extracted.rows[2]?.issues.some((issue) => issue.includes("Multiple catalog rows")));
  assert(extracted.rows[3]?.issues.some((issue) => issue.includes("existing catalog unit")));
  assert(extracted.rows[4]?.issues.some((issue) => issue.includes("IDR price")));
  assert(extracted.rows[5]?.issues.some((issue) => issue.includes("more than once")));
  assert.equal((await catalogItems()).length, 4);
  assert((await getTask(sheet)).events.some((entry) => entry.kind === "uploaded"));

  const explained = await send(sheet, 'What do you mean by "This code or name appears more than once in the file."?');
  assert.match(explained.events.at(-1)?.message ?? "", /PL-DUPLICATE appears at Dealer prices row 7, Dealer prices row 8/);
  assert.equal(explained.revision, extracted.revision);
  assert.equal(explained.approvalCount, extracted.approvalCount);
  assert.deepEqual(explained.rows, extracted.rows);
  assert.equal((await catalogItems()).length, 4);

  const unauthorized = await graphql(taskQuery, { id: sheet }, worker);
  assert.equal(unauthorized.errors?.[0]?.extensions?.code, "FORBIDDEN");
  assert.equal((await fetch(`${api}/catalog-imports/${sheet}/source`, { headers: { authorization: `Bearer ${worker}` } })).status, 403);
  const sourceResponse = await fetch(`${api}/catalog-imports/${sheet}/source`, { headers: { authorization: `Bearer ${owner}` } });
  assert.equal(sourceResponse.status, 200);
  assert(Buffer.from(workbook).equals(Buffer.from(await sourceResponse.arrayBuffer())));
  assert.equal(sourceResponse.headers.get("cache-control"), "private, no-store");
  assert.equal(extracted.approvalCount, 3);

  const saveLegacyReview = async (task: Task, rows: Row[]) => checked(await graphql<{ saveCatalogTaskReview: Task }>(
    `mutation Save($id: ID!, $revision: Int!, $rows: [CatalogTaskRowEdit!]!) {
      saveCatalogTaskReview(id: $id, revision: $revision, rows: $rows) { ${taskFields} }
    }`, { id: task.id, revision: task.revision, rows: rows.map(({ key, vendorCode, name, unitText, priceMinor, moq, note, selected }) =>
      ({ key, vendorCode, name, unitText, priceMinor, moq, note, selected })) }, owner,
  )).saveCatalogTaskReview;
  const approved = await saveLegacyReview(extracted, extracted.rows.map((row) => ({
    ...row, selected: row.selected && row.vendorCode !== "OMIT",
    priceMinor: row.vendorCode === "PL-NEW" ? 4500.25 : row.priceMinor,
  })));
  assert.equal(approved.revision, 2);
  assert.equal(approved.rows.filter((row) => row.selected).length, 2);
  assert.equal((await getTask(sheet)).rows.find((row) => row.vendorCode === "PL-NEW")?.priceMinor, 4500.25);
  assert.equal((await graphql(apply, { id: sheet, revision: 1 }, owner)).errors?.[0]?.extensions?.code, "CONFLICT");
  assert.equal((await graphql(apply, { id: sheet, revision: approved.revision }, worker)).errors?.[0]?.extensions?.code, "FORBIDDEN");
  const legacyConfirm = await graphql(`mutation Confirm($vendor: ID!, $id: ID!) {
    confirmCatalogImport(vendorId: $vendor, importId: $id, rows: []) { created }
  }`, { vendor: vendor.id, id: sheet }, owner);
  assert.equal(legacyConfirm.errors?.[0]?.extensions?.code, "INVALID_INPUT");

  const [update] = (await catalogItems()).filter(({ vendorCode }) => vendorCode === "PL-UPDATE");
  assert(update);
  checked(await graphql("mutation Edit($id: ID!) { updateCatalogItem(id: $id, priceMinor: 1100) { id } }", { id: update.id }, owner));
  assert.equal((await graphql(apply, { id: sheet, revision: approved.revision }, owner)).errors?.[0]?.extensions?.code, "CONFLICT");
  const refreshed = await saveLegacyReview(approved, approved.rows);
  assert.equal(refreshed.revision, 3);
  const results = await Promise.all([0, 1].map(() => graphql<{ applyCatalogTask: Task }>(
    apply, { id: sheet, revision: 3 }, owner,
  )));
  for (const result of results) assert.equal(checked(result).applyCatalogTask.status, "confirmed");
  const applied = await getTask(sheet);
  const appliedDelete = await graphql(removeTask, { id: sheet, revision: applied.revision }, owner);
  assert.equal(appliedDelete.errors?.[0]?.extensions?.code, "INVALID_INPUT");
  assert.equal(applied.events.filter((entry) => entry.kind === "applied").length, 1);
  assert(applied.events.at(-1)?.message.includes("Created 1, updated 1, skipped 6."));
  const catalog = await catalogItems();
  assert.equal(catalog.length, 5);
  assert.equal(catalog.find((item) => item.id === update.id)?.priceMinor, 1200);
  assert.equal(catalog.find((item) => item.vendorCode === "PL-NEW")?.priceMinor, 4500.25);
  const priceHistory = async (id: string) => checked(await graphql<{ catalogPriceHistory: { priceMinor: number }[] }>(
    "query History($id: ID!) { catalogPriceHistory(itemId: $id) { priceMinor } }", { id }, owner,
  )).catalogPriceHistory.map((row) => row.priceMinor).sort((a, b) => a - b);
  assert.deepEqual(await priceHistory(update.id), [1000, 1100, 1200]);
  console.log("Spreadsheet, editable saved review, warnings, permissions, catalog conflict, and concurrent approval passed.");

  const heldTaskId = await upload(vendor.id, "synthetic-held-rows.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    fixtureHeldRowsPricelistWorkbook());
  const heldTask = await getTask(heldTaskId);
  const manualSelection = await saveLegacyReview(heldTask, heldTask.rows.map((row) => ({
    ...row, selected: row.selected && row.vendorCode !== "PL-LEFT-OUT",
  })));
  assert.equal(manualSelection.approvalCount, 1);
  const askHeld = (message: string) => send(heldTaskId, message);
  const tracesBeforeHeld = await getTraces();
  const help = await askHeld("What should I do with the helded rows?");
  assert.equal(help.revision, manualSelection.revision);
  assert.match(help.events.at(-1)?.message ?? "", /Keep Sheet1 row 4/);
  const combined = await askHeld("use what is on the list");
  assert.equal(combined.revision, help.revision + 1);
  assert.match(combined.events.at(-1)?.message ?? "", /Kept one copy in each of 1 identical group/);
  assert.match(combined.events.at(-1)?.message ?? "", /Sheet1 row 4 · Synthetic cap · Rp 900/);
  assert.match(combined.events.at(-1)?.message ?? "", /Sheet1 row 5 · Synthetic cap · Rp 950/);
  assert.deepEqual(combined.rows.filter((row) => row.vendorCode === "PL-SAME").map((row) => [row.priceMinor, row.selected, !!row.excluded]),
    [[500, true, false], [500, false, true]]);
  assert.equal(combined.rows.find((row) => row.vendorCode === "PL-LEFT-OUT")?.selected, false);
  const reaffirmed = await askHeld("Use the held rows");
  assert.equal(reaffirmed.revision, combined.revision);
  assert.match(reaffirmed.events.at(-1)?.message ?? "", /Keep Sheet1 row 4/);
  const invalidChoice = await askHeld("Keep Sheet1 row 99");
  assert.equal(invalidChoice.revision, combined.revision);
  assert.match(invalidChoice.events.at(-1)?.message ?? "", /couldn’t match that worksheet row/);
  const chosen = await askHeld("Keep Sheet1 row 5");
  assert.equal(chosen.revision, combined.revision + 1);
  assert.deepEqual(chosen.rows.filter((row) => row.vendorCode === "PL-CONFLICT").map((row) => [row.priceMinor, row.selected, !!row.excluded]),
    [[900, false, true], [950, true, false]]);
  const skipped = await askHeld("Skip the held rows");
  assert.equal(skipped.revision, chosen.revision + 1);
  assert.equal(skipped.approvalCount, 3);
  assert.equal(skipped.rows.filter((row) => row.excluded).length, 4);
  assert(!skipped.events.some((entry) => entry.kind === "applied"));
  assert.deepEqual(await getTraces(), tracesBeforeHeld);
  assert.deepEqual(await catalogItems(), catalog);
  console.log("Held rows explained, identical entries combined, conflicting prices chosen by worksheet row, and the draft reopened without applying prices.");

  const noChangeFile = new FormData();
  noChangeFile.set("vendorId", vendor.id);
  noChangeFile.set("file", new File(["code,name,unit,price,moq\nPL-UPDATE,Synthetic washer,pcs,1200,10"], "same-price.csv"));
  const legacyPreview = await fetch(`${api}/catalog-imports`, { method: "POST", body: noChangeFile, headers: { authorization: `Bearer ${owner}` } });
  assert(legacyPreview.ok);
  const { importId } = await legacyPreview.json() as { importId: string };
  checked(await graphql(`mutation Confirm($vendor: ID!, $id: ID!, $item: ID!) {
    confirmCatalogImport(vendorId: $vendor, importId: $id, rows: [{vendorCode: "PL-UPDATE", name: "Synthetic washer",
      unitText: "pcs", priceMinor: 1200, moq: 10, matchedItemId: $item}]) { updated }
  }`, { vendor: vendor.id, id: importId, item: update.id }, owner));
  assert.deepEqual(await priceHistory(update.id), [1000, 1100, 1200]);

  const { saveAgent: agent } = checked(await graphql<{ saveAgent: { id: string } }>(`mutation Agent($input: AgentInput!) {
    saveAgent(input: $input) { id }
  }`, { input: {
    name: `Synthetic pricelist fixture ${randomUUID()}`, apiKind: "openai_chat_completions", baseUrl: "http://fixture:3000/v1",
    model: "retale-fixture-vision", credentialRef: "RETALE_AGENT_FIXTURE_KEY", vision: true, text: true,
  } }, owner));
  agentId = agent.id;
  checked(await graphql(assign, { id: agentId }, owner));

  const ambiguous = await upload(vendor.id, "synthetic-tire-layout.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    fixtureAmbiguousPricelistWorkbook());
  // Simulate an empty saved review from the old importer, like the screenshot.
  await pool.execute("UPDATE vendor_catalog_task_events SET draft_json = ?, message = ? WHERE import_id = ? AND revision = 1",
    [JSON.stringify({ rows: [], warnings: [] }), "Choose the worksheet and columns to start the review.", ambiguous]);
  const partial = await send(ambiguous, "let me review");
  assert.equal(partial.rows[0]?.source?.sheet, "Synthetic Tire");
  assert.equal(partial.rows[0]?.source?.priceCell, "D3");
  assert.equal(partial.revision, 2);
  assert.equal(partial.approvalCount, 0);
  assert.match(partial.question ?? "", /Synthetic Tube.*(?:HET|ON FAKTUR CBD)/);
  assert.equal(partial.rows[0]?.priceMinor, 105000);
  const reason = await send(ambiguous, "Why is approval held?");
  assert.equal(reason.events.at(-1)?.message, "Approval is held while I wait for a price choice.");
  assert.equal(reason.revision, partial.revision);
  const held = await send(ambiguous, "use what is on the list");
  assert.equal(held.events.at(-1)?.message, partial.question);
  assert.equal(held.revision, partial.revision);
  const repeat = await send(ambiguous, "can you show me here in this conversation?");
  assert.match(repeat.events.at(-1)?.message ?? "", /Here’s the current review of 1 row\./);
  assert.equal(repeat.revision, partial.revision);
  const narrowed = await send(ambiguous, "Use ON FAKTUR on the tire sheet only.");
  assert.equal(narrowed.approvalCount, 1);
  assert.equal(narrowed.revision, 3);
  assert.equal(narrowed.question, null);
  assert.equal(narrowed.rows[0]?.vendorCode, "SYN-TIRE");
  assert.equal((await catalogItems()).length, 5);
  console.log("A synthetic ASPIRA-style workbook recovered the saved review, showed verified prices despite an invalid model mapping, and kept approval gated until the buyer clarified.");

  const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#698db5" } }).png().toBuffer();
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage().drawText("RETALE SYNTHETIC DIGITAL PAGE - Vendor pricelist with expected IDR rows", { x: 20, y: 350, font, size: 10 });
  pdf.addPage().drawImage(await pdf.embedPng(image), { x: 20, y: 350, width: 120, height: 120 });
  const mixed = await upload(vendor.id, "synthetic-mixed-prices.pdf", "application/pdf", await pdf.save());
  assert.deepEqual((await afterExtraction(mixed)).rows.map((row) => row.vendorCode), ["RF-DIGITAL", "RF-PHOTO"]);
  assert.equal((await getTraces()).at(-1)?.report, "mixed PDF");

  const longPdf = await PDFDocument.create();
  const longFont = await longPdf.embedFont(StandardFonts.Helvetica);
  const scan = await longPdf.embedPng(image);
  for (let number = 1; number <= 13; number++) {
    const current = longPdf.addPage();
    if (number === 11) current.drawImage(scan, { x: 20, y: 350, width: 120, height: 120 });
    else current.drawText(`RETALE LONG PDF FIXTURE - Synthetic price list rows, page ${number}`, { x: 20, y: 350, size: 10, font: longFont });
  }
  const beforePdf = (await getTraces()).length;
  const longTaskId = await upload(vendor.id, "synthetic-13-page-pricelist.pdf", "application/pdf", await longPdf.save());
  const longTask = await afterExtraction(longTaskId);
  assert.equal(longTask.approvalCount, 11);
  assert(longTask.warnings.includes("Read all 13 PDF pages in 2 batches."));
  assert.equal(longTask.revision, 1);
  assert.deepEqual(longTask.rows.map((row) => row.priceMinor), Array.from({ length: 13 }, (_, index) => 1001 + index));
  assert(longTask.rows.filter((row) => row.vendorCode === "PDF-SHARED").every((row) =>
    !row.selected && row.issues.some((issue) => issue.includes("more than once"))));
  assert.deepEqual((await getTraces()).slice(beforePdf).map(({ report }) => report), ["long PDF 1–10", "long PDF 11–13"]);

  await send(longTaskId, "Simulate failure on the final PDF batch.");
  const failedPdf = await afterExtraction(longTaskId);
  assert.match(failedPdf.errorMessage ?? "", /PDF pages 11–13: The agent returned HTTP 503/);
  assert.equal(failedPdf.revision, 1);
  assert.deepEqual(failedPdf.rows, longTask.rows);
  assert.equal(failedPdf.approvalCount, 0);
  const beforeRecovery = (await getTraces()).length;
  await send(longTaskId, "Use the dealer price column.");
  const correctedPdf = await afterExtraction(longTaskId);
  assert.equal(correctedPdf.approvalCount, 11);
  assert.equal(correctedPdf.revision, 2);
  assert.deepEqual(correctedPdf.rows.map((row) => row.priceMinor), Array.from({ length: 13 }, (_, index) => 501 + index));
  assert.deepEqual((await getTraces()).slice(beforeRecovery).map(({ report }) => report),
    ["long PDF 1–10", "long PDF 11–13", "long PDF 11–12", "long PDF 13–13"]);
  assert(correctedPdf.warnings.includes("Read all 13 PDF pages in 3 batches."));
  assert.deepEqual((await getTask(longTaskId)).rows, correctedPdf.rows);
  assert(!correctedPdf.events.some((event) => event.kind === "applied"));
  assert.equal((await catalogItems()).length, 5);
  console.log("A 13-page mixed PDF produced one review. An HTTP error preserved the draft, and a transport failure recovered in smaller requests.");

  const beforeCancelTraces = (await getTraces()).length;
  await send(longTaskId, "Hold this extraction for cancellation.");
  await expect.poll(async () => (await getTraces()).length).toBe(beforeCancelTraces + 1);
  const active = await getTask(longTaskId);
  assert(active.activeRunId && active.running);
  const activeDelete = await graphql(removeTask, { id: longTaskId, revision: active.revision }, owner);
  assert.equal(activeDelete.errors?.[0]?.extensions?.code, "CONFLICT");
  const unauthorizedCancel = await graphql(cancel, { id: longTaskId, runId: active.activeRunId }, worker);
  assert.equal(unauthorizedCancel.errors?.[0]?.extensions?.code, "FORBIDDEN");
  const stopped = checked(await graphql<{ cancelCatalogTask: Task }>(
    cancel, { id: longTaskId, runId: active.activeRunId }, owner,
  )).cancelCatalogTask;
  assert.match(stopped.events.at(-1)?.message ?? "", /Extraction cancelled/);
  assert.equal(stopped.revision, correctedPdf.revision);
  assert.equal(stopped.activeRunId, null);
  assert.equal(stopped.running, false);
  assert.equal(stopped.status, "ready");
  assert.equal(stopped.approvalCount, correctedPdf.approvalCount);
  assert.deepEqual(stopped.rows, correctedPdf.rows);

  const nextRun = await send(longTaskId, "Hold this extraction for cancellation.");
  assert(nextRun.activeRunId && nextRun.activeRunId !== active.activeRunId);
  const staleCancel = await graphql(cancel, { id: longTaskId, runId: active.activeRunId }, owner);
  assert.equal(staleCancel.errors?.[0]?.extensions?.code, "CONFLICT");
  checked(await graphql(cancel, { id: longTaskId, runId: nextRun.activeRunId }, owner));
  await send(longTaskId, "Retry");
  const rerun = await afterExtraction(longTaskId);
  assert.equal(rerun.revision, correctedPdf.revision + 1);
  assert.deepEqual(rerun.rows, correctedPdf.rows);
  assert.equal(rerun.events.filter((entry) => entry.kind === "uploaded").length, 1);
  assert(!rerun.events.some((entry) => entry.kind === "applied"));
  assert.deepEqual(await catalogItems(), catalog);
  console.log("Cancelled a running extraction, preserved its review, rejected stale and unauthorized cancels, and retried without the cancelled instructions.");

  const deletion = { id: longTaskId, revision: rerun.revision };
  assert.equal((await graphql(removeTask, deletion, worker)).errors?.[0]?.extensions?.code, "FORBIDDEN");
  assert.equal((await graphql(removeTask, { ...deletion, revision: deletion.revision - 1 }, owner)).errors?.[0]?.extensions?.code, "CONFLICT");
  checked(await graphql(removeTask, deletion, owner));
  assert.equal((await graphql(taskQuery, { id: longTaskId }, owner)).errors?.[0]?.extensions?.code, "NOT_FOUND");
  assert.equal((await fetch(`${api}/catalog-imports/${longTaskId}/source`, { headers: { authorization: `Bearer ${owner}` } })).status, 404);
  assert.deepEqual(await catalogItems(), catalog);
  console.log("Deleted an in-review pricelist task and its source, with applied tasks protected.");

  const photo = await upload(vendor.id, "synthetic-photo.png", "image/png", image);
  assert.equal((await afterExtraction(photo)).rows[0]?.priceMinor, 1500);
  await send(photo, "Use the dealer price column.");
  assert.equal((await afterExtraction(photo)).rows[0]?.priceMinor, 1250);
  const prior = checked(await graphql<{ catalogTaskRevision: { rows: Row[] } }>(
    "query Old($id:ID!){catalogTaskRevision(id:$id,revision:1){rows{priceMinor}}}", { id: photo }, owner,
  )).catalogTaskRevision;
  assert.equal(prior.rows[0]?.priceMinor, 1500);
  await send(photo, "simulate provider error");
  const failed = await afterExtraction(photo);
  assert.match(failed.errorMessage ?? "", /The agent returned HTTP 503/);
  assert.equal(failed.rows[0]?.priceMinor, 1250);
  assert(failed.events.some((event) => event.message === "Use the dealer price column."));
  assert.equal((await getTask(photo)).revision, 2);
  assert.equal((await catalogItems()).length, 5);
  console.log("Mixed text and scanned PDF, photo correction, history, and model failure recovery passed.");
} finally {
  try {
    if (agentId) {
      if (previous && owner) checked(await graphql(assign, { id: previous.agentId }, owner));
      else await pool.execute("DELETE FROM agent_assignments WHERE task = ? AND agent_id = ?", [assignment, agentId]);
      await pool.execute("DELETE FROM agents WHERE id = ?", [agentId]);
    }
  } finally {
    await pool.end();
  }
}
