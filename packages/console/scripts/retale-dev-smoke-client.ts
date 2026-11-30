import assert from "node:assert/strict";
import { fixtureFormat } from "../../api/scripts/retale-dev-fixture.ts";

const api = "http://127.0.0.1:13000";
const password = process.env.RETALE_DEV_LOGIN_PASSWORD;
const database = new URL(process.env.DATABASE_URL ?? "file:///");
assert.equal(process.env.RETALE_DEV_FIXTURE, "1");
assert.equal(database.host, "127.0.0.1:13306");
assert.equal(database.username, "retale_dev");
assert.equal(database.pathname, "/retale_dev");
assert(password, "Use scripts/retale-dev-host.sh.");

export const { db, pool } = await import("../../api/src/lib/db.ts");
const { openSecret } = await import("../../api/src/lib/secret-box.ts");
const { currentTimeStep, totpCode } = await import("../../api/src/lib/totp.ts");

type Gql<T> = { data: T; errors?: { message: string; extensions?: { code?: string } }[] };
export async function graphql<T>(query: string, variables = {}, token?: string): Promise<Gql<T>> {
  const response = await fetch(`${api}/graphql`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  assert(response.ok, `GraphQL HTTP ${response.status}`);
  return response.json() as Promise<Gql<T>>;
}

export function checked<T>(result: Gql<T>): T {
  assert(!result.errors?.length, result.errors?.map((error) => error.message).join(", "));
  return result.data;
}

export async function login(username: "dev-owner" | "dev-worker") {
  const outcome = checked(await graphql<{ login: { challengeToken: string | null; auth: { accessToken: string; refreshToken: string } } }>(
    "mutation Login($username: String!, $password: String!) { login(username: $username, password: $password) { challengeToken auth { accessToken refreshToken } } }",
    { username, password },
  )).login;
  if (!outcome.challengeToken) return outcome.auth;
  return checked(await graphql<{ loginTwoFactor: { accessToken: string; refreshToken: string } }>(
    "mutation Confirm($token: String!, $code: String!) { loginTwoFactor(challengeToken: $token, code: $code) { accessToken refreshToken } }",
    { token: outcome.challengeToken, code: await devTwoFactorCode(username) },
  )).loginTwoFactor;
}

export async function devTwoFactorCode(username: "dev-owner" | "dev-worker") {
  const user = await db.query.users.findFirst({ where: (table, { eq }) => eq(table.username, username) });
  assert(user);
  const twoFactor = await db.query.userTwoFactor.findFirst({ where: (table, { eq }) => eq(table.userId, user.id) });
  assert(twoFactor);
  const step = Math.max(currentTimeStep(), (twoFactor.lastUsedStep ?? 0) + 1);
  return totpCode(openSecret(twoFactor.secretEncrypted), step);
}

export async function upload(invoice: Uint8Array, vendorId: string, token: string, options?: { purchaseId: string; replaceRevision: number }) {
  const form = new FormData();
  form.set("vendorId", vendorId);
  form.set("format", fixtureFormat);
  form.set("file", new Blob([Buffer.from(invoice)], { type: "application/pdf" }), "synthetic-invoice.pdf");
  if (options) {
    form.set("purchaseId", options.purchaseId);
    form.set("replaceRevision", String(options.replaceRevision));
  }
  const response = await fetch(`${api}/invoice-memory`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
  const result = await response.json() as { purchaseId: string; reviewId: string; reused: boolean; error?: string };
  assert(response.ok, result.error ?? `HTTP ${response.status}`);
  return result;
}

type Review = {
  id: string; model: string; uploadedPages: number; revision: number; applied: boolean; agentName: string; profileVersion: number; visibleTotalMinor: number;
  draft: { number: string | null; printedTotalMinor: number; lines: { supplierCode: string; variantId: string | null; description: string }[] };
  warnings: { code: string; row: number | null }[];
};
export async function review(purchaseId: string, token: string) {
  return checked(await graphql<{ invoiceReview: Review }>(
    `query ReadReview($id: ID!) { invoiceReview(purchaseId: $id) {
      id revision applied agentName model uploadedPages profileVersion visibleTotalMinor
      draft { number printedTotalMinor lines { supplierCode variantId description } }
      warnings { code row }
    } }`, { id: purchaseId }, token,
  )).invoiceReview;
}

type LiveTask = "rfq_drafting" | "invoice_extraction";
type DevAgent = {
  id: string;
  name: string;
  apiKind: string;
  baseUrl: string;
  model: string;
  credentialRef: string;
  text: boolean;
  vision: boolean;
};

const agentRegistry = "query DevLiveAgents { agents { id name apiKind baseUrl model credentialRef text vision } agentAssignments { task agentId } }";
const saveAgentMutation = "mutation SaveDevLiveAgent($input: AgentInput!) { saveAgent(input: $input) { id } }";

export async function useDevLiveAgent(task: LiveTask, token: string) {
  const invoice = task === "invoice_extraction";
  const role = invoice ? "INVOICE" : "DECISION";
  const credentialRef = `RETALE_AGENT_${role}_KEY`;
  const base = process.env[`RETALE_AGENT_${role}_BASE_URL`]?.trim();
  const model = process.env[`RETALE_DEV_${role}_MODEL`]?.trim();
  assert(base && model && process.env[credentialRef], `Missing ${role} settings in .env.retale-dev.agents.`);
  const url = new URL(base);
  assert(["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash);
  assert(!model.startsWith("retale-fixture-") && url.hostname !== "fixture" && url.port !== "13002");
  const readRegistry = async () => checked(await graphql<{
    agents: DevAgent[]; agentAssignments: { task: string; agentId: string }[];
  }>(agentRegistry, {}, token));
  const registry = await readRegistry();
  const id = registry.agentAssignments.find((assignment) => assignment.task === task)?.agentId;
  const previous = registry.agents.find((agent) => agent.id === id);
  const name = invoice ? "Invoice Worker" : "Decision Commander";
  assert(previous?.name === name, `Assign ${name} to ${task} in retale-dev before running this test.`);
  const live = { ...previous, baseUrl: url.href.replace(/\/+$/, ""), model, credentialRef };
  checked(await graphql(saveAgentMutation, { input: live }, token));
  return {
    name,
    model,
    async testConnection() {
      const result = checked(await graphql<{ testAgentConnection: boolean }>(
        "mutation TestDevLiveAgent($id: ID!) { testAgentConnection(id: $id) }", { id }, token,
      ));
      assert(result.testAgentConnection);
    },
    async restore() {
      const current = (await readRegistry()).agents.find((agent) => agent.id === id);
      assert.deepEqual(current, live, `${name} changed while the smoke test was running.`);
      checked(await graphql(saveAgentMutation, { input: previous }, token));
    },
  };
}
