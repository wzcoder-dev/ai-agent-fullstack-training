import { copyFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build, context } from "esbuild";
import { compileScript, parse } from "vue/compiler-sfc";

const root = fileURLToPath(new URL("../", import.meta.url));
const [mode, ...args] = process.argv.slice(2);
if (!["build", "dev", "preview"].includes(mode)) throw new Error("Expected build, dev or preview.");
const { values } = parseArgs({ args, options: {
  host: { type: "string", default: "127.0.0.1" },
  port: { type: "string", default: mode === "dev" ? "5173" : "4173" },
  strictPort: { type: "boolean" },
  coverage: { type: "boolean" },
} });
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port > 65_535) {
  throw new Error("--port must be an integer from 0 to 65535.");
}
const outputDirectory = { dev: "dist-dev", build: "dist", preview: "dist" }[mode];
const outdir = join(root, values.coverage ? "dist-coverage" : outputDirectory);

const vueSfc = {
  name: "vue-sfc",
  setup(builder) {
    builder.onLoad({ filter: /\.vue$/ }, async ({ path }) => {
      const source = await readFile(path, "utf8");
      const { descriptor, errors } = parse(source, { filename: path });
      if (errors.length) throw new Error(errors.map(String).join("\n"));
      const compiled = compileScript(descriptor, { id: "agent-trace-app", inlineTemplate: true, sourceMap: true });
      const map = Buffer.from(JSON.stringify(compiled.map)).toString("base64");
      return {
        contents: `${compiled.content}\n//# sourceMappingURL=data:application/json;base64,${map}`,
        loader: "ts",
        resolveDir: dirname(path),
        watchFiles: [path],
      };
    });
  },
};

const options = {
  absWorkingDir: root,
  entryPoints: { "assets/index": "src/main.ts" },
  outdir,
  bundle: true,
  format: "esm",
  target: "es2022",
  loader: { ".jsonl": "text" },
  plugins: [vueSfc],
  minify: mode === "build" && !values.coverage,
  sourcemap: values.coverage ? "external" : false,
  define: {
    "process.env.NODE_ENV": JSON.stringify(mode === "dev" ? "development" : "production"),
    __VUE_OPTIONS_API__: "true",
    __VUE_PROD_DEVTOOLS__: "false",
    __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false",
  },
};

if (mode === "preview") {
  await readFile(join(outdir, "index.html"));
} else {
  await mkdir(outdir, { recursive: true });
  await copyFile(join(root, "index.html"), join(outdir, "index.html"));
}

if (mode === "build") {
  await build(options);
} else {
  const server = await context(mode === "dev" ? options : { absWorkingDir: root });
  try {
    if (mode === "dev") await server.watch();
    const address = await server.serve({ host: values.host, port, servedir: outdir });
    const host = values.host.includes(":") ? `[${values.host}]` : values.host;
    console.log(`Local: http://${host}:${address.port}/`);
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => { void server.dispose(); });
  } catch (error) {
    await server.dispose();
    throw error;
  }
}
