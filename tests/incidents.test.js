import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDashboard } from "../src/dashboard/app.js";
import { CaseStore } from "../src/moderation/caseStore.js";
import { GuildSettings } from "../src/settings/guildSettings.js";
import { BotHealthStore } from "../src/stats/botHealth.js";
import { BotStatsStore, OFFLINE_AFTER_MS } from "../src/stats/botStats.js";
import { AutoUpdate, IncidentStatus, IncidentStore, INCIDENT_HISTORY_DAYS, INSTALL_GRACE_MS, missingFor, needsWriteUp, publicIncident, STABLE_MS } from "../src/stats/incidents.js";
import { closeDatabase, openDatabase, SCHEMA_VERSION, writeFirstIncident } from "../src/storage/database.js";
import { RABBLE_VERSION } from "../src/utils/version.js";
import { fakeLogger } from "./helpers/fakes.js";

const MINUTE = 60_000;
const T0 = Date.UTC(2027, 0, 10, 12, 0);

describe("the incident store", () => {
  let db;
  let incidents;

  beforeEach(() => {
    db = openDatabase();
    incidents = new IncidentStore(db);
  });
  afterEach(() => closeDatabase(db));

  it("starts empty: a new database has no incidents", () => {
    expect(incidents.active()).toEqual([]);
    expect(incidents.past({ now: T0 })).toEqual([]);
  });

  it("keeps a reported incident's timeline in order and takes its stage from the latest update", () => {
    const made = incidents.create({ title: "Music is silent", note: "Looking at it.", now: T0 });
    expect(made).toMatchObject({ title: "Music is silent", status: IncidentStatus.INVESTIGATING, auto: false, startedAt: T0, resolvedAt: null });
    incidents.addUpdate(made.id, { status: IncidentStatus.IDENTIFIED, note: "A music source changed.", now: T0 + 5 * MINUTE });
    incidents.addUpdate(made.id, { status: IncidentStatus.FIXING, note: "Rolling out a fix.", now: T0 + 9 * MINUTE });
    incidents.addUpdate(made.id, { status: IncidentStatus.MONITORING, note: "Fix is out.", now: T0 + 12 * MINUTE });
    expect(incidents.active()).toHaveLength(1);
    incidents.edit(made.id, { cause: "A music source changed its address.", fix: "Rabble uses the new address." }, T0 + 13 * MINUTE);
    // Only what is given changes.
    expect(incidents.edit(made.id, { title: "Music was silent" }, T0 + 14 * MINUTE)).toMatchObject({ title: "Music was silent", cause: "A music source changed its address.", fix: "Rabble uses the new address." });
    const done = incidents.addUpdate(made.id, { status: IncidentStatus.RESOLVED, note: "All good.", now: T0 + 40 * MINUTE });
    expect(done.status).toBe(IncidentStatus.RESOLVED);
    expect(done.resolvedAt).toBe(T0 + 40 * MINUTE);
    expect(done.updates.map((update) => update.status)).toEqual(["investigating", "identified", "fixing", "monitoring", "resolved"]);
    expect(incidents.active()).toEqual([]);
    expect(incidents.past({ now: T0 + 41 * MINUTE }).map((incident) => incident.id)).toEqual([made.id]);
    // The public page forgets it after the history window.
    expect(incidents.past({ now: T0 + (INCIDENT_HISTORY_DAYS + 1) * 86_400_000 })).toEqual([]);
  });

  it("follows an edited or deleted update: the latest one left decides the stage", () => {
    const made = incidents.create({ title: "Slow commands", note: "On it.", now: T0 });
    const resolved = incidents.addUpdate(made.id, { status: IncidentStatus.RESOLVED, note: "Done.", now: T0 + MINUTE });
    const last = resolved.updates.at(-1);
    // Moved before the first update, the first one is the latest again.
    expect(incidents.editUpdate(made.id, last.id, { at: T0 - MINUTE }, T0 + 2 * MINUTE)).toMatchObject({ status: IncidentStatus.INVESTIGATING, resolvedAt: null });
    expect(incidents.removeUpdate(made.id, last.id)).toBe(true);
    // The last update stays.
    expect(incidents.removeUpdate(made.id, made.updates[0].id)).toBe(false);
    expect(incidents.remove(made.id)).toBe(true);
    expect(incidents.get(made.id)).toBeNull();
  });

  it("opens an incident by itself when the bot goes quiet, once per outage", () => {
    const lastHeartbeat = T0;
    expect(incidents.watch({ online: false, lastHeartbeat: undefined, now: T0 })).toBeNull();
    expect(incidents.watch({ online: false, lastHeartbeat, now: T0 + 4 * MINUTE })).toBe("opened");
    expect(incidents.watch({ online: false, lastHeartbeat, now: T0 + 5 * MINUTE })).toBeNull();
    const [open] = incidents.active();
    expect(open).toMatchObject({ title: null, auto: true, status: IncidentStatus.INVESTIGATING, startedAt: lastHeartbeat });
    expect(open.updates).toEqual([expect.objectContaining({ status: IncidentStatus.INVESTIGATING, auto: AutoUpdate.DETECTED, note: "", at: T0 + 4 * MINUTE })]);
    // Deleted by a developer while the bot is still down: it is not opened again.
    incidents.remove(open.id);
    incidents.create({ title: "x", note: "y", startedAt: lastHeartbeat, now: T0 + 6 * MINUTE });
    expect(incidents.watch({ online: false, lastHeartbeat, now: T0 + 7 * MINUTE })).toBeNull();
  });

  it("moves an outage to monitoring when the bot is back and resolves it once it has stayed up", () => {
    incidents.watch({ online: false, lastHeartbeat: T0, now: T0 + 4 * MINUTE });
    const { id } = incidents.active()[0];
    // A developer explains it while the bot is still down.
    incidents.addUpdate(id, { status: IncidentStatus.IDENTIFIED, note: "A bad update.", now: T0 + 10 * MINUTE });
    const back = T0 + 30 * MINUTE;
    expect(incidents.watch({ online: true, now: back })).toBe("back");
    expect(incidents.watch({ online: true, now: back + MINUTE })).toBeNull();
    expect(incidents.get(id)).toMatchObject({ status: IncidentStatus.MONITORING, backAt: back });
    expect(incidents.watch({ online: true, now: back + STABLE_MS - 1 })).toBeNull();
    expect(incidents.watch({ online: true, now: back + STABLE_MS })).toBe("resolved");
    const done = incidents.get(id);
    expect(done.resolvedAt).toBe(back + STABLE_MS);
    expect(done.updates.map((update) => [update.status, update.auto])).toEqual([
      ["investigating", "detected"],
      ["identified", null],
      ["monitoring", "back"],
      ["resolved", "stable"],
    ]);
    // Resolved by itself, and nothing says why it happened or what was done.
    expect(needsWriteUp(done)).toBe(true);
    expect(needsWriteUp({ ...done, cause: "A bad update." })).toBe(true);
    expect(needsWriteUp({ ...done, cause: "A bad update.", fix: "Version 3.4.1 was installed." })).toBe(false);
  });

  it("keeps one incident when the bot comes back and stops again", () => {
    incidents.watch({ online: false, lastHeartbeat: T0, now: T0 + 4 * MINUTE });
    incidents.watch({ online: true, now: T0 + 10 * MINUTE });
    expect(incidents.watch({ online: false, lastHeartbeat: T0 + 12 * MINUTE, now: T0 + 16 * MINUTE })).toBe("down-again");
    expect(incidents.active()).toHaveLength(1);
    expect(incidents.active()[0]).toMatchObject({ status: IncidentStatus.INVESTIGATING, backAt: null });
    expect(incidents.watch({ online: true, now: T0 + 20 * MINUTE })).toBe("back");
    // The half hour counts from the second return.
    expect(incidents.watch({ online: true, now: T0 + 10 * MINUTE + STABLE_MS })).toBeNull();
    expect(incidents.watch({ online: true, now: T0 + 20 * MINUTE + STABLE_MS })).toBe("resolved");
  });

  describe("what was seen being done", () => {
    const DOWN = T0 + 4 * MINUTE;
    const BACK = T0 + 30 * MINUTE;
    // The bot that ran until T0 (version 3.3.0), and the one that answers at BACK.
    const before = { version: "3.3.0", startedAt: T0 - 86_400_000, bootedAt: T0 - 864_000_000 };
    const after = { version: "3.3.0", startedAt: BACK - 20_000, bootedAt: before.bootedAt };
    const goDown = (options = {}) => incidents.watch({ online: false, lastHeartbeat: T0, bot: before, now: DOWN, ...options });
    const comeBack = (bot) => {
      expect(incidents.watch({ online: true, bot, now: BACK })).toBe("back");
      return incidents.active()[0];
    };

    it("notes that the bot was started again", () => {
      goDown();
      expect(incidents.active()[0].observed).toBeNull();
      const incident = comeBack(after);
      expect(incident.observed).toEqual({ restarted: true });
      expect(incident.updates.at(-1)).toMatchObject({ auto: AutoUpdate.BACK, note: "", facts: { restarted: true } });
    });

    it("notes that the whole server was restarted", () => {
      goDown();
      expect(comeBack({ ...after, bootedAt: BACK - MINUTE }).observed).toEqual({ restarted: true, server: true });
    });

    it("notes that the bot answered again by itself", () => {
      goDown();
      expect(comeBack(before).observed).toEqual({ restarted: false });
    });

    it("notes the version that brought it back", () => {
      goDown();
      expect(comeBack({ ...after, version: "3.3.1" }).observed).toEqual({ restarted: true, installed: "3.3.1" });
    });

    it("doesn't take the update that broke it for the fix", () => {
      // 3.4.0 was already on the server when the silence was noticed, and the bot came back on it.
      goDown({ installed: { version: "3.4.0", since: T0 } });
      expect(comeBack({ ...after, version: "3.4.0" }).observed).toEqual({ restarted: true });
    });

    it("notes going back to the version from before", () => {
      goDown({ installed: { version: "3.4.0", since: T0 } });
      expect(comeBack({ ...after, version: "3.3.0" }).observed).toEqual({ restarted: true, installed: "3.3.0" });
    });

    it("says nothing when it can't know", () => {
      goDown();
      expect(comeBack(null).observed).toBeNull();
      expect(incidents.active()[0].updates.at(-1).facts).toBeNull();
    });

    it("notes a version put in while the bot is still down, once the bot had time to come back", () => {
      const broken = { version: "3.4.0", since: T0 };
      const fixed = { version: "3.4.1", since: DOWN + 10 * MINUTE };
      expect(goDown({ installed: broken })).toBe("opened");
      expect(goDown({ installed: broken, now: DOWN + MINUTE })).toBeNull();
      expect(goDown({ installed: fixed, now: fixed.since })).toBeNull();
      expect(goDown({ installed: fixed, now: fixed.since + INSTALL_GRACE_MS })).toBe("installed");
      expect(goDown({ installed: fixed, now: fixed.since + 2 * MINUTE })).toBeNull();
      const [open] = incidents.active();
      expect(open).toMatchObject({ status: IncidentStatus.FIXING, observed: { installed: "3.4.1" } });
      expect(open.updates.at(-1)).toMatchObject({ auto: AutoUpdate.INSTALLED, status: IncidentStatus.FIXING });
      // It comes back on it a little later: the same version is what was done.
      expect(comeBack({ ...after, version: "3.4.1" }).observed).toEqual({ restarted: true, installed: "3.4.1" });
    });

    it("doesn't guess an install when the version on the server wasn't known", () => {
      goDown();
      expect(goDown({ installed: { version: "3.4.1", since: T0 }, now: DOWN + 10 * MINUTE })).toBeNull();
    });

    it("starts over when the bot stops again", () => {
      goDown();
      comeBack({ ...after, version: "3.3.1" });
      const again = BACK + 5 * MINUTE;
      expect(incidents.watch({ online: false, lastHeartbeat: again, bot: { ...after, version: "3.3.1" }, now: again + 4 * MINUTE })).toBe("down-again");
      expect(incidents.active()[0].observed).toBeNull();
      expect(incidents.watch({ online: true, bot: { ...after, version: "3.3.1", startedAt: again + 6 * MINUTE }, now: again + 7 * MINUTE })).toBe("back");
      expect(incidents.active()[0].observed).toEqual({ restarted: true });
    });

    it("counts as what was done, and never leaves the notes made when the bot stopped on the public page", () => {
      goDown({ installed: { version: "3.4.0", since: T0 } });
      const open = incidents.active()[0];
      expect(open.updates[0].facts).toEqual({ lastSeen: T0, version: "3.3.0", installed: "3.4.0" });
      expect(publicIncident(open).updates[0].facts).toBeNull();
      expect(publicIncident(open)).not.toHaveProperty("backAt");
      expect(missingFor(IncidentStatus.FIXING, open)).toBeNull();
      expect(missingFor(IncidentStatus.MONITORING, open)).toBe("fix");
      comeBack({ ...after, version: "3.4.1" });
      incidents.watch({ online: true, now: BACK + STABLE_MS });
      const [done] = incidents.past({ now: BACK + STABLE_MS });
      expect(publicIncident(done)).toMatchObject({ status: IncidentStatus.RESOLVED, fix: null, observed: { restarted: true, installed: "3.4.1" } });
      expect(missingFor(IncidentStatus.MONITORING, done)).toBeNull();
      expect(missingFor(IncidentStatus.RESOLVED, done)).toBe("cause");
      expect(needsWriteUp({ ...done, cause: "A bad update." })).toBe(false);
    });

    it("keeps what was seen when a developer rewords the update", () => {
      goDown();
      const { id, updates } = comeBack(after);
      const incident = incidents.editUpdate(id, updates.at(-1).id, { note: "We started it again." }, BACK + MINUTE);
      expect(incident.updates.at(-1)).toMatchObject({ auto: null, note: "We started it again." });
      expect(incident.observed).toEqual({ restarted: true });
    });
  });

  it("leaves a reported incident alone, and doesn't open a second one beside it", () => {
    const made = incidents.create({ title: "Bot is down for a move", note: "Moving servers.", now: T0 });
    expect(incidents.watch({ online: false, lastHeartbeat: T0, now: T0 + 5 * MINUTE })).toBeNull();
    expect(incidents.watch({ online: true, now: T0 + 3 * STABLE_MS })).toBeNull();
    expect(incidents.get(made.id).status).toBe(IncidentStatus.INVESTIGATING);
  });
});

