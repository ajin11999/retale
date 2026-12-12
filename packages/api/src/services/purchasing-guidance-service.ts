import { and, desc, eq, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { ulid } from "ulid";
import { db } from "../lib/db.ts";
import { products, productVariants } from "../db/schema/products.ts";
import { purchasingGuidance as guidance, purchasingGuidanceVariants as targets } from "../db/schema/purchasing-guidance.ts";
import { vendors } from "../db/schema/vendors.ts";

type Guidance = typeof guidance.$inferSelect;
type Target = typeof targets.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type GuidanceInput = {
  productId: string;
  variantIds?: string[] | null;
  vendorId?: string | null;
  status: Guidance["status"];
  sourceType: Guidance["sourceType"];
  source: string;
  reportedOn: string;
  notes?: string | null;
  replacesId?: string | null;
};

export class GuidanceError extends Error {
  constructor(public code: "INVALID_INPUT" | "NOT_FOUND" | "CONFLICT", message: string) {
    super(message);
  }
}

async function withTargets(rows: Guidance[], executor: typeof db | Transaction = db) {
  if (!rows.length) return [];
  const byGuidance = new Map<string, Target[]>();
  const targetRows = await executor.select().from(targets)
    .where(inArray(targets.guidanceId, rows.map(row => row.id))).orderBy(targets.id);
  for (const target of targetRows) {
    const items = byGuidance.get(target.guidanceId) ?? [];
    items.push(target);
    byGuidance.set(target.guidanceId, items);
  }
  return rows.map(row => ({ ...row, variants: byGuidance.get(row.id) ?? [] }));
}

export async function forProduct(productId: string, includeRetired: boolean) {
  // A variant-specific record follows that variant when a product is merged.
  const moved = db.select({ id: targets.guidanceId }).from(targets)
    .innerJoin(productVariants, eq(productVariants.id, targets.variantId))
    .where(eq(productVariants.productId, productId));
  return withTargets(await db.select().from(guidance).where(and(
    or(eq(guidance.productId, productId), inArray(guidance.id, moved)),
    includeRetired ? undefined : isNull(guidance.retiredAt),
  )).orderBy(desc(guidance.reportedOn), desc(guidance.id)));
}

export async function forVendor(vendorId: string) {
  return withTargets(await db.select().from(guidance)
    .where(and(eq(guidance.vendorId, vendorId), isNull(guidance.retiredAt)))
    .orderBy(desc(guidance.reportedOn), desc(guidance.id)));
}

export async function forVariants(variantIds: string[], vendorId?: string | null) {
  const ids = [...new Set(variantIds)];
  if (!ids.length) return [];
  if (ids.length > 250) throw new GuidanceError("INVALID_INPUT", "Look up at most 250 variants at a time.");
  const candidates = await db.select({ id: productVariants.id, productId: productVariants.productId })
    .from(productVariants).where(inArray(productVariants.id, ids));
  if (!candidates.length) return [];
  const productsByVariant = new Map(candidates.map(row => [row.id, row.productId]));
  const linked = db.select({ id: targets.guidanceId }).from(targets).where(inArray(targets.variantId, ids));
  // A deleted supplier leaves its saved name. It must never become an all-supplier warning.
  const vendorScope = or(isNull(guidance.vendorName), vendorId
    ? eq(guidance.vendorId, vendorId) : isNotNull(guidance.vendorId));
  const records = await withTargets(await db.select().from(guidance).where(and(
    isNull(guidance.retiredAt),
    vendorScope,
    or(
      and(eq(guidance.scope, "product"), inArray(guidance.productId, [...new Set(productsByVariant.values())])),
      inArray(guidance.id, linked),
    ),
  )).orderBy(desc(guidance.reportedOn), desc(guidance.id)));
  return records.map(record => ({
    guidance: record,
    variantIds: record.scope === "product"
      ? candidates.filter(row => row.productId === record.productId).map(row => row.id)
      : record.variants.flatMap(row => row.variantId && productsByVariant.has(row.variantId) ? [row.variantId] : []),
  })).filter(match => match.variantIds.length > 0);
}

export async function save(input: GuidanceInput, userId: string) {
  const { productId, vendorId = null, status, sourceType, reportedOn, replacesId = null } = input;
  const variantIds = [...new Set(input.variantIds ?? [])];
  const source = input.source.trim();
  const notes = input.notes?.trim() || null;
  if (!source || source.length > 300 || (notes?.length ?? 0) > 3000 || variantIds.length > 250) {
    throw new GuidanceError("INVALID_INPUT", "Enter a source of up to 300 characters, notes of up to 3,000, and at most 250 variants.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(reportedOn) || !Number.isFinite(Date.parse(reportedOn)) ||
      new Date(reportedOn).toISOString().slice(0, 10) !== reportedOn || reportedOn.startsWith("0000")) {
    throw new GuidanceError("INVALID_INPUT", "Enter a valid report date as YYYY-MM-DD.");
  }
  if (sourceType === "supplier_report" && !vendorId) {
    throw new GuidanceError("INVALID_INPUT", "Select the supplier who made this report.");
  }
  if (status === "discontinued" && !vendorId && sourceType !== "manufacturer_notice") {
    throw new GuidanceError("INVALID_INPUT", "An all-supplier discontinuation requires manufacturer evidence.");
  }
  return db.transaction(async tx => {
    if (replacesId) await retireInTransaction(tx, replacesId, userId, true);
    const [product] = await tx.select({ name: products.name }).from(products)
      .where(eq(products.id, productId)).for("update");
    if (!product) throw new GuidanceError("NOT_FOUND", "Product was not found.");
    const [vendor] = vendorId ? await tx.select({ name: vendors.name }).from(vendors)
      .where(and(eq(vendors.id, vendorId), eq(vendors.kind, "supplier"))).for("update") : [];
    if (vendorId && !vendor) throw new GuidanceError("NOT_FOUND", "Supplier was not found.");
    const variants = variantIds.length ? await tx.select({
      variantId: productVariants.id, sku: productVariants.sku, label: productVariants.label,
    }).from(productVariants)
      .where(and(inArray(productVariants.id, variantIds), eq(productVariants.productId, productId))).for("update") : [];
    if (variants.length !== variantIds.length) {
      throw new GuidanceError("INVALID_INPUT", "All selected variants must belong to the affected product.");
    }
    const id = ulid();
    await tx.insert(guidance).values({
      id, scope: variants.length ? "variants" : "product", productId, productName: product.name,
      vendorId, vendorName: vendor?.name ?? null, status, sourceType, source, reportedOn, notes,
      supersedesId: replacesId, createdByUserId: userId,
    });
    if (variants.length) await tx.insert(targets).values(variants.map(variant => ({ ...variant, guidanceId: id })));
    const rows = await tx.select().from(guidance).where(eq(guidance.id, id));
    return (await withTargets(rows, tx))[0]!;
  });
}

async function retireInTransaction(tx: Transaction, id: string, userId: string, replacing: boolean) {
  const [row] = await tx.select().from(guidance).where(eq(guidance.id, id)).for("update");
  if (!row) throw new GuidanceError("NOT_FOUND", "Purchasing guidance was not found.");
  if (row.retiredAt) {
    if (replacing) throw new GuidanceError("CONFLICT", "This guidance was already retired. Reload its current history.");
    return;
  }
  await tx.update(guidance).set({ retiredAt: new Date(), retiredByUserId: userId }).where(eq(guidance.id, id));
}

export function retire(id: string, userId: string) {
  return db.transaction(tx => retireInTransaction(tx, id, userId, false));
}
