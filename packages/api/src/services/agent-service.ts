import { eq } from "drizzle-orm";
import sharp from "sharp";
import { ulid } from "ulid";
import { agentApiKinds, agentAssignments, agents, type agentTasks } from "../db/schema/agent-workflows.ts";
import { db } from "../lib/db.ts";
import { openAgentApiKey, sealAgentApiKey } from "../lib/secret-box.ts";

export type Agent = typeof agents.$inferSelect;
export type AgentTask = (typeof agentTasks)[number];
export type AgentInput = Omit<Agent, "id" | "createdAt" | "updatedAt" | "credentialRef" | "apiKeyEncrypted"> & {
  id?: string | null;
  credentialRef?: string | null;
  apiKey?: string | null;
};
export type ChatPart = { type: "text"; text: string } |
  { type: "image_url"; image_url: { url: string } };

export class WorkflowError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

export function boundedText(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new WorkflowError("INVALID_INPUT", `${name} must contain 1–${max} characters.`);
  }
  return value.trim();
}

function normalizeUrl(value: string): string {
  try {
    const url = new URL(value);
    const allowedHttp = url.protocol === "http:" && process.env.RETALE_AGENT_ALLOW_HTTP === "1";
    if ((!allowedHttp && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
      throw new Error();
    }
    return url.href.replace(/\/+$/, "");
  } catch {
    throw new WorkflowError("INVALID_INPUT", "Enter an HTTPS API base URL without a query, fragment, or embedded credentials.");
  }
}

function environmentCredential(baseUrl: string, ref: string): string {
  if (!/^RETALE_AGENT_[A-Z0-9_]+_KEY$/.test(ref) || ref.length > 100) {
    throw new WorkflowError("INVALID_INPUT", "Use a server variable named RETALE_AGENT_<NAME>_KEY.");
  }
  const key = process.env[ref];
  const boundUrl = process.env[ref.replace(/_KEY$/, "_BASE_URL")];
  if (!key || !boundUrl || normalizeUrl(boundUrl) !== baseUrl) {
    throw new WorkflowError("AGENT_NOT_CONFIGURED", "The server credential must be configured and bound to this API base URL.");
  }
  return key;
}

function agentCredential(agent: Agent, baseUrl: string): string {
  if (!agent.apiKeyEncrypted) return environmentCredential(baseUrl, agent.credentialRef);
  try {
    return openAgentApiKey(agent.apiKeyEncrypted, agent.id, baseUrl);
  } catch {
    throw new WorkflowError("AGENT_NOT_CONFIGURED", "The saved credential could not be read. Enter a new API key in Agent Settings.");
  }
}

function agentSettings(agent: Agent) {
  const credentialSource = agent.apiKeyEncrypted ? "stored" : "environment";
  let credentialConfigured = !!agent.apiKeyEncrypted;
  if (credentialSource === "environment") {
    try {
      environmentCredential(normalizeUrl(agent.baseUrl), agent.credentialRef);
      credentialConfigured = true;
    } catch (error) {
      if (!(error instanceof WorkflowError)) throw error;
    }
  }
  return {
    id: agent.id,
    name: agent.name,
    apiKind: agent.apiKind,
    baseUrl: agent.baseUrl,
    model: agent.model,
    credentialRef: agent.credentialRef,
    credentialSource,
    credentialConfigured,
    vision: agent.vision,
    text: agent.text,
  };
}

export async function listAgents() {
  return (await db.select().from(agents).orderBy(agents.name)).map(agentSettings);
}

export async function listAssignments() {
  return db.select().from(agentAssignments);
}

function supports(agent: Pick<Agent, "vision" | "text">, task: AgentTask): boolean {
  return requiresVision(task) ? agent.vision : agent.text;
}

function requiresVision(task: AgentTask): boolean {
  return task === "invoice_extraction" || task === "vendor_pricelist_extraction";
}

export async function saveAgent(input: AgentInput) {
  if (!agentApiKinds.includes(input.apiKind) || (!input.vision && !input.text)) {
    throw new WorkflowError("INVALID_INPUT", "Choose an API kind and at least one capability.");
  }
  const baseUrl = normalizeUrl(boundedText(input.baseUrl, "API base URL", 500));
  const reference = input.credentialRef?.trim();
  const apiKey = input.apiKey?.trim();
  if (input.apiKey != null && (!apiKey || !/^[!-~]{1,4096}$/.test(apiKey))) {
    throw new WorkflowError("INVALID_INPUT", "Enter a valid API key without spaces or line breaks.");
  }
  if (apiKey && reference) {
    throw new WorkflowError("INVALID_INPUT", "Choose either a stored API key or a server credential reference.");
  }
  const values = {
    name: boundedText(input.name, "Name", 100),
    model: boundedText(input.model, "Model", 200),
    apiKind: input.apiKind,
    baseUrl,
    vision: input.vision,
    text: input.text,
  };

  return db.transaction(async (tx) => {
    const id = input.id ?? ulid();
    const [current] = input.id
      ? await tx.select().from(agents).where(eq(agents.id, id)).for("update")
      : [];
    if (input.id && !current) throw new WorkflowError("NOT_FOUND", "Agent not found.");

    let credentialRef = "";
    let apiKeyEncrypted: string | null = null;
    if (apiKey) {
      apiKeyEncrypted = sealAgentApiKey(apiKey, id, baseUrl);
    } else if (!reference && current?.apiKeyEncrypted) {
      if (normalizeUrl(current.baseUrl) !== baseUrl) {
        throw new WorkflowError("INVALID_INPUT", "Enter an API key for the new base URL.");
      }
      apiKeyEncrypted = current.apiKeyEncrypted;
    } else {
      credentialRef = reference || current?.credentialRef || "";
      if (!credentialRef) throw new WorkflowError("INVALID_INPUT", "Enter an API key or a server credential reference.");
      environmentCredential(baseUrl, credentialRef);
    }

    const update = { ...values, credentialRef, apiKeyEncrypted };
    if (current) {
      const assignments = await tx.select().from(agentAssignments).where(eq(agentAssignments.agentId, id));
      if (assignments.some(({ task }) => !supports(values, task))) {
        throw new WorkflowError("INVALID_INPUT", "This agent is assigned to a task that requires the capability.");
      }
      await tx.update(agents).set(update).where(eq(agents.id, id));
      return agentSettings({ ...current, ...update });
    }
    await tx.insert(agents).values({ id, ...update });
    const [created] = await tx.select().from(agents).where(eq(agents.id, id));
    return agentSettings(created!);
  }).catch((error: unknown) => {
    if ((error as { cause?: { code?: string } }).cause?.code === "ER_DUP_ENTRY") {
      throw new WorkflowError("INVALID_INPUT", "An agent already uses this name.");
    }
    throw error;
  });
}

export async function assignAgent(task: AgentTask, agentId: string) {
  await db.transaction(async (tx) => {
    const [agent] = await tx.select().from(agents).where(eq(agents.id, agentId)).for("update");
    if (!agent) throw new WorkflowError("NOT_FOUND", "Agent not found.");
    if (!supports(agent, task)) {
      throw new WorkflowError("INVALID_INPUT", requiresVision(task)
        ? "Document extraction requires a vision-capable agent."
        : "This task requires a text-capable agent.");
    }
    await tx.insert(agentAssignments).values({ task, agentId }).onDuplicateKeyUpdate({ set: { agentId } });
  });
  return { task, agentId };
}

export async function agentForTask(task: AgentTask): Promise<Agent> {
  const [record] = await db.select({ agent: agents }).from(agentAssignments)
    .innerJoin(agents, eq(agents.id, agentAssignments.agentId)).where(eq(agentAssignments.task, task));
  if (!record || !supports(record.agent, task)) {
    throw new WorkflowError("AGENT_NOT_CONFIGURED", "Assign a compatible agent in Settings.");
  }
  return record.agent;
}

export async function completeChat(
  agent: Agent,
  system: string,
  content: string | ChatPart[],
  { timeoutMs = 120_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  signal?.throwIfAborted();
  const base = normalizeUrl(agent.baseUrl);
  const key = agentCredential(agent, base);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  const unreachable = () => new WorkflowError("AGENT_UNREACHABLE", "The configured agent could not be reached.");
  const deadline = new Promise<never>((_, reject) => {
    const stop = (reason: unknown) => {
      reject(reason);
      controller.abort(reason);
    };
    timer = setTimeout(() => stop(unreachable()), timeoutMs);
    abort = () => stop(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
  });

  // Keep the same deadline while reading the body. Some gateways send headers
  // before generating the reply, and a stalled body must also release the caller.
  async function request() {
    let response: Response;
    try {
      response = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: agent.model,
          messages: [{ role: "system", content: system }, { role: "user", content }],
        }),
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      signal?.throwIfAborted();
      throw unreachable();
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new WorkflowError("AGENT_REJECTED", `The agent returned HTTP ${response.status}. Check the model and credential.`);
    }
    const payload = await response.json().catch(() => null) as {
      choices?: { message?: { content?: unknown } }[];
    } | null;
    const answer = payload?.choices?.[0]?.message?.content;
    if (typeof answer !== "string" || !answer.trim() || answer.length > 500_000) {
      throw new WorkflowError("AGENT_RESPONSE_INVALID", "The agent did not return a usable response.");
    }
    return answer.trim();
  }

  try {
    return await Promise.race([request(), deadline]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}

export async function testAgent(id: string) {
  const [agent] = await db.select().from(agents).where(eq(agents.id, id));
  if (!agent) throw new WorkflowError("NOT_FOUND", "Agent not found.");
  // Send an actual image to verify that the configured model accepts a vision request.
  const image = agent.vision ? await sharp({
    create: { width: 128, height: 128, channels: 3, background: "#108040" },
  }).png().toBuffer() : null;
  const prompt = "Reply with OK.";
  await completeChat(agent, "This is a connectivity test.", image
    ? [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: `data:image/png;base64,${image.toString("base64")}` } }]
    : prompt);
  return true;
}

export function parseAgentJson(answer: string): unknown {
  try {
    return JSON.parse(answer.replace(/^```(?:json)?\s*|\s*```$/gi, ""));
  } catch {
    throw new WorkflowError("AGENT_RESPONSE_INVALID", "The agent returned invalid JSON.");
  }
}
