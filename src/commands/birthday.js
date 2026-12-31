// Birthdays.
//
//   /birthday set month:<1-12> day:<1-31>     save your birthday (no year)
//   /birthday remove [user]                    forget yours (someone else's needs Manage Server)
//   /birthday show [user]                      see a saved birthday
//   /birthday upcoming                         the next birthdays in this server, and when each one starts
//   /birthday setup [channel] [role] [timezone] [message]   turn it on or change it (Manage Server)
//   /birthday off                              turn it off (Manage Server)
//
// A member's birthday starts at midnight in their own time zone: the one they
// saved, else the one their country role gives, else the server's
// (birthdays/birthdayZones.js). A member the bot can't tell it for gets menus
// under /birthday set and /birthday show to pick it with one tap
// (birthdayZoneMenu.js). See birthdays/birthdays.js for the greeting and the role.

import { replyText } from "../messages/replies.js";
import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import {
  birthdaySettings,
  birthdayStart,
  dayReader,
  DEFAULT_TIMEZONE,
  daysUntil,
  formatBirthday,
  isValidDate,
  isValidTimeZone,
  MAX_BIRTHDAY_MESSAGE_LENGTH,
} from "../birthdays/birthdays.js";
import { createBirthdayZones, readBirthdayZone, ZoneSource } from "../birthdays/birthdayZones.js";
import { roleProblem } from "../community/rolePanels.js";
import { discordLocalizations, pickLanguage, translate } from "../i18n/i18n.js";
import { result, Status } from "../logs/actionLog.js";
import { createBirthdayZoneMenu, zoneMenuRows } from "./birthdayZoneMenu.js";
import { variableRefusal } from "./commandHelpers.js";
import { noTimeZones } from "../members/timeZones.js";
import { Setting } from "../settings/guildSettings.js";

const COMMAND_NAME = "birthday";
const UPCOMING_COUNT = 10;
// At most this many birthdays get their exact start worked out for one list
// (it only matters when very many share the next dates).
const START_TIMES_WORKED_OUT = 100;
// How long /birthday upcoming waits for Discord to send the roles of members
// the bot hasn't seen. Past that, they are listed by the server's time zone.
const ROLES_WAIT_MS = 2500;
// Discord shows this in each reader's own time: <t:1767225600:f>.
const timestamp = (ms, style) => `<t:${Math.floor(ms / 1000)}:${style}>`;
const POST_PERMISSIONS = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages];
const TIME_ZONES = ["UTC", ...Intl.supportedValuesOf("timeZone").filter((zone) => zone !== "UTC")];

function withDescription(builder, key) {
  return builder.setDescription(translate("en", key)).setDescriptionLocalizations(discordLocalizations(key));
}

export function buildBirthdayCommandData() {
  const command = new SlashCommandBuilder().setName(COMMAND_NAME).setContexts(InteractionContextType.Guild);
  return withDescription(command, "birthdayCommandDescription")
    .addSubcommand((sub) =>
      withDescription(sub.setName("set"), "birthdaySetDescription")
        .addIntegerOption((option) =>
          withDescription(option.setName("month"), "birthdayMonthOptionDescription").setRequired(true).setMinValue(1).setMaxValue(12),
        )
        .addIntegerOption((option) =>
          withDescription(option.setName("day"), "birthdayDayOptionDescription").setRequired(true).setMinValue(1).setMaxValue(31),
        ),
    )
    .addSubcommand((sub) =>
      withDescription(sub.setName("remove"), "birthdayRemoveDescription").addUserOption((option) =>
        withDescription(option.setName("user"), "birthdayRemoveUserOptionDescription"),
      ),
    )
    .addSubcommand((sub) =>
      withDescription(sub.setName("show"), "birthdayShowDescription").addUserOption((option) =>
        withDescription(option.setName("user"), "birthdayShowUserOptionDescription"),
      ),
    )
    .addSubcommand((sub) => withDescription(sub.setName("upcoming"), "birthdayUpcomingDescription"))
    .addSubcommand((sub) =>
      withDescription(sub.setName("setup"), "birthdaySetupDescription")
        .addChannelOption((option) =>
          withDescription(option.setName("channel"), "birthdayChannelOptionDescription").addChannelTypes(
            ChannelType.GuildText,
            ChannelType.GuildAnnouncement,
          ),
        )
        .addRoleOption((option) => withDescription(option.setName("role"), "birthdayRoleOptionDescription"))
        .addStringOption((option) =>
          withDescription(option.setName("timezone"), "birthdayTimezoneOptionDescription").setAutocomplete(true).setMaxLength(64),
        )
        .addStringOption((option) =>
          withDescription(option.setName("message"), "birthdayMessageOptionDescription").setMaxLength(MAX_BIRTHDAY_MESSAGE_LENGTH),
        ),
    )
    .addSubcommand((sub) => withDescription(sub.setName("off"), "birthdayOffDescription"))
    .toJSON();
}

