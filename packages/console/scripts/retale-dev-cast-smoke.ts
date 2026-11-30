import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { checked, graphql, login, pool } from "./retale-dev-smoke-client.ts";

const origin = "http://127.0.0.1:13001";
const retiredPaths = [
  "/cast", "/cast/agents", "/cast/invoices?rfq=synthetic", "/cast/improvements",
  "/work-with-ai", "/work-with-ai/purchasing/pricelists", "/settings/agents",
  "/invoice-memory/sources/synthetic", "/catalog-imports/synthetic/source",
];

async function checkRoutes(auth?: string) {
  const headers = auth ? { cookie: `access_token=${auth}` } : undefined;
  for (const path of retiredPaths) {
    const response = await fetch(origin + path, { headers, redirect: "manual" });
    assert.equal(response.status, 404, path);
    await response.body?.cancel();
  }
}

let session: Awaited<ReturnType<typeof login>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  await checkRoutes();
  session = await login("dev-owner");
  await checkRoutes(session.accessToken);
  browser = await chromium.launch({ executablePath: process.env.RETALE_CHROMIUM_PATH, args: ["--no-sandbox"] });
  const context = await browser.newContext({ baseURL: origin, locale: "en-US" });
  await context.addCookies([{ url: origin, name: "access_token", value: session.accessToken, httpOnly: true }]);
  const page = await context.newPage();
  for (const path of ["/purchases", "/rfqs"]) {
    assert.equal((await page.goto(path))?.status(), 200);
    await expect(page.locator("main h1")).toBeVisible();
    await expect(page.getByRole("link", { name: /Work with AI|Retale Cast/ })).toHaveCount(0);
  }
  console.log("Retired Cast URLs returned 404 with and without a session. Manual purchases and RFQs opened in Chromium.");
} finally {
  try {
    await browser?.close();
    if (session) checked(await graphql("mutation Logout($token:String!){logout(refreshToken:$token)}", { token: session.refreshToken }, session.accessToken));
  } finally {
    await pool.end();
  }
}
