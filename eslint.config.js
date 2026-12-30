import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import eslintConfigPrettier from "eslint-config-prettier";

const STEP_LOG_MESSAGE = "The runner obeys commands in the step log: write to it with src/log.ts.";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  eslintConfigPrettier,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Functional style — no mutable state
      "no-param-reassign": ["error", { props: true }],
      "prefer-const": "error",
      "no-var": "error",

      // TypeScript-specific
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          destructuredArrayIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "separate-type-imports" },
      ],
      "@typescript-eslint/consistent-type-exports": "error",
      "@typescript-eslint/no-import-type-side-effects": "error",

      // Pure function guard — ban console
      "no-console": "error",
    },
  },
  {
    files: ["src/**/*.ts"],
    ignores: ["src/log.ts", "src/**/*.test.ts", "src/test-setup.ts", "src/test-util.ts"],
    rules: {
      "no-restricted-properties": [
        "error",
        { object: "process", property: "stderr", message: STEP_LOG_MESSAGE },
      ],
      "no-restricted-imports": [
        "error",
        ...["process", "node:process", "console", "node:console"].map((name) => ({
          name,
          message: STEP_LOG_MESSAGE,
        })),
      ],
    },
  },
  {
    // Test files: loosen some rules
    files: ["src/**/*.test.ts"],
    rules: {
      "no-console": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  {
    ignores: ["dist/", "node_modules/"],
  },
);
