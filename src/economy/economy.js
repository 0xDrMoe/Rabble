// The server economy: members earn coins by chatting and with a daily reward,
// spend them on roles in the server's shop, pay each other, and (when the
// server switches games on) play coin flip, dice and slots with them.
//
// Coins are play money. They can't be bought, sold, cashed out or moved
// between servers, and nothing here may ever tie them to a payment: that is
// what keeps the games a toy and not gambling.
//
// This file is the shared rules: a server's settings, what a shop item may
// look like, the daily reward and the games. See economyStore.js for the data,
// commands/coins.js for Discord and dashboard/routes/economy.js for the page.

import { ceilingFor } from "../dashboard/public/planLimits.js";

export const MAX_ITEMS = ceilingFor("shopItems");
export const MAX_BALANCE = 1_000_000_000_000;
export const MAX_NAME_LENGTH = 20; // the currency's name
export const MAX_ITEM_NAME_LENGTH = 40;
export const MAX_ITEM_DESCRIPTION_LENGTH = 150;
export const MAX_PRICE = 100_000_000;
export const MAX_STOCK = 100_000;
// Chatting earns at most once in this long, so spam earns nothing.
export const MESSAGE_COOLDOWN_MS = 60 * 1000;
// The daily streak stops adding to the reward after this many days in a row.
export const STREAK_CAP = 7;
export const DAY_MS = 24 * 60 * 60 * 1000;

const LIMITS = Object.freeze({
  dailyAmount: { min: 0, max: 100_000, fallback: 100 },
  streakBonus: { min: 0, max: 10_000, fallback: 10 },
  messageAmount: { min: 0, max: 100, fallback: 2 },
  maxBet: { min: 1, max: 1_000_000, fallback: 500 },
});
export const ECONOMY_LIMITS = LIMITS;

export const DEFAULT_ECONOMY = Object.freeze({
  enabled: false,
  name: "coins",
  emoji: "🪙",
  dailyAmount: LIMITS.dailyAmount.fallback,
  streakBonus: LIMITS.streakBonus.fallback,
  messageAmount: LIMITS.messageAmount.fallback,
  games: false,
  maxBet: LIMITS.maxBet.fallback,
});

