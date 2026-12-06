// Locations service: CRUD, reparenting (with cycle check), archive, and a
// guarded hard delete. The hierarchy is a forest; see docs/design-decisions.md
// → "Locations". Stock-holding checks live here because hard delete must
// refuse to orphan stock.

import { eq, isNull } from "drizzle-orm";
import { ulid } from "ulid";
import { LOCATION_GRID_COLORS, locations, type LocationGridCell } from "../db/schema/locations.ts";
import { stockLocations } from "../db/schema/stock.ts";
import { db } from "../lib/db.ts";

export type LocationErrorCode =
  | "LOCATION_NOT_FOUND"
  | "LOCATION_CYCLE"
  | "LOCATION_ARCHIVED"
  | "GRID_REVISION_CONFLICT"
  | "HAS_CHILDREN"
  | "HAS_STOCK"
  | "INVALID_INPUT";

export class LocationError extends Error {
  constructor(
    public code: LocationErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "LocationError";
  }
}

type Location = typeof locations.$inferSelect;

export function listLocations(includeArchived = false): Promise<Location[]> {
  return db
    .select()
    .from(locations)
    .where(includeArchived ? undefined : isNull(locations.archivedAt));
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function loadLocation(id: string, connection: typeof db | Tx = db): Promise<Location> {
  const row = await connection.query.locations.findFirst({ where: eq(locations.id, id) });
  if (!row) throw new LocationError("LOCATION_NOT_FOUND");
  return row;
}

export { loadLocation as getLocation };

type GridInput = {
  gridCells?: readonly (readonly number[])[] | null;
  gridColor?: string | null;
};

function normalizeCells(cells: GridInput["gridCells"]): LocationGridCell[] {
  if (cells == null) return [];
  const result: LocationGridCell[] = [];
  const seen = new Set<string>();
  for (const cell of cells) {
    if (!Array.isArray(cell) || cell.length !== 2 || !cell.every(n => Number.isInteger(n) && n >= -2147483648 && n <= 2147483647)) {
      throw new LocationError("INVALID_INPUT", "Each grid cell must contain two integer coordinates.");
    }
    const [x, y] = cell;
    const key = x + "," + y;
    if (!seen.has(key)) {
      seen.add(key);
      result.push([x, y]);
    }
  }
  return result;
}

function gridColor(value: GridInput["gridColor"]): Location["gridColor"] {
  const color = LOCATION_GRID_COLORS.find(c => c === (value ?? "blue"));
  if (!color) throw new LocationError("INVALID_INPUT", "Unknown grid color.");
  return color;
}

/** Keep parent links stable through commit, including when two moves cross paths. */
async function lockDestination(tx: Tx, parentId: string | null, movingId?: string): Promise<void> {
  const seen = new Set<string>(movingId ? [movingId] : []);
  let cursor = parentId;
  while (cursor !== null) {
    if (seen.has(cursor)) throw new LocationError("LOCATION_CYCLE");
    seen.add(cursor);
    const rows: Pick<Location, "parentId" | "archivedAt">[] = await tx.select({
      parentId: locations.parentId, archivedAt: locations.archivedAt,
    }).from(locations).where(eq(locations.id, cursor)).for("update");
    const parent = rows[0];
    if (!parent) throw new LocationError("LOCATION_NOT_FOUND");
    if (cursor === parentId && parent.archivedAt) {
      throw new LocationError("LOCATION_ARCHIVED", "Choose an active parent location.");
    }
    if (!movingId) return;
    cursor = parent.parentId;
  }
}

type LocationFields = {
  name?: string;
  parentId?: string | null;
  code?: string | null;
  notes?: string | null;
  sortOrder?: number;
} & GridInput;

export async function createLocation(input: LocationFields & {
  name: string;
  createdByUserId: string;
}): Promise<Location> {
  const name = input.name.trim();
  if (!name) throw new LocationError("INVALID_INPUT", "name is required");
  const cells = normalizeCells(input.gridCells);
  const color = gridColor(input.gridColor);
  const parentId = input.parentId ?? null;

  return db.transaction(async (tx) => {
    await lockDestination(tx, parentId);
    const id = ulid();
    await tx.insert(locations).values({
      id, parentId, name, gridColor: color, gridCells: cells.length ? cells : null,
      code: input.code ?? null,
      notes: input.notes ?? null,
      sortOrder: input.sortOrder ?? 0,
      createdByUserId: input.createdByUserId,
    });
    return loadLocation(id, tx);
  });
}

export async function updateLocation(
  id: string,
  patch: LocationFields & { expectedGridRevision?: number | null },
): Promise<Location> {
  const cells = patch.gridCells !== undefined ? normalizeCells(patch.gridCells) : undefined;
  const color = patch.gridColor !== undefined ? gridColor(patch.gridColor) : undefined;
  const name = patch.name?.trim();
  if (patch.name !== undefined && !name) throw new LocationError("INVALID_INPUT", "name is required");

  try {
    return await db.transaction(async (tx) => {
      const [current] = await tx.select().from(locations).where(eq(locations.id, id)).for("update");
      if (!current) throw new LocationError("LOCATION_NOT_FOUND");
      if (patch.expectedGridRevision != null && patch.expectedGridRevision !== current.gridRevision) {
        throw new LocationError("GRID_REVISION_CONFLICT", "This location was edited elsewhere. Reload its grid before saving.");
      }

      const parentId = patch.parentId === undefined ? current.parentId : patch.parentId;
      const moved = parentId !== current.parentId;
      const updates: Partial<typeof locations.$inferInsert> = {
        name, code: patch.code, notes: patch.notes, sortOrder: patch.sortOrder,
      };

      if (moved || cells !== undefined || color !== undefined) {
        if (current.archivedAt) throw new LocationError("LOCATION_ARCHIVED", "An archived location cannot be placed or drawn.");
        await lockDestination(tx, parentId, moved ? id : undefined);
        // The footprint is in its parent's coordinates. A tree-only move unplaces it.
        if (moved) updates.parentId = parentId;
        if (moved || cells !== undefined) updates.gridCells = cells?.length ? cells : null;
        if (color !== undefined) updates.gridColor = color;
        updates.gridRevision = current.gridRevision + 1;
      }

      if (Object.values(updates).some(value => value !== undefined)) {
        await tx.update(locations).set(updates).where(eq(locations.id, id));
      }
      return loadLocation(id, tx);
    });
  } catch (error) {
    // InnoDB aborts one transaction if simultaneous moves lock opposing ancestors.
    if ((error as { cause?: { code?: string } })?.cause?.code === "ER_LOCK_DEADLOCK") {
      throw new LocationError("GRID_REVISION_CONFLICT", "The location hierarchy changed during this edit. Reload its grid before saving.");
    }
    throw error;
  }
}

export async function setLocationArchived(id: string, archived: boolean): Promise<Location> {
  await loadLocation(id);
  await db
    .update(locations)
    .set({ archivedAt: archived ? new Date() : null })
    .where(eq(locations.id, id));
  return loadLocation(id);
}

/**
 * Hard delete. Refused unless the location has no children and holds no
 * stock. Zero-qty `stock_locations` rows are cleared first so the FK does not
 * block the delete. POS / open-session references are checked once those
 * domains exist.
 */
export async function hardDeleteLocation(id: string): Promise<void> {
  await loadLocation(id);

  const child = await db.query.locations.findFirst({
    where: eq(locations.parentId, id),
  });
  if (child) throw new LocationError("HAS_CHILDREN");

  const stockRows = await db
    .select()
    .from(stockLocations)
    .where(eq(stockLocations.locationId, id));
  if (stockRows.some((r) => r.qty !== 0)) throw new LocationError("HAS_STOCK");

  await db.transaction(async (tx) => {
    await tx.delete(stockLocations).where(eq(stockLocations.locationId, id));
    await tx.delete(locations).where(eq(locations.id, id));
  });
}
