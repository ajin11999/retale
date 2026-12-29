// Products service: category, product, and variant management. Money is in
// integer minor units; stock qty in the variant's smallest unit. WAC and
// stock movements belong to the stock/purchase domains — this service only
// sets initial cost/qty values. See docs/design-decisions.md.

import { and, eq, inArray, isNull, like, ne, or, getTableColumns } from "drizzle-orm";
import { ulid } from "ulid";
import { locations } from "../db/schema/locations.ts";
import {
  bundleComponents,
  interchangeGroups,
  productCategories,
  productImages,
  productPriceTiers,
  productVariants,
  products,
} from "../db/schema/products.ts";
import { stockLocations } from "../db/schema/stock.ts";
import { vendors } from "../db/schema/vendors.ts";
import { db } from "../lib/db.ts";

export type ProductErrorCode =
  | "CATEGORY_NOT_FOUND"
  | "CATEGORY_CYCLE"
  | "INTERCHANGE_GROUP_NOT_FOUND"
  | "PRODUCT_NOT_FOUND"
  | "VARIANT_NOT_FOUND"
  | "NO_VARIANTS"
  | "LAST_VARIANT"
  | "SKU_TAKEN"
  | "NOT_A_BUNDLE"
  | "BUNDLE_NESTING"
  | "INVALID_INPUT"
  | "INVALID_KIND_CHANGE";

export class ProductError extends Error {
  constructor(public code: ProductErrorCode, message?: string) {
    super(message ?? code);
    this.name = "ProductError";
  }
}

type Category = typeof productCategories.$inferSelect;
type InterchangeGroup = typeof interchangeGroups.$inferSelect;
type Product = typeof products.$inferSelect;
type Variant = typeof productVariants.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface ProductWithVariants extends Product {
  variants: Variant[];
}

/** `SKU-` + a short random suffix. Unique by construction; DB enforces it. */
function generateSku(): string {
  return `SKU-${ulid().slice(-10)}`;
}

function assertNonNegative(label: string, value: number | undefined): void {
  if (value != null && value < 0) {
    throw new ProductError("INVALID_INPUT", `${label} must not be negative`);
  }
}

/** Ensure a vendor exists when a `primaryVendorId` is supplied. */
async function assertVendorExists(vendorId: string | null | undefined): Promise<void> {
  if (!vendorId) return;
  const row = await db.query.vendors.findFirst({ where: eq(vendors.id, vendorId) });
  if (!row) throw new ProductError("INVALID_INPUT", "primaryVendorId not found");
}

// --- Categories ---

export function listCategories(): Promise<Category[]> {
  return db.select().from(productCategories);
}

async function loadCategory(id: string): Promise<Category> {
  const rows = await db
    .select()
    .from(productCategories)
    .where(eq(productCategories.id, id))
    .limit(1);
  if (!rows[0]) throw new ProductError("CATEGORY_NOT_FOUND");
  return rows[0];
}

/** Walk the parent chain; throw if making `parentId` the parent of `id` loops. */
async function assertNoCategoryCycle(id: string, parentId: string): Promise<void> {
  let cursor: string | null = parentId;
  while (cursor) {
    if (cursor === id) throw new ProductError("CATEGORY_CYCLE");
    const parent: Category = await loadCategory(cursor);
    cursor = parent.parentId;
  }
}

export async function createCategory(input: {
  name: string;
  parentId?: string | null;
  minMarginBps?: number | null;
}): Promise<Category> {
  if (input.parentId) await loadCategory(input.parentId);
  const id = ulid();
  await db.insert(productCategories).values({
    id,
    name: input.name,
    parentId: input.parentId ?? null,
    minMarginBps: input.minMarginBps ?? null,
  });
  return loadCategory(id);
}

export async function updateCategory(
  id: string,
  patch: {
    name?: string;
    parentId?: string | null;
    minMarginBps?: number | null;
  },
): Promise<Category> {
  await loadCategory(id);
  if (patch.parentId) await assertNoCategoryCycle(id, patch.parentId);

  await db
    .update(productCategories)
    .set({
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.parentId !== undefined && { parentId: patch.parentId }),
      ...(patch.minMarginBps !== undefined && { minMarginBps: patch.minMarginBps }),
    })
    .where(eq(productCategories.id, id));
  return loadCategory(id);
}

export async function setCategoryArchived(id: string, archived: boolean): Promise<Category> {
  await loadCategory(id);
  await db
    .update(productCategories)
    .set({ archivedAt: archived ? new Date() : null })
    .where(eq(productCategories.id, id));
  return loadCategory(id);
}

