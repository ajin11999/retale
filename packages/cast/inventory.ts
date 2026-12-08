import { createHash } from "node:crypto";
import { ulid } from "ulid";
import type { CastClient } from "./client.ts";

type Place = { id: string; name: string; parentId: string | null; archivedAt: string | null };
type Location = { locationId: string; path: string[]; archived: boolean };
type Variant = {
  id: string; sku: string; label: string | null; barcode: string | null; unit: string; qtyDecimals: number;
  stock: { locationId: string | null; qty: number }[];
};
type ProductHeader = { id: string; name: string; categoryId: string | null; kind: string; archivedAt: string | null };
type Product = ProductHeader & { variants: Variant[] };
type Search = { search: string; categoryId?: string; offset?: number; limit?: number };
type Selection = { productId: string; variantId: string };
type TransferPlan = {
  destinationPath: string[];
  lines: (Selection & { sourcePath: string[]; quantity?: number })[];
};
type TransferLine = { variantId: string; sourceLocationId: string; qty: number };
type Review = {
  targetLocationId: string;
  items: (TransferLine & { expectedSourceQty: number; expectedDestinationQty: number })[];
};
type Transfer = {
  id: string;
  targetLocationId: string;
  usePreferredLocations: boolean;
  status: "draft" | "in_transit" | "received" | "cancelled";
  items: (TransferLine & { destinationLocationId: string | null })[];
};
type Token = { origin: string; transferId: string; plan: TransferPlan; review: Review; fingerprint: string };
type StockCount = {
  locationPath: string[] | null;
  reason: string;
  lines: { variantId: string; expectedQty: number; countedQty: number }[];
};

const productHeader = "id name categoryId kind archivedAt";
const variantFields = "id sku label barcode unit qtyDecimals stock { locationId qty }";
const transferFields = "id status targetLocationId usePreferredLocations items { variantId sourceLocationId qty destinationLocationId }";
const maxTransferQty = 2_147_483_647;

function placePaths(places: Place[]) {
  const byId = new Map(places.map(place => [place.id, place]));
  return new Map(places.map(place => {
    const path: string[] = [];
    const seen = new Set<string>();
    let archived = false;
    let current: Place | undefined = place;
    while (current) {
      if (seen.has(current.id)) throw new Error(`Invalid location or category hierarchy at ${current.id}.`);
      seen.add(current.id);
      path.unshift(current.name);
      archived ||= Boolean(current.archivedAt);
      const parentId: string | null = current.parentId;
      current = parentId ? byId.get(parentId) : undefined;
      if (parentId && !current) throw new Error(`Parent ${parentId} is missing for ${place.name}.`);
    }
    return [place.id, { locationId: place.id, path, archived }] as const;
  }));
}

async function locationsFor(client: CastClient) {
  const { locations } = await client.graphql<{ locations: Place[] }>(
    "query CastInventoryLocations { locations(includeArchived:true) { id name parentId archivedAt } }");
  return placePaths(locations);
}

function exactLocation(locations: Map<string, Location>, path: string[]) {
  const matches = [...locations.values()].filter(location =>
    location.path.length === path.length && location.path.every((name, index) => name === path[index]));
  if (matches.length !== 1 || matches[0]!.archived) {
    throw new Error(`Need one active location with the exact full path ${JSON.stringify(path)}; found ${matches.length} matches. Use find_inventory_locations to check the path.`);
  }
  return matches[0]!;
}

function stockByLocation(rows: Variant["stock"], locations: Map<string, Location>) {
  const balances = new Map<string | null, number>([[null, 0]]);
  for (const { locationId, qty } of rows) balances.set(locationId, (balances.get(locationId) ?? 0) + qty);
  return [...balances.entries()].sort(([a], [b]) => (a ?? "").localeCompare(b ?? "")).map(([locationId, quantity]) => ({
    locationId,
    path: locationId === null ? null : locations.get(locationId)?.path ?? null,
    unlocated: locationId === null,
    archived: locationId === null ? false : locations.get(locationId)?.archived ?? null,
    quantity,
  }));
}

function variantOutput(product: ProductHeader, variant: Variant, locations: Map<string, Location>) {
  const { id, stock, ...identity } = variant;
  const balances = stockByLocation(stock, locations);
  return {
    productId: product.id, productName: product.name, variantId: id, ...identity,
    totalQuantity: balances.reduce((total, row) => total + row.quantity, 0),
    balances,
  };
}

