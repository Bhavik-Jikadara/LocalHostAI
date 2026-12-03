import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { buildAgentSystemPrompt } from '../../src/agent/agentPrompt';
import { assertRealPathInside, isProtectedWorkspacePath, unsafeRegexReason } from '../../src/agent/paths';
import { assemblePromptMessages, findOpenFence, trimTextToTokens } from '../../src/context/tokenBudget';
import { relocateSnippet } from '../../src/edits/relocate';
import { buildEditPrompt } from '../../src/prompts/prompts';
import { LocalHostAiError } from '../../src/provider/errors';
import { OpenAiCompatibleClient } from '../../src/provider/openAiCompatibleClient';
import { SseLineDecoder } from '../../src/provider/sseParser';
import { ToolCallAccumulator } from '../../src/provider/toolCalls';
import { noopLogger } from '../../src/utils/logger';
import { isSensitiveFileName } from '../../src/utils/sensitive';
import { cleanCommitMessage, extractCodeFromResponse, fenceCode } from '../../src/utils/text';

// Regression tests for the v0.5 hardening fixes (issue IDs from the codebase review).

function sse(res: http.ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function withServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  run: (client: OpenAiCompatibleClient) => Promise<void>
): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const client = new OpenAiCompatibleClient(
    { id: 'ollama', label: 'Ollama', baseUrl: `http://127.0.0.1:${port}/v1` },
    noopLogger
  );
  try {
    await run(client);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const chatRequest = { model: 'm', messages: [{ role: 'user' as const, content: 'hi' }], temperature: 0, maxTokens: 64 };

test('C1: the timeout is idle-based, so a slow but steady stream completes', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      let i = 0;
      const timer = setInterval(() => {
        sse(res, { choices: [{ delta: { content: `t${i} ` } }] });
        if (++i === 6) {
          clearInterval(timer);
          sse(res, { choices: [{ delta: {}, finish_reason: 'stop' }] });
          res.end('data: [DONE]\n\n');
        }
      }, 120);
    },
    async (client) => {
      // 6 chunks x 120 ms = 720 ms in total, well past the 400 ms timeout, but never idle that long.
      const result = await client.streamChat({ ...chatRequest, timeoutMs: 400 }, { onToken: () => undefined });
      assert.equal(result.content, 't0 t1 t2 t3 t4 t5 ');
      assert.equal(result.truncated, false);
    }
  );
});

test('C1: a stream that goes silent still times out', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sse(res, { choices: [{ delta: { content: 'a' } }] });
      // Then nothing.
    },
    async (client) => {
      await assert.rejects(
        client.streamChat({ ...chatRequest, timeoutMs: 300 }, { onToken: () => undefined }),
        (err: unknown) => err instanceof LocalHostAiError && err.code === 'TIMEOUT'
      );
    }
  );
});

test('H1: finish_reason "length" is reported as truncated', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sse(res, { choices: [{ delta: { content: 'def f(' } }] });
      sse(res, { choices: [{ delta: {}, finish_reason: 'length' }] });
      res.end('data: [DONE]\n\n');
    },
    async (client) => {
      const result = await client.streamChat(chatRequest, { onToken: () => undefined });
      assert.equal(result.finishReason, 'length');
      assert.equal(result.truncated, true);
    }
  );
});

test('H12: an error event in the middle of a stream becomes a classified error', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      sse(res, { choices: [{ delta: { content: 'partial' } }] });
      sse(res, { error: { message: 'model requires more system memory (9 GiB) than is available' } });
      res.end();
    },
    async (client) => {
      await assert.rejects(
        client.streamChat(chatRequest, { onToken: () => undefined }),
        (err: unknown) => err instanceof LocalHostAiError && err.code === 'OUT_OF_MEMORY'
      );
    }
  );
});

test('M1: reasoning_content and reasoning deltas are wrapped in <think> tags', () => {
  const decoder = new SseLineDecoder();
  const tokens = [
    ...decoder.push('data: {"choices":[{"delta":{"reasoning_content":"plan "}}]}\n'),
    ...decoder.push('data: {"choices":[{"delta":{"reasoning":"more"}}]}\n'),
    ...decoder.push('data: {"choices":[{"delta":{"content":"Answer"}}]}\n'),
    ...decoder.push('data: [DONE]\n'),
  ];
  assert.equal(tokens.join(''), '<think>plan more</think>\n\nAnswer');

  const open = new SseLineDecoder();
  const unfinished = [...open.push('data: {"choices":[{"delta":{"reasoning_content":"x"}}]}\n'), ...open.flush()];
  assert.equal(unfinished.join(''), '<think>x</think>\n\n', 'reasoning is closed when the stream ends');
});

test('M2: a tool name repeated in every delta is not duplicated', () => {
  const acc = new ToolCallAccumulator();
  acc.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"pa' } }] } }] });
  acc.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'read_file', arguments: 'th":"a"}' } }] } }] });
  const [call] = acc.result();
  assert.equal(call.function.name, 'read_file');
  assert.equal(call.function.arguments, '{"path":"a"}');

  const pieces = new ToolCallAccumulator();
  pieces.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c2', function: { name: 'read_' } }] } }] });
  pieces.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'file' } }] } }] });
  assert.equal(pieces.result()[0].function.name, 'read_file', 'real name pieces are still joined');
});