/** Delete a category. Products and child categories reparent to NULL (FK). */
export async function deleteCategory(id: string): Promise<void> {
  await loadCategory(id);
  await db.delete(productCategories).where(eq(productCategories.id, id));
}

// --- Interchange Groups ---

export function listInterchangeGroups(): Promise<InterchangeGroup[]> {
  return db.select().from(interchangeGroups);
}

async function loadInterchangeGroup(id: string): Promise<InterchangeGroup> {
  const rows = await db
    .select()
    .from(interchangeGroups)
    .where(eq(interchangeGroups.id, id))
    .limit(1);
  if (!rows[0]) throw new ProductError("INTERCHANGE_GROUP_NOT_FOUND");
  return rows[0];
}

export async function createInterchangeGroup(input: {
  name: string;
  minQty?: number | null;
  preferredVariantId?: string | null;
}): Promise<InterchangeGroup> {
  if (input.preferredVariantId) await loadVariant(input.preferredVariantId);
  const id = ulid();
  await db.insert(interchangeGroups).values({
    id,
    name: input.name,
    minQty: input.minQty ?? null,
    preferredVariantId: input.preferredVariantId ?? null,
  });
  return loadInterchangeGroup(id);
}

export async function updateInterchangeGroup(
  id: string,
  patch: {
    name?: string;
    minQty?: number | null;
    preferredVariantId?: string | null;
  },
): Promise<InterchangeGroup> {
  await loadInterchangeGroup(id);
  if (patch.preferredVariantId) await loadVariant(patch.preferredVariantId);

  await db
    .update(interchangeGroups)
    .set({
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.minQty !== undefined && { minQty: patch.minQty }),
      ...(patch.preferredVariantId !== undefined && { preferredVariantId: patch.preferredVariantId }),
    })
    .where(eq(interchangeGroups.id, id));
  return loadInterchangeGroup(id);
}

export async function setInterchangeGroupArchived(id: string, archived: boolean): Promise<InterchangeGroup> {
  await loadInterchangeGroup(id);
  await db
    .update(interchangeGroups)
    .set({ archivedAt: archived ? new Date() : null })
    .where(eq(interchangeGroups.id, id));
  return loadInterchangeGroup(id);
}

export async function deleteInterchangeGroup(id: string): Promise<void> {
  await loadInterchangeGroup(id);
  await db.delete(interchangeGroups).where(eq(interchangeGroups.id, id));
}

export async function setVariantsInterchangeGroup(
  groupId: string | null,
  variantIds: string[],
): Promise<void> {
  if (groupId) await loadInterchangeGroup(groupId);
  if (!variantIds.length) return;
  await db
    .update(productVariants)
    .set({ interchangeGroupId: groupId })
    .where(inArray(productVariants.id, variantIds));
}

// --- Products & variants ---

export interface VariantInput {
  sku?: string;
  barcode?: string | null;
  label?: string | null;
  unit?: "piece" | "g" | "ml" | "mm";
  qtyDecimals?: number;
  priceMinor: number;
  costMinor?: number;
  sortOrder?: number;
  interchangeGroupId?: string | null;
  preferredLocationId?: string | null;
}

async function loadProductRow(id: string): Promise<Product> {
  const rows = await db.select().from(products).where(eq(products.id, id)).limit(1);
  if (!rows[0]) throw new ProductError("PRODUCT_NOT_FOUND");
  return rows[0];
}

async function variantsOf(productId: string): Promise<Variant[]> {
  return db
    .select()
    .from(productVariants)
    .where(eq(productVariants.productId, productId));
}

export async function getProduct(id: string): Promise<ProductWithVariants> {
  const product = await loadProductRow(id);
  return { ...product, variants: await variantsOf(id) };
}

/**
 * List products, optionally filtered by a free-text query (whitespace-split,
 * AND-ed LIKEs against `search_text`) and/or excluding archived rows.
 */
export async function listProducts(opts: {
  search?: string | null;
  includeArchived?: boolean;
} = {}): Promise<Product[]> {
  const filters = [];
  if (!opts.includeArchived) filters.push(isNull(products.archivedAt));

  for (const token of (opts.search ?? "").trim().toLowerCase().split(/\s+/)) {
    if (token) filters.push(like(products.searchText, `%${token}%`));
  }
  return db
    .select()
    .from(products)
    .where(filters.length ? and(...filters) : undefined);
}

function variantSearchFilters(search: string) {
  const filters = [];
  for (const token of search.trim().toLowerCase().split(/\s+/)) {
    if (token) {
      filters.push(
        or(
          like(productVariants.sku, `%${token}%`),
          like(productVariants.label, `%${token}%`),
          like(products.searchText, `%${token}%`)
        )
      );
    }
  }

  return filters;
}

