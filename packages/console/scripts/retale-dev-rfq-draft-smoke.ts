import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium, expect } from "@playwright/test";
import { fixtureVendor } from "../../api/scripts/retale-dev-fixture.ts";
import { RetaleClient } from "../../cast/client.ts";
import { invoke } from "../../cast/index.ts";
import { checked, db, graphql, login, pool } from "./retale-dev-smoke-client.ts";

const api = "http://127.0.0.1:13000";
const consoleOrigin = "http://127.0.0.1:13001";
process.env.RETALE_CAST_API_URL = api;

const updateStatus = `mutation Status($id: ID!, $status: RfqStatus, $expected: RfqStatus!, $memo: String) {
  updateRfq(id: $id, status: $status, expectedStatus: $expected, memo: $memo) { status memo }
}`;
type Line = {
  id: string; sectionId: string; requisitionItemId: string; variantId: string;
  qtyRequested: number; targetUnitCostMinor: number; quotedUnitCostMinor: number;
};
type Snapshot = {
  id: string; rfqNumber: string; editToken: string; status: string; memo: string; purchaseId: string | null;
  sections: { id: string; name: string }[]; items: { items: Line[] };
};
type Session = Awaited<ReturnType<typeof login>>;
const sessions: Session[] = [];
let requisitionId: string | undefined;
let rfqId: string | undefined;
let catalogItemId: string | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  const worker = await login("dev-worker");
  sessions.push(worker);
  const owner = await login("dev-owner");
  sessions.push(owner);
  const cast = new RetaleClient(api, undefined, worker.accessToken);
  const ownerCast = new RetaleClient(api, undefined, owner.accessToken);
  const { signAccessToken, verifyAccessToken } = await import("../../api/src/lib/jwt.ts");
  const workerClaims = await verifyAccessToken(worker.accessToken);
  const restricted = await signAccessToken({ ...workerClaims, roleIds: [] });
  const mapped = await db.query.productVariants.findFirst({ where: (table, { eq }) => eq(table.sku, "SYN-DT-001") });
  const different = await db.query.productVariants.findFirst({ where: (table, { eq }) => eq(table.sku, "SYN-DT-002") });
  const vendor = await db.query.vendors.findFirst({ where: (table, { eq }) => eq(table.name, fixtureVendor) });
  assert(mapped && different && vendor, "Seed retale-dev first.");

  const catalogCode = `SYN-CAT-${randomUUID().slice(0, 8)}`;
  catalogItemId = checked(await graphql<{ createCatalogItem: { id: string } }>(
    `mutation CatalogItem($vendorId: ID!, $code: String!, $variantId: ID!) {
      createCatalogItem(vendorId:$vendorId, vendorCode:$code, name:"Synthetic Catalog Part", unitText:"pcs", priceMinor:12500, mappedVariantId:$variantId) { id }
    }`, { vendorId: vendor.id, code: catalogCode, variantId: mapped.id }, owner.accessToken,
  )).createCatalogItem.id;
  const catalogLookup = await invoke("find_vendor_catalog_items", { vendorId: vendor.id, vendorCode: catalogCode }, cast) as {
    total: number; items: { id: string; priceMinor: number; mappedVariantId: string | null }[];
  };
  assert.equal(catalogLookup.total, 1);
  assert.equal(catalogLookup.items[0]?.id, catalogItemId);
  assert.equal(catalogLookup.items[0]?.priceMinor, 12500);
  const deniedCatalog = await graphql("query DeniedCatalog($vendorId: ID!){catalogItems(vendorId:$vendorId){id}}",
    { vendorId: vendor.id }, restricted);
  assert.equal(deniedCatalog.errors?.[0]?.extensions?.code, "FORBIDDEN");

  const name = `Synthetic Cast RFQ ${randomUUID()}`;
  requisitionId = checked(await graphql<{ createRequisition: { id: string } }>(
    "mutation Requisition($name: String!){createRequisition(name:$name){id}}", { name }, worker.accessToken,
  )).createRequisition.id;
  const source = checked(await graphql<{ createRequisitionItem: { id: string } }>(
    `mutation AddSource($id: ID!, $variant: ID!) {
      createRequisitionItem(requisitionId:$id, variantId:$variant, qtyRequested:5) { id }
    }`, { id: requisitionId, variant: mapped.id }, worker.accessToken,
  )).createRequisitionItem.id;
  const found = await invoke("find_requisitions", { search: name }, cast) as { exactMatchCount: number };
  assert.equal(found.exactMatchCount, 1);
  const lookup = await invoke("get_requisition", { id: requisitionId }, cast) as { items: { items: { id: string; remainingQty: number }[] } };
  assert.equal(lookup.items.items[0]?.id, source);
  assert.equal(lookup.items.items[0]?.remainingQty, 5);

  const created = await invoke("save_rfq_draft", { vendorId: vendor.id, lines: [
    { sourceKind: "requisition", sourceId: source, description: "Synthetic first line", quantity: 1, targetUnitCostMinor: 12500 },
  ] }, cast) as Snapshot;
  const id = rfqId = created.id;
  const read = () => invoke("get_rfq", { rfqNumber: created.rfqNumber }, cast) as Promise<Snapshot>;
  const original = await read();
  assert.equal(original.items.items[0]?.targetUnitCostMinor, 12500);
  assert.equal(original.items.items[0]?.quotedUnitCostMinor, 0);
  const edit = (editToken: string, changes: Record<string, unknown>) =>
    invoke("edit_rfq_draft", { id, editToken, ...changes }, cast) as Promise<Snapshot>;
  const denied = await graphql(`mutation Denied($input: RfqDraftEdit!){editRfqDraft(input:$input){editToken}}`,
    { input: { id, editToken: original.editToken, memo: "Unauthorized" } }, restricted);
  assert.equal(denied.errors?.[0]?.extensions?.code, "FORBIDDEN");
  const deniedRead = await graphql("query DeniedRead($id: ID!){rfqSnapshot(id:$id){editToken}}", { id }, restricted);
  assert.equal(deniedRead.errors?.[0]?.extensions?.code, "FORBIDDEN");

  const first = original.items.items[0]!;
  await assert.rejects(edit(original.editToken, { memo: "Rolled back", lines: [
    { id: first.id, sectionName: "Rolled back" },
    { variantId: different.id, requisitionItemId: source, qtyRequested: 1 },
  ] }), /must match the linked requisition/);
  assert.deepEqual(await read(), original);

  const saved = await edit(original.editToken, { memo: "Synthetic memo", lines: [
    { id: first.id, sectionName: "Synthetic brand", qtyRequested: 2 },
    { sectionName: "synthetic brand", requisitionItemId: source, qtyRequested: 3, targetUnitCostMinor: 13250.5 },
  ] });
  assert.equal(saved.sections.length, 1);
  assert.deepEqual(saved.items.items.map(line => [
    line.sectionId, line.variantId, line.requisitionItemId, line.qtyRequested, line.targetUnitCostMinor, line.quotedUnitCostMinor,
  ]), [
    [saved.sections[0]!.id, mapped.id, source, 2, 12500, 0],
    [saved.sections[0]!.id, mapped.id, source, 3, 13250.5, 0],
  ]);
  assert.equal(saved.items.items[0]!.id, first.id);
  const repriced = await edit(saved.editToken, { lines: [{ id: first.id, targetUnitCostMinor: 12750 }] });
  assert.equal(repriced.items.items[0]?.targetUnitCostMinor, 12750);
  assert.equal(repriced.items.items[0]?.quotedUnitCostMinor, 0);
  assert.equal(repriced.items.items[1]?.targetUnitCostMinor, 13250.5);
  await assert.rejects(edit(repriced.editToken, { lines: [{ id: first.id, targetUnitCostMinor: -1 }] }), /Invalid input/);
  const storedRequisition = await db.query.purchaseRequisitionItems.findFirst({ where: (table, { eq }) => eq(table.id, source) });
  assert.equal(storedRequisition?.qtyOrdered, 0);
  await assert.rejects(edit(repriced.editToken, { lines: [{ id: first.id, qtyRequested: 3 }] }), /remaining quantity/);
  await assert.rejects(edit(original.editToken, { memo: "Older chat" }), /RFQ changed/);
  checked(await graphql(`mutation ConsoleLineEdit($id: ID!) {
    updateRfqItem(id:$id, description:"Console line edit") { id }
  }`, { id: first.id }, worker.accessToken));
  await assert.rejects(edit(repriced.editToken, { memo: "Older than the console edit" }), /RFQ changed/);
  const current = await read();
  const contenders = await Promise.allSettled([
    edit(current.editToken, { memo: "Concurrent A" }),
    edit(current.editToken, { memo: "Concurrent B" }),
  ]);
  assert.equal(contenders.filter(outcome => outcome.status === "fulfilled").length, 1);
  assert.equal(contenders.filter(outcome => outcome.status === "rejected" && /RFQ changed/.test(String(outcome.reason))).length, 1);

  const codes = await invoke("find_purchase_variants", { vendorId: vendor.id, vendorCode: "DT-001" }, ownerCast) as {
    items: { variantId: string; code: string }[];
  };
  assert.equal(codes.items[0]?.variantId, mapped.id);
  const savedDraft = await read();
  browser = await chromium.launch({ executablePath: process.env.RETALE_CHROMIUM_PATH, args: ["--no-sandbox"] });
  const context = await browser.newContext({ baseURL: consoleOrigin, locale: "en-US" });
  await context.route(/^https?:\/\/(?!127\.0\.0\.1:13001\/)/, route => route.abort());
  await context.addCookies([{ url: consoleOrigin, name: "access_token", value: owner.accessToken, httpOnly: true }]);
  const page = await context.newPage();
  page.setDefaultNavigationTimeout(90_000);
  assert.equal((await page.goto(`/rfqs/${id}/print`, { waitUntil: "commit" }))?.status(), 200);
  await expect(page.getByText("Synthetic brand", { exact: true })).toBeVisible();
  await expect(page.getByText(codes.items[0]!.code, { exact: true })).toHaveCount(2);
  assert.equal((await page.goto(`/rfqs/${id}`, { waitUntil: "networkidle" }))?.status(), 200);
  await expect(page.getByRole("button", { name: /Mark Sent|Tandai Dikirim/ })).toBeVisible();

  // Simulate another tab marking the RFQ sent. This updates status only.
  checked(await graphql(updateStatus, { id, expected: "draft", status: "sent" }, worker.accessToken));
  const memo = page.getByRole("textbox", { name: /Internal Memo|Memo Internal/i });
  await memo.fill("Stale console memo");
  await page.getByRole("button", { name: /Save Header Changes|Simpan Perubahan Header/ }).click();
  await expect(page.getByText(/RFQ is now sent/)).toBeVisible();
  await expect(page.getByRole("button", { name: /Mark Quote Received|Tandai Penawaran Diterima/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^(Delete|Hapus)$/ })).toHaveCount(0);
  await assert.rejects(edit(savedDraft.editToken, { memo: "Stale Cast memo" }), /RFQ is sent/);
  const staleDelete = await graphql("mutation DeleteDraft($id: ID!){deleteRfq(id:$id, draftOnly:true)}", { id }, worker.accessToken);
  assert.equal(staleDelete.errors?.[0]?.extensions?.code, "NOT_EDITABLE");
  const sent = await read();
  assert.equal(sent.status, "sent");
  assert.equal(sent.memo, savedDraft.memo);
  assert.equal(sent.purchaseId, null);
  assert.deepEqual(sent.items, savedDraft.items);
  console.log("Verified Cast draft edits, rollback, concurrent conflicts, requisition links, permissions, vendor codes in print, and stale console and Cast actions.");
} finally {
  try {
    await browser?.close();
    if (rfqId) await pool.execute("DELETE FROM request_for_quotations WHERE id = ?", [rfqId]);
    if (requisitionId) await pool.execute("DELETE FROM purchase_requisitions WHERE id = ?", [requisitionId]);
    if (catalogItemId) await pool.execute("DELETE FROM vendor_catalog_items WHERE id = ?", [catalogItemId]);
    for (const session of sessions) {
      checked(await graphql("mutation Logout($token: String!){logout(refreshToken:$token)}",
        { token: session.refreshToken }, session.accessToken));
    }
  } finally {
    await pool.end();
  }
}
