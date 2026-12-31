// Servers added, set up and removed per week (stats/serverGrowth.js).
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCommands } from "../src/commands/index.js";
import { GuildSettings } from "../src/settings/guildSettings.js";
import { isSetupAction, isSetupCommand, MAX_NOTED_SOURCES, ServerGrowthStore, SETUP_COMMANDS, SETUP_WINDOW_MS, SOURCE_WINDOW_MS, weekOf } from "../src/stats/serverGrowth.js";
import { closeDatabase, openDatabase, SCHEMA_VERSION } from "../src/storage/database.js";

const DAY = 24 * 60 * 60 * 1000;
// Wednesday 9 December 2026, noon UTC.
const NOW = Date.UTC(2026, 11, 9, 12);

describe("server growth", () => {
  let db;
  let growth;
  beforeEach(() => {
    db = openDatabase();
    growth = new ServerGrowthStore(db);
  });
  afterEach(() => closeDatabase(db));

  it("weeks begin on Monday at midnight UTC", () => {
    expect(new Date(weekOf(NOW)).toISOString()).toBe("2026-12-07T00:00:00.000Z");
    expect(weekOf(Date.UTC(2026, 11, 7))).toBe(Date.UTC(2026, 11, 7));
    expect(weekOf(Date.UTC(2026, 11, 7) - 1)).toBe(Date.UTC(2026, 10, 30));
  });

  it("counts servers added, set up within the window and removed, in their weeks", () => {
    growth.joined("1", NOW - 8 * DAY);
    growth.joined("2", NOW - 8 * DAY);
    growth.joined("3", NOW);
    expect(growth.setUp("1", NOW - 7 * DAY)).toBe(true);
    // Only the first change counts.
    expect(growth.setUp("1", NOW)).toBe(false);
    // Too late to count, though it is remembered as set up.
    expect(growth.setUp("2", NOW - 8 * DAY + SETUP_WINDOW_MS + 1)).toBe(true);
    // A server that was there before this was built has no arrival.
    expect(growth.setUp("9", NOW)).toBe(false);
    growth.left("2", NOW);

    const report = growth.report({ weeks: 3, now: NOW });
    expect(report.weeks.map((week) => new Date(week.week).toISOString().slice(0, 10))).toEqual(["2026-11-23", "2026-11-30", "2026-12-07"]);
    expect(report.weeks[0]).toMatchObject({ added: 0, setUp: 0, removed: 0 });
    expect(report.weeks[1]).toMatchObject({ added: 2, setUp: 1, removed: 0 });
    expect(report.weeks[2]).toMatchObject({ added: 1, setUp: 0, removed: 1 });
    // Server 3 arrived this week and hasn't been set up.
    expect(report.waiting).toBe(1);
    expect(report.setupDays).toBe(7);
  });

  it("a server that comes back starts again", () => {
    growth.joined("1", NOW - 20 * DAY);
    growth.setUp("1", NOW - 19 * DAY);
    growth.left("1", NOW - 10 * DAY);
    growth.joined("1", NOW);
    expect(growth.setUp("1", NOW + DAY)).toBe(true);
    const weeks = growth.report({ weeks: 4, now: NOW }).weeks;
    expect(weeks.at(-1)).toMatchObject({ added: 1, setUp: 1 });
  });

  it("knows which commands set a feature up", () => {
    expect(isSetupCommand("/welcome channel")).toBe(true);
    expect(isSetupCommand("/settings automod toggle")).toBe(true);
    expect(isSetupCommand("/birthday setup")).toBe(true);
    expect(isSetupCommand("/tags add")).toBe(true);
    // Looking at a setting, trying one out or switching it off sets nothing up.
    expect(isSetupCommand("/settings show")).toBe(false);
    expect(isSetupCommand("/settings automod show")).toBe(false);
    expect(isSetupCommand("/welcome test")).toBe(false);
    expect(isSetupCommand("/starboard off")).toBe(false);
    // Nor does what members do with a feature.
    expect(isSetupCommand("/birthday set")).toBe(false);
    expect(isSetupCommand("/color set")).toBe(false);
    expect(isSetupCommand("/tag")).toBe(false);
    expect(isSetupCommand("/quote add")).toBe(false);
    expect(isSetupCommand("/tickets close")).toBe(false);
    expect(isSetupCommand("/voice lock")).toBe(false);
    expect(isSetupCommand("/ban")).toBe(false);
    expect(isSetupCommand("/settings")).toBe(false);
    expect(isSetupCommand("Report message")).toBe(false);
    expect(isSetupCommand(undefined)).toBe(false);
  });

  it("only counts a setup command from someone who may run it", () => {
    const holding = (...flags) => new PermissionsBitField(flags);
    // A command anyone can open: its setup needs Manage Server.
    expect(isSetupAction("/birthday setup", holding(PermissionFlagsBits.ManageGuild))).toBe(true);
    expect(isSetupAction("/birthday setup", holding(PermissionFlagsBits.SendMessages))).toBe(false);
    // A command with a permission of its own: that one is enough.
    expect(isSetupAction("/tags add", holding(PermissionFlagsBits.ManageMessages), PermissionFlagsBits.ManageMessages)).toBe(true);
    expect(isSetupAction("/tags add", holding(PermissionFlagsBits.ManageGuild), PermissionFlagsBits.ManageMessages)).toBe(false);
    expect(isSetupAction("/welcome channel", holding(PermissionFlagsBits.Administrator), PermissionFlagsBits.ManageGuild)).toBe(true);
    // Not a setup command, whoever runs it.
    expect(isSetupAction("/birthday set", holding(PermissionFlagsBits.Administrator))).toBe(false);
    expect(isSetupAction("/welcome channel", null, PermissionFlagsBits.ManageGuild)).toBe(false);
  });

  it("only names commands and subcommands that exist", () => {
    const logger = { info() {}, warn() {}, error() {}, debug() {} };
    const real = new Map();
    for (const command of createCommands({ logger, guildSettings: new GuildSettings() }).values()) {
      const data = typeof command.data?.toJSON === "function" ? command.data.toJSON() : command.data;
      const names = [];
      for (const option of data.options ?? []) {
        if (option.type === 1) {
          names.push(option.name);
        } else if (option.type === 2) {
          names.push(...option.options.map((sub) => `${option.name} ${sub.name}`));
        }
      }
      real.set(data.name, new Set(names));
    }
    for (const [command, subcommands] of SETUP_COMMANDS) {
      expect(real.has(command), command).toBe(true);
      for (const subcommand of subcommands) {
        expect(real.get(command).has(subcommand), `/${command} ${subcommand}`).toBe(true);
      }
    }
  });
});