export async function searchVariants(search: string, limitCount: number = 50): Promise<Variant[]> {
  return db
    .select(getTableColumns(productVariants))
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(and(isNull(products.archivedAt), ...variantSearchFilters(search)))
    .limit(limitCount);
}

export interface LocationVariantFilters {
  locationId?: string | null;
  search?: string | null;
  limit?: number | null;
  offset?: number | null;
}

export function locationVariantOptions(filters: LocationVariantFilters) {
  // A location's list includes all direct assignments, even for archived products.
  // The unscoped picker offers active products for new assignments.
  const scope = filters.locationId == null
    ? isNull(products.archivedAt)
    : eq(productVariants.preferredLocationId, filters.locationId);
  return db.select({
    id: productVariants.id,
    productName: products.name,
    label: productVariants.label,
    sku: productVariants.sku,
    preferredLocationId: productVariants.preferredLocationId,
  })
    .from(productVariants)
    .innerJoin(products, eq(productVariants.productId, products.id))
    .where(and(scope, ...variantSearchFilters(filters.search ?? "")))
    .orderBy(products.name, productVariants.sortOrder, productVariants.id)
    .limit(Math.max(0, Math.min(filters.limit ?? 50, 100)))
    .offset(Math.max(0, filters.offset ?? 0));
}

async function assertPreferredLocations(tx: Tx, ids: (string | null | undefined)[]) {
  const targets = [...new Set(ids.filter((id): id is string => id != null))];
  if (!targets.length) return;
  const rows = await tx.select({ id: locations.id })
    .from(locations)
    .where(and(inArray(locations.id, targets), isNull(locations.archivedAt)))
    .for("update");
  if (rows.length !== targets.length) {
    throw new ProductError("INVALID_INPUT", "Preferred location must be an active location");
  }
}

function buildVariantRow(productId: string, v: VariantInput) {
  assertNonNegative("priceMinor", v.priceMinor);
  assertNonNegative("costMinor", v.costMinor);
  return {
    id: ulid(),
    productId,
    sku: v.sku?.trim() || generateSku(),
    barcode: v.barcode ?? null,
    label: v.label ?? null,
    unit: v.unit ?? "piece",
    qtyDecimals: v.qtyDecimals ?? 0,
    priceMinor: v.priceMinor,
    costMinor: v.costMinor ?? 0,
    sortOrder: v.sortOrder ?? 0,
    interchangeGroupId: v.interchangeGroupId ?? null,
    preferredLocationId: v.preferredLocationId ?? null,
  };
}

export async function createProduct(input: {
  name: string;
  publicName?: string | null;
  description?: string | null;
  kind?: "physical" | "service" | "bundle" | "open_price";
  categoryId?: string | null;
  taxRateBps?: number;
  priceMode: "tax_inclusive" | "tax_exclusive";
  minQty?: number | null;
  minMarginBps?: number | null;
  costRatioBps?: number | null;
  primaryVendorId?: string | null;
  replenishMonitored?: boolean;
  variants: VariantInput[];
  createdByUserId: string;
}): Promise<ProductWithVariants> {
  const kind = input.kind ?? "physical";
  // Open-price products are sold by a guessed lump at the register, so their
  // single variant is just a placeholder — auto-create one if the caller
  // didn't bother supplying any.
  const variantInputs =
    kind === "open_price" && !input.variants?.length
      ? [{ priceMinor: 0 } satisfies VariantInput]
      : input.variants;
  if (!variantInputs?.length) throw new ProductError("NO_VARIANTS");
  if (input.categoryId) await loadCategory(input.categoryId);
  await assertVendorExists(input.primaryVendorId);
  assertNonNegative("taxRateBps", input.taxRateBps);
  assertNonNegative("costRatioBps", input.costRatioBps ?? undefined);

  const productId = ulid();
  const variantRows = variantInputs.map((v) => buildVariantRow(productId, v));

  try {
    await db.transaction(async (tx) => {
      await assertPreferredLocations(tx, variantRows.map(row => row.preferredLocationId));
      await tx.insert(products).values({
        id: productId,
        name: input.name,
        publicName: input.publicName ?? null,
        description: input.description ?? null,
        kind,
        categoryId: input.categoryId ?? null,
        taxRateBps: input.taxRateBps ?? 0,
        priceMode: input.priceMode,
        minQty: input.minQty ?? null,
        minMarginBps: input.minMarginBps ?? null,
        costRatioBps: input.costRatioBps ?? null,
        primaryVendorId: input.primaryVendorId ?? null,
        ...(input.replenishMonitored !== undefined && {
          replenishMonitored: input.replenishMonitored,
        }),
        createdByUserId: input.createdByUserId,
      });
      await tx.insert(productVariants).values(variantRows);
    });
  } catch (e) {
    throw translateDbError(e);
  }
  return getProduct(productId);
}

