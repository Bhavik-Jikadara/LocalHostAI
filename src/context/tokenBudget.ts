import type { ChatMessage } from '../provider/types';

export interface ContextSnippet {
  label: string;
  content: string;
  priority: number;
}

export interface PromptAssemblyInput {
  systemPrompt: string;
  userPrompt: string;
  history: ChatMessage[];
  contextSnippets: ContextSnippet[];
  contextLength: number;
  maxResponseTokens: number;
}

/**
 * Fast heuristic token estimator (~4 characters per token) suitable for local 7B tokenizers.
 */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  return Math.ceil(text.length / 4);
}

/**
 * Trims text to stay within maxTokens, preserving the start of the text and appending a truncation note.
 */
export function trimTextToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) {
    return '';
  }

  const maxChars = maxTokens * 4;
  if (text.length <= maxChars) {
    return text;
  }

  const marker = '\n...[truncated to fit context budget]';
  if (maxChars <= marker.length + 16) {
    return text.slice(0, maxChars);
  }

  return text.slice(0, maxChars - marker.length) + marker;
}

/**
 * Keeps the most recent conversation turns that fit inside maxHistoryTokens.
 */
export function trimHistoryToBudget(history: ChatMessage[], maxHistoryTokens: number): ChatMessage[] {
  if (maxHistoryTokens <= 0 || history.length === 0) {
    return [];
  }

  const kept: ChatMessage[] = [];
  let usedTokens = 0;

  for (let i = history.length - 1; i >= 0; i--) {
    const turn = history[i];
    const cost = estimateTokens(turn.content) + 4;
    if (usedTokens + cost > maxHistoryTokens) {
      break;
    }
    kept.unshift(turn);
    usedTokens += cost;
  }

  return kept;
}

/**
 * Builds the final ChatMessage array while keeping total input tokens inside
 * (contextLength - maxResponseTokens).
 */
export function assemblePromptMessages(input: PromptAssemblyInput): ChatMessage[] {
  const safeReserve = Math.min(input.maxResponseTokens, Math.floor(input.contextLength * 0.5));
  const inputBudget = Math.max(256, input.contextLength - safeReserve);

  const systemTokens = estimateTokens(input.systemPrompt) + 4;
  const trimmedUserPrompt = trimTextToTokens(
    input.userPrompt,
    Math.max(128, Math.floor(inputBudget * 0.45))
  );
  const userTokens = estimateTokens(trimmedUserPrompt) + 4;

  let remaining = Math.max(0, inputBudget - systemTokens - userTokens);

  // Allocate up to 60% of remaining budget to code/workspace context, 40% to history.
  const maxContextTokens = Math.floor(remaining * 0.65);
  const sortedSnippets = [...input.contextSnippets].sort((a, b) => a.priority - b.priority);

  const includedSnippets: string[] = [];
  let contextUsed = 0;

  for (const snippet of sortedSnippets) {
    const budgetLeftForContext = maxContextTokens - contextUsed;
    if (budgetLeftForContext < 40) {
      break;
    }

    const header = `### ${snippet.label}\n`;
    const headerTokens = estimateTokens(header);
    const bodyBudget = budgetLeftForContext - headerTokens;
    if (bodyBudget < 24) {
      break;
    }

    const trimmedBody = trimTextToTokens(snippet.content, bodyBudget);
    if (!trimmedBody) {
      continue;
    }

    const block = `${header}${trimmedBody}`;
    includedSnippets.push(block);
    contextUsed += estimateTokens(block) + 2;
  }

  remaining = Math.max(0, remaining - contextUsed);
  const trimmedHistory = trimHistoryToBudget(input.history, remaining);

  const messages: ChatMessage[] = [{ role: 'system', content: input.systemPrompt }];
  for (const turn of trimmedHistory) {
    messages.push(turn);
  }

  const finalUserContent =
    includedSnippets.length > 0
      ? `${includedSnippets.join('\n\n')}\n\n### Request\n${trimmedUserPrompt}`
      : trimmedUserPrompt;

  messages.push({ role: 'user', content: finalUserContent });
  return messages;
}
