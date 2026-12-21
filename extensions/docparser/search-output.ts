import { SEARCH_OUTPUT_MAX_BYTES } from "./constants.ts";
import { pageList } from "./coverage.ts";
import type { SearchReport } from "./search-documents.ts";
import type {
  Coverage,
  DocumentSearchDetails,
  HitWindow,
  NativeSearchHit,
  SearchQuerySummary,
  SearchRect,
} from "./types.ts";

const UNMATCHED_MAX = 30;

function oneLine(text: string) {
  return text.replace(/[\p{Cc}\u2028\u2029]/gu, (ch) => {
    if (ch === "\n") return "\\n";
    if (ch === "\t") return "\\t";
    if (ch === "\r") return "\\r";
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

function rect(r: SearchRect) {
  return `(${r.x},${r.y},${r.width},${r.height})`;
}

function excerpt(hit: NativeSearchHit) {
  const confidence = hit.confidence === undefined ? "" : ` ${hit.confidence.toFixed(2)}`;
  const flags = `${hit.approximate ? " ~" : ""}${hit.fuzzy ? " fuzzy" : ""}`;
  const lines = hit.rects ? ` lines: ${hit.rects.map(rect).join("; ")}` : "";
  return `p.${hit.pageNum} [${hit.query + 1}] ${rect(hit)} ${hit.source}${confidence}${flags}${lines} | ${oneLine(hit.before)}⟦${oneLine(hit.text)}⟧${oneLine(hit.after)}`;
}

function appendHits(
  lines: string[],
  { candidates }: SearchReport,
  total: number,
  window: HitWindow,
  folder: boolean,
) {
  const { offset } = window;
  const header = (count: number) =>
    `Hits ${offset + 1}-${offset + count} of ${total} | [query] (x,y,w,h) in PDF points from top left`;
  const start = lines.length;
  let bytes = 0;
  let returned = 0;
  for (const { document, hit, size } of candidates) {
    const ordinal = offset + returned + 1;
    const row = `${ordinal}. ${folder ? `${oneLine(document.sourcePath)} ` : ""}${excerpt(hit)}`;
    bytes += Buffer.byteLength(row) + 1;
    if (bytes + Buffer.byteLength(header(returned + 1)) > SEARCH_OUTPUT_MAX_BYTES) break;
    if (!returned) lines.push("");
    lines.push(row);
    document.hits.push({ ...hit, ordinal });
    if (!document.pages.includes(size)) document.pages.push(size);
    returned++;
  }
  if (returned) lines[start] = header(returned);
  else if (total && offset >= total)
    lines.push(`No more hits. ${matchCount(total)} total; offset=${offset}.`);
  else if (total) throw new Error("Cannot display a complete excerpt. Narrow path or pages.");
  const outputTruncated = returned < candidates.length;
  const nextOffset = returned && returned < total - offset ? offset + returned : null;
  if (outputTruncated) lines.push(`Excerpt block reached ${SEARCH_OUTPUT_MAX_BYTES / 1024} KiB.`);
  if (nextOffset !== null)
    lines.push(`Next: offset=${nextOffset}. Keep the same scope and queries.`);
  return { ...window, returned, nextOffset, outputTruncated };
}

function matchCount(total: number) {
  return `${total} match${total === 1 ? "" : "es"}`;
}

type SearchDescription = Pick<
  DocumentSearchDetails,
  "sourcePath" | "resolvedPath" | "folder" | "queries" | "match" | "caseSensitive" | "fuzzy"
>;

export function searchOutput(
  scope: SearchDescription,
  report: SearchReport,
  window: HitWindow | undefined,
  warnings: string[],
) {
  const { documents, results } = report;
  const { folder, queries } = scope;
  const output = window ? "hits" : "summary";
  const skipped = documents.filter((doc) => "error" in doc);
  const coverage: Coverage = !results.some(({ document }) => document.coverage !== "unavailable")
    ? "unavailable"
    : skipped.length || results.some(({ document }) => document.coverage !== "complete")
      ? "partial"
      : "complete";
  const querySummaries = queries.map((_, q) => {
    let total = 0;
    let matched = 0;
    for (const { document } of results) {
      const count = document.queries[q].total;
      total += count;
      if (count) matched++;
    }
    return { total, documents: matched };
  });
  let listsTruncated = results.some(({ info }) => info.listsTruncated);
  const ranges = (pages: number[]) => {
    const list = pageList(pages);
    listsTruncated ||= list.truncated;
    return `${pages.length === 1 ? "p." : "pp."} ${list.text}`;
  };
  const describeQuery = (summary: SearchQuerySummary) =>
    `${matchCount(summary.total)} on ${ranges(summary.pages)}`;
  let label = results[0]?.info.label;
  if (folder) {
    const processed = results.reduce((sum, { document }) => sum + document.pageCount, 0);
    const total = results.every(({ document }) => document.totalPages !== null)
      ? results.reduce((sum, { document }) => sum + document.totalPages!, 0)
      : "?";
    const selected = results[0]?.info.selectedCount;
    const pages = selected
      ? `${processed}/${selected * documents.length} selected | ${total} pages in processed documents`
      : `${processed}/${total} pages in processed documents`;
    label = `${results.length}/${documents.length} documents | ${pages}`;
  }
  const lines = [
    `Search: ${oneLine(scope.sourcePath)} | ${output} | ${scope.match} | ${scope.caseSensitive ? "case-sensitive" : "case-insensitive"}${scope.fuzzy ? " | fuzzy" : ""}`,
    `Coverage: ${coverage} | ${label}`,
  ];
  if (!results.length) {
    throw new Error(
      [
        ...lines,
        ...skipped.map((doc) => `Skipped ${oneLine(doc.sourcePath)}: ${oneLine(doc.error)}`),
      ].join("\n"),
    );
  }
  if (coverage === "unavailable") {
    lines.push("No searchable text. Cannot determine whether the queries match.");
  } else {
    querySummaries.forEach(({ total, documents: count }, i) => {
      const description = !total
        ? coverage === "partial"
          ? "no matches in searchable text"
          : "no matches"
        : folder
          ? `${matchCount(total)} in ${count} document${count === 1 ? "" : "s"}`
          : describeQuery(results[0].document.queries[i]);
      lines.push(`[${i + 1}] ${JSON.stringify(queries[i])}: ${description}`);
    });
  }
  const unmatched: string[] = [];
  for (const { document, info } of results) {
    const name = oneLine(document.sourcePath);
    if (folder) {
      const heading = `${name} (${info.label})`;
      if (document.queries.some((q) => q.total)) {
        lines.push(heading);
        document.queries.forEach((q, i) => {
          if (q.total) lines.push(`  [${i + 1}] ${describeQuery(q)}`);
        });
      } else if (document.coverage === "complete") unmatched.push(heading);
      else
        lines.push(
          `${heading}: ${document.coverage === "partial" ? "no matches in searchable text" : "no searchable text"}`,
        );
    }
    if (document.ocrPages.length)
      lines.push(`${folder ? `${name}: ` : ""}OCR text on ${ranges(document.ocrPages)}.`);
    for (const note of info.notes) lines.push(`${folder ? `${name}: ` : ""}${note}`);
  }
  if (unmatched.length) {
    const more = unmatched.length - UNMATCHED_MAX;
    listsTruncated ||= more > 0;
    lines.push(
      `No matches: ${unmatched.slice(0, UNMATCHED_MAX).join(", ")}${more > 0 ? `, … (${more} more documents; narrow path)` : ""}`,
    );
  }
  for (const doc of skipped)
    lines.push(`Skipped ${oneLine(doc.sourcePath)}: ${oneLine(doc.error)}`);
  for (const warning of warnings) lines.push(`Warning: ${warning}`);
  const total = querySummaries.reduce((sum, q) => sum + q.total, 0);
  const details: DocumentSearchDetails = {
    contractVersion: 6,
    ...scope,
    output,
    coverage,
    querySummaries,
    documents,
    listsTruncated,
    ...(window ? appendHits(lines, report, total, window, folder) : {}),
    ...(warnings.length ? { warnings } : {}),
  };
  return { content: [{ type: "text" as const, text: lines.join("\n") }], details };
}
