import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoinsCommand } from "../src/commands/coins.js";
import { buildDashboard } from "../src/dashboard/app.js";
import { createMessageEarnings } from "../src/economy/earn.js";
import { checkEconomyInput, checkItemInput, dailyReward, dayOf, DAY_MS, DEFAULT_ECONOMY, InvalidEconomy, MAX_BALANCE, MESSAGE_COOLDOWN_MS, nextStreak, normalizeEconomy, playDice, playFlip, playSlots, SLOT_SYMBOLS, STREAK_CAP } from "../src/economy/economy.js";
import { BuyProblem, EconomyStore } from "../src/economy/economyStore.js";
import { USER_TABLES } from "../src/members/privacyRequests.js";
import { CaseStore } from "../src/moderation/caseStore.js";
import { GuildSettings } from "../src/settings/guildSettings.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { fakeLogger } from "./helpers/fakes.js";

const GUILD = "900000000000000001";
const OTHER_GUILD = "900000000000000002";
const VIP = "700000000000000001";
const MODS = "700000000000000002";
const BOT_ROLE = "700000000000000009";
const ALICE = "300000000000000001";
const BOB = "300000000000000002";
const OWNER = "300000000000000003";

const ON = { ...DEFAULT_ECONOMY, enabled: true, games: true };
// A "random" that hands out the listed numbers in turn.
const fixed = (...values) => {
  let index = 0;
  return () => values[index++ % values.length];
};

describe("economy rules", () => {
  it("is off, with games off, until a server turns it on", () => {
    expect(normalizeEconomy(null)).toEqual(DEFAULT_ECONOMY);
    expect(DEFAULT_ECONOMY).toMatchObject({ enabled: false, games: false });
    expect(normalizeEconomy({ enabled: true, name: "<@&1> gems", emoji: "**", dailyAmount: -5, maxBet: 1.5 })).toMatchObject({ enabled: true, name: "1 gems", emoji: "🪙", dailyAmount: 100, maxBet: 500 });
  });

  it("checks settings from the dashboard", () => {
    expect(checkEconomyInput({ ...ON, name: "petals", emoji: "🌸" })).toMatchObject({ name: "petals", emoji: "🌸", enabled: true });
    for (const bad of [{ price: 1 }, { name: "" }, { name: "x".repeat(21) }, { name: "**bold**" }, { emoji: "<:a:1>" }, { emoji: "" }, { dailyAmount: 100_001 }, { messageAmount: 0.5 }, { maxBet: 0 }, { enabled: "yes" }]) {
      expect(() => checkEconomyInput({ ...ON, ...bad }), JSON.stringify(bad)).toThrow(InvalidEconomy);
    }
  });

  it("checks shop items, and refuses roles that can't be sold", () => {
    const checks = { isRole: (id) => [VIP, MODS].includes(id), roleProblem: (id) => (id === MODS ? "@Mods has moderator permissions." : undefined) };
    const item = { name: " VIP  pass ", description: "", price: 500, roleId: VIP, stock: null };
    expect(checkItemInput(item, checks)).toEqual({ name: "VIP pass", description: "", price: 500, roleId: VIP, stock: null });
    for (const bad of [{ name: "" }, { price: 0 }, { price: 1.5 }, { roleId: MODS }, { roleId: "700000000000000077" }, { stock: 0 }, { extra: true }]) {
      expect(() => checkItemInput({ ...item, ...bad }, checks), JSON.stringify(bad)).toThrow(InvalidEconomy);
    }
  });

  it("grows the daily reward with a streak, up to the cap", () => {
    expect(nextStreak(null, 0, 100)).toBe(1);
    expect(nextStreak(99, 3, 100)).toBe(4);
    expect(nextStreak(98, 3, 100)).toBe(1);
    expect(dailyReward(ON, 1)).toBe(100);
    expect(dailyReward(ON, 3)).toBe(120);
    expect(dailyReward(ON, STREAK_CAP + 20)).toBe(100 + (STREAK_CAP - 1) * 10);
    expect(dayOf(DAY_MS * 5 + 1)).toBe(5);
  });

  it("pays the games as written", () => {
    expect(playFlip(50, "heads", fixed(0))).toEqual({ landed: "heads", payout: 100 });
    expect(playFlip(50, "heads", fixed(1))).toEqual({ landed: "tails", payout: 0 });
    expect(playDice(50, fixed(6, 5, 1, 2))).toMatchObject({ yours: [6, 5], mine: [1, 2], payout: 100 });
    expect(playDice(50, fixed(1, 2, 2, 1)).payout).toBe(50);
    expect(playDice(50, fixed(1, 1, 6, 6)).payout).toBe(0);
    expect(playSlots(10, fixed(2, 2, 2))).toEqual({ reels: [SLOT_SYMBOLS[2], SLOT_SYMBOLS[2], SLOT_SYMBOLS[2]], payout: 100 });
    expect(playSlots(11, fixed(1, 1, 3)).payout).toBe(16);
    expect(playSlots(10, fixed(0, 1, 2)).payout).toBe(0);
  });
});

