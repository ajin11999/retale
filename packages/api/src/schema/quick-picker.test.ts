import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { graphql } from "graphql";
import { ulid } from "ulid";
import { rolePermissions, roles, users } from "../db/schema/auth.ts";
import { locations } from "../db/schema/locations.ts";
import { pointsOfSale, posSessions } from "../db/schema/pos.ts";
import { productImages, productVariants, products } from "../db/schema/products.ts";
import { db } from "../lib/db.ts";
import type { AccessTokenClaims } from "../lib/jwt.ts";
import type { QuickPickGroupInput } from "../services/quick-picker-service.ts";
import { schema } from "./index.ts";

const locationId = ulid();
const posId = ulid();
const otherPosId = ulid();
const sessionId = ulid();
const otherSessionId = ulid();
const managerId = ulid();
const cashierId = ulid();
const managerRole = ulid();
const cashierRole = ulid();
const productId = ulid();
const looseProductId = ulid();
const variantId = ulid();
const otherVariantId = ulid();
const looseVariantId = ulid();
const sku = `QP-${variantId}`;
const otherSku = `QP-${otherVariantId}`;
const looseSku = `QP-${looseVariantId}`;
const manager = { userId: managerId, isRoot: false, roleIds: [managerRole] };
const cashier = { userId: cashierId, isRoot: false, roleIds: [cashierRole] };
const starterKeys = ["top_daily", "fasteners", "bearings", "lubricants", "brake_pads", "electrical"];

beforeAll(async () => {
  await db.insert(users).values([managerId, cashierId].map((id) => ({ id, username: id, passwordHash: "x", name: id })));
  await db.insert(roles).values([managerRole, cashierRole].map((id) => ({ id, name: id })));
  await db.insert(rolePermissions).values([
    { roleId: managerRole, permissionKey: "pos.quick_pick.manage" },
    { roleId: managerRole, permissionKey: "session.open" },
    { roleId: cashierRole, permissionKey: "order.create_pos" },
  ]);
  await db.insert(locations).values({ id: locationId, name: "Quick Picker counter" });
  await db.insert(pointsOfSale).values([
    { id: posId, locationId, name: "First counter", code: posId.slice(-12) },
    { id: otherPosId, locationId, name: "Second counter", code: otherPosId.slice(-12) },
  ]);
  await db.insert(posSessions).values([
    { id: sessionId, posId, openedByUserId: cashierId, openingCashMinor: 0 },
    { id: otherSessionId, posId: otherPosId, openedByUserId: cashierId, openingCashMinor: 0 },
  ]);
  await db.insert(products).values([
    { id: productId, name: "Quick Picker test flange bolt", priceMode: "tax_inclusive" },
    { id: looseProductId, name: "Quick Picker test lump price", kind: "open_price", priceMode: "tax_inclusive" },
  ]);
  await db.insert(productVariants).values([
    { id: variantId, productId, sku, label: "M6×25 Zinc", priceMinor: 500 },
    { id: otherVariantId, productId, sku: otherSku, barcode: `barcode-${otherVariantId}`, label: "M6×30 Steel", priceMinor: 800 },
    { id: looseVariantId, productId: looseProductId, sku: looseSku, priceMinor: 0 },
  ]);
  await db.insert(productImages).values({
    productId, detailUrl: "https://example.test/detail.webp", thumbnailUrl: "https://example.test/tile.webp",
    width: 128, height: 128,
  });
});

afterAll(async () => {
  await db.delete(posSessions).where(inArray(posSessions.id, [sessionId, otherSessionId]));
  await db.delete(pointsOfSale).where(inArray(pointsOfSale.id, [posId, otherPosId]));
  await db.delete(locations).where(eq(locations.id, locationId));
  await db.delete(products).where(inArray(products.id, [productId, looseProductId]));
  await db.delete(roles).where(inArray(roles.id, [managerRole, cashierRole]));
  await db.delete(users).where(inArray(users.id, [managerId, cashierId]));
});