describe("the first incident (6 December 2026)", () => {
  const BEGAN = Date.UTC(2026, 11, 6, 3, 0);
  let db;
  beforeEach(() => {
    db = openDatabase();
  });
  afterEach(() => closeDatabase(db));

  // The incidents after this version has opened a database that was at
  // `version`: it ran on 6 December, and `change` is what happened to it since.
  function upgraded(version, change) {
    const folder = mkdtempSync(join(tmpdir(), "rabble-incident-"));
    const file = join(folder, "bot.db");
    try {
      const old = openDatabase(file);
      new BotStatsStore(old).started(BEGAN - 86_400_000);
      writeFirstIncident(old, BEGAN + 86_400_000);
      change?.(old);
      old.exec(`PRAGMA user_version = ${version}`);
      closeDatabase(old);
      const current = openDatabase(file);
      expect(current.prepare("PRAGMA user_version").get().user_version).toBe(SCHEMA_VERSION);
      const incidents = new IncidentStore(current).list();
      closeDatabase(current);
      return incidents;
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  it("isn't written on a database that wasn't running then", () => {
    expect(writeFirstIncident(db, BEGAN + 86_400_000)).toBe(false);
    new BotStatsStore(db).started(BEGAN + 3_600_000);
    expect(writeFirstIncident(db, BEGAN + 86_400_000)).toBe(false);
    expect(new IncidentStore(db).list()).toEqual([]);
  });

  it("is written once where the bot was already counting uptime, ending when the bot came back", () => {
    const stats = new BotStatsStore(db);
    stats.started(BEGAN - 86_400_000);
    const back = BEGAN + 36 * MINUTE;
    stats.started(back);
    expect(writeFirstIncident(db, BEGAN + 86_400_000)).toBe(true);
    expect(writeFirstIncident(db, BEGAN + 86_400_000)).toBe(false);
    const [incident] = new IncidentStore(db).list();
    expect(incident).toMatchObject({ status: IncidentStatus.RESOLVED, startedAt: BEGAN, backAt: back, resolvedAt: back + 30 * MINUTE });
    expect(incident.cause).toMatch(/3\.4\.0/);
    expect(incident.updates.map((update) => update.status)).toEqual(["investigating", "identified", "fixing", "monitoring", "resolved"]);
    expect(incident.updates.every((update, index, all) => index === 0 || update.at >= all[index - 1].at)).toBe(true);
  });

  it("has what was done moved out of its cause, unless someone reworded it", () => {
    const [incident] = upgraded(103);
    expect(incident.cause).toMatch(/^A mistake in the update that brought the event calendar .*Discord\.$/);
    expect(incident.fix).toMatch(/^A second update the same day fixed it\. Every release/);
    expect(upgraded(103, (old) => old.exec("UPDATE incidents SET cause = 'A bad update.', fix = NULL"))).toEqual([expect.objectContaining({ cause: "A bad update.", fix: null })]);
  });

  it("names no version from before they were numbered by day, unless someone reworded it", () => {
    const words = (incident) => [incident.cause, incident.fix, ...incident.updates.map((update) => update.note)];
    const split = (old) => old.exec("UPDATE incidents SET cause = 'A mistake in the 3.4.0 update (the event calendar release) stopped the bot while it was starting up, so it never connected to Discord.', fix = 'Version 3.4.1 fixed it. Every release is now checked by starting the whole bot first, so a mistake like this is caught before it goes out.'");
    const [incident] = upgraded(115, split);
    expect(words(incident).join(" ")).not.toMatch(/\d+\.\d+/);
    expect(words(incident).filter(Boolean)).toEqual([
      "A mistake in the update that brought the event calendar stopped the bot while it was starting up, so it never connected to Discord.",
      "A second update the same day fixed it. Every release is now checked by starting the whole bot first, so a mistake like this is caught before it goes out.",
      "The bot stopped right after an update was installed. An error in it kept it from starting.",
      "A fix is ready and is being installed.",
    ]);
    const [reworded] = upgraded(115, (old) => old.exec("UPDATE incidents SET cause = 'Ours: 3.4.0.', fix = 'Ours: 3.4.1.'"));
    expect(reworded).toMatchObject({ cause: "Ours: 3.4.0.", fix: "Ours: 3.4.1." });
  });

  it("is back where it was deleted, next to what happened since, and never twice", () => {
    const later = BEGAN + 20 * 86_400_000;
    const list = upgraded(104, (old) => {
      const incidents = new IncidentStore(old);
      incidents.remove(incidents.list()[0].id);
      incidents.create({ title: "Music is silent", note: "Looking at it.", now: later });
    });
    expect(list.map((incident) => incident.startedAt)).toEqual([later, BEGAN]);
    expect(list[1]).toMatchObject({ title: "Rabble was offline after an update", status: IncidentStatus.RESOLVED, resolvedAt: BEGAN + 65 * MINUTE });
    expect(list[1].cause).toMatch(/Discord\.$/);
    expect(list[1].fix).toMatch(/^A second update the same day fixed it\./);
    expect(needsWriteUp(list[1])).toBe(false);
    expect(upgraded(104)).toHaveLength(1);
  });

  it("stays in monitoring when the half hour isn't up, for the watcher to finish", () => {
    const stats = new BotStatsStore(db);
    stats.started(BEGAN - 86_400_000);
    writeFirstIncident(db, BEGAN + 40 * MINUTE);
    const incidents = new IncidentStore(db);
    expect(incidents.active()[0]).toMatchObject({ status: IncidentStatus.MONITORING, backAt: BEGAN + 35 * MINUTE });
    expect(incidents.watch({ online: true, now: BEGAN + 66 * MINUTE })).toBe("resolved");
  });
});

describe("incidents on the dashboard", () => {
  const URL_ORIGIN = "https://dash.example.com";
  const DEV_ID = "300000000000000001";
  const config = {
    token: ["a".repeat(24), "b".repeat(6), "c".repeat(27)].join("."),
    clientId: "100000000000000001",
    clientSecret: "client-secret",
    url: URL_ORIGIN,
    port: 3080,
    sessionSecret: "x".repeat(40),
  };
  let db;
  let app;

  async function start(developerIds, database = openDatabase()) {
    db = database;
    const discord = {
      clientId: config.clientId,
      authorizeUrl: (state) => `https://discord.com/oauth2/authorize?state=${state}`,
      exchangeCode: vi.fn(async () => ({ accessToken: "token", expiresInSeconds: 604800 })),
      revokeToken: vi.fn(async () => {}),
      fetchUser: vi.fn(async () => ({ id: DEV_ID, username: "moe", global_name: "Moe", avatar: null })),
      fetchUserGuilds: vi.fn(async () => []),
      botGuildIds: vi.fn(async () => new Set()),
      botGuildList: vi.fn(async () => []),
      botReach: vi.fn(async () => ({ servers: 0, members: 0 })),
      application: vi.fn(async () => ({ owner: { id: "300000000000000050" } })),
    };
    app = await buildDashboard({ config: { ...config, developerIds }, db, discord, guildSettings: new GuildSettings(db), store: new CaseStore(db), logger: fakeLogger() });
  }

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
  const send = (cookies, method, url, payload) => app.inject({ method, url, cookies, payload, headers: { origin: URL_ORIGIN } });
  const publicList = async () => (await app.inject({ method: "GET", url: "/api/public/incidents" })).json();

  it("shows the public list to anyone and hides the controls from everyone but developers", async () => {
    await start([]);
    expect(await publicList()).toEqual({ active: [], past: [], historyDays: INCIDENT_HISTORY_DAYS });
    const routes = [
      ["GET", "/api/dev/incidents"],
      ["POST", "/api/dev/incidents"],
      ["PATCH", "/api/dev/incidents/1"],
      ["DELETE", "/api/dev/incidents/1"],
      ["POST", "/api/dev/incidents/1/updates"],
      ["PATCH", "/api/dev/incidents/1/updates/1"],
      ["DELETE", "/api/dev/incidents/1/updates/1"],
    ];
    for (const [method, url] of routes) {
      expect((await send({}, method, url, {})).statusCode, url).toBe(401);
    }
    const cookies = await login();
    for (const [method, url] of routes) {
      expect((await send(cookies, method, url, {})).statusCode, url).toBe(404);
    }
    expect(new IncidentStore(db).list()).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/dev/incidents" })).statusCode).toBe(200);
  });

  it("lets a developer report, update, explain and resolve an incident, and shows it publicly", async () => {
    await start([DEV_ID]);
    const cookies = await login();
    expect((await send(cookies, "POST", "/api/dev/incidents", { title: "", note: "x" })).json().error).toBe("bad-title");
    expect((await send(cookies, "POST", "/api/dev/incidents", { title: "x", note: " " })).json().error).toBe("bad-note");
    expect((await send(cookies, "POST", "/api/dev/incidents", { title: "x", note: "y", status: "gone" })).json().error).toBe("bad-incident");
    expect((await send(cookies, "POST", "/api/dev/incidents", { title: "x", note: "y", startedAt: Date.now() + 3_600_000 })).json().error).toBe("bad-incident");
    expect((await send(cookies, "POST", "/api/dev/incidents", { title: "x", note: "y", status: "resolved" })).json().error).toBe("cause-needed");
    expect((await send(cookies, "POST", "/api/dev/incidents", { title: "x", note: "y", status: "resolved", cause: "z" })).json().error).toBe("fix-needed");
    expect((await send(cookies, "POST", "/api/dev/incidents", { title: "x", note: "y", fix: "z".repeat(1001) })).json().error).toBe("bad-incident");

    const made = await send(cookies, "POST", "/api/dev/incidents", { title: " Music is silent ", note: "Looking at it.", startedAt: Date.now() - 600_000 });
    expect(made.statusCode).toBe(201);
    const { id } = made.json().incident;
    expect(made.json().incident).toMatchObject({ title: "Music is silent", status: "investigating", needsWriteUp: false });

    const path = `/api/dev/incidents/${id}`;
    expect((await send(cookies, "POST", `${path}/updates`, { status: "identified", note: "A music source changed." })).statusCode).toBe(201);
    // Downtime is always explained: no cause, no "resolved".
    const early = await send(cookies, "POST", `${path}/updates`, { status: "resolved", note: "Done." });
    expect(early.statusCode).toBe(400);
    expect(early.json().error).toBe("cause-needed");
    // And it says what was done: nothing written about it, no "monitoring" or "resolved".
    expect((await send(cookies, "POST", `${path}/updates`, { status: "monitoring", note: "A fix is in place.", fix: " " })).json().error).toBe("fix-needed");
    expect((await send(cookies, "POST", `${path}/updates`, { status: "resolved", note: "Done.", cause: "A change." })).json().error).toBe("fix-needed");
    expect((await send(cookies, "POST", `${path}/updates`, { status: "fixing", note: "" })).json().error).toBe("bad-note");

    let open = await publicList();
    expect(open.active).toHaveLength(1);
    expect(open.active[0]).toMatchObject({ id, title: "Music is silent", status: "identified", cause: null, fix: null, observed: null });
    expect(open.active[0]).not.toHaveProperty("backAt");
    expect((await (await send(cookies, "GET", "/api/dev/overview")).json()).incidents).toEqual([expect.objectContaining({ id, status: "identified", needsWriteUp: false })]);

    expect((await send(cookies, "POST", `${path}/updates`, { status: "monitoring", note: "Watching it.", fix: "Rabble uses the new address." })).statusCode).toBe(201);
    const resolved = await send(cookies, "POST", `${path}/updates`, { status: "resolved", note: "Playing again.", cause: "A music source changed its address." });
    expect(resolved.statusCode).toBe(201);
    expect(resolved.json().incident).toMatchObject({ status: "resolved", cause: "A music source changed its address.", fix: "Rabble uses the new address.", needsWriteUp: false });
    // A resolved incident keeps its cause and what was done.
    expect((await send(cookies, "PATCH", path, { cause: "" })).json().error).toBe("cause-needed");
    expect((await send(cookies, "PATCH", path, { fix: "" })).json().error).toBe("fix-needed");
    expect((await send(cookies, "PATCH", path, { fix: "Rabble asks for the new address." })).json().incident.fix).toBe("Rabble asks for the new address.");
    expect((await send(cookies, "PATCH", path, { title: "Music was silent" })).json().incident.title).toBe("Music was silent");

    open = await publicList();
    expect(open.active).toEqual([]);
    expect(open.past.map((incident) => [incident.title, incident.fix, incident.updates.length])).toEqual([["Music was silent", "Rabble asks for the new address.", 4]]);

    const first = resolved.json().incident.updates[0];
    expect((await send(cookies, "PATCH", `${path}/updates/${first.id}`, { note: "" })).json().error).toBe("bad-note");
    expect((await send(cookies, "PATCH", `${path}/updates/${first.id}`, { note: "We're looking at it." })).json().incident.updates[0].note).toBe("We're looking at it.");
    expect((await send(cookies, "DELETE", `${path}/updates/${first.id}`)).statusCode).toBe(200);
    expect((await send(cookies, "PATCH", `${path}/updates/999`, { note: "x" })).statusCode).toBe(404);
    expect((await send(cookies, "DELETE", path)).json()).toEqual({ ok: true });
    expect((await send(cookies, "DELETE", path)).statusCode).toBe(404);
    expect((await publicList()).past).toEqual([]);
    // What the developer did is in the developer log.
    const actions = (await send(cookies, "GET", "/api/dev/actions")).json().actions.filter((action) => action.action === "incident");
    expect(actions.map((action) => action.details.what)).toContain("reported");
    expect(actions.map((action) => action.details.what)).toContain("deleted");
  });

  it("opens an incident by itself when the bot has missed its heartbeats", async () => {
    // The bot ran, then went quiet before the dashboard started.
    const quiet = openDatabase();
    const stats = new BotStatsStore(quiet);
    const lastBeat = Date.now() - OFFLINE_AFTER_MS - MINUTE;
    stats.started(lastBeat - 3_600_000);
    stats.heartbeat(lastBeat);
    await start([DEV_ID], quiet);
    const list = await publicList();
    expect(list.active).toHaveLength(1);
    expect(list.active[0]).toMatchObject({ title: null, auto: true, status: "investigating", startedAt: lastBeat });
    expect(list.active[0].updates).toEqual([expect.objectContaining({ auto: "detected", note: "", facts: null })]);
  });

  describe("when the bot is back", () => {
    const lastBeat = Date.now() - 20 * MINUTE;
    // The bot was down for 20 minutes and has just written its first heartbeat.
    async function startAfterOutage(writtenAt) {
      const returned = openDatabase();
      new IncidentStore(returned).watch({ online: false, lastHeartbeat: lastBeat, bot: { version: "0.0.1" }, now: lastBeat + 4 * MINUTE });
      new BotHealthStore(returned).writeHealth({ version: RABBLE_VERSION, startedAt: Date.now() - MINUTE, bootedAt: lastBeat - MINUTE }, writtenAt);
      new BotStatsStore(returned).started();
      await start([DEV_ID], returned);
      return (await publicList()).active[0];
    }

    it("says how it came back, from the bot's health report, and lets a developer resolve it with only the cause", async () => {
      const incident = await startAfterOutage(Date.now());
      expect(incident).toMatchObject({ status: "monitoring", fix: null, observed: { restarted: true, installed: RABBLE_VERSION } });
      const cookies = await login();
      const path = `/api/dev/incidents/${incident.id}`;
      // What a developer writes can be taken away again: what was seen still says it.
      expect((await send(cookies, "PATCH", path, { fix: "We put in a new version." })).json().incident.fix).toBe("We put in a new version.");
      expect((await send(cookies, "PATCH", path, { fix: "" })).json().incident.fix).toBeNull();
      expect((await send(cookies, "POST", `${path}/updates`, { status: "resolved", note: "All good.", cause: "A bad update." })).json().incident).toMatchObject({ status: "resolved", needsWriteUp: false });
    });

    it("doesn't use a health report from before", async () => {
      expect(await startAfterOutage(lastBeat)).toMatchObject({ status: "monitoring", observed: null });
    });
  });
});
