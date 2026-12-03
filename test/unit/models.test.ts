import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { modelNoticeFor, visionUnsupportedError } from '../../src/chatView/errorPresenter';
import {
  bestSnippets,
  cleanInlineCompletion,
  formatCrossFileContext,
  lineComment,
  parameterBillions,
  pickFimModel,
  sameLanguageFamily,
  type FimCandidate,
} from '../../src/completions/fimContext';
import { contextMeter, imageMimeForPath, IMAGE_TOKEN_ESTIMATE, validateImageDataUrl } from '../../src/context/media';
import {
  buildNextEditMessages,
  lineHunk,
  parseNextEditReply,
  proposeHunk,
  recordEdit,
} from '../../src/edits/nextEdit';
import { LocalHostAiError } from '../../src/provider/errors';
import { isValidModelName, parsePullLine, pullOllamaModel, unloadOllamaModel } from '../../src/provider/ollamaAdmin';
import { OpenAiCompatibleClient } from '../../src/provider/openAiCompatibleClient';
import { extractUsage } from '../../src/provider/sseParser';
import { TextToolCallGuard } from '../../src/provider/toolCalls';
import { noopLogger } from '../../src/utils/logger';

function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => handler(req, res, body));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}/v1` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  return new Promise((resolve) => server.close(() => resolve()));
}

// ---------------------------------------------------------------------------------------------
// Images

const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('validateImageDataUrl accepts small supported images and rejects the rest', () => {
  const ok = validateImageDataUrl(PNG_1PX);
  assert.ok('mime' in ok && ok.mime === 'image/png' && ok.bytes > 0);
  assert.ok('error' in validateImageDataUrl('data:image/svg+xml;base64,PHN2Zz4='));
  assert.ok('error' in validateImageDataUrl('data:text/plain;base64,aGk='));
  assert.ok('error' in validateImageDataUrl('https://example.com/a.png'));
  const huge = `data:image/png;base64,${'A'.repeat(12 * 1024 * 1024)}`;
  assert.match(String((validateImageDataUrl(huge) as { error: string }).error), /limit/);
});

test('imageMimeForPath maps image extensions only', () => {
  assert.equal(imageMimeForPath('docs/Screen Shot.PNG'), 'image/png');
  assert.equal(imageMimeForPath('a/b.jpeg'), 'image/jpeg');
  assert.equal(imageMimeForPath('a/b.webp'), 'image/webp');
  assert.equal(imageMimeForPath('a/b.svg'), undefined);
  assert.equal(imageMimeForPath('README'), undefined);
});

test('chat requests send images in the OpenAI vision format and ask for usage', async () => {
  let received: { messages?: unknown[]; stream_options?: unknown } = {};
  const { server, baseUrl } = await startMockServer((_req, res, body) => {
    received = JSON.parse(body);
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('data: {"choices":[{"delta":{"content":"A red dot."}}]}\n\n');
    res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n');
    res.write('data: {"choices":[],"usage":{"prompt_tokens":321,"completion_tokens":4}}\n\n');
    res.end('data: [DONE]\n\n');
  });
  try {
    const client = new OpenAiCompatibleClient({ id: 'ollama', label: 'Ollama', baseUrl }, noopLogger);
    const result = await client.streamChat(
      {
        model: 'gemma3:4b',
        messages: [{ role: 'user', content: 'What is this?', images: [PNG_1PX] }],
        temperature: 0,
        maxTokens: 32,
      },
      { onToken: () => undefined }
    );
    assert.equal(result.content, 'A red dot.');
    assert.deepEqual(result.usage, { promptTokens: 321, completionTokens: 4 });
    assert.deepEqual(received.stream_options, { include_usage: true });
    assert.deepEqual(received.messages, [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What is this?' },
          { type: 'image_url', image_url: { url: PNG_1PX } },
        ],
      },
    ]);
  } finally {
    await closeServer(server);
  }
});

test('custom servers are not sent stream_options, and text-only messages stay strings', async () => {
  let received: { messages?: Array<{ content: unknown }>; stream_options?: unknown } = {};
  const { server, baseUrl } = await startMockServer((_req, res, body) => {
    received = JSON.parse(body);
    res.setHeader('Content-Type', 'text/event-stream');
    res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  try {
    const client = new OpenAiCompatibleClient({ id: 'custom', label: 'Custom', baseUrl }, noopLogger);
    const result = await client.streamChat(
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], temperature: 0, maxTokens: 8 },
      { onToken: () => undefined }
    );
    assert.equal(result.usage, undefined);
    assert.equal(received.stream_options, undefined);
    assert.equal(received.messages?.[0].content, 'hi');
  } finally {
    await closeServer(server);
  }
});

test('extractUsage reads OpenAI usage and ignores junk', () => {
  assert.deepEqual(extractUsage({ usage: { prompt_tokens: 10, completion_tokens: 2 } }), {
    promptTokens: 10,
    completionTokens: 2,
  });
  assert.deepEqual(extractUsage({ usage: { prompt_tokens: 10 } }), { promptTokens: 10, completionTokens: 0 });
  assert.equal(extractUsage({ usage: null }), undefined);
  assert.equal(extractUsage({ choices: [] }), undefined);
  assert.equal(extractUsage('x'), undefined);
});

test('vision errors and notices offer vision models', () => {
  const ctx = {
    mode: 'ask' as const,
    modelLabel: 'qwen2.5-coder:7b',
    toolModels: [],
    chatModels: [],
    visionModels: [{ key: 'ollama::gemma3:4b', label: 'gemma3:4b' }],
  };
  const err = visionUnsupportedError(ctx);
  assert.equal(err.code, 'VISION_UNSUPPORTED');
  assert.equal(err.actions[0].modelKey, 'ollama::gemma3:4b');
  const caps = { chat: true, tools: 'native' as const, vision: false, thinking: false };
  assert.match(modelNoticeFor('ask', 'qwen2.5-coder:7b', caps, ctx, 2)?.text ?? '', /can't see images/);
  assert.equal(modelNoticeFor('ask', 'qwen2.5-coder:7b', caps, ctx, 0), undefined);
  assert.equal(modelNoticeFor('ask', 'gemma3', { ...caps, vision: true }, ctx, 1), undefined);
  assert.match(visionUnsupportedError({ ...ctx, visionModels: [] }).hint ?? '', /ollama pull gemma3/);
});

// ---------------------------------------------------------------------------------------------
// Context meter

test('contextMeter uses the server count when known, else an estimate', () => {
  assert.equal(contextMeter([], 100, 8192), undefined);
  assert.equal(contextMeter([{ role: 'user', text: 'hi' }], 100, undefined), undefined);

  const estimated = contextMeter([{ role: 'user', text: 'x'.repeat(400), imageCount: 1 }], 50, 8192);
  assert.ok(estimated && estimated.estimated && estimated.used > 50 + IMAGE_TOKEN_ESTIMATE);

  const counted = contextMeter(
    [
      { role: 'user', text: 'hello' },
      { role: 'assistant', text: 'world', usage: { promptTokens: 900, completionTokens: 100 } },
    ],
    50,
    8192
  );
  assert.deepEqual(counted, { used: 1000, limit: 8192, estimated: false });

  const after = contextMeter(
    [
      { role: 'assistant', text: 'a', usage: { promptTokens: 900, completionTokens: 100 } },
      { role: 'user', text: 'y'.repeat(40) },
      { role: 'assistant', text: '', pending: true, usage: { promptTokens: 1, completionTokens: 1 } },
    ],
    50,
    8192
  );
  assert.ok(after && after.estimated && after.used > 1000);
});

// ---------------------------------------------------------------------------------------------
// Autocomplete model and cross-file context

const fimModel = (id: string, caps: Partial<FimCandidate['caps']> = {}): FimCandidate => ({
  providerId: 'ollama',
  id,
  caps: { chat: true, fim: true, source: 'server', ...caps },
});

test('parameterBillions reads sizes from metadata or the model name', () => {
  assert.equal(parameterBillions('1.5B'), 1.5);
  assert.equal(parameterBillions('500M'), 0.5);
  assert.equal(parameterBillions(undefined, 'qwen2.5-coder:3b'), 3);
  assert.equal(parameterBillions(undefined, 'mystery'), 7);
});

test('pickFimModel prefers the setting, then small loaded FIM models', () => {
  const models = [
    fimModel('qwen2.5-coder:32b', { parameterSize: '32B', loaded: true }),
    fimModel('qwen2.5-coder:7b', { parameterSize: '7.6B' }),
    fimModel('qwen2.5-coder:1.5b', { parameterSize: '1.5B' }),
    fimModel('starcoder2:3b', { parameterSize: '3B', loaded: true }),
    fimModel('llama3.1:8b', { fim: false, parameterSize: '8B' }),
  ];
  assert.equal(pickFimModel(models, '')?.id, 'starcoder2:3b');
  assert.equal(pickFimModel(models.filter((m) => !m.caps.loaded), '')?.id, 'qwen2.5-coder:1.5b');
  assert.equal(pickFimModel(models, 'ollama:qwen2.5-coder:7b')?.id, 'qwen2.5-coder:7b');
  assert.equal(pickFimModel(models, 'llama3.1:8b')?.id, 'llama3.1:8b');
  assert.equal(pickFimModel(models, 'not-installed')?.id, 'starcoder2:3b');
});

test('pickFimModel falls back to the active model only when FIM support is unknown', () => {
  const server = [fimModel('llama3.1:8b', { fim: false })];
  assert.equal(pickFimModel(server, '', { providerId: 'ollama', id: 'llama3.1:8b' }), undefined);
  const guessed = [{ ...fimModel('my-model', { fim: false, source: 'name' }), providerId: 'custom' }];
  assert.equal(pickFimModel(guessed, '', { providerId: 'custom', id: 'my-model' })?.id, 'my-model');
});

test('bestSnippets finds the most related window per file', () => {
  const files = [
    {
      path: 'src/user.ts',
      text: [
        ...Array.from({ length: 30 }, (_, i) => `const filler${i} = ${i};`),
        'export interface UserProfile {',
        '  displayName: string;',
        '  emailAddress: string;',
        '}',
        'export function formatUserProfile(profile: UserProfile): string {',
        '  return `${profile.displayName} <${profile.emailAddress}>`;',
        '}',
      ].join('\n'),
    },
    { path: 'src/other.ts', text: 'export const unrelatedThing = 42;\nfunction somethingElse() {}\n' },
  ];
  const snippets = bestSnippets('const profile: UserProfile = load();\nformatUserProfile(profile.displayName', files);
  assert.equal(snippets.length, 1);
  assert.equal(snippets[0].path, 'src/user.ts');
  assert.match(snippets[0].text, /formatUserProfile/);
  assert.deepEqual(bestSnippets('', files), []);
});

test('formatCrossFileContext comments snippets for the language', () => {
  const snippet = { path: 'a.py', startLine: 1, text: 'def f():\n\n    return 1', score: 1 };
  assert.equal(formatCrossFileContext([snippet], 'python'), '# Path: a.py\n# def f():\n#\n#     return 1\n');
  assert.equal(formatCrossFileContext([snippet], 'markdown'), '');
  assert.equal(formatCrossFileContext([], 'python'), '');
  assert.equal(lineComment('typescript'), '//');
  assert.equal(lineComment('sql'), '--');
  assert.ok(sameLanguageFamily('typescript', 'javascriptreact'));
  assert.ok(!sameLanguageFamily('typescript', 'python'));
});

test('cleanInlineCompletion strips fences', () => {
  assert.equal(cleanInlineCompletion('```ts\nfoo()\n```'), 'foo()');
  assert.equal(cleanInlineCompletion('bar()\n```\nexplanation'), 'bar()');
  assert.equal(cleanInlineCompletion('   \n'), '');
});

