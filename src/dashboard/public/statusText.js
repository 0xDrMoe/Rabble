// The words of a status message (the line under the bot's name in Discord):
// the live numbers it can hold, like {servers}, and the days it shows on.
//
// Shared by the bot (stats/statusRotation.js, which shows them), the server
// (dashboard/routes/status.js, which checks them) and the Developer page that
// edits them, so it's plain JavaScript with no imports.
//
// These aren't in variables.js: they are about the whole bot and only its
// developers write them, and that list is in the Guide for everyone.

// Discord's limit for a custom status.
export const MAX_STATUS_LENGTH = 128;
// How many messages of their own the developers can add.
export const MAX_OWN_STATUSES = 50;

// The live numbers, in the order the page offers them.
export const STATUS_NUMBERS = ["servers", "members", "commands", "cases", "tickets", "uptime", "ping", "music", "days", "version", "site"];

// A word in curly brackets, like {servers}, {Servers} or { servers }.
const TOKEN = /\{(\s*[A-Za-z_][A-Za-z0-9_]{0,31}\s*)\}/g;

// The text with its numbers filled in, and the numbers that kept it from being
// complete: { text, missing: ["ping"] }. A value of null has nothing worth
// showing right now (see statusValues in stats/statusRotation.js); one that
// isn't known at all stays as it was typed.
export function fillStatus(template, values = {}) {
  const missing = new Set();
  const text = String(template ?? "").replace(TOKEN, (whole, name) => {
    if (!STATUS_NUMBERS.includes(name) || values[name] === undefined) {
      return whole;
    }
    if (values[name] === null) {
      missing.add(name);
      return whole;
    }
    return String(values[name]);
  });
  return { text, missing: [...missing] };
}

// The words in curly brackets that aren't live numbers, like ["{server}"].
export function unknownNumbers(template) {
  return [...new Set([...String(template ?? "").matchAll(TOKEN)].filter(([, name]) => !STATUS_NUMBERS.includes(name)).map(([whole]) => whole))];
}

// Days of the year are "MM-DD", without a year. 29 February counts as a day.
export const daysInMonth = (month) => new Date(Date.UTC(2024, month, 0)).getUTCDate();
export const dayKey = (month, day) => `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
export function isDayKey(value) {
  const match = typeof value === "string" ? value.match(/^(\d\d)-(\d\d)$/) : null;
  const [month, day] = match ? [Number(match[1]), Number(match[2])] : [0, 0];
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(month);
}

// Whether a message for these days ({ first, last }, or null for the whole
// year) shows on `day`. A last day before the first one runs over New Year.
export function showsOn(days, day) {
  if (!days) {
    return true;
  }
  const { first, last } = days;
  return first <= last ? day >= first && day <= last : day >= first || day <= last;
}

// Today as the bot counts it: the same day everywhere, in UTC.
export const statusDay = (now) => new Date(now).toISOString().slice(5, 10);
