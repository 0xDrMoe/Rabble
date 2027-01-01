// The statistics button on a honeypot's warning, and what it shows: how many
// accounts Rabble's honeypots caught in every server together, how many
// servers have one, and a way to add Rabble for whoever likes what they see.
//
// The numbers are totals for all servers: nothing in them says who was caught
// or where (stats/botStats.js keeps the one count). The answer is only ever
// shown to the person who pressed the button.

import { ButtonBuilder, ButtonStyle } from "discord.js";
import { AddSource, addLink } from "../dashboard/public/addSources.js";
import { inviteLink } from "../guilds/invite.js";
import { translate } from "../i18n/i18n.js";
import { buttonRow, card, heading, linkButton, smallPrint } from "../messages/cards.js";
import { MessageColor } from "../messages/embeds.js";
import { Setting } from "../settings/guildSettings.js";
import { normalizeHoneypot } from "./config.js";

// The button's custom ID. Never change it: warnings already posted carry it.
export const STATS_BUTTON_ID = "honeypot:stats";

// The button on the warning, labelled in the warning's language.
export const statsButton = (language) =>
  new ButtonBuilder().setCustomId(STATS_BUTTON_ID).setStyle(ButtonStyle.Secondary).setLabel(translate(language, "honeypotStatsButton")).setEmoji("📊");

// How many servers have a honeypot switched on. `isIn(guildId)` says whether
// the bot is still in a server: settings outlive a bot that was removed, and a
// server without the bot has no honeypot.
export const honeypotServers = (guildSettings, { isIn = () => true } = {}) =>
  guildSettings.guildIds().filter((guildId) => isIn(guildId) && Boolean(normalizeHoneypot(guildSettings.get(guildId, Setting.HONEYPOT)).channelId)).length;

// Where "Add Rabble to a server" leads: the site's own /invite, which says
// the server came through this button (AddSource.HONEYPOT), or Discord's page
// when there is no site.
export function addRabbleLink({ clientId, dashboardUrl }) {
  if (dashboardUrl) {
    return addLink(`${dashboardUrl.replace(/\/+$/, "")}/invite`, AddSource.HONEYPOT);
  }
  return clientId ? inviteLink(clientId) : null;
}

// What the button answers with, in `language`.
//   caught    accounts caught in every server together
//   servers   servers with a honeypot switched on
export function statsMessage({ language, caught, servers, clientId, dashboardUrl }) {
  const text = (key, values) => translate(language, key, values);
  const number = (value) => new Intl.NumberFormat(language).format(Math.max(0, Math.trunc(Number(value) || 0)));
  const addUrl = addRabbleLink({ clientId, dashboardUrl });
  const guideUrl = dashboardUrl ? `${dashboardUrl.replace(/\/+$/, "")}/guide?topic=honeypot` : null;
  const buttons = [addUrl ? linkButton(text("installNudgeAdd"), addUrl, "🦋") : null, guideUrl ? linkButton(text("honeypotStatsGuide"), guideUrl) : null].filter(Boolean);
  return card({
    color: MessageColor.brand,
    parts: [
      heading(text("honeypotStatsTitle")),
      [text("honeypotStatsIntro"), `- ${text("honeypotStatsCaught", { count: number(caught) })}`, `- ${text("honeypotStatsServers", { count: number(servers) })}`].join("\n"),
      ...(addUrl ? [text("honeypotStatsPitch")] : []),
      ...(buttons.length > 0 ? [buttonRow(buttons)] : []),
      smallPrint(text("honeypotStatsNote")),
    ],
  });
}
