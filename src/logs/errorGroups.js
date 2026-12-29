// Error tracking without an outside service: every error the bot or the
// dashboard logs is counted, so the Developer page can show which errors
// happen, where, why, how often and since when, across restarts (the in-memory
// counter in stats/botHealth.js starts again each time).
//
// A group is one message, from one place, for one reason: "Command crashed" in
// "/role clone" is another error than in "/ban". Besides those, a group keeps
// the lines of code and the reference code of its latest sighting, which lead
// to the full log line. Nothing else of the log line's details is kept, since
// they can hold names and message text (utils/problemDetail.js). IDs and
// numbers in a message are blanked, so "Couldn't post in 8001…" and "Couldn't
// post in 8002…" are one group.
//
// ERROR_WEBHOOK_URL (a Discord webhook in a private channel) also gets a
// short note the first time a new error appears and when a process crashes.

export const KEEP_DAYS = 30;
export const MAX_GROUPS = 500;
// Counts are gathered in memory and written this often.
export const FLUSH_MS = 30 * 1000;
// At most this many alerts per ALERT_WINDOW_MS; the rest are on the Developer page.
export const MAX_ALERTS = 5;
export const ALERT_WINDOW_MS = 10 * 60 * 1000;
export const SOURCES = ["bot", "dashboard", "custom"];

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_MESSAGE = 200;
const WEBHOOK = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api\/webhooks\/\d{17,20}\/[\w-]{40,100}$/;

// The message as its group's name: numbers and IDs blanked, tidied, cut short.
export function groupKey(message) {
  return String(message ?? "")
    .replace(/\b(?:E-)?[0-9A-F]{6,}\b/g, "#")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_MESSAGE);
}

