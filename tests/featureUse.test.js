import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApplicationStore } from "../src/applications/applicationStore.js";
import { EconomyStore } from "../src/economy/economyStore.js";
import { rememberRun } from "../src/serverTemplates/state.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { CommandUsageStore } from "../src/stats/commandUsage.js";
import { CountedFeature, FeatureUseStore, KEEP_DAYS } from "../src/stats/featureUse.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { readFileSync } from "node:fs";
import { G1, G2, proDashboard, USER } from "./helpers/proDashboard.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 29, 12);
const GONE = "900000000000000009";

describe("how many servers use the newer features", () => {
  let db;
  let store;
  let guildSettings;
  const of = (id, guilds = [G1, G2]) => store.report(guilds, guildSettings, { now: NOW }).features.find((entry) => entry.id === id);

  beforeEach(() => {
    db = openDatabase();
    store = new FeatureUseStore(db);
    guildSettings = new GuildSettings(db);
  });
  afterEach(() => closeDatabase(db));

  it("starts at nothing, with no set-up count for things done once", () => {
    const { days, features } = store.report([G1, G2], guildSettings, { now: NOW });
    expect(days).toBe(30);
    expect(features.every((entry) => entry.used === 0)).toBe(true);
    expect(features.filter((entry) => entry.on === null).map((entry) => entry.id).sort()).toEqual(["levelImport", "reactionMove", "serverAudit", "templates"]);
  });

  it("counts a server once however often it used something, and only lately", () => {
    store.count(G1, CountedFeature.LEVEL_IMPORT, NOW);
    store.count(G1, CountedFeature.LEVEL_IMPORT, NOW);
    store.count(G1, CountedFeature.LEVEL_IMPORT, NOW - 3 * DAY);
    store.count(G2, CountedFeature.LEVEL_IMPORT, NOW - 31 * DAY);
    expect(of("levelImport").used).toBe(1);
    store.count(G2, CountedFeature.LEVEL_IMPORT, NOW - 29 * DAY);
    expect(of("levelImport").used).toBe(2);
  });

  it("leaves out servers the bot is no longer in", () => {
    store.count(GONE, CountedFeature.REACTION_MOVE, NOW);
    expect(of("reactionMove").used).toBe(0);
  });

  it("counts /coins only where the economy is on", () => {
    const usage = new CommandUsageStore(db);
    const economy = new EconomyStore(db);
    usage.count(G1, "/coins daily", NOW);
    usage.count(G2, "/coins balance", NOW);
    expect(of("economy")).toMatchObject({ on: 0, used: 0 });
    economy.setConfig(G1, { enabled: true });
    expect(of("economy")).toMatchObject({ on: 1, used: 1 });
  });

  it("reads forms, applications, templates, audits and the AI switch from what they save", async () => {
    db.prepare("INSERT INTO application_forms (guild_id, id, name, updated_at) VALUES (?, 1, 'Staff', 0)").run(G1);
    db.prepare("INSERT INTO application_forms (guild_id, id, name, updated_at) VALUES (?, 1, 'Staff', 0)").run(G2);
    db.prepare("INSERT INTO applications (guild_id, form_id, form_name, user_id, created_at) VALUES (?, 1, 'Staff', '1', ?)").run(G1, NOW - DAY);
    db.prepare("INSERT INTO applications (guild_id, form_id, form_name, user_id, created_at) VALUES (?, 1, 'Staff', '1', ?)").run(G2, NOW - 90 * DAY);
    expect(of("applications")).toEqual({ id: "applications", on: 2, used: 1 });
    await rememberRun(guildSettings, G2, { template: "gaming", at: NOW - DAY, finished: true });
    expect(of("templates").used).toBe(1);
    db.prepare("INSERT INTO server_audit_runs (guild_id, last_run_at) VALUES (?, ?)").run(G1, NOW - DAY);
    expect(of("serverAudit").used).toBe(1);
    await guildSettings.set(G1, Setting.TICKET_AI, { enabled: true });
    expect(of("ai")).toMatchObject({ on: 1, used: 0 });
    store.count(G1, CountedFeature.AI, NOW);
    expect(of("ai").used).toBe(1);
  });

  it("forgets old counts, and never fails the feature it counts", () => {
    store.count(G1, CountedFeature.AI, NOW - (KEEP_DAYS + 1) * DAY);
    store.count(G1, CountedFeature.AI, NOW);
    expect(store.prune(NOW)).toBe(1);
    db.exec("DROP TABLE feature_use");
    expect(store.count(G1, CountedFeature.AI, NOW)).toBe(false);
  });

  it("has a name on the page for every feature", () => {
    const words = JSON.parse(readFileSync(new URL("../src/dashboard/public/locales/en.json", import.meta.url), "utf8"));
    for (const { id } of store.report([], guildSettings, { now: NOW }).features) {
      expect(words[`newFeature_${id}`], id).toBeTruthy();
    }
  });
});

describe("the Developer page's numbers", () => {
  let dashboard;
  afterEach(() => dashboard?.app.close());

  it("include the newer features, for developers only", async () => {
    dashboard = await proDashboard({ developerIds: [USER] });
    new FeatureUseStore(dashboard.db).count(G1, CountedFeature.REACTION_MOVE);
    const cookies = await dashboard.login();
    const { newFeatures } = (await dashboard.send(cookies, "GET", "/api/dev/overview")).json();
    // Discord's list isn't faked here, so the servers come from what the bot saved: none.
    expect(newFeatures.days).toBe(30);
    expect(newFeatures.features).toHaveLength(7);
    await dashboard.app.close();
    dashboard = await proDashboard();
    expect((await dashboard.send(await dashboard.login(), "GET", "/api/dev/overview")).statusCode).toBe(404);
  });
});
