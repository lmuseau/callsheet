// @ts-check
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // Config files sit outside the `src` tsconfig project, so the type-aware
  // rules cannot parse them.
  { ignores: ["dist/**", "node_modules/**", "eslint.config.js", "vitest.config.ts"] },
  js.configs.recommended,
  // Type-checked rules — the ones that catch floating promises and unsafe `any`
  // flowing into the crypto and storage paths. This is what the TypeScript 5.9
  // pin buys us: typescript-eslint's peer range is >=4.8.4 <6.1.0.
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": [
        "error",
        { prefer: "type-imports", fixStyle: "inline-type-imports" },
      ],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // A dropped promise in the job pipeline is a silently unpublished post.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  {
    files: ["**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
);
