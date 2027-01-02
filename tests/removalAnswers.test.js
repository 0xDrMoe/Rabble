// What the dashboard does once a server removed the bot: who is told so, the
// one optional question ("What was missing?") and what is kept of the answer
// (dashboard/routes/removed.js, stats/removalAnswers.js).
import { readdirSync, readFileSync } from "node:fs";
import { PermissionFlagsBits } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_REMOVAL_NOTE, REMOVAL_REASONS } from "../src/dashboard/public/removalReasons.js";
import { DepartedGuilds } from "../src/guilds/departedGuilds.js";
import { cleanRemovalNote, NOTES_SHOWN, REMOVAL_ANSWERS_KEPT_DAYS, RemovalAnswers } from "../src/stats/removalAnswers.js";
import { ServerGrowthStore } from "../src/stats/serverGrowth.js";
import { openDatabase } from "../src/storage/database.js";
import { dashboardSource, shellSource } from "./helpers/pageSource.js";
import { G1, G2, ORIGIN, proDashboard, USER } from "./helpers/proDashboard.js";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const NOW = Date.UTC(2027, 0, 2, 12);

// The bot arrived through `source`, and was removed `stayed` ms later.
function leave(db, guildId, { at = NOW, stayed = 5 * MINUTE, source = "topgg" } = {}) {
  const growth = new ServerGrowthStore(db);
  growth.joined(guildId, at - stayed);
  growth.cameFrom(guildId, source, at - stayed);
  growth.left(guildId, at);
  new DepartedGuilds(db).markLeft(guildId, at);
}