export async function updateProduct(
  id: string,
  patch: {
    name?: string;
    publicName?: string | null;
    description?: string | null;
    kind?: "physical" | "service" | "bundle" | "open_price" | "non_stock";
    categoryId?: string | null;
    taxRateBps?: number;
    priceMode?: "tax_inclusive" | "tax_exclusive";
    minQty?: number | null;
    minMarginBps?: number | null;
    costRatioBps?: number | null;
    primaryVendorId?: string | null;
    replenishMonitored?: boolean;
  },
): Promise<ProductWithVariants> {
  const existing = await loadProductRow(id);
  if (patch.categoryId) await loadCategory(patch.categoryId);
  if (patch.primaryVendorId) await assertVendorExists(patch.primaryVendorId);
  assertNonNegative("taxRateBps", patch.taxRateBps);

  if (patch.kind !== undefined && patch.kind !== existing.kind) {
    const variantIds = (
      await db
        .select({ id: productVariants.id })
        .from(productVariants)
        .where(eq(productVariants.productId, id))
    ).map((v) => v.id);
    if (existing.kind === "physical" && patch.kind === "bundle" && variantIds.length) {
      const stocked = await db
        .select({ id: stockLocations.id })
        .from(stockLocations)
        .where(and(inArray(stockLocations.variantId, variantIds), ne(stockLocations.qty, 0)))
        .limit(1);
      if (stocked.length) {
        throw new ProductError("INVALID_KIND_CHANGE", "cannot change a physical product to a bundle — clear stock first");
      }
    }
    if (existing.kind === "bundle" && patch.kind === "physical" && variantIds.length) {
      const components = await db
        .select({ id: bundleComponents.id })
        .from(bundleComponents)
        .where(inArray(bundleComponents.bundleVariantId, variantIds))
        .limit(1);
      if (components.length) {
        throw new ProductError("INVALID_KIND_CHANGE", "cannot change a bundle to a physical product — remove bundle components first");
      }
    }
    // non_stock products never hold stock; converting a stocked physical one
    // would orphan its stock rows (sales would silently stop decrementing).
    if (existing.kind === "physical" && patch.kind === "non_stock" && variantIds.length) {
      const stocked = await db
        .select({ id: stockLocations.id })
        .from(stockLocations)
        .where(and(inArray(stockLocations.variantId, variantIds), ne(stockLocations.qty, 0)))
        .limit(1);
      if (stocked.length) {
        throw new ProductError("INVALID_KIND_CHANGE", "cannot change a physical product to non_stock — clear stock first");
      }
    }
  }
  assertNonNegative("costRatioBps", patch.costRatioBps ?? undefined);

  await db
    .update(products)
    .set({
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.publicName !== undefined && { publicName: patch.publicName }),
      ...(patch.description !== undefined && { description: patch.description }),
      ...(patch.kind !== undefined && { kind: patch.kind }),
      ...(patch.categoryId !== undefined && { categoryId: patch.categoryId }),
      ...(patch.taxRateBps !== undefined && { taxRateBps: patch.taxRateBps }),
      ...(patch.priceMode !== undefined && { priceMode: patch.priceMode }),
      ...(patch.minQty !== undefined && { minQty: patch.minQty }),
      ...(patch.minMarginBps !== undefined && { minMarginBps: patch.minMarginBps }),
      ...(patch.costRatioBps !== undefined && { costRatioBps: patch.costRatioBps }),
      ...(patch.primaryVendorId !== undefined && {
        primaryVendorId: patch.primaryVendorId,
      }),
      ...(patch.replenishMonitored !== undefined && {
        replenishMonitored: patch.replenishMonitored,
      }),
    })
    .where(eq(products.id, id));
  return getProduct(id);
}

export async function setProductArchived(
  id: string,
  archived: boolean,
): Promise<ProductWithVariants> {
  await loadProductRow(id);
  await db
    .update(products)
    .set({ archivedAt: archived ? new Date() : null })
    .where(eq(products.id, id));
  return getProduct(id);
}

/** Hard delete (root-only at the resolver). Variants cascade. */
export async function hardDeleteProduct(id: string): Promise<void> {
  await loadProductRow(id);
  await db.delete(products).where(eq(products.id, id));
}

/**
 * Compact several products into one (`mergeProducts`).
 *
 * Moves every variant of each source product onto the target product, moves
 * their images too, then hard-deletes the emptied sources — one transaction.
 * Variant-keyed history (stock, movements, order/purchase/transfer lines,
 * vendor codes, customer prices, tiers) travels with the variant untouched;
 * `order_items.product_id` history is intentionally left pointing at the old
 * (now deleted → NULL) product since snapshots are the source of truth.
 *
 * Guards: target + sources must share `kind` and `priceMode`; `bundle` and
 * `open_price` kinds are rejected (component / placeholder semantics).
 */
