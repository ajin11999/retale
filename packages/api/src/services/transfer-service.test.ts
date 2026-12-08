// Integration tests for the stock transfer lifecycle. These run against the
// local Docker MariaDB (DATABASE_URL) and WIPE the transfer / stock / product
// tables between tests, so point them only at a dev database.
//
//   bun test src/services/transfer-service.test.ts

import "../lib/load-env.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { users } from "../db/schema/auth.ts";
import { locations } from "../db/schema/locations.ts";
import { products, productVariants } from "../db/schema/products.ts";
import { stockLocations } from "../db/schema/stock.ts";
import { db } from "../lib/db.ts";
import {
  cancelTransfer,
  createTransfer,
  dispatchTransfer,
  listTransferItems,
  receiveTransfer,
  transferStatus,
  TransferError,
  type TransferErrorCode,
} from "./transfer-service.ts";
import { adjustStock } from "./stock-service.ts";
import { hardDeleteProduct } from "./product-service.ts";

let userId: string;
let sourceId: string;
let targetId: string;

async function wipe(): Promise<void> {
  await db.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of [
    "stock_transfer_items", "stock_transfers",
    "stock_movements", "stock_locations",
    "product_variants", "products", "locations",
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
    name: "Transfer Test",
  });
});

afterAll(async () => {
  await wipe();
  await db.delete(users).where(eq(users.id, userId));
  // The shared pool is closed once globally — see src/test-setup.ts.
});

beforeEach(async () => {
  await wipe();
  sourceId = ulid();
  targetId = ulid();
  await db.insert(locations).values([
    { id: sourceId, name: "Warehouse" },
    { id: targetId, name: "Front Counter" },
  ]);
});

/** Seed a variant with `stockQty` units at the source location. */
async function seedVariant(stockQty: number): Promise<string> {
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
    totalQty: stockQty,
  });
  await db.insert(stockLocations).values({
    id: ulid(),
    variantId,
    locationId: sourceId,
    qty: stockQty,
  });
  return variantId;
}

/** Stock qty for a (variant, location) pair. */
async function stockAt(variantId: string, locationId: string): Promise<number> {
  const rows = await db
    .select()
    .from(stockLocations)
    .where(
      and(
        eq(stockLocations.variantId, variantId),
        eq(stockLocations.locationId, locationId),
      ),
    );
  return rows[0]?.qty ?? 0;
}

async function expectError(
  code: TransferErrorCode,
  fn: () => Promise<unknown>,
): Promise<void> {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(TransferError);
    expect((e as TransferError).code).toBe(code);
    return;
  }
  throw new Error(`expected TransferError ${code}, nothing thrown`);
}

describe("creating transfers", () => {
  test("a draft transfer moves no stock", async () => {
    const variantId = await seedVariant(100);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [{ variantId, qty: 30, sourceLocationId: sourceId }],
      createdByUserId: userId,
    });
    expect(transferStatus(transfer)).toBe("draft");
    expect(await listTransferItems(transfer.id)).toHaveLength(1);
    expect(await stockAt(variantId, sourceId)).toBe(100);
  });

  test("rejects a transfer to the same location", async () => {
    const variantId = await seedVariant(100);
    await expectError("SAME_LOCATION", () =>
      createTransfer({
        targetLocationId: sourceId,
        items: [{ variantId, qty: 1, sourceLocationId: sourceId }],
        createdByUserId: userId,
      }),
    );
  });

  test("rejects an empty transfer", async () => {
    await expectError("EMPTY_TRANSFER", () =>
      createTransfer({
        targetLocationId: targetId,
        items: [],
        createdByUserId: userId,
      }),
    );
  });
});

