import test from 'node:test';
import assert from 'node:assert/strict';
import { charsForTokens, estimateTokens, trimTextToTokens } from '../../src/context/tokenBudget';
import { ConversationStore, type Conversation, type ConversationMemento } from '../../src/chatView/conversationStore';
import { shiftRange } from '../../src/edits/rangeTracker';
import {
  formatUntrackedFiles,
  languageIdForFence,
  renderPromptTemplateWithin,
  suggestTestFilePath,
} from '../../src/utils/text';
import { StreamingMarkdownState, stableMarkdownBoundary } from '../../src/webview/chat/streaming';

// ---------------------------------------------------------------------------------------------
// Streaming Markdown

test('stableMarkdownBoundary stops before open code fences and <think> blocks', () => {
  assert.equal(stableMarkdownBoundary('no blank line yet'), 0);
  const para = 'First paragraph.\n\nSecond';
  assert.equal(stableMarkdownBoundary(para), 'First paragraph.\n\n'.length);
  // A blank line inside an open fence is not a boundary.
  const fenced = 'Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;\n';
  assert.equal(stableMarkdownBoundary(fenced), 'Intro\n\n'.length);
  // Once the fence closes, the next blank line is.
  const closed = `${fenced}\`\`\`\n\nAfter`;
  assert.equal(stableMarkdownBoundary(closed), closed.length - 'After'.length);
  // A longer closing fence counts; a different fence character does not.
  assert.equal(stableMarkdownBoundary('~~~\n```\n\nx\n~~~~\n\ny'), '~~~\n```\n\nx\n~~~~\n\n'.length);
  const think = '<think>\nplan\n\nmore\n';
  assert.equal(stableMarkdownBoundary(think), 0);
  assert.equal(stableMarkdownBoundary(`${think}</think>\n\nAnswer`), `${think}</think>\n\n`.length);
});

test('StreamingMarkdownState renders finished blocks once and re-renders only the tail', () => {
  const s = new StreamingMarkdownState();
  assert.deepEqual(s.next('Hello'), { reset: false, append: '', tail: 'Hello' });
  assert.deepEqual(s.next('Hello world.\n\nNext'), { reset: false, append: 'Hello world.\n\n', tail: 'Next' });
  assert.deepEqual(s.next('Hello world.\n\nNext part'), { reset: false, append: '', tail: 'Next part' });
  assert.deepEqual(s.next('Hello world.\n\nNext part.\n\n- a'), { reset: false, append: 'Next part.\n\n', tail: '- a' });
  // Text that no longer extends what was rendered starts over.
  assert.deepEqual(s.next('Other\n\nx'), { reset: true, append: 'Other\n\n', tail: 'x' });
});

// ---------------------------------------------------------------------------------------------
// Conversation storage

class FakeMemento implements ConversationMemento {
  public readonly data = new Map<string, unknown>();
  public writes = 0;
  public get<T>(key: string): T | undefined {
    const v = this.data.get(key);
    return v === undefined ? undefined : (JSON.parse(JSON.stringify(v)) as T);
  }
  public update(key: string, value: unknown): Promise<void> {
    this.writes++;
    if (value === undefined) {
      this.data.delete(key);
    } else {
      this.data.set(key, JSON.parse(JSON.stringify(value)));
    }
    return Promise.resolve();
  }
}

function withMessage(c: Conversation, text: string): Conversation {
  c.messages.push({ id: `m${c.messages.length}`, role: 'user', parts: [{ kind: 'text', text }], llm: [{ role: 'user', content: text }] });
  c.title = text;
  return c;
}