export async function mergeProducts(
  targetId: string,
  sourceIds: string[],
  labels?: { variantId: string; label: string | null }[],
): Promise<ProductWithVariants> {
  const uniqueSources = [...new Set((sourceIds ?? []).filter(Boolean))].filter(
    (id) => id !== targetId,
  );
  if (!uniqueSources.length) {
    throw new ProductError("INVALID_INPUT", "no source products to merge");
  }

  const target = await loadProductRow(targetId);
  const sources: Product[] = [];
  for (const id of uniqueSources) {
    sources.push(await loadProductRow(id));
  }

  if (target.kind === "bundle" || target.kind === "open_price") {
    throw new ProductError(
      "INVALID_INPUT",
      `cannot merge into a ${target.kind} product`,
    );
  }
  for (const s of sources) {
    if (s.kind === "bundle" || s.kind === "open_price") {
      throw new ProductError(
        "INVALID_INPUT",
        `cannot merge a ${s.kind} product (${s.name})`,
      );
    }
    if (s.kind !== target.kind) {
      throw new ProductError(
        "INVALID_INPUT",
        `kind mismatch: ${s.name} is ${s.kind}, target is ${target.kind}`,
      );
    }
    if (s.priceMode !== target.priceMode) {
      throw new ProductError(
        "INVALID_INPUT",
        `price mode mismatch: ${s.name} is ${s.priceMode}, target is ${target.priceMode}`,
      );
    }
  }

  // Validate label overrides belong to one of the source products.
  const labelMap = new Map<string, string | null>();
  if (labels?.length) {
    const owned = new Set(
      (
        await db
          .select({ id: productVariants.id })
          .from(productVariants)
          .where(inArray(productVariants.productId, uniqueSources))
      ).map((v) => v.id),
    );
    for (const l of labels) {
      if (!owned.has(l.variantId)) {
        throw new ProductError("INVALID_INPUT", "label variant is not in a source product");
      }
      labelMap.set(l.variantId, l.label?.trim() || null);
    }
  }

  await db.transaction(async (tx) => {
    const targetVariants = await tx
      .select({ sortOrder: productVariants.sortOrder })
      .from(productVariants)
      .where(eq(productVariants.productId, targetId));
    let variantCursor = targetVariants.reduce((m, v) => Math.max(m, v.sortOrder), 0);

    const targetImages = await tx
      .select({ sortOrder: productImages.sortOrder })
      .from(productImages)
      .where(eq(productImages.productId, targetId));
    let imageCursor = targetImages.reduce((m, v) => Math.max(m, v.sortOrder), 0);

    for (const sourceId of uniqueSources) {
      const rows = await tx
        .select()
        .from(productVariants)
        .where(eq(productVariants.productId, sourceId));
      // Preserve the source's variant order while appending after the target.
      rows.sort((a, b) => a.sortOrder - b.sortOrder);
      for (const v of rows) {
        const patch: { productId: string; sortOrder: number; label?: string | null } = {
          productId: targetId,
          sortOrder: ++variantCursor,
        };
        if (labelMap.has(v.id)) patch.label = labelMap.get(v.id) ?? null;
        await tx
          .update(productVariants)
          .set(patch)
          .where(eq(productVariants.id, v.id));
      }

      const images = await tx
        .select()
        .from(productImages)
        .where(eq(productImages.productId, sourceId));
      images.sort((a, b) => a.sortOrder - b.sortOrder);
      for (const img of images) {
        await tx
          .update(productImages)
          .set({ productId: targetId, sortOrder: ++imageCursor })
          .where(eq(productImages.id, img.id));
      }

      // Emptied of variants + images: alerts cascade, variant-keyed rows
      // (stock, movements, order/purchase lines) already follow the variant.
      await tx.delete(products).where(eq(products.id, sourceId));
    }
  });

  return getProduct(targetId);
}

/**
 * Move selected variants from one or more source products onto an existing
 * target product (`moveVariants`).
 *
 * Preserves variant IDs, SKUs, barcodes, stock, movements, order/purchase/RFQ/
 * requisition history, vendor codes, price tiers, and interchange links.
 * Every source product must keep at least one variant (`LAST_VARIANT`).
 */
