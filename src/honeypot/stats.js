// The button on a honeypot's warning, and what it shows: two cards, only to
// the person who pressed it.
//
//   1. the numbers: this server's (all, the last 7 days, the last catch) and
//      every server's together, with a link to the site's live numbers;
//   2. what a honeypot is, what happens to whoever posts in this one, and a
//      way to add Rabble for whoever wants one in their own server.
//
// The numbers are counts: nothing in them says who was caught, and the totals
// for every server don't say where (stats/botStats.js keeps the one count).
//
// A server's own custom bot shows its server's numbers and the explanation,
// without the other servers, the picture and the links, which are Rabble's.

import { ButtonBuilder, ButtonStyle } from "discord.js";
import { AddSource, addLink } from "../dashboard/public/addSources.js";
import { inviteLink } from "../guilds/invite.js";
import { translate } from "../i18n/i18n.js";
import { beside, buttonRow, card, heading, linkButton, smallPrint, stacked, thumbnail } from "../messages/cards.js";
import { MessageColor } from "../messages/embeds.js";
import { Setting } from "../settings/guildSettings.js";
import { CASE_REASON_START, normalizeHoneypot } from "./config.js";

// The button's custom ID. Never change it: warnings already posted carry it.
export const STATS_BUTTON_ID = "honeypot:stats";

// "Recently" in this server's numbers.
export const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

// The honey jar, drawn for Rabble (public/honeypot.svg is the same drawing).
// Discord keeps its own copy of a picture by its address, so raise the number
// when the file changes.
const PICTURE_PATH = "/honeypot.png?v=1";

const siteOf = (dashboardUrl) => (dashboardUrl ? dashboardUrl.replace(/\/+$/, "") : null);
const formatNumber = (language, value) => new Intl.NumberFormat(language).format(Math.max(0, Math.trunc(Number(value) || 0)));

// The picture beside the warning and the numbers, or null without a public
// site for Discord to fetch it from.
export function honeypotPicture(dashboardUrl) {
  const site = siteOf(dashboardUrl);
  return site?.startsWith("https://") ? thumbnail(`${site}${PICTURE_PATH}`, { alt: "A honey jar" }) : null;
}

// The button on the warning, labelled in the warning's language with how many
// accounts were caught in its server.
export const statsButton = (language, count) =>
  new ButtonBuilder()
    .setCustomId(STATS_BUTTON_ID)
    .setStyle(ButtonStyle.Secondary)
    .setLabel(translate(language, "honeypotCountButton", { count: formatNumber(language, count) }))
    .setEmoji("🍯");

// What the honeypot caught in one server: { total, recent, lastAt }, counted
// from its cases, like "Caught so far" on /honeypot show.
export const caughtHere = (store, guildId, now = Date.now()) => store?.casesStartingWith?.(guildId, CASE_REASON_START, now - RECENT_MS) ?? { total: 0, recent: 0, lastAt: null };

// How many servers have a honeypot switched on. `isIn(guildId)` says whether
// the bot is still in a server: settings outlive a bot that was removed, and a
// server without the bot has no honeypot.
export const honeypotServers = (guildSettings, { isIn = () => true } = {}) =>
  guildSettings.guildIds().filter((guildId) => isIn(guildId) && Boolean(normalizeHoneypot(guildSettings.get(guildId, Setting.HONEYPOT)).channelId)).length;

// Where "Add Rabble to a server" leads: the site's own /invite, which says
// the server came through this button (AddSource.HONEYPOT), or Discord's page
// when there is no site.
export function addRabbleLink({ clientId, dashboardUrl }) {
  const site = siteOf(dashboardUrl);
  if (site) {
    return addLink(`${site}/invite`, AddSource.HONEYPOT);
  }
  return clientId ? inviteLink(clientId) : null;
}

// What the button answers with, in `language`.
//   here        this server: { total, recent, lastAt } from caughtHere()
//   everywhere  every server together: { caught, servers }, or null to leave
//               Rabble out of it (a server's own custom bot)
//   does        what happens to whoever posts there, as a phrase
//               ("they are kicked and …"), or null while it is off
export function statsMessage({ language, here, everywhere, does = null, clientId, dashboardUrl }) {
  const text = (key, values) => translate(language, key, values);
  const number = (value) => formatNumber(language, value);
  const site = everywhere ? siteOf(dashboardUrl) : null;
  const addUrl = everywhere ? addRabbleLink({ clientId, dashboardUrl }) : null;

  const numbers = card({
    color: MessageColor.honeypot,
    parts: [
      beside(
        [
          heading(text("honeypotStatsTitle")),
          [
            `**${text("honeypotStatsHere")}**`,
            `- ${text("honeypotStatsCaught", { count: number(here.total) })}`,
            `- ${text("honeypotStatsWeek", { count: number(here.recent) })}`,
            ...(here.lastAt ? [`- ${text("honeypotStatsLast", { time: `<t:${Math.floor(here.lastAt / 1000)}:R>` })}`] : []),
          ].join("\n"),
        ],
        everywhere ? honeypotPicture(dashboardUrl) : null,
      ),
      ...(everywhere
        ? [[`**${text("honeypotStatsEverywhere")}**`, `- ${text("honeypotStatsCaught", { count: number(everywhere.caught) })}`, `- ${text("honeypotStatsServers", { count: number(everywhere.servers) })}`].join("\n")]
        : []),
      ...(site ? [buttonRow(linkButton(text("honeypotStatsLive"), `${site}/honeypot`, "📈"))] : []),
      smallPrint(text("honeypotStatsNote")),
    ],
  });

  const links = [addUrl ? linkButton(text("installNudgeAdd"), addUrl, "🦋") : null, site ? linkButton(text("honeypotStatsGuide"), `${site}/guide?topic=honeypot`) : null].filter(Boolean);
  const about = card({
    color: everywhere ? MessageColor.brand : MessageColor.honeypot,
    parts: [
      heading(text("honeypotAboutTitle")),
      text("honeypotAboutText"),
      ...(does ? [text("honeypotAboutAction", { action: does })] : []),
      text("honeypotAboutHacked"),
      ...(addUrl ? [text("honeypotStatsPitch")] : []),
      ...(links.length > 0 ? [buttonRow(links)] : []),
    ],
  });
  return stacked(numbers, about);
}
