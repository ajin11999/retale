import { GraphQLError } from "graphql";
import { requireAuth, requirePermission } from "../lib/authz.ts";
import type { GraphQLContext } from "../lib/context.ts";
import * as agents from "../services/agent-service.ts";
import * as aiRfqs from "../services/ai-rfq-service.ts";
import { listInvoiceSources } from "../services/invoice-source-service.ts";
import * as improvements from "../services/app-improvement-service.ts";
import * as invoices from "../services/invoice-review-service.ts";

export const typeDefs = /* GraphQL */ `
  enum AgentApiKind { openai_chat_completions }
  enum AgentCredentialSource { stored environment }
  enum AgentTask { invoice_extraction improvement_prompt_generation rfq_drafting vendor_pricelist_extraction }
  type Agent {
    id: ID!
    name: String!
    apiKind: AgentApiKind!
    baseUrl: String!
    model: String!
    credentialRef: String!
    credentialSource: AgentCredentialSource!
    credentialConfigured: Boolean!
    vision: Boolean!
    text: Boolean!
  }
  input AgentInput {
    id: ID
    name: String!
    apiKind: AgentApiKind!
    baseUrl: String!
    model: String!
    credentialRef: String
    apiKey: String
    vision: Boolean!
    text: Boolean!
  }
  type AgentAssignment { task: AgentTask!, agentId: ID! }

  type VendorInvoiceProfile {
    id: ID!
    vendorId: ID!
    format: String!
    version: Int!
    instructions: String!
    expectedPages: Int
  }
  type InvoiceReviewLine {
    supplierCode: String!
    description: String!
    quantity: Float
    unitCostMinor: Float
    lineTotalMinor: Float
    page: Int
    variantId: ID
    acknowledgedUnmapped: Boolean!
    candidates: [ID!]!
  }
  input InvoiceReviewLineInput {
    supplierCode: String!
    description: String!
    quantity: Float
    unitCostMinor: Float
    lineTotalMinor: Float
    page: Int
    variantId: ID
    acknowledgedUnmapped: Boolean!
  }
  type InvoiceReviewDraft {
    number: String
    date: String
    vendorName: String
    printedTotalMinor: Float
    adjustmentsMinor: Float
    declaredPages: Int
    pageNumbers: [Int]!
    lines: [InvoiceReviewLine!]!
  }
  type InvoiceReviewWarning { code: String!, message: String!, row: Int }
  type InvoiceReviewSource { id: ID!, name: String!, mediaType: String!, byteSize: Int!, pastedText: String }
  type InvoiceReview {
    id: ID!
    purchaseId: ID
    rfqId: ID
    comparisonToken: String
    sources: [InvoiceReviewSource!]!
    vendorId: ID!
    format: String!
    profileVersion: Int
    agentName: String!
    model: String!
    revision: Int!
    applied: Boolean!
    uploadedPages: Int!
    visibleTotalMinor: Float
    draft: InvoiceReviewDraft!
    warnings: [InvoiceReviewWarning!]!
  }
  input InvoiceReviewInput {
    purchaseId: ID
    rfqId: ID
    revision: Int!
    number: String
    date: String
    vendorName: String
    printedTotalMinor: Float
    adjustmentsMinor: Float
    lines: [InvoiceReviewLineInput!]!
  }

  enum ImprovementStatus { open dismissed resolved }
  enum ImprovementDisposition { dismissed resolved }
  type AppImprovement {
    id: ID!
    failure: String!
    expected: String!
    reproduction: String!
    status: ImprovementStatus!
    occurrences: Int!
    prompt: String
  }
  input AppImprovementInput {
    failure: String!
    expected: String!
    reproduction: String!
    duplicateOf: ID
  }
  enum AiRfqSourceKind { notes requisition reorder }
  input AiRfqDraftInput { notes: String, requisitionItemIds: [ID!], reorderSuggestionIds: [ID!] }
  type AiRfqDraftLine {
    sourceKind: AiRfqSourceKind!
    sourceId: ID
    variantId: ID
    sku: String
    description: String!
    quantity: Float
  }
  type AiRfqDraft { memo: String!, lines: [AiRfqDraftLine!]!, warnings: [String!]! }
  input AiRfqSaveLine {
    sourceKind: AiRfqSourceKind!
    sourceId: ID
    description: String!
    quantity: Float
    "Optional budget estimate unit cost. Omit or pass null to keep a requisition line's estimate or 0."
    targetUnitCostMinor: Float
  }
  input AiRfqSaveInput { vendorId: ID, memo: String, lines: [AiRfqSaveLine!]! }
  extend type Query {
    agents: [Agent!]!
    agentAssignments: [AgentAssignment!]!
    vendorInvoiceProfiles(vendorId: ID!): [VendorInvoiceProfile!]!
    invoiceReview(purchaseId: ID!): InvoiceReview
    rfqInvoiceReview(rfqId: ID!): InvoiceReview
    appImprovements: [AppImprovement!]!
  }
  extend type Mutation {
    saveAgent(input: AgentInput!): Agent!
    assignAgent(task: AgentTask!, agentId: ID!): AgentAssignment!
    testAgentConnection(id: ID!): Boolean!
    saveVendorInvoiceProfile(vendorId: ID!, format: String!, instructions: String!, expectedPages: Int): VendorInvoiceProfile!
    draftRfqWithAgent(input: AiRfqDraftInput!): AiRfqDraft!
    saveAiRfq(input: AiRfqSaveInput!): RequestForQuotation!
    confirmRfqInvoice(rfqId: ID!, revision: Int!, comparisonToken: String!, acknowledgeWarnings: Boolean!): InvoiceReview!
    saveInvoiceReview(input: InvoiceReviewInput!): InvoiceReview!
    deleteInvoiceReview(id: ID!, revision: Int!): Boolean!
    applyInvoiceReview(purchaseId: ID!, revision: Int!, acknowledgeWarnings: Boolean!): InvoiceReview!
    reportAppImprovement(input: AppImprovementInput!): AppImprovement!
    generateImprovementPrompt(id: ID!): AppImprovement!
    closeAppImprovement(id: ID!, status: ImprovementDisposition!): AppImprovement!
  }
`;

