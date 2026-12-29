// End-to-end tests for the GraphQL layer: operations are executed against the
// fully-composed schema with a built request context, exercising resolver
// wiring, the auth context, and `requirePermission` gating — surface that the
// service-level integration tests never touch. Runs against the local Docker
// MariaDB (DATABASE_URL); WIPES the vendor / auth tables between tests.
//
//   bun test src/schema/graphql.test.ts

import "../lib/load-env.ts";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { type ExecutionResult, graphql } from "graphql";
import { ulid } from "ulid";
import { rolePermissions, roles, userRoles, users } from "../db/schema/auth.ts";
import { userTwoFactor } from "../db/schema/two-factor.ts";
import type { GraphQLContext } from "../lib/context.ts";
import type { AccessTokenClaims } from "../lib/jwt.ts";
import { db } from "../lib/db.ts";
import { schema } from "./index.ts";
import { createCustomer } from "../services/customer-service.ts";
import { createCustomerSale } from "../services/order-service.ts";
import { createProduct } from "../services/product-service.ts";
import { createCatalogItem } from "../services/vendor-catalog-service.ts";
import { createVendor } from "../services/vendor-service.ts";

/** Truncate the tables these tests write to. */
async function wipe(): Promise<void> {
  await db.execute(sql`SET FOREIGN_KEY_CHECKS = 0`);
  for (const t of [
    "rfq_items", "rfq_sections", "request_for_quotations",
    "vendor_catalog_prices", "vendor_catalog_items",
    "vendor_ledger", "vendor_aliases", "vendors", "user_roles", "role_permissions", "roles",
    "user_two_factor", "users",
    "order_payments", "order_items", "orders",
    "customer_ledger", "customer_prices", "customers",
    "stock_locations", "product_images", "product_price_tiers",
    "bundle_components", "product_variants", "product_alerts", "products",
  ]) {
    await db.execute(sql.raw(`DELETE FROM \`${t}\``));
  }
  await db.execute(sql`SET FOREIGN_KEY_CHECKS = 1`);
  await db.execute(sql`DELETE FROM document_sequences WHERE prefix LIKE 'RFQ-%'`);
}

beforeEach(wipe);
afterAll(async () => {
  await wipe();
  // The shared pool is closed once globally — see src/test-setup.ts.
});

/** Execute an operation against the composed schema with the given viewer. */
function run(
  source: string,
  viewer: AccessTokenClaims | null,
  variableValues?: Record<string, unknown>,
): Promise<ExecutionResult> {
  const contextValue: GraphQLContext = {
    viewer,
    request: new Request("http://test/graphql"),
  };
  return graphql({ schema, source, contextValue, variableValues });
}

/** Insert a user row; returns its id. */
async function seedUser(): Promise<string> {
  const id = ulid();
  await db.insert(users).values({
    id,
    username: `test_${id}`,
    passwordHash: "x",
    name: "GraphQL Test",
  });
  return id;
}

/** Insert a user already enrolled in 2FA; returns its id. */
async function seedEnrolledUser(): Promise<string> {
  const id = await seedUser();
  await db.insert(userTwoFactor).values({
    userId: id,
    secretEncrypted: "x",
    confirmedAt: new Date(),
  });
  return id;
}

/** First error's `extensions.code`, if any. */
function errorCode(result: ExecutionResult): unknown {
  return result.errors?.[0]?.extensions?.code;
}

describe("schema composition", () => {
  test("the base health query resolves for an anonymous request", async () => {
    const result = await run("{ health }", null);
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({ health: "ok" });
  });
});

