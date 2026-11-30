import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { and, asc, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { monotonicFactory, ulid } from "ulid";
import { users } from "../db/schema/auth.ts";
import { vendorCatalogImports, vendorCatalogItems, vendorCatalogTaskEvents, vendorCatalogTasks } from "../db/schema/vendor-catalog.ts";
import { vendors } from "../db/schema/vendors.ts";
import { db } from "../lib/db.ts";
import { isMoney } from "../lib/money.ts";
import { ensureDir, UPLOADS_DIR } from "../lib/uploads.ts";
import { boundedText, WorkflowError } from "./agent-service.ts";
import { CatalogExtractError } from "./catalog-extract-service.ts";
import { answerPricelistQuestion, answerSavedRowQuestion, applyChatEdits, planRowChat, planWorkbookChat, readMappedSheets, switchWorkbookPriceBasis, type ChatCatalogRow } from "./catalog-chat-service.ts";
import { catalogFileKind, MAX_CATALOG_BYTES, readCatalogFile } from "./catalog-file-service.ts";
import { CatalogImportError, MAX_CATALOG_ROWS, writeCatalogImport, type CatalogTransaction, type IncomingCatalogRow } from "./catalog-import-service.ts";
import {
  extractMappedWorkbook, needsWorkbookMapping, readWorkbook, suggestWorkbookMapping, workbookPreview,
  workbookSheets, type WorkbookMapping,
} from "./catalog-workbook-service.ts";

const directory = join(UPLOADS_DIR, "vendor-pricelists");
const eventId = monotonicFactory();
const leaseMs = 5 * 60_000;
const activeRuns = new Map<string, AbortController>();
const cancelledRunCode = "CANCELLED";
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const normalize = (value: string) => value.trim().toLowerCase();
const duplicateWarning = "This code or name appears more than once in the file.";
const targetWarning = "More than one row targets the same catalog item.";

type ReviewEdit = ChatCatalogRow & { key: string; selected: boolean };
type Item = typeof vendorCatalogItems.$inferSelect;
type ReviewRow = ReviewEdit & {
  matchedItemId: string | null;
  matchedName: string | null;
  oldPriceMinor: number | null;
  matchState: string | null;
  issues: string[];
};
type Draft = {
  rows: ReviewRow[];
  warnings: string[];
  workbookMapping?: WorkbookMapping;
  workbookMappings?: WorkbookMapping[];
  chat?: boolean;
  question?: string;
};
type PreparedReview = Omit<Draft, "rows"> & { rows: ChatCatalogRow[]; modelUsed: string; priceBasisChanged?: boolean; reviewMessage?: string };
const blankDraft: Draft = { rows: [], warnings: [] };

function indexBy(items: Item[], field: "vendorCode" | "name") {
  const index = new Map<string, Item[]>();
  for (const item of items) {
    const key = normalize(item[field]);
    if (key) index.set(key, [...(index.get(key) ?? []), item]);
  }
  return index;
}

function rowIdentity(row: IncomingCatalogRow) {
  return normalize(row.vendorCode) ? `code:${normalize(row.vendorCode)}` : `name:${normalize(row.name)}`;
}

function withFileDuplicateWarnings(rows: ReviewRow[]) {
  const occurrences = new Map<string, number>();
  for (const row of rows) {
    if (row.excluded) continue;
    const identity = rowIdentity(row);
    occurrences.set(identity, (occurrences.get(identity) ?? 0) + 1);
  }
  return rows.map((row) => {
    const issues = row.issues.filter((issue) => issue !== duplicateWarning);
    if (!row.excluded && (occurrences.get(rowIdentity(row)) ?? 0) > 1) issues.push(duplicateWarning);
    return { ...row, issues };
  });
}

function reviewRows(rows: ReviewEdit[], items: Item[]): ReviewRow[] {
  const byCode = indexBy(items, "vendorCode");
  const byName = indexBy(items, "name");
  return withFileDuplicateWarnings(rows.map((row) => {
    const code = normalize(row.vendorCode);
    const names = byName.get(normalize(row.name)) ?? [];
    const candidates = code ? byCode.get(code) ?? names.filter((item) => !item.vendorCode.trim()) : names;
    const match = candidates.length === 1 ? candidates[0]! : null;
    const issues: string[] = [];
    if (candidates.length > 1) issues.push("Multiple catalog rows match. Use a unique vendor code or skip this row.");
    if (match && (match.archivedAt || !match.isActive)) issues.push("The matching catalog row is inactive or archived.");
    if (match?.unitText && normalize(row.unitText) !== normalize(match.unitText)) {
      issues.push(`Confirm the unit matches the existing catalog unit (${match.unitText}).`);
    }
    if (row.priceMinor === null) issues.push("Enter the IDR price or skip this row.");
    return {
      ...row, matchedItemId: match?.id ?? null, matchedName: match?.name ?? null, oldPriceMinor: match?.priceMinor ?? null,
      matchState: match ? JSON.stringify([match.id, match.vendorCode, match.name, match.unitText, match.priceMinor, match.moq, match.note]) : null,
      issues,
    };
  }));
}

function suggestIncludedRows(rows: ReviewRow[]) {
  const targets = new Map<string, number>();
  for (const row of rows) {
    if (row.matchedItemId && !row.excluded) targets.set(row.matchedItemId, (targets.get(row.matchedItemId) ?? 0) + 1);
  }
  return rows.map((row) => {
    const issues = row.issues.filter((issue) => issue !== targetWarning);
    if (!row.excluded && row.matchedItemId && (targets.get(row.matchedItemId) ?? 0) > 1) issues.push(targetWarning);
    return { ...row, issues, selected: !row.excluded && !issues.length };
  });
}

function normalizeEdits(rows: ReviewEdit[]): ReviewEdit[] {
  if (rows.length > MAX_CATALOG_ROWS) throw new WorkflowError("INVALID_INPUT", "Limit the review to 2,000 rows.");
  return rows.map((row) => {
    const priceMinor = row.priceMinor ?? null;
    const moq = row.moq ?? null;
    if (priceMinor !== null && (!isMoney(priceMinor) || priceMinor < 0 || priceMinor >= 1e17)) {
      throw new WorkflowError("INVALID_INPUT", "Enter a valid IDR price with up to two decimal places.");
    }
    if (moq !== null && (!Number.isInteger(moq) || moq <= 0 || moq > 2_147_483_647)) {
      throw new WorkflowError("INVALID_INPUT", "Minimum order quantity must be a positive whole number.");
    }
    return {
      key: row.key, selected: row.selected, name: boundedText(row.name, "Description", 300),
      vendorCode: row.vendorCode.trim().slice(0, 100), unitText: row.unitText.trim().slice(0, 50),
      priceMinor, moq, note: row.note.trim().slice(0, 1000),
    };
  });
}

function event(tx: CatalogTransaction, values: Omit<typeof vendorCatalogTaskEvents.$inferInsert, "id">) {
  return tx.insert(vendorCatalogTaskEvents).values({ ...values, id: eventId() });
}

function hasActiveRun(task: Pick<typeof vendorCatalogTasks.$inferSelect, "runId" | "runStartedAt">) {
  return !!task.runId && (activeRuns.has(task.runId)
    || (!!task.runStartedAt && Date.now() - task.runStartedAt.getTime() < leaseMs));
}

async function lockTask(tx: CatalogTransaction, id: string) {
  const [record] = await tx.select({ task: vendorCatalogTasks, entry: vendorCatalogImports })
    .from(vendorCatalogImports).innerJoin(vendorCatalogTasks, eq(vendorCatalogTasks.importId, vendorCatalogImports.id))
    .where(eq(vendorCatalogImports.id, id)).for("update");
  if (!record) throw new WorkflowError("NOT_FOUND", "Pricelist task not found.");
  return record;
}

function checkRevision(record: Awaited<ReturnType<typeof lockTask>>, revision: number) {
  if (record.entry.status === "confirmed" || hasActiveRun(record.task) || record.task.revision !== revision) {
    throw new WorkflowError("CONFLICT", "The task changed. Reload it before continuing.");
  }
}

async function getDraft(executor: CatalogTransaction | typeof db, id: string, revision: number): Promise<Draft> {
  if (!revision) return blankDraft;
  const [row] = await executor.select({ json: vendorCatalogTaskEvents.draftJson }).from(vendorCatalogTaskEvents)
    .where(and(eq(vendorCatalogTaskEvents.importId, id), eq(vendorCatalogTaskEvents.revision, revision)));
  if (!row?.json) throw new WorkflowError("NOT_FOUND", "Pricelist review revision not found.");
  return JSON.parse(row.json) as Draft;
}

function taskSummaries() {
  return db.select({
    id: vendorCatalogImports.id, vendorId: vendors.id, vendorName: vendors.name, fileName: vendorCatalogImports.fileName,
    status: vendorCatalogImports.status, modelUsed: vendorCatalogImports.modelUsed, createdAt: vendorCatalogImports.createdAt,
    errorCode: vendorCatalogImports.errorCode, errorMessage: vendorCatalogImports.errorMessage, revision: vendorCatalogTasks.revision,
    runId: vendorCatalogTasks.runId, runStartedAt: vendorCatalogTasks.runStartedAt,
  }).from(vendorCatalogTasks).innerJoin(vendorCatalogImports, eq(vendorCatalogImports.id, vendorCatalogTasks.importId))
    .innerJoin(vendors, eq(vendors.id, vendorCatalogImports.vendorId));
}

function summary(record: Awaited<ReturnType<typeof taskSummaries>>[number]) {
  const { runId, runStartedAt, errorCode, ...visible } = record;
  const running = hasActiveRun({ runId, runStartedAt });
  return {
    ...visible, fileName: record.fileName!, createdAt: record.createdAt.toISOString(), running,
    activeRunId: running ? runId : null,
    status: record.status === "pending" && !running ? "failed" as const
      : record.status === "failed" && errorCode === cancelledRunCode ? "cancelled" as const : record.status,
    errorMessage: record.status === "pending" && !running ? "Extraction was interrupted. Retry from the saved file." : record.errorMessage,
    acceptsCorrections: true,
    isWorkbook: catalogFileKind(record.fileName!) === "xlsx",
  };
}

export async function listCatalogTasks() {
  return (await taskSummaries().orderBy(desc(vendorCatalogImports.createdAt), desc(vendorCatalogImports.id))).map(summary);
}

export async function getCatalogTask(id: string) {
  const [record] = await taskSummaries().where(eq(vendorCatalogImports.id, id));
  if (!record) throw new WorkflowError("NOT_FOUND", "Pricelist task not found.");
  const events = await db.select({
    id: vendorCatalogTaskEvents.id, kind: vendorCatalogTaskEvents.kind, message: vendorCatalogTaskEvents.message,
    revision: vendorCatalogTaskEvents.revision, createdAt: vendorCatalogTaskEvents.createdAt, author: users.name,
  }).from(vendorCatalogTaskEvents).leftJoin(users, eq(users.id, vendorCatalogTaskEvents.userId))
    .where(eq(vendorCatalogTaskEvents.importId, id)).orderBy(asc(vendorCatalogTaskEvents.createdAt), asc(vendorCatalogTaskEvents.id));
  const draft = await getDraft(db, id, record.revision);
  const approvalCount = draft.chat && !draft.question && !record.errorMessage
    ? draft.rows.filter((row) => row.selected).length : 0;
  return {
    ...summary(record), ...draft, approvalCount,
    events: events.map((entry) => ({ ...entry, createdAt: entry.createdAt.toISOString() })),
  };
}

export async function getCatalogTaskRevision(id: string, revision: number) {
  if (revision <= 0) throw new WorkflowError("NOT_FOUND", "Pricelist review revision not found.");
  return getDraft(db, id, revision);
}

export async function getCatalogTaskFile(id: string) {
  const [record] = await db.select({ name: vendorCatalogImports.fileName, digest: vendorCatalogTasks.fileDigest })
    .from(vendorCatalogTasks).innerJoin(vendorCatalogImports, eq(vendorCatalogImports.id, vendorCatalogTasks.importId))
    .where(eq(vendorCatalogTasks.importId, id));
  if (!record) throw new WorkflowError("NOT_FOUND", "Pricelist task not found.");
  const data = await readFile(join(directory, id)).catch(() => {
    throw new WorkflowError("SOURCE_UNAVAILABLE", "The saved pricelist file could not be opened.");
  });
  if (digest(data) !== record.digest) {
    throw new WorkflowError("SOURCE_UNAVAILABLE", "The saved pricelist file changed. Upload it in a new task.");
  }
  return { name: record.name!, data };
}

async function taskWorkbook(id: string) {
  const { name, data } = await getCatalogTaskFile(id);
  if (catalogFileKind(name) !== "xlsx") throw new WorkflowError("INVALID_INPUT", "This task has no Excel workbook.");
  return readWorkbook(data);
}

export async function getCatalogWorkbook(id: string, sheet?: string | null, headerRow?: number | null) {
  const book = await taskWorkbook(id);
  return { ...workbookPreview(book, sheet, headerRow), requiresMapping: needsWorkbookMapping(book) };
}

export async function suggestCatalogWorkbookMapping(id: string, mapping: WorkbookMapping, instruction: string) {
  return suggestWorkbookMapping(await taskWorkbook(id), mapping, instruction);
}

export async function startCatalogTask(vendorId: string, filename: string, bytes: Uint8Array, userId: string, instruction?: unknown) {
  const note = instruction == null || instruction === "" ? null : boundedText(instruction, "Instruction", 2000);
  const [vendor] = await db.select({ id: vendors.id, archivedAt: vendors.archivedAt }).from(vendors).where(eq(vendors.id, vendorId));
  if (!vendor || vendor.archivedAt) throw new WorkflowError("INVALID_INPUT", "Choose an active vendor.");
  if (bytes.length < 1 || bytes.length > MAX_CATALOG_BYTES) {
    throw new WorkflowError("INVALID_INPUT", "Choose a nonempty file up to 15 MB.");
  }
  const name = filename.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (name.length > 255) throw new WorkflowError("INVALID_INPUT", "Use a filename of at most 255 characters.");
  catalogFileKind(name);
  const id = ulid();
  await ensureDir(directory);
  const path = join(directory, id);
  await writeFile(path, bytes, { flag: "wx", mode: 0o600 });
  try {
    await db.transaction(async (tx) => {
      await tx.insert(vendorCatalogImports).values({ id, vendorId, fileName: name, status: "pending", createdByUserId: userId });
      await tx.insert(vendorCatalogTasks).values({ importId: id, fileDigest: digest(bytes) });
      await event(tx, { importId: id, kind: "uploaded", userId, message: name });
    });
  } catch (error) {
    await unlink(path).catch(() => {});
    throw error;
  }
  return runCatalogTask(id, 0, note, userId);
}

async function prepareChatDraft(
  data: Uint8Array, name: string, previous: Draft, notes: string[], correction: string | null,
  options: { beforePdfBatch: () => Promise<void>; signal: AbortSignal },
): Promise<PreparedReview> {
  const kind = catalogFileKind(name);
  if (kind === "xlsx") {
    const book = readWorkbook(data);
    if (!notes.length && !previous.workbookMappings?.length) {
      const productSheets = workbookSheets(book).filter((sheet) => sheet.looksLikePricelist);
      const standard = productSheets.map((sheet) => workbookPreview(book, sheet.name).suggested);
      if (standard.length && standard.every((mapping) => mapping.vendorCode && mapping.price)) {
        return { ...readMappedSheets(book, standard), workbookMappings: standard, modelUsed: "xlsx" };
      }
    }
    if (correction || previous.workbookMappings?.length || needsWorkbookMapping(book) || book.SheetNames.length > 1) {
      const current = previous.workbookMappings ?? (previous.workbookMapping ? [previous.workbookMapping] : []);
      if (correction && !previous.question && current.length && previous.rows.length) {
        const changed = switchWorkbookPriceBasis(book, current, previous.rows, correction);
        if (changed) return { ...previous, ...changed, modelUsed: "xlsx" };
      }
      const { plan, modelUsed } = await planWorkbookChat(book, current, previous.rows, notes, previous.question, options.signal);
      if (plan.mappings) return { ...readMappedSheets(book, plan.mappings), workbookMappings: plan.mappings, modelUsed, question: plan.question };
      return {
        ...previous, modelUsed, question: plan.question,
        rows: plan.edits ? applyChatEdits(previous.rows, plan.edits, previous.question ? notes.join(" ") : correction ?? "") : previous.rows,
      };
    }
  }
  if (kind === "csv" && correction) {
    const source = previous.rows.length ? previous.rows : (await readCatalogFile(data, name)).rows
      .map((row, index) => ({ ...row, key: `row-${index + 1}`, issues: [] }));
    const { plan, modelUsed } = await planRowChat(source, notes, previous.question, options.signal);
    return { ...previous, modelUsed, question: plan.question,
      rows: plan.edits ? applyChatEdits(source, plan.edits, previous.question ? notes.join(" ") : correction) : source };
  }
  return readCatalogFile(data, name, notes, options);
}

export async function runCatalogTask(id: string, revision: number, correction: string | null, userId: string, mapping?: WorkbookMapping, reviewRequest?: string) {
  const note = correction == null ? null : boundedText(correction, "Correction", 2000);
  const runId = ulid();
  const { vendorId, kind } = await db.transaction(async (tx) => {
    const record = await lockTask(tx, id);
    checkRevision(record, revision);
    const kind = catalogFileKind(record.entry.fileName!);
    if (mapping && kind !== "xlsx") throw new WorkflowError("INVALID_INPUT", "This task has no Excel workbook.");
    if (!mapping && !note && !reviewRequest && record.entry.status === "ready" && !record.entry.errorMessage
      && record.entry.errorCode !== cancelledRunCode) {
      throw new WorkflowError("INVALID_INPUT", "Enter a correction to re-extract the file.");
    }
    await tx.update(vendorCatalogTasks).set({ runId, runStartedAt: new Date() }).where(eq(vendorCatalogTasks.importId, id));
    await tx.update(vendorCatalogImports).set({ status: "pending", errorMessage: null, errorCode: null }).where(eq(vendorCatalogImports.id, id));
    const request = mapping ? `Map ${mapping.sheet} using price column ${mapping.price}.${note ? `\n${note}` : ""}` : note ?? reviewRequest ?? "Extract rows from the file.";
    await event(tx, { importId: id, kind: "requested", message: request, userId });
    return { vendorId: record.entry.vendorId, kind };
  });
  const controller = new AbortController();
  activeRuns.set(runId, controller);
  const background = kind === "pdf" || kind === "image";
  async function finish() {
    // The stored lease also keeps other processes informed while the model is working.
    const heartbeat = background ? setInterval(() => {
      void db.update(vendorCatalogTasks).set({ runStartedAt: new Date() })
        .where(and(eq(vendorCatalogTasks.importId, id), eq(vendorCatalogTasks.runId, runId)))
        .then(async ([result]) => {
          if (result.affectedRows) return;
          const [current] = await db.select({ runId: vendorCatalogTasks.runId }).from(vendorCatalogTasks)
            .where(eq(vendorCatalogTasks.importId, id));
          if (current?.runId !== runId) controller.abort();
        }).catch((error) => console.error("Could not renew pricelist task lease", error));
    }, 30_000) : undefined;
    try {
      await completeCatalogTask({ id, revision, runId, vendorId, mapping, note, signal: controller.signal });
    } finally {
      clearInterval(heartbeat);
      activeRuns.delete(runId);
    }
  }
  if (background) {
    void finish().catch((error) => console.error("Could not finalize pricelist task", error));
  } else {
    await finish();
  }
  return getCatalogTask(id);
}

async function completeCatalogTask({ id, revision, runId, vendorId, mapping, note, signal }: {
  id: string; revision: number; runId: string; vendorId: string; mapping?: WorkbookMapping; note: string | null; signal: AbortSignal;
}) {
  try {
    const { name, data } = await getCatalogTaskFile(id);
    const requests = await db.select({ message: vendorCatalogTaskEvents.message }).from(vendorCatalogTaskEvents)
      .where(and(eq(vendorCatalogTaskEvents.importId, id), eq(vendorCatalogTaskEvents.kind, "requested"),
        isNotNull(vendorCatalogTaskEvents.userId), isNull(vendorCatalogTaskEvents.draftJson)))
      .orderBy(desc(vendorCatalogTaskEvents.createdAt), desc(vendorCatalogTaskEvents.id));
    const notes = requests.map(({ message }) => message)
      .filter((message, index) => (index === 0 && note === message) || (message !== "Extract rows from the file."
        && !isCatalogReviewRequest(message) && !isCatalogReviewQuestion(message) && !heldRowInstruction(message)))
      .slice(0, 10).reverse();
    const previous = await getDraft(db, id, revision);
    signal.throwIfAborted();
    const beforePdfBatch = () => db.transaction(async (tx) => {
      const { task } = await lockTask(tx, id);
      if (task.runId !== runId) throw new WorkflowError("CONFLICT", "Another run has taken over this task.");
      await tx.update(vendorCatalogTasks).set({ runStartedAt: new Date() }).where(eq(vendorCatalogTasks.importId, id));
    });
    const extracted: PreparedReview = mapping ? extractMappedWorkbook(readWorkbook(data), mapping)
      : await prepareChatDraft(data, name, previous, notes, note, { beforePdfBatch, signal });
    signal.throwIfAborted();
    const { question } = extracted;
    if (!extracted.rows.length && !question) throw new WorkflowError("INVALID_INPUT", "No pricelist rows were found in the file.");
    const items = await db.select().from(vendorCatalogItems).where(eq(vendorCatalogItems.vendorId, vendorId));
    const edits = extracted.rows.map((row, index) => ({ ...row, key: `row-${index + 1}`, selected: false }));
    const reviewed = reviewRows(normalizeEdits(edits).map((row, index) => ({ ...edits[index], ...row })), items);
    let rows = mapping || question ? reviewed : suggestIncludedRows(reviewed);
    if (extracted.priceBasisChanged) {
      rows = rows.map((row, index) => {
        const old = previous.rows[index];
        return old && !old.selected && !old.issues.length ? { ...row, selected: false } : row;
      });
    }
    const rowCount = `${rows.length} ${rows.length === 1 ? "row" : "rows"}`;
    const nextDraft: Draft = {
      rows, warnings: extracted.warnings, chat: !mapping,
      workbookMapping: mapping ?? extracted.workbookMapping, workbookMappings: extracted.workbookMappings, question,
    };
    await db.transaction(async (tx) => {
      const { task } = await lockTask(tx, id);
      if (task.runId !== runId) return;
      const nextRevision = revision + 1;
      await event(tx, {
        importId: id, kind: "extracted", message: question && rows.length ? `Here is a preview of ${rowCount}. ${question}`
          : question || extracted.reviewMessage || `Ready to review ${rowCount}.`,
        revision: nextRevision, draftJson: JSON.stringify(nextDraft),
      });
      await tx.update(vendorCatalogTasks).set({ revision: nextRevision, runId: null, runStartedAt: null })
        .where(eq(vendorCatalogTasks.importId, id));
      await tx.update(vendorCatalogImports).set({ status: "ready", rowCount: rows.length, modelUsed: extracted.modelUsed.slice(0, 200) })
        .where(eq(vendorCatalogImports.id, id));
    });
  } catch (error) {
    if (signal.aborted) return;
    const known = error instanceof CatalogExtractError || error instanceof CatalogImportError || error instanceof WorkflowError;
    if (!known) console.error("Pricelist extraction failed", error);
    const message = known ? error.message : "Pricelist extraction failed. Retry from the saved file.";
    await db.transaction(async (tx) => {
      const { task } = await lockTask(tx, id);
      if (task.runId !== runId) return;
      await tx.update(vendorCatalogTasks).set({ runId: null, runStartedAt: null }).where(eq(vendorCatalogTasks.importId, id));
      await tx.update(vendorCatalogImports).set({
        status: revision ? "ready" : "failed", errorCode: known ? error.code : "PROCESSING_FAILED", errorMessage: message.slice(0, 1000),
      }).where(eq(vendorCatalogImports.id, id));
      await event(tx, { importId: id, kind: "failed", message });
    });
  }
}

export async function cancelCatalogTask(id: string, runId: string, userId: string) {
  const cancelled = await db.transaction(async (tx) => {
    const { task } = await lockTask(tx, id);
    if (!task.runId) return false;
    if (task.runId !== runId) throw new WorkflowError("CONFLICT", "A different run is active. Reload the task before cancelling.");

    const [request] = await tx.select({ id: vendorCatalogTaskEvents.id }).from(vendorCatalogTaskEvents)
      .where(and(eq(vendorCatalogTaskEvents.importId, id), eq(vendorCatalogTaskEvents.kind, "requested")))
      .orderBy(desc(vendorCatalogTaskEvents.createdAt), desc(vendorCatalogTaskEvents.id)).limit(1);
    if (request) {
      // Keep the buyer's message in the conversation but omit it from future model instructions.
      await tx.update(vendorCatalogTaskEvents).set({ draftJson: JSON.stringify({ cancelled: true }) })
        .where(eq(vendorCatalogTaskEvents.id, request.id));
    }
    const message = task.revision ? "Extraction cancelled. The previous review is still available. Type Retry to reread the saved file."
      : "Extraction cancelled. Type Retry to reread the saved file.";
    await tx.update(vendorCatalogTasks).set({ runId: null, runStartedAt: null }).where(eq(vendorCatalogTasks.importId, id));
    await tx.update(vendorCatalogImports).set({
      status: task.revision ? "ready" : "failed", errorCode: cancelledRunCode, errorMessage: task.revision ? null : message,
    }).where(eq(vendorCatalogImports.id, id));
    await event(tx, { importId: id, kind: "review_saved", message, userId });
    return true;
  });
  if (cancelled) activeRuns.get(runId)?.abort();
  return getCatalogTask(id);
}

export async function deleteCatalogTask(id: string, revision: number) {
  const storedId = await db.transaction(async (tx) => {
    const record = await lockTask(tx, id);
    if (record.entry.status === "confirmed") {
      throw new WorkflowError("INVALID_INPUT", "An applied pricelist task cannot be deleted.");
    }
    checkRevision(record, revision);
    // The foreign keys remove the task and its review history with the import.
    await tx.delete(vendorCatalogImports).where(eq(vendorCatalogImports.id, record.entry.id));
    return record.entry.id;
  });
  await unlink(join(directory, storedId)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") console.error("Could not remove the deleted pricelist upload", error);
  });
}

