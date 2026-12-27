// Posts each moderation case in the mod-log channel (/settings mod-log-channel,
// or the logs channel if no mod-log channel is set), and updates the post when a
// case's reason is edited.

import { escapeMarkdown, time, TimestampStyles } from "discord.js";
import { translate } from "../i18n/i18n.js";
import { Setting } from "../settings/guildSettings.js";
import { authorOf, buildLog, LogColor, LogSource } from "../logs/logEntry.js";
import { caseRoute, LogRoute } from "../logs/logRoutes.js";
import { formatDuration } from "../utils/duration.js";
import { CaseAction } from "./caseStore.js";

export const MOD_LOG_SETTINGS = [Setting.MOD_LOG_CHANNEL, Setting.LOGS_CHANNEL];

const ACTION_STYLE = {
  [CaseAction.BAN]: { key: "caseActionBan", color: LogColor.negative },
  [CaseAction.SOFTBAN]: { key: "caseActionSoftban", color: LogColor.caution },
  [CaseAction.UNBAN]: { key: "caseActionUnban", color: LogColor.positive },
  [CaseAction.KICK]: { key: "caseActionKick", color: LogColor.caution },
  [CaseAction.TIMEOUT]: { key: "caseActionTimeout", color: LogColor.warning },
  [CaseAction.UNTIMEOUT]: { key: "caseActionUntimeout", color: LogColor.positive },
  [CaseAction.WARN]: { key: "caseActionWarn", color: LogColor.pinned },
  [CaseAction.NOTE]: { key: "caseActionNote", color: LogColor.neutral },
};

// The translated name of a case's action ("Ban", "Temporary ban", …).
export function actionName(language, moderationCase) {
  if (moderationCase.action === CaseAction.BAN && moderationCase.durationMs) {
    return translate(language, "caseActionTempBan");
  }
  return translate(language, ACTION_STYLE[moderationCase.action]?.key ?? "caseActionWarn");
}

// "@mention (tag)". ID "0" means an unknown moderator (see externalActions.js).
function personLine(id, tag) {
  if (id === "0") {
    return escapeMarkdown(tag ?? "Unknown");
  }
  return tag ? `<@${id}> (${escapeMarkdown(tag)})` : `<@${id}>`;
}

// One case as an embed, in `language` (English in the mod-log channel).
export function buildCaseEmbed(moderationCase, language = "en") {
  const text = (key, values) => translate(language, key, values);
  const style = ACTION_STYLE[moderationCase.action] ?? ACTION_STYLE[CaseAction.WARN];

  const fields = [
    { name: text("caseUser"), value: personLine(moderationCase.userId, moderationCase.userTag), inline: true },
    {
      name: text("caseModerator"),
      value: personLine(moderationCase.moderatorId, moderationCase.moderatorTag),
      inline: true,
    },
  ];
  if (moderationCase.durationMs) {
    const duration = formatDuration(moderationCase.durationMs);
    const value = moderationCase.expiresAt
      ? text("caseUntil", { duration, time: time(Math.floor(moderationCase.expiresAt / 1000), TimestampStyles.ShortDateTime) })
      : duration;
    fields.push({ name: text("caseDuration"), value, inline: true });
  }
  fields.push({
    name: text("caseReason"),
    value: moderationCase.reason ? moderationCase.reason.slice(0, 1024) : `*${text("caseNoReason")}*`,
  });
  if (moderationCase.dmSent !== undefined) {
    fields.push({ name: text("caseDm"), value: text(moderationCase.dmSent ? "caseDmSent" : "caseDmNotSent"), inline: true });
  }

  return buildLog({
    // The mod-log is in English; a case shown to a member in their language has no source word.
    source: language === "en" ? LogSource.MODERATION : undefined,
    color: style.color,
    title: text("caseTitle", { number: moderationCase.number, action: actionName(language, moderationCase) }),
    fields,
    notes: moderationCase.updatedAt ? [text("caseEdited")] : [],
    ids: [text("caseFooter", { id: moderationCase.userId })],
    timestamp: moderationCase.createdAt,
  });
}

// Options:
//   poster   posts in log channels (see logs/logChannel.js)
//   store    the CaseStore, to remember where each case was posted
export function createModLog({ poster, store }) {
  return {
    async postCase(guild, moderationCase) {
      // On its own message, so refreshCase() can replace its embed.
      const message = await poster.post(guild, MOD_LOG_SETTINGS, () => ({ embed: buildCaseEmbed(moderationCase) }), {
        alone: true,
        // Its action's channel ("Bans"), else the one for all cases.
        route: caseRoute(moderationCase.action),
      });
      if (message?.id && message.channelId) {
        store.setLogMessage(moderationCase.guildId, moderationCase.number, message.channelId, message.id);
      }
      return message;
    },

    // Updates the case's post after an edit. Returns whether it was updated.
    async refreshCase(guild, moderationCase) {
      if (!moderationCase.logChannelId || !moderationCase.logMessageId) {
        return false;
      }
      return poster.edit(guild, moderationCase.logChannelId, moderationCase.logMessageId, buildCaseEmbed(moderationCase));
    },

    // Posts something that isn't a case (a purge) in the same channel, or in
    // the channel of `route` (see logs/logRoutes.js) or its group when one is picked.
    post: (guild, build, { route = LogRoute.MOD_ACTIONS } = {}) => poster.post(guild, MOD_LOG_SETTINGS, build, { route }),
  };
}

export const noModLog = Object.freeze({
  postCase: async () => undefined,
  refreshCase: async () => false,
  post: async () => undefined,
});

// An entry for a moderation action that isn't a case (lock, slowmode, role or
// nickname changes, purge). `summary` is "**Channel locked** in #general": the
// bold part is the title, the rest goes above the detail lines.
export function buildActionLogEmbed({ moderator, summary, lines = [], color = LogColor.action, source = LogSource.MODERATION }) {
  return buildLog({
    source,
    color,
    heading: summary,
    title: "Moderation action",
    lines,
    author: moderator.tag || moderator.username ? authorOf(moderator) : { name: moderator.id },
    ids: [`Moderator ID ${moderator.id}`],
  });
}
