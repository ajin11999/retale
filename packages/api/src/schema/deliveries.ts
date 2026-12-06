// Deliveries GraphQL domain: draft a goods receipt, edit its hierarchical cost
// tree, and commit it — the only operation in the API that turns a purchase
// order into stock. Money / qty are Float (integer minor units / smallest-unit
// counts; Float is exact past 2^31).

import { GraphQLError } from "graphql";
import { requirePermission } from "../lib/authz.ts";
import type { GraphQLContext } from "../lib/context.ts";
import * as deliveries from "../services/delivery-service.ts";
import * as locations from "../services/location-service.ts";
import { PurchaseError } from "../services/purchase-service.ts";
import * as vendorService from "../services/vendor-service.ts";

export const typeDefs = /* GraphQL */ `
  enum DeliveryStatus { draft delivered cancelled }

  """
  One delivery note = one delivery. A transit hop banks freight against the PO
  lines it carries (no stock); an arrival receives stock at the warehouse and
  picks up the accumulated transit cost.
  """
  enum DeliveryKind { transit arrival }

  type PurchaseDelivery {
    id: ID!
    kind: DeliveryKind!
    date: String!
    biller: String
    "Where stock lands on commit. Always null for a transit delivery."
    targetLocationId: ID
    usePreferredLocations: Boolean!
    targetLocation: Location
    "Set when this delivery is a receiving check tied to a single purchase."
    purchaseId: ID
    status: DeliveryStatus!
    deliveredAt: String
    "Denormalized charges total (freight/customs cost nodes only, excluding goods value) — for list views."
    totalCostMinor: Float!
    "Number of goods leaves (received product lines) — for list summaries."
    lineCount: Int!
    createdAt: String!
    updatedAt: String!
    items: [PurchaseDeliveryItem!]!
    "Per-leaf landed cost preview — line value + value-weighted freight share, exactly as commit will receive it."
    leafLandings: [DeliveryLeafLanding!]!
  }

  "What a single product leaf will be received at once freight is apportioned."
  type DeliveryLeafLanding {
    itemId: ID!
    qty: Float!
    baseCostMinor: Float!
    freightMinor: Float!
    "Accumulated transit-hop cost picked up on arrival (qty × pooled rate); 0 on a transit delivery."
    transitFreightMinor: Float!
    landedCostMinor: Float!
    landedUnitCostMinor: Float!
    isStock: Boolean!
  }

  type PurchaseDeliveryItem {
    id: ID!
    deliveryId: ID!
    "Null on a root node; otherwise the cost-tree parent."
    parentItemId: ID
    "Set only on a leaf — the purchase line this node receives against."
    purchaseItemId: ID
    "Set only on a cost node — the expedition this freight/customs cost is owed to."
    vendorId: ID
    "The resolved expedition vendor for a tagged cost node, if any."
    vendor: Vendor
    "The purchase line a goods leaf receives against — its ordered/delivered progress."
    purchaseItem: PurchaseItem
    description: String!
    "Set only on a leaf; in the variant's smallest unit."
    qty: Float
    costMinor: Float!
    "Frozen freight share banked to the transit pool when a transit hop committed."
    allocatedFreightMinor: Float
    sortOrder: Int!
  }

  extend type Query {
    deliveries(status: DeliveryStatus, kind: DeliveryKind): [PurchaseDelivery!]!
    delivery(id: ID!): PurchaseDelivery
  }

  extend type Mutation {
    "targetLocationId is required for an arrival (the default kind) and must be absent for a transit hop."
    createDelivery(
      date: String!
      biller: String
      targetLocationId: ID
      usePreferredLocations: Boolean
      kind: DeliveryKind
    ): PurchaseDelivery!
    updateDelivery(
      id: ID!
      date: String
      biller: String
      targetLocationId: ID
      usePreferredLocations: Boolean
    ): PurchaseDelivery!
    "Discard a draft delivery and its cost tree."
    deleteDelivery(id: ID!): Boolean!

    createDeliveryItem(
      deliveryId: ID!
      parentItemId: ID
      purchaseItemId: ID
      "Expedition owed for this cost node (freight/customs); cost nodes only."
      vendorId: ID
      description: String!
      qty: Float
      costMinor: Float!
      sortOrder: Int
    ): PurchaseDeliveryItem!
    updateDeliveryItem(
      id: ID!
      description: String
      qty: Float
      costMinor: Float
      "Expedition owed for this cost node; pass null to clear, omit to leave unchanged."
      vendorId: ID
      "Reparent: a cost node id to nest under, null for the root, omit to leave unchanged."
      parentItemId: ID
      sortOrder: Int
    ): PurchaseDeliveryItem!
    deleteDeliveryItem(id: ID!): Boolean!

    "Commit a draft delivery. Arrival: receives stock, recomputes WAC, advances the PO. Transit: banks freight, raises courier AP only."
    commitDelivery(
      id: ID!
      acknowledgeUnmapped: Boolean
      acknowledgeZeroCost: Boolean
    ): PurchaseDelivery!
    "Reverse a delivered delivery (root only). Arrival: stock returns, WAC not re-valued. Transit: courier AP reversed, pool contribution dropped."
    cancelDelivery(id: ID!): PurchaseDelivery!
  }
`;

