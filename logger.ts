import { appendFileSync } from "node:fs";

/**
 * Minimal logger used by index.ts.
 * Prints timestamped lines to the console and appends them to bot.log.
 * (bot.log is listed in .gitignore.)
 */
const LOG_FILE = "bot.log";

type Level = "INFO" | "WARN" | "ERROR";

function write(level: Level, message: string) {
  const line = `${new Date().toISOString()} [${level}] ${message}`;
  if (level === "ERROR") console.error(line);
  else if (level === "WARN") console.warn(line);
  else console.log(line);
  try {
    appendFileSync(LOG_FILE, line + "\n");
  } catch {
    // never let a logging failure crash the bot
  }
}

export const logger = {
  info: (message: string) => write("INFO", message),
  warn: (message: string) => write("WARN", message),
  error: (message: string) => write("ERROR", message),
};
