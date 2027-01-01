// A tiny JSON-lines logger for the proxy. Fields go through redact.ts. Event names are constants chosen in the code.
import { sanitize } from "./redact";

export interface ProxyLogger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
}

export function createProxyLogger(
  sink: (line: string) => void = (line) => void process.stdout.write(`${line}\n`),
  now: () => Date = () => new Date(),
): ProxyLogger {
  const write = (level: "info" | "warn", event: string, fields: Record<string, unknown> = {}) => {
    const safe = sanitize(fields) as Record<string, unknown>;
    sink(JSON.stringify({ ...safe, time: now().toISOString(), level, event }));
  };
  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
  };
}

export const silentProxyLogger: ProxyLogger = { info: () => undefined, warn: () => undefined };
