// Vendor catalog GraphQL domain: the vendor-pricelist reference DB. Rows are
// reference-only (never sellable SKUs); an optional link to a product variant
// powers PO creation and cross-vendor price compare. File ingest previews via
// the multipart POST /catalog-imports route; the clerk confirms through
// `confirmCatalogImport` here.

import { GraphQLError } from "graphql";
import { requireAuth, requirePermission, resolvePermissions } from "../lib/authz.ts";
import type { GraphQLContext } from "../lib/context.ts";
import { WorkflowError } from "../services/agent-service.ts";
import { checkLlmHealth } from "../services/catalog-extract-service.ts";
import {
  confirmCatalogImport,
  type AcceptedCatalogRow,
} from "../services/catalog-import-service.ts";
import * as catalog from "../services/vendor-catalog-service.ts";
import * as tasks from "../services/catalog-task-service.ts";
import * as vendorService from "../services/vendor-service.ts";

export const typeDefs = /* GraphQL */ `
  "One vendor's pricelist row — reference only, never a sellable SKU."
  type VendorCatalogItem {
    id: ID!
    vendorId: ID!
    "The vendor's own SKU / part number; empty when unknown."
    vendorCode: String!
    name: String!
    "Free-text unit as printed (pcs, dus, koli, roll, ...)."
    unitText: String
    "IDR unit price (literal rupiah)."
    priceMinor: Float!
    moq: Int
    leadTimeDays: Int
    validFrom: String
    validTo: String
    isActive: Boolean!
    mappedVariantId: ID
    note: String
    lastSeenAt: String
    archivedAt: String
    createdAt: String!
    updatedAt: String!
    "True when past validTo or unseen for 90+ days."
    isStale: Boolean!
    vendor: Vendor
    mappedVariant: ProductVariant
  }

  type VendorCatalogPrice {
    id: ID!
    itemId: ID!
    priceMinor: Float!
    validFrom: String
    createdAt: String!
  }

  "Audit row for one file → preview → confirm import cycle."
  type VendorCatalogImport {
    id: ID!
    vendorId: ID!
    fileName: String
    status: String!
    rowCount: Int!
    modelUsed: String
    errorCode: String
    errorMessage: String
    createdAt: String!
  }

  "One vendor's price for a variant we stock, cheapest first."
  type CatalogPriceComparison {
    item: VendorCatalogItem!
    vendorName: String!
    stale: Boolean!
  }

  "One accepted row for confirmCatalogImport."
  input CatalogImportRowInput {
    vendorCode: String!
    name: String!
    unitText: String
    priceMinor: Float
    moq: Int
    note: String
    matchedItemId: ID
  }

  "Summary of what a confirm wrote."
  type CatalogImportResult {
    created: Int!
    updated: Int!
    skipped: Int!
  }

  type CatalogTaskSummary {
    id: ID!
    vendorId: ID!
    vendorName: String!
    fileName: String!
    status: String!
    modelUsed: String
    createdAt: String!
    revision: Int!
    running: Boolean!
  }

  type CatalogTaskVendor { id: ID!, name: String! }

  type CatalogTaskEvent {
    id: ID!
    kind: String!
    message: String!
    author: String
    revision: Int
    createdAt: String!
  }

  type CatalogTaskRow {
    key: String!
    vendorCode: String!
    name: String!
    unitText: String!
    priceMinor: Float
    moq: Int
    note: String!
    selected: Boolean!
    excluded: Boolean
    priceCorrected: Boolean
    matchedItemId: ID
    matchedName: String
    oldPriceMinor: Float
    issues: [String!]!
    source: CatalogWorkbookSource
  }

  type CatalogWorkbookSource { sheet: String!, row: Int!, priceCell: String! }
  type CatalogWorkbookSheet { name: String!, firstRow: Int!, lastRow: Int!, headerRow: Int!, looksLikePricelist: Boolean! }
  type CatalogWorkbookColumn { column: String!, label: String! }
  type CatalogWorkbookCell { column: String!, text: String! }
  type CatalogWorkbookSample { row: Int!, values: [CatalogWorkbookCell!]! }

  type CatalogWorkbookMapping {
    sheet: String!
    headerRow: Int!
    firstRow: Int!
    lastRow: Int
    vendorCode: String!
    name: String
    unit: String
    price: String!
    moq: String
    pack: String
    defaultUnit: String
  }

  input CatalogWorkbookMappingInput {
    sheet: String!
    headerRow: Int!
    firstRow: Int!
    lastRow: Int
    vendorCode: String!
    name: String
    unit: String
    price: String!
    moq: String
    pack: String
    defaultUnit: String
  }

  type CatalogWorkbookPreview {
    sheets: [CatalogWorkbookSheet!]!
    sheet: String!
    columns: [CatalogWorkbookColumn!]!
    sample: [CatalogWorkbookSample!]!
    suggested: CatalogWorkbookMapping!
    requiresMapping: Boolean!
  }

  type CatalogWorkbookSuggestion { mapping: CatalogWorkbookMapping!, message: String! }

  input CatalogTaskRowEdit {
    key: String!
    vendorCode: String!
    name: String!
    unitText: String!
    priceMinor: Float
    moq: Int
    note: String!
    selected: Boolean!
  }

  type CatalogTaskReview { rows: [CatalogTaskRow!]!, warnings: [String!]! }

  type CatalogTask {
    id: ID!
    vendorId: ID!
    vendorName: String!
    fileName: String!
    status: String!
    modelUsed: String
    createdAt: String!
    revision: Int!
    running: Boolean!
    activeRunId: ID
    errorMessage: String
    acceptsCorrections: Boolean!
    isWorkbook: Boolean!
    workbookMapping: CatalogWorkbookMapping
    approvalCount: Int!
    question: String
    rows: [CatalogTaskRow!]!
    warnings: [String!]!
    events: [CatalogTaskEvent!]!
  }

  extend type Query {
    "Reference pricelist rows for a vendor."
    catalogItems(vendorId: ID!, search: String, includeArchived: Boolean): [VendorCatalogItem!]!
    catalogItem(id: ID!): VendorCatalogItem
    "Append-only price history for a catalog row."
    catalogPriceHistory(itemId: ID!): [VendorCatalogPrice!]!
    "Cheapest-first catalog prices linked to a variant, across vendors."
    catalogPriceCompare(variantId: ID!): [CatalogPriceComparison!]!
    "Import audit trail for a vendor."
    catalogImports(vendorId: ID!): [VendorCatalogImport!]!
    "True when the configured LLM endpoint answers (Settings page probe)."
    llmHealth: Boolean!
    catalogTasks: [CatalogTaskSummary!]!
    catalogTaskVendors: [CatalogTaskVendor!]!
    catalogTask(id: ID!): CatalogTask!
    catalogTaskRevision(id: ID!, revision: Int!): CatalogTaskReview!
    catalogWorkbook(id: ID!, sheet: String, headerRow: Int): CatalogWorkbookPreview!
  }

  extend type Mutation {
    createCatalogItem(
      vendorId: ID!
      vendorCode: String
      name: String!
      unitText: String
      priceMinor: Float!
      moq: Int
      leadTimeDays: Int
      validFrom: String
      validTo: String
      mappedVariantId: ID
      note: String
    ): VendorCatalogItem!
    updateCatalogItem(
      id: ID!
      vendorCode: String
      name: String
      unitText: String
      priceMinor: Float
      moq: Int
      leadTimeDays: Int
      validFrom: String
      validTo: String
      isActive: Boolean
      note: String
    ): VendorCatalogItem!
    setCatalogItemArchived(id: ID!, archived: Boolean!): VendorCatalogItem!
    "Permanent delete (reference row only; variant links are SET NULL-safe)."
    hardDeleteCatalogItem(id: ID!): Boolean!
    "Link a catalog row to one of our variants (also upserts the vendor code mapping)."
    linkCatalogItem(id: ID!, variantId: ID!): VendorCatalogItem!
    unlinkCatalogItem(id: ID!): VendorCatalogItem!
    """
    Confirm an import preview: accepted rows with matchedItemId update existing
    items (price change appends history), rows without create new ones.
    """
    confirmCatalogImport(importId: ID!, vendorId: ID!, rows: [CatalogImportRowInput!]!): CatalogImportResult!
    saveCatalogTaskReview(id: ID!, revision: Int!, rows: [CatalogTaskRowEdit!]!): CatalogTask!
    runCatalogTask(id: ID!, revision: Int!, correction: String): CatalogTask!
    cancelCatalogTask(id: ID!, runId: ID!): CatalogTask!
    deleteCatalogTask(id: ID!, revision: Int!): Boolean!
    suggestCatalogWorkbookMapping(id: ID!, mapping: CatalogWorkbookMappingInput!, instruction: String!): CatalogWorkbookSuggestion!
    mapCatalogWorkbook(id: ID!, revision: Int!, mapping: CatalogWorkbookMappingInput!, correction: String): CatalogTask!
    applyCatalogTask(id: ID!, revision: Int!): CatalogTask!
    sendCatalogTaskMessage(id: ID!, revision: Int!, message: String!): CatalogTask!
  }
`;

