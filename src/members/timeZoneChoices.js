// Short lists of time zones, so a member never has to type one.
//
// A "clock" is one way of keeping time: time zone names that show the same
// time all year count as one (America/New_York and America/Toronto, or
// Europe/Berlin and Europe/Paris). Clocks are worked out from the time zone
// data this Node comes with, never from a fixed table, so a country that
// changes its clocks is followed by updating Node.
//
//   countryClocks("DE")   the clocks a country keeps. Most keep one, and then
//                         a country role alone says when a member's day starts
//                         (birthdays/birthdayZones.js). The United States,
//                         Canada, Russia and about twenty others keep several.
//   worldClocks()         the clocks most people live by, in three lists
//                         (the Americas, Europe and Africa, Asia and the
//                         Pacific), for members without a country role.

import { localTime, utcOffsetLabel } from "./timeZones.js";

// Which list of worldClocks() a clock belongs to.
export const WorldRegion = Object.freeze({
  AMERICAS: "americas",
  EUROPE_AFRICA: "europeAfrica",
  ASIA_PACIFIC: "asiaPacific",
});
export const WORLD_REGIONS = Object.values(WorldRegion);

const { AMERICAS, EUROPE_AFRICA, ASIA_PACIFIC } = WorldRegion;

// The places people know a clock by: [time zone, city, list]. A clock is
// named after the first of these that keep it, and worldClocks() offers it in
// their list. Places without a list only name a clock in their country's menu.
const WELL_KNOWN = [
  ["Pacific/Honolulu", "Honolulu", AMERICAS],
  ["America/Anchorage", "Anchorage", AMERICAS],
  ["America/Los_Angeles", "Los Angeles", AMERICAS],
  ["America/Vancouver", "Vancouver", AMERICAS],
  ["America/Phoenix", "Phoenix", AMERICAS],
  ["America/Denver", "Denver", AMERICAS],
  ["America/Chicago", "Chicago", AMERICAS],
  ["America/Winnipeg", "Winnipeg", AMERICAS],
  ["America/Mexico_City", "Mexico City", AMERICAS],
  ["America/Edmonton", "Edmonton", AMERICAS],
  ["America/Regina", "Regina", AMERICAS],
  ["America/New_York", "New York", AMERICAS],
  ["America/Toronto", "Toronto", AMERICAS],
  ["America/Bogota", "Bogotá", AMERICAS],
  ["America/Lima", "Lima", AMERICAS],
  ["America/Halifax", "Halifax", AMERICAS],
  ["America/Caracas", "Caracas", AMERICAS],
  ["America/Puerto_Rico", "San Juan", AMERICAS],
  ["America/Santiago", "Santiago", AMERICAS],
  ["America/Sao_Paulo", "São Paulo", AMERICAS],
  ["America/Argentina/Buenos_Aires", "Buenos Aires", AMERICAS],
  ["America/St_Johns", "St. John's", AMERICAS],
  ["America/Manaus", "Manaus", null],
  ["America/Rio_Branco", "Rio Branco", null],
  ["America/Punta_Arenas", "Punta Arenas", null],
  ["America/Nuuk", "Nuuk", null],

  ["Atlantic/Reykjavik", "Reykjavík", EUROPE_AFRICA],
  ["Africa/Accra", "Accra", EUROPE_AFRICA],
  ["Europe/London", "London", EUROPE_AFRICA],
  ["Europe/Dublin", "Dublin", EUROPE_AFRICA],
  ["Europe/Lisbon", "Lisbon", EUROPE_AFRICA],
  ["Africa/Casablanca", "Casablanca", EUROPE_AFRICA],
  ["Africa/Lagos", "Lagos", EUROPE_AFRICA],
  ["Africa/Algiers", "Algiers", EUROPE_AFRICA],
  ["Europe/Berlin", "Berlin", EUROPE_AFRICA],
  ["Europe/Paris", "Paris", EUROPE_AFRICA],
  ["Europe/Madrid", "Madrid", EUROPE_AFRICA],
  ["Europe/Rome", "Rome", EUROPE_AFRICA],
  ["Africa/Johannesburg", "Johannesburg", EUROPE_AFRICA],
  ["Africa/Cairo", "Cairo", EUROPE_AFRICA],
  ["Europe/Athens", "Athens", EUROPE_AFRICA],
  ["Europe/Helsinki", "Helsinki", EUROPE_AFRICA],
  ["Europe/Kyiv", "Kyiv", EUROPE_AFRICA],
  ["Asia/Jerusalem", "Jerusalem", EUROPE_AFRICA],
  ["Europe/Istanbul", "Istanbul", EUROPE_AFRICA],
  ["Europe/Moscow", "Moscow", EUROPE_AFRICA],
  ["Africa/Nairobi", "Nairobi", EUROPE_AFRICA],
  ["Europe/Samara", "Samara", null],

  ["Asia/Riyadh", "Riyadh", ASIA_PACIFIC],
  ["Asia/Tehran", "Tehran", ASIA_PACIFIC],
  ["Asia/Dubai", "Dubai", ASIA_PACIFIC],
  ["Asia/Kabul", "Kabul", ASIA_PACIFIC],
  ["Asia/Karachi", "Karachi", ASIA_PACIFIC],
  ["Asia/Tashkent", "Tashkent", ASIA_PACIFIC],
  ["Asia/Kolkata", "Kolkata", ASIA_PACIFIC],
  ["Asia/Kathmandu", "Kathmandu", ASIA_PACIFIC],
  ["Asia/Dhaka", "Dhaka", ASIA_PACIFIC],
  ["Asia/Yangon", "Yangon", ASIA_PACIFIC],
  ["Asia/Bangkok", "Bangkok", ASIA_PACIFIC],
  ["Asia/Jakarta", "Jakarta", ASIA_PACIFIC],
  ["Asia/Ho_Chi_Minh", "Ho Chi Minh City", ASIA_PACIFIC],
  ["Asia/Singapore", "Singapore", ASIA_PACIFIC],
  ["Asia/Shanghai", "Shanghai", ASIA_PACIFIC],
  ["Asia/Manila", "Manila", ASIA_PACIFIC],
  ["Asia/Hong_Kong", "Hong Kong", ASIA_PACIFIC],
  ["Australia/Perth", "Perth", ASIA_PACIFIC],
  ["Asia/Tokyo", "Tokyo", ASIA_PACIFIC],
  ["Asia/Seoul", "Seoul", ASIA_PACIFIC],
  ["Australia/Darwin", "Darwin", ASIA_PACIFIC],
  ["Australia/Adelaide", "Adelaide", ASIA_PACIFIC],
  ["Australia/Brisbane", "Brisbane", ASIA_PACIFIC],
  ["Australia/Sydney", "Sydney", ASIA_PACIFIC],
  ["Australia/Melbourne", "Melbourne", ASIA_PACIFIC],
  ["Pacific/Auckland", "Auckland", ASIA_PACIFIC],
  ["Asia/Yekaterinburg", "Yekaterinburg", null],
  ["Asia/Novosibirsk", "Novosibirsk", null],
  ["Asia/Krasnoyarsk", "Krasnoyarsk", null],
  ["Asia/Yakutsk", "Yakutsk", null],
  ["Asia/Vladivostok", "Vladivostok", null],
  ["Asia/Kamchatka", "Kamchatka", null],
];

