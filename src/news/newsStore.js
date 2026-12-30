// Rabble news: short announcements the bot's developers write on the
// dashboard (/dev/news). A post can go three places, each on its own:
//   - the site: the public /news page and the news card on the dashboard,
//     for everyone (`site`);
//   - by DM (newsSender.js), only to people who turned "Rabble news" on for
//     their account (members/accountPrefs.js) (`dm`);
//   - in the staff channel a server picked for it (channelNews.js), only in
//     servers that picked one (`channels`).
//
// The dashboard and the bot are two processes that share the database: the
// dashboard queues a post here, and the bot picks it up within a minute.
// A post goes out once. For the DMs, `cursor` is the last person reached, so
// a restart carries on where it stopped. For the staff channels, the servers
// still waiting are rows in news_channel_queue, and a server's row goes right
// before it is posted to, so no restart or second process posts there twice.
//
// `status` is about the DMs: a post without them is finished once it is
// saved. `channelWaiting` says how many servers still wait for theirs.

import { inTransaction, openDatabase } from "../storage/database.js";

export const MAX_NEWS_TITLE = 100;
export const MAX_NEWS_BODY = 1500;
export const MAX_NEWS_LINK = 300;
// Real news (not a test to yourself) at most this often, so a slip of the
// hand can't reach everyone twice and it stays rare enough to be welcome.
// DMs and staff channels each have their own day.
export const NEWS_GAP_MS = 24 * 60 * 60 * 1000;
// How many past posts the Developer page lists.
export const NEWS_HISTORY = 20;
// How many posts the public news page shows.
export const NEWS_ON_SITE = 30;

export const NewsStatus = Object.freeze({ QUEUED: "queued", SENDING: "sending", SENT: "sent", CANCELLED: "cancelled" });

const toPost = (row) =>
  row && {
    id: row.id,
    title: row.title,
    body: row.body,
    link: row.link ?? null,
    onlyUser: row.only_user ?? null,
    createdBy: row.created_by,
    createdByName: row.created_by_name ?? null,
    createdAt: row.created_at,
    status: row.status,
    cursor: row.cursor ?? "",
    audience: row.audience,
    sent: row.sent,
    failed: row.failed,
    finishedAt: row.finished_at ?? null,
    site: row.site === 1,
    dm: row.dm === 1,
    channels: row.channels === 1,
    channelAudience: row.channel_audience,
    channelSent: row.channel_sent,
    channelFailed: row.channel_failed,
    channelWaiting: row.channel_waiting ?? 0,
  };

// A post with how many servers still wait for it.
const WAITING = "(SELECT COUNT(*) FROM news_channel_queue WHERE post_id = news_posts.id)";
const SELECT_POST = `SELECT news_posts.*, ${WAITING} AS channel_waiting FROM news_posts`;

// What anyone may read of a post on the site: no names, no counts.
export const publicPost = (post) => ({ id: post.id, title: post.title, body: post.body, link: post.link, at: post.createdAt });

// A link for the news button: https only, or null.
export function newsLink(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" && url.href.length <= MAX_NEWS_LINK ? url.href : null;
  } catch {
    return null;
  }
}

export class NewsStore {
  #db;
  #statements;

