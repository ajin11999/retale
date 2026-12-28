import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { apiOrigin, RetaleClient, type CastClient } from "../client.ts";
import { createServer } from "../index.ts";

afterEach(() => mock.restore());

test("only permit HTTPS or loopback HTTP API origins", () => {
  expect(apiOrigin()).toBe("https://localhost:8443");
  expect(apiOrigin("https://retale.example:8443/")).toBe("https://retale.example:8443");
  expect(apiOrigin("http://[::1]:13000")).toBe("http://[::1]:13000");
  for (const bad of ["http://192.168.0.1", "file:///etc", "https://u:p@retale", "https://retale/else", "https://retale/?token=a"]) {
    expect(() => apiOrigin(bad)).toThrow();
  }
});

test("2FA sessions are private, shared across clients, locked for refresh, and bound to an origin", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cast-test-session-"));
  const origin = "http://127.0.0.1:13000";
  const a = new RetaleClient(origin, directory, "");
  const b = new RetaleClient(origin, directory, "");
  const other = new RetaleClient("https://retale.example", directory, "");
  const access = (exp: number) => "header." + Buffer.from(JSON.stringify({ exp })).toString("base64url") + ".signature";
  const expired = access(1);
  const fresh = access(Math.floor(Date.now() / 1000) + 3600);
  const tokens = (accessToken: string, refreshToken: string) => ({
    accessToken, refreshToken, refreshExpiresAt: new Date(Date.now() + 86400_000).toISOString(),
  });
  let rotates = 0;
  let loggedOut = false;
  const respond = (data: object) => Response.json({ data });
  const network: { fetch: (input: Request | string | URL, options?: RequestInit) => Promise<Response> } = globalThis;
  spyOn(network, "fetch").mockImplementation(async (input, options) => {
    expect(String(input)).toBe(origin + "/graphql");
    expect(options?.redirect).toBe("error");
    const { query, variables } = JSON.parse(String(options?.body));
    if (query.includes("login(username")) return respond({ login: { requiresTwoFactor: true, challengeToken: "challenge" } });
    if (query.includes("loginTwoFactor")) {
      expect(variables).toEqual({ t: "challenge", c: "123456" });
      return respond({ loginTwoFactor: tokens(expired, "first") });
    }
    if (query.includes("refreshToken(refreshToken")) {
      expect(variables.t).toBe("first");
      rotates++;
      await Bun.sleep(80);
      return respond({ refreshToken: tokens(fresh, "second") });
    }
    if (query.includes("logout(")) {
      expect(variables.t).toBe("second");
      loggedOut = true;
      return respond({ logout: true });
    }
    expect(new Headers(options?.headers).get("authorization")).toBe("Bearer " + fresh);
    return respond({ me: { username: "synthetic" } });
  });
  try {
    await a.login("synthetic", "fake", async () => "123456");
    expect((await stat(join(directory, "sessions.sqlite"))).mode & 0o777).toBe(0o600);
    await expect(other.graphql("{ me { username } }")).rejects.toThrow("Sign in");
    const result = await Promise.all([a.graphql("{ me { username } }"), b.graphql("{ me { username } }")]);
    expect(rotates).toBe(1);
    expect(result[0]).toEqual(result[1]);
    await b.logout();
    expect(loggedOut).toBe(true);
    await expect(a.graphql("{ me { username } }")).rejects.toThrow("Sign in");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a standard MCP client discovers Cast tools and receives validated errors before API access", async () => {
  const api: CastClient = {
    origin: "http://127.0.0.1:13000",
    graphql: async () => { throw new Error("Unexpected API call"); },
    upload: async () => { throw new Error("Unexpected upload"); },
  };
  const server = createServer(api);
  const client = new Client({ name: "synthetic-cast-client", version: "1" });
  const [first, second] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(first);
    await client.connect(second);
    const { tools } = await client.listTools();
    expect(tools.some((t) => t.name === "find_vendors")).toBe(true);
    const result = await client.callTool({ name: "find_vendors", arguments: { unsupported: "x" } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("Invalid input") }]);
  } finally {
    await client.close();
    await server.close();
  }
});

test("upload allows /product-images and rejects unknown endpoints", async () => {
  const origin = "http://127.0.0.1:13000";
  const prevUrl = process.env.RETALE_CAST_API_URL;
  process.env.RETALE_CAST_API_URL = origin;
  try {
    const c = new RetaleClient(origin, "/tmp/unused", "synthetic-token");
    const network: { fetch: (input: Request | string | URL, options?: RequestInit) => Promise<Response> } = globalThis;
    spyOn(network, "fetch").mockImplementation(async (input, options) => {
      expect(String(input)).toBe(origin + "/product-images");
      expect(options?.method).toBe("POST");
      expect(new Headers(options?.headers).get("authorization")).toBe("Bearer synthetic-token");
      return Response.json({ id: "img-1", detailUrl: "/product-images/a.webp", thumbnailUrl: "/product-images/a-thumb.webp" });
    });
    const form = new FormData();
    form.append("productId", "prod-1");
    const out = await c.upload<{ id: string }>("/product-images", form);
    expect(out.id).toBe("img-1");
    await expect(c.upload("/unknown", form)).rejects.toThrow("Unknown Retale upload endpoint");
  } finally {
    if (prevUrl === undefined) delete process.env.RETALE_CAST_API_URL;
    else process.env.RETALE_CAST_API_URL = prevUrl;
  }
});