/** Map a DeliveryError / PurchaseError to a GraphQLError; rethrow anything unexpected. */
function asGraphQLError(e: unknown): never {
  if (e instanceof deliveries.DeliveryError || e instanceof PurchaseError) {
    throw new GraphQLError(e.message, { extensions: { code: e.code } });
  }
  throw e;
}

const iso = (v: Date | string | null | undefined): string | null =>
  v ? new Date(v).toISOString() : null;

type DeliveryRow = Awaited<ReturnType<typeof deliveries.getDelivery>>;

export const resolvers = {
  PurchaseDelivery: {
    createdAt: (d: DeliveryRow) => iso(d.createdAt),
    updatedAt: (d: DeliveryRow) => iso(d.updatedAt),
    deliveredAt: (d: DeliveryRow) => iso(d.deliveredAt),
    targetLocation: (d: DeliveryRow) =>
      d.targetLocationId ? locations.getLocation(d.targetLocationId) : null,
    items: (d: DeliveryRow) => deliveries.listDeliveryItems(d.id),
    leafLandings: (d: DeliveryRow) => deliveries.deliveryLeafLandings(d.id),
    lineCount: (d: DeliveryRow) => deliveries.deliveryLineCount(d.id),
  },
  PurchaseDeliveryItem: {
    vendor: async (i: { vendorId: string | null }) => {
      if (!i.vendorId) return null;
      try {
        return await vendorService.getVendor(i.vendorId);
      } catch {
        return null; // courier since deleted — treat as untagged
      }
    },
    purchaseItem: (i: { purchaseItemId: string | null }) =>
      i.purchaseItemId ? deliveries.getLinkedPurchaseItem(i.purchaseItemId) : null,
  },

  Query: {
    deliveries: async (
      _: unknown,
      args: { status?: DeliveryRow["status"]; kind?: DeliveryRow["kind"] },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "delivery.draft");
      return deliveries.listDeliveries(args.status, args.kind);
    },
    delivery: async (_: unknown, args: { id: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "delivery.draft");
      try {
        return await deliveries.getDelivery(args.id);
      } catch (e) {
        if (e instanceof deliveries.DeliveryError && e.code === "DELIVERY_NOT_FOUND") {
          return null;
        }
        asGraphQLError(e);
      }
    },
  },

  Mutation: {
    createDelivery: async (
      _: unknown,
      args: {
        date: string;
        biller?: string | null;
        targetLocationId?: string | null;
        usePreferredLocations?: boolean | null;
        kind?: DeliveryRow["kind"] | null;
      },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requirePermission(ctx, "delivery.draft");
      try {
        return await deliveries.createDelivery({
          kind: args.kind ?? "arrival",
          date: args.date,
          biller: args.biller ?? null,
          targetLocationId: args.targetLocationId ?? null,
          usePreferredLocations: args.usePreferredLocations ?? false,
          createdByUserId: viewer.userId,
        });
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updateDelivery: async (
      _: unknown,
      args: { id: string } & Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "delivery.draft");
      const { id, ...patch } = args;
      try {
        return await deliveries.updateDelivery(id, patch as never);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    deleteDelivery: async (
      _: unknown,
      args: { id: string },
      ctx: GraphQLContext,
    ): Promise<boolean> => {
      await requirePermission(ctx, "delivery.draft");
      try {
        await deliveries.deleteDelivery(args.id);
        return true;
      } catch (e) {
        asGraphQLError(e);
      }
    },

    createDeliveryItem: async (
      _: unknown,
      args: Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "delivery.draft");
      try {
        return await deliveries.createDeliveryItem(
          args as Parameters<typeof deliveries.createDeliveryItem>[0],
        );
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updateDeliveryItem: async (
      _: unknown,
      args: { id: string } & Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "delivery.draft");
      const { id, ...patch } = args;
      try {
        return await deliveries.updateDeliveryItem(id, patch as never);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    deleteDeliveryItem: async (
      _: unknown,
      args: { id: string },
      ctx: GraphQLContext,
    ): Promise<boolean> => {
      await requirePermission(ctx, "delivery.draft");
      try {
        await deliveries.deleteDeliveryItem(args.id);
        return true;
      } catch (e) {
        asGraphQLError(e);
      }
    },

    commitDelivery: async (
      _: unknown,
      args: {
        id: string;
        acknowledgeUnmapped?: boolean | null;
        acknowledgeZeroCost?: boolean | null;
      },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requirePermission(ctx, "delivery.commit");
      try {
        return await deliveries.commitDelivery(args.id, viewer.userId, {
          acknowledgeUnmapped: args.acknowledgeUnmapped ?? false,
          acknowledgeZeroCost: args.acknowledgeZeroCost ?? false,
        });
      } catch (e) {
        asGraphQLError(e);
      }
    },
    cancelDelivery: async (_: unknown, args: { id: string }, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "delivery.cancel");
      try {
        return await deliveries.cancelDelivery(args.id, viewer.userId);
      } catch (e) {
        asGraphQLError(e);
      }
    },
  },
};
