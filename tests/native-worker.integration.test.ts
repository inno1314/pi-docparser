import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test, { after, type TestContext } from "node:test";
import { LiteParse } from "@llamaindex/liteparse";

import {
  SCREENSHOT_FILE_MAX_BYTES,
  SCREENSHOT_JOB_MAX_BYTES,
} from "../extensions/docparser/constants.ts";
import {
  NativeOperationError,
  NativeProtocolError,
  createNativeExecutor,
} from "../extensions/docparser/native-executor.ts";
import {
  PROTOCOL_VERSION,
  ProtocolValidationError,
  validateWorkerRequest,
  validateWorkerResponse,
} from "../extensions/docparser/native-protocol.mjs";
import { openPageCache } from "../extensions/docparser/page-cache.mjs";
import type { LiteParseToolConfig, NativeSearchJob } from "../extensions/docparser/types.ts";

const fixture = resolve("assets/diagnostic.pdf");
const config: LiteParseToolConfig = {
  outputFormat: "json",
  ocrEnabled: false,
  ocrEngine: "auto",
  numWorkers: 1,
  maxPages: 1,
  dpi: 72,
  preserveVerySmallText: false,
  quiet: true,
};

// Keep page-cache entries out of the user's cache and make cache hits deterministic.
const cacheDirectory = await mkdtemp(join(tmpdir(), "native-worker-page-cache-"));
process.env.PI_DOCPARSER_CACHE_DIR = cacheDirectory;
after(() => rm(cacheDirectory, { recursive: true, force: true }));

const searchDefaults = { match: "glob", caseSensitive: false, fuzzy: false } as const;

async function installFakeLiteParse(t: TestContext, directory: string): Promise<void> {
  const fakeModulePath = join(directory, "fake-liteparse.mjs");
  const loaderPath = join(directory, "loader.mjs");
  const registerPath = join(directory, "register.mjs");
  await writeFile(
    fakeModulePath,
    `import { appendFile, readFile } from "node:fs/promises";
export class LiteParse {
  constructor(config) { this.config = config; }
  async parse(inputPath) {
    const control = JSON.parse(await readFile(inputPath, "utf8"));
    if (control.pages) {
      const selection = this.config.targetPages?.split(",").map(Number)
        ?? Array.from({length:this.config.maxPages},(_,i)=>i+1);
      const pages = selection.filter(n=>n<=control.pages.length).map(pageNum=>{
        const text = control.pages[pageNum-1];
        const textItems = text ? [{text,x:pageNum,y:10,width:100,height:10,
          ...(this.config.ocrEnabled ? {confidence:0.91}: {})}] : [];
        return {pageNum,text,textItems,width:500,height:600};
      });
      if (control.parseLog) await appendFile(control.parseLog,JSON.stringify({
        selection,ocr:this.config.ocrEnabled,probe:!this.config.emitWordBoxes,
      })+"\\n");
      return {pages,totalPages:control.failCount ? null : control.pages.length,text:pages.map(page=>page.text).join("\\n\\n")};
    }
    if (control.parseLog) await appendFile(control.parseLog, "parse\\n");
    if (control.rejectPassword)
      throw new Error("Incorrect password: " + this.config.password + " " + JSON.stringify(this.config.password));
    const textItems = control.searchItems ?? [];
    const text = textItems.map((item) => item.text).join(" ");
    return {
      text,totalPages:1,
      pages: [{ pageNum: 1, width: 1, height: 1, text, textItems }],
    };
  }
  async screenshot(inputPath, pages) {
    const control = JSON.parse(await readFile(inputPath, "utf8"));
    if (control.rejectPassword)
      throw new Error("Incorrect password: " + this.config.password + " " + JSON.stringify(this.config.password));
    if (control.invocationLog) await appendFile(control.invocationLog, JSON.stringify(pages) + "\\n");
    const pageNum = pages[0];
    const bytes = control.screenshotSizes[String(pageNum)];
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    return [{
      pageNum,
      width: 1,
      height: 1,
      imageBuffer: Buffer.concat([signature, Buffer.alloc(bytes - signature.byteLength)]),
    }];
  }
}
`,
  );
  await writeFile(
    loaderPath,
    `const fakeUrl = new URL("./fake-liteparse.mjs", import.meta.url).href;
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@llamaindex/liteparse") return { url: fakeUrl, shortCircuit: true };
  return nextResolve(specifier, context);
}
`,
  );
  await writeFile(
    registerPath,
    `import { register } from "node:module";
register(new URL("./loader.mjs", import.meta.url), import.meta.url);
`,
  );
  const previousNodeOptions = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = [previousNodeOptions, `--import=${pathToFileURL(registerPath).href}`]
    .filter(Boolean)
    .join(" ");
  t.after(() => {
    if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previousNodeOptions;
  });
}

/** `line` places each item on its own row; same-row items with touching boxes are one word. */
function textItem(text: string, line = 0) {
  return { text, x: 0, y: line * 2, width: 1, height: 1 };
}

