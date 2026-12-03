import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assemblePromptMessages,
  estimateTokens,
  trimHistoryToBudget,
  trimTextToTokens,
} from '../../src/context/tokenBudget';

test('estimateTokens counts ~3.5 characters per token and one per CJK character', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('123'), 1);
  assert.equal(estimateTokens('1234567'), 2);
  assert.equal(estimateTokens('12345678'), 3);
  assert.equal(estimateTokens('你好世界'), 4);
  assert.equal(estimateTokens('a你'), 2);
});

test('trimTextToTokens truncates long text with marker', () => {
  const longText = 'x'.repeat(500);
  const trimmed = trimTextToTokens(longText, 30);
  assert.ok(trimmed.length <= 120);
  assert.ok(trimmed.includes('truncated to fit context budget'));
});

test('trimHistoryToBudget preserves most recent turns', () => {
  const history = [
    { role: 'user' as const, content: 'a'.repeat(200) },
    { role: 'assistant' as const, content: 'b'.repeat(200) },
    { role: 'user' as const, content: 'latest question' },
  ];

  const kept = trimHistoryToBudget(history, 25);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].content, 'latest question');
});

test('assemblePromptMessages prioritizes snippets and enforces total token budget', () => {
  const messages = assemblePromptMessages({
    systemPrompt: 'System instructions.',
    userPrompt: 'Explain this function.',
    history: [
      { role: 'user', content: 'old '.repeat(200) },
      { role: 'assistant', content: 'reply '.repeat(200) },
      { role: 'user', content: 'recent turn' },
    ],
    contextSnippets: [
      { label: 'Open file', content: 'open '.repeat(400), priority: 3 },
      { label: 'Selected code', content: 'function sum(a, b) { return a + b; }', priority: 1 },
    ],
    contextLength: 1024,
    maxResponseTokens: 256,
  });

  assert.equal(messages[0].role, 'system');
  const lastMessage = messages[messages.length - 1];
  assert.equal(lastMessage.role, 'user');
  assert.ok(lastMessage.content.includes('Selected code'));
  assert.ok(lastMessage.content.includes('Explain this function.'));

  const totalTokens = messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
  assert.ok(totalTokens <= 1024 - 256);
});