// Countries the time zone data lists no zone for, and the clock they keep.
const ZONES_NOT_LISTED = { XK: ["Europe/Belgrade"] };

// A clock's label names at most this many cities.
const CITIES_NAMED = 3;
// The year ahead is read once a week: enough to tell clocks apart that only
// differ in summer.
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKS_READ = 53;

// The name this Node uses for a time zone ("Europe/Kyiv" may be kept as
// "Europe/Kiev"), or null when it doesn't know it.
function canonical(zone) {
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

// "Buenos Aires" for "America/Argentina/Buenos_Aires".
const cityOf = (zone) => zone.split("/").at(-1).replaceAll("_", " ");

// Minutes ahead of UTC, from "GMT-05:00".
function offsetMinutes(label) {
  const match = /([+-])(\d{2}):(\d{2})/.exec(label);
  return match ? (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : 0;
}

// Everything worked out here holds for a calendar month, then is worked out again.
let worked = { month: "", known: null, signatures: new Map(), countries: new Map(), world: null };
function workFor(now) {
  const month = new Date(now).toISOString().slice(0, 7);
  if (worked.month !== month) {
    const known = WELL_KNOWN.map(([zone, city, region]) => ({ zone: canonical(zone), city, region })).filter((place) => place.zone);
    worked = { month, known, signatures: new Map(), countries: new Map(), world: null };
  }
  return worked;
}

// How far a zone is from UTC in each of the next 53 weeks, as one string. Two
// zones with the same string are one clock. Also gives the first offset, for sorting.
function signatureOf(zone, work) {
  let signature = work.signatures.get(zone);
  if (!signature) {
    const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" });
    const start = Date.parse(`${work.month}-01T12:00:00Z`);
    const offsets = Array.from({ length: WEEKS_READ }, (_, week) =>
      offsetMinutes(format.formatToParts(new Date(start + week * WEEK_MS)).find((part) => part.type === "timeZoneName")?.value ?? ""),
    );
    signature = { text: offsets.join(","), offset: offsets[0] };
    work.signatures.set(zone, signature);
  }
  return signature;
}

// Groups zones into clocks, west to east: [{ zone, cities }]. `zone` is the
// name saved for a member who picks the clock.
function clocksOf(zones, work) {
  const groups = new Map();
  for (const zone of new Set(zones.map(canonical).filter(Boolean))) {
    const signature = signatureOf(zone, work);
    const group = groups.get(signature.text) ?? { offset: signature.offset, zones: [] };
    group.zones.push(zone);
    groups.set(signature.text, group);
  }
  return [...groups.values()]
    .map((group) => {
      const known = work.known.filter((place) => group.zones.includes(place.zone));
      const zone = known[0]?.zone ?? [...group.zones].sort()[0];
      const cities = known.length > 0 ? [...new Set(known.map((place) => place.city))].slice(0, CITIES_NAMED) : [cityOf(zone)];
      return { zone, cities, offset: group.offset };
    })
    .sort((a, b) => a.offset - b.offset || a.zone.localeCompare(b.zone, "en"))
    .map(({ zone, cities }) => Object.freeze({ zone, cities: Object.freeze(cities) }));
}

// The time zones of a country ("DE", "US"), as the time zone data lists them.
function zonesIn(code) {
  try {
    const locale = new Intl.Locale(`und-${code}`);
    const zones = locale.getTimeZones?.() ?? locale.timeZones ?? [];
    return zones.length > 0 ? zones : (ZONES_NOT_LISTED[code] ?? []);
  } catch {
    return ZONES_NOT_LISTED[code] ?? [];
  }
}

// The clocks a country keeps, west to east: [{ zone, cities }]. One entry
// means its country role says when a member's day starts. Empty for a place
// nobody lives in (Bouvet Island) or an unknown code.
export function countryClocks(code, now = Date.now()) {
  const work = workFor(now);
  let clocks = work.countries.get(code);
  if (!clocks) {
    clocks = Object.freeze(clocksOf(zonesIn(String(code ?? "").toUpperCase()), work));
    work.countries.set(code, clocks);
  }
  return clocks;
}

// The clocks most people live by: { americas, europeAfrica, asiaPacific },
// each [{ zone, cities }] west to east. A clock kept in two parts of the world
// (Istanbul and Riyadh) is in both lists, named after its cities there.
export function worldClocks(now = Date.now()) {
  const work = workFor(now);
  if (!work.world) {
    const zonesOf = (region) => work.known.filter((place) => place.region === region).map((place) => place.zone);
    work.world = Object.freeze(Object.fromEntries(WORLD_REGIONS.map((region) => [region, Object.freeze(clocksOf(zonesOf(region), work))])));
  }
  return work.world;
}

// What kind of time a zone keeps, in the reader's language: "Eastern Time".
function clockName(zone, language, ms) {
  try {
    return new Intl.DateTimeFormat(language, { timeZone: zone, timeZoneName: "longGeneric" }).formatToParts(new Date(ms)).find((part) => part.type === "timeZoneName")?.value ?? "";
  } catch {
    return "";
  }
}

// A clock as a menu choice. The time it shows right now comes first, since
// that is what a member recognises their own clock by:
//   { label: "Wed 10:52 PM · New York, Toronto", description: "Eastern Time · UTC-05:00", value: "America/New_York" }
export function clockChoice(clock, { language = "en", now = Date.now() } = {}) {
  return {
    label: `${localTime(clock.zone, now, language)} · ${clock.cities.join(", ")}`.slice(0, 100),
    description: [clockName(clock.zone, language, now), utcOffsetLabel(clock.zone, now)].filter(Boolean).join(" · ").slice(0, 100),
    value: clock.zone,
  };
}
