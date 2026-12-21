import {
  StringEnum,
  Type,
  validateToolArguments,
  type Static,
  type TSchema,
} from "@earendil-works/pi-ai";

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
} from "./constants.ts";
import { normalizeDocumentPathInput } from "./input.ts";
import { SEARCH_MATCH_MODES } from "./search-match.mjs";

const documentPath = Type.String({ description: "One local document or image, not a folder." });
const pages = Type.Optional(
  Type.String({
    maxLength: MAX_PAGE_SELECTION_BYTES,
    description:
      'One-based pages, e.g. "1-5,10". Omit to start at page 1. Explicit selections count against maxPages, not the highest page number.',
  }),
);
const maxPages = Type.Optional(
  Type.Integer({
    minimum: 1,
    maximum: MAX_PAGES,
    description: `Page budget per document, 1-${MAX_PAGES} (default ${DEFAULT_MAX_PAGES}). Without pages, process at most the first N pages. Does not limit matches.`,
  }),
);
const dpi = Type.Optional(
  Type.Integer({
    minimum: MIN_DPI,
    maximum: MAX_DPI,
    description: `OCR or rendering resolution, ${MIN_DPI}-${MAX_DPI} DPI (default ${DEFAULT_DPI}).`,
  }),
);
const password = Type.Optional(
  Type.String({ description: "Password for an encrypted document. Omit for unprotected files." }),
);
const ocrOptions = {
  ocr: Type.Optional(
    StringEnum(["auto", "off"] as const, {
      description: `"auto" (default): use native text first and OCR when needed. "off": use only the native text layer.`,
    }),
  ),
  ocrEngine: Type.Optional(
    StringEnum(["auto", "vision", "tesseract"] as const, {
      description: `"auto" (default) prefers Apple Vision on supported Macs, otherwise Tesseract. "vision" requires the macOS helper. "tesseract" selects LiteParse OCR.`,
    }),
  ),
  ocrLanguage: Type.Optional(
    Type.String({
      pattern: "\\S",
      description: `One OCR language, e.g. "rus" or "eng". Vision also accepts BCP-47. Omit for engine defaults.`,
    }),
  ),
  ocrLanguages: Type.Optional(
    Type.Array(Type.String({ pattern: "\\S" }), {
      minItems: 1,
      description: `Multiple OCR languages, e.g. "rus", "eng". Overrides ocrLanguage. HTTP OCR uses only the first entry.`,
    }),
  ),
  ocrServerUrl: Type.Optional(
    Type.String({
      description:
        "Send OCR work to this HTTP OCR server instead of the local engine. Omit for local processing. Only use a server authorized by the user.",
    }),
  ),
  tessdataPath: Type.Optional(
    Type.String({
      description:
        "Local directory of Tesseract .traineddata files. Without local data, Tesseract may download language files.",
    }),
  ),
  numWorkers: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_NUM_WORKERS,
      description: `OCR workers, 1-${MAX_NUM_WORKERS}. Default here: ${DEFAULT_NUM_WORKERS} (available parallelism minus one, bounded to 1-4).`,
    }),
  ),
};

// OMP builds an omptype validator, while Pi builds a JSON schema. The original
// field definitions are the same in both hosts; the built objects are not.
const fieldsBySchema = new WeakMap<TSchema, Record<string, TSchema>>();

function documentSchema<T extends Record<string, TSchema>>(fields: T) {
  const schema = Type.Object(fields, { additionalProperties: false });
  fieldsBySchema.set(schema, fields);
  return schema;
}

export const DocumentParseSchema = documentSchema({
  path: documentPath,
  pages,
  format: Type.Optional(
    StringEnum(["text", "json"] as const, {
      description: `"text" (default): page markers and text. "json": pages, text items and bounding boxes. Both save the full selected output to a temporary file.`,
    }),
  ),
  maxPages,
  screenshotPages: Type.Optional(
    Type.String({
      maxLength: MAX_PAGE_SELECTION_BYTES,
      description:
        "Also save PNGs for up to four explicit pages, independently of pages. Omit for none. Use document_screenshot to view images inline.",
    }),
  ),
  preserveSmallText: Type.Optional(
    Type.Boolean({
      description:
        "Keep very small native text that the parser would otherwise filter out (default false).",
    }),
  ),
  dpi,
  password,
  ...ocrOptions,
});

