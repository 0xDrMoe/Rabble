// The names of people who left a server (data/bot.db), kept for a week, so the
// Members page can show them without asking Discord about each one. Discord
// allows that 30 times every 30 seconds, for everything the dashboard does.
// Saved when someone leaves, and when the page had to look someone up.

import { openDatabase } from "../storage/database.js";

export const LEFT_NAME_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export class LeftNameStore {
  #statements;

  // `database` is an open database, or a file name (":memory:" for tests).
  constructor(database = ":memory:") {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#statements = {
      save: db.prepare("INSERT OR REPLACE INTO left_names (user_id, username, display_name, avatar, bot, saved_at) VALUES (?, ?, ?, ?, ?, ?)"),
      get: db.prepare("SELECT username, display_name, avatar, bot FROM left_names WHERE user_id = ? AND saved_at > ?"),
      prune: db.prepare("DELETE FROM left_names WHERE saved_at <= ?"),
    };
  }

  // `user` is a Discord user, from discord.js (globalName) or the API (global_name).
  save(user, now = Date.now()) {
    if (!user?.username) {
      return;
    }
    const displayName = user.globalName ?? user.global_name ?? user.username;
    this.#statements.save.run(user.id, user.username, displayName, user.avatar ?? null, user.bot ? 1 : 0, now);
  }

  // { username, displayName, avatar, bot }, or null when it isn't known (any more).
  get(userId, now = Date.now()) {
    const row = this.#statements.get.get(userId, now - LEFT_NAME_KEEP_MS);
    return row ? { username: row.username, displayName: row.display_name, avatar: row.avatar, bot: row.bot === 1 } : null;
  }

  // Deletes the names that were kept long enough. Returns how many went.
  prune(now = Date.now()) {
    return Number(this.#statements.prune.run(now - LEFT_NAME_KEEP_MS).changes);
  }
}
