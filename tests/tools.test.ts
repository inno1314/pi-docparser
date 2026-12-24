import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
  NativeCancellationError,
  NativeCrashError,
  NativeTimeoutError,
  createNativeExecutor,
} from "../extensions/docparser/native-executor.ts";
import { searchPages } from "../extensions/docparser/search-match.mjs";
import { registerDocumentSearchTool } from "../extensions/docparser/search-tool.ts";
import { registerDocumentScreenshotTool } from "../extensions/docparser/screenshot-tool.ts";
import { registerDocumentParseTool } from "../extensions/docparser/tool.ts";
import type {
  NativeExecuteOptions,
  NativeExecutor,
  NativeJob,
  NativeParseJob,
  NativeParseResult,
  NativeScreenshotJob,
  NativeScreenshotResult,
  NativeSearchJob,
  NativeSearchResult,
} from "../extensions/docparser/types.ts";

type RegisteredTool = {
  name: string;
  prepareArguments: (args: unknown) => unknown;
  executionMode?: string;
  execute: (...args: any[]) => Promise<any>;
};

class FakeExecutor implements NativeExecutor {
  calls: Array<{ job: NativeJob; options?: NativeExecuteOptions }> = [];
  failure?: Error;
  screenshotFailure?: Error;
  /** One string per physical page. Exercise the real matcher and hit windows. */
  searchInputs = new Map<string, string[] | Error>();
  unknownTotal = false;
  screenshotFiles: Buffer[] = [Buffer.from("png")];
  waitForAbort = false;

  execute(job: NativeParseJob, options?: NativeExecuteOptions): Promise<NativeParseResult>;
  execute(job: NativeSearchJob, options?: NativeExecuteOptions): Promise<NativeSearchResult>;
  execute(
    job: NativeScreenshotJob,
    options?: NativeExecuteOptions,
  ): Promise<NativeScreenshotResult>;
  async execute(
    job: NativeJob,
    options?: NativeExecuteOptions,
  ): Promise<NativeParseResult | NativeSearchResult | NativeScreenshotResult> {
    this.calls.push({ job, options });
    if (this.waitForAbort) {
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) resolve();
        else options?.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new NativeCancellationError();
    }
    if (this.failure) throw this.failure;
    if (job.operation === "parse") {
      await writeFile(job.outputPath, `${"preview line\n".repeat(30)}${"x".repeat(3_000)}`);
      return {
        pageCount: 2,
        pageNumbers: [1, 2],
        emptyPages: [],
        totalPages: 2,
        outputBytes: (await readFile(job.outputPath)).byteLength,
        outputPath: job.outputPath,
        cached: false,
      };
    }
    if (job.operation === "search") {
      const text = this.searchInputs.get(basename(job.inputPath)) ?? ["sample"];
      if (text instanceof Error) throw text;
      const selected = job.config.targetPages?.split(",").map(Number);
      const pages = text
        .map((line, i) => ({
          pageNum: i + 1,
          width: 600,
          height: 800,
          textItems: [{ text: line, x: 0, y: 0, width: 500, height: 10 }],
        }))
        .filter((page) =>
          selected ? selected.includes(page.pageNum) : page.pageNum <= job.config.maxPages,
        );
      return {
        ...searchPages(pages, job.queries, job),
        pageCount: pages.length,
        pageNumbers: pages.map((page) => page.pageNum),
        totalPages: this.unknownTotal ? null : text.length,
        cached: false,
      };
    }
    if (this.screenshotFailure) throw this.screenshotFailure;
    await mkdir(job.outputDir, { recursive: true });
    const screenshots = [];
    let totalBytes = 0;
    for (let index = 0; index < job.pages.length; index += 1) {
      const data = this.screenshotFiles[index] ?? Buffer.from("png");
      const outputPath = join(job.outputDir, `page_${job.pages[index]}.png`);
      await writeFile(outputPath, data);
      totalBytes += data.byteLength;
      screenshots.push({
        pageNum: job.pages[index],
        width: 100,
        height: 100,
        outputPath,
        bytes: data.byteLength,
      });
    }
    return { screenshotDir: job.outputDir, screenshots, totalBytes };
  }

  async dispose(): Promise<void> {}
}

function captureTools(executor: NativeExecutor): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const pi = {
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI;
  registerDocumentParseTool(pi, executor);
  registerDocumentSearchTool(pi, executor);
  registerDocumentScreenshotTool(pi, executor);
  return tools;
}

function execute(tool: RegisteredTool, params: Record<string, unknown>, signal?: AbortSignal) {
  return tool.execute("call", params, signal, undefined, { cwd: process.cwd() });
}

