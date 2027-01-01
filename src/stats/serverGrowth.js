// How the bot is growing, for the Developer page: each week, how many servers
// added it, how many of those got set up within a week, and how many removed
// it; and for the newest servers, which link each came through.
//
// Three tables:
//   - server_growth_weeks: one row of counts per week. No server is named, so
//     the history stays after a server's own data is deleted.
//   - server_arrivals: when each server added the bot, the link it came
//     through, when it was first set up and when it removed the bot. It has a
//     guild_id, so it is deleted with the rest of a server's data some time
//     after it removes the bot (guilds/departedGuilds.js).
//   - arrival_sources: the link of a server the dashboard heard of before the
//     bot did, kept a few minutes until the bot reports the server.
//
// "Set up" means the first change saved on the dashboard, or the first setup
// command in Discord (isSetupAction below). Only servers that added the bot
// after this was built have an arrival, so older servers are never counted.
//
// The source of a server is the link someone followed to add the bot
// (dashboard/public/addSources.js). The dashboard knows it when the person
// comes back from Discord (GET /invite, then /auth/callback) and the bot knows
// when the server arrives; whichever happens first waits for the other.

import { PermissionFlagsBits } from "discord.js";
import { AddSource, cleanAddSource } from "../dashboard/public/addSources.js";
import { inTransaction, openDatabase } from "../storage/database.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
// A server counts as set up if that happens within this long of adding the bot.
export const SETUP_WINDOW_MS = WEEK_MS;
// How far apart the dashboard and the bot may hear of the same new server.
// Discord sends the person back seconds after it adds the bot; the rest is
// room for a bot that was restarting. Later than this, the bot was added
// again to a server that already had it, which isn't an arrival.
export const SOURCE_WINDOW_MS = 15 * 60 * 1000;
// The most links kept waiting for the bot at once. Real ones are a handful;
// the cap keeps made-up server IDs from filling the table.
export const MAX_NOTED_SOURCES = 500;
// Weeks begin on Monday, 00:00 UTC. 1 January 1970 was a Thursday.
const FIRST_MONDAY = 4 * DAY_MS;
export const weekOf = (time) => Math.floor((time - FIRST_MONDAY) / WEEK_MS) * WEEK_MS + FIRST_MONDAY;

