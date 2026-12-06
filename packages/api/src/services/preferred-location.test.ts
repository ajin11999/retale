import "../lib/load-env.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { graphql } from "graphql";
import { ulid } from "ulid";
import { users } from "../db/schema/auth.ts";
import { locations } from "../db/schema/locations.ts";
import { products } from "../db/schema/products.ts";
import { stockLocations, stockMovements } from "../db/schema/stock.ts";
import { db } from "../lib/db.ts";
import { schema } from "../schema/index.ts";
import { hardDeleteLocation, setLocationArchived } from "./location-service.ts";
import { addVariant, createProduct, getVariant, locationVariantOptions, setProductArchived, updateVariant } from "./product-service.ts";
import { adjustStock } from "./stock-service.ts";

const userId = ulid();
const room = ulid();
const bin = ulid();
const retired = ulid();
const productName = "Hardware " + ulid();
const productInput = { name: productName, priceMode: "tax_exclusive", createdByUserId: userId } as const;

beforeAll(async () => {
  await db.insert(users).values({ id: userId, username: "prefs_" + userId, passwordHash: "x", name: "Location preferences test" });
  await db.insert(locations).values({ id: room, name: "Room" });
  await db.insert(locations).values([
    { id: bin, name: "Bin", parentId: room },
    { id: retired, name: "Retired", parentId: room },
  ]);
});

afterAll(async () => {
  await db.delete(products).where(eq(products.createdByUserId, userId));
  await db.delete(locations).where(eq(locations.parentId, room));
  await db.delete(locations).where(eq(locations.id, room));
  await db.delete(users).where(eq(users.id, userId));
});

test("direct preferred variants move independently of physical inventory", async () => {
  const product = await createProduct({ ...productInput, variants: [
    { label: "Blue", priceMinor: 10, sortOrder: 1, preferredLocationId: bin },
    { label: "Red", priceMinor: 10, sortOrder: 2, preferredLocationId: bin },
  ] });
  const blue = product.variants.find(v => v.label === "Blue")!;
  const red = product.variants.find(v => v.label === "Red")!;
  await adjustStock({ variantId: blue.id, locationId: room, qtyDelta: 7, createdByUserId: userId });
  expect((await locationVariantOptions({ locationId: room })).length).toBe(0);
  expect((await locationVariantOptions({ locationId: bin, limit: 1, offset: 1 })).map(v => v.id)).toEqual([red.id]);
  expect((await locationVariantOptions({ search: productName + " " + blue.sku })).map(v => v.id)).toEqual([blue.id]);

  await updateVariant(red.id, { preferredLocationId: room });
  await updateVariant(blue.id, { preferredLocationId: null });
  expect((await locationVariantOptions({ locationId: room })).map(v => v.id)).toEqual([red.id]);
  expect(await locationVariantOptions({ locationId: bin })).toEqual([]);
  expect(await getVariant(blue.id)).toMatchObject({ totalQty: 7, preferredLocationId: null });
  expect(await getVariant(red.id)).toMatchObject({ totalQty: 0, preferredLocationId: room });
  expect(await db.select({ qty: stockLocations.qty, locationId: stockLocations.locationId }).from(stockLocations)
    .where(eq(stockLocations.variantId, blue.id))).toEqual([{ qty: 7, locationId: room }]);
  expect(await db.select().from(stockMovements).where(eq(stockMovements.variantId, blue.id))).toHaveLength(1);
  expect(await db.select().from(stockMovements).where(eq(stockMovements.variantId, red.id))).toHaveLength(0);
  await setProductArchived(product.id, true);
  expect(await locationVariantOptions({ search: red.sku })).toEqual([]);
  expect((await locationVariantOptions({ locationId: room })).map(v => v.id)).toContain(red.id);
});

test("archiving preserves existing preferences; new assignments require an active location", async () => {
  const product = await createProduct({ ...productInput, variants: [{ priceMinor: 0 }] });
  const assigned = await addVariant(product.id, { priceMinor: 0, preferredLocationId: retired });
  const other = product.variants[0]!;
  await setLocationArchived(retired, true);
  expect((await updateVariant(assigned.id, { label: "Renamed" })).preferredLocationId).toBe(retired);
  expect((await updateVariant(assigned.id, { preferredLocationId: retired })).preferredLocationId).toBe(retired);
  await expect(updateVariant(other.id, { preferredLocationId: retired })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(addVariant(product.id, { priceMinor: 0, preferredLocationId: retired })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(createProduct({ ...productInput, variants: [{ priceMinor: 0, preferredLocationId: ulid() }] }))
    .rejects.toMatchObject({ code: "INVALID_INPUT" });
  await hardDeleteLocation(retired);
  expect((await getVariant(assigned.id)).preferredLocationId).toBeNull();
});

test("map lookup and assignment enforce their permissions before accessing records", async () => {
  const contextValue = { viewer: { userId, isRoot: false, roleIds: [] }, request: new Request("http://test/graphql") };
  const operations = [
    "{ locationVariantOptions { id } }",
    'mutation { updateVariant(id:"missing", preferredLocationId:null){ id } }',
  ];
  for (const source of operations) {
    const result = await graphql({ schema, source, contextValue });
    expect(result.errors?.[0]?.extensions.code).toBe("FORBIDDEN");
  }
});
