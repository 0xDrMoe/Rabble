import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDashboard } from "../src/dashboard/app.js";
import { normalizeLeveling, totalXpForLevel } from "../src/leveling/config.js";
import { fetchMee6, IMPORT_LIMITS, ImportFailed, ImportMode, ImportProblem, planImport, planRewards, readImportFile, RewardSkip, xpOnCurve } from "../src/leveling/levelImport.js";
import { LevelStore } from "../src/leveling/levelStore.js";
import { CaseStore } from "../src/moderation/caseStore.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { fakeLogger } from "./helpers/fakes.js";

const GUILD_ID = "900000000000000001";
const A = "300000000000000001";
const B = "300000000000000002";
const C = "300000000000000003";
const ROLE_5 = "700000000000000005";
const ROLE_10 = "700000000000000010";
const MOD_ROLE = "700000000000000020";
const BOT_ROLE = "700000000000000009";

const problemOf = (work) => {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(ImportFailed);
    return error.problem;
  }
  return undefined;
};

describe("reading an import file", () => {
  it("reads a saved MEE6 leaderboard page, with its level rewards", () => {
    const file = JSON.stringify({
      players: [
        { id: A, username: "ada", xp: 1500, level: 5, message_count: 80 },
        { id: B, username: "bo", xp: 120, level: 1 },
      ],
      role_rewards: [
        { rank: 10, role: { id: ROLE_10, name: "Regular" } },
        { rank: 5, role: { id: ROLE_5, name: "Chatty" } },
        { rank: 900, role: { id: MOD_ROLE, name: "Too high" } },
      ],
    });
    const read = readImportFile(file, "page0.json");
    expect(read.members).toEqual([
      { userId: A, xp: 1500, level: 5, userTag: "ada" },
      { userId: B, xp: 120, level: 1, userTag: "bo" },
    ]);
    expect(read.rewards).toEqual([
      { level: 5, roleId: ROLE_5, name: "Chatty" },
      { level: 10, roleId: ROLE_10, name: "Regular" },
    ]);
    expect(read.skipped).toBe(0);
  });

  it("reads other bots' shapes: a levels list, a map by user ID, nested users and several pages", () => {
    expect(readImportFile(JSON.stringify({ levels: [{ userId: A, xp: 232700, level: 67, tag: "aspy", messageCount: 3 }] })).members).toEqual([{ userId: A, xp: 232700, level: 67, userTag: "aspy" }]);
    expect(readImportFile(JSON.stringify({ users: { [A]: { xp: 40 }, [B]: { xp: 90 } } })).members.map((member) => [member.userId, member.xp])).toEqual([
      [A, 40],
      [B, 90],
    ]);
    expect(readImportFile(JSON.stringify({ [A]: 300 })).members).toEqual([{ userId: A, xp: 300, level: undefined, userTag: null }]);
    expect(readImportFile(JSON.stringify([{ user: { id: A, username: "ada" }, total_xp: "1,200", Level: 4 }])).members).toEqual([{ userId: A, xp: 1200, level: 4, userTag: "ada" }]);
    const pages = [{ players: [{ id: A, xp: 10 }] }, { players: [{ id: B, xp: 20 }] }];
    expect(readImportFile(JSON.stringify(pages)).members).toHaveLength(2);
  });

  it("reads a CSV with any column order, quotes and a ; separator", () => {
    const comma = readImportFile(`Level,User ID,XP,Name\n3,${A},400,"Ada, the first"\n,${B},50,bo\n`, "levels.csv");
    expect(comma.members).toEqual([
      { userId: A, xp: 400, level: 3, userTag: "Ada, the first" },
      { userId: B, xp: 50, level: undefined, userTag: "bo" },
    ]);
    expect(readImportFile(`\uFEFFuserId;level\r\n'${A};7\r\n`).members).toEqual([{ userId: A, xp: undefined, level: 7, userTag: null }]);
  });

  it("skips entries it can't use and says which, and keeps the higher of a member listed twice", () => {
    const read = readImportFile(
      JSON.stringify([
        { userId: A, xp: 100 },
        { userId: A, xp: 900 },
        { userId: 300000000000000002, xp: 5 }, // an unquoted ID has lost digits
        { userId: C },
        { userId: B, xp: "12.4K" },
        "nope",
      ]),
    );
    expect(read.members).toEqual([{ userId: A, xp: 900, level: undefined, userTag: null }]);
    expect(read.skipped).toBe(4);
    expect(read.problems.map((problem) => problem.where)).toEqual(["entry 3", "entry 4", "entry 5", "entry 6"]);
  });

  it("refuses files that aren't an import", () => {
    expect(problemOf(() => readImportFile(""))).toBe(ImportProblem.BAD_FILE);
    expect(problemOf(() => readImportFile("{oops", "a.json"))).toBe(ImportProblem.BAD_FILE);
    expect(problemOf(() => readImportFile('{"settings":true}'))).toBe(ImportProblem.BAD_FILE);
    expect(problemOf(() => readImportFile("name,score\nada,5"))).toBe(ImportProblem.BAD_FILE);
    expect(problemOf(() => readImportFile("[]"))).toBe(ImportProblem.NO_MEMBERS);
    expect(problemOf(() => readImportFile("x".repeat(IMPORT_LIMITS.fileBytes + 1)))).toBe(ImportProblem.TOO_BIG);
  });
});

