import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCommitMessagePrompt,
  buildEditPrompt,
  buildTestsPrompt,
  formatDiagnostics,
} from '../../src/prompts/prompts';

test('buildEditPrompt for fix lists diagnostics and asks for code only', () => {
  const prompt = buildEditPrompt('fix', 'typescript', 'const a: number = "x";', [
    { severity: 'error', line: 3, message: "Type 'string' is not assignable to type 'number'.", source: 'ts' },
  ]);
  assert.match(prompt, /\[error\] line 3 \(ts\): Type 'string'/);
  assert.match(prompt, /Return ONLY the corrected typescript code/);
  assert.match(prompt, /```typescript\nconst a: number = "x";\n```/);
});

test('buildEditPrompt for fix without diagnostics asks to find bugs', () => {
  assert.match(buildEditPrompt('fix', 'python', 'x = 1'), /Find and fix any bugs/);
});

test('buildTestsPrompt names the detected framework', () => {
  assert.match(buildTestsPrompt('typescript', 'src/a.ts', 'export const a = 1;', 'Vitest'), /Use Vitest/);
  assert.match(buildTestsPrompt('go', 'a.go', 'package a', undefined), /most common testing framework/);
});

test('buildCommitMessagePrompt matches repo style when subjects exist', () => {
  assert.match(buildCommitMessagePrompt('+a', ['fix: x', 'feat: y']), /- fix: x\n- feat: y/);
  assert.match(buildCommitMessagePrompt('+a'), /Conventional Commits/);
});

test('formatDiagnostics renders one line per problem', () => {
  assert.equal(
    formatDiagnostics([
      { severity: 'warning', line: 1, message: 'unused' },
      { severity: 'error', line: 2, message: 'boom', source: 'eslint' },
    ]),
    '- [warning] line 1: unused\n- [error] line 2 (eslint): boom'
  );
});
