import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  { ignores: ["node_modules/", "data/", "coverage/", "dist/", "build-test/"] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      // Express needs all four parameters to recognise an error handler: allow _unused ones.
      // `const { gen, ...rest } = x` is how a key is left out: allow the unused sibling.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", ignoreRestSiblings: true },
      ],
    },
  },
);
