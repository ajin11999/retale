import { and, asc, desc, eq, gte, inArray, ne, or } from "drizzle-orm";
import { ulid } from "ulid";
import { users } from "../db/schema/auth.ts";
import {
  purchaseDeliveries,
  purchaseDeliveryItems,
} from "../db/schema/deliveries.ts";
import { locations } from "../db/schema/locations.ts";
import {
  ORDER_DUMP_SOURCES,
  ORDER_DUMP_STATUSES,
  ORDER_DUMP_TARGET_TYPES,
  orderDumps,
} from "../db/schema/order-dumps.ts";
import { pointsOfSale } from "../db/schema/pos.ts";
import { products, productVariants } from "../db/schema/products.ts";
import { purchaseItems, purchases } from "../db/schema/purchases.ts";
import {
  purchaseRequisitionItems,
  purchaseRequisitions,
} from "../db/schema/requisitions.ts";
import { requestForQuotations, rfqItems } from "../db/schema/rfqs.ts";
import { stockLocations, stockMovements } from "../db/schema/stock.ts";
import { vendors } from "../db/schema/vendors.ts";
import { db } from "../lib/db.ts";

export type OrderDumpStatus = (typeof ORDER_DUMP_STATUSES)[number];
export type OrderDumpSource = (typeof ORDER_DUMP_SOURCES)[number];
export type OrderDumpTargetType = (typeof ORDER_DUMP_TARGET_TYPES)[number];

export type OrderDumpErrorCode =
  | "ORDER_DUMP_NOT_FOUND"
  | "VARIANT_NOT_FOUND"
  | "INVALID_INPUT";

export class OrderDumpError extends Error {
  constructor(
    public code: OrderDumpErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "OrderDumpError";
  }
}

export interface EnrichedOrderDump {
  id: string;
  clientDumpId: string | null;
  rawText: string;
  status: OrderDumpStatus;
  source: OrderDumpSource;
  posId: string | null;
  posCode: string | null;
  posLocationId: string | null;
  capturedAt: Date;
  resolvedVariantId: string | null;
  resolvedVariantSku: string | null;
  resolvedVariantName: string | null;
  targetRefType: OrderDumpTargetType | null;
  targetRefId: string | null;
  resolutionNote: string | null;
  createdByUserId: string | null;
  createdByName: string | null;
  resolvedByUserId: string | null;
  resolvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface OrderDumpEntryInput {
  rawText: string;
  capturedAt?: string | null;
  clientDumpId?: string | null;
}

export interface AddOrderDumpsInput {
  text?: string | null;
  entries?: OrderDumpEntryInput[] | null;
  source?: OrderDumpSource | null;
  posId?: string | null;
}

export interface ResolveOrderDumpInput {
  id: string;
  status: OrderDumpStatus;
  resolvedVariantId?: string | null;
  targetRefType?: OrderDumpTargetType | null;
  targetRefId?: string | null;
  resolutionNote?: string | null;
}

export interface OrderDumpVariantCheckInput {
  variantId: string;
  capturedAt?: string | null;
}

const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
const RECENT_DELIVERY_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

function parseCapturedAt(raw: string | null | undefined, now: Date): Date {
  if (!raw?.trim()) return now;
  const parsed = new Date(raw.trim());
  if (Number.isNaN(parsed.getTime())) {
    throw new OrderDumpError("INVALID_INPUT", "capturedAt must be a valid ISO timestamp");
  }
  if (parsed.getTime() > now.getTime() + MAX_FUTURE_SKEW_MS) {
    return now;
  }
  return parsed;
}

function normalizeLineText(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    throw new OrderDumpError("INVALID_INPUT", "Order dump line cannot be empty");
  }
  if (cleaned.length > 1000) {
    throw new OrderDumpError("INVALID_INPUT", "Order dump line cannot exceed 1,000 characters");
  }
  return cleaned;
}

function normalizeOptionalNote(note: string | null | undefined): string | null {
  if (note == null) return null;
  const trimmed = note.trim();
  if (!trimmed) return null;
  if (trimmed.length > 500) {
    throw new OrderDumpError("INVALID_INPUT", "Resolution note cannot exceed 500 characters");
  }
  return trimmed;
}