describe("reading MEE6's leaderboard", () => {
  const answer = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, json: async () => body, headers: { get: (name) => headers[name] ?? null } });
  const wait = vi.fn(async () => {});

  it("reads page after page until a short one, asking only MEE6", async () => {
    const full = Array.from({ length: IMPORT_LIMITS.mee6PageSize }, (_, index) => ({ id: String(400000000000000000n + BigInt(index)), xp: index + 1, level: 0, username: `m${index}` }));
    const fetchPage = vi
      .fn()
      .mockResolvedValueOnce(answer(200, { players: full, role_rewards: [{ rank: 5, role: { id: ROLE_5, name: "Chatty" } }] }))
      .mockResolvedValueOnce(answer(200, { players: [{ id: A, xp: 77, level: 0, username: "ada" }], role_rewards: [] }));
    const read = await fetchMee6(GUILD_ID, { fetchPage, wait });
    expect(read.members).toHaveLength(IMPORT_LIMITS.mee6PageSize + 1);
    expect(read.rewards).toEqual([{ level: 5, roleId: ROLE_5, name: "Chatty" }]);
    expect(fetchPage.mock.calls.map(([url]) => url)).toEqual([
      `https://mee6.xyz/api/plugins/levels/leaderboard/${GUILD_ID}?limit=1000&page=0`,
      `https://mee6.xyz/api/plugins/levels/leaderboard/${GUILD_ID}?limit=1000&page=1`,
    ]);
  });

  it("explains a private leaderboard, a server MEE6 doesn't know, and MEE6 being busy or down", async () => {
    const failing = async (fetchPage) => fetchMee6(GUILD_ID, { fetchPage, wait }).then(() => undefined, (error) => error.problem);
    expect(await failing(async () => answer(401, { error: { message: "Unauthorized" } }))).toBe(ImportProblem.NOT_PUBLIC);
    expect(await failing(async () => answer(404, {}))).toBe(ImportProblem.NOT_FOUND);
    expect(await failing(async () => ({ status: 403, ok: false, json: async () => Promise.reject(new Error("html")), headers: { get: () => null } }))).toBe(ImportProblem.UNREACHABLE);
    expect(await failing(async () => Promise.reject(new Error("offline")))).toBe(ImportProblem.UNREACHABLE);
    const busy = vi.fn(async () => answer(429, {}, { "retry-after": "1" }));
    expect(await failing(busy)).toBe(ImportProblem.BUSY);
    expect(busy).toHaveBeenCalledTimes(3);
    expect(await failing(async () => answer(200, { players: [] }))).toBe(ImportProblem.NO_MEMBERS);
    expect(await fetchMee6("not-an-id", { fetchPage: vi.fn(), wait }).catch((error) => error.problem)).toBe(ImportProblem.NOT_FOUND);
  });

  it("tries again after being told to slow down", async () => {
    const fetchPage = vi.fn().mockResolvedValueOnce(answer(429, {}, { "retry-after": "2" })).mockResolvedValueOnce(answer(200, { players: [{ id: A, xp: 5 }] }));
    expect((await fetchMee6(GUILD_ID, { fetchPage, wait })).members).toHaveLength(1);
  });
});

