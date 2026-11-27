import tseslint from 'typescript-eslint';
// Same syntax rules as the backend. The glob also permits checking it with this isolated toolchain.
export default [{
  files: ['**/*.ts'],
  languageOptions: { parser: tseslint.parser },
  rules: { 'no-debugger': 'error', 'no-unreachable': 'error', 'no-dupe-keys': 'error' },
}];
