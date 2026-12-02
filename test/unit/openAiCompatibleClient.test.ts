import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { LocalHostAiError } from '../../src/provider/errors';
import { normalizeBaseUrl, OpenAiCompatibleClient } from '../../src/provider/openAiCompatibleClient';
import { noopLogger } from '../../src/utils/logger';

function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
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

test('normalizeBaseUrl trims trailing slashes and rejects unsupported protocols', () => {
  assert.equal(normalizeBaseUrl('http://localhost:11434/v1///'), 'http://localhost:11434/v1');
  assert.throws(() => normalizeBaseUrl('ftp://localhost:11434/v1'), LocalHostAiError);
  assert.throws(() => normalizeBaseUrl('   '), LocalHostAiError);
});

test('listModels returns discovered models from OpenAI-compatible /models endpoint', async () => {
  const { server, baseUrl } = await startMockServer((req, res) => {
    assert.equal(req.url, '/v1/models');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        object: 'list',
        data: [{ id: 'qwen2.5-coder:7b' }, { id: 'llama3.1:8b' }],
      })
    );
  });

  try {
    const client = new OpenAiCompatibleClient(
      { id: 'ollama', label: 'Ollama', baseUrl },
      noopLogger
    );
    const models = await client.listModels();
    assert.equal(models.length, 2);
    assert.equal(models[0].id, 'qwen2.5-coder:7b');
    assert.equal(models[0].providerId, 'ollama');
  } finally {
    await closeServer(server);
  }
});

test('streamChatCompletions streams SSE deltas and sends authorization header when configured', async () => {
  let seenAuthHeader: string | undefined;

  const { server, baseUrl } = await startMockServer((req, res) => {
    seenAuthHeader = req.headers.authorization;
    assert.equal(req.url, '/v1/chat/completions');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
    });
    res.write('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n');
    setTimeout(() => {
      res.write('data: {"choices":[{"delta":{"content":" local"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    }, 10);
  });

  try {
    const client = new OpenAiCompatibleClient(
      { id: 'custom', label: 'Custom', baseUrl, apiKey: 'local-secret' },
      noopLogger
    );

    const tokens: string[] = [];
    const text = await client.streamChatCompletions(
      {
        model: 'qwen2.5-coder:7b',
        messages: [{ role: 'user', content: 'hi' }],
        temperature: 0.2,
        maxTokens: 128,
      },
      { onToken: (t) => tokens.push(t) }
    );

    assert.equal(seenAuthHeader, 'Bearer local-secret');
    assert.deepEqual(tokens, ['Hello', ' local']);
    assert.equal(text, 'Hello local');
  } finally {
    await closeServer(server);
  }
});

test('streamChatCompletions maps LM Studio "No models loaded" to MODEL_NOT_LOADED', async () => {
  const { server, baseUrl } = await startMockServer((_req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'No models loaded. Please load a model.' } }));
  });

  try {
    const client = new OpenAiCompatibleClient(
      { id: 'lmstudio', label: 'LM Studio', baseUrl },
      noopLogger
    );

    await assert.rejects(
      () =>
        client.streamChatCompletions(
          {
            model: 'qwen2.5-coder-7b',
            messages: [{ role: 'user', content: 'hi' }],
            temperature: 0.2,
            maxTokens: 64,
          },
          { onToken: () => undefined }
        ),
      (err: unknown) => err instanceof LocalHostAiError && err.code === 'MODEL_NOT_LOADED'
    );
  } finally {
    await closeServer(server);
  }
});

test('streamChatCompletions supports AbortController cancellation', async () => {
  const { server, baseUrl } = await startMockServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    // Keep stream open until aborted.
  });

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);

  try {
    const client = new OpenAiCompatibleClient(
      { id: 'ollama', label: 'Ollama', baseUrl },
      noopLogger
    );

    await assert.rejects(
      () =>
        client.streamChatCompletions(
          {
            model: 'qwen2.5-coder:7b',
            messages: [{ role: 'user', content: 'hi' }],
            temperature: 0.2,
            maxTokens: 64,
            signal: controller.signal,
          },
          { onToken: () => undefined }
        ),
      (err: unknown) => err instanceof LocalHostAiError && err.code === 'ABORTED'
    );
  } finally {
    await closeServer(server);
  }
});

test('completeFim sends prompt and suffix to /completions', async () => {
  let receivedBody = '';

  const { server, baseUrl } = await startMockServer((req, res) => {
    assert.equal(req.url, '/v1/completions');
    req.on('data', (chunk) => {
      receivedBody += chunk.toString();
    });
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ text: 'a + b;' }] }));
    });
  });

  try {
    const client = new OpenAiCompatibleClient(
      { id: 'ollama', label: 'Ollama', baseUrl },
      noopLogger
    );
    const result = await client.completeFim({
      model: 'qwen2.5-coder:7b',
      prompt: 'function add(a: number, b: number) { return ',
      suffix: ' }',
      temperature: 0.1,
      maxTokens: 32,
    });

    assert.equal(result, 'a + b;');
    const parsed = JSON.parse(receivedBody) as { prompt: string; suffix: string };
    assert.equal(parsed.suffix, ' }');
  } finally {
    await closeServer(server);
  }
});

test('listModels classifies unreachable localhost port as SERVER_OFFLINE', async () => {
  const { server, baseUrl } = await startMockServer((_req, res) => res.end());
  await closeServer(server);

  const client = new OpenAiCompatibleClient(
    { id: 'ollama', label: 'Ollama', baseUrl },
    noopLogger
  );

  await assert.rejects(
    () => client.listModels({ timeoutMs: 1000 }),
    (err: unknown) => err instanceof LocalHostAiError && err.code === 'SERVER_OFFLINE'
  );
});
