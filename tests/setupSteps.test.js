// The Overview's Setup steps, and who is greeted with the quick setup
// (public/setupSteps.js).
import { describe, expect, it } from "vitest";
import { MAX_TRIES, setupStarted, setupSteps, thingsToTry } from "../src/dashboard/public/setupSteps.js";
import { SETUP_STEPS } from "../src/dashboard/settingsRules.js";
import { introEmbed } from "../src/guilds/guildJoin.js";
import { dashboardSource } from "./helpers/pageSource.js";

const CHANNEL = "800000000000000001";
const ROLE = "700000000000000001";

describe("setup steps", () => {
  it("are the steps a server can skip, in the same order", () => {
    // The dashboard also still accepts the old way of saying "no Rabble updates".
    expect(SETUP_STEPS.slice(0, setupSteps().length)).toEqual(setupSteps().map((step) => step.id));
    expect(SETUP_STEPS.length).toBe(setupSteps().length + 1);
  });

  it("each name a text and a page, and start undone", () => {
    for (const step of setupSteps()) {
      expect(step.key, step.id).toMatch(/^setup[A-Z]\w+$/);
      expect(step.page, step.id).toMatch(/^[a-z]+$/);
      expect(step.done, step.id).toBe(false);
    }
  });

  it("are done once their setting is saved", () => {
    const done = (settings) => setupSteps(settings).filter((step) => step.done).map((step) => step.id);
    // One logs channel also covers where moderation cases go.
    expect(done({ logsChannelId: CHANNEL })).toEqual(["logs", "modLog"]);
    expect(done({ modLogChannelId: CHANNEL })).toEqual(["modLog"]);
    expect(done({ modRoleIds: [ROLE], automod: { enabled: true }, welcomeChannelId: CHANNEL })).toEqual(["modRole", "automod", "welcome"]);
    expect(done({ modRoleIds: [], dashboardRoleIds: [], automod: { enabled: false } })).toEqual([]);
  });
});

describe("a server that hasn't started", () => {
  it("has no step done and none skipped", () => {
    expect(setupStarted()).toBe(false);
    expect(setupStarted({})).toBe(false);
    // What a new server has before anyone touches it, and settings no step is about.
    expect(setupStarted({ commandRules: { country: { disabled: true } }, language: "de", leveling: { enabled: true } })).toBe(false);
    // Choosing about Rabble updates alone isn't setting the server up.
    expect(setupStarted({ rabbleUpdates: false })).toBe(false);
    expect(setupStarted({ setupSkipped: ["updates"] })).toBe(false);
  });

  it("has started with one step done, or one turned down", () => {
    expect(setupStarted({ logsChannelId: CHANNEL })).toBe(true);
    expect(setupStarted({ automod: { enabled: true } })).toBe(true);
    expect(setupStarted({ welcomeChannelId: CHANNEL })).toBe(true);
    expect(setupStarted({ setupSkipped: ["country"] })).toBe(true);
  });
});

describe("the welcome on the Overview", () => {
  const page = dashboardSource();

  it("greets only a server that hasn't started, however it got there", () => {
    expect(page).toContain('const arrived = new URLSearchParams(location.search).get("added") === "1";');
    expect(page).toContain("const justAdded = arrived && !setupStarted(data.settings);");
    // The address is tidied either way, and Discord gets its extra tries.
    expect(page).toMatch(/loadOverview\(guildId, arrived \? 3 : 1\)/);
    expect(page).toMatch(/if \(arrived\) \{\s+history\.replaceState\(null, "", `\/g\/\$\{guildId\}`\);/);
  });

  it("shares its steps with the Setup card", () => {
    const card = page.slice(page.indexOf("function setupCard("), page.indexOf("function openQuickSetup("));
    expect(card).toContain("const steps = setupSteps(settings);");
  });
});

describe("the hello message's way to the dashboard", () => {
  it("is the button alone: the text names it and carries no address of its own", () => {
    const text = introEmbed({ language: "en", dashboardUrl: "https://rabble.example.com", countriesOff: false }).toJSON().description;
    expect(text).toContain("**Open dashboard**");
    expect(text).not.toMatch(/https?:\/\//);
  });
});

describe("things to try after the quick setup", () => {
  it("start with a sample in the channel just picked, the welcome first", () => {
    expect(thingsToTry({ logsChannelId: CHANNEL })).toEqual(["logs", "tickets"]);
    expect(thingsToTry({ logsChannelId: CHANNEL, welcomeChannelId: CHANNEL })).toEqual(["welcome", "tickets"]);
  });

  it("leave out a ticket button that is already there, and always offer something", () => {
    expect(thingsToTry()).toEqual(["tickets", "audit"]);
    expect(thingsToTry({ logsChannelId: CHANNEL, tickets: { channelId: CHANNEL } })).toEqual(["logs", "audit"]);
    expect(thingsToTry({ ticketPanels: [{ id: "a", channelId: CHANNEL }] })).toEqual(["audit"]);
    expect(thingsToTry({ ticketPanels: [{ id: "a", channelId: null }] }).length).toBeLessThanOrEqual(MAX_TRIES);
  });
});
