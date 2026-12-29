// Products GraphQL domain: categories, products, variants, price tiers.
// Money fields are integer minor units exposed as Float (safe past 2^31,
// unlike GraphQL Int). Field-level permissions: cost/price/tax edits each
// require their own key on top of `product.edit`.

import { eq } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { productVariants } from "../db/schema/products.ts";
import { requirePermission } from "../lib/authz.ts";
import type { GraphQLContext } from "../lib/context.ts";
import { db } from "../lib/db.ts";
import * as products from "../services/product-service.ts";

export const typeDefs = /* GraphQL */ `
  enum ProductKind { physical service bundle open_price non_stock }
  enum PriceMode { tax_inclusive tax_exclusive }
  enum VariantUnit { piece g ml mm }

  type Category {
    id: ID!
    name: String!
    parentId: ID
    minMarginBps: Int
    archivedAt: String
    createdAt: String!
  }

  type InterchangeGroup {
    id: ID!
    name: String!
    minQty: Int
    preferredVariantId: ID
    archivedAt: String
    createdAt: String!
    variants: [ProductVariant!]!
  }

  type PriceTier {
    minQty: Float!
    priceMinor: Float!
  }

  type ProductVariant {
    id: ID!
    productId: ID!
    sku: String!
    barcode: String
    label: String
    unit: VariantUnit!
    qtyDecimals: Int!
    priceMinor: Float!
    costMinor: Float!
    totalQty: Float!
    "Stock level at/below which the reorder scan suggests a purchase; null = not tracked."
    reorderPoint: Float
    sortOrder: Int!
    priceTiers: [PriceTier!]!
    "Components, if this variant belongs to a kind='bundle' product."
    bundleComponents: [BundleComponent!]!
    "The parent product."
    product: Product!
    interchangeGroupId: ID
    preferredLocationId: ID
  }

  type LocationVariantOption {
    id: ID!
    productName: String!
    label: String
    sku: String!
    preferredLocationId: ID
  }

  "One component of a bundle: a variant and how many units the bundle holds."
  type BundleComponent {
    id: ID!
    bundleVariantId: ID!
    componentVariantId: ID!
    qty: Float!
    "The variant this component points to — its SKU, label, and parent product."
    componentVariant: ProductVariant!
  }

  input BundleComponentInput {
    componentVariantId: ID!
    qty: Int!
  }

  type Product {
    id: ID!
    "Internal, staff-facing name."
    name: String!
    "Optional public-facing name; null falls back to name."
    publicName: String
    "publicName ?? name — the name to show on receipts and the catalog."
    publicDisplayName: String!
    description: String
    kind: ProductKind!
    categoryId: ID
    taxRateBps: Int!
    priceMode: PriceMode!
    minQty: Int
    minMarginBps: Int
    "open_price only: snapshot cost = entered price × ratio ÷ 10000 (6000 = 60%)."
    costRatioBps: Int
    "Default supplier — the reorder forecast inherits this vendor's lead time."
    primaryVendorId: ID
    "When false, the product is excluded from the reorder forecast."
    replenishMonitored: Boolean!
    archivedAt: String
    createdAt: String!
    variants: [ProductVariant!]!
  }

  input VariantInput {
    "Omit to auto-generate a SKU."
    sku: String
    barcode: String
    label: String
    unit: VariantUnit
    qtyDecimals: Int
    priceMinor: Float!
    costMinor: Float
    sortOrder: Int
    interchangeGroupId: ID
    preferredLocationId: ID
  }

  input PriceTierInput {
    minQty: Float!
    priceMinor: Float!
  }

  input VariantLabelOverride {
    variantId: ID!
    label: String
  }

  extend type Query {
    categories: [Category!]!
    interchangeGroups: [InterchangeGroup!]!
    products(search: String, includeArchived: Boolean): [Product!]!
    product(id: ID!): Product
    searchVariants(search: String!, limit: Int): [ProductVariant!]!
    locationVariantOptions(locationId: ID, search: String, limit: Int, offset: Int): [LocationVariantOption!]!
  }

  extend type Mutation {
    createCategory(name: String!, parentId: ID, minMarginBps: Int): Category!
    updateCategory(id: ID!, name: String, parentId: ID, minMarginBps: Int): Category!
    setCategoryArchived(id: ID!, archived: Boolean!): Category!
    deleteCategory(id: ID!): Boolean!

    createInterchangeGroup(name: String!, minQty: Int, preferredVariantId: ID): InterchangeGroup!
    updateInterchangeGroup(
      id: ID!
      name: String
      minQty: Int
      preferredVariantId: ID
    ): InterchangeGroup!
    setInterchangeGroupArchived(id: ID!, archived: Boolean!): InterchangeGroup!
    deleteInterchangeGroup(id: ID!): Boolean!
    setVariantsInterchangeGroup(groupId: ID, variantIds: [ID!]!): Boolean!

    createProduct(
      name: String!
      publicName: String
      description: String
      kind: ProductKind
      categoryId: ID
      taxRateBps: Int
      priceMode: PriceMode!
      minQty: Int
      minMarginBps: Int
      costRatioBps: Int
      primaryVendorId: ID
      replenishMonitored: Boolean
      variants: [VariantInput!]!
    ): Product!
    updateProduct(
      id: ID!
      name: String
      publicName: String
      description: String
      kind: ProductKind
      categoryId: ID
      taxRateBps: Int
      priceMode: PriceMode
      minQty: Int
      minMarginBps: Int
      costRatioBps: Int
      primaryVendorId: ID
      replenishMonitored: Boolean
    ): Product!
    setProductArchived(id: ID!, archived: Boolean!): Product!
    "Hard delete — root-only. Prefer archiving."
    hardDeleteProduct(id: ID!): Boolean!
    "Compact several products into one: move every variant (+images) of each source onto the target, then hard-delete the emptied sources. Requires product.edit + product.hard_delete."
    mergeProducts(
      targetId: ID!
      sourceIds: [ID!]!
      labels: [VariantLabelOverride!]
    ): Product!
    "Move selected variants from one or more source products onto an existing target product, preserving variant IDs, stock, and history. Every source must retain at least one variant. Requires product.edit."
    moveVariants(
      targetId: ID!
      variantIds: [ID!]!
      labels: [VariantLabelOverride!]
    ): Product!
    "Split selected variants off a source product into a new sibling product inheriting category, tax, vendor, and pricing settings, preserving variant IDs, stock, and history. Source must retain at least one variant. Requires product.create + product.edit."
    splitProduct(
      sourceId: ID!
      name: String!
      publicName: String
      variantIds: [ID!]!
      labels: [VariantLabelOverride!]
    ): Product!

    addVariant(productId: ID!, variant: VariantInput!): ProductVariant!
    updateVariant(
      id: ID!
      sku: String
      barcode: String
      label: String
      unit: VariantUnit
      qtyDecimals: Int
      priceMinor: Float
      costMinor: Float
      sortOrder: Int
      interchangeGroupId: ID
      preferredLocationId: ID
    ): ProductVariant!
    deleteVariant(id: ID!): Boolean!
    setPriceTiers(variantId: ID!, tiers: [PriceTierInput!]!): [PriceTier!]!
    "Replace a bundle's components wholesale. The variant's product must be kind='bundle'."
    setBundleComponents(
      bundleVariantId: ID!
      components: [BundleComponentInput!]!
    ): [BundleComponent!]!
  }
`;