async function waitForCalls(fake: FakeExecutor, count: number): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (fake.calls.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(fake.calls.length, count);
}

test("all tools use one injected executor, pass signals, and leave executionMode unset", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-shared-executor-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, "input.pdf");
  await writeFile(input, "%PDF-1.4\n");
  const fake = new FakeExecutor();
  const tools = captureTools(fake);
  const signal = new AbortController().signal;
  await execute(tools.get("document_parse")!, { path: input }, signal);
  await execute(tools.get("document_search")!, { path: input, queries: ["hello"] }, signal);
  await execute(tools.get("document_screenshot")!, { path: input }, signal);
  assert.deepEqual(
    fake.calls.map((call) => call.job.operation),
    ["parse", "search", "screenshot"],
  );
  assert.ok(fake.calls.every((call) => call.options?.signal === signal));
  assert.ok([...tools.values()].every((tool) => !("executionMode" in tool)));
});

test("concurrent cross-kind tool calls share the native executor's single FIFO", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-concurrent-executor-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, "input.pdf");
  const logPath = join(directory, "events.log");
  await writeFile(input, JSON.stringify({ logPath, logOperation: true, delay: 80 }));
  const executor = createNativeExecutor({
    workerUrl: new URL("./helpers/fake-native-worker.mjs", import.meta.url),
    timeoutMs: 5_000,
  });
  t.after(() => executor.dispose());
  const tools = captureTools(executor);

  const [parsed, searched, screenshots] = await Promise.all([
    execute(tools.get("document_parse")!, { path: input }),
    execute(tools.get("document_search")!, { path: input, queries: ["hello"] }),
    execute(tools.get("document_screenshot")!, { path: input }),
  ]);
  t.after(() => rm(parsed.details.outputDir, { recursive: true, force: true }));
  t.after(() => rm(screenshots.details.outputDir, { recursive: true, force: true }));
  assert.equal(searched.details.documents[0].hits.length, 0);
  const events = (await readFile(logPath, "utf8")).trim().split("\n");
  assert.deepEqual(
    events
      .filter((_, index) => index % 2 === 0)
      .map((event) => event.slice("start:".length))
      .sort(),
    ["parse", "screenshot", "search"],
  );
  for (let index = 0; index < events.length; index += 2) {
    assert.equal(events[index].replace("start:", ""), events[index + 1].replace("end:", ""));
  }
});

test("parse reads a bounded preview and isolates optional screenshot failure as a warning", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-parse-warning-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, "input.pdf");
  await writeFile(input, "%PDF-1.4\n");
  const fake = new FakeExecutor();
  fake.screenshotFailure = new NativeCrashError("segmentation fault");
  const result = await execute(captureTools(fake).get("document_parse")!, {
    path: input,
    screenshotPages: "1",
  });
  assert.equal(fake.calls.length, 2);
  assert.notEqual(fake.calls[0].job.stagingDir, fake.calls[1].job.stagingDir);
  assert.match(result.content[0].text, /Preview shortened\. Use read/);
  assert.equal(result.details.coverage, "complete");
  assert.match(result.content[0].text, /worker crashed/i);
  assert.equal(result.details.pageCount, 2);
  assert.equal(result.details.screenshotCount, 0);
  assert.equal(
    (await readFile(result.details.outputPath, "utf8")).startsWith("preview line"),
    true,
  );
});

test("optional screenshot cancellation keeps coverage and the saved text", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-optional-cancel-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "input.pdf");
  await writeFile(path, "fixture");
  const fake = new FakeExecutor();
  fake.screenshotFailure = new NativeCancellationError();
  const result = await execute(captureTools(fake).get("document_parse")!, {
    path,
    screenshotPages: "1",
  });
  t.after(() => rm(result.details.outputDir, { recursive: true, force: true }));
  assert.equal(result.details.coverage, "complete");
  assert.match(result.content[0].text, /cancelled/i);
  assert.match(await readFile(result.details.outputPath, "utf8"), /^preview line/);
});

test("protected requests fail before Pi can include the password in validation errors", () => {
  for (const tool of captureTools(new FakeExecutor()).values()) {
    const args = {
      path: "a.pdf",
      password: "secret-phrase",
      ...(tool.name === "document_search" ? { queries: ["alpha"] } : {}),
    };
    for (const invalid of [{ targetPages: "1" }, { dpi: 999 }]) {
      assert.throws(
        () => tool.prepareArguments({ ...args, ...invalid }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.doesNotMatch(error.message, /secret-phrase/);
          if ("targetPages" in invalid) assert.match(error.message, /Use pages/);
          return true;
        },
      );
    }
  }
});

