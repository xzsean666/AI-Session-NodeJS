import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    clean: true,
    minify: true,
    sourcemap: false,
    splitting: false,
    platform: "node",
    target: "node20",
    external: ["node:sqlite"],
  },
  {
    entry: {
      core: "src/core.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    clean: false,
    minify: true,
    sourcemap: false,
    splitting: false,
    platform: "neutral",
    target: "es2022",
    treeshake: true,
  },
  {
    entry: {
      "tools/webagent": "src/tools/webagent.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    clean: false,
    minify: true,
    sourcemap: false,
    splitting: false,
    platform: "node",
    target: "node20",
    external: [/^webagent-kit(\/.*)?$/],
  },
]);
