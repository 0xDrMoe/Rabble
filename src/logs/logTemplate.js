// The one template every log entry follows, whichever log it belongs to (the
// server log, commands, moderation, tickets, the dashboard, bot notices):
//
//   [avatar] Name                      who it's about, or who did it
//   What happened                      the title: short, plain, no mentions
//   Where and who, with mentions       the summary line
//   The lines that are always shown
//   Detail lines                       left out of compact entries
//   ┌ Label ┐ ┌ Label ┐                labelled facts, when a table reads better
//   Source · User ID 123 · …           where the entry comes from, then IDs
//   today at 21:43
//
// Builders describe an entry with logEmbedData() and never set embed parts
// themselves, so a new kind of entry can't drift from the others. This file
// has no dependencies: the bot wraps the result in an EmbedBuilder
// (logEntry.js buildLog), the dashboard posts it as it is.

// Which log an entry comes from: the first word of every footer.
export const LogSource = Object.freeze({
  SERVER: "Server log",
  COMMANDS: "Commands",
  CLEANUP: "Channel cleanup",
  MODERATION: "Moderation",
  AUTOMOD: "Automod",
  HONEYPOT: "Honeypot",
  TICKETS: "Tickets",
  DASHBOARD: "Dashboard",
  NOTICE: "Bot notice",
});

// Every colour a log entry uses. The names say what the colour means, so the
// same thing has the same colour in every log.
export const LogColor = Object.freeze({
  // Tones.
  positive: 0x57f287, // worked, joined, lifted
  negative: 0xed4245, // deleted, banned, crashed
  caution: 0xe67e22, // left, kicked, couldn't
  warning: 0xfee75c, // refused, timed out, needs a look
  notice: 0xf59e0b, // the bot needs something from staff
  neutral: 0x99aab5, // notes and renames
  action: 0x5865f2, // something staff did that isn't a punishment
  brand: 0x7c5cff, // the dashboard and claims
  assistant: 0xc061cb, // the AI assistant
  // What happened, in the server log.
  deleted: 0xed4245,
  edited: 0x3498db,
  joined: 0x57f287,
  left: 0xe67e22,
  changed: 0x9b59b6,
  created: 0x2ecc71,
  added: 0x3ba55c,
  voice: 0x1abc9c,
  boost: 0xf47fff,
  pinned: 0xf1c40f,
});

// Discord's limits for one embed.
export const LogLimit = Object.freeze({
  title: 256,
  description: 4096,
  fields: 25,
  fieldName: 256,
  fieldValue: 1024,
  author: 256,
  footer: 2048,
  total: 6000,
});

const DEFAULT_TITLE = "Log entry";

export const clip = (text, max) => {
  const value = String(text ?? "");
  return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
};

const isBlank = (value) => value === undefined || value === null || value === false || value === "";

// "**Case #5 deleted** (ban of @x)" -> title "Case #5 deleted", rest "(ban of @x)".
// Titles can't show mentions, so anything after the bold part becomes the
// summary line, starting with a capital.
export function splitSummary(summary, fallback = "Dashboard change") {
  const text = String(summary ?? "").trim();
  const match = /^\*\*(.+?)\*\*[\s:·,-]*(.*)$/s.exec(text);
  if (!match) {
    return { title: fallback, rest: text };
  }
  const rest = match[2].trim();
  return { title: match[1].replace(/[:\s]+$/, ""), rest: /^[a-z]/.test(rest) ? `${rest.charAt(0).toUpperCase()}${rest.slice(1)}` : rest };
}

function textSize(embed) {
  return [embed.author?.name, embed.title, embed.description, embed.footer?.text, ...(embed.fields ?? []).flatMap((field) => [field.name, field.value])]
    .filter(Boolean)
    .join("").length;
}

// One log entry as a Discord embed object.
//
// Entry:
//   source      LogSource: which log this is
//   color       LogColor
//   title       what happened, in plain words (no mentions or links)
//   heading     instead of title: "**What happened** in #general · @someone";
//               the bold part becomes the title and the rest the summary
//   summary     where and who, with mentions (after the heading's own rest)
//   lines       always shown
//   details     left out of compact entries
//   fields      [{ name, value, inline }]; empty values are dropped
//   author      { name, iconURL } of the person it's about or who did it
//   thumbnail   an image URL shown at the side
//   url         a link on the title
//   ids         footer parts like "User ID 123", shown when IDs are on
//   notes       footer parts that are always shown, like "edited"
//   timestamp   when it happened (a Date, ms or ISO string); now by default
//
// Options (the server's log options, logEvents.js):
//   compact     drops the author line, the thumbnail and the detail lines
//   showIds     false hides the IDs in the footer
export function logEmbedData(
  { source, color = LogColor.action, title, heading, summary, lines = [], details = [], fields = [], author, thumbnail, url, ids = [], notes = [], timestamp },
  { compact = false, showIds = true } = {},
) {
  const split = heading ? splitSummary(heading, title ?? DEFAULT_TITLE) : { title: title ?? DEFAULT_TITLE, rest: "" };
  const embed = { color, title: clip(split.title || DEFAULT_TITLE, LogLimit.title) };

  const description = [split.rest, summary, ...lines, ...(compact ? [] : details)].filter((line) => !isBlank(line)).join("\n");
  if (description) {
    embed.description = clip(description, LogLimit.description);
  }
  if (url && /^https?:\/\//.test(url)) {
    embed.url = url;
  }
  if (!compact && author?.name) {
    embed.author = { name: clip(author.name, LogLimit.author), ...(author.iconURL ? { icon_url: author.iconURL } : {}) };
  }
  if (!compact && thumbnail) {
    embed.thumbnail = { url: thumbnail };
  }

  const footer = [source, ...notes, ...(showIds === false ? [] : ids)].filter((part) => !isBlank(part));
  if (footer.length > 0) {
    embed.footer = { text: clip(footer.join(" · "), LogLimit.footer) };
  }
  const when = timestamp === undefined || timestamp === null ? new Date() : new Date(timestamp);
  embed.timestamp = (Number.isNaN(when.getTime()) ? new Date() : when).toISOString();

  const shown = fields
    .filter((field) => field && !isBlank(field.name) && !isBlank(field.value))
    .slice(0, LogLimit.fields)
    .map((field) => ({
      name: clip(field.name, LogLimit.fieldName),
      value: clip(field.value, LogLimit.fieldValue),
      ...(field.inline ? { inline: true } : {}),
    }));
  if (shown.length > 0) {
    embed.fields = shown;
    // Keeps the whole embed within Discord's total, dropping fields from the end.
    while (embed.fields.length > 1 && textSize(embed) > LogLimit.total) {
      embed.fields.pop();
    }
  }
  return embed;
}
