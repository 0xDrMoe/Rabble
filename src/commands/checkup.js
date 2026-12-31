// /checkup: what Rabble can't do in this server because it lacks a Discord
// permission, feature by feature (server-wide, per channel, and roles it's set
// to give that sit above its own). The same check as the dashboard's warnings
// (permissions/featureNeeds.js). Staff only (Manage Server), and private.
//
// A bot that was added without its permissions has nothing to report feature
// by feature while everything is still off, so that is said first, with the
// button that gives them in one press (guilds/permissionRepair.js).

import { messageEmbed, MessageColor } from "../messages/embeds.js";
import { replyText } from "../messages/replies.js";
import { ActionRowBuilder, InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { addedWithoutPermissions, missingInvitePermissions, repairButton, repairLink } from "../guilds/permissionRepair.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { result, Status } from "../logs/actionLog.js";
import { problemLines, serverProblems } from "../permissions/botAccess.js";
import { dashboardButtonRow, dashboardLink } from "./dashboard.js";
import { withDescription } from "./moderation.js";

const COMMAND_NAME = "checkup";
// Discord's limit for an embed description, with room for the "and N more" line.
const MAX_DESCRIPTION = 3900;

export function buildCheckupCommandData() {
  return withDescription(
    new SlashCommandBuilder()
      .setName(COMMAND_NAME)
      .setContexts(InteractionContextType.Guild)
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
    "checkupCommandDescription",
  ).toJSON();
}

// Lines joined up to Discord's limit; the rest are counted, never cut.
export function fitLines(language, lines, limit = MAX_DESCRIPTION) {
  const shown = [];
  let length = 0;
  for (const line of lines) {
    if (length + line.length + 1 > limit) {
      break;
    }
    shown.push(line);
    length += line.length + 1;
  }
  const rest = lines.length - shown.length;
  return rest > 0 ? [...shown, translate(language, "checkupMore", { count: rest })].join("\n") : shown.join("\n");
}

// The embed for a server's problems (serverProblems()). `missing`: the invite
// permissions the bot lacks here (missingInvitePermissions()).
export function buildCheckupEmbed(language, guild, problems, { missing = [] } = {}) {
  const required = { features: problems.features.filter((problem) => !problem.optional), rolesTooHigh: problems.rolesTooHigh };
  const optional = { features: problems.features.filter((problem) => problem.optional), rolesTooHigh: [] };
  const requiredLines = problemLines(language, guild, required).map((line) => `• ${line}`);
  const optionalLines = problemLines(language, guild, optional).map((line) => `• ${line}`);
  const embed = messageEmbed().setTitle(translate(language, "checkupTitle"));
  const broken = addedWithoutPermissions(missing);
  if (requiredLines.length === 0 && optionalLines.length === 0 && !broken) {
    return embed.setColor(MessageColor.success).setDescription(translate(language, "checkupAllGood"));
  }
  const parts = [];
  if (broken) {
    parts.push(translate(language, "checkupNoPermissions", { count: missing.length }));
  }
  if (requiredLines.length > 0) {
    parts.push(parts.length > 0 ? "" : null, translate(language, "checkupRequiredIntro", { count: requiredLines.length }), ...requiredLines);
  }
  if (optionalLines.length > 0) {
    parts.push(parts.length > 0 ? "" : null, translate(language, "checkupOptionalIntro"), ...optionalLines);
  }
  embed
    .setColor(broken || requiredLines.length > 0 ? MessageColor.warning : MessageColor.info)
    .setDescription(fitLines(language, parts.filter((part) => part !== null)));
  // The footer explains how to fix the problems listed feature by feature.
  return requiredLines.length > 0 || optionalLines.length > 0 ? embed.setFooter({ text: translate(language, "checkupFooter") }) : embed;
}

// The buttons under the answer: give Rabble its permissions (when it lacks
// any it asks for), then the dashboard.
export function checkupButtons({ language, dashboardUrl, guildId, clientId, missing = [] }) {
  const buttons = [];
  const repairUrl = missing.length > 0 ? repairLink({ dashboardUrl, guildId, clientId }) : null;
  if (repairUrl) {
    buttons.push(repairButton(language, repairUrl));
  }
  const link = dashboardLink(dashboardUrl, guildId);
  if (link) {
    buttons.push(...dashboardButtonRow(link, translate(language, "checkupOpenDashboard")).components);
  }
  return buttons.length > 0 ? [new ActionRowBuilder().addComponents(buttons)] : [];
}

// Options: guildSettings, forcedLanguage, dashboardUrl (may be unset)
export function createCheckupCommand({ guildSettings, forcedLanguage, dashboardUrl }) {
  async function execute(interaction) {
    const language = pickLanguage(interaction.locale, forcedLanguage);
    if (!interaction.inCachedGuild()) {
      await interaction.reply({ content: replyText(Status.REFUSED, "guildOnly", translate(language, "guildOnly")), flags: MessageFlags.Ephemeral });
      return result(Status.REFUSED, "guildOnly");
    }
    const problems = serverProblems(interaction.guild, guildSettings);
    if (!problems.checked) {
      await interaction.reply({ content: replyText(Status.FAILED, "checkupUnknown", translate(language, "checkupUnknown")), flags: MessageFlags.Ephemeral });
      return result(Status.FAILED, "checkupUnknown");
    }
    const missing = missingInvitePermissions(interaction.guild.members?.me);
    await interaction.reply({
      embeds: [buildCheckupEmbed(language, interaction.guild, problems, { missing })],
      components: checkupButtons({ language, dashboardUrl, guildId: interaction.guildId, clientId: interaction.applicationId, missing }),
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return result(Status.SUCCESS);
  }

  return { name: COMMAND_NAME, data: buildCheckupCommandData(), execute };
}
