// ESLint flat config (ESLint v9). Dashboard is a Next.js app using React +
// TypeScript. We use typescript-eslint's recommended preset plus a `.next`
// ignore; Next.js-specific rules are intentionally out of scope (Next's own
// build step surfaces the relevant ones).

import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      ".next/**",
      "drizzle/**",
      "next-env.d.ts",
      "**/*.d.ts",
    ],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts", "**/*.tsx"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      parserOptions: {
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
);
