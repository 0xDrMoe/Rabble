import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotHealthStore, createProblemCounter } from "../src/stats/botHealth.js";
import { BotStatsStore } from "../src/stats/botStats.js";
import { createHeartbeat } from "../src/stats/heartbeat.js";
import { AutoUpdate, IncidentStatus, IncidentStore, STABLE_MS } from "../src/stats/incidents.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { RABBLE_VERSION } from "../src/utils/version.js";

const MINUTE = 60_000;
const T0 = Date.UTC(2027, 0, 10, 12, 0);

describe("the bot's heartbeat", () => {
  let db;
  let botStats;
  let botHealth;
  let incidents;
  const client = { isReady: () => true, ws: { ping: 40, shards: new Map() } };
  const safely = (_what, work) => work();
  // A bot process that starts now.
  const startBot = (options = {}) => createHeartbeat({ botStats, botHealth, incidents, problems: createProblemCounter(), startedAt: Date.now(), safely, ...options });
  // What the dashboard does every minute (dashboard/routes/incidents.js).
  const dashboardLooks = () => incidents.watch({ online: botStats.totals().online, lastHeartbeat: botStats.lastHeartbeat(), bot: botHealth.readHealth()?.report });
  const steps = (incident) => incident.updates.map((update) => update.auto);
  // When the machine started: ten days ago, not when the one running this test did.
  let bootedAt;

  beforeEach(() => {
    vi.useFakeTimers({ now: T0, toFake: ["Date"] });
    bootedAt = T0 - 10 * 24 * 60 * MINUTE;
    vi.spyOn(os, "uptime").mockImplementation(() => (Date.now() - bootedAt) / 1000);
    db = openDatabase();
    botStats = new BotStatsStore(db);
    botHealth = new BotHealthStore(db);
    incidents = new IncidentStore(db);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    closeDatabase(db);
  });

  // The bot ran for an hour, then nothing for `minutes`.
  function outage(minutes) {
    const bot = startBot();
    bot.connected(client);
    vi.setSystemTime(T0 + 60 * MINUTE);
    bot.beat(client);
    vi.setSystemTime(T0 + (60 + minutes) * MINUTE);
  }

  it("saves which version runs and since when, with the first heartbeat", () => {
    startBot().connected(client);
    expect(botHealth.readHealth().report).toMatchObject({ version: RABBLE_VERSION, startedAt: T0, bootedAt });
    expect(botStats.lastHeartbeat()).toBe(T0);
    expect(incidents.list()).toEqual([]);
  });

  it("opens no incident for a short restart", () => {
    outage(2);
    startBot().connected(client);
    expect(incidents.list()).toEqual([]);
  });

  it("records an outage that nothing else noticed, with how it ended", () => {
    outage(20);
    startBot().connected(client);
    const [incident] = incidents.active();
    expect(incident).toMatchObject({ startedAt: T0 + 60 * MINUTE, status: IncidentStatus.MONITORING });
    expect(incident.observed).toEqual({ restarted: true });
    expect(incident.updates[0].facts).toMatchObject({ lastSeen: T0 + 60 * MINUTE, version: RABBLE_VERSION });
    expect(steps(incident)).toEqual([AutoUpdate.DETECTED, AutoUpdate.BACK]);
  });

  it("notes that the machine was restarted too", () => {
    outage(20);
    bootedAt = Date.now() - MINUTE;
    startBot().connected(client);
    expect(incidents.active()[0].observed).toEqual({ restarted: true, server: true });
  });

  it("ends the outage once, whenever the dashboard looks", () => {
    outage(4);
    expect(dashboardLooks()).toBe("opened");
    vi.setSystemTime(T0 + 80 * MINUTE);
    // The dashboard looks right before and right after each thing the bot writes.
    const looking = (_what, work) => {
      dashboardLooks();
      work();
      dashboardLooks();
    };
    const bot = startBot({ safely: looking });
    bot.connected(client);
    const [incident] = incidents.active();
    expect(steps(incident)).toEqual([AutoUpdate.DETECTED, AutoUpdate.BACK]);
    expect(incident.observed).toEqual({ restarted: true });
    for (let up = MINUTE; up <= STABLE_MS; up += MINUTE) {
      vi.setSystemTime(T0 + 80 * MINUTE + up);
      bot.beat(client);
    }
    expect(steps(incidents.list()[0])).toEqual([AutoUpdate.DETECTED, AutoUpdate.BACK, AutoUpdate.STABLE]);
  });

  it("tells a bot that hung from one that was started again", () => {
    const bot = startBot();
    bot.connected(client);
    vi.setSystemTime(T0 + 10 * MINUTE);
    expect(dashboardLooks()).toBe("opened");
    bot.beat(client);
    expect(incidents.active()[0]).toMatchObject({ status: IncidentStatus.MONITORING, observed: { restarted: false } });
  });

  it("keeps beating when the health report can't be saved, and claims nothing then", () => {
    outage(20);
    const failed = [];
    const forgiving = (what, work) => {
      try {
        work();
      } catch {
        failed.push(what);
      }
    };
    startBot({ safely: forgiving, botHealth: { readHealth: () => null, writeHealth: () => { throw new Error("database is locked"); } }, problems: { snapshot: () => { throw new Error("no"); } } }).connected(client);
    expect(failed).toEqual(["health report"]);
    expect(botStats.lastHeartbeat()).toBe(T0 + 80 * MINUTE);
    expect(incidents.active()[0]).toMatchObject({ status: IncidentStatus.MONITORING, observed: null });
  });
});
