// A server someone manages that removed the bot: what the dashboard shows in
// its place, and the one optional question it asks ("What was missing?").
//
//   GET  /api/guilds/:id/removed  { removed: false }, or what the page needs
//   POST /api/guilds/:id/removed  the answer: { reason, note }
//
// The other routes of a server refuse once the bot is gone (requireGuild), so
// these two check the person themselves: logged in, and able to manage the
// server in Discord. Anyone else gets the same answer as for a server that
// still has the bot. Answers are kept without the person or the server
// (stats/removalAnswers.js). Nothing is ever sent in Discord.
//
// Registered by buildDashboard (../app.js).

import { DEPARTED_GRACE_DAYS } from "../../guilds/departedGuilds.js";
import { REMOVAL_REASONS } from "../public/removalReasons.js";

const DISCORD_ID = /^\d{17,20}$/;

// Options: discord, removals (RemovalAnswers), logger, and from buildDashboard
// requireSession, knownGuilds and withDiscordLogin.
export function registerRemovedRoutes(app, { discord, removals, requireSession, knownGuilds, withDiscordLogin, logger }) {
  // { guild, removal }, null when this person has nothing to be told, or
  // undefined after replying.
  async function removedGuild(request, reply) {
    const session = requireSession(request, reply);
    if (!session) {
      return undefined;
    }
    const guildId = request.params.id;
    const removal = DISCORD_ID.test(guildId) ? removals.removal(guildId) : null;
    if (!removal) {
      return null;
    }
    const guilds = await withDiscordLogin(session, reply, () => knownGuilds(session));
    if (reply.sent) {
      return undefined;
    }
    const guild = guilds.find((entry) => entry.id === guildId && entry.manage);
    return guild ? { guild, removal } : null;
  }

  app.get("/api/guilds/:id/removed", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const found = await removedGuild(request, reply);
    if (reply.sent) {
      return reply;
    }
    if (!found) {
      return { removed: false };
    }
    // The bot says so the moment it happens; Discord's list of its servers is
    // kept for a while, so it is read again when it still has this one.
    const { guild, removal } = found;
    if ((await discord.botGuildIds().catch(() => null))?.has(guild.id)) {
      discord.forgetBotGuilds?.();
    }
    return { removed: true, id: guild.id, name: guild.name, icon: guild.icon, keptDays: DEPARTED_GRACE_DAYS, ask: !removal.answered };
  });

  app.post("/api/guilds/:id/removed", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const found = await removedGuild(request, reply);
    if (reply.sent) {
      return reply;
    }
    if (!found) {
      return reply.code(404).send({ error: "not-found" });
    }
    const { reason, note = null } = request.body ?? {};
    if (!REMOVAL_REASONS.includes(reason) || (note !== null && typeof note !== "string")) {
      return reply.code(400).send({ error: "bad-reason" });
    }
    // False when someone else who manages the server answered first: fine too.
    const saved = removals.answer(found.guild.id, { reason, note });
    if (saved) {
      logger.info("Someone said why their server removed the bot", { reason });
    }
    return { ok: true };
  });
}
