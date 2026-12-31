// Birthdays: members save their birthday with /birthday (month and day, no
// year). When their day starts, the bot posts a greeting in the birthday
// channel and gives the birthday role until their day ends. Discord has no
// birthday feature.
//
// A member's day is read in their own time zone, so the role arrives at their
// midnight and not the server's: the one they saved, else the one their
// country role gives, else the server's (birthdayZones.js).
//
// The greeting is posted once a day. The role doesn't depend on it: whoever
// is having their birthday right now and wasn't given the role for that day
// gets it at the next check, also when the role was picked, fixed or their
// time zone saved later in the day.
//
// Settings (Setting.BIRTHDAYS): { channelId, roleId, message, timezone }. It's
// on when a channel or a role is set. Members born on 29 February are
// celebrated on the 28th in other years.

import { notice } from "../messages/notices.js";
import { PermissionFlagsBits } from "discord.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { Setting } from "../settings/guildSettings.js";
import { fillVariables } from "../dashboard/public/variables.js";
import { reportIfMissing } from "../permissions/botAccess.js";
import { servedGuilds } from "../guilds/guildScope.js";
import { isValidTimeZone, noTimeZones } from "../members/timeZones.js";
import { zonedToUtc } from "../utils/timestamps.js";
import { createBirthdayZones } from "./birthdayZones.js";

// Still exported from here for the features that read it from birthdays.
export { isValidTimeZone };

export const MAX_BIRTHDAY_MESSAGE_LENGTH = 1000;
export const DEFAULT_TIMEZONE = "UTC";
// How often the bot checks for a new day.
const CHECK_EVERY_MS = 5 * 60 * 1000;
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const HOUR_MS = 60 * 60 * 1000;
const QUARTER_HOUR_MS = 15 * 60 * 1000;
// How long to wait before trying again for a member Discord wouldn't give the
// role to (or who couldn't be found), so a lasting problem costs two requests
// an hour and not one at every check.
const RETRY_AFTER_MS = 30 * 60 * 1000;
// Clocks run from 12 hours behind UTC to 14 hours ahead, so the UTC date at
// these three moments covers every date that is "today" somewhere.
const WORLD_CLOCK_OFFSETS_MS = [-12 * HOUR_MS, 0, 14 * HOUR_MS];

// Whether a month and day exist in some year (29 February counts).
export const isValidDate = (month, day) =>
  Number.isInteger(month) && Number.isInteger(day) && month >= 1 && month <= 12 && day >= 1 && day <= DAYS_IN_MONTH[month - 1];

// The saved settings with defaults, or undefined when birthdays are off.
export function birthdaySettings(guildSettings, guildId) {
  const saved = guildSettings.get(guildId, Setting.BIRTHDAYS);
  if (!saved || (!saved.channelId && !saved.roleId)) {
    return undefined;
  }
  return {
    channelId: saved.channelId ?? null,
    roleId: saved.roleId ?? null,
    message: typeof saved.message === "string" && saved.message.trim() ? saved.message : null,
    timezone: isValidTimeZone(saved.timezone) ? saved.timezone : DEFAULT_TIMEZONE,
  };
}

