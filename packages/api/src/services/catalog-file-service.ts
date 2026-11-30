import sharp from "sharp";
import { agentForTask, WorkflowError, type Agent, type ChatPart } from "./agent-service.ts";
import { CatalogExtractError, extractLegacyCatalog, extractTaskCatalog, type ExtractResult } from "./catalog-extract-service.ts";
import { CatalogImportError, MAX_CATALOG_ROWS, parseCatalogCsv, parseCatalogWorkbook } from "./catalog-import-service.ts";

export const MAX_CATALOG_BYTES = 15 * 1024 * 1024;
const PDF_PAGES_PER_BATCH = 10;
const PDF_TEXT_PER_BATCH = 30_000;
const textFormats = [".csv", ".txt"];
const workbookFormats = [".xls", ".xlsx"];
const imageFormats = [".jpg", ".jpeg", ".png", ".webp"];

export function catalogFileKind(filename: string) {
  const extension = filename.toLowerCase().match(/\.[^.]+$/)?.[0] ?? "";
  if (textFormats.includes(extension)) return "csv";
  if (workbookFormats.includes(extension)) return "xlsx";
  if (extension === ".pdf") return "pdf";
  if (imageFormats.includes(extension)) return "image";
  throw new CatalogImportError("UNSUPPORTED_TYPE", "Upload a CSV, TXT, XLS, XLSX, PDF, JPEG, PNG or WebP file.");
}

const imagePart = (data: Buffer): ChatPart => ({
  type: "image_url", image_url: { url: `data:image/jpeg;base64,${data.toString("base64")}` },
});

type PdfPage = { number: number; parts: ChatPart[] };
type ExtractParts = (parts: ChatPart[]) => Promise<ExtractResult>;

async function* pdfBatches(data: Uint8Array, signal?: AbortSignal) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  signal?.throwIfAborted();
  const loading = getDocument({ data: new Uint8Array(data), useSystemFonts: true, disableFontFace: true });
  let closing: Promise<void> | undefined;
  const close = () => closing ??= loading.destroy();
  const abort = () => { void close().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const document = await loading.promise.catch(() => {
      signal?.throwIfAborted();
      throw new CatalogImportError("INVALID_INPUT", "Choose a readable PDF without a password.");
    });
    let pages: PdfPage[] = [];
    let textLength = 0;
    for (let number = 1; number <= document.numPages; number++) {
      signal?.throwIfAborted();
      const page = await document.getPage(number);
      try {
        const content = await page.getTextContent();
        const text = content.items.map((item) => "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "").join("").trim();
        const digital = text.length >= 40 && text.length <= PDF_TEXT_PER_BATCH;
        if (pages.length >= PDF_PAGES_PER_BATCH || (digital && textLength + text.length > PDF_TEXT_PER_BATCH)) {
          yield pages;
          pages = [];
          textLength = 0;
        }
        const parts: ChatPart[] = [];
        if (digital) {
          textLength += text.length;
          parts.push({ type: "text", text: `Vendor pricelist page ${number}\n${text}` });
        } else {
          const { createCanvas } = await import("@napi-rs/canvas");
          const size = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: 1600 / Math.max(size.width, size.height) });
          const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
          await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
          parts.push({ type: "text", text: `Vendor pricelist page ${number}` }, imagePart(canvas.toBuffer("image/jpeg")));
        }
        pages.push({ number, parts });
      } finally {
        page.cleanup();
      }
    }
    if (!pages.length) throw new CatalogExtractError("PROCESSING_FAILED", "The PDF has no readable pages.");
    yield pages;
  } finally {
    signal?.removeEventListener("abort", abort);
    await close();
  }
}

function checkRowLimit(count: number) {
  if (count > MAX_CATALOG_ROWS) {
    throw new CatalogImportError("INVALID_INPUT", "Split the pricelist into files with no more than 2,000 rows.");
  }
}

type PdfBatchResult = { result: ExtractResult; firstPage: number; lastPage: number };