export async function moveVariants(
  targetId: string,
  variantIds: string[],
  labels?: { variantId: string; label: string | null }[],
): Promise<ProductWithVariants> {
  const uniqueVariantIds = [...new Set((variantIds ?? []).filter(Boolean))];
  if (!uniqueVariantIds.length) {
    throw new ProductError("INVALID_INPUT", "no variants to move");
  }

  const target = await loadProductRow(targetId);
  if (target.kind === "bundle" || target.kind === "open_price") {
    throw new ProductError("INVALID_INPUT", `cannot move variants into a ${target.kind} product`);
  }

  const labelMap = new Map<string, string | null>();
  if (labels?.length) {
    const allowed = new Set(uniqueVariantIds);
    for (const l of labels) {
      if (!allowed.has(l.variantId)) {
        throw new ProductError("INVALID_INPUT", "label variant is not in variantIds");
      }
      labelMap.set(l.variantId, l.label?.trim() || null);
    }
  }

  const initialRows = await db
    .select()
    .from(productVariants)
    .where(inArray(productVariants.id, uniqueVariantIds));
  if (initialRows.length !== uniqueVariantIds.length) {
    throw new ProductError("VARIANT_NOT_FOUND");
  }
  for (const v of initialRows) {
    if (v.productId === targetId) {
      throw new ProductError("INVALID_INPUT", "variant already belongs to target product");
    }
  }

  const sourceIds = [...new Set(initialRows.map((v) => v.productId))];
  for (const sid of sourceIds) {
    const s = await loadProductRow(sid);
    if (s.kind === "bundle" || s.kind === "open_price") {
      throw new ProductError("INVALID_INPUT", `cannot move variants from a ${s.kind} product (${s.name})`);
    }
    if (s.kind !== target.kind) {
      throw new ProductError("INVALID_INPUT", `kind mismatch: ${s.name} is ${s.kind}, target is ${target.kind}`);
    }
    if (s.priceMode !== target.priceMode) {
      throw new ProductError("INVALID_INPUT", `price mode mismatch: ${s.name} is ${s.priceMode}, target is ${target.priceMode}`);
    }
  }

  await db.transaction(async (tx) => {
    const affectedProductIds = [targetId, ...sourceIds];
    const locked = await tx
      .select()
      .from(productVariants)
      .where(inArray(productVariants.productId, affectedProductIds))
      .for("update");

    const lockedById = new Map(locked.map((v) => [v.id, v]));
    const moveSet = new Set(uniqueVariantIds);
    const toMove: Variant[] = [];
    for (const vid of uniqueVariantIds) {
      const v = lockedById.get(vid);
      if (!v) throw new ProductError("VARIANT_NOT_FOUND");
      if (v.productId === targetId) {
        throw new ProductError("INVALID_INPUT", "variant already belongs to target product");
      }
      toMove.push(v);
    }

    // Ensure every source product keeps at least one remaining variant.
    const countsBySource = new Map<string, number>();
    for (const v of locked) {
      if (v.productId !== targetId && !moveSet.has(v.id)) {
        countsBySource.set(v.productId, (countsBySource.get(v.productId) ?? 0) + 1);
      }
    }
    for (const sid of sourceIds) {
      if ((countsBySource.get(sid) ?? 0) < 1) {
        throw new ProductError(
          "LAST_VARIANT",
          "cannot move the last variant out of a product — use mergeProducts instead",
        );
      }
    }

    let variantCursor = locked
      .filter((v) => v.productId === targetId)
      .reduce((m, v) => Math.max(m, v.sortOrder), 0);

    toMove.sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
    for (const v of toMove) {
      const patch: { productId: string; sortOrder: number; label?: string | null } = {
        productId: targetId,
        sortOrder: ++variantCursor,
      };
      if (labelMap.has(v.id)) patch.label = labelMap.get(v.id) ?? null;
      await tx.update(productVariants).set(patch).where(eq(productVariants.id, v.id));
    }
  });

  return getProduct(targetId);
}

/**
 * Split selected variants off a source product into a brand-new sibling product
 * (`splitProduct`) that inherits category, tax, vendor, and pricing settings.
 *
 * Preserves variant IDs, stock, movements, and purchasing/sales history.
 * Source product must retain at least one variant (`LAST_VARIANT`).
 */