// Options: guildSettings, store (BirthdayStore; only needed to run the command), timeZones (TimeZoneStore),
// zones (birthdays/birthdayZones.js; made from timeZones when left out), forcedLanguage, now
export function createBirthdayCommand({ guildSettings, store, timeZones = noTimeZones, forcedLanguage, now = Date.now, zones = createBirthdayZones({ timeZones, now }) }) {
  const zoneMenu = createBirthdayZoneMenu({ timeZones, forcedLanguage, now });

  async function setup(interaction, answer) {
    const guild = interaction.guild;
    const saved = guildSettings.get(guild.id, Setting.BIRTHDAYS) ?? {};
    const channel = interaction.options.getChannel("channel");
    const role = interaction.options.getRole("role");
    const timezone = interaction.options.getString("timezone")?.trim();
    const message = interaction.options.getString("message")?.replace(/\\n/g, "\n").trim();
    const me = guild.members.me;

    const refusal = message && variableRefusal(message, "birthday");
    if (refusal) {
      return answer(Status.REFUSED, "variablesRefused", refusal);
    }
    if (timezone && !isValidTimeZone(timezone)) {
      return answer(Status.REFUSED, "birthdayBadTimezone");
    }
    if (channel && !(me && channel.permissionsFor?.(me)?.has(POST_PERMISSIONS))) {
      return answer(Status.REFUSED, "birthdayBotCantPost", { channel: `<#${channel.id}>` });
    }
    if (role && roleProblem(role, { guild, admin: interaction.member, bot: me })) {
      return answer(Status.REFUSED, "birthdayBadRole", { role: `<@&${role.id}>` });
    }
    const config = {
      channelId: channel?.id ?? saved.channelId ?? null,
      roleId: role?.id ?? saved.roleId ?? null,
      message: message || saved.message || null,
      timezone: timezone || saved.timezone || DEFAULT_TIMEZONE,
    };
    if (!config.channelId && !config.roleId) {
      return answer(Status.REFUSED, "birthdayNeedsChannelOrRole");
    }
    await guildSettings.set(guild.id, Setting.BIRTHDAYS, config);
    return answer(Status.SUCCESS, "birthdaySetupDone", {
      channel: config.channelId ? `<#${config.channelId}>` : "—",
      role: config.roleId ? `<@&${config.roleId}>` : "—",
      timezone: config.timezone,
    });
  }

  async function execute(interaction) {
    const language = pickLanguage(interaction.locale, forcedLanguage);
    const text = (key, values) => translate(language, key, values);
    // `note` is one more line under the answer, `components` the menus under that.
    const answer = async (status, key, values = {}, { note = null, components = [] } = {}) => {
      const content = [replyText(status, key, text(key, values)), note].filter(Boolean).join("\n");
      await interaction.reply({ content, components, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return result(status, key, values);
    };
    // For the member's own birthday: the line that says whose midnight their
    // day starts at, and the menus to pick their time zone when the bot can't tell.
    const ownZone = (serverTimezone) => {
      const reading = readBirthdayZone({ timeZones, userId: interaction.user.id, member: interaction.member, serverTimezone, now: now() });
      const note =
        reading.source === ZoneSource.OWN
          ? text("birthdayZoneOwn", { zone: reading.zone })
          : reading.source === ZoneSource.COUNTRY
            ? text("birthdayZoneCountry", { zone: reading.zone, role: `<@&${reading.role.id}>` })
            : text("birthdayZonePick", { zone: reading.zone });
      return { note, components: zoneMenuRows(reading, { language, now: now() }) };
    };
    if (!interaction.inCachedGuild()) {
      return answer(Status.REFUSED, "guildOnly");
    }
    const guildId = interaction.guildId;
    const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild) ?? false;
    const config = birthdaySettings(guildSettings, guildId);

    switch (interaction.options.getSubcommand()) {
      case "set": {
        const month = interaction.options.getInteger("month", true);
        const day = interaction.options.getInteger("day", true);
        if (!isValidDate(month, day)) {
          return answer(Status.REFUSED, "birthdayBadDate");
        }
        store.set({ guildId, userId: interaction.user.id, month, day, createdAt: now() });
        const date = formatBirthday(language, { month, day });
        if (!config) {
          return answer(Status.SUCCESS, "birthdaySavedOff", { date });
        }
        return answer(Status.SUCCESS, "birthdaySaved", { date }, ownZone(config.timezone));
      }
      case "remove": {
        const user = interaction.options.getUser("user");
        if (user && user.id !== interaction.user.id && !canManage) {
          return answer(Status.REFUSED, "birthdayNeedsManageGuild");
        }
        const userId = user?.id ?? interaction.user.id;
        if (!store.remove(guildId, userId)) {
          return answer(Status.REFUSED, "birthdayNotSaved", { user: `<@${userId}>` });
        }
        return answer(Status.SUCCESS, "birthdayRemoved", { user: `<@${userId}>` });
      }
      case "show": {
        const userId = interaction.options.getUser("user")?.id ?? interaction.user.id;
        const birthday = store.get(guildId, userId);
        if (!birthday) {
          return answer(Status.SUCCESS, "birthdayNotSaved", { user: `<@${userId}>` });
        }
        const own = userId === interaction.user.id && config ? ownZone(config.timezone) : undefined;
        return answer(Status.SUCCESS, "birthdayShow", { user: `<@${userId}>`, date: formatBirthday(language, birthday) }, own);
      }
      case "upcoming": {
        // Counted from today's date where each member is, so "today" shows while it is their day.
        const today = dayReader(now());
        const serverZone = config?.timezone ?? DEFAULT_TIMEZONE;
        const saved = store.all(guildId);
        if (saved.length === 0) {
          return answer(Status.SUCCESS, "birthdayUpcomingEmpty");
        }
        const count = Math.min(UPCOMING_COUNT, saved.length);
        const ranked = () =>
          saved
            .map((birthday) => {
              const zone = zones.read(interaction.guild, birthday.userId, serverZone).zone;
              return { ...birthday, zone, days: daysUntil(birthday, today(zone)) };
            })
            .sort((a, b) => a.days - b.days);
        // A country role can move a member's day by up to a day either way, so
        // the roles of everyone who can be among the next ones are read first.
        const rough = ranked();
        const near = rough.filter((birthday) => birthday.days <= rough[count - 1].days + 1).slice(0, START_TIMES_WORKED_OUT);
        await zones.load(interaction.guild, near.map((birthday) => birthday.userId), { timeMs: ROLES_WAIT_MS }).catch(() => {});
        const byDays = ranked();
        // Fewer days always means an earlier start, so only the birthdays that
        // can be among the next ones get their start worked out. It is when
        // the greeting and the role arrive: midnight where the member is.
        const lastDays = byDays[count - 1].days;
        const next = byDays
          .filter((birthday) => birthday.days <= lastDays)
          .slice(0, START_TIMES_WORKED_OUT)
          .map((birthday) => ({ ...birthday, startsAt: birthdayStart(birthday, birthday.zone, today(birthday.zone)) }))
          .sort((a, b) => a.startsAt - b.startsAt)
          .slice(0, UPCOMING_COUNT);
        const lines = next.map((birthday) => {
          const when =
            birthday.days === 0
              ? `🎂 ${text("birthdayToday")}`
              : `· ${text("birthdayStarts", { time: timestamp(birthday.startsAt, "f"), relative: timestamp(birthday.startsAt, "R") })}`;
          return `• ${formatBirthday(language, birthday)}: <@${birthday.userId}> ${when}`;
        });
        // The date is the member's own; the time next to it is the reader's.
        const note = next.some((birthday) => birthday.days > 0) ? `-# ${text("birthdayUpcomingNote")}` : null;
        await interaction.reply({
          content: [text("birthdayUpcomingTitle"), ...lines, note].filter(Boolean).join("\n").slice(0, 2000),
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return result(Status.SUCCESS);
      }
      case "setup":
      case "off": {
        if (!canManage) {
          return answer(Status.REFUSED, "birthdayNeedsManageGuild");
        }
        if (interaction.options.getSubcommand() === "setup") {
          return setup(interaction, answer);
        }
        if (!guildSettings.get(guildId, Setting.BIRTHDAYS)) {
          return answer(Status.REFUSED, "birthdayAlreadyOff");
        }
        await guildSettings.clear(guildId, Setting.BIRTHDAYS);
        return answer(Status.SUCCESS, "birthdayOffDone");
      }
    }
    return answer(Status.FAILED, "unexpected");
  }

  // Suggests time zones.
  async function autocomplete(interaction) {
    const typed = String(interaction.options.getFocused() ?? "").trim().toLowerCase().replace(/\s+/g, "_");
    const choices = TIME_ZONES.filter((zone) => zone.toLowerCase().includes(typed))
      .slice(0, 25)
      .map((zone) => ({ name: zone, value: zone }));
    await interaction.respond(choices);
  }

  return { name: COMMAND_NAME, data: buildBirthdayCommandData(), execute, autocomplete, componentPrefixes: zoneMenu.componentPrefixes };
}
