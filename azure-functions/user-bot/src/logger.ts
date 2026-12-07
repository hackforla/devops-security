import type { LogFields, Logger } from "./shared";

// The Lambda's Logger interface over an Azure Functions invocation context, so each line
// lands in Application Insights against the invocation that wrote it. JSON lines, as in
// the Lambda, so the fields can be queried.
//
// Nothing that logs through this may pass a password or a secret in `fields`. The tests
// capture every call and assert the password never appears.

export interface ContextLike {
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export function createContextLogger(context: ContextLike): Logger {
  const line = (level: string, message: string, fields?: LogFields) =>
    JSON.stringify({ level, message, ...fields });
  return {
    info: (message, fields) => context.log(line("info", message, fields)),
    warn: (message, fields) => context.warn(line("warn", message, fields)),
    error: (message, fields) => context.error(line("error", message, fields)),
  };
}
