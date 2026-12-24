<script lang="ts">
  import { graphql } from "$houdini";
  import { formatMoney } from "$lib/utils";
  import { t } from "$lib/i18n";
  import Button from "$lib/components/ui/button.svelte";
  import { Printer, X, Eye, FileText, DollarSign, Barcode, User, Share2, Download, Folder, AlertTriangle } from "@lucide/svelte";
  import { PDFDocument } from "pdf-lib";
  import { domToCanvas } from "modern-screenshot";
  import type { PageData } from "./$types";

  graphql(`
    query RfqPrintDetail($id: ID!) {
      rfq(id: $id) {
        id
        rfqNumber
        vendorId
        snapshotVendorName
        date
        dueDate
        status
        memo
        termsAndConditions
        createdAt
        updatedAt
        sections {
          id
          name
          sortOrder
        }
        items {
          id
          sectionId
          requisitionItemId
          variantId
          description
          qtyRequested
          targetUnitCostMinor
          quotedUnitCostMinor
          sortOrder
        }
      }
    }
  `);

  graphql(`
    query RfqPrintRefData($vendorId: ID) {
      businessSettings {
        name
        logoUrl
        updatedAt
      }
      codesForVendor(vendorId: $vendorId) {
        variantId
        code
      }
      products(includeArchived: true) {
        id
        name
        kind
        variants {
          id
          sku
          barcode
          label
          costMinor
        }
      }
    }
  `);

  let { data }: { data: PageData } = $props();
  const RfqDetail = $derived(data.RfqPrintDetail);
  const RefData = $derived(data.RfqPrintRefData);

  const rfq = $derived($RfqDetail.data?.rfq);
  const businessSettings = $derived($RefData.data?.businessSettings);

  const products = $derived(
    ($RefData.data?.products ?? []).filter((p: any) => p.kind !== "bundle")
  );
  const vendorCodes = $derived($RefData.data?.codesForVendor ?? []);

  // Map variantId -> Vendor part number code lookup
  const vendorCodeMap = $derived(
    new Map(vendorCodes.map((vc: any) => [vc.variantId, vc.code]))
  );

  // ---- Printing & Paper Options Toggles ----
  let paperSize = $state<"A4" | "Letter" | "Legal">("A4"); // Default paper size: A4
  let showVendor = $state(true); // Show vendor name toggle (default: true)
  let showSections = $state(true); // Show section headers toggle (default: true)
  let showNote = $state(false);
  let showCosts = $state(false); // Target cost, subtotal, total (default: false)
  let showBarcode = $state(false); // Show barcode under product name (default: false)

  let sharing = $state(false);
  let feedback = $state<{ ok: boolean; text: string } | null>(null);

  const sections = $derived(rfq?.sections ?? []);
  const items = $derived(rfq?.items ?? []);
  const printedAt = `${new Date().toLocaleDateString("en-CA")} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

  const itemLineNumMap = $derived(
    new Map(items.map((item, idx) => [item.id, idx + 1]))
  );

  const UNGROUPED = "";

  interface SectionGroup {
    id: string;
    name: string;
    items: typeof items;
  }

  const printGroups = $derived.by<SectionGroup[]>(() => {
    if (!showSections || !sections.length) {
      return [{ id: UNGROUPED, name: "", items }];
    }
    const bySec = new Map<string, typeof items>();
    for (const item of items) {
      const k = item.sectionId ?? UNGROUPED;
      const list = bySec.get(k) ?? [];
      list.push(item);
      bySec.set(k, list);
    }

    const out: SectionGroup[] = [];
    for (const sec of sections) {
      const secItems = bySec.get(sec.id) ?? [];
      if (secItems.length > 0) {
        out.push({ id: sec.id, name: sec.name, items: secItems });
      }
    }
    const ungItems = bySec.get(UNGROUPED) ?? [];
    if (ungItems.length > 0) {
      out.push({
        id: UNGROUPED,
        name: sections.length > 0 ? t("rfqs.generalItems") : "",
        items: ungItems,
      });
    }
    return out;
  });

  // Map variantId to variant details (name without SKU, sku, barcode)
  const getVariantInfo = (variantId: string | null | undefined) => {
    if (!variantId) return null;
    for (const p of products) {
      for (const v of p.variants) {
        if (v.id === variantId) {
          const mainName = v.label ? `${p.name} (${v.label})` : p.name;
          const code = v.barcode?.trim() || v.sku;
          return {
            name: mainName,
            sku: v.sku,
            barcode: code,
          };
        }
      }
    }
    return null;
  };

  // Resolve item display line:
  // If vendor code is specified: use vendor variant code
  // Fallback to product name if there is no vendor code specified
  const lineDisplay = (item: (typeof items)[number]) => {
    if (item.variantId) {
      const info = getVariantInfo(item.variantId);
      const isVendorChosen = Boolean(rfq?.vendorId);

      if (isVendorChosen) {
        const mappedCode = vendorCodeMap.get(item.variantId);
        if (mappedCode?.trim()) {
          return {
            name: mappedCode.trim(),
            barcode: info?.barcode ?? null,
          };
        }
      }

      if (info) {
        return {
          name: info.name,
          barcode: info.barcode,
        };
      }
    }
    return {
      name: item.description ?? "—",
      barcode: null,
    };
  };

  // Linked variant lines that have no mapped vendor code for the selected vendor
  // will fall back to internal product names on the printed sheet.
  const missingVendorCodeLines = $derived.by(() => {
    if (!data.canReadVendorCodes || !rfq?.vendorId || $RefData.fetching) return [];
    const missing: Array<{ lineNum: number; name: string }> = [];
    for (const item of items) {
      if (!item.variantId) continue;
      if (vendorCodeMap.get(item.variantId)?.trim()) continue;
      const info = getVariantInfo(item.variantId);
      missing.push({
        lineNum: itemLineNumMap.get(item.id) ?? 1,
        name: info?.name ?? item.description ?? item.variantId,
      });
    }
    return missing;
  });

  const totalTargetCost = $derived(
    items.reduce((sum, i) => sum + i.qtyRequested * i.targetUnitCostMinor, 0)
  );

  // Generate A4/Letter/Legal PDF document Blob matching the exact HTML view 1:1 using modern-screenshot + pdf-lib
  async function generatePdfBlob(): Promise<Blob> {
    const el = document.getElementById("printable-document");
    if (!el) throw new Error(t("rfqPrint.elementNotFound"));

    const elRect = el.getBoundingClientRect();
    const computedStyle = window.getComputedStyle(el);
    const padTopCss = parseFloat(computedStyle.paddingTop) || 32;
    const padBottomCss = parseFloat(computedStyle.paddingBottom) || 32;

    // Capture DOM layout as high-resolution canvas with full oklch() / Tailwind v4 support
    const canvas = await domToCanvas(el, {
      scale: 2,
      backgroundColor: "#ffffff",
      style: {
        borderColor: "transparent",
        boxShadow: "none",
        borderRadius: "0",
      },
    });

    const pdfDoc = await PDFDocument.create();

    const isLetter = paperSize === "Letter";
    const isLegal = paperSize === "Legal";
    const pdfW = isLetter ? 612 : isLegal ? 612 : 595.28;
    const pdfH = isLetter ? 792 : isLegal ? 1008 : 841.89;

    const imgW = canvas.width;
    const imgH = canvas.height;
    const scaleX = elRect.width > 0 ? imgW / elRect.width : 2;
    const scaleY = elRect.height > 0 ? imgH / elRect.height : 2;
    const toCanvasX = (clientX: number) => Math.round((clientX - elRect.left) * scaleX);
    const toCanvasY = (clientY: number) => Math.round((clientY - elRect.top) * scaleY);

    const fullPageCanvasH = Math.round((imgW * pdfH) / pdfW);
    const padTop = Math.round(padTopCss * scaleY);
    const padBottom = Math.round(padBottomCss * scaleY);
    const borderThickness = Math.max(1, Math.round(scaleY));

    // Measure table wrapper bounds so split pages get clean top/bottom table borders
    const tableEl = el.querySelector("table.print-table") as HTMLTableElement | null;
    const tableWrapper = tableEl?.parentElement as HTMLElement | null;
    const tableBounds = tableWrapper
      ? (() => {
          const r = tableWrapper.getBoundingClientRect();
          return {
            top: toCanvasY(r.top),
            bottom: toCanvasY(r.bottom),
            left: toCanvasX(r.left),
            right: toCanvasX(r.right),
          };
        })()
      : null;

    // Collect atomic vertical bands so page breaks never slice through a table row or block
    interface Band {
      top: number;
      bottom: number;
      keepWithNext: boolean;
    }

    const rawBands: Band[] = [];
    for (const child of Array.from(el.children) as HTMLElement[]) {
      const table = child.querySelector("table.print-table");
      if (table) {
        const wrapperRect = child.getBoundingClientRect();
        const wrapperTop = Math.max(0, toCanvasY(wrapperRect.top));
        const wrapperBottom = Math.min(imgH, toCanvasY(wrapperRect.bottom));
        const rows = Array.from(table.querySelectorAll("tr")) as HTMLTableRowElement[];
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const r = row.getBoundingClientRect();
          if (r.height <= 0) continue;
          const inThead = row.parentElement?.tagName === "THEAD";
          const inTfoot = row.parentElement?.tagName === "TFOOT";
          const isSectionHeader = row.classList.contains("section-header-row");
          const isNonFinalTfoot = inTfoot && row.nextElementSibling !== null;
          const isFirstTableRow = i === 0;
          const isLastTableRow = i === rows.length - 1;
          rawBands.push({
            top: isFirstTableRow ? wrapperTop : Math.max(0, toCanvasY(r.top)),
            bottom: isLastTableRow ? wrapperBottom : Math.min(imgH, toCanvasY(r.bottom)),
            keepWithNext: inThead || isSectionHeader || isNonFinalTfoot,
          });
        }
      } else {
        const r = child.getBoundingClientRect();
        if (r.height <= 0) continue;
        rawBands.push({
          top: Math.max(0, toCanvasY(r.top)),
          bottom: Math.min(imgH, toCanvasY(r.bottom)),
          keepWithNext: false,
        });
      }
    }

    // Merge consecutive keepWithNext bands (e.g. section header + its first item row)
    // so section headers and table headers are never orphaned at the bottom of a page.
    interface Unit {
      top: number;
      bottom: number;
      subBands: Band[];
    }

    const units: Unit[] = [];
    let bIdx = 0;
    while (bIdx < rawBands.length) {
      const startTop = rawBands[bIdx].top;
      let endBottom = rawBands[bIdx].bottom;
      const subBands: Band[] = [rawBands[bIdx]];
      while (rawBands[bIdx].keepWithNext && bIdx + 1 < rawBands.length) {
        bIdx++;
        endBottom = rawBands[bIdx].bottom;
        subBands.push(rawBands[bIdx]);
      }
      units.push({ top: startTop, bottom: endBottom, subBands });
      bIdx++;
    }

    if (units.length === 0) {
      units.push({ top: 0, bottom: imgH, subBands: [{ top: 0, bottom: imgH, keepWithNext: false }] });
    }

    let unitIdx = 0;
    let isFirstPage = true;

    while (unitIdx < units.length) {
      const sliceStartY = isFirstPage ? 0 : units[unitIdx].top;
      const destY = isFirstPage ? 0 : padTop;
      const availH = fullPageCanvasH - destY - padBottom;
      const limitY = sliceStartY + availH;

      let j = unitIdx;
      while (j < units.length && units[j].bottom <= limitY) {
        j++;
      }

      let sliceEndY: number;
      if (j === units.length) {
        // All remaining units fit on this page
        sliceEndY = units[units.length - 1].bottom;
        unitIdx = units.length;
      } else if (j > unitIdx) {
        // Units [unitIdx .. j-1] fit; break cleanly before units[j]
        sliceEndY = units[j - 1].bottom;
        unitIdx = j;
      } else {
        // Single merged unit exceeds availH — try splitting across its subBands first
        const curr = units[unitIdx];
        let k = 0;
        while (k < curr.subBands.length && curr.subBands[k].bottom <= limitY) {
          k++;
        }
        if (k > 0) {
          sliceEndY = curr.subBands[k - 1].bottom;
          const remaining = curr.subBands.slice(k);
          units[unitIdx] = {
            top: remaining[0].top,
            bottom: remaining[remaining.length - 1].bottom,
            subBands: remaining,
          };
        } else {
          // Fallback if a single unbreakable element is taller than an entire page
          sliceEndY = Math.min(curr.bottom, limitY);
          if (sliceEndY >= curr.bottom) {
            unitIdx++;
          } else {
            curr.subBands[0].top = sliceEndY;
            curr.top = sliceEndY;
          }
        }
      }

      const sliceH = Math.max(1, sliceEndY - sliceStartY);
      const pageCanvas = document.createElement("canvas");
      pageCanvas.width = imgW;
      pageCanvas.height = destY + sliceH;

      const ctx = pageCanvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, pageCanvas.width, pageCanvas.height);
        ctx.drawImage(
          canvas,
          0,
          sliceStartY,
          imgW,
          sliceH,
          0,
          destY,
          imgW,
          sliceH
        );

        // Close top/bottom table border cleanly when splitting inside the table
        if (tableBounds) {
          ctx.fillStyle = "#cbd5e1";
          const tableW = tableBounds.right - tableBounds.left;
          if (
            sliceStartY > tableBounds.top + borderThickness * 2 &&
            sliceStartY < tableBounds.bottom
          ) {
            ctx.fillRect(tableBounds.left, destY, tableW, borderThickness);
          }
          if (
            sliceEndY > tableBounds.top &&
            sliceEndY < tableBounds.bottom - borderThickness * 2
          ) {
            ctx.fillRect(
              tableBounds.left,
              destY + sliceH - borderThickness,
              tableW,
              borderThickness
            );
          }
        }
      }

      const pageImgData = pageCanvas.toDataURL("image/png");
      const pagePng = await pdfDoc.embedPng(pageImgData);
      const pageRenderH = (pageCanvas.height * pdfW) / imgW;

      const page = pdfDoc.addPage([pdfW, pdfH]);
      page.drawImage(pagePng, {
        x: 0,
        y: pdfH - pageRenderH,
        width: pdfW,
        height: pageRenderH,
      });

      isFirstPage = false;
    }

    const pdfBytes = await pdfDoc.save();
    return new Blob([pdfBytes.buffer as ArrayBuffer], { type: "application/pdf" });
  }

  async function downloadPdf() {
    if (!rfq) return;
    try {
      const blob = await generatePdfBlob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `rfq-${rfq.rfqNumber}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      feedback = { ok: true, text: t("rfqPrint.downloaded", { file: `rfq-${rfq.rfqNumber}.pdf` }) };
    } catch (e) {
      feedback = { ok: false, text: e instanceof Error ? e.message : String(e) };
    }
  }

  async function sharePdf() {
    if (!rfq) return;
    sharing = true;
    feedback = null;
    try {
      const blob = await generatePdfBlob();
      const fileName = `rfq-${rfq.rfqNumber}.pdf`;
      const file = new File([blob], fileName, { type: "application/pdf" });

      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: t("rfqPrint.shareTitle", { number: rfq.rfqNumber }),
          text: t("rfqPrint.shareText", { number: rfq.rfqNumber }),
        });
        feedback = { ok: true, text: t("rfqPrint.shared") };
      } else {
        await downloadPdf();
        feedback = {
          ok: true,
          text: t("rfqPrint.sharedViaDownload", { file: fileName }),
        };
      }
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return; // dismissed
      feedback = { ok: false, text: e instanceof Error ? e.message : String(e) };
    } finally {
      sharing = false;
    }
  }
