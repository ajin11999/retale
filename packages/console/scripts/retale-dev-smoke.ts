import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { RetaleClient } from "../../cast/client.ts";
import { invoke } from "../../cast/index.ts";
import { fixtureFormat, fixturePdf, fixtureRows, fixtureTotal, fixtureVendor } from "../../api/scripts/retale-dev-fixture.ts";

import { checked, db, graphql, login, pool, review, upload } from "./retale-dev-smoke-client.ts";

const apiOrigin = "http://127.0.0.1:13000";
process.env.RETALE_CAST_API_URL = apiOrigin;
const providerUrl = "http://127.0.0.1:13002";
const fixtureKey = process.env.RETALE_AGENT_FIXTURE_KEY;
assert(fixtureKey, "Use scripts/retale-dev-host.sh.");

type Trace = { model: string; kind: string; pages?: number; layout?: string; report?: string };
async function traces(kind: string) {
  const response = await fetch(`${providerUrl}/requests`, { headers: { authorization: `Bearer ${fixtureKey}` } });
  assert(response.ok);
  return ((await response.json()) as Trace[]).filter((trace) => trace.kind === kind);
}

const assignMutation = "mutation Assign($task: AgentTask!, $id: ID!) { assignAgent(task: $task, agentId: $id) { agentId } }";
const agentFields = "id name apiKind baseUrl model credentialRef vision text";
const saveAgent = "mutation Edit($input: AgentInput!) { saveAgent(input: $input) { id } }";
const applyMutation = "mutation Apply($id: ID!, $rev: Int!, $ack: Boolean!) { applyInvoiceReview(purchaseId: $id, revision: $rev, acknowledgeWarnings: $ack) { applied } }";
const seq = () => String(randomInt(100_000, 999_999));