export async function saveCatalogTaskReview(id: string, revision: number, edits: ReviewEdit[], userId: string) {
  const normalized = normalizeEdits(edits);
  await db.transaction(async (tx) => {
    const record = await lockTask(tx, id);
    checkRevision(record, revision);
    if (!revision) throw new WorkflowError("INVALID_INPUT", "Extract the pricelist before editing it.");
    const previous = await getDraft(tx, id, revision);
    if (normalized.length !== previous.rows.length || normalized.some((row, index) => row.key !== previous.rows[index]?.key)) {
      throw new WorkflowError("INVALID_INPUT", "Edit or skip the rows in the current review.");
    }
    const items = await tx.select().from(vendorCatalogItems).where(eq(vendorCatalogItems.vendorId, record.entry.vendorId));
    const rows = reviewRows(normalized.map((row, index) => ({ ...previous.rows[index], ...row })), items);
    const nextRevision = revision + 1;
    await event(tx, {
      importId: id, kind: "review_saved", message: "Saved review edits and selections.", userId,
      revision: nextRevision, draftJson: JSON.stringify({ ...previous, rows }),
    });
    await tx.update(vendorCatalogTasks).set({ revision: nextRevision, runId: null, runStartedAt: null })
      .where(eq(vendorCatalogTasks.importId, id));
    await tx.update(vendorCatalogImports).set({ status: "ready" }).where(eq(vendorCatalogImports.id, id));
  });
  return getCatalogTask(id);
}