test("search distinguishes omitted, selected, missing and unreadable pages from absence", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-coverage-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "input.pdf");
  await writeFile(path, "fixture");
  const fake = new FakeExecutor();
  fake.searchInputs.set("input.pdf", ["alpha alpha", "", "alpha", "beta"]);
  const tool = captureTools(fake).get("document_search")!;
  const search = (params: Record<string, unknown>) =>
    execute(tool, { path, queries: ["alpha", "beta"], ocr: "off", ...params });

  const partial = await search({ maxPages: 2 });
  assert.equal(partial.details.coverage, "partial");
  assert.match(partial.content[0].text, /no matches in searchable text/);
  assert.match(partial.content[0].text, /pages="3-4"/);
  assert.match(partial.content[0].text, /OCR was off/);
  assert.deepEqual(partial.details.documents[0].emptyPages, [2]);
  const selected = await search({ pages: "1,3", maxPages: 2, output: "summary" });
  assert.equal(selected.details.coverage, "complete");
  assert.deepEqual(selected.details.documents[0].queries[0], { total: 3, pages: [1, 3] });
  assert.match(selected.content[0].text, /3 matches on pp. 1, 3/);
  assert.doesNotMatch(selected.content[0].text, /⟦|Hits|offset=|truncated/);
  assert.equal(selected.details.nextOffset, undefined);
  assert.deepEqual(selected.details.documents[0].hits, []);
  assert.deepEqual(selected.details.documents[0].pages, []);
  const missing = await search({ pages: "3,8" });
  assert.deepEqual(missing.details.documents[0].missingPages, [8]);
  assert.equal(missing.details.coverage, "partial");
  const empty = await search({ pages: "2" });
  assert.match(empty.content[0].text, /Coverage: unavailable/);
  assert.doesNotMatch(empty.content[0].text, /no matches/i);
  fake.unknownTotal = true;
  assert.equal((await search({ maxPages: 1 })).details.coverage, "partial");
  assert.equal((await search({ pages: "1" })).details.coverage, "complete");
});

test("folder hits follow the same stream across queries, files and changed window sizes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-search-folder-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "sub"));
  for (const name of ["a.pdf", "sub/b.docx", "c.pdf", ".hidden.pdf", "~$lock.docx", "notes.txt"])
    await writeFile(join(directory, name), "fixture");
  const fake = new FakeExecutor();
  fake.searchInputs.set("a.pdf", ["alpha beta alpha", "alpha"]);
  fake.searchInputs.set("b.docx", ["alpha", "alpha"]);
  fake.searchInputs.set("c.pdf", new Error("LibreOffice is not installed"));
  const tool = captureTools(fake).get("document_search")!;
  const search = (params: Record<string, unknown>) =>
    execute(tool, { path: directory, queries: ["alpha", "beta"], ...params });
  const summary = await search({ output: "summary" });
  assert.deepEqual(summary.details.querySummaries, [
    { total: 5, documents: 2 },
    { total: 1, documents: 1 },
  ]);
  assert.equal(summary.details.coverage, "partial");
  assert.equal(summary.details.documents.length, 3);
  assert.match(summary.content[0].text, /Skipped .*c.pdf: LibreOffice/);
  assert.doesNotMatch(summary.content[0].text, /⟦|offset=|0 of /);
  const hits = (result: { content: { text: string }[] }) =>
    result.content[0].text.split("\n").filter((line) => /^\d+\. /.test(line));
  const all = await search({});
  assert.deepEqual(all.details.querySummaries, summary.details.querySummaries);
  assert.deepEqual(
    all.details.documents[0].hits.map((h: { ordinal: number }) => h.ordinal),
    [1, 2, 4, 6],
  );
  assert.deepEqual(
    all.details.documents[2].hits.map((h: { ordinal: number }) => h.ordinal),
    [3, 5],
  );
  const first = await search({ limit: 2 });
  const continuationCalls = fake.calls.length;
  const second = await search({ offset: first.details.nextOffset, limit: 3 });
  assert.equal(
    fake.calls.length - continuationCalls,
    3,
    "a bounded continuation should not reopen documents",
  );
  const third = await search({ offset: second.details.nextOffset, limit: 1 });
  assert.deepEqual([...hits(first), ...hits(second), ...hits(third)], hits(all));
  assert.equal(third.details.nextOffset, null);
  assert.match((await search({ offset: 6 })).content[0].text, /No more hits/);
  fake.failure = new Error("permission denied");
  await assert.rejects(
    search({ output: "summary" }),
    /Coverage: unavailable[\s\S]+permission denied/,
  );
});

