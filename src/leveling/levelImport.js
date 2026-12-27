// Bringing members' levels over from another bot, so a server doesn't start
// from zero when it switches.
//
// Two ways in:
//   - MEE6: read straight from its public leaderboard (fetchMee6), once the
//     server has made that leaderboard public in MEE6's dashboard.
//   - A file: a .json or .csv export or saved leaderboard from any other bot
//     (readImportFile). Arcane, Lurkr, Polaris, Amari, Tatsu and the rest have
//     no address a bot may read without the admin's own login, so a file is
//     the honest way.
//
// Nothing here writes. planImport() works out what an import would change;
// LevelStore.importXp() saves it. Imports never post level-up messages.

import { MAX_LEVEL, levelForXp, totalXpForLevel } from "./config.js";

export const ImportSource = Object.freeze({ MEE6: "mee6", FILE: "file" });
export const IMPORT_SOURCES = Object.freeze(Object.values(ImportSource));

// keep: nobody is ever lowered, so it's safe to run twice. replace: members in
// the import get exactly the imported XP.
export const ImportMode = Object.freeze({ KEEP_HIGHER: "keep", REPLACE: "replace" });
export const IMPORT_MODES = Object.freeze(Object.values(ImportMode));

export const IMPORT_LIMITS = Object.freeze({
  fileBytes: 8 * 1024 * 1024,
  members: 250_000,
  // Problems listed back to the admin; the rest are only counted.
  problemsShown: 10,
  mee6PageSize: 1000,
  mee6Pages: 250,
});
const MAX_XP = 1_000_000_000_000;
const MAX_TAG_LENGTH = 40;

const MEE6_HOST = "https://mee6.xyz";
const MEE6_TIMEOUT_MS = 15_000;
const MEE6_TRIES = 3;
const MEE6_MAX_WAIT_MS = 10_000;
const MEE6_PAUSE_MS = 750;

export const ImportProblem = Object.freeze({
  NOT_PUBLIC: "not-public", // MEE6's leaderboard isn't public
  NOT_FOUND: "not-found", // MEE6 has no levels for this server
  BUSY: "busy", // MEE6 keeps answering "slow down"
  UNREACHABLE: "unreachable", // MEE6 didn't answer, or refused the bot
  TOO_BIG: "too-big",
  BAD_FILE: "bad-file", // not JSON or CSV we can read
  NO_MEMBERS: "no-members", // nothing usable inside
});

export class ImportFailed extends Error {
  constructor(problem, detail = "") {
    super(detail ? `${problem}: ${detail}` : problem);
    this.name = "ImportFailed";
    this.problem = problem;
  }
}

const isId = (value) => typeof value === "string" && /^\d{17,20}$/.test(value);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// "12,400", 12400 or "12400.0" as a whole number, or undefined. Abbreviations
// like "12.4K" are refused: they'd lose XP silently.
function wholeNumber(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
  }
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = value.trim().replace(/,(?=\d{3}(\D|$))/g, "");
  return /^\d+(\.\d+)?$/.test(cleaned) ? Math.floor(Number(cleaned)) : undefined;
}

// Discord IDs are too big for a JSON number: one that was saved unquoted has
// already lost its last digits, so only text counts.
const idOf = (value) => (typeof value === "string" && isId(value.trim()) ? value.trim() : undefined);

const tagOf = (value) => (typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_TAG_LENGTH) : null);

// The names other bots use for the same three things, lower case, without
// spaces, dashes or underscores.
const ID_KEYS = ["userid", "id", "user", "discordid", "memberid", "uid", "snowflake"];
const XP_KEYS = ["xp", "totalxp", "exp", "experience", "totalexp", "score", "points"];
const LEVEL_KEYS = ["level", "lvl", "currentlevel"];
const TAG_KEYS = ["username", "tag", "name", "usertag", "displayname"];
const plainKey = (key) => String(key).toLowerCase().replace(/[\s_-]/g, "");

function pick(record, keys) {
  for (const key of keys) {
    if (record.has(key)) {
      return record.get(key);
    }
  }
  return undefined;
}

