import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { filesTouched, planRevert } from '../../src/agent/checkpointPlan';
import {
  chunkText,
  decodeVector,
  dot,
  embeddingInput,
  encodeVector,
  extractCodebaseQuery,
  isIndexableText,
  normalize,
  rankEmbeddingModels,
  selectTop,
} from '../../src/codebase/chunker';
import { activeMention, rankMentionPaths, scoreMentionPath } from '../../src/codebase/mentions';
import { formatProjectRules, withProjectRules } from '../../src/context/projectRules';
import { LocalHostAiError } from '../../src/provider/errors';
import { OpenAiCompatibleClient } from '../../src/provider/openAiCompatibleClient';
import { noopLogger } from '../../src/utils/logger';

// ---------------------------------------------------------------------------------------------
// Chunking and vectors

test('chunkText covers every line with overlapping windows', () => {
  const text = Array.from({ length: 150 }, (_, i) => `line ${i + 1}`).join('\n');
  const chunks = chunkText(text, { maxLines: 60, overlap: 8, maxChars: 100000 });
  assert.equal(chunks[0].startLine, 1);
  assert.equal(chunks[chunks.length - 1].endLine, 150);
  for (let i = 1; i < chunks.length; i++) {
    assert.ok(chunks[i].startLine <= chunks[i - 1].endLine, 'windows overlap');
    assert.ok(chunks[i].startLine > chunks[i - 1].startLine, 'windows advance');
  }
  assert.ok(chunks.every((c) => c.endLine - c.startLine + 1 <= 60));
});

test('chunkText prefers to break at a blank line and drops blank windows', () => {
  const lines = Array.from({ length: 80 }, (_, i) => (i === 49 ? '' : `x${i}`));
  const chunks = chunkText(lines.join('\n'), { maxLines: 60, overlap: 4, maxChars: 100000 });
  assert.equal(chunks[0].endLine, 50);
  assert.deepEqual(chunkText('\n\n   \n'), []);
});

test('chunkText respects the character limit for long lines', () => {
  const text = Array.from({ length: 20 }, () => 'y'.repeat(500)).join('\n');
  const chunks = chunkText(text, { maxLines: 60, overlap: 2, maxChars: 2400 });
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every((c) => c.text.length <= 2400));
  assert.equal(chunks[chunks.length - 1].endLine, 20);
});

test('isIndexableText rejects binary, empty, and minified text', () => {
  assert.equal(isIndexableText('const a = 1;\nconst b = 2;\n'), true);
  assert.equal(isIndexableText(''), false);
  assert.equal(isIndexableText('abc\u0000def'), false);
  assert.equal(isIndexableText('x'.repeat(5000)), false);
});

test('embeddingInput includes the path and line range', () => {
  assert.equal(
    embeddingInput('src/a.ts', { startLine: 3, endLine: 9, text: 'body' }),
    'File: src/a.ts (lines 3-9)\nbody'
  );
});

test('normalize, dot, and vector encoding round-trip', () => {
  const v = normalize([3, 4]);
  assert.ok(Math.abs(v[0] - 0.6) < 1e-6 && Math.abs(v[1] - 0.8) < 1e-6);
  assert.ok(Math.abs(dot(v, v) - 1) < 1e-6);
  assert.deepEqual([...normalize([0, 0])], [0, 0]);
  const decoded = decodeVector(encodeVector(v));
  assert.deepEqual([...decoded], [...v]);
});

test('selectTop keeps the best k results and merges overlapping ranges', () => {
  const picked = selectTop(
    [
      { path: 'a.ts', startLine: 1, endLine: 60, score: 0.9 },
      { path: 'a.ts', startLine: 53, endLine: 112, score: 0.8 },
      { path: 'b.ts', startLine: 1, endLine: 10, score: 0.7 },
      { path: 'c.ts', startLine: 1, endLine: 10, score: 0.6 },
      { path: 'd.ts', startLine: 1, endLine: 10, score: 0.1 },
    ],
    2,
    0.2
  );
  assert.deepEqual(
    picked.map((p) => [p.path, p.startLine, p.endLine]),
    [
      ['a.ts', 1, 112],
      ['b.ts', 1, 10],
    ]
  );
});

test('rankEmbeddingModels puts known code-retrieval models first', () => {
  assert.deepEqual(rankEmbeddingModels(['all-minilm', 'zeta', 'bge-m3:latest', 'nomic-embed-text']), [
    'nomic-embed-text',
    'bge-m3:latest',
    'all-minilm',
    'zeta',
  ]);
});

test('extractCodebaseQuery strips the mention and ignores emails', () => {
  assert.equal(extractCodebaseQuery('@codebase where is auth handled?'), 'where is auth handled?');
  assert.equal(extractCodebaseQuery('how does retry work @codebase'), 'how does retry work');
  assert.equal(extractCodebaseQuery('mail me@codebase.io'), undefined);
  assert.equal(extractCodebaseQuery('no mention here'), undefined);
});

// ---------------------------------------------------------------------------------------------
// @-mentions

