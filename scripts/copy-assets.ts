// Build step: copies the non-TypeScript files under src/ (page templates, CSS, default mail body) next to the
// compiled JavaScript in dist/src/, where the code finds them relative to its own location (import.meta.url).
import { cpSync } from "node:fs";

cpSync("src", "dist/src", {
  recursive: true,
  // browser code is compiled separately (tsconfig.client.json)
  filter: (path) => !path.endsWith(".ts") && !path.endsWith("client"),
});
