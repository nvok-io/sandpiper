/** @type {import('prettier').Config & import('prettier-plugin-tailwindcss').PluginOptions} */
const config = {
  trailingComma: 'all',
  tabWidth: 2,
  semi: false,
  singleQuote: true,
  printWidth: 100,
  plugins: ['@ianvs/prettier-plugin-sort-imports', 'prettier-plugin-tailwindcss'],
  importOrder: [
    '^next(/(.*))*$',
    '^react$',
    '<BUILTIN_MODULES>',
    '<THIRD_PARTY_MODULES>',
    '<THIRD_PARTY_MODULES>^(@)',
    '^context/(.*)$',
    '',
    '^@/(.*)$',
    '',
    '^./(.*)$',
    '',
    '.types$',
    '<TYPES>^(node:)',
    '<TYPES>',
    '<TYPES>^types/(.*)$',
  ],
  importOrderParserPlugins: ['typescript', 'jsx', 'decorators-legacy'],
  importOrderTypeScriptVersion: '5.0.0',
  importOrderCaseSensitive: false,
  tailwindStylesheet: './src/styles/globals.css',
  overrides: [
    {
      files: ['*.md'],
      options: {
        parser: 'markdown',
        proseWrap: 'always',
      },
    },
  ],
}

export default config
