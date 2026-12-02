import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanCommitMessage,
  extractCodeFromResponse,
  extractFirstCodeBlock,
  extractFirstCodeBlockInfo,
  renderPromptTemplate,
  splitFirstWord,
  stripMarkdownCodeFences,
  templateUsesVariable,
  trimDiffForPrompt,
} from '../../src/utils/text';

test('stripMarkdownCodeFences removes a wrapping fence only', () => {
  assert.equal(stripMarkdownCodeFences('```ts\nconst a = 1;\n```'), 'const a = 1;');
  assert.equal(stripMarkdownCodeFences('```c++\nint x;\n```'), 'int x;');
  assert.equal(stripMarkdownCodeFences('const a = 1;'), 'const a = 1;');
});

test('extractFirstCodeBlock finds a block surrounded by prose', () => {
  const md = 'Here you go:\n\n```python\ndef f():\n    return 1\n```\n\nThat is all.';
  assert.equal(extractFirstCodeBlock(md), 'def f():\n    return 1');
  assert.equal(extractFirstCodeBlock('no code here'), undefined);
});

test('extractFirstCodeBlockInfo returns the language tag', () => {
  assert.deepEqual(extractFirstCodeBlockInfo('x\n```rs\nfn main() {}\n```'), {
    code: 'fn main() {}',
    language: 'rs',
  });
  assert.deepEqual(extractFirstCodeBlockInfo('```\nplain\n```'), { code: 'plain', language: undefined });
});

test('extractCodeFromResponse prefers fenced code but falls back to raw text', () => {
  assert.equal(extractCodeFromResponse('```js\nlet a;\n```'), 'let a;');
  assert.equal(extractCodeFromResponse('Sure!\n```js\nlet a;\n```\nDone.'), 'let a;');
  assert.equal(extractCodeFromResponse('  let a;  '), 'let a;');
  assert.equal(extractCodeFromResponse('   '), '');
});

test('cleanCommitMessage strips fences, quotes, and preambles', () => {
  assert.equal(cleanCommitMessage('```\nfeat: add x\n```'), 'feat: add x');
  assert.equal(cleanCommitMessage('"fix: handle null"'), 'fix: handle null');
  assert.equal(
    cleanCommitMessage("Here's a commit message:\nfeat: add y   \n\nBody line.  "),
    'feat: add y\n\nBody line.'
  );
});

test('trimDiffForPrompt keeps whole lines and marks truncation', () => {
  const diff = Array.from({ length: 100 }, (_, i) => `+line ${i}`).join('\n');
  const trimmed = trimDiffForPrompt(diff, 200);
  assert.ok(trimmed.length <= 200 + 1);
  assert.match(trimmed, /diff truncated/);
  assert.ok(trimmed.split('\n')[0] === '+line 0');
  assert.equal(trimDiffForPrompt('short', 200), 'short');
});

test('renderPromptTemplate substitutes known placeholders only', () => {
  const out = renderPromptTemplate('Review ${language} in ${fileName}: ${selection} ${input} ${unknown}', {
    selection: 'SEL',
    file: 'FILE',
    fileName: 'a.ts',
    language: 'typescript',
    input: 'focus on perf',
  });
  assert.equal(out, 'Review typescript in a.ts: SEL focus on perf ${unknown}');
  assert.equal(templateUsesVariable('x ${input}', 'input'), true);
  assert.equal(templateUsesVariable('x', 'input'), false);
});

test('splitFirstWord separates a prompt name from its input', () => {
  assert.deepEqual(splitFirstWord('  review  check the loops\nplease '), {
    first: 'review',
    rest: 'check the loops\nplease',
  });
  assert.deepEqual(splitFirstWord(''), { first: '', rest: '' });
});
