/**
 * Pure planning for agent checkpoints: which turns to undo, and in which order.
 * Must not import `vscode` (unit tested).
 */

export interface CheckpointRef {
  /** Workspace-relative paths the turn changed. */
  files: string[];
  reverted?: boolean;
}

/**
 * To restore the workspace to how it was before `messageId`, every later turn must be undone
 * too, newest first (each snapshot holds the content from just before its own turn).
 * Returns the message ids to revert, newest first, or [] when `messageId` has no checkpoint.
 */
export function planRevert(
  turns: ReadonlyArray<{ id: string; checkpoint?: CheckpointRef }>,
  messageId: string
): string[] {
  const start = turns.findIndex((t) => t.id === messageId);
  if (start < 0 || !turns[start].checkpoint || turns[start].checkpoint?.reverted) {
    return [];
  }
  return turns
    .slice(start)
    .filter((t) => t.checkpoint && !t.checkpoint.reverted && t.checkpoint.files.length > 0)
    .map((t) => t.id)
    .reverse();
}

/** All files a revert will touch, sorted and unique. */
export function filesTouched(
  turns: ReadonlyArray<{ id: string; checkpoint?: CheckpointRef }>,
  ids: readonly string[]
): string[] {
  const wanted = new Set(ids);
  const files = new Set<string>();
  for (const t of turns) {
    if (wanted.has(t.id)) {
      t.checkpoint?.files.forEach((f) => files.add(f));
    }
  }
  return [...files].sort();
}
