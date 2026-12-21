import type { Static } from "@earendil-works/pi-ai";

import { DocumentParseSchema } from "./schema.ts";

export type DocumentParseParams = Static<typeof DocumentParseSchema>;
export type DocumentOutputFormat = "text" | "json";
export type OcrEngine = "auto" | "vision" | "tesseract";

export type SearchMatchMode = "glob" | "substring" | "exact" | "regex";
export type Coverage = "complete" | "partial" | "unavailable";

export interface HitWindow {
  offset: number;
  limit: number;
}

export interface ProcessedPages {
  pageCount: number;
  /** Physical page numbers returned by the parser, including empty pages. */
  pageNumbers: number[];
  emptyPages: number[];
  totalPages: number | null;
  cached: boolean;
}

interface TextCoverage {
  coverage: Coverage;
  coverageReasons: string[];
  missingPages: number[];
}

/** PDF points (1/72 in), origin at the top-left corner of the page. */
export interface SearchRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface NativeSearchHit extends SearchRect {
  /** Index into the request's queries. */
  query: number;
  pageNum: number;
  /** Matched text, capped at 200 characters. */
  text: string;
  before: string;
  after: string;
  /** One box per line when the match spans several lines. */
  rects?: SearchRect[];
  source: "text" | "ocr";
  /** Lowest OCR confidence of the matched items. */
  confidence?: number;
  /** The box was interpolated from an OCR line or a partial word. */
  approximate?: true;
  /** Matched only by fuzzy word comparison. */
  fuzzy?: true;
}

export interface SearchQuerySummary {
  /** Every match in the searched pages, including ones not returned as hits. */
  total: number;
  pages: number[];
}

export interface SearchPageSize {
  pageNum: number;
  width: number;
  height: number;
}

export interface NativeScreenshotMetadata {
  pageNum: number;
  width: number;
  height: number;
  outputPath: string;
  bytes: number;
}

export interface DocumentParseDetails extends ProcessedPages, TextCoverage {
  contractVersion: 6;
  listsTruncated: boolean;
  sourcePath: string;
  resolvedPath: string;
  outputFormat: DocumentOutputFormat;
  outputPath: string;
  outputDir: string;
  screenshotCount: number;
  screenshotDir?: string;
  screenshotPathsPreview?: string[];
  warnings?: string[];
}

export interface SearchedDocument extends ProcessedPages, TextCoverage {
  sourcePath: string;
  resolvedPath: string;
  queries: SearchQuerySummary[];
  ocrPages: number[];
  /** One-based position in the global stream, independent of the current window. */
  hits: Array<NativeSearchHit & { ordinal: number }>;
  pages: SearchPageSize[];
}

export type DocumentSearchFile =
  | SearchedDocument
  | { sourcePath: string; resolvedPath: string; error: string };

export interface DocumentSearchDetails {
  contractVersion: 6;
  coverage: Coverage;
  output: "summary" | "hits";
  sourcePath: string;
  resolvedPath: string;
  folder: boolean;
  queries: string[];
  /** Per query, across every searched document. */
  querySummaries: Array<{ total: number; documents: number }>;
  match: SearchMatchMode;
  caseSensitive: boolean;
  fuzzy: boolean;
  documents: DocumentSearchFile[];
  /** Some page ranges or unmatched file names were abbreviated in the text. */
  listsTruncated: boolean;
  limit?: number;
  offset?: number;
  returned?: number;
  nextOffset?: number | null;
  /** The hit block reached its byte budget before filling this window. */
  outputTruncated?: boolean;
  warnings?: string[];
}

export interface DocumentScreenshotDetails {
  contractVersion: 6;
  coverage: "complete";
  sourcePath: string;
  resolvedPath: string;
  outputDir: string;
  screenshotDir: string;
  screenshots: Array<NativeScreenshotMetadata & { inlineIndex: number | null }>;
  warnings?: string[];
}

export type InputCategory = "pdf" | "office" | "spreadsheet" | "image" | "other";
export type DependencyName = "libreoffice";
export type PackageManagerId =
  | "brew"
  | "apt-get"
  | "dnf"
  | "yum"
  | "pacman"
  | "zypper"
  | "apk"
  | "winget"
  | "choco";

export interface InputInspection {
  extension: string;
  category: InputCategory;
}

export interface DependencyDiagnosis {
  name: DependencyName;
  label: string;
  installed: boolean;
  detectedCommand?: string;
  failure?: string;
  relevant: boolean;
  summary: string;
  missingMessage: string;
}

export interface InstallCommandSpec {
  description: string;
  command: string;
  args: string[];
  display: string;
  timeoutMs?: number;
}

export interface InstallStrategy {
  id: PackageManagerId;
  label: string;
  autoRunnable: boolean;
  autoRunBlockedReason?: string;
  commands: InstallCommandSpec[];
}

export interface UnixPrivilegeContext {
  prefix: string[];
  displayPrefix: string;
  autoRunnable: boolean;
  blockedReason?: string;
}

export interface ScreenshotSelection {
  pageNumbers: number[];
  description: string;
}

/** Project-owned parser configuration passed to LiteParse. */
export interface LiteParseToolConfig {
  outputFormat: DocumentOutputFormat;
  ocrEnabled: boolean;
  ocrEngine: OcrEngine;
  ocrLanguage?: string;
  ocrServerUrl?: string;
  numWorkers: number;
  maxPages: number;
  targetPages?: string;
  dpi: number;
  preserveVerySmallText: boolean;
  password?: string;
  tessdataPath?: string;
  quiet: true;
}

export interface DocumentParsePlan {
  parserConfig: LiteParseToolConfig;
  screenshotSelection?: ScreenshotSelection;
  warnings: string[];
}

export interface NativeParseJob {
  operation: "parse";
  inputPath: string;
  stagingDir: string;
  outputPath: string;
  config: LiteParseToolConfig;
}

export interface NativeSearchJob {
  operation: "search";
  inputPath: string;
  stagingDir: string;
  queries: string[];
  match: SearchMatchMode;
  caseSensitive: boolean;
  fuzzy: boolean;
  /** No window requests counts and page lists only. */
  window?: HitWindow;
  config: LiteParseToolConfig;
}

export interface NativeScreenshotJob {
  operation: "screenshot";
  inputPath: string;
  stagingDir: string;
  outputDir: string;
  pages: number[];
  dpi: number;
  password?: string;
}

export type NativeJob = NativeParseJob | NativeSearchJob | NativeScreenshotJob;

export interface NativeParseResult extends ProcessedPages {
  outputBytes: number;
  outputPath: string;
}

export interface NativeSearchResult extends ProcessedPages {
  queries: SearchQuerySummary[];
  hits: NativeSearchHit[];
  /** Sizes of the pages that have returned hits. */
  pages: SearchPageSize[];
  ocrPages: number[];
}

export interface NativeScreenshotResult {
  screenshotDir: string;
  screenshots: NativeScreenshotMetadata[];
  totalBytes: number;
}

export interface NativeExecuteOptions {
  signal?: AbortSignal;
}

export interface NativeExecutor {
  execute(job: NativeParseJob, options?: NativeExecuteOptions): Promise<NativeParseResult>;
  execute(job: NativeSearchJob, options?: NativeExecuteOptions): Promise<NativeSearchResult>;
  execute(
    job: NativeScreenshotJob,
    options?: NativeExecuteOptions,
  ): Promise<NativeScreenshotResult>;
  dispose(): Promise<void>;
}
