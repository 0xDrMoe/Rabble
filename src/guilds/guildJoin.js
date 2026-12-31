// What happens when the bot is added to a server.
//
// 1. A brand-new server (no saved settings) gets the country role commands
//    switched off, since most servers don't use them. Admins switch them back
//    on from the dashboard's Permissions page. Servers that already had
//    settings, such as one that removed and re-added the bot, keep theirs.
// 2. The bot posts a short hello in the server's system channel, or the first
//    channel it can talk in. It asks for one thing: press Open dashboard,
//    where five questions set up the basics. Buttons lead to the dashboard
//    and the guide. A bot with no dashboard lists the commands to start with
//    instead. Everything starts off, apart from Rabble updates
//    (news/updatesSuggestion.js). The message always says so and where to
//    turn them off, also when they can't start yet: the server may become a
//    Community server, or let Rabble in, long after this.
// 3. Added without its permissions (Discord's own Add App button and some bot
//    lists do that), the hello opens with that and a button that gives them
//    in one press (guilds/permissionRepair.js). A few missing permissions
//    were left out on purpose: they are named, with the same button.
//
// Discord also sends a "guild create" event when a server comes back after an
// outage, so the message only goes out if the bot joined in the last few
// minutes.

import { messageEmbed, MessageColor } from "../messages/embeds.js";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, PermissionFlagsBits } from "discord.js";
import { linkCommands } from "../commands/commandMentions.js";
import { dashboardButtonRow } from "../commands/dashboard.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { updatesStartByThemselves } from "../news/updatesSuggestion.js";
import { Setting } from "../settings/guildSettings.js";
import { addedWithoutPermissions, missingInvitePermissions, repairButton, repairLink } from "./permissionRepair.js";

export { missingInvitePermissions };

export const COUNTRY_COMMANDS = ["country", "country-help", "country-staff"];
export const RECENT_JOIN_MS = 10 * 60 * 1000;
export const BRAND_COLOR = MessageColor.brand;

const NEEDED = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];

function canPost(channel, me) {
  return channel?.type === ChannelType.GuildText && Boolean(channel.permissionsFor?.(me)?.has(NEEDED));
}

// The system channel if the bot can post there, else the highest text channel it can.
export function pickIntroChannel(guild) {
  const me = guild.members?.me;
  if (!me) {
    return null;
  }
  if (canPost(guild.systemChannel, me)) {
    return guild.systemChannel;
  }
  const channels = [...(guild.channels?.cache?.values() ?? [])]
    .filter((channel) => canPost(channel, me))
    .sort((a, b) => (a.rawPosition ?? a.position ?? 0) - (b.rawPosition ?? b.position ?? 0));
  return channels[0] ?? null;
}

// With no dashboard, the commands to start with, in the order most servers need them.
const SETUP_STEPS = ["joinStepModLog", "joinStepModRole", "joinStepAutomod", "joinStepWelcome", "joinStepTickets"];

// `missing`: the invite permissions the bot lacks here, as readable names.
// `canRepair`: a button under the message gives them in one press.
export function introEmbed({ language, dashboardUrl, countriesOff, updatesOn = false, missing = [], canRepair = false }) {
  const text = (key, values) => linkCommands(translate(language, key, values));
  // Added with no permissions at all: nothing below works until that is fixed, so it comes first.
  const broken = canRepair && addedWithoutPermissions(missing);
  const lines = [];
  if (broken) {
    lines.push(text("joinNoPermissions"));
  }
  lines.push(text("joinIntro"));
  if (dashboardUrl) {
    lines.push(text("joinStart"));
  } else {
    lines.push([`**${translate(language, "joinChecklist")}**`, ...SETUP_STEPS.map((key, index) => `${index + 1}. ${text(key)}`)].join("\n"));
  }
  lines.push(text("joinGuide"));
  if (updatesOn) {
    lines.push(text("joinUpdatesOn"));
  }
  if (missing.length > 0 && !broken) {
    lines.push(translate(language, "joinMissingPermissions", { permissions: missing.join(", ") }));
  }
  // The dashboard's Permissions page shows this where it can be changed.
  if (countriesOff && !dashboardUrl) {
    lines.push(text("joinCountriesOff"));
  }
  return messageEmbed()
    .setColor(BRAND_COLOR)
    .setTitle(translate(language, "joinTitle"))
    .setDescription(lines.join("\n\n"));
}

// Give Rabble its permissions (when some are missing), then Open dashboard and
// Read the guide (when the dashboard is set up). The dashboard button asks for
// the welcome a new server gets (?added=1): the quick setup opens by itself
// until the server has started setting up, and someone who isn't logged in yet
// logs in and lands back on this server (dashboard/public/loginReturn.js).
function joinButtons({ language, dashboardUrl, guildId, repairUrl }) {
  const buttons = [];
  if (repairUrl) {
    buttons.push(repairButton(language, repairUrl));
  }
  if (dashboardUrl) {
    buttons.push(...dashboardButtonRow(`${dashboardUrl}/g/${guildId}?added=1`, translate(language, "dashboardOpen")).components);
    buttons.push(new ButtonBuilder().setURL(`${dashboardUrl}/guide`).setLabel(translate(language, "joinGuideButton")).setEmoji("📖").setStyle(ButtonStyle.Link));
  }
  return buttons.length > 0 ? [new ActionRowBuilder().addComponents(buttons)] : [];
}

export function createGuildJoinHandler({ guildSettings, logger, dashboardUrl, forcedLanguage, now = () => Date.now() }) {
  async function switchOffCountries(guild) {
    if (Object.keys(guildSettings.all(guild.id)).length > 0) {
      return false;
    }
    const rules = Object.fromEntries(
      COUNTRY_COMMANDS.map((name) => [name, { disabled: true, roleIds: [], blockedRoleIds: [], channelIds: [] }]),
    );
    await guildSettings.set(guild.id, Setting.COMMAND_RULES, rules);
    return true;
  }

  async function guildJoined(guild) {
    const joinedAt = guild.joinedTimestamp ?? 0;
    if (now() - joinedAt > RECENT_JOIN_MS) {
      return;
    }
    const countriesOff = await switchOffCountries(guild);
    const missing = missingInvitePermissions(guild.members?.me);
    // How many permissions it arrived without says which way it was added: all of them from the site, none from elsewhere.
    logger.info("Added to a server", { guild: guild.id, members: guild.memberCount, countriesOff, missingPermissions: missing.length });

    const channel = pickIntroChannel(guild);
    if (!channel) {
      return;
    }
    const language = pickLanguage(guild.preferredLocale, forcedLanguage);
    const repairUrl = missing.length > 0 ? repairLink({ dashboardUrl, guildId: guild.id, clientId: guild.client?.user?.id }) : null;
    // Not in a server that chose before, and then removed Rabble and added it again.
    const updatesOn = updatesStartByThemselves(guildSettings, guild.id);
    await channel.send({
      embeds: [introEmbed({ language, dashboardUrl, countriesOff, updatesOn, missing, canRepair: Boolean(repairUrl) })],
      components: joinButtons({ language, dashboardUrl, guildId: guild.id, repairUrl }),
      allowedMentions: { parse: [] },
    });
  }

  return { guildJoined };
}
