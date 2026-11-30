// Integration tests for purchase-service — `clonePurchase` (the recurring-
// order shortcut) and `unmappedLines` (the pre-send vendor-code warning).
// Runs against the local Docker MariaDB (DATABASE_URL) and WIPEs the purchase
// / product / vendor tables between tests, so point it only at a dev database.
//
//   bun test src/services/purchase-service.test.ts

import "../lib/load-env.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { users } from "../db/schema/auth.ts";
import { purchaseDeliveries, purchaseDeliveryItems } from "../db/schema/deliveries.ts";
import { locations } from "../db/schema/locations.ts";
import { products, productVariants } from "../db/schema/products.ts";
import { purchaseItems, purchaseSections, purchases } from "../db/schema/purchases.ts";
import { stockLocations } from "../db/schema/stock.ts";
import { vendorLedger, vendors } from "../db/schema/vendors.ts";
import { db } from "../lib/db.ts";
import {
  commitDelivery,
  createDelivery,
  createDeliveryItem,
} from "./delivery-service.ts";
import {
  applyInvoiceReprice,
  cancelPurchase,
  clonePurchase,
  confirmPurchaseSend,
  createItem,
  createItems,
  createPurchase,
  createSection,
  getPurchase,
  invoiceTotalMinor,
  lastVendorCosts,
  listItems,
  listSections,
  listSends,
  markPurchasePaid,
  previewInvoiceReprice,
  PurchaseError,
  type PurchaseErrorCode,
  purchaseReceiptPreview,
  recordPurchaseSend,
  repricePurchase,
  resourcePurchaseItems,
  unmappedLines,
} from "./purchase-service.ts";
import { setVendorVariantCode } from "./vendor-variant-code-service.ts";
import {
  addVendorAlias,
  createVendor,
  getVendor,
  listVendorAliases,
  removeVendorAlias,
  updateVendor,
} from "./vendor-service.ts";

let userId: string;

async function wipe(): Promise<void> {
  await db.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of [
    "stock_movements",
    "stock_locations",
    "purchase_delivery_items",
    "purchase_deliveries",
    "purchase_sends",
    "purchase_items",
    "purchase_sections",
    "purchases",
    "vendor_ledger",
    "vendor_aliases",
    "vendor_variant_codes",
    "product_variants",
    "products",
    "vendors",
    "locations",
  ]) {
    await db.execute(sql.raw(`DELETE FROM \`${t}\``));
  }
  await db.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
}

beforeAll(async () => {
  userId = ulid();
  await db.insert(users).values({
    id: userId,
    username: `test_${userId}`,
    passwordHash: "x",
    name: "Purchase Test",
  });
});

afterAll(async () => {
  await wipe();
  await db.delete(users).where(eq(users.id, userId));
});

beforeEach(wipe);

/** Create a product + one variant; returns the variant id. */
async function seedVariant(): Promise<string> {
  const productId = ulid();
  const variantId = ulid();
  await db.insert(products).values({
    id: productId,
    name: "Widget",
    priceMode: "tax_exclusive",
  });
  await db.insert(productVariants).values({
    id: variantId,
    productId,
    sku: `SKU-${variantId}`,
    priceMinor: 1000,
  });
  return variantId;
}

const today = () => new Date().toISOString().slice(0, 10);

/** Create a vendor; returns its id. */
async function seedVendor(): Promise<string> {
  const id = ulid();
  await db.insert(vendors).values({ id, name: "Acme Supply" });
  return id;
}

/** Assert a promise rejects with a PurchaseError carrying the given code. */
async function expectError(
  p: Promise<unknown>,
  code: PurchaseErrorCode,
): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(PurchaseError);
  expect((err as PurchaseError).code).toBe(code);
}

