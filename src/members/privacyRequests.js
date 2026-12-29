// Privacy requests: how a person's data is copied out or deleted.
//
// Nobody can see or delete their stored data with a command or on the
// dashboard. A person emails the contact on the Privacy Policy; one of the
// bot's developers then uses `npm run privacy` on the server (tools/privacy.js):
//
//   export   writes everything held about that person to a file, to answer
//            an access request by email.
//   erase    notes a deletion. Nothing is deleted yet: the data is held for
//            HOLD_DAYS days (so a mistake or a false request can be undone
//            with `cancel`), then the bot deletes it for good.
//
// USER_TABLES below names every table that holds a user ID and says what a
// deletion does with it. tests/privacyRequests.test.js fails when a new table
// with a user ID column isn't listed, so a new feature has to decide.
//
// What a deletion keeps, and why, is told to people in the Privacy Policy
// (src/dashboard/legal/privacy.html): keep the two in step.

import { inTransaction, openDatabase } from "../storage/database.js";
import { createPersonalData } from "./personalData.js";

export const HOLD_DAYS = 14;
// A finished or cancelled request's own note is kept this long, so a restore
// from a backup (kept up to 30 days) can be followed by the same deletions.
export const NOTE_KEEP_DAYS = 60;
export const PURGE_CHECK_MS = 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

export const Reason = Object.freeze({ EMAIL: "email", ACCOUNT_DELETED: "account-deleted" });
export const RequestStatus = Object.freeze({ PENDING: "pending", DONE: "done", CANCELLED: "cancelled" });

export const isUserId = (value) => typeof value === "string" && /^\d{15,21}$/.test(value);

// Why a table's rows stay after a deletion.
const SAFETY = "A server's safety record, kept by its staff";
const BILLING = "A payment or plan record, kept for tax and billing law";
const AUDIT = "A record of what was changed and by whom, which ends on its own";
const STAFF = "What a staff member set up for a server; it belongs to the server";
const SHORT = "Ends on its own shortly";

