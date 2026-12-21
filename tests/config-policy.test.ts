import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import test from "node:test";

import {
  DEFAULT_DPI,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_RESULTS,
  DEFAULT_NUM_WORKERS,
  INLINE_PNG_MAX_BYTES,
  INLINE_PNG_TOTAL_MAX_BYTES,
  IPC_REQUEST_MAX_BYTES,
  IPC_RESPONSE_MAX_BYTES,
  MAX_DPI,
  MAX_NUM_WORKERS,
  MAX_PAGES,
  MAX_PAGE_NUMBER,
  MAX_PAGE_SELECTION_BYTES,
  MAX_PAGE_SELECTION_EXPANSION,
  MAX_PAGE_SELECTION_TOKENS,
  MAX_RESULTS,
  MAX_SCREENSHOT_PAGES,
  MAX_SEARCH_QUERIES,
  MAX_SEARCH_QUERY_BYTES,
  MIN_DPI,
  PARSED_ARTIFACT_MAX_BYTES,
  SCREENSHOT_FILE_MAX_BYTES,
  SCREENSHOT_JOB_MAX_BYTES,
  STDERR_TAIL_MAX_BYTES,
  WORKER_TIMEOUT_MS,
} from "../extensions/docparser/constants.ts";
import {
  buildDocumentParsePlan,
  buildLiteParseConfig,
} from "../extensions/docparser/liteparse-config.ts";
import {
  DocumentParseSchema,
  DocumentScreenshotSchema,
  DocumentSearchSchema,
  validateToolParams,
} from "../extensions/docparser/schema.ts";
import type { LiteParseToolConfig } from "../extensions/docparser/types.ts";

function schemaProperty(
  schema: { properties: Record<string, unknown> },
  propertyName: string,
): Record<string, unknown> {
  const property = schema.properties[propertyName];
  assert.equal(typeof property, "object", `missing schema property ${propertyName}`);
  assert.notEqual(property, null, `missing schema property ${propertyName}`);
  return property as Record<string, unknown>;
}

function assertRange(
  schema: { properties: Record<string, unknown> },
  propertyName: string,
  minimum: number,
  maximum: number,
): void {
  const property = schemaProperty(schema, propertyName);
  assert.equal(property.minimum, minimum, `${propertyName} minimum`);
  assert.equal(property.maximum, maximum, `${propertyName} maximum`);
}

test("resource policy constants match the named defaults and hard limits", () => {
  assert.equal(DEFAULT_MAX_PAGES, 100);
  assert.equal(MAX_PAGES, 1000);
  assert.equal(DEFAULT_NUM_WORKERS, Math.min(4, Math.max(1, availableParallelism() - 1)));
  assert.ok(DEFAULT_NUM_WORKERS >= 1 && DEFAULT_NUM_WORKERS <= 4);
  assert.equal(MAX_NUM_WORKERS, 8);
  assert.equal(DEFAULT_DPI, 150);
  assert.equal(MIN_DPI, 72);
  assert.equal(MAX_DPI, 300);
  assert.equal(DEFAULT_MAX_RESULTS, 50);
  assert.equal(MAX_RESULTS, 200);
  // native-protocol.mjs repeats these search limits.
  assert.equal(MAX_SEARCH_QUERIES, 20);
  assert.equal(MAX_SEARCH_QUERY_BYTES, 1024);
  assert.equal(MAX_PAGE_SELECTION_BYTES, 16 * 1024);
  assert.equal(MAX_PAGE_SELECTION_TOKENS, 1000);
  assert.equal(MAX_PAGE_SELECTION_EXPANSION, 1000);
  assert.equal(MAX_PAGE_NUMBER, 2 ** 32 - 1);
  assert.equal(MAX_SCREENSHOT_PAGES, 4);

  assert.equal(WORKER_TIMEOUT_MS, 10 * 60 * 1000);
  assert.equal(IPC_REQUEST_MAX_BYTES, 64 * 1024);
  assert.equal(IPC_RESPONSE_MAX_BYTES, 1024 * 1024);
  assert.equal(STDERR_TAIL_MAX_BYTES, 64 * 1024);
  assert.equal(PARSED_ARTIFACT_MAX_BYTES, 256 * 1024 * 1024);
  assert.equal(SCREENSHOT_FILE_MAX_BYTES, 25 * 1024 * 1024);
  assert.equal(SCREENSHOT_JOB_MAX_BYTES, 64 * 1024 * 1024);
  assert.equal(INLINE_PNG_MAX_BYTES, 3 * 1024 * 1024);
  assert.equal(INLINE_PNG_TOTAL_MAX_BYTES, 12 * 1024 * 1024);
});

