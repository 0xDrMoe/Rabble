import { describe, expect, it, vi } from "vitest";
import { dayKey, daysInMonth, fillStatus, isDayKey, MAX_STATUS_LENGTH, showsOn, STATUS_NUMBERS, unknownNumbers } from "../src/dashboard/public/statusText.js";
import { ORIGINAL_STATUSES, StatusMessageStore } from "../src/stats/statusMessages.js";
import { createStatusRotation, shortNumber, statusChoices, statusRotationOn, statusValues } from "../src/stats/statusRotation.js";
import { fakeLogger } from "./helpers/fakes.js";

const JUNE = Date.UTC(2026, 5, 15, 12);
const FULL = {
  servers: 1250,
  members: 98_760,
  commandsRun: 1_234_567,
  cases: 4200,
  tickets: 310,
  uptimePercent: 99.98,
  ping: 42,
  musicPlayers: 3,
  upSince: JUNE - 5 * 24 * 60 * 60 * 1000,
  version: "3.62.0",
  site: "rabble.bot",
};

// What can be shown with Rabble's own messages and these numbers.
const original = new StatusMessageStore().list();
const statusLines = (stats, now) => statusChoices(original, statusValues(stats, now), now).map(({ text }) => text);

describe("rotating status", () => {
  it("rounds numbers down and keeps them short", () => {
    expect(shortNumber(950)).toBe("950");
    expect(shortNumber(1999)).toBe("1.9K");
    expect(shortNumber(12_480)).toBe("12.4K");
    expect(shortNumber(1_234_567)).toBe("1.2M");
  });

  it("is on unless BOT_STATUS says off", () => {
    expect(statusRotationOn({})).toBe(true);
    expect(statusRotationOn({ BOT_STATUS: "" })).toBe(true);
    expect(statusRotationOn({ BOT_STATUS: " OFF " })).toBe(false);
    expect(statusRotationOn({ BOT_STATUS: "false" })).toBe(false);
  });

  it("builds lines from the bot's numbers", () => {
    const lines = statusLines(FULL, JUNE);
    expect(lines).toContain("🦋 Fluttering through 1.2K servers");
    expect(lines).toContain("👀 Watching over 98.7K members");
    expect(lines).toContain("⚡ 1.2M commands run and counting");
    expect(lines).toContain("📈 99.98% uptime over the last 30 days");
    expect(lines).toContain("🏓 42 ms ping. Blink and you miss it");
    expect(lines).toContain("🎶 Playing music in 3 servers right now");
    expect(lines).toContain("☀️ Awake for 5 days straight");
    expect(lines).toContain("💜 /help · rabble.bot");
    expect(new Set(lines).size).toBe(lines.length);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(MAX_STATUS_LENGTH);
    }
  });

  it("leaves out numbers that are missing, tiny or nothing to boast about", () => {
    const lines = statusLines({ servers: 1, members: null, commandsRun: 0, uptimePercent: 91.2, ping: -1, musicPlayers: 0, upSince: null }, JUNE);
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.join("\n")).not.toMatch(/\d/);
    expect(lines.join("\n")).not.toContain("/help ·");
    // A slow ping isn't shown either.
    expect(statusLines({ ping: 480 }, JUNE).join("\n")).not.toContain("ms ping");
    expect(statusLines(undefined, JUNE).length).toBeGreaterThan(3);
  });

  it("adds lines for a few days of the year", () => {
    const own = (date) => statusLines({}, date).filter((line) => !statusLines({}, JUNE).includes(line));
    expect(own(JUNE)).toEqual([]);
    expect(own(Date.UTC(2026, 11, 25))).toEqual([expect.stringContaining("holidays"), expect.stringContaining("presents")]);
    expect(own(Date.UTC(2026, 11, 31, 23))).toEqual([expect.stringContaining("New Year")]);
    expect(own(Date.UTC(2027, 0, 1))).toEqual([expect.stringContaining("New Year")]);
    expect(own(Date.UTC(2027, 0, 2))).toEqual([]);
    expect(own(Date.UTC(2026, 10, 8))).toEqual([expect.stringContaining("birthday")]);
    expect(own(Date.UTC(2026, 9, 31))).toEqual([expect.stringContaining("Boo")]);
  });

  it("shows every line once before repeating, and never the same twice in a row", () => {
    const shown = [];
    const rotation = createStatusRotation({ messages: () => original, read: () => FULL, show: (text) => shown.push(text), now: () => JUNE });
    const total = statusLines(FULL, JUNE).length;
    for (let turn = 0; turn < total * 3; turn += 1) {
      expect(rotation.next()).toBe(shown.at(-1));
    }
    expect(new Set(shown.slice(0, total)).size).toBe(total);
    expect(new Set(shown.slice(total, total * 2)).size).toBe(total);
    for (let index = 1; index < shown.length; index += 1) {
      expect(shown[index]).not.toBe(shown[index - 1]);
    }
    expect(rotation.current).toBe(shown.at(-1));
  });

  it("uses fresh numbers on every turn", () => {
    let servers = 10;
    const shown = [];
    // Always the first line left: the server count comes first.
    const rotation = createStatusRotation({ messages: () => original, read: () => ({ servers }), show: (text) => shown.push(text), random: () => 0.999, now: () => JUNE });
    const total = statusLines({ servers }, JUNE).length;
    for (let turn = 0; turn < total; turn += 1) {
      rotation.next();
    }
    expect(shown).toContain("🦋 Fluttering through 10 servers");
    servers = 11;
    for (let turn = 0; turn < total; turn += 1) {
      rotation.next();
    }
    expect(shown).toContain("🦋 Fluttering through 11 servers");
  });

  it("counts a message as shown even when its number changes", () => {
    // The ping is different on every turn, and still waits for the others.
    let ping = 20;
    const shown = [];
    const rotation = createStatusRotation({ messages: () => original, read: () => ({ ping: (ping += 1) }), show: (text) => shown.push(text), now: () => JUNE });
    const total = statusLines({ ping }, JUNE).length;
    for (let turn = 0; turn < total * 4; turn += 1) {
      rotation.next();
    }
    expect(shown.filter((text) => text.includes("ms ping"))).toHaveLength(4);
  });

  it("follows changes to the messages, and takes the last one down", () => {
    const store = new StatusMessageStore();
    store.list().forEach(({ id }) => store.change(id, { on: false }));
    const show = vi.fn();
    const report = vi.fn();
    const rotation = createStatusRotation({ messages: () => store.list(), read: () => FULL, show, report, now: () => JUNE });
    // Nothing is on: there is nothing to show, and nothing to take down.
    expect(rotation.next()).toBeNull();
    expect(show).not.toHaveBeenCalled();
    expect(report).toHaveBeenLastCalledWith({ text: null, values: expect.objectContaining({ servers: "1.2K" }) });

    const { id } = store.add({ text: "Hi from {servers} servers" });
    expect(rotation.next()).toBe("Hi from 1.2K servers");
    expect(report).toHaveBeenLastCalledWith({ text: "Hi from 1.2K servers", values: expect.any(Object) });
    // The only message stays up.
    expect(rotation.next()).toBe("Hi from 1.2K servers");
    store.remove(id);
    expect(rotation.next()).toBeNull();
    expect(show).toHaveBeenLastCalledWith(null);
    expect(rotation.current).toBeNull();
    show.mockClear();
    rotation.next();
    expect(show).not.toHaveBeenCalled();
  });

  it("changes on a timer, and stops", () => {
    vi.useFakeTimers();
    try {
      const show = vi.fn();
      const rotation = createStatusRotation({ messages: () => original, read: () => FULL, show, everyMs: 1000 });
      rotation.start();
      expect(show).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(3000);
      expect(show).toHaveBeenCalledTimes(4);
      // Starting again doesn't leave two timers running.
      rotation.start();
      vi.advanceTimersByTime(1000);
      expect(show).toHaveBeenCalledTimes(6);
      rotation.stop();
      vi.advanceTimersByTime(5000);
      expect(show).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps going when Discord or the numbers fail", () => {
    const logger = fakeLogger();
    let broken = true;
    const show = vi.fn(() => {
      if (broken) {
        throw new Error("not connected");
      }
    });
    const rotation = createStatusRotation({ messages: () => original, read: () => FULL, show, logger, now: () => JUNE });
    expect(rotation.next()).toBeNull();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(rotation.current).toBeNull();
    broken = false;
    expect(rotation.next()).toEqual(expect.any(String));
    const failing = createStatusRotation({ messages: () => original, read: () => { throw new Error("db closed"); }, show, logger });
    expect(failing.next()).toBeNull();
  });
});

