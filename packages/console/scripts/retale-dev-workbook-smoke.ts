import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { mkdtemp, copyFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RetaleClient } from "../../cast/client.ts";
import { invoke } from "../../cast/index.ts";
import { checked, db, graphql, login, pool } from "./retale-dev-smoke-client.ts";

const workbook = process.env.RETALE_SAMPLE_PRICELIST;
const live = process.argv.includes("--live");
const origin = "http://127.0.0.1:13000";
process.env.RETALE_CAST_API_URL = origin;
const attachments = await mkdtemp(join(tmpdir(), "retale-dev-workbook-"));
process.env.RETALE_CAST_ATTACHMENTS_DIR = attachments;
const assign = "mutation Assign($id: ID!) { assignAgent(task: vendor_pricelist_extraction, agentId: $id) { agentId } }";
const prior = await db.query.agentAssignments.findFirst({ where: (table, { eq }) => eq(table.task, "vendor_pricelist_extraction") });
let agentId: string | undefined;


type Review = {
  revision: number; status: string; approvalCount: number; question: string | null; errorMessage: string | null;
  warnings: string[]; events: { kind: string }[];
  rows: {
    vendorCode: string; priceMinor: number | null; selected: boolean; excluded: boolean | null;
    source: { sheet: string; row: number; priceCell: string } | null;
  }[];
};

function assertProductSheets(task: Review, columns: Record<string, string>) {
  assert(!task.errorMessage, task.errorMessage ?? undefined);
  assert(!task.question, task.question ?? undefined);
  const counts: Record<string, number> = {};
  for (const { source } of task.rows) {
    assert(source);
    assert.equal(source.priceCell, `${columns[source.sheet]}${source.row}`);
    counts[source.sheet] = (counts[source.sheet] ?? 0) + 1;
  }
  assert.deepEqual(counts, { SPAREPARTS: 1242, "BAN DALAM": 10, "AKI QUANTUM": 3 });
  assert(task.warnings.includes("Skipped PROGRAM."));
}

