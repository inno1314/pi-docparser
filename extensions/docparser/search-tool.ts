import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Static } from "@earendil-works/pi-ai";
import { DEFAULT_MAX_RESULTS, MAX_RESULTS } from "./constants.ts";
import { resolveSearchTarget, validateSearchQueries } from "./input.ts";
import { buildLiteParseConfig } from "./liteparse-config.ts";
import { NativeExecutionError } from "./native-executor.ts";
import { DocumentSearchSchema, prepareDocumentArgs, validateToolParams } from "./schema.ts";
import { searchDocuments, searchErrorMessage } from "./search-documents.ts";
import { SEARCH_MATCH_MODES } from "./search-match.mjs";
import { searchOutput } from "./search-output.ts";
import type { HitWindow, NativeExecutor } from "./types.ts";

type DocumentSearchParams = Static<typeof DocumentSearchSchema>;

function hitWindow(params: DocumentSearchParams): HitWindow | undefined {
  const { output = "hits", limit, offset = 0 } = params;
  if (output === "summary") {
    if (limit !== undefined || params.offset !== undefined) {
      throw new Error(
        'output="summary" does not accept limit or offset. Remove them or use output="hits".',
      );
    }
    return undefined;
  }
  if (output !== "hits") throw new Error('output must be "summary" or "hits".');
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULTS)) {
    throw new Error(
      `limit must be an integer from 1 to ${MAX_RESULTS}. For counts and pages only, use output="summary".`,
    );
  }
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Error(
      "offset must be a non-negative safe integer. Use the offset from the previous result.",
    );
  }
  return { limit: limit ?? DEFAULT_MAX_RESULTS, offset };
}

export function registerDocumentSearchTool(pi: ExtensionAPI, executor: NativeExecutor): void {
  pi.registerTool({
    name: "document_search",
    label: "Document Search",
    description:
      "Find text in a document or folder. Get counts and pages only (summary) or add excerpts and positions (hits, default). Use document_parse to read a section.",
    promptSnippet:
      "Locate words and phrases in a document or folder. Choose summary for counts and pages, hits for excerpts and positions.",
    promptGuidelines: [
      'Send related queries together. For counts and pages use output: "summary". For excerpts use "hits" and continue with the returned offset only when needed.',
      "Use glob for words and stems, substring for normalized fragments, exact for literal identifiers and punctuation, regex for patterns.",
      "Check coverage before claiming absence. Use document_parse for sections or document_screenshot for visual checks on the returned pages.",
    ],
    parameters: DocumentSearchSchema,
    prepareArguments: prepareDocumentArgs("document_search", DocumentSearchSchema),
    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
      if (signal?.aborted)
        return {
          content: [
            {
              type: "text" as const,
              text: "Document search was cancelled before it started.\nCoverage: unavailable",
            },
          ],
          details: { contractVersion: 6, coverage: "unavailable" },
        };
      validateToolParams(rawParams, DocumentSearchSchema);
      const params = rawParams as DocumentSearchParams;
      const { queries, match = "glob", caseSensitive = match === "exact", fuzzy = false } = params;
      if (!SEARCH_MATCH_MODES.includes(match))
        throw new Error(`match must be one of: ${SEARCH_MATCH_MODES.join(", ")}.`);
      validateSearchQueries(queries, { match, caseSensitive, fuzzy });
      const window = hitWindow(params);
      const warnings: string[] = [];
      const config = buildLiteParseConfig(
        { ...params, format: "json", preserveSmallText: false },
        warnings,
      );
      const search = { queries, match, caseSensitive, fuzzy };
      try {
        const target = await resolveSearchTarget(params.path, ctx.cwd);
        const report = await searchDocuments(
          target,
          { ...search, config, window },
          executor,
          signal,
          (text) => {
            onUpdate?.({ content: [{ type: "text", text }], details: {} });
          },
        );
        const { sourcePath, resolvedPath, folder } = target;
        return searchOutput(
          { sourcePath, resolvedPath, folder, ...search },
          report,
          window,
          warnings,
        );
      } catch (error) {
        const message = searchErrorMessage(error);
        const failure = new Error(
          message.includes("Coverage: unavailable") ? message : `Coverage: unavailable\n${message}`,
        );
        if (error instanceof NativeExecutionError) Object.assign(failure, { code: error.code });
        throw failure;
      }
    },
  });
}
