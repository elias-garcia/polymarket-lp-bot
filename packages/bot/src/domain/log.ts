export type LogContext = Record<string, unknown>;

export type LogAdapter = {
  trace(ctx: LogContext, msg: string): void;
  debug(ctx: LogContext, msg: string): void;
  info(ctx: LogContext, msg: string): void;
  warn(ctx: LogContext, msg: string): void;
  error(ctx: LogContext, msg: string): void;
  child(scope: string): LogAdapter;
  /** Flush pending writes in the pino transport worker before process exit. */
  flush(): Promise<void>;
};
