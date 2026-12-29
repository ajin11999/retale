// Integration tests for product merge (compacting products into variants).
// Covers: happy path (variants + images move, labels applied, sources
// deleted), stock rows travelling with the variant, and the kind / priceMode
// / self guards. Runs against the local Docker MariaDB and WIPES the product
// tables between tests.
//
//   bun test src/services/product-merge.test.ts

import "../lib/load-env.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { users } from "../db/schema/auth.ts";
import { productImages, productVariants, products } from "../db/schema/products.ts";
import { stockLocations } from "../db/schema/stock.ts";
import { db } from "../lib/db.ts";
import {
  createProduct,
  getProduct,
  mergeProducts,
  moveVariants,
  ProductError,
  splitProduct,
  type ProductErrorCode,
} from "./product-service.ts";

let userId: string;

async function wipe(): Promise<void> {
  await db.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of [
    "stock_locations",
    "stock_movements",
    "product_images",
    "product_variant_options",
    "product_price_tiers",
    "bundle_components",
    "product_variants",
    "product_alerts",
    "products",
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
    name: "Merge Test",
  });
});

afterAll(async () => {
  await wipe();
  await db.delete(users).where(eq(users.id, userId));
});

beforeEach(wipe);

async function seedTarget() {
  return createProduct({
    name: "Bearing NKN",
    priceMode: "tax_exclusive",
    variants: [{ sku: `T-${ulid().slice(-6)}`, label: "6201 2RS", priceMinor: 50000 }],
    createdByUserId: userId,
  });
}

async function expectError(p: Promise<unknown>, code: ProductErrorCode): Promise<void> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProductError);
  expect((err as ProductError).code).toBe(code);
}

