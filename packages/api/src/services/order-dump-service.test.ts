import "../lib/load-env.ts";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { ulid } from "ulid";
import { users } from "../db/schema/auth.ts";
import { locations } from "../db/schema/locations.ts";
import { pointsOfSale } from "../db/schema/pos.ts";
import { products, productVariants } from "../db/schema/products.ts";
import { purchaseItems, purchases } from "../db/schema/purchases.ts";
import {
  purchaseRequisitionItems,
  purchaseRequisitions,
} from "../db/schema/requisitions.ts";
import { requestForQuotations, rfqItems } from "../db/schema/rfqs.ts";
import { db } from "../lib/db.ts";
import * as orderDumpService from "./order-dump-service.ts";
import * as stockService from "./stock-service.ts";

async function wipe(): Promise<void> {
  await db.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of [
    "order_dumps",
    "stock_movements",
    "stock_locations",
    "purchase_items",
    "purchases",
    "rfq_items",
    "request_for_quotations",
    "purchase_requisition_items",
    "purchase_requisitions",
    "points_of_sale",
    "product_variants",
    "products",
    "locations",
    "users",
  ]) {
    await db.execute(sql.raw(`DELETE FROM \`${t}\``));
  }
  await db.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
}

beforeEach(wipe);
afterAll(wipe);

async function seedFixture() {
  const userId = ulid();
  const mainLocId = ulid();
  const auxLocId = ulid();
  const posId = ulid();
  const productId = ulid();
  const variantA = ulid();
  const variantB = ulid();

  await db.insert(users).values({
    id: userId,
    username: `user_${userId}`,
    passwordHash: "hash",
    name: "Counter Clerk",
  });
  await db.insert(locations).values([
    { id: mainLocId, name: "Main Shop" },
    { id: auxLocId, name: "Aux Room" },
  ]);
  await db.insert(pointsOfSale).values({
    id: posId,
    locationId: mainLocId,
    code: "C1",
    name: "Front Counter",
  });
  await db.insert(products).values({
    id: productId,
    name: "Injector PCX 160",
    kind: "physical",
    priceMode: "tax_inclusive",
  });
  await db.insert(productVariants).values([
    {
      id: variantA,
      productId,
      sku: "INJ-PCX160",
      label: "Keihin",
      unit: "piece",
      priceMinor: 250,
      costMinor: 180,
      preferredLocationId: mainLocId,
    },
    {
      id: variantB,
      productId,
      sku: "INJ-VARIO",
      label: "Standard",
      unit: "piece",
      priceMinor: 210,
      costMinor: 150,
    },
  ]);

  return { userId, mainLocId, auxLocId, posId, productId, variantA, variantB };
}