describe("the dispatch → receive lifecycle", () => {
  test("insufficient aggregate source stock rolls back all debits", async () => {
    const variantId = await seedVariant(5);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [
        { variantId, sourceLocationId: sourceId, qty: 3 },
        { variantId, sourceLocationId: sourceId, qty: 3 },
      ],
      createdByUserId: userId,
    });
    await expectError("INSUFFICIENT_SOURCE_STOCK", () => dispatchTransfer(transfer.id, userId));
    expect(await stockAt(variantId, sourceId)).toBe(5);
    expect(await stockAt(variantId, targetId)).toBe(0);
  });

  test("competing dispatches cannot overdraw the same source", async () => {
    const variantId = await seedVariant(5);
    const input = { targetLocationId: targetId, items: [{ variantId, sourceLocationId: sourceId, qty: 4 }], createdByUserId: userId };
    const a = await createTransfer(input);
    const b = await createTransfer(input);
    const results = await Promise.allSettled([dispatchTransfer(a.id, userId), dispatchTransfer(b.id, userId)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")).toMatchObject({
      reason: { code: "INSUFFICIENT_SOURCE_STOCK" },
    });
    expect(await stockAt(variantId, sourceId)).toBe(1);
  });

  test("dispatch compares the current source, destination and draft to the review", async () => {
    const variantId = await seedVariant(5);
    await adjustStock({ variantId, locationId: targetId, qtyDelta: 2, createdByUserId: userId });
    const line = { variantId, sourceLocationId: sourceId, qty: 2 };
    const transfer = await createTransfer({ targetLocationId: targetId, items: [line], createdByUserId: userId });
    const review = {
      targetLocationId: targetId,
      items: [{ ...line, expectedSourceQty: 5, expectedDestinationQty: 2 }],
    };
    await expectError("STALE_TRANSFER_REVIEW", () => dispatchTransfer(transfer.id, userId, {
      ...review, items: [{ ...review.items[0]!, qty: 1 }],
    }));
    await adjustStock({ variantId, locationId: sourceId, qtyDelta: -1, createdByUserId: userId });
    await expectError("STALE_TRANSFER_REVIEW", () => dispatchTransfer(transfer.id, userId, review));
    await adjustStock({ variantId, locationId: targetId, qtyDelta: 1, createdByUserId: userId });
    await expectError("STALE_TRANSFER_REVIEW", () => dispatchTransfer(transfer.id, userId, {
      ...review, items: [{ ...review.items[0]!, expectedSourceQty: 4 }],
    }));
    expect(await stockAt(variantId, sourceId)).toBe(4);
    expect(await stockAt(variantId, targetId)).toBe(3);
  });

  test("retrying draft creation with the same ID cannot create a second transfer", async () => {
    const variantId = await seedVariant(5);
    const draftId = ulid();
    const input = { draftId, targetLocationId: targetId, items: [{ variantId, sourceLocationId: sourceId, qty: 3 }], createdByUserId: userId };
    const attempts = await Promise.allSettled([createTransfer(input), createTransfer(input)]);
    const saved = attempts.filter(attempt => attempt.status === "fulfilled");
    expect(saved).toHaveLength(1);
    expect(saved[0]?.value.id).toBe(draftId);
    expect(await listTransferItems(draftId)).toHaveLength(1);
    await dispatchTransfer(draftId, userId);
    await receiveTransfer(draftId, userId);
    await expectError("NOT_IN_TRANSIT", () => receiveTransfer(draftId, userId));
    expect(await stockAt(variantId, sourceId)).toBe(2);
    expect(await stockAt(variantId, targetId)).toBe(3);
  });

  test("dispatch debits the source, receive credits the target", async () => {
    const variantId = await seedVariant(100);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [{ variantId, qty: 30, sourceLocationId: sourceId }],
      createdByUserId: userId,
    });

    const dispatched = await dispatchTransfer(transfer.id, userId);
    expect(transferStatus(dispatched)).toBe("in_transit");
    expect(await stockAt(variantId, sourceId)).toBe(70);
    expect(await stockAt(variantId, targetId)).toBe(0);

    const received = await receiveTransfer(transfer.id, userId);
    expect(transferStatus(received)).toBe("received");
    expect(await stockAt(variantId, sourceId)).toBe(70);
    expect(await stockAt(variantId, targetId)).toBe(30);
  });

  test("rejects dispatching a transfer that is not a draft", async () => {
    const variantId = await seedVariant(100);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [{ variantId, qty: 10, sourceLocationId: sourceId }],
      createdByUserId: userId,
    });
    await dispatchTransfer(transfer.id, userId);
    await expectError("NOT_DRAFT", () => dispatchTransfer(transfer.id, userId));
  });

  test("rejects receiving a transfer that was never dispatched", async () => {
    const variantId = await seedVariant(100);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [{ variantId, qty: 10, sourceLocationId: sourceId }],
      createdByUserId: userId,
    });
    await expectError("NOT_IN_TRANSIT", () =>
      receiveTransfer(transfer.id, userId),
    );
  });
});

