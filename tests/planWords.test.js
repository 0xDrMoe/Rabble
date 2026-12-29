// The limits people read about are the ones in the plan table (planLimits.js).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GUIDE } from "../src/dashboard/public/guide.js";
import { limitWords, PLAN_LIMITS } from "../src/dashboard/public/planLimits.js";

const LANGUAGES = ["en", "es", "de", "fr", "pt", "it", "ar"];
const locale = (folder, language) => JSON.parse(readFileSync(new URL(`../src/${folder}/locales/${language}.json`, import.meta.url), "utf8"));

describe("plan limits in words", () => {
  it("names what each plan allows", () => {
    const { free, pro } = PLAN_LIMITS.feeds;
    expect(limitWords("feeds")).toBe(`${free} (${pro} with Pro)`);
    expect(limitWords("feeds", "feeds")).toBe(`${free} feeds (${pro} with Pro)`);
    expect(limitWords("quotes")).toMatch(/^\d,\d{3} \(\d,\d{3} with Pro\)$/);
    expect(() => limitWords("cookies")).toThrow("cookies");
  });

  // Where the Guide says how many of something a server can have.
  const TOPICS = {
    purgeMessages: ["moderation", "cmdpurge"],
    massBan: ["moderation", "cmdmassban"],
    ticketPanels: ["tickets", "cmdtickets"],
    ticketCategories: ["tickets", "cmdtickets"],
    autoCloseHours: ["cmdtickets"],
    bannedWords: ["cmdsettings"],
    allowedDomains: ["cmdsettings"],
    autoroles: ["roles", "cmdwelcome"],
    rolePanels: ["cmdrolepanel"],
    colorRoles: ["colors", "cmdcolor"],
    levelRewards: ["cmdlevels"],
    statCounters: ["counters", "cmdstats"],
    playlists: ["music", "cmdplaylist"],
    playlistSongs: ["music", "cmdplaylist"],
    musicQueue: ["cmdmusic"],
    remindersPerMember: ["reminders", "cmdremind"],
    tags: ["tags", "cmdtags"],
    autoResponders: ["responders", "cmdautoresponder"],
    scheduledMessages: ["scheduled", "cmdschedule"],
    feeds: ["feeds", "cmdfeed"],
    polls: ["cmdpoll"],
  };
  const topics = new Map(GUIDE.flatMap((part) => part.sections.map((section) => [section.id, JSON.stringify(section)])));

  it.each(Object.entries(TOPICS))("the Guide has the plans' numbers for %s", (key, ids) => {
    const [free, pro] = limitWords(key).split(" (");
    for (const id of ids) {
      // "10 (50 with Pro)", with or without a word after the first number.
      expect(topics.get(id), id).toMatch(new RegExp(`\\b${free}(?: [a-z ]+)? \\(${pro.replace(")", "\\)")}`));
    }
  });

  it("the Guide has them for calendars and events", () => {
    const { calendars, calendarEvents } = PLAN_LIMITS;
    expect(topics.get("events")).toContain(`Pro: ${calendars.pro} calendars, ${calendarEvents.pro} events`);
    expect(topics.get("cmdcalendar")).toContain(`Free servers have ${calendars.free}, Pro servers ${calendars.pro}.`);
    expect(topics.get("cmdevent")).toContain(`Free servers have ${calendarEvents.free} upcoming events, Pro servers ${calendarEvents.pro}.`);
  });

  // These can't follow the table (they're plain text in 7 languages), so they
  // leave the number to the count on the page, or to the reply that refuses.
  it("help texts don't write a plan's limit by hand", () => {
    for (const language of LANGUAGES) {
      const site = locale("dashboard/public", language);
      const bot = locale("i18n", language);
      for (const words of [site.feedsListHelp, site.countersListHelp, site.formsListHelp, bot.purgeAmountOptionDescription, bot.purgeCheckOptionDescription, bot.massbanCommandDescription, bot.ticketsPanelDescription]) {
        expect(words, language).toMatch(/^\D+$/);
      }
    }
  });
});
