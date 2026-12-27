// The economy's data (data/bot.db): each server's settings, members' balances
// and daily streaks, and the shop's items. See economy.js for the rules.

import { inTransaction, openDatabase } from "../storage/database.js";
import { dailyReward, MAX_BALANCE, MESSAGE_COOLDOWN_MS, nextStreak, normalizeEconomy } from "./economy.js";

const toAccount = (row, guildId, userId) => ({
  guildId,
  userId,
  balance: Number(row?.balance ?? 0),
  earned: Number(row?.earned ?? 0),
  dailyDay: row?.daily_day === null || row?.daily_day === undefined ? null : Number(row.daily_day),
  streak: Number(row?.streak ?? 0),
});

const toItem = (row) =>
  row
    ? {
        guildId: row.guild_id,
        id: Number(row.id),
        name: row.name,
        description: row.description,
        price: Number(row.price),
        roleId: row.role_id,
        stock: row.stock === null ? null : Number(row.stock),
        sold: Number(row.sold),
      }
    : undefined;

// How long a server's settings are remembered before they are read again.
const CONFIG_KEPT_MS = 30 * 1000;

export const BuyProblem = Object.freeze({ GONE: "gone", SOLD_OUT: "sold-out", TOO_POOR: "too-poor" });

export class EconomyStore {
  #db;
  #statements;
  #configs = new Map(); // guildId -> { config, at }, so chatting doesn't read the table each message

