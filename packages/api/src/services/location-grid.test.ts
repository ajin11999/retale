import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { graphql } from "graphql";
import { ulid } from "ulid";
import { roles, rolePermissions, users } from "../db/schema/auth.ts";
import { locations } from "../db/schema/locations.ts";
import { db } from "../lib/db.ts";
import { schema } from "../schema/index.ts";
import {
  createLocation, getLocation, setLocationArchived, updateLocation,
} from "./location-service.ts";

const userId = ulid();
const create = (name: string, parentId: string | null = null, gridCells?: number[][]) =>
  createLocation({ name, createdByUserId: userId, parentId, gridCells });

beforeAll(async () => {
  await db.insert(users).values({ id: userId, name: "Location grid test", username: userId, passwordHash: "x" });
});

afterAll(async () => {
  const ownLocations = eq(locations.createdByUserId, userId);
  await db.update(locations).set({ parentId: null }).where(ownLocations);
  await db.delete(locations).where(ownLocations);
  await db.delete(users).where(eq(users.id, userId));
});

test("placing a populated location keeps its independent interior and retains legacy metadata edits", async () => {
  const shop = await create("Shop", null, [[1, 0]]);
  const rack = await create("Rack A");
  const shelf = await create("Shelf 1", rack.id, [[13, -21]]);
  const footprint = [[-3, 4], [-3, 5], [-2, 5]];
  const placed = await updateLocation(rack.id, {
    parentId: shop.id, gridCells: [...footprint, [-3, 4]], gridColor: "teal", expectedGridRevision: 0,
  });
  expect(placed).toMatchObject({ gridCells: footprint, parentId: shop.id, gridColor: "teal", gridRevision: 1 });
  expect(await getLocation(shelf.id)).toMatchObject({ parentId: rack.id, gridCells: [[13, -21]], gridRevision: 0 });

  const edited = await updateLocation(rack.id, { name: "Rack B", parentId: shop.id });
  expect(edited).toMatchObject({ name: "Rack B", gridCells: footprint, gridRevision: 1 });
  const moved = await updateLocation(rack.id, { parentId: null });
  expect(moved).toMatchObject({ parentId: null, gridCells: null, gridColor: "teal", gridRevision: 2 });
  expect((await getLocation(shelf.id)).gridCells).toEqual([[13, -21]]);
});

test("malformed geometry, cycles, and archived placement leave the old footprint intact", async () => {
  const parent = await create("Room");
  const child = await create("Rack", parent.id, [[0, 0]]);
  await expect(updateLocation(child.id, { gridCells: [[1]] })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(updateLocation(child.id, { gridColor: "invalid" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(updateLocation(parent.id, { parentId: child.id })).rejects.toMatchObject({ code: "LOCATION_CYCLE" });
  await setLocationArchived(parent.id, true);
  await expect(create("New rack", parent.id)).rejects.toMatchObject({ code: "LOCATION_ARCHIVED" });
  await expect(updateLocation(child.id, { gridCells: [[2, 2]] })).rejects.toMatchObject({ code: "LOCATION_ARCHIVED" });
  await expect(updateLocation(parent.id, { gridCells: [[2, 2]] })).rejects.toMatchObject({ code: "LOCATION_ARCHIVED" });
  expect(await getLocation(child.id)).toMatchObject({ parentId: parent.id, gridCells: [[0, 0]], gridRevision: 0 });
  expect((await getLocation(parent.id)).parentId).toBeNull();

  // An active child can still be moved out of an archived parent.
  expect(await updateLocation(child.id, { parentId: null, gridCells: [[1, 1]] })).toMatchObject({ parentId: null, gridRevision: 1 });
});

test("only one of two geometry edits based on the same revision can succeed", async () => {
  const rack = await create("Contested rack", null, [[0, 0]]);
  const updates = await Promise.allSettled([1, 2].map(x =>
    updateLocation(rack.id, { expectedGridRevision: 0, gridCells: [[x, 0]] })
  ));
  expect(updates.filter(result => result.status === "fulfilled")).toHaveLength(1);
  expect(updates.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "GRID_REVISION_CONFLICT" } });
  expect((await getLocation(rack.id)).gridRevision).toBe(1);
});

test("concurrent opposite reparentings preserve an acyclic forest", async () => {
  const a = await create("A");
  const b = await create("B");
  const updates = await Promise.allSettled([
    updateLocation(a.id, { parentId: b.id }),
    updateLocation(b.id, { parentId: a.id }),
  ]);
  expect(updates.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const [left, right] = await Promise.all([getLocation(a.id), getLocation(b.id)]);
  expect([left.parentId, right.parentId].filter(id => id === null)).toHaveLength(1);
});

test("GraphQL exposes old locations as unplaced and round-trips signed coordinates", async () => {
  const roleId = ulid();
  await db.insert(roles).values({ id: roleId, name: roleId });
  try {
    await db.insert(rolePermissions).values({ roleId, permissionKey: "location.edit" });
    const contextValue = { viewer: { userId, isRoot: false, roleIds: [roleId] } };
    const rack = await create("Unplaced");
    const query = 'query ReadGrid($id: ID!) { location(id: $id) { gridCells gridColor gridRevision } }';
    const before = await graphql({ schema, source: query, contextValue, variableValues: { id: rack.id } });
    expect(before.errors).toBeUndefined();
    expect(before.data?.location).toEqual({ gridCells: [], gridColor: "blue", gridRevision: 0 });

    const source = `mutation Draw($id: ID!, $cells: [[Int!]!]!) {
      updateLocation(id: $id, gridCells: $cells, gridColor: "rose", expectedGridRevision: 0) {
        gridCells gridColor gridRevision
      }
    }`;
    const cells = [[-2, 6], [0, 0], [401, -1502]];
    const write = await graphql({ schema, source, contextValue, variableValues: { id: rack.id, cells } });
    expect(write.errors).toBeUndefined();
    const after = await graphql({ schema, source: query, contextValue, variableValues: { id: rack.id } });
    expect(after.errors).toBeUndefined();
    expect(after.data?.location).toEqual({ gridCells: cells, gridColor: "rose", gridRevision: 1 });

    const stale = await graphql({ schema, source, contextValue, variableValues: { id: rack.id, cells: [] } });
    expect(stale.errors?.[0]?.extensions.code).toBe("GRID_REVISION_CONFLICT");
  } finally {
    await db.delete(rolePermissions).where(eq(rolePermissions.roleId, roleId));
    await db.delete(roles).where(eq(roles.id, roleId));
  }
});