describe("the answers", () => {
  it("keep the reason, the text, the stay and the link, and nothing that says who or where", () => {
    const db = openDatabase(":memory:");
    const answers = new RemovalAnswers(db, { now: () => NOW });
    expect(answers.removal(G1)).toBeNull();
    expect(answers.answer(G1, { reason: "missing" })).toBe(false);
    leave(db, G1);
    expect(answers.removal(G1)).toEqual({ leftAt: NOW, stayedMs: 5 * MINUTE, source: "topgg", answered: false });
    expect(answers.answer(G1, { reason: "nope" })).toBe(false);
    expect(answers.answer(G1, { reason: "missing", note: "  No\nmusic\u202E quiz " })).toBe(true);
    const [row] = db.prepare("SELECT * FROM removal_answers").all();
    expect({ ...row }).toEqual({ id: 1, reason: "missing", note: "No music quiz", stayed_ms: 5 * MINUTE, source: "topgg", at: NOW });
    expect(JSON.stringify(row)).not.toContain(G1);
  });

  it("are asked for once per removal, and again after another one", () => {
    const db = openDatabase(":memory:");
    const answers = new RemovalAnswers(db, { now: () => NOW });
    leave(db, G1, { at: NOW - DAY });
    expect(answers.answer(G1, { reason: "trying" })).toBe(true);
    expect(answers.removal(G1).answered).toBe(true);
    expect(answers.answer(G1, { reason: "price" })).toBe(false);
    new DepartedGuilds(db).markBack(G1);
    expect(answers.removal(G1)).toBeNull();
    leave(db, G1);
    expect(answers.removal(G1).answered).toBe(false);
    expect(answers.answer(G1, { reason: "price" })).toBe(true);
    expect(answers.report().total).toBe(2);
  });

  it("outlive the server's own data, which takes along that it was answered", () => {
    const db = openDatabase(":memory:");
    const answers = new RemovalAnswers(db, { now: () => NOW });
    leave(db, G1);
    answers.answer(G1, { reason: "broken" });
    new DepartedGuilds(db).purgeGuild(G1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM removal_answered").get().n).toBe(0);
    expect(answers.report().total).toBe(1);
  });

  it("are counted by reason, with the written ones newest first, and go after a while", () => {
    const db = openDatabase(":memory:");
    let now = NOW;
    const answers = new RemovalAnswers(db, { now: () => now });
    const say = (index, answer) => {
      const id = String(900000000000000100n + BigInt(index));
      leave(db, id, { at: now });
      answers.answer(id, answer);
      now += MINUTE;
    };
    say(1, { reason: "trying" });
    say(2, { reason: "price", note: "first" });
    say(3, { reason: "trying", note: "second" });
    const report = answers.report({ days: 90 });
    expect(report.total).toBe(3);
    expect(report.reasons.slice(0, 2)).toEqual([{ id: "trying", count: 2 }, { id: "price", count: 1 }]);
    expect(report.reasons).toHaveLength(REMOVAL_REASONS.length);
    expect(report.notes.map((entry) => entry.note)).toEqual(["second", "first"]);
    for (let index = 0; index < NOTES_SHOWN + 5; index += 1) {
      say(10 + index, { reason: "other", note: `n${index}` });
    }
    expect(answers.report().notes).toHaveLength(NOTES_SHOWN);
    now += REMOVAL_ANSWERS_KEPT_DAYS * DAY;
    answers.prune();
    expect(answers.report({ days: 10_000 }).total).toBe(0);
  });

  it("cut the text to its limit without splitting a character, and leave emoji alone", () => {
    expect(cleanRemovalNote(" \n ")).toBeNull();
    expect(cleanRemovalNote(7)).toBeNull();
    expect(cleanRemovalNote("👩‍💻 ok")).toBe("👩‍💻 ok");
    expect([...cleanRemovalNote("😀".repeat(MAX_REMOVAL_NOTE + 20))]).toHaveLength(MAX_REMOVAL_NOTE);
  });
});

describe("the route", () => {
  let app;
  afterEach(async () => {
    await app?.close();
  });
  // G1 is theirs to manage; G2 they are only a member of.
  async function start(present = []) {
    const forgetBotGuilds = vi.fn();
    const made = await proDashboard({ developerIds: [USER], discordExtra: { botGuildIds: vi.fn(async () => new Set(present)), forgetBotGuilds } });
    app = made.app;
    return { ...made, forgetBotGuilds, cookies: await made.login() };
  }

  it("tells someone who manages the server, and nobody else", async () => {
    const { db, cookies, send } = await start();
    expect((await send({}, "GET", `/api/guilds/${G1}/removed`)).statusCode).toBe(401);
    expect((await send(cookies, "GET", `/api/guilds/${G1}/removed`)).json()).toEqual({ removed: false });
    leave(db, G1);
    leave(db, G2);
    expect((await send(cookies, "GET", `/api/guilds/${G1}/removed`)).json()).toEqual({ removed: true, id: G1, name: "One", icon: null, keptDays: 30, ask: true });
    expect((await send(cookies, "GET", `/api/guilds/${G2}/removed`)).json()).toEqual({ removed: false });
    expect((await send(cookies, "POST", `/api/guilds/${G2}/removed`, { reason: "other" })).statusCode).toBe(404);
    expect((await send(cookies, "GET", "/api/guilds/nope/removed")).json()).toEqual({ removed: false });
  });

  it("reads Discord's list of servers again while that still has this one", async () => {
    const { db, cookies, send, forgetBotGuilds } = await start([G1]);
    await send(cookies, "GET", `/api/guilds/${G1}/removed`);
    expect(forgetBotGuilds).not.toHaveBeenCalled();
    leave(db, G1);
    expect((await send(cookies, "GET", `/api/guilds/${G1}/removed`)).json().removed).toBe(true);
    expect(forgetBotGuilds).toHaveBeenCalledTimes(1);
  });

  it("takes one answer, and shows it to the developers without the server", async () => {
    const { db, cookies, send } = await start();
    leave(db, G1, { at: Date.now() });
    for (const payload of [{}, { reason: "nope" }, { reason: "other", note: 5 }]) {
      expect((await send(cookies, "POST", `/api/guilds/${G1}/removed`, payload)).statusCode).toBe(400);
    }
    expect((await app.inject({ method: "POST", url: `/api/guilds/${G1}/removed`, cookies, payload: { reason: "hard" }, headers: { origin: "https://evil.example" } })).statusCode).toBe(403);
    expect((await send(cookies, "POST", `/api/guilds/${G1}/removed`, { reason: "hard", note: "Too many pages" })).json()).toEqual({ ok: true });
    expect((await send(cookies, "GET", `/api/guilds/${G1}/removed`)).json().ask).toBe(false);
    const { removals } = (await send(cookies, "GET", "/api/dev/overview")).json();
    expect(removals.total).toBe(1);
    expect(removals.notes).toEqual([{ reason: "hard", note: "Too many pages", stayedMs: 5 * MINUTE, source: "topgg", at: expect.any(Number) }]);
    expect(JSON.stringify(removals)).not.toContain(G1);
  });
});

describe("the page", () => {
  const page = dashboardSource();
  const localeFolder = new URL("../src/dashboard/public/locales/", import.meta.url);

  it("shows when a page of the server is opened, and on coming back to one left open", () => {
    expect(shellSource()).toMatch(/error\.body\?\.error === "bot-not-in-server" && \(await showRemoved\(match\[1\]\)/);
    expect(page).toContain('document.addEventListener("visibilitychange", checkRemoved);');
    expect(page).toContain('window.addEventListener("focus", checkRemoved);');
    // A developer's look at someone else's server is never asked.
    expect(page.slice(page.indexOf("async function checkRemoved("))).toMatch(/^[^}]*state\.guild\.devView/);
  });

  it("has every reason in all seven languages", () => {
    for (const file of readdirSync(localeFolder)) {
      const strings = JSON.parse(readFileSync(new URL(file, localeFolder), "utf8"));
      expect(Object.keys(strings).filter((key) => key.startsWith("goneReason_")).sort(), file).toEqual(REMOVAL_REASONS.map((id) => `goneReason_${id}`).sort());
    }
  });
});