</script>

<svelte:head>
  <title>{rfq ? `${t("rfqPrint.print")} ${rfq.rfqNumber}` : t("rfqPrint.printRfq")} · Retale Console</title>
</svelte:head>

<!-- Sticky Printing Options & Send PDF Control Bar (Hidden when printing) -->
<div class="sticky top-0 z-50 bg-card border-b p-4 shadow-sm space-y-3 print:hidden">
  <div class="flex items-center justify-between flex-wrap gap-4">
    <!-- Printing Toggles & Paper Selector -->
    <div class="flex items-center gap-5 flex-wrap">
      <div class="flex items-center gap-2">
        <Eye class="size-4 text-primary" />
        <span class="font-semibold text-sm">{t("rfqPrint.printingOptions")}</span>
      </div>

      <!-- Paper Size Selector (Default: A4) -->
      <div class="flex items-center gap-1.5 text-xs font-medium">
        <FileText class="size-3.5 text-muted-foreground" />
        <span>{t("rfqPrint.paper")}</span>
        <select
          bind:value={paperSize}
          class="h-8 rounded-md border border-input bg-background px-2 text-xs font-medium shadow-sm focus:outline-none focus:ring-1 focus:ring-primary"
        >
          <option value="A4">{t("rfqPrint.a4")}</option>
          <option value="Letter">{t("rfqPrint.letterSize")}</option>
          <option value="Legal">{t("rfqPrint.legalSize")}</option>
        </select>
      </div>

      <label class="flex items-center gap-2 text-xs font-medium cursor-pointer select-none">
        <input
          type="checkbox"
          bind:checked={showVendor}
          class="size-4 rounded border-gray-300 text-primary focus:ring-primary"
        />
        <User class="size-3.5 text-muted-foreground" />
        <span>{t("rfqPrint.showVendorName")}</span>
      </label>

      {#if sections.length > 0}
        <label class="flex items-center gap-2 text-xs font-medium cursor-pointer select-none">
          <input
            type="checkbox"
            bind:checked={showSections}
            class="size-4 rounded border-gray-300 text-primary focus:ring-primary"
          />
          <Folder class="size-3.5 text-muted-foreground" />
          <span>{t("rfqPrint.showSections")}</span>
        </label>
      {/if}

      <label class="flex items-center gap-2 text-xs font-medium cursor-pointer select-none">
        <input
          type="checkbox"
          bind:checked={showNote}
          class="size-4 rounded border-gray-300 text-primary focus:ring-primary"
        />
        <FileText class="size-3.5 text-muted-foreground" />
        <span>{t("rfqPrint.showNoteMemo")}</span>
      </label>

      <label class="flex items-center gap-2 text-xs font-medium cursor-pointer select-none">
        <input
          type="checkbox"
          bind:checked={showCosts}
          class="size-4 rounded border-gray-300 text-primary focus:ring-primary"
        />
        <DollarSign class="size-3.5 text-muted-foreground" />
        <span>{t("rfqPrint.showTargetCost")}</span>
      </label>

      <label class="flex items-center gap-2 text-xs font-medium cursor-pointer select-none">
        <input
          type="checkbox"
          bind:checked={showBarcode}
          class="size-4 rounded border-gray-300 text-primary focus:ring-primary"
        />
        <Barcode class="size-3.5 text-muted-foreground" />
        <span>{t("rfqPrint.showBarcode")}</span>
      </label>
    </div>

    <!-- Actions: Send PDF Attachment, Download PDF, Print -->
    <div class="flex items-center gap-2">
      <Button
        size="sm"
        class="bg-emerald-600 hover:bg-emerald-700 text-white"
        disabled={sharing}
        onclick={sharePdf}
      >
        <Share2 class="mr-1.5 size-4" />
        {sharing ? t("rfqPrint.preparingPdf") : t("rfqPrint.sendPdf")}
      </Button>

      <Button size="sm" variant="outline" onclick={downloadPdf}>
        <Download class="mr-1.5 size-4" /> {t("rfqPrint.downloadPdf")}
      </Button>

      <Button size="sm" variant="outline" onclick={() => window.print()}>
        <Printer class="mr-1.5 size-4" /> {t("rfqPrint.printBtn")}
      </Button>

      <Button size="sm" variant="ghost" onclick={() => window.close()}>
        <X class="size-4" />
      </Button>
    </div>
  </div>

  {#if missingVendorCodeLines.length > 0 && rfq?.vendorId}
    {@const preview = missingVendorCodeLines.slice(0, 4).map((m) => `#${m.lineNum} ${m.name}`).join(", ")}
    {@const overflow = missingVendorCodeLines.length - 4}
    <div
      data-testid="missing-vendor-codes-warning"
      class="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex items-start justify-between gap-3 flex-wrap"
    >
      <div class="flex items-start gap-2 min-w-0">
        <AlertTriangle class="size-4 text-amber-600 shrink-0 mt-0.5" />
        <div class="min-w-0">
          <span class="font-semibold">
            {t("rfqPrint.missingVendorCodes", {
              count: missingVendorCodeLines.length,
              vendor: rfq.snapshotVendorName,
            })}
          </span>
          <span class="text-amber-800 ml-1 break-words">
            {preview}{#if overflow > 0} {t("rfqPrint.missingVendorCodesMore", { count: overflow })}{/if}
          </span>
        </div>
      </div>
      <div class="flex items-center gap-3 shrink-0">
        <a href={`/rfqs/${rfq.id}`} class="font-semibold underline hover:text-amber-950">
          {t("rfqPrint.editRfq")}
        </a>
        <a href={`/vendors/${rfq.vendorId}`} class="font-semibold underline hover:text-amber-950">
          {t("rfqPrint.manageVendorCodes")}
        </a>
      </div>
    </div>
  {/if}

  {#if feedback}
    <div class="rounded border px-3 py-1.5 text-xs flex items-center justify-between {feedback.ok ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-amber-50 text-amber-800 border-amber-200'}">
      <span>{feedback.text}</span>
      <button onclick={() => feedback = null} class="text-xs font-semibold ml-2 hover:underline">{t("rfqPrint.dismiss")}</button>
    </div>
  {/if}
</div>

<!-- Printable Document Area -->
<div
  class="min-h-screen bg-muted/20 py-8 px-4 print:py-0 print:px-0 print:bg-white text-[1.15rem] leading-relaxed"
  style="--paper-size-css: {paperSize === 'Letter' ? 'letter portrait' : paperSize === 'Legal' ? 'legal portrait' : 'A4 portrait'};"
>
  {#if $RfqDetail.fetching && !rfq}
    <div class="p-12 text-center text-base text-muted-foreground">{t("rfqPrint.loading")}</div>
  {:else if $RfqDetail.errors?.length || !rfq}
    <div class="p-12 text-center text-base text-destructive">
      {$RfqDetail.errors?.[0]?.message ?? t("rfqPrint.notFound")}
    </div>
  {:else}
    <div
      id="printable-document"
      class="max-w-4xl mx-auto p-8 bg-card rounded-lg border shadow-sm print:shadow-none print:border-none print:p-0 print:max-w-none text-foreground font-sans space-y-6"
    >
      
      <!-- Document Header -->
      <div class="flex items-start justify-between border-b pb-4">
        <div class="space-y-2">
          <h1 class="text-3xl font-extrabold tracking-tight">{t("rfqs.requestForQuotation")}</h1>
          
          <!-- Business Logo under RFQ heading text -->
          <div class="py-1">
            {#if businessSettings?.logoUrl}
              <img
                src={`/settings/logo?v=${encodeURIComponent(businessSettings.updatedAt ?? "")}`}
                alt={businessSettings.name ?? t("rfqPrint.businessLogo")}
                class="h-10 w-auto max-w-[180px] object-contain"
              />
            {:else}
              <img src="/logo.svg" alt="Retale" class="h-7 w-auto object-contain" />
            {/if}
          </div>

          {#if showVendor && rfq.snapshotVendorName}
            <p class="text-base font-semibold text-foreground">
              {t("rfqPrint.vendorColon")} <span class="text-primary font-bold">{rfq.snapshotVendorName}</span>
            </p>
          {/if}
        </div>

        <div class="text-right space-y-0.5">
          <h2 class="text-2xl font-bold font-mono text-primary">{rfq.rfqNumber}</h2>
          <p class="text-sm text-muted-foreground">
            {t("rfqPrint.dateColon")} <span class="font-medium text-foreground">{rfq.date}</span>
          </p>
          <p class="text-xs text-muted-foreground">
            {t("rfqPrint.printedColon")} <span class="font-medium text-foreground">{printedAt}</span>
          </p>
          {#if rfq.dueDate}
            <p class="text-sm text-muted-foreground">
              {t("rfqPrint.dueDateColon")} <span class="font-medium text-foreground">{rfq.dueDate}</span>
            </p>
          {/if}
        </div>
      </div>

      <!-- Optional Memo / Internal Note (Shown only when toggled) -->
      {#if showNote && rfq.memo?.trim()}
        <div class="rounded-md border bg-muted/30 p-3.5 space-y-1 text-sm">
          <p class="font-bold uppercase tracking-wider text-muted-foreground text-xs">{t("rfqPrint.internalMemoNotes")}</p>
          <p class="text-foreground whitespace-pre-wrap">{rfq.memo.trim()}</p>
        </div>
      {/if}

      <!-- Striped Items Table (1.5x Bigger Table Text with Precision Right-Side Border Fix) -->
      <div class="rounded-lg border border-slate-300 print:border-slate-400 overflow-hidden print:overflow-visible">
        <table class="w-full text-left print-table">
          <thead class="bg-muted/80 text-muted-foreground font-bold text-sm uppercase">
            <tr>
              <th class="w-14 px-3.5 py-2.5 text-center">#</th>
              <th class="px-3.5 py-2.5">{t("rfqPrint.productItemCode")}</th>
              <th class="w-28 px-3.5 py-2.5 text-right">Qty</th>
              {#if showCosts}
                <th class="w-40 px-3.5 py-2.5 text-right">{t("rfqPrint.targetCost")}</th>
                <th class="w-44 px-3.5 py-2.5 text-right">{t("rfqPrint.targetTotal")}</th>
              {/if}
            </tr>
          </thead>
          <tbody>
            {#each printGroups as g (g.id)}
              {#if g.name}
                <tr class="section-header-row bg-slate-200/90 print:bg-slate-200">
                  <td
                    colspan={showCosts ? 5 : 3}
                    class="px-3.5 py-2 text-left text-xs font-bold uppercase tracking-wider text-slate-800 border-y border-slate-300 print:border-slate-400"
                  >
                    {g.name}
                  </td>
                </tr>
              {/if}

              {#each g.items as item (item.id)}
                {@const lineIdx = itemLineNumMap.get(item.id) ?? 1}
                {@const disp = lineDisplay(item)}
                <tr class="odd:bg-white even:bg-slate-100/80 print:even:bg-slate-100 hover:bg-slate-200/50 print:hover:bg-transparent">
                  <!-- 1. Numbering -->
                  <td class="px-3.5 py-2 text-center font-mono text-base text-muted-foreground">{lineIdx}</td>
                  
                  <!-- 2. Product Name / Variant Code & Optional Barcode (break-words prevents overflow) -->
                  <td class="px-3.5 py-2 break-words max-w-md">
                    <p class="font-bold text-[1.35rem] text-foreground leading-snug break-words">{disp.name}</p>
                    {#if showBarcode && disp.barcode}
                      <p class="text-sm text-muted-foreground font-mono mt-0.5 break-all" style="color: #6b7280;">
                        {t("rfqPrint.barcodeColon", { code: disp.barcode })}
                      </p>
                    {/if}
                  </td>

                  <!-- 3. Quantity (1.5x Bigger Text: 1.35rem) -->
                  <td class="px-3.5 py-2 text-right tabular-nums font-mono font-bold text-[1.35rem]">{item.qtyRequested}</td>

                  <!-- Optional Target Cost & Target Total -->
                  {#if showCosts}
                    <td class="px-3.5 py-2 text-right tabular-nums font-mono text-base">
                      {formatMoney(item.targetUnitCostMinor)}
                    </td>
                    <td class="px-3.5 py-2 text-right tabular-nums font-mono font-bold text-[1.35rem]">
                      {formatMoney(item.qtyRequested * item.targetUnitCostMinor)}
                    </td>
                  {/if}
                </tr>
              {/each}
            {:else}
              <tr>
                <td colspan={showCosts ? 5 : 3} class="px-4 py-8 text-center text-muted-foreground text-base">
                  {t("rfqPrint.noLineItems")}
                </td>
              </tr>
            {/each}
          </tbody>

          <!-- Optional Subtotal & Total Footer Rows -->
          {#if showCosts && items.length > 0}
            <tfoot class="bg-muted/40 font-medium">
              <tr>
                <td colspan="4" class="px-3.5 py-2 text-right text-xs uppercase text-muted-foreground">{t("rfqPrint.subtotal")}</td>
                <td class="px-3.5 py-2 text-right tabular-nums font-mono font-semibold text-base">
                  {formatMoney(totalTargetCost)}
                </td>
              </tr>
              <tr class="font-bold">
                <td colspan="4" class="px-3.5 py-2.5 text-right text-sm uppercase text-foreground">{t("rfqPrint.totalTargetCost")}</td>
                <td class="px-3.5 py-2.5 text-right tabular-nums font-mono text-2xl text-primary">
                  {formatMoney(totalTargetCost)}
                </td>
              </tr>
            </tfoot>
          {/if}
        </table>
      </div>

      <!-- Terms and Conditions Section (if available) -->
      {#if rfq.termsAndConditions?.trim()}
        <div class="pt-4 border-t space-y-1">
          <p class="text-xs font-bold uppercase tracking-wider text-muted-foreground">{t("rfqPrint.termsConditions")}</p>
          <p class="text-sm text-muted-foreground whitespace-pre-wrap">{rfq.termsAndConditions.trim()}</p>
        </div>
      {/if}

    </div>
  {/if}
</div>

<style>
  .print-table {
    width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    box-sizing: border-box;
  }
  .print-table th,
  .print-table td {
    border-bottom: 1px solid #cbd5e1;
    border-right: 1px solid #e2e8f0;
    box-sizing: border-box;
  }
  .print-table th:last-child,
  .print-table td:last-child {
    border-right: none;
  }
  .print-table > *:last-child > tr:last-child td {
    border-bottom: none;
  }
  tr.section-header-row td {
    border-right: none !important;
    border-top: 1px solid #cbd5e1 !important;
    border-bottom: 1px solid #cbd5e1 !important;
    background-color: #e2e8f0 !important;
  }

  @media print {
    @page {
      size: var(--paper-size-css, A4 portrait);
      margin: 10mm 12mm 10mm 12mm;
    }
    body {
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    .print-table {
      width: 100% !important;
      border-collapse: separate !important;
      border-spacing: 0 !important;
      box-sizing: border-box !important;
    }
    .print-table tr {
      break-inside: avoid !important;
      page-break-inside: avoid !important;
    }
    .print-table tfoot {
      display: table-row-group !important;
      break-inside: avoid !important;
      page-break-inside: avoid !important;
    }
    .print-table th,
    .print-table td {
      border-bottom: 1px solid #cbd5e1 !important;
      border-right: 1px solid #cbd5e1 !important;
      box-sizing: border-box !important;
    }
    .print-table th:last-child,
    .print-table td:last-child {
      border-right: none !important;
    }
    tr.section-header-row {
      break-after: avoid !important;
      page-break-after: avoid !important;
    }
    tr.section-header-row td {
      border-right: none !important;
      border-top: 1px solid #cbd5e1 !important;
      border-bottom: 1px solid #cbd5e1 !important;
      background-color: #e2e8f0 !important;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    tr:nth-child(even):not(.section-header-row) {
      background-color: #f1f5f9 !important;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
  }
</style>
