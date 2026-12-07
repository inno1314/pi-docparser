import type { Static } from "@earendil-works/pi-ai";

import { DocumentParseSchema } from "./schema.ts";

export type DocumentParseParams = Static<typeof DocumentParseSchema>;
export type DocumentOutputFormat = "text" | "json";
export type OcrEngine = "auto" | "vision" | "tesseract";

export type SearchMatchMode = "glob" | "substring" | "regex";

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

export interface DocumentParseDetails {
  sourcePath: string;
  resolvedPath: string;
  outputFormat: DocumentOutputFormat;
  outputPath: string;
  outputDir: string;
  pageCount: number;
  /** Pages in the whole document, or null when they could not be counted. */
  totalPages: number | null;
  /** Page text came from the page cache. */
  cached: boolean;
  screenshotCount: number;
  screenshotDir?: string;
  screenshotPathsPreview?: string[];
  warnings?: string[];
}

/** One searched document: its result with only the returned hits, or why it was skipped. */
export type DocumentSearchFile =
  | ({ sourcePath: string; resolvedPath: string } & NativeSearchResult)
  | { sourcePath: string; resolvedPath: string; error: string };

export interface DocumentSearchDetails {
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
  /** Some matches are not returned as detailed hits. */
  truncatedByCount: boolean;
  outputTruncated: boolean;
  warnings?: string[];
}

export interface DocumentScreenshotDetails {
  sourcePath: string;
  resolvedPath: string;
  outputDir: string;
  screenshotDir: string;
  screenshots: NativeScreenshotMetadata[];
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
  maxResults: number;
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

export interface NativeParseResult {
  pageCount: number;
  /** Pages in the whole document, or null when they could not be counted. */
  totalPages: number | null;
  outputBytes: number;
  outputPath: string;
  /** Page text came from the page cache. */
  cached: boolean;
}

export interface NativeSearchResult {
  pageCount: number;
  /** Pages in the whole document, or null when they could not be counted. */
  totalPages: number | null;
  queries: SearchQuerySummary[];
  hits: NativeSearchHit[];
  /** Sizes of the pages that have returned hits. */
  pages: SearchPageSize[];
  /** Pages with no extractable text: matches there cannot be found. */
  emptyPages: number[];
  ocrPages: number[];
  truncatedByCount: boolean;
  /** Page text came from the page cache. */
  cached: boolean;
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