// ---------------------------------------------------------------------------------------------
// Next-edit suggestions

test('lineHunk finds the single changed region', () => {
  assert.deepEqual(lineHunk(['a', 'b', 'c'], ['a', 'B', 'c']), { start: 1, beforeEnd: 2, afterEnd: 2 });
  assert.deepEqual(lineHunk(['a', 'c'], ['a', 'b', 'c']), { start: 1, beforeEnd: 1, afterEnd: 2 });
  assert.equal(lineHunk(['a'], ['a']), undefined);
});

test('recordEdit merges typing on the same lines and keeps the newest edits', () => {
  let h = recordEdit([], { line: 4, before: ['let count = 0;'], after: ['let total = 0;'] });
  h = recordEdit(h, { line: 4, before: ['let total = 0;'], after: ['let totals = 0;'] });
  assert.deepEqual(h, [{ line: 4, before: ['let count = 0;'], after: ['let totals = 0;'] }]);
  for (let i = 0; i < 8; i++) {
    h = recordEdit(h, { line: 100 + i * 10, before: [`x${i}`], after: [`y${i}`] });
  }
  assert.equal(h.length, 5);
  assert.equal(h[4].after[0], 'y7');
});

test('buildNextEditMessages shows edits as a diff and marks the cursor', () => {
  const [system, user] = buildNextEditMessages({
    path: 'src/a.ts',
    languageId: 'typescript',
    edits: [{ line: 1, before: ['let count = 0;'], after: ['let total = 0;'] }],
    windowLines: ['let total = 0;', 'count += 1;'],
    windowStart: 1,
    cursor: { line: 0, character: 9 },
  });
  assert.equal(system.role, 'system');
  assert.match(user.content, /-let count = 0;\n\+let total = 0;/);
  assert.match(user.content, /let total<\|cursor\|> = 0;/);
  assert.match(user.content, /Region \(lines 2-3\)/);
});

