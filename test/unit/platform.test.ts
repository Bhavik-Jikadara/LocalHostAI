import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { cleanTerminalOutput } from '../../src/agent/terminalText';
import { McpClient } from '../../src/mcp/mcpClient';
import {
  agentToolName,
  formatToolResult,
  isAutoApproved,
  JsonLineBuffer,
  parseMcpServers,
  parseSseMessages,
  type McpServerConfig,
} from '../../src/mcp/mcpProtocol';
import { addEvent, addRequest, KEEP_DAYS, localDate, summarize, type DayStats, type RequestRecord } from '../../src/usage/usageStats';
import { formatCount, formatDuration, renderUsageHtml } from '../../src/usage/usageView';
import { noopLogger } from '../../src/utils/logger';

const ROOT = path.resolve(__dirname, '..', '..', '..');

// ---------------------------------------------------------------------------------------------
// Terminal output

test('cleanTerminalOutput strips colours, shell-integration markers and progress redraws', () => {
  const raw =
    '\x1b]633;C\x07\x1b[32mPASS\x1b[0m src/a.test.ts\r\n' +
    'Downloading  10%\rDownloading  50%\rDownloading 100%\r\n\r\n\r\n\r\n' +
    '\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\ done\x07\r\n' +
    '\x1b]633;D;0\x07';
  assert.equal(cleanTerminalOutput(raw), 'PASS src/a.test.ts\nDownloading 100%\n\nlink done');
});

test('cleanTerminalOutput keeps the last non-empty redraw when a line ends with \\r', () => {
  assert.equal(cleanTerminalOutput('step 1\rstep 2\r'), 'step 2');
  assert.equal(cleanTerminalOutput('  \t indented'), 'indented');
});

// ---------------------------------------------------------------------------------------------
// MCP protocol helpers

test('parseMcpServers accepts stdio and http servers and reports bad entries', () => {
  const { servers, problems } = parseMcpServers({
    files: { command: ' npx ', args: ['-y', 'server', 3], env: { A: 'b', N: 1, X: { no: true } }, autoApprove: ['read', 7] },
    remote: { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer t' }, disabled: true },
    'bad name!': { command: 'x' },
    ftp: { url: 'ftp://example.com' },
    broken: { url: 'not a url' },
    empty: {},
    list: [],
  });
  assert.deepEqual(servers, [
    {
      name: 'files',
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'server', '3'],
      env: { A: 'b', N: '1' },
      cwd: undefined,
      autoApprove: ['read'],
      disabled: false,
    },
    {
      name: 'remote',
      type: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: { Authorization: 'Bearer t' },
      autoApprove: [],
      disabled: true,
    },
  ]);
  assert.equal(problems.length, 5);
  assert.match(problems.join('\n'), /bad name!/);
  assert.match(problems.join('\n'), /only http and https/);
  assert.deepEqual(parseMcpServers(undefined), { servers: [], problems: [] });
  assert.deepEqual(parseMcpServers([1]), { servers: [], problems: [] });
});

test('agentToolName is safe for OpenAI-style tool names and stays unique when shortened', () => {
  assert.equal(agentToolName('github', 'create_issue'), 'mcp_github_create_issue');
  assert.equal(agentToolName('my.server', 'do thing/now'), 'mcp_my_server_do_thing_now');
  const long1 = agentToolName('server', 'a'.repeat(80));
  const long2 = agentToolName('server', `${'a'.repeat(79)}b`);
  assert.ok(long1.length <= 64 && long2.length <= 64);
  assert.notEqual(long1, long2);
  assert.match(long1, /^[A-Za-z0-9_-]+$/);
});

test('isAutoApproved honours tool names and "*"', () => {
  assert.equal(isAutoApproved({ autoApprove: ['read'] }, 'read'), true);
  assert.equal(isAutoApproved({ autoApprove: ['read'] }, 'write'), false);
  assert.equal(isAutoApproved({ autoApprove: ['*'] }, 'write'), true);
  assert.equal(isAutoApproved({ autoApprove: [] }, 'read'), false);
});