test("default parser config is project-owned and bounded", () => {
  const config: LiteParseToolConfig = buildLiteParseConfig({}, []);
  assert.deepEqual(config, {
    outputFormat: "text",
    ocrEnabled: true,
    ocrEngine: "auto",
    ocrLanguage: undefined,
    ocrServerUrl: undefined,
    numWorkers: DEFAULT_NUM_WORKERS,
    maxPages: DEFAULT_MAX_PAGES,
    targetPages: undefined,
    dpi: DEFAULT_DPI,
    preserveVerySmallText: false,
    password: undefined,
    tessdataPath: undefined,
    quiet: true,
  });

  type MarkdownIsExcluded = "markdown" extends LiteParseToolConfig["outputFormat"] ? false : true;
  const markdownIsExcluded: MarkdownIsExcluded = true;
  assert.equal(markdownIsExcluded, true);
  assert.equal(buildLiteParseConfig({ ocrEngine: "vision" }, []).ocrEngine, "vision");
  assert.equal(buildLiteParseConfig({ ocrEngine: "tesseract" }, []).ocrEngine, "tesseract");
});

test("parser config accepts exact resource boundaries and rejects values beyond them", () => {
  assert.equal(
    buildLiteParseConfig({ numWorkers: MAX_NUM_WORKERS, maxPages: MAX_PAGES, dpi: MAX_DPI }, [])
      .numWorkers,
    MAX_NUM_WORKERS,
  );
  assert.equal(buildLiteParseConfig({ numWorkers: 1, maxPages: 1, dpi: MIN_DPI }, []).dpi, MIN_DPI);

  for (const numWorkers of [0, MAX_NUM_WORKERS + 1, 1.5]) {
    assert.throws(() => buildLiteParseConfig({ numWorkers }, []), /numWorkers/);
  }
  for (const maxPages of [0, MAX_PAGES + 1, 1.5]) {
    assert.throws(() => buildLiteParseConfig({ maxPages }, []), /maxPages/);
  }
  for (const dpi of [MIN_DPI - 1, MAX_DPI + 1, 72.5]) {
    assert.throws(() => buildLiteParseConfig({ dpi }, []), /dpi/);
  }
});

test("public pages normalize to LiteParse targetPages against the selected-page budget", () => {
  const sparse = buildLiteParseConfig({ maxPages: 3, pages: `${MAX_PAGE_NUMBER}, 1, 1, 25` }, []);
  assert.equal(sparse.maxPages, 3);
  assert.equal(sparse.targetPages, `1,25,${MAX_PAGE_NUMBER}`);
});

test("pages exceeding budget and malformed pages reject instead of clamping", () => {
  assert.throws(
    () => buildLiteParseConfig({ maxPages: 2, pages: "1,100,1000" }, []),
    /pages selects 3 pages but maxPages is 2/,
  );
  assert.throws(() => buildLiteParseConfig({ pages: " " }, []), /empty token/);
  assert.throws(() => buildLiteParseConfig({ pages: "1x" }, []), /Invalid/);
  assert.throws(() => buildLiteParseConfig({ pages: "3-1" }, []), /ascending/);
});

test("OCR language overrides warn and HTTP OCR uses only the first code", () => {
  const warnings: string[] = [];
  const config = buildLiteParseConfig(
    {
      ocrLanguage: "eng",
      ocrLanguages: [" rus ", "deu"],
      ocrServerUrl: " https://ocr.example ",
    },
    warnings,
  );
  assert.equal(config.ocrLanguage, "rus");
  assert.equal(config.ocrServerUrl, "https://ocr.example");
  assert.match(warnings[0], /Both ocrLanguage and ocrLanguages/);
  assert.match(warnings[1], /only the first language code/);
  assert.equal(buildLiteParseConfig({ ocrLanguages: [" rus ", "deu"] }, []).ocrLanguage, "rus+deu");
});

test("OCR off does not pass the HTTP server and passwords are preserved verbatim", () => {
  const password = " \tsecret \n";
  const config = buildLiteParseConfig(
    { ocr: "off", ocrServerUrl: "https://ocr.example", password },
    [],
  );
  assert.equal(config.ocrEnabled, false);
  assert.equal(config.ocrServerUrl, undefined);
  assert.equal(config.password, password);
  assert.equal(buildLiteParseConfig({ password: "" }, []).password, "");
});

