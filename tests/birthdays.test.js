import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import {
  birthdaySettings,
  birthdayStart,
  birthdayZone,
  createBirthdays,
  datesCelebrated,
  datesCelebratedAnywhere,
  dayReader,
  daysUntil,
  formatBirthday,
  isBirthdayOn,
  isValidDate,
  isValidTimeZone,
  nextBirthdayDate,
  startOfDay,
  todayIn,
} from "../src/birthdays/birthdays.js";
import { BirthdayStore } from "../src/birthdays/birthdayStore.js";
import { buildBirthdayCommandData, createBirthdayCommand } from "../src/commands/birthday.js";
import { Status } from "../src/logs/actionLog.js";
import { TimeZoneStore } from "../src/members/timeZones.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";

const GUILD_ID = "900000000000000001";
const CHANNEL_ID = "800000000000000001";
const ROLE_ID = "700000000000000001";
const ALICE = "300000000000000001";
const BOB = "300000000000000002";
const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
const at = (iso) => Date.parse(iso);
// A moment the way Discord writes it, shown to each reader in their own time: "starts <t:…:f> (<t:…:R>)".
const starts = (iso) => `· starts <t:${at(iso) / 1000}:f> (<t:${at(iso) / 1000}:R>)`;
const TIMES_NOTE = "-# Times are when each birthday starts, shown in your own time.";
// Members' own time zones (/time set), like TimeZoneStore: { [userId]: zone }.
const zonesOf = (zones = {}) => ({ get: (userId) => zones[userId] ?? null, set: (userId, zone) => (zones[userId] = zone) });