test('formatToolResult turns content into text and truncates long output', () => {
  const r = formatToolResult({
    content: [
      { type: 'text', text: 'hello' },
      { type: 'image', mimeType: 'image/png', data: 'AAAA' },
      { type: 'resource', resource: { uri: 'file:///a.txt', text: 'body' } },
      { type: 'resource_link', uri: 'file:///b.txt', name: 'b' },
    ],
    isError: true,
  });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'hello\n[image image/png omitted]\nResource file:///a.txt:\nbody\n[resource link file:///b.txt (b)]');
  assert.equal(formatToolResult({ structuredContent: { a: 1 } }).text, '{\n  "a": 1\n}');
  assert.deepEqual(formatToolResult(undefined), { text: '(no output)', isError: false });
  const long = formatToolResult({ content: [{ type: 'text', text: 'x'.repeat(50) }] }, 10);
  assert.equal(long.text, `${'x'.repeat(10)}\n[output truncated]`);
});

test('JsonLineBuffer joins partial lines and skips non-JSON output', () => {
  const b = new JsonLineBuffer();
  assert.deepEqual(b.push('{"a":'), []);
  assert.deepEqual(b.push('1}\nstarting server...\n{"b":2}\r\n{"c"'), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(b.push(':3}\n'), [{ c: 3 }]);
});

test('parseSseMessages reads data events, including multi-line data', () => {
  const body = 'event: message\r\ndata: {"id":1}\r\n\r\n: comment\n\ndata: {"id":\ndata: 2}\n\ndata: not json\n\n';
  assert.deepEqual(parseSseMessages(body), [{ id: 1 }, { id: 2 }]);
});

// ---------------------------------------------------------------------------------------------
// MCP client against fake servers

const FAKE_STDIO_SERVER = `
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
let pingReplied = false;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
process.stdout.write('this server logs to stdout first\\n');
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === 'srv-ping') { pingReplied = m.result !== undefined; return; }
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1.2.3' } } });
  } else if (m.method === 'notifications/initialized') {
    send({ jsonrpc: '2.0', id: 'srv-ping', method: 'ping' });
  } else if (m.method === 'tools/list') {
    if (!m.params.cursor) {
      send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object' } }], nextCursor: 'p2' } });
    } else {
      send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'slow' }, { description: 'no name' }] } });
    }
  } else if (m.method === 'tools/call') {
    if (m.params.name === 'echo') {
      send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify(m.params.arguments) + ' ping:' + pingReplied }] } });
    } else if (m.params.name === 'crash') {
      process.exit(3);
    } else if (m.params.name !== 'slow') {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown tool ' + m.params.name } });
    }
  }
});
`;

function stdioConfig(script: string, command = process.execPath): McpServerConfig {
  return { name: 'fake', type: 'stdio', command, args: [script], env: {}, autoApprove: [], disabled: false };
}

test('McpClient talks to a stdio server: handshake, paginated tools, calls, errors, cancel, exit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lhai-mcp-'));
  const script = path.join(dir, 'fake server.js');
  fs.writeFileSync(script, FAKE_STDIO_SERVER);
  let exitReason: string | undefined;
  const client = new McpClient(stdioConfig(script), noopLogger, { clientVersion: '1.0.0', onExit: (r) => (exitReason = r) });
  try {
    await client.start(10000);
    assert.deepEqual(client.serverInfo, { name: 'fake', version: '1.2.3' });

    const tools = await client.listTools(5000);
    assert.deepEqual(
      tools.map((t) => t.name),
      ['echo', 'slow']
    );
    assert.deepEqual(tools[0].inputSchema, { type: 'object' });

    const result = await client.callTool('echo', { text: 'hi "there"' }, undefined, 5000);
    assert.equal(formatToolResult(result).text, '{"text":"hi \\"there\\""} ping:true');

    await assert.rejects(client.callTool('nope', {}, undefined, 5000), /Unknown tool nope/);
    await assert.rejects(client.callTool('slow', {}, undefined, 200), /timed out/);

    const controller = new AbortController();
    const pending = client.callTool('slow', {}, controller.signal, 5000);
    controller.abort();
    await assert.rejects(pending, /Cancelled/);

    await assert.rejects(client.callTool('crash', {}, undefined, 5000), /exited/);
    assert.match(exitReason ?? '', /exited \(code 3\)/);
    assert.equal(client.isClosed, true);
    await assert.rejects(client.callTool('echo', {}, undefined, 1000), /not running/);
  } finally {
    client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('McpClient reports a program that cannot start', async () => {
  const client = new McpClient(
    stdioConfig('x', path.join(os.tmpdir(), 'lhai-no-such-program-xyz')),
    noopLogger,
    { clientVersion: '1.0.0' }
  );
  await assert.rejects(client.start(5000), /exited|Could not start/);
  client.close();
});

test('McpClient talks to a streamable HTTP server with SSE replies and a session id', async () => {
  const seen: Array<{ method?: string; session?: string; auth?: string; httpMethod: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const session = req.headers['mcp-session-id'] as string | undefined;
      if (req.method === 'DELETE') {
        seen.push({ httpMethod: 'DELETE', session });
        res.writeHead(204).end();
        return;
      }
      const m = JSON.parse(body) as { id?: number; method: string; params?: { name?: string } };
      seen.push({ httpMethod: 'POST', method: m.method, session, auth: req.headers.authorization });
      if (m.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (m.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-1' });
        res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { serverInfo: { name: 'web' } } })}\n\n`);
        return;
      }
      if (m.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'search' }] } }));
        return;
      }
      if (m.params?.name === 'forbidden') {
        res.writeHead(403).end('no access');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'found' }] } })}\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const client = new McpClient(
    { name: 'web', type: 'http', url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: 'Bearer t' }, autoApprove: [], disabled: false },
    noopLogger,
    { clientVersion: '1.0.0' }
  );
  try {
    await client.start(5000);
    assert.equal(client.serverInfo.name, 'web');
    assert.deepEqual(
      (await client.listTools(5000)).map((t) => t.name),
      ['search']
    );
    assert.equal(formatToolResult(await client.callTool('search', { q: 'x' }, undefined, 5000)).text, 'found');
    await assert.rejects(client.callTool('forbidden', {}, undefined, 5000), /HTTP 403: no access/);
    client.close();
    await new Promise((r) => setTimeout(r, 100));
  } finally {
    client.close();
    server.close();
  }
  assert.equal(seen[0].method, 'initialize');
  assert.equal(seen[0].session, undefined);
  assert.ok(seen.slice(1).every((s) => s.session === 'sess-1'), 'later requests carry the session id');
  assert.ok(seen.filter((s) => s.httpMethod === 'POST').every((s) => s.auth === 'Bearer t'));
  assert.equal(seen[1].method, 'notifications/initialized');
  assert.equal(seen.at(-1)?.httpMethod, 'DELETE');
});

// ---------------------------------------------------------------------------------------------
// Usage statistics

const record = (over: Partial<RequestRecord> = {}): RequestRecord => ({
  kind: 'chat',
  model: 'Ollama: qwen',
  promptTokens: 100,
  completionTokens: 50,
  estimated: false,
  durationMs: 1000,
  ok: true,
  ...over,
});

test('addRequest and addEvent accumulate per day and drop days older than KEEP_DAYS', () => {
  const now = new Date(2026, 11, 3, 12);
  const old = new Date(now.getTime() - (KEEP_DAYS + 5) * 86400000);
  let days: DayStats[] = addRequest([], record(), old);
  assert.equal(days.length, 1);
  days = addRequest(days, record({ kind: 'completion', model: 'Ollama: coder', ok: false, durationMs: 200 }), now);
  days = addRequest(days, record(), now);
  days = addEvent(days, 'inlineAccepted', 1, now);
  days = addEvent(days, 'inlineAccepted', 2, now);
  assert.equal(days.length, 1, 'the old day was pruned');
  const d = days[0];
  assert.equal(d.date, localDate(now));
  assert.equal(d.requests, 2);
  assert.equal(d.errors, 1);
  assert.equal(d.promptTokens, 200);
  assert.equal(d.completionTokens, 100);
  assert.deepEqual(d.byKind, { completion: 1, chat: 1 });
  assert.deepEqual(d.byModel['Ollama: qwen'], { requests: 1, tokens: 150, durationMs: 1000 });
  assert.deepEqual(d.events, { inlineAccepted: 3 });
});

test('summarize totals a range, fills idle days and sorts models by tokens', () => {
  const now = new Date(2026, 11, 3, 12);
  const yesterday = new Date(now.getTime() - 86400000);
  const lastMonth = new Date(now.getTime() - 20 * 86400000);
  let days: DayStats[] = [];
  days = addRequest(days, record({ model: 'a', promptTokens: 10, completionTokens: 0 }), lastMonth);
  days = addRequest(days, record({ model: 'b', promptTokens: 1000, completionTokens: 0, durationMs: 3000 }), yesterday);
  days = addRequest(days, record({ model: 'a', promptTokens: 20, completionTokens: 5, durationMs: 1000 }), now);
  days = addEvent(days, 'editsApplied', 1, now);

  const week = summarize(days, 7, now);
  assert.equal(week.series.length, 7);
  assert.equal(week.series[6].date, localDate(now));
  assert.equal(week.series[0].tokens, 0);
  assert.equal(week.requests, 2);
  assert.equal(week.promptTokens, 1020);
  assert.equal(week.activeDays, 2);
  assert.deepEqual(week.events, { editsApplied: 1 });
  assert.deepEqual(
    week.models.map((m) => [m.model, m.tokens, m.avgMs]),
    [
      ['b', 1000, 3000],
      ['a', 25, 1000],
    ]
  );
  assert.equal(summarize(days, 30, now).requests, 3);
});

test('renderUsageHtml escapes model names, has a strict CSP and no scripts', () => {
  const now = new Date(2026, 11, 3, 12);
  const days = addRequest([], record({ model: '<img src=x onerror=alert(1)>' }), now);
  const html = renderUsageHtml(summarize(days, 30, now), 'vscode-resource:');
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!/<script/i.test(html));
  assert.match(html, /default-src 'none'/);
  assert.match(html, /command:localhostAI\.showUsage\?%5B7%5D/);
  assert.ok(html.includes('<strong>30 days</strong>'));
  assert.ok(html.includes('command:localhostAI.clearUsage'));
  const empty = renderUsageHtml(summarize([], 7, now), 'x');
  assert.ok(empty.includes('No requests yet.'));
});

test('formatCount and formatDuration are compact', () => {
  assert.equal(formatCount(999), '999');
  assert.match(formatCount(12_345), /^12(\.3)?k$/i);
  assert.match(formatCount(3_400_000), /^3\.4M$/);
  assert.match(formatDuration(45_000), /45\s?s/);
  assert.match(formatDuration(2 * 3600_000 + 5 * 60_000), /^2\.1 h$/);
});

// ---------------------------------------------------------------------------------------------
// Localization

test('every %key% in package.json is defined in package.nls.json', () => {
  const manifest = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
  const nls = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.nls.json'), 'utf8')) as Record<string, string>;
  const keys = [...manifest.matchAll(/"%([^%"]+)%"/g)].map((m) => m[1]);
  assert.ok(keys.length > 50);
  assert.deepEqual(
    keys.filter((k) => !(k in nls)),
    []
  );
  assert.ok(Object.values(nls).every((v) => typeof v === 'string' && v.trim().length > 0));
});

test('every vscode.l10n.t literal in src is in l10n/bundle.l10n.json', () => {
  const bundle = JSON.parse(fs.readFileSync(path.join(ROOT, 'l10n', 'bundle.l10n.json'), 'utf8')) as Record<string, string>;
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []
    );
  const missing: string[] = [];
  let count = 0;
  for (const file of walk(path.join(ROOT, 'src'))) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/vscode\.l10n\.t\(\s*'((?:[^'\\]|\\.)*)'/g)) {
      count++;
      const message = m[1].replace(/\\'/g, "'").replace(/\\n/g, '\n').replace(/\\\\/g, '\\');
      if (!(message in bundle)) {
        missing.push(`${path.relative(ROOT, file)}: ${message}`);
      }
    }
  }
  assert.ok(count > 50);
  assert.deepEqual(missing, []);
});
