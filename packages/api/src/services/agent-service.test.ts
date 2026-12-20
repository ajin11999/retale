import { afterEach, describe, expect, test } from "bun:test";
import { sealAgentApiKey } from "../lib/secret-box.ts";
import {
  checkAgentHealth,
  completeChat,
  formatUpstreamRejection,
  normalizeApiKey,
  WorkflowError,
  type Agent,
} from "./agent-service.ts";
import { parseCatalogCsv } from "./catalog-import-service.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function storedAgent(overrides: Partial<Agent> = {}): Agent {
  const id = overrides.id ?? "01TESTAGENT000000000000001";
  const baseUrl = overrides.baseUrl ?? "https://api.example.test/v1";
  return {
    id,
    name: "Test Worker",
    apiKind: "openai_chat_completions",
    baseUrl,
    model: "test-model",
    credentialRef: "",
    apiKeyEncrypted: sealAgentApiKey("sk-test-secret-1234567890", id, baseUrl),
    vision: true,
    text: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe("normalizeApiKey", () => {
  test("preserves omitted credentials and trims valid keys", () => {
    expect(normalizeApiKey(undefined)).toBeUndefined();
    expect(normalizeApiKey(null)).toBeUndefined();
    expect(normalizeApiKey("  sk-valid-key-123  ")).toBe("sk-valid-key-123");
  });

  test("rejects Bearer prefixes, surrounding quotes, blank values, and whitespace", () => {
    expect(() => normalizeApiKey("")).toThrow(WorkflowError);
    expect(() => normalizeApiKey("   ")).toThrow(WorkflowError);
    expect(() => normalizeApiKey("Bearer sk-abc")).toThrow(/without a Bearer prefix/i);
    expect(() => normalizeApiKey('"sk-abc"')).toThrow(/without surrounding quotes/i);
    expect(() => normalizeApiKey("'sk-abc'")).toThrow(/without surrounding quotes/i);
    expect(() => normalizeApiKey("sk-abc def")).toThrow(/without spaces or line breaks/i);
  });
});

describe("formatUpstreamRejection", () => {
  test("extracts OpenAI error code and message while redacting leaked keys and URLs", () => {
    const body = JSON.stringify({
      error: {
        message:
          "Incorrect API key provided: sk-proj-abc1234567890xyz. You can find your API key at https://platform.openai.com/account/api-keys.",
        type: "invalid_request_error",
        code: "invalid_api_key",
      },
    });
    const message = formatUpstreamRejection(401, body);
    expect(message).toContain("The agent returned HTTP 401");
    expect(message).toContain("invalid_api_key");
    expect(message).toContain("Incorrect API key provided: [redacted]");
    expect(message).toContain("[redacted URL]");
    expect(message).not.toContain("sk-proj-");
    expect(message).not.toContain("platform.openai.com");
  });

  test("handles fixture error objects and falls back cleanly on HTML", () => {
    expect(formatUpstreamRejection(503, JSON.stringify({ error: { message: "Synthetic provider failure" } })))
      .toBe("The agent returned HTTP 503 (Synthetic provider failure). Check the model and credential.");
    expect(formatUpstreamRejection(502, "<html><body>Bad Gateway</body></html>"))
      .toBe("The agent returned HTTP 502. Check the model and credential.");
  });
});

describe("completeChat and checkAgentHealth", () => {
  test("completeChat surfaces sanitized 401 provider reason", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "invalid_api_key",
            message: "Incorrect API key provided: sk-test-secret-1234567890.",
          },
        }),
        { status: 401, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    try {
      await completeChat(storedAgent(), "System", "Hello");
      throw new Error("Expected completeChat to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(WorkflowError);
      expect((error as WorkflowError).code).toBe("AGENT_REJECTED");
      expect((error as WorkflowError).message).toContain("HTTP 401");
      expect((error as WorkflowError).message).toContain("invalid_api_key");
      expect((error as WorkflowError).message).not.toContain("sk-test-secret");
    }
  });

  test("checkAgentHealth probes /models with stored Bearer key", async () => {
    let capturedUrl = "";
    let capturedAuth = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedAuth = new Headers(init?.headers).get("authorization") ?? "";
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    expect(await checkAgentHealth(storedAgent())).toBe(true);
    expect(capturedUrl).toBe("https://api.example.test/v1/models");
    expect(capturedAuth).toBe("Bearer sk-test-secret-1234567890");

    globalThis.fetch = (async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch;
    expect(await checkAgentHealth(storedAgent())).toBe(false);
  });
});

describe("parseCatalogCsv Indonesian supplier headers", () => {
  test("parses JENIS_PRODUK, KEMASAN, HARGA_SATUAN/HARGA_STN, and KETERANGAN without treating pack size as MOQ", () => {
    const csv = [
      "KATEGORI,SUB_KATEGORI,NO,JENIS_PRODUK,SAE,API_SERVICE,KEMASAN,HARGA_CTN,HARGA_SATUAN,KETERANGAN",
      'JUMBO MOTOR CYCLE OIL,X\'COOL SERIES,20,JB X\'COOL GEAR MATIC (24X120ML),,,24 X 120 ML,260700,10863,"1+ 4pcs, 4+1"',
    ].join("\n");
    const rows = parseCatalogCsv(csv, true);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      vendorCode: "",
      name: "JB X'COOL GEAR MATIC (24X120ML)",
      unitText: "24 X 120 ML",
      priceMinor: 10863,
      moq: null,
      note: "1+ 4pcs, 4+1",
    });

    const partsCsv = [
      "KATEGORI,NO,JENIS_PRODUK,SAE_API,KEMASAN,HARGA_CTN,HARGA_STN,KETERANGAN",
      "AKIO BALL AND ROLLER BEARING,4,AKIO BALL AND ROLLER BEARING 6201-2RS,,300 X 1,1620000,5400,600 pcs campur bonus 60 pcs",
    ].join("\n");
    const partRows = parseCatalogCsv(partsCsv, true);
    expect(partRows).toHaveLength(1);
    expect(partRows[0]!.name).toBe("AKIO BALL AND ROLLER BEARING 6201-2RS");
    expect(partRows[0]!.priceMinor).toBe(5400);
    expect(partRows[0]!.unitText).toBe("300 X 1");
    expect(partRows[0]!.moq).toBeNull();
  });
});