test("folder coverage counts selected pages and preserves the original folder for a continuation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tools-folder-scope-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, process.platform === "win32" ? "docs" : "docs ");
  await mkdir(cwd);
  const fake = new FakeExecutor();
  for (const name of ["a.pdf", "b.pdf"]) {
    await writeFile(join(cwd, name), "fixture");
    fake.searchInputs.set(name, ["alpha", "beta", "alpha"]);
  }
  const tool = captureTools(fake).get("document_search")!;
  const request = { path: ".", queries: ["alpha"], pages: "1,3", offset: 1, limit: 2 };
  const page = await tool.execute("call", request, undefined, undefined, { cwd });
  assert.match(page.content[0].text, /complete .*4\/4 selected/);
  assert.equal(page.details.returned, 2);
  fake.searchInputs.set("b.pdf", ["alpha"]);
  const partial = await tool.execute("call", request, undefined, undefined, { cwd });
  assert.match(partial.content[0].text, /partial .*3\/4 selected/);

  // Crossing the native hit limit uses a count pass and a bounded reread.
  for (const name of ["a.pdf", "b.pdf"])
    fake.searchInputs.set(name, ["alpha ".repeat(120), "beta", "alpha"]);
  const deep = { ...request, offset: 199, limit: 3 };
  const boundary = await tool.execute("call", { ...deep, limit: 1 }, undefined, undefined, { cwd });
  const resumed = await tool.execute("call", deep, undefined, undefined, { cwd });
  assert.equal(resumed.details.nextOffset, 202);
  assert.deepEqual(resumed.details.documents[1].hits[0], boundary.details.documents[1].hits[0]);
  assert.equal(resumed.details.documents[0].hits[0].ordinal, 201);
  assert.equal(resumed.details.documents[1].hits[1].ordinal, 202);
  await assert.rejects(
    tool.execute(
      "call",
      deep,
      undefined,
      (update: { content: { text: string }[] }) => {
        if (update.content[0].text.startsWith("Reading excerpts")) fake.unknownTotal = true;
      },
      { cwd },
    ),
    /Restart with offset=0/,
  );
});

test("a partial search provides a usable continuation even above the default budget", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-continuation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "book.pdf");
  await writeFile(path, "fixture");
  const fake = new FakeExecutor();
  fake.searchInputs.set(
    "book.pdf",
    Array.from({ length: 650 }, (_, i) => (i % 2 === 0 ? "a" : "b")),
  );
  const result = await execute(captureTools(fake).get("document_search")!, {
    path,
    queries: ["a"],
    maxPages: 300,
    output: "summary",
  });
  assert.equal(result.details.listsTruncated, true);
  assert.match(result.content[0].text, /90 more ranges/);
  assert.match(result.content[0].text, /pages="301-600" and maxPages=300/);
  assert.equal(result.details.documents[0].queries[0].pages.at(-1), 299);
});

test("a byte-limited search continues from the first unseen whole excerpt", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-search-bounds-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "input.pdf");
  await writeFile(path, "fixture");
  const fake = new FakeExecutor();
  fake.searchInputs.set(
    "input.pdf",
    Array.from({ length: 200 }, () => `${"слово ".repeat(20)}ключ ${"слово ".repeat(20)}`),
  );
  const tool = captureTools(fake).get("document_search")!;
  const params = { path, queries: ["ключ"], limit: 200, maxPages: 200 };
  const page = await execute(tool, params);
  const count = page.details.returned;
  assert.ok(count > 0 && count < 200);
  assert.equal(page.details.nextOffset, count);
  assert.equal(page.details.outputTruncated, true);
  assert.equal(page.details.coverage, "complete");
  assert.equal(page.details.documents[0].hits.length, count);
  assert.equal(page.content[0].text.match(/⟦ключ⟧/gu)?.length, count);
  assert.ok(Buffer.byteLength(page.content[0].text) < 52 * 1024);
  const next = await execute(tool, { ...params, offset: count });
  assert.equal(next.details.documents[0].hits[0].pageNum, count + 1);
});

test("exact preserves punctuation, case, and the original control characters in details", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-exact-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "input.pdf");
  await writeFile(path, "fixture");
  const fake = new FakeExecutor();
  fake.searchInputs.set("input.pdf", ["ab-123 AB123 AB-123\tC++"]);
  const tool = captureTools(fake).get("document_search")!;
  const result = await execute(tool, { path, match: "exact", queries: ["AB-123", "AB-123\tC++"] });
  assert.deepEqual(result.details.querySummaries, [
    { total: 1, documents: 1 },
    { total: 1, documents: 1 },
  ]);
  assert.match(result.content[0].text, /⟦AB-123\\tC\+\+⟧/);
  assert.equal(result.details.documents[0].hits[1].text, "AB-123\tC++");
});