describe("dates", () => {
  it("checks dates and time zones", () => {
    expect(isValidDate(2, 29)).toBe(true);
    expect(isValidDate(2, 30)).toBe(false);
    expect(isValidDate(4, 31)).toBe(false);
    expect(isValidDate(13, 1)).toBe(false);
    expect(isValidTimeZone("America/Toronto")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
  });

  it("knows today's date in a time zone", () => {
    const now = at("2026-03-15T03:00:00Z");
    expect(todayIn("UTC", now)).toMatchObject({ month: 3, day: 15, key: "2026-03-15" });
    expect(todayIn("America/Toronto", now)).toMatchObject({ month: 3, day: 14, key: "2026-03-14" });
  });

  it("celebrates 29 February on the 28th in other years", () => {
    expect(datesCelebrated({ year: 2027, month: 2, day: 28 })).toEqual([
      [2, 28],
      [2, 29],
    ]);
    expect(datesCelebrated({ year: 2028, month: 2, day: 28 })).toEqual([[2, 28]]);
  });

  it("knows whether a date is someone's birthday", () => {
    expect(isBirthdayOn({ month: 3, day: 15 }, { year: 2026, month: 3, day: 15 })).toBe(true);
    expect(isBirthdayOn({ month: 3, day: 15 }, { year: 2026, month: 3, day: 16 })).toBe(false);
    expect(isBirthdayOn({ month: 2, day: 29 }, { year: 2027, month: 2, day: 28 })).toBe(true);
    expect(isBirthdayOn({ month: 2, day: 29 }, { year: 2028, month: 2, day: 28 })).toBe(false);
  });

  it("lists every date that is today somewhere in the world", () => {
    // 11:00 UTC: still the 14th far west, already the 16th far east.
    expect(datesCelebratedAnywhere(at("2026-03-15T11:00:00Z"))).toEqual([
      [3, 14],
      [3, 15],
      [3, 16],
    ]);
    expect(datesCelebratedAnywhere(at("2026-03-15T13:00:00Z"))).toEqual([
      [3, 15],
      [3, 16],
    ]);
    // 29 February rides along with the 28th in a year without one.
    expect(datesCelebratedAnywhere(at("2027-02-28T13:00:00Z"))).toEqual([
      [2, 28],
      [2, 29],
      [3, 1],
    ]);
  });

  it("reads today's date where a member is: their own time zone, else the server's", () => {
    const today = dayReader(at("2026-03-15T03:00:00Z"));
    const zones = zonesOf({ [ALICE]: "Asia/Tokyo" });
    expect(today(birthdayZone(zones, ALICE, "America/Toronto")).key).toBe("2026-03-15");
    expect(today(birthdayZone(zones, BOB, "America/Toronto")).key).toBe("2026-03-14");
    expect(today("America/Toronto")).toBe(today("America/Toronto"));
    expect(birthdayZone(zones, BOB)).toBe("UTC");
  });

  it("counts the days until the next birthday", () => {
    const today = { year: 2026, month: 12, day: 30 };
    expect(daysUntil({ month: 12, day: 30 }, today)).toBe(0);
    expect(daysUntil({ month: 1, day: 2 }, today)).toBe(3);
    expect(daysUntil({ month: 2, day: 29 }, { year: 2027, month: 2, day: 1 })).toBe(27);
  });

  it("finds the date a birthday is next celebrated", () => {
    expect(nextBirthdayDate({ month: 3, day: 15 }, { year: 2026, month: 3, day: 15 })).toEqual({ year: 2026, month: 3, day: 15 });
    expect(nextBirthdayDate({ month: 3, day: 15 }, { year: 2026, month: 3, day: 16 })).toEqual({ year: 2027, month: 3, day: 15 });
    expect(nextBirthdayDate({ month: 1, day: 1 }, { year: 2026, month: 12, day: 31 })).toEqual({ year: 2027, month: 1, day: 1 });
    expect(nextBirthdayDate({ month: 2, day: 29 }, { year: 2027, month: 1, day: 5 })).toEqual({ year: 2027, month: 2, day: 28 });
    expect(nextBirthdayDate({ month: 2, day: 29 }, { year: 2027, month: 3, day: 1 })).toEqual({ year: 2028, month: 2, day: 29 });
  });

  it("knows the moment a date starts in a time zone", () => {
    const date = { year: 2026, month: 3, day: 15 };
    expect(startOfDay(date, "UTC")).toBe(at("2026-03-15T00:00:00Z"));
    expect(startOfDay(date, "Asia/Tokyo")).toBe(at("2026-03-14T15:00:00Z"));
    expect(startOfDay(date, "America/Toronto")).toBe(at("2026-03-15T04:00:00Z"));
    expect(startOfDay(date, "Asia/Kathmandu")).toBe(at("2026-03-14T18:15:00Z"));
  });

  it("starts a date at the jump where the clocks skip midnight", () => {
    // Chile and Egypt move their clocks forward at midnight: the day begins at 01:00.
    for (const [date, zone, start] of [
      [{ year: 2026, month: 9, day: 6 }, "America/Santiago", "2026-09-06T04:00:00Z"],
      [{ year: 2026, month: 4, day: 24 }, "Africa/Cairo", "2026-04-23T22:00:00Z"],
    ]) {
      expect(startOfDay(date, zone)).toBe(at(start));
      const key = `${date.year}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`;
      expect(todayIn(zone, at(start)).key).toBe(key);
      expect(todayIn(zone, at(start) - 1000).key < key).toBe(true);
    }
  });

  it("knows when a birthday next starts where its member is", () => {
    const now = at("2026-03-10T12:00:00Z");
    expect(birthdayStart({ month: 3, day: 15 }, "Asia/Tokyo", todayIn("Asia/Tokyo", now))).toBe(at("2026-03-14T15:00:00Z"));
    // Already the 15th in Tokyo: the start is behind us, and it is the one that counts today.
    expect(birthdayStart({ month: 3, day: 15 }, "Asia/Tokyo", todayIn("Asia/Tokyo", at("2026-03-14T20:00:00Z")))).toBe(at("2026-03-14T15:00:00Z"));
    expect(birthdayStart({ month: 3, day: 9 }, "UTC", todayIn("UTC", now))).toBe(at("2027-03-09T00:00:00Z"));
  });

  it("writes the date in the reader's language", () => {
    expect(formatBirthday("en", { month: 3, day: 15 })).toBe("March 15");
    expect(formatBirthday("fr", { month: 3, day: 15 })).toBe("15 mars");
  });
});

describe("BirthdayStore", () => {
  it("saves, changes, finds and forgets birthdays", () => {
    const store = new BirthdayStore();
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    store.markCelebrated(GUILD_ID, ALICE, "2026-03-15");
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 16 });
    expect(store.get(GUILD_ID, ALICE)).toMatchObject({ month: 3, day: 16, celebratedOn: "2026-03-15" });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 1, day: 1 });
    expect(store.all(GUILD_ID).map((birthday) => birthday.userId)).toEqual([BOB, ALICE]);
    expect(store.on(GUILD_ID, 3, 16).map((birthday) => birthday.userId)).toEqual([ALICE]);
    store.markRole(GUILD_ID, BOB, "2026-01-01");
    expect(store.withRole(GUILD_ID).map((birthday) => birthday.userId)).toEqual([BOB]);
    expect(store.remove(GUILD_ID, BOB)).toBe(true);
    expect(store.remove(GUILD_ID, BOB)).toBe(false);
    expect(store.count(GUILD_ID)).toBe(1);
  });
});

