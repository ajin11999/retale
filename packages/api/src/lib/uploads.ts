// Local on-disk storage for uploaded assets. This is a LAN-only deployment
// (see CLAUDE.md), so assets that are only consumed inside the network — like
// the business logo — live on the API's own disk rather than in cloud Blob.
//
// Override the location with UPLOADS_DIR; otherwise it sits under the API
// process's working directory.

import { mkdir } from "node:fs/promises";
import path from "node:path";

/** Root directory for locally-stored uploads. */
export const UPLOADS_DIR = process.env.UPLOADS_DIR
  ? path.resolve(process.env.UPLOADS_DIR)
  : path.join(process.cwd(), "uploads");

/**
 * Absolute path to the single business-logo file. There is exactly one logo,
 * so a fixed filename is enough; callers bust browser caches with a version
 * query param keyed off the settings row's updatedAt.
 */
export const BUSINESS_LOGO_PATH = path.join(UPLOADS_DIR, "business", "logo.png");

/** URL prefix for locally-stored product gallery images. */
export const PRODUCT_IMAGE_URL_PREFIX = "/product-images/";

/** Directory holding locally-stored product gallery WebP files. */
export const PRODUCT_IMAGES_DIR = path.join(UPLOADS_DIR, "product-images");

const SAFE_WEBP_FILENAME = /^[A-Za-z0-9_-]+\.webp$/;

/**
 * Resolve a product-image filename inside PRODUCT_IMAGES_DIR, returning null
 * if the filename is not a simple `<id>.webp` (prevents path traversal).
 */
export function localProductImagePath(filename: string): string | null {
  if (!SAFE_WEBP_FILENAME.test(filename)) return null;
  return path.join(PRODUCT_IMAGES_DIR, filename);
}

/** Extract the local disk path for a `/product-images/<file>` URL, or null. */
export function localProductImagePathFromUrl(url: string): string | null {
  if (!url.startsWith(PRODUCT_IMAGE_URL_PREFIX)) return null;
  return localProductImagePath(url.slice(PRODUCT_IMAGE_URL_PREFIX.length));
}

/** Create a directory (and parents) if it does not already exist. */
export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}
