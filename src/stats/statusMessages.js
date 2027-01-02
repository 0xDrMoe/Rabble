// The messages that take turns as the bot's status (stats/statusRotation.js):
// Rabble's original ones, and the ones its developers wrote on the Developer
// page (/dev/status).
//
// The originals live here, and the database (status_messages) only keeps what
// a developer changed about them: switched off, reworded or on other days. So
// an original can always be put back, and a new one in a later release shows
// up by itself. English, like the changelog: a status is the same for everyone.

import { MAX_OWN_STATUSES } from "../dashboard/public/statusText.js";
import { inTransaction, openDatabase } from "../storage/database.js";

const DECEMBER = { first: "12-01", last: "12-30" };

// `id` is saved with a developer's change, so never rename one. `days` limits
// a message to some days of the year.
// 8 November is the day the bot was named Rabble.
export const ORIGINAL_STATUSES = [
  { id: "servers", text: "🦋 Fluttering through {servers} servers" },
  { id: "members", text: "👀 Watching over {members} members" },
  { id: "commands", text: "⚡ {commands} commands run and counting" },
  { id: "cases", text: "🛡️ {cases} moderation cases filed, zero paper cuts" },
  { id: "tickets", text: "🎫 {tickets} tickets opened and looked after" },
  { id: "uptime", text: "📈 {uptime}% uptime over the last 30 days" },
  { id: "ping", text: "🏓 {ping} ms ping. Blink and you miss it" },
  { id: "music", text: "🎶 Playing music in {music} servers right now" },
  { id: "awake", text: "☀️ Awake for {days} days straight" },
  { id: "world", text: "🌍 {members} members across {servers} servers" },
  { id: "version", text: "🆕 Running v{version} · /botinfo for what's new" },
  { id: "rabble", text: "🦋 A rabble is a group of butterflies" },
  { id: "help", text: "💜 /help · {site}" },
  { id: "catching", text: "🦋 Catching butterflies, not feelings" },
  { id: "sweeping", text: "🧹 Sweeping spam under the rug" },
  { id: "quote", text: "💬 Try /quote on a message worth framing" },
  { id: "caterpillar", text: "🐛 Was a caterpillar once. Look at me now" },
  { id: "nectar", text: "🌸 Powered by nectar and slash commands" },
  { id: "color", text: "🎨 /color to wear your favorite shade" },
  { id: "new-year", text: "🎆 Happy New Year from the whole rabble", days: { first: "12-31", last: "01-01" } },
  { id: "holidays", text: "❄️ Happy holidays from the whole rabble", days: DECEMBER },
  { id: "presents", text: "🎁 Wrapping presents with tiny wings", days: DECEMBER },
  { id: "halloween", text: "🎃 Boo! Moths are just spooky butterflies", days: { first: "10-31", last: "10-31" } },
  { id: "birthday", text: "🎂 It's Rabble's birthday today", days: { first: "11-08", last: "11-08" } },
].map((message) => Object.freeze({ days: null, ...message }));

const originalOf = (id) => ORIGINAL_STATUSES.find((message) => message.id === id);
const sameDays = (a, b) => (a?.first ?? null) === (b?.first ?? null) && (a?.last ?? null) === (b?.last ?? null);

// Control characters, the invisible marks that turn text around, and any run
// of spaces. The marks that hold an emoji together stay.
const UNSEEN = /[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069\s]+/gu;

// A message as it is kept: one line, no control characters.
export const cleanStatus = (value) => (typeof value === "string" ? value.replace(UNSEEN, " ").trim() : "");

export class StatusMessageStore {
  #db;
  #statements;
  #now;

  // `database` is an open database, or a file name (":memory:" for tests).
  constructor(database = ":memory:", { now = Date.now } = {}) {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#db = db;
    this.#now = now;
    this.#statements = {
      all: db.prepare("SELECT * FROM status_messages ORDER BY id DESC"),
      own: db.prepare("SELECT COUNT(*) AS total FROM status_messages WHERE original IS NULL"),
      add: db.prepare("INSERT INTO status_messages (text, first_day, last_day, shown, updated_at) VALUES (?, ?, ?, 1, ?)"),
      change: db.prepare("UPDATE status_messages SET text = ?, first_day = ?, last_day = ?, shown = ?, updated_at = ? WHERE id = ? AND original IS NULL"),
      remove: db.prepare("DELETE FROM status_messages WHERE id = ? AND original IS NULL"),
      // An original's row: no text means its own words and days.
      changeOriginal: db.prepare(`
        INSERT INTO status_messages (original, text, first_day, last_day, shown, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (original) DO UPDATE SET
          text = excluded.text, first_day = excluded.first_day, last_day = excluded.last_day,
          shown = excluded.shown, updated_at = excluded.updated_at`),
      resetOriginal: db.prepare("DELETE FROM status_messages WHERE original = ?"),
    };
  }

  // Every message, the developers' own first (newest first), then the originals:
  //   { id, own, text, days: { first, last } | null, on, edited }
  // `id` is a string: a number for an own one, a word for an original.
  // `edited`: an original whose words or days were changed.
  list() {
    const rows = this.#statements.all.all();
    const changed = new Map(rows.filter((row) => row.original !== null).map((row) => [row.original, row]));
    const daysOf = (row) => (row.first_day === null ? null : { first: row.first_day, last: row.last_day });
    return [
      ...rows.filter((row) => row.original === null).map((row) => ({ id: String(row.id), own: true, text: row.text, days: daysOf(row), on: row.shown === 1, edited: false })),
      ...ORIGINAL_STATUSES.map(({ id, text, days }) => {
        const row = changed.get(id);
        const edited = typeof row?.text === "string";
        return { id, own: false, text: edited ? row.text : text, days: edited ? daysOf(row) : days, on: row ? row.shown === 1 : true, edited };
      }),
    ];
  }

  get(id) {
    return this.list().find((message) => message.id === id) ?? null;
  }

  // Adds a message and returns it, or null when there are MAX_OWN_STATUSES already.
  add({ text, days = null }) {
    return inTransaction(this.#db, () => {
      if (this.#statements.own.get().total >= MAX_OWN_STATUSES) {
        return null;
      }
      const { lastInsertRowid } = this.#statements.add.run(text, days?.first ?? null, days?.last ?? null, this.#now());
      return this.get(String(lastInsertRowid));
    });
  }

  // Changes what is given ({ text?, days?, on? }) and returns the message, or
  // null when there is no such message. An original that ends up as it was
  // isn't kept as a change.
  change(id, changes) {
    return inTransaction(this.#db, () => {
      const message = this.get(id);
      if (!message) {
        return null;
      }
      const { text, days, on } = { ...message, ...changes };
      const first = days?.first ?? null;
      const last = days?.last ?? null;
      if (message.own) {
        this.#statements.change.run(text, first, last, on ? 1 : 0, this.#now(), Number(id));
        return this.get(id);
      }
      const original = originalOf(id);
      const same = text === original.text && sameDays(days, original.days);
      if (same && on) {
        this.#statements.resetOriginal.run(id);
      } else {
        this.#statements.changeOriginal.run(id, same ? null : text, same ? null : first, same ? null : last, on ? 1 : 0, this.#now());
      }
      return this.get(id);
    });
  }

  // Gives an original its own words and days back, on or off as it is now.
  reset(id) {
    const original = originalOf(id);
    return original ? this.change(id, { text: original.text, days: original.days }) : null;
  }

  // Deletes one of the developers' own. Originals can only be switched off.
  remove(id) {
    return this.#statements.remove.run(Number(id)).changes > 0;
  }
}