try {
  const { accessToken: owner } = await login("dev-owner");
  const cast = new RetaleClient(origin, undefined, owner);
  async function send(id: string, revision: number, message: string) {
    return invoke("message_pricelist_review", { id, revision, message }, cast);
  }
  async function upload(vendorId: string, file: string) {
    const result = await invoke("start_pricelist_review", { vendorId, file }, cast) as { id: string };
    return result.id;
  }
  async function makeVendor(prefix: string) {
    return checked(await graphql<{ createVendor: { id: string } }>(
      "mutation Vendor($name: String!) { createVendor(name: $name) { id } }",
      { name: `${prefix} ${randomUUID().slice(0, 8)}` }, owner,
    )).createVendor.id;
  }
  async function readTask(id: string) {
    return checked(await graphql<{ catalogTask: Review }>(`query Task($id: ID!) {
      catalogTask(id: $id) { revision status approvalCount question errorMessage warnings events { kind }
        rows { vendorCode priceMinor selected excluded source { sheet row priceCell } } }
    }`, { id }, owner)).catalogTask;
  }
  async function catalog(vendorId: string) {
    return checked(await graphql<{ catalogItems: { vendorCode: string; priceMinor: number }[] }>(
      "query Items($vendor: ID!) { catalogItems(vendorId: $vendor) { vendorCode priceMinor } }", { vendor: vendorId }, owner,
    )).catalogItems;
  }

  const baseUrl = live ? process.env.RETALE_AGENT_INVOICE_BASE_URL?.trim() : "http://fixture:3000/v1";
  const model = live ? process.env.RETALE_DEV_INVOICE_MODEL?.trim() : "retale-fixture-vision";
  assert(baseUrl && model, "Load the dev agent environment before running the live workbook test.");
  if (live) {
    const endpoint = new URL(baseUrl);
    assert(!model.startsWith("retale-fixture-") && endpoint.hostname !== "fixture" && endpoint.port !== "13002");
  }
  const { saveAgent: agent } = checked(await graphql<{ saveAgent: { id: string } }>(
    "mutation Agent($input: AgentInput!) { saveAgent(input: $input) { id } }",
    { input: { name: `Workbook chat test ${randomUUID()}`, apiKind: "openai_chat_completions", baseUrl, model,
      credentialRef: live ? "RETALE_AGENT_INVOICE_KEY" : "RETALE_AGENT_FIXTURE_KEY", vision: true, text: true } }, owner,
  ));
  agentId = agent.id;
  checked(await graphql(assign, { id: agentId }, owner));

  if (workbook) {
    const vendor = await makeVendor("Federal workbook chat (dev)");
    const file = basename(workbook);
    await copyFile(workbook, join(attachments, file));
    const id = await upload(vendor, file);
    const initial = await readTask(id);
    const expectedInvoiceColumns = { SPAREPARTS: "N", "BAN DALAM": "I", "AKI QUANTUM": "I" };
    assertProductSheets(initial, expectedInvoiceColumns);
    await send(id, initial.revision, "Use HET for the price on all three product sheets.");
    const retail = await readTask(id);
    assertProductSheets(retail, { SPAREPARTS: "J", "BAN DALAM": "E", "AKI QUANTUM": "E" });
    assert.equal(retail.rows.find((row) => row.source?.priceCell === "J5" && row.vendorCode === "FP-6000")?.priceMinor, 15000);

    await send(id, retail.revision, "Use ON FAKTUR for the price on all three product sheets.");
    const invoice = await readTask(id);
    assertProductSheets(invoice, expectedInvoiceColumns);
    const reopened = await invoke("get_pricelist_review", { id, search: "SPAREPARTS!N5" }, cast) as { rows: { items: Review["rows"] } };
    assert.equal(reopened.rows.items.find((row) => row.vendorCode === "FP-6000")?.priceMinor, 10200);
    assert.equal(invoice.rows.filter((row) => row.source?.sheet === "BAN DALAM").at(0)?.priceMinor, 25200);
    assert.equal(invoice.rows.filter((row) => row.source?.sheet === "AKI QUANTUM").at(0)?.priceMinor, 127925);
    assert.equal((await catalog(vendor)).length, 0);
    assert(!invoice.events.some((event) => event.kind === "applied"));
    console.log("Cast reopened the 1,255-row workbook, skipped PROGRAM, and switched from HET to ON FAKTUR. Federal catalog untouched.");
  }

  const syntheticVendor = await makeVendor("Synthetic chat approval");
  const syntheticFile = "synthetic-chat-approval.csv";
  await writeFile(join(attachments, syntheticFile), "code,name,unit,price\nSYN-CLIP,Synthetic clip,pcs,1200\nSYN-HOLD,Synthetic hold,pcs,\n");
  const syntheticId = await upload(syntheticVendor, syntheticFile);
  const before = await readTask(syntheticId);
  await send(syntheticId, before.revision, "Set the price of SYN-CLIP to Rp 1250.50.");
  const synthetic = await readTask(syntheticId);
  assert.equal(synthetic.approvalCount, 1);
  assert.equal(synthetic.rows.find((row) => row.vendorCode === "SYN-CLIP")?.priceMinor, 1250.5);
  assert.equal((await catalog(syntheticVendor)).length, 0);

  await assert.rejects(invoke("approve_pricelist_review", { id: syntheticId, revision: before.revision }, cast), /revision|changed|reload/i);
  const approved = await invoke("approve_pricelist_review", { id: syntheticId, revision: synthetic.revision }, cast) as { status: string };
  assert.equal(approved.status, "confirmed");
  assert.deepEqual(await catalog(syntheticVendor), [{ vendorCode: "SYN-CLIP", priceMinor: 1250.5 }]);
  console.log("Explicit Cast approval applied only the clean synthetic row and rejected a stale revision.");
} finally {
  try {
    if (agentId) {
      if (prior) await pool.execute("UPDATE agent_assignments SET agent_id = ? WHERE task = 'vendor_pricelist_extraction' AND agent_id = ?", [prior.agentId, agentId]);
      else await pool.execute("DELETE FROM agent_assignments WHERE task = 'vendor_pricelist_extraction' AND agent_id = ?", [agentId]);
      await pool.execute("DELETE FROM agents WHERE id = ?", [agentId]);
    }
  } finally {
    await rm(attachments, { recursive: true, force: true });
    await pool.end();
  }
}
