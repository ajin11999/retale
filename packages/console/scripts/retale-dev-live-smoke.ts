import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { fixturePdf, fixtureRows, fixtureTotal, fixtureVendor } from "../../api/scripts/retale-dev-fixture.ts";
import { checked, graphql, login, pool, review, upload } from "./retale-dev-smoke-client.ts";

type Agent = {
  id: string;
  name: "Invoice Worker" | "Decision Commander";
  apiKind: "openai_chat_completions";
  baseUrl: string;
  model: string;
  credentialRef: string;
  text: boolean;
  vision: boolean;
};
const specs = [
  { task: "invoice_extraction", name: "Invoice Worker", ref: "RETALE_AGENT_INVOICE_KEY", modelVar: "RETALE_DEV_INVOICE_MODEL" },
  { task: "improvement_prompt_generation", name: "Decision Commander", ref: "RETALE_AGENT_DECISION_KEY", modelVar: "RETALE_DEV_DECISION_MODEL" },
] as const;
const registryQuery = `query LiveRegistry {
  agents { id name apiKind baseUrl model credentialRef text vision }
  agentAssignments { task agentId }
}`;
const saveAgent = "mutation Save($input: AgentInput!) { saveAgent(input: $input) { id } }";

function required(key: string) {
  const value = process.env[key]?.trim();
  assert(value, `Set ${key} in .env.retale-dev.agents.`);
  return value;
}

async function registry(token: string) {
  return checked(await graphql<{
    agents: Agent[];
    agentAssignments: { task: string; agentId: string }[];
  }>(registryQuery, {}, token));
}

type AgentConfig = Pick<Agent, "baseUrl" | "model" | "credentialRef">;
type AgentChange = { previous: Agent; live: AgentConfig };

async function verifyInvoice(model: string, sequence: string, ownerToken: string, workerToken: string) {
  const { vendors } = checked(await graphql<{ vendors: { id: string; name: string }[] }>(
    "query LiveVendors { vendors { id name } }", {}, workerToken,
  ));
  const vendor = vendors.find(({ name }) => name === fixtureVendor);
  assert(vendor, "Seed the synthetic Daytona vendor first.");
  const { codesForVendor } = checked(await graphql<{ codesForVendor: { id: string }[] }>(
    "query Codes($id: ID!) { codesForVendor(vendorId: $id) { id } }", { id: vendor.id }, ownerToken,
  ));
  assert.equal(codesForVendor.length, 23, "Expected exactly 23 seeded vendor mappings.");

  const file = await fixturePdf(sequence);
  const imported = await upload(file, vendor.id, workerToken);
  assert(!imported.reused, "Expected a new synthetic invoice to reach the real model.");
  console.log(`Opened synthetic review ${imported.purchaseId} through Invoice Worker.`);
  const saved = await review(imported.purchaseId, workerToken);
  assert.equal(saved.agentName, "Invoice Worker");
  assert.equal(saved.model, model);
  assert.equal(saved.uploadedPages, 1);
  assert.equal(saved.draft.number, `SYN-${sequence}`);
  assert.deepEqual(saved.draft.lines.map(({ supplierCode }) => supplierCode), fixtureRows.map(({ supplierCode }) => supplierCode));
  assert.equal(saved.draft.lines.filter(({ variantId }) => variantId).length, 23);
  assert.equal(saved.warnings.filter(({ code }) => code === "UNMAPPED_CODE").length, 9);
  assert.equal(saved.draft.printedTotalMinor, fixtureTotal);
  assert.equal(saved.visibleTotalMinor, fixtureTotal);
  assert(saved.warnings.some(({ code }) => code === "MISSING_PAGES"), "Missing page warning must survive matching totals.");
  assert(!saved.warnings.some(({ code }) => code === "TOTAL_MISMATCH"), "Expected no total mismatch.");
  assert(!saved.applied, "The review must wait for manual confirmation.");
  const unconfirmed = await graphql(
    `mutation Unconfirmed($id: ID!, $revision: Int!) {
      applyInvoiceReview(purchaseId: $id, revision: $revision, acknowledgeWarnings: false) { applied }
    }`,
    { id: imported.purchaseId, revision: saved.revision }, workerToken,
  );
  assert.equal(unconfirmed.errors?.[0]?.extensions?.code, "REVIEW_REQUIRED");
  const retry = await upload(file, vendor.id, workerToken);
  assert(retry.reused && retry.purchaseId === imported.purchaseId && retry.reviewId === imported.reviewId);
  assert.deepEqual(await review(imported.purchaseId, workerToken), saved);
  console.log(`Live Daytona fixture passed on PO ${imported.purchaseId}. Verified 32 rows, 23 matches, nine unmapped codes, equal totals, missing page, saved review and same-file retry.`);
}

