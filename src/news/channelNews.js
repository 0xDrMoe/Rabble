// Posts Rabble news (newsStore.js) in a staff channel of each server: the one
// it picked (Setting.UPDATES_CHANNEL), or until it chooses, the one where
// Discord posts for its moderators, if Rabble can post there anyway
// (updatesSuggestion.js). No other channel is used instead, and nobody there is
// messaged. Posts ping nobody.
//
// A server picks a channel in Quick setup, on the dashboard's Overview or
// Logging page, or with /settings updates-channel. The button under every post
// (updatesButtons.js), those pages and /settings clear turn updates off. The
// choice is read again right before posting, so one made a moment ago counts.
//
// Every bot process runs this for the servers it looks after
// (guilds/guildScope.js), so a server with its own custom bot gets the post
// from that bot. A server that can't be reached right now (an outage) keeps
// its place and is tried again; one where the bot may not post counts as not
// reached, and its staff are told which permission is missing.

import { servesGuild } from "../guilds/guildScope.js";
import { pickLanguage } from "../i18n/i18n.js";
import { reportIfMissing } from "../permissions/botAccess.js";
import { POST } from "../permissions/featureNeeds.js";
import { canPost } from "../utils/rateLimits.js";
import { channelNewsMessage } from "./newsMessages.js";
import { NEWS_CHECK_EVERY_MS } from "./newsSender.js";
import { updatesTarget } from "./updatesSuggestion.js";

// Between two servers, so a post to many of them doesn't arrive at Discord all at once.
export const CHANNEL_PACE_MS = 250;

// Options: client, guildSettings, store (NewsStore), logger, dashboardUrl,
// forcedLanguage; paceMs and wait (tests)
export function createChannelNews({
  client,
  guildSettings,
  store,
  logger,
  dashboardUrl,
  forcedLanguage,
  paceMs = CHANNEL_PACE_MS,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  let running = false;

  // True when the post is in the server's channel, false when it couldn't be
  // posted, null when it has nowhere to go any more: updates were turned off
  // since the post was written, or the moderators' channel closed to Rabble or
  // opened to members.
  async function postIn(guild, post) {
    const target = updatesTarget(guild, guildSettings);
    if (!target) {
      return null;
    }
    const channel = guild.channels.cache.get(target.channelId);
    if (!channel?.isTextBased?.()) {
      return false;
    }
    if (!canPost(channel, { embeds: true })) {
      reportIfMissing(guild, { feature: "logging", permissions: POST, channel, logger });
      return false;
    }
    try {
      const language = pickLanguage(guild.preferredLocale, forcedLanguage);
      await channel.send(channelNewsMessage(post, { language, dashboardUrl, guildId: guild.id, automatic: target.automatic }));
      return true;
    } catch (error) {
      logger.warn("Couldn't post the news in a staff channel", { postId: post.id, guildId: guild.id, error });
      return false;
    }
  }

  // One post, in every server this process looks after. Returns how many got it.
  async function deliver(post) {
    let sent = 0;
    let failed = 0;
    for (const guildId of store.waitingGuilds(post.id)) {
      const guild = client.guilds.cache.get(guildId);
      // Another process's server, or one that is down right now: its place is kept.
      if (!guild || guild.available === false || !servesGuild(guildId)) {
        continue;
      }
      if (!store.takeGuild(post.id, guildId)) {
        continue;
      }
      const posted = await postIn(guild, post);
      store.channelDone(post.id, posted);
      if (posted === null) {
        continue;
      }
      if (posted) {
        sent += 1;
      } else {
        failed += 1;
      }
      await wait(paceMs);
    }
    if (sent + failed > 0) {
      logger.info("News posted in staff channels", { postId: post.id, sent, failed });
    }
    return sent;
  }

  // One pass over every post some server still waits for. Never runs twice at
  // once. Returns how many servers got something.
  async function sweep() {
    if (running) {
      return 0;
    }
    running = true;
    let sent = 0;
    try {
      for (const post of store.waitingPosts()) {
        sent += await deliver(post);
      }
    } finally {
      running = false;
    }
    return sent;
  }

  let timer = null;
  const check = () => sweep().catch((error) => logger.error("Couldn't post the news in staff channels", { error }));
  return {
    sweep,
    start() {
      clearInterval(timer);
      timer = setInterval(check, NEWS_CHECK_EVERY_MS);
      timer.unref();
      check();
    },
    stop: () => clearInterval(timer),
  };
}
