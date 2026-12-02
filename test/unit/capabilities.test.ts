import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeCapabilities,
  effectiveContextLength,
  guessCapabilitiesFromName,
  isEmbeddingModelName,
  parseLmStudioModels,
  parseOllamaPs,
  parseOllamaShowCapabilities,
  parseOllamaTags,
  rankToolModels,
  type ModelCapabilities,
} from '../../src/provider/capabilities';
import {
  modelNoticeFor,
  normalizeStoredError,
  presentError,
  toolsUnsupportedError,
  type ErrorContext,
} from '../../src/chatView/errorPresenter';
import { classifyHttpError, LocalHostAiError } from '../../src/provider/errors';

// Payloads below are trimmed copies of real Ollama 0.40 / LM Studio responses.

test('parseOllamaShowCapabilities maps Ollama capability lists', () => {
  const gemma = parseOllamaShowCapabilities({
    capabilities: ['completion', 'vision'],
    model_info: { 'gemma3.context_length': 131072 },
  });
  assert.equal(gemma?.chat, true);
  assert.equal(gemma?.tools, 'none', 'gemma3 has no "tools" capability');
  assert.equal(gemma?.vision, true);
  assert.equal(gemma?.maxContextLength, 131072);

  const coder = parseOllamaShowCapabilities({ capabilities: ['completion', 'tools', 'insert'] });
  assert.equal(coder?.tools, 'native');
  assert.equal(coder?.fim, true);

  const qwen3 = parseOllamaShowCapabilities({ capabilities: ['completion', 'tools', 'thinking'] });
  assert.equal(qwen3?.thinking, true);

  const embed = parseOllamaShowCapabilities({ capabilities: ['embedding'] });
  assert.equal(embed?.chat, false);
  assert.equal(embed?.tools, 'none');

  assert.equal(parseOllamaShowCapabilities({ modelfile: 'old server' }), undefined);
  assert.equal(parseOllamaShowCapabilities(null), undefined);
});

test('parseOllamaTags and parseOllamaPs read details and loaded context', () => {
  const tags = parseOllamaTags({
    models: [
      {
        name: 'qwen2.5-coder:7b',
        digest: 'abc',
        details: { parameter_size: '7.6B', quantization_level: 'Q4_K_M', context_length: 32768 },
      },
      { model: 'bge-m3:latest', details: {} },
    ],
  });
  assert.deepEqual(tags.get('qwen2.5-coder:7b'), {
    digest: 'abc',
    parameterSize: '7.6B',
    quantization: 'Q4_K_M',
    maxContextLength: 32768,
  });
  assert.ok(tags.has('bge-m3:latest'));
  assert.equal(parseOllamaTags({}).size, 0);

  const ps = parseOllamaPs({ models: [{ name: 'qwen2.5-coder:7b', context_length: 4096 }, { name: 'x' }] });
  assert.equal(ps.get('qwen2.5-coder:7b'), 4096);
  assert.equal(ps.get('x'), 0);
});

test('parseLmStudioModels maps type, tool_use, and loaded context', () => {
  const parsed = parseLmStudioModels({
    data: [
      {
        id: 'qwen/qwen3-14b',
        type: 'llm',
        capabilities: ['tool_use'],
        state: 'loaded',
        max_context_length: 40960,
        loaded_context_length: 8192,
        quantization: 'Q4_K_M',
      },
      { id: 'qwen/qwen2.5-coder-14b', type: 'llm', state: 'not-loaded', max_context_length: 32768 },
      { id: 'qwen/qwen2.5-vl-7b', type: 'vlm', state: 'not-loaded' },
      { id: 'text-embedding-nomic-embed-text-v1.5', type: 'embeddings' },
    ],
  });
  const qwen3 = parsed.get('qwen/qwen3-14b')!;
  assert.equal(qwen3.tools, 'native');
  assert.equal(qwen3.loaded, true);
  assert.equal(qwen3.thinking, true);
  assert.equal(effectiveContextLength(qwen3), 8192, 'loaded context wins');

  const coder = parsed.get('qwen/qwen2.5-coder-14b')!;
  assert.equal(coder.tools, 'text', 'LM Studio models without tool_use can still write text calls');
  assert.equal(coder.loadedContextLength, undefined);
  assert.equal(effectiveContextLength(coder), 32768);

  assert.equal(parsed.get('qwen/qwen2.5-vl-7b')!.vision, true);
  assert.equal(parsed.get('text-embedding-nomic-embed-text-v1.5')!.chat, false);
});

test('name heuristics recognize embedding, tool, and no-tool families', () => {
  for (const id of ['bge-m3:latest', 'mxbai-embed-large', 'nomic-embed-text', 'text-embedding-3-small']) {
    assert.equal(isEmbeddingModelName(id), true, id);
  }
  assert.equal(isEmbeddingModelName('qwen2.5-coder:7b'), false);
  assert.equal(guessCapabilitiesFromName('llama3.1:8b').tools, 'native');
  assert.equal(guessCapabilitiesFromName('gemma3:4b').tools, 'none');
  assert.equal(guessCapabilitiesFromName('gemma3:4b').vision, true);
  assert.equal(guessCapabilitiesFromName('some-new-model').tools, 'unknown');
  assert.equal(guessCapabilitiesFromName('deepseek-r1:7b').thinking, true);
  assert.equal(guessCapabilitiesFromName('nomic-embed-text').chat, false);
});