export const DocumentSearchSchema = documentSchema({
  path: Type.String({
    description: `Local file or folder. Folders include subfolders, up to ${MAX_SEARCH_DOCUMENTS} supported documents. Use "." explicitly for the current folder.`,
  }),
  queries: Type.Array(Type.String({ minLength: 1, maxLength: MAX_SEARCH_QUERY_BYTES }), {
    minItems: 1,
    maxItems: MAX_SEARCH_QUERIES,
    description: `1-${MAX_SEARCH_QUERIES} queries, at most ${MAX_SEARCH_QUERY_BYTES} UTF-8 bytes each. One phrase per item. Repeat --queries for separate terms. Counts are per query.`,
  }),
  output: Type.Optional(
    StringEnum(["summary", "hits"] as const, {
      description: `"summary": counts and matching pages without excerpts. "hits" (default): same summary plus excerpts and positions. Both search the same pages.`,
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_RESULTS,
      description: `Hits only. Maximum excerpts per response across all files and queries combined (1-${MAX_RESULTS}, default ${DEFAULT_MAX_RESULTS}). Does not change counts or pages searched.`,
    }),
  ),
  offset: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
      description:
        "Hits only. Skip this many excerpts across the entire result (default 0). Continue with the offset printed by the tool.",
    }),
  ),
  match: Type.Optional(
    StringEnum(SEARCH_MATCH_MODES, {
      description: `"glob" (default): whole words, e.g. "pay*". "substring": normalized fragments, hyphens optional. "exact": literal substring, e.g. "AB-123" or "C++". "regex": JavaScript pattern on reconstructed lines, no enclosing slashes.`,
    }),
  ),
  caseSensitive: Type.Optional(
    Type.Boolean({
      description:
        "Default true for exact, false otherwise. Changes case matching only. Glob and substring still fold accents and ё/е.",
    }),
  ),
  fuzzy: Type.Optional(
    Type.Boolean({
      description:
        "Glob only, default false. Also allow small OCR errors in words of 4+ letters without wildcards or digits. Approximate spellings are labeled.",
    }),
  ),
  pages,
  maxPages,
  dpi,
  password,
  ...ocrOptions,
});

export const DocumentScreenshotSchema = documentSchema({
  path: documentPath,
  pages: Type.Optional(
    Type.String({
      maxLength: MAX_PAGE_SELECTION_BYTES,
      description: 'Up to four explicit pages, e.g. "2,5-7". Default: page 1. No "all" or "*".',
    }),
  ),
  dpi,
  password,
});

const REMOVED_V1_OPTIONS = ["preciseBoundingBox", "preserveLayoutAlignmentAcrossPages"];

/** Pi validates after prepareArguments and prints rejected arguments verbatim.
 * Check migrations first and preflight protected calls without the password. */
export function prepareDocumentArgs<T extends TSchema & { properties: Record<string, unknown> }>(
  name: string,
  parameters: T,
) {
  return (args: unknown): Static<T> => {
    validateToolParams(args, parameters);
    const input = args as Record<string, unknown>;
    if (input.password !== undefined) {
      if (typeof input.password !== "string") throw new Error("password must be a string.");
      const { password: _password, ...rest } = input;
      try {
        validateToolArguments(
          { name, description: "", parameters },
          {
            name,
            type: "toolCall",
            id: name,
            arguments: rest,
          },
        );
      } catch {
        throw new Error(
          `Invalid options for ${name}. Check the parameter types and limits in --help.`,
        );
      }
    }
    return args as Static<T>;
  };
}

/** Checks migrations and input rules beyond the host's schema validation. */
export function validateToolParams(rawParams: unknown, schema: TSchema): void {
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    throw new Error("Pass tool arguments as an object with a path.");
  }
  const removedV1 = REMOVED_V1_OPTIONS.filter((name) => Object.hasOwn(rawParams, name));
  if (removedV1.length > 0) {
    const options = removedV1.map((name) => `\`${name}\``).join(", ");
    throw new Error(
      `Unsupported LiteParse v1 option${removedV1.length === 1 ? "" : "s"}: ${options}. This package now uses LiteParse v2, which no longer exposes those options. Use JSON output for text item bounding boxes, use document_search to locate keywords with bounding boxes, use document_screenshot for visual layout checks, or narrow work with pages.`,
    );
  }
  if (Object.hasOwn(rawParams, "targetPages")) {
    throw new Error("targetPages was removed in v6. Use pages instead.");
  }
  if (Object.hasOwn(rawParams, "maxResults")) {
    throw new Error(
      'maxResults was removed in v6. Use limit for excerpts or output="summary" for counts and pages.',
    );
  }
  const fields = fieldsBySchema.get(schema)!;
  for (const name of Object.keys(rawParams)) {
    if (!Object.hasOwn(fields, name)) {
      throw new Error(
        `Unknown option ${JSON.stringify(name)}. Remove it or see the tool's --help.`,
      );
    }
  }

  if (!("path" in rawParams) || typeof rawParams.path !== "string") {
    throw new Error(
      'path must be a string. Pass a document path or use "." for the current folder.',
    );
  }
  normalizeDocumentPathInput(rawParams.path);

  if ("ocrLanguage" in rawParams && rawParams.ocrLanguage !== undefined) {
    const { ocrLanguage } = rawParams;
    if (typeof ocrLanguage !== "string" || !ocrLanguage.trim()) {
      throw new Error('ocrLanguage must be a nonblank language code, e.g. "eng".');
    }
  }
  if ("ocrLanguages" in rawParams && rawParams.ocrLanguages !== undefined) {
    const { ocrLanguages } = rawParams;
    const message =
      'ocrLanguages must be a nonempty array of nonblank language codes, e.g. ["rus", "eng"].';
    if (!Array.isArray(ocrLanguages) || ocrLanguages.length === 0) throw new Error(message);
    for (const language of ocrLanguages) {
      if (typeof language !== "string" || !language.trim()) throw new Error(message);
    }
  }
}
