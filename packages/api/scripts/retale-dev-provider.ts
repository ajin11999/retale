import sharp from "sharp";
import { fixtureFormat, fixtureRows, fixtureStoredKeys, fixtureTotal, fixtureVendor } from "./retale-dev-fixture.ts";

const token = process.env.RETALE_AGENT_FIXTURE_KEY;
if (!token) throw new Error("Set the retale-dev fixture credential.");
const models = ["retale-fixture-vision", "retale-fixture-text"];
const requests: { model: string; kind: string; credential?: string; pages?: number; layout?: string; report?: string }[] = [];
const error = (message: string, status = 400) => Response.json({ error: { message } }, { status });

async function readSequence(image: string) {
  const { data, info } = await sharp(Buffer.from(image.split(",")[1] ?? "", "base64")).removeAlpha().raw()
    .toBuffer({ resolveWithObject: true });
  const rowStride = info.width * info.channels;
  const tableStart = Math.floor(120 / 842 * info.height) * rowStride;
  const tableEnd = Math.floor(700 / 842 * info.height) * rowStride;
  // The colored markers can still render when the invoice font is missing.
  if (!data.subarray(tableStart, tableEnd).some((component) => component < 96)) {
    throw new Error("Synthetic invoice table text did not render.");
  }
  return Array.from({ length: 6 }, (_, i) => {
    const position = (Math.floor(29 / 842 * info.height) * info.width + Math.floor((36 + i * 20) / 595 * info.width)) * info.channels;
    if ((data[position + 2] ?? 0) < 230 || (data[position + 1] ?? 255) > 20) throw new Error("Synthetic page marker missing.");
    return String(Math.round((data[position] ?? 0) / 24));
  }).join("");
}

