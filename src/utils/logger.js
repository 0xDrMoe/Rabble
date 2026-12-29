// A small logger that prints one line per message and never prints the bot token.

import { problemDetail } from "./problemDetail.js";

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

// Discord bot tokens look like three dot-separated base64 chunks.
const TOKEN_PATTERN = /[\w-]{23,28}\.[\w-]{6,7}\.[\w-]{27,40}/g;

const secrets = new Set();
// Called with (level, message, detail) for every warning and error printed, so
// they can be counted for the bot's developers (stats/botHealth.js,
// logs/errorGroups.js). The line's own details can hold names and message
// text, so they stay here: `detail` is what is safe to keep of an error's
// (problemDetail.js), and undefined for a warning.
const problemListeners = new Set();

export function onProblem(listener) {
  problemListeners.add(listener);
  return () => problemListeners.delete(listener);
}

// Remember a secret (the bot token) so it is blanked out of every log line.
export function registerSecret(secret) {
  if (secret && secret.length >= 8) {
    secrets.add(secret);
  }
}

export function redact(text) {
  let result = text.replace(TOKEN_PATTERN, "[REDACTED]");
  for (const secret of secrets) {
    result = result.replaceAll(secret, "[REDACTED]");
  }
  return result;
}

export function parseLogLevel(value) {
  const level = value?.trim().toLowerCase();
  return level in LEVELS ? level : "info";
}

// Turns errors into plain objects so JSON.stringify keeps their details.
function toLoggable(_key, value) {
  if (value instanceof Error) {
    const { name, message, code, status, method, url, stack } = value;
    return { name, message, code, status, method, url, stack };
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return value;
}

function formatDetails(details) {
  if (!details || Object.keys(details).length === 0) {
    return "";
  }
  try {
    return " " + JSON.stringify(details, toLoggable);
  } catch {
    return " {\"details\":\"<could not be printed>\"}";
  }
}

export function createLogger(minimumLevel = parseLogLevel(process.env.LOG_LEVEL)) {
  function write(level, message, details) {
    if (LEVELS[level] < LEVELS[minimumLevel]) {
      return;
    }
    const time = new Date().toISOString();
    const line = redact(`${time} ${level.toUpperCase().padEnd(5)} ${message}${formatDetails(details)}`);
    if (level === "warn" || level === "error") {
      console.error(line);
      const detail = level === "error" && problemListeners.size > 0 ? problemDetail(details, redact) : undefined;
      for (const listener of problemListeners) {
        try {
          listener(level, redact(String(message)), detail);
        } catch {
          // A listener must never stop logging.
        }
      }
    } else {
      console.log(line);
    }
  }

  return {
    debug: (message, details) => write("debug", message, details),
    info: (message, details) => write("info", message, details),
    warn: (message, details) => write("warn", message, details),
    error: (message, details) => write("error", message, details),
  };
}

export const logger = createLogger();
