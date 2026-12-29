// What a logged error leaves behind besides its message, in a form that is safe
// to keep in the database and show on the Developer page (logs/errorGroups.js).
// The log line's own details can hold names, message text, IDs and links; this
// keeps only what points at the mistake:
//
//   place   what was running, as the code calls it: "/role clone" or
//           "PUT /api/guilds/:id/settings" (the `place` logged with the error)
//   reason  the error's type and words, with IDs, links, addresses and quoted
//           text taken out: "DiscordAPIError[50001]: Missing Access
//           (GET /guilds/#/channels)"
//   lines   the first lines of our own code it passed through:
//           "src/commands/roleManage.js:268, src/commands/roleManage.js:633"
//   ref     the code the person was shown: "E-7F3A9C"
//
// Each is "" when there is nothing to say.

import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MAX_PLACE = 100;
const MAX_REASON = 300;
// The first line is often a shared helper, and the next one says who called it.
const OWN_LINES = 2;

// Of a Discord address only the fixed words are kept, since everything else in
// it is an ID or a token: "/webhooks/#/#/messages/@original".
function apiPath(url) {
  let path;
  try {
    path = new URL(url).pathname;
  } catch {
    return "";
  }
  return path
    .replace(/^\/api\/v\d+/, "")
    .split("/")
    .map((part, index, parts) => (part === "" || (/^@?[a-z][a-z-]*$/.test(part) && parts[index - 1] !== "invites") ? part : "#"))
    .join("/");
}

// Quoted text may be something a person typed, so it goes. It stays only where
// the words around it say it is a name from the code: "(reading 'roles')",
// "Unexpected token '<'", "The "path" argument" or a file of the bot's own.
const OWN_FILE = /^(?:data|src|tools|node_modules)\/[\w@./-]{1,120}$/;
function isCodeName(name, before, after) {
  return (
    OWN_FILE.test(name) ||
    (/\btoken $/.test(before) && name.length === 1) ||
    (/^[\w$@][\w$@./-]{0,60}$/.test(name) && (/\b(?:reading|setting|module|package) $/.test(before) || /^ (?:argument|property)\b/.test(after)))
  );
}

function withoutQuotes(text) {
  // From the first quote to the last one in the line: typed text can hold quotes too.
  const blank = (pattern, replacement) => (line) =>
    line.replace(pattern, (whole, name, at) => (isCodeName(name, line.slice(0, at), line.slice(at + whole.length)) ? whole : replacement));
  return (
    text
      // JSON.parse shows the text it was given, which can have lines of its own.
      .replace(/"[\s\S]*"(?=(?:\.{3})? is not valid JSON)/, '"…"')
      .split("\n")
      .map(blank(/"(.*)"/g, '"…"'))
      .map(blank(/(?<!\w)'(.*)'(?!\w)/g, "'…'"))
      .map(blank(/`(.*)`/g, "`…`"))
      .map(blank(/“(.*)”/g, "“…”"))
      .join("\n")
  );
}

const cleanReason = (text) =>
  withoutQuotes(
    text
      .replaceAll(ROOT, "")
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, "(link)")
      .replace(/[^\s"'<>()]+@[^\s"'<>()]+\.[a-z]{2,}/gi, "(email)"),
  )
    // Tokens, hashes and UUIDs, then IDs and network addresses. Short numbers
    // stay: "exited with code 139", "Must be 2000 or fewer in length".
    .replace(/(?<![\w-])(?=[\w-]*\d)[\w-]{20,}/g, "#")
    .replace(/\d{7,}|\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "#")
    .replace(/\s+/g, " ")
    .trim();

function reasonOf(error, redact) {
  if (!(error instanceof Error)) {
    return typeof error === "string" ? cleanReason(redact(error)) : "";
  }
  const name = String(error.name ?? "Error").replace(/[^\w[\] .-]/g, "").slice(0, 60);
  const text = `${name}: ${cleanReason(redact(String(error.message ?? "")))}`;
  // "fetch failed" and SQLite's errors say more in their code.
  const code = [error.code, error.cause?.code].find((value) => typeof value === "string" && /^[A-Z][A-Z0-9_]{2,40}$/.test(value) && !text.includes(value));
  const request = typeof error.url === "string" && /^[A-Z]{3,7}$/.test(error.method ?? "") ? `${error.method} ${apiPath(error.url)}` : null;
  return [text, code ? ` (${code})` : "", request ? ` (${request})` : ""].join("");
}

function ownLines(error) {
  const found = [];
  for (const frame of String(error?.stack ?? "").split("\n")) {
    const line = frame.includes("node_modules") ? null : /^\s+at .*\/((?:src|tools)\/[\w./-]+\.m?js:\d+):\d+\)?$/.exec(frame)?.[1];
    if (line && !found.includes(line)) {
      found.push(line);
    }
    if (found.length === OWN_LINES) {
      break;
    }
  }
  return found.join(", ");
}

// `details` as given to logger.error(); `redact` blanks registered secrets
// (utils/logger.js). Never throws.
export function problemDetail(details, redact = (text) => text) {
  try {
    const { place, ref, error } = details ?? {};
    return {
      place: typeof place === "string" ? place.replace(/\s+/g, " ").trim().slice(0, MAX_PLACE) : "",
      reason: reasonOf(error, redact).slice(0, MAX_REASON),
      lines: ownLines(error),
      ref: /^E-[0-9A-F]{6}$/.test(ref ?? "") ? ref : "",
    };
  } catch {
    return { place: "", reason: "", lines: "", ref: "" };
  }
}
