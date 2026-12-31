// Which time zone a member's birthday follows in a server. Discord tells bots
// nothing about where a member is, so it is the first of these that applies:
//
//   1. The one they saved: /time set, or the menu under /birthday set.
//   2. Their country role's, when that country keeps one clock (Germany,
//      Japan, India: most countries). Nothing is saved for this. It is read
//      from the roles the member holds each time, so it follows the role.
//   3. The server's birthday time zone.
//
// A member whose country keeps several clocks (the United States, Russia) is
// on the server's time zone until they pick theirs, and `clocks` lists the
// ones to offer them.

import { countryList, normalizeName } from "../countries/countries.js";
import { countryClocks } from "../members/timeZoneChoices.js";
import { noTimeZones } from "../members/timeZones.js";

export const ZoneSource = Object.freeze({
  OWN: "own",
  COUNTRY: "country",
  SERVER: "server",
});

// Discord answers for at most 100 members in one request.
const MEMBERS_PER_REQUEST = 100;
// How long the check waits for Discord to send the members it asked for.
const LOAD_TIME_MS = 10_000;
// A member Discord didn't find has left the server: not asked about again for this long.
const ASK_AGAIN_AFTER_MS = 30 * 60 * 1000;

// A country role is a role named after a country (roles/countryRoles.js).
const COUNTRY_BY_ROLE_NAME = new Map(countryList.countries.map((country) => [normalizeName(country.name), country]));

// The country roles a member holds: [{ role, country }]. Roles owned by an
// integration or a bot ("managed") never count.
export function countryRolesOf(member) {
  const held = [];
  for (const role of member?.roles?.cache?.values?.() ?? []) {
    const country = role.managed || typeof role.name !== "string" ? undefined : COUNTRY_BY_ROLE_NAME.get(normalizeName(role.name));
    if (country) {
      held.push({ role, country });
    }
  }
  return held;
}

// The time zone one member's birthday follows. `member` is the Discord member
// when their roles are known, and `serverTimezone` the server's birthday time zone.
//
// Returns { zone, source } and, when a country role was read, { role, country }.
// `clocks` is set when that country keeps several: the role can't say which.
// Two different country roles say nothing, so the server's time zone is kept.
export function readBirthdayZone({ timeZones = noTimeZones, userId, member = null, serverTimezone, now = Date.now() }) {
  const own = timeZones.get(userId);
  if (own) {
    return { zone: own, source: ZoneSource.OWN };
  }
  const held = countryRolesOf(member);
  if (held.length > 0 && held.every(({ country }) => country.code === held[0].country.code)) {
    const [{ role, country }] = held;
    const clocks = countryClocks(country.code, now);
    if (clocks.length === 1) {
      return { zone: clocks[0].zone, source: ZoneSource.COUNTRY, role, country };
    }
    if (clocks.length > 1) {
      return { zone: serverTimezone, source: ZoneSource.SERVER, role, country, clocks };
    }
  }
  return { zone: serverTimezone, source: ZoneSource.SERVER };
}

// The member as Discord last described them, when the bot has their roles.
const knownMember = (guild, userId) => {
  const member = guild?.members?.cache?.get(userId);
  return member && !member.partial ? member : null;
};

// Reads birthday time zones for a whole server, for the daily check and
// /birthday upcoming, which look at members who aren't talking to the bot.
//
// Options: timeZones (TimeZoneStore), now
export function createBirthdayZones({ timeZones = noTimeZones, now = Date.now } = {}) {
  // "guildId:userId" -> until when not to ask Discord about a member who left.
  const leftUntil = new Map();
  const keyOf = (guild, userId) => `${guild.id}:${userId}`;

  // Makes sure the bot knows the roles of these members, asking Discord for
  // the ones it hasn't seen (100 per request). Members with a saved time zone
  // are never asked about: their roles don't matter.
  //
  // Returns the IDs Discord didn't answer for. Their time zone isn't known
  // right now, so they are best left for the next check.
  async function load(guild, userIds, { timeMs = LOAD_TIME_MS } = {}) {
    const moment = now();
    for (const [key, until] of leftUntil) {
      if (until <= moment) {
        leftUntil.delete(key);
      }
    }
    const wanted = [...new Set(userIds)].filter((userId) => !timeZones.get(userId) && !knownMember(guild, userId) && !leftUntil.has(keyOf(guild, userId)));
    const unanswered = new Set();
    for (let index = 0; index < wanted.length; index += MEMBERS_PER_REQUEST) {
      const asked = wanted.slice(index, index + MEMBERS_PER_REQUEST);
      try {
        await guild.members.fetch({ user: asked, time: timeMs });
        for (const userId of asked) {
          if (!knownMember(guild, userId)) {
            leftUntil.set(keyOf(guild, userId), moment + ASK_AGAIN_AFTER_MS);
          }
        }
      } catch {
        for (const userId of asked) {
          unanswered.add(userId);
        }
      }
    }
    return unanswered;
  }

  // The time zone a member's birthday follows, from what the bot knows now
  // (see readBirthdayZone). Call load() first for members it may not have seen.
  const read = (guild, userId, serverTimezone) =>
    readBirthdayZone({ timeZones, userId, member: knownMember(guild, userId), serverTimezone, now: now() });

  // Whether Discord said, in the last half hour, that this member isn't in the server.
  const hasLeft = (guild, userId) => leftUntil.get(keyOf(guild, userId)) > now();

  return { load, read, hasLeft };
}