describe("EconomyStore", () => {
  let db;
  let store;
  beforeEach(() => {
    db = openDatabase();
    store = new EconomyStore(db);
  });
  afterEach(() => closeDatabase(db));

  it("never lets a balance go below zero or past the ceiling", () => {
    expect(store.add(GUILD, ALICE, 50, { earned: true })).toBe(50);
    expect(store.add(GUILD, ALICE, -80)).toBe(0);
    expect(store.add(GUILD, ALICE, MAX_BALANCE * 2)).toBe(MAX_BALANCE);
    expect(store.account(GUILD, ALICE).earned).toBe(50);
    expect(store.account(OTHER_GUILD, ALICE).balance).toBe(0);
  });

  it("spends, pays and settles only what a member has", () => {
    store.add(GUILD, ALICE, 100);
    expect(store.spend(GUILD, ALICE, 101)).toBeUndefined();
    expect(store.transfer(GUILD, ALICE, BOB, 101)).toBeUndefined();
    expect(store.transfer(GUILD, ALICE, BOB, 40)).toEqual({ from: 60, to: 40 });
    expect(store.settle(GUILD, ALICE, 61, 500)).toBeUndefined();
    expect(store.settle(GUILD, ALICE, 60, 0)).toBe(0);
    expect(store.settle(GUILD, BOB, 40, 80)).toBe(80);
    expect(store.top(GUILD)).toEqual([{ userId: BOB, balance: 80 }]);
    expect(store.rank(GUILD, 0)).toBe(2);
    expect(store.totals(GUILD)).toEqual({ members: 1, coins: 80 });
  });

  it("pays the daily reward once a day and keeps the streak", () => {
    expect(store.claimDaily(GUILD, ALICE, 100, ON)).toEqual({ reward: 100, streak: 1, balance: 100 });
    expect(store.claimDaily(GUILD, ALICE, 100, ON)).toBeUndefined();
    expect(store.claimDaily(GUILD, ALICE, 101, ON)).toEqual({ reward: 110, streak: 2, balance: 210 });
    expect(store.claimDaily(GUILD, ALICE, 105, ON)).toMatchObject({ reward: 100, streak: 1 });
    // A clock set back can't claim twice.
    expect(store.claimDaily(GUILD, ALICE, 104, ON)).toBeUndefined();
  });

  it("pays for chatting at most once per cooldown", () => {
    expect(store.earnMessage(GUILD, ALICE, 2, 1000)).toBe(true);
    expect(store.earnMessage(GUILD, ALICE, 2, 1000 + MESSAGE_COOLDOWN_MS - 1)).toBe(false);
    expect(store.earnMessage(GUILD, ALICE, 2, 1000 + MESSAGE_COOLDOWN_MS)).toBe(true);
    expect(store.account(GUILD, ALICE)).toMatchObject({ balance: 4, earned: 4 });
  });

  it("sells an item only while there is stock and coins, and can undo a sale", () => {
    const item = store.saveItem(GUILD, null, { name: "VIP", description: "", price: 100, roleId: VIP, stock: 1 });
    expect(store.buy(GUILD, ALICE, item.id)).toMatchObject({ problem: BuyProblem.TOO_POOR });
    store.add(GUILD, ALICE, 250);
    expect(store.buy(GUILD, ALICE, item.id).balance).toBe(150);
    expect(store.buy(GUILD, ALICE, item.id)).toEqual({ problem: BuyProblem.SOLD_OUT });
    expect(store.account(GUILD, ALICE).balance).toBe(150);
    expect(store.refund(GUILD, ALICE, item)).toBe(250);
    expect(store.item(GUILD, item.id).sold).toBe(0);
    expect(store.buy(GUILD, ALICE, 99)).toEqual({ problem: BuyProblem.GONE });
    expect(store.buy(OTHER_GUILD, ALICE, item.id)).toEqual({ problem: BuyProblem.GONE });
    expect(store.deleteItem(GUILD, item.id).name).toBe("VIP");
  });

  it("re-reads a server's settings after a while, so the dashboard's changes arrive", () => {
    expect(store.config(GUILD, 0).enabled).toBe(false);
    new EconomyStore(db).setConfig(GUILD, ON);
    expect(store.config(GUILD, 1000).enabled).toBe(false);
    expect(store.config(GUILD, 60_000).enabled).toBe(true);
  });

  it("clears a server's balances on reset and a person's on an erase request", () => {
    store.add(GUILD, ALICE, 10);
    store.add(GUILD, BOB, 10);
    store.add(OTHER_GUILD, ALICE, 10);
    for (const sql of USER_TABLES.economy_balances.erase) {
      db.prepare(sql).run(ALICE);
    }
    expect(store.account(OTHER_GUILD, ALICE).balance).toBe(0);
    expect(store.account(GUILD, BOB).balance).toBe(10);
    expect(store.reset(GUILD)).toBe(1);
    expect(store.top(GUILD)).toEqual([]);
  });
});

