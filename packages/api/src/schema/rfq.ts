import { GraphQLError } from "graphql";
import { requirePermission } from "../lib/authz.ts";
import type { GraphQLContext } from "../lib/context.ts";
import { findRfqInvoiceReview } from "../services/invoice-review-service.ts";
import * as rfqService from "../services/rfq-service.ts";

export const typeDefs = /* GraphQL */ `
  enum RfqStatus { draft sent received awarded cancelled }

  type RequestForQuotation {
    id: ID!
    rfqNumber: String!
    purchaseId: ID
    hasInvoiceReview: Boolean!
    vendorId: ID
    snapshotVendorName: String!
    date: String!
    dueDate: String
    status: RfqStatus!
    memo: String
    termsAndConditions: String
    createdByUserId: ID
    createdAt: String!
    updatedAt: String!
    sections: [RfqSection!]!
    items: [RfqItem!]!
  }

  type RfqSection {
    id: ID!
    rfqId: ID!
    name: String!
    sortOrder: Int!
    items: [RfqItem!]!
  }

  type RfqItem {
    id: ID!
    rfqId: ID!
    sectionId: ID
    requisitionItemId: ID
    reorderSuggestionId: ID
    variantId: ID
    description: String
    qtyRequested: Float!
    targetUnitCostMinor: Float!
    quotedUnitCostMinor: Float!
    sortOrder: Int!
  }

  type RfqSnapshot {
    "Token for the exact saved RFQ header, sections, lines and workflow links returned here."
    editToken: String!
    rfq: RequestForQuotation!
  }

  extend type Query {
    rfqs(status: RfqStatus): [RequestForQuotation!]!
    rfq(id: ID!): RequestForQuotation
    rfqSnapshot(id: ID!): RfqSnapshot
  }

  input RfqDraftLineEdit {
    "Omit to append a new line."
    id: ID
    "Omit to keep the current section, pass null to ungroup, or name a section to use or append."
    sectionName: String
    requisitionItemId: ID
    variantId: ID
    description: String
    qtyRequested: Float
    "Omit to keep the current budget estimate (or inherit a linked requisition's estimate on a new line); pass null or 0 to clear."
    targetUnitCostMinor: Float
  }

  input RfqDraftEdit {
    id: ID!
    editToken: String!
    vendorId: ID
    memo: String
    dueDate: String
    termsAndConditions: String
    lines: [RfqDraftLineEdit!]
    "Line IDs to remove atomically from this draft."
    removeLineIds: [ID!]
  }

  input ImportRfqItemInput {
    requisitionItemId: ID!
    variantId: ID
    description: String
    qtyRequested: Float!
    targetUnitCostMinor: Float!
  }

  extend type Mutation {
    createRfq(
      vendorId: ID
      snapshotVendorName: String
      date: String!
      dueDate: String
      memo: String
      termsAndConditions: String
    ): RequestForQuotation!

    createRfqFromRequisitions(
      vendorId: ID
      snapshotVendorName: String
      date: String!
      dueDate: String
      memo: String
      termsAndConditions: String
      requisitionItemIds: [ID!]!
    ): RequestForQuotation!

    importRfqItemsFromRequisition(
      rfqId: ID!
      items: [ImportRfqItemInput!]!
    ): RequestForQuotation!

    updateRfq(
      id: ID!
      vendorId: ID
      snapshotVendorName: String
      date: String
      dueDate: String
      status: RfqStatus
      expectedStatus: RfqStatus
      memo: String
      termsAndConditions: String
    ): RequestForQuotation!

    "Apply header and line changes atomically to a current draft."
    editRfqDraft(input: RfqDraftEdit!): RfqSnapshot!

    deleteRfq(id: ID!, draftOnly: Boolean = false): Boolean!

    createRfqSection(rfqId: ID!, name: String!): RfqSection!
    updateRfqSection(id: ID!, name: String!): RfqSection!
    deleteRfqSection(id: ID!): Boolean!
    reorderRfqSections(rfqId: ID!, orderedIds: [ID!]!): [RfqSection!]!

    createRfqItem(
      rfqId: ID!
      sectionId: ID
      requisitionItemId: ID
      variantId: ID
      description: String
      qtyRequested: Float!
      targetUnitCostMinor: Float
      quotedUnitCostMinor: Float
    ): RfqItem!

    updateRfqItem(
      id: ID!
      sectionId: ID
      variantId: ID
      description: String
      qtyRequested: Float
      targetUnitCostMinor: Float
      quotedUnitCostMinor: Float
    ): RfqItem!

    deleteRfqItem(id: ID!): Boolean!
    reorderRfqItems(rfqId: ID!, orderedIds: [ID!]!): [RfqItem!]!

    convertRfqToPurchase(rfqId: ID!, vendorId: ID): Purchase!
  }
`;

