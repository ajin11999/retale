import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fixtureStoredKeys } from "../../api/scripts/retale-dev-fixture.ts";
import { checked, db, graphql, login, pool } from "./retale-dev-smoke-client.ts";

const fixtureUrl = "http://fixture:3000/credential-test/v1";
const fixtureToken = process.env.RETALE_AGENT_FIXTURE_KEY;
const name = `Synthetic key test ${randomUUID()}`;
const updatedName = `${name} edited`;
const task = "rfq_drafting";
const testConnection = "mutation Test($id: ID!) { testAgentConnection(id: $id) }";

async function fixtureRequests() {
  const response = await fetch("http://127.0.0.1:13002/requests", { headers: { authorization: `Bearer ${fixtureToken}` } });
  assert(response.ok);
  return response.json() as Promise<{ kind: string; credential?: string }[]>;
}

async function storedAgent(agentName: string) {
  const agent = await db.query.agents.findFirst({ where: (table, { eq }) => eq(table.name, agentName) });
  assert(agent?.apiKeyEncrypted?.startsWith("v1:"), "Expected versioned ciphertext in MariaDB.");
  assert(Object.values(fixtureStoredKeys).every((key) => !agent.apiKeyEncrypted!.includes(key)));
  assert.equal(agent.credentialRef, "");
  return agent;
}

const priorAssignment = await db.query.agentAssignments.findFirst({ where: (table, { eq }) => eq(table.task, task) });
let assignedAgentId: string | undefined;
try {
  assert(fixtureToken, "Expected a dev fixture credential.");
  const owner = await login("dev-owner");
  const { accessToken: token } = owner;
  const saveMutation = "mutation Save($input: AgentInput!) { saveAgent(input: $input) { id credentialSource credentialConfigured } }";
  const settings = { apiKind: "openai_chat_completions", baseUrl: fixtureUrl, model: "retale-fixture-text", text: true, vision: false };
  async function save(input: Record<string, unknown>) {
    const result = await graphql<{ saveAgent: { id: string; credentialSource: string; credentialConfigured: boolean } }>(
      saveMutation, { input: { ...settings, ...input } }, token);
    assert(Object.values(fixtureStoredKeys).every((key) => !JSON.stringify(result).includes(key)), "Agent save echoed a credential.");
    return checked(result).saveAgent;
  }
  async function test(id: string, credential: string) {
    const before = (await fixtureRequests()).length;
    assert(checked(await graphql<{ testAgentConnection: boolean }>(testConnection, { id }, token)).testAgentConnection);
    const requests = (await fixtureRequests()).slice(before);
    assert(requests.some((request) => request.kind === "test" && request.credential === credential));
  }

  const added = await save({ name, apiKey: fixtureStoredKeys.initial });
  assert.equal(added.credentialSource, "stored");
  assert(added.credentialConfigured);
  const created = await storedAgent(name);
  await test(created.id, "initial");

  await save({ id: created.id, name: updatedName });
  const edited = await storedAgent(updatedName);
  assert(edited.apiKeyEncrypted === created.apiKeyEncrypted, "Saving without a replacement should preserve ciphertext.");

  const changedBase = await graphql(saveMutation, { input: { ...settings, id: created.id, name: updatedName, baseUrl: `${fixtureUrl}/other` } }, token);
  assert.equal(changedBase.errors?.[0]?.message, "Enter an API key for the new base URL.");
  assert.equal((await storedAgent(updatedName)).baseUrl, fixtureUrl);
  await save({ id: created.id, name: updatedName, apiKey: fixtureStoredKeys.rotated });
  const rotated = await storedAgent(updatedName);
  assert(rotated.apiKeyEncrypted !== created.apiKeyEncrypted, "Rotation should replace the ciphertext.");
  await test(rotated.id, "rotated");

  const registry = checked(await graphql<{
    agents: { id: string; name: string; baseUrl: string; credentialSource: string; credentialConfigured: boolean }[];
    __type: { fields: { name: string }[] };
  }>(`query CredentialStatus { agents { id name baseUrl credentialSource credentialConfigured }
    __type(name: "Agent") { fields { name } } }`, {}, token));
  assert(registry.agents.some((agent) => agent.id === rotated.id && agent.credentialSource === "stored" && agent.credentialConfigured));
  assert(!registry.__type.fields.some(({ name }) => ["apiKey", "apiKeyEncrypted"].includes(name)));
  const invoiceWorker = registry.agents.find((agent) => agent.name === "Invoice Worker");
  assert(invoiceWorker?.credentialSource === "environment" && invoiceWorker.credentialConfigured && invoiceWorker.baseUrl === "http://fixture:3000/v1");
  assert(checked(await graphql<{ testAgentConnection: boolean }>(testConnection, { id: invoiceWorker.id }, token)).testAgentConnection);

  const worker = await login("dev-worker");
  const denied = await graphql(`mutation WriteKey($input: AgentInput!) { saveAgent(input: $input) { id } }`, { input: {
    id: rotated.id, name: updatedName, baseUrl: fixtureUrl, model: rotated.model, apiKind: rotated.apiKind,
    text: true, vision: false, apiKey: fixtureStoredKeys.initial,
  } }, worker.accessToken);
  assert.equal(denied.errors?.[0]?.extensions?.code, "FORBIDDEN");

  checked(await graphql(`mutation Assign($id: ID!) { assignAgent(task: rfq_drafting, agentId: $id) { agentId } }`,
    { id: rotated.id }, token));
  assignedAgentId = rotated.id;
  const requestCount = (await fixtureRequests()).length;
  const draft = checked(await graphql<{ draftRfqWithAgent: { lines: { description: string; quantity: number }[] } }>(
    `mutation Draft($input: AiRfqDraftInput!) { draftRfqWithAgent(input: $input) { lines { description quantity } } }`,
    { input: { notes: "2 Synthetic clamps" } }, token));
  assert.deepEqual(draft.draftRfqWithAgent.lines, [{ description: "Synthetic clamps", quantity: 2 }]);
  assert((await fixtureRequests()).slice(requestCount).some((request) => request.kind === "rfq" && request.credential === "rotated"));

  await pool.execute("UPDATE agents SET base_url = ? WHERE id = ?", [`${fixtureUrl}/other`, rotated.id]);
  const misbound = await graphql(testConnection, { id: rotated.id }, token);
  assert.equal(misbound.errors?.[0]?.extensions?.code, "AGENT_NOT_CONFIGURED");
  console.log("Stored and rotated an encrypted agent key through the Retale API. The synthetic provider verified the replacement on connection and RFQ drafting. Blank edits, endpoint binding, permissions, write-only fields and legacy server credentials passed.");
} finally {
  try {
    if (assignedAgentId) {
      if (priorAssignment) {
        await pool.execute("UPDATE agent_assignments SET agent_id = ? WHERE task = ? AND agent_id = ?",
          [priorAssignment.agentId, task, assignedAgentId]);
      } else {
        await pool.execute("DELETE FROM agent_assignments WHERE task = ? AND agent_id = ?", [task, assignedAgentId]);
      }
    }
    await pool.execute("DELETE FROM agents WHERE name IN (?, ?)", [name, updatedName]);
  } finally {
    await pool.end();
  }
}
