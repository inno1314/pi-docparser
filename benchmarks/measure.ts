import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { validateToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import {
  scoreQuery,
  textErrors,
  type Location,
  type Reference,
  type TruthQuery,
} from "./metrics.ts";

interface SearchResponse {
  documents: Array<{
    cached: boolean;
    totalPages: number | null;
    hits: Array<Location & { query: number }>;
    queries: Array<{ total: number; pages: number[] }>;
  }>;
  nextOffset?: number | null;
  coverage?: string;
}

interface PhraseResponse {
  hits: Location[];
  truncatedByCount: boolean;
  truncatedByBytes: boolean;
}

export class ToolFailure extends Error {}

/** All versions go through Pi's registered tools and the real native worker. */
export class Candidate {
  readonly upstream: boolean;
  readonly v5: boolean;
  private constructor(
    private session: AgentSession,
    readonly version: string,
    private scratch: string,
  ) {
    this.upstream = version === "4.0.0";
    this.v5 = version.startsWith("5.");
  }

  static async load(root: string, cwd: string, scratch: string) {
    const { name, version } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
    assert.equal(name, "pi-docparser");
    assert.match(
      version,
      /^(?:4\.0\.0$|5\.[1-9]\d*\.|6\.\d+\.)/,
      "Expected DocParser 4.0.0, 5.1+ or 6.x",
    );
    const agentDir = join(scratch, "pi");
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      noSkills: true,
      noThemes: true,
      noContextFiles: true,
      noPromptTemplates: true,
      additionalExtensionPaths: [resolve(root, "extensions/docparser/index.ts")],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      sessionManager: SessionManager.inMemory(cwd),
    });
    return new Candidate(session, version, scratch);
  }

  async dispose() {
    await this.session.dispose();
  }

  private async invoke<T>(name: string, args: Record<string, unknown>) {
    const tools = this.session.agent.state.tools;
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, `Could not load ${name} in ${this.version}`);
    const input = tool.prepareArguments?.(args) ?? args;
    const validated = validateToolCall(tools, {
      name,
      type: "toolCall",
      id: "benchmark",
      arguments: input,
    });
    const result = await tool.execute("benchmark", validated).catch((error: unknown) => {
      throw new ToolFailure(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    });
    const content = result.content[0];
    assert.equal(content.type, "text");
    return { text: content.text, details: result.details as T };
  }

  async quality(doc: Reference, engine: "vision" | "tesseract") {
    process.env.PI_DOCPARSER_CACHE_DIR = join(this.scratch, "quality-cache");
    const needsOcr = doc.kind === "mixed" || doc.kind === "scan";
    const common = {
      path: doc.file,
      maxPages: 1000,
      ...(needsOcr
        ? {
            ocr: "auto",
            ...(!this.upstream ? { ocrEngine: engine } : {}),
            ocrLanguages: ["rus", "eng"],
            ...(engine === "tesseract" ? { tessdataPath: process.env.TESSDATA_PREFIX } : {}),
          }
        : { ocr: "off" }),
    };
    const parsed = await this.invoke<{ outputDir: string; outputPath: string }>("document_parse", {
      ...common,
      format: "json",
    });
    let extracted: { pageNum: number; text: string; textItems: { confidence?: number }[] }[];
    try {
      extracted = JSON.parse(await readFile(parsed.details.outputPath, "utf8")).pages;
    } finally {
      await rm(parsed.details.outputDir, { recursive: true, force: true });
    }
    const byNumber = new Map(extracted.map((page) => [page.pageNum, page]));
    assert.equal(byNumber.size, extracted.length, `Duplicate page in ${doc.file}`);
    const pageNumbers = new Set([...doc.pages.keys()].map((index) => index + 1));
    for (const page of extracted) pageNumbers.add(page.pageNum);
    const pages = Array.from(pageNumbers, (pageNum) => {
      const page = byNumber.get(pageNum);
      const expected = doc.pages[pageNum - 1] ?? "";
      const actual = page?.text ?? "";
      const errors = textErrors(expected, actual);
      return {
        pageNum,
        ...errors,
        ocr: page?.textItems.some((item) => item.confidence !== undefined) ?? false,
        ...(errors.characterErrors ? { expected, actual } : {}),
      };
    });
    if (this.upstream) {
      const queries = [];
      for (const query of doc.queries) {
        const { details } = await this.invoke<PhraseResponse>("document_search", {
          ...common,
          phrase: query.text,
          caseSensitive: query.match === "exact",
          maxResults: 200,
        });
        assert.ok(
          !details.truncatedByBytes && !details.truncatedByCount,
          `Truncated phrase: ${query.text}`,
        );
        queries.push(scoreQuery(query, details.hits));
      }
      return { file: doc.file, kind: doc.kind, pages, queries };
    }
    const groups = new Map<string, TruthQuery[]>();
    for (const query of doc.queries) {
      const key = `${query.match}:${!!query.fuzzy}`;
      const batch = groups.get(key);
      if (batch) batch.push(query);
      else groups.set(key, [query]);
    }
    const queries = [];
    for (const group of groups.values()) {
      const { match, fuzzy = false } = group[0];
      // 5.1 has no exact mode. A case-sensitive escaped regex is the closest supported request.
      const literalRegex = this.v5 && match === "exact";
      const input = group.map((q) =>
        literalRegex ? q.text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&") : q.text,
      );
      const response = await this.invoke<SearchResponse>("document_search", {
        ...common,
        queries: input,
        match: literalRegex ? "regex" : match,
        caseSensitive: match === "exact",
        fuzzy,
        ...(this.v5 ? { maxResults: 200 } : { limit: 200 }),
      });
      const [document] = response.details.documents;
      for (const [index, query] of group.entries()) {
        const hits = document.hits.filter((hit) => hit.query === index);
        assert.equal(
          hits.length,
          document.queries[index].total,
          `Truncated quality case: ${doc.file} / ${query.text}. Split the fixture.`,
        );
        queries.push(scoreQuery(query, hits));
      }
    }
    return { file: doc.file, kind: doc.kind, pages, queries };
  }

  /** One literal query in both versions, without pretending v4 has totals or a cache. */
  private async phraseSearch(phrase: string, maxPages?: number) {
    const input = { path: "register.pdf", ocr: "off", ...(maxPages ? { maxPages } : {}) };
    if (this.upstream) {
      const { details, text } = await this.invoke<PhraseResponse>("document_search", {
        ...input,
        phrase,
      });
      return { pages: details.hits.map((hit) => hit.pageNum), text, cached: null };
    }
    const { details, text } = await this.invoke<SearchResponse>("document_search", {
      ...input,
      queries: [phrase],
      match: "exact",
      caseSensitive: false,
    });
    const [doc] = details.documents;
    return { pages: doc.hits.map((hit) => hit.pageNum), text, cached: doc.cached };
  }

  async phraseWorkflow() {
    process.env.PI_DOCPARSER_CACHE_DIR = join(this.scratch, "workflow-cache");
    const first = await this.phraseSearch("NQ-1439");
    const whole = await this.phraseSearch("NQ-1439", 120);
    const acrossLines = await this.phraseSearch("Dispatch record 001\nRoute 001", 120);
    return {
      defaultSearch: first.text.replace(/^Resolved path: .*\n/m, ""),
      fullSearch: whole.text.replace(/^Resolved path: .*\n/m, ""),
      multilinePages: acrossLines.pages,
    };
  }

  async registerTrial(round: number, phraseOnly: boolean) {
    process.env.PI_DOCPARSER_CACHE_DIR = join(this.scratch, `timing-${round}`);
    // Two dispatches per page, plus inspections on pages 7, 101 and 120.
    const request = {
      path: "register.pdf",
      queries: ["dispatch", "inspection"],
      maxPages: 120,
      ocr: "off",
    };
    const sample = async (warm: boolean) => {
      const rss = join(this.scratch, `rss-${round}-${warm}`);
      process.env.DOCPARSER_BENCH_RSS = rss;
      const start = performance.now();
      let ms: number;
      if (phraseOnly) {
        const result = await this.phraseSearch("Inspection", 120);
        ms = performance.now() - start;
        assert.deepEqual(result.pages, [7, 101, 120]);
        assert.equal(result.cached, this.upstream ? null : warm);
      } else {
        const result = await this.invoke<SearchResponse>("document_search", request);
        ms = performance.now() - start;
        const [doc] = result.details.documents;
        assert.equal(doc.cached, warm, "Unexpected page-cache state in timed run");
        assert.equal(doc.totalPages, 120);
        assert.equal(doc.queries[0].total, 240);
        assert.deepEqual(doc.queries[1], { total: 3, pages: [7, 101, 120] });
      }
      return { ms, workerPeakMiB: Number(await readFile(rss, "utf8")) / 1024 };
    };
    const previous = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = [
      previous,
      `--import=${new URL("worker-memory.mjs", import.meta.url).href}`,
    ]
      .filter(Boolean)
      .join(" ");
    try {
      const cold = await sample(false);
      const warm = await sample(true);
      if (phraseOnly) return { cold, warm };

      const start = performance.now();
      const { details } = await this.invoke<SearchResponse>("document_search", {
        ...request,
        queries: ["dispatch", "inspectiom"],
        fuzzy: true,
        ...(this.v5 ? { maxResults: 1 } : { output: "summary" }),
      });
      const fuzzyMs = performance.now() - start;
      const [document] = details.documents;
      assert.equal(document.cached, true);
      assert.equal(document.queries[0].total, 240);
      assert.deepEqual(document.queries[1], { total: 3, pages: [7, 101, 120] });
      assert.equal(document.hits.length, this.v5 ? 1 : 0);

      const extract = async (format: "text" | "json") => {
        const begin = performance.now();
        const { details: artifact } = await this.invoke<{
          outputDir: string;
          outputPath: string;
          cached: boolean;
        }>("document_parse", {
          path: request.path,
          ocr: request.ocr,
          maxPages: request.maxPages,
          format,
          ...(format === "text" ? (this.v5 ? { targetPages: "30-60" } : { pages: "30-60" }) : {}),
        });
        const ms = performance.now() - begin;
        try {
          const content = await readFile(artifact.outputPath, "utf8");
          if (format === "text") {
            assert.deepEqual(
              Array.from(content.matchAll(/^--- page (\d+) ---$/gm), (m) => Number(m[1])),
              Array.from({ length: 31 }, (_, i) => i + 30),
            );
          } else {
            const parsed = JSON.parse(content);
            assert.equal(parsed.pages.length, 120);
            assert.match(parsed.pages[119].text, /NQ-1439/);
            assert.equal(
              parsed.text,
              parsed.pages.map((p: { text: string }) => p.text).join("\n\n"),
            );
          }
          return { ms, cached: artifact.cached };
        } finally {
          await rm(artifact.outputDir, { recursive: true, force: true });
        }
      };
      return {
        cold,
        warm,
        followup: { fuzzyMs, section: await extract("text"), json: await extract("json") },
      };
    } finally {
      if (previous === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = previous;
      delete process.env.DOCPARSER_BENCH_RSS;
    }
  }

  async workflow() {
    const request = { path: "register.pdf", queries: ["dispatch"], ocr: "off", maxPages: 120 };
    const search = async (options: Record<string, unknown>) =>
      this.invoke<SearchResponse>("document_search", { ...request, ...options });
    const limited = await search({ maxPages: 100 });
    assert.equal(limited.details.documents[0].queries[0].total, 200);
    if (!this.v5) assert.equal(limited.details.coverage, "partial");
    // A real search-to-read transition: the new request changes both the
    // selected pages and the output format, but no text needs extracting.
    const { details: section } = await this.invoke<{
      outputDir: string;
      outputPath: string;
      cached: boolean;
    }>("document_parse", {
      path: request.path,
      ocr: request.ocr,
      format: "text",
      ...(this.v5 ? { targetPages: "30-60" } : { pages: "30-60" }),
    });
    try {
      const text = await readFile(section.outputPath, "utf8");
      const numbers = Array.from(text.matchAll(/^--- page (\d+) ---$/gm), (match) =>
        Number(match[1]),
      );
      assert.deepEqual(
        numbers,
        Array.from({ length: 31 }, (_, i) => 30 + i),
      );
    } finally {
      await rm(section.outputDir, { recursive: true, force: true });
    }
    const normal = await search({});
    const summary = await search(this.v5 ? { maxResults: 1 } : { output: "summary" });
    const [doc] = summary.details.documents;
    assert.deepEqual(doc.queries, normal.details.documents[0].queries);
    assert.deepEqual(doc.queries[0], {
      total: 240,
      pages: Array.from({ length: 120 }, (_, i) => i + 1),
    });
    assert.equal(doc.hits.length, this.v5 ? 1 : 0);
    const seen = new Set<string>();
    let repeated = 0,
      tokens = 0,
      offset = 0;
    for (let i = 1; i <= 3; i++) {
      const result = await search(this.v5 ? { maxResults: i * 5 } : { limit: 5, offset });
      tokens += countTokens(result.text);
      for (const hit of result.details.documents[0].hits) {
        const key = `${hit.pageNum}:${hit.x}:${hit.y}`;
        if (seen.has(key)) repeated++;
        seen.add(key);
      }
      if (!this.v5) {
        assert.equal(result.details.nextOffset, i * 5);
        offset = result.details.nextOffset;
      }
    }
    assert.equal(seen.size, 15, "Continuation did not produce 15 distinct positions");
    let after200: number | null = null;
    if (!this.v5) {
      const bounds = await search({ limit: 200, offset: 200 });
      const tail = bounds.details.documents[0].hits;
      after200 = tail.length;
      assert.equal(tail.length, 40);
      assert.equal(tail[0].pageNum, 101);
      assert.equal(bounds.details.nextOffset, null);
    }
    const screenshot = await this.invoke<{
      outputDir: string;
      screenshots: { width: number; height: number; outputPath: string }[];
    }>("document_screenshot", { path: request.path, pages: "120", dpi: 144 });
    try {
      const image = await readFile(screenshot.details.screenshots[0].outputPath);
      assert.equal(image.toString("ascii", 1, 4), "PNG");
      assert.deepEqual([image.readUInt32BE(16), image.readUInt32BE(20)], [1224, 1584]);
    } finally {
      await rm(screenshot.details.outputDir, { recursive: true, force: true });
    }
    return {
      defaultTokens: countTokens(normal.text),
      summaryTokens: countTokens(summary.text),
      summaryExcerpts: doc.hits.length,
      sectionCached: section.cached,
      threeWindowsTokens: tokens,
      uniqueExcerpts: seen.size,
      repeatedExcerpts: repeated,
      after200,
    };
  }
}