function run(source: string, viewer: AccessTokenClaims, variableValues: Record<string, unknown> = {}) {
  return graphql({ schema, source, variableValues, contextValue: { viewer, request: new Request("http://test/graphql") } });
}

const fields = `revision groups { key enabled sections { key label variantIds } items { variantId eligible badgeText variant { id sku label thumbnailUrl } } }`;
const configQuery = `query ($posId: ID!) { quickPickerConfig(posId: $posId) { ${fields} } }`;
const posQuery = `query ($sessionId: ID!) { posQuickPicker(posSessionId: $sessionId) { ${fields} } }`;
const saveMutation = `mutation ($posId: ID!, $revision: Int!, $groups: [QuickPickGroupInput!]!) {
  saveQuickPicker(posId: $posId, expectedRevision: $revision, groups: $groups) { ${fields} }
}`;

const pick = (id: string) => ({ variantId: id, displayStyle: "badge" as const, badgeTone: "yellow" as const, badgeText: " M6 " });

test("searches by the exact variant and gates register reads to the cashier's session", async () => {
  const query = "query ($text: String!) { quickPickerVariantSearch(search: $text) { id } }";
  for (const [text, ids] of [
    [sku, [variantId]],
    [`barcode-${otherVariantId}`, [otherVariantId]],
    ["flange steel", [otherVariantId]],
    ["zinc steel", []],
    [looseSku, []],
  ] as const) {
    const result = await run(query, manager, { text });
    expect(result.errors).toBeUndefined();
    expect(result.data?.quickPickerVariantSearch).toEqual(ids.map((id) => ({ id })));
  }
  const denied = await run(configQuery, cashier, { posId });
  expect(denied.errors?.[0]?.extensions.code).toBe("FORBIDDEN");
  const otherCashier = await run(posQuery, { ...cashier, userId: managerId }, { sessionId });
  expect(otherCashier.errors?.[0]?.extensions.code).toBe("FORBIDDEN");
  const defaults = await run(posQuery, cashier, { sessionId });
  expect(defaults.errors).toBeUndefined();
  expect(defaults.data?.posQuickPicker).toEqual({
    revision: 0, groups: starterKeys.map((key) => ({ key, enabled: true, sections: [], items: [] })),
  });
  const shared = await run(posQuery, { ...manager, roleIds: [managerRole, cashierRole] }, { sessionId });
  expect(shared.errors).toBeUndefined();
  expect(shared.data).toEqual(defaults.data);
});

test("saves ordered exact SKUs per register, filters the cashier view, and rejects concurrent stale saves", async () => {
  const groups: QuickPickGroupInput[] = starterKeys.map((key) => ({
    key, labelEn: key, labelId: key, enabled: key !== "fasteners",
    items: key === "top_daily" ? [pick(otherVariantId), pick(variantId)] : key === "fasteners" ? [pick(variantId)] : [],
  })).reverse();
  const save = (revision: number, layout = groups) => run(saveMutation, manager, { posId, revision, groups: layout });
  const duplicate = groups.map((group) => group.key === "top_daily" ? { ...group, items: [pick(variantId), pick(variantId)] } : group);
  expect((await save(0, duplicate)).errors?.[0]?.extensions.code).toBe("INVALID_QUICK_PICK");
  const invalid = groups.map((group) => group.key === "top_daily" ? { ...group, items: [pick(looseVariantId)] } : group);
  expect((await save(0, invalid)).errors?.[0]?.extensions.code).toBe("INVALID_QUICK_PICK");

  const results = await Promise.all([save(0), save(0)]);
  const success = results.find((result) => result.data?.saveQuickPicker);
  const conflict = results.find((result) => result.errors?.[0]?.extensions.code === "QUICK_PICK_CONFLICT");
  expect(success).toBeDefined();
  expect(conflict).toBeDefined();

  const config = await run(configQuery, manager, { posId });
  expect(config.errors).toBeUndefined();
  expect(config.data?.quickPickerConfig).toEqual(success?.data?.saveQuickPicker);
  expect(config.data?.quickPickerConfig).toMatchObject({
    revision: 1,
    groups: groups.map((group) => ({
      key: group.key, enabled: group.enabled,
      items: group.items.map((item) => ({ variantId: item.variantId, badgeText: "M6", eligible: true })),
    })),
  });
  const other = await run(configQuery, manager, { posId: otherPosId });
  expect(other.data?.quickPickerConfig).toMatchObject({ revision: 0 });
  expect(JSON.stringify(other.data)).not.toContain(variantId);

  const register = await run(posQuery, cashier, { sessionId });
  expect(register.errors).toBeUndefined();
  expect(JSON.stringify(register.data)).not.toContain("fasteners");
  expect(JSON.stringify(register.data)).toContain("https://example.test/tile.webp");

  await db.update(products).set({ archivedAt: new Date() }).where(eq(products.id, productId));
  try {
    const afterArchive = await run(posQuery, cashier, { sessionId });
    expect(JSON.stringify(afterArchive.data)).not.toContain(variantId);
    const retained = await save(1);
    expect(retained.errors).toBeUndefined();
    expect(JSON.stringify(retained.data)).toContain('"eligible":false');
  } finally {
    await db.update(products).set({ archivedAt: null }).where(eq(products.id, productId));
  }
});

