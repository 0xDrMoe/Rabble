// Why servers remove the bot, in the words of the people who manage them. The
// dashboard asks once when a server someone has open no longer has the bot
// (dashboard/routes/removed.js), and the Developer page shows the answers.
//
// Two tables:
//   - removal_answers: the answers. They name no server and no person: only
//     the reason, the optional text, how long the server had the bot and the
//     link it came through. Kept REMOVAL_ANSWERS_KEPT_DAYS.
//   - removal_answered: which removal was answered, so each is asked about
//     once. It has a guild_id, so it goes with the rest of the server's data
//     (guilds/departedGuilds.js), and nothing in it says what the answer was.

import { MAX_REMOVAL_NOTE, REMOVAL_REASONS } from "../dashboard/public/removalReasons.js";
import { inTransaction, openDatabase } from "../storage/database.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const REMOVAL_ANSWERS_KEPT_DAYS = 400;
// The most written answers the Developer page shows.
export const NOTES_SHOWN = 20;

// Control characters, the invisible marks that turn text around, and any run of spaces.
const UNSEEN = /[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069\s]+/gu;

// The optional text as it is kept: one line, no control characters, or null.
export function cleanRemovalNote(value) {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.replace(UNSEEN, " ").trim();
  return text ? [...text].slice(0, MAX_REMOVAL_NOTE).join("").trim() : null;
}

export class RemovalAnswers {
  #db;
  #statements;
  #now;

  constructor(database = ":memory:", { now = Date.now } = {}) {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#db = db;
    this.#now = now;
    this.#statements = {
      removal: db.prepare(`
        SELECT d.left_at, a.joined_at, a.source, r.left_at AS answered
        FROM departed_guilds d
        LEFT JOIN server_arrivals a ON a.guild_id = d.guild_id
        LEFT JOIN removal_answered r ON r.guild_id = d.guild_id
        WHERE d.guild_id = ?`),
      markAnswered: db.prepare(`
        INSERT INTO removal_answered (guild_id, left_at) VALUES (?, ?)
        ON CONFLICT (guild_id) DO UPDATE SET left_at = excluded.left_at WHERE left_at IS NOT excluded.left_at`),
      add: db.prepare("INSERT INTO removal_answers (reason, note, stayed_ms, source, at) VALUES (?, ?, ?, ?, ?)"),
      reasons: db.prepare("SELECT reason, COUNT(*) AS count FROM removal_answers WHERE at > ? GROUP BY reason"),
      notes: db.prepare("SELECT reason, note, stayed_ms, source, at FROM removal_answers WHERE at > ? AND note IS NOT NULL ORDER BY at DESC, id DESC LIMIT ?"),
      prune: db.prepare("DELETE FROM removal_answers WHERE at <= ?"),
    };
  }

  // The bot's last removal from this server: { leftAt, stayedMs, source,
  // answered }, or null while the bot is there or was never removed.
  // `stayedMs` is null when nobody kept when the bot arrived.
  removal(guildId) {
    const row = this.#statements.removal.get(guildId);
    if (!row) {
      return null;
    }
    const stayed = row.joined_at === null ? null : row.left_at - row.joined_at;
    return { leftAt: row.left_at, stayedMs: stayed !== null && stayed >= 0 ? stayed : null, source: row.source, answered: row.answered === row.left_at };
  }

  // Saves the answer about the server's last removal. False when there is
  // nothing to answer, someone already did, or the reason isn't one.
  answer(guildId, { reason, note = null } = {}) {
    if (!REMOVAL_REASONS.includes(reason)) {
      return false;
    }
    return inTransaction(this.#db, () => {
      const removal = this.removal(guildId);
      if (!removal || this.#statements.markAnswered.run(guildId, removal.leftAt).changes === 0) {
        return false;
      }
      this.#statements.add.run(reason, cleanRemovalNote(note), removal.stayedMs, removal.source, this.#now());
      return true;
    });
  }

  // The last `days` days, for the Developer page: { days, total, reasons:
  // [{ id, count }] most first, notes: [{ reason, note, stayedMs, source, at }]
  // newest first }.
  report({ days = 90 } = {}) {
    const since = this.#now() - days * DAY_MS;
    const counts = new Map(this.#statements.reasons.all(since).map((row) => [row.reason, Number(row.count)]));
    const reasons = REMOVAL_REASONS.map((id) => ({ id, count: counts.get(id) ?? 0 })).sort((a, b) => b.count - a.count);
    const notes = this.#statements.notes.all(since, NOTES_SHOWN).map((row) => ({ reason: row.reason, note: row.note, stayedMs: row.stayed_ms, source: row.source, at: row.at }));
    return { days, total: reasons.reduce((sum, entry) => sum + entry.count, 0), reasons, notes };
  }

  prune() {
    return Number(this.#statements.prune.run(this.#now() - REMOVAL_ANSWERS_KEPT_DAYS * DAY_MS).changes);
  }
}