async function resolveValidPosId(posId: string | null | undefined): Promise<string | null> {
  const trimmed = posId?.trim();
  if (!trimmed) return null;
  const found = await db.query.pointsOfSale.findFirst({
    where: or(eq(pointsOfSale.id, trimmed), eq(pointsOfSale.code, trimmed)),
  });
  return found?.id ?? null;
}

async function enrichOrderDumps(
  rows: Array<typeof orderDumps.$inferSelect>,
): Promise<EnrichedOrderDump[]> {
  if (rows.length === 0) return [];

  const posIds = [...new Set(rows.map((r) => r.posId).filter((v): v is string => !!v))];
  const userIds = [
    ...new Set(rows.map((r) => r.createdByUserId).filter((v): v is string => !!v)),
  ];
  const variantIds = [
    ...new Set(rows.map((r) => r.resolvedVariantId).filter((v): v is string => !!v)),
  ];

  const [posRows, userRows, variantRows] = await Promise.all([
    posIds.length
      ? db
          .select({
            id: pointsOfSale.id,
            code: pointsOfSale.code,
            locationId: pointsOfSale.locationId,
          })
          .from(pointsOfSale)
          .where(inArray(pointsOfSale.id, posIds))
      : Promise.resolve([]),
    userIds.length
      ? db
          .select({ id: users.id, name: users.name, username: users.username })
          .from(users)
          .where(inArray(users.id, userIds))
      : Promise.resolve([]),
    variantIds.length
      ? db
          .select({
            id: productVariants.id,
            sku: productVariants.sku,
            label: productVariants.label,
            productName: products.name,
          })
          .from(productVariants)
          .innerJoin(products, eq(products.id, productVariants.productId))
          .where(inArray(productVariants.id, variantIds))
      : Promise.resolve([]),
  ]);

  const posMap = new Map(posRows.map((p) => [p.id, p]));
  const userMap = new Map(userRows.map((u) => [u.id, u.name || u.username]));
  const variantMap = new Map(
    variantRows.map((v) => [
      v.id,
      {
        sku: v.sku,
        name: v.label ? `${v.productName} (${v.label})` : v.productName,
      },
    ]),
  );

  return rows.map((row) => {
    const pos = row.posId ? posMap.get(row.posId) : undefined;
    const variant = row.resolvedVariantId
      ? variantMap.get(row.resolvedVariantId)
      : undefined;
    return {
      ...row,
      posCode: pos?.code ?? null,
      posLocationId: pos?.locationId ?? null,
      resolvedVariantSku: variant?.sku ?? null,
      resolvedVariantName: variant?.name ?? null,
      createdByName: row.createdByUserId
        ? (userMap.get(row.createdByUserId) ?? null)
        : null,
    };
  });
}

export async function getOrderDump(id: string): Promise<EnrichedOrderDump> {
  const row = await db.query.orderDumps.findFirst({
    where: eq(orderDumps.id, id),
  });
  if (!row) throw new OrderDumpError("ORDER_DUMP_NOT_FOUND", "Order dump entry not found");
  const [enriched] = await enrichOrderDumps([row]);
  return enriched!;
}

