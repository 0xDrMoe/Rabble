import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pageSource } from "./helpers/pageSource.js";

// The look every page of a server shares: one header (pageHero), and a page that
// is a list of sections (foldSection), which search finds by name.
const page = pageSource();
const guide = readFileSync(new URL("../src/dashboard/public/guide.js", import.meta.url), "utf8");
const english = JSON.parse(readFileSync(new URL("../src/dashboard/public/locales/en.json", import.meta.url), "utf8"));

const nav = page.match(/const NAV = \[([\s\S]*?)\n\];/)[1];
const navPages = [...nav.matchAll(/\{ id: "(\w+)"/g)].map((match) => match[1]);
const sections = [...page.match(/const PAGE_SECTIONS = \{([\s\S]*?)\n\};/)[1].matchAll(/^  (\w+): (\[[^\]]*\]),$/gm)].map(([, id, keys]) => [id, JSON.parse(keys)]);

describe("dashboard page look", () => {
  it("gives the shared header only to real pages", () => {
    const withHeader = [...page.matchAll(/pageHero\(\s*"(\w+)"/g)].map((match) => match[1]);
    expect(withHeader.length).toBeGreaterThan(15);
    for (const id of withHeader) {
      expect(navPages, id).toContain(id);
    }
  });

  it("lists for search only sections that are there, on pages that are there", () => {
    expect(sections.length).toBeGreaterThan(20);
    for (const [id, keys] of sections) {
      expect(navPages, id).toContain(id);
      expect(keys.length, id).toBeGreaterThan(0);
      for (const key of keys) {
        expect(english, `${id}: ${key}`).toHaveProperty(key);
        // The title of a card somewhere: t("key"), or a name handed to a helper that makes one.
        expect(page.split(`"${key}"`).length, `${id}: ${key}`).toBeGreaterThan(2);
      }
      // A result opens the first section with its title, so no two share one.
      const titles = keys.map((key) => english[key]);
      expect(new Set(titles).size, id).toBe(titles.length);
    }
  });

  it("opens a Guide topic that is there from Help", () => {
    const topics = new Set([...guide.matchAll(/^\s+id: "(\w+)"/gm)].map((match) => match[1]));
    const chosen = [...page.match(/const HELP_TOPICS = \{([^}]*)\}/)[1].matchAll(/(\w+): "(\w+)"/g)];
    expect(chosen.length).toBeGreaterThan(3);
    for (const [, id, topic] of chosen) {
      expect(navPages, id).toContain(id);
      expect(topics.has(topic), topic).toBe(true);
    }
  });

  it("keeps the layout ids of cards whose title changed", () => {
    expect(page).toContain('layoutAs("appealsSettings", ');
    expect(page).toContain('layoutAs("guideHowTo", ');
  });

  it("only hides what is folded, so a form still reads and saves every field", () => {
    const body = page.slice(page.indexOf("function foldSection("), page.indexOf("// The menu line that opens every section"));
    expect(body).toContain("body.hidden = !next;");
    expect(body).not.toMatch(/disabled/);
    // A field the browser won't accept unfolds its section instead of failing silently.
    expect(page).toContain("revealInvalid(form, views);");
  });

  it("names every Appearance choice in English", () => {
    const list = (name) => JSON.parse(page.match(new RegExp(`const ${name} = (\\[[^\\]]*\\]);`))[1]);
    const choices = { STYLES: "style", THEMES: "theme", ACCENTS: "accent", DENSITIES: "density", FONTS: "font", TEXT_SIZES: "textSize", CORNERS: "corners", BACKGROUNDS: "background", HEADERS: "headers", MOTIONS: "motion" };
    for (const [name, prefix] of Object.entries(choices)) {
      for (const value of list(name)) {
        expect(english, `${prefix}_${value}`).toHaveProperty(`${prefix}_${value}`);
      }
    }
    for (const style of list("STYLES")) {
      expect(english).toHaveProperty(`styleAbout_${style}`);
    }
    for (const key of ["theme", "headers", "background", "font", "textSize", "density", "corners", "motion"]) {
      expect(english).toHaveProperty(`appearance_${key}`);
    }
  });
});