/** Map a VendorCatalogError to a GraphQLError; rethrow anything else. */
function asGraphQLError(e: unknown): never {
  if (e instanceof catalog.VendorCatalogError || e instanceof WorkflowError) {
    throw new GraphQLError(e.message, { extensions: { code: e.code } });
  }
  throw e;
}

async function requireCatalogRead(ctx: GraphQLContext) {
  const viewer = requireAuth(ctx);
  const permissions = await resolvePermissions(ctx);
  const key = (["vendor.catalog.manage", "purchase.edit", "purchase.create"] as const)
    .find((candidate) => permissions.has(candidate)) ?? "vendor.catalog.manage";
  await requirePermission(ctx, viewer.isRoot ? "vendor.catalog.manage" : key);
}

async function catalogTaskAction<T>(ctx: GraphQLContext, action: (userId: string) => Promise<T>) {
  const { userId } = await requirePermission(ctx, "vendor.catalog.import");
  try { return await action(userId); }
  catch (error) { asGraphQLError(error); }
}

type CatalogTaskRevisionArgs = { id: string; revision: number };
type WorkbookMapping = Parameters<typeof tasks.suggestCatalogWorkbookMapping>[1];

const iso = (v: Date | string | null | undefined): string | null =>
  v ? new Date(v).toISOString() : null;