// table → {
//   columns  the columns that hold a user ID (what `export` matches on)
//   erase    "personalData": deleted by members/personalData.js
//            [sql, ...]: run with the user ID as the only value
//   keep     why the rows stay instead
//   omit     columns never written to an export (secrets, other people's text)
// }
export const USER_TABLES = {
  // The person's own things (members/personalData.js).
  account_prefs: { columns: ["user_id"], erase: "personalData" },
  afk: { columns: ["user_id"], erase: "personalData" },
  afk_quiet_returns: { columns: ["user_id"], erase: "personalData" },
  birthdays: { columns: ["user_id"], erase: "personalData" },
  calendar_rsvps: { columns: ["user_id"], erase: "personalData" },
  counting_state: { columns: ["last_user_id"], erase: "personalData" },
  dashboard_secrets: { columns: ["user_id"], erase: "personalData" },
  highlights: { columns: ["user_id"], erase: "personalData" },
  invite_joins: { columns: ["user_id", "inviter_id"], erase: "personalData" },
  music_playlists: { columns: ["user_id"], erase: "personalData" },
  poll_votes: { columns: ["user_id"], erase: "personalData" },
  quotes: { columns: ["author_id", "added_by"], erase: "personalData" },
  role_confirm_prefs: { columns: ["user_id"], erase: "personalData" },
  user_time_zones: { columns: ["user_id"], erase: "personalData" },
  voice_time: { columns: ["user_id"], erase: "personalData" },

  // More about the person, deleted here.
  reminders: { columns: ["user_id"], erase: ["DELETE FROM reminders WHERE user_id = ?"] },
  // Their own applications go; where they reviewed someone else's, only their name does.
  applications: {
    columns: ["user_id", "decided_by"],
    erase: [
      "DELETE FROM applications WHERE user_id = ?1",
      "UPDATE applications SET decided_by = NULL WHERE decided_by = ?1",
      `UPDATE applications SET votes = json_remove(votes, '$."' || ?1 || '"') WHERE instr(votes, ?1) > 0`,
    ],
  },
  application_forms: { columns: ["created_by"], keep: STAFF },
  economy_balances: { columns: ["user_id"], erase: ["DELETE FROM economy_balances WHERE user_id = ?"] },
  board_archives: { columns: ["user_id"], erase: ["DELETE FROM board_archives WHERE user_id = ?"] },
  bot_votes: { columns: ["user_id"], erase: ["DELETE FROM bot_votes WHERE user_id = ?"] },
  dashboard_layouts: { columns: ["user_id"], erase: ["DELETE FROM dashboard_layouts WHERE user_id = ?"] },
  dashboard_sessions: { columns: ["user_id"], erase: ["DELETE FROM dashboard_sessions WHERE user_id = ?"], omit: ["id_hash", "access_token", "guilds"] },
  giveaway_entries: { columns: ["user_id"], erase: ["DELETE FROM giveaway_entries WHERE user_id = ?"] },
  left_names: { columns: ["user_id"], erase: ["DELETE FROM left_names WHERE user_id = ?"] },
  member_events: { columns: ["user_id"], erase: ["DELETE FROM member_events WHERE user_id = ?"] },
  member_xp: { columns: ["user_id"], erase: ["DELETE FROM member_xp WHERE user_id = ?"] },
  xp_daily: { columns: ["user_id"], erase: ["DELETE FROM xp_daily WHERE user_id = ?"] },
  quote_optouts: { columns: ["user_id"], erase: ["DELETE FROM quote_optouts WHERE user_id = ?"] },
  raid_events: { columns: ["user_id"], erase: ["DELETE FROM raid_events WHERE user_id = ?"] },
  raid_requests: { columns: ["user_id"], erase: ["DELETE FROM raid_requests WHERE user_id = ?"] },
  recent_messages: { columns: ["author_id"], erase: ["DELETE FROM recent_messages WHERE author_id = ?"] },
  referral_codes: { columns: ["user_id"], erase: ["DELETE FROM referral_codes WHERE user_id = ?"] },
  saved_roles: { columns: ["user_id", "moderator_id"], erase: ["DELETE FROM saved_roles WHERE user_id = ?"] },
  weekly_board_posts: { columns: ["winner_id"], erase: ["UPDATE weekly_board_posts SET winner_id = NULL WHERE winner_id = ?"] },

  // Kept: safety.
  cases: { columns: ["user_id", "moderator_id"], keep: SAFETY },
  ban_appeals: { columns: ["user_id", "decided_by"], keep: SAFETY },
  banned_looks: { columns: ["user_id"], keep: SAFETY },
  message_reports: { columns: ["author_id", "reporter_id", "handled_by"], keep: SAFETY },
  ticket_blocks: { columns: ["user_id", "moderator_id"], keep: SAFETY },
  // The transcript holds other people's messages too: it is never exported
  // automatically. A developer reads it and sends the person's own part.
  tickets: { columns: ["user_id", "closed_by", "claimed_by"], keep: `${SAFETY} (support tickets; its staff can delete them)`, omit: ["transcript", "ai_triage", "ai_summary"] },
  ticket_events: { columns: ["actor_id"], keep: SAFETY },
  temp_roles: { columns: ["user_id", "moderator_id"], keep: `${SAFETY}; it ends when the role is taken back` },
  ai_policy_reviews: { columns: ["submitted_by", "reviewed_by"], keep: AUDIT },
  ai_action_requests: { columns: ["target_id", "decided_by"], keep: "What the AI assistant proposed in a ticket and what an admin answered, deleted after 90 days" },
  ai_flags: { columns: ["user_id", "reviewed_by"], keep: "An AI safety record, deleted after 90 days", omit: ["signals", "excerpt"] },

  // Kept: payments and plans.
  subscriptions: { columns: ["user_id"], keep: BILLING },
  pro_servers: { columns: ["user_id"], keep: BILLING },
  ai_addons: { columns: ["user_id"], keep: BILLING },
  ai_payments: { columns: ["user_id"], keep: BILLING },
  gift_codes: { columns: ["buyer_id", "redeemed_by"], keep: BILLING, omit: ["code", "session_id"] },
  referrals: { columns: ["referred_id", "referrer_id"], keep: BILLING },
  pro_applications: { columns: ["user_id", "decided_by"], keep: BILLING },
  guild_plans: { columns: ["updated_by"], keep: BILLING },

  // Kept: audit trails, which are capped or timed.
  dashboard_activity: { columns: ["user_id"], keep: AUDIT, omit: ["undo"] },
  dev_actions: { columns: ["user_id"], keep: AUDIT },

  // Kept: what staff made for a server.
  auto_backup_schedules: { columns: ["updated_by"], keep: STAFF },
  calendar_events: { columns: ["created_by"], keep: STAFF },
  card_backgrounds: { columns: ["updated_by"], keep: STAFF, omit: ["data"] },
  channel_timers: { columns: ["moderator_id"], keep: SHORT },
  custom_bots: { columns: ["owner_id", "bot_user_id"], keep: `${STAFF}; the owner removes the bot on the dashboard`, omit: ["token"] },
  feeds: { columns: ["created_by"], keep: STAFF, omit: ["seen"] },
  form_feeds: { columns: ["created_by"], keep: STAFF, omit: ["secret"] },
  giveaways: { columns: ["host_id"], keep: `${STAFF}; deleted 30 days after it ends` },
  kb_articles: { columns: ["updated_by"], keep: STAFF },
  news_posts: { columns: ["only_user", "created_by"], keep: "Rabble's own news posts" },
  polls: { columns: ["author_id"], keep: `${STAFF}; deleted 30 days after it ends` },
  scheduled_messages: { columns: ["created_by"], keep: STAFF },
  sent_messages: { columns: ["sent_by", "edited_by"], keep: STAFF },
  stickies: { columns: ["created_by"], keep: STAFF },
  bot_guilds: { columns: ["owner_id"], keep: "The bot's list of servers; the row goes when the bot leaves" },
  temp_voice_channels: { columns: ["owner_id"], keep: SHORT },
};