// One member out of a record whose keys were already made plain (plainKey).
// Returns { userId, xp?, level?, userTag } or a short reason it can't be used.
function memberFrom(record, fallbackId) {
  const rawId = pick(record, ID_KEYS);
  // Some bots nest the account: { user: { id, username } }.
  const nested = isObject(rawId) ? rawId : null;
  const userId = idOf(nested ? nested.id : rawId) ?? idOf(fallbackId);
  if (!userId) {
    return "no user ID (17 to 20 digits, saved as text)";
  }
  const rawXp = pick(record, XP_KEYS);
  const rawLevel = pick(record, LEVEL_KEYS);
  const xp = rawXp === undefined || rawXp === null || rawXp === "" ? undefined : wholeNumber(rawXp);
  const level = rawLevel === undefined || rawLevel === null || rawLevel === "" ? undefined : wholeNumber(rawLevel);
  if (xp === undefined && level === undefined) {
    return "no XP or level";
  }
  if ((xp !== undefined && xp > MAX_XP) || (level !== undefined && level > 100_000)) {
    return "XP or level too large";
  }
  return { userId, xp, level, userTag: tagOf(pick(record, TAG_KEYS) ?? nested?.username ?? nested?.tag) };
}

const plainRecord = (object) => new Map(Object.entries(object).map(([key, value]) => [plainKey(key), value]));

// Lists of members hide under different names in different exports.
const LIST_KEYS = ["players", "levels", "users", "members", "leaderboard", "data", "rankings", "entries"];

function memberListIn(json) {
  if (Array.isArray(json)) {
    // Several saved leaderboard pages pasted into one list.
    return json.every((entry) => isObject(entry) && LIST_KEYS.some((key) => Array.isArray(entry[key]))) && json.length > 0 ? json.flatMap((entry) => memberListIn(entry) ?? []) : json;
  }
  if (!isObject(json)) {
    return undefined;
  }
  for (const key of LIST_KEYS) {
    const value = json[key];
    if (Array.isArray(value)) {
      return value;
    }
    // { users: { "<id>": { xp } } }: keyed by user ID.
    if (isObject(value) && Object.keys(value).some(isId)) {
      return Object.entries(value).map(([id, entry]) => (isObject(entry) ? { __id: id, ...entry } : { __id: id, xp: entry }));
    }
  }
  // { "<id>": { xp } } or { "<id>": 1234 } at the top.
  if (Object.keys(json).some(isId)) {
    return Object.entries(json)
      .filter(([id]) => isId(id))
      .map(([id, entry]) => (isObject(entry) ? { __id: id, ...entry } : { __id: id, xp: entry }));
  }
  return undefined;
}

// MEE6's "role_rewards": [{ rank, role: { id, name } }] as [{ level, roleId, name }].
function mee6Rewards(json) {
  const pages = Array.isArray(json) ? json : [json];
  const rewards = new Map();
  for (const page of pages) {
    for (const reward of Array.isArray(page?.role_rewards) ? page.role_rewards : []) {
      const level = wholeNumber(reward?.rank);
      const roleId = idOf(reward?.role?.id);
      if (level !== undefined && level >= 1 && level <= MAX_LEVEL && roleId && !rewards.has(level)) {
        rewards.set(level, { level, roleId, name: tagOf(reward.role.name) });
      }
    }
  }
  return [...rewards.values()].sort((a, b) => a.level - b.level);
}

// Collects members, keeping the higher XP when one appears twice, and the
// first few problems.
function collector() {
  const members = new Map();
  const problems = [];
  let skipped = 0;
  return {
    add(entry, where) {
      if (typeof entry === "string") {
        skipped += 1;
        if (problems.length < IMPORT_LIMITS.problemsShown) {
          problems.push({ where, reason: entry });
        }
        return;
      }
      const seen = members.get(entry.userId);
      if (!seen || (entry.xp ?? -1) > (seen.xp ?? -1) || (entry.level ?? -1) > (seen.level ?? -1)) {
        members.set(entry.userId, { ...entry, userTag: entry.userTag ?? seen?.userTag ?? null });
      }
      if (members.size > IMPORT_LIMITS.members) {
        throw new ImportFailed(ImportProblem.TOO_BIG, `more than ${IMPORT_LIMITS.members} members`);
      }
    },
    done: (rewards = []) => {
      if (members.size === 0) {
        throw new ImportFailed(ImportProblem.NO_MEMBERS);
      }
      return { members: [...members.values()], skipped, problems, rewards };
    },
  };
}

