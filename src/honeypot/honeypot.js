// The honeypot: a trap channel nobody has a reason to post in. Spam bots and
// hacked accounts post in every channel they can see, so whoever posts in this
// one is kicked (with their last hour of messages deleted everywhere), banned
// or timed out on the spot, as the server chose (config.js). Each catch is a
// normal case with the bot as moderator, posted in the mod log like any other.
//
// Left alone: bots, webhooks, and staff (the mod role, or Manage Messages in
// the channel), who can post there to try things out.
//
// Two things keep a mistake from hurting a server:
//   - the bot keeps a warning in the channel, so members know not to post;
//   - at most MAX_CATCHES members are removed in CATCH_WINDOW_MS. Past that
//     (someone picked a channel people talk in) it only deletes what's posted
//     there, tells the moderators once, and starts again by itself.
//
// The warning is the bot's to keep: it is posted, reworded, moved and taken
// down to match the setting, whoever changed it (the command, the dashboard,
// a restored backup), and posted again when someone deletes it. Its button
// says how many accounts were caught in this server and is kept up to date;
// pressing it shows the rest of the numbers and what a honeypot is (stats.js).

import { PermissionFlagsBits, RESTJSONErrorCodes } from "discord.js";
import { wordsOf } from "../automod/automod.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { codeBlock } from "../logs/actionLog.js";
import { LogRoute } from "../logs/logRoutes.js";
import { LogColor, LogSource } from "../logs/logTemplate.js";
import { beside, buttonRow, card, heading, smallPrint } from "../messages/cards.js";
import { MessageColor } from "../messages/embeds.js";
import { moderatorRoleIds } from "../moderation/checks.js";
import { buildActionLogEmbed, noModLog } from "../moderation/modLog.js";
import { reportIfMissing } from "../permissions/botAccess.js";
import { derivedSetting, Setting } from "../settings/guildSettings.js";
import { getDiscordErrorCode } from "../utils/discordErrors.js";
import { KeyedLock } from "../utils/keyedLock.js";
import { deleteMessage } from "../utils/rateLimits.js";
import { ACTION_PERMISSION, CASE_REASON_START, DELETE_MESSAGE_SECONDS, HoneypotAction, normalizeHoneypot } from "./config.js";
import { caughtHere, honeypotPicture, statsButton } from "./stats.js";

// The most members the honeypot removes in one server in CATCH_WINDOW_MS.
export const MAX_CATCHES = 20;
export const CATCH_WINDOW_MS = 10 * 60_000;
// More messages from someone just caught are only deleted: one burst, one case.
export const CATCH_COOLDOWN_MS = 10_000;
// After the warning couldn't be posted, or was deleted right after it was
// posted, the bot waits this long before posting it again.
export const WARNING_RETRY_MS = 60 * 60_000;
// A warning deleted this soon after it was posted was deleted by something
// that clears the channel; posting it straight back would only start a loop.
export const WARNING_LOOP_MS = 60_000;
// Raise this when the warning's look changes, so the ones already posted are
// brought up to date. 2: the statistics button. 3: the picture, and this
// server's own count on the button.
export const WARNING_VERSION = 3;
const MAX_REASON_EXCERPT = 120;

const excerpt = (text) => {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > MAX_REASON_EXCERPT ? `${flat.slice(0, MAX_REASON_EXCERPT - 1)}…` : flat;
};

// The warning the bot keeps in the trap channel, in `language`.
//   count     accounts caught in this server so far, on the button
//   picture   the address of the honey jar, or nothing for no picture
export function warningMessage(language, action, { count = 0, picture = null } = {}) {
  const text = (key) => translate(language, key);
  return card({
    color: MessageColor.honeypot,
    parts: [
      beside([heading(text("honeypotWarningTitle")), text(`honeypotWarning_${action}`)], picture),
      buttonRow(statsButton(language, count)),
      smallPrint(text("honeypotWarningNote")),
    ],
  });
}