test("invalid search requests give corrective errors before native work", async () => {
  const fake = new FakeExecutor();
  const tools = captureTools(fake);
  const tool = tools.get("document_search")!;
  const search = (args: Record<string, unknown>) =>
    execute(tool, { path: "assets/diagnostic.pdf", queries: ["alpha"], ...args });
  await assert.rejects(search({ output: "summary", offset: 0 }), /summary.*offset/);
  await assert.rejects(search({ output: "summary", limit: 1 }), /summary.*limit/);
  await assert.rejects(search({ match: "exact", fuzzy: true }), /glob/);
  for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(search({ offset }), /offset/);
  for (const limit of [0, 201, 1.5]) await assert.rejects(search({ limit }), /limit/);
  await assert.rejects(search({ maxResults: 1 }), /maxResults.*limit/);
  for (const name of ["document_search", "document_parse"]) {
    await assert.rejects(
      execute(tools.get(name)!, { path: "assets/diagnostic.pdf", targetPages: "1" }),
      /targetPages.*pages/,
    );
  }
  assert.equal(fake.calls.length, 0);
});

test("screenshots inline only small PNGs and retain paths plus warnings for omitted files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-screenshot-bounds-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, "input.pdf");
  await writeFile(input, "%PDF-1.4\n");
  const fake = new FakeExecutor();
  fake.screenshotFiles = [Buffer.alloc(3 * 1024 * 1024 + 1), Buffer.from("small")];
  const result = await execute(captureTools(fake).get("document_screenshot")!, {
    path: input,
    pages: "1,2",
  });
  assert.equal(result.content.filter((item: { type: string }) => item.type === "image").length, 1);
  assert.equal(result.details.screenshots.length, 2);
  assert.equal(result.details.warnings.length, 1);
  assert.deepEqual(
    result.details.screenshots.map((shot: { inlineIndex: number | null }) => shot.inlineIndex),
    [null, 1],
  );
  assert.match(result.content[0].text, /p\.1 .*saved only.*page_1\.png/);
  assert.match(result.content[0].text, /p\.2 .*inline image 1.*page_2\.png/);
});

test("active cancellation stays classified and removes the failed parse temp directory", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-active-cancellation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, "input.pdf");
  await writeFile(input, "%PDF-1.4\n");
  const fake = new FakeExecutor();
  fake.waitForAbort = true;
  const controller = new AbortController();
  const pending = execute(
    captureTools(fake).get("document_parse")!,
    { path: input },
    controller.signal,
  );
  await waitForCalls(fake, 1);
  const outputDir = dirname((fake.calls[0].job as NativeParseJob).outputPath);
  controller.abort();
  await assert.rejects(pending, /cancelled/i);
  await assert.rejects(stat(outputDir), /ENOENT/);
});

test("failed screenshot execution removes its tool-owned temp directory", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-failed-cleanup-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, "input.pdf");
  await writeFile(input, "%PDF-1.4\n");
  const fake = new FakeExecutor();
  fake.screenshotFailure = new NativeCrashError("fake crash");
  await assert.rejects(
    execute(captureTools(fake).get("document_screenshot")!, { path: input }),
    /worker crashed/i,
  );
  const screenshotJob = fake.calls[0].job as NativeScreenshotJob;
  await assert.rejects(stat(dirname(screenshotJob.outputDir)), /ENOENT/);
});

test("pre-start cancellation is stable and native timeout/crash categories remain distinct", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "tools-error-categories-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, "input.pdf");
  await writeFile(input, "%PDF-1.4\n");
  const controller = new AbortController();
  controller.abort();
  const cancelled = await execute(
    captureTools(new FakeExecutor()).get("document_parse")!,
    { path: input },
    controller.signal,
  );
  assert.match(cancelled.content[0].text, /cancelled before it started/);

  const timeout = new FakeExecutor();
  timeout.failure = new NativeTimeoutError(10);
  await assert.rejects(
    execute(captureTools(timeout).get("document_search")!, { path: input, queries: ["x"] }),
    /timed out/i,
  );
  const crash = new FakeExecutor();
  crash.failure = new NativeCrashError("signal SIGSEGV");
  await assert.rejects(
    execute(captureTools(crash).get("document_screenshot")!, { path: input }),
    /worker crashed/i,
  );
});