describe("cancellation", () => {
  test("cancelling a draft moves no stock", async () => {
    const variantId = await seedVariant(100);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [{ variantId, qty: 30, sourceLocationId: sourceId }],
      createdByUserId: userId,
    });
    const cancelled = await cancelTransfer(transfer.id, "changed plan", userId);
    expect(transferStatus(cancelled)).toBe("cancelled");
    expect(await stockAt(variantId, sourceId)).toBe(100);
  });

  test("cancelling an in-transit transfer returns stock to the source", async () => {
    const variantId = await seedVariant(100);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [{ variantId, qty: 30, sourceLocationId: sourceId }],
      createdByUserId: userId,
    });
    await dispatchTransfer(transfer.id, userId);
    expect(await stockAt(variantId, sourceId)).toBe(70);

    await cancelTransfer(transfer.id, "lost in transit", userId);
    expect(await stockAt(variantId, sourceId)).toBe(100);
    expect(await stockAt(variantId, targetId)).toBe(0);
  });

  test("a received transfer cannot be cancelled", async () => {
    const variantId = await seedVariant(100);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [{ variantId, qty: 30, sourceLocationId: sourceId }],
      createdByUserId: userId,
    });
    await dispatchTransfer(transfer.id, userId);
    await receiveTransfer(transfer.id, userId);
    await expectError("ALREADY_RECEIVED", () =>
      cancelTransfer(transfer.id, "too late", userId),
    );
  });
});

/** Product id owning a seeded variant (throws when the seed is missing). */
async function productIdOf(variantId: string): Promise<string> {
  const rows = await db
    .select()
    .from(productVariants)
    .where(eq(productVariants.id, variantId));
  const productId = rows[0]?.productId;
  if (!productId) throw new Error(`seed variant ${variantId} missing`);
  return productId;
}

describe("snapshots and product hard-delete", () => {
  test("new lines snapshot the variant display", async () => {
    const variantId = await seedVariant(10);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [{ variantId, qty: 5, sourceLocationId: sourceId }],
      createdByUserId: userId,
    });
    const items = await listTransferItems(transfer.id);
    expect(items).toHaveLength(1);
    const item = items[0];
    if (!item) throw new Error("transfer line missing");
    expect(item.snapshotSku).toBe(`SKU-${variantId}`);
    expect(item.snapshotProductName).toBe("Widget");
    expect(item.snapshotVariantLabel).toBeNull();
  });

  test("hard-deleting a product keeps its transfer lines with a nulled variant", async () => {
    const variantId = await seedVariant(100);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [{ variantId, qty: 30, sourceLocationId: sourceId }],
      createdByUserId: userId,
    });
    await dispatchTransfer(transfer.id, userId);
    await receiveTransfer(transfer.id, userId);
    // Zero out both locations, mirroring the reported case (0 stock in two
    // locations), then delete the product the way the console bulk action does.
    await adjustStock({ variantId, locationId: sourceId, qtyDelta: -70, reason: "test", createdByUserId: userId });
    await adjustStock({ variantId, locationId: targetId, qtyDelta: -30, reason: "test", createdByUserId: userId });

    await hardDeleteProduct(await productIdOf(variantId));

    const items = await listTransferItems(transfer.id);
    expect(items).toHaveLength(1);
    const item = items[0];
    if (!item) throw new Error("transfer line missing");
    expect(item.variantId).toBeNull();
    expect(item.snapshotSku).toBe(`SKU-${variantId}`);
    expect(item.snapshotProductName).toBe("Widget");
  });

  test("dispatch fails cleanly when the variant was hard-deleted", async () => {
    const variantId = await seedVariant(10);
    const transfer = await createTransfer({
      targetLocationId: targetId,
      items: [{ variantId, qty: 5, sourceLocationId: sourceId }],
      createdByUserId: userId,
    });
    await hardDeleteProduct(await productIdOf(variantId));
    await expectError("VARIANT_NOT_FOUND", () =>
      dispatchTransfer(transfer.id, userId),
    );
  });
});

test("a receiver can redirect variants independently and retains their destinations", async () => {
  const preferred = ulid();
  await db.insert(locations).values({ id: preferred, name: "Shelf" });
  const a = await seedVariant(12);
  const b = await seedVariant(9);
  await db.update(productVariants).set({ preferredLocationId: preferred }).where(eq(productVariants.id, a));

  const transfer = await createTransfer({
    targetLocationId: targetId,
    createdByUserId: userId,
    items: [
      { variantId: a, qty: 2, sourceLocationId: sourceId },
      { variantId: b, qty: 3, sourceLocationId: sourceId },
    ],
  });
  await dispatchTransfer(transfer.id, userId);
  await receiveTransfer(transfer.id, userId, true);

  expect(await stockAt(a, preferred)).toBe(2);
  expect(await stockAt(a, targetId)).toBe(0);
  expect(await stockAt(b, targetId)).toBe(3);
  expect((await listTransferItems(transfer.id)).find(item => item.variantId === a)?.destinationLocationId).toBe(preferred);
});
