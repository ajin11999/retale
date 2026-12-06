import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { pointsOfSale } from "../db/schema/pos.ts";
import { productImages, productVariants, products } from "../db/schema/products.ts";
import { quickPickGroups, quickPickItems, type QuickPickSection } from "../db/schema/quick-picker.ts";
import { db } from "../lib/db.ts";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Group = typeof quickPickGroups.$inferSelect;
type Item = typeof quickPickItems.$inferSelect;

export type QuickPickItemInput = Pick<Item, "variantId" | "displayStyle" | "badgeTone"> &
  Partial<Pick<Item, "badgeText" | "tileLabel">>;
export type QuickPickGroupInput = Pick<Group, "key" | "labelEn" | "labelId" | "enabled"> & {
  sections?: QuickPickSection[] | null;
  items: QuickPickItemInput[];
};

export const MAX_QUICK_PICK_VARIANTS = 80;
const validKey = (key: string) => key.length <= 64 && /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(key);

const DEFAULT_LABELS = {
  top_daily: ["Top Daily", "Terlaris"],
  fasteners: ["Fasteners", "Baut"],
  bearings: ["Bearings", "Laher"],
  lubricants: ["Lubricants", "Oli"],
  brake_pads: ["Brake Pads", "Kampas"],
  electrical: ["Plugs & Electrical", "Busi & Kelistrikan"],
} as const;

export class QuickPickerError extends Error {
  constructor(
    public code: "POS_NOT_FOUND" | "QUICK_PICK_CONFLICT" | "INVALID_QUICK_PICK",
    message: string,
  ) {
    super(message);
  }
}

const thumbnailUrl = sql<string | null>`(
  select ${productImages.thumbnailUrl}
  from ${productImages}
  where ${productImages.productId} = ${products.id}
  order by ${productImages.sortOrder}, ${productImages.id}
  limit 1
)`;

const variantFields = {
  id: productVariants.id,
  productId: products.id,
  productName: products.name,
  sku: productVariants.sku,
  label: productVariants.label,
  priceMinor: productVariants.priceMinor,
  thumbnailUrl,
};

function isEligible(variant: { archivedAt: Date | null; kind: string; unit: string }): boolean {
  return variant.archivedAt === null && variant.kind === "physical" && variant.unit === "piece";
}

export function listQuickPickerRegisters() {
  return db.select({ id: pointsOfSale.id, name: pointsOfSale.name, code: pointsOfSale.code })
    .from(pointsOfSale)
    .where(isNull(pointsOfSale.archivedAt))
    .orderBy(pointsOfSale.code, pointsOfSale.id);
}

export async function searchQuickPickerVariants(search: string) {
  const term = search.trim().slice(0, 120).toLowerCase();
  if (!term) return [];

  const matches = term.split(/\s+/).map((token) => sql`(
    locate(${token}, lower(${productVariants.sku})) > 0
    or locate(${token}, lower(${productVariants.barcode})) > 0
    or locate(${token}, lower(${productVariants.label})) > 0
    or locate(${token}, ${products.searchText}) > 0
  )`);

  return db.select(variantFields)
    .from(productVariants)
    .innerJoin(products, eq(products.id, productVariants.productId))
    .where(and(
      isNull(products.archivedAt),
      eq(products.kind, "physical"),
      eq(productVariants.unit, "piece"),
      ...matches,
    ))
    .orderBy(
      sql`case when lower(${productVariants.sku}) = ${term} then 0
        when lower(${productVariants.barcode}) = ${term} then 1 else 2 end`,
      products.name, productVariants.sku, productVariants.id,
    )
    .limit(30);
}

