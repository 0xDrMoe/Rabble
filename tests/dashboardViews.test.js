import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pageSource } from "./helpers/pageSource.js";

// The sidebar groups and the Basic/Advanced views (public/app.js) are read
// from the source, like the other dashboard page tests.
const page = pageSource();
const css = readFileSync(new URL("../src/dashboard/public/style.css", import.meta.url), "utf8");
const english = JSON.parse(readFileSync(new URL("../src/dashboard/public/locales/en.json", import.meta.url), "utf8"));
const nav = page.match(/const NAV = \[([\s\S]*?)\n\];/)[1];
const groups = [...nav.matchAll(/group: "(\w+)"/g)].map((match) => match[1]);
const navPages = [...nav.matchAll(/\{ id: "(\w+)"/g)].map((match) => match[1]);

describe("dashboard organisation", () => {
  it("names every sidebar group, and lists each page once", () => {
    for (const group of groups) {
      expect(english, group).toHaveProperty(`navGroup_${group}`);
    }
    expect(new Set(navPages).size).toBe(navPages.length);
  });

  it("keeps sidebar groups short enough to scan", () => {
    for (const block of nav.split(/\n  \{\n    group: /).slice(1)) {
      expect([...block.matchAll(/\{ id: "/g)].length, block.slice(0, 20)).toBeLessThanOrEqual(6);
    }
  });

  it("gives every group an icon and a color, and shows one with a single page as a plain link", () => {
    for (const block of nav.split(/\n  \{\n    group: /).slice(1)) {
      expect(block, block.slice(0, 20)).toMatch(/^"\w+",\n    icon: "\w+",\n    tone: "\w+",/);
    }
    expect(groups.length).toBeLessThanOrEqual(11);
    // Only the open page's group lists its pages.
    expect(css).toContain(".nav-pages");
    expect(page).toContain("aria-expanded");
  });

  it("keeps ticket setup alone under Tickets, and the tickets themselves under Logging", () => {
    const pagesIn = (group) => {
      const block = nav.split(/\n  \{\n    group: /).find((part) => part.startsWith(`"${group}"`));
      return [...block.matchAll(/\{ id: "(\w+)"/g)].map((match) => match[1]);
    };
    expect(pagesIn("tickets")).toEqual(["tickets"]);
    expect(pagesIn("logs")).toEqual(["logging", "tickethistory", "activity", "problems"]);
    // Links to one ticket, or to a filtered list, from before the move still open it.
    expect(page).toContain('pageId === "tickets" && ["ticket", "status", "user"]');
  });

  it("gives Basic/Advanced only to real pages, each hiding something in Basic", () => {
    const viewPages = [...page.matchAll(/pageViews\("(\w+)"/g)].map((match) => match[1]);
    expect(viewPages.length).toBeGreaterThanOrEqual(8);
    for (const id of viewPages) {
      expect(navPages, id).toContain(id);
      const start = page.indexOf(`pageViews("${id}"`);
      const body = page.slice(start, page.indexOf("\n}\n", start));
      expect(body, id).toMatch(/onlyIn\("advanced"/);
    }
  });

  it("hides each view's blocks in the other view", () => {
    for (const [view, other] of [
      ["basic", "advanced"],
      ["advanced", "basic"],
    ]) {
      expect(css).toContain(`.content[data-view="${view}"] .only-${other}`);
    }
  });
});