describe("coins for chatting", () => {
  it("pays members, not bots, and only where the economy is on", () => {
    const db = openDatabase();
    const store = new EconomyStore(db);
    const earnings = createMessageEarnings({ store, now: () => 1_000_000 });
    const message = (changes = {}) => ({ inGuild: () => true, guildId: GUILD, author: { id: ALICE, bot: false }, system: false, webhookId: null, ...changes });
    expect(earnings.messageCreated(message())).toBe(false);
    store.setConfig(GUILD, ON, 1_000_000);
    expect(earnings.messageCreated(message())).toBe(true);
    expect(earnings.messageCreated(message())).toBe(false);
    expect(earnings.messageCreated(message({ author: { id: BOB, bot: true } }))).toBe(false);
    expect(earnings.messageCreated(message({ inGuild: () => false, author: { id: BOB, bot: false } }))).toBe(false);
    expect(store.account(GUILD, ALICE).balance).toBe(2);
    closeDatabase(db);
  });
});

describe("/coins", () => {
  let db;
  let store;
  let clock;
  let member;
  let role;

  beforeEach(() => {
    db = openDatabase();
    store = new EconomyStore(db);
    clock = 50 * DAY_MS;
    store.setConfig(GUILD, ON, clock);
    role = { id: VIP, editable: true, managed: false, permissions: { has: () => false } };
    member = { roles: { cache: new Map(), add: vi.fn(async () => {}) } };
  });
  afterEach(() => closeDatabase(db));

  const run = async ({ sub, user = ALICE, options = {}, manage = false, random = fixed(0) } = {}) => {
    const sent = [];
    const command = createCoinsCommand({ store, forcedLanguage: "en", logger: fakeLogger(), randomInt: random, now: () => clock });
    const outcome = await command.execute({
      locale: "en-US",
      guildId: GUILD,
      guild: { id: GUILD, name: "Test server", roles: { cache: new Map([[VIP, role]]) } },
      user: { id: user, username: "someone", displayName: "Someone" },
      member,
      memberPermissions: { has: () => manage },
      inCachedGuild: () => true,
      options: { getSubcommand: () => sub, getInteger: (name) => options[name] ?? null, getString: (name) => options[name] ?? null, getUser: (name) => options[name] ?? null, getMember: (name) => (options[name] && !options[name].left ? {} : null) },
      reply: async (payload) => sent.push(payload),
    });
    return { outcome, sent: sent[0] };
  };
  const person = (id, bot = false) => ({ id, bot, username: "them", displayName: "Them" });

  it("says so when the economy or the games are off", async () => {
    store.setConfig(GUILD, { ...ON, games: false }, clock);
    expect((await run({ sub: "flip", options: { amount: 10, side: "heads" } })).outcome.key).toBe("coinsGamesOff");
    store.setConfig(GUILD, DEFAULT_ECONOMY, clock);
    const off = await run({ sub: "daily" });
    expect(off.outcome.key).toBe("coinsOff");
    expect(off.sent.flags).toBeDefined();
  });

  it("pays the daily reward once a day", async () => {
    const first = await run({ sub: "daily" });
    expect(first.outcome.key).toBe("coinsDailyDone");
    expect(first.sent.content).toContain("100");
    expect(first.sent.allowedMentions).toEqual({ parse: [] });
    expect((await run({ sub: "daily" })).outcome.key).toBe("coinsDailyAlready");
    clock += DAY_MS;
    expect((await run({ sub: "daily" })).sent.content).toContain("110");
    expect((await run({ sub: "balance" })).sent.embeds[0].toJSON().description).toContain("210");
  });

  it("moves coins between members, never to bots or yourself", async () => {
    store.add(GUILD, ALICE, 100);
    expect((await run({ sub: "pay", options: { member: person(ALICE), amount: 10 } })).outcome.key).toBe("coinsBadTarget");
    expect((await run({ sub: "pay", options: { member: person(BOB, true), amount: 10 } })).outcome.key).toBe("coinsBadTarget");
    expect((await run({ sub: "pay", options: { member: { ...person(BOB), left: true }, amount: 10 } })).outcome.key).toBe("coinsBadTarget");
    expect(store.account(GUILD, ALICE).balance).toBe(100);
    expect((await run({ sub: "pay", options: { member: person(BOB), amount: 500 } })).outcome.key).toBe("coinsNotEnough");
    expect((await run({ sub: "pay", options: { member: person(BOB), amount: 30 } })).outcome.key).toBe("coinsPaid");
    expect(store.account(GUILD, BOB).balance).toBe(30);
    const top = await run({ sub: "top" });
    expect(top.sent.embeds[0].toJSON().description).toContain(`<@${ALICE}>`);
  });

  it("plays games within the balance and the highest bet", async () => {
    store.add(GUILD, ALICE, 100);
    expect((await run({ sub: "flip", options: { amount: 501, side: "heads" } })).outcome.key).toBe("coinsBetTooHigh");
    expect((await run({ sub: "dice", options: { amount: 101 } })).outcome.key).toBe("coinsNotEnough");
    const won = await run({ sub: "flip", options: { amount: 40, side: "heads" }, random: fixed(0) });
    expect(won.outcome).toMatchObject({ key: "coinsWon", values: { bet: 40, payout: 80 } });
    expect(store.account(GUILD, ALICE).balance).toBe(140);
    expect((await run({ sub: "flip", options: { amount: 40, side: "heads" }, random: fixed(1) })).outcome.key).toBe("coinsLost");
    expect((await run({ sub: "dice", options: { amount: 10 }, random: fixed(3, 3, 3, 3) })).outcome.key).toBe("coinsDraw");
    const slots = await run({ sub: "slots", options: { amount: 10 }, random: fixed(5, 5, 5) });
    expect(slots.sent.content).toContain("🦋 🦋 🦋");
    expect(store.account(GUILD, ALICE).balance).toBe(100 + 90);
  });

  it("sells a shop role, and takes no coins when the role can't be given", async () => {
    const item = store.saveItem(GUILD, null, { name: "VIP", description: "Shiny", price: 100, roleId: VIP, stock: null });
    expect((await run({ sub: "shop" })).sent.embeds[0].toJSON().fields[0].name).toContain("VIP");
    expect((await run({ sub: "buy", options: { item: item.id } })).outcome.key).toBe("coinsCantAfford");
    store.add(GUILD, ALICE, 150);

    role.permissions = { has: () => true };
    expect((await run({ sub: "buy", options: { item: item.id } })).outcome.key).toBe("coinsRoleUnavailable");
    role.permissions = { has: () => false };
    member.roles.add = vi.fn(async () => {
      throw new Error("Missing Permissions");
    });
    expect((await run({ sub: "buy", options: { item: item.id } })).outcome.key).toBe("coinsRoleUnavailable");
    expect(store.account(GUILD, ALICE).balance).toBe(150);
    expect(store.item(GUILD, item.id).sold).toBe(0);

    member.roles.add = vi.fn(async () => {});
    expect((await run({ sub: "buy", options: { item: item.id } })).outcome.key).toBe("coinsBought");
    expect(member.roles.add).toHaveBeenCalledWith(VIP, expect.stringContaining("VIP"));
    expect(store.account(GUILD, ALICE).balance).toBe(50);
    member.roles.cache.set(VIP, {});
    expect((await run({ sub: "buy", options: { item: item.id } })).outcome.key).toBe("coinsAlreadyOwned");
    expect((await run({ sub: "buy", options: { item: 99 } })).outcome.key).toBe("coinsItemGone");
  });

  it("keeps give and take for Manage Server", async () => {
    expect((await run({ sub: "give", options: { member: person(BOB), amount: 50 } })).outcome.key).toBe("modNoPermission");
    expect(store.account(GUILD, BOB).balance).toBe(0);
    expect((await run({ sub: "give", manage: true, options: { member: person(BOB), amount: 50 } })).outcome.key).toBe("coinsGiven");
    expect((await run({ sub: "take", manage: true, options: { member: person(BOB), amount: 80 } })).outcome.key).toBe("coinsTaken");
    expect(store.account(GUILD, BOB).balance).toBe(0);
  });
});

