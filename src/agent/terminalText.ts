/**
 * Cleans text read from a terminal so a model can read it: removes colour and cursor escape
 * codes and the shell-integration markers, and keeps only the final state of lines that were
 * redrawn with carriage returns (progress bars, spinners).
 * Must not import `vscode` (unit tested).
 */
/* eslint-disable no-control-regex -- matching terminal escape codes is the point */
export function cleanTerminalOutput(raw: string): string {
  const withoutEscapes = raw
    // OSC sequences (titles, shell integration 633/133 markers, hyperlinks): ESC ] … BEL or ESC \
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // CSI sequences: colours, cursor movement, erase line.
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // Other two-character escapes.
    .replace(/\x1b[@-Z\\-_]/g, '')
    // Remaining control characters except tab, newline and carriage return.
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  return withoutEscapes
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      const parts = line.split('\r');
      // A carriage return moves to the line start; the last non-empty redraw is what is visible.
      for (let i = parts.length - 1; i >= 0; i--) {
        if (parts[i]) {
          return parts[i];
        }
      }
      return '';
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
/* eslint-enable no-control-regex */