function fakeGuild(memberIds) {
  const send = vi.fn(async () => {});
  const members = new Map(
    memberIds.map((id) => {
      const roles = new Set();
      const member = {
        id,
        roles: {
          cache: { has: (roleId) => roles.has(roleId) },
          add: vi.fn(async (roleId) => roles.add(roleId)),
          remove: vi.fn(async (roleId) => roles.delete(roleId)),
        },
      };
      return [id, member];
    }),
  );
  // The birthday role as Discord describes it: `editable` is whether the bot can give it.
  const role = { id: ROLE_ID, editable: true };
  const guild = {
    id: GUILD_ID,
    name: "Rumbleverse",
    preferredLocale: "en-US",
    channels: { cache: new Map([[CHANNEL_ID, { id: CHANNEL_ID, isTextBased: () => true, send }]]) },
    roles: { cache: new Map([[ROLE_ID, role]]) },
    members: { fetch: vi.fn(async (id) => members.get(id) ?? Promise.reject(new Error("Unknown Member"))) },
  };
  return { guild, members, send, role };
}

function setup({ settings = { channelId: CHANNEL_ID, roleId: ROLE_ID, message: null, timezone: "UTC" }, memberIds = [ALICE, BOB], zones = {}, timeZones = zonesOf(zones) } = {}) {
  const guildSettings = new GuildSettings();
  if (settings) {
    guildSettings.set(GUILD_ID, Setting.BIRTHDAYS, settings);
  }
  const store = new BirthdayStore();
  const { guild, members, send, role } = fakeGuild(memberIds);
  let now = at("2026-03-15T00:01:00Z");
  const birthdays = createBirthdays({
    client: { guilds: { cache: new Map([[GUILD_ID, guild]]) } },
    guildSettings,
    store,
    timeZones,
    logger,
    now: () => now,
  });
  const hasRole = (userId) => members.get(userId).roles.cache.has(ROLE_ID);
  // Moves the clock and runs the check.
  const sweepAt = async (iso) => {
    now = at(iso);
    await birthdays.sweep();
  };
  return { guildSettings, store, guild, members, send, role, birthdays, zones, hasRole, sweepAt, setNow: (iso) => (now = at(iso)) };
}

