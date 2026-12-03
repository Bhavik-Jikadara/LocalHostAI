import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import { buildAgentSystemPrompt } from '../../src/agent/agentPrompt';
import { fitAgentMessages, totalTokens } from '../../src/agent/history';
import { unifiedLineDiff } from '../../src/agent/lineDiff';
import { resolveWorkspacePath, resolveWorkspacePathWith, toWorkspaceRelative } from '../../src/agent/paths';
import { extractTextToolCalls, parseToolArguments, ToolCallAccumulator } from '../../src/provider/toolCalls';
import type { ChatMessage } from '../../src/provider/types';
import { stripThinking } from '../../src/utils/text';

test('ToolCallAccumulator joins argument fragments streamed by index', () => {
  const acc = new ToolCallAccumulator();
  acc.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"pa' } }] } }] });
  acc.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.ts"}' } }] } }] });
  acc.push({ choices: [{ delta: { content: 'ignored' } }] });
  assert.deepEqual(acc.result(), [
    { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
  ]);
});

test('ToolCallAccumulator handles whole calls without index (Ollama style)', () => {
  const acc = new ToolCallAccumulator();
  acc.push({
    choices: [
      {
        delta: {
          tool_calls: [
            { id: 'a', function: { name: 'list_files', arguments: '{}' } },
            { id: 'b', function: { name: 'read_file', arguments: { path: 'x' } } },
          ],
        },
      },
    ],
  });
  acc.push({ choices: [{ delta: { tool_calls: [{ id: 'c', index: 0, function: { name: 'search_text', arguments: '{"query":"q"}' } }] } }] });
  const names = acc.result().map((c) => `${c.id}:${c.function.name}:${c.function.arguments}`);
  assert.deepEqual(names, ['a:list_files:{}', 'b:read_file:{"path":"x"}', 'c:search_text:{"query":"q"}']);
});

test('extractTextToolCalls parses <tool_call> blocks and strips them', () => {
  const { text, toolCalls } = extractTextToolCalls(
    'Let me look.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "src/a.ts"}}\n</tool_call>'
  );
  assert.equal(text, 'Let me look.');
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].function.name, 'read_file');
  assert.deepEqual(JSON.parse(toolCalls[0].function.arguments), { path: 'src/a.ts' });
  assert.equal(extractTextToolCalls('no calls').toolCalls.length, 0);
});

test('extractTextToolCalls recognizes <tools>, fenced, and bare JSON forms for known tools only', () => {
  const known = new Set(['read_file']);
  const lmStudio = extractTextToolCalls(
    'I will read it.\n\n<tools>\n{\n  "name": "read_file",\n  "arguments": {"path": "package.json"}\n}\n</tools>',
    known
  );
  assert.equal(lmStudio.text, 'I will read it.');
  assert.equal(lmStudio.toolCalls[0].function.name, 'read_file');

  const bare = extractTextToolCalls('{"name": "read_file", "arguments": {"path": "package.json"}}', known);
  assert.equal(bare.text, '');
  assert.deepEqual(JSON.parse(bare.toolCalls[0].function.arguments), { path: 'package.json' });

  const fenced = extractTextToolCalls('```json\n{"name": "read_file", "parameters": {"path": "a"}}\n```', known);
  assert.equal(fenced.toolCalls.length, 1);

  const unknown = extractTextToolCalls('{"name": "delete_everything", "arguments": {}}', known);
  assert.equal(unknown.toolCalls.length, 0, 'unknown tool names are not treated as calls');
  const plainJson = extractTextToolCalls('```json\n{"version": "1.0"}\n```', known);
  assert.equal(plainJson.toolCalls.length, 0, 'ordinary JSON answers are left alone');
});

