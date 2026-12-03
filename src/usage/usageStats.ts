/**
 * Local usage statistics: requests, tokens and time per day and per model, plus counts of
 * accepted suggestions. Stored only in VS Code's local storage; nothing is ever sent anywhere.
 * Must not import `vscode` (unit tested).
 */

import { estimateTokens } from '../context/tokenBudget';

export type RequestKind = 'chat' | 'completion' | 'embedding';

export interface RequestRecord {
  kind: RequestKind;
  model: string;
  promptTokens: number;
  completionTokens: number;
  /** True when the token counts are estimates (the server did not report usage). */
  estimated: boolean;
  durationMs: number;
  ok: boolean;
}

export interface DayStats {
  /** Local date, YYYY-MM-DD. */
  date: string;
  requests: number;
  errors: number;
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
  byKind: Partial<Record<RequestKind, number>>;
  byModel: Record<string, { requests: number; tokens: number; durationMs: number }>;
  /** Named counters, e.g. inlineAccepted, inlineAcceptedChars, editsApplied. */
  events: Record<string, number>;
}

export const KEEP_DAYS = 90;

/** Hooks the HTTP client and features call; set by the usage service. */
export const usageHooks: {
  onRequest?: (record: RequestRecord) => void;
  onEvent?: (name: UsageEvent, amount: number) => void;
} = {};

/** Counted events. "…Chars" events count characters of code. */
export type UsageEvent =
  | 'inlineAccepted'
  | 'inlineAcceptedChars'
  | 'nextEditAccepted'
  | 'editsApplied'
  | 'agentFileChanges'
  | 'agentCommands';

export function reportEvent(name: UsageEvent, amount = 1): void {
  try {
    usageHooks.onEvent?.(name, amount);
  } catch {
    // Statistics must never break a feature.
  }
}

export function reportRequest(record: RequestRecord): void {
  try {
    usageHooks.onRequest?.(record);
  } catch {
    // Statistics must never break a request.
  }
}

export function localDate(now: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

function emptyDay(date: string): DayStats {
  return { date, requests: 0, errors: 0, promptTokens: 0, completionTokens: 0, durationMs: 0, byKind: {}, byModel: {}, events: {} };
}

/** The day entry for `now`, creating it (and dropping days older than KEEP_DAYS) as needed. */
function today(days: DayStats[], now: Date): { days: DayStats[]; day: DayStats } {
  const date = localDate(now);
  let day = days.find((d) => d.date === date);
  if (!day) {
    day = emptyDay(date);
    days = [...days, day];
  }
  const cutoff = localDate(new Date(now.getTime() - KEEP_DAYS * 86400000));
  return { days: days.filter((d) => d.date > cutoff).sort((a, b) => a.date.localeCompare(b.date)), day };
}

export function addRequest(days: DayStats[], record: RequestRecord, now = new Date()): DayStats[] {
  const { days: next, day } = today(days, now);
  const tokens = Math.max(0, Math.round(record.promptTokens)) + Math.max(0, Math.round(record.completionTokens));
  day.requests++;
  day.errors += record.ok ? 0 : 1;
  day.promptTokens += Math.max(0, Math.round(record.promptTokens));
  day.completionTokens += Math.max(0, Math.round(record.completionTokens));
  day.durationMs += Math.max(0, Math.round(record.durationMs));
  day.byKind[record.kind] = (day.byKind[record.kind] ?? 0) + 1;
  const m = (day.byModel[record.model] ??= { requests: 0, tokens: 0, durationMs: 0 });
  m.requests++;
  m.tokens += tokens;
  m.durationMs += Math.max(0, Math.round(record.durationMs));
  return next;
}

export function addEvent(days: DayStats[], name: string, amount = 1, now = new Date()): DayStats[] {
  const { days: next, day } = today(days, now);
  day.events[name] = (day.events[name] ?? 0) + amount;
  return next;
}

export interface UsageSummary {
  rangeDays: number;
  requests: number;
  errors: number;
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
  activeDays: number;
  events: Record<string, number>;
  byKind: Partial<Record<RequestKind, number>>;
  models: Array<{ model: string; requests: number; tokens: number; avgMs: number }>;
  /** One entry per calendar day in the range, oldest first (zeros for idle days). */
  series: Array<{ date: string; tokens: number; requests: number }>;
}

/** Totals for the last `rangeDays` days including today. */
export function summarize(days: readonly DayStats[], rangeDays: number, now = new Date()): UsageSummary {
  const dates: string[] = [];
  for (let i = rangeDays - 1; i >= 0; i--) {
    dates.push(localDate(new Date(now.getTime() - i * 86400000)));
  }
  const inRange = new Map(days.filter((d) => dates.includes(d.date)).map((d) => [d.date, d]));
  const summary: UsageSummary = {
    rangeDays,
    requests: 0,
    errors: 0,
    promptTokens: 0,
    completionTokens: 0,
    durationMs: 0,
    activeDays: 0,
    events: {},
    byKind: {},
    models: [],
    series: [],
  };
  const models = new Map<string, { requests: number; tokens: number; durationMs: number }>();
  for (const date of dates) {
    const d = inRange.get(date);
    summary.series.push({ date, tokens: d ? d.promptTokens + d.completionTokens : 0, requests: d?.requests ?? 0 });
    if (!d) {
      continue;
    }
    summary.activeDays += d.requests > 0 || Object.keys(d.events).length > 0 ? 1 : 0;
    summary.requests += d.requests;
    summary.errors += d.errors;
    summary.promptTokens += d.promptTokens;
    summary.completionTokens += d.completionTokens;
    summary.durationMs += d.durationMs;
    for (const [k, v] of Object.entries(d.events)) {
      summary.events[k] = (summary.events[k] ?? 0) + v;
    }
    for (const [k, v] of Object.entries(d.byKind) as Array<[RequestKind, number]>) {
      summary.byKind[k] = (summary.byKind[k] ?? 0) + v;
    }
    for (const [model, v] of Object.entries(d.byModel)) {
      const m = models.get(model) ?? { requests: 0, tokens: 0, durationMs: 0 };
      m.requests += v.requests;
      m.tokens += v.tokens;
      m.durationMs += v.durationMs;
      models.set(model, m);
    }
  }
  summary.models = [...models.entries()]
    .map(([model, m]) => ({ model, requests: m.requests, tokens: m.tokens, avgMs: m.requests ? Math.round(m.durationMs / m.requests) : 0 }))
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);
  return summary;
}

/** Rough token count for text, used when the server reports no usage. */
export function estimateTokenCount(text: string): number {
  return estimateTokens(text);
}