  constructor(database = ":memory:", { now = Date.now } = {}) {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#db = db;
    this.now = now;
    this.#statements = {
      insert: db.prepare(`
        INSERT INTO news_posts (title, body, link, only_user, created_by, created_by_name, created_at, audience, site, dm, channels, channel_audience, status, finished_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      // On the site, newest first. A test to one person is never there.
      published: db.prepare(`${SELECT_POST} WHERE site = 1 AND only_user IS NULL ORDER BY id DESC LIMIT ?`),
      setSite: db.prepare("UPDATE news_posts SET site = ? WHERE id = ? AND only_user IS NULL"),
      get: db.prepare(`${SELECT_POST} WHERE id = ?`),
      list: db.prepare(`${SELECT_POST} ORDER BY id DESC LIMIT ?`),
      next: db.prepare(`${SELECT_POST} WHERE status IN ('queued', 'sending') ORDER BY id LIMIT 1`),
      // The newest real post that reached (or will reach) people by DM, and servers.
      lastDm: db.prepare("SELECT created_at FROM news_posts WHERE only_user IS NULL AND dm = 1 AND (status != 'cancelled' OR sent > 0) ORDER BY id DESC LIMIT 1"),
      lastChannels: db.prepare("SELECT created_at FROM news_posts WHERE channels = 1 AND (status != 'cancelled' OR channel_sent > 0) ORDER BY id DESC LIMIT 1"),
      start: db.prepare("UPDATE news_posts SET status = 'sending' WHERE id = ? AND status = 'queued'"),
      progress: db.prepare("UPDATE news_posts SET cursor = ?, sent = sent + ?, failed = failed + ? WHERE id = ? AND status = 'sending'"),
      finish: db.prepare("UPDATE news_posts SET status = 'sent', finished_at = ? WHERE id = ? AND status = 'sending'"),
      cancel: db.prepare(`UPDATE news_posts SET status = 'cancelled', finished_at = ? WHERE id = ? AND (status IN ('queued', 'sending') OR ${WAITING} > 0)`),
      queueGuild: db.prepare("INSERT OR IGNORE INTO news_channel_queue (post_id, guild_id) VALUES (?, ?)"),
      waitingPosts: db.prepare(`${SELECT_POST} WHERE id IN (SELECT post_id FROM news_channel_queue) ORDER BY id`),
      waitingGuilds: db.prepare("SELECT guild_id FROM news_channel_queue WHERE post_id = ? ORDER BY guild_id"),
      takeGuild: db.prepare("DELETE FROM news_channel_queue WHERE post_id = ? AND guild_id = ?"),
      forgetGuilds: db.prepare("DELETE FROM news_channel_queue WHERE post_id = ?"),
      channelProgress: db.prepare("UPDATE news_posts SET channel_sent = channel_sent + ?, channel_failed = channel_failed + ? WHERE id = ?"),
      channelUnwanted: db.prepare("UPDATE news_posts SET channel_audience = channel_audience - 1 WHERE id = ?"),
      failWaiting: db.prepare(`UPDATE news_posts SET channel_failed = channel_failed + ${WAITING} WHERE id = ?`),
    };
  }

  // Saves a post. `onlyUser` makes it a test for that one person (by DM, never
  // on the site or in a channel). `site` shows it on the site at once; `dm`
  // and `guildIds` (the servers whose staff channel gets it) queue it for the
  // bot to send. A post without DMs is finished as soon as it is saved.
  queue({ title, body, link = null, onlyUser = null, createdBy, createdByName = null, audience = 0, site = false, dm = true, guildIds = [] }) {
    const at = this.now();
    const real = onlyUser === null;
    const onSite = Boolean(site) && real;
    const byDm = Boolean(dm) || !real;
    const servers = real ? [...new Set(guildIds)] : [];
    const id = inTransaction(this.#db, () => {
      const { lastInsertRowid } = this.#statements.insert.run(
        title,
        body,
        link,
        onlyUser,
        createdBy,
        createdByName,
        at,
        byDm ? audience : 0,
        onSite ? 1 : 0,
        byDm ? 1 : 0,
        servers.length > 0 ? 1 : 0,
        servers.length,
        byDm ? NewsStatus.QUEUED : NewsStatus.SENT,
        byDm ? null : at,
      );
      servers.forEach((guildId) => this.#statements.queueGuild.run(lastInsertRowid, guildId));
      return Number(lastInsertRowid);
    });
    return this.get(id);
  }

  // What the site shows, newest first.
  published(limit = NEWS_ON_SITE) {
    return this.#statements.published.all(limit).map(toPost);
  }

  // Puts a post on the site or takes it off. False for a test or a post that is gone.
  setSite(id, on) {
    return this.#statements.setSite.run(on ? 1 : 0, id).changes > 0;
  }

  get(id) {
    return toPost(this.#statements.get.get(id)) ?? null;
  }

  // Newest first.
  list(limit = NEWS_HISTORY) {
    return this.#statements.list.all(limit).map(toPost);
  }

  // The post whose DMs are waiting or part-way sent (oldest first), or null.
  next() {
    return toPost(this.#statements.next.get()) ?? null;
  }

  // When real news may next go out by DM: 0 when it may now.
  nextAllowedAt() {
    return this.#dayAfter(this.#statements.lastDm.get());
  }

  // The same for staff channels.
  channelsNextAllowedAt() {
    return this.#dayAfter(this.#statements.lastChannels.get());
  }

  #dayAfter(last) {
    const at = last === undefined ? 0 : last.created_at + NEWS_GAP_MS;
    return at > this.now() ? at : 0;
  }

  start(id) {
    this.#statements.start.run(id);
  }

  // After each person: where the send has got to. False when the post was
  // cancelled meanwhile (the sender stops).
  progress(id, { cursor, sent = 0, failed = 0 }) {
    return this.#statements.progress.run(cursor, sent, failed, id).changes > 0;
  }

  finish(id) {
    this.#statements.finish.run(this.now(), id);
  }

  // Stops a post that is waiting or part-way sent, by DM and in staff
  // channels. False when it already finished.
  cancel(id) {
    return inTransaction(this.#db, () => {
      const stopped = this.#statements.cancel.run(this.now(), id).changes > 0;
      this.#statements.forgetGuilds.run(id);
      return stopped;
    });
  }

  // --- Staff channels (channelNews.js) ---

  // The posts some server still waits for, oldest first. Servers nobody could
  // reach for a day (an outage, a bot that left) are given up on here and
  // count as not reached: old news isn't posted late.
  waitingPosts() {
    const posts = this.#statements.waitingPosts.all().map(toPost);
    const oldest = this.now() - NEWS_GAP_MS;
    posts.filter((post) => post.createdAt <= oldest).forEach((post) => this.#giveUp(post.id));
    return posts.filter((post) => post.createdAt > oldest);
  }

  #giveUp(id) {
    inTransaction(this.#db, () => {
      this.#statements.failWaiting.run(id);
      this.#statements.forgetGuilds.run(id);
    });
  }

  // The servers still waiting for a post.
  waitingGuilds(id) {
    return this.#statements.waitingGuilds.all(id).map((row) => row.guild_id);
  }

  // Takes a server off a post's list, right before posting there. False when
  // it isn't on it any more: the post was stopped, or another process has it.
  takeGuild(id, guildId) {
    return this.#statements.takeGuild.run(id, guildId).changes > 0;
  }

  // Counts how posting in one server went: true when it was posted, false when
  // the server couldn't be reached, null when it turned updates off since the
  // post was written (it no longer counts as one the post is for).
  channelDone(id, posted) {
    if (posted === null) {
      this.#statements.channelUnwanted.run(id);
      return;
    }
    this.#statements.channelProgress.run(posted ? 1 : 0, posted ? 0 : 1, id);
  }
}