describe("the birthday check", () => {
  it("greets everyone born today once, gives the role and takes it back the next day", async () => {
    const { store, members, send, birthdays, setNow } = setup();
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 3, day: 15 });

    await birthdays.sweep();
    await birthdays.sweep();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      content: `🎂 Happy birthday, <@${ALICE}> and <@${BOB}>! Have a great day!`,
      allowedMentions: { users: [ALICE, BOB] },
    });
    expect(members.get(ALICE).roles.add).toHaveBeenCalledWith(ROLE_ID, "Happy birthday!");

    setNow("2026-03-16T00:01:00Z");
    await birthdays.sweep();
    expect(members.get(ALICE).roles.remove).toHaveBeenCalledWith(ROLE_ID, "Their birthday is over");
    expect(store.withRole(GUILD_ID)).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("waits for the day to start in the server's time zone, and uses the server's message", async () => {
    const { store, send, birthdays, setNow } = setup({
      settings: { channelId: CHANNEL_ID, roleId: null, message: "Happy birthday {user} from {server}!", timezone: "America/Toronto" },
    });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    await birthdays.sweep();
    expect(send).not.toHaveBeenCalled();
    setNow("2026-03-15T04:30:00Z");
    await birthdays.sweep();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: `Happy birthday <@${ALICE}> from Rumbleverse!` }));
  });

  it("starts a member's birthday at midnight in their own time zone, and ends it at their next midnight", async () => {
    // The server runs on UTC. Alice saved Tokyo (9 hours ahead), Bob saved nothing.
    const { store, send, hasRole, sweepAt } = setup({ zones: { [ALICE]: "Asia/Tokyo" } });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 3, day: 15 });

    await sweepAt("2026-03-14T14:59:00Z");
    expect(send).not.toHaveBeenCalled();
    expect(hasRole(ALICE)).toBe(false);

    // Midnight in Tokyo: only Alice.
    await sweepAt("2026-03-14T15:01:00Z");
    expect(hasRole(ALICE)).toBe(true);
    expect(hasRole(BOB)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith({ content: `🎂 Happy birthday, <@${ALICE}>! Have a great day!`, allowedMentions: { users: [ALICE] } });
    expect(store.get(GUILD_ID, ALICE)).toMatchObject({ celebratedOn: "2026-03-15", roleGivenOn: "2026-03-15" });

    // Midnight on the server: Bob, and Alice isn't greeted again.
    await sweepAt("2026-03-15T00:01:00Z");
    expect(hasRole(BOB)).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ allowedMentions: { users: [BOB] } }));

    // Alice's day ends first, Bob's at the server's next midnight.
    await sweepAt("2026-03-15T14:59:00Z");
    expect(hasRole(ALICE)).toBe(true);
    await sweepAt("2026-03-15T15:01:00Z");
    expect(hasRole(ALICE)).toBe(false);
    expect(hasRole(BOB)).toBe(true);
    await sweepAt("2026-03-16T00:01:00Z");
    expect(hasRole(BOB)).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("keeps the role through the server's midnight for a member whose day started later", async () => {
    // Los Angeles is 7 hours behind UTC in March. Saved the way /time set saves it.
    const timeZones = new TimeZoneStore();
    timeZones.set(ALICE, "America/Los_Angeles");
    const { store, send, hasRole, sweepAt } = setup({ timeZones });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });

    await sweepAt("2026-03-15T00:01:00Z");
    expect(hasRole(ALICE)).toBe(false);
    await sweepAt("2026-03-15T07:01:00Z");
    expect(hasRole(ALICE)).toBe(true);
    await sweepAt("2026-03-16T00:01:00Z");
    expect(hasRole(ALICE)).toBe(true);
    await sweepAt("2026-03-16T07:01:00Z");
    expect(hasRole(ALICE)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("reaches members at both ends of the world's clocks", async () => {
    // 11:00 UTC on the 15th is the 16th on Kiritimati (14 hours ahead) and still the 14th 12 hours behind.
    const { store, hasRole, sweepAt } = setup({ zones: { [ALICE]: "Pacific/Kiritimati", [BOB]: "Etc/GMT+12" } });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 16 });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 3, day: 14 });
    await sweepAt("2026-03-15T11:00:00Z");
    expect(hasRole(ALICE)).toBe(true);
    expect(hasRole(BOB)).toBe(true);
    await sweepAt("2026-03-15T12:01:00Z");
    expect(hasRole(ALICE)).toBe(true);
    expect(hasRole(BOB)).toBe(false);
  });

  it("never greets twice or takes the role early when a member changes time zone on their birthday", async () => {
    const { store, send, zones, hasRole, sweepAt } = setup({ zones: { [ALICE]: "Asia/Tokyo" } });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    await sweepAt("2026-03-14T15:01:00Z");
    expect(hasRole(ALICE)).toBe(true);

    // In Los Angeles it is still the 14th: the role stays, and the 15th there doesn't greet again.
    zones[ALICE] = "America/Los_Angeles";
    await sweepAt("2026-03-14T16:00:00Z");
    expect(hasRole(ALICE)).toBe(true);
    await sweepAt("2026-03-15T07:01:00Z");
    expect(hasRole(ALICE)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    await sweepAt("2026-03-16T07:01:00Z");
    expect(hasRole(ALICE)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("gives the role back, without a second greeting, to a member whose birthday it still is where they are", async () => {
    // The server runs on UTC, so Alice was greeted when 30 December started there and lost the
    // role when it ended. In Toronto it is still the evening of the 30th.
    const { store, send, hasRole, sweepAt } = setup({ zones: { [ALICE]: "America/Toronto" } });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 12, day: 30 });
    store.markCelebrated(GUILD_ID, ALICE, "2026-12-30");

    await sweepAt("2026-12-31T03:30:00Z");
    expect(hasRole(ALICE)).toBe(true);
    expect(store.get(GUILD_ID, ALICE).roleGivenOn).toBe("2026-12-30");
    expect(send).not.toHaveBeenCalled();

    // Midnight in Toronto ends it.
    await sweepAt("2026-12-31T05:01:00Z");
    expect(hasRole(ALICE)).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("gives the role to members already greeted today once a role is picked", async () => {
    const { guildSettings, store, send, hasRole, sweepAt } = setup({ settings: { channelId: CHANNEL_ID, roleId: null, message: null, timezone: "UTC" } });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    await sweepAt("2026-03-15T00:01:00Z");
    expect(send).toHaveBeenCalledTimes(1);
    expect(hasRole(ALICE)).toBe(false);

    guildSettings.set(GUILD_ID, Setting.BIRTHDAYS, { channelId: CHANNEL_ID, roleId: ROLE_ID, message: null, timezone: "UTC" });
    await sweepAt("2026-03-15T09:00:00Z");
    expect(hasRole(ALICE)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("gives the role once a member saves their time zone on their birthday", async () => {
    // The server runs on Toronto time, where it is still the 14th. Alice is in Berlin, on the 15th.
    const { store, send, zones, hasRole, sweepAt } = setup({ settings: { channelId: CHANNEL_ID, roleId: ROLE_ID, message: null, timezone: "America/Toronto" } });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    await sweepAt("2026-03-15T01:00:00Z");
    expect(hasRole(ALICE)).toBe(false);

    zones[ALICE] = "Europe/Berlin";
    await sweepAt("2026-03-15T01:05:00Z");
    expect(hasRole(ALICE)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("doesn't put the role back when someone took it off during the day", async () => {
    const { store, members, hasRole, sweepAt } = setup();
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    await sweepAt("2026-03-15T00:01:00Z");
    await members.get(ALICE).roles.remove(ROLE_ID);
    await sweepAt("2026-03-15T00:06:00Z");
    expect(hasRole(ALICE)).toBe(false);
    expect(members.get(ALICE).roles.add).toHaveBeenCalledTimes(1);
  });

  it("asks Discord for nothing while the role can't be given, and gives it once it can", async () => {
    const { store, members, send, role, hasRole, sweepAt } = setup();
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    role.editable = false;
    await sweepAt("2026-03-15T00:01:00Z");
    await sweepAt("2026-03-15T00:06:00Z");
    expect(send).toHaveBeenCalledTimes(1);
    expect(members.get(ALICE).roles.add).not.toHaveBeenCalled();

    // Staff move the role below the bot's: the next check gives it, without greeting again.
    role.editable = true;
    await sweepAt("2026-03-15T00:11:00Z");
    expect(hasRole(ALICE)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("waits half an hour before trying again when Discord refuses the role", async () => {
    const { store, members, hasRole, sweepAt } = setup();
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    const add = members.get(ALICE).roles.add;
    add.mockRejectedValueOnce(new Error("Two factor is required for this operation"));
    await sweepAt("2026-03-15T00:01:00Z");
    await sweepAt("2026-03-15T00:06:00Z");
    await sweepAt("2026-03-15T00:26:00Z");
    expect(add).toHaveBeenCalledTimes(1);
    expect(hasRole(ALICE)).toBe(false);

    await sweepAt("2026-03-15T00:31:00Z");
    expect(add).toHaveBeenCalledTimes(2);
    expect(hasRole(ALICE)).toBe(true);
  });

  it("looks for a member who can't be found only every half hour", async () => {
    const { store, guild, sweepAt } = setup({ memberIds: [BOB] });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    await sweepAt("2026-03-15T00:01:00Z");
    await sweepAt("2026-03-15T00:06:00Z");
    expect(guild.members.fetch).toHaveBeenCalledTimes(1);
    await sweepAt("2026-03-15T00:31:00Z");
    expect(guild.members.fetch).toHaveBeenCalledTimes(2);
  });

  it("celebrates 29 February birthdays on the 28th, and skips members who left", async () => {
    const { store, send, birthdays, setNow } = setup({ memberIds: [ALICE] });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 2, day: 29 });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 2, day: 28 });
    setNow("2027-02-28T12:00:00Z");
    await birthdays.sweep();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ allowedMentions: { users: [ALICE] } }));
  });

  it("does nothing when birthdays are off", async () => {
    const { store, send, birthdays } = setup({ settings: null });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    await birthdays.sweep();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("/birthday", () => {
  function interactionFor({ subcommand, options = {}, manage = false, me = true, botCanPost = true }) {
    const granted = new PermissionsBitField(manage ? [PermissionFlagsBits.ManageGuild] : []);
    const bot = { id: "bot", roles: { highest: { position: 10 } } };
    return {
      guildId: GUILD_ID,
      guild: { id: GUILD_ID, ownerId: "owner", members: { me: me ? bot : null } },
      member: { id: ALICE, roles: { highest: { position: 20 } } },
      user: { id: ALICE },
      locale: "en-US",
      inCachedGuild: () => true,
      memberPermissions: { has: (bit) => granted.has(bit) },
      options: {
        getSubcommand: () => subcommand,
        getInteger: (name) => options[name] ?? null,
        getUser: (name) => options[name] ?? null,
        getRole: (name) => options[name] ?? null,
        getString: (name) => options[name] ?? null,
        getFocused: () => options.focused ?? "",
        getChannel: (name) =>
          options[name]
            ? {
                id: options[name],
                permissionsFor: () =>
                  new PermissionsBitField(botCanPost ? [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages] : []),
              }
            : null,
      },
      reply: vi.fn(async () => {}),
      respond: vi.fn(async () => {}),
    };
  }

  it("builds its subcommands", () => {
    expect(buildBirthdayCommandData().options.map((option) => option.name)).toEqual(["set", "remove", "show", "upcoming", "setup", "off"]);
  });

  it("saves, shows and forgets a member's own birthday", async () => {
    const guildSettings = new GuildSettings();
    const store = new BirthdayStore();
    const command = createBirthdayCommand({ guildSettings, store });
    expect((await command.execute(interactionFor({ subcommand: "set", options: { month: 2, day: 30 } }))).key).toBe("birthdayBadDate");
    expect(await command.execute(interactionFor({ subcommand: "set", options: { month: 3, day: 15 } }))).toMatchObject({
      status: Status.SUCCESS,
      key: "birthdaySavedOff",
      values: { date: "March 15" },
    });
    expect(store.get(GUILD_ID, ALICE)).toMatchObject({ month: 3, day: 15 });
    expect((await command.execute(interactionFor({ subcommand: "show" }))).key).toBe("birthdayShow");
    expect((await command.execute(interactionFor({ subcommand: "remove" }))).key).toBe("birthdayRemoved");
    expect(store.get(GUILD_ID, ALICE)).toBeUndefined();
  });

  it("needs Manage Server to remove someone else's birthday", async () => {
    const store = new BirthdayStore();
    store.set({ guildId: GUILD_ID, userId: BOB, month: 1, day: 1 });
    const command = createBirthdayCommand({ guildSettings: new GuildSettings(), store });
    const bob = { id: BOB };
    expect((await command.execute(interactionFor({ subcommand: "remove", options: { user: bob } }))).key).toBe("birthdayNeedsManageGuild");
    expect((await command.execute(interactionFor({ subcommand: "remove", options: { user: bob }, manage: true }))).status).toBe(Status.SUCCESS);
  });

  it("says whose midnight the birthday starts at when it is saved", async () => {
    const guildSettings = new GuildSettings();
    guildSettings.set(GUILD_ID, Setting.BIRTHDAYS, { channelId: CHANNEL_ID, roleId: ROLE_ID, message: null, timezone: "America/Toronto" });
    const timeZones = zonesOf();
    const command = createBirthdayCommand({ guildSettings, store: new BirthdayStore(), timeZones });
    const saved = "🎂 Saved: March 15. The server will celebrate you that day.";

    const first = interactionFor({ subcommand: "set", options: { month: 3, day: 15 } });
    expect((await command.execute(first)).key).toBe("birthdaySaved");
    expect(first.reply.mock.calls[0][0].content).toBe(
      `${saved}\nYour day starts at midnight in the server's time zone (America/Toronto). To use your own, save it with \`/time set\`.`,
    );

    timeZones.set(ALICE, "Europe/Berlin");
    const second = interactionFor({ subcommand: "set", options: { month: 3, day: 15 } });
    await command.execute(second);
    expect(second.reply.mock.calls[0][0].content).toBe(`${saved}\nYour day starts at midnight in your time zone (Europe/Berlin).`);
  });

  it("marks a birthday as today while it is that member's day", async () => {
    const store = new BirthdayStore();
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 1, day: 1 });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 1, day: 1 });
    // 16:00 UTC on 31 December is already 1 January in Tokyo.
    const command = createBirthdayCommand({
      guildSettings: new GuildSettings(),
      store,
      timeZones: zonesOf({ [ALICE]: "Asia/Tokyo" }),
      now: () => at("2026-12-31T16:00:00Z"),
    });
    const interaction = interactionFor({ subcommand: "upcoming" });
    await command.execute(interaction);
    expect(interaction.reply.mock.calls[0][0].content).toBe(
      `**Upcoming birthdays**\n• January 1: <@${ALICE}> 🎂 today\n• January 1: <@${BOB}> ${starts("2027-01-01T00:00:00Z")}\n${TIMES_NOTE}`,
    );
  });

  it("shows when each upcoming birthday starts where its member is, earliest first", async () => {
    const guildSettings = new GuildSettings();
    guildSettings.set(GUILD_ID, Setting.BIRTHDAYS, { channelId: CHANNEL_ID, roleId: ROLE_ID, message: null, timezone: "America/Toronto" });
    const store = new BirthdayStore();
    // Bob saved first and follows the server (Toronto). Alice saved Tokyo, where the 15th starts 13 hours earlier.
    store.set({ guildId: GUILD_ID, userId: BOB, month: 3, day: 15 });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    const command = createBirthdayCommand({
      guildSettings,
      store,
      timeZones: zonesOf({ [ALICE]: "Asia/Tokyo" }),
      now: () => at("2026-03-10T12:00:00Z"),
    });
    const interaction = interactionFor({ subcommand: "upcoming" });
    await command.execute(interaction);
    expect(interaction.reply.mock.calls[0][0].content).toBe(
      [
        "**Upcoming birthdays**",
        `• March 15: <@${ALICE}> ${starts("2026-03-14T15:00:00Z")}`,
        `• March 15: <@${BOB}> ${starts("2026-03-15T04:00:00Z")}`,
        TIMES_NOTE,
      ].join("\n"),
    );
  });

  it("lists the 10 next birthdays, and leaves the note out when all of them are today", async () => {
    const store = new BirthdayStore();
    for (let index = 0; index < 14; index += 1) {
      store.set({ guildId: GUILD_ID, userId: `3000000000000001${String(index).padStart(2, "0")}`, month: 6, day: 1 + index });
    }
    const command = createBirthdayCommand({ guildSettings: new GuildSettings(), store, now: () => at("2026-06-03T12:00:00Z") });
    const interaction = interactionFor({ subcommand: "upcoming" });
    await command.execute(interaction);
    const lines = interaction.reply.mock.calls[0][0].content.split("\n");
    expect(lines).toHaveLength(12);
    expect(lines[1]).toBe("• June 3: <@300000000000000102> 🎂 today");
    expect(lines[2]).toBe(`• June 4: <@300000000000000103> ${starts("2026-06-04T00:00:00Z")}`);
    expect(lines[10]).toBe(`• June 12: <@300000000000000111> ${starts("2026-06-12T00:00:00Z")}`);
    expect(lines[11]).toBe(TIMES_NOTE);

    const today = new BirthdayStore();
    today.set({ guildId: GUILD_ID, userId: ALICE, month: 6, day: 3 });
    const onlyToday = createBirthdayCommand({ guildSettings: new GuildSettings(), store: today, now: () => at("2026-06-03T12:00:00Z") });
    const second = interactionFor({ subcommand: "upcoming" });
    await onlyToday.execute(second);
    expect(second.reply.mock.calls[0][0].content).toBe(`**Upcoming birthdays**\n• June 3: <@${ALICE}> 🎂 today`);
  });

  it("lists upcoming birthdays, soonest first", async () => {
    const store = new BirthdayStore();
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 1, day: 5 });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 12, day: 31 });
    const command = createBirthdayCommand({ guildSettings: new GuildSettings(), store, now: () => at("2026-12-31T12:00:00Z") });
    const interaction = interactionFor({ subcommand: "upcoming" });
    await command.execute(interaction);
    expect(interaction.reply.mock.calls[0][0].content).toBe(
      `**Upcoming birthdays**\n• December 31: <@${BOB}> 🎂 today\n• January 5: <@${ALICE}> ${starts("2027-01-05T00:00:00Z")}\n${TIMES_NOTE}`,
    );
  });

  it("sets up and turns off, keeping what isn't changed", async () => {
    const guildSettings = new GuildSettings();
    const command = createBirthdayCommand({ guildSettings, store: new BirthdayStore() });
    expect((await command.execute(interactionFor({ subcommand: "setup", options: { channel: CHANNEL_ID } }))).key).toBe(
      "birthdayNeedsManageGuild",
    );
    expect((await command.execute(interactionFor({ subcommand: "setup", manage: true }))).key).toBe("birthdayNeedsChannelOrRole");
    expect(
      (await command.execute(interactionFor({ subcommand: "setup", manage: true, options: { channel: CHANNEL_ID, timezone: "Nowhere/City" } }))).key,
    ).toBe("birthdayBadTimezone");
    expect(
      (await command.execute(interactionFor({ subcommand: "setup", manage: true, options: { channel: CHANNEL_ID }, botCanPost: false }))).key,
    ).toBe("birthdayBotCantPost");
    const modRole = { id: ROLE_ID, managed: false, position: 1, permissions: new PermissionsBitField([PermissionFlagsBits.KickMembers]) };
    expect((await command.execute(interactionFor({ subcommand: "setup", manage: true, options: { role: modRole } }))).key).toBe(
      "birthdayBadRole",
    );

    await command.execute(interactionFor({ subcommand: "setup", manage: true, options: { channel: CHANNEL_ID, timezone: "Europe/London" } }));
    const role = { id: ROLE_ID, managed: false, position: 1, permissions: new PermissionsBitField() };
    await command.execute(interactionFor({ subcommand: "setup", manage: true, options: { role } }));
    expect(birthdaySettings(guildSettings, GUILD_ID)).toEqual({ channelId: CHANNEL_ID, roleId: ROLE_ID, message: null, timezone: "Europe/London" });

    expect((await command.execute(interactionFor({ subcommand: "off", manage: true }))).key).toBe("birthdayOffDone");
    expect(birthdaySettings(guildSettings, GUILD_ID)).toBeUndefined();
  });

  it("suggests time zones", async () => {
    const command = createBirthdayCommand({ guildSettings: new GuildSettings(), store: new BirthdayStore() });
    const interaction = interactionFor({ options: { focused: "toronto" } });
    await command.autocomplete(interaction);
    expect(interaction.respond).toHaveBeenCalledWith([{ name: "America/Toronto", value: "America/Toronto" }]);
  });
});