test("real worker parses, searches, and screenshots a minimal PDF through bounded artifacts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-worker-integration-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());

  const outputPath = join(directory, "parsed.json");
  const parsed = await executor.execute({
    operation: "parse",
    inputPath: fixture,
    stagingDir: join(directory, ".parse-job"),
    outputPath,
    config,
  });
  assert.equal(parsed.pageCount, 1);
  assert.deepEqual(parsed.pageNumbers, [1]);
  assert.deepEqual(parsed.emptyPages, []);
  assert.equal(parsed.totalPages, 1);
  assert.equal(parsed.outputPath, outputPath);
  assert.equal((await stat(outputPath)).size, parsed.outputBytes);
  const output = JSON.parse(await readFile(outputPath, "utf8"));
  assert.deepEqual(Object.keys(output), ["pages", "text"]);
  assert.equal(output.text, "Hello Pi");
  assert.deepEqual(Object.keys(output.pages[0]), [
    "pageNum",
    "width",
    "height",
    "text",
    "textItems",
  ]);
  assert.equal("markdown" in output.pages[0], false);

  const searched = await executor.execute({
    operation: "search",
    inputPath: fixture,
    stagingDir: join(directory, ".search-job"),
    queries: ["Hello"],
    ...searchDefaults,
    window: { offset: 0, limit: 10 },
    config,
  });
  assert.equal(searched.hits.length, 1);
  const [hit] = searched.hits;
  assert.deepEqual([hit.pageNum, hit.text, hit.source, hit.after], [1, "Hello", "text", " Pi"]);
  // Word boxes narrow the hit to "Hello" inside the "Hello Pi" text item.
  const item = output.pages[0].textItems.find((entry: { text: string }) =>
    entry.text.includes("Hello"),
  );
  assert.ok(hit.width > 0 && hit.width < item.width);
  assert.equal(hit.approximate, undefined);
  assert.deepEqual(searched.queries, [{ total: 1, pages: [1] }]);
  assert.deepEqual(searched.pageNumbers, [1]);

  const screenshotDir = join(directory, "screenshots");
  const screenshots = await executor.execute({
    operation: "screenshot",
    inputPath: fixture,
    stagingDir: join(directory, ".screenshot-job"),
    outputDir: screenshotDir,
    pages: [1],
    dpi: 72,
  });
  assert.equal(screenshots.screenshots.length, 1);
  assert.equal(screenshots.screenshots[0].outputPath, join(screenshotDir, "page_1.png"));
  assert.equal((await stat(screenshots.screenshots[0].outputPath)).size, screenshots.totalBytes);
  assert.deepEqual(
    (await readFile(screenshots.screenshots[0].outputPath)).subarray(0, 8),
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  );
});

test("column order agrees across native PDF search, JSON and a text-only cache hit", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-columns-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const inputPath = resolve("benchmarks/corpus/pdf/columns-shift-guide.pdf");
  const queries = [
    "west latch after the first delivery",
    "west latch Вечерний обход",
    "биркой и оставляет",
    "почтой Route card W7",
  ];
  const search = await executor.execute({
    operation: "search",
    inputPath,
    config,
    stagingDir: join(directory, ".search"),
    ...searchDefaults,
    queries,
    window: { offset: 0, limit: 8 },
  });
  assert.deepEqual(
    search.queries.map((q) => q.total),
    [1, 0, 1, 1],
  );
  assert.ok(search.hits[0].rects?.every((box) => box.x + box.width < 300));
  assert.ok(search.hits[1].rects?.every((box) => box.x > 300));
  const outputPath = join(directory, "ordered.json");
  const saved = await executor.execute({
    operation: "parse",
    inputPath,
    outputPath,
    config,
    stagingDir: join(directory, ".json"),
  });
  assert.equal(saved.cached, true);
  const data = JSON.parse(await readFile(outputPath, "utf8"));
  assert.equal(data.text, data.pages[0].text);
  const expected =
    /^West gate shift guide\s+Morning latch\s+The morning keeper[\s\S]+that card\.\s+Вечерний обход\s+Вечерний обход начинают[\s\S]+почтой\.\s+Route card W7$/u;
  assert.match(data.text, expected);
  assert.match(data.pages[0].textItems.map((i: { text: string }) => i.text).join(" "), expected);
  const path = join(directory, "ordered.txt");
  const text = await executor.execute({
    operation: "parse",
    inputPath,
    outputPath: path,
    config: { ...config, outputFormat: "text" },
    stagingDir: join(directory, ".text"),
  });
  assert.equal(text.cached, true);
  assert.equal(await readFile(path, "utf8"), `--- page 1 ---\n${data.text}`);
});

test("literal PDF punctuation survives extraction, exact search and cached table rows", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-symbols-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const path = resolve("benchmarks/corpus/pdf/identifier-notes.pdf");
  const queries = ["QUAY-52", "QUAY‑52", "QUAY–52", "QUAY—52", "QUAY−52"];
  const result = await executor.execute({
    operation: "search",
    inputPath: path,
    config,
    stagingDir: join(directory, ".literal"),
    queries,
    ...searchDefaults,
    match: "exact",
    caseSensitive: true,
    window: { offset: 0, limit: 6 },
  });
  assert.deepEqual(
    result.queries.map((q) => q.total),
    [1, 1, 1, 1, 1],
  );
  assert.deepEqual(
    result.hits.map((hit) => hit.text),
    queries,
  );
  const folded = await executor.execute({
    operation: "search",
    inputPath: path,
    config,
    stagingDir: join(directory, ".folded"),
    queries: ["QUAY-52"],
    ...searchDefaults,
    match: "substring",
  });
  assert.equal(folded.cached, true);
  assert.equal(folded.queries[0].total, 5);
  const inputPath = resolve("benchmarks/corpus/pdf/table-pump-readings.pdf");
  const outputPath = join(directory, "table.txt");
  await executor.execute({
    operation: "parse",
    inputPath,
    outputPath,
    stagingDir: join(directory, ".table"),
    config: { ...config, outputFormat: "text" },
  });
  assert.match(await readFile(outputPath, "utf8"), /A21\s+96\.0\s+96\.5\s+−0\.5\s+B07\s+112\.5/u);
  const table = await executor.execute({
    operation: "search",
    inputPath,
    config,
    stagingDir: join(directory, ".query"),
    ...searchDefaults,
    match: "regex",
    queries: [String.raw`A21\s+96\.0\s+96\.5\s+−0\.5`, String.raw`(?<![\d.])-0\.5`],
  });
  assert.equal(table.cached, true);
  assert.deepEqual(
    table.queries.map((q) => q.total),
    [1, 0],
  );
});

