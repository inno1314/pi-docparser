import { truncateHead, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum, Type, type Static } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_DPI,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_RESULTS,
  DEFAULT_NUM_WORKERS,
  MAX_DPI,
  MAX_NUM_WORKERS,
  MAX_PAGES,
  MAX_PAGE_SELECTION_BYTES,
  MAX_RESULTS,
  MAX_SEARCH_QUERIES,
  MAX_SEARCH_QUERY_BYTES,
  MIN_DPI,
  SEARCH_OUTPUT_MAX_BYTES,
} from "./constants.ts";
import { appendDoctorHint, isDependencySetupMessage } from "./deps.ts";
import { resolveDocumentTarget, validateSearchQueries } from "./input.ts";
import {
  buildLiteParseConfig,
  getProvidedRemovedV1Options,
  getRemovedV1OptionsMessage,
} from "./liteparse-config.ts";
import { formatNativeExecutionError, NativeExecutionError } from "./native-executor.ts";
import { SEARCH_MATCH_MODES } from "./search-match.mjs";
import type {
  DocumentSearchDetails,
  NativeExecutor,
  NativeSearchHit,
  SearchPageSize,
  SearchRect,
} from "./types.ts";

const PAGE_LIST_MAX_ENTRIES = 60;

export const DocumentSearchSchema = Type.Object({
  path: Type.String({ description: "Path to the document file to search" }),
  queries: Type.Array(
    Type.String({
      minLength: 1,
      maxLength: MAX_SEARCH_QUERY_BYTES,
      description: `One keyword, phrase, or pattern (maximum ${MAX_SEARCH_QUERY_BYTES} UTF-8 bytes)`,
    }),
    {
      minItems: 1,
      maxItems: MAX_SEARCH_QUERIES,
      description: `Keywords to find, searched together in one pass over the document (1-${MAX_SEARCH_QUERIES}). Each item is one query, and an item with several words is a phrase matched in order; on a command line, quote each phrase as one argument. Each hit names the query it matched.`,
    },
  ),
  match: Type.Optional(
    StringEnum(SEARCH_MATCH_MODES, {
      description:
        'How queries match (default: glob). glob: whole words, ignoring punctuation between words; "*" matches any letters inside a word, so stem* finds every inflected form of a word; "?" matches one letter; a lone "*" matches exactly one word. substring: literal text anywhere, including inside words and symbols. regex: JavaScript regular expression (u and m flags) on the original text; \\b is ASCII-only, use (?<!\\p{L}) instead. Glob and substring ignore case (unless caseSensitive), accents, and letter variants, and match across line breaks and hyphenated word breaks.',
    }),
  ),
  caseSensitive: Type.Optional(
    Type.Boolean({
      description: "Whether matching should be case-sensitive (default: false)",
    }),
  ),
  fuzzy: Type.Optional(
    Type.Boolean({
      description:
        "glob only: also match wildcard-free words of four or more letters with a few character errors, for OCR typos (default: false). Fuzzy hits are labeled.",
    }),
  ),
  targetPages: Type.Optional(
    Type.String({
      maxLength: MAX_PAGE_SELECTION_BYTES,
      description: 'Optional page selection for parsing/searching, e.g. "1-5,10"',
    }),
  ),
  ocr: Type.Optional(
    StringEnum(["auto", "off"] as const, {
      description:
        "OCR mode: auto uses native text first and the configured OCR backend only when needed; off disables OCR",
    }),
  ),
  ocrEngine: Type.Optional(
    StringEnum(["auto", "vision", "tesseract"] as const, {
      description:
        "OCR backend: auto uses Apple Vision on supported macOS systems and Tesseract elsewhere; vision requires the bundled macOS helper; tesseract forces LiteParse OCR",
    }),
  ),
  ocrLanguage: Type.Optional(
    Type.String({
      description:
        "Optional OCR language. Apple Vision accepts BCP-47 identifiers and common Tesseract codes such as eng, deu, fra, and jpn.",
    }),
  ),
  ocrLanguages: Type.Optional(
    Type.Array(Type.String(), {
      minItems: 1,
      description: "Optional OCR languages for Apple Vision, Tesseract, or an HTTP OCR server",
    }),
  ),
  ocrServerUrl: Type.Optional(
    Type.String({ description: "Optional HTTP OCR server URL implementing the LiteParse OCR API" }),
  ),
  numWorkers: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_NUM_WORKERS,
      description: `Optional OCR worker count (default: ${DEFAULT_NUM_WORKERS}, maximum: ${MAX_NUM_WORKERS})`,
    }),
  ),
  maxPages: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_PAGES,
      description: `Maximum number of pages to search (default: ${DEFAULT_MAX_PAGES}, maximum: ${MAX_PAGES})`,
    }),
  ),
  dpi: Type.Optional(
    Type.Integer({
      minimum: MIN_DPI,
      maximum: MAX_DPI,
      description: `Rendering DPI for OCR (default: ${DEFAULT_DPI})`,
    }),
  ),
  password: Type.Optional(
    Type.String({ description: "Optional password for encrypted or password-protected documents" }),
  ),
  tessdataPath: Type.Optional(
    Type.String({
      description: "Optional path to Tesseract .traineddata files for offline/custom OCR data",
    }),
  ),
  maxResults: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_RESULTS,
      description: `Maximum number of detailed hits with positions, shared fairly between queries (default: ${DEFAULT_MAX_RESULTS}, maximum: ${MAX_RESULTS}). Match totals and page lists always cover every match.`,
    }),
  ),
});