describe("planning an import", () => {
  const standard = normalizeLeveling(null);

  it("keeps XP that gives the same level here, and otherwise starts the member at their level", () => {
    expect(xpOnCurve({ xp: 1500, level: 5 }, standard)).toBe(1500); // level 5 here too
    expect(xpOnCurve({ xp: 232700, level: 67 }, standard)).toBe(totalXpForLevel(67, standard)); // another bot's curve
    expect(xpOnCurve({ level: 3 }, standard)).toBe(totalXpForLevel(3, standard));
    expect(xpOnCurve({ xp: 250 }, standard)).toBe(250);
    expect(xpOnCurve({ level: 9000 }, standard)).toBe(totalXpForLevel(500, standard));
    const steep = normalizeLeveling({ levelFormula: "1000 * (level + 1)" });
    expect(xpOnCurve({ xp: 1500, level: 5 }, steep)).toBe(totalXpForLevel(5, steep));
  });

  it("never lowers anyone when keeping the higher XP, and replaces when asked", () => {
    const current = new Map([[A, 2000], [B, 100]]);
    const members = [
      { userId: A, xp: 500, userTag: "ada" },
      { userId: B, xp: 900, userTag: "bo" },
      { userId: C, xp: 50, userTag: null },
    ];
    const keep = planImport(members, { config: standard, currentXp: (id) => current.get(id) });
    expect(keep.counts).toEqual({ members: 3, added: 1, raised: 1, lowered: 0, unchanged: 1 });
    expect(keep.rows).toEqual([
      { userId: B, userTag: "bo", xp: 900 },
      { userId: C, userTag: null, xp: 50 },
    ]);
    expect(keep.top.map((entry) => entry.userId)).toEqual([B, A, C]);
    const replace = planImport(members, { config: standard, mode: ImportMode.REPLACE, currentXp: (id) => current.get(id) });
    expect(replace.counts).toMatchObject({ added: 1, raised: 1, lowered: 1, unchanged: 0 });
  });

  it("adds only rewards the server can take", () => {
    const plan = planRewards(
      [
        { level: 5, roleId: ROLE_5, name: "a" },
        { level: 10, roleId: ROLE_10, name: "b" },
        { level: 15, roleId: MOD_ROLE, name: "c" },
        { level: 20, roleId: BOT_ROLE, name: "d" },
        { level: 25, roleId: "700000000000000025", name: "e" },
      ],
      { existing: [{ level: 5, roleId: "700000000000000099" }], isRewardRole: (id) => id !== MOD_ROLE, limit: 2 },
    );
    expect(plan.add).toEqual([{ level: 10, roleId: ROLE_10 }]);
    expect(plan.skipped.map((reward) => [reward.level, reward.why])).toEqual([
      [5, RewardSkip.TAKEN],
      [15, RewardSkip.ROLE],
      [20, RewardSkip.FULL],
      [25, RewardSkip.FULL],
    ]);
  });
});

describe("saving an import", () => {
  it("sets XP without touching messages, names already known or the daily boards", () => {
    const store = new LevelStore();
    store.award({ guildId: GUILD_ID, userId: A, userTag: "ada-now", amount: 20, now: 1_000_000, cooldownMs: 0 });
    expect(store.importXp(GUILD_ID, [{ userId: A, userTag: "ada-old", xp: 5000 }, { userId: B, userTag: "bo", xp: 70.9 }])).toBe(2);
    expect(store.get(GUILD_ID, A)).toMatchObject({ xp: 5000, messages: 1, userTag: "ada-now" });
    expect(store.get(GUILD_ID, B)).toMatchObject({ xp: 70, userTag: "bo" });
    expect(store.allXp(GUILD_ID)).toEqual(new Map([[A, 5000], [B, 70]]));
    expect(store.topSince(GUILD_ID, 0).map((entry) => [entry.userId, entry.gained])).toEqual([[A, 20]]);
  });
});

