// AI safety flags: a record of each time one of the AI assistant's
// safeguards (ai/safety.js) stepped in, for the bot's developers. Nobody on
// a server sees these, and nothing a server's members or staff are shown
// says a safeguard was involved.
//
// Developers read them on the Developer page (/dev/ai) and, when
// ERROR_WEBHOOK_URL is set, get a short note in that channel (without the
// text that set it off).

import { openDatabase } from "../storage/database.js";
import { redact } from "./guardrails.js";

export const FlagKind = Object.freeze({
  INPUT: "input", // text sent to the assistant looked like an attempt to steer it
  OUTPUT: "output", // what the model wrote had to be changed or thrown away
  GUIDANCE: "guidance", // a server's own instructions try to undo the built-in rules
  RATE: "rate", // a cap on how often it runs was hit
  REPEAT: "repeat", // the same person keeps setting flags off
  PROVIDER: "provider", // the AI provider keeps failing, or turned the key down
  REFUSAL: "refusal", // the model itself declined
});
const KINDS = new Set(Object.values(FlagKind));

export const FLAG_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_FLAGS = 5000;
export const MAX_EXCERPT = 300;
const SNOWFLAKE = /^\d{17,20}$/;
const EVERYTHING = { redactEmails: true, redactPhones: true, redactIps: true, fileNames: false };

const toFlag = (row) => ({
  id: row.id,
  at: row.at,
  guildId: row.guild_id,
  userId: row.user_id,
  ticket: row.ticket,
  feature: row.feature,
  kind: row.kind,
  signals: row.signals ? row.signals.split(",") : [],
  excerpt: row.excerpt,
  reviewedAt: row.reviewed_at,
  reviewedBy: row.reviewed_by,
});

export class AiFlagStore {
  #statements;
  #now;

  constructor(database = ":memory:", { now = Date.now } = {}) {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#now = now;
    this.#statements = {
      add: db.prepare("INSERT INTO ai_flags (at, guild_id, user_id, ticket, feature, kind, signals, excerpt) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *"),
      list: db.prepare("SELECT * FROM ai_flags WHERE (:open = 0 OR reviewed_at IS NULL) ORDER BY at DESC, id DESC LIMIT :limit"),
      open: db.prepare("SELECT COUNT(*) AS total FROM ai_flags WHERE reviewed_at IS NULL"),
      since: db.prepare("SELECT COUNT(*) AS total FROM ai_flags WHERE at >= ?"),
      review: db.prepare("UPDATE ai_flags SET reviewed_at = ?, reviewed_by = ? WHERE id = ? AND reviewed_at IS NULL"),
      reviewAll: db.prepare("UPDATE ai_flags SET reviewed_at = ?, reviewed_by = ? WHERE reviewed_at IS NULL"),
      prune: db.prepare("DELETE FROM ai_flags WHERE at < ?"),
      trim: db.prepare("DELETE FROM ai_flags WHERE id IN (SELECT id FROM ai_flags ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?)"),
    };
  }

  // Saves one flag. The excerpt is cut short and has private details taken
  // out. Returns the saved flag, or null when it isn't a valid one.
  add({ guildId, userId = null, ticket = null, feature = null, kind, signals = [], excerpt = "" }) {
    if (!SNOWFLAKE.test(String(guildId ?? "")) || !KINDS.has(kind)) {
      return null;
    }
    const at = this.#now();
    this.#statements.prune.run(at - FLAG_RETENTION_MS);
    this.#statements.trim.run(MAX_FLAGS - 1);
    const row = this.#statements.add.get(
      at,
      String(guildId),
      SNOWFLAKE.test(String(userId ?? "")) ? String(userId) : null,
      Number.isInteger(ticket) ? ticket : null,
      feature ? String(feature).slice(0, 40) : null,
      kind,
      [...new Set(signals)].map((signal) => String(signal).replace(/[^\w-]/g, "").slice(0, 40)).filter(Boolean).slice(0, 12).join(","),
      redact(String(excerpt ?? ""), EVERYTHING).replace(/\s+/g, " ").trim().slice(0, MAX_EXCERPT),
    );
    return toFlag(row);
  }

  // The newest flags, only the ones not reviewed yet when `open`.
  list({ open = false, limit = 200 } = {}) {
    return this.#statements.list.all({ open: open ? 1 : 0, limit: Math.max(1, Math.min(500, limit)) }).map(toFlag);
  }

  // How many wait for a review, and how many came in the last day and week.
  counts() {
    const at = this.#now();
    return {
      open: this.#statements.open.get().total,
      day: this.#statements.since.get(at - 24 * 60 * 60 * 1000).total,
      week: this.#statements.since.get(at - 7 * 24 * 60 * 60 * 1000).total,
    };
  }

  // Marks one flag as looked at (true when it was waiting).
  review(id, by) {
    return Number(this.#statements.review.run(this.#now(), by ? String(by) : null, Number(id)).changes) > 0;
  }

  // Marks every waiting flag as looked at. Returns how many.
  reviewAll(by) {
    return Number(this.#statements.reviewAll.run(this.#now(), by ? String(by) : null).changes);
  }
}

// How long the same flag from the same place isn't recorded again.
const REPEAT_QUIET_MS = 10 * 60_000;
// The most notes sent to the developers' channel in a window; the rest wait
// on the Developer page.
const ALERT_WINDOW_MS = 10 * 60_000;
const ALERTS_PER_WINDOW = 3;

// Records flags and tells the developers.
// Options:
//   store   the AiFlagStore (without one, flags are only logged)
//   alert   (text) => sends a note to the developers' channel
//           (ERROR_WEBHOOK_URL); may be missing
//   logger, now
// report(flag) never throws and returns the saved flag, or null when it was
// a repeat of a recent one.
export function createFlagReporter({ store = null, alert = null, logger = null, now = Date.now } = {}) {
  const recent = new Map();
  let alerts = [];
  return {
    report(flag) {
      try {
        const at = now();
        const signals = [...new Set(flag.signals ?? [])].sort();
        const key = [flag.guildId, flag.userId ?? "", flag.ticket ?? "", flag.kind, flag.feature ?? "", signals.join("+")].join("|");
        if ((recent.get(key) ?? -Infinity) > at - REPEAT_QUIET_MS) {
          return null;
        }
        if (recent.size > 2000) {
          recent.clear();
        }
        recent.set(key, at);
        const saved = store?.add({ ...flag, signals }) ?? null;
        // The log line has no ticket text: only where and what kind.
        logger?.warn?.("AI safeguard triggered", { guildId: flag.guildId, userId: flag.userId ?? null, kind: flag.kind, feature: flag.feature ?? null, signals });
        alerts = alerts.filter((time) => at - time < ALERT_WINDOW_MS);
        if (alert && alerts.length < ALERTS_PER_WINDOW) {
          alerts.push(at);
          const where = `server ${flag.guildId}${flag.userId ? `, user ${flag.userId}` : ""}`;
          Promise.resolve(alert(`AI safeguard triggered (${flag.kind}${signals.length ? `: ${signals.join(", ")}` : ""}) in ${where}. Review it on the Developer page, AI safety.`)).catch(() => {});
        }
        return saved;
      } catch (error) {
        logger?.warn?.("Couldn't record an AI safety flag", { error });
        return null;
      }
    },
  };
}

export const noFlagReporter = Object.freeze({ report: () => null });