test('ConversationStore keeps one key per conversation and shares live objects', async () => {
  const memento = new FakeMemento();
  const store = new ConversationStore(memento);
  const changed: string[] = [];
  store.onDidChange((id) => changed.push(id));

  const a = withMessage(store.create('ask'), 'first');
  await store.save(a);
  const b = withMessage(store.create('agent'), 'second');
  await store.save(b);
  assert.deepEqual(changed, [a.id, b.id]);
  assert.ok(memento.data.has(`localhostAI.conversation.${a.id}`));
  assert.ok(memento.data.has(`localhostAI.conversation.${b.id}`));
  assert.deepEqual(
    store.list().map((c) => c.title),
    ['second', 'first']
  );

  // Two views opening the same chat get the same object, so neither overwrites the other.
  assert.equal(store.get(a.id), store.get(a.id));
  assert.equal(store.get(a.id), a);

  // Saving one chat does not rewrite the other.
  const before = memento.get(`localhostAI.conversation.${b.id}`);
  withMessage(a, 'again');
  await store.save(a);
  assert.deepEqual(memento.get(`localhostAI.conversation.${b.id}`), before);

  // A fresh store (next session) reads them back.
  const reopened = new ConversationStore(memento);
  assert.equal(reopened.get(a.id)?.messages.length, 2);
  assert.equal(reopened.get('missing'), undefined);

  await store.delete(b.id);
  assert.ok(!memento.data.has(`localhostAI.conversation.${b.id}`));
  assert.deepEqual(
    store.list().map((c) => c.id),
    [a.id]
  );
  // Empty chats are never stored.
  await store.save(store.create('ask'));
  assert.equal(store.list().length, 1);
});

test('ConversationStore migrates the v1 single-key list and drops images from storage', async () => {
  const memento = new FakeMemento();
  const legacy: Conversation[] = [
    { id: 'c_old', title: 'Old chat', createdAt: 1, updatedAt: 5, mode: 'ask', messages: [] },
    {
      id: 'c_keep',
      title: 'Kept',
      createdAt: 1,
      updatedAt: 10,
      mode: 'ask',
      messages: [{ id: 'm', role: 'user', parts: [{ kind: 'text', text: 'hi' }], llm: [{ role: 'user', content: 'hi' }] }],
    },
  ];
  await memento.update('localhostAI.conversations.v1', legacy);
  const store = new ConversationStore(memento);
  assert.deepEqual(
    store.list().map((c) => c.id),
    ['c_keep']
  );
  assert.equal(store.get('c_keep')?.title, 'Kept');
  await store.save(withMessage(store.get('c_keep')!, 'more'));
  assert.equal(memento.data.has('localhostAI.conversations.v1'), false);
  assert.ok(memento.data.has('localhostAI.conversation.c_keep'));

  const c = store.get('c_keep')!;
  c.messages.push({
    id: 'img',
    role: 'user',
    parts: [{ kind: 'text', text: 'see' }],
    llm: [{ role: 'user', content: 'see', images: [{ mimeType: 'image/png', data: 'AAAA' }] } as never],
  });
  await store.save(c);
  const stored = memento.get<Conversation>('localhostAI.conversation.c_keep')!;
  assert.equal((stored.messages.at(-1)!.llm[0] as { images?: unknown }).images, undefined);
});

test('ConversationStore keeps at most 50 conversations', async () => {
  const memento = new FakeMemento();
  const store = new ConversationStore(memento);
  const ids: string[] = [];
  for (let i = 0; i < 52; i++) {
    const c = withMessage(store.create('ask'), `chat ${i}`);
    ids.push(c.id);
    await store.save(c);
    await new Promise((r) => setTimeout(r, 1));
  }
  assert.equal(store.list().length, 50);
  assert.ok(!memento.data.has(`localhostAI.conversation.${ids[0]}`));
  assert.ok(memento.data.has(`localhostAI.conversation.${ids[51]}`));
});

// ---------------------------------------------------------------------------------------------
// Tokens and prompts

test('charsForTokens and trimTextToTokens follow the estimator', () => {
  const text = 'x'.repeat(700);
  assert.equal(estimateTokens(text), 200);
  assert.equal(charsForTokens(text, 300), 700);
  assert.equal(charsForTokens(text, 100), 350);
  const cjk = '字'.repeat(100);
  assert.equal(charsForTokens(cjk, 10), 10);
  const trimmed = trimTextToTokens('word '.repeat(400), 100);
  assert.ok(estimateTokens(trimmed) <= 110, `trimmed to ${estimateTokens(trimmed)} tokens`);
});

test('renderPromptTemplateWithin shortens the code, never the instruction', () => {
  const vars = { selection: 'a'.repeat(7000), file: '', fileName: 'x.ts', language: 'typescript', input: 'keep me' };
  const template = 'Explain ${selection} please. Note: ${input}';
  assert.equal(renderPromptTemplateWithin(template, { ...vars, selection: 'short' }, 1000), 'Explain short please. Note: keep me');
  const out = renderPromptTemplateWithin(template, vars, 500)!;
  assert.ok(out.endsWith('please. Note: keep me'));
  assert.ok(estimateTokens(out) <= 500);
  assert.match(out, /truncated/);
  // No room even for the instruction.
  assert.equal(renderPromptTemplateWithin(template, vars, 20), undefined);
});

