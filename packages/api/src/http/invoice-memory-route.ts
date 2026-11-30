import { Elysia } from "elysia";
import { GraphQLError } from "graphql";
import { requirePermission } from "../lib/authz.ts";
import { buildContext } from "../lib/context.ts";
import { WorkflowError } from "../services/agent-service.ts";
import { importInvoice } from "../services/invoice-review-service.ts";
import { getInvoiceSource, MAX_INVOICE_BYTES, MAX_INVOICE_TEXT } from "../services/invoice-source-service.ts";

const authStatus = (error: unknown) => error instanceof GraphQLError && error.extensions.code === "UNAUTHENTICATED" ? 401 : 403;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "Forbidden.";

export const invoiceMemoryRoute = new Elysia()
  .get("/invoice-memory/sources/:id", async ({ params, request, set }) => {
    try {
      await requirePermission(await buildContext({ request }), "purchase.edit");
    } catch (error) {
      set.status = authStatus(error);
      return { error: errorMessage(error) };
    }
    try {
      const { name, mediaType, data } = await getInvoiceSource(params.id);
      const filename = name.replace(/[^a-zA-Z0-9 ._-]/g, "_");
      return new Response(typeof data === "string" ? data : new Uint8Array(data), {
        headers: {
          "content-type": mediaType,
          "content-disposition": `attachment; filename="${filename}"`,
          "x-content-type-options": "nosniff",
          "cache-control": "private, no-store",
        },
      });
    } catch (error) {
      if (!(error instanceof WorkflowError)) throw error;
      set.status = error.code === "NOT_FOUND" ? 404 : 503;
      return { error: error.message };
    }
  })
  .post("/invoice-memory", async ({ request, set }) => {
    const ctx = await buildContext({ request });
    let userId: string;
    try {
      ({ userId } = await requirePermission(ctx, "purchase.edit"));
    } catch (error) {
      set.status = authStatus(error);
      return { error: errorMessage(error) };
    }
    const body = await request.formData().catch(() => null);
    if (!body) {
      set.status = 400;
      return { error: "Submit invoice input as form data." };
    }
    const field = (key: string) => {
      const value = body.get(key);
      return typeof value === "string" ? value.trim() || null : null;
    };
    const purchaseId = field("purchaseId");
    const rfqId = field("rfqId");
    const vendorId = field("vendorId");
    if (!purchaseId && !rfqId) {
      try {
        await requirePermission(ctx, "purchase.create");
      } catch (error) {
        set.status = authStatus(error);
        return { error: errorMessage(error) };
      }
    }
    const files = [...body.getAll("file"), ...body.getAll("files")];
    const text = field("text");
    const replace = field("replaceRevision");
    const replaceRevision = replace == null ? null : Number(replace);
    if ((purchaseId && rfqId) || (!purchaseId && !rfqId && !vendorId) ||
        files.length > 10 || !files.every((file): file is File => file instanceof File && file.size > 0) ||
        (!files.length && !text) || (text && text.length > MAX_INVOICE_TEXT) ||
        (replaceRevision != null && (!Number.isSafeInteger(replaceRevision) || replaceRevision < 1))) {
      set.status = 400;
      return { error: "Choose one vendor, purchase or RFQ and submit valid invoice attachments or pasted text." };
    }
    if (files.reduce((sum, file) => sum + file.size, Buffer.byteLength(text ?? "")) > MAX_INVOICE_BYTES) {
      set.status = 413;
      return { error: "The combined invoice input exceeds 15 MB." };
    }

    try {
      return await importInvoice({
        purchaseId, rfqId, vendorId, format: field("format"), replaceRevision, userId, text, append: field("append") === "true",
        files: await Promise.all(files.map(async (file) => ({ name: file.name, data: new Uint8Array(await file.arrayBuffer()) }))),
      });
    } catch (error) {
      if (!(error instanceof WorkflowError)) throw error;
      set.status = ({
        INVALID_INPUT: 400, NOT_FOUND: 404, CONFLICT: 409, AGENT_NOT_CONFIGURED: 422, SOURCE_UNAVAILABLE: 503,
      } as Record<string, number>)[error.code] ?? 502;
      return { error: error.message, code: error.code };
    }
  }, { parse: "none" });
