// Purchases GraphQL domain: purchase-order header / section / item CRUD, plus
// the append-only send log. Purchases are documents — nothing here moves
// stock; that happens at delivery commit (Phase 3). Money / qty are Float
// (integer minor units / smallest-unit counts; Float is exact past 2^31).

import { GraphQLError } from "graphql";
import { requirePermission } from "../lib/authz.ts";
import type { GraphQLContext } from "../lib/context.ts";
import { db } from "../lib/db.ts";
import { DeliveryError, transitRateByPurchaseItem } from "../services/delivery-service.ts";
import * as locations from "../services/location-service.ts";
import { buildPurchaseSendDraft } from "../services/purchase-message-service.ts";
import * as purchases from "../services/purchase-service.ts";
import { stagedQtyByPurchase } from "../services/receiving-service.ts";
import * as vendors from "../services/vendor-service.ts";

export const typeDefs = /* GraphQL */ `
  enum PurchaseStatus { open complete cancelled }
  enum PurchaseSendChannel { whatsapp email manual }
  enum PurchaseSendStatus { prepared sent }

  type Purchase {
    id: ID!
    rfqId: ID
    vendorId: ID
    vendor: Vendor
    "Vendor name at create time; free-text for ad-hoc (vendorId null) purchases."
    snapshotVendorName: String!
    date: String!
    sourceDocument: String
    memo: String
    "Optional 'send by' deadline; once reached, an unsent draft raises a send_due alert."
    sendDueDate: String
    status: PurchaseStatus!
    "Bumped by every content edit; snapshotted into each send row."
    revision: Int!
    lastSentAt: String
    cancelledAt: String
    "When this PO was marked prepaid (pay-before-send); null = unpaid / on-terms."
    paidAt: String
    "Prepaid sum in minor units; the delivery-time AP charge nets against it."
    paidAmountMinor: Float
    createdAt: String!
    updatedAt: String!
    sections: [PurchaseSection!]!
    items: [PurchaseItem!]!
    sends: [PurchaseSend!]!
    "Σ(qtyOrdered × unitCostMinor) across items — the vendor invoice total."
    totalInvoiceCost: Float!
    "True when the PO has content edits not covered by the latest send."
    hasUnsentChanges: Boolean!
    "Stock lines the vendor has no part-number mapping for — a pre-send warning."
    unmappedLines: [PurchaseItem!]!
  }

  type PurchaseSection {
    id: ID!
    purchaseId: ID!
    name: String!
    sortOrder: Int!
    items: [PurchaseItem!]!
  }

  type PurchaseItem {
    id: ID!
    purchaseId: ID!
    sectionId: ID
    requisitionItemId: ID
    variantId: ID
    "Free-text line label; required (and the line identity) for non-stock lines."
    description: String
    qtyOrdered: Float!
    qtyDelivered: Float!
    "Units on committed transit notes not yet arrived (largest hop − delivered, floored at 0)."
    qtyInTransit: Float!
    "Freight banked against this line by committed transit hops."
    transitFreightMinor: Float!
    baseCostMinor: Float!
    discount: String
    taxPct: Int
    unitCostMinor: Float!
    sortOrder: Int!
  }

  "A purchase order rendered for one send channel: message + recipient + deep link."
  type PurchaseSendDraft {
    channel: PurchaseSendChannel!
    "The recipient on file or overridden; raw, for display."
    recipient: String
    "False when the recipient is missing or unusable for this channel."
    recipientAvailable: Boolean!
    subject: String!
    body: String!
    "wa.me / mailto: URL; null when the recipient is unusable or channel is manual."
    deepLink: String
    "API path to the PO PDF, for sharing as an attachment. Always present."
    pdfUrl: String!
  }

  type PurchaseSend {
    id: ID!
    purchaseId: ID!
    channel: PurchaseSendChannel!
    recipient: String!
    revision: Int!
    status: PurchaseSendStatus!
    sentAt: String
    "Vendor's expected delivery date, captured at confirmation."
    expectedDeliveryDate: String
    note: String
    createdAt: String!
  }

  "Most recent unit cost a vendor charged for a variant (latest non-cancelled PO)."
  type VendorLastCost {
    variantId: ID!
    unitCostMinor: Float!
  }

  input PurchaseRepriceLineInput {
    itemId: ID!
    qty: Float
    unitCostMinor: Float!
    taxPct: Int
  }

  input PurchaseRepriceCostInput {
    description: String!
    costMinor: Float!
    vendorId: ID
    parentIndex: Int
  }

  type PurchaseRepriceLineDiff {
    itemId: ID!
    description: String
    variantId: ID
    oldQty: Float!
    newQty: Float!
    oldUnitCostMinor: Float!
    newUnitCostMinor: Float!
    unitCostDeltaMinor: Float!
    oldLineTotalMinor: Float!
    newLineTotalMinor: Float!
    lineTotalDeltaMinor: Float!
    oldLandedUnitCostMinor: Float!
    newLandedUnitCostMinor: Float!
    landedUnitCostDeltaMinor: Float!
    oldLandedCostMinor: Float!
    newLandedCostMinor: Float!
    landedCostDeltaMinor: Float!
  }

  type PurchaseRepriceResult {
    purchase: Purchase!
    reason: String!
    oldTotalMinor: Float!
    newTotalMinor: Float!
    totalDeltaMinor: Float!
    oldFreightMinor: Float!
    newFreightMinor: Float!
    freightDeltaMinor: Float!
    lines: [PurchaseRepriceLineDiff!]!
    lineDiffs: [PurchaseRepriceLineDiff!]!
    deliveryId: ID
    supersededDeliveryIds: [ID!]!
  }

  type PurchaseReceiptPreviewLine {
    itemId: ID!
    purchaseItem: PurchaseItem!
    variantId: ID
    description: String
    qtyOrdered: Float!
    qtyDelivered: Float!
    plannedQty: Float!
    unitCostMinor: Float!
    baseCostMinor: Float!
    freightMinor: Float!
    transitFreightMinor: Float!
    landedCostMinor: Float!
    landedUnitCostMinor: Float!
    isStock: Boolean!
  }

  type PurchaseReceiptPreview {
    purchaseId: ID!
    deliveryId: ID
    targetLocationId: ID
    targetLocation: Location
    totalBaseCostMinor: Float!
    totalFreightMinor: Float!
    totalLandedCostMinor: Float!
    lines: [PurchaseReceiptPreviewLine!]!
    unmappedLines: [PurchaseItem!]!
    zeroCostLines: [PurchaseItem!]!
    canCommit: Boolean!
  }

  input InvoiceLineInput {
    vendorCode: String!
    qty: Float!
    unitCostMinor: Float!
    taxPct: Int
    lineTotalMinor: Float
  }

  input InvoiceInput {
    number: String!
    date: String!
    vendorName: String!
    freightMinor: Float
    totalMinor: Float
    lines: [InvoiceLineInput!]!
  }

  type InvoiceMatchedLine {
    invoiceLineIndex: Int!
    vendorCode: String!
    itemId: ID!
    purchaseItem: PurchaseItem!
    matchedVia: String!
    oldQty: Float!
    newQty: Float!
    qtyDiff: Float!
    oldUnitCostMinor: Float!
    newUnitCostMinor: Float!
    unitCostDiffMinor: Float!
    taxPct: Int
    oldLineTotalMinor: Float!
    recomputedLineTotalMinor: Float!
    printedLineTotalMinor: Float!
    lineRoundingDeltaMinor: Float!
  }

  type InvoiceUnmatchedLine {
    invoiceLineIndex: Int!
    vendorCode: String!
    qty: Float!
    unitCostMinor: Float!
    lineTotalMinor: Float!
    reason: String!
  }

  type InvoiceAmbiguousLine {
    invoiceLineIndex: Int!
    vendorCode: String!
    qty: Float!
    unitCostMinor: Float!
    candidateItemIds: [ID!]!
    candidateItems: [PurchaseItem!]!
  }

  type InvoiceRepricePreview {
    purchaseId: ID!
    invoiceNumber: String!
    invoiceDate: String!
    invoiceVendorName: String!
    vendorMatched: Boolean!
    vendorMatchVia: String
    vendorWarning: String
    matchedLines: [InvoiceMatchedLine!]!
    unmatchedLines: [InvoiceUnmatchedLine!]!
    ambiguousLines: [InvoiceAmbiguousLine!]!
    oldTotalMinor: Float!
    recomputedTotalMinor: Float!
    invoiceTotalMinor: Float!
    roundingDeltaMinor: Float!
    freightMinor: Float!
    canApply: Boolean!
  }

  extend type Query {
    purchases(
      status: PurchaseStatus
      vendorId: ID
      includeCancelled: Boolean
    ): [Purchase!]!
    purchase(id: ID!): Purchase
    "Render a PO for sending: message body + recipient + wa.me / mailto: deep link."
    purchaseSendDraft(
      purchaseId: ID!
      channel: PurchaseSendChannel!
      recipientOverride: String
    ): PurchaseSendDraft!
    "Latest unit cost per variant across this vendor's non-cancelled purchases — for prefilling new PO lines."
    vendorLastCosts(vendorId: ID!, excludePurchaseId: ID): [VendorLastCost!]!
    "Preview what receiving a PO will do: per-line planned qty, target location, landed cost after freight, plus unmappedLines and zeroCostLines."
    purchaseReceiptPreview(purchaseId: ID!): PurchaseReceiptPreview!
    "Match a supplier invoice against a PO and preview qty/cost diffs and rounding deltas."
    previewInvoiceReprice(purchaseId: ID!, invoice: InvoiceInput!): InvoiceRepricePreview!
  }

  "One line for the bulk-add picker (reorder suggestions / by-stock)."
  input PurchaseLineInput {
    sectionId: ID
    requisitionItemId: ID
    variantId: ID
    description: String
    qtyOrdered: Float!
    baseCostMinor: Float
    discount: String
    taxPct: Int
    unitCostMinor: Float!
  }

  "One re-sourced line: how much of a source line to move, and the substitute variant."
  input ResourceLineInput {
    "The line on the source PO being re-sourced."
    sourceItemId: ID!
    "The substitute vendor's own variant (target brand); null keeps a non-stock line."
    variantId: ID
    description: String
    "Quantity to move to the new PO; 1 ≤ qty ≤ the source line's qtyOrdered."
    qty: Float!
    "Overrides the target vendor's last-charged cost default."
    unitCostMinor: Float
  }

  input PurchaseItemCostUpdate {
    id: ID!
    baseCostMinor: Float!
    discount: String
    taxPct: Int
    unitCostMinor: Float!
  }

  extend type Mutation {
    createPurchase(
      vendorId: ID
      snapshotVendorName: String
      date: String!
      sourceDocument: String
      memo: String
      sendDueDate: String
    ): Purchase!
    updatePurchase(
      id: ID!
      vendorId: ID
      snapshotVendorName: String
      date: String
      sourceDocument: String
      memo: String
      sendDueDate: String
    ): Purchase!
    cancelPurchase(id: ID!): Purchase!
    "Duplicate a purchase as a fresh open draft (recurring-order shortcut)."
    clonePurchase(id: ID!): Purchase!
    "Split unavailable lines of an open PO onto another PO for a different vendor (pre-delivery re-sourcing). The destination is either an existing open PO (targetPurchaseId) or a new one for targetVendorId — exactly one. Trims the source lines; each moved line points at the substitute vendor's variant. Returns the destination PO."
    resourcePurchaseItems(
      sourcePurchaseId: ID!
      targetPurchaseId: ID
      targetVendorId: ID
      date: String
      replacements: [ResourceLineInput!]!
    ): Purchase!

    createPurchaseSection(purchaseId: ID!, name: String!, sortOrder: Int): PurchaseSection!
    updatePurchaseSection(id: ID!, name: String, sortOrder: Int): PurchaseSection!
    deletePurchaseSection(id: ID!): Boolean!
    reorderPurchaseSections(purchaseId: ID!, orderedIds: [ID!]!): [PurchaseSection!]!

    createPurchaseItem(
      purchaseId: ID!
      sectionId: ID
      requisitionItemId: ID
      variantId: ID
      description: String
      qtyOrdered: Float!
      baseCostMinor: Float
      discount: String
      taxPct: Int
      unitCostMinor: Float!
      sortOrder: Int
    ): PurchaseItem!
    "Append several lines at once (bulk-add picker); all-or-nothing, one revision bump."
    createPurchaseItems(purchaseId: ID!, lines: [PurchaseLineInput!]!): [PurchaseItem!]!
    updatePurchaseItem(
      id: ID!
      sectionId: ID
      requisitionItemId: ID
      variantId: ID
      description: String
      qtyOrdered: Float
      baseCostMinor: Float
      discount: String
      taxPct: Int
      unitCostMinor: Float
      sortOrder: Int
    ): PurchaseItem!
    deletePurchaseItem(id: ID!): Boolean!
    reorderPurchaseItems(purchaseId: ID!, orderedIds: [ID!]!): [PurchaseItem!]!
    
    "Batch update costs/discounts for multiple items at once."
    updatePurchaseItemsCosts(purchaseId: ID!, updates: [PurchaseItemCostUpdate!]!): [PurchaseItem!]!

    "Open a send: log a generated PO link. whatsapp/email start 'prepared'; manual is 'sent' at once."
    recordPurchaseSend(
      purchaseId: ID!
      channel: PurchaseSendChannel!
      recipient: String!
      note: String
    ): PurchaseSend!
    "Confirm a prepared send: flip it to 'sent' and capture the expected delivery date."
    confirmPurchaseSend(id: ID!, expectedDeliveryDate: String): PurchaseSend!
    "Mark an open PO as prepaid (pay-before-send): posts the vendor prepayment and stamps paidAt. Optionally attaches a vendor to an ad-hoc PO; amountMinor defaults to the invoice total."
    markPurchasePaid(
      purchaseId: ID!
      vendorId: ID
      amountMinor: Float
      note: String
    ): Purchase!
    "Reprice an unreceived or already-received PO in one transaction, reversing and recreating live deliveries if received."
    repricePurchase(
      purchaseId: ID!
      lines: [PurchaseRepriceLineInput!]!
      costNodes: [PurchaseRepriceCostInput!]
      reason: String!
      expectedTotalMinor: Float
    ): PurchaseRepriceResult!
    "Match a supplier invoice against a PO and preview qty/cost diffs and rounding deltas."
    previewInvoiceReprice(
      purchaseId: ID!
      invoice: InvoiceInput!
    ): InvoiceRepricePreview!
    "Apply a matched supplier invoice reprice to a PO through repricePurchase."
    applyInvoiceReprice(
      purchaseId: ID!
      invoiceId: ID
      invoice: InvoiceInput!
      reason: String!
    ): PurchaseRepriceResult!
  }
`;