test('scoreMentionPath ranks exact > prefix > substring > path > subsequence', () => {
  const exact = scoreMentionPath('src/codebase/mentions.ts', 'mentions');
  const prefix = scoreMentionPath('src/codebase/mentionsHelper.ts', 'ment');
  const sub = scoreMentionPath('src/codebase/allmentions.ts', 'ment');
  const path = scoreMentionPath('src/codebase/x.ts', 'codebase');
  const subseq = scoreMentionPath('src/codebase/codebaseIndex.ts', 'cbi');
  assert.ok(exact > prefix && prefix > sub && sub > path && path > subseq && subseq > 0);
  assert.equal(scoreMentionPath('src/a.ts', 'zzz'), -1);
});

test('rankMentionPaths returns the best matches, shortest first for an empty query', () => {
  const paths = ['src/chatView/chatEngine.ts', 'src/a/b/c/engine.ts', 'README.md', 'src/engine.ts'];
  assert.deepEqual(rankMentionPaths(paths, 'engine', 2), ['src/engine.ts', 'src/a/b/c/engine.ts']);
  assert.deepEqual(rankMentionPaths(paths, '', 1), ['README.md']);
});

test('activeMention finds the @-word before the caret', () => {
  assert.deepEqual(activeMention('look at @src/ma', 15), { start: 8, query: 'src/ma' });
  assert.deepEqual(activeMention('@', 1), { start: 0, query: '' });
  assert.equal(activeMention('mail me@x.io', 12), undefined);
  assert.equal(activeMention('@done and more', 14), undefined);
});

// ---------------------------------------------------------------------------------------------
// Project rules

test('formatProjectRules joins rule files under a header and skips empty ones', () => {
  const out = formatProjectRules(
    [
      { path: 'AGENTS.md', content: '  Use tabs.  ' },
      { path: '.localhostai/rules.md', content: '   ' },
    ],
    6000
  );
  assert.match(out, /^Project rules/);
  assert.match(out, /--- AGENTS\.md ---\nUse tabs\.$/);
  assert.doesNotMatch(out, /rules\.md/);
  assert.equal(formatProjectRules([], 6000), '');
});

test('formatProjectRules stays within maxChars', () => {
  const out = formatProjectRules(
    [
      { path: 'AGENTS.md', content: 'a'.repeat(5000) },
      { path: '.localhostai/rules/b.md', content: 'b'.repeat(5000) },
    ],
    1000
  );
  assert.ok(out.length <= 1000 + 40, `length ${out.length}`);
  assert.match(out, /\[rules truncated\]/);
});

test('withProjectRules appends only when there are rules', () => {
  assert.equal(withProjectRules('System.', ''), 'System.');
  assert.equal(withProjectRules('System.\n', 'Rules'), 'System.\n\nRules');
});

// ---------------------------------------------------------------------------------------------
// Checkpoints

test('planRevert undoes the turn and every later turn, newest first', () => {
  const turns = [
    { id: 'u1' },
    { id: 'a1', checkpoint: { files: ['x.ts'] } },
    { id: 'a2', checkpoint: { files: [] } },
    { id: 'a3', checkpoint: { files: ['y.ts', 'x.ts'] } },
    { id: 'a4', checkpoint: { files: ['z.ts'], reverted: true } },
  ];
  const ids = planRevert(turns, 'a1');
  assert.deepEqual(ids, ['a3', 'a1']);
  assert.deepEqual(filesTouched(turns, ids), ['x.ts', 'y.ts']);
  assert.deepEqual(planRevert(turns, 'u1'), []);
  assert.deepEqual(planRevert(turns, 'a4'), []);
  assert.deepEqual(planRevert(turns, 'missing'), []);
});

// ---------------------------------------------------------------------------------------------
// Embeddings endpoint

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

test('embed posts to /embeddings and orders vectors by index', async () => {
  let body: { model?: string; input?: string[] } = {};
  const { server, baseUrl } = await startMockServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      assert.equal(req.url, '/v1/embeddings');
      body = JSON.parse(raw);
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          data: [
            { index: 1, embedding: [0, 1] },
            { index: 0, embedding: [1, 0] },
          ],
        })
      );
    });
  });
  try {
    const client = new OpenAiCompatibleClient({ id: 'ollama', label: 'Ollama', baseUrl }, noopLogger);
    const vectors = await client.embed('nomic-embed-text', ['a', 'b']);
    assert.deepEqual(body, { model: 'nomic-embed-text', input: ['a', 'b'] });
    assert.deepEqual(vectors, [
      [1, 0],
      [0, 1],
    ]);
  } finally {
    await closeServer(server);
  }
});

test('embed fails when the server returns fewer vectors than inputs', async () => {
  const { server, baseUrl } = await startMockServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ index: 1, embedding: [0, 1] }] }));
  });
  try {
    const client = new OpenAiCompatibleClient({ id: 'ollama', label: 'Ollama', baseUrl }, noopLogger);
    await assert.rejects(client.embed('m', ['a', 'b']), LocalHostAiError);
  } finally {
    await closeServer(server);
  }
});
