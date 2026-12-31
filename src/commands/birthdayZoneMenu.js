// The menus under /birthday set and /birthday show, for a member whose time
// zone the bot can't tell (birthdays/birthdayZones.js): they pick the time it
// is for them right now, and that saves their time zone. One tap, nothing typed.
//
// With a country role for a country that keeps several clocks (the United
// States), one menu lists that country's. Without one, three menus list the
// clocks most people live by: the Americas, Europe and Africa, Asia and the Pacific.
//
// It saves the same time zone /time set saves: one per person, for every
// server, shown by /time show and /userinfo.

import { ActionRowBuilder, MessageFlags, StringSelectMenuBuilder } from "discord.js";
import { ZoneSource } from "../birthdays/birthdayZones.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { result, Status } from "../logs/actionLog.js";
import { replyText } from "../messages/replies.js";
import { clockChoice, WORLD_REGIONS, worldClocks, WorldRegion } from "../members/timeZoneChoices.js";
import { isValidTimeZone, localTime, noTimeZones, utcOffsetLabel } from "../members/timeZones.js";

// Menu IDs start with this, then say which list it is ("birthday-zone:americas"),
// since IDs must be unique within a message.
export const ZONE_MENU_PREFIX = "birthday-zone:";
const COUNTRY_MENU = "country";
const LOG_LABEL = "Birthday time zone menu";
// Discord shows at most 25 choices in a menu.
const MAX_CHOICES = 25;

// What each world list is called on its menu.
const REGION_KEYS = Object.freeze({
  [WorldRegion.AMERICAS]: "birthdayZoneMenuAmericas",
  [WorldRegion.EUROPE_AFRICA]: "birthdayZoneMenuEuropeAfrica",
  [WorldRegion.ASIA_PACIFIC]: "birthdayZoneMenuAsiaPacific",
});

function menuRow(id, placeholder, clocks, language, now) {
  return new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(ZONE_MENU_PREFIX + id)
      .setPlaceholder(placeholder.slice(0, 150))
      .addOptions(clocks.slice(0, MAX_CHOICES).map((clock) => clockChoice(clock, { language, now }))),
  );
}

// The menus to put under a reply. `reading` is what readBirthdayZone() said
// about the member: nothing is offered once their time zone is known.
export function zoneMenuRows(reading, { language = "en", now = Date.now() } = {}) {
  if (reading?.source !== ZoneSource.SERVER) {
    return [];
  }
  if (reading.clocks?.length > 1) {
    const placeholder = translate(language, "birthdayZoneMenuCountry", { country: reading.role?.name ?? reading.country.name });
    return [menuRow(COUNTRY_MENU, placeholder, reading.clocks, language, now)];
  }
  const world = worldClocks(now);
  return WORLD_REGIONS.filter((region) => world[region].length > 0).map((region) => menuRow(region, translate(language, REGION_KEYS[region]), world[region], language, now));
}

// Options: timeZones (TimeZoneStore), forcedLanguage, now
// Returns { componentPrefixes } for the command that shows the menus.
export function createBirthdayZoneMenu({ timeZones = noTimeZones, forcedLanguage, now = Date.now }) {
  // A member picked their clock: save it, and say so where the menus were.
  async function pick(interaction) {
    const language = pickLanguage(interaction.locale, forcedLanguage);
    const text = (key, values) => translate(language, key, values);
    const zone = interaction.values?.[0];
    if (!isValidTimeZone(zone)) {
      const values = { zone: String(zone ?? "").slice(0, 64) };
      await interaction.reply({ content: replyText(Status.REFUSED, "timeBadZone", text("timeBadZone", values)), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return result(Status.REFUSED, "timeBadZone", values);
    }
    timeZones.set(interaction.user.id, zone);
    const values = { zone, offset: utcOffsetLabel(zone, now()), time: localTime(zone, now(), language) };
    // The first line is what the command answered ("Saved: March 15"); the
    // lines about the server's time zone under it no longer hold.
    const [answered] = String(interaction.message?.content ?? "").split("\n");
    const saved = replyText(Status.SUCCESS, "birthdayZonePicked", text("birthdayZonePicked", values));
    await interaction.update({ content: [answered, saved].filter(Boolean).join("\n"), components: [], allowedMentions: { parse: [] } });
    return result(Status.SUCCESS, "birthdayZonePicked", values);
  }

  return { componentPrefixes: { [ZONE_MENU_PREFIX]: { label: LOG_LABEL, handle: pick } } };
}