test('rankToolModels prefers native, loaded, coding models and drops incompatible ones', () => {
  const caps = (over: Partial<ModelCapabilities>): ModelCapabilities => ({
    chat: true,
    tools: 'native',
    vision: false,
    thinking: false,
    fim: false,
    source: 'server',
    ...over,
  });
  const ranked = rankToolModels([
    { id: 'gemma3:4b', caps: caps({ tools: 'none' }) },
    { id: 'bge-m3', caps: caps({ chat: false, tools: 'none' }) },
    { id: 'qwen3:8b', caps: caps({}) },
    { id: 'qwen2.5-coder:7b', caps: caps({ loaded: true }) },
    { id: 'lm-model', caps: caps({ tools: 'text' }) },
  ]);
  assert.deepEqual(
    ranked.map((m) => m.id),
    ['qwen2.5-coder:7b', 'qwen3:8b', 'lm-model']
  );
});

test('describeCapabilities builds picker labels', () => {
  const labels = describeCapabilities({
    chat: true,
    tools: 'native',
    vision: true,
    thinking: false,
    fim: false,
    parameterSize: '7.6B',
    loadedContextLength: 4096,
    loaded: true,
    source: 'server',
  });
  assert.deepEqual(labels, ['$(tools) tools', '$(eye) vision', '7.6B', '4K ctx', '$(circle-filled) loaded']);
});

const http = { providerId: 'ollama' as const, label: 'Ollama', endpointUrl: 'http://localhost:11434/v1', modelId: 'gemma3:4b' };

test('classifyHttpError recognizes tool, chat, context, and memory failures', () => {
  const body = (m: string) => JSON.stringify({ error: { message: m } });
  assert.equal(
    classifyHttpError(400, body('registry.ollama.ai/library/gemma3:4b does not support tools'), http).code,
    'TOOLS_UNSUPPORTED'
  );
  assert.equal(classifyHttpError(400, body('"bge-m3:latest" does not support chat'), http).code, 'NOT_A_CHAT_MODEL');
  assert.equal(
    classifyHttpError(400, body('the request exceeds the available context size, try increasing it'), http).code,
    'CONTEXT_OVERFLOW'
  );
  assert.equal(
    classifyHttpError(500, body('model requires more system memory (9.1 GiB) than is available (6.0 GiB)'), http).code,
    'OUT_OF_MEMORY'
  );
  assert.equal(classifyHttpError(404, body("model 'nope:1b' not found"), http).code, 'MODEL_NOT_LOADED');
  assert.equal(classifyHttpError(500, body('boom'), http).code, 'HTTP_ERROR');
});

const ctx: ErrorContext = {
  mode: 'agent',
  modelLabel: 'gemma3:4b',
  toolModels: [
    { key: 'ollama::qwen2.5-coder:7b', label: 'qwen2.5-coder:7b' },
    { key: 'ollama::qwen3:8b', label: 'qwen3:8b' },
    { key: 'ollama::llama3.1', label: 'llama3.1' },
  ],
  chatModels: [{ key: 'ollama::qwen3:8b', label: 'qwen3:8b' }],
};

test('presentError turns "does not support tools" into switch-model actions', () => {
  const err = new LocalHostAiError('TOOLS_UNSUPPORTED', 'gemma3:4b cannot use tools');
  const card = presentError(err, ctx);
  assert.equal(card.code, 'TOOLS_UNSUPPORTED');
  assert.match(card.title, /gemma3:4b can't use tools/);
  const kinds = card.actions.map((a) => `${a.kind}:${a.modelKey ?? ''}`);
  assert.deepEqual(kinds, [
    'switchModelRetry:ollama::qwen2.5-coder:7b',
    'switchModelRetry:ollama::qwen3:8b',
    'askMode:',
    'selectModel:',
  ]);
  assert.equal(card.actions[0].primary, true);

  const none = toolsUnsupportedError({ ...ctx, toolModels: [] });
  assert.match(none.hint ?? '', /ollama pull/);
  assert.equal(none.actions.find((a) => a.kind === 'askMode')?.primary, true);
});

test('presentError covers offline servers and unknown failures', () => {
  const offline = presentError(new LocalHostAiError('SERVER_OFFLINE', 'Cannot reach Ollama'), ctx);
  assert.equal(offline.actions[0].kind, 'retry');
  const unknown = presentError(new Error('weird'), ctx);
  assert.equal(unknown.title, 'Request failed');
  assert.equal(unknown.detail, 'weird');
});

test('normalizeStoredError upgrades v0.3 string errors', () => {
  assert.equal(normalizeStoredError(undefined), undefined);
  const legacy = normalizeStoredError('old message');
  assert.equal(legacy?.detail, 'old message');
  assert.equal(legacy?.actions[0].kind, 'retry');
});

test('modelNoticeFor warns before sending in Agent mode', () => {
  const base = { chat: true, tools: 'none' as const, vision: true, thinking: false };
  const agent = modelNoticeFor('agent', 'gemma3:4b', base, ctx);
  assert.equal(agent?.severity, 'warning');
  assert.equal(agent?.actions[0].modelKey, 'ollama::qwen2.5-coder:7b');
  assert.equal(modelNoticeFor('ask', 'gemma3:4b', base, ctx), undefined, 'Ask mode works without tools');
  assert.equal(modelNoticeFor('agent', 'x', { ...base, tools: 'native' }, ctx), undefined);
  assert.equal(modelNoticeFor('agent', 'x', { ...base, tools: 'text' }, ctx)?.severity, 'info');
  assert.match(modelNoticeFor('ask', 'bge-m3', { ...base, chat: false }, ctx)?.text ?? '', /embedding/);
});
