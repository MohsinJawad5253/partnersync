import js from "@eslint/js";
import tseslint from "typescript-eslint";

const PG_ONLY_IN_DB =
  "Only packages/db imports pg (ADR 0003, ADR 0009). Use @partnersync/db so every query is unnamed and runs inside withOrg or transaction.";
const NO_PREPARE =
  "Named prepared statements must not be used: they fail on the Supabase transaction pooler (and on our PgBouncer twin). Send a plain query text and a values array.";

const prepareCall = {
  selector: "CallExpression[callee.property.name='prepare']",
  message: NO_PREPARE,
};
const dynamicPgImport = {
  selector: "ImportExpression[source.value=/^pg(\\/.*)?$/]",
  message: PG_ONLY_IN_DB,
};

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", ".tools/**", "**/.turbo/**", "**/coverage/**"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    // Node scripts (tools/, config files) run on Node 24, which provides these globals.
    files: ["**/*.js", "**/*.mjs"],
    languageOptions: {
      globals: {
        process: "readonly",
        console: "readonly",
        fetch: "readonly",
        AbortSignal: "readonly",
        URL: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
      },
    },
  },
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },
  {
    // Only packages/db (and developer tools and throwaway spikes) may import pg.
    files: ["**/*.{js,mjs,cjs,ts,tsx}"],
    ignores: ["packages/db/**", "tools/**", "spikes/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [{ name: "pg", message: PG_ONLY_IN_DB }],
          patterns: [{ group: ["pg/*"], message: PG_ONLY_IN_DB }],
        },
      ],
    },
  },
  {
    files: ["apps/**/*.{js,mjs,cjs,ts,tsx}", "packages/**/*.{js,mjs,cjs,ts,tsx}"],
    ignores: ["packages/db/**"],
    rules: { "no-restricted-syntax": ["error", prepareCall, dynamicPgImport] },
  },
  {
    files: ["packages/db/**/*.{js,mjs,cjs,ts,tsx}"],
    rules: { "no-restricted-syntax": ["error", prepareCall] },
  },
);
