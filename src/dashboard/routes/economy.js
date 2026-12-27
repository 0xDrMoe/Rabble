// The dashboard's Economy routes: a server's coin settings, its shop and the
// richest members (economy/). Coins are play money: nothing here takes or
// gives real money.
//
// Registered by buildDashboard (../app.js).

import { apiRoleProblem } from "../../community/rolePanels.js";
import { checkEconomyInput, checkItemInput, ECONOMY_LIMITS, InvalidEconomy, MAX_ITEM_DESCRIPTION_LENGTH, MAX_ITEM_NAME_LENGTH, MAX_NAME_LENGTH, MAX_PRICE, MAX_STOCK, SLOT_THREE, SLOT_TWO, STREAK_CAP } from "../../economy/economy.js";
import { limitOf, limitPlanOf } from "../../plans/plans.js";
import { apiMessage, planLimitMessage } from "../apiMessages.js";

const TOP_SIZE = 10;

// Options: discord, economy (EconomyStore), and from buildDashboard
// requireGuild and logAction.
export function registerEconomyRoutes(app, { discord, economy, requireGuild, logAction }) {
  const itemJson = ({ guildId, ...item }) => item;
  const invalid = (reply, error) => {
    if (error instanceof InvalidEconomy) {
      return reply.code(400).send({ error: "bad-economy", message: error.message });
    }
    throw error;
  };
  const itemIdOf = (request) => (/^\d{1,9}$/.test(request.params.itemId) ? Number(request.params.itemId) : null);

  app.get("/api/guilds/:id/economy", async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const { guildId } = access;
    return {
      config: economy.config(guildId),
      items: economy.items(guildId).map(itemJson),
      top: economy.top(guildId, TOP_SIZE),
      totals: economy.totals(guildId),
      limits: {
        ...ECONOMY_LIMITS,
        items: limitOf(guildId, "shopItems"),
        name: MAX_NAME_LENGTH,
        itemName: MAX_ITEM_NAME_LENGTH,
        itemDescription: MAX_ITEM_DESCRIPTION_LENGTH,
        price: MAX_PRICE,
        stock: MAX_STOCK,
        streakCap: STREAK_CAP,
        slotThree: SLOT_THREE,
        slotTwo: SLOT_TWO,
      },
    };
  });

  app.put("/api/guilds/:id/economy", async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const { guildId, session } = access;
    let config;
    try {
      config = checkEconomyInput(request.body);
    } catch (error) {
      return invalid(reply, error);
    }
    const before = economy.config(guildId);
    const saved = economy.setConfig(guildId, config);
    const changes = [
      before.enabled !== saved.enabled ? `Economy: ${saved.enabled ? "on" : "off"}` : null,
      before.games !== saved.games ? `Games: ${saved.games ? "on" : "off"}` : null,
      before.name !== saved.name || before.emoji !== saved.emoji ? `Currency: ${saved.emoji} ${saved.name}` : null,
      before.dailyAmount !== saved.dailyAmount ? `Daily reward: ${saved.dailyAmount}` : null,
      before.streakBonus !== saved.streakBonus ? `Streak bonus: ${saved.streakBonus}` : null,
      before.messageAmount !== saved.messageAmount ? `Per message: ${saved.messageAmount}` : null,
      before.maxBet !== saved.maxBet ? `Highest bet: ${saved.maxBet}` : null,
    ].filter(Boolean);
    if (changes.length > 0) {
      await logAction(guildId, session, "**Economy settings changed**", changes);
    }
    return { config: saved };
  });

  async function saveItem(request, reply, itemId) {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const { guildId, session } = access;
    const current = itemId === null ? undefined : economy.item(guildId, itemId);
    if (itemId !== null && !current) {
      return reply.code(404).send({ error: "not-found", ...apiMessage("economyItemGone") });
    }
    if (!current && economy.items(guildId).length >= limitOf(guildId, "shopItems")) {
      return reply.code(409).send({ error: "items-full", ...planLimitMessage(limitPlanOf(guildId), "shopItems") });
    }
    const [guild, botMember, member] = await Promise.all([discord.guild(guildId), discord.botMember(guildId).catch(() => null), discord.member(guildId, session.userId).catch(() => null)]);
    const highest = (roleIds) => Math.max(0, ...guild.roles.filter((role) => roleIds?.includes(role.id)).map((role) => role.position));
    const checks = { guildId, botTop: highest(botMember?.roles), adminTop: highest(member?.roles), isOwner: guild.owner_id === session.userId };
    const role = (id) => guild.roles.find((entry) => entry.id === id);
    let item;
    try {
      item = checkItemInput(request.body, {
        isRole: (id) => id !== guildId && Boolean(role(id)),
        roleProblem: (id) => apiRoleProblem(role(id), checks)?.replace("so members can't give it to themselves", "so it can't be sold"),
      });
    } catch (error) {
      return invalid(reply, error);
    }
    const saved = economy.saveItem(guildId, current?.id ?? null, item);
    await logAction(guildId, session, `**Shop item ${current ? "changed" : "added"}:** ${saved.name}`, [`${saved.price} coins · <@&${saved.roleId}>`]);
    return { item: itemJson(saved) };
  }

  app.post("/api/guilds/:id/economy/items", (request, reply) => saveItem(request, reply, null));

  app.put("/api/guilds/:id/economy/items/:itemId", (request, reply) => {
    const itemId = itemIdOf(request);
    return itemId === null ? reply.code(404).send({ error: "not-found", ...apiMessage("economyItemGone") }) : saveItem(request, reply, itemId);
  });

  app.delete("/api/guilds/:id/economy/items/:itemId", async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const itemId = itemIdOf(request);
    const removed = itemId === null ? undefined : economy.deleteItem(access.guildId, itemId);
    if (!removed) {
      return reply.code(404).send({ error: "not-found", ...apiMessage("economyItemGone") });
    }
    await logAction(access.guildId, access.session, `**Shop item removed:** ${removed.name}`, []);
    return { ok: true };
  });

  // Empties every balance and streak. { confirm: true }, so a stray request can't.
  app.post("/api/guilds/:id/economy/reset", { config: { rateLimit: { max: 3, timeWindow: "1 minute" } } }, async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    if (request.body?.confirm !== true) {
      return reply.code(400).send({ error: "not-confirmed", ...apiMessage("economyResetConfirm") });
    }
    const members = economy.reset(access.guildId);
    await logAction(access.guildId, access.session, "**Economy reset:** every member's coins and streak cleared", [`${members} members`]);
    return { ok: true, members };
  });
}