describe("dashboard level import", () => {
  const imports = () => db.prepare("SELECT feature, uses FROM feature_use WHERE guild_id = ?").all(GUILD_ID).map((row) => ({ ...row }));
  const URL_ORIGIN = "https://dash.example.com";
  const USER_ID = "300000000000000009";
  const config = { token: ["a".repeat(24), "b".repeat(6), "c".repeat(27)].join("."), clientId: "100000000000000001", clientSecret: "client-secret", url: URL_ORIGIN, port: 3080, sessionSecret: "x".repeat(40) };
  let db;
  let app;
  let guildSettings;
  let levels;
  let readMee6;
  let permissions;

  beforeEach(async () => {
    db = openDatabase();
    guildSettings = new GuildSettings(db);
    levels = new LevelStore(db);
    permissions = String(1 << 5);
    readMee6 = vi.fn(async () => ({
      members: [{ userId: A, xp: 1500, level: 5, userTag: "ada" }, { userId: B, xp: 120, level: 1, userTag: "bo" }],
      skipped: 1,
      problems: [{ where: "page 1, entry 3", reason: "no XP or level" }],
      rewards: [{ level: 5, roleId: ROLE_5, name: "Chatty" }, { level: 10, roleId: MOD_ROLE, name: "Mods" }],
    }));
    const roles = [
      { id: GUILD_ID, name: "@everyone", position: 0, managed: false, permissions: "0" },
      { id: BOT_ROLE, name: "Rabble", position: 5, managed: true, permissions: "0" },
      { id: ROLE_5, name: "Chatty", position: 1, managed: false, permissions: "0" },
      { id: MOD_ROLE, name: "Mods", position: 2, managed: false, permissions: String(1 << 2) },
    ];
    const discord = {
      clientId: config.clientId,
      authorizeUrl: (state) => `https://discord.com/oauth2/authorize?state=${state}`,
      exchangeCode: vi.fn(async () => ({ accessToken: "user-access-token", expiresInSeconds: 604800 })),
      revokeToken: vi.fn(async () => {}),
      fetchUser: vi.fn(async () => ({ id: USER_ID, username: "moe", global_name: "Moe", avatar: null })),
      fetchUserGuilds: vi.fn(async () => [{ id: GUILD_ID, name: "Test", icon: null, owner: false, permissions }]),
      botGuildIds: vi.fn(async () => new Set([GUILD_ID])),
      botReach: vi.fn(async () => ({ servers: 1, members: 10 })),
      guild: vi.fn(async (id) => ({ id, name: "Test", icon: null, features: [], roles: roles.map((role) => ({ ...role })), emojis: [] })),
      channels: vi.fn(async () => []),
      member: vi.fn(async () => null),
      botMember: vi.fn(async () => ({ nick: null, avatar: null, banner: null, roles: [BOT_ROLE] })),
      postMessage: vi.fn(async () => ({})),
    };
    app = await buildDashboard({ config, db, discord, guildSettings, store: new CaseStore(db), logger: fakeLogger(), fetchLevelsFromMee6: readMee6 });
  });

  afterEach(async () => {
    await app.close();
    closeDatabase(db);
  });

  async function login() {
    const begin = await app.inject({ method: "GET", url: "/auth/login" });
    const stateCookie = begin.cookies.find((cookie) => cookie.name === "rabble_oauth_state");
    const state = new URL(begin.headers.location).searchParams.get("state");
    const callback = await app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${state}`, cookies: { rabble_oauth_state: stateCookie.value } });
    return { rabble_session: callback.cookies.find((cookie) => cookie.name === "rabble_session").value };
  }
  const url = `/api/guilds/${GUILD_ID}/levels/import`;
  const send = (cookies, payload) => app.inject({ method: "POST", url, cookies, payload, headers: { origin: URL_ORIGIN } });

  it("needs a login and a known source", async () => {
    expect((await app.inject({ method: "POST", url, payload: { source: "mee6" }, headers: { origin: URL_ORIGIN } })).statusCode).toBe(401);
    const cookies = await login();
    expect((await send(cookies, { source: "https://example.com" })).statusCode).toBe(400);
    expect((await send(cookies, { source: "mee6", mode: "wipe" })).statusCode).toBe(400);
  });

  it("previews first, then saves exactly what was previewed, asking MEE6 once", async () => {
    const cookies = await login();
    levels.setXp(GUILD_ID, B, 9000, "bo");
    const preview = await send(cookies, { source: "mee6" });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      dryRun: true,
      counts: { members: 2, added: 1, raised: 0, lowered: 0, unchanged: 1, skipped: 1 },
      rewards: { add: [{ level: 5, roleId: ROLE_5, name: "Chatty" }], skipped: [{ level: 10, why: "role" }] },
    });
    expect(levels.get(GUILD_ID, A)).toBeUndefined();
    // Only a saved import counts as using the feature, not a preview.
    expect(imports()).toEqual([]);

    const saved = await send(cookies, { source: "mee6", dryRun: false });
    expect(saved.statusCode).toBe(200);
    expect(readMee6).toHaveBeenCalledTimes(1);
    expect(levels.get(GUILD_ID, A)).toMatchObject({ xp: 1500, userTag: "ada" });
    expect(levels.get(GUILD_ID, B).xp).toBe(9000);
    expect(imports()).toEqual([{ feature: "levelImport", uses: 1 }]);
    expect(normalizeLeveling(guildSettings.get(GUILD_ID, Setting.LEVELING)).rewards).toEqual([{ level: 5, roleId: ROLE_5 }]);
  });

  it("imports a file, replacing levels and leaving rewards when asked", async () => {
    const cookies = await login();
    levels.setXp(GUILD_ID, A, 9000, "ada");
    const file = `userId,level\n${A},2\n${C},4\n`;
    const saved = await send(cookies, { source: "file", file, fileName: "levels.csv", mode: "replace", rewards: false, dryRun: false });
    expect(saved.json().counts).toMatchObject({ members: 2, added: 1, lowered: 1 });
    expect(levels.get(GUILD_ID, A).xp).toBe(totalXpForLevel(2));
    expect(levels.get(GUILD_ID, C).xp).toBe(totalXpForLevel(4));
    expect(guildSettings.get(GUILD_ID, Setting.LEVELING)).toBeUndefined();
  });

  it("passes on what went wrong", async () => {
    const cookies = await login();
    expect((await send(cookies, { source: "file", file: "not an import" })).json().error).toBe(ImportProblem.BAD_FILE);
    readMee6.mockRejectedValueOnce(new ImportFailed(ImportProblem.NOT_PUBLIC));
    const refused = await send(cookies, { source: "mee6" });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: ImportProblem.NOT_PUBLIC, key: "api_levelImportNotPublic" });
  });
});
