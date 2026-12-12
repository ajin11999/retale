import { GraphQLError } from "graphql";
import { requireAuth, requirePermission, resolvePermissions } from "../lib/authz.ts";
import type { GraphQLContext } from "../lib/context.ts";
import type { PermissionKey } from "../lib/permissions.ts";
import * as service from "../services/purchasing-guidance-service.ts";
import { listVendors } from "../services/vendor-service.ts";

export const typeDefs = /* GraphQL */ `
  enum PurchasingGuidanceScope { product variants }
  enum PurchasingGuidanceStatus { unavailable backordered discontinued source_alternative }
  enum PurchasingGuidanceSource { supplier_report manufacturer_notice buyer_observation }

  type PurchasingGuidanceVariant {
    id: ID!
    variantId: ID
    sku: String!
    label: String
  }

  type PurchasingGuidance {
    id: ID!
    scope: PurchasingGuidanceScope!
    productId: ID
    productName: String!
    vendorId: ID
    vendorName: String
    status: PurchasingGuidanceStatus!
    sourceType: PurchasingGuidanceSource!
    source: String!
    reportedOn: String!
    notes: String
    createdAt: String!
    createdByUserId: ID
    retiredAt: String
    retiredByUserId: ID
    supersedesId: ID
    variants: [PurchasingGuidanceVariant!]!
  }

  type PurchasingGuidanceMatch {
    guidance: PurchasingGuidance!
    variantIds: [ID!]!
  }

  type PurchasingGuidanceSupplier { id: ID!, name: String! }

  input PurchasingGuidanceInput {
    productId: ID!
    "Omit or supply an empty list to apply the guidance to the whole product."
    variantIds: [ID!]
    vendorId: ID
    status: PurchasingGuidanceStatus!
    sourceType: PurchasingGuidanceSource!
    source: String!
    reportedOn: String!
    notes: String
    "Retire this record and create its replacement in the same transaction."
    replacesId: ID
  }

  extend type Query {
    productPurchasingGuidance(productId: ID!, includeRetired: Boolean = false): [PurchasingGuidance!]!
    vendorPurchasingGuidance(vendorId: ID!): [PurchasingGuidance!]!
    purchasingGuidanceSuppliers: [PurchasingGuidanceSupplier!]!
    "Match active advice to known variants. With a vendor, include all-supplier advice and reports for that vendor."
    purchasingGuidanceForVariants(variantIds: [ID!]!, vendorId: ID): [PurchasingGuidanceMatch!]!
  }

  extend type Mutation {
    savePurchasingGuidance(input: PurchasingGuidanceInput!): PurchasingGuidance!
    retirePurchasingGuidance(id: ID!): Boolean!
  }
`;

async function requireRead(ctx: GraphQLContext, alternative: PermissionKey) {
  const viewer = requireAuth(ctx);
  const permissions = await resolvePermissions(ctx);
  const key = (["purchase.edit", "purchase.create", alternative] as const)
    .find(candidate => permissions.has(candidate)) ?? "purchase.edit";
  await requirePermission(ctx, viewer.isRoot ? "purchase.edit" : key);
}

async function domainResult<T>(result: Promise<T>) {
  try {
    return await result;
  } catch (error) {
    if (error instanceof service.GuidanceError) throw new GraphQLError(error.message, { extensions: { code: error.code } });
    throw error;
  }
}

export const resolvers = {
  PurchasingGuidance: {
    createdAt: (row: { createdAt: Date }) => row.createdAt.toISOString(),
    retiredAt: (row: { retiredAt: Date | null }) => row.retiredAt?.toISOString() ?? null,
  },
  Query: {
    productPurchasingGuidance: async (_: unknown, args: { productId: string; includeRetired?: boolean | null }, ctx: GraphQLContext) => {
      await requireRead(ctx, "product.edit");
      return service.forProduct(args.productId, args.includeRetired ?? false);
    },
    vendorPurchasingGuidance: async (_: unknown, { vendorId }: { vendorId: string }, ctx: GraphQLContext) => {
      await requireRead(ctx, "vendor.edit");
      return service.forVendor(vendorId);
    },
    purchasingGuidanceSuppliers: async (_: unknown, __: unknown, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return listVendors({ kind: "supplier" });
    },
    purchasingGuidanceForVariants: async (_: unknown, args: { variantIds: string[]; vendorId?: string | null }, ctx: GraphQLContext) => {
      await requireRead(ctx, "product.edit");
      return domainResult(service.forVariants(args.variantIds, args.vendorId));
    },
  },
  Mutation: {
    savePurchasingGuidance: async (_: unknown, { input }: { input: service.GuidanceInput }, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "purchase.edit");
      return domainResult(service.save(input, viewer.userId));
    },
    retirePurchasingGuidance: async (_: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "purchase.edit");
      await domainResult(service.retire(id, viewer.userId));
      return true;
    },
  },
};
