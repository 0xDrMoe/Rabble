// The places that send people to the Pro page, as the `from` of a link
// (/pro?from=meter). Shared by the page, the dashboard API and the bot, so
// every link and every count uses the same names (plans/proFunnel.js).

export const UpgradeSource = Object.freeze({
  OVERVIEW: "overview", // the plan card on a server's Overview
  METER: "meter", // a usage meter close to a free limit
  LIMIT: "limit", // the note beside a list that is full or filling up
  FEATURE: "feature", // a feature that needs Pro
  DISCORD: "discord", // a button or link the bot posted in Discord
  LANDING: "landing", // the home page
  DIRECT: "direct", // anything else: a typed address, a bookmark, a shared link
});
export const UPGRADE_SOURCES = Object.freeze(Object.values(UpgradeSource));
export const cleanUpgradeSource = (value) => (UPGRADE_SOURCES.includes(value) ? value : UpgradeSource.DIRECT);

// A link to the Pro page that says where it was pressed. `params` are the
// link's other values ({ server, section, plan, back }).
export function proLink(source, params = {}) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      query.set(key, String(value));
    }
  }
  query.set("from", cleanUpgradeSource(source));
  return `/pro?${query}`;
}