test('languageIdForFence maps common fence tags', () => {
  assert.equal(languageIdForFence('ts'), 'typescript');
  assert.equal(languageIdForFence('Bash'), 'shellscript');
  assert.equal(languageIdForFence('c#'), 'csharp');
  assert.equal(languageIdForFence('go'), 'go');
  assert.equal(languageIdForFence(undefined), undefined);
});

test('suggestTestFilePath follows each language convention', () => {
  assert.equal(suggestTestFilePath('/p/src/util.ts', 'typescript'), '/p/src/util.test.ts');
  assert.equal(suggestTestFilePath('C:\\p\\app.jsx', 'javascriptreact'), 'C:\\p\\app.test.jsx');
  assert.equal(suggestTestFilePath('/p/pkg/parse.py', 'python'), '/p/pkg/test_parse.py');
  assert.equal(suggestTestFilePath('/p/parse.go', 'go'), '/p/parse_test.go');
  assert.equal(suggestTestFilePath('/p/src/Parser.java', 'java'), '/p/src/ParserTest.java');
  assert.equal(suggestTestFilePath('/p/Parser.cs', 'csharp'), '/p/ParserTests.cs');
  assert.equal(suggestTestFilePath('/p/lib.rs', 'rust'), undefined);
  assert.equal(suggestTestFilePath('/p/util.test.ts', 'typescript'), undefined);
  assert.equal(suggestTestFilePath('/p/test_parse.py', 'python'), undefined);
});

test('formatUntrackedFiles renders new-file diffs', () => {
  assert.equal(
    formatUntrackedFiles([
      { path: 'src/new.ts', content: 'export const a = 1;\r\nexport const b = 2;\n', truncated: false },
      { path: '.env' },
      { path: 'big.txt', content: 'x', truncated: true },
    ]),
    [
      'diff --git a/src/new.ts b/src/new.ts',
      'new file (untracked)',
      '--- /dev/null',
      '+++ b/src/new.ts',
      '+export const a = 1;',
      '+export const b = 2;',
      'diff --git a/.env b/.env',
      'new file (untracked)',
      '--- /dev/null',
      '+++ b/.env',
      '[contents not shown]',
      'diff --git a/big.txt b/big.txt',
      'new file (untracked)',
      '--- /dev/null',
      '+++ b/big.txt',
      '+x',
      '[truncated]',
    ].join('\n')
  );
  assert.equal(formatUntrackedFiles([]), '');
});

// ---------------------------------------------------------------------------------------------
// Inline chat range tracking

test('shiftRange follows edits before the range and gives up on overlapping ones', () => {
  const r = { start: 10, end: 20 };
  const ins = (at: number, text: string) => ({ rangeOffset: at, rangeLength: 0, text });
  const del = (at: number, length: number) => ({ rangeOffset: at, rangeLength: length, text: '' });
  assert.deepEqual(shiftRange(r, [ins(0, 'abc')]), { start: 13, end: 23 });
  assert.deepEqual(shiftRange(r, [del(2, 5)]), { start: 5, end: 15 });
  assert.deepEqual(shiftRange(r, [ins(25, 'x'), del(20, 3)]), r);
  assert.deepEqual(shiftRange(r, [ins(10, 'ab')]), { start: 12, end: 22 }, 'insert at the start goes before');
  assert.deepEqual(shiftRange(r, [ins(20, 'ab')]), r, 'insert at the end goes after');
  assert.equal(shiftRange(r, [ins(15, 'x')]), undefined);
  assert.equal(shiftRange(r, [del(5, 6)]), undefined);
  // Multi-cursor: both changes refer to the original text.
  assert.deepEqual(shiftRange(r, [ins(0, 'a'), ins(30, 'b'), ins(5, 'cc')]), { start: 13, end: 23 });
  // Cursor position (empty range): typing at the cursor pushes it along.
  assert.deepEqual(shiftRange({ start: 4, end: 4 }, [ins(4, 'xy')]), { start: 6, end: 6 });
});