async function workflow<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof agents.WorkflowError) {
      throw new GraphQLError(error.message, { extensions: { code: error.code } });
    }
    throw error;
  }
}

async function requireOwner(ctx: GraphQLContext) {
  if (!requireAuth(ctx).isRoot) {
    throw new GraphQLError("Only the owner can manage improvement reports.", { extensions: { code: "FORBIDDEN" } });
  }
  await requirePermission(ctx, "admin.settings.manage");
}

export const resolvers = {
  InvoiceReview: { sources: (review: { id: string }) => listInvoiceSources(review.id) },
  Query: {
    agents: async (_: unknown, __: unknown, ctx: GraphQLContext) => {
      await requirePermission(ctx, "admin.settings.manage");
      return agents.listAgents();
    },
    agentAssignments: async (_: unknown, __: unknown, ctx: GraphQLContext) => {
      await requirePermission(ctx, "admin.settings.manage");
      return agents.listAssignments();
    },
    vendorInvoiceProfiles: async (_: unknown, { vendorId }: { vendorId: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return invoices.listInvoiceProfiles(vendorId);
    },
    invoiceReview: async (_: unknown, { purchaseId }: { purchaseId: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      const review = await invoices.findInvoiceReview(purchaseId);
      return review ? invoices.inspectReview(review) : null;
    },
    rfqInvoiceReview: async (_: unknown, { rfqId }: { rfqId: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      const review = await invoices.findRfqInvoiceReview(rfqId);
      return review ? invoices.inspectReview(review) : null;
    },
    appImprovements: (_: unknown, __: unknown, ctx: GraphQLContext) => {
      requireAuth(ctx);
      return improvements.listImprovements();
    },
  },
  Mutation: {
    saveAgent: async (_: unknown, { input }: { input: agents.AgentInput }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "admin.settings.manage");
      return workflow(() => agents.saveAgent(input));
    },
    assignAgent: async (_: unknown, args: { task: agents.AgentTask; agentId: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "admin.settings.manage");
      return workflow(() => agents.assignAgent(args.task, args.agentId));
    },
    testAgentConnection: async (_: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "admin.settings.manage");
      return workflow(() => agents.testAgent(id));
    },
    saveVendorInvoiceProfile: async (_: unknown, args: Omit<Parameters<typeof invoices.saveInvoiceProfile>[0], "userId">, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "purchase.edit");
      return workflow(() => invoices.saveInvoiceProfile({ ...args, userId: viewer.userId }));
    },
    draftRfqWithAgent: async (_: unknown, { input }: { input: Parameters<typeof aiRfqs.draftRfqWithAgent>[0] }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.create");
      await requirePermission(ctx, "purchase.edit");
      if (input.reorderSuggestionIds?.length) await requirePermission(ctx, "report.sales.view");
      return workflow(() => aiRfqs.draftRfqWithAgent(input));
    },
    saveAiRfq: async (_: unknown, { input }: { input: Omit<Parameters<typeof aiRfqs.saveAiRfq>[0], "userId"> }, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "purchase.create");
      await requirePermission(ctx, "purchase.edit");
      if (input.lines.some((row) => row.sourceKind === "reorder")) await requirePermission(ctx, "report.sales.view");
      return workflow(() => aiRfqs.saveAiRfq({ ...input, userId: viewer.userId }));
    },
    confirmRfqInvoice: async (_: unknown, args: Omit<Parameters<typeof invoices.confirmRfqInvoice>[0], "userId">, ctx: GraphQLContext) => {
      const viewer = await requirePermission(ctx, "purchase.create");
      await requirePermission(ctx, "purchase.edit");
      return workflow(async () => invoices.inspectReview(await invoices.confirmRfqInvoice({ ...args, userId: viewer.userId })));
    },
    saveInvoiceReview: async (_: unknown, { input }: { input: Parameters<typeof invoices.saveReview>[0] }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return workflow(async () => invoices.inspectReview(await invoices.saveReview(input)));
    },
    deleteInvoiceReview: async (_: unknown, { id, revision }: { id: string; revision: number }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return workflow(async () => {
        await invoices.deleteInvoiceReview(id, revision);
        return true;
      });
    },
    applyInvoiceReview: async (_: unknown, args: { purchaseId: string; revision: number; acknowledgeWarnings: boolean }, ctx: GraphQLContext) => {
      await requirePermission(ctx, "purchase.edit");
      return workflow(async () => invoices.inspectReview(await invoices.applyReview(args.purchaseId, args.revision, args.acknowledgeWarnings)));
    },
    reportAppImprovement: (_: unknown, { input }: { input: Parameters<typeof improvements.reportImprovement>[0] }, ctx: GraphQLContext) => {
      requireAuth(ctx);
      return workflow(() => improvements.reportImprovement(input));
    },
    generateImprovementPrompt: async (_: unknown, { id }: { id: string }, ctx: GraphQLContext) => {
      await requireOwner(ctx);
      return workflow(() => improvements.generateImprovementPrompt(id));
    },
    closeAppImprovement: async (_: unknown, { id, status }: { id: string; status: "dismissed" | "resolved" }, ctx: GraphQLContext) => {
      await requireOwner(ctx);
      return workflow(() => improvements.closeImprovement(id, status));
    },
  },
};