async function readConfig(posId: string, exec: typeof db | Tx) {
  // Read the revision and its groups/items in one statement to get a consistent snapshot.
  const rows = await exec.select({
    revision: pointsOfSale.quickPickRevision,
    group: {
      key: quickPickGroups.key,
      labelEn: quickPickGroups.labelEn,
      labelId: quickPickGroups.labelId,
      enabled: quickPickGroups.enabled,
      sections: quickPickGroups.sections,
    },
    item: {
      variantId: quickPickItems.variantId,
      displayStyle: quickPickItems.displayStyle,
      badgeText: quickPickItems.badgeText,
      badgeTone: quickPickItems.badgeTone,
      tileLabel: quickPickItems.tileLabel,
    },
    variant: variantFields,
    archivedAt: products.archivedAt,
    kind: products.kind,
    unit: productVariants.unit,
  })
    .from(pointsOfSale)
    .leftJoin(quickPickGroups, eq(quickPickGroups.posId, pointsOfSale.id))
    .leftJoin(quickPickItems, and(
      eq(quickPickItems.posId, quickPickGroups.posId),
      eq(quickPickItems.groupKey, quickPickGroups.key),
    ))
    .leftJoin(productVariants, eq(productVariants.id, quickPickItems.variantId))
    .leftJoin(products, eq(products.id, productVariants.productId))
    .where(and(eq(pointsOfSale.id, posId), isNull(pointsOfSale.archivedAt)))
    .orderBy(quickPickGroups.sortOrder, quickPickGroups.key, quickPickItems.sortOrder, quickPickItems.variantId);

  const first = rows[0];
  if (!first) throw new QuickPickerError("POS_NOT_FOUND", "Active register not found.");

  type Row = (typeof rows)[number];
  type ConfigItem = NonNullable<Row["item"]> & {
    variant: NonNullable<Row["variant"]>;
    eligible: boolean;
  };
  const groups = new Map<string, NonNullable<Row["group"]> & { items: ConfigItem[] }>();

  for (const { group, item, variant, archivedAt, kind, unit } of rows) {
    if (!group) continue;
    let configGroup = groups.get(group.key);
    if (!configGroup) {
      configGroup = { ...group, items: [] };
      groups.set(group.key, configGroup);
    }
    if (item && variant && kind && unit) {
      configGroup.items.push({ ...item, variant, eligible: isEligible({ archivedAt, kind, unit }) });
    }
  }

  // Offer starter lists only until the register saves its first layout.
  if (first.revision === 0 && groups.size === 0) {
    for (const [key, [labelEn, labelId]] of Object.entries(DEFAULT_LABELS)) {
      groups.set(key, { key, labelEn, labelId, enabled: true, sections: [], items: [] });
    }
  }

  return {
    posId,
    revision: first.revision,
    maxVariants: MAX_QUICK_PICK_VARIANTS,
    groups: [...groups.values()].map((group) => ({ ...group, sections: sectionsForItems(group.sections ?? [], group.items) })),
  };
}

function sectionsForItems(sections: QuickPickSection[], items: Pick<Item, "variantId">[]) {
  const ids = new Set(items.map((item) => item.variantId));
  return sections.map((section) => ({
    ...section,
    variantIds: section.variantIds.filter((id) => ids.has(id)),
  }));
}

export function getQuickPicker(posId: string) {
  return readConfig(posId, db);
}

export async function getPosQuickPicker(posId: string) {
  const config = await getQuickPicker(posId);
  return {
    ...config,
    groups: config.groups.filter((group) => group.enabled).map((group) => {
      const items = group.items.filter((item) => item.eligible);
      const sections = sectionsForItems(group.sections, items).filter((section) => section.variantIds.length);
      return { ...group, items, sections };
    }),
  };
}

function normalizeText(value: string | null | undefined, field: string, max: number) {
  const text = value?.trim() || null;
  if (text && [...text].length > max) {
    throw new QuickPickerError("INVALID_QUICK_PICK", `${field} must be at most ${max} characters.`);
  }
  return text;
}

function validateSections(sections: QuickPickSection[], variants: Set<string>) {
  if (sections.length > MAX_QUICK_PICK_VARIANTS) {
    throw new QuickPickerError("INVALID_QUICK_PICK", `A tab can contain at most ${MAX_QUICK_PICK_VARIANTS} sections.`);
  }
  const keys = new Set<string>();
  const assigned = new Set<string>();
  return sections.map((section) => {
    if (!validKey(section.key) || keys.has(section.key)) {
      throw new QuickPickerError("INVALID_QUICK_PICK", "Section keys must be valid and unique within a tab.");
    }
    keys.add(section.key);
    const label = normalizeText(section.label, "Section name", 60);
    if (!label) throw new QuickPickerError("INVALID_QUICK_PICK", "Section names are required.");
    for (const id of section.variantIds) {
      if (!variants.has(id) || assigned.has(id)) {
        throw new QuickPickerError("INVALID_QUICK_PICK", "A section must reference SKUs in its tab, each at most once.");
      }
      assigned.add(id);
    }
    return { ...section, label };
  });
}

