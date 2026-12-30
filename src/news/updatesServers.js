// The servers a news post in staff channels (channelNews.js) reaches: those
// that picked a channel for Rabble updates and still have the bot (Rabble or
// their own). Never a server that didn't pick one.

import { Setting } from "../settings/guildSettings.js";

// The dashboard's Overview offers a channel to servers without one. Its name
// among the skipped setup steps (Setting.SETUP_SKIPPED) says a server turned
// the offer down.
export const UPDATES_OFFER = "updates";

// For whatever turns the updates off: that answers the offer too, so the
// Overview doesn't make it again.
export async function declineUpdatesOffer(guildSettings, guildId) {
  const skipped = guildSettings.getList(guildId, Setting.SETUP_SKIPPED);
  if (!skipped.includes(UPDATES_OFFER)) {
    await guildSettings.set(guildId, Setting.SETUP_SKIPPED, [...skipped, UPDATES_OFFER]);
  }
}

// Options: guildSettings; discord, the dashboard's Discord API
// (dashboard/discordApi.js); logger. When Discord can't say which servers have
// the bot, every server that picked a channel: the bot skips the ones it isn't in.
export async function updatesGuildIds({ guildSettings, discord, logger }) {
  const picked = guildSettings.guildIds().filter((guildId) => Boolean(guildSettings.get(guildId, Setting.UPDATES_CHANNEL)));
  if (picked.length === 0) {
    return [];
  }
  try {
    const present = await discord.botGuildIds();
    return picked.filter((guildId) => present.has(guildId));
  } catch (error) {
    logger.warn("Couldn't check which servers have the bot for the news", { error });
    return picked;
  }
}
