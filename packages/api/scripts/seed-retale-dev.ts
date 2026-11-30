import { eq } from "drizzle-orm";
import { agentAssignments, agents, vendorInvoiceProfiles } from "../src/db/schema/agent-workflows.ts";
import { rolePermissions, roles, userRoles, users } from "../src/db/schema/auth.ts";
import { userTwoFactor } from "../src/db/schema/two-factor.ts";
import { products, productVariants } from "../src/db/schema/products.ts";
import { vendorVariantCodes } from "../src/db/schema/vendor-variant-codes.ts";
import { vendors } from "../src/db/schema/vendors.ts";
import { db, pool } from "../src/lib/db.ts";
import { env } from "../src/lib/env.ts";
import { sealSecret } from "../src/lib/secret-box.ts";
import { generateTotpSecret } from "../src/lib/totp.ts";
import { registerUser } from "../src/services/auth-service.ts";
import { fixtureFormat, fixtureInstructions, fixtureRows, fixtureVendor } from "./retale-dev-fixture.ts";

const url = new URL(env.databaseUrl);
const hostIsDev = (url.hostname === "mariadb" && url.port === "3306") ||
  (url.hostname === "127.0.0.1" && url.port === "13306");
const password = process.env.RETALE_DEV_LOGIN_PASSWORD;
const baseUrl = process.env.RETALE_AGENT_FIXTURE_BASE_URL;
if (process.env.RETALE_DEV_FIXTURE !== "1" || !hostIsDev || url.username !== "retale_dev" ||
    url.pathname !== "/retale_dev" || !password || !baseUrl) {
  throw new Error("The synthetic seed requires the isolated retale-dev environment.");
}

try {
  const owner = await db.query.users.findFirst({ where: eq(users.username, "dev-owner") }) ??
    await registerUser({ username: "dev-owner", password, name: "Synthetic Owner", isRoot: true });
  const worker = await db.query.users.findFirst({ where: eq(users.username, "dev-worker") }) ??
    await registerUser({ username: "dev-worker", password, name: "Synthetic Worker", isRoot: false });
  await db.insert(userTwoFactor).values({
    userId: owner.id, secretEncrypted: sealSecret(generateTotpSecret()), confirmedAt: new Date(),
  }).onDuplicateKeyUpdate({ set: { userId: owner.id } });

  await db.insert(roles).values({ name: "synthetic_purchase_worker" })
    .onDuplicateKeyUpdate({ set: { name: "synthetic_purchase_worker" } });
  const role = (await db.query.roles.findFirst({ where: eq(roles.name, "synthetic_purchase_worker") }))!;
  await db.insert(userRoles).values({ userId: worker.id, roleId: role.id })
    .onDuplicateKeyUpdate({ set: { roleId: role.id } });
  for (const permissionKey of ["purchase.create", "purchase.edit", "vendor.edit", "product.edit"]) {
    await db.insert(rolePermissions).values({ roleId: role.id, permissionKey })
      .onDuplicateKeyUpdate({ set: { permissionKey } });
  }

  await db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, owner.id)).for("update");
    for (const spec of [
      { name: "Invoice Worker", model: "retale-fixture-vision", vision: true, task: "invoice_extraction" },
      { name: "Decision Commander", model: "retale-fixture-text", vision: false, task: "improvement_prompt_generation" },
      { name: "Decision Commander", model: "retale-fixture-text", vision: false, task: "rfq_drafting" },
    ] as const) {
      await tx.insert(agents).values({
        apiKind: "openai_chat_completions", baseUrl, credentialRef: "RETALE_AGENT_FIXTURE_KEY",
        name: spec.name, model: spec.model, vision: spec.vision, text: true,
      }).onDuplicateKeyUpdate({ set: { baseUrl } });
      const [agent] = await tx.select().from(agents).where(eq(agents.name, spec.name));
      await tx.insert(agentAssignments).values({ agentId: agent!.id, task: spec.task })
        .onDuplicateKeyUpdate({ set: { task: spec.task } });
    }

    let [vendor] = await tx.select().from(vendors).where(eq(vendors.name, fixtureVendor));
    if (!vendor) {
      const [created] = await tx.insert(vendors).values({ name: fixtureVendor }).$returningId();
      [vendor] = await tx.select().from(vendors).where(eq(vendors.id, created!.id));
    }
    const vendorId = vendor!.id;
    await tx.insert(vendorInvoiceProfiles).values({
      vendorId, format: fixtureFormat, version: 1, instructions: fixtureInstructions, expectedPages: 2,
      createdByUserId: owner.id,
    }).onDuplicateKeyUpdate({ set: { version: 1 } });

    for (const [index, row] of fixtureRows.entries()) {
      const sku = `SYN-${row.supplierCode}`;
      let [variant] = await tx.select().from(productVariants).where(eq(productVariants.sku, sku));
      if (!variant) {
        const [product] = await tx.insert(products).values({ name: row.description, priceMode: "tax_inclusive" }).$returningId();
        await tx.insert(productVariants).values({ productId: product!.id, sku, priceMinor: row.unitCostMinor });
        [variant] = await tx.select().from(productVariants).where(eq(productVariants.sku, sku));
      }
      if (index < 23) {
        await tx.insert(vendorVariantCodes).values({ vendorId, variantId: variant!.id, code: row.supplierCode })
          .onDuplicateKeyUpdate({ set: { code: row.supplierCode } });
      }
    }
  });
  console.log("Seeded the synthetic owner, worker, agent assignments, vendor, layout, and 23 mappings.");
} finally {
  await pool.end();
}
