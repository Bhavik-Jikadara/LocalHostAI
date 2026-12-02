import { estimateTokens } from '../context/tokenBudget';
import type { ChatMessage } from '../provider/types';

/**
 * Keeps an agent conversation inside the model's input budget.
 * This module must not import `vscode` so it can be unit tested in plain Node.
 */

function messageTokens(message: ChatMessage): number {
  const calls = message.tool_calls?.reduce((sum, c) => sum + estimateTokens(c.function.arguments) + 8, 0) ?? 0;
  return estimateTokens(message.content) + calls + 6;
}

export function totalTokens(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + messageTokens(m), 0);
}

const COMPACTED_TOOL_OUTPUT = '[earlier tool output removed to fit the context window]';

/**
 * Fits `[system, ...history, currentUser, ...currentTurn]` into `budgetTokens`:
 * 1. drops whole earlier turns (each starting at a `user` message), oldest first;
 * 2. then shortens tool results, oldest first, keeping the newest one intact.
 * The system message and the current user message are always kept.
 */
export function fitAgentMessages(
  messages: readonly ChatMessage[],
  currentUserIndex: number,
  budgetTokens: number
): ChatMessage[] {
  let result = messages.map((m) => ({ ...m }));
  let userIndex = currentUserIndex;

  // 1. Drop earlier turns.
  while (totalTokens(result) > budgetTokens && userIndex > 1) {
    let nextTurn = 2;
    while (nextTurn < userIndex && result[nextTurn].role !== 'user') {
      nextTurn++;
    }
    const removed = nextTurn - 1;
    result = [result[0], ...result.slice(nextTurn)];
    userIndex -= removed;
  }

  // 2. Compact tool outputs (never the most recent one).
  const toolIndexes = result
    .map((m, i) => (m.role === 'tool' ? i : -1))
    .filter((i) => i >= 0);
  for (const i of toolIndexes.slice(0, -1)) {
    if (totalTokens(result) <= budgetTokens) {
      break;
    }
    if (result[i].content.length > COMPACTED_TOOL_OUTPUT.length) {
      result[i] = { ...result[i], content: COMPACTED_TOOL_OUTPUT };
    }
  }
  return result;
}
