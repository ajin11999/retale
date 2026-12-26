import { GraphQLError } from "graphql";
import { requireAuth, requirePermission, resolvePermissions } from "../lib/authz.ts";
import type { GraphQLContext } from "../lib/context.ts";
import type { PermissionKey } from "../lib/permissions.ts";
import * as service from "../services/order-dump-service.ts";

export const typeDefs = /* GraphQL */ `
  enum OrderDumpStatus {
    pending
    processed
    ignored_duplicate
    dismissed
  }

  enum OrderDumpSource {
    pos
    console
    cast
  }

  enum OrderDumpTargetType {
    requisition
    rfq
    purchase
  }

  type OrderDump {
    id: ID!
    clientDumpId: String
    rawText: String!
    status: OrderDumpStatus!
    source: OrderDumpSource!
    posId: ID
    posCode: String
    posLocationId: ID
    capturedAt: String!
    resolvedVariantId: ID
    resolvedVariantSku: String
    resolvedVariantName: String
    targetRefType: OrderDumpTargetType
    targetRefId: ID
    resolutionNote: String
    createdByUserId: ID
    createdByName: String
    resolvedByUserId: ID
    resolvedAt: String
    createdAt: String!
    updatedAt: String!
  }

  input OrderDumpEntryInput {
    rawText: String!
    capturedAt: String
    clientDumpId: String
  }

  input AddOrderDumpsInput {
    "Multi-line raw text (split on newlines into separate dump entries)."
    text: String
    "Explicit entries with per-line capturedAt / clientDumpId (used by POS offline queue)."
    entries: [OrderDumpEntryInput!]
    source: OrderDumpSource
    posId: ID
  }

  input ResolveOrderDumpInput {
    id: ID!
    status: OrderDumpStatus!
    resolvedVariantId: ID
    targetRefType: OrderDumpTargetType
    targetRefId: ID
    resolutionNote: String
  }

  input OrderDumpVariantCheckInput {
    variantId: ID!
    capturedAt: String
  }

  type OrderDumpRequisitionMatch {
    requisitionId: ID!
    requisitionName: String!
    status: RequisitionStatus!
    requisitionItemId: ID!
    qtyRequested: Float!
    qtyOrdered: Float!
    remainingQty: Float!
  }

  type OrderDumpRfqMatch {
    rfqId: ID!
    rfqNumber: String!
    status: RfqStatus!
    vendorId: ID
    vendorName: String!
    rfqItemId: ID!
    qtyRequested: Float!
  }

  type OrderDumpPurchaseMatch {
    purchaseId: ID!
    sourceDocument: String
    vendorId: ID
    vendorName: String!
    date: String!
    qtyOrdered: Float!
    qtyDelivered: Float!
    remainingQty: Float!
  }

  type OrderDumpDeliveryMatch {
    deliveryId: ID!
    purchaseId: ID!
    vendorName: String!
    qtyReceived: Float!
    deliveredAt: String!
    afterCapture: Boolean!
  }

  type OrderDumpLocationStock {
    locationId: ID
    locationName: String
    qty: Float!
  }

  type OrderDumpMovementSummary {
    type: StockMovementType!
    qtyDelta: Float!
    locationId: ID
    reason: String
    createdAt: String!
  }

  type OrderDumpVariantCheck {
    variantId: ID!
    capturedAt: String
    productId: ID!
    productName: String!
    variantLabel: String
    sku: String!
    primaryVendorId: ID
    primaryVendorName: String
    totalQty: Float!
    preferredLocationId: ID
    preferredLocationName: String
    locations: [OrderDumpLocationStock!]!
    movementsSinceCaptureCount: Int!
    netQtyDeltaSinceCapture: Float!
    movementsSinceCapture: [OrderDumpMovementSummary!]!
    safeAutoAdjust: Boolean!
    safeAutoAdjustLocationId: ID
    stockCalibrationHoldReason: String
    openRequisitions: [OrderDumpRequisitionMatch!]!
    activeRfqs: [OrderDumpRfqMatch!]!
    openPurchases: [OrderDumpPurchaseMatch!]!
    recentDeliveries: [OrderDumpDeliveryMatch!]!
  }

  extend type Query {
    orderDumps(status: OrderDumpStatus, search: String, limit: Int): [OrderDump!]!
    orderDumpVariantChecks(items: [OrderDumpVariantCheckInput!]!): [OrderDumpVariantCheck!]!
  }

  extend type Mutation {
    addOrderDumps(input: AddOrderDumpsInput!): [OrderDump!]!
    updateOrderDump(
      id: ID!
      rawText: String
      status: OrderDumpStatus
      resolutionNote: String
    ): OrderDump!
    deleteOrderDump(id: ID!): Boolean!
    resolveOrderDumps(resolutions: [ResolveOrderDumpInput!]!): [OrderDump!]!
  }
`;