test('parseNextEditReply reads the fenced block and drops the cursor marker', () => {
  assert.deepEqual(parseNextEditReply('<think>hmm</think>\n```ts\nlet total<|cursor|> = 0;\ntotal += 1;\n```'), [
    'let total = 0;',
    'total += 1;',
  ]);
  assert.equal(parseNextEditReply('```ts\n```'), undefined);
  assert.equal(parseNextEditReply('Sorry, I cannot help with that.'), undefined);
});

test('proposeHunk turns the rewrite into one small file edit', () => {
  const windowLines = ['let total = 0;', 'for (const x of xs) {', '  count += x;', '}', ''];
  const edits = [{ line: 10, before: ['let count = 0;'], after: ['let total = 0;'] }];
  const rewritten = ['let total = 0;', 'for (const x of xs) {', '  total += x;', '}'];
  assert.deepEqual(proposeHunk(windowLines, 10, rewritten, edits), { startLine: 12, endLine: 13, newLines: ['  total += x;'] });
  // Unchanged (ignoring a dropped trailing blank line): no suggestion.
  assert.equal(proposeHunk(windowLines, 10, windowLines.slice(0, 4), edits), undefined);
  // Undoing the user's own edit is never suggested.
  assert.equal(proposeHunk(['let total = 0;'], 10, ['let count = 0;'], edits), undefined);
  // Rewriting most of the region is not trusted.
  const big = Array.from({ length: 20 }, (_, i) => `line ${i}`);
  assert.equal(proposeHunk(big, 0, big.map((l) => `${l}!`), edits), undefined);
});

