// The honeypot's live numbers, /honeypot: how many accounts Rabble's honeypots
// caught in every server together and how many servers have one, kept up to
// date while the page is open, then how it works and a way to add it. Opened
// from the button on a honeypot's warning in Discord (src/honeypot/stats.js).
//
// app.js loads this file when the page is opened and hands over what the two
// share, so visitors of other pages don't download it.

import { h, icon, iconChip } from "./ui.js";

const REFRESH_MS = 15 * 1000;
const STEPS = [
  ["hash", "amber"],
  ["userX", "red"],
  ["shieldCheck", "green"],
];

// { caught, servers }, or null when they can't be read.
async function loadNumbers() {
  try {
    const response = await fetch("/api/public/honeypot", { credentials: "same-origin" });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

// Returns { page, start }: start() fills the numbers in and keeps them fresh
// until the page is left.
//   t, formatNumber, countUp   from app.js
//   top, bottom                the bar above and the footer
//   addUrl                     where "Add to Discord" leads
export function honeypotPage({ t, formatNumber, countUp, top, bottom, addUrl }) {
  const caught = h("strong", {}, "–");
  const servers = h("strong", {}, "–");
  const note = h("p", { class: "muted honeypot-live-note", role: "status" }, t("honeypotLiveRefresh"));
  const tile = (number, label, iconName, tone) => h("div", { class: `card honeypot-number tone-${tone}` }, iconChip(iconName, tone), number, h("span", { class: "muted" }, label));
  const page = h(
    "div",
    { class: "public-page honeypot-page" },
    top,
    h(
      "div",
      { class: "honeypot-head" },
      h("img", { src: "/honeypot.svg", alt: "", width: 112, height: 112 }),
      h("div", {}, h("h1", {}, t("honeypotLiveTitle")), h("p", { class: "landing-intro" }, t("honeypotLiveIntro"))),
    ),
    h("div", { class: "honeypot-numbers" }, tile(caught, t("honeypotLiveCaught"), "userX", "amber"), tile(servers, t("honeypotLiveServers"), "layers", "purple")),
    note,
    h("h2", {}, t("honeypotLiveHow")),
    h(
      "ol",
      { class: "honeypot-steps" },
      STEPS.map(([iconName, tone], index) =>
        h("li", { class: "card" }, iconChip(iconName, tone), h("h3", {}, t(`honeypotLiveStep${index + 1}_title`)), h("p", { class: "muted" }, t(`honeypotLiveStep${index + 1}_text`))),
      ),
    ),
    h(
      "div",
      { class: "landing-actions" },
      h("a", { class: "button primary big", href: addUrl, target: "_blank", rel: "noopener" }, icon("plus"), t("landingAdd")),
      h("a", { class: "button ghost big", href: "/guide?topic=honeypot" }, icon("book"), t("featureReadGuide")),
    ),
    bottom,
  );

  let shown = null;
  async function start() {
    if (!page.isConnected) {
      return;
    }
    const numbers = await loadNumbers();
    note.textContent = t(numbers ? "honeypotLiveRefresh" : "honeypotLiveError");
    if (numbers) {
      for (const [element, name] of [[caught, "caught"], [servers, "servers"]]) {
        if (!shown) {
          // Counts up the first time; after that the number just changes.
          countUp(element, numbers[name], formatNumber);
        } else if (numbers[name] !== shown[name]) {
          element.textContent = formatNumber(numbers[name]);
        }
      }
      shown = numbers;
    }
    setTimeout(start, REFRESH_MS);
  }
  return { page, start };
}