const isId = (value) => typeof value === "string" && /^\d{17,20}$/.test(value);
const wholeIn = (value, { min, max }) => Number.isInteger(value) && value >= min && value <= max;
// One emoji (or a short symbol), never markdown or a mention.
const cleanEmoji = (value) => (typeof value === "string" && value.trim().length > 0 && value.trim().length <= 8 && !/[<>@#`*_~|\\\s]/.test(value.trim()) ? value.trim() : null);
const cleanName = (value) => (typeof value === "string" ? value.replace(/[`*_~|<>@#&\\]/g, "").replace(/\s+/g, " ").trim() : "");

// A saved value as full settings. Never throws: anything odd falls back.
export function normalizeEconomy(value) {
  const saved = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const number = (key) => (wholeIn(saved[key], LIMITS[key]) ? saved[key] : LIMITS[key].fallback);
  const name = cleanName(saved.name);
  return {
    enabled: saved.enabled === true,
    name: name && name.length <= MAX_NAME_LENGTH ? name : DEFAULT_ECONOMY.name,
    emoji: cleanEmoji(saved.emoji) ?? DEFAULT_ECONOMY.emoji,
    dailyAmount: number("dailyAmount"),
    streakBonus: number("streakBonus"),
    messageAmount: number("messageAmount"),
    games: saved.games === true,
    maxBet: number("maxBet"),
  };
}

export class InvalidEconomy extends Error {}

const SETTING_FIELDS = Object.keys(DEFAULT_ECONOMY);

// Checks settings sent by the dashboard. Returns them cleaned or throws
// InvalidEconomy with a message for the person.
export function checkEconomyInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !SETTING_FIELDS.includes(key))) {
    throw new InvalidEconomy("Those aren't economy settings.");
  }
  if (typeof body.enabled !== "boolean" || typeof body.games !== "boolean") {
    throw new InvalidEconomy("The switches are on or off.");
  }
  const name = cleanName(body.name);
  if (!name || name.length > MAX_NAME_LENGTH || name !== String(body.name).trim()) {
    throw new InvalidEconomy(`The currency's name is 1 to ${MAX_NAME_LENGTH} plain characters.`);
  }
  const emoji = cleanEmoji(body.emoji);
  if (!emoji) {
    throw new InvalidEconomy("Pick one emoji for the currency.");
  }
  const labels = { dailyAmount: "The daily reward", streakBonus: "The streak bonus", messageAmount: "Coins per message", maxBet: "The highest bet" };
  for (const [key, label] of Object.entries(labels)) {
    if (!wholeIn(body[key], LIMITS[key])) {
      throw new InvalidEconomy(`${label} is a whole number from ${LIMITS[key].min} to ${LIMITS[key].max.toLocaleString("en")}.`);
    }
  }
  return { enabled: body.enabled, name, emoji, dailyAmount: body.dailyAmount, streakBonus: body.streakBonus, messageAmount: body.messageAmount, games: body.games, maxBet: body.maxBet };
}

const ITEM_FIELDS = ["name", "description", "price", "roleId", "stock"];

// Checks a shop item sent by the dashboard. `isRole(id)`: a role of the
// server; `roleProblem(id)`: why the role can't be sold (text), or undefined.
export function checkItemInput(body, { isRole, roleProblem }) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !ITEM_FIELDS.includes(key))) {
    throw new InvalidEconomy("That isn't a shop item.");
  }
  const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
  if (!name || name.length > MAX_ITEM_NAME_LENGTH) {
    throw new InvalidEconomy(`The item's name is 1 to ${MAX_ITEM_NAME_LENGTH} characters.`);
  }
  const description = typeof body.description === "string" ? body.description.replace(/\s+/g, " ").trim() : "";
  if (description.length > MAX_ITEM_DESCRIPTION_LENGTH) {
    throw new InvalidEconomy(`The description is at most ${MAX_ITEM_DESCRIPTION_LENGTH} characters.`);
  }
  if (!wholeIn(body.price, { min: 1, max: MAX_PRICE })) {
    throw new InvalidEconomy(`The price is a whole number from 1 to ${MAX_PRICE.toLocaleString("en")}.`);
  }
  if (!isId(body.roleId) || !isRole(body.roleId)) {
    throw new InvalidEconomy("Pick the role this item gives.");
  }
  const problem = roleProblem(body.roleId);
  if (problem) {
    throw new InvalidEconomy(problem);
  }
  const stock = body.stock ?? null;
  if (stock !== null && !wholeIn(stock, { min: 1, max: MAX_STOCK })) {
    throw new InvalidEconomy(`The stock is empty for no limit, or a whole number from 1 to ${MAX_STOCK.toLocaleString("en")}.`);
  }
  return { name, description, price: body.price, roleId: body.roleId, stock };
}

// Which day a time falls on (UTC), as a whole number.
export const dayOf = (time) => Math.floor(time / DAY_MS);

// The streak a daily claim on `today` makes: one more when they claimed
// yesterday, else it starts over.
export const nextStreak = (lastDay, streak, today) => (lastDay === today - 1 ? Math.max(1, streak) + 1 : 1);

// What a daily claim pays on that day of a streak.
export const dailyReward = (config, streak) => config.dailyAmount + (Math.min(streak, STREAK_CAP) - 1) * config.streakBonus;

// The games. Each takes the bet and `randomInt(min, max)` (max excluded) and
// returns { payout, ... }: `payout` is what comes back in total (0 = the bet
// is lost, the bet itself = a draw).
export const Side = Object.freeze({ HEADS: "heads", TAILS: "tails" });

export function playFlip(bet, side, randomInt) {
  const landed = randomInt(0, 2) === 0 ? Side.HEADS : Side.TAILS;
  return { landed, payout: landed === side ? bet * 2 : 0 };
}

// Two dice each; the higher total wins, a tie gives the bet back.
export function playDice(bet, randomInt) {
  const roll = () => [randomInt(1, 7), randomInt(1, 7)];
  const yours = roll();
  const mine = roll();
  const [a, b] = [yours[0] + yours[1], mine[0] + mine[1]];
  return { yours, mine, payout: a > b ? bet * 2 : a === b ? bet : 0 };
}

export const SLOT_SYMBOLS = Object.freeze(["🍒", "🍋", "🔔", "⭐", "💎", "🦋"]);
export const SLOT_THREE = 10;
export const SLOT_TWO = 1.5;

// Three reels: three alike pays 10 times the bet, two alike 1.5 times.
export function playSlots(bet, randomInt) {
  const reels = [0, 1, 2].map(() => SLOT_SYMBOLS[randomInt(0, SLOT_SYMBOLS.length)]);
  const alike = new Set(reels).size;
  return { reels, payout: alike === 1 ? bet * SLOT_THREE : alike === 2 ? Math.floor(bet * SLOT_TWO) : 0 };
}
