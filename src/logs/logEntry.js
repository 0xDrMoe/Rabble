// Builds log entries for the bot from the shared template (logTemplate.js),
// following the server's log options (logEvents.js): compact entries drop the
// author line, the avatar and the detail lines; IDs in the footer can be hidden.

import { EmbedBuilder } from "discord.js";
import { DEFAULT_LOG_OPTIONS } from "./logEvents.js";
import { LogSource, logEmbedData } from "./logTemplate.js";

export { LogColor, LogSource, splitSummary } from "./logTemplate.js";

// The member's name and avatar at the top of an entry.
export function authorOf(user) {
  const name = user.tag ?? user.username ?? user.id;
  const iconURL = user.displayAvatarURL?.();
  return iconURL ? { name, iconURL } : { name };
}

// Any log entry, as an embed. `entry` is described in logTemplate.js; `user`
// (a Discord user) can stand in for `author`.
export function buildLog({ user, author, ...entry }, options = {}) {
  return new EmbedBuilder(logEmbedData({ ...entry, author: author ?? (user ? authorOf(user) : undefined) }, options));
}

// One server-log entry, following the server's log options.
//   color
//   title       "**Message deleted** in #general": the bold part is the
//               entry's title, the rest its first line
//   lines       always shown
//   details     left out of compact entries
//   user        the member or user it's about (author line), if any
//   thumbnail   an image URL shown at the side, if any
//   ids         footer parts like "User ID 123", shown when IDs are on
export function buildLogEntry({ color, title, lines = [], details = [], user, thumbnail, ids = [] }, options = DEFAULT_LOG_OPTIONS) {
  return buildLog({ source: LogSource.SERVER, color, heading: title, title: "Server change", lines, details, user, thumbnail, ids }, options);
}

// Most items one list in a log entry names; the rest are counted.
export const MAX_LISTED = 12;

// "a, b, c and 4 more": a list that can't make an entry long.
export function capList(items, { max = MAX_LISTED, separator = ", " } = {}) {
  const all = [...items];
  const shown = all.slice(0, max);
  const more = all.length - shown.length;
  return `${shown.join(separator)}${more > 0 ? ` and ${more} more` : ""}`;
}

// "By @someone" (and the reason they gave), from an audit log entry.
export function byLine(entry) {
  if (!entry?.executorId) {
    return undefined;
  }
  const reason = entry.reason ? ` · Reason: ${String(entry.reason).replace(/\s+/g, " ").slice(0, 300)}` : "";
  return `**By:** <@${entry.executorId}>${reason}`;
}

// "3 hours" style length of time, for "spent 2 hours in voice" and "member
// for 3 days". Two largest units at most.
export function formatDuration(ms) {
  const units = [
    ["year", 365 * 24 * 60 * 60 * 1000],
    ["day", 24 * 60 * 60 * 1000],
    ["hour", 60 * 60 * 1000],
    ["minute", 60 * 1000],
    ["second", 1000],
  ];
  let left = Math.max(0, Math.floor(ms));
  const parts = [];
  let first = -1;
  for (const [index, [name, size]] of units.entries()) {
    const count = Math.floor(left / size);
    left -= count * size;
    if (count > 0) {
      parts.push(`${count} ${name}${count === 1 ? "" : "s"}`);
      first = first < 0 ? index : first;
    }
    // The biggest unit and the one right after it, like "2 days 3 hours".
    if (first >= 0 && index > first) {
      break;
    }
  }
  return parts.length > 0 ? parts.join(" ") : "0 seconds";
}