export async function applyCatalogTask(id: string, revision: number, userId: string, fromChat = false) {
  await db.transaction(async (tx) => {
    const record = await lockTask(tx, id);
    if (record.entry.status === "confirmed" && record.task.revision === revision) return;
    checkRevision(record, revision);
    if (record.entry.status !== "ready") throw new WorkflowError("CONFLICT", "Save a ready review before applying it.");
    const draft = await getDraft(tx, id, revision);
    if (draft.question || (draft.chat && record.entry.errorMessage) || (fromChat && !draft.chat)) {
      throw new WorkflowError("INVALID_INPUT", "Ask the agent to finish the current review before approving it.");
    }
    if (!draft.workbookMapping && !draft.workbookMappings?.length && catalogFileKind(record.entry.fileName!) === "xlsx" && needsWorkbookMapping(await taskWorkbook(id))) {
      throw new WorkflowError("INVALID_INPUT", "Choose the worksheet and price column, then preview the rows before applying.");
    }
    const selected = draft.rows.filter((row) => row.selected);
    if (!selected.length) throw new WorkflowError("INVALID_INPUT", "Select and save at least one row to apply.");
    const [vendor] = await tx.select({ archivedAt: vendors.archivedAt }).from(vendors).where(eq(vendors.id, record.entry.vendorId)).for("update");
    if (!vendor || vendor.archivedAt) throw new WorkflowError("INVALID_INPUT", "The vendor is archived.");
    const items = await tx.select().from(vendorCatalogItems).where(eq(vendorCatalogItems.vendorId, record.entry.vendorId)).for("update");
    const rows = reviewRows(selected, items);
    if (rows.some((row, index) => row.matchState !== selected[index]?.matchState)) {
      throw new WorkflowError("CONFLICT", "Catalog matches or prices changed. Save the review again and check the updates before applying.");
    }
    const targets = rows.flatMap((row) => row.matchedItemId ? [row.matchedItemId] : []);
    if (new Set(targets).size !== targets.length || rows.some((row) => row.issues.length)) {
      throw new WorkflowError("INVALID_INPUT", "Resolve the catalog warnings or skip those rows before applying.");
    }
    const result = await writeCatalogImport(tx, { importId: id, vendorId: record.entry.vendorId, rows }, userId);
    await tx.update(vendorCatalogImports).set({ errorCode: null, errorMessage: null }).where(eq(vendorCatalogImports.id, id));
    await event(tx, {
      importId: id, kind: "applied", message: `Applied revision ${revision}. Created ${result.created}, updated ${result.updated}, skipped ${draft.rows.length - rows.length + result.skipped}.`, userId,
    });
  });
  return getCatalogTask(id);
}