type DocumentSearchParams = Static<typeof DocumentSearchSchema>;

/** Formats sorted page numbers as compact ranges, e.g. "1-3, 7". */
export function formatPageRanges(pages: number[]): string {
  const parts: string[] = [];
  for (let start = 0; start < pages.length; ) {
    let end = start;
    while (end + 1 < pages.length && pages[end + 1] === pages[end] + 1) end += 1;
    parts.push(start === end ? String(pages[start]) : `${pages[start]}-${pages[end]}`);
    start = end + 1;
  }
  if (parts.length <= PAGE_LIST_MAX_ENTRIES) return parts.join(", ");
  return `${parts.slice(0, PAGE_LIST_MAX_ENTRIES).join(", ")}, … (${parts.length - PAGE_LIST_MAX_ENTRIES} more ranges)`;
}

function formatRect(rect: SearchRect): string {
  return `${rect.x.toFixed(1)},${rect.y.toFixed(1)} ${rect.width.toFixed(1)}×${rect.height.toFixed(1)}`;
}

function formatHit(hit: NativeSearchHit): string {
  const flags: string[] = [];
  if (hit.source === "ocr")
    flags.push(hit.confidence === undefined ? "ocr" : `ocr ${hit.confidence.toFixed(2)}`);
  if (hit.approximate) flags.push("~");
  if (hit.fuzzy) flags.push("fuzzy");
  const flagText = flags.length > 0 ? ` ${flags.join(" ")}` : "";
  const lines = hit.rects ? ` lines: ${hit.rects.map(formatRect).join("; ")}` : "";
  return `  [${hit.query + 1}] ${formatRect(hit)}${flagText}${lines} | ${hit.before}⟦${hit.text}⟧${hit.after}`;
}

function formatHits(hits: NativeSearchHit[], pages: SearchPageSize[]): string {
  const sizes = new Map(pages.map((page) => [page.pageNum, page]));
  const lines: string[] = [];
  let currentPage: number | undefined;
  for (const hit of hits) {
    if (hit.pageNum !== currentPage) {
      currentPage = hit.pageNum;
      const size = sizes.get(hit.pageNum);
      lines.push(
        size
          ? `Page ${hit.pageNum} (${size.width.toFixed(1)}×${size.height.toFixed(1)}):`
          : `Page ${hit.pageNum}:`,
      );
    }
    lines.push(formatHit(hit));
  }
  return lines.join("\n");
}

