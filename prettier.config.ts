import type { Config } from "prettier"

export default {
  printWidth: 120,
  tabWidth: 2,
  proseWrap: "preserve",
  semi: false,
  singleQuote: false,
  quoteProps: "as-needed",
  bracketSpacing: true,
  arrowParens: "always",
  trailingComma: "all",
  endOfLine: "lf",
  overrides: [
    {
      files: ["*.json", "*.jsonc"],
      options: {
        trailingComma: "none",
        quoteProps: "preserve",
      },
    },
  ],
} satisfies Config