try {
  const owner = await login("dev-owner");
  const worker = await login("dev-worker");
  const { agents, agentAssignments } = checked(await graphql<{
    agents: { id: string; name: string; apiKind: string; baseUrl: string; model: string; credentialRef: string; vision: boolean; text: boolean }[];
    agentAssignments: { task: string; agentId: string }[];
  }>(`query DevAgents { agents { ${agentFields} } agentAssignments { task agentId } }`, {}, owner.accessToken));
  const invoiceAgent = agents.find((agent) => agent.name === "Invoice Worker")!;
  const decision = agents.find((agent) => agent.name === "Decision Commander")!;
  assert(invoiceAgent?.vision && decision && !decision.vision);
  assert.equal(agentAssignments.find(({ task }) => task === "invoice_extraction")?.agentId, invoiceAgent.id);
  const { vendors } = checked(await graphql<{ vendors: { id: string; name: string }[] }>("query DevVendors { vendors { id name } }", {}, worker.accessToken));
  const vendorId = vendors.find(({ name }) => name === fixtureVendor)?.id;
  assert(vendorId);
  const { codesForVendor } = checked(await graphql<{ codesForVendor: { id: string }[] }>(
    "query Codes($id: ID!) { codesForVendor(vendorId: $id) { id } }", { id: vendorId }, owner.accessToken,
  ));
  assert.equal(codesForVendor.length, 23);

  const cast = new RetaleClient(apiOrigin, undefined, worker.accessToken);
  assert(checked(await graphql<{ testAgentConnection: boolean }>(
    "mutation Test($id:ID!){testAgentConnection(id:$id)}", { id: invoiceAgent.id }, owner.accessToken,
  )).testAgentConnection);
  assert.equal((await traces("test")).at(-1)?.pages, 1);
  const rejected = await graphql(assignMutation, { task: "invoice_extraction", id: decision.id }, owner.accessToken);
  assert.equal(rejected.errors?.[0]?.extensions?.code, "INVALID_INPUT");

  const serial = seq();
  const incomplete = await fixturePdf(serial);
  const { purchaseId } = await upload(incomplete, vendorId, worker.accessToken);
  const first = await review(purchaseId, worker.accessToken);
  assert.equal(first.visibleTotalMinor, fixtureTotal);
  assert.equal(first.draft.printedTotalMinor, fixtureTotal);
  assert.deepEqual(first.draft.lines.map((line) => line.supplierCode), fixtureRows.map((line) => line.supplierCode));
  assert.equal(first.draft.lines.filter((line) => line.variantId).length, 23);
  assert.equal(first.warnings.filter(({ code }) => code === "UNMAPPED_CODE").length, 9);
  assert.deepEqual(first.warnings.filter(({ row }) => row == null).map(({ code }) => code), ["MISSING_PAGES"]);
  assert.equal((await traces("invoice")).at(-1)?.model, "retale-fixture-vision");
  console.log("Verified 32 visible rows, 23 mapped, nine unmapped, equal totals, and an independent missing-page warning.");

  const alternate = await db.query.productVariants.findFirst({ where: (table, { eq }) => eq(table.sku, "SYN-DT-024") });
  assert(alternate);
  const mapping = checked(await graphql<{ setVendorVariantCode: { id: string } }>(
    "mutation Map($vendor: ID!, $variant: ID!) { setVendorVariantCode(vendorId: $vendor, variantId: $variant, code: \"DT-001\") { id } }",
    { vendor: vendorId, variant: alternate.id }, owner.accessToken,
  )).setVendorVariantCode;
  try {
    const ambiguous = await review(purchaseId, worker.accessToken);
    assert(ambiguous.warnings.some(({ code, row }) => code === "AMBIGUOUS_VARIANT" && row === 0));
  } finally {
    checked(await graphql("mutation Unmap($id: ID!) { deleteVendorVariantCode(id: $id) }", { id: mapping.id }, owner.accessToken));
  }

  const newInstructions = `Synthetic review ${serial}. Supplier code is the first column and pagination is in the header.`;
  checked(await graphql(
    "mutation Layout($id:ID!,$format:String!,$instructions:String!){saveVendorInvoiceProfile(vendorId:$id,format:$format,instructions:$instructions,expectedPages:2){version}}",
    { id: vendorId, format: fixtureFormat, instructions: newInstructions }, worker.accessToken,
  ));

  let count = (await traces("invoice")).length;
  const exact = await upload(incomplete, vendorId, worker.accessToken);
  assert.equal(exact.purchaseId, purchaseId);
  assert(exact.reused);
  assert.equal((await traces("invoice")).length, count);
  const scan = await upload(await fixturePdf(serial, false, true), vendorId, worker.accessToken);
  assert.equal(scan.purchaseId, purchaseId);
  assert(scan.reused);
  assert.equal((await traces("invoice")).at(-1)?.layout, newInstructions);

  await invoke("correct_invoice_review", {
    purchaseId, revision: first.revision, header: { printedTotalMinor: fixtureTotal + 1 },
    rows: [{ row: 24, description: "Clerk-confirmed shop supply" }],
  }, cast);
  const current = await review(purchaseId, worker.accessToken);
  assert.equal(current.profileVersion, first.profileVersion);
  assert.equal(current.draft.lines[23]?.description, "Clerk-confirmed shop supply");
  assert(current.warnings.some(({ code }) => code === "TOTAL_MISMATCH"));
  const needsRows = await graphql(applyMutation, { id: purchaseId, rev: current.revision, ack: true }, worker.accessToken);
  assert.equal(needsRows.errors?.[0]?.extensions?.code, "REVIEW_REQUIRED");
  await invoke("correct_invoice_review", {
    purchaseId, revision: current.revision, header: { printedTotalMinor: fixtureTotal },
    rows: current.draft.lines.flatMap((line, index) => line.variantId ? [] : [
      index === 23 ? { row: 24, variantId: alternate.id } : { row: index + 1, acknowledgedUnmapped: true },
    ]),
  }, cast);
  const saved = await review(purchaseId, worker.accessToken);
  assert.equal(saved.draft.lines[23]?.variantId, alternate.id);
  const needsAck = await graphql(applyMutation, { id: purchaseId, rev: saved.revision, ack: false }, worker.accessToken);
  assert.equal(needsAck.errors?.[0]?.extensions?.code, "REVIEW_REQUIRED");
  const approved = await invoke("approve_invoice_review", {
    purchaseId, revision: saved.revision, acknowledgeWarnings: true,
  }, cast) as { applied: boolean };
  assert(approved.applied);
  const appliedAgain = checked(await graphql<{ applyInvoiceReview: { applied: boolean } }>(
    applyMutation, { id: purchaseId, rev: saved.revision, ack: true }, worker.accessToken,
  ));
  assert(appliedAgain.applyInvoiceReview.applied);
  const po = checked(await graphql<{ purchase: { totalInvoiceCost: number; items: { id: string }[] } }>(
    "query PO($id: ID!) { purchase(id: $id) { totalInvoiceCost items { id } } }", { id: purchaseId }, worker.accessToken,
  )).purchase;
  assert.equal(po.items.length, 32);
  assert.equal(po.totalInvoiceCost, fixtureTotal);

  let profileChanged = false;
  try {
    checked(await graphql(saveAgent, { input: { ...decision, vision: true } }, owner.accessToken));
    profileChanged = true;
    checked(await graphql(assignMutation, { task: "invoice_extraction", id: decision.id }, owner.accessToken));
    const concurrentSerial = seq();
    const nextFile = await fixturePdf(concurrentSerial, true);
    const results = await Promise.all([upload(nextFile, vendorId, worker.accessToken), upload(nextFile, vendorId, worker.accessToken)]);
    assert.equal(results[0].purchaseId, results[1].purchaseId);
    assert.equal(results.filter((result) => result.reused).length, 1);
    const next = await review(results[0].purchaseId, worker.accessToken);
    assert.equal(next.agentName, "Decision Commander");
    assert.equal(next.profileVersion, first.profileVersion + 1);
    assert(!next.warnings.some(({ code }) => code === "MISSING_PAGES"));
    assert.equal((await traces("invoice")).at(-1)?.model, "retale-fixture-text");
    assert.deepEqual(await review(purchaseId, worker.accessToken), { ...saved, revision: saved.revision + 1, applied: true });

    const { purchases } = checked(await graphql<{ purchases: { sourceDocument: string | null }[] }>(
      "query Imports($id: ID!) { purchases(vendorId: $id) { sourceDocument } }", { id: vendorId }, worker.accessToken,
    ));
    assert.equal(purchases.filter(({ sourceDocument }) => sourceDocument === `SYN-${serial}`).length, 1);
    assert.equal(purchases.filter(({ sourceDocument }) => sourceDocument === `SYN-${concurrentSerial}`).length, 1);
  } finally {
    if (profileChanged) {
      checked(await graphql(assignMutation, { task: "invoice_extraction", id: invoiceAgent.id }, owner.accessToken));
      checked(await graphql(saveAgent, { input: decision }, owner.accessToken));
    }
  }
  console.log(`Verified editable persisted review, warning gates, 32 applied lines, retry deduplication, and reassignment. PO ${purchaseId}.`);

  const failure = `Synthetic retry report ${serial}`;
  const expected = "The worker sees the saved invoice review.";
  const reportMutation = "mutation Report($input: AppImprovementInput!) { reportAppImprovement(input: $input) { id occurrences prompt } }";
  count = (await traces("prompt")).length;
  checked(await graphql(reportMutation, { input: {
    failure, expected, reproduction: "Open Purchases and retry a sample invoice. account@example.test password=hidden-example",
  } }, worker.accessToken));
  const { reportAppImprovement: report } = checked(await graphql<{ reportAppImprovement: { id: string; occurrences: number; prompt: string | null } }>(
    reportMutation, { input: { failure: failure.toUpperCase(), expected, reproduction: "Use another example." } }, worker.accessToken,
  ));
  assert.equal(report.occurrences, 2);
  assert.equal(report.prompt, null);
  assert.equal((await traces("prompt")).length, count);
  const refused = await graphql("mutation Forbidden($id: ID!) { generateImprovementPrompt(id: $id) { id } }", { id: report.id }, worker.accessToken);
  assert.equal(refused.errors?.[0]?.extensions?.code, "FORBIDDEN");

  const generate = "mutation Prompt($id:ID!){generateImprovementPrompt(id:$id){prompt}}";
  const close = "mutation Close($id:ID!,$status:ImprovementDisposition!){closeAppImprovement(id:$id,status:$status){status}}";
  checked(await graphql(generate, { id: report.id }, owner.accessToken));
  const promptTrace = (await traces("prompt")).at(-1);
  assert.equal(promptTrace?.model, "retale-fixture-text");
  assert(promptTrace?.report?.includes("[redacted email]"));
  assert(!promptTrace?.report?.includes("hidden-example"));

  try {
    checked(await graphql(assignMutation, { task: "improvement_prompt_generation", id: invoiceAgent.id }, owner.accessToken));
    const { generateImprovementPrompt: { prompt } } = checked(await graphql<{ generateImprovementPrompt: { prompt: string } }>(
      generate, { id: report.id }, owner.accessToken,
    ));
    assert.equal((await traces("prompt")).at(-1)?.model, "retale-fixture-vision");
    for (const section of ["Failure", "Expected behavior", "Sanitized reproduction", "Acceptance criteria"]) {
      assert(prompt.includes(`## ${section}`));
    }
    assert(!prompt.includes("retale-fixture"));
    checked(await graphql(close, { id: report.id, status: "resolved" }, owner.accessToken));
    const { reportAppImprovement: dismissal } = checked(await graphql<{ reportAppImprovement: { id: string } }>(
      reportMutation, { input: { failure: `Synthetic dismissal ${serial}`, expected, reproduction: "Use test data." } }, worker.accessToken,
    ));
    checked(await graphql(close, { id: dismissal.id, status: "dismissed" }, owner.accessToken));
  } finally {
    checked(await graphql(assignMutation, { task: "improvement_prompt_generation", id: decision.id }, owner.accessToken));
  }
  console.log("Verified worker reporting and duplicate grouping, owner-only on-demand generation, prompt reassignment, sanitized Markdown, resolve, and dismiss.");
} finally {
  await pool.end();
}
