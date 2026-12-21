import type { Coverage, LiteParseToolConfig, ProcessedPages } from "./types.ts";

const MAX_DISPLAY_RANGES = 60;

/** A list of physical pages, never an interval spanning holes in the selection. */
export function pageList(pages: number[]) {
  const ranges: string[] = [];
  let omitted = 0;
  for (let start = 0; start < pages.length; ) {
    let end = start;
    while (end + 1 < pages.length && pages[end + 1] === pages[end] + 1) end++;
    if (ranges.length < MAX_DISPLAY_RANGES) {
      ranges.push(start === end ? String(pages[start]) : `${pages[start]}-${pages[end]}`);
    } else omitted++;
    start = end + 1;
  }
  const suffix = omitted ? `, … (${omitted} more ranges; narrow pages)` : "";
  return { text: ranges.join(", ") + suffix, truncated: omitted > 0 };
}

export interface CoverageReport {
  coverage: Coverage;
  selectedCount?: number;
  label: string;
  reasons: string[];
  missingPages: number[];
  notes: string[];
  listsTruncated: boolean;
}

export function describeCoverage(
  result: ProcessedPages,
  config: LiteParseToolConfig,
  operation: "parse" | "search" = "search",
): CoverageReport {
  const { pageCount, pageNumbers, totalPages, emptyPages } = result;
  const { maxPages, targetPages, ocrEnabled } = config;
  const selected = targetPages?.split(",").map(Number);
  const expected = selected?.length ?? Math.min(maxPages, totalPages ?? pageNumbers.at(-1) ?? 0);
  const missingPages: number[] = [];
  for (let i = 0, actual = 0; i < expected; i++) {
    const page = selected ? selected[i] : i + 1;
    if (pageNumbers[actual] === page) actual++;
    else missingPages.push(page);
  }
  const searchable = pageCount - emptyPages.length;
  const reasons: string[] = [];
  const notes: string[] = [];
  let listsTruncated = false;
  const describeList = (pages: number[]) => {
    const list = pageList(pages);
    listsTruncated ||= list.truncated;
    return `${pages.length === 1 ? "p." : "pp."} ${list.text}`;
  };
  let label = selected
    ? `selected ${describeList(selected)} | ${pageCount}/${expected} selected | document: ${totalPages ?? "unknown"} ${totalPages === 1 ? "page" : "pages"}`
    : `${pageCount}/${totalPages ?? "?"} pages${emptyPages.length ? " processed" : ""}`;
  if (!selected && (totalPages === null ? pageCount >= maxPages : totalPages > maxPages)) {
    reasons.push("maxPages");
    label += ` | maxPages=${maxPages}`;
    const end = Math.min(totalPages ?? maxPages * 2, maxPages * 2);
    const next = end === maxPages + 1 ? `${end}` : `${maxPages + 1}-${end}`;
    const tail =
      totalPages === maxPages + 1 ? `p. ${totalPages}` : `pp. ${maxPages + 1}-${totalPages}`;
    const gap =
      totalPages === null
        ? "Page count unknown; more pages may exist."
        : `Not ${operation === "parse" ? "parsed" : "searched"}: ${tail}.`;
    notes.push(`${gap} Continue with pages="${next}" and maxPages=${maxPages}.`);
  }
  if (missingPages.length) {
    reasons.push("missingPages");
    notes.push(`Missing ${describeList(missingPages)}. Check the page numbers or narrow pages.`);
  }
  if (!pageCount && !missingPages.length) {
    reasons.push("noPages");
    notes.push("No pages were returned. Check the document and page selection.");
  }
  if (emptyPages.length) {
    reasons.push("emptyPages");
    label += ` | ${searchable} searchable`;
    const empty = describeList(emptyPages);
    const retry = !listsTruncated
      ? `pages="${emptyPages.join(",")}" and maxPages=${maxPages}`
      : "the affected pages";
    notes.push(
      `No text on ${empty}. ${ocrEnabled ? "Inspect these pages with document_screenshot." : `OCR was off. Retry with ${retry} and ocr="auto".`}`,
    );
  }
  const coverage: Coverage = !searchable ? "unavailable" : reasons.length ? "partial" : "complete";
  return {
    coverage,
    selectedCount: selected?.length,
    label,
    reasons,
    missingPages,
    notes,
    listsTruncated,
  };
}