async function verifyPrompt(sequence: string, ownerToken: string, workerToken: string) {
  const input = {
    failure: `Synthetic purchase retry problem ${sequence}`,
    expected: "Retrying a sample invoice opens the saved review.",
    reproduction: "In Purchases, upload the synthetic invoice, open its review, then retry the same upload. Sample contact worker@example.test.",
  };
  const { reportAppImprovement: report } = checked(await graphql<{ reportAppImprovement: { id: string; prompt: string | null } }>(
    "mutation Report($input: AppImprovementInput!) { reportAppImprovement(input: $input) { id prompt } }", { input }, workerToken,
  ));
  assert.equal(report.prompt, null);
  const { generateImprovementPrompt: generated } = checked(await graphql<{ generateImprovementPrompt: { prompt: string } }>(
    "mutation Prompt($id: ID!) { generateImprovementPrompt(id: $id) { prompt } }", { id: report.id }, ownerToken,
  ));
  for (const section of ["Failure", "Expected behavior", "Sanitized reproduction", "Acceptance criteria"]) {
    assert(generated.prompt.includes(`## ${section}`), `Missing Markdown section ${section}.`);
  }
  assert(generated.prompt.includes("[redacted email]") && !generated.prompt.includes("worker@example.test"));
  assert.match(generated.prompt, /## Acceptance criteria\s+[-*] \S/);
  console.log(`Decision Commander generated sanitized Markdown on demand for synthetic report ${report.id}.`);
}

const changed: AgentChange[] = [];
let ownerToken: string | undefined;
const failures: unknown[] = [];
try {
  const settings = specs.map((spec) => {
    required(spec.ref);
    const baseUrl = required(spec.ref.replace(/_KEY$/, "_BASE_URL")).replace(/\/+$/, "");
    const model = required(spec.modelVar);
    const url = new URL(baseUrl);
    assert(["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash, "Use a base URL without embedded credentials.");
    assert(!model.startsWith("retale-fixture-") && url.hostname !== "fixture" &&
      !((url.hostname === "127.0.0.1" || url.hostname === "localhost") && url.port === "13002"),
      "The live test requires real model endpoints.");
    return { ...spec, baseUrl, model };
  });

  const owner = await login("dev-owner");
  ownerToken = owner.accessToken;
  const worker = await login("dev-worker");
  const { agents, agentAssignments } = await registry(ownerToken);
  const sequence = String(randomInt(100_000, 1_000_000));

  for (const setting of settings) {
    try {
      const previous = agents.find((agent) => agent.name === setting.name);
      assert(previous, `Seed ${setting.name} in retale-dev first.`);
      assert.equal(agentAssignments.find(({ task }) => task === setting.task)?.agentId, previous.id,
        `Assign ${setting.name} to ${setting.task} in retale-dev first.`);
      const live = { baseUrl: setting.baseUrl, model: setting.model, credentialRef: setting.ref };
      checked(await graphql(saveAgent, { input: { ...previous, ...live } }, ownerToken));
      changed.push({ previous, live });
      const { testAgentConnection } = checked(await graphql<{ testAgentConnection: boolean }>(
        "mutation Test($id: ID!) { testAgentConnection(id: $id) }", { id: previous.id }, ownerToken,
      ));
      assert(testAgentConnection);
      console.log(`${setting.name} connection passed for ${setting.model}.`);
      if (setting.task === "invoice_extraction") {
        await verifyInvoice(setting.model, sequence, ownerToken, worker.accessToken);
      } else {
        await verifyPrompt(sequence, ownerToken, worker.accessToken);
      }
    } catch (error) {
      failures.push(error);
      console.error(`${setting.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
} finally {
  try {
    if (ownerToken && changed.length) {
      const currentAgents = (await registry(ownerToken)).agents;
      for (const { previous, live } of changed.reverse()) {
        const current = currentAgents.find(({ id }) => id === previous.id);
        if (current && current.baseUrl === live.baseUrl && current.model === live.model && current.credentialRef === live.credentialRef) {
          try {
            checked(await graphql(saveAgent, { input: previous }, ownerToken));
          } catch (error) {
            failures.push(error);
            console.error(`Could not restore ${previous.name} in retale-dev.`);
          }
        }
      }
    }
  } finally {
    await pool.end();
  }
}
if (failures.length) throw new AggregateError(failures, "One or more live model checks failed.");
