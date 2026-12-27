// Choices that belong to a person's Discord account, not to one server:
//
//   - Rabble news by DM. Off until the person turns it on themselves (the
//     dashboard's account menu, /mydata, or the button on the "Add Rabble to
//     a server" note). Only people who turned it on are ever sent news
//     (news/newsSender.js), and every news DM has a button to turn it off.
//   - No copy of their messages. Off until the person turns it on on the
//     website's account page (members/messageOptOut.js): the server log then keeps no copy
//     of their new messages (logs/serverLog.js), on every server.
//   - When they were last shown the "Add Rabble to a server" note
//     (guilds/installNudge.js), so it shows at most once a week.
//
// A privacy request deletes all of it (members/personalData.js).

import { openDatabase } from "../storage/database.js";

export class AccountPrefStore {
  #statements;

  constructor(database = ":memory:", { now = Date.now } = {}) {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.now = now;
    this.#statements = {
      news: db.prepare("SELECT news_dm FROM account_prefs WHERE user_id = ?"),
      setNews: db.prepare(`
        INSERT INTO account_prefs (user_id, news_dm, news_at) VALUES (?1, ?2, ?3)
        ON CONFLICT (user_id) DO UPDATE SET news_dm = excluded.news_dm, news_at = excluded.news_at`),
      // Writes only when the note is due, so two commands at once show it once.
      takeNudge: db.prepare(`
        INSERT INTO account_prefs (user_id, add_nudge_at) VALUES (?1, ?2)
        ON CONFLICT (user_id) DO UPDATE SET add_nudge_at = excluded.add_nudge_at
        WHERE account_prefs.add_nudge_at IS NULL OR account_prefs.add_nudge_at <= ?3`),
      noCopy: db.prepare("SELECT no_message_copy FROM account_prefs WHERE user_id = ?"),
      setNoCopy: db.prepare(`
        INSERT INTO account_prefs (user_id, no_message_copy, no_message_copy_at) VALUES (?1, ?2, ?3)
        ON CONFLICT (user_id) DO UPDATE SET no_message_copy = excluded.no_message_copy, no_message_copy_at = excluded.no_message_copy_at`),
      count: db.prepare("SELECT COUNT(*) AS total FROM account_prefs WHERE news_dm = 1"),
      page: db.prepare("SELECT user_id FROM account_prefs WHERE news_dm = 1 AND user_id > ? ORDER BY user_id LIMIT ?"),
    };
  }

  // Whether this person asked for Rabble news by DM.
  newsOn(userId) {
    return this.#statements.news.get(userId)?.news_dm === 1;
  }

  setNews(userId, on) {
    this.#statements.setNews.run(userId, on ? 1 : 0, this.now());
    return Boolean(on);
  }

  // Whether this person asked that no copy of their messages is kept.
  noMessageCopy(userId) {
    return this.#statements.noCopy.get(userId)?.no_message_copy === 1;
  }

  setNoMessageCopy(userId, on) {
    this.#statements.setNoCopy.run(userId, on ? 1 : 0, this.now());
    return Boolean(on);
  }

  // True when the "Add Rabble to a server" note is due for this person (never
  // shown, or last shown `everyMs` ago or longer), and notes that it's shown now.
  takeNudge(userId, everyMs) {
    const at = this.now();
    return this.#statements.takeNudge.run(userId, at, at - everyMs).changes > 0;
  }

  // How many people asked for news.
  newsCount() {
    return Number(this.#statements.count.get().total);
  }

  // Up to `limit` people who asked for news, in ID order, after `afterUserId`.
  newsPage(afterUserId = "", limit = 50) {
    return this.#statements.page.all(afterUserId ?? "", limit).map((row) => row.user_id);
  }
}

// A store that remembers nothing (tests and commands built without one).
export const noAccountPrefs = Object.freeze({ newsOn: () => false, setNews: (userId, on) => Boolean(on), noMessageCopy: () => false, setNoMessageCopy: (userId, on) => Boolean(on), takeNudge: () => false, newsCount: () => 0, newsPage: () => [] });
