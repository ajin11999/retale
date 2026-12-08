import {
  boolean,
  customType,
  foreignKey,
  index,
  int,
  mysqlEnum,
  mysqlTable,
  primaryKey,
  varchar,
} from "drizzle-orm/mysql-core";
import { timestamps, ulidRef } from "./_helpers.ts";
import { pointsOfSale } from "./pos.ts";
import { productVariants } from "./products.ts";

export const QUICK_PICK_DISPLAY_STYLES = ["badge", "photo"] as const;
export const QUICK_PICK_BADGE_TONES = ["neutral", "yellow", "orange"] as const;

export type QuickPickSection = { key: string; label: string; variantIds: string[] };

const sectionLayout = customType<{ data: QuickPickSection[]; driverData: string | QuickPickSection[] }>({
  dataType: () => "json",
  toDriver: (sections) => JSON.stringify(sections),
  fromDriver: (value) => typeof value === "string" ? JSON.parse(value) : value,
});

export const quickPickGroups = mysqlTable(
  "quick_pick_groups",
  {
    posId: ulidRef().notNull().references(() => pointsOfSale.id, { onDelete: "cascade" }),
    key: varchar({ length: 64 }).notNull(),
    labelEn: varchar({ length: 60 }).notNull(),
    labelId: varchar({ length: 60 }).notNull(),
    sortOrder: int().notNull(),
    enabled: boolean().notNull().default(true),
    sections: sectionLayout(),
    ...timestamps,
  },
  (t) => [
    primaryKey({ columns: [t.posId, t.key] }),
    index("quick_pick_groups_pos_order_idx").on(t.posId, t.sortOrder, t.key),
  ],
);

export const quickPickItems = mysqlTable(
  "quick_pick_items",
  {
    posId: ulidRef().notNull(),
    groupKey: varchar({ length: 64 }).notNull(),
    variantId: ulidRef().notNull().references(() => productVariants.id, { onDelete: "cascade" }),
    sortOrder: int().notNull(),
    displayStyle: mysqlEnum(QUICK_PICK_DISPLAY_STYLES).notNull(),
    badgeText: varchar({ length: 48 }),
    badgeTone: mysqlEnum(QUICK_PICK_BADGE_TONES).notNull().default("neutral"),
    tileLabel: varchar({ length: 80 }),
  },
  (t) => [
    primaryKey({ columns: [t.posId, t.groupKey, t.variantId] }),
    foreignKey({
      name: "quick_pick_items_group_fk",
      columns: [t.posId, t.groupKey],
      foreignColumns: [quickPickGroups.posId, quickPickGroups.key],
    }).onDelete("cascade"),
    index("quick_pick_items_group_order_idx").on(t.posId, t.groupKey, t.sortOrder, t.variantId),
    index("quick_pick_items_variant_idx").on(t.variantId),
  ],
);
