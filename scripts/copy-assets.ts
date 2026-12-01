// Build step: copies the non-TypeScript files under src/ (page templates, CSS, default mail body) next to the
// compiled JavaScript in <outDir>/src/, where the code finds them relative to its own location (import.meta.url).
// usage: node <outDir>/scripts/copy-assets.js [outDir]   (default: dist)
import { cpSync } from "node:fs";

const outDir = process.argv[2] ?? "dist";
cpSync("src", `${outDir}/src`, {
  recursive: true,
  // browser code is compiled separately (tsconfig.client.json)
  filter: (path) => !path.endsWith(".ts") && !path.endsWith("client"),
});
