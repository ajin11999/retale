import "../lib/load-env.ts";
import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { like, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db } from "../lib/db.ts";
import { users } from "../db/schema/auth.ts";
import { documentSequences } from "../db/schema/document-sequences.ts";
import { products, productVariants } from "../db/schema/products.ts";
import { reorderSuggestions } from "../db/schema/reorder.ts";
import { requestForQuotations } from "../db/schema/rfqs.ts";
import { vendors } from "../db/schema/vendors.ts";
import * as aiRfqs from "./ai-rfq-service.ts";
import * as reqService from "./requisition-service.ts";
import * as rfqService from "./rfq-service.ts";

async function wipe(): Promise<void> {
  await db.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of [
    "purchase_items",
    "purchases",
    "rfq_items",
    "rfq_sections",
    "request_for_quotations",
    "purchase_requisition_items",
    "purchase_requisition_sections",
    "purchase_requisitions",
    "reorder_suggestions",
    "product_variants",
    "products",
    "vendors",
    "users",
  ]) {
    await db.execute(sql.raw(`DELETE FROM \`${t}\``));
  }
  await db.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
  await db.delete(documentSequences).where(like(documentSequences.prefix, "RFQ-%"));
}

beforeEach(wipe);
afterAll(async () => {
  await wipe();
});

async function seedUser(): Promise<string> {
  const id = ulid();
  await db.insert(users).values({
    id,
    username: `user_${id}`,
    passwordHash: "hash",
    name: "Test User",
  });
  return id;
}

async function seedVendor(): Promise<string> {
  const id = ulid();
  await db.insert(vendors).values({
    id,
    name: "Acme Industrial Supplies",
  });
  return id;
}

describe("RFQ numbering", () => {
  const date = "2026-11-19";
  beforeEach(() => setSystemTime(new Date("2026-11-19T03:00:00Z")));
  afterEach(() => setSystemTime());

  test("sequential creations get consecutive numbers", async () => {
    const input = { date, createdByUserId: await seedUser() };
    expect((await rfqService.createRfq(input)).rfqNumber).toBe("RFQ-202611-0001");
    expect((await rfqService.createRfq(input)).rfqNumber).toBe("RFQ-202611-0002");
  });

  test("deleting the newest RFQ does not release its number", async () => {
    const input = { date, createdByUserId: await seedUser() };
    const newest = await rfqService.createRfq(input);
    await rfqService.deleteRfq(newest.id);
    expect((await rfqService.createRfq(input)).rfqNumber).toBe("RFQ-202611-0002");
  });

  test("concurrent creations opening a month get distinct numbers", async () => {
    const input = { date, createdByUserId: await seedUser() };
    const rfqs = await Promise.all(Array.from({ length: 3 }, () => rfqService.createRfq(input)));
    expect(rfqs.map(rfq => rfq.rfqNumber).sort()).toEqual([
      "RFQ-202611-0001", "RFQ-202611-0002", "RFQ-202611-0003",
    ]);
  });

  test("the sequence changes month at midnight in Jakarta", async () => {
    const input = { date, createdByUserId: await seedUser() };
    setSystemTime(new Date("2026-11-30T16:59:59Z"));
    expect((await rfqService.createRfq(input)).rfqNumber).toBe("RFQ-202611-0001");
    setSystemTime(new Date("2026-11-30T18:00:00Z"));
    expect((await rfqService.createRfq(input)).rfqNumber).toBe("RFQ-202612-0001");
  });

  test("continues from each month's backfilled numeric maximum", async () => {
    const input = { date, createdByUserId: await seedUser() };
    await db.insert(requestForQuotations).values([
      "RFQ-202610-9999", "RFQ-202610-10000", "RFQ-202611-0024", "RFQ-202611-0025",
    ].map(rfqNumber => ({ ...input, id: ulid(), rfqNumber })));

    const migration = await Bun.file(new URL("../../drizzle/0054_mixed_iron_patriot.sql", import.meta.url)).text();
    const backfill = migration.split("--> statement-breakpoint").find(stmt => stmt.includes("INSERT INTO"));
    if (!backfill) throw new Error("Missing RFQ sequence backfill");
    await db.execute(sql.raw(backfill));

    expect((await rfqService.createRfq(input)).rfqNumber).toBe("RFQ-202611-0026");
    setSystemTime(new Date("2026-10-31T03:00:00Z"));
    expect((await rfqService.createRfq(input)).rfqNumber).toBe("RFQ-202610-10001");
  });
});