test("real worker reports actual pages, gaps and empty pages in a selection", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-worker-page-count-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pageCount = 5;
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", ""];
  const kids: string[] = [];
  for (let page = 1; page <= pageCount; page += 1) {
    const pageObject = objects.length + 1;
    const draw = page === 3 ? "\n" : `BT /F1 24 Tf 72 700 Td (Page ${page}) Tj ET\n`;
    kids.push(`${pageObject} 0 R`);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${pageObject + 2} 0 R >> >> /Contents ${pageObject + 1} 0 R >>`,
      `<< /Length ${draw.length} >>\nstream\n${draw}endstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    );
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pageCount} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  const inputPath = join(directory, "five-pages.pdf");
  await writeFile(inputPath, pdf, "latin1");

  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const search = (stagingName: string, pageConfig: Partial<LiteParseToolConfig>) =>
    executor.execute({
      operation: "search",
      inputPath,
      stagingDir: join(directory, stagingName),
      queries: ["page"],
      ...searchDefaults,
      config: { ...config, maxPages: 2, ...pageConfig },
    });
  const firstPages = await search(".first", {});
  assert.equal(firstPages.totalPages, 5);
  assert.deepEqual(firstPages.pageNumbers, [1, 2]);
  const selection = { maxPages: 4, targetPages: "1,3,5,8" };
  const selected = await search(".selected", selection);
  assert.equal(selected.totalPages, 5);
  assert.equal(selected.cached, false);
  assert.deepEqual(selected.pageNumbers, [1, 3, 5]);
  assert.deepEqual(selected.emptyPages, [3]);
  assert.deepEqual(selected.queries, [{ total: 2, pages: [1, 5] }]);
  assert.deepEqual(selected.hits, []);
  assert.deepEqual(selected.pages, []);

  const outputPath = join(directory, "selected.txt");
  const parsed = await executor.execute({
    operation: "parse",
    inputPath,
    stagingDir: join(directory, ".parse-selected"),
    outputPath,
    config: { ...config, ...selection, outputFormat: "text" },
  });
  assert.equal(parsed.cached, true);
  assert.deepEqual(parsed.pageNumbers, [1, 3, 5]);
  assert.deepEqual(parsed.emptyPages, [3]);
  assert.deepEqual((await readFile(outputPath, "utf8")).match(/^--- page \d+ ---$/gm), [
    "--- page 1 ---",
    "--- page 3 ---",
    "--- page 5 ---",
  ]);

  const all = await search(".all", { maxPages: 10 });
  assert.deepEqual([all.pageCount, all.totalPages, all.queries[0].total], [5, 5, 4]);
  assert.equal(all.cached, false);
  assert.deepEqual(all.pageNumbers, [1, 2, 3, 4, 5]);
  assert.deepEqual(all.emptyPages, [3]);
  const pastEnd = await search(".absent", { targetPages: "8" });
  assert.equal(pastEnd.cached, true);
  assert.equal(pastEnd.totalPages, 5);
  assert.deepEqual(pastEnd.pageNumbers, []);
});

test(
  "real worker uses Apple Vision OCR for a rasterized text page",
  { skip: process.platform !== "darwin" ? "Apple Vision is macOS-only" : false },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "native-worker-vision-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const rasterizer = new LiteParse({ dpi: 150, quiet: true });
    const [screenshot] = await rasterizer.screenshot(fixture, [1]);
    const imagePath = join(directory, "hello-pi.png");
    await writeFile(imagePath, screenshot.imageBuffer);

    const executor = createNativeExecutor({ timeoutMs: 30_000 });
    t.after(() => executor.dispose());
    const outputPath = join(directory, "vision.json");
    await executor.execute({
      operation: "parse",
      inputPath: imagePath,
      stagingDir: join(directory, ".vision-job"),
      outputPath,
      config: {
        ...config,
        ocrEnabled: true,
        ocrEngine: "vision",
        dpi: 150,
      },
    });

    const output = JSON.parse(await readFile(outputPath, "utf8"));
    assert.match(output.text, /Hello\s+Pi/i);
    assert.ok(output.pages[0].textItems.length > 0);
    assert.ok(output.pages[0].textItems.every((item: { confidence?: number }) => item.confidence));
  },
);