/** Serialize DB timestamps as ISO strings (graphql String has no Date support). */
const iso = (v: Date | string | null | undefined): string | null =>
  v ? new Date(v).toISOString() : null;

type RfqRow = Awaited<ReturnType<typeof rfqService.getRfq>> &
  Partial<Awaited<ReturnType<typeof rfqService.getRfqSnapshot>>["rfq"]>;

function asGraphQLError(error: unknown): never {
  if (error instanceof rfqService.RfqError) throw new GraphQLError(error.message, { extensions: { code: error.code } });
  throw error;
}

export const resolvers = {
  RequestForQuotation: {
    purchaseId: (r: RfqRow) => r.purchaseId === undefined ? rfqService.findRfqPurchaseId(r.id) : r.purchaseId,
    hasInvoiceReview: async (r: RfqRow) => r.hasInvoiceReview ?? !!(await findRfqInvoiceReview(r.id)),
    createdAt: (r: RfqRow) => iso(r.createdAt),
    updatedAt: (r: RfqRow) => iso(r.updatedAt),
    sections: (r: RfqRow) => r.sections ?? rfqService.listSections(r.id),
    items: (r: RfqRow) => r.items ?? rfqService.listItems(r.id),
  },
  RfqSection: {
    items: (parent: any) => rfqService.listSectionItems(parent.id),
  },
  Query: {
    rfqs: async (_: any, args: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return rfqService.listRfqs(args);
    },
    rfq: async (_: any, { id }: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await rfqService.getRfq(id);
      } catch (e: any) {
        if (e.code === "RFQ_NOT_FOUND") return null;
        throw e;
      }
    },
    rfqSnapshot: async (_: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await rfqService.getRfqSnapshot(id);
      } catch (error) {
        if (error instanceof rfqService.RfqError && error.code === "RFQ_NOT_FOUND") return null;
        asGraphQLError(error);
      }
    },
  },
  Mutation: {
    createRfq: async (_: any, args: any, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "purchase.create");
      return rfqService.createRfq({ ...args, createdByUserId: viewer.userId });
    },
    createRfqFromRequisitions: async (_: any, args: any, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "purchase.create");
      return rfqService.createRfqFromRequisitions({
        ...args,
        createdByUserId: viewer.userId,
      });
    },
    importRfqItemsFromRequisition: async (_: any, args: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return rfqService.importRfqItemsFromRequisition(args);
    },
    updateRfq: async (_: any, args: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await rfqService.updateRfq(args.id, args);
      } catch (error) {
        asGraphQLError(error);
      }
    },
    editRfqDraft: async (_: unknown, { input }: { input: Parameters<typeof rfqService.editDraft>[0] }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await rfqService.editDraft(input);
      } catch (error) {
        asGraphQLError(error);
      }
    },
    deleteRfq: async (_: unknown, { id, draftOnly }: { id: string; draftOnly?: boolean | null }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        await rfqService.deleteRfq(id, draftOnly ?? false);
      } catch (error) {
        asGraphQLError(error);
      }
      return true;
    },
    createRfqSection: async (_: any, args: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return rfqService.createSection(args.rfqId, args.name);
    },
    updateRfqSection: async (_: any, args: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return rfqService.updateSection(args.id, args.name);
    },
    deleteRfqSection: async (_: any, { id }: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      await rfqService.deleteSection(id);
      return true;
    },
    reorderRfqSections: async (_: any, args: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return rfqService.reorderSections(args.rfqId, args.orderedIds);
    },
    createRfqItem: async (_: any, args: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return rfqService.createItem(args);
    },
    updateRfqItem: async (_: any, args: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return rfqService.updateItem(args.id, args);
    },
    deleteRfqItem: async (_: any, { id }: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      await rfqService.deleteItem(id);
      return true;
    },
    reorderRfqItems: async (_: any, args: any, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return rfqService.reorderItems(args.rfqId, args.orderedIds);
    },
    convertRfqToPurchase: async (_: any, args: any, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "purchase.create");
      return rfqService.convertRfqToPurchase({
        rfqId: args.rfqId,
        vendorId: args.vendorId,
        createdByUserId: viewer.userId,
      });
    },
  },
};
