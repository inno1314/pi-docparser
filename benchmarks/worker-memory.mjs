// Preloaded only during timed searches. Node reports the peak RSS in KiB.
import { writeFileSync } from "node:fs";
import { basename } from "node:path";

if (basename(process.argv[1] ?? "") === "native-worker.mjs") {
  process.once("exit", () => {
    writeFileSync(process.env.DOCPARSER_BENCH_RSS, String(process.resourceUsage().maxRSS));
  });
}