// The commands that set a feature up, each with the subcommands that do.
// Left out on purpose: looking at a setting (show, list), trying one out
// (/test), switching a feature off, and what members do with a feature once
// it is there (their own birthday, a colour, a quote, closing a ticket).
// Those say the bot is used, not that someone set the server up.
export const SETUP_COMMANDS = new Map(
  Object.entries({
    settings: ["staff-role", "country-channel", "logs-channel", "mod-log-channel", "server-log-channel", "updates-channel", "mod-role", "automod toggle", "automod rule", "automod limit", "automod word", "automod allow-site", "automod exempt-role", "automod exempt-channel"],
    welcome: ["channel", "message", "leave-channel", "leave-message", "dm", "embed", "autorole", "milestones", "boost", "persist", "card"],
    tickets: ["panel", "auto-close", "ratings", "log", "log-event"],
    rolepanel: ["setup", "create", "add"],
    color: ["add", "existing", "pack", "panel", "settings"],
    tags: ["add"],
    starboard: ["set"],
    raid: ["gate", "alert"],
    honeypot: ["set"],
    antinuke: ["on", "limit", "punishment", "trust"],
    quarantine: ["role"],
    voice: ["setup"],
    autoresponder: ["set"],
    schedule: ["add"],
    feed: ["add"],
    stats: ["add"],
    sticky: ["set"],
    mediaonly: ["add", "links"],
    automate: ["publish", "threads", "keep-alive", "auto-delete", "slowmode", "reactions", "counting", "bump", "link-previews"],
    invites: ["tracking"],
    voicetime: ["tracking"],
    dehoist: ["auto"],
    birthday: ["setup"],
    levels: ["on", "announce", "message", "reward-add", "reward-mode", "no-xp", "voice", "card", "boost", "import"],
    "country-staff": ["set"],
    calendar: ["create", "manager"],
  }).map(([command, subcommands]) => [command, new Set(subcommands)]),
);
// "/welcome channel" → welcome + "channel" (see commandUsageName).
export function isSetupCommand(usageName) {
  const [command, ...rest] = String(usageName ?? "").replace(/^\//, "").split(" ");
  return Boolean(SETUP_COMMANDS.get(command)?.has(rest.join(" ")));
}
// A setup command only counts when the person running it may: they hold the
// permission the command needs (`needs`, a bigint), or Manage Server for a
// command anyone can open, whose setup subcommands ask for it themselves. A
// member who tries one and is refused has set nothing up.
export const isSetupAction = (usageName, memberPermissions, needs = 0n) =>
  isSetupCommand(usageName) && Boolean(memberPermissions?.has(needs || PermissionFlagsBits.ManageGuild));

export class ServerGrowthStore {
  #db;
  #statements;

  constructor(database = ":memory:") {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#db = db;
    const bump = (column) =>
      db.prepare(`
        INSERT INTO server_growth_weeks (week, ${column}) VALUES (?, 1)
        ON CONFLICT (week) DO UPDATE SET ${column} = ${column} + 1`);
    this.#statements = {
      added: bump("added"),
      setUp: bump("set_up"),
      removed: bump("removed"),
      arrive: db.prepare(`
        INSERT INTO server_arrivals (guild_id, joined_at, set_up_at, source, left_at) VALUES (?, ?, NULL, ?, NULL)
        ON CONFLICT (guild_id) DO UPDATE SET joined_at = excluded.joined_at, set_up_at = NULL, source = excluded.source, left_at = NULL`),
      arrival: db.prepare("SELECT joined_at, set_up_at, source, left_at FROM server_arrivals WHERE guild_id = ?"),
      markSetUp: db.prepare("UPDATE server_arrivals SET set_up_at = ? WHERE guild_id = ? AND set_up_at IS NULL"),
      markLeft: db.prepare("UPDATE server_arrivals SET left_at = ? WHERE guild_id = ? AND left_at IS NULL"),
      setSource: db.prepare("UPDATE server_arrivals SET source = ? WHERE guild_id = ?"),
      note: db.prepare(`
        INSERT INTO arrival_sources (guild_id, source, noted_at) VALUES (?, ?, ?)
        ON CONFLICT (guild_id) DO UPDATE SET source = excluded.source, noted_at = excluded.noted_at`),
      noted: db.prepare("SELECT source, noted_at FROM arrival_sources WHERE guild_id = ?"),
      forget: db.prepare("DELETE FROM arrival_sources WHERE guild_id = ?"),
      forgetOld: db.prepare("DELETE FROM arrival_sources WHERE noted_at < ?"),
      countNoted: db.prepare("SELECT COUNT(*) AS count FROM arrival_sources"),
      weeks: db.prepare("SELECT week, added, set_up, removed FROM server_growth_weeks WHERE week >= ? ORDER BY week"),
      waiting: db.prepare("SELECT COUNT(*) AS count FROM server_arrivals WHERE set_up_at IS NULL AND joined_at > ?"),
      sources: db.prepare(`
        SELECT COALESCE(source, '${AddSource.NONE}') AS source, COUNT(*) AS added,
               SUM(set_up_at IS NOT NULL AND set_up_at - joined_at <= ?) AS set_up,
               SUM(left_at IS NOT NULL) AS removed
        FROM server_arrivals WHERE joined_at > ? GROUP BY 1`),
      sourceOf: db.prepare(`SELECT guild_id, source FROM server_arrivals WHERE source IS NOT '${AddSource.BEFORE}'`),
    };
  }

  // The bot was added to a server. If the dashboard already said which link
  // that was through, moments ago, the arrival starts with it.
  joined(guildId, now = Date.now()) {
    inTransaction(this.#db, () => {
      const noted = this.#statements.noted.get(guildId);
      this.#statements.forget.run(guildId);
      const source = noted && Math.abs(now - noted.noted_at) <= SOURCE_WINDOW_MS ? noted.source : null;
      this.#statements.arrive.run(guildId, now, source);
      this.#statements.added.run(weekOf(now));
    });
  }

  // The bot was removed from a server.
  left(guildId, now = Date.now()) {
    this.#statements.markLeft.run(now, guildId);
    this.#statements.removed.run(weekOf(now));
  }

  // The dashboard saw which link a server was added through. A server that
  // arrived moments ago with no source gets it, and that returns true. One
  // that arrived moments ago with a source keeps the one it has. For any
  // other server the link is noted for a few minutes, in case the bot is
  // about to report the server arriving (for the first time, or coming
  // back); if it doesn't, the bot was added again where it already was,
  // which is no arrival. Anything that isn't a source is ignored.
  cameFrom(guildId, source, now = Date.now()) {
    const clean = cleanAddSource(source);
    if (!clean || clean === AddSource.REPAIR) {
      return false;
    }
    return inTransaction(this.#db, () => {
      this.#statements.forgetOld.run(now - DAY_MS);
      const arrival = this.#statements.arrival.get(guildId);
      const justArrived = Boolean(arrival) && arrival.left_at === null && now - arrival.joined_at <= SOURCE_WINDOW_MS;
      if (!justArrived) {
        if (this.#statements.countNoted.get().count < MAX_NOTED_SOURCES) {
          this.#statements.note.run(guildId, clean, now);
        }
        return false;
      }
      return arrival.source === null && this.#statements.setSource.run(clean, guildId).changes > 0;
    });
  }

  // Someone changed a setting. Counts once per arrival, and only inside the
  // window; true when this was the server's first. Cheap enough to call on
  // every change: one indexed read when there is nothing to do.
  setUp(guildId, now = Date.now()) {
    const arrival = this.#statements.arrival.get(guildId);
    if (!arrival || arrival.set_up_at !== null) {
      return false;
    }
    this.#statements.markSetUp.run(now, guildId);
    if (now - arrival.joined_at <= SETUP_WINDOW_MS) {
      // Counted in the week the server arrived, so each week's share is its own.
      this.#statements.setUp.run(weekOf(arrival.joined_at));
    }
    return true;
  }

  // The last `weeks` weeks, oldest first, this week included, with empty
  // weeks filled in: [{ week, added, setUp, removed }]. `waiting`: servers
  // that arrived in the last week and haven't been set up yet.
  report({ weeks = 12, now = Date.now() } = {}) {
    const current = weekOf(now);
    const first = current - (weeks - 1) * WEEK_MS;
    const saved = new Map(this.#statements.weeks.all(first).map((row) => [row.week, row]));
    const rows = [];
    for (let week = first; week <= current; week += WEEK_MS) {
      const row = saved.get(week);
      rows.push({ week, added: row?.added ?? 0, setUp: row?.set_up ?? 0, removed: row?.removed ?? 0 });
    }
    return { weeks: rows, waiting: this.#statements.waiting.get(now - SETUP_WINDOW_MS).count, setupDays: SETUP_WINDOW_MS / DAY_MS };
  }

  // The servers that arrived in the last `days` days, by the link they came
  // through, the most servers first: [{ source, added, setUp, removed }], the
  // same summed as `total`, and `before`: how many of them arrived before
  // sources were kept, which are in neither. `setUp` counts as in report();
  // `removed` is how many of those servers have removed the bot since.
  // Exact for as long as a removed server's data is kept (a month), so `days`
  // shouldn't go past that.
  sources({ days = 30, now = Date.now() } = {}) {
    const rows = this.#statements.sources.all(SETUP_WINDOW_MS, now - days * DAY_MS).map((row) => ({ source: row.source, added: Number(row.added), setUp: Number(row.set_up), removed: Number(row.removed) }));
    const sources = rows.filter((row) => row.source !== AddSource.BEFORE).sort((a, b) => b.added - a.added || b.setUp - a.setUp || a.source.localeCompare(b.source));
    const total = sources.reduce((sum, row) => ({ added: sum.added + row.added, setUp: sum.setUp + row.setUp, removed: sum.removed + row.removed }), { added: 0, setUp: 0, removed: 0 });
    return { days, setupDays: SETUP_WINDOW_MS / DAY_MS, sources, total, before: rows.find((row) => row.source === AddSource.BEFORE)?.added ?? 0 };
  }

  // The source of every server that arrived since sources were kept, for the
  // Developer page's list of servers: Map of server ID to source.
  sourceOfEach() {
    return new Map(this.#statements.sourceOf.all().map((row) => [row.guild_id, row.source ?? AddSource.NONE]));
  }
}
