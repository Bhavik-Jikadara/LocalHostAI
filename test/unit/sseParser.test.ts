import test from 'node:test';
import assert from 'node:assert/strict';
import { extractChunkText, parseSseStream, SseLineDecoder } from '../../src/provider/sseParser';

test('SseLineDecoder handles split chunks, CRLF, comments, and [DONE]', () => {
  const decoder = new SseLineDecoder();

  const part1 =
    ': keep-alive\r\n' +
    'data: {"choices":[{"delta":{"content":"Hel"}}]}\r\n' +
    '\r\n' +
    'data: {"choices":[{"delta":{"con';
  const part2 =
    'tent":"lo"}}]}\n' +
    'data: {not-valid-json}\n' +
    'data: [DONE]\n' +
    'data: {"choices":[{"delta":{"content":"ignored"}}]}\n';

  const tokens1 = decoder.push(part1);
  assert.deepEqual(tokens1, ['Hel']);
  assert.equal(decoder.isDone(), false);

  const tokens2 = decoder.push(part2);
  assert.deepEqual(tokens2, ['lo']);
  assert.equal(decoder.isDone(), true);

  assert.deepEqual(decoder.flush(), []);
});

test('extractChunkText supports both chat delta.content and completion text', () => {
  assert.equal(extractChunkText({ choices: [{ delta: { content: 'abc' } }] }), 'abc');
  assert.equal(extractChunkText({ choices: [{ text: 'xyz' }] }), 'xyz');
  assert.equal(extractChunkText({ choices: [{ delta: { content: null } }] }), '');
  assert.equal(extractChunkText(null), '');
});

test('parseSseStream streams all tokens from ReadableStream', async () => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"const "}}]}\n\n'));
      controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"x = 1;"}}]}\n\n'));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });

  const received: string[] = [];
  const full = await parseSseStream(stream, (token) => received.push(token));

  assert.deepEqual(received, ['const ', 'x = 1;']);
  assert.equal(full, 'const x = 1;');
});

test('parseSseStream aborts cleanly when AbortSignal triggers', async () => {
  const controller = new AbortController();
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      streamController.enqueue(
        encoder.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n')
      );
      setTimeout(() => controller.abort(), 15);
    },
  });

  await assert.rejects(
    () => parseSseStream(stream, () => undefined, controller.signal),
    (err: Error) => err.name === 'AbortError'
  );
});
