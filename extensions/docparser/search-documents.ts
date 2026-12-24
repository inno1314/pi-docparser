import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MAX_RESULTS } from "./constants.ts";
import { describeCoverage, type CoverageReport } from "./coverage.ts";
import { appendDoctorHint, isDependencySetupMessage } from "./deps.ts";
import { listSearchFiles, type SearchTarget } from "./input.ts";
import { formatNativeExecutionError, NativeExecutionError } from "./native-executor.ts";
import { roundRobinWindow } from "./search-match.mjs";
import type {
  DocumentSearchFile,
  HitWindow,
  NativeExecutor,
  NativeSearchHit,
  NativeSearchJob,
  NativeSearchResult,
  SearchedDocument,
  SearchPageSize,
} from "./types.ts";

type Source = SearchTarget["documents"][number];
type SearchRequest = Omit<NativeSearchJob, "inputPath" | "stagingDir" | "operation">;
type Candidate = {
  document: SearchedDocument;
  hit: NativeSearchHit;
  size: SearchPageSize;
  round: number;
};
export type SearchReport = {
  documents: DocumentSearchFile[];
  results: { document: SearchedDocument; info: CoverageReport }[];
  candidates: Candidate[];
};

export function searchErrorMessage(error: unknown): string {
  const message =
    error instanceof NativeExecutionError
      ? formatNativeExecutionError(error, "Document search failed.")
      : error instanceof Error
        ? error.message
        : String(error);
  return isDependencySetupMessage(message) ? appendDoctorHint(message) : message;
}

// A deep folder page needs counts before local offsets are known. Check that the
// files are still the same when joining the two passes, even for skipped files.
async function revision(path: string) {
  const file = await stat(path, { bigint: true }).catch(() => undefined);
  return file && `${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`;
}

const CHANGED = "Documents changed between search passes. Restart with offset=0.";

function entries(document: SearchedDocument, result: NativeSearchResult): Candidate[] {
  const sizes = new Map(result.pages.map((size) => [size.pageNum, size]));
  const seen = result.queries.map(() => 0);
  return result.hits.map((hit) => ({
    document,
    hit,
    size: sizes.get(hit.pageNum)!,
    round: seen[hit.query]++,
  }));
}

export async function searchDocuments(
  target: SearchTarget,
  request: SearchRequest,
  executor: NativeExecutor,
  signal: AbortSignal | undefined,
  progress: (message: string) => void,
): Promise<SearchReport> {
  const report: SearchReport = { documents: [], results: [], candidates: [] };
  const { documents, results, candidates } = report;
  const { window } = request;
  // A bounded global prefix can be merged in one pass. Each file contributes
  // at most that many hits, regardless of the distribution across queries.
  const merge = target.documents.length > 1 && window !== undefined;
  const prefix =
    merge && window.offset <= MAX_RESULTS - window.limit ? window.offset + window.limit : 0;
  const deep = merge && !prefix;
  let slice = merge ? (prefix ? { offset: 0, limit: prefix } : undefined) : window;
  const versions: (string | undefined)[] = [];
  const run = (source: Source, slice: HitWindow | undefined) =>
    executor.execute(
      {
        ...request,
        operation: "search",
        window: slice,
        inputPath: source.resolvedPath,
        stagingDir: join(tmpdir(), `pi-document-search-${randomUUID()}`),
      },
      { signal },
    );

  for (const [index, source] of target.documents.entries()) {
    if (target.folder)
      progress(`Searching ${index + 1}/${target.documents.length}: ${source.sourcePath}`);
    if (deep) versions.push(await revision(source.resolvedPath));
    let result: NativeSearchResult;
    try {
      result = await run(source, slice);
    } catch (error) {
      if (
        !target.folder ||
        signal?.aborted ||
        (error instanceof NativeExecutionError &&
          (error.code === "cancelled" || error.code === "disposed"))
      )
        throw error;
      documents.push({ ...source, error: searchErrorMessage(error) });
      continue;
    }
    const info = describeCoverage(result, request.config);
    const document: SearchedDocument = {
      ...source,
      ...result,
      hits: [],
      pages: [],
      coverage: info.coverage,
      coverageReasons: info.reasons,
      missingPages: info.missingPages,
    };
    documents.push(document);
    results.push({ document, info });
    if (slice && result.hits.length) {
      candidates.push(...entries(document, result));
      if (prefix) {
        candidates.sort((a, b) => a.round - b.round);
        if (candidates.length >= prefix) {
          candidates.length = prefix;
          // Later files lose ties in the final round. Once the first round
          // fills the prefix the remaining files only need to return counts.
          const limit = Math.min(prefix, candidates[prefix - 1].round * request.queries.length);
          slice = limit ? { offset: 0, limit } : undefined;
        }
      }
    }
  }
  if (!deep || !window) {
    if (prefix && window?.offset) candidates.splice(0, window.offset);
    return report;
  }

  const counts = results.flatMap(({ document }) => document.queries.map((q) => q.total));
  const { skipped, order } = roundRobinWindow(counts, window.offset, window.limit);
  if (!order.length) return report;
  const queryCount = request.queries.length;
  const slots = new Map<number, number[]>();
  for (const [position, group] of order.entries()) {
    const index = Math.floor(group / queryCount);
    const positions = slots.get(index);
    if (positions) positions.push(position);
    else slots.set(index, [position]);
  }
  for (const [index, positions] of slots) {
    const { document } = results[index];
    let offset = 0;
    for (let q = 0; q < queryCount; q++) offset += skipped[index * queryCount + q];
    progress(`Reading excerpts: ${document.sourcePath}`);
    let result: NativeSearchResult;
    try {
      result = await run(document, { offset, limit: positions.length });
    } catch (error) {
      if (
        signal?.aborted ||
        (error instanceof NativeExecutionError &&
          (error.code === "cancelled" || error.code === "disposed"))
      )
        throw error;
      throw new Error(
        `Could not reread ${document.sourcePath}: ${searchErrorMessage(error)} Restart with offset=0.`,
      );
    }
    if (
      result.hits.length !== positions.length ||
      result.totalPages !== document.totalPages ||
      !isDeepStrictEqual(result.ocrPages, document.ocrPages) ||
      !isDeepStrictEqual(result.queries, document.queries) ||
      !isDeepStrictEqual(result.pageNumbers, document.pageNumbers) ||
      !isDeepStrictEqual(result.emptyPages, document.emptyPages)
    ) {
      throw new Error(CHANGED);
    }
    // The global slice projected onto a document is a contiguous local slice.
    const local = entries(document, result);
    positions.forEach((position, i) => {
      candidates[position] = local[i];
    });
  }
  const current = await listSearchFiles(target.resolvedPath).catch((error) => {
    throw new Error(`${CHANGED} ${searchErrorMessage(error)}`);
  });
  if (current.length !== versions.length) throw new Error(CHANGED);
  for (const [index, path] of current.entries()) {
    if (
      path !== target.documents[index].resolvedPath ||
      (await revision(path)) !== versions[index]
    ) {
      throw new Error(CHANGED);
    }
  }
  return report;
}