export async function listOrderDumps(opts?: {
  status?: OrderDumpStatus | null;
  search?: string | null;
  limit?: number | null;
}): Promise<EnrichedOrderDump[]> {
  const limit = Math.min(Math.max(Math.floor(opts?.limit ?? 100), 1), 500);
  const rows = await db
    .select()
    .from(orderDumps)
    .where(opts?.status ? eq(orderDumps.status, opts.status) : undefined)
    .orderBy(desc(orderDumps.capturedAt), desc(orderDumps.id))
    .limit(opts?.search?.trim() ? 500 : limit);

  const enriched = await enrichOrderDumps(rows);
  const tokens = (opts?.search ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return enriched.slice(0, limit);

  return enriched
    .filter((row) => {
      const haystack = [
        row.rawText,
        row.resolutionNote,
        row.posCode,
        row.resolvedVariantSku,
        row.resolvedVariantName,
        row.targetRefId,
        row.createdByName,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return tokens.every((tok) => haystack.includes(tok));
    })
    .slice(0, limit);
}

export async function addOrderDumps(
  input: AddOrderDumpsInput,
  createdByUserId: string,
): Promise<EnrichedOrderDump[]> {
  const now = new Date();
  const source: OrderDumpSource = input.source ?? "pos";
  if (!ORDER_DUMP_SOURCES.includes(source)) {
    throw new OrderDumpError("INVALID_INPUT", "Invalid order dump source");
  }

  const normalizedEntries: Array<{
    rawText: string;
    capturedAt: Date;
    clientDumpId: string | null;
  }> = [];

  if (input.text != null) {
    for (const rawLine of input.text.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      normalizedEntries.push({
        rawText: normalizeLineText(trimmed),
        capturedAt: now,
        clientDumpId: null,
      });
    }
  }

  if (input.entries?.length) {
    for (const entry of input.entries) {
      const rawText = normalizeLineText(entry.rawText ?? "");
      const clientId = entry.clientDumpId?.trim() || null;
      if (clientId && clientId.length > 64) {
        throw new OrderDumpError("INVALID_INPUT", "clientDumpId cannot exceed 64 characters");
      }
      normalizedEntries.push({
        rawText,
        capturedAt: parseCapturedAt(entry.capturedAt, now),
        clientDumpId: clientId,
      });
    }
  }

  if (normalizedEntries.length === 0) {
    throw new OrderDumpError("INVALID_INPUT", "Enter at least one non-empty order dump line");
  }
  if (normalizedEntries.length > 100) {
    throw new OrderDumpError("INVALID_INPUT", "Limit one dump submission to 100 lines");
  }

  const validPosId = await resolveValidPosId(input.posId);

  const savedRows = await db.transaction(async (tx) => {
    const clientIds = [
      ...new Set(
        normalizedEntries
          .map((e) => e.clientDumpId)
          .filter((id): id is string => id != null),
      ),
    ];
    const existingByClientId = new Map<
      string,
      typeof orderDumps.$inferSelect
    >();
    if (clientIds.length > 0) {
      const existing = await tx
        .select()
        .from(orderDumps)
        .where(inArray(orderDumps.clientDumpId, clientIds));
      for (const row of existing) {
        if (row.clientDumpId) existingByClientId.set(row.clientDumpId, row);
      }
    }

    const resultIds: string[] = [];
    const seenClientIdsInBatch = new Map<string, string>();

    for (const entry of normalizedEntries) {
      if (entry.clientDumpId) {
        const existing = existingByClientId.get(entry.clientDumpId);
        if (existing) {
          resultIds.push(existing.id);
          continue;
        }
        const batchDupId = seenClientIdsInBatch.get(entry.clientDumpId);
        if (batchDupId) {
          resultIds.push(batchDupId);
          continue;
        }
      }

      const id = ulid();
      await tx.insert(orderDumps).values({
        id,
        clientDumpId: entry.clientDumpId,
        rawText: entry.rawText,
        status: "pending",
        source,
        posId: validPosId,
        capturedAt: entry.capturedAt,
        createdByUserId,
      });
      if (entry.clientDumpId) {
        seenClientIdsInBatch.set(entry.clientDumpId, id);
      }
      resultIds.push(id);
    }

    const loaded = await tx
      .select()
      .from(orderDumps)
      .where(inArray(orderDumps.id, [...new Set(resultIds)]));
    const byId = new Map(loaded.map((r) => [r.id, r]));
    return resultIds.map((id) => byId.get(id)!);
  });

  return enrichOrderDumps(savedRows);
}

export async function updateOrderDump(
  input: {
    id: string;
    rawText?: string | null;
    status?: OrderDumpStatus | null;
    resolutionNote?: string | null;
  },
  userId: string,
): Promise<EnrichedOrderDump> {
  const existing = await db.query.orderDumps.findFirst({
    where: eq(orderDumps.id, input.id),
  });
  if (!existing) {
    throw new OrderDumpError("ORDER_DUMP_NOT_FOUND", "Order dump entry not found");
  }
  if (
    input.rawText === undefined &&
    input.status === undefined &&
    input.resolutionNote === undefined
  ) {
    throw new OrderDumpError("INVALID_INPUT", "Supply rawText, status, or resolutionNote to update");
  }

  const patch: Partial<typeof orderDumps.$inferInsert> = {
    updatedAt: new Date(),
  };

  if (input.rawText != null) {
    patch.rawText = normalizeLineText(input.rawText);
  }
  if (input.resolutionNote !== undefined) {
    patch.resolutionNote = normalizeOptionalNote(input.resolutionNote);
  }
  if (input.status != null) {
    if (!ORDER_DUMP_STATUSES.includes(input.status)) {
      throw new OrderDumpError("INVALID_INPUT", "Invalid order dump status");
    }
    patch.status = input.status;
    if (input.status === "pending") {
      patch.resolvedAt = null;
      patch.resolvedByUserId = null;
      patch.resolvedVariantId = null;
      patch.targetRefType = null;
      patch.targetRefId = null;
    } else {
      patch.resolvedAt = new Date();
      patch.resolvedByUserId = userId;
    }
  }

  await db.update(orderDumps).set(patch).where(eq(orderDumps.id, input.id));
  return getOrderDump(input.id);
}

export async function deleteOrderDump(id: string): Promise<void> {
  const existing = await db.query.orderDumps.findFirst({
    where: eq(orderDumps.id, id),
  });
  if (!existing) {
    throw new OrderDumpError("ORDER_DUMP_NOT_FOUND", "Order dump entry not found");
  }
  await db.delete(orderDumps).where(eq(orderDumps.id, id));
}

export async function resolveOrderDumps(
  resolutions: ResolveOrderDumpInput[],
  userId: string,
): Promise<EnrichedOrderDump[]> {
  if (!resolutions.length || resolutions.length > 100) {
    throw new OrderDumpError("INVALID_INPUT", "Supply between 1 and 100 order dump resolutions");
  }

  const ids = resolutions.map((r) => r.id.trim());
  if (new Set(ids).size !== ids.length || ids.some((id) => !id)) {
    throw new OrderDumpError("INVALID_INPUT", "Each order dump ID must appear at most once");
  }

  const variantIds = [
    ...new Set(
      resolutions
        .map((r) => r.resolvedVariantId?.trim())
        .filter((v): v is string => !!v),
    ),
  ];

  const now = new Date();
  const updatedRows = await db.transaction(async (tx) => {
    const existingRows = await tx
      .select({ id: orderDumps.id })
      .from(orderDumps)
      .where(inArray(orderDumps.id, ids));
    if (existingRows.length !== ids.length) {
      throw new OrderDumpError("ORDER_DUMP_NOT_FOUND", "One or more order dump IDs were not found");
    }

    if (variantIds.length > 0) {
      const foundVariants = await tx
        .select({ id: productVariants.id })
        .from(productVariants)
        .where(inArray(productVariants.id, variantIds));
      if (foundVariants.length !== variantIds.length) {
        throw new OrderDumpError("VARIANT_NOT_FOUND", "One or more resolvedVariantIds were not found");
      }
    }

    for (const res of resolutions) {
      if (!ORDER_DUMP_STATUSES.includes(res.status)) {
        throw new OrderDumpError("INVALID_INPUT", "Invalid order dump status");
      }
      if (res.targetRefType && !ORDER_DUMP_TARGET_TYPES.includes(res.targetRefType)) {
        throw new OrderDumpError("INVALID_INPUT", "Invalid targetRefType");
      }
      const isPending = res.status === "pending";
      await tx
        .update(orderDumps)
        .set({
          status: res.status,
          resolvedVariantId: isPending ? null : (res.resolvedVariantId?.trim() || null),
          targetRefType: isPending ? null : (res.targetRefType ?? null),
          targetRefId: isPending ? null : (res.targetRefId?.trim() || null),
          resolutionNote: normalizeOptionalNote(res.resolutionNote),
          resolvedByUserId: isPending ? null : userId,
          resolvedAt: isPending ? null : now,
          updatedAt: now,
        })
        .where(eq(orderDumps.id, res.id.trim()));
    }

    const loaded = await tx
      .select()
      .from(orderDumps)
      .where(inArray(orderDumps.id, ids));
    const byId = new Map(loaded.map((r) => [r.id, r]));
    return ids.map((id) => byId.get(id)!);
  });

  return enrichOrderDumps(updatedRows);
}

// --- Deterministic 4-way deduplication & stock calibration safety check ---

export async function checkVariantsForOrderDumps(
  items: OrderDumpVariantCheckInput[],
) {
  if (!items.length || items.length > 100) {
    throw new OrderDumpError("INVALID_INPUT", "Supply between 1 and 100 variant checks");
  }

  const now = new Date();
  const parsedItems = items.map((item) => {
    const variantId = item.variantId.trim();
    if (!variantId) {
      throw new OrderDumpError("INVALID_INPUT", "variantId is required");
    }
    const capturedAt = item.capturedAt?.trim()
      ? parseCapturedAt(item.capturedAt, now)
      : null;
    return { variantId, capturedAt };
  });

  const variantIds = [...new Set(parsedItems.map((i) => i.variantId))];
  const earliestSince = parsedItems.reduce((min, item) => {
    const captureFloor = item.capturedAt
      ? Math.floor(item.capturedAt.getTime() / 1000) * 1000
      : now.getTime();
    const candidate = item.capturedAt
      ? Math.min(captureFloor, now.getTime() - RECENT_DELIVERY_WINDOW_MS)
      : now.getTime() - RECENT_DELIVERY_WINDOW_MS;
    return Math.min(min, candidate);
  }, now.getTime() - RECENT_DELIVERY_WINDOW_MS);

  const [
    variantRows,
    reqRows,
    rfqRows,
    poRows,
    deliveryRows,
    stockLocRows,
    movementRows,
  ] = await Promise.all([
    db
      .select({
        variantId: productVariants.id,
        sku: productVariants.sku,
        variantLabel: productVariants.label,
        totalQty: productVariants.totalQty,
        preferredLocationId: productVariants.preferredLocationId,
        productId: products.id,
        productName: products.name,
        primaryVendorId: products.primaryVendorId,
        primaryVendorName: vendors.name,
        preferredLocationName: locations.name,
      })
      .from(productVariants)
      .innerJoin(products, eq(products.id, productVariants.productId))
      .leftJoin(vendors, eq(vendors.id, products.primaryVendorId))
      .leftJoin(locations, eq(locations.id, productVariants.preferredLocationId))
      .where(inArray(productVariants.id, variantIds)),

    // 1. Open Requisitions
    db
      .select({
        variantId: purchaseRequisitionItems.variantId,
        requisitionId: purchaseRequisitions.id,
        requisitionName: purchaseRequisitions.name,
        status: purchaseRequisitions.status,
        requisitionItemId: purchaseRequisitionItems.id,
        qtyRequested: purchaseRequisitionItems.qtyRequested,
        qtyOrdered: purchaseRequisitionItems.qtyOrdered,
      })
      .from(purchaseRequisitionItems)
      .innerJoin(
        purchaseRequisitions,
        eq(purchaseRequisitions.id, purchaseRequisitionItems.requisitionId),
      )
      .where(
        and(
          inArray(purchaseRequisitionItems.variantId, variantIds),
          inArray(purchaseRequisitions.status, [
            "draft",
            "open",
            "partially_ordered",
          ]),
        ),
      ),

    // 2. Active RFQs (draft / sent / received)
    db
      .select({
        variantId: rfqItems.variantId,
        rfqId: requestForQuotations.id,
        rfqNumber: requestForQuotations.rfqNumber,
        status: requestForQuotations.status,
        vendorId: requestForQuotations.vendorId,
        vendorName: requestForQuotations.snapshotVendorName,
        rfqItemId: rfqItems.id,
        qtyRequested: rfqItems.qtyRequested,
      })
      .from(rfqItems)
      .innerJoin(
        requestForQuotations,
        eq(requestForQuotations.id, rfqItems.rfqId),
      )
      .where(
        and(
          inArray(rfqItems.variantId, variantIds),
          inArray(requestForQuotations.status, ["draft", "sent", "received"]),
        ),
      ),

    // 3. Open Purchase Orders
    db
      .select({
        variantId: purchaseItems.variantId,
        purchaseId: purchases.id,
        sourceDocument: purchases.sourceDocument,
        vendorId: purchases.vendorId,
        vendorName: purchases.snapshotVendorName,
        date: purchases.date,
        qtyOrdered: purchaseItems.qtyOrdered,
        qtyDelivered: purchaseItems.qtyDelivered,
      })
      .from(purchaseItems)
      .innerJoin(purchases, eq(purchases.id, purchaseItems.purchaseId))
      .where(
        and(
          inArray(purchaseItems.variantId, variantIds),
          eq(purchases.status, "open"),
        ),
      ),

    // 4. Recent committed arrival deliveries
    db
      .select({
        variantId: purchaseItems.variantId,
        deliveryId: purchaseDeliveries.id,
        purchaseId: purchases.id,
        vendorName: purchases.snapshotVendorName,
        qtyReceived: purchaseDeliveryItems.qty,
        deliveredAt: purchaseDeliveries.deliveredAt,
      })
      .from(purchaseDeliveryItems)
      .innerJoin(
        purchaseDeliveries,
        eq(purchaseDeliveries.id, purchaseDeliveryItems.deliveryId),
      )
      .innerJoin(
        purchaseItems,
        eq(purchaseItems.id, purchaseDeliveryItems.purchaseItemId),
      )
      .innerJoin(purchases, eq(purchases.id, purchaseItems.purchaseId))
      .where(
        and(
          inArray(purchaseItems.variantId, variantIds),
          eq(purchaseDeliveries.status, "delivered"),
          eq(purchaseDeliveries.kind, "arrival"),
          gte(purchaseDeliveries.deliveredAt, new Date(earliestSince)),
        ),
      ),

    // 5. Per-location stock rows
    db
      .select({
        variantId: stockLocations.variantId,
        locationId: stockLocations.locationId,
        locationName: locations.name,
        qty: stockLocations.qty,
      })
      .from(stockLocations)
      .leftJoin(locations, eq(locations.id, stockLocations.locationId))
      .where(inArray(stockLocations.variantId, variantIds)),

    // 6. Quantity-affecting movements since earliest capturedAt
    db
      .select({
        variantId: stockMovements.variantId,
        locationId: stockMovements.locationId,
        type: stockMovements.type,
        qtyDelta: stockMovements.qtyDelta,
        reason: stockMovements.reason,
        createdAt: stockMovements.createdAt,
      })
      .from(stockMovements)
      .where(
        and(
          inArray(stockMovements.variantId, variantIds),
          ne(stockMovements.type, "cost_override"),
          gte(stockMovements.createdAt, new Date(earliestSince)),
        ),
      )
      .orderBy(asc(stockMovements.createdAt)),
  ]);

  const variantById = new Map(variantRows.map((v) => [v.variantId, v]));
  for (const id of variantIds) {
    if (!variantById.has(id)) {
      throw new OrderDumpError("VARIANT_NOT_FOUND", `Variant not found: ${id}`);
    }
  }

  return parsedItems.map(({ variantId, capturedAt }) => {
    const v = variantById.get(variantId)!;

    const openRequisitions = reqRows
      .filter((r) => r.variantId === variantId && r.qtyRequested > r.qtyOrdered)
      .map((r) => ({
        requisitionId: r.requisitionId,
        requisitionName: r.requisitionName,
        status: r.status,
        requisitionItemId: r.requisitionItemId,
        qtyRequested: r.qtyRequested,
        qtyOrdered: r.qtyOrdered,
        remainingQty: r.qtyRequested - r.qtyOrdered,
      }));

    const activeRfqs = rfqRows
      .filter((r) => r.variantId === variantId)
      .map((r) => ({
        rfqId: r.rfqId,
        rfqNumber: r.rfqNumber,
        status: r.status,
        vendorId: r.vendorId,
        vendorName: r.vendorName,
        rfqItemId: r.rfqItemId,
        qtyRequested: r.qtyRequested,
      }));

    const openPurchases = poRows
      .filter((r) => r.variantId === variantId && r.qtyOrdered > r.qtyDelivered)
      .map((r) => ({
        purchaseId: r.purchaseId,
        sourceDocument: r.sourceDocument,
        vendorId: r.vendorId,
        vendorName: r.vendorName,
        date: r.date,
        qtyOrdered: r.qtyOrdered,
        qtyDelivered: r.qtyDelivered,
        remainingQty: r.qtyOrdered - r.qtyDelivered,
      }));

    const deliveryFloor = capturedAt
      ? Math.min(capturedAt.getTime(), now.getTime() - RECENT_DELIVERY_WINDOW_MS)
      : now.getTime() - RECENT_DELIVERY_WINDOW_MS;

    const recentDeliveries = deliveryRows
      .filter(
        (d) =>
          d.variantId === variantId &&
          d.deliveredAt != null &&
          d.deliveredAt.getTime() >= deliveryFloor,
      )
      .map((d) => ({
        deliveryId: d.deliveryId,
        purchaseId: d.purchaseId,
        vendorName: d.vendorName,
        qtyReceived: d.qtyReceived ?? 0,
        deliveredAt: d.deliveredAt!.toISOString(),
        afterCapture:
          capturedAt != null ? d.deliveredAt!.getTime() >= capturedAt.getTime() : false,
      }));

    const variantLocations = stockLocRows
      .filter((l) => l.variantId === variantId)
      .map((l) => ({
        locationId: l.locationId,
        locationName: l.locationName,
        qty: l.qty,
      }));

    // MariaDB TIMESTAMP columns store whole-second precision; floor capturedAt to
    // whole seconds so a movement later in the same second is never missed.
    const captureFloorMs = capturedAt
      ? Math.floor(capturedAt.getTime() / 1000) * 1000
      : null;

    const movementsAfterCapture =
      captureFloorMs != null
        ? movementRows.filter(
            (m) =>
              m.variantId === variantId &&
              m.createdAt.getTime() >= captureFloorMs,
          )
        : [];

    const movementsSinceCaptureCount = movementsAfterCapture.length;
    const netQtyDeltaSinceCapture = movementsAfterCapture.reduce(
      (sum, m) => sum + m.qtyDelta,
      0,
    );

    // Conservative stock calibration rule:
    // Only mark safe for direct spot-count adjustment when 0 movements happened
    // since capture AND stock is not split across multiple locations.
    const nonZeroLocations = variantLocations.filter((l) => l.qty !== 0);
    let safeAutoAdjust = false;
    let safeAutoAdjustLocationId: string | null = null;
    let stockCalibrationHoldReason: string | null = null;

    if (movementsSinceCaptureCount > 0) {
      stockCalibrationHoldReason = "movements_since_capture";
    } else if (nonZeroLocations.length > 1) {
      stockCalibrationHoldReason = "multi_location_stock";
    } else if (nonZeroLocations.length === 1) {
      const onlyLoc = nonZeroLocations[0]!;
      if (onlyLoc.locationId == null && v.preferredLocationId != null) {
        stockCalibrationHoldReason = "unlocated_root_vs_preferred";
      } else {
        safeAutoAdjust = true;
        safeAutoAdjustLocationId = onlyLoc.locationId;
      }
    } else {
      // Zero stock everywhere: safe only if preferredLocationId (or single existing location row) is known
      if (v.preferredLocationId != null) {
        safeAutoAdjust = true;
        safeAutoAdjustLocationId = v.preferredLocationId;
      } else if (variantLocations.length === 1) {
        safeAutoAdjust = true;
        safeAutoAdjustLocationId = variantLocations[0]!.locationId;
      } else {
        stockCalibrationHoldReason = "no_target_location";
      }
    }

    return {
      variantId,
      capturedAt: capturedAt ? capturedAt.toISOString() : null,
      productId: v.productId,
      productName: v.productName,
      variantLabel: v.variantLabel,
      sku: v.sku,
      primaryVendorId: v.primaryVendorId,
      primaryVendorName: v.primaryVendorName,
      totalQty: v.totalQty,
      preferredLocationId: v.preferredLocationId,
      preferredLocationName: v.preferredLocationName,
      locations: variantLocations,
      movementsSinceCaptureCount,
      netQtyDeltaSinceCapture,
      movementsSinceCapture: movementsAfterCapture.slice(-10).map((m) => ({
        type: m.type,
        qtyDelta: m.qtyDelta,
        locationId: m.locationId,
        reason: m.reason,
        createdAt: m.createdAt.toISOString(),
      })),
      safeAutoAdjust,
      safeAutoAdjustLocationId,
      stockCalibrationHoldReason,
      openRequisitions,
      activeRfqs,
      openPurchases,
      recentDeliveries,
    };
  });
}