describe("RFQ & PR Procurement Sandbox Workflow", () => {
  test("PR item budgeting with estimatedUnitCostMinor", async () => {
    const userId = await seedUser();
    const pr = await reqService.createRequisition({
      name: "Warehouse Wishlist #1",
      createdByUserId: userId,
    });

    const item = await reqService.createItem({
      requisitionId: pr.id,
      description: "Hydraulic Pump 2000PSI",
      qtyRequested: 5,
      estimatedUnitCostMinor: 150000, // 1,500.00 estimated
    });

    expect(item.estimatedUnitCostMinor).toBe(150000);
    expect(item.qtyRequested).toBe(5);
    expect(item.qtyOrdered).toBe(0);
  });

  test("Creating RFQ from multiple PRs acts as a sandbox (PR qty remaining unchanged)", async () => {
    const userId = await seedUser();

    // PR 1
    const pr1 = await reqService.createRequisition({
      name: "Department A Wishlist",
      createdByUserId: userId,
    });
    const pr1Item = await reqService.createItem({
      requisitionId: pr1.id,
      description: "Fastener M8 Bolt",
      qtyRequested: 100,
      estimatedUnitCostMinor: 500,
    });

    // PR 2
    const pr2 = await reqService.createRequisition({
      name: "Department B Wishlist",
      createdByUserId: userId,
    });
    const pr2Item = await reqService.createItem({
      requisitionId: pr2.id,
      description: "Steel Washer M8",
      qtyRequested: 200,
      estimatedUnitCostMinor: 100,
    });

    // Create RFQ joining both PR items
    const rfq = await rfqService.createRfqFromRequisitions({
      date: "2026-07-28",
      createdByUserId: userId,
      requisitionItemIds: [pr1Item.id, pr2Item.id],
      memo: "Combined Fasteners Quote Request",
    });

    expect(rfq.status).toBe("draft");

    const rfqItemsList = await rfqService.listItems(rfq.id);
    expect(rfqItemsList).toHaveLength(2);
    expect(rfqItemsList[0]!.targetUnitCostMinor).toBe(500); // Inherited from PR estimatedUnitCostMinor
    expect(rfqItemsList[1]!.targetUnitCostMinor).toBe(100);

    // Verify Sandbox behavior: PR item qtyOrdered is STILL 0 and PR status is draft/open!
    const reloadedPr1Item = (await reqService.getRequisition(pr1.id));
    const pr1Items = await reqService.listItems(pr1.id);
    expect(pr1Items[0]!.qtyOrdered).toBe(0);
    expect(reloadedPr1Item.status).toBe("draft");
  });

  test("Converting awarded RFQ to PO updates PR qtyOrdered and PR status", async () => {
    const userId = await seedUser();
    const vendorId = await seedVendor();

    const pr = await reqService.createRequisition({
      name: "Store Replenishment",
      createdByUserId: userId,
    });
    const prItem = await reqService.createItem({
      requisitionId: pr.id,
      description: "High Performance Oil Filter",
      qtyRequested: 10,
      estimatedUnitCostMinor: 4500,
    });

    const rfq = await rfqService.createRfqFromRequisitions({
      vendorId,
      date: "2026-07-28",
      createdByUserId: userId,
      requisitionItemIds: [prItem.id],
    });

    const [rfqItem] = await rfqService.listItems(rfq.id);

    // Vendor responds with a lower quoted price: 42.00 instead of 45.00
    await rfqService.updateItem(rfqItem!.id, {
      quotedUnitCostMinor: 4200,
    });

    // Convert RFQ to PO
    const po = await rfqService.convertRfqToPurchase({
      rfqId: rfq.id,
      createdByUserId: userId,
    });

    expect(po.status).toBe("open");
    expect(po.vendorId).toBe(vendorId);

    // Verify RFQ is marked as awarded
    const updatedRfq = await rfqService.getRfq(rfq.id);
    expect(updatedRfq.status).toBe("awarded");

    // Verify PR line item qtyOrdered updated to 10 and PR status updated to fully_ordered!
    const updatedPrItems = await reqService.listItems(pr.id);
    expect(updatedPrItems[0]!.qtyOrdered).toBe(10);

    const updatedPr = await reqService.getRequisition(pr.id);
    expect(updatedPr.status).toBe("fully_ordered");
  });

  test("Adhoc / Walk-in vendor name creation and update", async () => {
    const userId = await seedUser();

    const rfq = await rfqService.createRfq({
      date: "2026-08-04",
      snapshotVendorName: "Tokopedia Official Store",
      createdByUserId: userId,
    });

    expect(rfq.vendorId).toBeNull();
    expect(rfq.snapshotVendorName).toBe("Tokopedia Official Store");

    const updated = await rfqService.updateRfq(rfq.id, {
      snapshotVendorName: "Walk-in Store Glodok",
    });

    expect(updated.vendorId).toBeNull();
    expect(updated.snapshotVendorName).toBe("Walk-in Store Glodok");
  });

  test("importRfqItemsFromRequisition adds PR items with custom estimated costs to existing draft RFQ", async () => {
    const userId = await seedUser();

    const pr = await reqService.createRequisition({
      name: "Office Hardware",
      createdByUserId: userId,
    });
    const prItem1 = await reqService.createItem({
      requisitionId: pr.id,
      description: "Monitor Arm Dual",
      qtyRequested: 3,
      estimatedUnitCostMinor: 450000,
    });
    const prItem2 = await reqService.createItem({
      requisitionId: pr.id,
      description: "Ergonomic Chair",
      qtyRequested: 2,
      estimatedUnitCostMinor: 1200000,
    });

    const rfq = await rfqService.createRfq({
      date: "2026-08-04",
      snapshotVendorName: "Local Hardware Depot",
      createdByUserId: userId,
    });

    const updatedRfq = await rfqService.importRfqItemsFromRequisition({
      rfqId: rfq.id,
      items: [
        {
          requisitionItemId: prItem1.id,
          description: prItem1.description,
          qtyRequested: 3,
          targetUnitCostMinor: 400000, // overridden estimate cost
        },
        {
          requisitionItemId: prItem2.id,
          description: prItem2.description,
          qtyRequested: 2,
          targetUnitCostMinor: 1100000, // overridden estimate cost
        },
      ],
    });

    const items = await rfqService.listItems(updatedRfq.id);
    expect(items).toHaveLength(2);
    expect(items[0]!.description).toBe("Monitor Arm Dual");
    expect(items[0]!.targetUnitCostMinor).toBe(400000);
    expect(items[1]!.description).toBe("Ergonomic Chair");
    expect(items[1]!.targetUnitCostMinor).toBe(1100000);
  });

  test("RFQ Section management, item/section reordering, and PO section conversion", async () => {
    const userId = await seedUser();
    const vendorId = await seedVendor();

    const rfq = await rfqService.createRfq({
      date: "2026-08-10",
      vendorId,
      createdByUserId: userId,
    });

    // 1. Create Sections
    const sec1 = await rfqService.createSection(rfq.id, "Electrical Component");
    const sec2 = await rfqService.createSection(rfq.id, "Mechanical Hardware");

    expect(sec1.name).toBe("Electrical Component");
    expect(sec2.name).toBe("Mechanical Hardware");

    // 2. Rename Section
    const updatedSec1 = await rfqService.updateSection(sec1.id, "Electrical Parts");
    expect(updatedSec1.name).toBe("Electrical Parts");

    // 3. Create items in sections
    const item1 = await rfqService.createItem({
      rfqId: rfq.id,
      sectionId: sec1.id,
      description: "Wire Harness 12V",
      qtyRequested: 10,
      targetUnitCostMinor: 25000,
    });

    const item2 = await rfqService.createItem({
      rfqId: rfq.id,
      sectionId: sec2.id,
      description: "M6 Hex Bolt Stainless",
      qtyRequested: 50,
      targetUnitCostMinor: 1500,
    });

    // 4. Reorder sections
    const reorderedSections = await rfqService.reorderSections(rfq.id, [sec2.id, sec1.id]);
    expect(reorderedSections[0]!.id).toBe(sec2.id);
    expect(reorderedSections[1]!.id).toBe(sec1.id);

    // 5. Reorder items
    const reorderedItems = await rfqService.reorderItems(rfq.id, [item2.id, item1.id]);
    expect(reorderedItems[0]!.id).toBe(item2.id);
    expect(reorderedItems[1]!.id).toBe(item1.id);

    // 6. Test Delete section (items lose sectionId FK set null)
    const sec3 = await rfqService.createSection(rfq.id, "Temp Section");
    const item3 = await rfqService.createItem({
      rfqId: rfq.id,
      sectionId: sec3.id,
      description: "Temp Line Item",
      qtyRequested: 1,
    });
    expect(item3.sectionId).toBe(sec3.id);

    await rfqService.deleteSection(sec3.id);
    const reloadedItem3 = await rfqService.listItems(rfq.id).then((l) => l.find((i) => i.id === item3.id));
    expect(reloadedItem3?.sectionId).toBeNull();

    // 7. Convert RFQ to PO and verify sections are carried over
    const po = await rfqService.convertRfqToPurchase({
      rfqId: rfq.id,
      createdByUserId: userId,
    });

    expect(po.status).toBe("open");
    expect(po.vendorId).toBe(vendorId);

    // Check PO items have non-null sectionId matching created PO sections
    const poItems = await db.query.purchaseItems.findMany({
      where: (t, { eq }) => eq(t.purchaseId, po.id),
    });
    expect(poItems).toHaveLength(3);
    const item1Po = poItems.find((i) => i.description === "Wire Harness 12V");
    const item2Po = poItems.find((i) => i.description === "M6 Hex Bolt Stainless");
    const item3Po = poItems.find((i) => i.description === "Temp Line Item");
    expect(item1Po?.sectionId).not.toBeNull();
    expect(item2Po?.sectionId).not.toBeNull();
    expect(item3Po?.sectionId).toBeNull();
  });
});

