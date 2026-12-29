// Errors counted across restarts, with where and why (logs/errorGroups.js).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALERT_WINDOW_MS, createErrorAlerts, createErrorTracker, ErrorGroupStore, errorWebhookUrl, groupKey, KEEP_DAYS, MAX_ALERTS } from "../src/logs/errorGroups.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { createLogger, onProblem } from "../src/utils/logger.js";

const NOW = Date.UTC(2026, 11, 10, 12);
const DAY = 24 * 60 * 60 * 1000;
const WEBHOOK = `https://discord.com/api/webhooks/900000000000000001/${"a".repeat(68)}`;

describe("error groups", () => {
  let db;
  let store;
  beforeEach(() => {
    db = openDatabase();
    store = new ErrorGroupStore(db);
  });
  afterEach(() => closeDatabase(db));

  it("names a group by its message with numbers and IDs blanked", () => {
    expect(groupKey("Couldn't post in 800000000000000001 after 3 tries")).toBe("Couldn't post in # after # tries");
    expect(groupKey("Command crashed (ref E-7F3A9C)")).toBe("Command crashed (ref #)");
    expect(groupKey("  spaced \n out  ")).toBe("spaced out");
    expect(groupKey("x".repeat(500))).toHaveLength(200);
  });

  it("counts sightings, and says when a group is new", () => {
    expect(store.add({ source: "bot", message: "Sending a reminder crashed", firstAt: NOW - DAY, lastAt: NOW - DAY })).toBe(true);
    expect(store.add({ source: "bot", message: "Sending a reminder crashed", count: 4, firstAt: NOW, lastAt: NOW })).toBe(false);
    // The same message from the dashboard is its own group.
    expect(store.add({ source: "dashboard", message: "Sending a reminder crashed", firstAt: NOW + 1, lastAt: NOW + 1 })).toBe(true);
    expect(store.list()).toMatchObject([
      { source: "dashboard", message: "Sending a reminder crashed", count: 1, firstAt: NOW + 1, lastAt: NOW + 1 },
      { source: "bot", message: "Sending a reminder crashed", count: 5, firstAt: NOW - DAY, lastAt: NOW },
    ]);
    expect(store.total()).toBe(2);
  });

  it("tells one crash from another by where and why", () => {
    const crash = { source: "bot", message: "Command crashed", place: "/role clone", reason: "DiscordAPIError[670006]: Missing guild feature", lines: "src/commands/roleManage.js:268", ref: "E-6D1A86", firstAt: NOW, lastAt: NOW };
    expect(store.add(crash)).toBe(true);
    // Again: one group, with the latest code to search the log for.
    const again = { ...crash, lines: "src/commands/roleManage.js:274", ref: "E-7D8317", lastAt: NOW + 1 };
    expect(store.add(again)).toBe(false);
    expect(store.list()).toEqual([{ ...again, id: expect.any(Number), count: 2 }]);
    expect(store.add({ ...crash, place: "/ban" })).toBe(true);
    expect(store.add({ ...crash, reason: "DiscordAPIError[50001]: Missing Access" })).toBe(true);
    // A position in a text is no new error, but another answer of a server is.
    expect(store.add({ ...crash, reason: "SyntaxError: Bad JSON at position 22" })).toBe(true);
    expect(store.add({ ...crash, reason: "SyntaxError: Bad JSON at position 7" })).toBe(false);
    expect(store.add({ ...crash, reason: "Error: HTTP 500" })).toBe(true);
    expect(store.add({ ...crash, reason: "Error: HTTP 404" })).toBe(true);
    expect(store.total()).toBe(6);
  });

  it("clears one error, or all of those someone has seen", () => {
    ["a", "b", "c"].forEach((message, index) => store.add({ source: "bot", message, firstAt: NOW, lastAt: NOW + index }));
    const [, b] = store.list();
    expect(store.remove(b.id)).toBe(true);
    expect(store.remove(b.id)).toBe(false);
    // "c" came in after the page was opened.
    expect(store.clear(NOW + 1)).toBe(1);
    expect(store.list().map((group) => group.message)).toEqual(["c"]);
    // A cleared error that happens again is new, with an ID of its own.
    expect(store.add({ source: "bot", message: "b", firstAt: NOW, lastAt: NOW })).toBe(true);
    expect(store.list().find((group) => group.message === "b").id).toBeGreaterThan(b.id);
  });

  it("keeps the errors counted before they had a place and a reason", () => {
    const dir = mkdtempSync(join(tmpdir(), "rabble-errors-"));
    const file = join(dir, "bot.db");
    try {
      closeDatabase(openDatabase(file));
      const old = new DatabaseSync(file);
      old.exec(`
        DROP TABLE error_groups;
        CREATE TABLE error_groups (source TEXT NOT NULL, message TEXT NOT NULL, count INTEGER NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL, PRIMARY KEY (source, message));
        CREATE INDEX error_groups_by_time ON error_groups (last_at);
        INSERT INTO error_groups VALUES ('bot', 'Command crashed', 2, 100, 300), ('dashboard', 'Command crashed', 1, 200, 200);
        PRAGMA user_version = 102;
      `);
      old.close();
      const upgraded = openDatabase(file);
      const groups = new ErrorGroupStore(upgraded);
      expect(groups.list()).toMatchObject([
        { source: "bot", message: "Command crashed", place: "", reason: "", count: 2, firstAt: 100, lastAt: 300 },
        { source: "dashboard", message: "Command crashed", place: "", reason: "", count: 1, firstAt: 200, lastAt: 200 },
      ]);
      // Still the same group for an error with nothing more to say.
      expect(groups.add({ source: "bot", message: "Command crashed", firstAt: 400, lastAt: 400 })).toBe(false);
      // The bot and the dashboard start together, so both can run the change.
      upgraded.exec("PRAGMA user_version = 102");
      closeDatabase(upgraded);
      const again = openDatabase(file);
      expect(new ErrorGroupStore(again).list()[0].count).toBe(3);
      closeDatabase(again);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("forgets groups not seen for a month", () => {
    store.add({ source: "bot", message: "old", firstAt: NOW - (KEEP_DAYS + 1) * DAY, lastAt: NOW - (KEEP_DAYS + 1) * DAY });
    store.add({ source: "bot", message: "new", firstAt: NOW, lastAt: NOW });
    expect(store.prune(NOW)).toBe(1);
    expect(store.list().map((group) => group.message)).toEqual(["new"]);
  });

  it("gathers a process's errors and writes them in one go", () => {
    const alert = vi.fn();
    let now = NOW;
    const tracker = createErrorTracker({ store, source: "bot", alert, now: () => now });
    tracker.record("warn", "Rate limited by Discord");
    tracker.record("error", "Couldn't post in 800000000000000001");
    now += 1000;
    tracker.record("error", "Couldn't post in 800000000000000002");
    expect(store.list()).toEqual([]);
    tracker.flush();
    expect(store.list()).toMatchObject([{ source: "bot", message: "Couldn't post in #", count: 2, firstAt: NOW, lastAt: NOW + 1000 }]);
    expect(alert).toHaveBeenCalledWith("New error in the bot: Couldn't post in #");
    // Seen again later: counted, no second alert.
    tracker.record("error", "Couldn't post in 800000000000000003");
    tracker.flush();
    expect(store.list()[0].count).toBe(3);
    expect(alert).toHaveBeenCalledTimes(1);
  });

  it("keeps where and why from the log line, and says so in the note", () => {
    const alert = vi.fn();
    const tracker = createErrorTracker({ store, source: "bot", alert, now: () => NOW });
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    const stop = onProblem(tracker.record);
    const error = Object.assign(new Error("Missing Access"), { name: "DiscordAPIError[50001]", method: "GET", url: "https://discord.com/api/v10/guilds/900000000000000001/channels", stack: "" });
    createLogger("debug").error("Command crashed", { place: "/setup", ref: "E-7F3A9C", userId: "300000000000000001", error });
    createLogger("debug").warn("Slow", { place: "/setup" });
    stop();
    printed.mockRestore();
    tracker.flush();
    expect(store.list()).toEqual([
      { id: 1, source: "bot", message: "Command crashed", place: "/setup", reason: "DiscordAPIError[50001]: Missing Access (GET /guilds/#/channels)", lines: "", ref: "E-7F3A9C", count: 1, firstAt: NOW, lastAt: NOW },
    ]);
    expect(alert.mock.calls).toEqual([["New error in the bot: Command crashed (/setup)\nDiscordAPIError[50001]: Missing Access (GET /guilds/#/channels)\nSearch the log for E-7F3A9C."]]);
  });

  it("never throws when the database is gone", () => {
    const tracker = createErrorTracker({ store, source: "bot" });
    tracker.record("error", "late");
    closeDatabase(db);
    expect(() => tracker.flush()).not.toThrow();
    db = openDatabase();
  });
});

describe("error alerts", () => {
  it("accepts only a Discord webhook address", () => {
    expect(errorWebhookUrl({})).toBeNull();
    expect(errorWebhookUrl({ ERROR_WEBHOOK_URL: ` ${WEBHOOK} ` })).toBe(WEBHOOK);
    expect(() => errorWebhookUrl({ ERROR_WEBHOOK_URL: "https://example.com/hook" })).toThrow(/Discord webhook/);
    expect(() => errorWebhookUrl({ ERROR_WEBHOOK_URL: WEBHOOK.replace("https", "http") })).toThrow();
  });

  it("posts a short note without mentions, a few at most per window", async () => {
    const fetch = vi.fn(async () => ({ ok: true }));
    let now = NOW;
    const alerts = createErrorAlerts({ url: WEBHOOK, fetch, now: () => now });
    expect(await alerts.send("New error in the bot: @everyone boom")).toBe(true);
    const [url, request] = fetch.mock.calls[0];
    expect(url).toBe(WEBHOOK);
    expect(JSON.parse(request.body)).toEqual({ content: "New error in the bot: @everyone boom", allowed_mentions: { parse: [] } });
    for (let n = 1; n < MAX_ALERTS; n += 1) {
      await alerts.send(`error ${n}`);
    }
    expect(await alerts.send("one too many")).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(MAX_ALERTS);
    now += ALERT_WINDOW_MS;
    expect(await alerts.send("later")).toBe(true);
  });

  it("stays quiet when the webhook fails or isn't set", async () => {
    const failing = createErrorAlerts({ url: WEBHOOK, fetch: async () => Promise.reject(new Error("offline")) });
    expect(await failing.send("x")).toBe(false);
    const fetch = vi.fn();
    expect(await createErrorAlerts({ url: null, fetch }).send("x")).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
});
