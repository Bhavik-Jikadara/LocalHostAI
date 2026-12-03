export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export interface LogSink {
  appendLine(value: string): void;
  show(preserveFocus?: boolean): void;
}

export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string, err?: unknown): void;
  show(): void;
}

/**
 * Formats and writes structured log lines to a VS Code OutputChannel-compatible sink.
 */
export class ChannelLogger implements Logger {
  constructor(private readonly sink: LogSink) {}

  public debug(message: string): void {
    this.write('DEBUG', message);
  }

  public info(message: string): void {
    this.write('INFO', message);
  }

  public warn(message: string): void {
    this.write('WARN', message);
  }

  public error(message: string, err?: unknown): void {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : err ? String(err) : '';
    this.write('ERROR', detail ? `${message} (${detail})` : message);
  }

  public show(): void {
    this.sink.show(true);
  }

  private write(level: LogLevel, message: string): void {
    const timestamp = new Date().toISOString();
    this.sink.appendLine(`[${timestamp}] [${level}] ${message}`);
  }
}

/** VS Code's LogOutputChannel shape (levels are filtered by VS Code's log level setting). */
export interface LevelledLogSink {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  show(preserveFocus?: boolean): void;
}

/** Writes to a LogOutputChannel, which adds timestamps and hides debug lines unless asked. */
export class LevelledLogger implements Logger {
  constructor(private readonly sink: LevelledLogSink) {}

  public debug(message: string): void {
    this.sink.debug(message);
  }

  public info(message: string): void {
    this.sink.info(message);
  }

  public warn(message: string): void {
    this.sink.warn(message);
  }

  public error(message: string, err?: unknown): void {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : err ? String(err) : '';
    this.sink.error(detail ? `${message} (${detail})` : message);
  }

  public show(): void {
    this.sink.show(true);
  }
}

export const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  show: () => undefined,
};
