import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseLmStudioContextLength,
  parseOllamaContextLength,
  toNativeRoot,
} from '../../src/provider/modelInfo';

test('toNativeRoot strips a trailing /v1', () => {
  assert.equal(toNativeRoot('http://localhost:11434/v1'), 'http://localhost:11434');
  assert.equal(toNativeRoot('http://localhost:1234/v1/'), 'http://localhost:1234');
  assert.equal(toNativeRoot('http://localhost:8080'), 'http://localhost:8080');
});

test('parseOllamaContextLength prefers num_ctx over the trained maximum', () => {
  assert.equal(
    parseOllamaContextLength({
      parameters: 'stop "<|im_end|>"\nnum_ctx 4096',
      model_info: { 'qwen2.context_length': 32768 },
    }),
    4096
  );
  assert.equal(parseOllamaContextLength({ model_info: { 'llama.context_length': 131072 } }), 131072);
  assert.equal(parseOllamaContextLength({ model_info: {} }), undefined);
  assert.equal(parseOllamaContextLength(null), undefined);
});

test('parseLmStudioContextLength prefers the loaded context length', () => {
  assert.equal(parseLmStudioContextLength({ max_context_length: 32768, loaded_context_length: 8192 }), 8192);
  assert.equal(parseLmStudioContextLength({ max_context_length: 32768 }), 32768);
  assert.equal(parseLmStudioContextLength({ id: 'x' }), undefined);
});
