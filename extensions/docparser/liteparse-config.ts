import {
  DEFAULT_DPI,
  DEFAULT_MAX_PAGES,
  DEFAULT_NUM_WORKERS,
  MAX_DPI,
  MAX_NUM_WORKERS,
  MAX_PAGES,
  MIN_DPI,
} from "./constants.ts";
import { parsePageSelection, resolveScreenshotSelection } from "./input.ts";
import type { DocumentParseParams, DocumentParsePlan, LiteParseToolConfig } from "./types.ts";

function normalizeOptionalString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function validateIntegerRange(name: string, value: number, minimum: number, maximum: number): void {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
}

function resolveOcrLanguage(
  params: Pick<DocumentParseParams, "ocrLanguage" | "ocrLanguages">,
  ocrServerUrl: string | undefined,
  warnings: string[],
): LiteParseToolConfig["ocrLanguage"] | undefined {
  const singleOcrLanguage = normalizeOptionalString(params.ocrLanguage);
  const { ocrLanguages } = params;
  if (ocrLanguages === undefined) return singleOcrLanguage;

  if (singleOcrLanguage) {
    warnings.push("Both ocrLanguage and ocrLanguages were provided. Using ocrLanguages.");
  }

  if (ocrServerUrl) {
    if (ocrLanguages.length > 1) {
      warnings.push(
        "Multiple OCR languages were provided, but HTTP OCR servers currently receive only the first language code.",
      );
    }

    return ocrLanguages[0].trim();
  }

  return ocrLanguages.map((language) => language.trim()).join("+");
}

export function buildLiteParseConfig(
  params: Pick<
    DocumentParseParams,
    | "format"
    | "ocr"
    | "ocrEngine"
    | "ocrLanguage"
    | "ocrLanguages"
    | "ocrServerUrl"
    | "numWorkers"
    | "maxPages"
    | "pages"
    | "dpi"
    | "preserveSmallText"
    | "password"
    | "tessdataPath"
  >,
  warnings: string[],
): LiteParseToolConfig {
  const ocrEnabled = params.ocr !== "off";
  const ocrServerUrl = ocrEnabled ? normalizeOptionalString(params.ocrServerUrl) : undefined;
  const ocrLanguage = resolveOcrLanguage(params, ocrServerUrl, warnings);
  const numWorkers = params.numWorkers ?? DEFAULT_NUM_WORKERS;
  const maxPages = params.maxPages ?? DEFAULT_MAX_PAGES;
  const dpi = params.dpi ?? DEFAULT_DPI;

  validateIntegerRange("numWorkers", numWorkers, 1, MAX_NUM_WORKERS);
  validateIntegerRange("maxPages", maxPages, 1, MAX_PAGES);
  validateIntegerRange("dpi", dpi, MIN_DPI, MAX_DPI);

  const normalizedTargetPages =
    params.pages === undefined ? undefined : parsePageSelection(params.pages, maxPages).join(",");

  return {
    outputFormat: params.format ?? "text",
    ocrEnabled,
    ocrEngine: params.ocrEngine ?? "auto",
    ocrLanguage,
    ocrServerUrl,
    numWorkers,
    maxPages,
    targetPages: normalizedTargetPages,
    dpi,
    preserveVerySmallText: params.preserveSmallText ?? false,
    password: params.password,
    tessdataPath: normalizeOptionalString(params.tessdataPath),
    quiet: true,
  };
}

export function buildDocumentParsePlan(params: DocumentParseParams): DocumentParsePlan {
  const warnings: string[] = [];
  const parserConfig = buildLiteParseConfig(params, warnings);

  return {
    parserConfig,
    screenshotSelection:
      params.screenshotPages !== undefined
        ? resolveScreenshotSelection(params.screenshotPages, "screenshotPages")
        : undefined,
    warnings,
  };
}