function readJson(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ImportFailed(ImportProblem.BAD_FILE, "not valid JSON");
  }
  const list = memberListIn(json);
  if (!Array.isArray(list)) {
    throw new ImportFailed(ImportProblem.BAD_FILE, "no list of members");
  }
  const collected = collector();
  list.forEach((entry, index) => {
    const where = `entry ${index + 1}`;
    if (!isObject(entry)) {
      collected.add("not a member", where);
      return;
    }
    const { __id, ...rest } = entry;
    collected.add(memberFrom(plainRecord(rest), __id), where);
  });
  return collected.done(mee6Rewards(json));
}

// One CSV line as its cells. Quoted cells may hold commas and "" for a quote.
function csvCells(line, separator) {
  const cells = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"' && cell === "") {
      quoted = true;
    } else if (char === separator) {
      cells.push(cell);
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell);
  return cells.map((value) => value.trim());
}

function readCsv(text) {
  const lines = text.split(/\r\n|\n|\r/).filter((line) => line.trim() !== "");
  if (lines.length < 2) {
    throw new ImportFailed(ImportProblem.BAD_FILE, "needs a header line and at least one member");
  }
  const separator = [",", ";", "\t"].map((mark) => [mark, lines[0].split(mark).length]).sort((a, b) => b[1] - a[1])[0][0];
  const header = csvCells(lines[0], separator).map(plainKey);
  if (!header.some((key) => ID_KEYS.includes(key)) || !header.some((key) => XP_KEYS.includes(key) || LEVEL_KEYS.includes(key))) {
    throw new ImportFailed(ImportProblem.BAD_FILE, "the first line needs a user ID column and an xp or level column");
  }
  const collected = collector();
  lines.slice(1).forEach((line, index) => {
    const cells = csvCells(line, separator);
    // Spreadsheets like to turn long IDs into numbers; a leading ' or = keeps them as text.
    const record = new Map(header.map((key, column) => [key, (cells[column] ?? "").replace(/^[='"]+|"$/g, "")]));
    collected.add(memberFrom(record), `line ${index + 2}`);
  });
  return collected.done();
}

// Reads an uploaded export. Returns { members: [{ userId, xp?, level?,
// userTag }], skipped, problems: [{ where, reason }], rewards } or throws
// ImportFailed.
export function readImportFile(text, fileName = "") {
  if (typeof text !== "string" || text.trim() === "") {
    throw new ImportFailed(ImportProblem.BAD_FILE, "the file is empty");
  }
  if (Buffer.byteLength(text, "utf8") > IMPORT_LIMITS.fileBytes) {
    throw new ImportFailed(ImportProblem.TOO_BIG, "the file is too big");
  }
  const body = text.replace(/^\uFEFF/, "").trim();
  const looksJson = body.startsWith("{") || body.startsWith("[");
  if (/\.json$/i.test(fileName) || (looksJson && !/\.(csv|tsv|txt)$/i.test(fileName))) {
    return readJson(body);
  }
  return looksJson ? readJson(body) : readCsv(body);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Reads a server's levels from MEE6's public leaderboard. Only ever asks
// mee6.xyz, for the given server. Returns what readImportFile returns.
// `fetchPage` and `wait` are replaceable for tests.
export async function fetchMee6(guildId, { fetchPage = fetch, wait = sleep } = {}) {
  if (!isId(guildId)) {
    throw new ImportFailed(ImportProblem.NOT_FOUND);
  }
  const collected = collector();
  const pages = [];
  for (let page = 0; page < IMPORT_LIMITS.mee6Pages; page += 1) {
    const json = await mee6Page(guildId, page, { fetchPage, wait });
    const players = Array.isArray(json?.players) ? json.players : [];
    players.forEach((player, index) => {
      collected.add(isObject(player) ? memberFrom(plainRecord(player)) : "not a member", `page ${page + 1}, entry ${index + 1}`);
    });
    pages.push({ role_rewards: json?.role_rewards });
    if (players.length < IMPORT_LIMITS.mee6PageSize) {
      break;
    }
    await wait(MEE6_PAUSE_MS);
  }
  return collected.done(mee6Rewards(pages));
}

async function mee6Page(guildId, page, { fetchPage, wait }) {
  const url = `${MEE6_HOST}/api/plugins/levels/leaderboard/${guildId}?limit=${IMPORT_LIMITS.mee6PageSize}&page=${page}`;
  for (let attempt = 1; attempt <= MEE6_TRIES; attempt += 1) {
    let response;
    try {
      response = await fetchPage(url, { headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(MEE6_TIMEOUT_MS) });
    } catch {
      throw new ImportFailed(ImportProblem.UNREACHABLE);
    }
    if (response.status === 401 || response.status === 403) {
      // 401 is "not public". A 403 that isn't JSON is MEE6's own protection turning the bot away.
      const refusal = await response.json().catch(() => null);
      throw new ImportFailed(response.status === 401 || refusal ? ImportProblem.NOT_PUBLIC : ImportProblem.UNREACHABLE);
    }
    if (response.status === 404) {
      throw new ImportFailed(ImportProblem.NOT_FOUND);
    }
    if (response.status === 429) {
      if (attempt === MEE6_TRIES) {
        throw new ImportFailed(ImportProblem.BUSY);
      }
      const seconds = Number(response.headers?.get?.("retry-after"));
      await wait(Math.min(MEE6_MAX_WAIT_MS, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 2000 * attempt));
      continue;
    }
    if (!response.ok) {
      throw new ImportFailed(ImportProblem.UNREACHABLE, `status ${response.status}`);
    }
    try {
      return await response.json();
    } catch {
      throw new ImportFailed(ImportProblem.UNREACHABLE, "not JSON");
    }
  }
  throw new ImportFailed(ImportProblem.BUSY);
}

// The XP a member gets on this server's level curve (`config`: its leveling
// settings). XP carries over exactly when it gives the same level here as it
// did there (MEE6 and the bots that copy its curve). Otherwise the level is
// what members care about, so they start at the beginning of that level.
export function xpOnCurve({ xp, level }, config) {
  if (level === undefined) {
    return Math.min(xp, totalXpForLevel(MAX_LEVEL, config));
  }
  const capped = Math.min(level, MAX_LEVEL);
  if (xp !== undefined && capped === level && levelForXp(xp, config) === level) {
    return xp;
  }
  return totalXpForLevel(capped, config);
}

// What importing `members` would do. `currentXp(userId)` is the member's XP
// now (0 if none). Returns { rows: [{ userId, userTag, xp }] to save, counts
// and the five highest for a preview }.
export function planImport(members, { config, mode = ImportMode.KEEP_HIGHER, currentXp }) {
  const rows = [];
  const counts = { members: members.length, added: 0, raised: 0, lowered: 0, unchanged: 0 };
  const preview = [];
  for (const member of members) {
    const imported = xpOnCurve(member, config);
    const current = currentXp(member.userId) ?? 0;
    const xp = mode === ImportMode.REPLACE ? imported : Math.max(current, imported);
    preview.push({ userId: member.userId, userTag: member.userTag, xp: imported, level: levelForXp(imported, config) });
    if (xp === current) {
      counts.unchanged += 1;
      continue;
    }
    counts[current === 0 ? "added" : xp > current ? "raised" : "lowered"] += 1;
    rows.push({ userId: member.userId, userTag: member.userTag, xp });
  }
  preview.sort((a, b) => b.xp - a.xp || (a.userId < b.userId ? -1 : 1));
  return { rows, counts, top: preview.slice(0, 5) };
}

export const RewardSkip = Object.freeze({ TAKEN: "taken", ROLE: "role", FULL: "full" });

// Which of the other bot's level rewards can be added to this server's.
// `rewards`: [{ level, roleId, name }]; `existing`: the server's rewards now;
// `isRewardRole(roleId)`: whether the bot may hand that role out; `limit`: the
// plan's reward limit. Returns { add: [{ level, roleId }], skipped: [{ level,
// roleId, name, why }] }. Existing rewards are never changed.
export function planRewards(rewards, { existing, isRewardRole, limit }) {
  const levels = new Set(existing.map((reward) => reward.level));
  const roles = new Set(existing.map((reward) => reward.roleId));
  const add = [];
  const skipped = [];
  for (const reward of rewards) {
    const skip = (why) => skipped.push({ ...reward, why });
    if (levels.has(reward.level) || roles.has(reward.roleId)) {
      skip(RewardSkip.TAKEN);
    } else if (!isRewardRole(reward.roleId)) {
      skip(RewardSkip.ROLE);
    } else if (existing.length + add.length >= limit) {
      skip(RewardSkip.FULL);
    } else {
      add.push({ level: reward.level, roleId: reward.roleId });
      levels.add(reward.level);
      roles.add(reward.roleId);
    }
  }
  return { add, skipped };
}
