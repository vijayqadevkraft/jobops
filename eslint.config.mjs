import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: ['dist/**/*', 'node_modules/**/*', '.agents/**/*', 'web/**/*', 'public/**/*', 'tools/**/*', 'tests/**/*']
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];