test('parseToolArguments tolerates empty, fenced, and double-encoded JSON', () => {
  assert.deepEqual(parseToolArguments(''), {});
  assert.deepEqual(parseToolArguments('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseToolArguments('"{\\"a\\":2}"'), { a: 2 });
  assert.throws(() => parseToolArguments('[1,2]'));
});

test('resolveWorkspacePath keeps paths inside the workspace', () => {
  const root = path.resolve('/work/project');
  assert.equal(resolveWorkspacePath(root, 'src/a.ts'), path.join(root, 'src', 'a.ts'));
  assert.equal(resolveWorkspacePath(root, './README.md'), path.join(root, 'README.md'));
  assert.equal(resolveWorkspacePath(root, path.join(root, 'x.txt')), path.join(root, 'x.txt'));
  assert.throws(() => resolveWorkspacePath(root, '../secret.txt'), /outside the workspace/);
  assert.equal(resolveWorkspacePath(root, '/package.json'), path.join(root, 'package.json'), 'leading slash = workspace root');
  assert.throws(() => resolveWorkspacePath(root, path.join(path.dirname(root), 'other', 'x.txt')), /outside the workspace/);
  assert.throws(() => resolveWorkspacePath(root, '/../outside.txt'), /outside the workspace/);
  assert.throws(() => resolveWorkspacePath(root, '  '), /required/);
  assert.equal(toWorkspaceRelative(root, path.join(root, 'src', 'a.ts')), 'src/a.ts');
});

test('resolveWorkspacePath treats /src/x as workspace-relative but refuses real absolute paths (POSIX and Windows)', () => {
  const posix = (input: string): string => resolveWorkspacePathWith(path.posix, '/work/project', input);
  assert.equal(posix('/src/a.ts'), '/work/project/src/a.ts');
  assert.equal(posix('/work/project/src/a.ts'), '/work/project/src/a.ts');
  assert.throws(() => posix('/work/other/x.txt'), /outside the workspace/);
  assert.throws(() => posix('/../outside.txt'), /outside the workspace/);
  assert.throws(() => posix('//server/share'), /outside the workspace/);

  const win = (input: string): string => resolveWorkspacePathWith(path.win32, 'D:\\work\\project', input);
  assert.equal(win('/src/a.ts'), 'D:\\work\\project\\src\\a.ts');
  assert.equal(win('src\\a.ts'), 'D:\\work\\project\\src\\a.ts');
  assert.throws(() => win('/Work/other/x.txt'), /outside the workspace/);
  assert.throws(() => win('C:\\Windows\\system.ini'), /outside the workspace/);
});

test('unifiedLineDiff shows changed lines with context', () => {
  const before = 'a\nb\nc\nd\ne\nf\ng\n';
  const after = 'a\nb\nc\nD\ne\nf\ng\n';
  assert.equal(unifiedLineDiff(before, after, 1), '@@ -3,3 +3,3 @@\n c\n-d\n+D\n e');
  assert.equal(unifiedLineDiff('x\n', 'x\n'), '(no changes)');
  assert.equal(unifiedLineDiff('', 'new\nfile\n'), '@@ -1,0 +1,2 @@\n+new\n+file');
});

test('unifiedLineDiff splits distant changes into separate hunks', () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
  const changed = [...lines];
  changed[2] = 'CHANGED 2';
  changed[25] = 'CHANGED 25';
  const diff = unifiedLineDiff(lines.join('\n'), changed.join('\n'), 2);
  assert.equal(diff.split('\n').filter((l) => l.startsWith('@@')).length, 2);
  assert.match(diff, /@@ -24,5 \+24,5 @@/);
});

test('fitAgentMessages drops old turns first, then compacts old tool output', () => {
  const big = 'x'.repeat(4000);
  const messages: ChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: big },
    { role: 'user', content: 'current' },
    { role: 'assistant', content: '', tool_calls: [{ id: '1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: '1', content: big },
    { role: 'tool', tool_call_id: '2', content: big },
  ];
  const fitted = fitAgentMessages(messages, 3, 1200);
  assert.equal(fitted[0].content, 'sys');
  assert.equal(fitted[1].content, 'current');
  assert.ok(!fitted.some((m) => m.content === 'old question'));
  assert.match(fitted[3].content, /removed to fit/);
  assert.equal(fitted[4].content, big, 'newest tool output is kept');
  assert.ok(totalTokens(fitted) < totalTokens(messages));
});

test('stripThinking removes reasoning blocks', () => {
  assert.equal(stripThinking('<think>hmm\nok</think>\n\nAnswer'), 'Answer');
  assert.equal(stripThinking('Answer only'), 'Answer only');
  assert.equal(stripThinking('<think>unfinished'), '');
});

test('buildAgentSystemPrompt includes workspace facts and rules', () => {
  const prompt = buildAgentSystemPrompt({
    basePrompt: 'Base.',
    workspaceName: 'demo',
    platform: 'win32',
    shell: 'powershell.exe',
    activeFile: 'src/a.ts',
  });
  assert.match(prompt, /^Base\./);
  assert.match(prompt, /Workspace: "demo"\. OS: win32\. Shell: powershell\.exe\./);
  assert.match(prompt, /active file is src\/a\.ts/);
  assert.match(prompt, /edit_file/);
});
