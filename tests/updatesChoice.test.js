// What a server chose for Rabble updates: a channel, off, or nothing yet
// (src/news/updatesChoice.js), and the button that used to turn them off.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MessageFlags, PermissionFlagsBits } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { createSettingsCommand } from "../src/commands/settings.js";
import { translate } from "../src/i18n/i18n.js";
import { Status } from "../src/logs/actionLog.js";
import { createUpdatesButtons, UPDATES_OFF_BUTTON } from "../src/news/updatesButtons.js";
import { turnUpdatesOff, updatesUndecided, withUpdatesChoice } from "../src/news/updatesChoice.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { closeDatabase, openDatabase, SCHEMA_VERSION } from "../src/storage/database.js";
import { denied, done } from "./helpers/replies.js";

const GUILD = "900000000000000001";
const STAFF = "800000000000000001";
const OTHER_CHANNEL = "800000000000000002";
const { UPDATES, UPDATES_CHANNEL, SETUP_SKIPPED, LOGS_CHANNEL } = Setting;

describe("a server's choice", () => {
  it("is open until it picks a channel or turns updates off", async () => {
    const guildSettings = new GuildSettings();
    expect(updatesUndecided(guildSettings, GUILD)).toBe(true);
    await guildSettings.set(GUILD, UPDATES_CHANNEL, STAFF);
    expect(updatesUndecided(guildSettings, GUILD)).toBe(false);
    await turnUpdatesOff(guildSettings, GUILD);
    expect(guildSettings.all(GUILD)).toEqual({ [UPDATES]: false });
    expect(updatesUndecided(guildSettings, GUILD)).toBe(false);
  });

  it("is never open for a moment while updates are being turned off", async () => {
    const guildSettings = new GuildSettings();
    await guildSettings.set(GUILD, UPDATES_CHANNEL, STAFF);
    const clear = vi.spyOn(guildSettings, "clear").mockImplementation(async () => {
      expect(guildSettings.get(GUILD, UPDATES)).toBe(false);
    });
    await turnUpdatesOff(guildSettings, GUILD);
    expect(clear).toHaveBeenCalledWith(GUILD, UPDATES_CHANNEL);
  });

  it.each([
    ["picking a channel turns them on", { [UPDATES_CHANNEL]: STAFF }, { [UPDATES]: false }, { [UPDATES_CHANNEL]: STAFF, [UPDATES]: null }],
    ["taking the channel away turns them off", { [UPDATES_CHANNEL]: null }, { [UPDATES_CHANNEL]: STAFF }, { [UPDATES]: false, [UPDATES_CHANNEL]: null }],
    ["turning them off takes the channel away", { [UPDATES]: false }, { [UPDATES_CHANNEL]: STAFF }, { [UPDATES]: false, [UPDATES_CHANNEL]: null }],
    ["no is no, whatever channel comes with it", { [UPDATES]: false, [UPDATES_CHANNEL]: STAFF }, {}, { [UPDATES]: false, [UPDATES_CHANNEL]: null }],
    ["a server that never picked one stays open", { [UPDATES_CHANNEL]: null }, {}, { [UPDATES_CHANNEL]: null }],
    ["going back to not having chosen", { [UPDATES_CHANNEL]: null, [UPDATES]: null }, { [UPDATES_CHANNEL]: STAFF }, { [UPDATES_CHANNEL]: null, [UPDATES]: null }],
    ["changes to anything else", { [LOGS_CHANNEL]: STAFF, [SETUP_SKIPPED]: ["welcome"] }, { [UPDATES_CHANNEL]: STAFF }, { [LOGS_CHANNEL]: STAFF, [SETUP_SKIPPED]: ["welcome"] }],
    ["the old no", { [SETUP_SKIPPED]: ["updates"] }, {}, { [UPDATES]: false, [SETUP_SKIPPED]: null, [UPDATES_CHANNEL]: null }],
    ["the old no, with other skipped steps", { [SETUP_SKIPPED]: ["logs", "updates"] }, {}, { [UPDATES]: false, [SETUP_SKIPPED]: ["logs"], [UPDATES_CHANNEL]: null }],
    ["the old no left over in a server that picked a channel", { [SETUP_SKIPPED]: ["updates"] }, { [UPDATES_CHANNEL]: STAFF }, { [SETUP_SKIPPED]: null }],
    ["the old no in a backup with a channel", { [SETUP_SKIPPED]: ["updates"], [UPDATES_CHANNEL]: STAFF }, {}, { [SETUP_SKIPPED]: null, [UPDATES_CHANNEL]: STAFF, [UPDATES]: null }],
  ])("keeps both settings in step: %s", (name, changes, saved, expected) => {
    const before = structuredClone(changes);
    expect(withUpdatesChoice(changes, saved)).toEqual(expected);
    expect(changes).toEqual(before);
  });

  it("saves off before the channel goes", () => {
    expect(Object.keys(withUpdatesChoice({ [UPDATES_CHANNEL]: null }, { [UPDATES_CHANNEL]: STAFF }))).toEqual([UPDATES, UPDATES_CHANNEL]);
  });
});