// ---------------------------------------------------------------------------------------------
// Ollama model management

test('isValidModelName accepts Ollama references only', () => {
  for (const ok of ['qwen2.5-coder:7b', 'nomic-embed-text', 'hf.co/user/repo:Q4_K_M', 'library/llama3.2']) {
    assert.ok(isValidModelName(ok), ok);
  }
  for (const bad of ['', ' qwen', 'a b', '../etc', 'x;rm', '-rf']) {
    assert.ok(!isValidModelName(bad), bad);
  }
});

test('parsePullLine reports progress and throws on errors', () => {
  assert.deepEqual(parsePullLine('{"status":"pulling abc","total":200,"completed":50}'), {
    status: 'pulling abc',
    percent: 25,
    done: false,
  });
  assert.deepEqual(parsePullLine('{"status":"success"}'), { status: 'success', percent: undefined, done: true });
  assert.equal(parsePullLine('  '), undefined);
  assert.throws(() => parsePullLine('{"error":"pull model manifest: file does not exist"}'), LocalHostAiError);
});

test('pullOllamaModel streams progress until success', async () => {
  let path = '';
  let body: { model?: string } = {};
  const { server, baseUrl } = await startMockServer((req, res, raw) => {
    path = req.url ?? '';
    body = JSON.parse(raw);
    res.setHeader('Content-Type', 'application/x-ndjson');
    res.write('{"status":"pulling manifest"}\n{"status":"pulling 1234567890ab","total":100,');
    res.write('"completed":40}\n');
    res.end('{"status":"verifying sha256 digest"}\n{"status":"success"}');
  });
  try {
    const seen: string[] = [];
    await pullOllamaModel(baseUrl, 'qwen2.5-coder:1.5b', (p) => seen.push(`${p.status}:${p.percent ?? ''}`));
    assert.equal(path, '/api/pull');
    assert.equal(body.model, 'qwen2.5-coder:1.5b');
    assert.deepEqual(seen, ['pulling manifest:', 'pulling 1234567890ab:40', 'verifying sha256 digest:', 'success:']);
  } finally {
    await closeServer(server);
  }
});