test(
  "Vision adds scanned text without replacing or duplicating a selectable footer",
  { skip: process.platform !== "darwin" ? "Apple Vision is macOS-only" : false },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "native-worker-mixed-scan-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const [page] = await new LiteParse({ dpi: 150, quiet: true }).screenshot(fixture, [1]);
    const png = join(directory, "scan.png");
    const jpg = join(directory, "scan.jpg");
    await writeFile(png, page.imageBuffer);
    execFileSync("/usr/bin/sips", ["-s", "format", "jpeg", png, "--out", jpg]);
    const raster = (await readFile(jpg)).toString("latin1");
    const draw = "q 612 0 0 792 0 0 cm /Scan Do Q\nBT /F1 14 Tf 36 36 Td (Footer 7) Tj ET\n";
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Scan 4 0 R >> /Font << /F1 6 0 R >> >> /Contents 5 0 R >>",
      `<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${raster.length} >>\nstream\n${raster}\nendstream`,
      `<< /Length ${draw.length} >>\nstream\n${draw}endstream`,
      "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets = objects.map((body, index) => {
      const offset = pdf.length;
      pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
      return String(offset).padStart(10, "0") + " 00000 n \n";
    });
    const xref = pdf.length;
    pdf += `xref\n0 7\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    const inputPath = join(directory, "mixed.pdf");
    await writeFile(inputPath, pdf, "latin1");

    const executor = createNativeExecutor({ timeoutMs: 30_000 });
    t.after(() => executor.dispose());
    const visionConfig = { ...config, ocrEnabled: true, ocrEngine: "vision" as const, dpi: 150 };
    const outputPath = join(directory, "mixed.json");
    await executor.execute({
      operation: "parse",
      inputPath,
      stagingDir: join(directory, ".vision-job"),
      outputPath,
      config: visionConfig,
    });
    const output = JSON.parse(await readFile(outputPath, "utf8"));
    assert.match(output.text, /Hello\s+Pi[\s\S]*Footer\s+7/i);
    assert.equal(output.pages[0].text, output.text);
    assert.match(output.pages[0].textItems.at(-1).text, /Footer\s+7/i);
    assert.equal(output.text.match(/Footer\s+7/gi)?.length, 1);
    const footer = output.pages[0].textItems.filter((item: { text: string }) =>
      /Footer\s+7/i.test(item.text),
    );
    assert.equal(footer.length, 1);
    assert.equal(footer[0].confidence, undefined);

    const textPath = join(directory, "mixed.txt");
    const plain = await executor.execute({
      operation: "parse",
      inputPath,
      config: { ...visionConfig, outputFormat: "text" },
      stagingDir: join(directory, ".cached-text"),
      outputPath: textPath,
    });
    assert.equal(plain.cached, true);
    assert.equal(await readFile(textPath, "utf8"), `--- page 1 ---\n${output.text}`);
    const searched = await executor.execute({
      operation: "search",
      inputPath,
      stagingDir: join(directory, ".vision-search"),
      queries: ["Hello Pi", "Footer 7"],
      ...searchDefaults,
      window: { offset: 0, limit: 5 },
      config: { ...visionConfig, targetPages: "1", maxPages: 100 },
    });
    assert.equal(searched.cached, true);
    const [bodyHit, footerHit] = searched.hits;
    assert.equal(bodyHit.source, "ocr");
    assert.equal(footerHit.source, "text");
    assert.ok(bodyHit.y < footerHit.y);
    assert.match(footerHit.before, /Hello\s+Pi/i);
  },
);

test("worker enforces search and screenshot result boundaries with fake LiteParse", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-worker-boundaries-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await installFakeLiteParse(t, directory);
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());

  const bytesInput = join(directory, "search-bytes.json");
  await writeFile(bytesInput, JSON.stringify({ searchItems: [textItem("x".repeat(1024 * 1024))] }));
  const bytesResult = await executor.execute({
    operation: "search",
    inputPath: bytesInput,
    stagingDir: join(directory, ".search-bytes"),
    queries: ["x*"],
    ...searchDefaults,
    window: { offset: 0, limit: 2 },
    config,
  });
  assert.equal(bytesResult.hits.length, 1);
  assert.equal(bytesResult.hits[0].text.length, 201);

  const invocationLog = join(directory, "screenshot-invocations.log");
  const screenshotInput = join(directory, "screenshots.json");
  await writeFile(
    screenshotInput,
    JSON.stringify({ invocationLog, screenshotSizes: { 1: 8, 2: 8 } }),
  );
  const screenshotResult = await executor.execute({
    operation: "screenshot",
    inputPath: screenshotInput,
    stagingDir: join(directory, ".screenshots"),
    outputDir: join(directory, "screenshots"),
    pages: [1, 2],
    dpi: 72,
  });
  assert.equal(screenshotResult.screenshots.length, 2);
  assert.deepEqual(
    (await readFile(invocationLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [[1], [2]],
  );

  const oversizedInput = join(directory, "screenshot-oversized.json");
  await writeFile(
    oversizedInput,
    JSON.stringify({ screenshotSizes: { 1: SCREENSHOT_FILE_MAX_BYTES + 1 } }),
  );
  const oversizedStaging = join(directory, ".screenshot-oversized");
  const oversizedOutput = join(directory, "screenshot-oversized");
  await assert.rejects(
    executor.execute({
      operation: "screenshot",
      inputPath: oversizedInput,
      stagingDir: oversizedStaging,
      outputDir: oversizedOutput,
      pages: [1],
      dpi: 72,
    }),
    /file limit/,
  );
  await assert.rejects(stat(oversizedStaging), /ENOENT/);
  await assert.rejects(stat(oversizedOutput), /ENOENT/);

  const aggregateInput = join(directory, "screenshot-aggregate.json");
  const perPageBytes = Math.floor(SCREENSHOT_JOB_MAX_BYTES / 3) + 1;
  await writeFile(
    aggregateInput,
    JSON.stringify({ screenshotSizes: { 1: perPageBytes, 2: perPageBytes, 3: perPageBytes } }),
  );
  const aggregateStaging = join(directory, ".screenshot-aggregate");
  const aggregateOutput = join(directory, "screenshot-aggregate");
  await assert.rejects(
    executor.execute({
      operation: "screenshot",
      inputPath: aggregateInput,
      stagingDir: aggregateStaging,
      outputDir: aggregateOutput,
      pages: [1, 2, 3],
      dpi: 72,
    }),
    /aggregate limit/,
  );
  await assert.rejects(stat(aggregateStaging), /ENOENT/);
  await assert.rejects(stat(aggregateOutput), /ENOENT/);
});

test("worker recovers text before writing artifacts and searching", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-worker-encoding-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await installFakeLiteParse(t, directory);
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());

  const inputPath = join(directory, "mojibake.json");
  const encoded = "Çàäà÷è ïî êðèïòîãðàôèè créé";
  const expected = "Задачи по криптографии créé";
  await writeFile(inputPath, JSON.stringify({ searchItems: [textItem(encoded)] }));
  const outputPath = join(directory, "parsed.json");
  await executor.execute({
    operation: "parse",
    inputPath,
    stagingDir: join(directory, ".parse"),
    outputPath,
    config,
  });
  const parsed = JSON.parse(await readFile(outputPath, "utf8"));
  assert.equal(parsed.text, expected);
  assert.equal(parsed.pages[0].textItems[0].text, expected);

  const searched = await executor.execute({
    operation: "search",
    inputPath,
    stagingDir: join(directory, ".search"),
    queries: ["Задачи"],
    ...searchDefaults,
    window: { offset: 0, limit: 10 },
    config,
  });
  assert.equal(searched.hits.length, 1);
  assert.equal(`${searched.hits[0].text}${searched.hits[0].after}`, expected);
});

test("parse and search share cached page text until the document changes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-worker-page-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await installFakeLiteParse(t, directory);
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());

  const parseLog = join(directory, "parse.log");
  const inputPath = join(directory, "document.json");
  const search = (queries: string[], stagingName: string, password?: string) =>
    executor.execute({
      operation: "search",
      inputPath,
      stagingDir: join(directory, stagingName),
      queries,
      ...searchDefaults,
      window: { offset: 0, limit: 10 },
      config: { ...config, password },
    });
  await writeFile(inputPath, JSON.stringify({ parseLog, searchItems: [textItem("alpha beta")] }));
  const outputPath = join(directory, "parsed.txt");
  const parsed = await executor.execute({
    operation: "parse",
    inputPath,
    stagingDir: join(directory, ".parse"),
    outputPath,
    config: { ...config, outputFormat: "text" },
  });
  assert.equal(parsed.cached, false);
  assert.equal(await readFile(outputPath, "utf8"), "--- page 1 ---\nalpha beta");
  const first = await search(["alpha"], ".first");
  const second = await search(["beta"], ".second");
  assert.deepEqual([first.cached, second.cached, second.hits[0]?.text], [true, true, "beta"]);

  await writeFile(
    inputPath,
    JSON.stringify({ parseLog, searchItems: [textItem("gamma changed text")] }),
  );
  const changed = await search(["gamma"], ".changed");
  assert.deepEqual([changed.cached, changed.hits[0]?.text], [false, "gamma"]);

  const protectedSearch = await search(["gamma"], ".protected-1", "secret");
  const protectedAgain = await search(["gamma"], ".protected-2", "secret");
  const emptyPassword = await search(["gamma"], ".protected-empty", "");
  assert.deepEqual(
    [protectedSearch.cached, protectedAgain.cached, emptyPassword.cached],
    [false, false, false],
  );
  assert.equal((await readFile(parseLog, "utf8")).trim().split("\n").length, 5);
});

test("search, subset extraction and extension OCR each physical page only once", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-overlap-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await installFakeLiteParse(t, directory);
  const inputPath = join(directory, "book.json");
  const parseLog = join(directory, "page.log");
  const pages = Array.from({ length: 150 }, (_, i) => `Chapter ${i + 1}`);
  await writeFile(inputPath, JSON.stringify({ pages, parseLog }));
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const ocr = { ...config, ocrEnabled: true, ocrEngine: "tesseract" as const, maxPages: 100 };
  const search = (name: string, overrides: Partial<LiteParseToolConfig>) =>
    executor.execute({
      operation: "search",
      inputPath,
      stagingDir: join(directory, name),
      queries: ["chapter"],
      ...searchDefaults,
      window: { offset: 0, limit: 2 },
      config: { ...ocr, ...overrides },
    });
  const sequence = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, i) => first + i);
  const calls = async () =>
    (await readFile(parseLog, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  const first = await search(".first", {});
  assert.equal(first.cached, false);
  assert.equal(first.totalPages, 150);
  const initialCalls = await calls();
  assert.deepEqual(initialCalls, [{ selection: sequence(1, 100), ocr: true, probe: false }]);

  const outputPath = join(directory, "selection.json");
  const subset = await executor.execute({
    operation: "parse",
    inputPath,
    outputPath,
    stagingDir: join(directory, ".read"),
    config: { ...ocr, maxPages: 31, targetPages: sequence(30, 60).join(",") },
  });
  assert.equal(subset.cached, true);
  assert.equal(subset.totalPages, 150);
  assert.deepEqual(subset.pageNumbers, sequence(30, 60));
  const output = JSON.parse(await readFile(outputPath, "utf8"));
  assert.equal(output.text, pages.slice(29, 60).join("\n\n"));
  assert.equal(output.pages[0].textItems[0].confidence, 0.91);
  const equivalent = await search(".same", { targetPages: sequence(1, 100).join(",") });
  assert.equal(equivalent.cached, true);
  assert.deepEqual(equivalent.hits, first.hits);
  const one = await search(".one", { targetPages: "42", maxPages: 1 });
  assert.equal(one.hits[0].pageNum, 42);
  assert.equal(one.hits[0].source, "ocr");
  assert.deepEqual(await calls(), initialCalls, "a hit must skip extraction and page-count probes");

  const expanded = await search(".expand", { maxPages: 150 });
  assert.equal(expanded.cached, false);
  assert.deepEqual(expanded.queries, [{ total: 150, pages: sequence(1, 150) }]);
  assert.deepEqual((await calls()).slice(initialCalls.length), [
    { selection: sequence(101, 150), ocr: true, probe: false },
  ]);
  assert.equal((await search(".wide", { maxPages: 1000 })).cached, true);
  assert.equal(
    (await search(".explicit", { targetPages: "1,99,110,150", maxPages: 4 })).cached,
    true,
  );
  assert.equal((await calls()).length, initialCalls.length + 1);
  for (const [index, options] of [
    { dpi: 150 },
    { ocrLanguage: "rus" },
    { ocrEnabled: false },
    { preserveVerySmallText: true },
  ].entries()) {
    const distinct = await search(`.options-${index}`, { ...options, targetPages: "42" });
    assert.equal(distinct.cached, false);
  }
});

test("cache merges independent writers, skips huge entries and keeps OCR safe on text-only reads", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-writers-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "book.pdf");
  await writeFile(path, "local test fixture");
  const options = { ...config, ocrEnabled: true };
  const page = (pageNum: number, text: string) => ({
    pageNum,
    width: 500,
    height: 600,
    text,
    textItems: [{ ...textItem(text), confidence: 0.98 }],
  });
  const a = await openPageCache(path, options);
  const b = await openPageCache(path, options);
  assert.ok(a && b);
  try {
    a.write([page(1, "Çàäà÷è")], 4, true);
    // An unusually large text item would produce over 64 MiB after escaping.
    b.write(
      [page(2, "Second"), page(3, "\u0000".repeat(6 * 1024 * 1024)), page(4, "Fourth")],
      null,
      false,
    );
  } finally {
    a.close();
    b.close();
  }
  const reader = await openPageCache(path, options, true);
  assert.ok(reader);
  try {
    assert.equal(reader.totalPages, 4);
    assert.equal(reader.legacy, true);
    assert.equal(reader.read(1)?.nativeTextLength, 0);
    assert.equal(reader.read(2)?.text, "Second");
    assert.equal(reader.read(3), undefined);
    assert.equal(reader.read(4)?.text, "Fourth");
  } finally {
    reader.close();
  }
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const outputPath = join(directory, "protected.txt");
  const result = await executor.execute({
    operation: "parse",
    inputPath: path,
    outputPath,
    stagingDir: join(directory, ".text"),
    config: { ...options, outputFormat: "text" },
  });
  assert.equal(result.cached, true);
  assert.equal(await readFile(outputPath, "utf8"), "--- page 1 ---\nÇàäà÷è");
});

test("cache cleanup retains touched pages and discards stale and least recently used payloads", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-cache-expiry-"));
  const previous = process.env.PI_DOCPARSER_CACHE_DIR;
  process.env.PI_DOCPARSER_CACHE_DIR = directory;
  t.after(async () => {
    process.env.PI_DOCPARSER_CACHE_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  const page = (pageNum: number) => ({
    pageNum,
    width: 100,
    height: 100,
    text: `Page ${pageNum}`,
    textItems: [],
  });
  const first = await openPageCache(fixture, { ...config });
  assert.ok(first);
  first.write([page(1), page(2), page(3), page(4), page(5)], 6, false);
  first.close();
  const database = join(directory, "pages-v1.sqlite");
  const db = new DatabaseSync(database);
  try {
    // Scale up accounting, not fixtures. Refreshing page 1 must protect it
    // from eviction ahead of page 2. Page 5 is already expired.
    db.prepare("UPDATE entries SET bytes=?, touched=? + page WHERE page>0").run(
      64 * 1024 * 1024,
      Date.now() - 1000,
    );
    db.prepare("UPDATE entries SET touched=0 WHERE page=5").run();
  } finally {
    db.close();
  }
  const second = await openPageCache(fixture, { ...config });
  assert.ok(second);
  assert.equal(second.read(1)?.text, "Page 1");
  second.write([page(6)], 6, false);
  second.close();
  const reader = await openPageCache(fixture, { ...config });
  assert.ok(reader);
  try {
    assert.equal(reader.read(1)?.text, "Page 1");
    assert.equal(reader.read(2), undefined);
    assert.equal(reader.read(3)?.text, "Page 3");
    assert.equal(reader.read(4)?.text, "Page 4");
    assert.equal(reader.read(5), undefined);
    assert.equal(reader.read(6)?.text, "Page 6");
  } finally {
    reader.close();
  }
  const check = new DatabaseSync(database);
  try {
    assert.equal(
      check
        .prepare(
          "SELECT count(*) AS missing FROM payloads LEFT JOIN entries USING(id) WHERE entries.id IS NULL",
        )
        .get()?.missing,
      0,
    );
  } finally {
    check.close();
  }
});

test("an unavailable page cache cannot prevent native parsing", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-no-cache-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const previous = process.env.PI_DOCPARSER_CACHE_DIR;
  process.env.PI_DOCPARSER_CACHE_DIR = fixture;
  t.after(() => {
    process.env.PI_DOCPARSER_CACHE_DIR = previous;
  });
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const result = await executor.execute({
    operation: "search",
    inputPath: fixture,
    stagingDir: join(directory, ".search"),
    config,
    queries: ["Hello"],
    ...searchDefaults,
  });
  assert.equal(result.cached, false);
  assert.deepEqual(result.queries, [{ total: 1, pages: [1] }]);
});

test("interleaved sparse selections fill only holes and replace only a damaged page", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-sparse-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await installFakeLiteParse(t, directory);
  const inputPath = join(directory, "sparse.json");
  const parseLog = join(directory, "page.log");
  const pages = ["Alpha", "", "Gamma", "Delta", "Epsilon"];
  await writeFile(inputPath, JSON.stringify({ pages, parseLog }));
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const parse = async (name: string, targetPages: string) => {
    const outputPath = join(directory, `${name}.txt`);
    const result = await executor.execute({
      operation: "parse",
      inputPath,
      outputPath,
      stagingDir: join(directory, `.${name}`),
      config: { ...config, outputFormat: "text", maxPages: 10, targetPages },
    });
    return { ...result, text: await readFile(outputPath, "utf8") };
  };
  const sparse = await parse("sparse", "1,3,5");
  assert.deepEqual(sparse.pageNumbers, [1, 3, 5]);
  const filled = await parse("filled", "1,2,3,4,5");
  assert.equal(filled.cached, false);
  assert.deepEqual(filled.emptyPages, [2]);
  assert.equal(filled.text, pages.map((text, i) => `--- page ${i + 1} ---\n${text}`).join("\n\n"));
  const blank = await parse("blank", "2");
  assert.equal(blank.cached, true);
  assert.deepEqual(blank.emptyPages, [2]);
  const db = new DatabaseSync(join(cacheDirectory, "pages-v1.sqlite"));
  try {
    const damage = db
      .prepare(`UPDATE payloads SET data='{' WHERE id IN (SELECT id FROM entries WHERE page=3)
      AND json_extract(data, '$.text')='Gamma'`)
      .run();
    assert.equal(damage.changes, 1);
  } finally {
    db.close();
  }
  const fixed = await parse("fixed", "1,2,3,4,5");
  assert.equal(fixed.text, filled.text);
  assert.equal(fixed.cached, false);
  assert.equal((await parse("again", "3")).cached, true);
  const calls = (await readFile(parseLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    calls.map((call) => call.selection),
    [[1, 3, 5], [2, 4], [3]],
  );
});

test("new evidence repairs cached short Cyrillic pages across requests with unknown totals", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "docparser-encoding-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await installFakeLiteParse(t, directory);
  const inputPath = join(directory, "book.json");
  await writeFile(
    inputPath,
    JSON.stringify({ pages: ["Çàäà÷è", "Ïîñîáèå ïî êðèïòîãðàôèè", "Çàäà÷è"], failCount: true }),
  );
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const search = (name: string, targetPages: string) =>
    executor.execute({
      operation: "search",
      inputPath,
      stagingDir: join(directory, name),
      queries: ["Задачи"],
      ...searchDefaults,
      window: { offset: 0, limit: 10 },
      config: { ...config, targetPages, maxPages: 3 },
    });
  const first = await search(".first", "1");
  assert.equal(first.totalPages, null);
  assert.equal(first.queries[0].total, 0);
  const combined = await search(".combined", "1,2");
  assert.deepEqual(combined.queries[0].pages, [1]);
  const again = await search(".again", "1");
  assert.equal(again.cached, true);
  assert.equal(again.totalPages, null);
  assert.equal(again.hits[0].text, "Задачи");
  assert.deepEqual((await search(".new", "3")).queries[0].pages, [3]);
});

test("worker counts exact matches in summary and preserves the same order across hit windows", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-worker-exact-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await installFakeLiteParse(t, directory);
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const inputPath = join(directory, "literal.json");
  await writeFile(
    inputPath,
    JSON.stringify({ searchItems: [textItem("AB-123 AB123 AB—123 ab-123 XAB-123Y C++ a+b")] }),
  );
  const job = {
    operation: "search",
    inputPath,
    queries: ["AB-123", "C++", "a+b"],
    match: "exact",
    caseSensitive: true,
    fuzzy: false,
    config,
  } satisfies Omit<NativeSearchJob, "stagingDir">;
  const search = (name: string, window?: NativeSearchJob["window"]) =>
    executor.execute({ ...job, stagingDir: join(directory, name), window });

  const summary = await search(".summary");
  assert.deepEqual(summary.queries, [
    { total: 2, pages: [1] },
    { total: 1, pages: [1] },
    { total: 1, pages: [1] },
  ]);
  assert.deepEqual(summary.hits, []);
  assert.deepEqual(summary.pages, []);
  const insensitive = await executor.execute({
    ...job,
    stagingDir: join(directory, ".insensitive"),
    caseSensitive: false,
  });
  assert.deepEqual(
    insensitive.queries.map(({ total }) => total),
    [3, 1, 1],
  );
  const whole = await search(".whole", { offset: 0, limit: 200 });
  assert.deepEqual(whole.queries, summary.queries);
  assert.deepEqual(
    whole.hits.map(({ query, text }) => [query, text]),
    [
      [0, "AB-123"],
      [1, "C++"],
      [2, "a+b"],
      [0, "AB-123"],
    ],
  );
  const first = await search(".first", { offset: 0, limit: 1 });
  const middle = await search(".middle", { offset: 1, limit: 2 });
  const last = await search(".last", { offset: 3, limit: 2 });
  assert.deepEqual([...first.hits, ...middle.hits, ...last.hits], whole.hits);
  const exhausted = await search(".exhausted", { offset: Number.MAX_SAFE_INTEGER, limit: 1 });
  assert.deepEqual(exhausted.queries, summary.queries);
  assert.deepEqual(exhausted.hits, []);
  assert.deepEqual(exhausted.pages, []);

  for (const window of [
    { offset: 0, limit: 0 },
    { offset: 0, limit: 201 },
    { offset: 0, limit: 1.5 },
    { offset: -1, limit: 1 },
    { offset: 0.5, limit: 1 },
    { offset: Number.MAX_SAFE_INTEGER + 1, limit: 1 },
  ]) {
    await assert.rejects(search(".invalid", window), NativeProtocolError);
  }
  await assert.rejects(stat(join(directory, ".invalid")), { code: "ENOENT" });

  const wire = {
    ...job,
    version: PROTOCOL_VERSION,
    jobId: "summary",
    stagingDir: join(directory, ".wire"),
  };
  assert.throws(() => validateWorkerRequest({ ...wire, version: PROTOCOL_VERSION - 1 }), /version/);
  assert.throws(
    () => validateWorkerRequest({ ...wire, maxResults: 2 }),
    /unknown field: maxResults/,
  );
  assert.throws(() => validateWorkerRequest({ ...wire, fuzzy: true }), /requires glob/);
  assert.throws(
    () => validateWorkerRequest({ ...wire, config: { ...config, targetPages: "1,3" } }),
    /exceeds maxPages/,
  );
  assert.throws(
    () => validateWorkerRequest({ ...wire, config: { ...config, targetPages: "4294967296" } }),
    /page numbers/,
  );
  const respond = (result: typeof summary) =>
    validateWorkerResponse(
      { version: PROTOCOL_VERSION, operation: wire.operation, jobId: wire.jobId, ok: true, result },
      wire,
    );
  assert.throws(() => respond(whole), ProtocolValidationError);
  assert.throws(() => respond({ ...summary, pages: whole.pages }), /pages does not match/);
  assert.throws(() => respond({ ...summary, emptyPages: [2] }), /processed pages/);
});

test("worker rejects invalid patterns before parsing and does not expose document passwords", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-worker-argument-errors-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await installFakeLiteParse(t, directory);
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const parseLog = join(directory, "parse.log");
  const inputPath = join(directory, "protected.json");
  await writeFile(inputPath, JSON.stringify({ parseLog, rejectPassword: true }));
  await assert.rejects(
    executor.execute({
      operation: "search",
      inputPath,
      stagingDir: join(directory, ".invalid-pattern"),
      queries: ["["],
      ...searchDefaults,
      match: "regex",
      config,
    }),
    /invalid .*regular expression|invalid regex/i,
  );
  await assert.rejects(stat(parseLog), { code: "ENOENT" });

  const password = 'private-password-"line\nbreak"';
  const redacted = (error: unknown) =>
    error instanceof NativeOperationError &&
    error.message.includes("Incorrect password:") &&
    !error.message.includes(password) &&
    !error.message.includes(JSON.stringify(password).slice(1, -1));
  await assert.rejects(
    executor.execute({
      operation: "parse",
      inputPath,
      stagingDir: join(directory, ".protected-parse"),
      outputPath: join(directory, "protected.txt"),
      config: { ...config, password },
    }),
    redacted,
  );
  await assert.rejects(
    executor.execute({
      operation: "screenshot",
      inputPath,
      stagingDir: join(directory, ".protected-screenshot"),
      outputDir: join(directory, "protected-screenshots"),
      pages: [1],
      dpi: 72,
      password,
    }),
    redacted,
  );
});

test("failed screenshot cleanup cannot remove an earlier parse artifact", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "native-worker-preservation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executor = createNativeExecutor({ timeoutMs: 30_000 });
  t.after(() => executor.dispose());
  const outputPath = join(directory, "parsed.json");
  await executor.execute({
    operation: "parse",
    inputPath: fixture,
    stagingDir: join(directory, ".parse-job"),
    outputPath,
    config,
  });
  await assert.rejects(
    executor.execute({
      operation: "screenshot",
      inputPath: fixture,
      stagingDir: join(directory, ".failed-screenshot-job"),
      outputDir: join(directory, "failed-screenshots"),
      pages: [2],
      dpi: 72,
    }),
    NativeOperationError,
  );
  assert.equal(JSON.parse(await readFile(outputPath, "utf8")).text, "Hello Pi");
  await assert.rejects(stat(join(directory, ".failed-screenshot-job")), /ENOENT/);
  await assert.rejects(stat(join(directory, "failed-screenshots")), /ENOENT/);
});