function paging<T>(items: T[], offset = 0, limit = 25) {
  const page = items.slice(offset, offset + limit);
  return { items: page, total: items.length, offset, nextOffset: offset + page.length < items.length ? offset + page.length : null };
}

async function getProducts(client: CastClient, productIds: string[]) {
  const ids = [...new Set(productIds)];
  if (!ids.length) return new Map<string, Product>();
  const variables = Object.fromEntries(ids.map((id, index) => [`p${index}`, id]));
  const definitions = ids.map((_, index) => `$p${index}:ID!`).join(",");
  const fields = ids.map((_, index) => `p${index}:product(id:$p${index}){${productHeader} variants{${variantFields}}}`).join("\n");
  const data = await client.graphql<Record<string, Product | null>>(`query CastInventoryProducts(${definitions}){${fields}}`, variables);
  return new Map(Object.values(data).flatMap(product => product ? [[product.id, product] as const] : []));
}

export async function findInventoryLocations(client: CastClient, args: { search?: string; offset?: number; limit?: number }) {
  const locations = await locationsFor(client);
  const term = args.search?.trim().toLowerCase() ?? "";
  const matches = [...locations.values()].filter(location => location.path.join(" / ").toLowerCase().includes(term))
    .sort((a, b) => a.path.join(" / ").localeCompare(b.path.join(" / ")));
  return { origin: client.origin, ...paging(matches, args.offset, args.limit) };
}

export async function searchInventory(client: CastClient, args: Search) {
  const search = args.search.trim();
  if (!search) throw new Error("Supply a product search term.");
  const [{ products, categories }, locations] = await Promise.all([
    client.graphql<{ products: ProductHeader[]; categories: Place[] }>(
      `query CastInventorySearch($search:String!){
        products(search:$search){${productHeader}} categories{id name parentId archivedAt}
      }`, { search }),
    locationsFor(client),
  ]);
  const categoriesById = placePaths(categories);
  const found = products.filter(product => !args.categoryId || product.categoryId === args.categoryId)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const { items, ...page } = paging(found, args.offset, args.limit);
  const details = await getProducts(client, items.map(product => product.id));
  return {
    origin: client.origin, ...page, items: items.map(product => ({
      productId: product.id, productName: product.name, kind: product.kind, categoryId: product.categoryId,
      categoryPath: product.categoryId ? categoriesById.get(product.categoryId)?.path ?? null : null,
      variants: details.get(product.id)?.variants.map(variant => variantOutput(product, variant, locations)) ?? [],
    })),
  };
}

async function selectedInventory(client: CastClient, selections: Selection[]) {
  const [locations, products] = await Promise.all([
    locationsFor(client), getProducts(client, selections.map(line => line.productId)),
  ]);
  const byId = new Map<string, ReturnType<typeof variantOutput>>();
  for (const { productId, variantId } of selections) {
    const product = products.get(productId);
    const variant = product?.variants.find(item => item.id === variantId);
    if (!product || !variant) throw new Error(`Variant ${variantId} was not found on product ${productId}.`);
    byId.set(variantId, variantOutput(product, variant, locations));
  }
  return { byId, locations, products };
}