export async function sendCatalogTaskMessage(id: string, revision: number, message: string, userId: string) {
  const text = boundedText(message, "Message", 2000);
  if (/^approve(?:\s+review)?[.!]?$/i.test(text)) return applyCatalogTask(id, revision, userId, true);
  const instruction = heldRowInstruction(text);
  if (instruction) return handleHeldRows(id, revision, text, userId, instruction);
  if (isCatalogReviewRequest(text)) {
    const shown = await db.transaction(async (tx) => {
      const record = await lockTask(tx, id);
      checkRevision(record, revision);
      const draft = await getDraft(tx, id, revision);
      if (!draft.chat || !draft.rows.length) return false;
      await event(tx, { importId: id, kind: "requested", message: text, userId });
      const count = `${draft.rows.length} ${draft.rows.length === 1 ? "row" : "rows"}`;
      await event(tx, { importId: id, kind: "review_saved", message: `Here’s the current review of ${count}.${draft.question ? ` ${draft.question}` : ""}` });
      return true;
    });
    return shown ? getCatalogTask(id) : runCatalogTask(id, revision, null, userId, undefined, text);
  }
  if (isCatalogReviewQuestion(text)) return answerCatalogTaskQuestion(id, revision, text, userId);
  return runCatalogTask(id, revision, /^retry[.!]?$/i.test(text) ? null : text, userId);
}