function buildFriendlyErrorMessage(error: unknown): string {
  const message =
    error instanceof NativeExecutionError
      ? formatNativeExecutionError(error, "Document search failed.")
      : error instanceof Error
        ? error.message
        : String(error);
  return isDependencySetupMessage(message)
    ? appendDoctorHint(message)
    : message || "Document search failed.";
}

export function registerDocumentSearchTool(pi: ExtensionAPI, executor: NativeExecutor): void {
  pi.registerTool({
    name: "document_search",
    label: "Document Search",
    description:
      "Find where words occur in a local PDF, Word, PowerPoint, spreadsheet, or scanned document: every match with page number, position, and surrounding text. Prefer this over parsing and grepping. Pass all keywords and phrases at once in queries, one phrase per item. glob (default) matches whole words, ignoring case and accents; stem* matches every word form and a lone * any one word. match: substring finds fragments inside words; match: regex takes patterns. Scans are OCRed automatically; fuzzy: true tolerates OCR misreadings. Searches the first 100 pages unless maxPages (up to 1000) or targetPages is set.",
    promptSnippet:
      "Find keywords in documents (native text and OCR) and get page + bounding-box hits with context for citations.",
    promptGuidelines: [
      "Use document_search when the user asks where text appears in a document or needs source/citation locations, instead of parsing the document and grepping the output.",
      "Per-query totals and page lists cover every match; detailed hits are capped by maxResults and shared between queries. Raise maxResults or narrow targetPages when hits are truncated.",
      "Boxes are PDF points with a top-left origin. Boxes marked ~ are estimates inside an OCR line or word.",
      "When the result lists pages without extractable text, matches on those pages cannot be found: keep ocr on auto (do not pass ocr: off) or inspect them with document_screenshot.",
      "Pass PPTX and other supported Office documents directly. The isolated worker converts them to PDF before searching; do not ask the user or model to run LibreOffice.",
      "OCR auto mode extracts native text first, then prefers Apple Vision on macOS and falls back to Tesseract. Use ocrEngine only when the user requests a specific backend.",
      "Use document_screenshot after document_search when the page area needs visual inspection.",
    ],
    parameters: DocumentSearchSchema,

    async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
      if (signal?.aborted) {
        return {
          content: [
            { type: "text" as const, text: "Document search was cancelled before it started." },
          ],
          details: {},
        };
      }
      const removedOptions = getProvidedRemovedV1Options(rawParams);
      if (removedOptions.length > 0) throw new Error(getRemovedV1OptionsMessage(removedOptions));
      const params = rawParams as DocumentSearchParams;

      try {
        const queries = params.queries;
        const match = params.match ?? "glob";
        const caseSensitive = params.caseSensitive ?? false;
        const fuzzy = params.fuzzy ?? false;
        validateSearchQueries(queries, { match, caseSensitive, fuzzy });
        const maxResults = params.maxResults ?? DEFAULT_MAX_RESULTS;
        if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_RESULTS) {
          throw new Error(`maxResults must be an integer between 1 and ${MAX_RESULTS}.`);
        }
        const input = await resolveDocumentTarget(params.path, ctx.cwd);
        const warnings: string[] = [];
        const parserConfig = buildLiteParseConfig(
          { ...params, format: "json", preserveSmallText: false },
          warnings,
        );
        const result = await executor.execute(
          {
            operation: "search",
            inputPath: input.resolvedPath,
            stagingDir: join(tmpdir(), `pi-document-search-${randomUUID()}`),
            queries,
            match,
            caseSensitive,
            fuzzy,
            maxResults,
            config: parserConfig,
          },
          { signal },
        );

        const totalMatches = result.queries.reduce((sum, summary) => sum + summary.total, 0);
        const lines = [
          `Searched document: ${input.sourcePath}`,
          `Resolved path: ${input.resolvedPath}`,
          `Pages searched: ${result.pageCount}${result.cached ? " (page text reused from cache)" : ""}`,
          `Match: ${match}, ${caseSensitive ? "case-sensitive" : "case-insensitive"}${fuzzy ? ", fuzzy" : ""}`,
          "Queries:",
        ];
        result.queries.forEach((summary, index) => {
          const label = `  [${index + 1}] ${JSON.stringify(queries[index])}`;
          lines.push(
            summary.total === 0
              ? `${label}: no matches`
              : `${label}: ${summary.total} match${summary.total === 1 ? "" : "es"} on ${summary.pages.length} page${summary.pages.length === 1 ? "" : "s"}: ${formatPageRanges(summary.pages)}`,
          );
        });
        const unmatched = queries.filter((_, index) => result.queries[index].total === 0);
        if (match === "glob" && unmatched.length > 0) {
          const bare = unmatched.find((query) => !/[*?]/u.test(query));
          if (bare) {
            const forms = bare
              .trim()
              .split(/\s+/u)
              .map((word) => `${word}*`)
              .join(" ");
            lines.push(
              `Hint: glob matches whole words only; add * for other word forms, e.g. ${JSON.stringify(forms)}.`,
            );
          }
          if (!fuzzy && result.ocrPages.length > 0) {
            lines.push(
              "Hint: OCR text may contain misread letters; retry the unmatched queries with fuzzy: true.",
            );
          }
        }
        if (result.ocrPages.length > 0)
          lines.push(`OCR text used on pages: ${formatPageRanges(result.ocrPages)}`);
        if (result.emptyPages.length > 0) {
          lines.push(
            `Pages without extractable text: ${formatPageRanges(result.emptyPages)}. Matches on these pages cannot be found. ${
              parserConfig.ocrEnabled
                ? "OCR recognized no text there; inspect them with document_screenshot."
                : 'Retry without ocr: "off" to OCR them.'
            }`,
          );
        }
        const effectiveMaxPages = params.maxPages ?? DEFAULT_MAX_PAGES;
        if (!params.targetPages && result.pageCount >= effectiveMaxPages) {
          lines.push(
            `Note: Search stopped at the maxPages limit (${effectiveMaxPages}). If the document has more pages, increase maxPages (maximum ${MAX_PAGES}) or pass targetPages.`,
          );
        }
        if (result.truncatedByCount) {
          lines.push(
            `Returned ${result.hits.length} of ${totalMatches} matches as detailed hits; maxResults (${maxResults}) is shared between queries. Raise maxResults or narrow targetPages for the rest.`,
          );
        }
        if (warnings.length > 0) {
          lines.push("Warnings:");
          for (const warning of warnings) lines.push(`- ${warning}`);
        }

        let outputTruncated = false;
        if (result.hits.length > 0) {
          const hitList = truncateHead(formatHits(result.hits, result.pages), {
            maxLines: Number.MAX_SAFE_INTEGER,
            maxBytes: SEARCH_OUTPUT_MAX_BYTES,
          });
          outputTruncated = hitList.truncated;
          lines.push(
            "Hits ([query] x,y width×height in PDF points from the page's top-left corner; ~ marks an estimated box; ⟦…⟧ marks the match):",
            hitList.content.trimEnd(),
          );
          if (outputTruncated)
            lines.push(
              `Hit list truncated at ${SEARCH_OUTPUT_MAX_BYTES / 1024} KiB. Lower maxResults, use fewer queries, or narrow targetPages.`,
            );
        }

        const details: DocumentSearchDetails = {
          sourcePath: input.sourcePath,
          resolvedPath: input.resolvedPath,
          queries,
          querySummaries: result.queries,
          match,
          caseSensitive,
          fuzzy,
          pageCount: result.pageCount,
          hits: result.hits,
          pages: result.pages,
          emptyPages: result.emptyPages,
          ocrPages: result.ocrPages,
          truncatedByCount: result.truncatedByCount,
          cached: result.cached,
          outputTruncated,
          warnings: warnings.length > 0 ? warnings : undefined,
        };
        return { content: [{ type: "text" as const, text: lines.join("\n") }], details };
      } catch (error) {
        throw new Error(buildFriendlyErrorMessage(error));
      }
    },
  });
}
