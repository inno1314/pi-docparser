// @ts-check

import { createRequire } from "node:module";

const NODE_FLOOR = "22.19.0";
const NODE_PATH_ENV = "PI_DOCPARSER_NODE_PATH";

export function nativeWorkerExecutable() {
  const override = process.env[NODE_PATH_ENV]?.trim();
  if (override) return override;
  // OMP can host extensions in Bun; the worker must still run under Node.
  return !process.versions.bun && process.release?.name === "node" ? process.execPath : "node";
}

export function nodeSetupHint() {
  const install =
    process.platform === "win32"
      ? "Install Node.js LTS with `winget install -e --id OpenJS.NodeJS.LTS`."
      : "Install a supported Node.js LTS release.";
  return `${install} Restart Pi or OMP to refresh PATH, or set ${NODE_PATH_ENV} to the full executable path.`;
}

export async function loadLiteParse() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (
    process.versions.bun ||
    process.release?.name !== "node" ||
    major < 22 ||
    (major === 22 && minor < 19)
  ) {
    const running = process.versions.bun ? `Bun ${process.versions.bun}` : process.version;
    throw new Error(
      `DocParser requires Node.js ${NODE_FLOOR} or newer; found ${running}. ${nodeSetupHint()}`,
    );
  }

  try {
    return await import("@llamaindex/liteparse");
  } catch (error) {
    let detail = error instanceof Error ? error.message : String(error);
    // LiteParse 2.10.1 hides the N-API loader's original error when probing packages.
    if (process.platform === "win32" && (process.arch === "x64" || process.arch === "arm64")) {
      const binding = `@llamaindex/liteparse-win32-${process.arch}-msvc`;
      try {
        const require = createRequire(import.meta.url);
        createRequire(require.resolve("@llamaindex/liteparse/package.json"))(binding);
      } catch (cause) {
        const loaderError = /** @type {NodeJS.ErrnoException} */ (cause);
        detail += ` ${binding}: ${loaderError.message}`;
        if (loaderError.code === "ERR_DLOPEN_FAILED") {
          detail +=
            " If Windows reports a missing runtime DLL, check the Microsoft Visual C++ Redistributable for this Node architecture.";
        }
      }
    }
    throw new Error(
      `Unable to load LiteParse for ${process.platform}/${process.arch}: ${detail} Reinstall DocParser with npm optional dependencies enabled; use a supported Node architecture.`,
      { cause: error },
    );
  }
}
