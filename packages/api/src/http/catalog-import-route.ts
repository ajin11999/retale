import { Elysia } from "elysia";
import { GraphQLError } from "graphql";
import { requirePermission } from "../lib/authz.ts";
import { buildContext } from "../lib/context.ts";
import { WorkflowError } from "../services/agent-service.ts";
import { CatalogExtractError } from "../services/catalog-extract-service.ts";
import { MAX_CATALOG_BYTES, readCatalogFile } from "../services/catalog-file-service.ts";
import { buildCatalogPreview, CatalogImportError, createCatalogImport, markCatalogImport } from "../services/catalog-import-service.ts";
import { getCatalogTaskFile, startCatalogTask } from "../services/catalog-task-service.ts";
import { getVendor, VendorError } from "../services/vendor-service.ts";

const statusForError: Record<string, number> = {
  UNAUTHENTICATED: 401, FORBIDDEN: 403, VENDOR_NOT_FOUND: 404, NOT_FOUND: 404,
  INVALID_INPUT: 400, CONFLICT: 409, UNSUPPORTED_TYPE: 415, NOT_CONFIGURED: 501,
  LLM_UNREACHABLE: 503, LLM_REJECTED: 502, PROCESSING_FAILED: 422, SOURCE_UNAVAILABLE: 503,
};

function requestError(error: unknown) {
  if (error instanceof GraphQLError || error instanceof WorkflowError || error instanceof CatalogImportError ||
      error instanceof CatalogExtractError || error instanceof VendorError) {
    const code = error instanceof GraphQLError ? String(error.extensions.code) : error.code;
    return { status: statusForError[code] ?? 500, code, message: error.message };
  }
  console.error("Catalog import request failed", error);
  return { status: 500, code: "PROCESSING_FAILED", message: "Catalog import failed." };
}

export const catalogImportRoute = new Elysia()
  .get("/catalog-imports/:id/source", async ({ params, request, set }) => {
    try {
      await requirePermission(await buildContext({ request }), "vendor.catalog.import");
      const { name, data } = await getCatalogTaskFile(params.id);
      return new Response(new Uint8Array(data), {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": `attachment; filename="${name.replace(/[^a-zA-Z0-9 ._-]/g, "_")}"`,
          "x-content-type-options": "nosniff",
          "cache-control": "private, no-store",
        },
      });
    } catch (error) {
      const failure = requestError(error);
      set.status = failure.status;
      return { error: failure.message, code: failure.code };
    }
  })
  .post("/catalog-imports", async ({ request, set }) => {
    let importId: string | undefined;
    try {
      const viewer = await requirePermission(await buildContext({ request }), "vendor.catalog.import");
      const body = await request.formData().catch(() => null);
      const vendorId = body?.get("vendorId");
      const files = body?.getAll("file") ?? [];
      const file = files.length === 1 ? files[0] : null;
      if (typeof vendorId !== "string" || !vendorId.trim() || !(file instanceof File) || !file.size) {
        throw new WorkflowError("INVALID_INPUT", "Choose a vendor and one nonempty pricelist file.");
      }
      if (file.size > MAX_CATALOG_BYTES) {
        set.status = 413;
        return { error: "Limit the pricelist file to 15 MB." };
      }

      const bytes = new Uint8Array(await file.arrayBuffer());
      if (body?.get("task") === "true") {
        const task = await startCatalogTask(vendorId, file.name, bytes, viewer.userId, body.get("instruction"));
        return { importId: task.id };
      }

      // Continue accepting legacy preview requests from existing clients.
      await getVendor(vendorId);
      importId = await createCatalogImport(vendorId, file.name, viewer.userId);
      const mimeExtensions: Record<string, string> = {
        "text/csv": "csv", "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
      };
      const hint = mimeExtensions[file.type];
      const filename = hint && !/\.(csv|txt|xlsx?|pdf|jpe?g|png|webp)$/i.test(file.name) ? `${file.name}.${hint}` : file.name;
      const extracted = await readCatalogFile(bytes, filename);
      const preview = await buildCatalogPreview(vendorId, extracted.rows);
      await markCatalogImport(importId, {
        status: "ready", rowCount: preview.length, modelUsed: extracted.modelUsed,
        tokenUsage: "tokenUsage" in extracted ? extracted.tokenUsage : undefined,
      });
      return { importId, source: extracted.modelUsed, rows: preview, warnings: extracted.warnings };
    } catch (error) {
      const failure = requestError(error);
      if (importId) {
        await markCatalogImport(importId, { status: "failed", errorCode: failure.code, errorMessage: failure.message.slice(0, 1000) });
      }
      set.status = failure.status;
      return { error: failure.message, code: failure.code, importId };
    }
  }, { parse: "none" });
