import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const PUBLIC = new URL("../src/dashboard/public/", import.meta.url);
const read = (name) => readFileSync(new URL(name, PUBLIC), "utf8");
const classesIn = (text) => [...text.matchAll(/[\w-]+/g)].map(([name]) => name);

// Browsers keep what a <details> holds in a box of its own, so a gap on the
// <details> only spaces that box from the summary and leaves the parts inside
// touching. Margins on the parts work everywhere.
describe("folded sections", () => {
  const folds = new Set(
    readdirSync(PUBLIC)
      .filter((name) => name.endsWith(".js"))
      .flatMap((name) => [...read(name).matchAll(/"details",\s*\{\s*class:\s*["`]([\w -]+)/g)])
      .flatMap(([, classes]) => classesIn(classes)),
  );

  it("space their parts with margins, not with a gap that doesn't reach them", () => {
    expect([...folds]).toEqual(expect.arrayContaining(["incident-past", "dev-incident-new"]));
    const rules = [...read("style.css").replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)];
    const onFold = (selector) => [...selector.trim().split(/[\s>+~]+/).at(-1).matchAll(/\.([\w-]+)/g)].some(([, name]) => folds.has(name));
    const broken = rules.filter(([, selectors, body]) => /(^|[\s;])(row-)?gap:/.test(body) && selectors.split(",").some(onFold));
    expect(broken.map(([, selectors]) => selectors.trim())).toEqual([]);
  });
});
