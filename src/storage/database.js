// The bot's SQLite database (data/bot.db), using Node's built-in node:sqlite
// module, so there's no database server or native package to install. It holds
// moderation cases, per-server settings and dashboard logins. The bot and the
// dashboard each open it; WAL mode lets them read and write at the same time.
//
// The schema is upgraded in place on startup: each entry in MIGRATIONS moves
// the database up one version (stored in PRAGMA user_version). Never edit a
// released migration; add a new one instead.

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

export const DEFAULT_DATABASE_FILE = fileURLToPath(new URL("../../data/bot.db", import.meta.url));

const MIGRATIONS = [
  // 1: moderation cases.
  `
  CREATE TABLE guild_counters (
    guild_id  TEXT PRIMARY KEY,
    last_case INTEGER NOT NULL
  );
  CREATE TABLE cases (
    guild_id       TEXT    NOT NULL,
    case_number    INTEGER NOT NULL,
    action         TEXT    NOT NULL,
    user_id        TEXT    NOT NULL,
    user_tag       TEXT,
    moderator_id   TEXT    NOT NULL,
    moderator_tag  TEXT,
    reason         TEXT,
    duration_ms    INTEGER,
    expires_at     INTEGER,
    pending_unban  INTEGER NOT NULL DEFAULT 0,
    dm_sent        INTEGER,
    log_channel_id TEXT,
    log_message_id TEXT,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER,
    PRIMARY KEY (guild_id, case_number)
  );
  CREATE INDEX cases_by_user ON cases (guild_id, user_id, case_number);
  CREATE INDEX cases_pending_unban ON cases (expires_at) WHERE pending_unban = 1;
  `,
  // 2: per-server settings, one row per setting, values stored as JSON.
  `
  CREATE TABLE guild_settings (
    guild_id TEXT NOT NULL,
    key      TEXT NOT NULL,
    value    TEXT NOT NULL,
    PRIMARY KEY (guild_id, key)
  );
  `,
  // 3: dashboard logins. The session ID is stored hashed and the Discord
  // access token encrypted, so a copy of the database can't be used to log in.
  `
  CREATE TABLE dashboard_sessions (
    id_hash          TEXT    PRIMARY KEY,
    user_id          TEXT    NOT NULL,
    username         TEXT    NOT NULL,
    avatar           TEXT,
    access_token     TEXT    NOT NULL,
    guilds           TEXT,
    guilds_loaded_at INTEGER,
    created_at       INTEGER NOT NULL,
    expires_at       INTEGER NOT NULL
  );
  CREATE INDEX dashboard_sessions_expiry ON dashboard_sessions (expires_at);
  `,
  // 4: reminders (/remind). Kept until they're sent, so they survive restarts.
  `
  CREATE TABLE reminders (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id   TEXT    NOT NULL,
    channel_id TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    text       TEXT    NOT NULL,
    private    INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    due_at     INTEGER NOT NULL
  );
  CREATE INDEX reminders_due ON reminders (due_at);
  CREATE INDEX reminders_by_user ON reminders (guild_id, user_id, due_at);
  `,
  // 5: giveaways (/giveaway) and who entered them. Ended giveaways are kept
  // for a while so they can be rerolled.
  `
  CREATE TABLE giveaways (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id         TEXT    NOT NULL,
    channel_id       TEXT    NOT NULL,
    message_id       TEXT,
    host_id          TEXT    NOT NULL,
    prize            TEXT    NOT NULL,
    winner_count     INTEGER NOT NULL,
    required_role_id TEXT,
    created_at       INTEGER NOT NULL,
    ends_at          INTEGER NOT NULL,
    ended_at         INTEGER,
    winner_ids       TEXT    NOT NULL DEFAULT '[]'
  );
  CREATE INDEX giveaways_due ON giveaways (ended_at, ends_at);
  CREATE INDEX giveaways_by_guild ON giveaways (guild_id, ends_at);
  CREATE TABLE giveaway_entries (
    giveaway_id INTEGER NOT NULL,
    user_id     TEXT    NOT NULL,
    PRIMARY KEY (giveaway_id, user_id)
  ) WITHOUT ROWID;
  `,
  // 6: the starboard (/starboard): which messages are on it, and where.
  `
  CREATE TABLE starboard_posts (
    message_id      TEXT    PRIMARY KEY,
    guild_id        TEXT    NOT NULL,
    channel_id      TEXT    NOT NULL,
    star_message_id TEXT,
    stars           INTEGER NOT NULL DEFAULT 0,
    removed         INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE INDEX starboard_by_star_message ON starboard_posts (star_message_id);
  `,
  // 7: when members joined and left, for their history on the dashboard.
  `
  CREATE TABLE member_events (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    kind     TEXT    NOT NULL,
    at       INTEGER NOT NULL
  );
  CREATE INDEX member_events_by_user ON member_events (guild_id, user_id, at);
  `,
  // 8: support tickets (/tickets): a private thread per ticket. Numbered per server.
  `
  CREATE TABLE tickets (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id     TEXT    NOT NULL,
    number       INTEGER NOT NULL,
    user_id      TEXT    NOT NULL,
    thread_id    TEXT,
    subject      TEXT    NOT NULL,
    created_at   INTEGER NOT NULL,
    closed_at    INTEGER,
    closed_by    TEXT,
    close_reason TEXT,
    UNIQUE (guild_id, number)
  );
  CREATE INDEX tickets_open ON tickets (guild_id, user_id) WHERE closed_at IS NULL;
  CREATE INDEX tickets_by_thread ON tickets (thread_id);
  `,
  // 9: leveling (/rank, /levels): each member's XP. The level is worked out from it.
  `
  CREATE TABLE member_xp (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    user_tag   TEXT,
    xp         INTEGER NOT NULL DEFAULT 0,
    messages   INTEGER NOT NULL DEFAULT 0,
    last_xp_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX member_xp_ranking ON member_xp (guild_id, xp DESC);
  `,
  // 10: ticket transcripts: the conversation, saved when a ticket is closed.
  `
  ALTER TABLE tickets ADD COLUMN transcript TEXT;
  ALTER TABLE tickets ADD COLUMN message_count INTEGER;
  CREATE INDEX tickets_by_number ON tickets (guild_id, number DESC);
  `,
  // 11: join-to-create voice channels (/voice): the channels the bot made, so
  // they're cleaned up when empty, even after a restart.
  `
  CREATE TABLE temp_voice_channels (
    channel_id TEXT    PRIMARY KEY,
    guild_id   TEXT    NOT NULL,
    owner_id   TEXT    NOT NULL,
    created_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX temp_voice_by_owner ON temp_voice_channels (guild_id, owner_id);
  `,
  // 12: scheduled messages (/schedule): posted once or on repeat.
  `
  CREATE TABLE scheduled_messages (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id       TEXT    NOT NULL,
    channel_id     TEXT    NOT NULL,
    content        TEXT    NOT NULL,
    next_at        INTEGER NOT NULL,
    interval_ms    INTEGER,
    allow_mentions INTEGER NOT NULL DEFAULT 0,
    created_by     TEXT    NOT NULL,
    created_at     INTEGER NOT NULL
  );
  CREATE INDEX scheduled_messages_due ON scheduled_messages (next_at);
  CREATE INDEX scheduled_messages_by_guild ON scheduled_messages (guild_id, next_at);
  `,
  // 13: birthdays (/birthday): month and day only, no year. celebrated_on is
  // the last day (YYYY-MM-DD, server time) it was announced; role_given_on the
  // day the birthday role was given, so it's taken back the next day.
  `
  CREATE TABLE birthdays (
    guild_id       TEXT    NOT NULL,
    user_id        TEXT    NOT NULL,
    month          INTEGER NOT NULL,
    day            INTEGER NOT NULL,
    celebrated_on  TEXT,
    role_given_on  TEXT,
    created_at     INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX birthdays_by_date ON birthdays (guild_id, month, day);
  `,
  // 14: what people changed on the dashboard (Activity page). lines is a JSON
  // array of strings. Only the newest few hundred per server are kept.
  `
  CREATE TABLE dashboard_activity (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id    TEXT    NOT NULL,
    user_id     TEXT    NOT NULL,
    user_name   TEXT    NOT NULL,
    summary     TEXT    NOT NULL,
    lines       TEXT    NOT NULL,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX dashboard_activity_by_guild ON dashboard_activity (guild_id, id);
  `,
  // 15: roles the bot took away and should give back: kind "quarantine"
  // (/quarantine, anti-nuke) or "left" (roles members had when they left, for
  // role persistence). role_ids is a JSON array.
  `
  CREATE TABLE saved_roles (
    guild_id      TEXT    NOT NULL,
    user_id       TEXT    NOT NULL,
    kind          TEXT    NOT NULL,
    role_ids      TEXT    NOT NULL,
    reason        TEXT,
    moderator_id  TEXT,
    saved_at      INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, kind)
  ) WITHOUT ROWID;
  CREATE INDEX saved_roles_by_kind ON saved_roles (kind, saved_at);
  `,
  // 16: temporary roles (/temprole): taken away again at expires_at.
  `
  CREATE TABLE temp_roles (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id      TEXT    NOT NULL,
    user_id       TEXT    NOT NULL,
    role_id       TEXT    NOT NULL,
    expires_at    INTEGER NOT NULL,
    moderator_id  TEXT    NOT NULL,
    reason        TEXT,
    created_at    INTEGER NOT NULL,
    UNIQUE (guild_id, user_id, role_id)
  );
  CREATE INDEX temp_roles_by_expiry ON temp_roles (expires_at);
  `,
  // 17: ban appeals sent from the dashboard. answers is a JSON array of
  // { question, answer }; status is open, accepted or denied.
  `
  CREATE TABLE ban_appeals (
    guild_id         TEXT    NOT NULL,
    number           INTEGER NOT NULL,
    user_id          TEXT    NOT NULL,
    user_tag         TEXT,
    ban_reason       TEXT,
    answers          TEXT    NOT NULL,
    status           TEXT    NOT NULL DEFAULT 'open',
    created_at       INTEGER NOT NULL,
    decided_at       INTEGER,
    decided_by       TEXT,
    decision_reason  TEXT,
    PRIMARY KEY (guild_id, number)
  ) WITHOUT ROWID;
  CREATE INDEX ban_appeals_by_user ON ban_appeals (guild_id, user_id, created_at);
  CREATE INDEX ban_appeals_by_status ON ban_appeals (guild_id, status, number);
  `,
  // 18: ticket categories: which panel button opened the ticket. The label is
  // kept as it was, so renaming or removing a category doesn't change old tickets.
  `
  ALTER TABLE tickets ADD COLUMN category_id TEXT;
  ALTER TABLE tickets ADD COLUMN category_label TEXT;
  `,
  // 19: messages posted from the dashboard's embed builder, to find and edit them again.
  `
  CREATE TABLE sent_messages (
    guild_id    TEXT    NOT NULL,
    channel_id  TEXT    NOT NULL,
    message_id  TEXT    NOT NULL,
    summary     TEXT    NOT NULL,
    sent_by     TEXT    NOT NULL,
    sent_at     INTEGER NOT NULL,
    edited_by   TEXT,
    edited_at   INTEGER,
    PRIMARY KEY (guild_id, message_id)
  ) WITHOUT ROWID;
  CREATE INDEX sent_messages_by_time ON sent_messages (guild_id, sent_at);
  `,
  // 20: followed YouTube channels, subreddits and RSS feeds (/feed). seen is a
  // JSON array of the newest item IDs already posted.
  `
  CREATE TABLE feeds (
    id          INTEGER PRIMARY KEY,
    guild_id    TEXT    NOT NULL,
    kind        TEXT    NOT NULL,
    source      TEXT    NOT NULL,
    url         TEXT    NOT NULL,
    name        TEXT    NOT NULL,
    channel_id  TEXT    NOT NULL,
    role_id     TEXT,
    message     TEXT,
    seen        TEXT    NOT NULL DEFAULT '[]',
    created_by  TEXT    NOT NULL,
    created_at  INTEGER NOT NULL,
    checked_at  INTEGER,
    posted_at   INTEGER,
    last_error  TEXT,
    failures    INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX feeds_by_guild ON feeds (guild_id);
  CREATE INDEX feeds_due ON feeds (checked_at);
  `,
  // 21: members who are away (/afk). nickname says what the bot did to their
  // nickname (afk/afkStore.js NicknameChange), so it can undo it.
  `
  CREATE TABLE afk (
    guild_id  TEXT    NOT NULL,
    user_id   TEXT    NOT NULL,
    message   TEXT,
    since     INTEGER NOT NULL,
    nickname  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, user_id)
  ) WITHOUT ROWID;
  `,
  // 22: sticky messages (/sticky): re-posted at the bottom of their channel.
  // message_id is the copy posted last, deleted when the next one goes up.
  `
  CREATE TABLE stickies (
    channel_id  TEXT    PRIMARY KEY,
    guild_id    TEXT    NOT NULL,
    content     TEXT    NOT NULL,
    message_id  TEXT,
    created_by  TEXT    NOT NULL,
    updated_at  INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX stickies_by_guild ON stickies (guild_id);
  `,
  // 23: words members want a DM about (/highlight), saved lowercase.
  `
  CREATE TABLE highlights (
    guild_id  TEXT NOT NULL,
    user_id   TEXT NOT NULL,
    word      TEXT NOT NULL,
    PRIMARY KEY (guild_id, user_id, word)
  ) WITHOUT ROWID;
  `,
  // 24: XP earned per member per day (day = days since 1970-01-01, UTC), for
  // the weekly and monthly leaderboards. Kept for KEEP_DAYS (leveling/levelStore.js).
  `
  CREATE TABLE xp_daily (
    guild_id  TEXT    NOT NULL,
    user_id   TEXT    NOT NULL,
    day       INTEGER NOT NULL,
    xp        INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id, day)
  ) WITHOUT ROWID;
  CREATE INDEX xp_daily_by_day ON xp_daily (guild_id, day);
  `,
  // 25: bot-wide numbers for the public landing page (stats/botStats.js):
  // commands run, when the bot last started and its last heartbeat.
  `
  CREATE TABLE bot_stats (
    name   TEXT    PRIMARY KEY,
    value  INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 26: how long the bot was online in each hour (stats/botStats.js), for the
  // landing page's 30-day uptime. Hours older than the window are pruned.
  `
  CREATE TABLE bot_uptime (
    hour       INTEGER PRIMARY KEY,
    online_ms  INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 27: what happened in each ticket (tickets/ticketLog.js): opened, closed,
  // reopened, people added or removed, renamed, deleted. actor_id is who did
  // it (NULL when unknown or automatic); user_ids are the people it was about,
  // space-separated; detail is a reason, a category or "old name → new name".
  `
  CREATE TABLE ticket_events (
    id          INTEGER PRIMARY KEY,
    guild_id    TEXT    NOT NULL,
    ticket_id   INTEGER NOT NULL,
    event       TEXT    NOT NULL,
    actor_id    TEXT,
    user_ids    TEXT,
    detail      TEXT,
    created_at  INTEGER NOT NULL
  );
  CREATE INDEX ticket_events_by_ticket ON ticket_events (ticket_id, id);
  `,
  // 28: members who turned role pick confirmations on or off for themselves
  // (roles/roleConfirmations.js). No row = the server's default.
  `
  CREATE TABLE role_confirm_prefs (
    guild_id  TEXT    NOT NULL,
    user_id   TEXT    NOT NULL,
    enabled   INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  ) WITHOUT ROWID;
  `,
  // 29: which servers' settings changed, so the bot and the dashboard re-read
  // only those instead of every setting of every server (settings/guildSettings.js).
  // Every write to guild_settings bumps settings_version and stamps the server
  // with it. (Not INSERT OR REPLACE: the upsert that fires these triggers would
  // override its conflict handling.) The leveling prune also gets an index on
  // the day alone.
  `
  CREATE TABLE settings_version (
    id       INTEGER PRIMARY KEY CHECK (id = 1),
    version  INTEGER NOT NULL
  );
  INSERT INTO settings_version (id, version) VALUES (1, 0);
  CREATE TABLE settings_changes (
    guild_id  TEXT    PRIMARY KEY,
    version   INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX settings_changes_by_version ON settings_changes (version);
  CREATE TRIGGER guild_settings_inserted AFTER INSERT ON guild_settings BEGIN
    UPDATE settings_version SET version = version + 1 WHERE id = 1;
    UPDATE settings_changes SET version = (SELECT version FROM settings_version WHERE id = 1) WHERE guild_id = NEW.guild_id;
    INSERT INTO settings_changes (guild_id, version)
      SELECT NEW.guild_id, version FROM settings_version
      WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM settings_changes WHERE guild_id = NEW.guild_id);
  END;
  CREATE TRIGGER guild_settings_updated AFTER UPDATE ON guild_settings BEGIN
    UPDATE settings_version SET version = version + 1 WHERE id = 1;
    UPDATE settings_changes SET version = (SELECT version FROM settings_version WHERE id = 1) WHERE guild_id = NEW.guild_id;
    INSERT INTO settings_changes (guild_id, version)
      SELECT NEW.guild_id, version FROM settings_version
      WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM settings_changes WHERE guild_id = NEW.guild_id);
  END;
  CREATE TRIGGER guild_settings_deleted AFTER DELETE ON guild_settings BEGIN
    UPDATE settings_version SET version = version + 1 WHERE id = 1;
    UPDATE settings_changes SET version = (SELECT version FROM settings_version WHERE id = 1) WHERE guild_id = OLD.guild_id;
    INSERT INTO settings_changes (guild_id, version)
      SELECT OLD.guild_id, version FROM settings_version
      WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM settings_changes WHERE guild_id = OLD.guild_id);
  END;
  CREATE INDEX xp_daily_by_day_only ON xp_daily (day);
  `,
  // 30: ticket claiming, activity (first staff reply, last message, the idle
  // warning before auto-close) and the member's 1-5 rating (tickets/ticketStore.js).
  `
  ALTER TABLE tickets ADD COLUMN claimed_by TEXT;
  ALTER TABLE tickets ADD COLUMN claimed_at INTEGER;
  ALTER TABLE tickets ADD COLUMN first_response_at INTEGER;
  ALTER TABLE tickets ADD COLUMN last_activity_at INTEGER;
  ALTER TABLE tickets ADD COLUMN idle_warned_at INTEGER;
  ALTER TABLE tickets ADD COLUMN rating INTEGER;
  CREATE INDEX tickets_open_all ON tickets (closed_at) WHERE closed_at IS NULL;
  `,
  // 31: what banned accounts looked like, to flag look-alike joins
  // (moderation/altHints.js), and messages members reported to staff
  // (moderation/reports.js).
  `
  CREATE TABLE banned_looks (
    guild_id     TEXT    NOT NULL,
    user_id      TEXT    NOT NULL,
    name_key     TEXT,
    avatar       TEXT,
    banned_at    INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX banned_looks_by_avatar ON banned_looks (guild_id, avatar) WHERE avatar IS NOT NULL;
  CREATE INDEX banned_looks_by_name ON banned_looks (guild_id, name_key) WHERE name_key IS NOT NULL;
  CREATE TABLE message_reports (
    id                 INTEGER PRIMARY KEY,
    guild_id           TEXT    NOT NULL,
    channel_id         TEXT    NOT NULL,
    message_id         TEXT    NOT NULL,
    author_id          TEXT    NOT NULL,
    reporter_id        TEXT    NOT NULL,
    reason             TEXT,
    created_at         INTEGER NOT NULL,
    status             TEXT    NOT NULL DEFAULT 'open',
    handled_by         TEXT,
    report_channel_id  TEXT,
    report_message_id  TEXT
  );
  CREATE INDEX message_reports_by_message ON message_reports (guild_id, message_id);
  CREATE INDEX message_reports_by_author ON message_reports (guild_id, author_id, created_at);
  CREATE INDEX message_reports_by_reporter ON message_reports (guild_id, reporter_id, created_at);
  `,
  // 32: the last week each server's weekly leaderboard was posted for, and
  // who holds the top member role (leveling/weeklyBoard.js).
  `
  CREATE TABLE weekly_board_posts (
    guild_id  TEXT    PRIMARY KEY,
    week      INTEGER NOT NULL,
    winner_id TEXT
  ) WITHOUT ROWID;
  `,
  // 33: what a dashboard settings change was before, so the Activity page
  // can undo it (dashboard/activityStore.js), and how often each command was
  // used per server and day, counts only (stats/commandUsage.js).
  `
  ALTER TABLE dashboard_activity ADD COLUMN undo TEXT;
  ALTER TABLE dashboard_activity ADD COLUMN undone_at INTEGER;
  CREATE TABLE command_usage (
    guild_id  TEXT    NOT NULL,
    command   TEXT    NOT NULL,
    day       INTEGER NOT NULL,
    uses      INTEGER NOT NULL,
    PRIMARY KEY (guild_id, day, command)
  ) WITHOUT ROWID;
  `,
  // 34: members' saved music playlists (/playlist, music/playlistStore.js).
  // They belong to the member, not a server. `tracks` is a JSON array.
  `
  CREATE TABLE music_playlists (
    user_id    TEXT    NOT NULL,
    name_key   TEXT    NOT NULL,
    name       TEXT    NOT NULL,
    tracks     TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, name_key)
  ) WITHOUT ROWID;
  `,
  // 35: channel automation state (channels/automationStore.js): each
  // counting channel's number, who said it and the best run, and when each
  // server's next DISBOARD bump reminder is due.
  `
  CREATE TABLE counting_state (
    channel_id   TEXT    PRIMARY KEY,
    guild_id     TEXT    NOT NULL,
    count        INTEGER NOT NULL,
    last_user_id TEXT,
    best         INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE bump_reminders (
    guild_id   TEXT    PRIMARY KEY,
    channel_id TEXT    NOT NULL,
    due_at     INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX bump_reminders_by_due ON bump_reminders (due_at);
  `,
  // 36: members and community extras. Reminders stay a day after they're
  // sent so their Snooze buttons work (delivered_at); giveaway requirements
  // and bonus entries; who invited whom (members/inviteStats.js); the last
  // member-count milestone posted (community/milestones.js).
  `
  ALTER TABLE reminders ADD COLUMN delivered_at INTEGER;
  ALTER TABLE giveaways ADD COLUMN min_account_days INTEGER;
  ALTER TABLE giveaways ADD COLUMN min_member_days INTEGER;
  ALTER TABLE giveaways ADD COLUMN bonus_role_id TEXT;
  ALTER TABLE giveaway_entries ADD COLUMN weight INTEGER NOT NULL DEFAULT 1;
  CREATE TABLE invite_joins (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    inviter_id TEXT,
    code       TEXT,
    joined_at  INTEGER NOT NULL,
    left_at    INTEGER,
    PRIMARY KEY (guild_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX invite_joins_by_inviter ON invite_joins (guild_id, inviter_id);
  CREATE TABLE milestone_posts (
    guild_id TEXT    PRIMARY KEY,
    count    INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 37: ticket transcripts as data (transcripts/snapshot.js), so the dashboard
  // can show them as a page that looks like the conversation. Kept apart from
  // tickets so ticket lists don't read them. Tickets closed before keep only
  // their text transcript.
  `
  CREATE TABLE ticket_transcripts (
    ticket_id INTEGER PRIMARY KEY,
    guild_id  TEXT    NOT NULL,
    data      TEXT    NOT NULL
  );
  `,
  // 38: which ticket panel a ticket was opened from (tickets/panels.js), so
  // its panel's staff roles can handle it. NULL is the main panel, as every
  // ticket before was.
  `
  ALTER TABLE tickets ADD COLUMN panel_id TEXT;
  `,
  // 39: whether a ticket's thread or channel is gone from Discord (deleted on
  // close, by hand, or by the dashboard's clean-up), so the clean-up only
  // tries closed tickets that may still be there.
  `
  ALTER TABLE tickets ADD COLUMN place_gone INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX tickets_left_over ON tickets (guild_id, number) WHERE closed_at IS NOT NULL AND place_gone = 0 AND thread_id IS NOT NULL;
  `,
  // 40: the quote book (/quote, the Make it a quote app, quotes/quoteStore.js).
  // Numbers count up per server and are never reused. `private` = the message
  // came from a channel @everyone can't see, `nsfw` = from an age-restricted
  // one, so a quote is never shown somewhere that would leak it. `style` is
  // the card's look as JSON (quotes/card.js). The card message is the one the
  // quote was first posted as, deleted with the quote. quote_optouts: members
  // who don't want to be quoted, on every server.
  `
  CREATE TABLE quote_counters (
    guild_id TEXT    PRIMARY KEY,
    last     INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE quotes (
    guild_id        TEXT    NOT NULL,
    number          INTEGER NOT NULL,
    content         TEXT    NOT NULL,
    author_id       TEXT    NOT NULL,
    author_name     TEXT    NOT NULL,
    author_username TEXT    NOT NULL,
    author_avatar   TEXT,
    channel_id      TEXT,
    message_id      TEXT,
    said_at         INTEGER NOT NULL,
    added_by        TEXT    NOT NULL,
    added_at        INTEGER NOT NULL,
    via             TEXT    NOT NULL,
    private         INTEGER NOT NULL DEFAULT 0,
    nsfw            INTEGER NOT NULL DEFAULT 0,
    style           TEXT,
    card_channel_id TEXT,
    card_message_id TEXT,
    edited_at       INTEGER,
    PRIMARY KEY (guild_id, number)
  ) WITHOUT ROWID;
  CREATE UNIQUE INDEX quotes_by_message ON quotes (guild_id, message_id) WHERE message_id IS NOT NULL;
  CREATE INDEX quotes_by_author ON quotes (guild_id, author_id);
  CREATE INDEX quotes_by_author_everywhere ON quotes (author_id);
  CREATE TABLE quote_optouts (
    user_id TEXT    PRIMARY KEY,
    at      INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 41: the AI ticket assistant (ai/ticketAssistant.js). kb_articles: each
  // server's knowledge base, written on the dashboard. ai_usage: AI requests
  // per server per month ("2026-11"), for the monthly limit. On tickets: the
  // triage done when it opened (JSON: priority, summary, suggested category
  // and articles) and the AI summary written when it closed.
  `
  CREATE TABLE kb_articles (
    id         INTEGER PRIMARY KEY,
    guild_id   TEXT    NOT NULL,
    title      TEXT    NOT NULL,
    body       TEXT    NOT NULL,
    updated_by TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX kb_articles_by_guild ON kb_articles (guild_id);
  CREATE TABLE ai_usage (
    guild_id      TEXT    NOT NULL,
    month         TEXT    NOT NULL,
    requests      INTEGER NOT NULL DEFAULT 0,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, month)
  ) WITHOUT ROWID;
  ALTER TABLE tickets ADD COLUMN ai_triage TEXT;
  ALTER TABLE tickets ADD COLUMN ai_summary TEXT;
  `,
  // 42: the dashboard Overview counts cases by day, moderator and member over
  // the last 30 days. Without this every case the server ever had is read.
  `
  CREATE INDEX cases_by_time ON cases (guild_id, created_at);
  `,
  // 43: the AI assistant answering members itself (tickets/ticketAi.js): how
  // many answers it posted in a ticket, and why it stopped ("staff",
  // "person", "solved", "handoff" or "limit"; null while it may answer).
  `
  ALTER TABLE tickets ADD COLUMN ai_replies INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tickets ADD COLUMN ai_stopped TEXT;
  `,
  // 44: where a ban appeal was posted for staff, so its Accept and Deny
  // buttons can be switched off once someone decides it (appeals/appealMessage.js).
  `
  ALTER TABLE ban_appeals ADD COLUMN channel_id TEXT;
  ALTER TABLE ban_appeals ADD COLUMN message_id TEXT;
  `,
  // 45: the dashboard's Developer section (dashboard/developer.js), for the
  // bot's own developers only. bot_guilds: each server the bot is in, as the
  // bot last saw it (written by the bot, stats/botHealth.js). bot_health: the
  // bot process's last health report, JSON under a name. dev_actions: what
  // developers did there (opened a server, made an invite), kept 90 days.
  `
  CREATE TABLE bot_guilds (
    guild_id     TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    icon         TEXT,
    owner_id     TEXT,
    member_count INTEGER,
    joined_at    INTEGER,
    shard_id     INTEGER,
    updated_at   INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE bot_health (
    name       TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE dev_actions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    TEXT NOT NULL,
    user_name  TEXT,
    action     TEXT NOT NULL,
    guild_id   TEXT,
    details    TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX dev_actions_by_time ON dev_actions (created_at);
  `,
  // 46: raid protection's history and the dashboard's lockdown buttons
  // (raid/raidStore.js). raid_events: what raid protection saw and did (a join
  // spike, a flagged account, a lockdown started or ended, invites paused),
  // newest RAID_EVENTS_KEPT per server; `detail` is JSON. raid_requests: a
  // lockdown or end asked for on the dashboard (another process), picked up
  // by the bot within seconds; done_at/result once it ran or expired.
  // member_events_by_time: joins per hour on the Raid protection page.
  `
  CREATE TABLE raid_events (
    id       INTEGER PRIMARY KEY,
    guild_id TEXT    NOT NULL,
    kind     TEXT    NOT NULL,
    user_id  TEXT,
    detail   TEXT,
    at       INTEGER NOT NULL
  );
  CREATE INDEX raid_events_by_guild ON raid_events (guild_id, at);
  CREATE TABLE raid_requests (
    id       INTEGER PRIMARY KEY,
    guild_id TEXT    NOT NULL,
    action   TEXT    NOT NULL,
    user_id  TEXT    NOT NULL,
    reason   TEXT,
    minutes  INTEGER,
    at       INTEGER NOT NULL,
    done_at  INTEGER,
    result   TEXT
  );
  CREATE INDEX raid_requests_pending ON raid_requests (id) WHERE done_at IS NULL;
  CREATE INDEX member_events_by_time ON member_events (guild_id, kind, at);
  `,
  // 47: timed /lock and /slowmode (moderation/channelTimers.js): what to undo
  // in a channel, and when. kind is "unlock" or "slowmode"; `restore` is the
  // slowmode (in seconds) to put back when a timed slowmode ends.
  `
  CREATE TABLE channel_timers (
    channel_id   TEXT    NOT NULL,
    kind         TEXT    NOT NULL,
    guild_id     TEXT    NOT NULL,
    restore      INTEGER,
    due_at       INTEGER NOT NULL,
    moderator_id TEXT,
    PRIMARY KEY (channel_id, kind)
  ) WITHOUT ROWID;
  CREATE INDEX channel_timers_due ON channel_timers (due_at);
  `,
  // 48: repeating reminders (/remind set repeat): "daily", "weekly" or
  // "monthly"; null for one-off reminders. A repeating reminder is moved to its
  // next time when sent instead of being marked delivered.
  `
  ALTER TABLE reminders ADD COLUMN repeat TEXT;
  `,
  // 49: finds a server's ticket claims quickly, for the staff leaderboard on
  // the Tickets page (TicketStore.staffStats). Nothing new is stored.
  `
  CREATE INDEX ticket_events_claims ON ticket_events (guild_id, ticket_id, actor_id, created_at) WHERE event = 'claimed';
  `,
  // 50: when a message report was handled (moderation/reports.js), for the
  // Staff statistics page. Reports handled before this count from when they
  // were sent.
  `
  ALTER TABLE message_reports ADD COLUMN handled_at INTEGER;
  `,
  // 51: each person's own time zone (/time set), an IANA name like
  // "Europe/Berlin". One per person, for every server; a privacy request deletes it (members/privacyRequests.js).
  `
  CREATE TABLE user_time_zones (
    user_id    TEXT    PRIMARY KEY,
    time_zone  TEXT    NOT NULL,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 52: servers that removed the bot, and when (guilds/departedGuilds.js).
  // Their data is deleted after a grace period, unless the bot comes back.
  `
  CREATE TABLE departed_guilds (
    guild_id TEXT    PRIMARY KEY,
    left_at  INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 53: form feeds (forms/): Google Forms (or anything else that can send a
  // web request) posting each response in a channel. `secret` is the key the
  // form's script sends; responses themselves are never stored, only how many
  // came in and when the last one did.
  `
  CREATE TABLE form_feeds (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id     TEXT    NOT NULL,
    name         TEXT    NOT NULL,
    channel_id   TEXT    NOT NULL,
    role_id      TEXT,
    color        INTEGER,
    show_email   INTEGER NOT NULL DEFAULT 0,
    secret       TEXT    NOT NULL,
    form_title   TEXT,
    posts        INTEGER NOT NULL DEFAULT 0,
    last_post_at INTEGER,
    last_error   TEXT,
    created_by   TEXT    NOT NULL,
    created_at   INTEGER NOT NULL
  );
  CREATE INDEX form_feeds_by_guild ON form_feeds (guild_id);
  `,
  // 54: feeds and form feeds ping a list of roles (role_ids, a JSON array of
  // role IDs) instead of one. Each saved role moves into its list. role_id
  // stays, kept as the first role, so an older bot still pings that one.
  `
  ALTER TABLE feeds ADD COLUMN role_ids TEXT;
  UPDATE feeds SET role_ids = json_array(role_id) WHERE role_id IS NOT NULL;
  ALTER TABLE form_feeds ADD COLUMN role_ids TEXT;
  UPDATE form_feeds SET role_ids = json_array(role_id) WHERE role_id IS NOT NULL;
  `,
  // 55: each server's plan (plans/plans.js). One row per server that has (or
  // had) Pro; a server without a row is on the free plan. `source` says how it
  // got Pro: "grant" (given by the bot's developers, for partner, small or
  // non-profit servers), "trial" (the one free trial) or "subscription" (paid,
  // later). `expires_at` null = no end. `trial_used_at` stays after a trial
  // ends, so each server gets one. Kept when a server removes the bot
  // (guilds/departedGuilds.js KEEP_TABLES).
  `
  CREATE TABLE IF NOT EXISTS guild_plans (
    guild_id      TEXT    PRIMARY KEY,
    plan          TEXT    NOT NULL,
    source        TEXT,
    expires_at    INTEGER,
    note          TEXT,
    trial_used_at INTEGER,
    updated_by    TEXT,
    updated_at    INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 56: Pro subscriptions (plans/subscriptions.js). A subscription belongs to
  // a person, bought in Discord (provider "discord", external_id = the
  // entitlement ID) or with Stripe ("stripe", the subscription ID), and gives
  // `servers` servers Pro. `status` is "active" or "ended"; an active one
  // with `ends_at` set still counts until then. `customer_id` is the Stripe
  // customer, for the billing portal. pro_servers: the servers each person
  // put their Pro on; the first ones (by added_at) up to their total count.
  // Both are kept when a server removes the bot (guilds/departedGuilds.js).
  `
  CREATE TABLE IF NOT EXISTS subscriptions (
    id          INTEGER PRIMARY KEY,
    provider    TEXT    NOT NULL,
    external_id TEXT    NOT NULL,
    user_id     TEXT    NOT NULL,
    status      TEXT    NOT NULL,
    servers     INTEGER NOT NULL,
    ends_at     INTEGER,
    customer_id TEXT,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    UNIQUE (provider, external_id)
  );
  CREATE INDEX IF NOT EXISTS subscriptions_by_user ON subscriptions (user_id);
  CREATE TABLE IF NOT EXISTS pro_servers (
    user_id  TEXT    NOT NULL,
    guild_id TEXT    NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, guild_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS pro_servers_by_guild ON pro_servers (guild_id);
  `,
  // 57: what the Pro page shows about each subscription (plans/subscriptions.js):
  // `period` "month" or "year", `amount` in the currency's smallest unit
  // (cents) and `currency`, `renews_at` (the end of the paid period, ms),
  // `cancels` 1 when it's set to end at `renews_at` instead of renewing, and
  // `provider_status` the provider's own word for it (Stripe's "past_due"
  // means a payment failed and Stripe is retrying).
  // Written as a function so a column that's already there is skipped.
  (db) =>
    addColumns(db, "subscriptions", {
      period: "TEXT",
      amount: "INTEGER",
      currency: "TEXT",
      renews_at: "INTEGER",
      cancels: "INTEGER NOT NULL DEFAULT 0",
      provider_status: "TEXT",
    }),
  // 58: Pro card backgrounds (images/cardLook.js): one picture per server and
  // card ("rank" or "welcome"), PNG, JPEG or WebP bytes. Deleted with the
  // server's other data.
  `
  CREATE TABLE IF NOT EXISTS card_backgrounds (
    guild_id   TEXT    NOT NULL,
    kind       TEXT    NOT NULL,
    mime       TEXT    NOT NULL,
    data       BLOB    NOT NULL,
    updated_by TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, kind)
  ) WITHOUT ROWID;
  `,
  // 59: Pro extras (plans/gifts.js, referrals.js, proApplications.js).
  // subscriptions.starts_at: when a gift or reward month starts (null = at
  // once); one waits for the one before it to end. gift_codes: Pro bought as a
  // gift, one row per paid Checkout Session, redeemed once. referral_codes:
  // each person's referral code. referrals: who brought whom, rewarded once
  // their first payment goes through. pro_applications: requests for free
  // Pro (non-profit, education, partner servers), decided by the developers.
  (db) => {
    addColumns(db, "subscriptions", { starts_at: "INTEGER" });
    db.exec(`
      CREATE TABLE IF NOT EXISTS gift_codes (
        code        TEXT    PRIMARY KEY,
        buyer_id    TEXT    NOT NULL,
        period      TEXT    NOT NULL,
        session_id  TEXT    NOT NULL UNIQUE,
        created_at  INTEGER NOT NULL,
        redeemed_by TEXT,
        redeemed_at INTEGER
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS gift_codes_by_buyer ON gift_codes (buyer_id);
      CREATE TABLE IF NOT EXISTS referral_codes (
        user_id    TEXT    PRIMARY KEY,
        code       TEXT    NOT NULL UNIQUE,
        created_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS referrals (
        referred_id     TEXT    PRIMARY KEY,
        referrer_id     TEXT    NOT NULL,
        subscription_id TEXT    NOT NULL,
        created_at      INTEGER NOT NULL,
        rewarded_at     INTEGER,
        reward          TEXT
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS referrals_by_referrer ON referrals (referrer_id);
      CREATE INDEX IF NOT EXISTS referrals_by_subscription ON referrals (subscription_id);
      CREATE TABLE IF NOT EXISTS pro_applications (
        id          INTEGER PRIMARY KEY,
        guild_id    TEXT    NOT NULL,
        user_id     TEXT    NOT NULL,
        kind        TEXT    NOT NULL,
        about       TEXT    NOT NULL,
        link        TEXT,
        status      TEXT    NOT NULL,
        created_at  INTEGER NOT NULL,
        decided_by  TEXT,
        decided_at  INTEGER
      );
      CREATE INDEX IF NOT EXISTS pro_applications_by_status ON pro_applications (status, created_at);
      CREATE INDEX IF NOT EXISTS pro_applications_by_guild ON pro_applications (guild_id);
    `);
  },
  // 60: automatic settings backups, a Pro extra (dashboard/autoBackups.js).
  // auto_backup_schedules: how often each server is backed up and when it
  // last was. auto_backups: the backup files themselves (the same JSON as a
  // downloaded backup), the newest AUTO_BACKUP_KEEP per server.
  `
  CREATE TABLE IF NOT EXISTS auto_backup_schedules (
    guild_id    TEXT    PRIMARY KEY,
    every       TEXT    NOT NULL,
    updated_by  TEXT,
    updated_at  INTEGER NOT NULL,
    last_run_at INTEGER
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS auto_backups (
    id         INTEGER PRIMARY KEY,
    guild_id   TEXT    NOT NULL,
    created_at INTEGER NOT NULL,
    settings   INTEGER NOT NULL,
    body       TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS auto_backups_by_guild ON auto_backups (guild_id, id);
  `,
  // 61: custom bots, a Pro extra (customBots/customBotStore.js): a server's
  // own bot application, its token encrypted with CUSTOM_BOT_KEY (AES-256-GCM),
  // who set it up, and what the bot's process last reported (heartbeat_at,
  // in_guild, last_error). One per server.
  `
  CREATE TABLE IF NOT EXISTS custom_bots (
    guild_id      TEXT    PRIMARY KEY,
    owner_id      TEXT    NOT NULL,
    app_id        TEXT    NOT NULL,
    bot_user_id   TEXT    NOT NULL,
    bot_name      TEXT    NOT NULL,
    bot_avatar    TEXT,
    token         TEXT    NOT NULL,
    enabled       INTEGER NOT NULL DEFAULT 1,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    heartbeat_at  INTEGER,
    in_guild      INTEGER NOT NULL DEFAULT 0,
    last_error    TEXT
  ) WITHOUT ROWID;
  `,
  // 62: recent messages (logs/messageStore.js), so the server log can show
  // what a deleted or edited message said after a restart. Kept 7 days at
  // most, then deleted; never copied into backups.
  `
  CREATE TABLE IF NOT EXISTS recent_messages (
    id            TEXT    PRIMARY KEY,
    guild_id      TEXT    NOT NULL,
    channel_id    TEXT    NOT NULL,
    author_id     TEXT,
    author_name   TEXT,
    author_avatar TEXT,
    author_bot    INTEGER NOT NULL DEFAULT 0,
    webhook_id    TEXT,
    content       TEXT    NOT NULL DEFAULT '',
    attachments   TEXT,
    stickers      TEXT,
    embeds        TEXT,
    reply_to      TEXT,
    created_at    INTEGER NOT NULL,
    edited_at     INTEGER
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS recent_messages_by_time ON recent_messages (created_at);
  CREATE INDEX IF NOT EXISTS recent_messages_by_guild ON recent_messages (guild_id, created_at);
  CREATE INDEX IF NOT EXISTS recent_messages_by_channel ON recent_messages (channel_id);
  `,
  // 63: event calendars (events/eventStore.js). An event is one row; a
  // repeating event's row moves on to its next date when one ends, and its
  // RSVPs start again. calendar_posts is where each calendar's message is and
  // when it should be redrawn (the dashboard asks by setting refresh_at).
  // discord_dirty and calendar_discord_deletes are the dashboard asking the bot
  // to change or delete an event's matching Discord event.
  `
  CREATE TABLE IF NOT EXISTS calendar_events (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id         TEXT    NOT NULL,
    calendar_id      TEXT    NOT NULL,
    title            TEXT    NOT NULL,
    description      TEXT,
    location         TEXT,
    starts_at        INTEGER NOT NULL,
    duration_ms      INTEGER NOT NULL,
    repeat           TEXT    NOT NULL DEFAULT 'none',
    repeat_day       INTEGER,
    capacity         INTEGER,
    remind_minutes   INTEGER,
    ping_role_ids    TEXT,
    reminded_for     INTEGER,
    discord_sync     INTEGER NOT NULL DEFAULT 0,
    discord_event_id TEXT,
    discord_dirty    INTEGER NOT NULL DEFAULT 0,
    created_by       TEXT    NOT NULL,
    created_at       INTEGER NOT NULL,
    updated_at       INTEGER
  );
  CREATE INDEX IF NOT EXISTS calendar_events_by_guild ON calendar_events (guild_id, calendar_id, starts_at);
  CREATE INDEX IF NOT EXISTS calendar_events_by_start ON calendar_events (starts_at);
  CREATE TABLE IF NOT EXISTS calendar_rsvps (
    event_id    INTEGER NOT NULL,
    guild_id    TEXT    NOT NULL,
    user_id     TEXT    NOT NULL,
    status      TEXT    NOT NULL,
    dm_reminder INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL,
    PRIMARY KEY (event_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS calendar_rsvps_by_user ON calendar_rsvps (user_id);
  CREATE TABLE IF NOT EXISTS calendar_posts (
    guild_id    TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    channel_id  TEXT,
    message_id  TEXT,
    shown_day   TEXT,
    refresh_at  INTEGER,
    PRIMARY KEY (guild_id, calendar_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS calendar_posts_refresh ON calendar_posts (refresh_at) WHERE refresh_at IS NOT NULL;
  CREATE TABLE IF NOT EXISTS calendar_discord_deletes (
    guild_id         TEXT NOT NULL,
    discord_event_id TEXT NOT NULL,
    PRIMARY KEY (guild_id, discord_event_id)
  ) WITHOUT ROWID;
  `,
  // 64: incidents (stats/incidents.js): each outage or problem, why it
  // happened and its timeline, for the /status page. An incident's stage
  // (status) is its latest update's. auto = 1 when the bot's missed
  // heartbeats opened it; back_at is when the heartbeats returned. An update
  // with `auto` set is one the system made (which one), with no words of its
  // own. The first incident, the outage of 6 December 2026, is written in on
  // databases that were already counting uptime then.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS incidents (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        title       TEXT,
        cause       TEXT,
        status      TEXT    NOT NULL,
        auto        INTEGER NOT NULL DEFAULT 0,
        started_at  INTEGER NOT NULL,
        back_at     INTEGER,
        resolved_at INTEGER,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS incidents_by_end ON incidents (resolved_at, started_at);
      CREATE TABLE IF NOT EXISTS incident_updates (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        incident_id INTEGER NOT NULL,
        status      TEXT    NOT NULL,
        note        TEXT    NOT NULL DEFAULT '',
        auto        TEXT,
        at          INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS incident_updates_by_incident ON incident_updates (incident_id, at);
    `);
    writeFirstIncident(db);
  },
  // 65: trial reminders (plans/trialReminders.js). trial_notice is how far the
  // reminders for a server's trial have got: 0 none, 1 "ends soon" sent,
  // 2 "ended" sent. Trials that ended before this update are marked done, so
  // nobody hears about an old one.
  (db) => {
    addColumns(db, "guild_plans", { trial_notice: "INTEGER NOT NULL DEFAULT 0" });
    db.prepare("UPDATE guild_plans SET trial_notice = 2 WHERE trial_used_at IS NOT NULL AND (source IS NULL OR source != 'trial' OR expires_at IS NULL OR expires_at <= ?)").run(Date.now());
  },
  // 66: the last week each server's weekly report covered (stats/weeklyReport.js).
  `
  CREATE TABLE IF NOT EXISTS weekly_report_posts (
    guild_id TEXT    PRIMARY KEY,
    week     INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 67: who voted for the bot on a bot list, and when last (stats/votes.js).
  `
  CREATE TABLE IF NOT EXISTS bot_votes (
    user_id      TEXT    PRIMARY KEY,
    votes        INTEGER NOT NULL DEFAULT 0,
    last_vote_at INTEGER NOT NULL,
    last_vote_id TEXT
  ) WITHOUT ROWID;
  `,
  // 68: each person's own layout of a dashboard page (dashboard/layoutStore.js).
  `
  CREATE TABLE IF NOT EXISTS dashboard_layouts (
    user_id    TEXT    NOT NULL,
    page       TEXT    NOT NULL,
    layout     TEXT    NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, page)
  ) WITHOUT ROWID;
  `,
  // 69: a server can have several staff roles and several mod roles
  // (moderation/checks.js). The one role each server had (staffRoleId,
  // modRoleId) becomes a list of one under the new names.
  `
  INSERT OR IGNORE INTO guild_settings (guild_id, key, value)
    SELECT guild_id, CASE key WHEN 'staffRoleId' THEN 'staffRoleIds' ELSE 'modRoleIds' END, json_array(json_extract(value, '$'))
    FROM guild_settings
    WHERE key IN ('staffRoleId', 'modRoleId') AND json_valid(value) AND json_type(value) = 'text';
  DELETE FROM guild_settings WHERE key IN ('staffRoleId', 'modRoleId');
  `,
  // 70: a claimed ticket's sub representatives (tickets/claimLock.js): the
  // staff its claimer lets write in it, as space-separated user IDs.
  (db) => {
    addColumns(db, "tickets", { sub_reps: "TEXT" });
  },
  // 71: polls (/poll) and their votes. `options` is a JSON list of
  // { id, label }; ended polls are kept 30 days so they can be reopened.
  `
  CREATE TABLE IF NOT EXISTS polls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT,
    author_id TEXT NOT NULL,
    question TEXT NOT NULL,
    options TEXT NOT NULL,
    max_choices INTEGER NOT NULL DEFAULT 1,
    anonymous INTEGER NOT NULL DEFAULT 0,
    hide_results INTEGER NOT NULL DEFAULT 0,
    required_role_id TEXT,
    created_at INTEGER NOT NULL,
    ends_at INTEGER,
    ended_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS polls_due ON polls (ended_at, ends_at);
  CREATE INDEX IF NOT EXISTS polls_by_guild ON polls (guild_id, ended_at);
  CREATE INDEX IF NOT EXISTS polls_by_message ON polls (message_id);
  CREATE TABLE IF NOT EXISTS poll_votes (
    poll_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    option_id INTEGER NOT NULL,
    voted_at INTEGER NOT NULL,
    PRIMARY KEY (poll_id, user_id, option_id)
  );
  CREATE INDEX IF NOT EXISTS poll_votes_by_user ON poll_votes (user_id);
  `,
  // 72: the site's secrets (easter eggs) each person found, kept with their
  // account so they follow them to any browser (dashboard/secretStore.js).
  `
  CREATE TABLE IF NOT EXISTS dashboard_secrets (
    user_id  TEXT    NOT NULL,
    secret   TEXT    NOT NULL,
    found_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, secret)
  ) WITHOUT ROWID;
  `,
  // 73: the dashboard's Tickets page on servers with thousands of tickets.
  // One member's tickets, the open ones newest first, and the two halves of
  // the 30-day figures (opened and first reply; closed and rating) each get an
  // index that answers them without reading the tickets themselves, whose
  // rows carry the saved transcript.
  `
  CREATE INDEX IF NOT EXISTS tickets_by_user ON tickets (guild_id, user_id, number DESC);
  CREATE INDEX IF NOT EXISTS tickets_open_by_number ON tickets (guild_id, number DESC) WHERE closed_at IS NULL;
  CREATE INDEX IF NOT EXISTS tickets_opened_at ON tickets (guild_id, created_at, first_response_at);
  CREATE INDEX IF NOT EXISTS tickets_closed_at ON tickets (guild_id, closed_at, rating) WHERE closed_at IS NOT NULL;
  `,
  // 74: how the bot is growing (stats/serverGrowth.js). Weekly counts that
  // name no server, and when each server arrived and was first set up.
  `
  CREATE TABLE IF NOT EXISTS server_growth_weeks (
    week    INTEGER PRIMARY KEY,
    added   INTEGER NOT NULL DEFAULT 0,
    set_up  INTEGER NOT NULL DEFAULT 0,
    removed INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS server_arrivals (
    guild_id  TEXT    PRIMARY KEY,
    joined_at INTEGER NOT NULL,
    set_up_at INTEGER
  ) WITHOUT ROWID;
  `,
  // 75: what the bot couldn't do for lack of a permission (logs/botProblems.js),
  // for the dashboard's Problems page. `channel_id` is '' for the whole server;
  // `permissions` is the missing names, sorted and joined with commas.
  `
  CREATE TABLE IF NOT EXISTS bot_problems (
    guild_id    TEXT    NOT NULL,
    feature     TEXT    NOT NULL,
    channel_id  TEXT    NOT NULL DEFAULT '',
    permissions TEXT    NOT NULL,
    first_at    INTEGER NOT NULL,
    last_at     INTEGER NOT NULL,
    PRIMARY KEY (guild_id, feature, channel_id, permissions)
  ) WITHOUT ROWID;
  `,
  // 76: the errors the bot and the dashboard logged, counted per message
  // (logs/errorGroups.js), for the Developer page. Messages only, no details.
  `
  CREATE TABLE IF NOT EXISTS error_groups (
    source   TEXT    NOT NULL,
    message  TEXT    NOT NULL,
    count    INTEGER NOT NULL,
    first_at INTEGER NOT NULL,
    last_at  INTEGER NOT NULL,
    PRIMARY KEY (source, message)
  );
  CREATE INDEX IF NOT EXISTS error_groups_by_time ON error_groups (last_at);
  `,
  // 77: the custom branding tier and lifetime plans (plans/subscriptions.js).
  // subscriptions.tier: "pro", or "branding" (Pro with the server's own bot).
  // A lifetime plan is a subscription whose `period` is "lifetime". Custom
  // bots set up while they came with Pro are `kept`: they go on running on
  // Pro alone. Marked only when the column is new, so it happens once.
  (db) => {
    addColumns(db, "subscriptions", { tier: "TEXT NOT NULL DEFAULT 'pro'" });
    const had = db.prepare("PRAGMA table_info(custom_bots)").all().some((column) => column.name === "kept");
    if (!had) {
      db.exec("ALTER TABLE custom_bots ADD COLUMN kept INTEGER NOT NULL DEFAULT 0");
      db.exec("UPDATE custom_bots SET kept = 1");
    }
  },
  // 78: people who turned off the "Welcome back" message they get when they
  // return from AFK (/afk welcome-back:False). One row per person, for every
  // server; a privacy request deletes it (members/privacyRequests.js).
  `
  CREATE TABLE IF NOT EXISTS afk_quiet_returns (
    user_id TEXT PRIMARY KEY
  ) WITHOUT ROWID;
  `,
  // 79: the claim lock ("Only the claimer can reply", tickets/claimLock.js)
  // is on unless a server turns it off. It used to be off unless turned on,
  // and saved panels carry the old "off" whether or not anyone chose it, so
  // every saved panel is switched on once here.
  (db) => {
    const rows = db.prepare("SELECT guild_id, key, value FROM guild_settings WHERE key IN ('ticketPanel', 'ticketPanels')").all();
    const save = db.prepare("UPDATE guild_settings SET value = ? WHERE guild_id = ? AND key = ?");
    const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
    for (const row of rows) {
      let saved;
      try {
        saved = JSON.parse(row.value);
      } catch {
        continue;
      }
      let changed = false;
      const looks = row.key === "ticketPanel" ? [saved] : Array.isArray(saved) ? saved.map((panel) => panel?.look) : [];
      for (const look of looks) {
        if (isObject(look) && look.claimLock === false) {
          look.claimLock = true;
          changed = true;
        }
      }
      if (changed) {
        save.run(JSON.stringify(saved), row.guild_id, row.key);
      }
    }
  },
  // 80: how long each member has spent in voice channels, per server
  // (voice/voiceTime.js). Counted whether or not leveling is on; a privacy request
  // deletes a person's own rows.
  `
  CREATE TABLE IF NOT EXISTS voice_time (
    guild_id   TEXT    NOT NULL,
    user_id    TEXT    NOT NULL,
    user_tag   TEXT,
    total_ms   INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS voice_time_top ON voice_time (guild_id, total_ms DESC, user_id);
  CREATE INDEX IF NOT EXISTS voice_time_by_user ON voice_time (user_id);
  `,
  // 81: what /serveraudit remembers (audit/history.js). A short record of
  // each run: the score and the findings by id, so the next audit can say what
  // changed. No report text and nobody's name; the newest 30 per server are
  // kept. And the answers to the questions it asks about how the server is run.
  `
  CREATE TABLE IF NOT EXISTS server_audits (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT    NOT NULL,
    taken_at INTEGER NOT NULL,
    score    INTEGER NOT NULL,
    grade    TEXT    NOT NULL,
    complete INTEGER NOT NULL DEFAULT 1,
    findings TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS server_audits_by_guild ON server_audits (guild_id, taken_at DESC, id DESC);
  -- What the people who run a server answered to the audit's questions
  -- (audit/management.js). Members are kept as short codes, never by ID.
  CREATE TABLE IF NOT EXISTS server_audit_answers (
    guild_id   TEXT    PRIMARY KEY,
    answers    TEXT    NOT NULL,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 82: what a member said is wrong with a message they reported
  // (moderation/reports.js): "spam", "harassment", and so on.
  (db) => {
    addColumns(db, "message_reports", { category: "TEXT" });
  },
  // 83: members that staff have stopped from opening tickets (/tickets
  // block): who did it, when and why. Kept until they're unblocked.
  `
  CREATE TABLE IF NOT EXISTS ticket_blocks (
    guild_id     TEXT    NOT NULL,
    user_id      TEXT    NOT NULL,
    moderator_id TEXT    NOT NULL,
    reason       TEXT,
    created_at   INTEGER NOT NULL,
    PRIMARY KEY (guild_id, user_id)
  ) WITHOUT ROWID;
  `,
  // 84: choices that belong to a person's account, not to a server
  // (members/accountPrefs.js): whether they asked for Rabble news by DM, and
  // when they were last shown the "Add Rabble to a server" note. And the news
  // the developers write (news/newsStore.js): each post is sent once, to the
  // people who asked, and `cursor` is the last person reached so a restart
  // carries on where it stopped. `only_user` marks a test sent to one person.
  `
  CREATE TABLE IF NOT EXISTS account_prefs (
    user_id      TEXT    PRIMARY KEY,
    news_dm      INTEGER NOT NULL DEFAULT 0,
    news_at      INTEGER,
    add_nudge_at INTEGER
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS account_prefs_news ON account_prefs (user_id) WHERE news_dm = 1;
  CREATE TABLE IF NOT EXISTS news_posts (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    title           TEXT    NOT NULL,
    body            TEXT    NOT NULL,
    link            TEXT,
    only_user       TEXT,
    created_by      TEXT    NOT NULL,
    created_by_name TEXT,
    created_at      INTEGER NOT NULL,
    status          TEXT    NOT NULL DEFAULT 'queued',
    cursor          TEXT,
    audience        INTEGER NOT NULL DEFAULT 0,
    sent            INTEGER NOT NULL DEFAULT 0,
    failed          INTEGER NOT NULL DEFAULT 0,
    finished_at     INTEGER
  );
  `,
  // 85: news on the site as well as by DM (news/newsStore.js). `site` puts a
  // post on the public /news page; `dm` is 0 for a post that was only ever
  // meant for the site. Posts from before this stay DM-only.
  (db) => {
    addColumns(db, "news_posts", { site: "INTEGER NOT NULL DEFAULT 0", dm: "INTEGER NOT NULL DEFAULT 1" });
    db.exec("CREATE INDEX IF NOT EXISTS news_posts_site ON news_posts (id) WHERE site = 1");
  },
  // 86: the plan changes of 2026-12-25, which never take anything from who was here.
  //  - A subscription now covers two servers, not three. The ones that exist
  //    keep what they had (`legacy_servers`) for as long as they run.
  //  - Some free limits went down (planLimits.js LOWERED_LIMITS). A server
  //    that has more than a new limit today is grandfathered: it keeps every
  //    free limit from before, for good (legacy_guilds, plans.js legacyOf).
  //    `reason` is the first limit it was over, for the Developer page.
  (db) => {
    addColumns(db, "subscriptions", { legacy_servers: "INTEGER" });
    db.exec("UPDATE subscriptions SET legacy_servers = servers WHERE legacy_servers IS NULL");
    db.exec(`
      CREATE TABLE IF NOT EXISTS legacy_guilds (
        guild_id TEXT    PRIMARY KEY,
        reason   TEXT    NOT NULL,
        at       INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
    const now = Date.now();
    const add = (reason, sql, ...values) => db.prepare(`INSERT OR IGNORE INTO legacy_guilds (guild_id, reason, at) SELECT guild_id, ?, ? FROM (${sql})`).run(reason, now, ...values);
    // Lists saved as a server setting: [key, where the list is in the value, the new free limit].
    const lists = [
      ["tags", "tags", "$", 15],
      ["autoResponders", "autoResponders", "$", 10],
      ["rolePanels", "rolePanels", "$", 3],
      // The first ticket panel is saved apart from this list of the others.
      ["ticketPanels", "ticketPanels", "$", 1],
      ["levelRewards", "leveling", "$.rewards", 5],
      ["statCounters", "statsCounters", "$", 2],
    ];
    for (const [reason, key, path, max] of lists) {
      add(reason, "SELECT guild_id FROM guild_settings WHERE key = ? AND json_valid(value) AND json_type(value, ?) = 'array' AND json_array_length(value, ?) > ?", key, path, path, max);
    }
    add("feeds", "SELECT guild_id FROM feeds GROUP BY guild_id HAVING COUNT(*) > 3");
    add("scheduledMessages", "SELECT guild_id FROM scheduled_messages GROUP BY guild_id HAVING COUNT(*) > 5");
    add("polls", "SELECT guild_id FROM polls WHERE ended_at IS NULL GROUP BY guild_id HAVING COUNT(*) > 3");
  },
  // 87: AI credits (ai/credits.js). ai_credits: each server's credits that
  // don't run out by date, free (given once) and bought. ai_usage.credits:
  // what a server spent in a month, and month_credits how much of that came
  // from the credits Pro gives each month. ai_addons: AI plans by card, each
  // on one server, with what's `used` of the paid period that began at
  // period_start. ai_payments: paid top-ups, so each is counted once.
  (db) => {
    addColumns(db, "ai_usage", { credits: "INTEGER NOT NULL DEFAULT 0", month_credits: "INTEGER NOT NULL DEFAULT 0" });
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_credits (
        guild_id   TEXT    PRIMARY KEY,
        free       INTEGER NOT NULL DEFAULT 0,
        topup      INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS ai_addons (
        external_id TEXT    PRIMARY KEY,
        user_id     TEXT    NOT NULL,
        guild_id    TEXT    NOT NULL,
        tier        TEXT    NOT NULL,
        status      TEXT    NOT NULL,
        renews_at   INTEGER,
        ends_at     INTEGER,
        cancels     INTEGER NOT NULL DEFAULT 0,
        period_start INTEGER,
        used        INTEGER NOT NULL DEFAULT 0,
        customer_id TEXT,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS ai_addons_by_guild ON ai_addons (guild_id, status);
      CREATE INDEX IF NOT EXISTS ai_addons_by_user ON ai_addons (user_id);
      CREATE TABLE IF NOT EXISTS ai_payments (
        id             TEXT    PRIMARY KEY,
        payment_intent TEXT,
        guild_id       TEXT    NOT NULL,
        user_id        TEXT,
        pack           TEXT    NOT NULL,
        credits        INTEGER NOT NULL,
        at             INTEGER NOT NULL,
        refunded_at    INTEGER
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS ai_payments_by_intent ON ai_payments (payment_intent);
    `);
  },
  // 88: some extras moved to Pro on 2026-12-25 (dashboard/public/proFeatures.js).
  // kept_features: what each server keeps for good because it was already
  // there. A feature with a switch is kept where it was on; one without
  // (filters, lyrics) by every server the bot was in that day.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS kept_features (
        guild_id TEXT    NOT NULL,
        feature  TEXT    NOT NULL,
        at       INTEGER NOT NULL,
        PRIMARY KEY (guild_id, feature)
      ) WITHOUT ROWID;
    `);
    const now = Date.now();
    const keep = (feature, sql) => db.prepare(`INSERT OR IGNORE INTO kept_features (guild_id, feature, at) SELECT guild_id, ?, ? FROM (${sql})`).run(feature, now);
    keep("music247", "SELECT guild_id FROM guild_settings WHERE key = 'music' AND json_valid(value) AND json_extract(value, '$.stay247') = 1");
    keep("levelCurve", "SELECT guild_id FROM guild_settings WHERE key = 'leveling' AND json_valid(value) AND json_type(value, '$.levelFormula') = 'text' AND TRIM(json_extract(value, '$.levelFormula')) <> ''");
    keep("formFeeds", "SELECT DISTINCT guild_id FROM form_feeds");
    keep("musicFilters", "SELECT guild_id FROM bot_guilds");
    keep("lyrics", "SELECT guild_id FROM bot_guilds");
  },
  // 89: staff statistics and To GIF on quotes moved to Pro on 2026-12-25. Neither
  // has a switch, so every server the bot is in that day keeps both.
  (db) => {
    const now = Date.now();
    for (const feature of ["staffStats", "quoteGif"]) {
      db.prepare("INSERT OR IGNORE INTO kept_features (guild_id, feature, at) SELECT guild_id, ?, ? FROM bot_guilds").run(feature, now);
    }
  },
  // 90: the weekly server report moved to Pro on 2026-12-25; a server that had a
  // channel picked for it keeps it. And the leaderboard archive, new with Pro:
  // each month's top members (leveling/boardArchive.js). board_archive_marks
  // is the last month looked at per server, so a month is saved once.
  (db) => {
    db.prepare(
      "INSERT OR IGNORE INTO kept_features (guild_id, feature, at) SELECT guild_id, 'weeklyReport', ? FROM guild_settings WHERE key = 'weeklyReportChannelId' AND value IS NOT NULL AND value NOT IN ('', 'null', '\"\"')",
    ).run(Date.now());
    db.exec(`
      CREATE TABLE IF NOT EXISTS board_archives (
        guild_id TEXT    NOT NULL,
        month    INTEGER NOT NULL,
        place    INTEGER NOT NULL,
        user_id  TEXT    NOT NULL,
        user_tag TEXT,
        xp       INTEGER NOT NULL,
        PRIMARY KEY (guild_id, month, place)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS board_archive_marks (
        guild_id TEXT    NOT NULL PRIMARY KEY,
        month    INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
  },
  // 91: live alerts post a card (feeds/liveCard.js). live_post is the card a
  // feed has up for the stream that's on now, as JSON, so it can be brought up
  // to date and marked as ended; NULL when nothing is live.
  (db) => {
    addColumns(db, "feeds", { live_post: "TEXT" });
  },
  // 92: AI safety flags (ai/flagStore.js): each time one of the AI
  // assistant's safeguards steps in, for the bot's developers to review.
  // `excerpt` is a short piece of the text that set it off, with private
  // details taken out. Rows go after 90 days.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_flags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        guild_id TEXT NOT NULL,
        user_id TEXT,
        ticket INTEGER,
        feature TEXT,
        kind TEXT NOT NULL,
        signals TEXT NOT NULL DEFAULT '',
        excerpt TEXT NOT NULL DEFAULT '',
        reviewed_at INTEGER,
        reviewed_by TEXT
      );
      CREATE INDEX IF NOT EXISTS ai_flags_open ON ai_flags (reviewed_at, at);
      CREATE INDEX IF NOT EXISTS ai_flags_by_guild ON ai_flags (guild_id, at);
    `);
  },
  // 93: privacy requests (members/privacyRequests.js). A deletion a person
  // asked for by email is noted here, held until `purge_at`, then done by the
  // bot. Finished and cancelled notes go after 60 days.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS privacy_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        reason TEXT NOT NULL DEFAULT 'email',
        note TEXT,
        requested_at INTEGER NOT NULL,
        purge_at INTEGER NOT NULL,
        finished_at INTEGER,
        rows_deleted INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS privacy_requests_waiting ON privacy_requests (user_id) WHERE status = 'pending';
      CREATE INDEX IF NOT EXISTS privacy_requests_due ON privacy_requests (status, purge_at);
    `);
  },
  // 94: when a server's own staff last ran /serveraudit (audit/history.js).
  // Each plan allows one audit per period, counted from this.
  `
  CREATE TABLE IF NOT EXISTS server_audit_runs (
    guild_id    TEXT    PRIMARY KEY,
    last_run_at INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 95: what the AI assistant wanted to use on members that no admin had
  // approved (ai/approvals.js): a site to link to or a role to ping. Only
  // the site's name or the role's id, for the server's admins to answer.
  `
  CREATE TABLE IF NOT EXISTS ai_approval_requests (
    guild_id     TEXT    NOT NULL,
    kind         TEXT    NOT NULL,
    value        TEXT    NOT NULL,
    times        INTEGER NOT NULL DEFAULT 1,
    first_at     INTEGER NOT NULL,
    last_at      INTEGER NOT NULL,
    dismissed_at INTEGER,
    PRIMARY KEY (guild_id, kind, value)
  ) WITHOUT ROWID;
  `,
  // 96: how a feed's live alert looks (feeds/liveCard.js LiveMode): "card"
  // (a card that says when the stream ended), "delete" (a card, and the alert
  // is deleted when the stream ends) or "plain" (text only, never touched).
  (db) => {
    addColumns(db, "feeds", { live_mode: "TEXT NOT NULL DEFAULT 'card'" });
  },
  // 97: a server's own Terms and Privacy Policy, sent in for the bot's
  // developers to read (ai/policyReviews.js). Until they're approved the AI
  // assistant keeps personal details out and pings no person.
  `
  CREATE TABLE IF NOT EXISTS ai_policy_reviews (
    guild_id     TEXT    PRIMARY KEY,
    terms_url    TEXT    NOT NULL,
    privacy_url  TEXT    NOT NULL,
    status       TEXT    NOT NULL DEFAULT 'pending',
    submitted_by TEXT,
    submitted_at INTEGER NOT NULL,
    reviewed_by  TEXT,
    reviewed_at  INTEGER,
    note         TEXT    NOT NULL DEFAULT ''
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS ai_policy_reviews_by_status ON ai_policy_reviews (status, submitted_at);
  `,
  // 98: what the AI assistant proposed doing in a ticket (close it, a role, a
  // ban, a refund) and what an admin answered. Nothing is done without that
  // answer. `target_id` is always the member the ticket belongs to.
  `
  CREATE TABLE IF NOT EXISTS ai_action_requests (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id      TEXT    NOT NULL,
    ticket_id     INTEGER NOT NULL,
    ticket_number INTEGER NOT NULL DEFAULT 0,
    type          TEXT    NOT NULL,
    role_id       TEXT,
    target_id     TEXT    NOT NULL,
    reason        TEXT    NOT NULL DEFAULT '',
    status        TEXT    NOT NULL DEFAULT 'open',
    created_at    INTEGER NOT NULL,
    decided_by    TEXT,
    decided_at    INTEGER
  );
  CREATE INDEX IF NOT EXISTS ai_action_requests_by_ticket ON ai_action_requests (ticket_id);
  CREATE INDEX IF NOT EXISTS ai_action_requests_by_time ON ai_action_requests (created_at);
  `,
  // 99: staff applications (applications/). A form is what members fill in
  // (up to 5 questions, Discord's limit for one form); an application is one
  // member's answers, the reviewers' votes and the decision.
  `
  CREATE TABLE IF NOT EXISTS application_forms (
    guild_id          TEXT    NOT NULL,
    id                INTEGER NOT NULL,
    name              TEXT    NOT NULL,
    description       TEXT    NOT NULL DEFAULT '',
    questions         TEXT    NOT NULL DEFAULT '[]',
    review_channel_id TEXT,
    reviewer_role_ids TEXT    NOT NULL DEFAULT '[]',
    accept_role_id    TEXT,
    open              INTEGER NOT NULL DEFAULT 1,
    cooldown_days     INTEGER NOT NULL DEFAULT 14,
    panel_channel_id  TEXT,
    panel_message_id  TEXT,
    created_by        TEXT,
    updated_at        INTEGER NOT NULL,
    PRIMARY KEY (guild_id, id)
  );
  CREATE TABLE IF NOT EXISTS applications (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id          TEXT    NOT NULL,
    form_id           INTEGER NOT NULL,
    form_name         TEXT    NOT NULL,
    user_id           TEXT    NOT NULL,
    user_tag          TEXT,
    answers           TEXT    NOT NULL DEFAULT '[]',
    status            TEXT    NOT NULL DEFAULT 'pending',
    votes             TEXT    NOT NULL DEFAULT '{}',
    decided_by        TEXT,
    decided_at        INTEGER,
    reason            TEXT,
    review_channel_id TEXT,
    review_message_id TEXT,
    created_at        INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS applications_by_guild ON applications (guild_id, created_at);
  CREATE INDEX IF NOT EXISTS applications_by_user ON applications (guild_id, form_id, user_id, created_at);
  `,
  // 100: the server economy (economy/). Coins are play money: they can't be
  // bought, sold or cashed out. A server's settings, each member's balance and
  // daily streak, and the shop's items (a role for coins).
  `
  CREATE TABLE IF NOT EXISTS economy_settings (
    guild_id   TEXT PRIMARY KEY,
    config     TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS economy_balances (
    guild_id   TEXT NOT NULL,
    user_id    TEXT NOT NULL,
    balance    INTEGER NOT NULL DEFAULT 0,
    earned     INTEGER NOT NULL DEFAULT 0,
    daily_day  INTEGER,
    streak     INTEGER NOT NULL DEFAULT 0,
    message_at INTEGER,
    PRIMARY KEY (guild_id, user_id)
  );
  CREATE INDEX IF NOT EXISTS economy_balances_top ON economy_balances (guild_id, balance DESC);
  CREATE TABLE IF NOT EXISTS economy_items (
    guild_id    TEXT NOT NULL,
    id          INTEGER NOT NULL,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    price       INTEGER NOT NULL,
    role_id     TEXT NOT NULL,
    stock       INTEGER,
    sold        INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, id)
  );
  `,  // 101: a person's choice that Rabble keeps no copy of their new messages for
  // the server log (members/accountPrefs.js, the website's account page). Their account's choice,
  // on every server.
  (db) => {
    addColumns(db, "account_prefs", { no_message_copy: "INTEGER NOT NULL DEFAULT 0", no_message_copy_at: "INTEGER" });
  },
  // 102: where Pro upgrades come from (plans/proFunnel.js). Counts per day of
  // how often the Pro page was opened from each place and how many went on to
  // Checkout, and one row per paid Checkout (its ID hashed, only so Stripe
  // telling us twice counts once). Never who.
  `
  CREATE TABLE IF NOT EXISTS pro_funnel (
    day    INTEGER NOT NULL,
    source TEXT NOT NULL,
    step   TEXT NOT NULL,
    total  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, source, step)
  );
  CREATE TABLE IF NOT EXISTS pro_upgrades (
    session_hash TEXT PRIMARY KEY,
    source       TEXT NOT NULL,
    tier         TEXT NOT NULL,
    period       TEXT NOT NULL,
    day          INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS pro_upgrades_by_day ON pro_upgrades (day);
  `,
  // 103: an error group (76) also says where the error happened, why, the lines
  // of code it passed through and its latest reference code, and has an ID to
  // clear it by (logs/errorGroups.js). `identity` is what makes it one group;
  // groups from before stay, without those.
  (db) => {
    if (db.prepare("PRAGMA table_info(error_groups)").all().some((column) => column.name === "identity")) {
      return;
    }
    db.exec(`
      CREATE TABLE error_groups_new (
        id       INTEGER PRIMARY KEY AUTOINCREMENT,
        identity TEXT    NOT NULL UNIQUE,
        source   TEXT    NOT NULL,
        message  TEXT    NOT NULL,
        place    TEXT    NOT NULL DEFAULT '',
        reason   TEXT    NOT NULL DEFAULT '',
        lines    TEXT    NOT NULL DEFAULT '',
        ref      TEXT    NOT NULL DEFAULT '',
        count    INTEGER NOT NULL,
        first_at INTEGER NOT NULL,
        last_at  INTEGER NOT NULL
      );
      INSERT INTO error_groups_new (identity, source, message, count, first_at, last_at)
        SELECT source || char(10) || message || char(10) || char(10), source, message, count, first_at, last_at FROM error_groups ORDER BY last_at;
      DROP TABLE error_groups;
      ALTER TABLE error_groups_new RENAME TO error_groups;
      CREATE INDEX error_groups_by_time ON error_groups (last_at);
    `);
  },
  // 104: what was done about an incident (stats/incidents.js). fix is what a
  // developer wrote, next to the cause; facts is what the system saw when the
  // bot stopped or came back, kept with the update it made then (JSON). The
  // first incident told both in its cause, so its text is split in two.
  (db) => {
    addColumns(db, "incidents", { fix: "TEXT" });
    addColumns(db, "incident_updates", { facts: "TEXT" });
    splitFirstIncident(db);
  },
  // 105: the first incident is back where it had been deleted, so the outage
  // of 6 December 2026 isn't a day of downtime with "no incidents".
  (db) => {
    writeFirstIncident(db);
    splitFirstIncident(db);
  },
  // 106: the name of each server's owner, looked up when the Developer
  // section's list first shows the server, and when (dashboard/developer.js).
  (db) => addColumns(db, "bot_guilds", { owner_name: "TEXT", owner_username: "TEXT", owner_named_at: "INTEGER" }),
  // 107: how often a server used a feature that leaves no other trace of when
  // (stats/featureUse.js), per day, for the Developer page. Counts, never who.
  `
  CREATE TABLE IF NOT EXISTS feature_use (
    guild_id TEXT    NOT NULL,
    feature  TEXT    NOT NULL,
    day      INTEGER NOT NULL,
    uses     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (guild_id, feature, day)
  );
  CREATE INDEX IF NOT EXISTS feature_use_by_day ON feature_use (feature, day);
  `,
  // 108: the names of people who left a server, kept for a week (members/leftNameStore.js).
  `
  CREATE TABLE IF NOT EXISTS left_names (
    user_id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    display_name TEXT NOT NULL,
    avatar TEXT,
    bot INTEGER NOT NULL,
    saved_at INTEGER NOT NULL
  );
  `,
  // 109: news in the staff channel each server picked, next to the site and
  // DMs (news/newsStore.js). `channels` is 1 for a post that goes there, with
  // how many servers it was for, reached and missed. news_channel_queue holds
  // the servers still waiting for a post; a row goes right before its server
  // is posted to, so a restart or a second process never posts there twice.
  (db) => {
    addColumns(db, "news_posts", {
      channels: "INTEGER NOT NULL DEFAULT 0",
      channel_audience: "INTEGER NOT NULL DEFAULT 0",
      channel_sent: "INTEGER NOT NULL DEFAULT 0",
      channel_failed: "INTEGER NOT NULL DEFAULT 0",
    });
    db.exec(`
      CREATE TABLE IF NOT EXISTS news_channel_queue (
        post_id  INTEGER NOT NULL,
        guild_id TEXT    NOT NULL,
        PRIMARY KEY (post_id, guild_id)
      ) WITHOUT ROWID;
    `);
  },
  // 110: Rabble updates start by themselves in some servers that haven't
  // chosen (news/updatesChoice.js), so a server that turned them off has that
  // saved as a setting of its own. Until now it was "updates" among the skipped
  // setup steps, where it also stayed when the server picked a channel later:
  // then the channel counts.
  (db) => {
    const rows = db.prepare("SELECT guild_id, value FROM guild_settings WHERE key = 'setupSkipped'").all();
    const picked = db.prepare("SELECT 1 FROM guild_settings WHERE guild_id = ? AND key = 'updatesChannelId'");
    const turnOff = db.prepare("INSERT OR IGNORE INTO guild_settings (guild_id, key, value) VALUES (?, 'rabbleUpdates', 'false')");
    const save = db.prepare("UPDATE guild_settings SET value = ? WHERE guild_id = ? AND key = 'setupSkipped'");
    const clear = db.prepare("DELETE FROM guild_settings WHERE guild_id = ? AND key = 'setupSkipped'");
    for (const { guild_id: guildId, value } of rows) {
      let steps;
      try {
        steps = JSON.parse(value);
      } catch {
        continue;
      }
      if (!Array.isArray(steps) || !steps.includes("updates")) {
        continue;
      }
      if (!picked.get(guildId)) {
        turnOff.run(guildId);
      }
      const others = steps.filter((step) => step !== "updates");
      if (others.length > 0) {
        save.run(JSON.stringify(others), guildId);
      } else {
        clear.run(guildId);
      }
    }
  },
  // 111: the link each new server came through (stats/serverGrowth.js) and
  // when it removed the bot. The servers already here arrived before that was
  // kept, and say so. arrival_sources holds, for a few minutes, the link of a
  // server the dashboard heard of before the bot did.
  (db) => {
    addColumns(db, "server_arrivals", { source: "TEXT", left_at: "INTEGER" });
    db.exec(`
      UPDATE server_arrivals SET source = 'before' WHERE source IS NULL;
      CREATE TABLE IF NOT EXISTS arrival_sources (
        guild_id TEXT    PRIMARY KEY,
        source   TEXT    NOT NULL,
        noted_at INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
  },
  // 112: how often each feature suggestion on a server's Overview was shown,
  // opened and hidden (stats/suggestionCounts.js), per day, for the Developer
  // page. Counts only: no user, no server.
  `
  CREATE TABLE IF NOT EXISTS suggestion_counts (
    day        INTEGER NOT NULL,
    suggestion TEXT    NOT NULL,
    step       TEXT    NOT NULL,
    total      INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, suggestion, step)
  ) WITHOUT ROWID;
  `,
  // 113: how many accounts the honeypots caught in every server together
  // (stats/botStats.js, "honeypot_caught"), for the statistics button on a
  // honeypot's warning. It starts at what the honeypots caught before the
  // number was kept: each catch is a case whose reason starts this way.
  `
  INSERT INTO bot_stats (name, value)
  SELECT 'honeypot_caught', COUNT(*) FROM cases WHERE reason LIKE 'Honeypot · posted in %'
  ON CONFLICT (name) DO NOTHING;
  `,
  // 114: why servers removed the bot, as the people who manage them answered
  // on the dashboard (stats/removalAnswers.js). removal_answers names no
  // server and no person; removal_answered only says which removal was
  // answered, so each is asked about once.
  `
  CREATE TABLE IF NOT EXISTS removal_answers (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    reason    TEXT    NOT NULL,
    note      TEXT,
    stayed_ms INTEGER,
    source    TEXT,
    at        INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS removal_answers_by_time ON removal_answers (at);
  CREATE TABLE IF NOT EXISTS removal_answered (
    guild_id TEXT    PRIMARY KEY,
    left_at  INTEGER NOT NULL
  ) WITHOUT ROWID;
  `,
  // 115: the messages that take turns as the bot's status, as its developers
  // changed them (stats/statusMessages.js). A row with `original` is a change
  // to one of Rabble's own messages (no text: only switched off); the others
  // are messages the developers wrote. Days are "MM-DD", empty for all year.
  `
  CREATE TABLE IF NOT EXISTS status_messages (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    original   TEXT    UNIQUE,
    text       TEXT,
    first_day  TEXT,
    last_day   TEXT,
    shown      INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL
  );
  `,
  // 116: the versions were numbered again on 2027-01-02, one for each day, so
  // the first incident no longer names the ones it was written with.
  (db) => unnumberFirstIncident(db),
];

export const SCHEMA_VERSION = MIGRATIONS.length;

// The outage of 6 December 2026 (the bot didn't start after an update, fixed by
// a second one the same day), as the first incident on the /status page. Only where the
// bot was already running then, and only while no incident covers that hour.
// The times are close, not exact: nothing recorded them, so a developer can
// correct them on the Developer page. If the bot hasn't restarted since, its
// start time is when it came back. What was done goes in with the cause here:
// its own column only comes with migration 104 (splitFirstIncident). The version
// numbers in it are from before the versions were numbered by day; migration 116
// takes them out (unnumberFirstIncident).
const FIRST_INCIDENT = {
  cause: "A mistake in the 3.4.0 update (the event calendar release) stopped the bot while it was starting up, so it never connected to Discord.",
  fix: "Version 3.4.1 fixed it. Every release is now checked by starting the whole bot first, so a mistake like this is caught before it goes out.",
  identified: "The bot stopped right after the 3.4.0 update was installed. An error in that update kept it from starting.",
  fixing: "A fix (version 3.4.1) is ready and is being installed.",
};
export function writeFirstIncident(db, now = Date.now()) {
  const MINUTE = 60 * 1000;
  const began = Date.UTC(2026, 11, 6, 3, 0);
  const value = (name) => db.prepare("SELECT value FROM bot_stats WHERE name = ?").get(name)?.value;
  const trackedSince = value("uptime_since");
  const covered = db.prepare("SELECT 1 FROM incidents WHERE started_at < ? AND (resolved_at IS NULL OR resolved_at > ?) LIMIT 1").get(began + 60 * MINUTE, began);
  if (trackedSince === undefined || trackedSince >= began || now <= began || covered) {
    return false;
  }
  const started = value("started_at");
  const back = started > began + 33 * MINUTE && started < began + 6 * 60 * MINUTE ? started : began + 35 * MINUTE;
  const resolved = back + 30 * MINUTE <= now ? back + 30 * MINUTE : null;
  const { lastInsertRowid: id } = db
    .prepare("INSERT INTO incidents (title, cause, status, auto, started_at, back_at, resolved_at, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)")
    .run(
      "Rabble was offline after an update",
      `${FIRST_INCIDENT.cause} ${FIRST_INCIDENT.fix}`,
      resolved ? "resolved" : "monitoring",
      began,
      back,
      resolved,
      now,
      now,
    );
  const add = db.prepare("INSERT INTO incident_updates (incident_id, status, note, auto, at) VALUES (?, ?, ?, ?, ?)");
  add.run(id, "investigating", "", "detected", began + 3 * MINUTE);
  add.run(id, "identified", FIRST_INCIDENT.identified, null, began + 20 * MINUTE);
  add.run(id, "fixing", FIRST_INCIDENT.fixing, null, began + 33 * MINUTE);
  add.run(id, "monitoring", "", "back", back);
  if (resolved) {
    add.run(id, "resolved", "", "stable", resolved);
  }
  return true;
}

// Moves what was done about the first incident out of its cause, unless someone reworded it.
function splitFirstIncident(db) {
  const { cause, fix } = FIRST_INCIDENT;
  db.prepare("UPDATE incidents SET cause = ?, fix = ? WHERE cause = ?").run(cause, fix, `${cause} ${fix}`);
}

// Takes the old version numbers out of the first incident, unless someone reworded it.
function unnumberFirstIncident(db) {
  const reword = (table, column, before, after) => db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(after, before);
  reword("incidents", "cause", FIRST_INCIDENT.cause, FIRST_INCIDENT.cause.replace("the 3.4.0 update (the event calendar release)", "the update that brought the event calendar"));
  reword("incidents", "fix", FIRST_INCIDENT.fix, FIRST_INCIDENT.fix.replace("Version 3.4.1 fixed it.", "A second update the same day fixed it."));
  reword("incident_updates", "note", FIRST_INCIDENT.identified, FIRST_INCIDENT.identified.replace("the 3.4.0 update", "an update").replace("An error in that update", "An error in it"));
  reword("incident_updates", "note", FIRST_INCIDENT.fixing, FIRST_INCIDENT.fixing.replace(" (version 3.4.1)", ""));
}

// Adds each column a table doesn't have yet ({ name: "TYPE ..." }).
function addColumns(db, table, columns) {
  const have = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
  for (const [name, type] of Object.entries(columns)) {
    if (!have.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
}

// Runs `work` in a transaction: all of it is saved, or none of it.
export function inTransaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Opens (or creates) the database and upgrades it to the current schema.
// ":memory:" (the default) keeps everything in memory, for tests.
export function openDatabase(file = ":memory:") {
  if (file !== ":memory:") {
    mkdirSync(dirname(file), { recursive: true });
  }
  const db = new DatabaseSync(file);
  // WAL lets the dashboard read while the bot writes. With WAL, synchronous =
  // NORMAL is still crash-safe (the database never corrupts); a power cut can
  // only lose the last moment of writes, and each write no longer waits for
  // the disk, which matters with XP saved on every chat message.
  // journal_size_limit stops the WAL file staying huge after a busy spell.
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -16000;
    PRAGMA journal_size_limit = 67108864;
    PRAGMA secure_delete = FAST;
  `);
  const { user_version: version } = db.prepare("PRAGMA user_version").get();
  if (version > MIGRATIONS.length) {
    db.close();
    throw new Error(`data/bot.db was created by a newer version of the bot (schema ${version}). Update the bot.`);
  }
  for (let next = version; next < MIGRATIONS.length; next += 1) {
    inTransaction(db, () => {
      const migration = MIGRATIONS[next];
      if (typeof migration === "function") {
        migration(db);
      } else {
        db.exec(migration);
      }
      db.exec(`PRAGMA user_version = ${next + 1}`);
    });
  }
  // Lets SQLite refresh its query planner statistics where they're stale.
  optimizeDatabase(db, { firstRun: true });
  return db;
}

// Cheap housekeeping: run now and then (index.js does it every few hours) and
// on close. `firstRun` also looks at tables never analysed before.
export function optimizeDatabase(db, { firstRun = false } = {}) {
  try {
    db.exec(firstRun ? "PRAGMA optimize = 0x10002" : "PRAGMA optimize");
  } catch {
    // Busy or closed: it's only housekeeping.
  }
}

export function closeDatabase(db) {
  optimizeDatabase(db);
  try {
    db.close();
  } catch {
    // Already closed.
  }
}
