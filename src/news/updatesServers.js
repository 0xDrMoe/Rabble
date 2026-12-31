// The servers a news post in staff channels (channelNews.js) is for:
//
//   picked      picked a channel for Rabble updates;
//   automatic   haven't chosen yet, and Rabble can already post where Discord
//               posts for their moderators (updatesSuggestion.js).
//
// Both only while they have the bot (Rabble or their own), and never a server
// that turned updates off.
//
// Only the bot sees at a glance where it can post, so it tells the dashboard
// which servers are automatic (automaticGuildIds, saved as UPDATES_REPORT in
// stats/botHealth.js). Right before posting it looks again, in every server.

import { servesGuild } from "../guilds/guildScope.js";
import { Setting } from "../settings/guildSettings.js";
import { updatesUndecided } from "./updatesChoice.js";
import { automaticUpdatesChannel } from "./updatesSuggestion.js";

// The bot's report: { guildIds }.
export const UPDATES_REPORT = "updates";

// For the bot: which of `guilds` (discord.js servers) are automatic now.
export const automaticGuildIds = (guilds, guildSettings) =>
  [...guilds].filter((guild) => guild.available !== false && servesGuild(guild.id) && automaticUpdatesChannel(guild, guildSettings)).map((guild) => guild.id);

// For the dashboard: the servers the bot last reported as automatic, as a Set.
// `health`: BotHealthStore.
export const automaticReported = (health) => new Set(health.readHealth(UPDATES_REPORT)?.report.guildIds ?? []);

// For the dashboard: whether a server gets no updates and has yet to say
// whether it wants them. Those are the ones it asks (the Overview's card, and
// next to the news on the site). `automatic`: automaticReported().
export const updatesMissing = (guildSettings, guildId, automatic) => updatesUndecided(guildSettings, guildId) && !automatic.has(guildId);

// For the dashboard: { picked, automatic }, two lists of server IDs.
// Options: guildSettings; health (BotHealthStore); discord, the dashboard's
// Discord API (dashboard/discordApi.js); logger. When Discord can't say which
// servers have the bot, none is left out: the bot skips the ones it isn't in.
export async function updatesAudience({ guildSettings, health, discord, logger }) {
  const audience = {
    picked: guildSettings.guildIds().filter((guildId) => Boolean(guildSettings.get(guildId, Setting.UPDATES_CHANNEL))),
    // Without the ones that chose since the bot last looked.
    automatic: [...automaticReported(health)].filter((guildId) => updatesUndecided(guildSettings, guildId)),
  };
  if (audience.picked.length + audience.automatic.length === 0) {
    return audience;
  }
  try {
    const present = await discord.botGuildIds();
    const here = (guildIds) => guildIds.filter((guildId) => present.has(guildId));
    return { picked: here(audience.picked), automatic: here(audience.automatic) };
  } catch (error) {
    logger.warn("Couldn't check which servers have the bot for the news", { error });
    return audience;
  }
}