async function transferPreview(client: CastClient, plan: TransferPlan) {
  const { byId, locations, products } = await selectedInventory(client, plan.lines);
  const destination = exactLocation(locations, plan.destinationPath);
  const review: Review = { targetLocationId: destination.locationId, items: [] };
  const seen = new Set<string>();
  const blockers: string[] = [];
  const sources = plan.lines.map(line => {
    const source = exactLocation(locations, line.sourcePath);
    const key = `${line.variantId}:${source.locationId}`;
    if (seen.has(key)) throw new Error(`Variant ${line.variantId} has more than one line at ${line.sourcePath.join(" / ")}.`);
    seen.add(key);
    if (source.locationId === destination.locationId) throw new Error("Source and destination must differ.");
    const product = products.get(line.productId)!;
    const variant = byId.get(line.variantId)!;
    if (product.kind !== "physical" || product.archivedAt) throw new Error(`Select an active physical product: ${product.name}.`);
    const sourceQuantity = variant.balances.find(row => row.locationId === source.locationId)?.quantity ?? 0;
    const destinationQuantity = variant.balances.find(row => row.locationId === destination.locationId)?.quantity ?? 0;
    const proposed = line.quantity ?? Math.max(0, sourceQuantity);
    let quantityToMove = proposed;
    if (!Number.isInteger(proposed) || proposed < 0 || proposed > maxTransferQty) {
      blockers.push(`${variant.sku}: transfer quantity must be a whole number up to ${maxTransferQty}.`);
      quantityToMove = 0;
    } else if (proposed > 0 && proposed > sourceQuantity) {
      blockers.push(`${variant.sku} at ${source.path.join(" / ")}: requested ${proposed}, available ${sourceQuantity}.`);
      quantityToMove = 0;
    }
    if (quantityToMove > 0) review.items.push({
      variantId: line.variantId, sourceLocationId: source.locationId, qty: quantityToMove,
      expectedSourceQty: sourceQuantity, expectedDestinationQty: destinationQuantity,
    });
    return { variantId: line.variantId, source, sourceQuantity, requestedQuantity: line.quantity ?? null, quantityToMove };
  });
  if (!review.items.length && !blockers.length) blockers.push("No positive source stock to transfer.");
  const units = new Map<string, { quantityToMove: number; destinationQuantity: number; projectedDestinationQuantity: number }>();
  const variants = [...byId.values()].map(variant => {
    const destinationQuantity = variant.balances.find(row => row.locationId === destination.locationId)?.quantity ?? 0;
    const quantityToMove = sources.filter(line => line.variantId === variant.variantId)
      .reduce((total, line) => total + line.quantityToMove, 0);
    const projectedDestinationQuantity = destinationQuantity + quantityToMove;
    const totals = units.get(variant.unit) ?? { quantityToMove: 0, destinationQuantity: 0, projectedDestinationQuantity: 0 };
    totals.quantityToMove += quantityToMove;
    totals.destinationQuantity += destinationQuantity;
    totals.projectedDestinationQuantity += projectedDestinationQuantity;
    units.set(variant.unit, totals);
    return { ...variant, quantityToMove, destinationQuantity, projectedDestinationQuantity };
  });
  return {
    review,
    evidence: { origin: client.origin, destination, sources, variants, blockers, totalsByUnit: Object.fromEntries(units) },
  };
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function previewTransfer(client: CastClient, plan: TransferPlan) {
  const { evidence, review } = await transferPreview(client, plan);
  const token: Token = {
    origin: client.origin, transferId: ulid(), plan, review, fingerprint: fingerprint(evidence),
  };
  return { ...evidence, reviewToken: evidence.blockers.length ? null : Buffer.from(JSON.stringify(token)).toString("base64url") };
}

function readToken(value: string): Token {
  try {
    const token = JSON.parse(Buffer.from(value, "base64url").toString()) as Token;
    if (typeof token.origin === "string" && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(token.transferId) &&
        Array.isArray(token.plan?.lines) && token.plan.lines.length > 0 &&
        Array.isArray(token.review?.items) && token.review.items.length > 0 &&
        typeof token.fingerprint === "string") return token;
  } catch { /* Report invalid tokens consistently. */ }
  throw new Error("Use the review token from the approved transfer preview.");
}

async function getTransfer(client: CastClient, id: string) {
  return (await client.graphql<{ stockTransfer: Transfer | null }>(
    `query CastReadTransfer($id:ID!){stockTransfer(id:$id){${transferFields}}}`, { id })).stockTransfer;
}

function verifyTransfer(transfer: Transfer, review: Review) {
  const lineKey = ({ variantId, sourceLocationId, qty }: TransferLine) => JSON.stringify([variantId, sourceLocationId, qty]);
  if (transfer.usePreferredLocations || transfer.targetLocationId !== review.targetLocationId ||
      JSON.stringify(transfer.items.map(lineKey).sort()) !== JSON.stringify(review.items.map(lineKey).sort()) ||
      (transfer.status === "received" && transfer.items.some(item => item.destinationLocationId !== review.targetLocationId))) {
    throw new Error("The saved transfer differs from the approved preview.");
  }
  if (transfer.status === "cancelled") throw new Error("The saved transfer was cancelled. Preview again if a new transfer is needed.");
}

export async function approveTransfer(client: CastClient, reviewToken: string) {
  const { origin, transferId: id, plan, review, fingerprint: reviewed } = readToken(reviewToken);
  if (client.origin !== origin) throw new Error(`This preview belongs to ${origin}, not the current Retale environment.`);
  try {
    let transfer = await getTransfer(client, id);
    if (!transfer || transfer.status === "draft") {
      const current = await transferPreview(client, plan);
      if (current.evidence.blockers.length || fingerprint(current.evidence) !== reviewed ||
          fingerprint(current.review) !== fingerprint(review)) {
        throw new Error("The inventory or location paths changed. Preview the transfer and get approval again.");
      }
    }
    if (!transfer) {
      const items = review.items.map(({ variantId, sourceLocationId, qty }) => ({ variantId, sourceLocationId, qty }));
      transfer = await advance(client, id, "created", () => client.graphql<{ saved: Transfer }>(
        `mutation CastCreateTransfer($id:ID!,$target:ID!,$items:[StockTransferItemInput!]!){
          saved:createStockTransfer(draftId:$id,targetLocationId:$target,usePreferredLocations:false,items:$items){${transferFields}}
        }`, { id, target: review.targetLocationId, items }));
    }
    verifyTransfer(transfer, review);
    if (transfer.status === "draft") {
      transfer = await advance(client, id, "dispatched", () => client.graphql<{ saved: Transfer }>(
        `mutation CastDispatchTransfer($id:ID!,$review:StockTransferDispatchReviewInput!){
          saved:dispatchStockTransfer(id:$id,review:$review){${transferFields}}
        }`, { id, review }));
      verifyTransfer(transfer, review);
    }
    if (transfer.status === "in_transit") {
      transfer = await advance(client, id, "received", () => client.graphql<{ saved: Transfer }>(
        `mutation CastReceiveTransfer($id:ID!){
          saved:receiveStockTransfer(id:$id,usePreferredLocations:false){${transferFields}}
        }`, { id }));
      verifyTransfer(transfer, review);
    }
    const { byId, locations } = await selectedInventory(client, plan.lines);
    const variants = [...byId.values()].map(({ balances, ...variant }) => ({
      ...variant,
      destinationQuantity: balances.find(row => row.locationId === transfer.targetLocationId)?.quantity ?? 0,
      remainingOutsideDestination: balances.filter(row => row.locationId !== transfer.targetLocationId && row.quantity !== 0),
    }));
    return { origin, transferId: id, status: transfer.status, destination: locations.get(transfer.targetLocationId), variants };
  } catch (error) {
    throw new Error(`Transfer ${id}: ${error instanceof Error ? error.message : String(error)} Check this ID or retry with the same approval token if the outcome is uncertain.`);
  }
}

// A mutation can commit before the connection fails. Resume only when the
// exact saved ID confirms that this step completed.
async function advance(client: CastClient, id: string, phase: "created" | "dispatched" | "received", run: () => Promise<{ saved: Transfer }>) {
  try {
    return (await run()).saved;
  } catch (error) {
    const saved = await getTransfer(client, id).catch(() => null);
    if (saved && (phase === "created" || saved.status === "received" ||
        (phase === "dispatched" && saved.status === "in_transit"))) return saved;
    throw error;
  }
}

export async function approveStockCount(client: CastClient, args: StockCount) {
  const locations = await locationsFor(client);
  const location = args.locationPath === null ? null : exactLocation(locations, args.locationPath);
  const locationId = location?.locationId ?? null;
  const { bulkAdjustStock: adjusted } = await client.graphql<{ bulkAdjustStock: number }>(
    `mutation CastApplyCount($locationId:ID,$reason:String!,$lines:[BulkStockCountInput!]!){
      bulkAdjustStock(locationId:$locationId,reason:$reason,lines:$lines)
    }`, { locationId, reason: args.reason, lines: args.lines });
  const lines = await Promise.all(args.lines.map(async line => {
    const { variantStock } = await client.graphql<{ variantStock: Variant["stock"] }>(
      "query CastCountReadback($id:ID!){variantStock(variantId:$id){locationId qty}}", { id: line.variantId });
    const actualQty = stockByLocation(variantStock, locations).find(row => row.locationId === locationId)?.quantity ?? 0;
    return { ...line, actualQty };
  }));
  return { origin: client.origin, location, adjusted, lines };
}