test("creates, orders, and removes custom and starter lists per register", async () => {
  const starter: QuickPickGroupInput = {
    key: "top_daily", labelEn: "Top Daily", labelId: "Terlaris", enabled: true, items: [pick(variantId)],
  };
  const custom: QuickPickGroupInput = {
    key: "engine-overhaul", labelEn: "Engine overhaul", labelId: "Turun mesin", enabled: true, items: [pick(otherVariantId)],
  };
  const boltSection = { key: "bolts", label: "Bolts", variantIds: [otherVariantId] };
  const sections = [
    { key: "empty", label: "Empty", variantIds: [] },
    boltSection,
  ];
  const save = (revision: number, groups: QuickPickGroupInput[]) =>
    run(saveMutation, manager, { posId: otherPosId, revision, groups });
  const read = () => run(posQuery, cashier, { sessionId: otherSessionId });

  expect((await save(0, [custom, custom])).errors?.[0]?.extensions.code).toBe("INVALID_QUICK_PICK");
  expect((await save(0, [{ ...custom, key: "Engine overhaul" }])).errors?.[0]?.extensions.code).toBe("INVALID_QUICK_PICK");
  expect((await save(0, [{ ...custom, sections: [{ ...boltSection, variantIds: [variantId] }] }]))
    .errors?.[0]?.extensions.code).toBe("INVALID_QUICK_PICK");

  const created = await save(0, [{ ...custom, sections }, starter]);
  expect(created.errors).toBeUndefined();
  expect(created.data?.saveQuickPicker).toMatchObject({ groups: [{ sections }, { sections: [] }] });
  expect((await read()).data?.posQuickPicker).toMatchObject({
    revision: 1,
    groups: [
      { key: custom.key, sections: [boltSection], items: [{ variantId: otherVariantId }] },
      { key: starter.key, items: [{ variantId }] },
    ],
  });

  const reordered = await save(1, [starter, custom]);
  expect(reordered.errors).toBeUndefined();
  expect((await read()).data?.posQuickPicker).toMatchObject({
    revision: 2, groups: [{ key: starter.key }, { key: custom.key, sections: [boltSection] }],
  });

  expect((await save(2, [{ ...custom, sections: [] }])).errors).toBeUndefined();
  expect((await read()).data?.posQuickPicker).toMatchObject({
    revision: 3, groups: [{ key: custom.key, sections: [], items: [{ variantId: otherVariantId }] }],
  });
  expect((await save(3, [])).errors).toBeUndefined();
  expect((await read()).data?.posQuickPicker).toEqual({ revision: 4, groups: [] });
  expect(JSON.stringify((await run(configQuery, manager, { posId })).data)).not.toContain(custom.key);
});
