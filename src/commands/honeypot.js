// The honeypot: a channel nobody has a reason to post in. Spam bots and hacked
// accounts post everywhere, so whoever posts in it is removed at once.
//
//   /honeypot set [channel] [action] [minutes] [warning]
//                         turn it on, or change it. Without a channel the bot
//                         makes a new one at the top of the server.
//   /honeypot off         turn it off
//   /honeypot show        the settings and how many accounts it caught
//
// Also answers the button on the warning (honeypot/stats.js): what was caught
// here and in every server together, what a honeypot is, and a way to add Rabble.
//
// Needs Manage Server. Also on the dashboard's Honeypot page. See honeypot/honeypot.js.

import { ChannelType, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder, SnowflakeUtil } from "discord.js";
import {
  ACTION_PERMISSION,
  CHANNEL_PERMISSIONS,
  DEFAULT_HONEYPOT_ACTION,
  discordOwnChannels,
  HONEYPOT_ACTIONS,
  MAX_TIMEOUT_MINUTES,
  MIN_TIMEOUT_MINUTES,
  normalizeHoneypot,
  reservedChannels,
} from "../honeypot/config.js";
import { caughtHere, honeypotServers, STATS_BUTTON_ID, statsMessage } from "../honeypot/stats.js";
import { discordLocalizations, pickLanguage, translate } from "../i18n/i18n.js";
import { Status } from "../logs/actionLog.js";
import { sendCard, withFlags } from "../messages/cards.js";
import { createReplier, formatReply, ReplyKind } from "../messages/replies.js";
import { auditReason } from "../moderation/moderationService.js";
import { Setting } from "../settings/guildSettings.js";
import { formatDuration } from "../utils/duration.js";
import { withDescription } from "./moderation.js";

const COMMAND_NAME = "honeypot";
// Someone posted in a picked channel this recently: worth a word of caution.
const BUSY_MS = 14 * 24 * 60 * 60 * 1000;

const PERMISSION_KEYS = { BanMembers: "permBanMembers", ModerateMembers: "permModerateMembers" };

function withChoiceNames(option, values, prefix) {
  return option.addChoices(
    ...values.map((value) => ({ name: translate("en", `${prefix}${value}`), name_localizations: discordLocalizations(`${prefix}${value}`), value })),
  );
}

export function buildHoneypotCommandData() {
  const command = new SlashCommandBuilder()
    .setName(COMMAND_NAME)
    .setContexts(InteractionContextType.Guild)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);
  return withDescription(command, "honeypotCommandDescription")
    .addSubcommand((sub) =>
      withDescription(sub.setName("set"), "honeypotSetDescription")
        .addChannelOption((option) => withDescription(option.setName("channel"), "honeypotChannelOptionDescription").addChannelTypes(ChannelType.GuildText))
        .addStringOption((option) => withChoiceNames(withDescription(option.setName("action"), "honeypotActionOptionDescription"), HONEYPOT_ACTIONS, "honeypotAction_"))
        .addIntegerOption((option) =>
          withDescription(option.setName("minutes"), "honeypotMinutesOptionDescription").setMinValue(MIN_TIMEOUT_MINUTES).setMaxValue(MAX_TIMEOUT_MINUTES),
        )
        .addBooleanOption((option) => withDescription(option.setName("warning"), "honeypotWarningOptionDescription")),
    )
    .addSubcommand((sub) => withDescription(sub.setName("off"), "honeypotOffDescription"))
    .addSubcommand((sub) => withDescription(sub.setName("show"), "honeypotShowDescription"))
    .toJSON();
}


// How long the number of servers with a honeypot is reused for.
export const SERVER_COUNT_FOR_MS = 60_000;

