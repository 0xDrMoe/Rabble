import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/dashboard/public/style.css", import.meta.url), "utf8");

const rule = (selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return css.match(new RegExp(`(?:^|\\n)${escaped} \\{([^}]*)\\}`))?.[1] ?? "";
};

// A wide table must scroll inside its own box on a phone, not widen the page.
// Two things let it escape, and each one cut the home page or the Pro page off
// at the side.
describe("wide tables on phones", () => {
  it("lets landing sections shrink below their widest content", () => {
    // Grid items default to min-width: auto, which is the table's full width.
    expect(rule(".landing > *,\n.landing-section > *")).toMatch(/min-width:\s*0/);
  });

  it.each([".bot-compare-scroll", ".plan-compare-wrap"])("%s holds its hidden labels", (selector) => {
    // .visually-hidden is position: absolute, so a scroller that is not
    // positioned does not clip it and the label widens the page.
    expect(rule(selector)).toMatch(/overflow-x:\s*auto/);
    expect(rule(selector)).toMatch(/position:\s*relative/);
  });
});

// Rules that hold at every screen size (the "Every screen size" block at the
// end of style.css).
describe("every screen size", () => {
  const touch = css.slice(css.indexOf("@media (pointer: coarse)"));

  it("gives touch screens finger-sized controls", () => {
    expect(touch).toMatch(/button,\s*\.button,[^{]*\{\s*min-height:\s*44px/);
  });

  it("uses 16px text in boxes on touch screens, so iOS Safari does not zoom in on focus", () => {
    expect(touch).toMatch(/select,\s*input,\s*textarea \{[^}]*font-size:\s*max\(16px, 1rem\)/);
  });

  it("keeps the overview banner's own gradient under its white title", () => {
    // A plain .hero background declared after .banner-N would paint over it.
    const later = css.slice(css.indexOf(".banner-7 {"));
    expect(later).not.toMatch(/\n\.hero \{[^}]*background/);
    expect(rule(".hero:not(.hero-banner)")).toContain("background");
  });

  it("drops top bar links that do not fit instead of pushing the account menu off screen", () => {
    expect(rule(".topnav-links")).toMatch(/flex-wrap:\s*wrap/);
    expect(rule(".topnav-links")).toMatch(/overflow:\s*hidden/);
  });

  // The top bar and the Pro page's Monthly / Yearly / Lifetime switch were
  // wider than small phones in most languages, so every page slid sideways.
  const within = (width, after) => {
    const from = css.indexOf(`@media (max-width: ${width}px) {`, css.indexOf(after));
    return css.slice(from, css.indexOf("\n}\n", from));
  };

  it("shows the language menu as a globe on phones, with the real menu over it", () => {
    expect(rule(".language-pick")).toMatch(/display:\s*contents/);
    expect(rule(".language-pick > .icon")).toMatch(/display:\s*none/);
    const phone = within(700, ".language-pick > .icon {");
    expect(phone).toMatch(/\.language-pick \{[^}]*width:\s*36px/);
    // Unseen, but still there to tap: display: none would leave a dead button.
    expect(phone).toMatch(/\.language-pick > \.language \{[^}]*position:\s*absolute[^}]*opacity:\s*0/);
    // Keyboard focus is on the unseen menu, so the globe shows it.
    expect(phone).toMatch(/\.language-pick:has\(> :focus-visible\) \{[^}]*outline:/);
  });

  it("lets the login button take two lines before it leaves the screen", () => {
    const phone = within(600, ".language-pick {");
    expect(phone).toMatch(/\.topbar-right,\s*#account \{[^}]*flex-shrink:\s*1/);
    expect(phone).toMatch(/\.topbar-login \{[^}]*white-space:\s*normal/);
  });

  it("fits the Monthly, Yearly and Lifetime switch on a phone", () => {
    const phone = within(480, ".pro-periods .segment {");
    expect(phone).toMatch(/\.pro-periods \{[^}]*flex-wrap:\s*wrap/);
    expect(phone).toMatch(/\.pro-periods \.segment \{[^}]*flex-direction:\s*column/);
  });

  it("cuts a long news title short on the home page instead of widening the page", () => {
    // The row is a grid item: without these its longest title would set the page's width.
    expect(rule(".landing-pills")).toMatch(/justify-self:\s*stretch/);
    expect(rule(".landing-pills")).toMatch(/min-width:\s*0/);
    expect(rule(".landing-news")).toMatch(/max-width:\s*100%/);
    expect(rule(".landing-news-title")).toMatch(/text-overflow:\s*ellipsis/);
  });

  it("clips the home page's decorative glow at the screen edge", () => {
    expect(rule(".main:has(> .landing)")).toMatch(/overflow-x:\s*clip/);
  });

  it("lets page header buttons wrap under the title on tablets", () => {
    const block = css.slice(css.indexOf("@media (min-width: 601px) {\n  .hero {"));
    expect(block.slice(0, 200)).toMatch(/flex-wrap:\s*wrap/);
  });
});
