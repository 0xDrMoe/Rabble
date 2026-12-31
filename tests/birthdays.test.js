import { PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import {
  birthdaySettings,
  birthdayStart,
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
import { countryRolesOf, createBirthdayZones, readBirthdayZone, ZoneSource } from "../src/birthdays/birthdayZones.js";
import { buildBirthdayCommandData, createBirthdayCommand } from "../src/commands/birthday.js";
import { ZONE_MENU_PREFIX, zoneMenuRows } from "../src/commands/birthdayZoneMenu.js";
import { Status } from "../src/logs/actionLog.js";
import { clockChoice, countryClocks, WORLD_REGIONS, worldClocks } from "../src/members/timeZoneChoices.js";
import { localTime, TimeZoneStore } from "../src/members/timeZones.js";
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
// A member as Discord describes them, holding roles with these names.
const memberWith = (...names) => ({
  id: ALICE,
  roles: { cache: new Map(names.map((name, index) => [`50000000000000000${index}`, typeof name === "string" ? { id: `50000000000000000${index}`, name, managed: false } : name])) },
});
// The time zones a list of clocks saves: ["Europe/Berlin"].
const zoneNames = (clocks) => clocks.map((clock) => clock.zone);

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

  it("reads today's date in each time zone once", () => {
    const today = dayReader(at("2026-03-15T03:00:00Z"));
    expect(today("Asia/Tokyo").key).toBe("2026-03-15");
    expect(today("America/Toronto").key).toBe("2026-03-14");
    expect(today("America/Toronto")).toBe(today("America/Toronto"));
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

describe("clocks", () => {
  const now = at("2026-12-31T03:52:00Z");

  it("knows the one clock most countries keep", () => {
    expect(zoneNames(countryClocks("DE", now))).toEqual(["Europe/Berlin"]);
    expect(zoneNames(countryClocks("JP", now))).toEqual(["Asia/Tokyo"]);
    expect(zoneNames(countryClocks("GB", now))).toEqual(["Europe/London"]);
    // Argentina has a dozen time zone names and one clock; India's is known by two names.
    expect(countryClocks("AR", now)).toHaveLength(1);
    expect(countryClocks("IN", now)).toHaveLength(1);
    expect(todayIn(countryClocks("IN", now)[0].zone, at("2026-03-14T18:30:00Z")).key).toBe("2026-03-15");
    // Kosovo isn't in the time zone data, and nobody lives on Bouvet Island.
    expect(zoneNames(countryClocks("XK", now))).toEqual(["Europe/Belgrade"]);
    expect(countryClocks("BV", now)).toEqual([]);
    expect(countryClocks("??", now)).toEqual([]);
  });

  it("lists the clocks of a country that keeps several, west to east, by a city people know", () => {
    const states = countryClocks("US", now);
    expect(zoneNames(states)).toEqual(expect.arrayContaining(["Pacific/Honolulu", "America/Los_Angeles", "America/Denver", "America/Phoenix", "America/Chicago", "America/New_York"]));
    expect(zoneNames(states).indexOf("America/Los_Angeles")).toBeLessThan(zoneNames(states).indexOf("America/New_York"));
    expect(states.find((clock) => clock.zone === "America/New_York").cities).toEqual(["New York"]);
    expect(zoneNames(countryClocks("RU", now))).toEqual(expect.arrayContaining(["Europe/Kaliningrad", "Europe/Moscow", "Asia/Vladivostok"]));
    for (const code of ["US", "CA", "RU", "AU", "BR", "MX", "ID"]) {
      const clocks = countryClocks(code, now);
      expect(clocks.length).toBeGreaterThan(1);
      expect(clocks.length).toBeLessThanOrEqual(25);
      expect(clocks.every((clock) => isValidTimeZone(clock.zone))).toBe(true);
    }
  });

  it("offers the clocks most people live by in three lists that fit a menu", () => {
    const world = worldClocks(now);
    expect(Object.keys(world)).toEqual(WORLD_REGIONS);
    for (const region of WORLD_REGIONS) {
      expect(world[region].length).toBeGreaterThan(5);
      expect(world[region].length).toBeLessThanOrEqual(25);
      expect(new Set(zoneNames(world[region])).size).toBe(world[region].length);
      expect(world[region].every((clock) => isValidTimeZone(clock.zone) && clock.cities.length >= 1 && clock.cities.length <= 3)).toBe(true);
    }
    expect(zoneNames(world.americas)).toEqual(expect.arrayContaining(["America/Los_Angeles", "America/Chicago", "America/New_York", "America/Sao_Paulo"]));
    expect(zoneNames(world.europeAfrica)).toEqual(expect.arrayContaining(["Europe/London", "Europe/Berlin", "Africa/Lagos"]));
    expect(zoneNames(world.asiaPacific)).toEqual(expect.arrayContaining(["Asia/Dubai", "Asia/Tokyo", "Australia/Sydney"]));
    // Cities on the same clock share one choice.
    expect(world.europeAfrica.find((clock) => clock.zone === "Europe/Berlin").cities).toEqual(["Berlin", "Paris", "Madrid"]);
  });

  it("writes a clock as a menu choice, with the time it shows now first", () => {
    const [berlin] = countryClocks("DE", now);
    expect(clockChoice(berlin, { language: "en", now })).toEqual({ label: "Thu 4:52 AM · Berlin", description: "Central European Time · UTC+01:00", value: "Europe/Berlin" });
    expect(clockChoice(berlin, { language: "de", now }).label).toBe(`${localTime("Europe/Berlin", now, "de")} · Berlin`);
    for (const region of WORLD_REGIONS) {
      for (const clock of worldClocks(now)[region]) {
        const choice = clockChoice(clock, { language: "ar", now });
        expect(choice.label.length).toBeLessThanOrEqual(100);
        expect(choice.description.length).toBeLessThanOrEqual(100);
      }
    }
  });
});

describe("a member's birthday time zone", () => {
  const now = at("2026-12-31T03:52:00Z");
  const read = (member, zones = {}) => readBirthdayZone({ timeZones: zonesOf(zones), userId: ALICE, member, serverTimezone: "America/Toronto", now });

  it("finds the country roles a member holds", () => {
    const bot = { id: "1", name: "Germany", managed: true };
    expect(countryRolesOf(memberWith("Moderator", "  germany ", "Europe", bot)).map(({ role, country }) => [role.name, country.code])).toEqual([["  germany ", "DE"]]);
    expect(countryRolesOf(memberWith("Deutschland"))).toEqual([]);
    expect(countryRolesOf(null)).toEqual([]);
  });

  it("is the one they saved, before anything else", () => {
    expect(read(memberWith("Germany"), { [ALICE]: "Asia/Tokyo" })).toEqual({ zone: "Asia/Tokyo", source: ZoneSource.OWN });
  });

  it("is their country role's when that country keeps one clock", () => {
    expect(read(memberWith("Member", "Germany"))).toMatchObject({ zone: "Europe/Berlin", source: ZoneSource.COUNTRY, role: { name: "Germany" }, country: { code: "DE" } });
    expect(read(memberWith("Japan")).zone).toBe("Asia/Tokyo");
    // The same country twice is still one country.
    expect(read(memberWith("Germany", "GERMANY")).zone).toBe("Europe/Berlin");
  });

  it("is the server's when the role can't say: several clocks, two countries, or no country role", () => {
    const states = read(memberWith("United States"));
    expect(states).toMatchObject({ zone: "America/Toronto", source: ZoneSource.SERVER, country: { code: "US" } });
    expect(zoneNames(states.clocks)).toContain("America/Chicago");
    expect(read(memberWith("Germany", "Japan"))).toEqual({ zone: "America/Toronto", source: ZoneSource.SERVER });
    expect(read(memberWith("Europe"))).toEqual({ zone: "America/Toronto", source: ZoneSource.SERVER });
    expect(read(null)).toEqual({ zone: "America/Toronto", source: ZoneSource.SERVER });
  });

  it("asks Discord once for members it hasn't seen, and leaves out the ones with a saved time zone", async () => {
    const { guild, addRole } = fakeGuild([ALICE, BOB], { known: false });
    addRole(ALICE, "Germany");
    let moment = now;
    const zones = createBirthdayZones({ timeZones: zonesOf({ [BOB]: "Asia/Tokyo" }), now: () => moment });
    const gone = "300000000000000009";
    expect(zones.read(guild, ALICE, "UTC").zone).toBe("UTC");

    expect(await zones.load(guild, [ALICE, BOB, gone, ALICE])).toEqual(new Set());
    expect(guild.members.fetch).toHaveBeenCalledTimes(1);
    expect(guild.members.fetch).toHaveBeenCalledWith({ user: [ALICE, gone], time: 10_000 });
    expect(zones.read(guild, ALICE, "UTC")).toMatchObject({ zone: "Europe/Berlin", source: ZoneSource.COUNTRY });
    expect(zones.read(guild, BOB, "UTC").zone).toBe("Asia/Tokyo");
    expect(zones.hasLeft(guild, gone)).toBe(true);
    expect(zones.hasLeft(guild, ALICE)).toBe(false);

    // Everyone is known now, and the member who left isn't asked about for half an hour.
    await zones.load(guild, [ALICE, BOB, gone]);
    expect(guild.members.fetch).toHaveBeenCalledTimes(1);
    moment += 30 * 60 * 1000;
    expect(zones.hasLeft(guild, gone)).toBe(false);
    await zones.load(guild, [gone]);
    expect(guild.members.fetch).toHaveBeenCalledTimes(2);
  });

  it("asks for 100 members at a time, and says who Discord didn't answer for", async () => {
    const ids = Array.from({ length: 150 }, (_, index) => `4000000000000000${String(index).padStart(3, "0")}`);
    const { guild } = fakeGuild(ids, { known: false });
    guild.members.fetch.mockRejectedValueOnce(new Error("Members didn't arrive in time."));
    const zones = createBirthdayZones({ now: () => now });
    const unanswered = await zones.load(guild, ids);
    expect(guild.members.fetch.mock.calls.map(([asked]) => asked.user.length)).toEqual([100, 50]);
    expect(unanswered).toEqual(new Set(ids.slice(0, 100)));
    expect(zones.hasLeft(guild, ids[0])).toBe(false);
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

// A server as the bot sees it. Members are known to the bot unless `known`
// is false: then Discord has to be asked for them first, as for members who
// haven't done anything since the bot started. `addRole(userId, "Germany")`
// gives a member one more role, such as a country role.
function fakeGuild(memberIds, { known = true } = {}) {
  const send = vi.fn(async () => {});
  // The birthday role as Discord describes it: `editable` is whether the bot can give it.
  const role = { id: ROLE_ID, name: "Birthday", editable: true, managed: false };
  const roles = new Map([[ROLE_ID, role]]);
  const members = new Map(
    memberIds.map((id) => {
      const held = new Set();
      const member = {
        id,
        held,
        roles: {
          cache: { has: (roleId) => held.has(roleId), values: () => [...held].map((roleId) => roles.get(roleId)).filter(Boolean) },
          add: vi.fn(async (roleId) => held.add(roleId)),
          remove: vi.fn(async (roleId) => held.delete(roleId)),
        },
      };
      return [id, member];
    }),
  );
  const cache = new Map(known ? members : []);
  // One member by ID, or `{ user: [ids] }` for several at once: the ones still in the server.
  const fetch = vi.fn(async (asked) => {
    const found = new Map([asked.user ?? asked].flat().filter((id) => members.has(id)).map((id) => [id, members.get(id)]));
    for (const [id, member] of found) {
      cache.set(id, member);
    }
    if (typeof asked === "string") {
      return found.get(asked) ?? Promise.reject(new Error("Unknown Member"));
    }
    return found;
  });
  const addRole = (userId, name, { managed = false } = {}) => {
    const added = { id: `60000000000000${String(roles.size).padStart(4, "0")}`, name, editable: true, managed };
    roles.set(added.id, added);
    members.get(userId).held.add(added.id);
    return added;
  };
  const guild = {
    id: GUILD_ID,
    name: "Rumbleverse",
    preferredLocale: "en-US",
    channels: { cache: new Map([[CHANNEL_ID, { id: CHANNEL_ID, isTextBased: () => true, send }]]) },
    roles: { cache: roles },
    members: { cache, fetch },
  };
  return { guild, members, send, role, addRole };
}

function setup({ settings = { channelId: CHANNEL_ID, roleId: ROLE_ID, message: null, timezone: "UTC" }, memberIds = [ALICE, BOB], known = true, zones = {}, timeZones = zonesOf(zones) } = {}) {
  const guildSettings = new GuildSettings();
  if (settings) {
    guildSettings.set(GUILD_ID, Setting.BIRTHDAYS, settings);
  }
  const store = new BirthdayStore();
  const { guild, members, send, role, addRole } = fakeGuild(memberIds, { known });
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
  return { guildSettings, store, guild, members, send, role, addRole, birthdays, zones, hasRole, sweepAt, setNow: (iso) => (now = at(iso)) };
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

  it("starts a member's birthday at midnight where their country role says, and ends it there", async () => {
    // The server runs on UTC. Alice holds the Germany role (1 hour ahead in March), Bob holds none.
    const { store, send, hasRole, sweepAt, addRole } = setup();
    addRole(ALICE, "Germany");
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 3, day: 15 });

    await sweepAt("2026-03-14T22:59:00Z");
    expect(hasRole(ALICE)).toBe(false);
    await sweepAt("2026-03-14T23:01:00Z");
    expect(hasRole(ALICE)).toBe(true);
    expect(hasRole(BOB)).toBe(false);
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ allowedMentions: { users: [ALICE] } }));
    await sweepAt("2026-03-15T00:01:00Z");
    expect(hasRole(BOB)).toBe(true);

    await sweepAt("2026-03-15T22:59:00Z");
    expect(hasRole(ALICE)).toBe(true);
    await sweepAt("2026-03-15T23:01:00Z");
    expect(hasRole(ALICE)).toBe(false);
    expect(hasRole(BOB)).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("puts a saved time zone before the country role, and keeps the server's for a country with several clocks", async () => {
    // Alice holds the Germany role but saved Tokyo. Bob holds the United States role.
    const { store, hasRole, sweepAt, addRole } = setup({ zones: { [ALICE]: "Asia/Tokyo" } });
    addRole(ALICE, "Germany");
    addRole(BOB, "United States");
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 3, day: 15 });

    await sweepAt("2026-03-14T15:01:00Z");
    expect(hasRole(ALICE)).toBe(true);
    await sweepAt("2026-03-14T23:59:00Z");
    expect(hasRole(BOB)).toBe(false);
    await sweepAt("2026-03-15T00:01:00Z");
    expect(hasRole(BOB)).toBe(true);
  });

  it("reads the country role of a member the bot hasn't seen since it started", async () => {
    const { store, guild, hasRole, sweepAt, addRole } = setup({ known: false });
    addRole(ALICE, "Japan");
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });

    // The 15th is a day somewhere from 10:00 UTC on the 14th: that is when Discord is asked, once.
    await sweepAt("2026-03-14T09:59:00Z");
    expect(guild.members.fetch).not.toHaveBeenCalled();
    await sweepAt("2026-03-14T10:01:00Z");
    await sweepAt("2026-03-14T10:06:00Z");
    expect(guild.members.fetch).toHaveBeenCalledTimes(1);
    expect(guild.members.fetch).toHaveBeenCalledWith({ user: [ALICE], time: 10_000 });
    expect(hasRole(ALICE)).toBe(false);

    // Midnight in Tokyo.
    await sweepAt("2026-03-14T15:01:00Z");
    expect(hasRole(ALICE)).toBe(true);
    expect(guild.members.fetch.mock.calls.filter(([asked]) => typeof asked !== "string")).toHaveLength(1);
  });

  it("follows the country role when it changes, without greeting twice or taking the role early", async () => {
    const { store, members, send, hasRole, sweepAt, addRole } = setup();
    const germany = addRole(ALICE, "Germany");
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    await sweepAt("2026-03-14T23:01:00Z");
    expect(hasRole(ALICE)).toBe(true);

    // Staff change her country to Chile, where it is still the 14th.
    members.get(ALICE).held.delete(germany.id);
    addRole(ALICE, "Chile");
    await sweepAt("2026-03-14T23:06:00Z");
    expect(hasRole(ALICE)).toBe(true);
    await sweepAt("2026-03-15T23:30:00Z");
    expect(hasRole(ALICE)).toBe(true);
    // The 15th ends in Chile at 03:00 UTC.
    await sweepAt("2026-03-16T03:01:00Z");
    expect(hasRole(ALICE)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("waits for the next check when Discord doesn't say what roles a member holds", async () => {
    const { store, guild, send, hasRole, sweepAt, addRole } = setup({ known: false });
    addRole(ALICE, "Germany");
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    // Past midnight on the server, an hour past it in Germany, and Discord doesn't answer.
    guild.members.fetch.mockRejectedValueOnce(new Error("Members didn't arrive in time."));
    await sweepAt("2026-03-15T00:01:00Z");
    expect(send).not.toHaveBeenCalled();
    expect(hasRole(ALICE)).toBe(false);
    expect(store.get(GUILD_ID, ALICE).celebratedOn).toBeNull();

    await sweepAt("2026-03-15T00:06:00Z");
    expect(send).toHaveBeenCalledTimes(1);
    expect(hasRole(ALICE)).toBe(true);
  });

  it("does nothing when birthdays are off", async () => {
    const { store, send, birthdays } = setup({ settings: null });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    await birthdays.sweep();
    expect(send).not.toHaveBeenCalled();
  });
});

describe("/birthday", () => {
  // `roles` are the names of the roles the member holds (a country role, say).
  // `server` is a fakeGuild() whose members /birthday upcoming reads.
  function interactionFor({ subcommand, options = {}, manage = false, me = true, botCanPost = true, roles = [], server = fakeGuild([]) }) {
    const granted = new PermissionsBitField(manage ? [PermissionFlagsBits.ManageGuild] : []);
    const bot = { id: "bot", roles: { highest: { position: 10 } } };
    return {
      guildId: GUILD_ID,
      guild: { id: GUILD_ID, ownerId: "owner", members: { me: me ? bot : null, cache: server.guild.members.cache, fetch: server.guild.members.fetch } },
      member: { id: ALICE, roles: { highest: { position: 20 }, cache: memberWith(...roles).roles.cache } },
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

  // The menus under a reply: [{ id, placeholder, zones }].
  const menusOf = (interaction) =>
    interaction.reply.mock.calls[0][0].components.map((row) => {
      const menu = row.toJSON().components[0];
      return { id: menu.custom_id, placeholder: menu.placeholder, zones: menu.options.map((option) => option.value) };
    });
  const SAVED = "🎂 Saved: March 15. The server will celebrate you that day.";
  const PICK_NOTE =
    "Your day starts at midnight in the server's time zone (America/Toronto). To start it at your own midnight, pick the time it is for you now below. Other members can then see your local time with `/time show`.";
  function birthdaysOn({ timeZones = zonesOf(), store = new BirthdayStore(), now } = {}) {
    const guildSettings = new GuildSettings();
    guildSettings.set(GUILD_ID, Setting.BIRTHDAYS, { channelId: CHANNEL_ID, roleId: ROLE_ID, message: null, timezone: "America/Toronto" });
    return { timeZones, store, command: createBirthdayCommand({ guildSettings, store, timeZones, ...(now ? { now } : {}) }) };
  }

  it("says whose midnight the birthday starts at when it is saved", async () => {
    const { command, timeZones } = birthdaysOn();

    // No saved time zone and no country role: the server's, and menus to pick their own.
    const first = interactionFor({ subcommand: "set", options: { month: 3, day: 15 } });
    expect((await command.execute(first)).key).toBe("birthdaySaved");
    expect(first.reply.mock.calls[0][0].content).toBe(`${SAVED}\n${PICK_NOTE}`);
    expect(menusOf(first).map(({ id, placeholder }) => [id, placeholder])).toEqual([
      ["birthday-zone:americas", "Your time now: the Americas"],
      ["birthday-zone:europeAfrica", "Your time now: Europe and Africa"],
      ["birthday-zone:asiaPacific", "Your time now: Asia and the Pacific"],
    ]);
    expect(menusOf(first)[0].zones).toContain("America/New_York");
    expect(menusOf(first)[2].zones).toContain("Asia/Tokyo");

    timeZones.set(ALICE, "Europe/Berlin");
    const second = interactionFor({ subcommand: "set", options: { month: 3, day: 15 }, roles: ["Japan"] });
    await command.execute(second);
    expect(second.reply.mock.calls[0][0].content).toBe(`${SAVED}\nYour day starts at midnight in your time zone (Europe/Berlin).`);
    expect(second.reply.mock.calls[0][0].components).toEqual([]);
  });

  it("reads the time zone from a country role when that country keeps one clock", async () => {
    const { command, timeZones } = birthdaysOn();
    const interaction = interactionFor({ subcommand: "set", options: { month: 3, day: 15 }, roles: ["Member", "Germany"] });
    await command.execute(interaction);
    const reply = interaction.reply.mock.calls[0][0];
    expect(reply.content).toBe(
      `${SAVED}\nYour day starts at midnight in Europe/Berlin, the time zone of your <@&500000000000000001> role. To use another, save it with \`/time set\`.`,
    );
    expect(reply.components).toEqual([]);
    expect(reply.allowedMentions).toEqual({ parse: [] });
    // Nothing was saved for them: it is read from the role each time.
    expect(timeZones.get(ALICE)).toBeNull();
  });

  it("offers one menu with the country's clocks when the country keeps several", async () => {
    const { command } = birthdaysOn();
    const interaction = interactionFor({ subcommand: "set", options: { month: 3, day: 15 }, roles: ["United States"] });
    await command.execute(interaction);
    expect(interaction.reply.mock.calls[0][0].content).toBe(`${SAVED}\n${PICK_NOTE}`);
    const menus = menusOf(interaction);
    expect(menus).toHaveLength(1);
    expect(menus[0]).toMatchObject({ id: "birthday-zone:country", placeholder: "Your time now in United States" });
    expect(menus[0].zones).toEqual(expect.arrayContaining(["America/Los_Angeles", "America/Chicago", "America/New_York"]));
    expect(menus[0].zones).not.toContain("Europe/Berlin");
  });

  it("saves the time zone a member picks from a menu, and says so where the menus were", async () => {
    const timeZones = new TimeZoneStore();
    const { command } = birthdaysOn({ timeZones, now: () => at("2026-12-31T03:52:00Z") });
    const menu = command.componentPrefixes[ZONE_MENU_PREFIX];
    const pick = (zone) => ({
      customId: "birthday-zone:americas",
      user: { id: ALICE },
      locale: "en-US",
      values: [zone],
      message: { content: `${SAVED}\n${PICK_NOTE}` },
      reply: vi.fn(async () => {}),
      update: vi.fn(async () => {}),
    });

    const picked = pick("America/Chicago");
    expect(await menu.handle(picked)).toMatchObject({ status: Status.SUCCESS, key: "birthdayZonePicked", values: { zone: "America/Chicago" } });
    expect(timeZones.get(ALICE)).toBe("America/Chicago");
    expect(picked.update).toHaveBeenCalledWith({
      content: `${SAVED}\n🕒 Your time zone is saved: **America/Chicago** (UTC-06:00). Your day starts at midnight there. \`/time clear\` forgets it.`,
      components: [],
      allowedMentions: { parse: [] },
    });

    // Asking again shows it as their own, with nothing left to pick.
    const again = interactionFor({ subcommand: "set", options: { month: 3, day: 15 } });
    await command.execute(again);
    expect(again.reply.mock.calls[0][0].content).toBe(`${SAVED}\nYour day starts at midnight in your time zone (America/Chicago).`);

    const bad = pick("Mars/Olympus");
    expect(await menu.handle(bad)).toMatchObject({ status: Status.REFUSED, key: "timeBadZone" });
    expect(bad.update).not.toHaveBeenCalled();
    expect(timeZones.get(ALICE)).toBe("America/Chicago");
  });

  it("shows a member their own birthday with its time zone, and others' without", async () => {
    const { command, store } = birthdaysOn();
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 4, day: 1 });

    const mine = interactionFor({ subcommand: "show" });
    await command.execute(mine);
    expect(mine.reply.mock.calls[0][0].content).toBe(`<@${ALICE}>'s birthday is March 15.\n${PICK_NOTE}`);
    expect(menusOf(mine)).toHaveLength(3);

    const theirs = interactionFor({ subcommand: "show", options: { user: { id: BOB } } });
    await command.execute(theirs);
    expect(theirs.reply.mock.calls[0][0].content).toBe(`<@${BOB}>'s birthday is April 1.`);
    expect(theirs.reply.mock.calls[0][0].components).toEqual([]);

    // Nothing to pick while birthdays are off: no day starts anywhere yet.
    const off = createBirthdayCommand({ guildSettings: new GuildSettings(), store });
    const quiet = interactionFor({ subcommand: "show" });
    await off.execute(quiet);
    expect(quiet.reply.mock.calls[0][0]).toMatchObject({ content: `<@${ALICE}>'s birthday is March 15.`, components: [] });
  });

  it("offers no menus once the time zone is known", () => {
    expect(zoneMenuRows({ zone: "Europe/Berlin", source: ZoneSource.OWN })).toEqual([]);
    expect(zoneMenuRows({ zone: "Europe/Berlin", source: ZoneSource.COUNTRY })).toEqual([]);
    expect(zoneMenuRows(undefined)).toEqual([]);
  });

  it("lists upcoming birthdays by country role too, asking Discord for members it hasn't seen", async () => {
    // The server follows Toronto. Alice holds the Germany role (her 15th starts 5 hours before Toronto's),
    // Bob the United States role, which can't say which clock: he stays on the server's.
    const server = fakeGuild([ALICE, BOB], { known: false });
    server.addRole(ALICE, "Germany");
    server.addRole(BOB, "United States");
    const { command, store } = birthdaysOn({ now: () => at("2026-03-10T12:00:00Z") });
    store.set({ guildId: GUILD_ID, userId: BOB, month: 3, day: 15 });
    store.set({ guildId: GUILD_ID, userId: ALICE, month: 3, day: 15 });
    const gone = "300000000000000009";
    store.set({ guildId: GUILD_ID, userId: gone, month: 3, day: 16 });

    const interaction = interactionFor({ subcommand: "upcoming", server });
    await command.execute(interaction);
    expect(server.guild.members.fetch).toHaveBeenCalledTimes(1);
    expect(server.guild.members.fetch.mock.calls[0][0].user.sort()).toEqual([ALICE, BOB, gone].sort());
    expect(interaction.reply.mock.calls[0][0].content).toBe(
      [
        "**Upcoming birthdays**",
        `• March 15: <@${ALICE}> ${starts("2026-03-14T23:00:00Z")}`,
        `• March 15: <@${BOB}> ${starts("2026-03-15T04:00:00Z")}`,
        `• March 16: <@${gone}> ${starts("2026-03-16T04:00:00Z")}`,
        TIMES_NOTE,
      ].join("\n"),
    );

    // The next look asks Discord nothing: the members are known, and the one who left was just asked about.
    await command.execute(interactionFor({ subcommand: "upcoming", server }));
    expect(server.guild.members.fetch).toHaveBeenCalledTimes(1);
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
