// Multipart upload route for product images — the one binary endpoint outside
// GraphQL. A normal `multipart/form-data` POST (fields: `productId`, `file`)
// is the natural transport for a file; GraphQL handles the rest of image CRUD.
// Auth reuses the GraphQL stack: build a context, run `requirePermission`,
// and map its GraphQLError to an HTTP status.

import { Elysia } from "elysia";
import { GraphQLError } from "graphql";
import { requirePermission } from "../lib/authz.ts";
import { buildContext } from "../lib/context.ts";
import { localProductImagePath } from "../lib/uploads.ts";
import { addProductImage, ImageError } from "../services/product-image-service.ts";

/** HTTP status for an ImageError code. */
function statusFor(code: ImageError["code"]): number {
  switch (code) {
    case "PRODUCT_NOT_FOUND":
      return 404;
    case "INVALID_INPUT":
    case "PROCESSING_FAILED":
      return 400;
    default:
      return 500; // NOT_CONFIGURED / UPLOAD_FAILED
  }
}

export const productImagesRoute = new Elysia()
  // Serve locally-stored product gallery WebPs. Reads only — no auth; matches
  // GET /business-logo so the POS web app (:8081) and Console proxy (:443) can
  // display product pictures on the LAN. Filenames are immutable ULIDs.
  .get("/product-images/:filename", async ({ params, set }) => {
    const filePath = localProductImagePath(params.filename);
    if (!filePath) {
      set.status = 400;
      return { error: "invalid image filename" };
    }
    const file = Bun.file(filePath);
    if (!(await file.exists())) {
      set.status = 404;
      return { error: "image not found" };
    }
    set.headers["content-type"] = "image/webp";
    set.headers["cache-control"] = "public, max-age=31536000, immutable";
    set.headers["access-control-allow-origin"] = "*";
    return file;
  })
  .post(
  "/product-images",
  async ({ body, request, set }) => {
    const ctx = await buildContext({ request });
    try {
      await requirePermission(ctx, "product.edit");
    } catch (e) {
      const code = e instanceof GraphQLError ? e.extensions?.code : undefined;
      set.status = code === "UNAUTHENTICATED" ? 401 : 403;
      return { error: e instanceof Error ? e.message : "forbidden" };
    }

    const { productId, file } = (body ?? {}) as {
      productId?: unknown;
      file?: unknown;
    };
    if (typeof productId !== "string" || !productId.trim()) {
      set.status = 400;
      return { error: "productId is required" };
    }
    if (!(file instanceof File)) {
      set.status = 400;
      return { error: "a multipart 'file' is required" };
    }

    try {
      const data = new Uint8Array(await file.arrayBuffer());
      const image = await addProductImage({ productId, data });
      set.status = 201;
      return image;
    } catch (e) {
      if (e instanceof ImageError) {
        set.status = statusFor(e.code);
        return { error: e.message, code: e.code };
      }
      throw e;
    }
  },
);