describe("the dashboard's Economy routes", () => {
  const URL_ORIGIN = "https://rabble.example";
  const config = { token: ["a".repeat(24), "b".repeat(6), "c".repeat(27)].join("."), clientId: "100000000000000001", clientSecret: "client-secret", url: URL_ORIGIN, port: 3080, sessionSecret: "x".repeat(40) };
  let db;
  let app;

  beforeEach(async () => {
    db = openDatabase();
    const guildRoles = [
      { id: GUILD, name: "@everyone", position: 0, managed: false, permissions: "0" },
      { id: BOT_ROLE, name: "Rabble", position: 9, managed: true, permissions: "0" },
      { id: VIP, name: "VIP", position: 1, managed: false, permissions: "0" },
      { id: MODS, name: "Mods", position: 3, managed: false, permissions: String(1 << 2) },
    ];
    const discord = {
      clientId: config.clientId,
      authorizeUrl: (state) => `https://discord.com/oauth2/authorize?state=${state}`,
      exchangeCode: vi.fn(async () => ({ accessToken: "user-access-token", expiresInSeconds: 604800 })),
      revokeToken: vi.fn(async () => {}),
      fetchUser: vi.fn(async () => ({ id: OWNER, username: "moe", global_name: "Moe", avatar: null })),
      fetchUserGuilds: vi.fn(async () => [{ id: GUILD, name: "Test", icon: null, owner: true, permissions: String(1 << 5) }]),
      botGuildIds: vi.fn(async () => new Set([GUILD])),
      botReach: vi.fn(async () => ({ servers: 1, members: 10 })),
      guild: vi.fn(async (id) => ({ id, name: "Test", icon: null, features: [], owner_id: OWNER, preferred_locale: "en-US", roles: guildRoles.map((entry) => ({ ...entry })), emojis: [] })),
      channels: vi.fn(async () => []),
      member: vi.fn(async () => null),
      botMember: vi.fn(async () => ({ nick: null, avatar: null, banner: null, roles: [BOT_ROLE] })),
      postMessage: vi.fn(async () => ({})),
    };
    app = await buildDashboard({ config, db, discord, guildSettings: new GuildSettings(db), store: new CaseStore(db), logger: fakeLogger() });
  });

  afterEach(async () => {
    await app.close();
    closeDatabase(db);
  });

  async function login() {
    const begin = await app.inject({ method: "GET", url: "/auth/login" });
    const stateCookie = begin.cookies.find((cookie) => cookie.name === "rabble_oauth_state");
    const state = new URL(begin.headers.location).searchParams.get("state");
    const callback = await app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${state}`, cookies: { rabble_oauth_state: stateCookie.value } });
    return { rabble_session: callback.cookies.find((cookie) => cookie.name === "rabble_session").value };
  }
  const base = `/api/guilds/${GUILD}/economy`;
  const send = (cookies, method, url, payload) => app.inject({ method, url, cookies, payload, headers: { origin: URL_ORIGIN } });

  it("needs a login", async () => {
    expect((await app.inject({ method: "GET", url: base })).statusCode).toBe(401);
  });

  it("saves settings, shop items within the plan's limit, and resets on confirmation", async () => {
    const cookies = await login();
    const start = (await send(cookies, "GET", base)).json();
    expect(start).toMatchObject({ config: { enabled: false, games: false }, items: [], top: [], limits: { items: 5 } });

    expect((await send(cookies, "PUT", base, { ...ON, maxBet: 0 })).statusCode).toBe(400);
    expect((await send(cookies, "PUT", base, { ...ON, name: "petals" })).json().config).toMatchObject({ enabled: true, name: "petals" });
    expect((await send(cookies, "GET", base)).json().config.name).toBe("petals");

    const item = { name: "VIP", description: "", price: 100, roleId: VIP, stock: null };
    expect((await send(cookies, "POST", `${base}/items`, { ...item, roleId: MODS })).json().message).toContain("moderator permissions");
    expect((await send(cookies, "POST", `${base}/items`, { ...item, roleId: BOT_ROLE })).statusCode).toBe(400);
    expect((await send(cookies, "POST", `${base}/items`, { ...item, roleId: GUILD })).statusCode).toBe(400);
    for (let index = 0; index < 5; index += 1) {
      expect((await send(cookies, "POST", `${base}/items`, { ...item, name: `VIP ${index}` })).statusCode).toBe(200);
    }
    expect((await send(cookies, "POST", `${base}/items`, item)).json().error).toBe("items-full");
    expect((await send(cookies, "PUT", `${base}/items/1`, { ...item, price: 250 })).json().item).toMatchObject({ id: 1, price: 250 });
    expect((await send(cookies, "PUT", `${base}/items/77`, item)).statusCode).toBe(404);
    expect((await send(cookies, "DELETE", `${base}/items/1`)).json()).toEqual({ ok: true });
    expect((await send(cookies, "DELETE", `${base}/items/1`)).statusCode).toBe(404);

    const store = new EconomyStore(db);
    store.add(GUILD, ALICE, 70);
    expect((await send(cookies, "GET", base)).json()).toMatchObject({ top: [{ userId: ALICE, balance: 70 }], totals: { members: 1, coins: 70 } });
    expect((await send(cookies, "POST", `${base}/reset`, {})).statusCode).toBe(400);
    expect((await send(cookies, "POST", `${base}/reset`, { confirm: true })).json()).toEqual({ ok: true, members: 1 });
    expect((await send(cookies, "GET", base)).json().top).toEqual([]);
  });
});