// What makes two sightings the same error. In a reason, other numbers (a
// position in a text, a time) don't make another error, but an HTTP status or
// Discord's error code ("DiscordAPIError[50001]") does.
const identity = ({ source, message, place, reason }) => [source, message, place, reason.replace(/(?<![\d[])(?![45]\d\d\b)\d+/g, "#")].join("\n");

// ERROR_WEBHOOK_URL from .env, or null. Throws when it isn't a Discord webhook.
export function errorWebhookUrl(env = process.env) {
  const url = env.ERROR_WEBHOOK_URL?.trim();
  if (!url) {
    return null;
  }
  if (!WEBHOOK.test(url)) {
    throw new Error("ERROR_WEBHOOK_URL should be a Discord webhook address (https://discord.com/api/webhooks/…), or empty.");
  }
  return url;
}

export class ErrorGroupStore {
  #statements;

  constructor(db) {
    this.#statements = {
      add: db.prepare(`
        INSERT INTO error_groups (identity, source, message, place, reason, lines, ref, count, first_at, last_at)
        VALUES (:identity, :source, :message, :place, :reason, :lines, :ref, :count, :firstAt, :lastAt)
        ON CONFLICT (identity) DO UPDATE SET
          reason = excluded.reason, lines = excluded.lines, ref = excluded.ref,
          count = count + excluded.count, last_at = MAX(last_at, excluded.last_at)
        RETURNING count`),
      list: db.prepare("SELECT id, source, message, place, reason, lines, ref, count, first_at, last_at FROM error_groups ORDER BY last_at DESC, id DESC LIMIT ?"),
      total: db.prepare("SELECT COUNT(*) AS total FROM error_groups"),
      prune: db.prepare("DELETE FROM error_groups WHERE last_at < ?"),
      trim: db.prepare("DELETE FROM error_groups WHERE id IN (SELECT id FROM error_groups ORDER BY last_at DESC LIMIT -1 OFFSET ?)"),
      remove: db.prepare("DELETE FROM error_groups WHERE id = ?"),
      clear: db.prepare("DELETE FROM error_groups WHERE last_at <= ?"),
    };
  }

  // Adds `count` sightings of a group. Returns whether the group is new.
  add({ source, message, place = "", reason = "", lines = "", ref = "", count = 1, firstAt, lastAt }) {
    const row = this.#statements.add.get({ identity: identity({ source, message, place, reason }), source, message, place, reason, lines, ref, count, firstAt, lastAt });
    return Number(row.count) === count;
  }

  // The groups seen most recently first:
  // [{ id, source, message, place, reason, lines, ref, count, firstAt, lastAt }].
  list(limit = 50) {
    return this.#statements.list
      .all(limit)
      .map(({ id, count, first_at: firstAt, last_at: lastAt, ...group }) => ({ id: Number(id), ...group, count: Number(count), firstAt: Number(firstAt), lastAt: Number(lastAt) }));
  }

  total() {
    return Number(this.#statements.total.get().total);
  }

  // Forgets groups not seen for KEEP_DAYS and keeps the table small.
  prune(now = Date.now()) {
    return Number(this.#statements.prune.run(now - KEEP_DAYS * DAY_MS).changes) + Number(this.#statements.trim.run(MAX_GROUPS).changes);
  }

  // Clears one group. Returns whether it was there. If the error happens
  // again it is a new one, with a new note to ERROR_WEBHOOK_URL.
  remove(id) {
    return Number(this.#statements.remove.run(id).changes) > 0;
  }

  // Clears every group last seen up to `until`, so an error that came in after
  // someone opened the page isn't cleared unread. Returns how many.
  clear(until) {
    return Number(this.#statements.clear.run(until).changes);
  }
}

// Gathers one process's errors and writes them to the store every FLUSH_MS.
//   store: an ErrorGroupStore; source: one of SOURCES
//   alert(text): sends a note to the developers (createErrorAlerts), optional
export function createErrorTracker({ store, source, alert = null, now = Date.now, flushMs = FLUSH_MS }) {
  const waiting = new Map();
  let timer;

  const flush = () => {
    const batch = [...waiting.values()];
    waiting.clear();
    for (const group of batch) {
      try {
        if (store.add(group)) {
          alert?.(alertText(group));
        }
      } catch {
        // The database is busy or closed: tracking errors must never cause one.
      }
    }
  };

  return {
    // For utils/logger.js onProblem: counts errors, ignores warnings.
    // `detail` is problemDetail.js's { place, reason, lines, ref }.
    record(level, message, detail) {
      if (level !== "error") {
        return;
      }
      const group = { source, message: groupKey(message), place: "", reason: "", lines: "", ref: "", ...detail };
      if (!group.message) {
        return;
      }
      const at = now();
      const key = identity(group);
      const seen = waiting.get(key);
      if (seen) {
        Object.assign(seen, group, { count: seen.count + 1, lastAt: at });
      } else if (waiting.size < MAX_GROUPS) {
        waiting.set(key, { ...group, count: 1, firstAt: at, lastAt: at });
      }
    },
    flush,
    start() {
      clearInterval(timer);
      timer = setInterval(flush, flushMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      flush();
    },
  };
}

// The note about a new error: what, then where and why, as far as known.
const alertText = ({ source, message, place, reason, lines, ref }) =>
  [`New error in the ${source}: ${message}${place ? ` (${place})` : ""}`, reason, lines, ref ? `Search the log for ${ref}.` : ""].filter(Boolean).join("\n");

// Posts short notes to a Discord webhook, at most MAX_ALERTS per
// ALERT_WINDOW_MS. send(text) never throws and never logs an error (that
// would count as one); it resolves to whether the note went out.
export function createErrorAlerts({ url, fetch: fetchImpl = fetch, now = Date.now, timeoutMs = 3000 }) {
  let sent = [];
  return {
    async send(text) {
      const at = now();
      sent = sent.filter((time) => at - time < ALERT_WINDOW_MS);
      if (!url || sent.length >= MAX_ALERTS) {
        return false;
      }
      sent.push(at);
      try {
        const response = await fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: String(text).slice(0, 1800), allowed_mentions: { parse: [] } }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        return response.ok;
      } catch {
        return false;
      }
    },
  };
}