  constructor(database = ":memory:") {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#db = db;
    this.#statements = {
      config: db.prepare("SELECT config FROM economy_settings WHERE guild_id = ?"),
      setConfig: db.prepare("INSERT INTO economy_settings (guild_id, config, updated_at) VALUES (?, ?, ?) ON CONFLICT (guild_id) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at"),
      account: db.prepare("SELECT * FROM economy_balances WHERE guild_id = ? AND user_id = ?"),
      // Adds (or takes, never below zero) and counts what was earned.
      add: db.prepare(`
        INSERT INTO economy_balances (guild_id, user_id, balance, earned) VALUES (:guildId, :userId, MAX(0, MIN(:max, :amount)), MAX(0, :earned))
        ON CONFLICT (guild_id, user_id) DO UPDATE SET balance = MAX(0, MIN(:max, balance + :amount)), earned = earned + MAX(0, :earned)
        RETURNING balance`),
      spend: db.prepare("UPDATE economy_balances SET balance = balance - :amount WHERE guild_id = :guildId AND user_id = :userId AND balance >= :amount RETURNING balance"),
      daily: db.prepare("UPDATE economy_balances SET daily_day = ?, streak = ? WHERE guild_id = ? AND user_id = ?"),
      messageAt: db.prepare("SELECT message_at FROM economy_balances WHERE guild_id = ? AND user_id = ?"),
      setMessageAt: db.prepare("UPDATE economy_balances SET message_at = ? WHERE guild_id = ? AND user_id = ?"),
      top: db.prepare("SELECT user_id, balance FROM economy_balances WHERE guild_id = ? AND balance > 0 ORDER BY balance DESC, user_id LIMIT ? OFFSET ?"),
      rank: db.prepare("SELECT COUNT(*) + 1 AS rank FROM economy_balances WHERE guild_id = ? AND balance > ?"),
      totals: db.prepare("SELECT COUNT(*) AS members, COALESCE(SUM(balance), 0) AS coins FROM economy_balances WHERE guild_id = ? AND balance > 0"),
      items: db.prepare("SELECT * FROM economy_items WHERE guild_id = ? ORDER BY price, id"),
      item: db.prepare("SELECT * FROM economy_items WHERE guild_id = ? AND id = ?"),
      nextItemId: db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS next FROM economy_items WHERE guild_id = ?"),
      saveItem: db.prepare(`
        INSERT INTO economy_items (guild_id, id, name, description, price, role_id, stock) VALUES (:guildId, :id, :name, :description, :price, :roleId, :stock)
        ON CONFLICT (guild_id, id) DO UPDATE SET name = excluded.name, description = excluded.description, price = excluded.price, role_id = excluded.role_id, stock = excluded.stock`),
      deleteItem: db.prepare("DELETE FROM economy_items WHERE guild_id = ? AND id = ? RETURNING *"),
      sell: db.prepare("UPDATE economy_items SET sold = sold + 1 WHERE guild_id = ? AND id = ? AND (stock IS NULL OR sold < stock)"),
      unsell: db.prepare("UPDATE economy_items SET sold = MAX(0, sold - 1) WHERE guild_id = ? AND id = ?"),
      reset: db.prepare("DELETE FROM economy_balances WHERE guild_id = ?"),
    };
  }

  // The server's settings, filled in (economy.js normalizeEconomy). Remembered
  // for CONFIG_KEPT_MS: the dashboard is another process, so a change made
  // there shows up here within that time.
  config(guildId, now = Date.now()) {
    const kept = this.#configs.get(guildId);
    if (kept && now - kept.at < CONFIG_KEPT_MS) {
      return kept.config;
    }
    let saved = null;
    try {
      saved = JSON.parse(this.#statements.config.get(guildId)?.config ?? "null");
    } catch {
      saved = null;
    }
    const config = normalizeEconomy(saved);
    this.#configs.set(guildId, { config, at: now });
    return config;
  }

  setConfig(guildId, config, now = Date.now()) {
    const cleaned = normalizeEconomy(config);
    this.#statements.setConfig.run(guildId, JSON.stringify(cleaned), now);
    this.#configs.set(guildId, { config: cleaned, at: now });
    return cleaned;
  }

  account(guildId, userId) {
    return toAccount(this.#statements.account.get(guildId, userId), guildId, userId);
  }

  // Adds coins (a negative amount takes them, never below zero). `earned`
  // counts it towards what the member earned. Returns the new balance.
  add(guildId, userId, amount, { earned = false } = {}) {
    return Number(this.#statements.add.get({ guildId, userId, amount, earned: earned ? amount : 0, max: MAX_BALANCE }).balance);
  }

  // Takes coins only when the member has them. Returns the new balance, or undefined.
  spend(guildId, userId, amount) {
    const row = this.#statements.spend.get({ guildId, userId, amount });
    return row ? Number(row.balance) : undefined;
  }

  // Moves coins between two members. Returns both new balances, or undefined
  // when the sender doesn't have them.
  transfer(guildId, fromId, toId, amount) {
    return inTransaction(this.#db, () => {
      const from = this.spend(guildId, fromId, amount);
      if (from === undefined) {
        return undefined;
      }
      return { from, to: this.add(guildId, toId, amount) };
    });
  }

  // A game round: the bet leaves and the payout comes back in one step.
  // Returns the new balance, or undefined when they can't cover the bet.
  settle(guildId, userId, bet, payout) {
    return inTransaction(this.#db, () => {
      if (this.spend(guildId, userId, bet) === undefined) {
        return undefined;
      }
      return payout > 0 ? this.add(guildId, userId, payout) : this.account(guildId, userId).balance;
    });
  }

  // The daily reward, once per day. Returns { reward, streak, balance }, or
  // undefined when today's was already claimed.
  claimDaily(guildId, userId, today, config = this.config(guildId)) {
    return inTransaction(this.#db, () => {
      const account = this.account(guildId, userId);
      if (account.dailyDay !== null && account.dailyDay >= today) {
        return undefined;
      }
      const streak = nextStreak(account.dailyDay, account.streak, today);
      const reward = dailyReward(config, streak);
      const balance = this.add(guildId, userId, reward, { earned: true });
      this.#statements.daily.run(today, streak, guildId, userId);
      return { reward, streak, balance };
    });
  }

  // Coins for chatting, at most once per MESSAGE_COOLDOWN_MS. Returns whether they were paid.
  earnMessage(guildId, userId, amount, now = Date.now()) {
    return inTransaction(this.#db, () => {
      const last = this.#statements.messageAt.get(guildId, userId)?.message_at;
      if (last !== null && last !== undefined && now - Number(last) < MESSAGE_COOLDOWN_MS) {
        return false;
      }
      this.add(guildId, userId, amount, { earned: true });
      this.#statements.setMessageAt.run(now, guildId, userId);
      return true;
    });
  }

  top(guildId, limit = 10, offset = 0) {
    return this.#statements.top.all(guildId, limit, offset).map((row) => ({ userId: row.user_id, balance: Number(row.balance) }));
  }

  rank(guildId, balance) {
    return Number(this.#statements.rank.get(guildId, balance).rank);
  }

  // { members, coins }: how many members hold coins, and how many in all.
  totals(guildId) {
    const row = this.#statements.totals.get(guildId);
    return { members: Number(row.members), coins: Number(row.coins) };
  }

  items(guildId) {
    return this.#statements.items.all(guildId).map(toItem);
  }

  item(guildId, id) {
    return toItem(this.#statements.item.get(guildId, id));
  }

  // Saves a checked item (economy.js checkItemInput). `id` null makes a new one.
  saveItem(guildId, id, item) {
    return inTransaction(this.#db, () => {
      const itemId = id ?? Number(this.#statements.nextItemId.get(guildId).next);
      this.#statements.saveItem.run({ guildId, id: itemId, name: item.name, description: item.description, price: item.price, roleId: item.roleId, stock: item.stock });
      return this.item(guildId, itemId);
    });
  }

  deleteItem(guildId, id) {
    return toItem(this.#statements.deleteItem.get(guildId, id));
  }

  // Buys an item: takes the price and one from the stock together. Returns
  // { item, balance } or { problem } (BuyProblem).
  buy(guildId, userId, itemId) {
    return inTransaction(this.#db, () => {
      const item = this.item(guildId, itemId);
      if (!item) {
        return { problem: BuyProblem.GONE };
      }
      if (item.stock !== null && item.sold >= item.stock) {
        return { problem: BuyProblem.SOLD_OUT };
      }
      const balance = this.spend(guildId, userId, item.price);
      if (balance === undefined) {
        return { problem: BuyProblem.TOO_POOR, item };
      }
      this.#statements.sell.run(guildId, itemId);
      return { item, balance };
    });
  }

  // Undoes a purchase whose role couldn't be given.
  refund(guildId, userId, item) {
    return inTransaction(this.#db, () => {
      this.#statements.unsell.run(guildId, item.id);
      return this.add(guildId, userId, item.price);
    });
  }

  // Empties every balance and streak of a server.
  reset(guildId) {
    return Number(this.#statements.reset.run(guildId).changes);
  }
}