// The most rows of one table that go into an export.
const EXPORT_ROW_LIMIT = 5000;

const hasTable = (db, table) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));

// Options:
//   database   the bot's database (or a file name)
//   now        () => ms, for tests
//   onErased   ({ userId, highlightGuildIds }) after a deletion, so caches catch up
export function createPrivacyRequests({ database = ":memory:", now = Date.now, onErased = () => {}, holdDays = HOLD_DAYS } = {}) {
  const db = typeof database === "string" ? openDatabase(database) : database;
  let highlightGuildIds = [];
  const personalData = createPersonalData({ database: db, onDeleted: (deleted) => (highlightGuildIds = deleted.highlightGuildIds) });
  const extraErasures = Object.values(USER_TABLES)
    .filter((entry) => Array.isArray(entry.erase))
    .flatMap((entry) => entry.erase.map((sql) => db.prepare(sql)));

  const statements = {
    add: db.prepare("INSERT INTO privacy_requests (user_id, status, reason, note, requested_at, purge_at) VALUES (?, 'pending', ?, ?, ?, ?)"),
    pendingFor: db.prepare("SELECT * FROM privacy_requests WHERE user_id = ? AND status = 'pending'"),
    cancel: db.prepare("UPDATE privacy_requests SET status = 'cancelled', finished_at = ? WHERE user_id = ? AND status = 'pending'"),
    due: db.prepare("SELECT * FROM privacy_requests WHERE status = 'pending' AND purge_at <= ? ORDER BY purge_at"),
    finish: db.prepare("UPDATE privacy_requests SET status = 'done', finished_at = ?, rows_deleted = ? WHERE id = ?"),
    list: db.prepare("SELECT * FROM privacy_requests ORDER BY status = 'pending' DESC, requested_at DESC LIMIT 200"),
    forget: db.prepare("DELETE FROM privacy_requests WHERE status != 'pending' AND finished_at <= ?"),
  };

  const toRequest = (row) =>
    row && {
      id: Number(row.id),
      userId: row.user_id,
      status: row.status,
      reason: row.reason,
      note: row.note ?? "",
      requestedAt: Number(row.requested_at),
      purgeAt: Number(row.purge_at),
      finishedAt: row.finished_at === null ? null : Number(row.finished_at),
      rowsDeleted: row.rows_deleted === null ? null : Number(row.rows_deleted),
    };

  const checkId = (userId) => {
    if (!isUserId(userId)) {
      throw new TypeError("That isn't a Discord user ID (numbers only).");
    }
  };

  // Deletes the person's data now. Returns how many records went or changed.
  function erase(userId) {
    checkId(userId);
    highlightGuildIds = [];
    // Two transactions (personalData.js has its own). If the bot stops between
    // them the request is still waiting, and the next run finishes the job.
    const personal = personalData.deleteAll(userId);
    const rows = personal + inTransaction(db, () => extraErasures.reduce((total, statement) => total + Number(statement.run(userId).changes), 0));
    return { rows, highlightGuildIds };
  }

  return {
    holdDays,

    // Everything held about the person, for an access request:
    // { userId, madeAt, tables: { <table>: [rows] }, kept: { <table>: why }, cut: [tables over the row limit] }.
    exportFor(userId) {
      checkId(userId);
      const tables = {};
      const kept = {};
      const cut = [];
      for (const [table, entry] of Object.entries(USER_TABLES)) {
        if (!hasTable(db, table)) {
          continue;
        }
        const where = entry.columns.map((column) => `${column} = ?1`).join(" OR ");
        const rows = db.prepare(`SELECT * FROM ${table} WHERE ${where} LIMIT ${EXPORT_ROW_LIMIT + 1}`).all(userId);
        if (rows.length === 0) {
          continue;
        }
        if (rows.length > EXPORT_ROW_LIMIT) {
          rows.length = EXPORT_ROW_LIMIT;
          cut.push(table);
        }
        const omit = new Set(entry.omit ?? []);
        tables[table] = rows.map((row) => Object.fromEntries(Object.entries(row).filter(([column, value]) => !omit.has(column) && !(value instanceof Uint8Array))));
        if (entry.keep) {
          kept[table] = entry.keep;
        }
      }
      return { userId, madeAt: new Date(now()).toISOString(), tables, kept, cut };
    },

    // Notes a deletion, done HOLD_DAYS from now. One per person at a time:
    // asking again returns the one already waiting.
    request(userId, { reason = Reason.EMAIL, note = "" } = {}) {
      checkId(userId);
      if (!Object.values(Reason).includes(reason)) {
        throw new TypeError(`The reason should be one of: ${Object.values(Reason).join(", ")}.`);
      }
      const waiting = statements.pendingFor.get(userId);
      if (waiting) {
        return { request: toRequest(waiting), created: false };
      }
      const at = now();
      statements.add.run(userId, reason, String(note).slice(0, 300) || null, at, at + holdDays * DAY_MS);
      return { request: toRequest(statements.pendingFor.get(userId)), created: true };
    },

    // Calls off a deletion that hasn't happened yet. → true when there was one.
    cancel(userId) {
      checkId(userId);
      return Number(statements.cancel.run(now(), userId).changes) > 0;
    },

    pendingFor(userId) {
      return toRequest(statements.pendingFor.get(userId)) ?? null;
    },

    // Waiting ones first, then the newest.
    list() {
      return statements.list.all().map(toRequest);
    },

    // Does every deletion whose hold has ended. → [{ id, userId, rows }].
    runDue() {
      const done = [];
      for (const row of statements.due.all(now())) {
        const result = erase(row.user_id);
        statements.finish.run(now(), result.rows, row.id);
        done.push({ id: Number(row.id), userId: row.user_id, rows: result.rows });
        onErased({ userId: row.user_id, highlightGuildIds: result.highlightGuildIds });
      }
      statements.forget.run(now() - NOTE_KEEP_DAYS * DAY_MS);
      return done;
    },
  };
}

// Runs the due deletions every PURGE_CHECK_MS, in the bot's own process (so
// its caches hear about them).
export function createPrivacyPurge({ requests, logger }) {
  let timer;
  const run = () => {
    try {
      for (const entry of requests.runDue()) {
        // The user ID stays out of the log: the request's own note has it.
        logger.info("Deleted a person's data after the hold", { request: entry.id, rows: entry.rows });
      }
    } catch (error) {
      logger.error("Couldn't run the privacy deletions that are due", { error });
    }
  };
  return {
    start() {
      clearInterval(timer);
      run();
      timer = setInterval(run, PURGE_CHECK_MS);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
    },
    run,
  };
}
