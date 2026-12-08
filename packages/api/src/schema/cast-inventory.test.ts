import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { graphql } from "graphql";
import { ulid } from "ulid";
import type { CastClient } from "../../../cast/client.ts";
import { invoke } from "../../../cast/index.ts";
import { roles, rolePermissions, users } from "../db/schema/auth.ts";
import { locations } from "../db/schema/locations.ts";
import { products, productCategories, productVariants } from "../db/schema/products.ts";
import { stockMovements } from "../db/schema/stock.ts";
import { stockTransfers } from "../db/schema/transfers.ts";
import { db } from "../lib/db.ts";
import { adjustStock } from "../services/stock-service.ts";
import { schema } from "./index.ts";

const userId = ulid(), roleId = ulid();
const tireProduct = ulid(), repairProduct = ulid(), tire = ulid(), repair = ulid();
const tiresCategory = ulid(), repairsCategory = ulid();
const warehouse = ulid(), shop = ulid(), source = ulid(), destination = ulid(), negative = ulid();
const search = `Synthetic tire ${tireProduct}`;
const origin = "http://127.0.0.1:13000";
const request = new Request(`${origin}/graphql`);
const plan = {
  destinationPath: ["Cast inventory shop", "Rack 1"],
  lines: [
    { productId: tireProduct, variantId: tire, sourcePath: ["Cast inventory warehouse", "Rack 1"] },
    { productId: tireProduct, variantId: tire, sourcePath: ["Cast inventory warehouse", "Overflow"] },
  ],
};

function client(afterMutation?: (operation: string) => void): CastClient {
  return {
    origin,
    async graphql<T>(source: string, variableValues?: Record<string, unknown>): Promise<T> {
      const result = await graphql({
        schema, source, variableValues,
        contextValue: { viewer: { userId, roleIds: [roleId], isRoot: false }, request },
      });
      if (result.errors) throw new Error(result.errors.map(error => error.message).join("\n"));
      if (source.startsWith("mutation ")) afterMutation?.(source.split("(")[0]!);
      return result.data as T;
    },
    async upload() { throw new Error("Unexpected upload"); },
  };
}

beforeAll(async () => {
  await db.insert(users).values({ id: userId, username: `cast_${userId}`, name: "Synthetic Cast buyer", passwordHash: "x" });
  await db.insert(roles).values({ id: roleId, name: `Cast inventory ${roleId}` });
  await db.insert(rolePermissions).values([
    "product.edit", "location.edit", "stock.adjust", "stock.transfer.create", "stock.transfer.dispatch", "stock.transfer.receive",
  ].map(permissionKey => ({ roleId, permissionKey })));
  await db.insert(locations).values([
    { id: warehouse, name: "Cast inventory warehouse" }, { id: shop, name: "Cast inventory shop" },
  ]);
  await db.insert(locations).values([
    { id: source, name: "Rack 1", parentId: warehouse },
    { id: destination, name: "Rack 1", parentId: shop },
    { id: negative, name: "Overflow", parentId: warehouse },
  ]);
  await db.insert(productCategories).values([{ id: tiresCategory, name: "Tires" }, { id: repairsCategory, name: "Tire repair" }]);
  await db.insert(products).values([
    { id: tireProduct, name: `${search} 120/80`, categoryId: tiresCategory, priceMode: "tax_exclusive" },
    { id: repairProduct, name: `${search} patch`, categoryId: repairsCategory, priceMode: "tax_exclusive" },
  ]);
  await db.insert(productVariants).values([
    { id: tire, productId: tireProduct, sku: `T-${tire}`, label: "120/80", priceMinor: 100, preferredLocationId: negative },
    { id: repair, productId: repairProduct, sku: `R-${repair}`, label: "Patch", priceMinor: 30 },
  ]);
  for (const [locationId, qtyDelta] of [[source, 8], [destination, 3], [negative, -1], [null, -2]] as const) {
    await adjustStock({ variantId: tire, locationId, qtyDelta, createdByUserId: userId });
  }
});

afterAll(async () => {
  await db.delete(stockTransfers).where(eq(stockTransfers.createdByUserId, userId));
  await db.delete(products).where(inArray(products.id, [tireProduct, repairProduct]));
  await db.delete(productCategories).where(inArray(productCategories.id, [tiresCategory, repairsCategory]));
  await db.delete(locations).where(inArray(locations.id, [source, destination, negative]));
  await db.delete(locations).where(inArray(locations.id, [warehouse, shop]));
  await db.delete(roles).where(eq(roles.id, roleId));
  await db.delete(users).where(eq(users.id, userId));
});

