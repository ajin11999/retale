import { error } from "@sveltejs/kit";
import { env } from "$env/dynamic/private";
import type { RequestHandler } from "./$types";

const SAFE_WEBP_FILENAME = /^[A-Za-z0-9_-]+\.webp$/;

const apiRoot = () =>
  (env.GRAPHQL_URL ?? "http://localhost:3000/graphql").replace(/\/graphql\/?$/, "");

// Proxy locally-stored product gallery WebPs from the API so Console pages
// (product detail gallery + quick-picker preview) render `/product-images/...`
// same-origin without reaching across ports or TLS certs.
export const GET: RequestHandler = async ({ params, fetch, setHeaders }) => {
  if (!SAFE_WEBP_FILENAME.test(params.file)) error(400, "Invalid image filename.");
  const res = await fetch(`${apiRoot()}/product-images/${params.file}`);
  if (!res.ok) error(res.status === 404 ? 404 : 502, "Image not found.");
  setHeaders({
    "content-type": res.headers.get("content-type") ?? "image/webp",
    "cache-control": res.headers.get("cache-control") ?? "public, max-age=31536000, immutable",
  });
  return new Response(res.body, { status: 200 });
};
