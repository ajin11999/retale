// Run from the repository root using scripts/retale-dev-host.sh and .env.retale-dev.agents.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureCastInvoicePdf, fixtureCastPricelistWorkbook } from "../../api/scripts/retale-dev-fixture.ts";
import { checked, graphql, login, pool } from "../../console/scripts/retale-dev-smoke-client.ts";
import { withDevCastAgents } from "./dev-agents.ts";
import { runClient } from "./native-clients.ts";

const root = await mkdtemp(join(tmpdir(), "retale-cast-native-"));
const mark = crypto.randomUUID().slice(0, 12);
const vendor = `Synthetic Cast ${mark}`;
let token = "";
let refreshToken = "";
let vendorId = "";
type SavedTask = { id: string; revision: number; rows: { vendorCode: string; priceMinor: number; source: { priceCell: string; sheet: string } }[]; status: string };
const taskQuery = "query Read($id:ID!){catalogTask(id:$id){id revision status rows { vendorCode priceMinor source { sheet priceCell } }}}";
const graph = async <T>(q: string, args: Record<string, unknown> = {}) => checked(await graphql<T>(q, args, token));
const rfqs = async () => (await graph<{ rfqs: { id: string; rfqNumber: string; vendorId: string; status: string; purchaseId: string | null }[] }>(
  "query Rfqs{rfqs{id rfqNumber vendorId status purchaseId}}")).rfqs.filter(r => r.vendorId === vendorId);
const reviews = async () => (await graph<{ catalogTasks: { id: string; vendorId: string; revision: number }[] }>(
  "query Tasks{catalogTasks{id vendorId revision}}")).catalogTasks.filter(t => t.vendorId === vendorId);
const read = async (id: string) => (await graph<{ catalogTask: SavedTask }>(taskQuery, { id })).catalogTask;

async function run() {
  const sourceDir = join(root, "files");
  await mkdir(sourceDir);
  await writeFile(join(sourceDir, "invoice.pdf"), await fixtureCastInvoicePdf(mark));
  await writeFile(join(sourceDir, "prices.xlsx"), fixtureCastPricelistWorkbook());
  const add = await graph<{ createVendor: { id: string } }>("mutation Vendor($n:String!){createVendor(name:$n){id}}", { n: vendor });
  vendorId = add.createVendor.id;

  await runClient("opencode", root, token, ["find_vendors", "draft_rfq", "save_rfq_draft", "start_pricelist_review"],
    `Use the Retale tools for this synthetic dev task. First search vendors for the exact name "${vendor}". Draft an RFQ from the notes "2 synthetic clips" using draft_rfq. Save the unsent RFQ once for the vendor you found with those two clips as one notes line. Also start a pricelist review for the same vendor using staged file prices.xlsx. Opening instruction: Use column D headed price for all three product rows on Parts; skip PROGRAM. Stop after those four successful calls. Do not retry a create/save after success.`);
  const records = await rfqs();
  assert.equal(records.length, 1);
  const rfq = records[0]!;
  assert.equal(rfq.status, "draft"); assert.equal(rfq.purchaseId, null);
  const tasks = await reviews();
  assert.equal(tasks.length, 1);
  const initial = await read(tasks[0]!.id);
  assert.equal(initial.status, "ready");
  const row = initial.rows.find(r => r.vendorCode === "CAST-CLIP");
  assert.equal(row?.source.priceCell, "D2"); assert.equal(row.priceMinor, 15000);

  const calls = await runClient("codex", root, token, ["find_vendors", "get_rfq", "review_invoice", "get_pricelist_review", "message_pricelist_review"],
    `Use the Retale tools for these synthetic dev operations. Search for vendor "${vendor}". Reopen RFQ number ${rfq.rfqNumber} by number and review the staged PDF invoice.pdf against that RFQ. Include vendor text "Here is the invoice for two synthetic clips." with the file in the same review_invoice call. Reopen pricelist review ${initial.id}, revision ${initial.revision}. Call message_pricelist_review twice, in order: first "Which cell did the price for CAST-CLIP come from?", then "Use ON FAKTUR for the price." Use the current revision from the response. Report the cited cell and new price. Never apply a review.`);
  assert(calls.some(c => c.tool === "get_rfq" && c.input.rfqNumber === rfq.rfqNumber));
  const questions = calls.filter(c => c.tool === "message_pricelist_review");
  assert(questions.length >= 2);
  const answered = JSON.parse(questions[0]!.output);
  assert.equal(answered.revision, initial.revision);
  assert.match(answered.recentMessages.at(-1).message, /Parts!D2/i);
  const revised = await read(initial.id);
  assert.equal(revised.revision, initial.revision + 1);
  assert.equal(revised.status, "ready");
  assert.deepEqual(revised.rows.map(r => [r.source.sheet, r.source.priceCell, r.priceMinor]),
    [["Parts", "E2", 10200], ["Parts", "E3", 14700], ["Parts", "E4", 16800]]);
  const old = await graph<{ catalogTaskRevision: { rows: SavedTask["rows"] } }>(
    "query Old($id:ID!,$rev:Int!){catalogTaskRevision(id:$id,revision:$rev){rows{vendorCode priceMinor source{priceCell sheet}}}}", { id: initial.id, rev: initial.revision });
  assert.deepEqual(old.catalogTaskRevision.rows, initial.rows);
  const { rfqInvoiceReview: invoice } = await graph<{ rfqInvoiceReview: { rfqId: string; purchaseId: string | null; applied: boolean; sources: { mediaType: string }[]; draft: { lines: { supplierCode: string }[] } } }>(
    "query Invoice($id:ID!){rfqInvoiceReview(rfqId:$id){rfqId purchaseId applied sources{mediaType} draft{lines{supplierCode}}}}", { id: rfq.id });
  assert.equal(invoice.rfqId, rfq.id); assert.equal(invoice.applied, false); assert.equal(invoice.purchaseId, null);
  assert.deepEqual(invoice.sources.map(s => s.mediaType).sort(), ["application/pdf", "text/plain"]);
  assert(invoice.draft.lines.some(l => l.supplierCode === "CAST-CLIP"));
  const { catalogItems } = await graph<{ catalogItems: { id: string }[] }>("query Items($id:ID!){catalogItems(vendorId:$id){id}}", { id: vendorId });
  assert.equal(catalogItems.length, 0);
  console.log("Cross-client RFQ, two-source invoice, original spreadsheet source, corrected prices, revision history and empty catalog verified.");
}

async function cleanup() {
  if (vendorId && token) {
    for (const task of await reviews()) await graph("mutation Delete($id:ID!,$rev:Int!){deleteCatalogTask(id:$id,revision:$rev)}", { id: task.id, rev: task.revision });
    for (const r of await rfqs()) {
      assert.equal(r.status, "draft"); assert.equal(r.purchaseId, null);
      await graph("mutation Delete($id:ID!){deleteRfq(id:$id,draftOnly:true)}", { id: r.id });
    }
    await pool.execute("DELETE FROM vendors WHERE id=? AND name=?", [vendorId, vendor]);
  }
}
try {
  const auth = await login("dev-owner"); assert(auth);
  token = auth.accessToken; refreshToken = auth.refreshToken;
  await withDevCastAgents(token, async () => {
    try { await run(); }
    finally { await cleanup(); }
  });
} finally {
  try { if (refreshToken) await graph("mutation Close($t:String!){logout(refreshToken:$t)}", { t: refreshToken }); }
  finally { await pool.end(); await rm(root, { recursive: true, force: true }); }
}