export async function splitProduct(input: {
  sourceId: string;
  name: string;
  publicName?: string | null;
  variantIds: string[];
  labels?: { variantId: string; label: string | null }[];
  createdByUserId: string;
}): Promise<ProductWithVariants> {
  const name = input.name?.trim();
  if (!name) throw new ProductError("INVALID_INPUT", "name is required");

  const uniqueVariantIds = [...new Set((input.variantIds ?? []).filter(Boolean))];
  if (!uniqueVariantIds.length) {
    throw new ProductError("INVALID_INPUT", "no variants to split");
  }

  const source = await loadProductRow(input.sourceId);
  if (source.kind === "bundle" || source.kind === "open_price") {
    throw new ProductError("INVALID_INPUT", `cannot split a ${source.kind} product`);
  }

  const labelMap = new Map<string, string | null>();
  if (input.labels?.length) {
    const allowed = new Set(uniqueVariantIds);
    for (const l of input.labels) {
      if (!allowed.has(l.variantId)) {
        throw new ProductError("INVALID_INPUT", "label variant is not in variantIds");
      }
      labelMap.set(l.variantId, l.label?.trim() || null);
    }
  }

  const newProductId = ulid();

  await db.transaction(async (tx) => {
    const sourceVariants = await tx
      .select()
      .from(productVariants)
      .where(eq(productVariants.productId, input.sourceId))
      .for("update");

    const sourceById = new Map(sourceVariants.map((v) => [v.id, v]));
    const toMove: Variant[] = [];
    for (const vid of uniqueVariantIds) {
      const v = sourceById.get(vid);
      if (!v) {
        const existsElsewhere = await tx
          .select({ id: productVariants.id })
          .from(productVariants)
          .where(eq(productVariants.id, vid))
          .limit(1);
        if (!existsElsewhere[0]) throw new ProductError("VARIANT_NOT_FOUND");
        throw new ProductError("INVALID_INPUT", "variant does not belong to source product");
      }
      toMove.push(v);
    }

    if (sourceVariants.length - toMove.length < 1) {
      throw new ProductError(
        "LAST_VARIANT",
        "cannot split all variants out of a product — rename it instead",
      );
    }

    await tx.insert(products).values({
      id: newProductId,
      name,
      publicName: input.publicName?.trim() || null,
      description: source.description,
      kind: source.kind,
      categoryId: source.categoryId,
      taxRateBps: source.taxRateBps,
      priceMode: source.priceMode,
      minQty: source.minQty,
      minMarginBps: source.minMarginBps,
      costRatioBps: source.costRatioBps,
      primaryVendorId: source.primaryVendorId,
      replenishMonitored: source.replenishMonitored,
      createdByUserId: input.createdByUserId,
    });

    toMove.sort((a, b) => a.sortOrder - b.sortOrder || a.id.localeCompare(b.id));
    for (let i = 0; i < toMove.length; i++) {
      const v = toMove[i]!;
      const patch: { productId: string; sortOrder: number; label?: string | null } = {
        productId: newProductId,
        sortOrder: i,
      };
      if (labelMap.has(v.id)) patch.label = labelMap.get(v.id) ?? null;
      await tx.update(productVariants).set(patch).where(eq(productVariants.id, v.id));
    }
  });

  return getProduct(newProductId);
}

export async function addVariant(
  productId: string,
  input: VariantInput,
): Promise<Variant> {
  await loadProductRow(productId);
  const row = buildVariantRow(productId, input);
  try {
    await db.transaction(async (tx) => {
      await assertPreferredLocations(tx, [row.preferredLocationId]);
      await tx.insert(productVariants).values(row);
    });
  } catch (e) {
    throw translateDbError(e);
  }
  return loadVariant(row.id);
}

/** Fetch a single variant by id; VARIANT_NOT_FOUND when missing. */
export async function getVariant(id: string): Promise<Variant> {
  return loadVariant(id);
}

async function loadVariant(id: string): Promise<Variant> {
  const rows = await db
    .select()
    .from(productVariants)
    .where(eq(productVariants.id, id))
    .limit(1);
  if (!rows[0]) throw new ProductError("VARIANT_NOT_FOUND");
  return rows[0];
}

export async function updateVariant(
  id: string,
  patch: {
    sku?: string;
    barcode?: string | null;
    label?: string | null;
    unit?: "piece" | "g" | "ml" | "mm";
    qtyDecimals?: number;
    priceMinor?: number;
    costMinor?: number;
    sortOrder?: number;
    interchangeGroupId?: string | null;
    preferredLocationId?: string | null;
  },
): Promise<Variant> {
  assertNonNegative("priceMinor", patch.priceMinor);
  assertNonNegative("costMinor", patch.costMinor);
  if (Object.values(patch).every(value => value === undefined)) return loadVariant(id);

  try {
    await db.transaction(async (tx) => {
      const [current] = await tx.select({ preferredLocationId: productVariants.preferredLocationId })
        .from(productVariants).where(eq(productVariants.id, id)).for("update");
      if (!current) throw new ProductError("VARIANT_NOT_FOUND");
      if (patch.preferredLocationId !== current.preferredLocationId) {
        await assertPreferredLocations(tx, [patch.preferredLocationId]);
      }
      await tx.update(productVariants).set({
        sku: patch.sku,
        barcode: patch.barcode,
        label: patch.label,
        unit: patch.unit,
        qtyDecimals: patch.qtyDecimals,
        priceMinor: patch.priceMinor,
        costMinor: patch.costMinor,
        sortOrder: patch.sortOrder,
        interchangeGroupId: patch.interchangeGroupId,
        preferredLocationId: patch.preferredLocationId,
      }).where(eq(productVariants.id, id));
    });
  } catch (e) {
    throw translateDbError(e);
  }
  return loadVariant(id);
}

