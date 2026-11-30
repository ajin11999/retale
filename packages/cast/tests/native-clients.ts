// Runs actual installed clients in temporary workspaces against the dev profile only.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

type ToolEvent = { tool: string; input: Record<string, unknown>; output: string };
type Host = "opencode" | "codex";
const entry = resolve(import.meta.dir, "../index.ts");
const api = "http://127.0.0.1:13000";

export async function runClient(host: Host, root: string, token: string, tools: string[], prompt: string) {
  const model = process.env.RETALE_DEV_INVOICE_MODEL;
  const base = process.env.RETALE_AGENT_INVOICE_BASE_URL;
  const key = process.env.RETALE_AGENT_INVOICE_KEY;
  assert(model && base && key && new URL(base).protocol === "https:" && !model.startsWith("retale-fixture-"));
  const bun = Bun.which("bun")!;
  const serverArgs = ["--no-env-file", entry, "mcp"];
  const cfg = join(root, host);
  const cwd = join(root, "workspace");
  await mkdir(cwd, { recursive: true });
  await mkdir(cfg, { recursive: true });
  const retaleEnv = {
    RETALE_CAST_API_URL: api,
    RETALE_CAST_ACCESS_TOKEN: token,
    RETALE_CAST_ATTACHMENTS_DIR: join(root, "files"),
  };
  // No global chat account, model subscription credentials or real user history is copied.
  const env: Record<string, string> = { PATH: process.env.PATH!, LANG: "C.UTF-8", TERM: "dumb", RETALE_CAST_MODEL_KEY: key, ...retaleEnv };
  let args: string[];
  if (host === "opencode") {
    Object.assign(env, { XDG_CONFIG_HOME: cfg, XDG_DATA_HOME: join(cfg, "data"), XDG_STATE_HOME: join(cfg, "state"), XDG_CACHE_HOME: join(cfg, "cache") });
    const configDir = join(cfg, "opencode");
    await mkdir(configDir, { recursive: true });
    const config = {
      model: "retale/" + model,
      providers: {
        retale: {
          name: "Retale", env: ["RETALE_CAST_MODEL_KEY"], package: "@opencode/ai/providers/openai-compatible/responses",
          settings: { baseURL: base }, models: { [model]: { name: model } }
        }
      },
      mcp: { servers: { retale: { type: "local", command: [bun, ...serverArgs], timeout: 180000, codemode: false } } },
      permissions: [{ action: "*", resource: "*", effect: "deny" }, ...tools.map(name => ({ action: "retale_" + name, resource: "*", effect: "allow" }))],
    };
    await writeFile(join(configDir, "opencode.jsonc"), JSON.stringify(config), { mode: 0o600 });
    args = [host, "run", "--standalone", "--format", "json", "-m", "retale/" + model, prompt];
  } else {
    env.CODEX_HOME = cfg;
    const provider = `model_providers.retale={name="Retale",base_url=${JSON.stringify(base)},env_key="RETALE_CAST_MODEL_KEY",wire_api="responses",requires_openai_auth=false}`;
    const mcp = `mcp_servers.retale={command=${JSON.stringify(bun)},args=${JSON.stringify(serverArgs)},env_vars=${JSON.stringify(Object.keys(retaleEnv))},enabled_tools=${JSON.stringify(tools)},default_tools_approval_mode="approve",tool_timeout_sec=180,required=true}`;
    args = [host, "--no-daemon", "-a", "never", "--disable", "shell_tool", "-c", 'model_provider="retale"',
      "-c", provider, "-c", mcp, "-c", 'model_reasoning_effort="low"', "exec", "--ignore-user-config", "--ignore-rules",
      "--skip-git-repo-check", "--ephemeral", "-s", "read-only", "-m", model, "--json", prompt];
  }
  const child = Bun.spawn(args, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 300000 });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const calls: ToolEvent[] = [];
  const errors: string[] = [];
  for (const line of out.split("\n").filter(Boolean)) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === "item.completed" && event.item?.type === "mcp_tool_call" && event.item.server === "retale") {
      const item = event.item;
      if (item.status === "completed" && !item.result?.is_error) {
        calls.push({ tool: item.tool, input: item.arguments, output: item.result?.content?.[0]?.text ?? "" });
      } else errors.push(item.error?.message ?? item.result?.content?.[0]?.text ?? "MCP call failed");
    } else if (event.type === "tool_use" && event.part?.tool?.startsWith("retale_")) {
      const part = event.part;
      if (part.state.status === "completed") calls.push({ tool: part.tool.slice(7), input: part.state.input, output: part.state.output });
      else errors.push(part.state?.error ?? "MCP call failed");
    } else if (event.type === "error" || event.type === "turn.failed") errors.push(event.error?.message ?? event.message ?? "Client failed");
  }
  const diagnostic = [...errors, err].join(" ").replaceAll(key, "[redacted]").replaceAll(token, "[redacted]").replaceAll(base, "[endpoint]").slice(0, 500);
  assert.equal(code, 0, `${host} exited with ${code}. ${diagnostic}`);
  for (const name of tools) assert(calls.some(c => c.tool === name), `${host} did not complete ${name}. Completed: ${calls.map(c => c.tool)}. ${diagnostic}`);
  console.log(`${host} used ${calls.map(c => c.tool).join(", ")} via ${model}.`);
  return calls;
}
