// @ts-check

import { spawn } from "node:child_process";
import { access, mkdir, readdir, rm, stat } from "node:fs/promises";
import { constants as fsConstants, createWriteStream } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { TEARDOWN_LIMIT_MS, terminateProcessTree } from "./process-tree.mjs";

export const OFFICE_EXTENSIONS = new Set([
  ".doc",
  ".docx",
  ".dot",
  ".dotm",
  ".dotx",
  ".docm",
  ".odt",
  ".ott",
  ".rtf",
  ".pages",
  ".ppt",
  ".pptx",
  ".pptm",
  ".pot",
  ".potm",
  ".potx",
  ".odp",
  ".otp",
  ".key",
]);
export const SPREADSHEET_EXTENSIONS = new Set([
  ".xls",
  ".xlsx",
  ".xlsm",
  ".xlsb",
  ".ods",
  ".ots",
  ".csv",
  ".tsv",
  ".numbers",
]);

export const LIBREOFFICE_UNAVAILABLE =
  "LibreOffice is not installed or its executable was not found";
const LIBREOFFICE_PATH_ENV = "PI_DOCPARSER_LIBREOFFICE_PATH";
const CONVERSION_TIMEOUT_MS = 120_000;
const STDERR_MAX_BYTES = 64 * 1024;

// The executor opens a private write pipe at this fd, only for Office jobs.
export const OFFICE_TIMEOUT_FD = 5;
export const OFFICE_TIMEOUT_PIPE_ENV = "PI_DOCPARSER_INTERNAL_OFFICE_TIMEOUT";
export const OFFICE_TIMEOUT_MESSAGE_MAX_CHARS = 16 * 1024;

export class OfficeConversionError extends Error {
  /** @param {string} message @param {unknown} [cause] */
  constructor(message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "OfficeConversionError";
  }
}

class OfficeTeardownError extends OfficeConversionError {}

/** @param {string} inputPath */
export function needsOfficeConversion(inputPath) {
  const extension = extname(inputPath).toLowerCase();
  return OFFICE_EXTENSIONS.has(extension) || SPREADSHEET_EXTENSIONS.has(extension);
}