test("parse screenshot planning is optional but bounded when requested", () => {
  assert.equal(buildDocumentParsePlan({ path: "sample.pdf" }).screenshotSelection, undefined);
  assert.deepEqual(
    buildDocumentParsePlan({ path: "sample.pdf", screenshotPages: "4,1-3" }).screenshotSelection,
    {
      pageNumbers: [1, 2, 3, 4],
      description: "pages 1, 2, 3, 4",
    },
  );
  assert.throws(
    () => buildDocumentParsePlan({ path: "sample.pdf", screenshotPages: "all" }),
    /Screenshots require 1-4 explicit pages/,
  );
  assert.throws(
    () => buildDocumentParsePlan({ path: "sample.pdf", screenshotPages: "1-5" }),
    /Split larger selections/,
  );
});

test("parse, search, and screenshot TypeBox schemas expose every resource maximum", () => {
  assertRange(DocumentParseSchema, "numWorkers", 1, MAX_NUM_WORKERS);
  assertRange(DocumentParseSchema, "maxPages", 1, MAX_PAGES);
  assertRange(DocumentParseSchema, "dpi", MIN_DPI, MAX_DPI);
  assert.equal(schemaProperty(DocumentParseSchema, "pages").maxLength, MAX_PAGE_SELECTION_BYTES);
  assert.equal(
    schemaProperty(DocumentParseSchema, "screenshotPages").maxLength,
    MAX_PAGE_SELECTION_BYTES,
  );

  assertRange(DocumentSearchSchema, "numWorkers", 1, MAX_NUM_WORKERS);
  assertRange(DocumentSearchSchema, "maxPages", 1, MAX_PAGES);
  assertRange(DocumentSearchSchema, "dpi", MIN_DPI, MAX_DPI);
  assertRange(DocumentSearchSchema, "limit", 1, MAX_RESULTS);
  assertRange(DocumentSearchSchema, "offset", 0, Number.MAX_SAFE_INTEGER);
  const queries = schemaProperty(DocumentSearchSchema, "queries");
  assert.equal(queries.maxItems, MAX_SEARCH_QUERIES);
  const queryItems = queries.items;
  assert.ok(typeof queryItems === "object" && queryItems !== null && "maxLength" in queryItems);
  assert.equal(queryItems.maxLength, MAX_SEARCH_QUERY_BYTES);
  assert.equal(schemaProperty(DocumentSearchSchema, "pages").maxLength, MAX_PAGE_SELECTION_BYTES);

  assertRange(DocumentScreenshotSchema, "dpi", MIN_DPI, MAX_DPI);
  assert.equal(
    schemaProperty(DocumentScreenshotSchema, "pages").maxLength,
    MAX_PAGE_SELECTION_BYTES,
  );

  for (const schema of [DocumentParseSchema, DocumentSearchSchema, DocumentScreenshotSchema]) {
    for (const name of ["timeoutMs", "maxResults", "targetPages"]) {
      assert.equal(Object.hasOwn(schema.properties, name), false);
    }
  }
});

test("shared tool validation rejects migrated and unknown options without echoing passwords", () => {
  for (const schema of [DocumentParseSchema, DocumentSearchSchema, DocumentScreenshotSchema]) {
    const params = { path: "sample.pdf", password: "private-value" };
    assert.throws(
      () => validateToolParams({ ...params, targetPages: "2" }, schema),
      /targetPages was removed in v6\. Use pages instead/,
    );
    assert.throws(
      () => validateToolParams({ ...params, maxResults: 4 }, schema),
      /maxResults was removed in v6\. Use limit for excerpts or output="summary"/,
    );
    assert.throws(
      () => validateToolParams({ ...params, preciseBoundingBox: false }, schema),
      /Unsupported LiteParse v1 option.*preciseBoundingBox.*LiteParse v2.*narrow work with pages/,
    );
    assert.throws(
      () => validateToolParams({ ...params, page: 2 }, schema),
      (error) =>
        error instanceof Error &&
        /Unknown option "page".*--help/.test(error.message) &&
        !error.message.includes(params.password),
    );
  }
});

test("validation rejects blank and empty OCR language codes", () => {
  for (const schema of [DocumentParseSchema, DocumentSearchSchema]) {
    assert.throws(
      () => validateToolParams({ path: "sample.pdf", ocrLanguage: " \t" }, schema),
      /ocrLanguage must be a nonblank language code/,
    );
    for (const ocrLanguages of [[], [""], ["eng", " \t"], [1], "eng"]) {
      assert.throws(
        () => validateToolParams({ path: "sample.pdf", ocrLanguages }, schema),
        /ocrLanguages must be a nonempty array of nonblank language codes/,
      );
    }
  }
});
