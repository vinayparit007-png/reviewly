// Baseline rules: bug-finding only, no style. We deliberately do NOT load the repo's
// eslint config — it is JavaScript and would run untrusted code with our privileges.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default [
  { languageOptions: { globals: { ...globals.node, ...globals.browser } } },
  js.configs.recommended,
  ...tseslint.configs.recommended.map((c) => ({ ...c, files: ["**/*.{ts,tsx,mts,cts}"] })),
  {
    rules: {
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": "warn",
      "@typescript-eslint/no-explicit-any": "off",
      "no-undef": "off", // without the project's types/deps this is mostly noise
      eqeqeq: ["warn", "smart"],
      "no-eval": "error",
      "no-implied-eval": "error",
      "no-unsafe-finally": "error",
      "no-self-compare": "error",
      "no-unreachable-loop": "error",
      "require-atomic-updates": "off",
    },
  },
];