type ItemRow = Awaited<ReturnType<typeof catalog.getCatalogItem>>;

export const resolvers = {
  VendorCatalogItem: {
    isStale: (c: ItemRow) => catalog.isCatalogRowStale(c),
    createdAt: (c: ItemRow) => iso(c.createdAt),
    updatedAt: (c: ItemRow) => iso(c.updatedAt),
    lastSeenAt: (c: ItemRow) => iso(c.lastSeenAt),
    archivedAt: (c: ItemRow) => iso(c.archivedAt),
    vendor: (c: ItemRow) => vendorService.getVendor(c.vendorId),
    mappedVariant: async (c: ItemRow) => {
      if (!c.mappedVariantId) return null;
      const { db } = await import("../lib/db.ts");
      const { productVariants } = await import("../db/schema/products.ts");
      const { eq } = await import("drizzle-orm");
      return db.query.productVariants.findFirst({
        where: eq(productVariants.id, c.mappedVariantId),
      });
    },
  },
  VendorCatalogPrice: {
    createdAt: (p: { createdAt: Date | string }) => iso(p.createdAt),
  },
  VendorCatalogImport: {
    createdAt: (i: { createdAt: Date | string }) => iso(i.createdAt),
  },

  Query: {
    catalogTasks: (_: unknown, __: unknown, ctx: GraphQLContext) => catalogTaskAction(ctx, tasks.listCatalogTasks),
    catalogTaskVendors: (_: unknown, __: unknown, ctx: GraphQLContext) => catalogTaskAction(ctx, () => vendorService.listVendors()),
    catalogTask: (_: unknown, { id }: { id: string }, ctx: GraphQLContext) => catalogTaskAction(ctx, () => tasks.getCatalogTask(id)),
    catalogTaskRevision: (_: unknown, { id, revision }: CatalogTaskRevisionArgs, ctx: GraphQLContext) =>
      catalogTaskAction(ctx, () => tasks.getCatalogTaskRevision(id, revision)),
    catalogWorkbook: (_: unknown, args: { id: string; sheet?: string; headerRow?: number }, ctx: GraphQLContext) =>
      catalogTaskAction(ctx, () => tasks.getCatalogWorkbook(args.id, args.sheet, args.headerRow)),
    catalogItems: async (
      _: unknown,
      args: { vendorId: string; search?: string | null; includeArchived?: boolean | null },
      ctx: GraphQLContext,
    ) => {
      await requireCatalogRead(ctx);
      return catalog.listCatalogItems(args.vendorId, {
        search: args.search ?? undefined,
        includeArchived: args.includeArchived ?? false,
      });
    },
    catalogItem: async (_: unknown, args: { id: string }, ctx: GraphQLContext) => {
      await requireCatalogRead(ctx);
      try {
        return await catalog.getCatalogItem(args.id);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    catalogPriceHistory: async (_: unknown, args: { itemId: string }, ctx: GraphQLContext) => {
      await requireCatalogRead(ctx);
      return catalog.listCatalogPriceHistory(args.itemId);
    },
    catalogPriceCompare: async (_: unknown, args: { variantId: string }, ctx: GraphQLContext) => {
      await requireCatalogRead(ctx);
      return catalog.compareCatalogPrices(args.variantId);
    },
    catalogImports: async (_: unknown, args: { vendorId: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "vendor.catalog.manage");
      return catalog.listCatalogImports(args.vendorId);
    },
    llmHealth: async (_: unknown, _args: unknown, ctx: GraphQLContext) => {
      await requirePermission(ctx, "vendor.catalog.manage");
      return checkLlmHealth();
    },
  },

  Mutation: {
    saveCatalogTaskReview: (_: unknown, args: CatalogTaskRevisionArgs & { rows: Parameters<typeof tasks.saveCatalogTaskReview>[2] }, ctx: GraphQLContext) =>
      catalogTaskAction(ctx, (userId) => tasks.saveCatalogTaskReview(args.id, args.revision, args.rows, userId)),
    runCatalogTask: (_: unknown, args: CatalogTaskRevisionArgs & { correction?: string | null }, ctx: GraphQLContext) =>
      catalogTaskAction(ctx, (userId) => tasks.runCatalogTask(args.id, args.revision, args.correction ?? null, userId)),
    cancelCatalogTask: (_: unknown, { id, runId }: { id: string; runId: string }, ctx: GraphQLContext) =>
      catalogTaskAction(ctx, (userId) => tasks.cancelCatalogTask(id, runId, userId)),
    deleteCatalogTask: (_: unknown, { id, revision }: CatalogTaskRevisionArgs, ctx: GraphQLContext) =>
      catalogTaskAction(ctx, async () => {
        await tasks.deleteCatalogTask(id, revision);
        return true;
      }),
    suggestCatalogWorkbookMapping: (_: unknown, args: { id: string; mapping: WorkbookMapping; instruction: string }, ctx: GraphQLContext) =>
      catalogTaskAction(ctx, () => tasks.suggestCatalogWorkbookMapping(args.id, args.mapping, args.instruction)),
    mapCatalogWorkbook: (_: unknown, args: CatalogTaskRevisionArgs & { mapping: WorkbookMapping; correction?: string | null }, ctx: GraphQLContext) =>
      catalogTaskAction(ctx, (userId) => tasks.runCatalogTask(args.id, args.revision, args.correction ?? null, userId, args.mapping)),
    applyCatalogTask: (_: unknown, { id, revision }: CatalogTaskRevisionArgs, ctx: GraphQLContext) =>
      catalogTaskAction(ctx, (userId) => tasks.applyCatalogTask(id, revision, userId)),
    sendCatalogTaskMessage: (_: unknown, { id, revision, message }: CatalogTaskRevisionArgs & { message: string }, ctx: GraphQLContext) =>
      catalogTaskAction(ctx, (userId) => tasks.sendCatalogTaskMessage(id, revision, message, userId)),
    createCatalogItem: async (
      _: unknown,
      args: {
        vendorId: string;
        vendorCode?: string;
        name: string;
        unitText?: string;
        priceMinor: number;
        moq?: number;
        leadTimeDays?: number;
        validFrom?: string;
        validTo?: string;
        mappedVariantId?: string;
        note?: string;
      },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requirePermission(ctx, "vendor.catalog.manage");
      try {
        return await catalog.createCatalogItem(args, viewer.userId);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updateCatalogItem: async (
      _: unknown,
      args: { id: string } & catalog.UpdateCatalogItemInput,
      ctx: GraphQLContext,
    ) => {
      const viewer = await requirePermission(ctx, "vendor.catalog.manage");
      try {
        const { id, ...patch } = args;
        return await catalog.updateCatalogItem(id, patch, viewer.userId);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    setCatalogItemArchived: async (
      _: unknown,
      args: { id: string; archived: boolean },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "vendor.catalog.manage");
      try {
        return await catalog.setCatalogItemArchived(args.id, args.archived);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    hardDeleteCatalogItem: async (
      _: unknown,
      args: { id: string },
      ctx: GraphQLContext,
    ): Promise<boolean> => {
      await requirePermission(ctx, "vendor.hard_delete");
      try {
        await catalog.hardDeleteCatalogItem(args.id);
        return true;
      } catch (e) {
        asGraphQLError(e);
      }
    },
    linkCatalogItem: async (
      _: unknown,
      args: { id: string; variantId: string },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "vendor.catalog.manage");
      try {
        return await catalog.linkCatalogItem(args.id, args.variantId);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    unlinkCatalogItem: async (_: unknown, args: { id: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "vendor.catalog.manage");
      try {
        return await catalog.unlinkCatalogItem(args.id);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    confirmCatalogImport: async (
      _: unknown,
      args: { importId: string; vendorId: string; rows: AcceptedCatalogRow[] },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requirePermission(ctx, "vendor.catalog.import");
      try {
        return await confirmCatalogImport(
          { importId: args.importId, vendorId: args.vendorId, rows: args.rows ?? [] },
          viewer.userId,
        );
      } catch (e) {
        asGraphQLError(e);
      }
    },
  },
};