describe("mergeProducts", () => {
  test("moves variants + images, applies labels, deletes sources", async () => {
    const target = await seedTarget();
    const source = await createProduct({
      name: "Bearing 6301 2RS NKN",
      priceMode: "tax_exclusive",
      variants: [{ sku: `S-${ulid().slice(-6)}`, label: "old label", priceMinor: 60000 }],
      createdByUserId: userId,
    });
    const sourceVariantId = source.variants[0]?.id as string;
    const imageId = ulid();
    await db.insert(productImages).values({
      id: imageId,
      productId: source.id,
      detailUrl: `https://blob.test/detail-${imageId}.webp`,
      thumbnailUrl: `https://blob.test/thumb-${imageId}.webp`,
      width: 100,
      height: 100,
      sortOrder: 0,
    });

    const merged = await mergeProducts(target.id, [source.id], [
      { variantId: sourceVariantId, label: "6301 2RS" },
    ]);

    // Target now holds both variants; the moved one carries its new label.
    expect(merged.variants).toHaveLength(2);
    const moved = merged.variants.find((v) => v.id === sourceVariantId);
    expect(moved?.productId).toBe(target.id);
    expect(moved?.label).toBe("6301 2RS");

    // The image followed the variant to the target product.
    const images = await db
      .select()
      .from(productImages)
      .where(eq(productImages.productId, target.id));
    expect(images.map((i) => i.id)).toContain(imageId);

    // The source product is gone; fetching it fails.
    await expectError(getProduct(source.id), "PRODUCT_NOT_FOUND");
  });

  test("stock rows travel with the moved variant", async () => {
    const target = await seedTarget();
    const source = await createProduct({
      name: "Bearing 6302 NKN",
      priceMode: "tax_exclusive",
      variants: [{ sku: `S-${ulid().slice(-6)}`, priceMinor: 1000 }],
      createdByUserId: userId,
    });
    const sourceVariantId = source.variants[0]?.id as string;
    await db.insert(stockLocations).values({
      id: ulid(),
      variantId: sourceVariantId,
      locationId: null,
      qty: 7,
    });

    await mergeProducts(target.id, [source.id]);

    const rows = await db
      .select()
      .from(stockLocations)
      .where(eq(stockLocations.variantId, sourceVariantId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.qty).toBe(7);
    const variant = await db
      .select()
      .from(productVariants)
      .where(eq(productVariants.id, sourceVariantId));
    expect(variant[0]?.productId).toBe(target.id);
  });

  test("merges several sources at once", async () => {
    const target = await seedTarget();
    const s1 = await createProduct({
      name: "Bearing 6301 NKN",
      priceMode: "tax_exclusive",
      variants: [{ priceMinor: 100 }],
      createdByUserId: userId,
    });
    const s2 = await createProduct({
      name: "Bearing 6302 NKN",
      priceMode: "tax_exclusive",
      variants: [{ priceMinor: 200 }],
      createdByUserId: userId,
    });

    const merged = await mergeProducts(target.id, [s1.id, s2.id]);
    expect(merged.variants).toHaveLength(3);
    const remaining = await db.select({ id: products.id }).from(products);
    expect(remaining.map((r) => r.id)).toEqual([target.id]);
  });

  test("rejects kind mismatch", async () => {
    const target = await seedTarget();
    const service = await createProduct({
      name: "Install service",
      kind: "service",
      priceMode: "tax_exclusive",
      variants: [{ priceMinor: 100 }],
      createdByUserId: userId,
    });
    await expectError(mergeProducts(target.id, [service.id]), "INVALID_INPUT");
  });

  test("rejects priceMode mismatch", async () => {
    const target = await seedTarget();
    const other = await createProduct({
      name: "Bearing 6303 NKN",
      priceMode: "tax_inclusive",
      variants: [{ priceMinor: 100 }],
      createdByUserId: userId,
    });
    await expectError(mergeProducts(target.id, [other.id]), "INVALID_INPUT");
  });

  test("rejects empty sources and self-merge", async () => {
    const target = await seedTarget();
    await expectError(mergeProducts(target.id, []), "INVALID_INPUT");
    await expectError(mergeProducts(target.id, [target.id]), "INVALID_INPUT");
  });

  test("rejects labels for variants outside the sources", async () => {
    const target = await seedTarget();
    const source = await createProduct({
      name: "Bearing 6304 NKN",
      priceMode: "tax_exclusive",
      variants: [{ priceMinor: 100 }],
      createdByUserId: userId,
    });
    const targetVariantId = target.variants[0]?.id;
    expect(targetVariantId).toBeDefined();
    await expectError(
      mergeProducts(target.id, [source.id], [
        { variantId: targetVariantId as string, label: "sneaky" },
      ]),
      "INVALID_INPUT",
    );
  });

  test("rejects bundle and open_price products", async () => {
    const bundleTarget = await createProduct({
      name: "Kit",
      kind: "bundle",
      priceMode: "tax_exclusive",
      variants: [{ priceMinor: 100 }],
      createdByUserId: userId,
    });
    const plain = await createProduct({
      name: "Bearing 6305 NKN",
      priceMode: "tax_exclusive",
      variants: [{ priceMinor: 100 }],
      createdByUserId: userId,
    });
    await expectError(mergeProducts(bundleTarget.id, [plain.id]), "INVALID_INPUT");
    await expectError(mergeProducts(plain.id, [bundleTarget.id]), "INVALID_INPUT");
  });
});

describe("moveVariants", () => {
  test("moves a subset of variants to target, applies labels, and keeps stock + source intact", async () => {
    const target = await createProduct({
      name: "Bearing Cone \\ BBC",
      priceMode: "tax_exclusive",
      variants: [{ sku: `T-${ulid().slice(-6)}`, label: "42423BZ090", priceMinor: 45 }],
      createdByUserId: userId,
    });
    const source = await createProduct({
      name: "Automotive Bearing \\ BBC",
      priceMode: "tax_exclusive",
      variants: [
        { sku: `S1-${ulid().slice(-6)}`, label: "DAC 3873", priceMinor: 120, sortOrder: 0 },
        { sku: `S2-${ulid().slice(-6)}`, label: "Cone C035", barcode: "BC-C035", priceMinor: 30, sortOrder: 1 },
      ],
      createdByUserId: userId,
    });
    const coneVariantId = source.variants.find((v) => v.label === "Cone C035")!.id;
    await db.insert(stockLocations).values({
      id: ulid(),
      variantId: coneVariantId,
      locationId: null,
      qty: 9,
    });

    const updatedTarget = await moveVariants(target.id, [coneVariantId], [
      { variantId: coneVariantId, label: "C035 (Carry)" },
    ]);

    expect(updatedTarget.variants).toHaveLength(2);
    const moved = updatedTarget.variants.find((v) => v.id === coneVariantId);
    expect(moved?.productId).toBe(target.id);
    expect(moved?.label).toBe("C035 (Carry)");
    expect(moved?.barcode).toBe("BC-C035");

    // Stock travels with the moved variant ID untouched.
    const stock = await db
      .select()
      .from(stockLocations)
      .where(eq(stockLocations.variantId, coneVariantId));
    expect(stock).toHaveLength(1);
    expect(stock[0]?.qty).toBe(9);

    // Source retains its remaining variant.
    const updatedSource = await getProduct(source.id);
    expect(updatedSource.variants).toHaveLength(1);
    expect(updatedSource.variants[0]?.label).toBe("DAC 3873");
  });

  test("rejects moving the last variant out of a source product", async () => {
    const target = await seedTarget();
    const single = await createProduct({
      name: "Single Variant Product",
      priceMode: "tax_exclusive",
      variants: [{ priceMinor: 50 }],
      createdByUserId: userId,
    });
    await expectError(moveVariants(target.id, [single.variants[0]!.id]), "LAST_VARIANT");
  });

  test("rejects priceMode / kind mismatches, self-target, unknown variant, and bundle products", async () => {
    const target = await seedTarget();
    const otherMode = await createProduct({
      name: "Tax Inclusive Product",
      priceMode: "tax_inclusive",
      variants: [{ priceMinor: 10 }, { priceMinor: 20 }],
      createdByUserId: userId,
    });
    const bundle = await createProduct({
      name: "Bundle Product",
      kind: "bundle",
      priceMode: "tax_exclusive",
      variants: [{ priceMinor: 10 }, { priceMinor: 20 }],
      createdByUserId: userId,
    });

    await expectError(moveVariants(target.id, []), "INVALID_INPUT");
    await expectError(moveVariants(target.id, [target.variants[0]!.id]), "INVALID_INPUT");
    await expectError(moveVariants(target.id, [otherMode.variants[0]!.id]), "INVALID_INPUT");
    await expectError(moveVariants(target.id, [bundle.variants[0]!.id]), "INVALID_INPUT");
    await expectError(moveVariants(target.id, [ulid()]), "VARIANT_NOT_FOUND");
  });
});

describe("splitProduct", () => {
  test("splits selected variants into a new sibling product inheriting settings and preserving stock", async () => {
    const source = await createProduct({
      name: "Drive Chain \\ SSS",
      description: "SSS heavy-duty chains",
      priceMode: "tax_exclusive",
      taxRateBps: 1100,
      minQty: 2,
      minMarginBps: 2500,
      replenishMonitored: true,
      variants: [
        { sku: `HSBT-${ulid().slice(-6)}`, label: "HSBT 120L", priceMinor: 265, sortOrder: 0 },
        { sku: `SB1-${ulid().slice(-6)}`, label: "SB 110L", barcode: "SSS-SB-110", priceMinor: 190, sortOrder: 1 },
        { sku: `SB2-${ulid().slice(-6)}`, label: "SB 130L", priceMinor: 220, sortOrder: 2 },
      ],
      createdByUserId: userId,
    });
    const sb1Id = source.variants.find((v) => v.label === "SB 110L")!.id;
    const sb2Id = source.variants.find((v) => v.label === "SB 130L")!.id;
    await db.insert(stockLocations).values({
      id: ulid(),
      variantId: sb1Id,
      locationId: null,
      qty: 4,
    });

    const created = await splitProduct({
      sourceId: source.id,
      name: "Drive Chain \\ SSS SB",
      publicName: "SSS 428 SB Drive Chain",
      variantIds: [sb1Id, sb2Id],
      labels: [
        { variantId: sb1Id, label: "110L" },
        { variantId: sb2Id, label: "130L" },
      ],
      createdByUserId: userId,
    });

    expect(created.id).not.toBe(source.id);
    expect(created.name).toBe("Drive Chain \\ SSS SB");
    expect(created.publicName).toBe("SSS 428 SB Drive Chain");
    expect(created.description).toBe("SSS heavy-duty chains");
    expect(created.priceMode).toBe("tax_exclusive");
    expect(created.taxRateBps).toBe(1100);
    expect(created.minQty).toBe(2);
    expect(created.minMarginBps).toBe(2500);
    expect(created.replenishMonitored).toBe(true);
    const sorted = [...created.variants].sort((a, b) => a.sortOrder - b.sortOrder);
    expect(sorted.map((v) => v.id)).toEqual([sb1Id, sb2Id]);
    expect(sorted.map((v) => v.label)).toEqual(["110L", "130L"]);
    expect(sorted[0]?.barcode).toBe("SSS-SB-110");

    // Stock travels with the split variant ID untouched.
    const stock = await db
      .select()
      .from(stockLocations)
      .where(eq(stockLocations.variantId, sb1Id));
    expect(stock).toHaveLength(1);
    expect(stock[0]?.qty).toBe(4);

    // Source product keeps the remaining variant.
    const remainingSource = await getProduct(source.id);
    expect(remainingSource.variants).toHaveLength(1);
    expect(remainingSource.variants[0]?.label).toBe("HSBT 120L");
  });

  test("rejects splitting all variants, empty inputs, foreign variants, and bundles", async () => {
    const source = await createProduct({
      name: "Drive Chain \\ SSS",
      priceMode: "tax_exclusive",
      variants: [{ priceMinor: 100 }, { priceMinor: 200 }],
      createdByUserId: userId,
    });
    const other = await seedTarget();
    const bundle = await createProduct({
      name: "Bundle",
      kind: "bundle",
      priceMode: "tax_exclusive",
      variants: [{ priceMinor: 100 }, { priceMinor: 200 }],
      createdByUserId: userId,
    });

    await expectError(
      splitProduct({
        sourceId: source.id,
        name: "All Out",
        variantIds: source.variants.map((v) => v.id),
        createdByUserId: userId,
      }),
      "LAST_VARIANT",
    );
    await expectError(
      splitProduct({
        sourceId: source.id,
        name: "   ",
        variantIds: [source.variants[0]!.id],
        createdByUserId: userId,
      }),
      "INVALID_INPUT",
    );
    await expectError(
      splitProduct({
        sourceId: source.id,
        name: "Foreign",
        variantIds: [other.variants[0]!.id],
        createdByUserId: userId,
      }),
      "INVALID_INPUT",
    );
    await expectError(
      splitProduct({
        sourceId: source.id,
        name: "Missing",
        variantIds: [ulid()],
        createdByUserId: userId,
      }),
      "VARIANT_NOT_FOUND",
    );
    await expectError(
      splitProduct({
        sourceId: bundle.id,
        name: "Split Bundle",
        variantIds: [bundle.variants[0]!.id],
        createdByUserId: userId,
      }),
      "INVALID_INPUT",
    );
  });
});