describe("a no from before 3.98.0", () => {
  it("is moved out of the skipped setup steps, unless the server picked a channel later", async () => {
    const folder = await mkdtemp(join(tmpdir(), "rabble-updates-"));
    const file = join(folder, "bot.db");
    closeDatabase(openDatabase(file));
    const old = new DatabaseSync(file);
    const row = old.prepare("INSERT INTO guild_settings (guild_id, key, value) VALUES (?, ?, ?)");
    row.run("1", "setupSkipped", '["updates"]');
    row.run("2", "setupSkipped", '["welcome","updates"]');
    row.run("3", "setupSkipped", '["updates","welcome"]');
    row.run("3", "updatesChannelId", JSON.stringify(STAFF));
    row.run("4", "setupSkipped", '["welcome"]');
    row.run("5", "setupSkipped", "not json");
    old.exec("PRAGMA user_version = 109");
    old.close();
    const db = openDatabase(file);
    expect(db.prepare("PRAGMA user_version").get().user_version).toBe(SCHEMA_VERSION);
    const rows = db.prepare("SELECT guild_id AS id, key, value FROM guild_settings ORDER BY guild_id, key").all();
    expect(rows.map(({ id, key, value }) => `${id} ${key} ${value}`)).toEqual([
      "1 rabbleUpdates false",
      '2 rabbleUpdates false',
      '2 setupSkipped ["welcome"]',
      '3 setupSkipped ["welcome"]',
      `3 updatesChannelId "${STAFF}"`,
      '4 setupSkipped ["welcome"]',
      "5 setupSkipped not json",
    ]);
    closeDatabase(db);
    await rm(folder, { recursive: true, force: true });
  });
});

describe("the button under an update from before 3.100.1", () => {
  const press = async (guildSettings, { allowed = true, inGuild = true, locale = "en-US" } = {}) => {
    const interaction = {
      locale,
      guildId: inGuild ? GUILD : null,
      inGuild: () => inGuild,
      memberPermissions: { has: (permission) => allowed && permission === PermissionFlagsBits.ManageGuild },
      reply: vi.fn(async () => {}),
    };
    const outcome = await createUpdatesButtons({ guildSettings }).components[UPDATES_OFF_BUTTON].handle(interaction);
    return { outcome, reply: interaction.reply.mock.calls[0][0] };
  };

  it("still turns them off for the server, whether it picked the channel or not", async () => {
    const guildSettings = new GuildSettings();
    const { outcome, reply } = await press(guildSettings);
    expect(outcome.status).toBe(Status.SUCCESS);
    expect(reply).toMatchObject({ content: done(translate("en", "settingsUpdatesChannelCleared")), flags: MessageFlags.Ephemeral });
    expect(guildSettings.all(GUILD)).toEqual({ [UPDATES]: false });
    await guildSettings.set(GUILD, UPDATES_CHANNEL, OTHER_CHANNEL);
    await press(guildSettings, { locale: "de" });
    expect(guildSettings.all(GUILD)).toEqual({ [UPDATES]: false });
  });

  it("is only for people who manage the server", async () => {
    const guildSettings = new GuildSettings();
    const { outcome, reply } = await press(guildSettings, { allowed: false });
    expect(outcome).toMatchObject({ status: Status.REFUSED, key: "settingsNoPermission" });
    expect(reply).toMatchObject({ content: denied(translate("en", "settingsNoPermission")), flags: MessageFlags.Ephemeral });
    expect((await press(guildSettings, { inGuild: false })).outcome).toMatchObject({ status: Status.REFUSED, key: "guildOnly" });
    expect(guildSettings.all(GUILD)).toEqual({});
  });

  it("comes with /settings", () => {
    expect(createSettingsCommand({ guildSettings: new GuildSettings() }).components).toHaveProperty([UPDATES_OFF_BUTTON]);
  });
});
