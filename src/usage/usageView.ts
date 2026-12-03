/**
 * HTML for the usage panel: no scripts, theme colours only. Must not import `vscode` (unit tested).
 */
import type { UsageSummary } from './usageStats';

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);
}

export function formatCount(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  }
  if (n >= 10_000) {
    return `${Math.round(n / 1000)}K`;
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1)}K`;
  }
  return String(Math.round(n));
}

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${(m / 60).toFixed(1)} h`;
}

/** The whole panel page. `cspSource` is the webview's CSP source; `ranges` are the day ranges offered. */
export function renderUsageHtml(summary: UsageSummary, cspSource: string, ranges: readonly number[] = [7, 30, 90]): string {
  const tokens = summary.promptTokens + summary.completionTokens;
  const e = summary.events;
  const max = Math.max(1, ...summary.series.map((d) => d.tokens));
  const bars = summary.series
    .map((d) => {
      const h = d.tokens > 0 ? Math.max(3, Math.round((d.tokens / max) * 100)) : 0;
      return `<div class="bar" title="${esc(d.date)}: ${formatCount(d.tokens)} tokens, ${d.requests} requests"><span style="height:${h}%"></span></div>`;
    })
    .join('');
  const models = summary.models.length
    ? summary.models
        .map(
          (m) =>
            `<tr><td>${esc(m.model)}</td><td class="num">${m.requests.toLocaleString()}</td><td class="num">${formatCount(m.tokens)}</td><td class="num">${(m.avgMs / 1000).toFixed(1)}s</td></tr>`
        )
        .join('')
    : '<tr><td colspan="4" class="muted">No requests yet.</td></tr>';
  const tile = (value: string, label: string, hint?: string): string =>
    `<div class="tile"${hint ? ` title="${esc(hint)}"` : ''}><div class="value">${value}</div><div class="label">${esc(label)}</div></div>`;
  const rangeLinks = ranges
    .map((r) =>
      r === summary.rangeDays
        ? `<strong>${r} days</strong>`
        : `<a href="command:localhostAI.showUsage?${encodeURIComponent(JSON.stringify([r]))}">${r} days</a>`
    )
    .join(' · ');
  const kinds = summary.byKind;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>LocalHost AI Usage</title>
<style>
  body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 16px 24px; max-width: 900px; }
  h1 { font-size: 1.4em; font-weight: 600; margin: 0 0 4px; }
  h2 { font-size: 1.05em; font-weight: 600; margin: 24px 0 8px; }
  .muted { color: var(--vscode-descriptionForeground); }
  .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; margin-top: 16px; }
  .tile { border: 1px solid var(--vscode-widget-border, rgba(128,128,128,.3)); border-radius: 6px; padding: 10px 12px; }
  .value { font-size: 1.5em; font-weight: 600; }
  .label { color: var(--vscode-descriptionForeground); font-size: .9em; margin-top: 2px; }
  .chart { display: flex; align-items: flex-end; gap: 2px; height: 120px; border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,.3)); }
  .bar { flex: 1; height: 100%; display: flex; align-items: flex-end; }
  .bar span { display: block; width: 100%; background: var(--vscode-charts-blue, var(--vscode-progressBar-background)); border-radius: 2px 2px 0 0; }
  .axis { display: flex; justify-content: space-between; font-size: .85em; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,.2)); }
  th { font-weight: 600; color: var(--vscode-descriptionForeground); }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  a { color: var(--vscode-textLink-foreground); }
  footer { margin-top: 28px; font-size: .9em; }
</style>
</head>
<body>
  <h1>LocalHost AI usage</h1>
  <div class="muted">Last ${rangeLinks}</div>
  <div class="tiles">
    ${tile(summary.requests.toLocaleString(), 'requests', `${kinds.chat ?? 0} chat, ${kinds.completion ?? 0} autocomplete, ${kinds.embedding ?? 0} embedding`)}
    ${tile(formatCount(tokens), 'tokens', `${formatCount(summary.promptTokens)} in, ${formatCount(summary.completionTokens)} out (partly estimated)`)}
    ${tile(formatDuration(summary.durationMs), 'model time', 'Total time your local models spent answering')}
    ${tile((e.inlineAccepted ?? 0).toLocaleString(), 'completions accepted', `${formatCount(e.inlineAcceptedChars ?? 0)} characters of code`)}
    ${tile(((e.editsApplied ?? 0) + (e.nextEditAccepted ?? 0)).toLocaleString(), 'edits applied', `${e.editsApplied ?? 0} reviewed edits, ${e.nextEditAccepted ?? 0} next-edit suggestions`)}
    ${tile((e.agentFileChanges ?? 0).toLocaleString(), 'agent file changes', `${e.agentCommands ?? 0} agent commands run`)}
  </div>
  <h2>Tokens per day</h2>
  <div class="chart">${bars}</div>
  <div class="axis muted"><span>${esc(summary.series[0]?.date ?? '')}</span><span>${esc(summary.series[summary.series.length - 1]?.date ?? '')}</span></div>
  <h2>Models</h2>
  <table>
    <thead><tr><th>Model</th><th class="num">Requests</th><th class="num">Tokens</th><th class="num">Avg time</th></tr></thead>
    <tbody>${models}</tbody>
  </table>
  <footer class="muted">
    Kept only on this computer, in VS Code's storage. Nothing is sent anywhere.
    Token counts are the server's own when it reports them, otherwise estimates.
    ${summary.errors > 0 ? `${summary.errors} request(s) failed in this period. ` : ''}
    <a href="command:localhostAI.clearUsage">Clear statistics</a>
  </footer>
</body>
</html>`;
}