test('C5: code and commit messages ignore <think> drafts', () => {
  const raw = '<think>Draft:\n```py\nbad()\n```\n</think>\n```py\ngood()\n```';
  assert.equal(extractCodeFromResponse(raw), 'good()');
  assert.equal(cleanCommitMessage('<think>reasoning here</think>\nfix: handle empty input'), 'fix: handle empty input');
});

test('H3: trimming never leaves a code fence open', () => {
  const text = 'Refactor this:\n```ts\n' + 'const x = 1;\n'.repeat(400) + '```\nKeep behavior.';
  const trimmed = trimTextToTokens(text, 200);
  assert.ok(trimmed.length <= 200 * 4 + 8);
  assert.equal(findOpenFence(trimmed), undefined);
  assert.equal(findOpenFence('```ts\ncode'), '```');
  assert.equal(findOpenFence('```ts\ncode\n```\n'), undefined);
});

test('H2: edit prompts are never trimmed; overflow is an error instead', () => {
  const big = 'x'.repeat(40000);
  assert.throws(
    () =>
      assemblePromptMessages({
        systemPrompt: 's',
        userPrompt: big,
        history: [],
        contextSnippets: [],
        contextLength: 4096,
        maxResponseTokens: 1024,
        preserveUserPrompt: true,
      }),
    (err: unknown) => err instanceof LocalHostAiError && err.code === 'CONTEXT_OVERFLOW'
  );
  const small = assemblePromptMessages({
    systemPrompt: 's',
    userPrompt: 'fix this',
    history: [],
    contextSnippets: [],
    contextLength: 4096,
    maxResponseTokens: 1024,
    preserveUserPrompt: true,
  });
  assert.equal(small[small.length - 1].content, 'fix this');
});

test('M10: code containing ``` gets a longer fence', () => {
  const code = 'const md = "```js\\nx\\n```";';
  assert.ok(fenceCode('ts', code).startsWith('````ts\n'));
  const prompt = buildEditPrompt('refactor', 'ts', code);
  assert.ok(prompt.includes('````ts\n' + code + '\n````'));
  assert.equal(extractCodeFromResponse('````ts\n' + code + '\n````'), code);
});

test('C6: a changed document is re-anchored on the original code, never on stale offsets', () => {
  const doc = '// new header line\nfunction a() {}\nfunction b() {}\n';
  assert.equal(relocateSnippet(doc, 'function b() {}', 16), doc.indexOf('function b() {}'));
  assert.equal(relocateSnippet(doc, 'function gone() {}', 0), undefined);
  const twice = 'x();\ny();\nx();\n';
  assert.equal(relocateSnippet(twice, 'x();', 9), 10, 'the occurrence nearest the old position wins');
});

test('C2–C4: protected paths and secrets', () => {
  for (const p of ['.vscode/settings.json', '.git/hooks/pre-commit', '.github/workflows/ci.yml', 'app.code-workspace']) {
    assert.equal(isProtectedWorkspacePath(p), true, p);
  }
  assert.equal(isProtectedWorkspacePath('src/vscode.ts'), false);
  for (const f of ['.npmrc', '.netrc', '.git-credentials', 'credentials.json', 'prod.tfvars', 'home/.aws/config', 'a/.ssh/known_hosts']) {
    assert.equal(isSensitiveFileName(f), true, f);
  }
  assert.equal(isSensitiveFileName('src/credentialsForm.tsx'), false);
});

test('H5: symlinks that leave the workspace are refused', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lhai-root-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'lhai-out-'));
  try {
    fs.symlinkSync(outside, path.join(root, 'escape'), 'junction');
  } catch {
    t.skip('symlinks are not available here');
    return;
  }
  try {
    assert.throws(() => assertRealPathInside(root, path.join(root, 'escape', 'secret.txt')), /symbolic link/);
    assert.doesNotThrow(() => assertRealPathInside(root, path.join(root, 'src', 'new.ts')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('H6: catastrophic regexes are refused before they run', () => {
  assert.ok(unsafeRegexReason('(a+)+$'));
  assert.ok(unsafeRegexReason('(\\w*)*x'));
  assert.ok(unsafeRegexReason('(a)\\1'));
  assert.equal(unsafeRegexReason('function\\s+\\w+\\('), undefined);
  assert.equal(unsafeRegexReason('TODO|FIXME'), undefined);
});

test('M8: the agent prompt states the real approval policy', () => {
  const base = { basePrompt: 'b', workspaceName: 'w', platform: 'linux', shell: 'bash' };
  assert.match(buildAgentSystemPrompt(base), /approves every edit and command/);
  assert.match(buildAgentSystemPrompt({ ...base, autoApproveEdits: true }), /Edits apply without asking/);
  assert.doesNotMatch(buildAgentSystemPrompt({ ...base, autoApproveEdits: true }), /approves every edit and command/);
});