describe("the words of a status message", () => {
  it("fills in live numbers, and says which have nothing to show", () => {
    expect(fillStatus("{servers} servers, v{version}", { servers: "45", version: "3.1.0" })).toEqual({ text: "45 servers, v3.1.0", missing: [] });
    expect(fillStatus("{ping} ms, {ping} {music}", { ping: null, music: "3" })).toEqual({ text: "{ping} ms, {ping} 3", missing: ["ping"] });
    // Not known yet (the bot hasn't reported): left as typed.
    expect(fillStatus("{servers} servers", {})).toEqual({ text: "{servers} servers", missing: [] });
  });

  it("finds what isn't a live number", () => {
    expect(unknownNumbers("{servers} {server} {Servers} { ping } {server}")).toEqual(["{server}", "{Servers}", "{ ping }"]);
    expect(unknownNumbers("no numbers :{ }")).toEqual([]);
  });

  it("gives every live number a value, or null", () => {
    expect(Object.keys(statusValues())).toEqual(STATUS_NUMBERS);
    expect(Object.values(statusValues())).toEqual(STATUS_NUMBERS.map(() => null));
    expect(Object.values(statusValues(FULL, JUNE)).every((value) => typeof value === "string")).toBe(true);
  });

  it("knows the days of the year", () => {
    expect(["01-01", "02-29", "12-31"].every(isDayKey)).toBe(true);
    expect(["02-30", "13-01", "00-10", "04-31", "1-1", "2026-01-01", "", null, 5].some(isDayKey)).toBe(false);
    expect(daysInMonth(2)).toBe(29);
    expect(dayKey(3, 7)).toBe("03-07");
    expect(showsOn(null, "06-15")).toBe(true);
    const summer = { first: "06-01", last: "08-31" };
    expect(["06-01", "08-31"].every((day) => showsOn(summer, day))).toBe(true);
    expect(["05-31", "09-01"].some((day) => showsOn(summer, day))).toBe(false);
    const winter = { first: "12-20", last: "01-05" };
    expect(["12-20", "12-31", "01-05"].every((day) => showsOn(winter, day))).toBe(true);
    expect(["12-19", "01-06", "06-15"].some((day) => showsOn(winter, day))).toBe(false);
  });
});