// Options:
//   guildSettings, forcedLanguage, logger
//   honeypot      keeps the warning in the channel (honeypot/honeypot.js); only
//                 needed to run the command, not to register it
//   moderation    its case store counts what the honeypot caught
//   botStats      how many accounts the honeypots caught in every server
//                 together (stats/botStats.js), for the statistics button
//   dashboardUrl  the site, for the button's "Add Rabble" and other links
//   ownBot        true for a server's own custom bot, whose button says
//                 nothing about Rabble or other servers
export function createHoneypotCommand({ guildSettings, forcedLanguage, honeypot, moderation, botStats = null, dashboardUrl, ownBot = false, logger, now = Date.now }) {
  // Counting the servers reads every server's settings, so it is kept a minute.
  // Only servers the bot is still in count.
  let serverCount = { at: -Infinity, total: 0 };
  function serversWithOne(client) {
    if (now() - serverCount.at >= SERVER_COUNT_FOR_MS) {
      const joined = client?.guilds?.cache;
      serverCount = { at: now(), total: honeypotServers(guildSettings, joined ? { isIn: (guildId) => joined.has(guildId) } : {}) };
    }
    return serverCount.total;
  }

  // "they are kicked and …", in the reader's language.
  const does = (text, config) => text(`honeypotDoes_${config.action}`, { duration: formatDuration(config.timeoutMinutes * 60_000) });

  // The button on the warning. Anyone may press it, and only they see the
  // answer. Nothing is logged: it changes nothing.
  async function showStats(interaction) {
    const language = pickLanguage(interaction.locale, forcedLanguage);
    const config = normalizeHoneypot(guildSettings.get(interaction.guildId, Setting.HONEYPOT));
    const message = statsMessage({
      language,
      here: caughtHere(moderation?.store, interaction.guildId, now()),
      everywhere: ownBot ? null : { caught: botStats?.honeypotCaught() ?? 0, servers: serversWithOne(interaction.client) },
      does: config.channelId ? does((key, values) => translate(language, key, values), config) : null,
      clientId: interaction.applicationId,
      dashboardUrl,
    });
    await sendCard((layout) => interaction.reply(withFlags(layout, MessageFlags.Ephemeral)), message);
  }

  async function makeChannel(guild, language, moderator) {
    return guild.channels.create({
      name: translate(language, "honeypotChannelName"),
      type: ChannelType.GuildText,
      position: 0,
      topic: translate(language, "honeypotChannelTopic"),
      reason: auditReason(moderator, "Honeypot channel"),
    });
  }

  async function execute(interaction) {
    const { text, answer } = createReplier(interaction, pickLanguage(interaction.locale, forcedLanguage));
    if (!interaction.inCachedGuild()) {
      return answer(Status.REFUSED, "guildOnly");
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return answer(Status.REFUSED, "modNoPermission", { permission: text("permManageGuild") });
    }
    const guild = interaction.guild;
    const me = guild.members.me;
    const current = normalizeHoneypot(guildSettings.get(guild.id, Setting.HONEYPOT));

    switch (interaction.options.getSubcommand()) {
      case "set": {
        const config = {
          ...current,
          action: interaction.options.getString("action") ?? current.action ?? DEFAULT_HONEYPOT_ACTION,
          timeoutMinutes: interaction.options.getInteger("minutes") ?? current.timeoutMinutes,
          warning: interaction.options.getBoolean("warning") ?? current.warning,
        };
        const needed = ACTION_PERMISSION[config.action];
        if (me && !me.permissions.has(PermissionFlagsBits[needed])) {
          return answer(Status.REFUSED, "honeypotNeedsPermission", { permission: text(PERMISSION_KEYS[needed]) });
        }
        const picked = interaction.options.getChannel("channel");
        const kept = !picked && current.channelId ? guild.channels.cache.get(current.channelId) : null;
        let channel = (picked && guild.channels.cache.get(picked.id)) ?? picked ?? kept;
        let made = false;
        if (picked && picked.id !== current.channelId && reservedChannels(guildSettings.all(guild.id), discordOwnChannels(guild)).has(picked.id)) {
          return answer(Status.REFUSED, "honeypotSpecialChannel", { channel: `<#${picked.id}>` });
        }
        if (!channel) {
          if (!me?.permissions.has(PermissionFlagsBits.ManageChannels)) {
            return answer(Status.REFUSED, "honeypotNeedsManageChannels");
          }
          // Making a channel can take a moment.
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          try {
            channel = await makeChannel(guild, pickLanguage(guild.preferredLocale, forcedLanguage), interaction.user);
            made = true;
          } catch (error) {
            logger?.warn("Couldn't make the honeypot's channel", { guildId: guild.id, error });
            return answer(Status.FAILED, "honeypotCreateFailed");
          }
        }
        const values = { channel: `<#${channel.id}>`, action: does(text, config) };
        if (me && !channel.permissionsFor?.(me)?.has(CHANNEL_PERMISSIONS.map((name) => PermissionFlagsBits[name]))) {
          return answer(Status.REFUSED, "honeypotNeedsChannelAccess", values);
        }
        await guildSettings.set(guild.id, Setting.HONEYPOT, { ...config, channelId: channel.id });
        await honeypot?.syncWarning(guild).catch((error) => logger?.warn("Couldn't update the honeypot's warning", { guildId: guild.id, error }));
        // A picked channel people posted in lately may be one they talk in.
        const lastPost = !made && channel.id !== current.channelId && channel.lastMessageId ? SnowflakeUtil.timestampFrom(channel.lastMessageId) : null;
        const key = made ? "honeypotSetMade" : "honeypotSet";
        const busy = lastPost !== null && now() - lastPost < BUSY_MS;
        return answer(Status.SUCCESS, key, values, busy ? { content: `${text(key, values)}\n${formatReply(ReplyKind.ATTENTION, text("honeypotBusy", values))}` } : {});
      }
      case "off": {
        if (!current.channelId) {
          return answer(Status.REFUSED, "honeypotOffAlready");
        }
        await guildSettings.clear(guild.id, Setting.HONEYPOT);
        await honeypot?.syncWarning(guild).catch((error) => logger?.warn("Couldn't take the honeypot's warning down", { guildId: guild.id, error }));
        return answer(Status.SUCCESS, "honeypotOff", { channel: `<#${current.channelId}>` });
      }
      case "show": {
        if (!current.channelId) {
          return answer(Status.SUCCESS, "honeypotShowOff");
        }
        const count = caughtHere(moderation?.store, guild.id, now()).total;
        const values = {
          channel: `<#${current.channelId}>`,
          action: does(text, current),
          warning: text(current.warning ? "honeypotWarningKept" : "honeypotWarningNone"),
          count,
        };
        const paused = honeypot?.state(guild.id).paused ? `\n${formatReply(ReplyKind.ATTENTION, text("honeypotPaused"))}` : "";
        return answer(Status.SUCCESS, "honeypotShow", values, { content: `${text("honeypotShow", values)}${paused}` });
      }
    }
    return answer(Status.FAILED, "unexpected");
  }

  return { name: COMMAND_NAME, data: buildHoneypotCommandData(), execute, components: { [STATS_BUTTON_ID]: { label: "Honeypot statistics button", handle: showStats } } };
}
