import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import Ajv from "ajv";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { RetaleClient, type CastClient } from "./client.ts";
import { tools, callTool } from "./operations.ts";

const help = `Retale Cast
  login               Sign in to the Retale API from this terminal
  status              Show the active Retale identity and API origin
  logout              Revoke the stored Retale session
  tools               List the available tools and their input schemas
  call NAME [JSON]    Run a tool (also accepts JSON on stdin)
  mcp                 Run the local MCP server over standard input/output`;

const ajv = new Ajv({ allErrors: true });
const validators = new Map(tools.map((tool) => [tool.name, ajv.compile(tool.inputSchema)]));

export async function invoke(name: string, args: unknown, client: CastClient) {
  const valid = validators.get(name);
  if (!valid) throw new Error(`Unknown Cast tool: ${name}.`);
  if (!valid(args)) throw new Error(`Invalid input for ${name}: ${ajv.errorsText(valid.errors)}.`);
  return callTool(name, args as Record<string, unknown>, client);
}

export function createServer(client: CastClient) {
  const server = new Server({ name: "retale-cast", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool) => ({ ...tool, inputSchema: { ...tool.inputSchema, type: "object" as const } })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const result = await invoke(params.name, params.arguments ?? {}, client);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : "Cast tool call failed." }] };
    }
  });
  return server;
}

async function prompt(label: string, secret = false): Promise<string> {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error("Open a workstation terminal to sign in.");
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!secret) process.stderr.write(chunk);
      done();
    },
  });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  const cancel = new AbortController();
  rl.once("SIGINT", () => cancel.abort());
  try {
    if (secret) process.stderr.write(label);
    return await rl.question(secret ? "" : label, { signal: cancel.signal });
  } finally {
    rl.close();
    if (secret) process.stderr.write("\n");
  }
}

async function main([command, name, ...rest]: string[]) {
  if (!command || command === "help" || command === "--help") return console.log(help);
  if (command === "tools") return console.log(JSON.stringify(tools, null, 2));
  const client = new RetaleClient();
  switch (command) {
    case "login": {
      console.error(`Signing in to ${client.origin}`);
      const username = (await prompt("Username: ")).trim();
      await client.login(username, await prompt("Password: ", true), () => prompt("Authenticator or recovery code: ", true));
      console.log(`Signed in to ${client.origin}.`);
      return;
    }
    case "status": {
      const { me } = await client.graphql<{ me: { username: string } | null }>("query CastIdentity { me { username } }");
      if (!me) throw new Error("Your session is no longer valid. Sign in again.");
      console.log(JSON.stringify({ origin: client.origin, username: me.username }));
      return;
    }
    case "logout":
      await client.logout();
      console.log(`Signed out from ${client.origin}.`);
      return;
    case "mcp":
      await createServer(client).connect(new StdioServerTransport());
      return;
    case "call": {
      if (!name || rest.length > 1) throw new Error("Use call NAME with one JSON object argument or JSON on stdin.");
      const raw = rest[0] ?? (process.stdin.isTTY ? "" : await Bun.stdin.text());
      console.log(JSON.stringify(await invoke(name, raw.trim() ? JSON.parse(raw) : {}, client), null, 2));
      return;
    }
    default: throw new Error(help);
  }
}

if (import.meta.main) {
  try { await main(Bun.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error ? error.message : "Cast command failed.");
    process.exitCode = 1;
  }
}
