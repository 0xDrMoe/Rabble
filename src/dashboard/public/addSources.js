// Where a new server came from: the link someone followed to add the bot.
// Shared by the site (which says where its own buttons are), the dashboard's
// /invite address (which reads it) and the bot (for the links it posts), so
// every link and every count uses the same names (stats/serverGrowth.js).
//
// A source is a short lowercase name. The ones below are known; any other is
// a name someone gave a link of their own (/invite?ref=youtube) or the site a
// visitor came from (example.com), and is shown as it is. No dependencies: the
// server uses this file too.

export const AddSource = Object.freeze({
  TOPGG: "topgg", // the top.gg listing
  DBL: "dbl", // the discordbotlist.com listing
  DISCORD: "discord", // Discord's own Add App button and App Directory
  HOME: "home", // the home page, by someone who came to it directly
  SITE: "site", // any other page of the site
  SERVERS: "servers", // the dashboard's list of servers
  BOT: "bot", // a button the bot posted in Discord (/botinfo, the add-to-a-server note)
  HONEYPOT: "honeypot", // the statistics button on a honeypot's warning
  REPAIR: "repair", // Fix permissions: the bot is added again, never to a new server
  DIRECT: "direct", // /invite with nothing that says where from
  NONE: "none", // not through the site: a link straight to Discord's own page
  BEFORE: "before", // the server arrived before sources were kept
});
// Every known source, for the pages that name them (newSource_<name>).
export const ADD_SOURCES = Object.freeze(Object.values(AddSource));

// Sources the dashboard works out for itself. A link can't claim them.
const NOT_GIVEN = new Set([AddSource.NONE, AddSource.BEFORE]);
// Other ways of writing a known source, in a link or as the site someone came from.
const ALIASES = new Map([
  ["top.gg", AddSource.TOPGG],
  ["top-gg", AddSource.TOPGG],
  ["discordbotlist.com", AddSource.DBL],
  ["discordbotlist", AddSource.DBL],
]);
// Discord's sites say nothing as a place to come from: its app never names
// itself to the site a link opens, and every login passes through them.
const DISCORD_HOST = /^(?:[a-z0-9-]+\.)*discord(?:app)?\.com$/;
const SEARCH_HOST = /^(?:[a-z0-9-]+\.)*(google|bing|duckduckgo|yahoo)\.[a-z.]{2,6}$/;
const SHAPE = /^[a-z0-9](?:[a-z0-9.-]{0,38}[a-z0-9])?$/;

// A source as it is kept, or null when `value` can't be one.
export function cleanAddSource(value) {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.trim().toLowerCase();
  const source = ALIASES.get(text) ?? text;
  return SHAPE.test(source) && !NOT_GIVEN.has(source) ? source : null;
}

// The source a website stands for, from its host name: a known listing, a
// search engine by name (google.de and google.com are both "google"), or the
// name itself without "www.". Null for Discord's sites and for `ownHost`.
export function sourceOfHost(host, ownHost = "") {
  const name = String(host ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/^www\./, "");
  const own = String(ownHost ?? "").trim().toLowerCase().replace(/:\d+$/, "").replace(/^www\./, "");
  if (!name || name === own || DISCORD_HOST.test(name)) {
    return null;
  }
  return cleanAddSource(name.match(SEARCH_HOST)?.[1] ?? name);
}

const hostOf = (address) => {
  try {
    return new URL(address).hostname;
  } catch {
    return "";
  }
};

// The name a link carries: ?ref=, or the ?utm_source= some listings add.
// `query` is a URLSearchParams, or the object a server makes of one.
export function givenSource(query) {
  const read = (key) => (typeof query?.get === "function" ? query.get(key) : query?.[key]);
  return cleanAddSource(read("ref")) ?? cleanAddSource(read("utm_source"));
}

// Where a visitor to the site came from: the name on the link they followed
// (rabble.bot/?ref=topgg), else the site that sent them. Null when nothing
// says, or when they came from another page of this site.
export function visitorSource({ search = "", referrer = "", host = "" } = {}) {
  return givenSource(new URLSearchParams(search)) ?? sourceOfHost(hostOf(referrer), host);
}

// What /invite keeps: the name on the link, else the site that sent the
// person (another page of this one is "site"), else "direct".
export function inviteSource({ query = {}, referrer = "", host = "" } = {}) {
  const from = hostOf(referrer);
  const named = givenSource(query) ?? sourceOfHost(from, host);
  if (named) {
    return named;
  }
  // A site that stands for nothing is Discord's, or no site at all.
  return sourceOfHost(from) ? AddSource.SITE : AddSource.DIRECT;
}

// The site's Add to Discord address with where it was pressed, and the server
// to add to when that is known. `inviteUrl` is what the dashboard hands out:
// its own /invite, or Discord's page when there is no site to come back to,
// which takes the server but has no use for a source.
export function addLink(inviteUrl, source, guildId = null) {
  const address = String(inviteUrl ?? "/invite");
  const [path, query = ""] = address.split("?");
  if (!/\/invite$/.test(path)) {
    return guildId ? `${address}${address.includes("?") ? "&" : "?"}guild_id=${guildId}` : address;
  }
  const params = new URLSearchParams(query);
  const clean = cleanAddSource(source);
  if (clean) {
    params.set("ref", clean);
  }
  if (guildId) {
    params.set("guild", guildId);
  }
  const text = params.toString();
  return text ? `${path}?${text}` : path;
}

// The source rides to Discord and back inside the login's `state`
// ("<random>.<source>"), so it is still known when the browser that comes
// back isn't the one that left (no cookies). It only ever names a link.
export const stateWithSource = (random, source) => (cleanAddSource(source) ? `${random}.${cleanAddSource(source)}` : random);
export function sourceOfState(state) {
  const text = typeof state === "string" ? state : "";
  const dot = text.indexOf(".");
  return dot === -1 ? null : cleanAddSource(text.slice(dot + 1));
}
