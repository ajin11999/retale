import { describe, expect, test } from "bun:test";
import * as XLSX from "xlsx";
import { answerSavedRowQuestion, readMappedSheets, switchWorkbookPriceBasis } from "./catalog-chat-service.ts";
import type { WorkbookMapping } from "./catalog-workbook-service.ts";

function fixture() {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
    ["SKU", "Name", "HET", "ON FAKTUR"],
    ["CAST-10", "Filter", 13000, 11000],
    ["CAST-100", "Tyre", 50000, 42000],
    ["CAST-100", "Tyre", 52000, 43000],
  ]), "Parts");
  const mapping: WorkbookMapping = { sheet: "Parts", headerRow: 1, firstRow: 2, vendorCode: "A", name: "B", price: "C" };
  const rows = readMappedSheets(book, [mapping]).rows.map((row, i) => ({
    ...row, key: `row-${i + 1}`, issues: i ? ["This code appears more than once."] : [], selected: !i,
  }));
  return { book, mapping, rows };
}

describe("lookups in a saved pricelist review", () => {
  test("answers from the exact part and both cells for duplicate holds", () => {
    const { rows } = fixture();
    const source = answerSavedRowQuestion("Which cell did the price for CAST-10 come from?", rows);
    expect(source).toContain("Parts!C2");
    expect(source).not.toContain("CAST-100");
    const held = answerSavedRowQuestion("Why is CAST-100 held?", rows);
    expect(held).toContain("appears more than once");
    expect(held).toContain("Parts!C3");
    expect(held).toContain("Parts!C4");
    expect(held).not.toContain("Parts!C2");
  });
  test("distinguishes edited prices, unknown references, and workbook questions", () => {
    const { rows } = fixture();
    const edited = rows.map((row) => ({ ...row, priceCorrected: true, priceMinor: 100 }));
    expect(answerSavedRowQuestion("Show the source cell 'Parts'!$C$2", edited)).toContain("edited price Rp 100");
    expect(answerSavedRowQuestion("Show the source cell 'Other'!C2", rows)).toContain("couldn’t find");
    expect(answerSavedRowQuestion("Where does the price of CAST-1 come from?", rows)).toContain("couldn’t find");
    expect(answerSavedRowQuestion("Which worksheets were skipped?", rows)).toBeNull();
    expect(answerSavedRowQuestion("Why is approval held?", rows, "Which basis?")).toBeNull();
  });
});

describe("an explicit Excel price basis", () => {
  test("changes only prices and their provenance in the saved row set", () => {
    const { book, mapping, rows } = fixture();
    const edited = rows.map((row, i) => ({ ...row, name: "Buyer description", excluded: i === 1, priceCorrected: true }));
    const changed = switchWorkbookPriceBasis(book, [mapping], edited, "Use ON FAKTUR for the price.");
    expect(changed?.workbookMappings?.[0]?.price).toBe("D");
    expect(changed?.rows?.map((row) => row.priceMinor)).toEqual([11000, 42000, 43000]);
    expect(changed?.rows?.[0]?.source?.priceCell).toBe("D2");
    expect(changed?.rows?.[0]?.name).toBe("Buyer description");
    expect(changed?.rows?.[0]?.priceCorrected).toBe(false);
    expect(changed?.rows?.[1]?.excluded).toBe(true);
    expect(rows[0]?.source?.priceCell).toBe("C2");
  });
  test("asks when any reviewed sheet lacks the exact basis", () => {
    const { book, mapping } = fixture();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([
      ["SKU", "Name", "HET", "ON FAKTUR CBD"], ["CAST-90", "Bolt", 300, 100],
    ]), "Other");
    const sheets = [mapping, { ...mapping, sheet: "Other" }];
    const { rows } = readMappedSheets(book, sheets);
    const changed = switchWorkbookPriceBasis(book, sheets, rows, "Use ON FAKTUR");
    expect(changed?.question).toContain("Other");
    expect(changed?.rows).toBeUndefined();
    expect(switchWorkbookPriceBasis(book, sheets, rows, "Use ON FAKTUR on Parts only")).toBeNull();
  });
});