describe("auth gating", () => {
  test("a permissioned query rejects an anonymous request", async () => {
    const result = await run("{ vendors { id } }", null);
    expect(errorCode(result)).toBe("UNAUTHENTICATED");
  });

  test("root short-circuits permission checks", async () => {
    const userId = await seedEnrolledUser();
    const root: AccessTokenClaims = { userId, isRoot: true, roleIds: [] };

    const created = await run(
      `mutation { createVendor(name: "Acme") { id name } }`,
      root,
    );
    expect(created.errors).toBeUndefined();
    expect((created.data as { createVendor: { name: string } }).createVendor.name).toBe("Acme");

    const list = await run("{ vendors { name } }", root);
    expect((list.data as { vendors: { name: string }[] }).vendors).toEqual([
      { name: "Acme" },
    ]);
  });

  test("a non-root viewer holding the permission is allowed", async () => {
    const userId = await seedUser();
    const roleId = ulid();
    await db.insert(roles).values({ id: roleId, name: `r_${roleId}` });
    await db
      .insert(rolePermissions)
      .values({ roleId, permissionKey: "vendor.create" });
    await db.insert(userRoles).values({ userId, roleId });

    const viewer: AccessTokenClaims = { userId, isRoot: false, roleIds: [roleId] };
    const result = await run(
      `mutation { createVendor(name: "Granted") { name } }`,
      viewer,
    );
    expect(result.errors).toBeUndefined();
    expect((result.data as { createVendor: { name: string } }).createVendor.name).toBe(
      "Granted",
    );
  });

  test("a root viewer without 2FA is gated until enrolment", async () => {
    const userId = await seedUser(); // no user_two_factor row
    const root: AccessTokenClaims = { userId, isRoot: true, roleIds: [] };
    const result = await run(
      `mutation { createVendor(name: "Blocked") { id } }`,
      root,
    );
    expect(errorCode(result)).toBe("TWO_FACTOR_SETUP_REQUIRED");
  });

  test("a non-root viewer lacking the permission is forbidden", async () => {
    const userId = await seedUser();
    const viewer: AccessTokenClaims = { userId, isRoot: false, roleIds: [] };
    const result = await run(
      `mutation { createVendor(name: "Denied") { name } }`,
      viewer,
    );
    expect(errorCode(result)).toBe("FORBIDDEN");
  });
});

describe("domain errors surface as GraphQL errors", () => {
  test("a service validation error carries its code", async () => {
    const userId = await seedEnrolledUser();
    const root: AccessTokenClaims = { userId, isRoot: true, roleIds: [] };
    // Blank name — vendor-service throws VendorError("INVALID_INPUT").
    const result = await run(
      `mutation { createVendor(name: "  ") { id } }`,
      root,
    );
    expect(errorCode(result)).toBe("INVALID_INPUT");
  });
});

describe("Customer.orders", () => {
  test("returns only that customer's orders", async () => {
    const userId = await seedEnrolledUser();
    const root: AccessTokenClaims = { userId, isRoot: true, roleIds: [] };
    const a = await createCustomer({ name: "A", createdByUserId: userId });
    const b = await createCustomer({ name: "B", createdByUserId: userId });
    const orderA = await createCustomerSale({
      customerId: a.id,
      createdByUserId: userId,
    });
    await createCustomerSale({ customerId: b.id, createdByUserId: userId });

    const result = await run(
      `query ($id: ID!) { customer(id: $id) { id orders { id customerId } } }`,
      root,
      { id: a.id },
    );
    expect(result.errors).toBeUndefined();
    const customer = (
      result.data as {
        customer: { orders: { id: string; customerId: string }[] };
      }
    ).customer;
    expect(customer.orders.map((o) => o.id)).toEqual([orderA.id]);
  });

  test("the nested field requires report.sales.view", async () => {
    const userId = await seedUser();
    const roleId = ulid();
    await db.insert(roles).values({ id: roleId, name: `r_${roleId}` });
    await db
      .insert(rolePermissions)
      .values({ roleId, permissionKey: "customer.edit" });
    await db.insert(userRoles).values({ userId, roleId });
    const viewer: AccessTokenClaims = { userId, isRoot: false, roleIds: [roleId] };

    const c = await createCustomer({ name: "C", createdByUserId: userId });
    const result = await run(
      `query ($id: ID!) { customer(id: $id) { orders { id } } }`,
      viewer,
      { id: c.id },
    );
    expect(errorCode(result)).toBe("FORBIDDEN");
  });
});

