import js from "@eslint/js";
import vue from "eslint-plugin-vue";
import globals from "globals";

export default [
  { ...js.configs.recommended, files: ["scripts/*.mjs", "tests/*.mjs"] },
  { files: ["scripts/*.mjs", "tests/*.mjs"], languageOptions: { globals: { ...globals.node, ...globals.browser } } },
  ...vue.configs["flat/essential"],
  {
    files: ["src/*.vue"],
    languageOptions: {
      // vue-tsc checks the TypeScript block and template expressions.
      parserOptions: { parser: false },
    },
    rules: { "vue/block-order": "error", "vue/no-v-html": "error" },
  },
];
