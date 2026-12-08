import { GraphQLError } from "graphql";
import {
  QUICK_PICK_BADGE_TONES,
  QUICK_PICK_DISPLAY_STYLES,
} from "../db/schema/quick-picker.ts";
import { requirePermission } from "../lib/authz.ts";
import type { GraphQLContext } from "../lib/context.ts";
import { getPosSession, PosError } from "../services/pos-service.ts";
import * as picker from "../services/quick-picker-service.ts";

export const typeDefs = /* GraphQL */ `
  enum QuickPickDisplayStyle { ${QUICK_PICK_DISPLAY_STYLES.join(" ")} }
  enum QuickPickBadgeTone { ${QUICK_PICK_BADGE_TONES.join(" ")} }

  type QuickPickRegister {
    id: ID!
    name: String!
    code: String!
  }

  type QuickPickVariant {
    id: ID!
    productId: ID!
    productName: String!
    sku: String!
    label: String
    priceMinor: Float!
    thumbnailUrl: String
  }

  type QuickPickItem {
    variantId: ID!
    variant: QuickPickVariant!
    eligible: Boolean!
    displayStyle: QuickPickDisplayStyle!
    badgeText: String
    badgeTone: QuickPickBadgeTone!
    tileLabel: String
  }

  type QuickPickGroup {
    key: String!
    labelEn: String!
    labelId: String!
    enabled: Boolean!
    sections: [QuickPickSection!]!
    items: [QuickPickItem!]!
  }

  type QuickPickSection {
    key: String!
    label: String!
    variantIds: [ID!]!
  }

  type QuickPickerConfig {
    posId: ID!
    revision: Int!
    maxVariants: Int!
    groups: [QuickPickGroup!]!
  }

  input QuickPickItemInput {
    variantId: ID!
    displayStyle: QuickPickDisplayStyle!
    badgeText: String
    badgeTone: QuickPickBadgeTone! = neutral
    tileLabel: String
  }

  input QuickPickGroupInput {
    "Stable register-scoped key. Use lowercase letters, digits, hyphens, or underscores."
    key: String!
    labelEn: String!
    labelId: String!
    enabled: Boolean!
    "Ordered headings. Omit to keep existing sections, or pass an empty list to clear them."
    sections: [QuickPickSectionInput!]
    items: [QuickPickItemInput!]!
  }

  input QuickPickSectionInput {
    key: String!
    label: String!
    variantIds: [ID!]!
  }

  extend type Query {
    quickPickerRegisters: [QuickPickRegister!]!
    quickPickerConfig(posId: ID!): QuickPickerConfig!
    "Search eligible SKU variants by SKU, barcode, product name, or variant label."
    quickPickerVariantSearch(search: String!): [QuickPickVariant!]!
    "Enabled tabs and eligible picks for an open POS session."
    posQuickPicker(posSessionId: ID!): QuickPickerConfig!
  }

  extend type Mutation {
    "Save the full register layout. Array order sets the tab and tile order."
    saveQuickPicker(posId: ID!, expectedRevision: Int!, groups: [QuickPickGroupInput!]!): QuickPickerConfig!
  }
`;

function asGraphQLError(error: unknown): never {
  if (error instanceof picker.QuickPickerError || error instanceof PosError) {
    throw new GraphQLError(error.message, { extensions: { code: error.code } });
  }
  throw error;
}

export const resolvers = {
  Query: {
    quickPickerRegisters: async (_: unknown, __: unknown, ctx: GraphQLContext) => {
      await requirePermission(ctx, "pos.quick_pick.manage");
      return picker.listQuickPickerRegisters();
    },
    quickPickerConfig: async (_: unknown, { posId }: { posId: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "pos.quick_pick.manage");
      try {
        return await picker.getQuickPicker(posId);
      } catch (error) {
        asGraphQLError(error);
      }
    },
    quickPickerVariantSearch: async (_: unknown, { search }: { search: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "pos.quick_pick.manage");
      return picker.searchQuickPickerVariants(search);
    },
    posQuickPicker: async (_: unknown, { posSessionId }: { posSessionId: string }, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "order.create_pos");
      try {
        const session = await getPosSession(posSessionId);
        if (session.openedByUserId !== viewer.userId) {
          // The register can continue an open shift started by another cashier.
          await requirePermission(ctx, "session.open");
        }
        if (session.closedAt) throw new PosError("SESSION_CLOSED", "The POS session is closed.");
        return await picker.getPosQuickPicker(session.posId);
      } catch (error) {
        asGraphQLError(error);
      }
    },
  },
  Mutation: {
    saveQuickPicker: async (
      _: unknown,
      args: { posId: string; expectedRevision: number; groups: picker.QuickPickGroupInput[] },
      ctx: GraphQLContext,
    ) => {
      await requirePermission(ctx, "pos.quick_pick.manage");
      try {
        return await picker.saveQuickPicker(args.posId, args.expectedRevision, args.groups);
      } catch (error) {
        asGraphQLError(error);
      }
    },
  },
};