describe("clonePurchase", () => {
  test("clones the header as a fresh open draft, dropping sourceDocument", async () => {
    const variantId = await seedVariant();
    const source = await createPurchase({
      snapshotVendorName: "Acme Supply",
      date: "2026-01-01",
      sourceDocument: "INV-001",
      memo: "monthly fastener basket",
      createdByUserId: userId,
    });
    await createItem({
      purchaseId: source.id,
      variantId,
      qtyOrdered: 50,
      unitCostMinor: 200,
    });

    const clone = await clonePurchase(source.id, userId);
    expect(clone.id).not.toBe(source.id);
    expect(clone.status).toBe("open");
    expect(clone.revision).toBe(1);
    expect(clone.date).toBe(today());
    expect(clone.snapshotVendorName).toBe("Acme Supply");
    expect(clone.memo).toBe("monthly fastener basket");
    expect(clone.sourceDocument).toBeNull();
    expect(clone.lastSentAt).toBeNull();
  });

  test("copies sections and items, remapping sections and resetting delivery", async () => {
    const variantId = await seedVariant();
    const source = await createPurchase({
      snapshotVendorName: "Acme Supply",
      date: "2026-01-01",
      createdByUserId: userId,
    });
    const section = await createSection({ purchaseId: source.id, name: "Bolts", sortOrder: 0 });
    await createItem({
      purchaseId: source.id,
      sectionId: section.id,
      variantId,
      qtyOrdered: 50,
      unitCostMinor: 200,
    });
    await createItem({
      purchaseId: source.id,
      variantId: null,
      description: "Shop rags",
      qtyOrdered: 5,
      unitCostMinor: 100,
    });
    // Simulate a partial delivery on the source line.
    await db
      .update(purchaseItems)
      .set({ qtyDelivered: 20 })
      .where(eq(purchaseItems.purchaseId, source.id));

    const clone = await clonePurchase(source.id, userId);

    const cloneSections = await listSections(clone.id);
    expect(cloneSections).toHaveLength(1);
    expect(cloneSections[0]?.id).not.toBe(section.id);
    expect(cloneSections[0]?.name).toBe("Bolts");

    const cloneItems = await listItems(clone.id);
    expect(cloneItems).toHaveLength(2);
    const stockLine = cloneItems.find((i) => i.variantId === variantId);
    expect(stockLine?.qtyOrdered).toBe(50);
    expect(stockLine?.qtyDelivered).toBe(0); // delivery progress is not copied
    expect(stockLine?.sectionId).toBe(cloneSections[0]?.id as string); // remapped
    const nonStockLine = cloneItems.find((i) => i.variantId === null);
    expect(nonStockLine?.description).toBe("Shop rags");

    // The source is untouched.
    expect((await listItems(source.id))[0]?.qtyDelivered).toBe(20);
  });

  test("clones a cancelled purchase into a fresh open one, without send history", async () => {
    const source = await createPurchase({
      snapshotVendorName: "Acme Supply",
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await recordPurchaseSend({
      purchaseId: source.id,
      channel: "whatsapp",
      recipient: "+15550001",
      createdByUserId: userId,
    });
    await cancelPurchase(source.id, userId);

    const clone = await clonePurchase(source.id, userId);
    expect(clone.status).toBe("open");
    expect(await listSends(clone.id)).toHaveLength(0);
  });
});

describe("unmappedLines", () => {
  test("returns stock lines the vendor has no code mapping for", async () => {
    const vendorId = await seedVendor();
    const mappedVariant = await seedVariant();
    const unmappedVariant = await seedVariant();
    const purchase = await createPurchase({
      vendorId,
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await createItem({
      purchaseId: purchase.id,
      variantId: mappedVariant,
      qtyOrdered: 1,
      unitCostMinor: 100,
    });
    const unmappedItem = await createItem({
      purchaseId: purchase.id,
      variantId: unmappedVariant,
      qtyOrdered: 1,
      unitCostMinor: 100,
    });
    await setVendorVariantCode({ vendorId, variantId: mappedVariant, code: "VC-1" });

    const out = await unmappedLines(purchase.id);
    expect(out.map((i) => i.id)).toEqual([unmappedItem.id]);
  });

  test("is empty when every stock line is mapped", async () => {
    const vendorId = await seedVendor();
    const variantId = await seedVariant();
    const purchase = await createPurchase({
      vendorId,
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await createItem({
      purchaseId: purchase.id,
      variantId,
      qtyOrdered: 1,
      unitCostMinor: 100,
    });
    await setVendorVariantCode({ vendorId, variantId, code: "VC-1" });

    expect(await unmappedLines(purchase.id)).toHaveLength(0);
  });

  test("ignores non-stock lines and ad-hoc purchases with no vendor", async () => {
    // Non-stock line on a vendor PO — has no variant, so cannot be unmapped.
    const vendorId = await seedVendor();
    const withVendor = await createPurchase({
      vendorId,
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await createItem({
      purchaseId: withVendor.id,
      variantId: null,
      description: "Shop rags",
      qtyOrdered: 1,
      unitCostMinor: 100,
    });
    expect(await unmappedLines(withVendor.id)).toHaveLength(0);

    // Ad-hoc purchase — no vendor to recognize parts, so no warning.
    const variantId = await seedVariant();
    const adHoc = await createPurchase({
      snapshotVendorName: "Ad-hoc",
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await createItem({
      purchaseId: adHoc.id,
      variantId,
      qtyOrdered: 1,
      unitCostMinor: 100,
    });
    expect(await unmappedLines(adHoc.id)).toHaveLength(0);
  });
});

describe("recordPurchaseSend / confirmPurchaseSend", () => {
  async function seedPurchase(): Promise<string> {
    const p = await createPurchase({
      snapshotVendorName: "Acme",
      date: "2026-01-01",
      createdByUserId: userId,
    });
    return p.id;
  }

  test("a whatsapp send starts prepared and does not stamp lastSentAt", async () => {
    const purchaseId = await seedPurchase();
    const send = await recordPurchaseSend({
      purchaseId,
      channel: "whatsapp",
      recipient: "+15550001",
      createdByUserId: userId,
    });
    expect(send.status).toBe("prepared");
    expect(send.sentAt).toBeNull();
    expect((await getPurchase(purchaseId)).lastSentAt).toBeNull();
  });

  test("a manual send is sent at once and stamps lastSentAt", async () => {
    const purchaseId = await seedPurchase();
    const send = await recordPurchaseSend({
      purchaseId,
      channel: "manual",
      recipient: "walk-in",
      createdByUserId: userId,
    });
    expect(send.status).toBe("sent");
    expect(send.sentAt).not.toBeNull();
    expect((await getPurchase(purchaseId)).lastSentAt).not.toBeNull();
  });

  test("confirming a prepared send flips it to sent with the expected date", async () => {
    const purchaseId = await seedPurchase();
    const prepared = await recordPurchaseSend({
      purchaseId,
      channel: "email",
      recipient: "sales@acme.test",
      createdByUserId: userId,
    });

    const confirmed = await confirmPurchaseSend({
      id: prepared.id,
      expectedDeliveryDate: "2026-02-01",
    });
    expect(confirmed.status).toBe("sent");
    expect(confirmed.sentAt).not.toBeNull();
    expect(confirmed.expectedDeliveryDate).toBe("2026-02-01");
    expect((await getPurchase(purchaseId)).lastSentAt).not.toBeNull();
  });

  test("a send cannot be confirmed twice", async () => {
    const purchaseId = await seedPurchase();
    const prepared = await recordPurchaseSend({
      purchaseId,
      channel: "email",
      recipient: "sales@acme.test",
      createdByUserId: userId,
    });
    await confirmPurchaseSend({ id: prepared.id });
    await expectError(
      confirmPurchaseSend({ id: prepared.id }),
      "SEND_ALREADY_SENT",
    );
  });

  test("confirming an unknown send is rejected", async () => {
    await expectError(confirmPurchaseSend({ id: ulid() }), "SEND_NOT_FOUND");
  });
});

describe("createItems (bulk add)", () => {
  test("appends lines after the current max sortOrder and bumps revision once", async () => {
    const v1 = await seedVariant();
    const v2 = await seedVariant();
    const purchase = await createPurchase({
      snapshotVendorName: "Acme",
      date: "2026-01-01",
      createdByUserId: userId,
    });
    // An existing line so the batch must append after it.
    await createItem({
      purchaseId: purchase.id,
      variantId: v1,
      qtyOrdered: 5,
      unitCostMinor: 100,
    });
    const revBefore = (await getPurchase(purchase.id)).revision;

    const added = await createItems({
      purchaseId: purchase.id,
      lines: [
        { variantId: v2, qtyOrdered: 3, unitCostMinor: 200 },
        { variantId: null, description: "Freight", qtyOrdered: 1, unitCostMinor: 5000 },
      ],
    });

    expect(added).toHaveLength(2);
    // Returned in input order, appended after the existing line's sortOrder (0).
    expect(added[0]!.variantId).toBe(v2);
    expect(added[0]!.sortOrder).toBe(1);
    expect(added[1]!.description).toBe("Freight");
    expect(added[1]!.sortOrder).toBe(2);

    const items = await listItems(purchase.id);
    expect(items).toHaveLength(3);
    // A single bump for the whole batch, not one per line.
    expect((await getPurchase(purchase.id)).revision).toBe(revBefore + 1);
  });

  test("rejects a bad line and rolls the whole batch back", async () => {
    const v1 = await seedVariant();
    const purchase = await createPurchase({
      snapshotVendorName: "Acme",
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await expectError(
      createItems({
        purchaseId: purchase.id,
        lines: [
          { variantId: v1, qtyOrdered: 3, unitCostMinor: 200 },
          { variantId: v1, qtyOrdered: 0, unitCostMinor: 200 },
        ],
      }),
      "INVALID_INPUT",
    );
    expect(await listItems(purchase.id)).toHaveLength(0);
  });

  test("rejects an empty batch", async () => {
    const purchase = await createPurchase({
      snapshotVendorName: "Acme",
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await expectError(
      createItems({ purchaseId: purchase.id, lines: [] }),
      "INVALID_INPUT",
    );
  });
});

describe("lastVendorCosts", () => {
  test("returns each variant's cost from the vendor's newest purchase", async () => {
    const vendorId = await seedVendor();
    const v1 = await seedVariant();
    const v2 = await seedVariant();
    const older = await createPurchase({
      vendorId,
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await createItem({ purchaseId: older.id, variantId: v1, qtyOrdered: 1, unitCostMinor: 100 });
    await createItem({ purchaseId: older.id, variantId: v2, qtyOrdered: 1, unitCostMinor: 900 });
    const newer = await createPurchase({
      vendorId,
      date: "2026-02-01",
      createdByUserId: userId,
    });
    await createItem({ purchaseId: newer.id, variantId: v1, qtyOrdered: 1, unitCostMinor: 150 });

    const costs = new Map(
      (await lastVendorCosts(vendorId)).map((c) => [c.variantId, c.unitCostMinor]),
    );
    // v1 comes from the newer purchase; v2 only appears on the older one.
    expect(costs.get(v1)).toBe(150);
    expect(costs.get(v2)).toBe(900);
  });

  test("ignores cancelled purchases, other vendors, and non-stock lines", async () => {
    const vendorId = await seedVendor();
    const otherVendorId = await seedVendor();
    const variantId = await seedVariant();

    const kept = await createPurchase({
      vendorId,
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await createItem({ purchaseId: kept.id, variantId, qtyOrdered: 1, unitCostMinor: 100 });
    // A non-stock line never surfaces as a variant cost.
    await createItem({
      purchaseId: kept.id,
      variantId: null,
      description: "Freight",
      qtyOrdered: 1,
      unitCostMinor: 5000,
    });

    // Newer but cancelled — must not shadow the kept cost.
    const cancelled = await createPurchase({
      vendorId,
      date: "2026-02-01",
      createdByUserId: userId,
    });
    await createItem({ purchaseId: cancelled.id, variantId, qtyOrdered: 1, unitCostMinor: 999 });
    await cancelPurchase(cancelled.id, userId);

    // Newer but from a different vendor.
    const other = await createPurchase({
      vendorId: otherVendorId,
      date: "2026-03-01",
      createdByUserId: userId,
    });
    await createItem({ purchaseId: other.id, variantId, qtyOrdered: 1, unitCostMinor: 777 });

    const costs = await lastVendorCosts(vendorId);
    expect(costs).toHaveLength(1);
    expect(costs[0]!.variantId).toBe(variantId);
    expect(costs[0]!.unitCostMinor).toBe(100);
  });

  test("returns empty for a vendor with no purchase history", async () => {
    const vendorId = await seedVendor();
    expect(await lastVendorCosts(vendorId)).toHaveLength(0);
  });

  test("excludePurchaseId ignores the PO being edited", async () => {
    const vendorId = await seedVendor();
    const variantId = await seedVariant();
    const older = await createPurchase({
      vendorId,
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await createItem({ purchaseId: older.id, variantId, qtyOrdered: 1, unitCostMinor: 100 });
    const current = await createPurchase({
      vendorId,
      date: "2026-02-01",
      createdByUserId: userId,
    });
    await createItem({ purchaseId: current.id, variantId, qtyOrdered: 1, unitCostMinor: 150 });

    // Without exclusion the current PO's own line shadows history.
    expect(
      new Map((await lastVendorCosts(vendorId)).map((c) => [c.variantId, c.unitCostMinor])).get(
        variantId,
      ),
    ).toBe(150);
    // With exclusion the prior PO's price surfaces — the price-change baseline.
    const excluded = new Map(
      (await lastVendorCosts(vendorId, { excludePurchaseId: current.id })).map((c) => [
        c.variantId,
        c.unitCostMinor,
      ]),
    );
    expect(excluded.get(variantId)).toBe(100);
  });
});

describe("markPurchasePaid", () => {
  test("marks an open PO paid at the invoice total and posts a netting prepayment", async () => {
    const vendorId = await seedVendor();
    const variantId = await seedVariant();
    const po = await createPurchase({ vendorId, date: "2026-01-01", createdByUserId: userId });
    await createItem({ purchaseId: po.id, variantId, qtyOrdered: 2, unitCostMinor: 100 });
    await createItem({ purchaseId: po.id, variantId, qtyOrdered: 1, unitCostMinor: 50 });

    const paid = await markPurchasePaid({ purchaseId: po.id, createdByUserId: userId });

    expect(paid.paidAt).not.toBeNull();
    expect(paid.paidAmountMinor).toBe(250);
    expect(paid.paidByUserId).toBe(userId);
    // Prepayment is a negative ledger row tagged to the purchase; the later
    // delivery-time purchase_on_account nets against it.
    const rows = await db.select().from(vendorLedger).where(eq(vendorLedger.vendorId, vendorId));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.type).toBe("payment");
    expect(rows[0]!.amountMinor).toBe(-250);
    expect(rows[0]!.refType).toBe("purchase");
    expect(rows[0]!.refId).toBe(po.id);
    expect((await getVendor(vendorId)).balanceMinor).toBe(-250);
  });

  test("attaches a vendor to an ad-hoc PO and refreshes the snapshot name", async () => {
    const vendorId = await seedVendor();
    const variantId = await seedVariant();
    const po = await createPurchase({
      snapshotVendorName: "Cash Shop",
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await createItem({ purchaseId: po.id, variantId, qtyOrdered: 1, unitCostMinor: 100 });

    const paid = await markPurchasePaid({
      purchaseId: po.id,
      vendorId,
      createdByUserId: userId,
    });

    expect(paid.vendorId).toBe(vendorId);
    expect(paid.snapshotVendorName).toBe("Acme Supply");
    expect(paid.paidAmountMinor).toBe(100);
    expect((await getVendor(vendorId)).balanceMinor).toBe(-100);
  });

  test("honors an explicit amount and note", async () => {
    const vendorId = await seedVendor();
    const variantId = await seedVariant();
    const po = await createPurchase({ vendorId, date: "2026-01-01", createdByUserId: userId });
    await createItem({ purchaseId: po.id, variantId, qtyOrdered: 1, unitCostMinor: 250 });

    const paid = await markPurchasePaid({
      purchaseId: po.id,
      amountMinor: 100,
      note: "DP 40%",
      createdByUserId: userId,
    });

    expect(paid.paidAmountMinor).toBe(100);
    const rows = await db.select().from(vendorLedger).where(eq(vendorLedger.vendorId, vendorId));
    expect(rows[0]!.amountMinor).toBe(-100);
    expect(rows[0]!.note).toBe("DP 40%");
    expect((await getVendor(vendorId)).balanceMinor).toBe(-100);
  });

  test("refuses an ad-hoc PO with no vendor", async () => {
    const po = await createPurchase({
      snapshotVendorName: "Cash Shop",
      date: "2026-01-01",
      createdByUserId: userId,
    });
    await expectError(markPurchasePaid({ purchaseId: po.id, createdByUserId: userId }), "INVALID_INPUT");
  });

  test("refuses a second mark, unknown vendors, bad amounts, and non-open POs", async () => {
    const vendorId = await seedVendor();
    const variantId = await seedVariant();
    const po = await createPurchase({ vendorId, date: "2026-01-01", createdByUserId: userId });
    await createItem({ purchaseId: po.id, variantId, qtyOrdered: 1, unitCostMinor: 100 });

    await expectError(
      markPurchasePaid({ purchaseId: po.id, vendorId: ulid(), createdByUserId: userId }),
      "VENDOR_NOT_FOUND",
    );
    await expectError(
      markPurchasePaid({ purchaseId: po.id, amountMinor: 0, createdByUserId: userId }),
      "INVALID_INPUT",
    );
    await markPurchasePaid({ purchaseId: po.id, createdByUserId: userId });
    await expectError(markPurchasePaid({ purchaseId: po.id, createdByUserId: userId }), "ALREADY_PAID");

    const cancelled = await createPurchase({ vendorId, date: "2026-01-02", createdByUserId: userId });
    await cancelPurchase(cancelled.id, userId);
    await expectError(
      markPurchasePaid({ purchaseId: cancelled.id, createdByUserId: userId }),
      "NOT_OPEN",
    );
  });

  test("refuses to mark an empty PO paid", async () => {
    const vendorId = await seedVendor();
    const po = await createPurchase({ vendorId, date: "2026-01-01", createdByUserId: userId });
    await expectError(markPurchasePaid({ purchaseId: po.id, createdByUserId: userId }), "INVALID_INPUT");
  });
});

describe("resourcePurchaseItems", () => {
  /** Create a vendor with a specific name; returns its id. */
  async function seedVendorNamed(name: string): Promise<string> {
    const id = ulid();
    await db.insert(vendors).values({ id, name });
    return id;
  }

  test("moves a full line to a new PO for the target vendor and deletes the source line", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const nsk = await seedVendorNamed("NSK Indonesia");
    const bbc = await seedVariant();
    const nskVariant = await seedVariant();
    const keep = await seedVariant();

    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const moved = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 10, unitCostMinor: 200 });
    const kept = await createItem({ purchaseId: source.id, variantId: keep, qtyOrdered: 4, unitCostMinor: 300 });
    const revBefore = (await getPurchase(source.id)).revision;

    const newPo = await resourcePurchaseItems({
      sourcePurchaseId: source.id,
      targetVendorId: nsk,
      replacements: [{ sourceItemId: moved.id, variantId: nskVariant, qty: 10, unitCostMinor: 250 }],
      createdByUserId: userId,
    });

    expect(newPo.id).not.toBe(source.id);
    expect(newPo.status).toBe("open");
    expect(newPo.vendorId).toBe(nsk);
    expect(newPo.snapshotVendorName).toBe("NSK Indonesia");
    expect(newPo.memo).toContain(source.id);

    const newItems = await listItems(newPo.id);
    expect(newItems).toHaveLength(1);
    expect(newItems[0]!.variantId).toBe(nskVariant);
    expect(newItems[0]!.qtyOrdered).toBe(10);
    expect(newItems[0]!.unitCostMinor).toBe(250);

    // Source: the moved line is gone, the untouched line stays, revision bumped.
    const srcItems = await listItems(source.id);
    expect(srcItems.map((i) => i.id)).toEqual([kept.id]);
    expect((await getPurchase(source.id)).revision).toBe(revBefore + 1);
  });

  test("partially re-sources, leaving the remainder on the source line", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const nsk = await seedVendorNamed("NSK Indonesia");
    const bbc = await seedVariant();
    const nskVariant = await seedVariant();

    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const line = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 10, unitCostMinor: 200 });

    const newPo = await resourcePurchaseItems({
      sourcePurchaseId: source.id,
      targetVendorId: nsk,
      replacements: [{ sourceItemId: line.id, variantId: nskVariant, qty: 4, unitCostMinor: 250 }],
      createdByUserId: userId,
    });

    // Source keeps 6 of the BBC line; the new PO carries 4 of the NSK variant.
    const srcItems = await listItems(source.id);
    expect(srcItems).toHaveLength(1);
    expect(srcItems[0]!.id).toBe(line.id);
    expect(srcItems[0]!.variantId).toBe(bbc);
    expect(srcItems[0]!.qtyOrdered).toBe(6);
    const newItems = await listItems(newPo.id);
    expect(newItems[0]!.qtyOrdered).toBe(4);
    expect(newItems[0]!.variantId).toBe(nskVariant);
  });

  test("defaults a moved line's cost to the target vendor's last-charged price", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const nsk = await seedVendorNamed("NSK Indonesia");
    const bbc = await seedVariant();
    const nskVariant = await seedVariant();

    // Establish NSK's last cost for the NSK variant via a prior purchase.
    const prior = await createPurchase({ vendorId: nsk, date: "2025-12-01", createdByUserId: userId });
    await createItem({ purchaseId: prior.id, variantId: nskVariant, qtyOrdered: 1, unitCostMinor: 333 });

    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const line = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 5, unitCostMinor: 200 });

    const newPo = await resourcePurchaseItems({
      sourcePurchaseId: source.id,
      targetVendorId: nsk,
      replacements: [{ sourceItemId: line.id, variantId: nskVariant, qty: 5 }],
      createdByUserId: userId,
    });

    expect((await listItems(newPo.id))[0]!.unitCostMinor).toBe(333);
  });

  test("rejects re-sourcing a line that already has deliveries", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const nsk = await seedVendorNamed("NSK Indonesia");
    const bbc = await seedVariant();
    const nskVariant = await seedVariant();

    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const line = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 10, unitCostMinor: 200 });
    await db.update(purchaseItems).set({ qtyDelivered: 3 }).where(eq(purchaseItems.id, line.id));

    await expectError(
      resourcePurchaseItems({
        sourcePurchaseId: source.id,
        targetVendorId: nsk,
        replacements: [{ sourceItemId: line.id, variantId: nskVariant, qty: 5, unitCostMinor: 250 }],
        createdByUserId: userId,
      }),
      "ITEM_LOCKED",
    );
  });

  test("rejects a qty above what the source line ordered, leaving it untouched", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const nsk = await seedVendorNamed("NSK Indonesia");
    const bbc = await seedVariant();
    const nskVariant = await seedVariant();

    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const line = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 5, unitCostMinor: 200 });

    await expectError(
      resourcePurchaseItems({
        sourcePurchaseId: source.id,
        targetVendorId: nsk,
        replacements: [{ sourceItemId: line.id, variantId: nskVariant, qty: 6, unitCostMinor: 250 }],
        createdByUserId: userId,
      }),
      "INVALID_INPUT",
    );
    // Nothing trimmed — validation runs before any write.
    expect((await listItems(source.id))[0]!.qtyOrdered).toBe(5);
  });

  test("rejects an unknown target vendor and a non-open source", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const bbc = await seedVariant();
    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const line = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 5, unitCostMinor: 200 });

    await expectError(
      resourcePurchaseItems({
        sourcePurchaseId: source.id,
        targetVendorId: ulid(),
        replacements: [{ sourceItemId: line.id, variantId: bbc, qty: 1, unitCostMinor: 200 }],
        createdByUserId: userId,
      }),
      "VENDOR_NOT_FOUND",
    );

    const nsk = await seedVendorNamed("NSK Indonesia");
    await cancelPurchase(source.id, userId);
    await expectError(
      resourcePurchaseItems({
        sourcePurchaseId: source.id,
        targetVendorId: nsk,
        replacements: [{ sourceItemId: line.id, variantId: bbc, qty: 1, unitCostMinor: 200 }],
        createdByUserId: userId,
      }),
      "NOT_OPEN",
    );
  });

  test("appends moved lines to an existing open PO and trims the source", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const nsk = await seedVendorNamed("NSK Indonesia");
    const bbc = await seedVariant();
    const nskVariant = await seedVariant();
    const nskExisting = await seedVariant();

    // A pending PO for NSK that already carries one line.
    const targetPo = await createPurchase({ vendorId: nsk, date: "2026-01-02", createdByUserId: userId });
    const existingLine = await createItem({ purchaseId: targetPo.id, variantId: nskExisting, qtyOrdered: 2, unitCostMinor: 500 });
    const targetRevBefore = (await getPurchase(targetPo.id)).revision;

    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const line = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 5, unitCostMinor: 200 });

    const dest = await resourcePurchaseItems({
      sourcePurchaseId: source.id,
      targetPurchaseId: targetPo.id,
      replacements: [{ sourceItemId: line.id, variantId: nskVariant, qty: 5, unitCostMinor: 250 }],
      createdByUserId: userId,
    });

    // The destination is the existing PO, now carrying its original + the moved line.
    expect(dest.id).toBe(targetPo.id);
    const destItems = await listItems(targetPo.id);
    expect(destItems).toHaveLength(2);
    expect(destItems[0]!.id).toBe(existingLine.id);
    const moved = destItems[1]!;
    expect(moved.variantId).toBe(nskVariant);
    expect(moved.qtyOrdered).toBe(5);
    expect(moved.sortOrder).toBeGreaterThan(existingLine.sortOrder);
    // Target revision bumped; the whole source line moved, so it's gone.
    expect((await getPurchase(targetPo.id)).revision).toBe(targetRevBefore + 1);
    expect(await listItems(source.id)).toHaveLength(0);
  });

  test("defaults a moved line's cost to the target PO's vendor's last price", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const nsk = await seedVendorNamed("NSK Indonesia");
    const bbc = await seedVariant();
    const nskVariant = await seedVariant();

    // Establish NSK's last cost for the NSK variant via a prior NSK purchase.
    const prior = await createPurchase({ vendorId: nsk, date: "2025-12-01", createdByUserId: userId });
    await createItem({ purchaseId: prior.id, variantId: nskVariant, qtyOrdered: 1, unitCostMinor: 444 });
    const targetPo = await createPurchase({ vendorId: nsk, date: "2026-01-02", createdByUserId: userId });

    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const line = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 3, unitCostMinor: 200 });

    await resourcePurchaseItems({
      sourcePurchaseId: source.id,
      targetPurchaseId: targetPo.id,
      replacements: [{ sourceItemId: line.id, variantId: nskVariant, qty: 3 }],
      createdByUserId: userId,
    });
    expect((await listItems(targetPo.id))[0]!.unitCostMinor).toBe(444);
  });

  test("rejects re-sourcing onto the same purchase", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const bbc = await seedVariant();
    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const line = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 5, unitCostMinor: 200 });
    await expectError(
      resourcePurchaseItems({
        sourcePurchaseId: source.id,
        targetPurchaseId: source.id,
        replacements: [{ sourceItemId: line.id, variantId: bbc, qty: 1, unitCostMinor: 200 }],
        createdByUserId: userId,
      }),
      "INVALID_INPUT",
    );
  });

  test("rejects a non-open target purchase", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const nsk = await seedVendorNamed("NSK Indonesia");
    const bbc = await seedVariant();
    const nskVariant = await seedVariant();
    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const line = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 5, unitCostMinor: 200 });
    const targetPo = await createPurchase({ vendorId: nsk, date: "2026-01-02", createdByUserId: userId });
    await cancelPurchase(targetPo.id, userId);
    await expectError(
      resourcePurchaseItems({
        sourcePurchaseId: source.id,
        targetPurchaseId: targetPo.id,
        replacements: [{ sourceItemId: line.id, variantId: nskVariant, qty: 1, unitCostMinor: 250 }],
        createdByUserId: userId,
      }),
      "NOT_OPEN",
    );
  });

  test("rejects supplying both a target PO and a vendor, or neither", async () => {
    const abj = await seedVendorNamed("ABJ Bearing");
    const nsk = await seedVendorNamed("NSK Indonesia");
    const bbc = await seedVariant();
    const source = await createPurchase({ vendorId: abj, date: "2026-01-01", createdByUserId: userId });
    const line = await createItem({ purchaseId: source.id, variantId: bbc, qtyOrdered: 5, unitCostMinor: 200 });
    const targetPo = await createPurchase({ vendorId: nsk, date: "2026-01-02", createdByUserId: userId });
    const repl = [{ sourceItemId: line.id, variantId: bbc, qty: 1, unitCostMinor: 200 }];

    await expectError(
      resourcePurchaseItems({
        sourcePurchaseId: source.id,
        targetPurchaseId: targetPo.id,
        targetVendorId: nsk,
        replacements: repl,
        createdByUserId: userId,
      }),
      "INVALID_INPUT",
    );
    await expectError(
      resourcePurchaseItems({
        sourcePurchaseId: source.id,
        replacements: repl,
        createdByUserId: userId,
      }),
      "INVALID_INPUT",
    );
  });
});