// "2026-10-16" for a date. Keys sort the way the dates do.
const dateKey = ({ year, month, day }) => `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

// Today's date in a time zone: { year, month, day, key: "2026-10-16" }.
export function todayIn(timezone, now = Date.now()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "numeric", day: "numeric" })
      .formatToParts(new Date(now))
      .map((part) => [part.type, part.value]),
  );
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  return { year, month, day, key: dateKey({ year, month, day }) };
}

// Reads today's date in any time zone at one moment, working each zone out
// only once: `const today = dayReader(now); today("Europe/Berlin")`.
export function dayReader(now = Date.now()) {
  const days = new Map();
  return (timezone) => {
    let today = days.get(timezone);
    if (!today) {
      today = todayIn(timezone, now);
      days.set(timezone, today);
    }
    return today;
  };
}

const isLeapYear = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

// The [month, day] pairs celebrated today: 29 February moves to the 28th in other years.
export function datesCelebrated({ year, month, day }) {
  const dates = [[month, day]];
  if (month === 2 && day === 28 && !isLeapYear(year)) {
    dates.push([2, 29]);
  }
  return dates;
}

// Whether `today` (from todayIn) is the day a saved birthday is celebrated.
export const isBirthdayOn = (birthday, today) => datesCelebrated(today).some(([month, day]) => month === birthday.month && day === birthday.day);

// Every [month, day] that is being celebrated somewhere in the world right
// now, so the check only reads the birthdays that can be due.
export function datesCelebratedAnywhere(now = Date.now()) {
  const dates = new Map();
  for (const offset of WORLD_CLOCK_OFFSETS_MS) {
    for (const [month, day] of datesCelebrated(todayIn("UTC", now + offset))) {
      dates.set(`${month}-${day}`, [month, day]);
    }
  }
  return [...dates.values()];
}

// The date a birthday is next celebrated, today included: { year, month, day }.
// 29 February is the 28th in a year without one.
export function nextBirthdayDate(birthday, today) {
  const start = Date.UTC(today.year, today.month - 1, today.day);
  for (const year of [today.year, today.year + 1]) {
    const day = birthday.month === 2 && birthday.day === 29 && !isLeapYear(year) ? 28 : birthday.day;
    if (Date.UTC(year, birthday.month - 1, day) >= start) {
      return { year, month: birthday.month, day };
    }
  }
  return { year: today.year + 1, month: birthday.month, day: birthday.day };
}

// Days from today until the next birthday (0 = today), for sorting what's coming up.
export function daysUntil(birthday, today) {
  const next = nextBirthdayDate(birthday, today);
  return Math.round((Date.UTC(next.year, next.month - 1, next.day) - Date.UTC(today.year, today.month - 1, today.day)) / 86_400_000);
}

// The first moment (in ms) of a date in a time zone. That is midnight, except
// where the clocks jump over midnight that day: there the date starts at the
// jump. Midnight read as a clock time can land on the wrong side of such a
// jump, so the answer is walked to the edge of the date.
export function startOfDay(date, timezone) {
  const key = dateKey(date);
  let start = zonedToUtc(date, timezone);
  for (let step = 0; step < 12 && todayIn(timezone, start).key < key; step += 1) {
    start += QUARTER_HOUR_MS;
  }
  for (let step = 0; step < 12 && todayIn(timezone, start - QUARTER_HOUR_MS).key >= key; step += 1) {
    start -= QUARTER_HOUR_MS;
  }
  return start;
}

// The moment (in ms) a birthday next starts, or started today, where its
// member is: when the greeting and the role arrive.
export const birthdayStart = (birthday, timezone, today = todayIn(timezone)) => startOfDay(nextBirthdayDate(birthday, today), timezone);

// "15 March" in the reader's language.
export const formatBirthday = (language, { month, day }) =>
  new Intl.DateTimeFormat(language, { month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(2000, month - 1, day)));

// "<@1>, <@2> and <@3>" in the server's language.
const mentionList = (language, userIds) =>
  new Intl.ListFormat(language, { style: "long", type: "conjunction" }).format(userIds.map((id) => `<@${id}>`));

// Options: client, guildSettings, store (BirthdayStore), timeZones (TimeZoneStore),
// zones (birthdayZones.js; made from timeZones when left out), logger, forcedLanguage, now
export function createBirthdays({
  client,
  guildSettings,
  store,
  timeZones = noTimeZones,
  logger,
  forcedLanguage,
  intervalMs = CHECK_EVERY_MS,
  now = Date.now,
  zones = createBirthdayZones({ timeZones, now }),
}) {
  let timer;
  let running = false;
  // "guildId:userId" -> when the role may be tried again after it failed.
  const retryAt = new Map();

  const fetchMember = (guild, userId) => guild.members.fetch(userId).catch(() => null);

  // Whether the bot can give the role right now: it exists and sits below the
  // bot's highest role, with Manage Roles. Asked before every try, so a role
  // it can't give costs no request.
  const canGive = (guild, roleId) => Boolean(guild.roles?.cache.get(roleId)?.editable);

  function reportRoleProblem(guild, error = undefined) {
    logger.warn("Couldn't give the birthday role; check it's below the bot's role", { guildId: guild.id, error });
    reportIfMissing(guild, { feature: "birthdays", permissions: [PermissionFlagsBits.ManageRoles], logger });
  }

  // `todayFor(userId)` is today's date where that member is. `unread` are the
  // members whose time zone couldn't be read this time: they wait for the next check.
  async function takeBackRoles(guild, config, todayFor, unread) {
    for (const birthday of store.withRole(guild.id)) {
      if (unread.has(birthday.userId)) {
        continue;
      }
      // Kept until their own day is over. Comparing the dates (not just
      // "another day") keeps the role when they move to a time zone where
      // their birthday hasn't started yet.
      if (todayFor(birthday.userId).key <= birthday.roleGivenOn) {
        continue;
      }
      store.markRole(guild.id, birthday.userId, null);
      if (!config.roleId) {
        continue;
      }
      const member = await fetchMember(guild, birthday.userId);
      if (member?.roles.cache.has(config.roleId)) {
        await member.roles.remove(config.roleId, "Their birthday is over").catch((error) =>
          logger.warn("Couldn't take back the birthday role", { guildId: guild.id, error }),
        );
      }
    }
  }

  // `dates` are the [month, day] pairs celebrated somewhere right now. A
  // birthday is on once that date has started where its member is. Two things
  // can then be owed, each once for that day: the greeting and the role.
  async function celebrate(guild, config, todayFor, dates, moment, unread) {
    const roleReady = Boolean(config.roleId) && canGive(guild, config.roleId);
    const having = dates
      .flatMap(([month, day]) => store.on(guild.id, month, day))
      .filter((birthday) => !unread.has(birthday.userId))
      .map((birthday) => ({ birthday, today: todayFor(birthday.userId) }))
      .filter(({ birthday, today }) => isBirthdayOn(birthday, today));
    const celebrated = [];
    let roleProblemSaid = false;
    for (const { birthday, today } of having) {
      const retryKey = `${guild.id}:${birthday.userId}`;
      const greet = birthday.celebratedOn !== today.key;
      const roleOwed = Boolean(config.roleId) && birthday.roleGivenOn !== today.key;
      const giveRole = roleOwed && roleReady && !(retryAt.get(retryKey) > moment);
      if (!greet && !giveRole) {
        continue;
      }
      if (greet) {
        // Marked first, so a crash can't announce it twice.
        store.markCelebrated(guild.id, birthday.userId, today.key);
      }
      // Not asked for again when Discord just said they left the server.
      const member = zones.hasLeft(guild, birthday.userId) ? null : await fetchMember(guild, birthday.userId);
      if (!member) {
        retryAt.set(retryKey, moment + RETRY_AFTER_MS);
        continue;
      }
      if (greet) {
        celebrated.push(member.id);
      }
      if (giveRole) {
        try {
          if (!member.roles.cache.has(config.roleId)) {
            await member.roles.add(config.roleId, "Happy birthday!");
          }
          store.markRole(guild.id, member.id, today.key);
          retryAt.delete(retryKey);
        } catch (error) {
          retryAt.set(retryKey, moment + RETRY_AFTER_MS);
          reportRoleProblem(guild, error);
        }
      } else if (greet && roleOwed && !roleReady && !roleProblemSaid) {
        // Said once per check, when the greeting goes out. The role follows by itself once it can be given.
        roleProblemSaid = true;
        reportRoleProblem(guild);
      }
    }
    if (celebrated.length === 0 || !config.channelId) {
      return;
    }
    const channel = guild.channels.cache.get(config.channelId);
    if (!channel?.isTextBased?.()) {
      return;
    }
    const language = pickLanguage(guild.preferredLocale, forcedLanguage);
    const template = config.message ?? translate(language, "birthdayDefaultMessage");
    const content = fillVariables(template, "birthday", { user: mentionList(language, celebrated), server: guild.name }).slice(0, 2000);
    await channel.send(notice(content, { users: celebrated })).catch((error) => {
      logger.warn("Couldn't post the birthday message; check the bot's permissions in that channel", { guildId: guild.id, error });
      reportIfMissing(guild, { feature: "birthdays", permissions: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages], channel, logger });
    });
  }

  // Checks every server for members whose day started or ended. Never runs twice at once.
  async function sweep() {
    if (running) {
      return;
    }
    running = true;
    try {
      const moment = now();
      const today = dayReader(moment);
      const dates = datesCelebratedAnywhere(moment);
      for (const [key, time] of retryAt) {
        if (time <= moment) {
          retryAt.delete(key);
        }
      }
      for (const guild of servedGuilds(client)) {
        const config = birthdaySettings(guildSettings, guild.id);
        if (!config) {
          continue;
        }
        // A country role can say when a member's day starts, so the roles of
        // everyone this check can touch must be known first: whoever holds the
        // birthday role, and whoever's date is today somewhere.
        const touched = [...store.withRole(guild.id), ...dates.flatMap(([month, day]) => store.on(guild.id, month, day))].map((birthday) => birthday.userId);
        const unread = await zones.load(guild, touched).catch((error) => {
          logger.warn("Couldn't read members' roles for their birthday time zone", { guildId: guild.id, error });
          return new Set(touched);
        });
        const todayFor = (userId) => today(zones.read(guild, userId, config.timezone).zone);
        await takeBackRoles(guild, config, todayFor, unread).catch((error) => logger.error("Taking back birthday roles crashed", { guildId: guild.id, error }));
        await celebrate(guild, config, todayFor, dates, moment, unread).catch((error) => logger.error("Celebrating birthdays crashed", { guildId: guild.id, error }));
      }
    } finally {
      running = false;
    }
  }

  return {
    sweep,
    start() {
      if (timer) {
        return;
      }
      const run = () => sweep().catch((error) => logger.error("Checking birthdays crashed", { error }));
      run();
      timer = setInterval(run, intervalMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