/** @param {string} path */
async function isExecutable(path) {
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Discover the exact executable used by both Doctor and the worker. */
export async function resolveLibreOfficeCommand() {
  const override = process.env[LIBREOFFICE_PATH_ENV]?.trim();
  if (override) {
    const path = resolve(override);
    if (await isExecutable(path)) return path;
    throw new OfficeConversionError(
      `${LIBREOFFICE_UNAVAILABLE}: ${LIBREOFFICE_PATH_ENV} points to "${path}".`,
    );
  }

  const windows = process.platform === "win32";
  const names = windows ? ["soffice.com", "soffice.exe"] : ["soffice", "libreoffice"];
  const directories = new Set(
    (process.env.PATH ?? process.env.Path ?? "")
      .split(delimiter)
      .map((entry) => entry.replace(/^"(.*)"$/u, "$1"))
      .filter(Boolean),
  );
  if (process.platform === "darwin") {
    directories.add("/Applications/LibreOffice.app/Contents/MacOS");
    directories.add(join(homedir(), "Applications/LibreOffice.app/Contents/MacOS"));
  } else if (windows) {
    for (const root of [
      process.env.ProgramW6432,
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
    ]) {
      if (root) directories.add(join(root, "LibreOffice", "program"));
    }
  }

  for (const directory of directories) {
    for (const name of names) {
      const path = resolve(directory, name);
      if (await isExecutable(path)) return path;
    }
  }
  throw new OfficeConversionError(
    `${LIBREOFFICE_UNAVAILABLE}. Install LibreOffice or set ${LIBREOFFICE_PATH_ENV}.`,
  );
}

export async function probeLibreOffice() {
  const command = await resolveLibreOfficeCommand();
  await runOfficeCommand(command, ["--headless", "--version"], 8_000);
  return command;
}

/** @param {string} filePath */
async function isReadableFile(filePath) {
  try {
    await access(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} inputPath @param {string} outputDir */
async function expectedPdf(inputPath, outputDir) {
  const directPath = join(outputDir, `${basename(inputPath, extname(inputPath))}.pdf`);
  if (await isReadableFile(directPath)) return directPath;
  const entries = await readdir(outputDir, { withFileTypes: true });
  const pdfs = entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".pdf"))
    .map((entry) => join(outputDir, entry.name));
  if (pdfs.length === 1) return pdfs[0];
  throw new OfficeConversionError("LibreOffice did not produce a PDF output.");
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {number} timeoutMs
 * @param {number} [workerTimeoutFd]
 */
export function runOfficeCommand(command, args, timeoutMs, workerTimeoutFd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "ignore", "pipe"],
      detached: workerTimeoutFd === undefined && process.platform !== "win32",
      windowsHide: true,
      env:
        workerTimeoutFd === undefined
          ? undefined
          : { ...process.env, [OFFICE_TIMEOUT_PIPE_ENV]: undefined },
    });
    const closeState = { closed: false };
    /** @type {Buffer[]} */
    const stderr = [];
    let stderrBytes = 0;
    let timedOut = false;
    const timer = setTimeout(async () => {
      timedOut = true;
      const message = `LibreOffice timed out after ${timeoutMs / 1000} seconds: "${command}".`;
      if (workerTimeoutFd !== undefined) {
        // Leave cleanup to the executor. Killing the worker group here would
        // race the timeout message and report a crash.
        const notice = createWriteStream("", { fd: workerTimeoutFd });
        notice.once("error", () => process.exit(1));
        notice.end(message);
        // Keep the worker alive if LibreOffice closes before the executor
        // reads the notice. If the executor stops responding, exit as a crash.
        setTimeout(() => process.exit(1), TEARDOWN_LIMIT_MS);
        return;
      }

      if (await terminateProcessTree(child, closeState, 0)) {
        reject(new OfficeConversionError(message));
      } else {
        child.stderr.destroy();
        child.unref();
        reject(new OfficeTeardownError(`${message} Process-tree teardown remained uncertain.`));
      }
    }, timeoutMs);
    timer.unref();

    child.on("error", (error) => {
      if (timedOut) return;
      clearTimeout(timer);
      reject(
        new OfficeConversionError(
          `Unable to start LibreOffice at "${command}": ${error.message}`,
          error,
        ),
      );
    });
    child.stderr.on("data", (chunk) => {
      if (stderrBytes >= STDERR_MAX_BYTES) return;
      const bounded = chunk.subarray(0, STDERR_MAX_BYTES - stderrBytes);
      stderr.push(bounded);
      stderrBytes += bounded.byteLength;
    });
    child.on("close", (code, signal) => {
      closeState.closed = true;
      if (timedOut) return;
      clearTimeout(timer);
      if (code === 0) {
        resolve(undefined);
        return;
      }
      const output = Buffer.concat(stderr).toString("utf8").trim();
      reject(
        new OfficeConversionError(
          `LibreOffice at "${command}" exited with ${signal ? `signal ${signal}` : `code ${code}`}.${output ? ` ${output}` : ""}`,
        ),
      );
    });
  });
}

/**
 * Converts an Office document to PDF in a worker-owned temporary profile and output directory.
 * @param {string} inputPath
 * @param {string} stagingDir
 */
export async function convertOfficeToPdf(inputPath, stagingDir) {
  if (!needsOfficeConversion(inputPath)) return inputPath;
  const command = await resolveLibreOfficeCommand();
  const root = resolve(stagingDir, "office-conversion");
  const outputDir = join(root, "output");
  const profileDir = join(root, "profile");
  await mkdir(root, { recursive: false });
  await mkdir(outputDir, { recursive: false });
  await mkdir(profileDir, { recursive: false });
  const profileUrl = pathToFileURL(profileDir).href;

  try {
    await runOfficeCommand(
      command,
      [
        "--headless",
        `-env:UserInstallation=${profileUrl}`,
        "--convert-to",
        "pdf",
        "--outdir",
        outputDir,
        inputPath,
      ],
      CONVERSION_TIMEOUT_MS,
      process.env[OFFICE_TIMEOUT_PIPE_ENV] === "1" ? OFFICE_TIMEOUT_FD : undefined,
    );
    const pdfPath = await expectedPdf(inputPath, outputDir);
    if (relative(root, pdfPath).startsWith("..")) {
      throw new OfficeConversionError("LibreOffice returned a PDF outside the job directory.");
    }
    return pdfPath;
  } catch (error) {
    if (!(error instanceof OfficeTeardownError)) {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}