describe("the status messages kept", () => {
  it("starts with Rabble's own, all on, each fine as it is", () => {
    const list = new StatusMessageStore().list();
    expect(list.map(({ id }) => id)).toEqual(ORIGINAL_STATUSES.map(({ id }) => id));
    expect(new Set(list.map(({ id }) => id)).size).toBe(list.length);
    for (const message of list) {
      expect(message, message.id).toMatchObject({ own: false, on: true, edited: false });
      expect(message.id).toMatch(/^[a-z][a-z-]{1,30}$/);
      expect(message.text.length).toBeLessThanOrEqual(MAX_STATUS_LENGTH);
      expect(unknownNumbers(message.text), message.id).toEqual([]);
      expect(message.days === null || (isDayKey(message.days.first) && isDayKey(message.days.last)), message.id).toBe(true);
    }
  });

  it("adds, changes and deletes the developers' own, newest first", () => {
    const store = new StatusMessageStore();
    const one = store.add({ text: "One" });
    const two = store.add({ text: "Two", days: { first: "02-14", last: "02-14" } });
    expect(one).toEqual({ id: expect.stringMatching(/^\d+$/), own: true, text: "One", days: null, on: true, edited: false });
    expect(store.list().slice(0, 2)).toEqual([two, one]);
    expect(store.change(one.id, { on: false })).toEqual({ ...one, on: false });
    expect(store.change(one.id, { text: "Uno" })).toEqual({ ...one, text: "Uno", on: false });
    expect(store.change(two.id, { days: null })).toEqual({ ...two, days: null });
    expect(store.reset(two.id)).toBeNull();
    expect(store.remove(one.id)).toBe(true);
    expect(store.remove(one.id)).toBe(false);
    expect(store.change(one.id, { on: true })).toBeNull();
  });

  it("keeps a change to an original apart from its own words", () => {
    const store = new StatusMessageStore();
    const ping = store.get("ping");
    expect(store.change("ping", { on: false })).toEqual({ ...ping, on: false });
    // Reworded while it is off: both are kept, and the original words come back alone.
    expect(store.change("ping", { text: "{ping} ms" })).toEqual({ ...ping, text: "{ping} ms", on: false, edited: true });
    expect(store.reset("ping")).toEqual({ ...ping, on: false });
    expect(store.change("ping", { on: true })).toEqual(ping);
    // On other days only, then back by hand.
    const birthday = store.get("birthday");
    expect(store.change("birthday", { days: null })).toEqual({ ...birthday, days: null, edited: true });
    expect(store.change("birthday", { days: { first: "11-08", last: "11-08" } })).toEqual(birthday);
    expect(store.remove("ping")).toBe(false);
    expect(store.change("nope", { on: false })).toBeNull();
  });
});