describe("where new servers come from", () => {
  const MINUTE = 60 * 1000;
  let db;
  let growth;
  beforeEach(() => {
    db = openDatabase();
    growth = new ServerGrowthStore(db);
  });
  afterEach(() => closeDatabase(db));
  const row = (source, days = 30) => growth.sources({ days, now: NOW }).sources.find((entry) => entry.source === source);

  const noted = () => db.prepare("SELECT guild_id FROM arrival_sources ORDER BY guild_id").all().map((entry) => entry.guild_id);

  it("keeps the link, whichever of the dashboard and the bot hears of the server first", () => {
    // The bot first: the person lands back on the site a moment later.
    growth.joined("1", NOW - MINUTE);
    expect(growth.cameFrom("1", "topgg", NOW)).toBe(true);
    // The dashboard first: it is noted until the bot reports the server.
    expect(growth.cameFrom("2", "discord", NOW - MINUTE)).toBe(false);
    expect(noted()).toEqual(["2"]);
    growth.joined("2", NOW);
    // A link straight to Discord's page never reaches the dashboard.
    growth.joined("3", NOW);

    const report = growth.sources({ days: 30, now: NOW });
    expect(report.sources).toEqual([
      { source: "discord", added: 1, setUp: 0, removed: 0 },
      { source: "none", added: 1, setUp: 0, removed: 0 },
      { source: "topgg", added: 1, setUp: 0, removed: 0 },
    ]);
    expect(report.total).toEqual({ added: 3, setUp: 0, removed: 0 });
    expect(report).toMatchObject({ days: 30, setupDays: 7, before: 0 });
    expect(growth.sourceOfEach()).toEqual(new Map([["1", "topgg"], ["2", "discord"], ["3", "none"]]));
    // What the dashboard noted is gone once it was used.
    expect(noted()).toEqual([]);
  });

  it("counts how many from each link were set up in time, and how many left", () => {
    for (const id of ["1", "2", "3"]) {
      growth.joined(id, NOW - 10 * DAY);
      growth.cameFrom(id, "topgg", NOW - 10 * DAY);
    }
    growth.joined("4", NOW - 2 * DAY);
    growth.cameFrom("4", "home", NOW - 2 * DAY);
    growth.setUp("1", NOW - 9 * DAY);
    // Set up, but not within the week.
    growth.setUp("2", NOW - 10 * DAY + SETUP_WINDOW_MS + 1);
    growth.left("3", NOW - DAY);
    growth.setUp("4", NOW - DAY);

    expect(row("topgg")).toEqual({ source: "topgg", added: 3, setUp: 1, removed: 1 });
    expect(row("home")).toEqual({ source: "home", added: 1, setUp: 1, removed: 0 });
    expect(growth.sources({ days: 30, now: NOW }).total).toEqual({ added: 4, setUp: 2, removed: 1 });
    // Only the servers that arrived in the days asked for.
    expect(row("topgg", 7)).toBeUndefined();
    expect(row("home", 7)).toMatchObject({ added: 1 });
  });

  it("doesn't take adding the bot again for an arrival", () => {
    // In the server for a day, then added again from the list of servers.
    growth.joined("1", NOW - DAY);
    expect(growth.cameFrom("1", "servers", NOW)).toBe(false);
    expect(growth.sourceOfEach().get("1")).toBe("none");
    // The first link stands.
    growth.joined("2", NOW);
    expect(growth.cameFrom("2", "topgg", NOW)).toBe(true);
    expect(growth.cameFrom("2", "home", NOW + MINUTE)).toBe(false);
    expect(growth.sourceOfEach().get("2")).toBe("topgg");
    // Fix permissions is never where a server came from, and a source must be one.
    growth.joined("3", NOW);
    for (const not of ["repair", "none", "before", "<script>", "", undefined]) {
      expect(growth.cameFrom("3", not, NOW), String(not)).toBe(false);
    }
    expect(growth.sourceOfEach().get("3")).toBe("none");
    expect(noted()).toEqual(["1"]);
  });

  it("forgets a link the bot never confirmed", () => {
    // Noted by the dashboard, but the server only arrives much later: another add.
    growth.cameFrom("1", "topgg", NOW - SOURCE_WINDOW_MS - MINUTE);
    growth.joined("1", NOW);
    expect(growth.sourceOfEach().get("1")).toBe("none");
    // Notes nobody used are cleared out a day later.
    growth.cameFrom("2", "topgg", NOW);
    growth.cameFrom("3", "topgg", NOW + DAY + MINUTE);
    expect(noted()).toEqual(["3"]);
  });

  it("keeps only so many links waiting, so made-up servers can't fill the table", () => {
    for (let id = 1; id <= MAX_NOTED_SOURCES + 5; id += 1) {
      growth.cameFrom(String(1000 + id), "topgg", NOW);
    }
    expect(noted()).toHaveLength(MAX_NOTED_SOURCES);
    // A server the bot has just reported still gets its link.
    growth.joined("1", NOW);
    expect(growth.cameFrom("1", "discord", NOW)).toBe(true);
  });

  it("starts again when a server comes back through another link", () => {
    growth.joined("1", NOW - 20 * DAY);
    growth.cameFrom("1", "topgg", NOW - 20 * DAY);
    growth.setUp("1", NOW - 19 * DAY);
    growth.left("1", NOW - 10 * DAY);
    expect(row("topgg")).toEqual({ source: "topgg", added: 1, setUp: 1, removed: 1 });
    growth.cameFrom("1", "discord", NOW - MINUTE);
    growth.joined("1", NOW);
    expect(row("topgg")).toBeUndefined();
    expect(row("discord")).toEqual({ source: "discord", added: 1, setUp: 0, removed: 0 });
  });

  it("says how many servers arrived before links were kept, and leaves them out", async () => {
    // A database from the version before: arrivals with no source.
    const file = join(await mkdtemp(join(tmpdir(), "rabble-sources-")), "bot.db");
    closeDatabase(openDatabase(file));
    const old = new DatabaseSync(file);
    old.exec("DROP TABLE arrival_sources; ALTER TABLE server_arrivals DROP COLUMN source; ALTER TABLE server_arrivals DROP COLUMN left_at;");
    old.prepare("INSERT INTO server_arrivals (guild_id, joined_at, set_up_at) VALUES (?, ?, NULL)").run("1", NOW - 3 * DAY);
    old.exec("PRAGMA user_version = 110");
    old.close();
    const upgraded = openDatabase(file);
    expect(upgraded.prepare("PRAGMA user_version").get().user_version).toBe(SCHEMA_VERSION);
    const later = new ServerGrowthStore(upgraded);
    later.joined("2", NOW);
    later.cameFrom("2", "dbl", NOW);
    const report = later.sources({ days: 30, now: NOW });
    expect(report.sources).toEqual([{ source: "dbl", added: 1, setUp: 0, removed: 0 }]);
    expect(report.total.added).toBe(1);
    expect(report.before).toBe(1);
    // The list of servers shows no link for it either.
    expect([...later.sourceOfEach().keys()]).toEqual(["2"]);
    // Its growth figures still work: set up within the week counts.
    expect(later.setUp("1", NOW)).toBe(true);
    closeDatabase(upgraded);
  });
});
