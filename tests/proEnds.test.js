// What the dashboard answers for a server that set Pro extras up and then
// lost Pro: nothing is gone, and what doesn't run right now can be told from
// what does. The bot's side is tested with each feature (events, leveling,
// scheduled, formFeeds, music).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "../src/events/eventStore.js";
import { LevelStore } from "../src/leveling/levelStore.js";
import { Plan, PlanStore } from "../src/plans/plans.js";
import { MIN_INTERVAL_MS, PRO_MIN_INTERVAL_MS } from "../src/scheduled/scheduler.js";
import { Setting } from "../src/settings/guildSettings.js";
import { closeDatabase } from "../src/storage/database.js";
import { G1, proDashboard, USER } from "./helpers/proDashboard.js";

const CHANNEL_ID = "800000000000000001";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

describe("the dashboard once Pro is over", () => {
  let dash;
  let cookies;
  const read = async (path) => (await dash.send(cookies, "GET", `/api/guilds/${G1}/${path}`)).json();
  const setPlan = (plan) => new PlanStore(dash.db).grant(G1, plan);

  beforeEach(async () => {
    dash = await proDashboard({ discordExtra: { user: vi.fn(async () => ({ id: USER, username: "moe" })) } });
    cookies = await dash.login();
  });

  afterEach(async () => {
    await dash.app.close();
    closeDatabase(dash.db);
  });

  it("lists a repeating event whose date is over, without counting it", async () => {
    const calendar = { id: "0a1b2c3d", name: "Community", channelId: CHANNEL_ID, timeZone: "UTC" };
    await dash.guildSettings.set(G1, Setting.CALENDARS, { managerRoleIds: [], calendars: [calendar] });
    const events = new EventStore(dash.db);
    const at = Date.now();
    const add = (title, startsAt, extra = {}) => events.create({ guildId: G1, calendarId: calendar.id, title, startsAt, durationMs: HOUR, createdBy: USER, createdAt: at, ...extra }).id;
    const weekly = add("Weekly", at - 2 * DAY, { repeat: "weekly", capacity: 5 });
    add("Over", at - DAY);
    const next = add("Next", at + DAY);

    const free = await read("events");
    expect(free).toMatchObject({ pro: false, upcoming: 1 });
    expect(free.events.map((event) => event.id)).toEqual([weekly, next]);
    // What was picked is still there to see, and to change.
    expect(free.events[0]).toMatchObject({ repeat: "weekly", capacity: 5 });
    const renamed = await dash.send(cookies, "PATCH", `/api/guilds/${G1}/events/${weekly}`, { title: "Every week" });
    expect(renamed.json().event).toMatchObject({ title: "Every week", repeat: "weekly", capacity: 5 });

    // With Pro the bot moves it to its next date within seconds.
    setPlan(Plan.PRO);
    const pro = await read("events");
    expect(pro).toMatchObject({ pro: true, upcoming: 2 });
    expect(pro.events.map((event) => event.id)).toEqual([next]);
  });

  it("says how often a scheduled message was set to repeat, and how often it does", async () => {
    setPlan(Plan.PRO);
    const add = (intervalMs) => dash.send(cookies, "POST", `/api/guilds/${G1}/scheduled`, { channelId: CHANNEL_ID, content: "Hi", at: Date.now() + DAY, intervalMs });
    for (const intervalMs of [PRO_MIN_INTERVAL_MS, DAY, null]) {
      expect((await add(intervalMs)).statusCode).toBe(200);
    }
    const repeats = async () => (await read("scheduled")).messages.map((message) => [message.intervalMs, message.repeatMs]).sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
    expect(await repeats()).toEqual([[null, null], [PRO_MIN_INTERVAL_MS, PRO_MIN_INTERVAL_MS], [DAY, DAY]]);
    setPlan(Plan.FREE);
    expect(await repeats()).toEqual([[null, null], [PRO_MIN_INTERVAL_MS, MIN_INTERVAL_MS], [DAY, DAY]]);
    expect((await add(PRO_MIN_INTERVAL_MS)).statusCode).toBe(400);
  });

  it("shows levels on the standard curve while the server's own is paused", async () => {
    await dash.guildSettings.set(G1, Setting.LEVELING, { enabled: true, levelFormula: "100" });
    new LevelStore(dash.db).setXp(G1, USER, 300, "moe");
    const shown = async () => {
      const [entry] = (await read("levels")).entries;
      return [entry.level, entry.current, entry.needed];
    };
    expect(await shown()).toEqual([2, 45, 220]);
    setPlan(Plan.PRO);
    expect(await shown()).toEqual([3, 0, 100]);
    setPlan(Plan.FREE);
    expect(dash.guildSettings.get(G1, Setting.LEVELING).levelFormula).toBe("100");
  });
});
