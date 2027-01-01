import js from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

const PG_ONLY_IN_DB =
  "Only packages/db imports pg (ADR 0003, ADR 0009). Use @partnersync/db so every query is unnamed and runs inside withOrg or transaction.";
const NO_PREPARE =
  "Named prepared statements must not be used: they fail on the Supabase transaction pooler (and on our PgBouncer twin). Send a plain query text and a values array.";

const NO_DB_IN_WEB =
  "apps/web has no database access and no business logic (CLAUDE.md, P1-12). Call the API through the same-origin proxy (src/lib/api.ts); import only @partnersync/contracts, and `can()` from @partnersync/domain to decide what to SHOW.";

const prepareCall = {
  selector: "CallExpression[callee.property.name='prepare']",
  message: NO_PREPARE,
};
const dynamicPgImport = {
  selector: "ImportExpression[source.value=/^pg(\\/.*)?$/]",
  message: PG_ONLY_IN_DB,
};

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      ".tools/**",
      "**/.turbo/**",
      "**/coverage/**",
      "**/.next/**",
      "**/next-env.d.ts",
    ],
  },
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
  {
    // apps/web: React hooks rules (rules of hooks, exhaustive dependencies, the React Compiler checks of
    // eslint-plugin-react-hooks 7), and no database access or API internals. This block restates the `pg` restriction
    // because a rule configured again for the same files replaces the earlier setting.
    files: ["apps/web/**/*.{js,mjs,ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      ...reactHooks.configs.flat.recommended.rules,
      "no-restricted-syntax": [
        "error",
        prepareCall,
        dynamicPgImport,
        {
          selector: "ImportExpression[source.value=/^@partnersync\\/(db|api)(\\/.*)?$/]",
          message: NO_DB_IN_WEB,
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "pg", message: PG_ONLY_IN_DB },
            { name: "@partnersync/db", message: NO_DB_IN_WEB },
            { name: "@partnersync/api", message: NO_DB_IN_WEB },
          ],
          patterns: [
            { group: ["pg/*"], message: PG_ONLY_IN_DB },
            { group: ["@partnersync/db/*", "@partnersync/api/*"], message: NO_DB_IN_WEB },
          ],
        },
      ],
    },
  },
);
