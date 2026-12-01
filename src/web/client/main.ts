// Entry point of the browser code. Bundled by esbuild (npm run build:client) to /static/app.js.
// Every feature lives in its own file and only acts on pages that have its elements.
import { setupAutosubmit } from "./autosubmit.ts";

setupAutosubmit();