describe("RFQ draft targetUnitCostMinor and vendor catalog reads", () => {
  async function viewerWith(permissionKeys: string[]): Promise<AccessTokenClaims> {
    const userId = await seedUser();
    if (!permissionKeys.length) return { userId, isRoot: false, roleIds: [] };
    const roleId = ulid();
    await db.insert(roles).values({ id: roleId, name: `r_${roleId}` });
    await db.insert(rolePermissions).values(permissionKeys.map((permissionKey) => ({ roleId, permissionKey })));
    await db.insert(userRoles).values({ userId, roleId });
    return { userId, isRoot: false, roleIds: [roleId] };
  }

  test("saveAiRfq and editRfqDraft accept targetUnitCostMinor while keeping quotedUnitCostMinor blocked", async () => {
    const viewer = await viewerWith(["purchase.create", "purchase.edit"]);
    const vendor = await createVendor({ name: "Catalog Vendor", createdByUserId: viewer.userId });

    const created = await run(
      `mutation Save($input: AiRfqSaveInput!) {
        saveAiRfq(input: $input) { id items { id description targetUnitCostMinor quotedUnitCostMinor } }
      }`,
      viewer,
      { input: { vendorId: vendor.id, lines: [{ sourceKind: "notes", description: "Oil Seal", quantity: 3, targetUnitCostMinor: 12500 }] } },
    );
    expect(created.errors).toBeUndefined();
    const rfq = (created.data as { saveAiRfq: { id: string; items: { id: string; targetUnitCostMinor: number; quotedUnitCostMinor: number }[] } }).saveAiRfq;
    expect(rfq.items[0]).toMatchObject({ targetUnitCostMinor: 12500, quotedUnitCostMinor: 0 });

    const snap = await run(`query Snap($id: ID!) { rfqSnapshot(id: $id) { editToken } }`, viewer, { id: rfq.id });
    const editToken = (snap.data as { rfqSnapshot: { editToken: string } }).rfqSnapshot.editToken;

    const updated = await run(
      `mutation Edit($input: RfqDraftEdit!) {
        editRfqDraft(input: $input) {
          editToken
          rfq { items { id description targetUnitCostMinor quotedUnitCostMinor } }
        }
      }`,
      viewer,
      { input: { id: rfq.id, editToken, lines: [{ id: rfq.items[0]!.id, targetUnitCostMinor: 13000.5 }] } },
    );
    expect(updated.errors).toBeUndefined();
    expect((updated.data as { editRfqDraft: { rfq: { items: { targetUnitCostMinor: number; quotedUnitCostMinor: number }[] } } }).editRfqDraft.rfq.items[0])
      .toMatchObject({ targetUnitCostMinor: 13000.5, quotedUnitCostMinor: 0 });

    // GraphQL schema rejects quotedUnitCostMinor on RfqDraftLineEdit.
    const blocked = await run(
      `mutation Blocked($id: ID!, $token: String!, $lineId: ID!) {
        editRfqDraft(input: { id: $id, editToken: $token, lines: [{ id: $lineId, quotedUnitCostMinor: 999 }] }) { editToken }
      }`,
      viewer,
      { id: rfq.id, token: editToken, lineId: rfq.items[0]!.id },
    );
    expect(blocked.errors?.[0]?.message).toMatch(/quotedUnitCostMinor/);
  });

  test("catalogItems allows purchasing readers as well as vendor.catalog.manage and rejects unpermitted viewers", async () => {
    const ownerId = await seedEnrolledUser();
    const vendor = await createVendor({ name: "Pricelist Vendor", createdByUserId: ownerId });
    await createCatalogItem({ vendorId: vendor.id, vendorCode: "PL-1", name: "Drive Chain", priceMinor: 75000 }, ownerId);

    const query = `query Items($vendorId: ID!) { catalogItems(vendorId: $vendorId) { vendorCode name priceMinor } }`;
    for (const perm of ["vendor.catalog.manage", "purchase.edit", "purchase.create"]) {
      const viewer = await viewerWith([perm]);
      const result = await run(query, viewer, { vendorId: vendor.id });
      expect(result.errors).toBeUndefined();
      expect((result.data as { catalogItems: unknown[] }).catalogItems).toEqual([
        { vendorCode: "PL-1", name: "Drive Chain", priceMinor: 75000 },
      ]);
    }

    const denied = await run(query, await viewerWith(["order.create_pos"]), { vendorId: vendor.id });
    expect(errorCode(denied)).toBe("FORBIDDEN");
  });

  test("splitProduct and moveVariants enforce permissions and preserve variant IDs", async () => {
    const ownerId = await seedEnrolledUser();
    const source = await createProduct({
      name: "Drive Chain \\ SSS",
      priceMode: "tax_exclusive",
      variants: [
        { label: "HSBT 120L", priceMinor: 265 },
        { label: "SB 110L", priceMinor: 190 },
        { label: "HMX 140L", priceMinor: 475 },
      ],
      createdByUserId: ownerId,
    });
    const sbId = source.variants[1]!.id;
    const hmxId = source.variants[2]!.id;

    // splitProduct requires both product.create and product.edit
    const editOnly = await viewerWith(["product.edit"]);
    const splitDenied = await run(
      `mutation Split($sourceId: ID!, $name: String!, $variantIds: [ID!]!) {
        splitProduct(sourceId: $sourceId, name: $name, variantIds: $variantIds) { id name variants { id label } }
      }`,
      editOnly,
      { sourceId: source.id, name: "Drive Chain \\ SSS SB", variantIds: [sbId] },
    );
    expect(errorCode(splitDenied)).toBe("FORBIDDEN");

    const editorCreator = await viewerWith(["product.create", "product.edit"]);
    const splitRes = await run(
      `mutation Split($sourceId: ID!, $name: String!, $variantIds: [ID!]!, $labels: [VariantLabelOverride!]) {
        splitProduct(sourceId: $sourceId, name: $name, variantIds: $variantIds, labels: $labels) {
          id name variants { id label }
        }
      }`,
      editorCreator,
      {
        sourceId: source.id,
        name: "Drive Chain \\ SSS SB",
        variantIds: [sbId],
        labels: [{ variantId: sbId, label: "110L" }],
      },
    );
    expect(splitRes.errors).toBeUndefined();
    const splitProd = (splitRes.data as { splitProduct: { id: string; name: string; variants: { id: string; label: string | null }[] } }).splitProduct;
    expect(splitProd.name).toBe("Drive Chain \\ SSS SB");
    expect(splitProd.variants).toEqual([{ id: sbId, label: "110L" }]);

    // moveVariants requires product.edit and rejects unpermitted viewers
    const moveDenied = await run(
      `mutation Move($targetId: ID!, $variantIds: [ID!]!) {
        moveVariants(targetId: $targetId, variantIds: $variantIds) { id variants { id } }
      }`,
      await viewerWith(["order.create_pos"]),
      { targetId: splitProd.id, variantIds: [hmxId] },
    );
    expect(errorCode(moveDenied)).toBe("FORBIDDEN");

    const moveRes = await run(
      `mutation Move($targetId: ID!, $variantIds: [ID!]!) {
        moveVariants(targetId: $targetId, variantIds: $variantIds) { id variants { id label } }
      }`,
      editOnly,
      { targetId: splitProd.id, variantIds: [hmxId] },
    );
    expect(moveRes.errors).toBeUndefined();
    expect((moveRes.data as { moveVariants: { variants: { id: string }[] } }).moveVariants.variants.map((v) => v.id)).toEqual([sbId, hmxId]);
  });
});
