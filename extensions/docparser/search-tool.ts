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
  MAX_SEARCH_DOCUMENTS,
  MAX_SEARCH_QUERIES,
  MAX_SEARCH_QUERY_BYTES,
  MIN_DPI,
  SEARCH_OUTPUT_MAX_BYTES,
} from "./constants.ts";
import { appendDoctorHint, isDependencySetupMessage } from "./deps.ts";
import { resolveSearchTarget, validateSearchQueries } from "./input.ts";
import {
  buildLiteParseConfig,
  getProvidedRemovedV1Options,
  getRemovedV1OptionsMessage,
} from "./liteparse-config.ts";
import { formatNativeExecutionError, NativeExecutionError } from "./native-executor.ts";
import { fairShare, SEARCH_MATCH_MODES } from "./search-match.mjs";
import type {
  DocumentSearchDetails,
  DocumentSearchFile,
  NativeExecutor,
  NativeSearchHit,
  NativeSearchResult,
  SearchPageSize,
  SearchRect,
} from "./types.ts";

type SearchedDocument = Extract<DocumentSearchFile, NativeSearchResult>;

const PAGE_LIST_MAX_ENTRIES = 60;
const UNMATCHED_LIST_MAX_ENTRIES = 30;

export const DocumentSearchSchema = Type.Object({
  path: Type.String({
    description: `Path to a document, or to a folder whose documents (including subfolders, at most ${MAX_SEARCH_DOCUMENTS}) are all searched`,
  }),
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
      "Find where words occur in a local PDF, Word, PowerPoint, spreadsheet, or scanned document, or in every document of a folder: each match with file, page number, position, and surrounding text. Prefer this over parsing and grepping. Pass all keywords and phrases at once in queries, one phrase per item. glob (default) matches whole words, ignoring case and accents; stem* matches every word form and a lone * any one word. match: substring finds fragments inside words; match: regex takes patterns. Scans are OCRed automatically; fuzzy: true tolerates OCR misreadings. Searches the first 100 pages of each document unless maxPages (up to 1000) or targetPages is set.",
    promptSnippet:
      "Find keywords in documents (native text and OCR) and get page + bounding-box hits with context for citations.",
    promptGuidelines: [
      "Use document_search when the user asks where text appears in a document or needs source/citation locations, instead of parsing the document and grepping the output. When the user names a folder rather than a file, pass the folder as path instead of guessing which document holds the answer.",
      "Per-query totals and page lists cover every match; detailed hits are capped by maxResults and shared between queries. Raise maxResults or narrow targetPages when hits are truncated.",
      "Boxes are PDF points with a top-left origin. Boxes marked ~ are estimates inside an OCR line or word.",
      "When the result lists pages without extractable text, matches on those pages cannot be found: keep ocr on auto (do not pass ocr: off) or inspect them with document_screenshot.",
      "Pass PPTX and other supported Office documents directly. The isolated worker converts them to PDF before searching; do not ask the user or model to run LibreOffice.",
      "OCR auto mode extracts native text first, then prefers Apple Vision on macOS and falls back to Tesseract. Use ocrEngine only when the user requests a specific backend.",
      "Use document_screenshot after document_search when the page area needs visual inspection.",
    ],
    parameters: DocumentSearchSchema,

    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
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
        const target = await resolveSearchTarget(params.path, ctx.cwd);
        const warnings: string[] = [];
        const parserConfig = buildLiteParseConfig(
          { ...params, format: "json", preserveSmallText: false },
          warnings,
        );

        // One isolated worker job per document; in a folder, a failing document is skipped.
        const searched: DocumentSearchFile[] = [];
        for (const [index, document] of target.documents.entries()) {
          if (target.folder) {
            onUpdate?.({
              content: [
                {
                  type: "text",
                  text: `Searching ${index + 1}/${target.documents.length}: ${document.sourcePath}`,
                },
              ],
              details: {},
            });
          }
          try {
            const result = await executor.execute(
              {
                operation: "search",
                inputPath: document.resolvedPath,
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
            searched.push({ ...document, ...result });
          } catch (error) {
            const stopped =
              error instanceof NativeExecutionError &&
              (error.code === "cancelled" || error.code === "disposed");
            if (!target.folder || stopped) throw error;
            searched.push({ ...document, error: buildFriendlyErrorMessage(error) });
          }
        }

        // Share maxResults fairly across every (document, query) pair.
        const groups = searched.flatMap((document) =>
          "error" in document
            ? []
            : queries.map((_, query) => document.hits.filter((hit) => hit.query === query)),
        );
        const allocation = fairShare(
          groups.map((hits) => hits.length),
          maxResults,
        );
        const kept = new Set(groups.flatMap((hits, index) => hits.slice(0, allocation[index])));
        const documents = searched.map((document) =>
          "error" in document
            ? document
            : { ...document, hits: document.hits.filter((hit) => kept.has(hit)) },
        );
        const results = documents.filter(
          (document): document is SearchedDocument => !("error" in document),
        );
        const skipped = documents.filter((document) => "error" in document);
        const querySummaries = queries.map((_, query) => ({
          total: results.reduce((sum, result) => sum + result.queries[query].total, 0),
          documents: results.filter((result) => result.queries[query].total > 0).length,
        }));
        const totalMatches = querySummaries.reduce((sum, summary) => sum + summary.total, 0);
        const returned = results.reduce((sum, result) => sum + result.hits.length, 0);
        const effectiveMaxPages = params.maxPages ?? DEFAULT_MAX_PAGES;
        // Unknown totals (null) fall back to "the parse filled maxPages".
        const stoppedAtMaxPages = (result: SearchedDocument) =>
          !params.targetPages &&
          (result.totalPages === null
            ? result.pageCount >= effectiveMaxPages
            : result.totalPages > result.pageCount);
        const pagesOf = (result: SearchedDocument) =>
          result.totalPages !== null && result.totalPages > result.pageCount
            ? `${result.pageCount} of ${result.totalPages}`
            : String(result.pageCount);
        const emptyPagesNote = (result: SearchedDocument) =>
          `pages without extractable text: ${formatPageRanges(result.emptyPages)}; matches there cannot be found. ${
            parserConfig.ocrEnabled
              ? "OCR recognized no text there; inspect them with document_screenshot."
              : 'Retry without ocr: "off" to OCR them.'
          }`;

        const matchLine = `Match: ${match}, ${caseSensitive ? "case-sensitive" : "case-insensitive"}${fuzzy ? ", fuzzy" : ""}`;
        const lines: string[] = [];
        if (target.folder) {
          lines.push(
            `Searched folder: ${target.sourcePath}`,
            `Resolved path: ${target.resolvedPath}`,
            `Documents searched: ${results.length} of ${documents.length}${skipped.length > 0 ? ` (${skipped.length} skipped)` : ""}`,
            matchLine,
            "Queries:",
          );
          querySummaries.forEach((summary, index) => {
            const label = `  [${index + 1}] ${JSON.stringify(queries[index])}`;
            lines.push(
              summary.total === 0
                ? `${label}: no matches`
                : `${label}: ${summary.total} match${summary.total === 1 ? "" : "es"} in ${summary.documents} document${summary.documents === 1 ? "" : "s"}`,
            );
          });
        } else {
          const [result] = results;
          lines.push(
            `Searched document: ${target.sourcePath}`,
            `Resolved path: ${target.resolvedPath}`,
            `Pages searched: ${pagesOf(result)}${result.cached ? " (page text reused from cache)" : ""}`,
            matchLine,
            "Queries:",
          );
          result.queries.forEach((summary, index) => {
            const label = `  [${index + 1}] ${JSON.stringify(queries[index])}`;
            lines.push(
              summary.total === 0
                ? `${label}: no matches`
                : `${label}: ${summary.total} match${summary.total === 1 ? "" : "es"} on ${summary.pages.length} page${summary.pages.length === 1 ? "" : "s"}: ${formatPageRanges(summary.pages)}`,
            );
          });
        }

        const unmatched = queries.filter((_, index) => querySummaries[index].total === 0);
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
          if (!fuzzy && results.some((result) => result.ocrPages.length > 0)) {
            lines.push(
              "Hint: OCR text may contain misread letters; retry the unmatched queries with fuzzy: true.",
            );
          }
        }

        if (target.folder) {
          const matched = results.filter((result) =>
            result.queries.some((query) => query.total > 0),
          );
          if (matched.length > 0) {
            lines.push("Documents with matches:");
            for (const result of matched) {
              const counts = result.queries
                .map((summary, index) =>
                  summary.total === 0
                    ? undefined
                    : `[${index + 1}] ${summary.total} on pages ${formatPageRanges(summary.pages)}`,
                )
                .filter(Boolean)
                .join("; ");
              lines.push(`  ${result.sourcePath}: ${counts}`);
            }
          }
          const unmatchedDocuments = results.filter((result) => !matched.includes(result));
          if (unmatchedDocuments.length > 0) {
            const names = unmatchedDocuments.map((result) => result.sourcePath);
            const listed = names.slice(0, UNMATCHED_LIST_MAX_ENTRIES).join(", ");
            const more = names.length - UNMATCHED_LIST_MAX_ENTRIES;
            lines.push(
              `Documents without matches (${names.length}): ${listed}${more > 0 ? `, … (${more} more)` : ""}`,
            );
          }
          const notes = results.flatMap((result) => [
            ...(result.emptyPages.length > 0
              ? [`  ${result.sourcePath}: ${emptyPagesNote(result)}`]
              : []),
            ...(stoppedAtMaxPages(result)
              ? [
                  `  ${result.sourcePath}: stopped at the maxPages limit after ${pagesOf(result)} pages`,
                ]
              : []),
          ]);
          if (notes.length > 0) {
            lines.push("Coverage gaps:", ...notes);
            if (results.some(stoppedAtMaxPages))
              lines.push(
                `Increase maxPages (maximum ${MAX_PAGES}) or pass targetPages to search further.`,
              );
          }
          if (skipped.length > 0) {
            lines.push("Skipped documents:");
            for (const document of skipped)
              lines.push(`  ${document.sourcePath}: ${document.error}`);
          }
        } else {
          const [result] = results;
          if (result.ocrPages.length > 0)
            lines.push(`OCR text used on pages: ${formatPageRanges(result.ocrPages)}`);
          if (result.emptyPages.length > 0) {
            const note = emptyPagesNote(result);
            lines.push(`${note[0].toUpperCase()}${note.slice(1)}`);
          }
          if (stoppedAtMaxPages(result)) {
            lines.push(
              result.totalPages === null
                ? `Note: Search stopped at the maxPages limit (${effectiveMaxPages}). If the document has more pages, increase maxPages (maximum ${MAX_PAGES}) or pass targetPages.`
                : `Note: Searched the first ${result.pageCount} of ${result.totalPages} pages (maxPages limit). Increase maxPages (maximum ${MAX_PAGES}) or pass targetPages for the rest.`,
            );
          }
        }
        if (returned < totalMatches) {
          lines.push(
            `Returned ${returned} of ${totalMatches} matches as detailed hits; maxResults (${maxResults}) is shared between ${target.folder ? "documents and " : ""}queries. Raise maxResults or narrow ${target.folder ? "path or " : ""}targetPages for the rest.`,
          );
        }
        if (warnings.length > 0) {
          lines.push("Warnings:");
          for (const warning of warnings) lines.push(`- ${warning}`);
        }

        let outputTruncated = false;
        if (returned > 0) {
          const blocks = results
            .filter((result) => result.hits.length > 0)
            .map((result) =>
              target.folder
                ? `== ${result.sourcePath}\n${formatHits(result.hits, result.pages)}`
                : formatHits(result.hits, result.pages),
            );
          const hitList = truncateHead(blocks.join("\n"), {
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
          sourcePath: target.sourcePath,
          resolvedPath: target.resolvedPath,
          folder: target.folder,
          queries,
          querySummaries,
          match,
          caseSensitive,
          fuzzy,
          documents,
          truncatedByCount: returned < totalMatches,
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