async function requireAnyPermission(
  ctx: GraphQLContext,
  candidates: readonly PermissionKey[],
) {
  const viewer = requireAuth(ctx);
  const permissions = await resolvePermissions(ctx);
  const key =
    candidates.find((candidate) => permissions.has(candidate)) ??
    candidates[0]!;
  return requirePermission(ctx, viewer.isRoot ? candidates[0]! : key);
}

async function domainResult<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    if (error instanceof service.OrderDumpError) {
      throw new GraphQLError(error.message, {
        extensions: { code: error.code },
      });
    }
    throw error;
  }
}

export const resolvers = {
  OrderDump: {
    capturedAt: (row: { capturedAt: Date }) => row.capturedAt.toISOString(),
    resolvedAt: (row: { resolvedAt: Date | null }) =>
      row.resolvedAt?.toISOString() ?? null,
    createdAt: (row: { createdAt: Date }) => row.createdAt.toISOString(),
    updatedAt: (row: { updatedAt: Date }) => row.updatedAt.toISOString(),
  },
  Query: {
    orderDumps: async (
      _: unknown,
      args: { status?: service.OrderDumpStatus | null; search?: string | null; limit?: number | null },
      ctx: GraphQLContext,
    ) => {
      await requireAnyPermission(ctx, ["purchase.edit", "purchase.create"]);
      return domainResult(service.listOrderDumps(args));
    },
    orderDumpVariantChecks: async (
      _: unknown,
      args: { items: service.OrderDumpVariantCheckInput[] },
      ctx: GraphQLContext,
    ) => {
      await requireAnyPermission(ctx, ["purchase.edit", "purchase.create"]);
      return domainResult(service.checkVariantsForOrderDumps(args.items));
    },
  },
  Mutation: {
    addOrderDumps: async (
      _: unknown,
      args: { input: service.AddOrderDumpsInput },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requireAnyPermission(ctx, [
        "order.create_pos",
        "purchase.create",
        "purchase.edit",
      ]);
      return domainResult(service.addOrderDumps(args.input, viewer.userId));
    },
    updateOrderDump: async (
      _: unknown,
      args: {
        id: string;
        rawText?: string | null;
        status?: service.OrderDumpStatus | null;
        resolutionNote?: string | null;
      },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requireAnyPermission(ctx, [
        "purchase.edit",
        "purchase.create",
      ]);
      return domainResult(service.updateOrderDump(args, viewer.userId));
    },
    deleteOrderDump: async (
      _: unknown,
      args: { id: string },
      ctx: GraphQLContext,
    ) => {
      await requireAnyPermission(ctx, ["purchase.edit", "purchase.create"]);
      await domainResult(service.deleteOrderDump(args.id));
      return true;
    },
    resolveOrderDumps: async (
      _: unknown,
      args: { resolutions: service.ResolveOrderDumpInput[] },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requireAnyPermission(ctx, [
        "purchase.edit",
        "purchase.create",
      ]);
      return domainResult(service.resolveOrderDumps(args.resolutions, viewer.userId));
    },
  },
};