describe("order-dump-service", () => {
  test("splits multi-line text, preserves offline capturedAt, and deduplicates clientDumpId idempotently", async () => {
    const { userId, posId, mainLocId } = await seedFixture();

    const batch1 = await orderDumpService.addOrderDumps(
      {
        text: "\n  injector pcx = 5, sisa 1 \n\n clutch weight kwb = 10  \n",
        source: "console",
      },
      userId,
    );
    expect(batch1).toHaveLength(2);
    expect(batch1[0]!.rawText).toBe("injector pcx = 5, sisa 1");
    expect(batch1[1]!.rawText).toBe("clutch weight kwb = 10");
    expect(batch1[0]!.status).toBe("pending");
    expect(batch1[0]!.source).toBe("console");

    const capturedIso = "2026-12-21T03:15:00.000Z";
    const offlineFirst = await orderDumpService.addOrderDumps(
      {
        source: "pos",
        posId,
        entries: [
          {
            rawText: "brake pad supra dura = 5",
            capturedAt: capturedIso,
            clientDumpId: "pos-c1-1001",
          },
        ],
      },
      userId,
    );
    expect(offlineFirst).toHaveLength(1);
    expect(offlineFirst[0]!.posCode).toBe("C1");
    expect(offlineFirst[0]!.posLocationId).toBe(mainLocId);
    expect(offlineFirst[0]!.capturedAt.toISOString()).toBe(capturedIso);

    // Retry of the exact same offline queue entry returns the existing row without duplicating.
    const offlineRetry = await orderDumpService.addOrderDumps(
      {
        source: "pos",
        posId: "deleted-pos-id-does-not-trap-queue",
        entries: [
          {
            rawText: "brake pad supra dura = 5",
            capturedAt: capturedIso,
            clientDumpId: "pos-c1-1001",
          },
        ],
      },
      userId,
    );
    expect(offlineRetry).toHaveLength(1);
    expect(offlineRetry[0]!.id).toBe(offlineFirst[0]!.id);

    const all = await orderDumpService.listOrderDumps();
    expect(all).toHaveLength(3);
  });

  test("supports Console typo correction, batch Cast resolution, reopening to pending, and deletion", async () => {
    const { userId, variantA } = await seedFixture();
    const [dump] = await orderDumpService.addOrderDumps(
      { text: "injector beat = 5", source: "pos" },
      userId,
    );

    // Correct typo in Console
    const corrected = await orderDumpService.updateOrderDump(
      { id: dump!.id, rawText: "injector pcx = 5, sisa 1" },
      userId,
    );
    expect(corrected.rawText).toBe("injector pcx = 5, sisa 1");
    expect(corrected.status).toBe("pending");

    // Batch resolve from Cast
    const [resolved] = await orderDumpService.resolveOrderDumps(
      [
        {
          id: dump!.id,
          status: "processed",
          resolvedVariantId: variantA,
          targetRefType: "requisition",
          targetRefId: "01HGP000000000000000000000",
          resolutionNote: "Added 5 pcs to HGP requisition",
        },
      ],
      userId,
    );
    expect(resolved!.status).toBe("processed");
    expect(resolved!.resolvedVariantId).toBe(variantA);
    expect(resolved!.resolvedVariantSku).toBe("INJ-PCX160");
    expect(resolved!.resolvedVariantName).toBe("Injector PCX 160 (Keihin)");
    expect(resolved!.resolvedAt).not.toBeNull();

    // Reopen back to pending from Console clears stale resolution pointers
    const reopened = await orderDumpService.updateOrderDump(
      { id: dump!.id, status: "pending" },
      userId,
    );
    expect(reopened.status).toBe("pending");
    expect(reopened.resolvedVariantId).toBeNull();
    expect(reopened.targetRefType).toBeNull();
    expect(reopened.resolvedAt).toBeNull();

    await orderDumpService.deleteOrderDump(dump!.id);
    expect(await orderDumpService.listOrderDumps()).toHaveLength(0);
  });

  test("checkVariantsForOrderDumps detects 4-way open pipeline matches and enforces location & movement stock safety", async () => {
    const { userId, mainLocId, auxLocId, variantA, variantB } = await seedFixture();

    // Seed initial stock at Main Shop for variantA 10s BEFORE capture time
    const initMov = await stockService.adjustStock({
      variantId: variantA,
      locationId: mainLocId,
      qtyDelta: 7,
      reason: "initial",
      createdByUserId: userId,
    });
    await db.execute(
      sql`UPDATE stock_movements SET created_at = DATE_SUB(NOW(), INTERVAL 10 SECOND) WHERE id = ${initMov.id}`,
    );
    const afterInitial = new Date();

    // Seed open requisition, draft RFQ, and open PO for variantA
    const reqId = ulid();
    await db.insert(purchaseRequisitions).values({
      id: reqId,
      name: "HGP",
      status: "partially_ordered",
      createdByUserId: userId,
    });
    await db.insert(purchaseRequisitionItems).values({
      id: ulid(),
      requisitionId: reqId,
      variantId: variantA,
      qtyRequested: 10,
      qtyOrdered: 4,
    });

    const rfqId = ulid();
    await db.insert(requestForQuotations).values({
      id: rfqId,
      rfqNumber: "RFQ-202612-0099",
      snapshotVendorName: "Daytona Jakarta",
      date: "2026-12-25",
      status: "draft",
      createdByUserId: userId,
    });
    await db.insert(rfqItems).values({
      id: ulid(),
      rfqId,
      variantId: variantA,
      qtyRequested: 5,
    });

    const poId = ulid();
    await db.insert(purchases).values({
      id: poId,
      snapshotVendorName: "PT Brilliant",
      date: "2026-12-25",
      sourceDocument: "DY-TEST-1",
      status: "open",
      createdByUserId: userId,
    });
    await db.insert(purchaseItems).values({
      id: ulid(),
      purchaseId: poId,
      variantId: variantA,
      qtyOrdered: 6,
      qtyDelivered: 2,
      unitCostMinor: 180,
    });

    // Case 1: 0 movements since afterInitial, single location (Main Shop) -> safeAutoAdjust = true
    const [checkSafe] = await orderDumpService.checkVariantsForOrderDumps([
      { variantId: variantA, capturedAt: afterInitial.toISOString() },
    ]);
    expect(checkSafe!.totalQty).toBe(7);
    expect(checkSafe!.safeAutoAdjust).toBe(true);
    expect(checkSafe!.safeAutoAdjustLocationId).toBe(mainLocId);
    expect(checkSafe!.stockCalibrationHoldReason).toBeNull();
    expect(checkSafe!.openRequisitions[0]?.remainingQty).toBe(6);
    expect(checkSafe!.activeRfqs[0]?.rfqNumber).toBe("RFQ-202612-0099");
    expect(checkSafe!.openPurchases[0]?.remainingQty).toBe(4);

    // Case 2: A POS sale (-2) occurs AFTER capture time -> holds stock calibration!
    await stockService.adjustStock({
      variantId: variantA,
      locationId: mainLocId,
      qtyDelta: -2,
      reason: "late workshop sale",
      createdByUserId: userId,
    });
    const [checkMoved] = await orderDumpService.checkVariantsForOrderDumps([
      { variantId: variantA, capturedAt: afterInitial.toISOString() },
    ]);
    expect(checkMoved!.totalQty).toBe(5);
    expect(checkMoved!.movementsSinceCaptureCount).toBe(1);
    expect(checkMoved!.netQtyDeltaSinceCapture).toBe(-2);
    expect(checkMoved!.safeAutoAdjust).toBe(false);
    expect(checkMoved!.stockCalibrationHoldReason).toBe("movements_since_capture");

    // Case 3: Multi-location stock (Main Shop + Aux Room) -> holds stock calibration!
    const m1 = await stockService.adjustStock({
      variantId: variantB,
      locationId: mainLocId,
      qtyDelta: 1,
      createdByUserId: userId,
    });
    const m2 = await stockService.adjustStock({
      variantId: variantB,
      locationId: auxLocId,
      qtyDelta: 10,
      createdByUserId: userId,
    });
    await db.execute(
      sql`UPDATE stock_movements SET created_at = DATE_SUB(NOW(), INTERVAL 10 SECOND) WHERE id IN (${m1.id}, ${m2.id})`,
    );
    const afterSplit = new Date();

    const [checkSplit] = await orderDumpService.checkVariantsForOrderDumps([
      { variantId: variantB, capturedAt: afterSplit.toISOString() },
    ]);
    expect(checkSplit!.totalQty).toBe(11);
    expect(checkSplit!.safeAutoAdjust).toBe(false);
    expect(checkSplit!.stockCalibrationHoldReason).toBe("multi_location_stock");
  });
});