/** Delete a variant. A product must keep at least one variant. */
export async function deleteVariant(id: string): Promise<void> {
  const variant = await loadVariant(id);
  const siblings = await variantsOf(variant.productId);
  if (siblings.length <= 1) throw new ProductError("LAST_VARIANT");
  await db.delete(productVariants).where(eq(productVariants.id, id));
}

// --- Price tiers ---

type PriceTier = typeof productPriceTiers.$inferSelect;

export async function getPriceTiers(variantId: string): Promise<PriceTier[]> {
  await loadVariant(variantId);
  return db
    .select()
    .from(productPriceTiers)
    .where(eq(productPriceTiers.variantId, variantId));
}

/** Replace a variant's qty-break price tiers wholesale. */
export async function setPriceTiers(
  variantId: string,
  tiers: { minQty: number; priceMinor: number }[],
): Promise<PriceTier[]> {
  await loadVariant(variantId);
  for (const t of tiers) {
    if (t.minQty <= 0) throw new ProductError("INVALID_INPUT", "tier minQty must be positive");
    assertNonNegative("tier priceMinor", t.priceMinor);
  }

  await db.transaction(async (tx) => {
    await tx.delete(productPriceTiers).where(eq(productPriceTiers.variantId, variantId));
    if (tiers.length) {
      await tx
        .insert(productPriceTiers)
        .values(tiers.map((t) => ({ id: ulid(), variantId, ...t })));
    }
  });
  return getPriceTiers(variantId);
}

// --- Bundles ---

type BundleComponent = typeof bundleComponents.$inferSelect;

/** The component rows of a bundle variant. */
export async function getBundleComponents(
  bundleVariantId: string,
): Promise<BundleComponent[]> {
  await loadVariant(bundleVariantId);
  return db
    .select()
    .from(bundleComponents)
    .where(eq(bundleComponents.bundleVariantId, bundleVariantId));
}

/**
 * Replace a bundle's components wholesale. The target variant's product must
 * be `kind = 'bundle'`; components must exist, carry a positive qty, be
 * distinct, and not themselves be bundles (no nesting).
 */
export async function setBundleComponents(
  bundleVariantId: string,
  components: { componentVariantId: string; qty: number }[],
): Promise<BundleComponent[]> {
  const bundleVariant = await loadVariant(bundleVariantId);
  const bundleProduct = await loadProductRow(bundleVariant.productId);
  if (bundleProduct.kind !== "bundle") {
    throw new ProductError("NOT_A_BUNDLE", "product is not a bundle");
  }

  const seen = new Set<string>();
  for (const c of components) {
    if (!Number.isInteger(c.qty) || c.qty <= 0) {
      throw new ProductError("INVALID_INPUT", "component qty must be a positive integer");
    }
    if (c.componentVariantId === bundleVariantId) {
      throw new ProductError("INVALID_INPUT", "a bundle cannot contain itself");
    }
    if (seen.has(c.componentVariantId)) {
      throw new ProductError("INVALID_INPUT", "duplicate component variant");
    }
    seen.add(c.componentVariantId);

    const compVariant = await loadVariant(c.componentVariantId);
    const compProduct = await loadProductRow(compVariant.productId);
    if (compProduct.kind === "bundle") {
      throw new ProductError("BUNDLE_NESTING", "a bundle component cannot itself be a bundle");
    }
  }

  await db.transaction(async (tx) => {
    await tx
      .delete(bundleComponents)
      .where(eq(bundleComponents.bundleVariantId, bundleVariantId));
    if (components.length) {
      await tx.insert(bundleComponents).values(
        components.map((c) => ({
          id: ulid(),
          bundleVariantId,
          componentVariantId: c.componentVariantId,
          qty: c.qty,
        })),
      );
    }
  });
  return getBundleComponents(bundleVariantId);
}

/** Map a MySQL duplicate-key error on `sku` to a ProductError. */
function translateDbError(e: unknown): Error {
  const msg = e instanceof Error ? e.message : String(e);
  if (/duplicate/i.test(msg) && /sku/i.test(msg)) {
    return new ProductError("SKU_TAKEN");
  }
  return e instanceof Error ? e : new Error(msg);
}
