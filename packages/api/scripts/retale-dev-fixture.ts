import { PDFDocument, StandardFonts, rgb, type PDFPage } from "pdf-lib";
import * as XLSX from "xlsx";

export function fixturePricelistWorkbook() {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["code", "name", "unit", "price", "moq"],
    ["PL-UPDATE", "Synthetic washer", "pcs", 1200, 10],
    ["PL-NEW", "Synthetic bracket", "box", "Rp 1.250.000,25", 2],
    ["PL-AMBIGUOUS", "Synthetic clamp", "pcs", 800],
    ["PL-UNIT", "Synthetic spacer", "box", 1000],
    ["PL-NO-PRICE", "Synthetic adapter", "pcs", ""],
    ["PL-DUPLICATE", "Synthetic cap A", "pcs", 900],
    ["PL-DUPLICATE", "Synthetic cap B", "pcs", 950],
  ]), "Dealer prices");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([["code", "name", "unit", "price"], ["OMIT", "Other sheet", "pcs", 2000]]), "Other prices");
  return XLSX.write(workbook, { bookType: "xlsx", type: "buffer" }) as Buffer;
}

export function fixtureHeldRowsPricelistWorkbook() {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["code", "name", "unit", "price"],
    ["PL-SAME", "Synthetic seal", "pcs", 500],
    ["PL-SAME", "Synthetic seal", "pcs", 500],
    ["PL-CONFLICT", "Synthetic cap", "pcs", 900],
    ["PL-CONFLICT", "Synthetic cap", "pcs", 950],
    ["PL-MISSING", "Synthetic adapter", "pcs", ""],
    ["PL-STABLE", "Synthetic cable", "pcs", 750],
    ["PL-LEFT-OUT", "Synthetic clamp", "pcs", 400],
  ]), "Sheet1");
  return XLSX.write(workbook, { bookType: "xlsx", type: "buffer" }) as Buffer;
}

export async function fixtureCastInvoicePdf(reference: string) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage();
  page.drawText(`Synthetic invoice CAST-${reference} | Page 1 of 1`, { x: 30, y: 740 });
  page.drawText("CAST-CLIP | Synthetic clip | 2 pcs | Rp 1200 each | Total Rp 2400", { x: 30, y: 675, size: 12 });
  return pdf.save();
}

export function fixtureCastPricelistWorkbook() {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["code", "name", "unit", "price", "ON FAKTUR"],
    ["CAST-CLIP", "Synthetic clip", "pcs", 15000, 10200],
    ["CAST-DUP", "Synthetic washer", "pcs", 21000, 14700],
    ["CAST-DUP", "Synthetic washer", "pcs", 24000, 16800],
  ]), "Parts");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["Promotion", "Period", "Discount"], ["Synthetic bulk order", "September", "5%"],
  ]), "PROGRAM");
  return XLSX.write(workbook, { bookType: "xlsx", type: "buffer" }) as Buffer;
}

export function fixtureAmbiguousPricelistWorkbook() {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["Synthetic tire price list"],
    ["SKU/TIPE", "Description", "HET", "On Faktur", "%DISC NETTO ON FAKTUR"],
    ["SYN-TIRE", "Synthetic tire", "Rp 150,000", "Rp 105,000", "30%"],
  ]), "Synthetic Tire");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["Synthetic tube price list"],
    ["SKU ASPIRA", "Description", "HET", "ON FAKTUR CBD", "%DISC NETTO"],
    ["SYN-TUBE", "Synthetic tube", "Rp 38,000", "Rp 28,000", "26%"],
    ["SYN-TUBE2", "Synthetic tube two", "Rp 39,000", "-", "25%"],
    ["SYN-TUBE3", "Synthetic tube three", "Rp 40,000", "Rp -", "25%"],
  ]), "Synthetic Tube");
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([
    ["SKU", "Description", "On Faktur"], ["SYN-OLD", "Hidden older prices", "Rp 1,000"],
  ]), "Archive");
  XLSX.utils.book_set_sheet_visibility(workbook, "Archive", 1);
  return XLSX.write(workbook, { bookType: "xlsx", type: "buffer" }) as Buffer;
}

export const fixtureStoredKeys = {
  initial: "retale-synthetic-agent-key-initial",
  rotated: "retale-synthetic-agent-key-rotated",
} as const;

export const fixtureVendor = "Synthetic Daytona Parts";
export const fixtureFormat = "Daytona synthetic";
export const fixtureInstructions = "Supplier code is the leftmost column. Read Page X of Y in the header, then read the printed total below the item rows.";
export const fixtureRows = Array.from({ length: 32 }, (_, i) => {
  const n = i + 1;
  const quantity = 1 + (i % 3);
  const unitCostMinor = 1000 + n * 75;
  return {
    supplierCode: `DT-${String(n).padStart(3, "0")}`,
    description: `Synthetic spare part ${n}`, quantity, unitCostMinor,
    lineTotalMinor: quantity * unitCostMinor, page: 1,
  };
});
export const fixtureTotal = fixtureRows.reduce((sum, line) => sum + line.lineTotalMinor, 0);

export async function fixturePdf(sequence: string, complete = false, alternateScan = false, declaredPages = 2) {
  if (!/^\d{6}$/.test(sequence)) throw new Error("Fixture sequence must be six digits.");
  const pdf = await PDFDocument.create();
  pdf.setTitle(alternateScan ? "Synthetic alternate scan" : "Synthetic invoice");
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([595, 842]);
  const write = (on: PDFPage, text: string, x: number, y: number, size = 10) => on.drawText(text, { x, y, size, font });
  // Each square encodes one digit for the deterministic visual fixture provider.
  [...sequence].forEach((digit, i) => {
    page.drawRectangle({ x: 28 + i * 20, y: 805, width: 16, height: 16, color: rgb(Number(digit) * 24 / 255, 0, 1) });
  });
  write(page, fixtureVendor, 28, 785, 15);
  write(page, `Invoice SYN-${sequence}     2026-11-23     Page 1 of ${declaredPages}`, 28, 765);
  write(page, "Supplier code            Description                                         Qty                Unit cost             Line total", 28, 735);
  fixtureRows.forEach((row, i) => {
    const y = 715 - i * 18;
    write(page, row.supplierCode, 28, y);
    write(page, row.description, 135, y);
    write(page, String(row.quantity), 332, y);
    write(page, String(row.unitCostMinor), 403, y);
    write(page, String(row.lineTotalMinor), 480, y);
  });
  write(page, `Printed total      ${fixtureTotal}`, 403, 115, 12);
  if (complete) {
    const terms = pdf.addPage([595, 842]);
    write(terms, `Invoice SYN-${sequence}     Page 2 of ${declaredPages}`, 28, 780, 15);
    write(terms, "Synthetic terms and signature page. No additional invoice rows.", 28, 740);
  }
  return pdf.save();
}