describe("repricePurchase, receipt guards, and invoice matching", () => {
  async function seedLocation(name = "Main Warehouse"): Promise<string> {
    const id = ulid();
    await db.insert(locations).values({ id, name });
    return id;
  }

  test("repricing an unreceived PO updates totals and freight", async () => {
    const vendorId = await seedVendor();
    const v1 = await seedVariant();
    const v2 = await seedVariant();

    const po = await createPurchase({
      vendorId,
      date: "2026-10-20",
      createdByUserId: userId,
    });
    const item1 = await createItem({
      purchaseId: po.id,
      variantId: v1,
      description: "Bearing 6201",
      qtyOrdered: 10,
      unitCostMinor: 100,
    });
    const item2 = await createItem({
      purchaseId: po.id,
      variantId: v2,
      description: "Bearing 6202",
      qtyOrdered: 5,
      unitCostMinor: 200,
    });
    const revBefore = (await getPurchase(po.id)).revision;

    const res = await repricePurchase({
      purchaseId: po.id,
      lines: [
        { itemId: item1.id, unitCostMinor: 120 }, // 10 × 120 = 1200
        { itemId: item2.id, qty: 6, unitCostMinor: 250, taxPct: 11 }, // 6 × 250 = 1500
      ],
      costNodes: [{ description: "Courier freight", costMinor: 270 }],
      reason: "Supplier invoice #INV-99 updated prices",
      expectedTotalMinor: 2700,
      userId,
    });

    expect(res.oldTotalMinor).toBe(2000);
    expect(res.newTotalMinor).toBe(2700);
    expect(res.totalDeltaMinor).toBe(700);
    expect(res.oldFreightMinor).toBe(0);
    expect(res.newFreightMinor).toBe(270);
    expect(res.purchase.revision).toBe(revBefore + 1);
    expect(res.purchase.memo).toContain("Supplier invoice #INV-99 updated prices");
    expect(await invoiceTotalMinor(po.id)).toBe(2700);

    // Freight (270) is allocated proportionally by line value:
    // item1: 1200 / 2700 * 270 = 120 → landed = 1320 (unit 132)
    // item2: 1500 / 2700 * 270 = 150 → landed = 1650 (unit 275)
    const diff1 = res.lineDiffs.find((d) => d.itemId === item1.id)!;
    const diff2 = res.lineDiffs.find((d) => d.itemId === item2.id)!;
    expect(diff1.oldUnitCostMinor).toBe(100);
    expect(diff1.newUnitCostMinor).toBe(120);
    expect(diff1.newLandedUnitCostMinor).toBe(132);
    expect(diff2.oldQty).toBe(5);
    expect(diff2.newQty).toBe(6);
    expect(diff2.newUnitCostMinor).toBe(250);
    expect(diff2.newLandedUnitCostMinor).toBe(275);
  });

  test("repricing a received PO with freight: stock qty unchanged, landed costs updated, one live arrival, vendor ledger nets to new total", async () => {
    const locationId = await seedLocation();
    const vendorId = await seedVendor();
    const courierId = await seedVendor();
    const v1 = await seedVariant();
    const v2 = await seedVariant();
    const v3 = await seedVariant();

    const po = await createPurchase({
      vendorId,
      date: "2026-10-20",
      createdByUserId: userId,
    });
    const item1 = await createItem({
      purchaseId: po.id,
      variantId: v1,
      description: "NSK 6203ZZ",
      qtyOrdered: 10,
      unitCostMinor: 40,
    });
    const item2 = await createItem({
      purchaseId: po.id,
      variantId: v2,
      description: "NSK 6204ZZ",
      qtyOrdered: 10,
      unitCostMinor: 160,
    });
    const item3 = await createItem({
      purchaseId: po.id,
      variantId: v3,
      description: "NSK 6205ZZ",
      qtyOrdered: 10,
      unitCostMinor: 400,
    });

    // Transit hop with 300 freight owed to courierId.
    const transit = await createDelivery({
      kind: "transit",
      date: "2026-10-21",
      purchaseId: po.id,
      createdByUserId: userId,
    });
    await createDeliveryItem({
      deliveryId: transit.id,
      purchaseItemId: item1.id,
      description: "NSK 6203ZZ",
      qty: 10,
      costMinor: 400,
    });
    await createDeliveryItem({
      deliveryId: transit.id,
      purchaseItemId: item2.id,
      description: "NSK 6204ZZ",
      qty: 10,
      costMinor: 1600,
    });
    await createDeliveryItem({
      deliveryId: transit.id,
      purchaseItemId: item3.id,
      description: "NSK 6205ZZ",
      qty: 10,
      costMinor: 4000,
    });
    await createDeliveryItem({
      deliveryId: transit.id,
      vendorId: courierId,
      description: "Sea freight",
      costMinor: 300,
    });
    await commitDelivery(transit.id, userId);

    // Arrival with 300 local freight owed to courierId.
    const arrival = await createDelivery({
      kind: "arrival",
      date: "2026-10-22",
      targetLocationId: locationId,
      purchaseId: po.id,
      createdByUserId: userId,
    });
    await createDeliveryItem({
      deliveryId: arrival.id,
      purchaseItemId: item1.id,
      description: "NSK 6203ZZ",
      qty: 10,
      costMinor: 400,
    });
    await createDeliveryItem({
      deliveryId: arrival.id,
      purchaseItemId: item2.id,
      description: "NSK 6204ZZ",
      qty: 10,
      costMinor: 1600,
    });
    await createDeliveryItem({
      deliveryId: arrival.id,
      purchaseItemId: item3.id,
      description: "NSK 6205ZZ",
      qty: 10,
      costMinor: 4000,
    });
    await createDeliveryItem({
      deliveryId: arrival.id,
      vendorId: courierId,
      description: "Local trucking",
      costMinor: 300,
    });
    await commitDelivery(arrival.id, userId);

    expect((await getPurchase(po.id)).status).toBe("complete");
    expect((await getVendor(vendorId)).balanceMinor).toBe(6000);
    expect((await getVendor(courierId)).balanceMinor).toBe(600);

    // Reprice:
    // Line 1: 10 × 50.00 = 500
    // Line 2: 10 × 200.00 = 2000
    // Line 3: 10 × 500.00 = 5000
    // Total = 7500.
    // Total freight across transit (300) + arrival (300) = 600:
    // Line 1 share: 500/7500 * 600 = 40 -> landed = 540, unit = 54
    // Line 2 share: 2000/7500 * 600 = 160 -> landed = 2160, unit = 216
    // Line 3 share: 5000/7500 * 600 = 400 -> landed = 5400, unit = 540
    const res = await repricePurchase({
      purchaseId: po.id,
      lines: [
        { itemId: item1.id, unitCostMinor: 50 },
        { itemId: item2.id, unitCostMinor: 200 },
        { itemId: item3.id, unitCostMinor: 500 },
      ],
      reason: "PT. NSK final tax invoice adjustment",
      expectedTotalMinor: 7500,
      userId,
    });

    expect(res.oldTotalMinor).toBe(6000);
    expect(res.newTotalMinor).toBe(7500);
    expect(res.totalDeltaMinor).toBe(1500);
    expect(res.supersededDeliveryIds).toContain(arrival.id);
    expect(res.supersededDeliveryIds).toContain(transit.id);
    expect(res.purchase.status).toBe("complete");

    // Stock quantities unchanged (10 each).
    const slRows = await db.select().from(stockLocations);
    const qtyByVar = new Map(slRows.map((r) => [r.variantId, r.qty]));
    expect(qtyByVar.get(v1)).toBe(10);
    expect(qtyByVar.get(v2)).toBe(10);
    expect(qtyByVar.get(v3)).toBe(10);

    // Landed costs updated on variants.
    const pvRows = await db.select().from(productVariants);
    const costByVar = new Map(pvRows.map((r) => [r.id, r.costMinor]));
    expect(costByVar.get(v1)).toBe(54);
    expect(costByVar.get(v2)).toBe(216);
    expect(costByVar.get(v3)).toBe(540);

    // Diffs reflect landed unit cost deltas.
    const d1 = res.lineDiffs.find((d) => d.itemId === item1.id)!;
    const d2 = res.lineDiffs.find((d) => d.itemId === item2.id)!;
    const d3 = res.lineDiffs.find((d) => d.itemId === item3.id)!;
    expect(d1.oldLandedUnitCostMinor).toBe(44);
    expect(d1.newLandedUnitCostMinor).toBe(54);
    expect(d1.landedUnitCostDeltaMinor).toBe(10);
    expect(d2.oldLandedUnitCostMinor).toBe(176);
    expect(d2.newLandedUnitCostMinor).toBe(216);
    expect(d3.oldLandedUnitCostMinor).toBe(440);
    expect(d3.newLandedUnitCostMinor).toBe(540);

    // Exactly one live arrival and one live transit hop; superseded ones are cancelled.
    const allDel = await db.select().from(purchaseDeliveries);
    const liveArr = allDel.filter((d) => d.kind === "arrival" && d.status === "delivered");
    const cancelledArr = allDel.filter(
      (d) => d.kind === "arrival" && d.status === "cancelled",
    );
    expect(liveArr).toHaveLength(1);
    expect(cancelledArr).toHaveLength(1);
    expect(cancelledArr[0]!.id).toBe(arrival.id);
    expect(liveArr[0]!.date).toBe("2026-10-22");

    // Vendor ledger nets to the new total (7500), courier ledger nets to 600.
    expect((await getVendor(vendorId)).balanceMinor).toBe(7500);
    expect((await getVendor(courierId)).balanceMinor).toBe(600);
    const vLedger = await db
      .select()
      .from(vendorLedger)
      .where(eq(vendorLedger.vendorId, vendorId));
    const netLedgerSum = vLedger.reduce((s, r) => s + r.amountMinor, 0);
    expect(netLedgerSum).toBe(7500);
  });

  test("expectedTotalMinor mismatch throws TOTAL_MISMATCH with exact diff and changes nothing", async () => {
    const vendorId = await seedVendor();
    const v1 = await seedVariant();
    const po = await createPurchase({
      vendorId,
      date: "2026-10-20",
      createdByUserId: userId,
    });
    const item = await createItem({
      purchaseId: po.id,
      variantId: v1,
      qtyOrdered: 5,
      unitCostMinor: 100,
    });
    const revBefore = (await getPurchase(po.id)).revision;

    const err = await repricePurchase({
      purchaseId: po.id,
      lines: [{ itemId: item.id, unitCostMinor: 120 }], // 5 × 120 = 600
      reason: "Mismatch test",
      expectedTotalMinor: 599.99,
      userId,
    }).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(PurchaseError);
    expect((err as PurchaseError).code).toBe("TOTAL_MISMATCH");
    expect((err as PurchaseError).message).toContain("+0.01");

    // Nothing changed on the PO or its line.
    expect((await getPurchase(po.id)).revision).toBe(revBefore);
    expect((await listItems(po.id))[0]!.unitCostMinor).toBe(100);
  });

  test("invoice preview matches by vendor code, flags unmatched lines, and computes roundingDeltaMinor", async () => {
    const vendorId = await seedVendor();
    const v1 = await seedVariant();
    const v2 = await seedVariant();
    await setVendorVariantCode({ vendorId, variantId: v1, code: "NSK-6205ZZ" });

    const po = await createPurchase({
      vendorId,
      date: "2026-10-20",
      createdByUserId: userId,
    });
    const item1 = await createItem({
      purchaseId: po.id,
      variantId: v1,
      description: "Ball Bearing 6205",
      qtyOrdered: 3,
      unitCostMinor: 30,
    });
    const item2 = await createItem({
      purchaseId: po.id,
      variantId: v2,
      description: "Pillow Block UCP204",
      qtyOrdered: 2,
      unitCostMinor: 100,
    });

    const preview = await previewInvoiceReprice(po.id, {
      number: "INV-2026-100",
      date: "2026-10-21",
      vendorName: "Acme Supply",
      freightMinor: 50,
      lines: [
        // Matches item1 via vendor_variant_codes; 3 × 33.33 = 99.99 vs printed 100.00 -> +0.01 roundingDeltaMinor
        {
          vendorCode: "NSK-6205ZZ",
          qty: 3,
          unitCostMinor: 33.33,
          lineTotalMinor: 100,
        },
        // Matches item2 via fallback description
        {
          vendorCode: "Pillow Block UCP204",
          qty: 2,
          unitCostMinor: 110,
          lineTotalMinor: 220,
        },
        // Unmatched line
        {
          vendorCode: "UNKNOWN-PART-999",
          qty: 1,
          unitCostMinor: 50,
          lineTotalMinor: 50,
        },
      ],
    });

    expect(preview.vendorMatched).toBe(true);
    expect(preview.vendorWarning).toBeNull();
    expect(preview.matchedLines).toHaveLength(2);
    expect(preview.matchedLines[0]!.itemId).toBe(item1.id);
    expect(preview.matchedLines[0]!.matchedVia).toBe("vendor_code");
    expect(preview.matchedLines[0]!.unitCostDiffMinor).toBe(3.33);
    expect(preview.matchedLines[0]!.lineRoundingDeltaMinor).toBe(0.01);
    expect(preview.matchedLines[1]!.itemId).toBe(item2.id);
    expect(preview.matchedLines[1]!.matchedVia).toBe("description");

    expect(preview.unmatchedLines).toHaveLength(1);
    expect(preview.unmatchedLines[0]!.vendorCode).toBe("UNKNOWN-PART-999");

    // Recomputed: 99.99 + 220 + 50 = 369.99; Printed: 100 + 220 + 50 = 370.00 -> roundingDeltaMinor = 0.01
    expect(preview.recomputedTotalMinor).toBe(369.99);
    expect(preview.invoiceTotalMinor).toBe(370);
    expect(preview.roundingDeltaMinor).toBe(0.01);
    expect(preview.canApply).toBe(false);
  });

  test("alias matching: invoice vendorName resolves through vendor_aliases and legalName, warns when unmatched, and applyInvoiceReprice applies through repricePurchase", async () => {
    const nsk = await createVendor({
      name: "PT. NSK",
      legalName: "PT. NSK Bearings Indonesia",
      createdByUserId: userId,
    });
    const alias = await addVendorAlias(nsk.id, "PT. Nugraha Siti Kumala");
    expect((await listVendorAliases(nsk.id)).map((a) => a.name)).toEqual([
      "PT. Nugraha Siti Kumala",
    ]);

    const v1 = await seedVariant();
    await setVendorVariantCode({ vendorId: nsk.id, variantId: v1, code: "6304DDU" });

    const po = await createPurchase({
      vendorId: nsk.id,
      date: "2026-10-20",
      createdByUserId: userId,
    });
    await createItem({
      purchaseId: po.id,
      variantId: v1,
      description: "Bearing 6304DDU",
      qtyOrdered: 4,
      unitCostMinor: 100,
    });

    // 1. Resolves through vendor_aliases.
    const aliasPreview = await previewInvoiceReprice(po.id, {
      number: "FAK-001",
      date: "2026-10-22",
      vendorName: "PT. Nugraha Siti Kumala",
      lines: [{ vendorCode: "6304DDU", qty: 4, unitCostMinor: 125 }],
    });
    expect(aliasPreview.vendorMatched).toBe(true);
    expect(aliasPreview.vendorMatchVia).toBe("alias");
    expect(aliasPreview.vendorWarning).toBeNull();
    expect(aliasPreview.canApply).toBe(true);

    // 2. Resolves through legalName.
    const legalPreview = await previewInvoiceReprice(po.id, {
      number: "FAK-001",
      date: "2026-10-22",
      vendorName: "PT. NSK Bearings Indonesia",
      lines: [{ vendorCode: "6304DDU", qty: 4, unitCostMinor: 125 }],
    });
    expect(legalPreview.vendorMatched).toBe(true);
    expect(legalPreview.vendorMatchVia).toBe("legal_name");
    expect(legalPreview.vendorWarning).toBeNull();

    // 3. Warns when vendorName matches neither name, legalName, nor alias, but does not block.
    const strangerPreview = await previewInvoiceReprice(po.id, {
      number: "FAK-001",
      date: "2026-10-22",
      vendorName: "CV. Sumber Makmur",
      lines: [{ vendorCode: "6304DDU", qty: 4, unitCostMinor: 125 }],
    });
    expect(strangerPreview.vendorMatched).toBe(false);
    expect(strangerPreview.vendorWarning).toContain("CV. Sumber Makmur");
    expect(strangerPreview.canApply).toBe(true);

    // 4. applyInvoiceReprice applies the preview through repricePurchase.
    const applied = await applyInvoiceReprice({
      purchaseId: po.id,
      invoice: {
        number: "FAK-001",
        date: "2026-10-22",
        vendorName: "PT. Nugraha Siti Kumala",
        freightMinor: 40,
        lines: [{ vendorCode: "6304DDU", qty: 4, unitCostMinor: 125 }],
      },
      reason: "Applied invoice FAK-001",
      userId,
    });
    expect(applied.newTotalMinor).toBe(500);
    expect(applied.newFreightMinor).toBe(40);
    expect(applied.purchase.sourceDocument).toBe("FAK-001");

    // Clean up alias & update legalName.
    await removeVendorAlias(alias.id);
    expect(await listVendorAliases(nsk.id)).toHaveLength(0);
    const updatedVendor = await updateVendor(nsk.id, { legalName: null });
    expect(updatedVendor.legalName).toBeNull();
  });

  test("repricing a received PO when pre-existing stock existed unwinds old receipt cost before blending new landed cost", async () => {
    const locationId = await seedLocation();
    const vendorId = await seedVendor();
    const productId = ulid();
    const variantId = ulid();
    await db.insert(products).values({
      id: productId,
      name: "Bearing 6000",
      priceMode: "tax_exclusive",
    });
    // Pre-existing stock: 10 units at unit cost 100.
    await db.insert(productVariants).values({
      id: variantId,
      productId,
      sku: `SKU-${variantId}`,
      priceMinor: 500,
      totalQty: 10,
      costMinor: 100,
    });
    await db.insert(stockLocations).values({
      id: ulid(),
      variantId,
      locationId,
      qty: 10,
    });

    const po = await createPurchase({
      vendorId,
      date: "2026-10-20",
      createdByUserId: userId,
    });
    const item = await createItem({
      purchaseId: po.id,
      variantId,
      description: "Bearing 6000",
      qtyOrdered: 10,
      unitCostMinor: 200,
    });

    const arrival = await createDelivery({
      kind: "arrival",
      date: "2026-10-21",
      targetLocationId: locationId,
      purchaseId: po.id,
      createdByUserId: userId,
    });
    await createDeliveryItem({
      deliveryId: arrival.id,
      purchaseItemId: item.id,
      description: "Bearing 6000",
      qty: 10,
      costMinor: 2000,
    });
    await commitDelivery(arrival.id, userId);

    // After first receipt: 10 @ 100 + 10 @ 200 = 20 @ 150.
    const afterFirst = await db.query.productVariants.findFirst({
      where: eq(productVariants.id, variantId),
    });
    expect(afterFirst?.totalQty).toBe(20);
    expect(afterFirst?.costMinor).toBe(150);

    // Reprice the PO line from 200 to 300:
    // True blended WAC should be (10 @ 100 + 10 @ 300) / 20 = 200.
    await repricePurchase({
      purchaseId: po.id,
      lines: [{ itemId: item.id, unitCostMinor: 300 }],
      reason: "Corrected unit price to 300",
      expectedTotalMinor: 3000,
      userId,
    });

    const afterReprice = await db.query.productVariants.findFirst({
      where: eq(productVariants.id, variantId),
    });
    expect(afterReprice?.totalQty).toBe(20);
    expect(afterReprice?.costMinor).toBe(200);
  });
});
