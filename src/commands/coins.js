// The server economy in Discord. Coins are play money (economy/economy.js).
//
//   /coins balance [member]        how many coins someone has
//   /coins daily                   the daily reward (more for a streak)
//   /coins pay member amount       give some of your coins to a member
//   /coins top                     the richest members
//   /coins shop                    what coins buy on this server
//   /coins buy item                buy a role from the shop
//   /coins flip amount side        bet on a coin flip          (games on)
//   /coins dice amount             roll two dice against Rabble (games on)
//   /coins slots amount            spin three reels             (games on)
//   /coins give member amount      staff: add coins    (Manage Server)
//   /coins take member amount      staff: remove coins (Manage Server)
//
// Settings and the shop are on the dashboard's Economy page.

import { randomInt as cryptoRandomInt } from "node:crypto";
import { InteractionContextType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";
import { dayOf, DAY_MS, MAX_PRICE, playDice, playFlip, playSlots, Side, STREAK_CAP } from "../economy/economy.js";
import { BuyProblem } from "../economy/economyStore.js";
import { discordLocalizations, pickLanguage, translate } from "../i18n/i18n.js";
import { result, Status } from "../logs/actionLog.js";
import { messageEmbed, MessageColor } from "../messages/embeds.js";
import { replyText } from "../messages/replies.js";
import { isModeratorRole } from "../permissions/moderatorPermissions.js";
import { addRoles } from "../utils/memberRoles.js";
import { withDescription } from "./moderation.js";

const COMMAND_NAME = "coins";
const TOP_SIZE = 10;
// The most staff can add or take in one go.
const MAX_GRANT = MAX_PRICE;
const choice = (key, value) => ({ name: translate("en", key), name_localizations: discordLocalizations(key), value });

export function buildCoinsCommandData() {
  const command = new SlashCommandBuilder().setName(COMMAND_NAME).setContexts(InteractionContextType.Guild);
  const member = (key, required = true) => (option) => withDescription(option.setName("member"), key).setRequired(required);
  const amount = (key, max) => (option) => withDescription(option.setName("amount"), key).setRequired(true).setMinValue(1).setMaxValue(max);
  return withDescription(command, "coinsCommandDescription")
    .addSubcommand((sub) => withDescription(sub.setName("balance"), "coinsBalanceDescription").addUserOption(member("coinsBalanceMemberOptionDescription", false)))
    .addSubcommand((sub) => withDescription(sub.setName("daily"), "coinsDailyDescription"))
    .addSubcommand((sub) => withDescription(sub.setName("pay"), "coinsPayDescription").addUserOption(member("coinsPayMemberOptionDescription")).addIntegerOption(amount("coinsPayAmountOptionDescription", MAX_GRANT)))
    .addSubcommand((sub) => withDescription(sub.setName("top"), "coinsTopDescription"))
    .addSubcommand((sub) => withDescription(sub.setName("shop"), "coinsShopDescription"))
    .addSubcommand((sub) =>
      withDescription(sub.setName("buy"), "coinsBuyDescription").addIntegerOption((option) => withDescription(option.setName("item"), "coinsBuyItemOptionDescription").setRequired(true).setAutocomplete(true)),
    )
    .addSubcommand((sub) =>
      withDescription(sub.setName("flip"), "coinsFlipDescription")
        .addIntegerOption(amount("coinsBetOptionDescription", 1_000_000))
        .addStringOption((option) =>
          withDescription(option.setName("side"), "coinsFlipSideOptionDescription")
            .setRequired(true)
            .addChoices(choice("coinsSideHeads", Side.HEADS), choice("coinsSideTails", Side.TAILS)),
        ),
    )
    .addSubcommand((sub) => withDescription(sub.setName("dice"), "coinsDiceDescription").addIntegerOption(amount("coinsBetOptionDescription", 1_000_000)))
    .addSubcommand((sub) => withDescription(sub.setName("slots"), "coinsSlotsDescription").addIntegerOption(amount("coinsBetOptionDescription", 1_000_000)))
    .addSubcommand((sub) => withDescription(sub.setName("give"), "coinsGiveDescription").addUserOption(member("coinsGrantMemberOptionDescription")).addIntegerOption(amount("coinsGrantAmountOptionDescription", MAX_GRANT)))
    .addSubcommand((sub) => withDescription(sub.setName("take"), "coinsTakeDescription").addUserOption(member("coinsGrantMemberOptionDescription")).addIntegerOption(amount("coinsGrantAmountOptionDescription", MAX_GRANT)))
    .toJSON();
}

// Options: store (economy/economyStore.js), forcedLanguage, logger,
//   randomInt (min, max excluded), now
export function createCoinsCommand({ store, forcedLanguage, logger, randomInt = cryptoRandomInt, now = Date.now }) {
  async function execute(interaction) {
    const language = pickLanguage(interaction.locale, forcedLanguage);
    const text = (key, values) => translate(language, key, values);
    const number = (value) => new Intl.NumberFormat(language).format(value);
    const say = async (payload, publicly) => {
      const message = { ...payload, allowedMentions: { parse: [] } };
      await interaction.reply(publicly ? message : { ...message, flags: MessageFlags.Ephemeral });
    };
    // A plain answer. Refusals are private; results everyone enjoys are public.
    const answer = async (status, key, values = {}, { publicly = false, extra = "" } = {}) => {
      await say({ content: `${replyText(status, key, text(key, values))}${extra}` }, publicly);
      return result(status, key, values);
    };
    if (!interaction.inCachedGuild()) {
      return answer(Status.REFUSED, "guildOnly");
    }
    const guildId = interaction.guildId;
    const config = store.config(guildId, now());
    if (!config.enabled) {
      return answer(Status.REFUSED, "coinsOff");
    }
    const coins = (value) => `${config.emoji} **${number(value)}** ${config.name}`;
    const userId = interaction.user.id;
    const subcommand = interaction.options.getSubcommand();

    // Another member as the target of pay, give and take: a real person, in the server.
    const target = () => {
      const user = interaction.options.getUser("member", true);
      return user.bot ? null : user;
    };

    async function game(play, describe) {
      if (!config.games) {
        return answer(Status.REFUSED, "coinsGamesOff");
      }
      const bet = interaction.options.getInteger("amount", true);
      if (bet > config.maxBet) {
        return answer(Status.REFUSED, "coinsBetTooHigh", { max: coins(config.maxBet) });
      }
      if (store.account(guildId, userId).balance < bet) {
        return answer(Status.REFUSED, "coinsNotEnough", { balance: coins(store.account(guildId, userId).balance) });
      }
      const round = play(bet);
      const balance = store.settle(guildId, userId, bet, round.payout);
      if (balance === undefined) {
        return answer(Status.REFUSED, "coinsNotEnough", { balance: coins(store.account(guildId, userId).balance) });
      }
      const outcome = round.payout > bet ? "coinsWon" : round.payout === bet ? "coinsDraw" : "coinsLost";
      const line = text(outcome, { amount: coins(round.payout > bet ? round.payout - bet : bet), balance: coins(balance) });
      await say({ content: `${describe(round)}\n${line}` }, true);
      return result(Status.SUCCESS, outcome, { game: subcommand, bet, payout: round.payout });
    }

    switch (subcommand) {
      case "balance": {
        const user = interaction.options.getUser("member") ?? interaction.user;
        const account = store.account(guildId, user.id);
        const own = user.id === userId;
        const claimed = account.dailyDay !== null && account.dailyDay >= dayOf(now());
        const lines = [
          text("coinsBalanceLine", { balance: coins(account.balance), rank: number(store.rank(guildId, account.balance)) }),
          text("coinsEarnedLine", { earned: coins(account.earned) }),
          own ? text(claimed ? "coinsDailyClaimedLine" : "coinsDailyReadyLine", { streak: number(account.streak) }) : null,
        ].filter(Boolean);
        await say({ embeds: [messageEmbed({ color: MessageColor.info, title: text("coinsBalanceTitle", { user: user.displayName ?? user.username }), description: lines.join("\n") })] }, false);
        return result(Status.SUCCESS, "coinsBalanceTitle", { user: user.id });
      }
      case "daily": {
        const today = dayOf(now());
        const claimed = store.claimDaily(guildId, userId, today, config);
        if (!claimed) {
          return answer(Status.REFUSED, "coinsDailyAlready", { time: `<t:${(today + 1) * (DAY_MS / 1000)}:R>` });
        }
        const values = { reward: coins(claimed.reward), streak: number(claimed.streak), balance: coins(claimed.balance) };
        const more = config.streakBonus > 0 && claimed.streak < STREAK_CAP ? `\n${text("coinsDailyStreakHint", { bonus: coins(config.streakBonus) })}` : "";
        return answer(Status.SUCCESS, "coinsDailyDone", values, { publicly: true, extra: more });
      }
      case "pay": {
        const user = target();
        const amount = interaction.options.getInteger("amount", true);
        // Someone who isn't in the server could never spend them here.
        if (!user || user.id === userId || !interaction.options.getMember("member")) {
          return answer(Status.REFUSED, "coinsBadTarget");
        }
        const moved = store.transfer(guildId, userId, user.id, amount);
        if (!moved) {
          return answer(Status.REFUSED, "coinsNotEnough", { balance: coins(store.account(guildId, userId).balance) });
        }
        return answer(Status.SUCCESS, "coinsPaid", { amount: coins(amount), user: `<@${user.id}>`, balance: coins(moved.from) }, { publicly: true });
      }
      case "top": {
        const rows = store.top(guildId, TOP_SIZE);
        if (rows.length === 0) {
          return answer(Status.SUCCESS, "coinsTopEmpty");
        }
        const lines = rows.map((row, index) => `**${index + 1}.** <@${row.userId}> · ${coins(row.balance)}`);
        const mine = store.account(guildId, userId);
        const footer = [text("coinsTopFooter", { rank: number(store.rank(guildId, mine.balance)), balance: `${number(mine.balance)} ${config.name}` })];
        await say({ embeds: [messageEmbed({ color: MessageColor.info, title: text("coinsTopTitle", { server: interaction.guild.name }), description: lines.join("\n"), footer })] }, true);
        return result(Status.SUCCESS, "coinsTopTitle", {});
      }
      case "shop": {
        const items = store.items(guildId);
        if (items.length === 0) {
          return answer(Status.SUCCESS, "coinsShopEmpty");
        }
        const fields = items.map((item) => ({
          name: `${item.name} · ${number(item.price)} ${config.name}`,
          value: [
            item.description || null,
            text("coinsShopRole", { role: `<@&${item.roleId}>` }),
            item.stock === null ? null : text(item.sold >= item.stock ? "coinsShopSoldOut" : "coinsShopLeft", { left: number(Math.max(0, item.stock - item.sold)) }),
          ]
            .filter(Boolean)
            .join("\n"),
        }));
        await say({ embeds: [messageEmbed({ color: MessageColor.info, title: text("coinsShopTitle", { server: interaction.guild.name }), description: text("coinsShopHelp"), fields })] }, false);
        return result(Status.SUCCESS, "coinsShopTitle", {});
      }
      case "buy": {
        const item = store.item(guildId, interaction.options.getInteger("item", true));
        if (!item) {
          return answer(Status.REFUSED, "coinsItemGone");
        }
        if (interaction.member.roles.cache.has(item.roleId)) {
          return answer(Status.REFUSED, "coinsAlreadyOwned", { role: `<@&${item.roleId}>` });
        }
        // Checked before any coins move: a role that can't be given is never sold.
        const role = interaction.guild.roles.cache.get(item.roleId);
        if (!role?.editable || role.managed || isModeratorRole(role)) {
          logger?.warn?.("A shop item's role can't be given", { guildId, item: item.id });
          return answer(Status.FAILED, "coinsRoleUnavailable");
        }
        const bought = store.buy(guildId, userId, item.id);
        if (bought.problem) {
          const key = { [BuyProblem.GONE]: "coinsItemGone", [BuyProblem.SOLD_OUT]: "coinsSoldOut", [BuyProblem.TOO_POOR]: "coinsCantAfford" }[bought.problem];
          return answer(Status.REFUSED, key, { price: coins(item.price), balance: coins(store.account(guildId, userId).balance) });
        }
        try {
          await addRoles(interaction.member, [role.id], `Bought "${item.name}" in the shop`);
        } catch (error) {
          store.refund(guildId, userId, item);
          logger?.warn?.("Couldn't give a bought role; the coins went back", { guildId, item: item.id, error });
          return answer(Status.FAILED, "coinsRoleUnavailable");
        }
        return answer(Status.SUCCESS, "coinsBought", { item: item.name, role: `<@&${role.id}>`, price: coins(item.price), balance: coins(bought.balance) }, { publicly: true });
      }
      case "flip": {
        const side = interaction.options.getString("side", true);
        return game(
          (bet) => playFlip(bet, side, randomInt),
          (round) => text("coinsFlipResult", { side: text(round.landed === Side.HEADS ? "coinflipHeads" : "coinflipTails") }),
        );
      }
      case "dice":
        return game(
          (bet) => playDice(bet, randomInt),
          (round) => text("coinsDiceResult", { yours: `${round.yours[0]} + ${round.yours[1]} = ${round.yours[0] + round.yours[1]}`, mine: `${round.mine[0]} + ${round.mine[1]} = ${round.mine[0] + round.mine[1]}` }),
        );
      case "slots":
        return game(
          (bet) => playSlots(bet, randomInt),
          (round) => `🎰 ${round.reels.join(" ")}`,
        );
      case "give":
      case "take": {
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
          return answer(Status.REFUSED, "modNoPermission", { permission: text("permManageGuild") });
        }
        const user = target();
        if (!user) {
          return answer(Status.REFUSED, "coinsBadTarget");
        }
        const amount = interaction.options.getInteger("amount", true);
        const balance = store.add(guildId, user.id, subcommand === "give" ? amount : -amount);
        return answer(Status.SUCCESS, subcommand === "give" ? "coinsGiven" : "coinsTaken", { amount: coins(amount), user: `<@${user.id}>`, balance: coins(balance) });
      }
    }
    return undefined;
  }

  async function autocomplete(interaction) {
    const typed = String(interaction.options.getFocused() ?? "").toLowerCase();
    const config = store.config(interaction.guildId, now());
    const choices = config.enabled
      ? store
          .items(interaction.guildId)
          .filter((item) => !typed || item.name.toLowerCase().includes(typed))
          .slice(0, 25)
          .map((item) => ({ name: `${item.name} · ${item.price} ${config.name}`.slice(0, 100), value: item.id }))
      : [];
    await interaction.respond(choices);
  }

  return { name: COMMAND_NAME, data: buildCoinsCommandData(), execute, autocomplete };
}
