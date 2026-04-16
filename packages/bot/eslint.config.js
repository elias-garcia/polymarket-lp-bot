// ESLint flat config (ESLint v9). Replaces the legacy .eslintrc format.
// Uses typescript-eslint's recommended preset with relaxed rules suited
// to the bot's style (explicit any forbidden by TS strict anyway, console
// logging is intentional inside the bot).

import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["node_modules/**", "dist/**", "drizzle/**", "**/*.d.ts"],
  },
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      parserOptions: {
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // TypeScript's strict + noUnusedLocals already covers most of this;
      // the eslint rule is noisy on destructuring so prefer an _-prefix
      // convention for deliberately unused args.
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      // The bot has legitimate uses of `any` in adapter boundaries where
      // external shapes are parsed via zod immediately after.
      "@typescript-eslint/no-explicit-any": "warn",
      // `prefer-const` fires spuriously on late-initialized `let` bindings
      // (declared at one scope, written later for shutdown closure capture
      // — they cannot be `const` without initializers). Disable.
      "prefer-const": "off",
    },
  },
  {
    files: ["tests/**/*.ts"],
    rules: {
      // Tests frequently stub globals / use loose typing for fixtures.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
    },
  },
);
