import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_DPI, INLINE_PNG_MAX_BYTES, INLINE_PNG_TOTAL_MAX_BYTES } from "./constants.ts";
import { appendDoctorHint, isDependencySetupMessage } from "./deps.ts";
import { resolveDocumentTarget, resolveScreenshotSelection } from "./input.ts";
import { formatNativeExecutionError, NativeExecutionError } from "./native-executor.ts";
import { DocumentScreenshotSchema, prepareDocumentArgs, validateToolParams } from "./schema.ts";
import type {
  DocumentScreenshotDetails,
  NativeExecutor,
  NativeScreenshotMetadata,
} from "./types.ts";

async function readInlinePng(screenshot: NativeScreenshotMetadata): Promise<Buffer | string> {
  try {
    const handle = await open(screenshot.outputPath, "r");
    try {
      const fileStats = await handle.stat();
      if (!fileStats.isFile() || fileStats.size !== screenshot.bytes)
        return "saved PNG size changed";

      const image = Buffer.allocUnsafe(fileStats.size);
      const { bytesRead } = await handle.read(image, 0, image.byteLength, 0);
      if (bytesRead !== image.byteLength || (await handle.stat()).size !== fileStats.size)
        return "saved PNG changed while reading";
      return image;
    } finally {
      await handle.close();
    }
  } catch {
    return "could not read the PNG";
  }
}

async function inlineScreenshots(metadata: NativeScreenshotMetadata[]) {
  const images: Array<{ type: "image"; data: string; mimeType: "image/png" }> = [];
  const screenshots: DocumentScreenshotDetails["screenshots"] = [];
  const lines: string[] = [];
  const warnings: string[] = [];
  let rawTotal = 0;
  for (const screenshot of metadata) {
    const data =
      screenshot.bytes > INLINE_PNG_MAX_BYTES
        ? `over ${INLINE_PNG_MAX_BYTES / (1024 * 1024)} MiB`
        : rawTotal + screenshot.bytes > INLINE_PNG_TOTAL_MAX_BYTES
          ? `${INLINE_PNG_TOTAL_MAX_BYTES / (1024 * 1024)} MiB inline budget reached`
          : await readInlinePng(screenshot);

    let inlineIndex: number | null = null;
    let status: string;
    if (typeof data === "string") {
      status = `saved only (${data})`;
      warnings.push(
        `Page ${screenshot.pageNum} was not inlined: ${data}. Saved file: ${screenshot.outputPath}`,
      );
    } else {
      rawTotal += data.byteLength;
      images.push({ type: "image", mimeType: "image/png", data: data.toString("base64") });
      inlineIndex = images.length;
      status = `inline image ${inlineIndex}`;
    }
    lines.push(`p.${screenshot.pageNum} | ${status} | ${screenshot.outputPath}`);
    screenshots.push({ ...screenshot, inlineIndex });
  }
  return { images, screenshots, lines, warnings };
}

export function registerDocumentScreenshotTool(pi: ExtensionAPI, executor: NativeExecutor): void {
  pi.registerTool({
    name: "document_screenshot",
    label: "Document Screenshot",
    description:
      "View up to four pages as PNG images. Use for layout, formulas, figures and visual checks. To locate text first, use document_search.",
    promptSnippet:
      "View up to four pages as PNG images for visual checks. Use document_search to locate the pages if needed.",
    promptGuidelines: [
      "Use document_screenshot to check a chart, formula, scan, or quoted number on the relevant pages.",
      "Reuse paths and page numbers from document_search. Skip search if you already know the pages.",
      "Use read on the saved PNG path if the screenshot is not inline.",
    ],
    parameters: DocumentScreenshotSchema,
    prepareArguments: prepareDocumentArgs("document_screenshot", DocumentScreenshotSchema),

    async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
      if (signal?.aborted) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Coverage: unavailable\nDocument screenshot rendering was cancelled before it started.",
            },
          ],
          details: { contractVersion: 6 as const, coverage: "unavailable" as const },
        };
      }
      validateToolParams(rawParams, DocumentScreenshotSchema);
      const selection = resolveScreenshotSelection(rawParams.pages);
      const dpi = rawParams.dpi ?? DEFAULT_DPI;
      const password = rawParams.password;
      const emit = (text: string) => onUpdate?.({ content: [{ type: "text", text }], details: {} });
      let outputDir: string | undefined;

      try {
        const input = await resolveDocumentTarget(rawParams.path, ctx.cwd);
        outputDir = await mkdtemp(join(tmpdir(), "pi-document-screenshot-"));
        const screenshotDir = join(outputDir, "screenshots");
        emit(`Rendering screenshots for ${selection.description}...`);
        const result = await executor.execute(
          {
            operation: "screenshot",
            inputPath: input.resolvedPath,
            stagingDir: join(outputDir, `.screenshot-${randomUUID()}`),
            outputDir: screenshotDir,
            pages: selection.pageNumbers,
            dpi,
            password,
          },
          { signal },
        );
        const inline = await inlineScreenshots(result.screenshots);
        const lines = [
          `Rendered: ${input.sourcePath} | ${dpi} DPI`,
          `Coverage: complete | ${result.screenshots.length}/${selection.pageNumbers.length} selected pages saved`,
          ...inline.lines,
        ];
        const details: DocumentScreenshotDetails = {
          contractVersion: 6,
          coverage: "complete",
          sourcePath: input.sourcePath,
          resolvedPath: input.resolvedPath,
          outputDir,
          screenshotDir: result.screenshotDir,
          screenshots: inline.screenshots,
          warnings: inline.warnings.length > 0 ? inline.warnings : undefined,
        };
        return {
          content: [{ type: "text" as const, text: lines.join("\n") }, ...inline.images],
          details,
        };
      } catch (error) {
        if (outputDir) await rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
        let message = formatNativeExecutionError(error, "Screenshot generation failed.");
        if (isDependencySetupMessage(message)) message = appendDoctorHint(message);
        if (!message.startsWith("Coverage: unavailable"))
          message = `Coverage: unavailable\n${message}`;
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