/** Map a PurchaseError / DeliveryError to a GraphQLError; rethrow anything unexpected. */
function asGraphQLError(e: unknown): never {
  if (e instanceof purchases.PurchaseError || e instanceof DeliveryError) {
    throw new GraphQLError(e.message, { extensions: { code: e.code } });
  }
  throw e;
}

const iso = (v: Date | string | null | undefined): string | null =>
  v ? new Date(v).toISOString() : null;

type PurchaseRow = Awaited<ReturnType<typeof purchases.getPurchase>>;

export const resolvers = {
  PurchaseItem: {
    qtyInTransit: async (i: { id: string; qtyDelivered: number }) => {
      const pool = await transitRateByPurchaseItem(db, [i.id]);
      return Math.max(0, (pool.get(i.id)?.maxHopQty ?? 0) - i.qtyDelivered);
    },
    transitFreightMinor: async (i: { id: string }) => {
      const pool = await transitRateByPurchaseItem(db, [i.id]);
      return pool.get(i.id)?.bankedFreightMinor ?? 0;
    },
  },
  Purchase: {
    createdAt: (p: PurchaseRow) => iso(p.createdAt),
    updatedAt: (p: PurchaseRow) => iso(p.updatedAt),
    lastSentAt: (p: PurchaseRow) => iso(p.lastSentAt),
    cancelledAt: (p: PurchaseRow) => iso(p.cancelledAt),
    paidAt: (p: PurchaseRow) => iso(p.paidAt),
    vendor: (p: PurchaseRow) =>
      p.vendorId ? vendors.getVendor(p.vendorId) : null,
    sections: (p: PurchaseRow) => purchases.listSections(p.id),
    items: (p: PurchaseRow) => purchases.listItems(p.id),
    sends: (p: PurchaseRow) => purchases.listSends(p.id),
    totalInvoiceCost: (p: PurchaseRow) => purchases.invoiceTotalMinor(p.id),
    hasUnsentChanges: async (p: PurchaseRow) => {
      // Only confirmed (`sent`) sends count — a prepared-but-unconfirmed link
      // has not reached the vendor, so its revision does not cover edits.
      const sends = await purchases.listSends(p.id);
      const lastSentRevision = sends
        .filter((s) => s.status === "sent")
        .reduce((max, s) => Math.max(max, s.revision), 0);
      return p.revision > lastSentRevision;
    },
    unmappedLines: (p: PurchaseRow) => purchases.unmappedLines(p.id),
    // Declared in the receiving domain (`extend type Purchase`); resolved
    // here to keep a single `Purchase` resolver map.
    openCheckQty: async (p: PurchaseRow) => {
      const totals = await stagedQtyByPurchase([p.id]);
      return totals.get(p.id) ?? 0;
    },
  },
  PurchaseSection: {
    items: (s: { id: string }) => purchases.listSectionItems(s.id),
  },
  PurchaseSend: {
    createdAt: (s: { createdAt: Date | string }) => iso(s.createdAt),
    sentAt: (s: { sentAt: Date | string | null }) => iso(s.sentAt),
  },
  PurchaseReceiptPreview: {
    targetLocation: (p: { targetLocationId: string | null }) =>
      p.targetLocationId ? locations.getLocation(p.targetLocationId) : null,
  },

  Query: {
    purchases: async (
      _: unknown,
      args: {
        status?: PurchaseRow["status"];
        vendorId?: string | null;
        includeCancelled?: boolean;
      },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      return purchases.listPurchases({
        status: args.status,
        ...(args.vendorId !== undefined && { vendorId: args.vendorId }),
        includeCancelled: args.includeCancelled ?? false,
      });
    },
    purchase: async (_: unknown, args: { id: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.getPurchase(args.id);
      } catch (e) {
        if (e instanceof purchases.PurchaseError && e.code === "PURCHASE_NOT_FOUND") {
          return null;
        }
        asGraphQLError(e);
      }
    },
    purchaseSendDraft: async (
      _: unknown,
      args: {
        purchaseId: string;
        channel: "whatsapp" | "email" | "manual";
        recipientOverride?: string | null;
      },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.send");
      try {
        return await buildPurchaseSendDraft(
          args.purchaseId,
          args.channel,
          args.recipientOverride ?? null,
        );
      } catch (e) {
        asGraphQLError(e);
      }
    },
    vendorLastCosts: async (
      _: unknown,
      args: { vendorId: string; excludePurchaseId?: string | null },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      return purchases.lastVendorCosts(args.vendorId, {
        excludePurchaseId: args.excludePurchaseId ?? null,
      });
    },
    purchaseReceiptPreview: async (
      _: unknown,
      args: { purchaseId: string },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.purchaseReceiptPreview(args.purchaseId);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    previewInvoiceReprice: async (
      _: unknown,
      args: { purchaseId: string; invoice: purchases.InvoiceInput },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.previewInvoiceReprice(args.purchaseId, args.invoice);
      } catch (e) {
        asGraphQLError(e);
      }
    },
  },

  Mutation: {
    createPurchase: async (
      _: unknown,
      args: Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      const viewer = await requirePermission(ctx, "purchase.create");
      try {
        return await purchases.createPurchase({
          ...args,
          createdByUserId: viewer.userId,
        } as Parameters<typeof purchases.createPurchase>[0]);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updatePurchase: async (
      _: unknown,
      args: { id: string } & Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      const { id, ...patch } = args;
      try {
        return await purchases.updatePurchase(id, patch as never);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    cancelPurchase: async (_: unknown, args: { id: string }, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "purchase.cancel");
      try {
        return await purchases.cancelPurchase(args.id, viewer.userId);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    clonePurchase: async (_: unknown, args: { id: string }, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "purchase.create");
      try {
        return await purchases.clonePurchase(args.id, viewer.userId);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    resourcePurchaseItems: async (
      _: unknown,
      args: {
        sourcePurchaseId: string;
        targetPurchaseId?: string | null;
        targetVendorId?: string | null;
        date?: string | null;
        replacements: Array<{
          sourceItemId: string;
          variantId?: string | null;
          description?: string | null;
          qty: number;
          unitCostMinor?: number | null;
        }>;
      },
      ctx: GraphQLContext,
    ) => {
      // Re-sourcing edits the source and either creates or edits the destination,
      // so it needs both permissions.
      const viewer = await requirePermission(ctx, "purchase.create");
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.resourcePurchaseItems({
          sourcePurchaseId: args.sourcePurchaseId,
          targetPurchaseId: args.targetPurchaseId ?? null,
          targetVendorId: args.targetVendorId ?? null,
          replacements: args.replacements,
          date: args.date ?? null,
          createdByUserId: viewer.userId,
        });
      } catch (e) {
        asGraphQLError(e);
      }
    },

    createPurchaseSection: async (
      _: unknown,
      args: { purchaseId: string; name: string; sortOrder?: number },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.createSection(args);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updatePurchaseSection: async (
      _: unknown,
      args: { id: string; name?: string; sortOrder?: number },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      const { id, ...patch } = args;
      try {
        return await purchases.updateSection(id, patch);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    deletePurchaseSection: async (
      _: unknown,
      args: { id: string },
      ctx: GraphQLContext,
    ): Promise<boolean> => {
      await requirePermission(ctx, "purchase.edit");
      try {
        await purchases.deleteSection(args.id);
        return true;
      } catch (e) {
        asGraphQLError(e);
      }
    },
    reorderPurchaseSections: async (
      _: unknown,
      args: { purchaseId: string; orderedIds: string[] },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.reorderSections(args.purchaseId, args.orderedIds);
      } catch (e) {
        asGraphQLError(e);
      }
    },

    createPurchaseItem: async (
      _: unknown,
      args: Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.createItem(
          args as Parameters<typeof purchases.createItem>[0],
        );
      } catch (e) {
        asGraphQLError(e);
      }
    },
    createPurchaseItems: async (
      _: unknown,
      args: Parameters<typeof purchases.createItems>[0],
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.createItems(args);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updatePurchaseItem: async (
      _: unknown,
      args: { id: string } & Record<string, unknown>,
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      const { id, ...patch } = args;
      try {
        return await purchases.updateItem(id, patch as never);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    deletePurchaseItem: async (
      _: unknown,
      args: { id: string },
      ctx: GraphQLContext,
    ): Promise<boolean> => {
      await requirePermission(ctx, "purchase.edit");
      try {
        await purchases.deleteItem(args.id);
        return true;
      } catch (e) {
        asGraphQLError(e);
      }
    },
    reorderPurchaseItems: async (
      _: unknown,
      args: { purchaseId: string; orderedIds: string[] },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.reorderItems(args.purchaseId, args.orderedIds);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    updatePurchaseItemsCosts: async (
      _: unknown,
      args: { purchaseId: string; updates: any[] },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.updateItemsCosts(args.purchaseId, args.updates);
      } catch (e) {
        asGraphQLError(e);
      }
    },

    recordPurchaseSend: async (
      _: unknown,
      args: {
        purchaseId: string;
        channel: "whatsapp" | "email" | "manual";
        recipient: string;
        note?: string | null;
      },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requirePermission(ctx, "purchase.send");
      try {
        return await purchases.recordPurchaseSend({
          purchaseId: args.purchaseId,
          channel: args.channel,
          recipient: args.recipient,
          note: args.note ?? null,
          createdByUserId: viewer.userId,
        });
      } catch (e) {
        asGraphQLError(e);
      }
    },
    confirmPurchaseSend: async (
      _: unknown,
      args: { id: string; expectedDeliveryDate?: string | null },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.send");
      try {
        return await purchases.confirmPurchaseSend({
          id: args.id,
          expectedDeliveryDate: args.expectedDeliveryDate ?? null,
        });
      } catch (e) {
        asGraphQLError(e);
      }
    },
    markPurchasePaid: async (
      _: unknown,
      args: {
        purchaseId: string;
        vendorId?: string | null;
        amountMinor?: number | null;
        note?: string | null;
      },
      ctx: GraphQLContext,
    ) => {
      // Marking paid edits the PO and moves ledger money — needs both.
      const viewer = await requirePermission(ctx, "purchase.edit");
      await requirePermission(ctx, "vendor.record_payment");
      try {
        return await purchases.markPurchasePaid({
          purchaseId: args.purchaseId,
          vendorId: args.vendorId ?? null,
          amountMinor: args.amountMinor ?? null,
          note: args.note ?? null,
          createdByUserId: viewer.userId,
        });
      } catch (e) {
        asGraphQLError(e);
      }
    },
    repricePurchase: async (
      _: unknown,
      args: {
        purchaseId: string;
        lines: purchases.PurchaseRepriceLineInput[];
        costNodes?: purchases.PurchaseRepriceCostInput[] | null;
        reason: string;
        expectedTotalMinor?: number | null;
      },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requirePermission(ctx, "purchase.edit");
      await requirePermission(ctx, "stock.adjust");
      try {
        return await purchases.repricePurchase({
          purchaseId: args.purchaseId,
          lines: args.lines,
          costNodes: args.costNodes ?? null,
          reason: args.reason,
          expectedTotalMinor: args.expectedTotalMinor ?? null,
          userId: viewer.userId,
        });
      } catch (e) {
        asGraphQLError(e);
      }
    },
    previewInvoiceReprice: async (
      _: unknown,
      args: { purchaseId: string; invoice: purchases.InvoiceInput },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "purchase.edit");
      try {
        return await purchases.previewInvoiceReprice(args.purchaseId, args.invoice);
      } catch (e) {
        asGraphQLError(e);
      }
    },
    applyInvoiceReprice: async (
      _: unknown,
      args: {
        purchaseId: string;
        invoiceId?: string | null;
        invoice: purchases.InvoiceInput;
        reason: string;
      },
      ctx: GraphQLContext,
    ) => {
      const viewer = await requirePermission(ctx, "purchase.edit");
      await requirePermission(ctx, "stock.adjust");
      try {
        return await purchases.applyInvoiceReprice({
          purchaseId: args.purchaseId,
          invoiceId: args.invoiceId ?? null,
          invoice: args.invoice,
          reason: args.reason,
          userId: viewer.userId,
        });
      } catch (e) {
        asGraphQLError(e);
      }
    },
  },
};
