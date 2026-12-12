import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, expect } from "@playwright/test";
import { RetaleClient } from "../../cast/client.ts";
import { invoke } from "../../cast/index.ts";
import { checked, graphql, login, pool } from "./retale-dev-smoke-client.ts";

const api = "http://127.0.0.1:13000";
const consoleOrigin = "http://127.0.0.1:13001";
process.env.RETALE_CAST_API_URL = api;
const serial = randomUUID().slice(0, 8);
const productName = `Synthetic plug caps ${serial}`;
const vendorName = `Synthetic Cap Supplier ${serial}`;
const warning = "Confirm fitment and source a compatible alternative.";
const fields = "id productId productName vendorId vendorName scope status sourceType source reportedOn notes retiredAt supersedesId variants { variantId sku }";
const saveMutation = `mutation Save($input: PurchasingGuidanceInput!) { savePurchasingGuidance(input:$input) { ${fields} } }`;
const matchQuery = `query Matches($ids:[ID!]!,$vendor:ID) { purchasingGuidanceForVariants(variantIds:$ids,vendorId:$vendor) {
  variantIds guidance { ${fields} }
} }`;
type Guidance = {
  id: string; productName: string; vendorId: string | null; vendorName: string | null; notes: string | null;
  retiredAt: string | null; supersedesId: string | null; source: string; variants: { variantId: string | null; sku: string }[];
};
type Match = { guidance: Guidance; variantIds: string[] };
const vendors: string[] = [];
let productId: string | undefined;
let requisitionId: string | undefined;
let rfqId: string | undefined;
let purchaseId: string | undefined;
let session: Awaited<ReturnType<typeof login>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  session = await login("dev-owner");
  const auth = session.accessToken;
  const cast = new RetaleClient(api, undefined, auth);
  const run = async <T>(query: string, variables: object = {}) => checked(await graphql<T>(query, variables, auth));
  const { signAccessToken, verifyAccessToken } = await import("../../api/src/lib/jwt.ts");
  const owner = await verifyAccessToken(auth);
  const restricted = await signAccessToken({ ...owner, isRoot: false, roleIds: [] });

  async function addVendor(name: string) {
    const { createVendor } = await run<{ createVendor: { id: string } }>(
      "mutation Vendor($name:String!){createVendor(name:$name){id}}", { name });
    vendors.push(createVendor.id);
    return createVendor.id;
  }
  const vendor = await addVendor(vendorName);
  const otherVendor = await addVendor(`Synthetic Other Supplier ${serial}`);
  const { createProduct: product } = await run<{ createProduct: { id: string; variants: { id: string; sku: string }[] } }>(
    `mutation Product($name:String!,$variants:[VariantInput!]!){
      createProduct(name:$name,priceMode:tax_inclusive,variants:$variants){id variants{id sku}}
    }`, { name: productName, variants: ["A", "B", "C"].map(label => ({ sku: `SYN-CAP-${serial}-${label}`, label, priceMinor: 12 })) },
  );
  productId = product.id;
  const [a, b, c] = ["A", "B", "C"].map(suffix => product.variants.find(variant => variant.sku.endsWith(suffix))!.id);
  const base = {
    productId, variantIds: [a, c], vendorId: vendor, status: "discontinued", sourceType: "supplier_report",
    source: "Synthetic supplier email", reportedOn: "2026-01-15", notes: warning,
  };
  const save = async (input: object) => (await run<{ savePurchasingGuidance: Guidance }>(saveMutation, { input })).savePurchasingGuidance;
  const matches = async (ids: string[], vendor?: string) => (
    await run<{ purchasingGuidanceForVariants: Match[] }>(matchQuery, { ids, vendor })
  ).purchasingGuidanceForVariants;
  const history = async () => (await run<{ productPurchasingGuidance: Guidance[] }>(
    `query History($id:ID!){ productPurchasingGuidance(productId:$id,includeRetired:true) { ${fields} } }`, { id: product.id }
  )).productPurchasingGuidance;
  assert.equal((await graphql(saveMutation, { input: base }, restricted)).errors?.[0]?.extensions?.code, "FORBIDDEN");
  assert.equal((await graphql(matchQuery, { ids: [a] }, restricted)).errors?.[0]?.extensions?.code, "FORBIDDEN");
  assert.equal((await graphql(matchQuery, { ids: [a] })).errors?.[0]?.extensions?.code, "UNAUTHENTICATED");
  for (const sourceType of ["supplier_report", "buyer_observation"]) {
    assert.equal((await graphql(saveMutation, { input: { ...base, vendorId: null, sourceType } }, auth)).errors?.[0]?.extensions?.code, "INVALID_INPUT");
  }
  const row = await save(base);
  const general = await save({ ...base, variantIds: [], vendorId: null, status: "source_alternative",
    sourceType: "buyer_observation", source: "Synthetic buying review", notes: "Compare alternate stock." });
  const scoped = (await matches([a, b, c], vendor)).find(match => match.guidance.id === row.id)!;
  assert.deepEqual(new Set(scoped.variantIds), new Set([a, c]));
  assert(!(await matches([a], otherVendor)).some(match => match.guidance.id === row.id));
  assert((await matches([b], otherVendor)).some(match => match.guidance.id === general.id));
  assert((await matches([a])).some(match => match.guidance.id === row.id));
  assert((await invoke("get_purchasing_guidance", { variantIds: [a], vendorId: vendor }, cast) as Match[])
    .some(match => match.guidance.id === row.id && match.guidance.notes === warning));

  requisitionId = (await run<{ createRequisition: { id: string } }>(
    "mutation Requisition($name:String!){createRequisition(name:$name){id}}", { name: productName })).createRequisition.id;
  const { createRequisitionItem: reqItem } = await run<{ createRequisitionItem: { id: string } }>(
    "mutation ReqItem($id:ID!,$variant:ID!){createRequisitionItem(requisitionId:$id,variantId:$variant,qtyRequested:4){id}}",
    { id: requisitionId, variant: a });
  const rfq = await invoke("save_rfq_draft", { vendorId: vendor, lines: [
    { sourceKind: "requisition", sourceId: reqItem.id, description: productName, quantity: 2 },
  ] }, cast) as { id: string };
  rfqId = rfq.id;
  const read = await invoke("get_rfq", { id: rfq.id }, cast) as { purchasingGuidance: Match[]; items: { items: { requisitionItemId: string }[] } };
  assert(read.purchasingGuidance.some(match => match.guidance.id === row.id));
  assert.equal(read.items.items[0]?.requisitionItemId, reqItem.id);
  purchaseId = (await run<{ createPurchase: { id: string } }>(
    'mutation Purchase($vendor:ID!){createPurchase(vendorId:$vendor,date:"2026-01-16"){id}}', { vendor })).createPurchase.id;
  const { createPurchaseItem } = await run<{ createPurchaseItem: { variantId: string } }>(
    "mutation PoItem($id:ID!,$variant:ID!){createPurchaseItem(purchaseId:$id,variantId:$variant,qtyOrdered:2,unitCostMinor:5){variantId}}",
    { id: purchaseId, variant: a });
  assert.equal(createPurchaseItem.variantId, a, "Advice must not block a buyer from adding the line.");
  await pool.execute("INSERT INTO reorder_suggestions (id,variant_id,vendor_id,current_stock,reorder_point,suggested_qty,status,generated_at) VALUES (?,?,?,?,?,?,?,NOW())",
    [randomUUID().replaceAll("-", "").slice(0, 26), a, vendor, 0, 5, 5, "open"]);

  if (!process.argv.includes("--api-only")) {
    browser = await chromium.launch({ executablePath: process.env.RETALE_CHROMIUM_PATH, args: ["--no-sandbox"] });
    const context = await browser.newContext({ baseURL: consoleOrigin, locale: "en-US" });
    await context.route(/^https?:\/\/(?!127\.0\.0\.1:13001\/)/, route => route.abort());
    await context.addCookies([{ url: consoleOrigin, name: "access_token", value: auth, httpOnly: true }]);
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(120_000);
    const visit = async (path: string) => assert.equal((await page.goto(path, { waitUntil: "networkidle" }))?.status(), 200);
    await visit(`/products/${productId}`);
    const editor = page.locator("#purchasing-guidance");
    await expect(editor.getByText(warning)).toBeVisible();
    await editor.getByRole("button", { name: "Add guidance" }).click();
    await editor.getByLabel("Evidence type").selectOption("buyer_observation");
    await editor.getByLabel("Source or reference").fill("Synthetic console entry");
    await editor.getByRole("button", { name: "Save", exact: true }).click();
    await expect(editor.getByText(/Synthetic console entry/)).toBeVisible();
    await editor.getByRole("button", { name: "Correct", exact: true }).first().click();
    await editor.getByLabel("Source or reference").fill("Synthetic corrected entry");
    await editor.getByRole("button", { name: "Save correction" }).click();
    await expect(editor.getByText(/Synthetic corrected entry/)).toBeVisible();
    page.once("dialog", dialog => dialog.accept());
    await editor.getByRole("button", { name: "Retire", exact: true }).first().click();
    await expect(editor.getByText(/Synthetic corrected entry/)).toHaveCount(0);
    await editor.getByLabel("Show history").check();
    await expect(editor.getByText(/Synthetic corrected entry/)).toBeVisible();
    for (const path of [`/vendors/${vendor}`, `/requisitions/${requisitionId}`, "/reorder", `/rfqs/${rfqId}`, `/purchases/${purchaseId}`]) {
      await visit(path);
      await expect(page.getByText(warning).first(), path).toBeVisible();
    }
    await run("mutation ChangeVendor($id:ID!,$vendor:ID!){updatePurchase(id:$id,vendorId:$vendor){id}}",
      { id: purchaseId, vendor: otherVendor });
    await visit(`/purchases/${purchaseId}`);
    await expect(page.getByText("Compare alternate stock.")).toBeVisible();
    await expect(page.getByText(warning)).toHaveCount(0);
  }

  const invalidCorrection = await graphql(saveMutation, { input: { ...base, replacesId: row.id, variantIds: ["invalid-variant"] } }, auth);
  assert.equal(invalidCorrection.errors?.[0]?.extensions?.code, "INVALID_INPUT");
  assert((await matches([a], vendor)).some(match => match.guidance.id === row.id), "Failed corrections must roll back retirement.");
  const contenders = await Promise.all(["Rechecked", "Checked again"].map(source =>
    graphql<{ savePurchasingGuidance: Guidance }>(saveMutation, { input: { ...base, source, replacesId: row.id } }, auth)));
  const replacement = contenders.find(result => !result.errors)?.data.savePurchasingGuidance;
  assert(replacement && contenders.some(result => result.errors?.[0]?.extensions?.code === "CONFLICT"));
  assert.equal(replacement.supersedesId, row.id);
  assert.equal((await history()).find(item => item.id === row.id)?.notes, warning);
  assert((await history()).find(item => item.id === row.id)?.retiredAt);
  await run("mutation Retire($id:ID!){retirePurchasingGuidance(id:$id)}", { id: general.id });
  assert(!(await matches([a], vendor)).some(match => match.guidance.id === general.id));
  await pool.execute("DELETE FROM product_variants WHERE id = ?", [c]);
  const variantHistory = (await history()).find(item => item.id === replacement.id)?.variants;
  assert(variantHistory?.some(variant => variant.variantId === null && variant.sku.endsWith("C")));
  await pool.execute("DELETE FROM vendors WHERE id = ?", [vendor]);
  assert(!(await matches([a])).some(match => match.guidance.id === replacement.id), "Deleting a supplier must not broaden its warning.");
  const savedSnapshot = (await history()).find(item => item.id === replacement.id);
  assert.equal(savedSnapshot?.vendorId, null);
  assert.equal(savedSnapshot?.vendorName, vendorName);
  assert.equal(savedSnapshot?.productName, productName);
  console.log(`Verified purchasing guidance scope, evidence, permissions, history, synthetic purchasing flow, and Cast${browser ? " and console" : ""}.`);
} finally {
  try {
    await browser?.close();
    if (purchaseId) await pool.execute("DELETE FROM purchases WHERE id = ?", [purchaseId]);
    if (rfqId) await pool.execute("DELETE FROM request_for_quotations WHERE id = ?", [rfqId]);
    if (requisitionId) await pool.execute("DELETE FROM purchase_requisitions WHERE id = ?", [requisitionId]);
    if (productId) {
      await pool.execute("DELETE FROM purchasing_guidance WHERE product_id = ? AND supersedes_id IS NOT NULL", [productId]);
      await pool.execute("DELETE FROM purchasing_guidance WHERE product_id = ?", [productId]);
      await pool.execute("DELETE FROM products WHERE id = ?", [productId]);
    }
    for (const id of vendors) await pool.execute("DELETE FROM vendors WHERE id = ?", [id]);
    if (session) checked(await graphql("mutation Logout($token:String!){logout(refreshToken:$token)}",
      { token: session.refreshToken }, session.accessToken));
  } finally {
    await pool.end();
  }
}