test("search separates named tire and patch SKUs, showing full paths and unlocated negatives", async () => {
  const result = await invoke("search_inventory", { search }, client());
  expect(result).toMatchObject({
    total: 2,
    items: [
      { productId: tireProduct, categoryPath: ["Tires"], variants: [{
        variantId: tire, totalQuantity: 8, balances: expect.arrayContaining([
          expect.objectContaining({ unlocated: true, quantity: -2 }),
          expect.objectContaining({ locationId: source, path: plan.lines[0]!.sourcePath, quantity: 8 }),
          expect.objectContaining({ locationId: destination, path: plan.destinationPath, quantity: 3 }),
        ]),
      }] },
      { productId: repairProduct, categoryPath: ["Tire repair"], variants: [{ variantId: repair }] },
    ],
  });
  expect(await invoke("search_inventory", { search, categoryId: tiresCategory }, client())).toMatchObject({ total: 1 });
});

test("invalid transfer paths and fractional quantities fail; insufficient stock produces no approval token", async () => {
  await expect(invoke("preview_stock_transfer", { ...plan, destinationPath: ["Rack 1"] }, client())).rejects.toThrow("exact full path");
  await expect(invoke("preview_stock_transfer", { ...plan, lines: [{ ...plan.lines[0], quantity: 1.5 }] }, client())).rejects.toThrow("integer");
  expect(await invoke("preview_stock_transfer", { ...plan, lines: [{ ...plan.lines[0], quantity: 100 }] }, client()))
    .toMatchObject({ reviewToken: null, blockers: [expect.stringContaining("available 8")] });
});

test("a stale preview stops before saving the draft", async () => {
  const api = client();
  const { reviewToken } = await invoke("preview_stock_transfer", plan, api) as { reviewToken: string };
  await adjustStock({ variantId: tire, locationId: source, qtyDelta: -1, createdByUserId: userId });
  try {
    await expect(invoke("approve_stock_transfer", { reviewToken, approved: true }, api)).rejects.toThrow("Preview the transfer");
    expect(await db.select().from(stockTransfers).where(eq(stockTransfers.createdByUserId, userId))).toHaveLength(0);
  } finally {
    await adjustStock({ variantId: tire, locationId: source, qtyDelta: 1, createdByUserId: userId });
  }
});

test("transfer recovery reads saved state after lost create, dispatch and receive responses", async () => {
  const api = client();
  const preview = await invoke("preview_stock_transfer", plan, api) as { reviewToken: string };
  expect(preview).toMatchObject({
    sources: [{ sourceQuantity: 8, quantityToMove: 8 }, { sourceQuantity: -1, quantityToMove: 0 }],
    totalsByUnit: { piece: { quantityToMove: 8, destinationQuantity: 3, projectedDestinationQuantity: 11 } },
    variants: [{ variantId: tire, destinationQuantity: 3, projectedDestinationQuantity: 11 }],
  });
  expect(typeof preview.reviewToken).toBe("string");
  const writes: string[] = [];
  const unreliable = client(operation => {
    writes.push(operation);
    throw new Error("Simulated lost response after commit");
  });
  const input = { reviewToken: preview.reviewToken, approved: true };
  const result = await invoke("approve_stock_transfer", input, unreliable) as { transferId: string };
  expect(result).toMatchObject({
    status: "received",
    variants: [{
      variantId: tire, destinationQuantity: 11,
      remainingOutsideDestination: expect.arrayContaining([
        expect.objectContaining({ locationId: negative, quantity: -1 }),
        expect.objectContaining({ locationId: null, quantity: -2 }),
      ]),
    }],
  });
  expect(await invoke("approve_stock_transfer", input, unreliable)).toEqual(result);
  expect(writes).toEqual(["mutation CastCreateTransfer", "mutation CastDispatchTransfer", "mutation CastReceiveTransfer"]);
  expect(await db.select().from(stockMovements).where(eq(stockMovements.refId, result.transferId))).toHaveLength(2);
});

test("a reviewed unlocated count succeeds once and stale retries do not write", async () => {
  const api = client();
  const input = { locationPath: null, reason: "Synthetic count", lines: [{ variantId: tire, expectedQty: -2, countedQty: 0 }], approved: true };
  expect(await invoke("approve_stock_count", input, api)).toMatchObject({ adjusted: 1, lines: [{ actualQty: 0 }] });
  await expect(invoke("approve_stock_count", input, api)).rejects.toThrow("reviewed -2, current 0");
});