describe("Draft RFQ targetUnitCostMinor estimates", () => {
  test("editDraft preserves existing targetUnitCostMinor when omitted, updates when supplied, clears on null, and rejects invalid costs", async () => {
    const userId = await seedUser();
    const vendorId = await seedVendor();
    const pr = await reqService.createRequisition({ name: "Estimate PR", createdByUserId: userId });
    const prItem = await reqService.createItem({
      requisitionId: pr.id,
      description: "Spark Plug Cap",
      qtyRequested: 10,
      estimatedUnitCostMinor: 24.5,
    });

    const rfq = await rfqService.createRfq({ date: "2026-12-17", vendorId, createdByUserId: userId });
    const existing = await rfqService.createItem({
      rfqId: rfq.id,
      description: "Gear Oil",
      qtyRequested: 2,
      targetUnitCostMinor: 15000,
      quotedUnitCostMinor: 14500,
    });

    const snap0 = await rfqService.getRfqSnapshot(rfq.id);

    // 1. Omitting targetUnitCostMinor preserves existing 15000 (and leaves quotedUnitCostMinor untouched);
    //    appending a requisition line without targetUnitCostMinor inherits PR estimate (24.5);
    //    appending a free-text line with explicit targetUnitCostMinor stores 24.21.
    const snap1 = await rfqService.editDraft({
      id: rfq.id,
      editToken: snap0.editToken,
      lines: [
        { id: existing.id, qtyRequested: 4 },
        { requisitionItemId: prItem.id, description: "Spark Plug Cap", qtyRequested: 3 },
        { description: "Drive Chain", qtyRequested: 2, targetUnitCostMinor: 24.21 },
      ],
    });
    expect(snap1.rfq.items.map((i) => [i.description, i.targetUnitCostMinor, i.quotedUnitCostMinor])).toEqual([
      ["Gear Oil", 15000, 14500],
      ["Spark Plug Cap", 24.5, 0],
      ["Drive Chain", 24.21, 0],
    ]);

    // 2. Updating targetUnitCostMinor updates the value, passing null clears to 0, and passing 0 sets 0.
    const [line0, line1, line2] = snap1.rfq.items;
    const snap2 = await rfqService.editDraft({
      id: rfq.id,
      editToken: snap1.editToken,
      lines: [
        { id: line0!.id, targetUnitCostMinor: 16250.5 },
        { id: line1!.id, targetUnitCostMinor: null },
        { id: line2!.id, targetUnitCostMinor: 0 },
      ],
    });
    expect(snap2.rfq.items.map((i) => [i.targetUnitCostMinor, i.quotedUnitCostMinor])).toEqual([
      [16250.5, 14500],
      [0, 0],
      [0, 0],
    ]);

    // 3. Rejects negative values and >2 decimals atomically without changing stored lines.
    await expect(rfqService.editDraft({
      id: rfq.id,
      editToken: snap2.editToken,
      lines: [
        { id: line0!.id, qtyRequested: 9 },
        { id: line1!.id, targetUnitCostMinor: -1 },
      ],
    })).rejects.toThrow("non-negative target unit cost");
    await expect(rfqService.editDraft({
      id: rfq.id,
      editToken: snap2.editToken,
      lines: [{ id: line1!.id, targetUnitCostMinor: 12.345 }],
    })).rejects.toThrow("non-negative target unit cost");

    const afterRejected = await rfqService.getRfqSnapshot(rfq.id);
    expect(afterRejected.editToken).toBe(snap2.editToken);
    expect(afterRejected.rfq.items[0]!.qtyRequested).toBe(4);
  });

  test("editDraft removes lines atomically with removeLineIds and rejects invalid or conflicting removals", async () => {
    const userId = await seedUser();
    const vendorId = await seedVendor();
    const rfq = await rfqService.createRfq({ date: "2026-12-24", vendorId, createdByUserId: userId });
    const l1 = await rfqService.createItem({ rfqId: rfq.id, description: "Keep", qtyRequested: 2, targetUnitCostMinor: 10 });
    const l2 = await rfqService.createItem({ rfqId: rfq.id, description: "Remove A", qtyRequested: 3, targetUnitCostMinor: 20 });
    const l3 = await rfqService.createItem({ rfqId: rfq.id, description: "Remove B", qtyRequested: 4, targetUnitCostMinor: 30 });

    const snap0 = await rfqService.getRfqSnapshot(rfq.id);

    // Reject editing and removing the same line atomically.
    await expect(rfqService.editDraft({
      id: rfq.id,
      editToken: snap0.editToken,
      lines: [{ id: l2.id, qtyRequested: 5 }],
      removeLineIds: [l2.id],
    })).rejects.toThrow("both edited and removed");

    // Reject unknown line IDs atomically.
    await expect(rfqService.editDraft({
      id: rfq.id,
      editToken: snap0.editToken,
      removeLineIds: ["nonexistent-line"],
    })).rejects.toThrow("at most once");

    // Remove l2 and l3 while updating l1 and appending a new line in one atomic edit.
    const snap1 = await rfqService.editDraft({
      id: rfq.id,
      editToken: snap0.editToken,
      removeLineIds: [l2.id, l3.id],
      lines: [
        { id: l1.id, qtyRequested: 5 },
        { description: "Added C", qtyRequested: 1, targetUnitCostMinor: 50 },
      ],
    });
    expect(snap1.rfq.items.map((i) => [i.description, i.qtyRequested, i.targetUnitCostMinor])).toEqual([
      ["Keep", 5, 10],
      ["Added C", 1, 50],
    ]);

    // Removing lines alone (without header or line edits) also succeeds.
    const snap2 = await rfqService.editDraft({
      id: rfq.id,
      editToken: snap1.editToken,
      removeLineIds: [snap1.rfq.items[1]!.id],
    });
    expect(snap2.rfq.items.map((i) => i.description)).toEqual(["Keep"]);
  });

  test("saveAiRfq saves explicit targetUnitCostMinor across notes, reorder, and requisition lines with validation", async () => {
    const userId = await seedUser();
    const vendorId = await seedVendor();
    const productId = ulid();
    const variantId = ulid();
    await db.insert(products).values({ id: productId, name: "Brake Pad", priceMode: "tax_inclusive" });
    await db.insert(productVariants).values({ id: variantId, productId, sku: "BP-01", priceMinor: 50000 });
    const [reorder] = await db.insert(reorderSuggestions).values({
      vendorId, variantId, currentStock: 0, reorderPoint: 2, suggestedQty: 4,
    }).$returningId();

    const pr = await reqService.createRequisition({ name: "AI Save PR", createdByUserId: userId });
    const prKeep = await reqService.createItem({
      requisitionId: pr.id, description: "Keep PR Estimate", qtyRequested: 5, estimatedUnitCostMinor: 8500,
    });
    const prOverride = await reqService.createItem({
      requisitionId: pr.id, description: "Override PR Estimate", qtyRequested: 5, estimatedUnitCostMinor: 8500,
    });

    const rfq = await aiRfqs.saveAiRfq({
      vendorId,
      userId,
      memo: "Budgeted draft",
      lines: [
        { sourceKind: "notes", description: "Priced Note", quantity: 2, targetUnitCostMinor: 12500.5 },
        { sourceKind: "notes", description: "Unpriced Note", quantity: 1 },
        { sourceKind: "reorder", sourceId: reorder!.id, description: "Brake Pad", quantity: 4, targetUnitCostMinor: 31000 },
        { sourceKind: "requisition", sourceId: prKeep.id, description: "Keep PR Estimate", quantity: 2, targetUnitCostMinor: null },
        { sourceKind: "requisition", sourceId: prOverride.id, description: "Override PR Estimate", quantity: 2, targetUnitCostMinor: 9200 },
      ],
    });

    const savedItems = await rfqService.listItems(rfq.id);
    expect(savedItems.map((i) => [i.description, i.targetUnitCostMinor, i.quotedUnitCostMinor])).toEqual([
      ["Priced Note", 12500.5, 0],
      ["Unpriced Note", 0, 0],
      ["Brake Pad", 31000, 0],
      ["Keep PR Estimate", 8500, 0],
      ["Override PR Estimate", 9200, 0],
    ]);

    await expect(aiRfqs.saveAiRfq({
      vendorId,
      userId,
      lines: [{ sourceKind: "notes", description: "Bad", quantity: 1, targetUnitCostMinor: -5 }],
    })).rejects.toThrow("non-negative target unit cost");
    await expect(aiRfqs.saveAiRfq({
      vendorId,
      userId,
      lines: [{ sourceKind: "notes", description: "Bad precision", quantity: 1, targetUnitCostMinor: 10.123 }],
    })).rejects.toThrow("non-negative target unit cost");
  });
});