Bun.serve({
  hostname: process.env.RETALE_API_HOST ?? "0.0.0.0",
  port: Number(process.env.RETALE_FIXTURE_PORT ?? 3000),
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/" && request.method === "GET") return Response.json({ status: "ok" });
    const storedKeyTest = url.pathname === "/credential-test/v1/chat/completions";
    const auth = request.headers.get("authorization");
    const credential = storedKeyTest
      ? Object.entries(fixtureStoredKeys).find(([, key]) => auth === `Bearer ${key}`)?.[0]
      : undefined;
    if (storedKeyTest ? !credential : auth !== `Bearer ${token}`) return error("Unauthorized", 401);
    if (url.pathname === "/requests" && request.method === "GET") return Response.json(requests);
    if ((!storedKeyTest && url.pathname !== "/v1/chat/completions") || request.method !== "POST") return error("Not found", 404);
    try {
      const { model, messages } = await request.json() as {
        model: string;
        messages: [{ content: string }, { content: string | {
          type: string; text?: string; image_url?: { url: string };
        }[] }];
      };
      if (!models.includes(model)) return error("Unknown model");
      const system = messages[0].content;
      const content = messages[1].content;
      const images = Array.isArray(content) ? content.flatMap((part) => part.image_url ? [part.image_url.url] : []) : [];
      const answer = (value: string | object) => Response.json({
        choices: [{ message: { content: typeof value === "string" ? value : JSON.stringify(value) } }],
      });
      if (system === "This is a connectivity test.") {
        requests.push({ model, kind: "test", pages: images.length, credential });
        return answer("OK");
      }
      if (system.startsWith("Suggest an Excel column mapping") && typeof content === "string") {
        const { correction, current, columns, sample } = JSON.parse(content);
        if (model !== "retale-fixture-vision" || !Array.isArray(columns) || !Array.isArray(sample)) return error("Expected a worksheet sample.");
        const price = columns.find(({ label }: { label: string }) => label.toLowerCase() === "on faktur" && /on faktur/i.test(correction));
        if (!price) return error("Request the ON FAKTUR price in the workbook fixture.");
        const first = sample.find(({ values }: { values: { column: string; text: string }[] }) =>
          values.some(({ column, text }) => column === current.vendorCode && /^FP-/i.test(text)));
        return answer({ price: price.column, firstRow: first?.row ?? current.firstRow, message: "Use the ON FAKTUR price column." });
      }
      if (system.startsWith("Prepare a preview for a vendor pricelist conversation") && typeof content === "string") {
        const { notes, worksheets, reviewRows } = JSON.parse(content);
        const latest = String(notes?.at(-1) ?? "");
        if (worksheets.some(({ sheet }: { sheet: string }) => sheet === "Synthetic Tire")) {
          if (worksheets.some(({ sheet }: { sheet: string }) => sheet === "Archive")) return error("Hidden workbook sheet reached the model.");
          const selected = /tire sheet only/i.test(latest) ? worksheets.filter(({ sheet }: { sheet: string }) => sheet === "Synthetic Tire") : worksheets;
          requests.push({ model, kind: "workbook-layout" });
          return answer({ mappings: selected.map(({ suggested }: { suggested: { price: string } }) => ({
            ...suggested, price: latest ? "D" : "E",
          })) });
        }
        if (/^skip /i.test(latest)) {
          const matches = reviewRows.filter(({ code }: { code: string }) => code && latest.includes(code));
          return answer(matches.length === 1 ? { edits: [{ key: matches[0].key, excluded: true }] } : { question: "Which row should I skip?" });
        }
        const priceLabel = /\bHET\b/i.test(latest) && !/ON FAKTUR/i.test(latest) ? "het" : "on faktur";
        const mappings = worksheets.map(({ columns, sample, suggested }: {
          columns: { column: string; label: string }[];
          sample: { row: number; values: { column: string; text: string }[] }[];
          suggested: { vendorCode: string; price: string; firstRow: number };
        }) => {
          const price = columns.find(({ label }) => label.toLowerCase() === priceLabel)?.column ?? suggested.price;
          const first = sample.find(({ values }) => values.some(({ column, text }) => column === suggested.vendorCode && /^FP-/i.test(text)));
          return { ...suggested, price, firstRow: first?.row ?? suggested.firstRow };
        });
        return answer({ mappings });
      }
      if (system.startsWith("Revise a saved vendor pricelist review") && typeof content === "string") {
        const { notes, reviewRows } = JSON.parse(content);
        const latest = String(notes?.at(-1) ?? "");
        const row = reviewRows.find(({ code }: { code: string }) => code && latest.includes(code));
        const price = /\bRp\s*(\d+(?:\.\d+)?)/i.exec(latest);
        return answer(row && price ? { edits: [{ key: row.key, priceMinor: Number(price[1]) }] } : { question: "Which row and price should I change?" });
      }
      if (system.startsWith("Answer the buyer's question about a saved vendor pricelist review") && typeof content === "string") {
        const { pendingQuestion } = JSON.parse(content);
        return answer(pendingQuestion ? "Approval is held while I wait for a price choice." : "Check the warning beside the row in the saved review.");
      }
      if (system.startsWith("You extract vendor pricelist rows") && Array.isArray(content)) {
        const [instructions, ...document] = content;
        const { buyerCorrections } = JSON.parse(instructions?.text ?? "{}");
        const notes = Array.isArray(buyerCorrections) ? buyerCorrections.join("\n") : "";
        if (notes.includes("simulate provider error")) return error("Synthetic provider failure", 503);
        if (document.some((part) => part.text?.includes("RETALE LONG PDF FIXTURE"))) {
          const pages = document.flatMap((part) => {
            const number = /^Vendor pricelist page (\d+)\b/.exec(part.text ?? "")?.[1];
            return number ? [Number(number)] : [];
          });
          if (model !== "retale-fixture-vision" || !pages.length || pages.length > 10 || images.length !== Number(pages.includes(11))) {
            return error("Expected a bounded PDF batch with page numbers and the scanned page when present.");
          }
          for (const image of images) await sharp(Buffer.from(image.split(",")[1]!, "base64")).metadata();
          requests.push({ model, kind: "pricelist", pages: pages.length, report: `long PDF ${pages[0]}–${pages.at(-1)}` });
          if (notes.includes("Hold this extraction for cancellation.")) await Bun.sleep(8_000);
          if (pages.includes(13) && buyerCorrections?.at(-1) === "Simulate failure on the final PDF batch.") {
            return error("Synthetic provider failure on the final PDF batch", 503);
          }
          if (pages.includes(13) && pages.length > 1 && buyerCorrections?.at(-1)?.includes("dealer price")) {
            // The agent client rejects redirects as a transport failure.
            return Response.redirect(new URL("/", url));
          }
          if (pages.includes(13) && !buyerCorrections?.length) await Bun.sleep(2_500);
          return answer({ items: pages.map((page) => ({
            vendorCode: [3, 13].includes(page) ? "PDF-SHARED" : `PDF-${page}`,
            name: `Synthetic PDF product on page ${page}`, unitText: "pcs",
            price: (buyerCorrections?.at(-1)?.includes("dealer price") ? 500 : 1000) + page,
          })) });
        }
        const digital = document.some((part) => part.text?.includes("RETALE SYNTHETIC DIGITAL PAGE"));
        if (model !== "retale-fixture-vision" || images.length !== 1) return error("Expected one pricelist image.");
        await sharp(Buffer.from(images[0]!.split(",")[1]!, "base64")).metadata();
        requests.push({ model, kind: "pricelist", pages: images.length, report: digital ? "mixed PDF" : notes });
        const photo = { vendorCode: "RF-PHOTO", name: "Synthetic rivet", unitText: "pcs", price: notes.includes("dealer price") ? 1250 : 1500, moq: 20 };
        return answer({ items: digital ? [{ ...photo, vendorCode: "RF-DIGITAL", name: "Synthetic bolt" }, photo] : [photo] });
      }
      if (system.startsWith("Draft a vendor-facing request for quotation") && typeof content === "string") {
        const { buyingNotes } = JSON.parse(content);
        const lines = String(buyingNotes).split("\n").flatMap((line) => {
          const match = /^(\d+)\s+(.+)$/.exec(line);
          return match ? [{ quantity: Number(match[1]), description: match[2] }] : [];
        });
        requests.push({ model, kind: "rfq", credential });
        return answer({ memo: "Please quote the requested items.", lines });
      }
      if (system.startsWith("Extract the supplied vendor invoice")) {
        const text = Array.isArray(content) ? content.flatMap((part) => part.type === "text" ? [part.text!] : []) : content.split("\n");
        const layout = JSON.parse(text[0] ?? "{}");
        const chats = text.slice(1).map((part) => JSON.parse(part).pastedVendorInvoice).join("\n");
        const sequence = images.length ? await readSequence(images[0]!) : /SYN-(\d{6})/.exec(chats)?.[1];
        if (!sequence || ![fixtureFormat, `${fixtureFormat} multipart`].includes(layout.format) ||
            !layout.layout || ![2, 3].includes(layout.expectedPages) || images.length > 3) {
          return error("Expected the Daytona synthetic layout and synthetic image or chat evidence.");
        }
        requests.push({ model, kind: "invoice", pages: images.length, layout: layout.layout, report: chats || undefined });
        return answer({
          number: `SYN-${sequence}`, date: "2026-11-23", vendorName: fixtureVendor,
          printedTotalMinor: fixtureTotal, adjustmentsMinor: 0, declaredPages: images.length ? layout.expectedPages : null,
          pageNumbers: images.map((_, i) => i + 1), lines: images.length ? fixtureRows : fixtureRows.map((row) => ({ ...row, page: null })),
        });
      }
      if (typeof content !== "string") return error("Expected an improvement report.");
      requests.push({ model, kind: "prompt", report: content });
      return answer({ acceptanceCriteria: [
        "An operator can reproduce the issue using sample records.",
        model === "retale-fixture-text"
          ? "A successful retry opens the saved result."
          : "Repeated submissions retain one saved result.",
      ] });
    } catch {
      return error("The request did not match the synthetic fixture format.");
    }
  },
});
