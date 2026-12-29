// How many servers have each of the newer features set up, and how many used
// it lately, for the Developer page.
//
// Most of it is read from what the features save anyway. Three things leave no
// trace of when they were used, so they are counted here (table feature_use),
// per server and day: a level import, reading another bot's reaction roles,
// and a request to the AI assistant. Only counts, never who, and days older
// than KEEP_DAYS are deleted.

import { normalizeEconomy } from "../economy/economy.js";
import { templateState } from "../serverTemplates/state.js";
import { Setting } from "../settings/guildSettings.js";
import { openDatabase } from "../storage/database.js";

export const KEEP_DAYS = 35;
const DAY_MS = 24 * 60 * 60 * 1000;
const dayOf = (time) => Math.floor(time / DAY_MS);

// What is counted in feature_use.
export const CountedFeature = Object.freeze({ LEVEL_IMPORT: "levelImport", REACTION_MOVE: "reactionMove", AI: "ai" });

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export class FeatureUseStore {
  #statements;

  constructor(database = ":memory:") {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#statements = {
      count: db.prepare("INSERT INTO feature_use (guild_id, feature, day, uses) VALUES (?, ?, ?, 1) ON CONFLICT (guild_id, feature, day) DO UPDATE SET uses = uses + 1"),
      used: db.prepare("SELECT DISTINCT guild_id FROM feature_use WHERE feature = ? AND day >= ?"),
      prune: db.prepare("DELETE FROM feature_use WHERE day < ?"),
      forms: db.prepare("SELECT DISTINCT guild_id FROM application_forms"),
      applied: db.prepare("SELECT DISTINCT guild_id FROM applications WHERE created_at >= ?"),
      economies: db.prepare("SELECT guild_id, config FROM economy_settings"),
      coins: db.prepare("SELECT DISTINCT guild_id FROM command_usage WHERE command LIKE '/coins %' AND day >= ?"),
      audits: db.prepare("SELECT guild_id FROM server_audit_runs WHERE last_run_at >= ?"),
    };
  }

  // Counts one use. Never throws: a count isn't worth failing the feature for.
  count(guildId, feature, now = Date.now()) {
    try {
      this.#statements.count.run(guildId, feature, dayOf(now));
      return true;
    } catch {
      return false;
    }
  }

  // For the servers in `guildIds` (the ones the bot is in now):
  //   { days, features: [{ id, on, used }] }, the most used first.
  // `on`: servers that have it set up, null for something done once, like an
  // import. `used`: servers that used it in the last `days` days (today included).
  report(guildIds, guildSettings, { days = 30, now = Date.now() } = {}) {
    const here = new Set(guildIds);
    const day = dayOf(now) - days + 1;
    const since = day * DAY_MS;
    const servers = (rows) => new Set(rows.map((row) => row.guild_id).filter((id) => here.has(id)));
    const withSetting = (test) => new Set([...here].filter(test));
    const counted = (feature) => servers(this.#statements.used.all(feature, day));

    const economies = servers(this.#statements.economies.all().filter((row) => normalizeEconomy(parsed(row.config)).enabled));
    const features = [
      { id: "applications", on: servers(this.#statements.forms.all()), used: servers(this.#statements.applied.all(since)) },
      // /coins also answers where the economy is off, which isn't using it.
      { id: "economy", on: economies, used: new Set([...servers(this.#statements.coins.all(day))].filter((id) => economies.has(id))) },
      { id: "ai", on: withSetting((id) => guildSettings.get(id, Setting.TICKET_AI)?.enabled === true), used: counted(CountedFeature.AI) },
      { id: "templates", on: null, used: withSetting((id) => (templateState(guildSettings, id).last?.at ?? 0) >= since) },
      { id: "levelImport", on: null, used: counted(CountedFeature.LEVEL_IMPORT) },
      { id: "reactionMove", on: null, used: counted(CountedFeature.REACTION_MOVE) },
      { id: "serverAudit", on: null, used: servers(this.#statements.audits.all(since)) },
    ];
    return {
      days,
      features: features
        .map(({ id, on, used }) => ({ id, on: on ? on.size : null, used: used.size }))
        .sort((a, b) => b.used - a.used || (b.on ?? 0) - (a.on ?? 0)),
    };
  }

  prune(now = Date.now()) {
    return this.#statements.prune.run(dayOf(now) - KEEP_DAYS).changes;
  }
}