// Options:
//   guildSettings    where the honeypot's settings are stored
//   moderation       kicks, bans and times out (moderation/moderationService.js)
//   modLog           where "couldn't act" and "paused" are noted (moderation/modLog.js)
//   logger
//   forcedLanguage   the warning's and the DM's language (BOT_LANGUAGE); otherwise the server's
//   botDeletions     messages the bot deleted itself, so the server log skips them (RecentIds)
//   botStats         counts each catch, for every server together (stats/botStats.js)
//   dashboardUrl     the site, where the warning's picture is
//   ownBot           true for a server's own custom bot: its warning goes
//                    without the picture, which carries Rabble's butterfly
//   now              the clock (replaceable in tests)
export function createHoneypot({ guildSettings, moderation, modLog = noModLog, logger, forcedLanguage, botDeletions, botStats = null, dashboardUrl, ownBot = false, now = Date.now }) {
  // server -> when each of its recent catches happened.
  const catches = new Map();
  // server -> when the moderators were last told it paused.
  const pausedAt = new Map();
  // "<server>:<member>" -> when they were last caught.
  const caught = new Map();
  // server -> when the warning may be tried again, and when it was last posted.
  const warningRetryAt = new Map();
  const warningPostedAt = new Map();
  const locks = new KeyedLock();

  // server -> accounts caught there so far, as the warning's button says.
  // Counted once and again after each catch, never on every sweep.
  const counts = new Map();

  const picture = ownBot ? null : honeypotPicture(dashboardUrl);
  // What the warning looks like here, kept with the posted one.
  const warningLook = picture ? String(WARNING_VERSION) : `${WARNING_VERSION}-plain`;

  const configOf = (guildId) => derivedSetting(guildSettings, guildId, Setting.HONEYPOT, normalizeHoneypot);
  const languageOf = (guild) => pickLanguage(guild.preferredLocale, forcedLanguage);

  function forgetOld() {
    const time = now();
    for (const [key, at] of caught) {
      if (time - at >= CATCH_COOLDOWN_MS) {
        caught.delete(key);
      }
    }
  }

  // The server's catches in the last CATCH_WINDOW_MS.
  function recentCatches(guildId) {
    const kept = (catches.get(guildId) ?? []).filter((at) => now() - at < CATCH_WINDOW_MS);
    if (kept.length > 0) {
      catches.set(guildId, kept);
    } else {
      catches.delete(guildId);
    }
    return kept;
  }

  // Whether a message is in the trap channel, or in a thread under it.
  const inTrap = (message, channelId) => message.channelId === channelId || message.channel?.parentId === channelId;

  // Staff are never caught: the mod role, or Manage Messages in the channel.
  function isStaff(message, member) {
    const permissions = message.channel?.permissionsFor?.(member) ?? member.permissions;
    if (permissions?.has?.(PermissionFlagsBits.ManageMessages) || permissions?.has?.(PermissionFlagsBits.Administrator)) {
      return true;
    }
    const roles = member.roles?.cache;
    return Boolean(roles && moderatorRoleIds(guildSettings, message.guildId).some((id) => id && roles.has(id)));
  }

  async function removeMessage(message) {
    botDeletions?.add(message.id);
    try {
      await deleteMessage(message);
    } catch (error) {
      if (getDiscordErrorCode(error) !== RESTJSONErrorCodes.UnknownMessage) {
        logger.debug("The honeypot couldn't delete a message", { guildId: message.guildId, channelId: message.channelId, error });
        reportIfMissing(message.guild, { feature: "honeypot", permissions: [PermissionFlagsBits.ManageMessages], channel: message.channel, logger });
      }
    }
  }

  const note = (guild, entry) =>
    modLog
      .post(guild, () => ({ embed: buildActionLogEmbed({ moderator: guild.client.user, source: LogSource.HONEYPOT, ...entry }) }), { route: LogRoute.AUTOMOD })
      .catch((error) => logger.warn("The honeypot couldn't post in the mod log", { guildId: guild.id, error }));

  // Why the bot can't do `action` to `member`, or null when it can:
  // "permission" (the bot lacks it) or "hierarchy" (their role is above the bot's).
  function blockedBy(guild, member, action) {
    const me = guild.members?.me;
    if (me?.permissions && !me.permissions.has(PermissionFlagsBits[ACTION_PERMISSION[action]])) {
      return "permission";
    }
    return (action === HoneypotAction.TIMEOUT ? member.moderatable : member.bannable) === false ? "hierarchy" : null;
  }

  const BLOCKED_LINES = {
    permission: (action) => `I don't have the **${ACTION_PERMISSION[action].replace(/([a-z])([A-Z])/g, "$1 $2")}** permission, so I only deleted the message.`,
    hierarchy: () => "Their top role is above mine (or they own the server), so I only deleted the message.",
  };

  // Does to `member` what the server chose. True when it was done.
  async function remove(message, member, config) {
    const guild = message.guild;
    const moderator = message.client.user;
    const content = wordsOf(message);
    const trapName = guild.channels?.cache?.get?.(config.channelId)?.name ?? message.channel?.name;
    const reason = `${CASE_REASON_START}${trapName ? `#${trapName}` : "the trap channel"}${content ? `: "${excerpt(content)}"` : ""}`;
    const dmNote = translate(languageOf(guild), "honeypotDmNote");
    const blocked = blockedBy(guild, member, config.action);
    if (blocked) {
      await removeMessage(message);
      if (blocked === "permission") {
        reportIfMissing(guild, { feature: "honeypot", permissions: [PermissionFlagsBits[ACTION_PERMISSION[config.action]]], logger });
      }
      logger.info("The honeypot caught someone it can't act on", { guildId: guild.id, userId: member.id, why: blocked });
      await note(guild, {
        summary: `**Honeypot: couldn't act** · <@${member.id}> posted in <#${config.channelId}>`,
        lines: [BLOCKED_LINES[blocked](config.action), ...(content ? [codeBlock(content.slice(0, 1500))] : [])],
        color: LogColor.caution,
      });
      return false;
    }
    logger.info("The honeypot caught someone", { guildId: guild.id, userId: member.id, action: config.action });
    try {
      if (config.action === HoneypotAction.TIMEOUT) {
        await removeMessage(message);
        await moderation.timeout({ guild, member, moderator, reason, durationMs: config.timeoutMinutes * 60_000, dmNote });
      } else if (config.action === HoneypotAction.BAN) {
        botDeletions?.add(message.id);
        await moderation.ban({ guild, user: member.user, member, moderator, reason, deleteMessageSeconds: DELETE_MESSAGE_SECONDS, dmNote });
      } else {
        botDeletions?.add(message.id);
        await moderation.softban({ guild, member, moderator, reason, deleteMessageSeconds: DELETE_MESSAGE_SECONDS, dmNote });
      }
      return true;
    } catch (error) {
      logger.warn("The honeypot couldn't finish acting on a message", { guildId: guild.id, userId: member.id, action: config.action, error });
      reportIfMissing(guild, { feature: "honeypot", permissions: [PermissionFlagsBits[ACTION_PERMISSION[config.action]]], logger });
      await removeMessage(message);
      return false;
    }
  }

  // One more for the number on the warning's button, which the next sweep
  // brings up to date (so a wave of catches is one edit every 20 seconds, not
  // one each), and for the total. Never worth failing a catch for.
  function countCatch(guildId) {
    counts.delete(guildId);
    try {
      botStats?.countHoneypotCatch();
    } catch (error) {
      logger.debug("Couldn't count a honeypot catch", { error });
    }
  }

  // Tells the moderators, once per pause, that the honeypot stopped removing people.
  async function notePaused(guild, config) {
    if (now() - (pausedAt.get(guild.id) ?? -Infinity) < CATCH_WINDOW_MS) {
      return;
    }
    pausedAt.set(guild.id, now());
    logger.warn("The honeypot paused itself", { guildId: guild.id, channelId: config.channelId });
    await note(guild, {
      summary: `**Honeypot paused** · ${MAX_CATCHES} members caught in <#${config.channelId}> within ${CATCH_WINDOW_MS / 60_000} minutes`,
      lines: [
        "So a mistake can't empty the server, I only delete what's posted there for now. I start removing people again by myself in a few minutes.",
        "If members are meant to talk in that channel, turn the honeypot off with `/honeypot off` or pick another channel.",
      ],
      color: LogColor.notice,
    });
  }

  // --- The warning ---------------------------------------------------------------

  function countOf(guildId) {
    if (!counts.has(guildId)) {
      counts.set(guildId, caughtHere(moderation.store, guildId).total);
    }
    return counts.get(guildId);
  }

  // What the warning should be for this server, or null for none.
  function wantedWarning(guild) {
    const config = configOf(guild.id);
    return config.channelId && config.warning
      ? { channelId: config.channelId, action: config.action, language: languageOf(guild), look: warningLook, count: countOf(guild.id) }
      : null;
  }

  const sameWarning = (post, wanted) => Boolean(post && wanted) && Object.keys(wanted).every((key) => post[key] === wanted[key]);

  // Whether the warning in Discord no longer matches the settings.
  function warningOutOfDate(guild) {
    const post = guildSettings.get(guild.id, Setting.HONEYPOT_POST);
    const wanted = wantedWarning(guild);
    if (!wanted) {
      return Boolean(post);
    }
    return !sameWarning(post, wanted) && now() >= (warningRetryAt.get(guild.id) ?? -Infinity);
  }

  async function takeDown(guild, post) {
    const channel = guild.channels?.cache?.get?.(post.channelId);
    await channel?.messages?.delete?.(post.messageId)?.catch?.(() => {});
  }

  // Posts, rewords, moves or takes down the warning so it matches the settings.
  async function matchWarning(guild) {
    const post = guildSettings.get(guild.id, Setting.HONEYPOT_POST) ?? null;
    const wanted = wantedWarning(guild);
    if (!wanted) {
      if (post) {
        await takeDown(guild, post);
        await guildSettings.clear(guild.id, Setting.HONEYPOT_POST);
      }
      return;
    }
    if (sameWarning(post, wanted)) {
      return;
    }
    const channel = guild.channels?.cache?.get?.(wanted.channelId);
    if (typeof channel?.send !== "function") {
      // Gone, or hidden from the bot: channelDeleted() or the permission warnings say so.
      warningRetryAt.set(guild.id, now() + WARNING_RETRY_MS);
      return;
    }
    const message = warningMessage(wanted.language, wanted.action, { count: wanted.count, picture });
    try {
      if (post?.channelId === wanted.channelId) {
        try {
          await channel.messages.edit(post.messageId, message);
          await guildSettings.set(guild.id, Setting.HONEYPOT_POST, { ...wanted, messageId: post.messageId });
          return;
        } catch (error) {
          const code = getDiscordErrorCode(error);
          if (code === RESTJSONErrorCodes.CannotEditMessageAuthoredByAnotherUser) {
            // Posted by the server's other bot (Rabble, or its own custom bot): replace it.
            await takeDown(guild, post);
          } else if (code !== RESTJSONErrorCodes.UnknownMessage) {
            throw error;
          }
          // Gone, or deleted while the bot was away: post it again below.
        }
      } else if (post) {
        await takeDown(guild, post);
      }
      const sent = await channel.send(message);
      warningPostedAt.set(guild.id, now());
      warningRetryAt.delete(guild.id);
      await guildSettings.set(guild.id, Setting.HONEYPOT_POST, { ...wanted, messageId: sent.id });
    } catch (error) {
      warningRetryAt.set(guild.id, now() + WARNING_RETRY_MS);
      logger.warn("The honeypot couldn't post its warning. Give the bot View Channel and Send Messages there.", { guildId: guild.id, channelId: wanted.channelId, error });
      reportIfMissing(guild, { feature: "honeypot", permissions: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages], channel, logger });
    }
  }

  const syncWarning = (guild) => locks.run(guild.id, () => matchWarning(guild));

  // The warning was deleted: post it again, unless it was only just posted.
  async function warningDeleted(guild, messageId) {
    const post = guildSettings.get(guild.id, Setting.HONEYPOT_POST);
    if (!post || post.messageId !== messageId) {
      return;
    }
    await locks.run(guild.id, async () => {
      if (guildSettings.get(guild.id, Setting.HONEYPOT_POST)?.messageId !== messageId) {
        return;
      }
      await guildSettings.clear(guild.id, Setting.HONEYPOT_POST);
      if (now() - (warningPostedAt.get(guild.id) ?? -Infinity) < WARNING_LOOP_MS) {
        warningRetryAt.set(guild.id, now() + WARNING_RETRY_MS);
        logger.info("The honeypot's warning was deleted right after it was posted; trying again later", { guildId: guild.id });
        return;
      }
      await matchWarning(guild);
    });
  }

  return {
    // Acts on a message posted in the trap channel. True when the honeypot
    // dealt with it, so nothing else needs to look at the message.
    async messageCreated(message) {
      if (!message.inGuild?.() || message.author?.bot || message.webhookId || message.system) {
        return false;
      }
      const config = configOf(message.guildId);
      if (!config.channelId || !inTrap(message, config.channelId)) {
        return false;
      }
      const guild = message.guild;
      const member = message.member ?? (await guild.members.fetch(message.author.id).catch(() => null));
      if (!member) {
        // Posted and left: only the message is still there to deal with.
        await removeMessage(message);
        return true;
      }
      if (isStaff(message, member)) {
        return false;
      }
      forgetOld();
      const memberKey = `${guild.id}:${member.id}`;
      if (caught.has(memberKey)) {
        await removeMessage(message);
        return true;
      }
      caught.set(memberKey, now());
      const recent = recentCatches(guild.id);
      if (recent.length >= MAX_CATCHES) {
        await removeMessage(message);
        await notePaused(guild, config);
        return true;
      }
      if (await remove(message, member, config)) {
        catches.set(guild.id, [...recent, now()]);
        countCatch(guild.id);
      }
      return true;
    },

    // Keeps the warning in step with the setting in one server. The command
    // calls it right after a change.
    syncWarning,

    // The same for every server whose warning is out of date: settings also
    // change on the dashboard, in another process.
    async sweep(guilds) {
      for (const guild of guilds) {
        if (warningOutOfDate(guild)) {
          await syncWarning(guild).catch((error) => logger.error("Couldn't update a honeypot warning", { guildId: guild.id, error }));
        }
      }
    },

    // A deleted message, in case it was the warning.
    async messageDeleted(message) {
      if (message?.guild && message.id) {
        await warningDeleted(message.guild, message.id);
      }
    },

    // A deleted trap channel switches the honeypot off.
    async channelDeleted(channel) {
      if (!channel?.guildId || configOf(channel.guildId).channelId !== channel.id) {
        return;
      }
      await guildSettings.clear(channel.guildId, Setting.HONEYPOT);
      await guildSettings.clear(channel.guildId, Setting.HONEYPOT_POST);
      logger.info("The honeypot's channel was deleted; set a new one with /honeypot set", { guildId: channel.guildId });
    },

    // How many members were removed in this server in the last CATCH_WINDOW_MS,
    // and whether it is paused (for /honeypot show).
    state(guildId) {
      const recent = recentCatches(guildId).length;
      return { recent, paused: recent >= MAX_CATCHES };
    },
  };
}