/** Map a ProductError to a GraphQLError; rethrow anything unexpected. */
function asGraphQLError(e: unknown): never {
  if (e instanceof products.ProductError) {
    throw new GraphQLError(e.message, { extensions: { code: e.code } });
  }
  throw e;
}

const iso = (v: Date | string | null | undefined): string | null =>
  v ? new Date(v).toISOString() : null;

type WithDates = { createdAt: Date | string; archivedAt: Date | string | null };

export const resolvers = {
  Category: {
    createdAt: (c: WithDates) => iso(c.createdAt),
    archivedAt: (c: WithDates) => iso(c.archivedAt),
  },
  InterchangeGroup: {
    createdAt: (ig: WithDates) => iso(ig.createdAt),
    archivedAt: (ig: WithDates) => iso(ig.archivedAt),
    variants: (ig: { id: string }) => db.select().from(productVariants).where(eq(productVariants.interchangeGroupId, ig.id)),
  },
  Product: {
    createdAt: (p: WithDates) => iso(p.createdAt),
    archivedAt: (p: WithDates) => iso(p.archivedAt),
    publicDisplayName: (p: { name: string; publicName: string | null }) =>
      p.publicName ?? p.name,
    variants: async (p: { id: string; variants?: unknown[] }) => {
      if (Array.isArray(p.variants)) return p.variants;
      return db.select().from(productVariants).where(eq(productVariants.productId, p.id));
    },
  },
  ProductVariant: {
    priceTiers: (v: { id: string }) => products.getPriceTiers(v.id),
    bundleComponents: (v: { id: string }) => products.getBundleComponents(v.id),
    product: (v: { productId: string }) => products.getProduct(v.productId),
  },
  BundleComponent: {
    componentVariant: (bc: { componentVariantId: string }) =>
      products.getVariant(bc.componentVariantId),
  },

  Query: {
    locationVariantOptions: async (
      _: unknown,
      args: products.LocationVariantFilters,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "location.edit");
      return products.locationVariantOptions(args);
    },
    categories: async (_: unknown, __: unknown, ctx: GraphQLContext) => {
      await requirePermission(ctx, "product.edit");
      return products.listCategories();
    },
    interchangeGroups: async (_: unknown, __: unknown, ctx: GraphQLContext) => {
      await requirePermission(ctx, "product.edit");
      return products.listInterchangeGroups();
    },
    products: async (
      _: unknown,
      args: { search?: string | null; includeArchived?: boolean },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.edit");
      return products.listProducts(args);
    },
    product: async (_: unknown, args: { id: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "product.edit");
      try {
        return await products.getProduct(args.id);
      } catch (e) {
        if (e instanceof products.ProductError && e.code === "PRODUCT_NOT_FOUND") return null;
        asGraphQLError(e);
      }
    },
    searchVariants: async (_: unknown, args: { search: string; limit?: number | null }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "product.edit");
      return products.searchVariants(args.search, args.limit ?? 50);
    },
  },

  Mutation: {
    createCategory: async (_: unknown, args: Record<string, unknown>, ctx: GraphQLContext) => {
      await requirePermission(ctx, "product.create");
      try {
        return await products.createCategory(args as never);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updateCategory: async (
      _: unknown,
      args: { id: string } & Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.edit");
      const { id, ...patch } = args;
      try {
        return await products.updateCategory(id, patch as never);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    setCategoryArchived: async (
      _: unknown,
      args: { id: string; archived: boolean },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.archive");
      try {
        return await products.setCategoryArchived(args.id, args.archived);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    deleteCategory: async (
      _: unknown,
      args: { id: string },
      ctx: GraphQLContext,
    ): Promise<boolean> => {
      await requirePermission(ctx, "product.edit");
      try {
        await products.deleteCategory(args.id);
        return true;
      } catch (e) {
        asGraphQLError(e);
      }
    },

    createInterchangeGroup: async (_: unknown, args: Record<string, unknown>, ctx: GraphQLContext) => {
      await requirePermission(ctx, "product.create");
      try {
        return await products.createInterchangeGroup(args as never);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updateInterchangeGroup: async (
      _: unknown,
      args: { id: string } & Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.edit");
      const { id, ...patch } = args;
      try {
        return await products.updateInterchangeGroup(id, patch as never);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    setInterchangeGroupArchived: async (
      _: unknown,
      args: { id: string; archived: boolean },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.archive");
      try {
        return await products.setInterchangeGroupArchived(args.id, args.archived);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    deleteInterchangeGroup: async (
      _: unknown,
      args: { id: string },
      ctx: GraphQLContext,
    ): Promise<boolean> => {
      await requirePermission(ctx, "product.edit");
      try {
        await products.deleteInterchangeGroup(args.id);
        return true;
      } catch (e) {
        asGraphQLError(e);
      }
    },
    setVariantsInterchangeGroup: async (
      _: unknown,
      args: { groupId: string | null; variantIds: string[] },
      ctx: GraphQLContext,
    ): Promise<boolean> => {
      await requirePermission(ctx, "product.edit");
      try {
        await products.setVariantsInterchangeGroup(args.groupId, args.variantIds);
        return true;
      } catch (e) {
        asGraphQLError(e);
      }
    },

    createProduct: async (_: unknown, args: Record<string, unknown> & { variants: products.VariantInput[] }, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "product.create");
      if (args.variants.some(variant => variant.preferredLocationId != null)) {
        await requirePermission(ctx, "product.edit");
      }
      try {
        return await products.createProduct({
          ...args,
          createdByUserId: viewer.userId,
        } as Parameters<typeof products.createProduct>[0]);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updateProduct: async (
      _: unknown,
      args: { id: string } & Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.edit");
      if (args.taxRateBps !== undefined || args.priceMode !== undefined) {
        await requirePermission(ctx, "product.edit_tax");
      }
      const { id, ...patch } = args;
      try {
        return await products.updateProduct(id, patch as never);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    setProductArchived: async (
      _: unknown,
      args: { id: string; archived: boolean },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.archive");
      try {
        return await products.setProductArchived(args.id, args.archived);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    hardDeleteProduct: async (
      _: unknown,
      args: { id: string },
      ctx: GraphQLContext,
    ): Promise<boolean> => {
      await requirePermission(ctx, "product.hard_delete");
      try {
        await products.hardDeleteProduct(args.id);
        return true;
      } catch (e) {
        asGraphQLError(e);
      }
    },
    mergeProducts: async (
      _: unknown,
      args: {
        targetId: string;
        sourceIds: string[];
        labels?: { variantId: string; label?: string | null }[] | null;
      },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.edit");
      await requirePermission(ctx, "product.hard_delete");
      try {
        return await products.mergeProducts(
          args.targetId,
          args.sourceIds,
          (args.labels ?? undefined)?.map((l) => ({
            variantId: l.variantId,
            label: l.label ?? null,
          })),
        );
      } catch (e) {
        asGraphQLError(e);
      }
    },
    moveVariants: async (
      _: unknown,
      args: {
        targetId: string;
        variantIds: string[];
        labels?: { variantId: string; label?: string | null }[] | null;
      },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.edit");
      try {
        return await products.moveVariants(
          args.targetId,
          args.variantIds,
          (args.labels ?? undefined)?.map((l) => ({
            variantId: l.variantId,
            label: l.label ?? null,
          })),
        );
      } catch (e) {
        asGraphQLError(e);
      }
    },
    splitProduct: async (
      _: unknown,
      args: {
        sourceId: string;
        name: string;
        publicName?: string | null;
        variantIds: string[];
        labels?: { variantId: string; label?: string | null }[] | null;
      },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requirePermission(ctx, "product.create");
      await requirePermission(ctx, "product.edit");
      try {
        return await products.splitProduct({
          sourceId: args.sourceId,
          name: args.name,
          publicName: args.publicName ?? null,
          variantIds: args.variantIds,
          labels: (args.labels ?? undefined)?.map((l) => ({
            variantId: l.variantId,
            label: l.label ?? null,
          })),
          createdByUserId: viewer.userId,
        });
      } catch (e) {
        asGraphQLError(e);
      }
    },

    addVariant: async (
      _: unknown,
      args: { productId: string; variant: products.VariantInput },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.edit");
      try {
        return await products.addVariant(args.productId, args.variant);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updateVariant: async (
      _: unknown,
      args: { id: string } & Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.edit");
      if (args.priceMinor !== undefined) await requirePermission(ctx, "product.edit_price");
      if (args.costMinor !== undefined) await requirePermission(ctx, "product.edit_cost");
      const { id, ...patch } = args;
      try {
        return await products.updateVariant(id, patch as never);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    deleteVariant: async (
      _: unknown,
      args: { id: string },
      ctx: GraphQLContext,
    ): Promise<boolean> => {
      await requirePermission(ctx, "product.edit");
      try {
        await products.deleteVariant(args.id);
        return true;
      } catch (e) {
        asGraphQLError(e);
      }
    },
    setPriceTiers: async (
      _: unknown,
      args: { variantId: string; tiers: { minQty: number; priceMinor: number }[] },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.edit_price");
      try {
        return await products.setPriceTiers(args.variantId, args.tiers);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    setBundleComponents: async (
      _: unknown,
      args: {
        bundleVariantId: string;
        components: { componentVariantId: string; qty: number }[];
      },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "product.edit");
      try {
        return await products.setBundleComponents(args.bundleVariantId, args.components);
      } catch (e) {
        asGraphQLError(e);
      }
    },
  },
};
