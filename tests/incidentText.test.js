import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { seenLines, updateLines, whatWasDone, whyItHappened } from "../src/dashboard/public/incidentText.js";
import { AUTO_UPDATES, AutoUpdate, INCIDENT_STATUSES } from "../src/stats/incidents.js";

const english = JSON.parse(readFileSync(new URL("../src/dashboard/public/locales/en.json", import.meta.url), "utf8"));
const say = (lines) =>
  lines
    .map(([name, values = {}]) => {
      expect(english, name).toHaveProperty(name);
      return english[name].replace(/\{(\w+)\}/g, (_match, value) => values[value]);
    })
    .join(" ");
const incident = (details) => ({ status: "investigating", cause: null, fix: null, observed: null, updates: [], ...details });

describe("what was done about an incident", () => {
  it("is what a developer wrote, whatever the system saw", () => {
    expect(whatWasDone(incident({ status: "resolved", fix: "We went back to 3.4.0.", observed: { restarted: true } }))).toEqual({ text: "We went back to 3.4.0." });
  });

  it("is what the system saw when nobody wrote it", () => {
    const done = (observed, status = "monitoring") => say(whatWasDone(incident({ status, observed })).lines);
    expect(done({ restarted: true })).toBe("Rabble was started again.");
    expect(done({ restarted: true, server: true })).toBe("The machine Rabble runs on restarted. Rabble was started again.");
    expect(done({ restarted: true, installed: "3.4.1" }, "resolved")).toBe("Version 3.4.1 was installed. Rabble was started again.");
    expect(done({ restarted: false })).toBe("Rabble started responding again without a restart.");
    expect(done({ installed: "3.4.1" }, "fixing")).toBe("Version 3.4.1 was installed. Rabble isn't back online yet.");
  });

  it("never claims a fix nobody wrote or saw", () => {
    for (const status of INCIDENT_STATUSES) {
      const done = whatWasDone(incident({ status }));
      expect(done).not.toHaveProperty("text");
      expect(done).not.toHaveProperty("lines");
      expect(say([done.missing])).toBe(
        ["monitoring", "resolved"].includes(status) ? "What was done hasn't been written up yet." : "There's no fix to report yet. It will be posted here as soon as there is one.",
      );
    }
    expect(seenLines(null)).toEqual([]);
    expect(seenLines({})).toEqual([]);
  });
});

describe("why an incident happened", () => {
  it("is what a developer wrote", () => {
    expect(whyItHappened(incident({ cause: "A bad update." }))).toEqual({ text: "A bad update." });
  });

  it("says where it stands until then", () => {
    const why = (details) => say([whyItHappened(incident(details)).missing]);
    expect(why({})).toMatch(/^We don't know the cause yet/);
    expect(why({ status: "fixing", updates: [{ status: "identified", auto: null, note: "Found it." }] })).toMatch(/^We found the cause/);
    // The system moves it to Fixing when a version goes in: nobody has found the cause.
    expect(why({ status: "fixing", updates: [{ status: "fixing", auto: "installed", note: "" }] })).toMatch(/^We don't know the cause yet/);
    expect(why({ status: "resolved" })).toBe("What caused this hasn't been written up yet.");
  });
});

describe("the automatic updates", () => {
  it("each have their sentences", () => {
    for (const auto of AUTO_UPDATES) {
      expect(say(updateLines({ auto, facts: auto === AutoUpdate.INSTALLED ? { installed: "3.4.1" } : null })), auto).not.toBe("");
    }
    expect(new Set(AUTO_UPDATES.map((auto) => say(updateLines({ auto, facts: { installed: "3.4.1" } })))).size).toBe(AUTO_UPDATES.length);
  });

  it("say how the bot came back, and only that it is back when that isn't known", () => {
    expect(say(updateLines({ auto: AutoUpdate.BACK, facts: { restarted: true, installed: "3.4.1" } }))).toBe(
      "Version 3.4.1 was installed. Rabble was started again. It's back online, and we're watching to make sure it stays up.",
    );
    expect(say(updateLines({ auto: AutoUpdate.BACK, facts: null }))).toBe("Rabble is back online. We're watching to make sure it stays up.");
  });

  it("don't take what was noted when the bot stopped for something that was done", () => {
    expect(say(updateLines({ auto: AutoUpdate.DETECTED, facts: { lastSeen: 1, version: "3.3.0", installed: "3.4.0" } }))).toMatch(/^Rabble stopped responding\./);
  });
});