export async function saveQuickPicker(posId: string, expectedRevision: number, groups: QuickPickGroupInput[]) {
  const keys = new Set<string>();
  const variantIds = new Set<string>();
  const groupRows: (typeof quickPickGroups.$inferInsert)[] = [];
  const itemRows: (typeof quickPickItems.$inferInsert)[] = [];
  for (const [sortOrder, group] of groups.entries()) {
    if (!validKey(group.key)) {
      throw new QuickPickerError("INVALID_QUICK_PICK", "Invalid Quick Picker list key.");
    }
    if (keys.has(group.key)) {
      throw new QuickPickerError("INVALID_QUICK_PICK", "Include each Quick Picker list once.");
    }
    keys.add(group.key);
    const labelEn = normalizeText(group.labelEn, "English tab name", 60);
    const labelId = normalizeText(group.labelId, "Indonesian tab name", 60);
    if (!labelEn || !labelId) throw new QuickPickerError("INVALID_QUICK_PICK", "Tab names are required.");
    if (group.items.length > MAX_QUICK_PICK_VARIANTS) {
      throw new QuickPickerError("INVALID_QUICK_PICK", `A tab can contain at most ${MAX_QUICK_PICK_VARIANTS} SKUs.`);
    }
    const inGroup = new Set<string>();
    for (const [itemOrder, item] of group.items.entries()) {
      if (inGroup.has(item.variantId)) {
        throw new QuickPickerError("INVALID_QUICK_PICK", "A SKU can appear only once per tab.");
      }
      inGroup.add(item.variantId);
      variantIds.add(item.variantId);
      itemRows.push({
        posId, groupKey: group.key, sortOrder: itemOrder,
        variantId: item.variantId, displayStyle: item.displayStyle, badgeTone: item.badgeTone,
        badgeText: normalizeText(item.badgeText, "Badge text", 48),
        tileLabel: normalizeText(item.tileLabel, "Tile label", 80),
      });
    }
    const sections = group.sections == null ? undefined : validateSections(group.sections, inGroup);
    groupRows.push({ posId, key: group.key, labelEn, labelId, sortOrder, enabled: group.enabled, sections });
  }
  if (variantIds.size > MAX_QUICK_PICK_VARIANTS) {
    throw new QuickPickerError("INVALID_QUICK_PICK", `A register can contain at most ${MAX_QUICK_PICK_VARIANTS} distinct SKUs.`);
  }

  return db.transaction(async (tx) => {
    const [pos] = await tx.select({
      revision: pointsOfSale.quickPickRevision,
      archivedAt: pointsOfSale.archivedAt,
    }).from(pointsOfSale).where(eq(pointsOfSale.id, posId)).for("update");

    if (!pos || pos.archivedAt) throw new QuickPickerError("POS_NOT_FOUND", "Active register not found.");
    if (pos.revision !== expectedRevision) {
      throw new QuickPickerError("QUICK_PICK_CONFLICT", "This layout was updated by another editor.");
    }

    if (itemRows.length) {
      const variants = await tx.select({
        id: productVariants.id,
        sku: productVariants.sku,
        archivedAt: products.archivedAt,
        kind: products.kind,
        unit: productVariants.unit,
      }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId))
        .where(inArray(productVariants.id, [...variantIds]));
      const byId = new Map(variants.map((variant) => [variant.id, variant]));
      // Keep existing unavailable placements editable so another tab can still be saved.
      const existing = await tx.select({ groupKey: quickPickItems.groupKey, variantId: quickPickItems.variantId })
        .from(quickPickItems).where(eq(quickPickItems.posId, posId));
      const existingKeys = new Set(existing.map((item) => `${item.groupKey}:${item.variantId}`));
      for (const item of itemRows) {
        const variant = byId.get(item.variantId);
        if (!variant || (!isEligible(variant) && !existingKeys.has(`${item.groupKey}:${item.variantId}`))) {
          throw new QuickPickerError("INVALID_QUICK_PICK", variant
            ? `SKU ${variant.sku} is no longer eligible for Quick Pick.`
            : "A SKU was removed from the catalog. Reload the layout to continue.");
        }
      }
    }

    await tx.delete(quickPickGroups).where(and(
      eq(quickPickGroups.posId, posId),
      keys.size ? notInArray(quickPickGroups.key, [...keys]) : undefined,
    ));
    for (const row of groupRows) {
      const { labelEn, labelId, sortOrder, enabled, sections } = row;
      await tx.insert(quickPickGroups).values(row)
        .onDuplicateKeyUpdate({ set: { labelEn, labelId, sortOrder, enabled, sections } });
    }
    await tx.delete(quickPickItems).where(eq(quickPickItems.posId, posId));
    if (itemRows.length) await tx.insert(quickPickItems).values(itemRows);
    await tx.update(pointsOfSale).set({ quickPickRevision: pos.revision + 1 }).where(eq(pointsOfSale.id, posId));

    return readConfig(posId, tx);
  });
}