type HeldRowInstruction =
  | { kind: "use" | "skip" | "explain" }
  | { kind: "keep"; location?: string; row: number };

function heldRowInstruction(message: string): HeldRowInstruction | undefined {
  const text = message.trim().replace(/[.!?]+$/, "").replace(/\s+/g, " ")
    .replace(/^(?:(?:can|could|would) you )?(?:please )?(?:just )?/i, "");
  if (/^use (?:what(?:['’]s| is) (?:on|in)|(?:the )?prices (?:on|in|from)) (?:the |this )?(?:list|price ?list|file|workbook|spreadsheet)$/i.test(text)
    || /^use (?:the )?held(?:ed)? rows$/i.test(text)) {
    return { kind: "use" };
  }
  if (/^skip (?:all )?(?:the )?held(?:ed)? rows$/i.test(text)) return { kind: "skip" };
  const keep = /^(?:keep|use) (?:(.+?) )?row (\d+)$/i.exec(text);
  if (keep) return { kind: "keep", location: keep[1] ? normalize(keep[1]) : undefined, row: Number(keep[2]) };
  if (/\bheld(?:ed)? rows\b/i.test(text) && /\b(?:should I do|do I do|next step|resolve|handle)\b/i.test(text) && isCatalogReviewQuestion(message)) return { kind: "explain" };
}

function rowLocation(row: ReviewRow) {
  return row.source ? `${row.source.sheet} row ${row.source.row}` : `review ${row.key.replace(/^row-/, "row ")}`;
}

function identicalPricelistRows(group: ReviewRow[]) {
  const first = group[0]!;
  return first.priceMinor !== null && group.every((row) => row.name === first.name && row.priceMinor === first.priceMinor
    && row.unitText === first.unitText && row.moq === first.moq && row.note === first.note
    && row.issues.every((issue) => issue === duplicateWarning || issue === targetWarning));
}

function describeHeldRows(rows: ReviewRow[]) {
  const held = rows.filter((row) => !row.excluded && !row.selected);
  if (!held.length) return rows.some((row) => row.selected)
    ? "All rows left in this review are ready for approval." : "No rows are included in this review.";
  const duplicates = duplicateGroups(rows);
  const conflict = duplicates.find((group) => !identicalPricelistRows(group));
  const steps = [`${held.length} ${held.length === 1 ? "row still needs" : "rows still need"} a decision.`];
  if (duplicates.some(identicalPricelistRows)) {
    steps.push("Say “Use what's on the list” and I’ll keep one copy of each identical row.");
  }
  if (conflict) {
    const priceFormat = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });
    const choices = conflict.slice(0, 4).map((row) => {
      const price = row.priceMinor === null ? "missing price" : `Rp ${priceFormat.format(row.priceMinor)}`;
      return `${rowLocation(row)} · ${row.name} · ${price}${row.unitText ? ` / ${row.unitText}` : ""}${row.moq ? ` · MOQ ${row.moq}` : ""}${row.note ? ` · ${row.note.slice(0, 100)}` : ""}`;
    });
    if (conflict.length > choices.length) choices.push(`And ${conflict.length - choices.length} more rows with this code.`);
    steps.push(`The workbook lists ${conflict[0]!.vendorCode || conflict[0]!.name} more than once:\n${choices.join("\n")}\nReply “Keep ${rowLocation(conflict[0]!)}” if that’s the correct entry.`);
  }
  const other = held.find((row) => !row.issues.includes(duplicateWarning));
  if (other?.issues[0]) steps.push(`${other.vendorCode || other.name} at ${rowLocation(other)}: ${other.issues[0]}`);
  steps.push("Or say “Skip the held rows” to leave them out of this draft.");
  return steps.join("\n\n");
}

async function handleHeldRows(id: string, revision: number, text: string, userId: string, instruction: HeldRowInstruction) {
  await db.transaction(async (tx) => {
    const record = await lockTask(tx, id);
    checkRevision(record, revision);
    const draft = await getDraft(tx, id, revision);
    await event(tx, { importId: id, kind: "requested", message: text, userId });
    const reply = (message: string) => event(tx, { importId: id, kind: "review_saved", message });
    if (draft.question) return reply(draft.question);
    if (!draft.chat || !draft.rows.length) return reply("Say “let me review” to prepare a preview first.");

    const groups = duplicateGroups(draft.rows);
    const keep = new Set<string>();
    const skip = new Set<string>();
    if (instruction.kind === "use") {
      for (const group of groups.filter(identicalPricelistRows)) {
        const retained = group.find((row) => row.selected) ?? group[0]!;
        keep.add(retained.key);
        for (const row of group) if (row.key !== retained.key) skip.add(row.key);
      }
    } else if (instruction.kind === "keep") {
      const wanted = `row ${instruction.row}`;
      const matches = groups.flat().filter((row) => {
        const location = normalize(rowLocation(row)).replace(/\s+/g, " ");
        return instruction.location ? location === `${instruction.location} ${wanted}` : location.endsWith(` ${wanted}`);
      });
      if (matches.length !== 1) {
        return reply(`I couldn’t match that worksheet row to a duplicate group.\n\n${describeHeldRows(draft.rows)}`);
      }
      const chosen = matches[0]!;
      keep.add(chosen.key);
      for (const row of groups.find((group) => group.includes(chosen))!) {
        if (row.key !== chosen.key) skip.add(row.key);
      }
    } else if (instruction.kind === "skip") {
      for (const row of draft.rows) if (!row.excluded && !row.selected) skip.add(row.key);
    }
    if (!skip.size) {
      const guidance = describeHeldRows(draft.rows);
      return reply(instruction.kind === "use" ? `I’ve kept the prices in this review as they are.\n\n${guidance}` : guidance);
    }

    // Use the saved catalog matches so unrelated rows retain the snapshot checked at approval.
    const updated = draft.rows.map((row) => skip.has(row.key) ? { ...row, excluded: true } : row);
    const rows = suggestIncludedRows(withFileDuplicateWarnings(updated)).map((row, index) => ({
      ...row, selected: row.selected && (draft.rows[index]!.selected || keep.has(row.key)),
    }));
    const change = instruction.kind === "skip"
      ? `Left ${skip.size} ${skip.size === 1 ? "held row" : "held rows"} out of this draft.`
      : instruction.kind === "keep"
        ? `Kept ${rowLocation(rows.find((row) => keep.has(row.key))!)} and left the other copies out of this draft.`
        : `Kept one copy in each of ${keep.size} identical ${keep.size === 1 ? "group" : "groups"}.`;
    const nextRevision = revision + 1;
    await event(tx, {
      importId: id, kind: "review_saved", message: `${change}\n\n${describeHeldRows(rows)}`,
      revision: nextRevision, draftJson: JSON.stringify({ ...draft, rows }),
    });
    await tx.update(vendorCatalogTasks).set({ revision: nextRevision }).where(eq(vendorCatalogTasks.importId, id));
  });
  return getCatalogTask(id);
}

async function answerCatalogTaskQuestion(id: string, revision: number, text: string, userId: string) {
  const { rows, warnings, question } = await db.transaction(async (tx) => {
    checkRevision(await lockTask(tx, id), revision);
    return getDraft(tx, id, revision);
  });
  let answer = answerSavedRowQuestion(text, rows, question) ?? explainDuplicateWarning(text, rows);
  if (!answer) {
    try {
      answer = rows.length ? await answerPricelistQuestion(text, rows, warnings, question)
        : "There’s no row preview to explain yet. Say “let me review” to prepare one.";
    } catch (error) {
      if (!(error instanceof WorkflowError)) throw error;
      answer = "I couldn’t answer that from the saved preview. Try asking about a part code, source cell, or visible warning.";
    }
  }
  const reply = answer;
  await db.transaction(async (tx) => {
    checkRevision(await lockTask(tx, id), revision);
    await event(tx, { importId: id, kind: "requested", message: text, userId });
    await event(tx, { importId: id, kind: "review_saved", message: reply });
  });
  return getCatalogTask(id);
}

function duplicateGroups(rows: ReviewRow[]) {
  const groups = new Map<string, ReviewRow[]>();
  for (const row of rows) {
    if (row.excluded || !row.issues.includes(duplicateWarning)) continue;
    const key = rowIdentity(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

function explainDuplicateWarning(text: string, rows: ReviewRow[]) {
  if (!/\b(?:duplicates?|duplicate[d]? (?:code|rows?)|appears? more than once|repeated (?:code|rows?|name))\b/i.test(text)) return null;
  const duplicates = duplicateGroups(rows);
  const explanation = "Retale found multiple rows with the same vendor code, or the same name when the code is blank. It holds those rows so one part can’t be applied twice by accident.";
  if (!duplicates.length) return `${explanation}\n\nThe current preview has no rows with this warning.`;
  const question = normalize(text);
  const mentioned = duplicates.filter((group) => {
    const first = group[0]!;
    const label = normalize(first.vendorCode || first.name);
    return label && question.includes(label);
  });
  const examples = (mentioned.length ? mentioned : duplicates).slice(0, 3).map((group) => {
    const first = group[0]!;
    const locations = group.slice(0, 4).map(rowLocation);
    const remaining = group.length - locations.length;
    const label = first.vendorCode ? `Vendor code ${first.vendorCode}` : `Description “${first.name}”`;
    return `${label} appears at ${locations.join(", ")}${remaining ? ` and ${remaining} more` : ""}.`;
  });
  return [explanation, `I found ${duplicates.length} repeated ${duplicates.length === 1 ? "group" : "groups"} in this review.`,
    ...examples, describeHeldRows(rows)].join("\n\n");
}

function isCatalogReviewQuestion(message: string) {
  const text = message.trim();
  if (/^how about (?:using|keeping|skipping|changing|removing)\b/i.test(text)) return false;
  if (/^(?:(?:can|could|would) you (?:please )?|please )?(?:use|switch|set|change|update|correct|replace|skip|exclude|include|remove|keep|retry|re-?read)\b/i.test(text)) return false;
  return text.endsWith("?") || /^(?:(?:can|could|would) you (?:please )?(?:show|check|explain|tell me|help me understand)|(?:please )?(?:show|check|explain|tell me|help me understand)|what|why|which|where|how|source cells?)\b/i.test(text)
    || /\b(?:I (?:don['’]t understand|want to know|was wondering)|any idea (?:why|where)|can you tell me)\b/i.test(text);
}

function isCatalogReviewRequest(message: string) {
  const text = message.trim().replace(/[.!?]+$/, "").replace(/\s+/g, " ");
  return /^(?:(?:please )?let me review(?: it| the (?:file|pricelist))?|(?:please |(?:can|could|would) you )?show(?: me)?(?: (?:it|the (?:current )?review|the rows|the pricelist))?(?: here)?(?: in (?:this|the) (?:conversation|chat))?|(?:please )?(?:review|preview)(?: it| the (?:file|pricelist|rows))?)$/i.test(text);
}
