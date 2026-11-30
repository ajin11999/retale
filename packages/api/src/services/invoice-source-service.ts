import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { asc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { invoiceReviewSources } from "../db/schema/agent-workflows.ts";
import { db } from "../lib/db.ts";
import { ensureDir, UPLOADS_DIR } from "../lib/uploads.ts";
import { WorkflowError } from "./agent-service.ts";

export const MAX_INVOICE_BYTES = 15 * 1024 * 1024;
export const MAX_INVOICE_TEXT = 50_000;
const directory = join(UPLOADS_DIR, "invoice-reviews");
const filePath = (id: string) => join(directory, id);
const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

type SavedSource = typeof invoiceReviewSources.$inferSelect;
type Source = Omit<SavedSource, "reviewId" | "position"> & { data?: Uint8Array };

export function listInvoiceSources(reviewId: string) {
  return db.select().from(invoiceReviewSources).where(eq(invoiceReviewSources.reviewId, reviewId))
    .orderBy(asc(invoiceReviewSources.position));
}

export async function getInvoiceSource(id: string) {
  const [source] = await db.select().from(invoiceReviewSources).where(eq(invoiceReviewSources.id, id));
  if (!source) throw new WorkflowError("NOT_FOUND", "Invoice source not found.");
  const data = source.pastedText === null ? await sourceBytes(source) : source.pastedText;
  return { name: source.name, mediaType: source.mediaType, data };
}

function mediaType(bytes: Uint8Array): string {
  const data = Buffer.from(bytes);
  if (data.subarray(0, 1024).includes("%PDF-")) return "application/pdf";
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (data.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
  if (data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  throw new WorkflowError("INVALID_INPUT", "Upload PDF, JPEG, PNG or still WebP attachments.");
}

export function buildInvoiceSources(input: {
  files: { name: string; data: Uint8Array }[]; text?: string | null;
}, existing: SavedSource[]) {
  const pastedText = input.text?.replace(/\r\n?/g, "\n").trim() ?? "";
  if (pastedText.length > MAX_INVOICE_TEXT) throw new WorkflowError("INVALID_INPUT", "Limit pasted invoice text to 50,000 characters.");
  const incoming: Source[] = input.files.map(({ name, data }) => ({
    id: ulid(), name: name.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 255) || "Invoice attachment",
    mediaType: mediaType(data), byteSize: data.byteLength, digest: digest(data), pastedText: null, data,
  }));
  if (pastedText) incoming.push({
    id: ulid(), name: "Pasted vendor text", mediaType: "text/plain",
    byteSize: Buffer.byteLength(pastedText), digest: digest(`text:\n${pastedText}`), pastedText,
  });
  if (!incoming.length) throw new WorkflowError("INVALID_INPUT", "Add an invoice attachment or paste the vendor invoice text.");

  const seen = new Set(existing.map((source) => source.digest));
  const added = incoming.filter((source) => {
    if (seen.has(source.digest)) return false;
    seen.add(source.digest);
    return true;
  });
  const sources: Source[] = [...existing, ...added];
  if (sources.reduce((sum, source) => sum + source.byteSize, 0) > MAX_INVOICE_BYTES) {
    throw new WorkflowError("INVALID_INPUT", "The combined saved invoice sources exceed 15 MB.");
  }
  if (sources.reduce((sum, source) => sum + (source.pastedText?.length ?? 0), 0) > MAX_INVOICE_TEXT) {
    throw new WorkflowError("INVALID_INPUT", "The combined pasted invoice text exceeds 50,000 characters.");
  }
  if (sources.filter((source) => source.pastedText === null).length > 10) {
    throw new WorkflowError("INVALID_INPUT", "Upload no more than 10 invoice attachments.");
  }
  const fileHash = sources.length === 1 ? sources[0]!.digest : digest(JSON.stringify(sources.map((source) => source.digest)));
  return { sources, fileHash };
}

export async function sourceBytes(source: Pick<Source, "id" | "data">): Promise<Uint8Array> {
  if (source.data) return source.data;
  try {
    return await readFile(filePath(source.id));
  } catch {
    throw new WorkflowError("SOURCE_UNAVAILABLE", "A saved attachment could not be opened.");
  }
}

export async function writeInvoiceFiles(sources: Source[], written: string[]) {
  if (sources.some((source) => source.data)) await ensureDir(directory);
  for (const source of sources) {
    if (!source.data) continue;
    await writeFile(filePath(source.id), source.data, { flag: "wx", mode: 0o600 });
    written.push(source.id);
  }
}

export function sourceRow(source: Source, reviewId: string, position: number): SavedSource {
  return {
    id: source.id, reviewId, position, name: source.name, mediaType: source.mediaType, digest: source.digest,
    byteSize: source.byteSize, pastedText: source.pastedText,
  };
}

export async function removeInvoiceFiles(ids: string[]) {
  await Promise.allSettled(ids.map((id) => unlink(filePath(id))));
}
