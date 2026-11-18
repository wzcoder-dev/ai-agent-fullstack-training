import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodedMappings, TraceMap } from "@jridgewell/trace-mapping";
import v8toIstanbul from "v8-to-istanbul";

const root = fileURLToPath(new URL("../", import.meta.url));
const minimumLines = 80;
const minimumBranches = 70;

function node(args, env = process.env) {
  const result = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit", timeout: 60_000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Coverage step failed (exit ${result.status ?? result.signal}): ${args.join(" ")}`);
}

function tally(hits, threshold, metric) {
  if (!hits.length) throw new Error(`No coverage data for App.vue ${metric}.`);
  const covered = hits.filter(hit => hit > 0).length;
  const percent = covered / hits.length * 100;
  console.log(`App.vue ${metric}: ${percent.toFixed(2)}% (${covered}/${hits.length}), threshold ${threshold}%`);
  if (percent < threshold) process.exitCode = 1;
}

async function reportBrowserCoverage(rawPath) {
  const bundle = join(root, "dist-coverage", "assets", "index.js");
  const source = await readFile(bundle, "utf8");
  const sourcemap = JSON.parse(await readFile(`${bundle}.map`, "utf8"));
  const entries = JSON.parse(await readFile(rawPath, "utf8"));
  const entry = entries.find(item => new URL(item.url).pathname === "/assets/index.js");
  const appPath = path => path.replaceAll("\\", "/").endsWith("/src/App.vue");
  const appIndex = sourcemap.sources.findIndex(appPath);
  if (!entry || appIndex < 0) throw new Error("The browser bundle or App.vue source map is missing.");

  const converter = v8toIstanbul(bundle, 0, { source, sourceMap: { sourcemap } }, path => !appPath(path));
  await converter.load();
  converter.applyCoverage(entry.functions);
  const report = Object.values(converter.toIstanbul()).find(file => appPath(file.path));
  if (!report) throw new Error("Missing App.vue browser coverage.");

  // Count only lines Vue and esbuild actually mapped to the executed bundle.
  const mappedLines = new Set();
  for (const generatedLine of decodedMappings(new TraceMap(sourcemap))) {
    for (const segment of generatedLine) if (segment[1] === appIndex) mappedLines.add(segment[2] + 1);
  }
  const lineHits = Object.entries(report.s)
    .filter(([key]) => mappedLines.has(report.statementMap[key].start.line))
    .map(([, hits]) => hits);
  tally(lineHits, minimumLines, "mapped lines");
  tally(Object.values(report.b).flat(), minimumBranches, "V8 branches");
}

const captureDir = await mkdtemp(join(tmpdir(), "agent-trace-coverage-"));
try {
  node([
    "--test", "--experimental-test-coverage", `--test-coverage-lines=${minimumLines}`,
    `--test-coverage-branches=${minimumBranches}`, "tests/trace-data.test.mjs", "tests/trace-extension.test.mjs",
  ]);
  node(["scripts/web.mjs", "build", "--coverage"]);
  const rawPath = join(captureDir, "browser.json");
  node(["--test", "tests/web.test.mjs"], { ...process.env, TRACE_WEB_BASE_URL: "", TRACE_WEB_COVERAGE: rawPath });
  await reportBrowserCoverage(rawPath);
} finally {
  await rm(captureDir, { recursive: true, force: true });
}
