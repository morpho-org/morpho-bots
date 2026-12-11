export default {
  '*.{ts,tsx,mts,js,jsx,json,md,yaml,yml}': 'oxfmt --no-error-on-unmatched-pattern',
  '*.{ts,tsx,mts,js,jsx}': 'oxlint --fix --no-error-on-unmatched-pattern',
  '*.md': 'node packages/oxlint-plugin/src/check-markdown.ts',
  // Hook regressions break every agent session. The pipe tests use fixed paths, so don't
  // append the staged filenames.
  '.claude/scripts/*.sh': () => 'bash .claude/scripts/hook-tests.sh',
};