async function* extractPdfBatch(pages: PdfPage[], extract: ExtractParts, beforeBatch?: () => Promise<void>, retrySingle = true): AsyncGenerator<PdfBatchResult> {
  const firstPage = pages[0]!.number;
  const lastPage = pages.at(-1)!.number;
  await beforeBatch?.();
  try {
    yield { result: await extract(pages.flatMap((page) => page.parts)), firstPage, lastPage };
  } catch (error) {
    const unreachable = error instanceof WorkflowError && error.code === "AGENT_UNREACHABLE"
      || error instanceof CatalogExtractError && error.code === "LLM_UNREACHABLE";
    const invalidResponse = error instanceof WorkflowError && error.code === "AGENT_RESPONSE_INVALID"
      || error instanceof CatalogExtractError && error.code === "PROCESSING_FAILED";
    if ((unreachable || invalidResponse) && pages.length > 1) {
      const midpoint = Math.ceil(pages.length / 2);
      yield* extractPdfBatch(pages.slice(0, midpoint), extract, beforeBatch);
      yield* extractPdfBatch(pages.slice(midpoint), extract, beforeBatch);
      return;
    }
    if (unreachable && retrySingle) {
      yield* extractPdfBatch(pages, extract, beforeBatch, false);
      return;
    }
    const range = firstPage === lastPage ? `PDF page ${firstPage}` : `PDF pages ${firstPage}–${lastPage}`;
    if (error instanceof WorkflowError) throw new WorkflowError(error.code, `${range}: ${error.message}`);
    if (error instanceof CatalogExtractError) throw new CatalogExtractError(error.code, `${range}: ${error.message}`);
    throw error;
  }
}

async function readPdf(data: Uint8Array, extract: ExtractParts, beforeBatch?: () => Promise<void>, signal?: AbortSignal) {
  const rows: ExtractResult["rows"] = [];
  const usage: { firstPage: number; lastPage: number; usage: unknown }[] = [];
  let modelUsed = "";
  let pages = 0;
  for await (const batch of pdfBatches(data, signal)) {
    for await (const { result, firstPage, lastPage } of extractPdfBatch(batch, extract, beforeBatch)) {
      checkRowLimit(rows.length + result.rows.length);
      rows.push(...result.rows);
      modelUsed = result.modelUsed;
      usage.push({ firstPage, lastPage, usage: result.tokenUsage });
      pages = lastPage;
    }
  }
  const warnings = usage.length > 1 ? [`Read all ${pages} PDF pages in ${usage.length} batches.`] : [];
  const tokenUsage = usage.length === 1 ? usage[0]!.usage : usage.some((batch) => batch.usage !== null) ? { batches: usage } : null;
  return { rows, modelUsed, tokenUsage, warnings };
}

export async function readCatalogFile(
  data: Uint8Array, filename: string, buyerCorrections?: readonly string[],
  { beforePdfBatch, signal }: { beforePdfBatch?: () => Promise<void>; signal?: AbortSignal } = {},
) {
  const kind = catalogFileKind(filename);
  const warnings: string[] = [];
  if (kind === "csv") return { rows: parseCatalogCsv(Buffer.from(data).toString("utf8"), true), modelUsed: kind, warnings };
  if (kind === "xlsx") return { rows: parseCatalogWorkbook(data, filename, warnings), modelUsed: kind, warnings };

  let agent: Agent | undefined;
  const extract = async (parts: ChatPart[]) => {
    signal?.throwIfAborted();
    if (!buyerCorrections) return extractLegacyCatalog(parts);
    agent ??= await agentForTask("vendor_pricelist_extraction");
    return extractTaskCatalog(agent, parts, buyerCorrections, signal);
  };
  if (kind === "pdf") return readPdf(data, extract, beforePdfBatch, signal);

  let parts: ChatPart[];
  try {
    const image = sharp(data);
    const metadata = await image.metadata();
    if (!["jpeg", "png", "webp"].includes(metadata.format ?? "") || (metadata.pages ?? 1) > 1) throw new Error();
    parts = [imagePart(await image.rotate().resize(2000, 2000, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer())];
  } catch {
    throw new CatalogImportError("INVALID_INPUT", "Choose a readable JPEG, PNG or still WebP image.");
  }
  const result = await extract(parts);
  checkRowLimit(result.rows.length);
  return { ...result, warnings };
}