test('pullOllamaModel fails on an error line or an unfinished stream', async () => {
  const { server, baseUrl } = await startMockServer((_req, res, raw) => {
    const name = (JSON.parse(raw) as { model: string }).model;
    res.end(name === 'missing' ? '{"error":"file does not exist"}\n' : '{"status":"pulling manifest"}\n');
  });
  try {
    await assert.rejects(pullOllamaModel(baseUrl, 'missing', () => undefined), /file does not exist/);
    await assert.rejects(pullOllamaModel(baseUrl, 'partial', () => undefined), /before partial finished/);
    await assert.rejects(pullOllamaModel(baseUrl, 'bad name', () => undefined), /not a valid model name/);
  } finally {
    await closeServer(server);
  }
});

test('unloadOllamaModel sends keep_alive 0', async () => {
  let body: { model?: string; keep_alive?: unknown } = {};
  const { server, baseUrl } = await startMockServer((_req, res, raw) => {
    body = JSON.parse(raw);
    res.end('{"done":true}');
  });
  try {
    await unloadOllamaModel(baseUrl, 'qwen3:8b');
    assert.deepEqual(body, { model: 'qwen3:8b', keep_alive: 0 });
  } finally {
    await closeServer(server);
  }
});

// ---------------------------------------------------------------------------------------------
// Tool calls through the Language Model provider

test('TextToolCallGuard streams prose but holds back text tool calls', () => {
  const guard = new TextToolCallGuard();
  let shown = '';
  for (const t of ['Let me ', 'check. ', '<tool', '_call>{"name":"read_file"}</tool_call>']) {
    shown += guard.push(t);
  }
  assert.equal(shown, 'Let me check. ');
  shown += guard.finish('Let me check.');
  assert.equal(shown, 'Let me check. ');

  const plain = new TextToolCallGuard();
  let out = '';
  for (const t of ['Use `npm', ' test`', ' to run them.']) {
    out += plain.push(t);
  }
  out += plain.finish('Use `npm test` to run them.');
  assert.equal(out, 'Use `npm test` to run them.');

  const json = new TextToolCallGuard();
  assert.equal(json.push('{"name": "list_files"'), '');
  assert.equal(json.finish(''), '');
});
