// Rabble's page in Discord's App Directory (Developer Portal > Discovery).
//
// Two things on that page depend on this repository:
//   1. Discord runs every command's texts, in every language, past a word
//      list ("Your commands may not contain any harmful or bad language") and
//      names only the command, never the word. A hit takes the listing down.
//   2. The page's pictures are added by address, so they are served from
//      public/listing/ and their names must stay as they are.

import { readdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registrationPayload } from "../src/commands/registration.js";
import { fakeLogger } from "./helpers/fakes.js";
import { proDashboard } from "./helpers/proDashboard.js";

// Whole words Discord's check has refused, lowercase, with what it was taken
// for. 2026-12-31: /calendar and /event were the only commands it named, and
// the only ones whose Spanish said "si no se indica" (the same word as a
// cannabis variety). Longer forms ("indicas") passed, so only whole words
// count. Add a word here when the check names a command again.
const REFUSED_WORDS = new Map([["indica", "a cannabis variety; say 'especifica' or 'elige' in Spanish"]]);

// Every text Discord shows for a command: names and descriptions of the
// command, its subcommands, options and choices, with their translations.
function commandTexts(payload) {
  const texts = [];
  const walk = (node, path) => {
    for (const key of ["name", "description"]) {
      if (typeof node[key] === "string") {
        texts.push({ path, locale: "en-US", text: node[key] });
      }
      for (const [locale, text] of Object.entries(node[`${key}_localizations`] ?? {})) {
        texts.push({ path, locale, text });
      }
    }
    for (const option of node.options ?? []) {
      walk(option, `${path} ${option.name}`);
    }
    for (const choice of node.choices ?? []) {
      walk(choice, `${path} [${choice.name}]`);
    }
  };
  for (const command of payload) {
    walk(command, `/${command.name}`);
  }
  return texts;
}

const wordsOf = (text) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

describe("Discord's word check on commands", () => {
  it("finds no refused word in any command text, in any language", () => {
    const texts = commandTexts(registrationPayload(fakeLogger()));
    expect(texts.length).toBeGreaterThan(5000);
    const found = texts.flatMap(({ path, locale, text }) =>
      wordsOf(text)
        .filter((word) => REFUSED_WORDS.has(word))
        .map((word) => `${path} (${locale}): "${word}" is ${REFUSED_WORDS.get(word)}`),
    );
    expect(found).toEqual([]);
  });

  it("reads translations, option texts and choices", () => {
    const payload = [
      { name: "one", description: "Fine", description_localizations: { "es-ES": "El primero si no se indica" } },
      { name: "two", description: "Fine", options: [{ name: "pick", description: "Fine", choices: [{ name: "Indica", value: "x" }] }] },
    ];
    const hits = commandTexts(payload).filter(({ text }) => wordsOf(text).some((word) => REFUSED_WORDS.has(word)));
    expect(hits.map(({ path, locale }) => `${path} ${locale}`)).toEqual(["/one es-ES", "/two pick [Indica] en-US"]);
    expect(wordsOf("10 si no lo indicas")).not.toContain("indica");
  });
});

// The addresses pasted into the listing's Media field, in the order they are
// shown. Renaming or removing one breaks the picture on Discord's side, so
// change the listing first.
const PICTURES = ["1-one-dashboard.png", "2-moderation-cases.png", "3-automod.png", "4-tickets.png", "5-leveling.png"];

describe("the listing's pictures", () => {
  let dashboard;
  beforeAll(async () => {
    dashboard = await proDashboard();
  });
  afterAll(async () => {
    await dashboard.app.close();
  });

  it("keeps exactly the pictures the listing links to", () => {
    expect(readdirSync(new URL("../src/dashboard/public/listing/", import.meta.url)).sort()).toEqual(PICTURES);
  });

  it("serves each one as a 16:9 PNG without logging in", async () => {
    for (const name of PICTURES) {
      const answer = await dashboard.app.inject({ method: "GET", url: `/listing/${name}` });
      expect(answer.statusCode, name).toBe(200);
      expect(answer.headers["content-type"], name).toBe("image/png");
      const bytes = answer.rawPayload;
      // A PNG starts with its signature, then the IHDR chunk: width and height.
      expect(bytes.subarray(1, 4).toString("latin1"), name).toBe("PNG");
      expect([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], name).toEqual([1600, 900]);
      expect(bytes.length, name).toBeLessThan(400_000);
    }
  });
});
