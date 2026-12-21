import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import { PREVIEW_MAX_BYTES, PREVIEW_MAX_LINES } from "./constants.ts";
import { describeCoverage } from "./coverage.ts";
import { appendDoctorHint, isDependencySetupMessage } from "./deps.ts";
import { resolveDocumentTarget } from "./input.ts";
import { buildDocumentParsePlan } from "./liteparse-config.ts";
import {
  formatNativeExecutionError,
  NativeCancellationError,
  NativeExecutionError,
} from "./native-executor.ts";
import { DocumentParseSchema, prepareDocumentArgs, validateToolParams } from "./schema.ts";
import type {
  DocumentParseDetails,
  DocumentParseParams,
  NativeExecutor,
  NativeScreenshotResult,
} from "./types.ts";

function buildFriendlyErrorMessage(error: unknown, fallback: string): string {
  const message = formatNativeExecutionError(error, fallback);
  return isDependencySetupMessage(message) ? appendDoctorHint(message) : message;
}

async function readPreview(outputPath: string): Promise<{ preview: string; shortened: boolean }> {
  const handle = await open(outputPath, "r");
  try {
    const { size } = await handle.stat();
    const buffer = Buffer.allocUnsafe(Math.min(PREVIEW_MAX_BYTES, size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    const text = new StringDecoder("utf8").write(buffer.subarray(0, bytesRead));
    let lineEnd = -1;
    for (let line = 0; line < PREVIEW_MAX_LINES; line++) {
      lineEnd = text.indexOf("\n", lineEnd + 1);
      if (lineEnd === -1) break;
    }
    return {
      preview: lineEnd < 0 ? text : text.slice(0, lineEnd),
      shortened: bytesRead < size || (lineEnd >= 0 && lineEnd + 1 < text.length),
    };
  } finally {
    await handle.close();
  }
}

export function registerDocumentParseTool(pi: ExtensionAPI, executor: NativeExecutor): void {
  pi.registerTool({
    name: "document_parse",
    label: "Document Parse",
    description:
      "Extract selected pages to a temporary text or JSON file. Returns a preview and the path. To locate a phrase, use document_search.",
    promptSnippet:
      "Extract selected pages to a text or JSON file and get a preview. Use document_search to locate a phrase.",
    promptGuidelines: [
      "Use document_parse with pages to read or summarize a section. Use read on the saved file beyond the preview.",
      "Use document_search to locate text and document_screenshot to check a page visually.",
    ],
    parameters: DocumentParseSchema,
    prepareArguments: prepareDocumentArgs("document_parse", DocumentParseSchema),

    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
      if (signal?.aborted) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Coverage: unavailable\nDocument parsing was cancelled before it started.",
            },
          ],
          details: { contractVersion: 6 as const, coverage: "unavailable" as const },
        };
      }
      validateToolParams(rawParams, DocumentParseSchema);
      const params = rawParams as DocumentParseParams;
      const plan = buildDocumentParsePlan(params);
      const { dpi, outputFormat, password } = plan.parserConfig;
      const emit = (text: string) => onUpdate?.({ content: [{ type: "text", text }], details: {} });
      let outputDir: string | undefined;
      let savedPath: string | undefined;

      try {
        const input = await resolveDocumentTarget(params.path, ctx.cwd);
        outputDir = await mkdtemp(join(tmpdir(), "pi-document-parse-"));
        const outputPath = join(outputDir, outputFormat === "json" ? "parsed.json" : "parsed.txt");
        emit(`Parsing document: ${input.sourcePath}`);
        const parseResult = await executor.execute(
          {
            operation: "parse",
            inputPath: input.resolvedPath,
            stagingDir: join(outputDir, `.parse-${randomUUID()}`),
            outputPath,
            config: plan.parserConfig,
          },
          { signal },
        );
        savedPath = outputPath;
        emit(`Saved parsed output to ${outputPath}`);

        const coverage = describeCoverage(parseResult, plan.parserConfig, "parse");
        const lines = [
          `Parsed: ${input.sourcePath} | ${outputFormat}`,
          `Coverage: ${coverage.coverage} | ${coverage.label}`,
          `Saved: ${outputPath}`,
          ...coverage.notes,
        ];
        const warnings = plan.warnings;
        let screenshots: NativeScreenshotResult | undefined;
        const selection = plan.screenshotSelection;
        if (selection) {
          try {
            if (signal?.aborted) throw new NativeCancellationError();
            emit(`Rendering screenshots for ${selection.description}...`);
            screenshots = await executor.execute(
              {
                operation: "screenshot",
                inputPath: input.resolvedPath,
                stagingDir: join(outputDir, `.screenshot-${randomUUID()}`),
                outputDir: join(outputDir, "screenshots"),
                pages: selection.pageNumbers,
                dpi,
                password,
              },
              { signal },
            );
          } catch (error) {
            const reason = buildFriendlyErrorMessage(error, "Screenshot generation failed.");
            warnings.push(
              `screenshots failed. Parsed output is still available at ${outputPath}.\n${reason}`,
            );
          }
          if (screenshots) emit(`Saved screenshots to ${screenshots.screenshotDir}`);
        }
        for (const screenshot of screenshots?.screenshots ?? [])
          lines.push(`Screenshot p.${screenshot.pageNum}: ${screenshot.outputPath}`);
        for (const warning of warnings) lines.push(`Warning: ${warning}`);

        const { preview, shortened } = await readPreview(outputPath);
        if (preview.length > 0) lines.push(`Preview:\n${preview}`);
        if (shortened) lines.push(`Preview shortened. Use read on ${outputPath} for the rest.`);

        const details: DocumentParseDetails = {
          contractVersion: 6,
          coverage: coverage.coverage,
          coverageReasons: coverage.reasons,
          missingPages: coverage.missingPages,
          listsTruncated: coverage.listsTruncated,
          sourcePath: input.sourcePath,
          resolvedPath: input.resolvedPath,
          outputFormat,
          outputPath,
          outputDir,
          pageCount: parseResult.pageCount,
          pageNumbers: parseResult.pageNumbers,
          emptyPages: parseResult.emptyPages,
          totalPages: parseResult.totalPages,
          cached: parseResult.cached,
          screenshotCount: screenshots?.screenshots.length ?? 0,
          screenshotDir: screenshots?.screenshotDir,
          screenshotPathsPreview: screenshots?.screenshots.map((item) => item.outputPath),
          warnings: warnings.length > 0 ? warnings : undefined,
        };
        return { content: [{ type: "text" as const, text: lines.join("\n") }], details };
      } catch (error) {
        if (outputDir && !savedPath)
          await rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
        let message = buildFriendlyErrorMessage(error, "Document parsing failed.");
        if (!message.startsWith("Coverage: unavailable"))
          message = `Coverage: unavailable\n${message}`;
        if (savedPath) message += `\nParsed output was saved to ${savedPath}.`;
        const options = password ? undefined : { cause: error };
        if (error instanceof NativeExecutionError)
          throw new NativeExecutionError(error.code, message, options);
        const failure = new Error(message, options);
        if (error instanceof Error && "code" in error) Object.assign(failure, { code: error.code });
        throw failure;
      }
    },
  });
}
