// The Overview's "Suggested for this server" card: which features can be
// suggested (public/featureSuggestions.js), which fit a server
// (dashboard/suggestions.js), how a server hides them, and what the Developer
// page counts (stats/suggestionCounts.js).
import { readdirSync, readFileSync } from "node:fs";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationStore } from "../src/applications/applicationStore.js";
import { AuditHistory } from "../src/audit/history.js";
import { buildDashboard } from "../src/dashboard/app.js";
import { buildBackup, planRestore } from "../src/dashboard/backup.js";
import { GUIDE } from "../src/dashboard/public/guide.js";
import { HIDE_ALL, HIDEABLE, hiddenSuggestions, MAX_SHOWN, shownSuggestions, SUGGESTION_IDS, suggestionOf, SUGGESTIONS, SuggestionStep } from "../src/dashboard/public/featureSuggestions.js";
import { checkSettingChanges, describeChange, InvalidSetting, SETTING_RULES } from "../src/dashboard/settingsRules.js";
import { createSuggestions, FEW_STEPS, fittingSuggestions, IMPORT_MIN_MEMBERS, MANY_PICKABLE_ROLES, ROLES_WORTH_AUDIT, SOME_BANS } from "../src/dashboard/suggestions.js";
import { DEFAULT_ECONOMY } from "../src/economy/economy.js";
import { EconomyStore } from "../src/economy/economyStore.js";
import { LevelStore } from "../src/leveling/levelStore.js";
import { CaseAction, CaseStore } from "../src/moderation/caseStore.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { ServerGrowthStore } from "../src/stats/serverGrowth.js";
import { noSuggestionCounts, SUGGESTION_COUNTS_KEPT_DAYS, SuggestionCounts } from "../src/stats/suggestionCounts.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { fakeLogger } from "./helpers/fakes.js";
import { dashboardSource, pageSource } from "./helpers/pageSource.js";

const GUILD = "900000000000000001";
const OTHER_GUILD = "900000000000000002";
const USER = "300000000000000001";
const CHANNEL = "800000000000000001";
const MOD_ROLE = "700000000000000001";
const DAY = 24 * 60 * 60 * 1000;

const localeFolder = new URL("../src/dashboard/public/locales/", import.meta.url);
const locale = (language) => JSON.parse(readFileSync(new URL(`${language}.json`, localeFolder), "utf8"));
const ENGLISH = locale("en");

// A server where nothing is suggested: every feature in use, or nothing that
// says it would fit. Each test changes only what it is about.
const QUIET = Object.freeze({
  setupDone: 8,
  setupTotal: 8,
  templateUsed: false,
  teamRoles: false,
  tickets: false,
  applicationForms: 0,
  leveling: false,
  economy: false,
  rankedMembers: 0,
  memberCount: 500,
  rolePanels: 0,
  community: false,
  pickableRoles: 0,
  roles: 0,
  appeals: false,
  bans: 0,
  welcome: false,
  birthdays: false,
  auditRun: false,
});
const fits = (changes) => fittingSuggestions({ ...QUIET, ...changes });
const ids = (changes) => fits(changes).map((suggestion) => suggestion.id);

// One set of facts per reason a suggestion can give.
const REASONS = [
  ["templates", "setup", { setupDone: 1 }, { done: 1, total: 8 }],
  ["applications", "team", { teamRoles: true }, {}],
  ["applications", "tickets", { tickets: true }, {}],
  ["economy", "leveling", { leveling: true, rankedMembers: 400 }, {}],
  ["levelImport", "fresh", { leveling: true, economy: true, rankedMembers: 3 }, {}],
  ["reactionMove", "roles", { pickableRoles: MANY_PICKABLE_ROLES }, { count: MANY_PICKABLE_ROLES }],
  ["appeals", "bans", { bans: SOME_BANS }, { count: SOME_BANS }],
  ["birthdays", "welcome", { welcome: true }, {}],
  ["serverAudit", "roles", { roles: ROLES_WORTH_AUDIT }, { count: ROLES_WORTH_AUDIT }],
];

describe("the features that can be suggested", () => {
  const pages = [...pageSource().matchAll(/\{ id: "(\w+)", icon: "/g)].map(([, id]) => id);
  const topics = GUIDE.flatMap((part) => part.sections).map((topic) => topic.id);

  it("each lead to a real dashboard page or Guide topic, never both", () => {
    expect(new Set(SUGGESTION_IDS).size).toBe(SUGGESTIONS.length);
    for (const suggestion of SUGGESTIONS) {
      expect(Boolean(suggestion.page) !== Boolean(suggestion.guide), suggestion.id).toBe(true);
      if (suggestion.page) {
        expect(pages, suggestion.id).toContain(suggestion.page);
      } else {
        expect(topics, suggestion.id).toContain(suggestion.guide);
      }
      expect(suggestionOf(suggestion.id)).toBe(suggestion);
    }
    expect(suggestionOf("nope")).toBeNull();
    // "Hide all" can be saved, and is no suggestion.
    expect(HIDEABLE).toEqual([...SUGGESTION_IDS, HIDE_ALL]);
    expect(SUGGESTION_IDS).not.toContain(HIDE_ALL);
  });

  it("have a name, what the feature does and every reason in all seven languages", () => {
    const reasons = REASONS.map(([id, why]) => `suggestWhy_${id}_${why}`);
    for (const file of readdirSync(localeFolder)) {
      const strings = locale(file.replace(".json", ""));
      for (const { id, name, about } of SUGGESTIONS) {
        expect(strings[name], `${file} ${id} name`).toBeTruthy();
        expect(strings[about], `${file} ${id} about`).toBeTruthy();
      }
      // No reason without a text, and no text for a reason nothing gives.
      expect(Object.keys(strings).filter((key) => key.startsWith("suggestWhy_")).sort(), file).toEqual([...reasons].sort());
    }
  });

  it("say nothing that names a number the reason doesn't give", () => {
    for (const [id, why, , values] of REASONS) {
      const named = [...ENGLISH[`suggestWhy_${id}_${why}`].matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
      expect(named, `${id} ${why}`).toEqual(Object.keys(values).sort());
    }
  });
});

describe("which features fit a server", () => {
  it("suggests nothing where nothing says a feature would fit", () => {
    expect(fits()).toEqual([]);
  });

  it.each(REASONS)("suggests %s for the reason '%s'", (id, why, facts, values) => {
    expect(fits(facts)).toContainEqual({ id, why, values });
  });

  it("suggests them in the order of the list, newest features first", () => {
    const everything = { setupDone: 0, teamRoles: true, leveling: true, rankedMembers: 3, pickableRoles: 9, roles: 12, bans: 5, welcome: true };
    expect(ids(everything)).toEqual(SUGGESTION_IDS);
  });

  it("never suggests a feature that is already in use", () => {
    const everything = { setupDone: 0, teamRoles: true, tickets: true, leveling: true, rankedMembers: 3, pickableRoles: 9, roles: 12, bans: 5, welcome: true };
    const inUse = { templateUsed: true, applicationForms: 1, economy: true, rankedMembers: 400, rolePanels: 1, appeals: true, birthdays: true, auditRun: true };
    expect(ids({ ...everything, ...inUse })).toEqual([]);
    for (const [fact, value] of Object.entries(inUse)) {
      expect(ids({ ...everything, [fact]: value }).length, fact).toBe(SUGGESTION_IDS.length - 1);
    }
  });

  it("keeps to its thresholds", () => {
    expect(ids({ setupDone: FEW_STEPS })).toEqual(["templates"]);
    expect(ids({ setupDone: FEW_STEPS + 1 })).toEqual([]);
    expect(ids({ pickableRoles: MANY_PICKABLE_ROLES - 1 })).toEqual([]);
    expect(ids({ bans: SOME_BANS - 1 })).toEqual([]);
    expect(ids({ roles: ROLES_WORTH_AUDIT - 1 })).toEqual([]);
    // Level import: only while few members have a level, in a server that isn't tiny.
    const leveling = { leveling: true, economy: true };
    expect(ids({ ...leveling, memberCount: 100, rankedMembers: 9 })).toEqual(["levelImport"]);
    expect(ids({ ...leveling, memberCount: 100, rankedMembers: 10 })).toEqual([]);
    expect(ids({ ...leveling, memberCount: IMPORT_MIN_MEMBERS - 1, rankedMembers: 0 })).toEqual([]);
    // Staff roles are the better reason for applications than tickets.
    expect(fits({ teamRoles: true, tickets: true })).toEqual([{ id: "applications", why: "team", values: {} }]);
  });

  it("leaves role panels to Discord's Onboarding on a Community server", () => {
    expect(ids({ pickableRoles: 20 })).toEqual(["reactionMove"]);
    expect(ids({ pickableRoles: 20, community: true })).toEqual([]);
  });

  it("suggests nothing from a fact it couldn't read", () => {
    const everything = { setupDone: 0, teamRoles: true, leveling: true, rankedMembers: 3, pickableRoles: 9, roles: 12, bans: 5, welcome: true };
    const unknown = { templateUsed: null, applicationForms: null, economy: null, rankedMembers: null, bans: null, auditRun: null };
    expect(ids({ ...everything, ...unknown })).toEqual(["reactionMove", "birthdays"]);
    expect(ids({ leveling: true, economy: true, rankedMembers: 0, memberCount: null })).toEqual([]);
  });
});

describe("what a server sees of them", () => {
  const fitting = SUGGESTION_IDS.map((id) => ({ id, why: "x", values: {} }));

  it("shows at most three at once, and the next one when one is hidden", () => {
    expect(MAX_SHOWN).toBe(3);
    expect(shownSuggestions(fitting, []).map(({ id }) => id)).toEqual(SUGGESTION_IDS.slice(0, 3));
    expect(shownSuggestions(fitting, [SUGGESTION_IDS[1]]).map(({ id }) => id)).toEqual([SUGGESTION_IDS[0], SUGGESTION_IDS[2], SUGGESTION_IDS[3]]);
    expect(shownSuggestions(fitting, undefined)).toHaveLength(3);
    expect(shownSuggestions(null, [])).toEqual([]);
  });

  it("shows none after Hide all, whatever fits later", () => {
    expect(shownSuggestions(fitting, [HIDE_ALL])).toEqual([]);
    expect(hiddenSuggestions(fitting, [HIDE_ALL])).toBe(fitting.length);
  });

  it("counts only hidden ones that still fit as something to bring back", () => {
    expect(hiddenSuggestions(fitting, [])).toBe(0);
    expect(hiddenSuggestions(fitting, ["economy", "appeals"])).toBe(2);
    expect(hiddenSuggestions(fitting.slice(0, 2), ["economy", "appeals"])).toBe(0);
    expect(hiddenSuggestions([], [HIDE_ALL])).toBe(0);
  });

  it("ignores a suggestion this version doesn't know", () => {
    expect(shownSuggestions([{ id: "teleport", why: "x" }, fitting[0]], [])).toEqual([fitting[0]]);
    expect(hiddenSuggestions([{ id: "teleport", why: "x" }], [HIDE_ALL])).toBe(0);
  });
});

describe("the hidden suggestions a server saves", () => {
  const check = (value) => checkSettingChanges({ [Setting.SUGGESTIONS_HIDDEN]: value }, { guildId: GUILD, channels: [], roles: [] })[Setting.SUGGESTIONS_HIDDEN];

  it("are kept in the list's order, once each", () => {
    expect(check(["economy", "templates", "economy"])).toEqual(["templates", "economy"]);
    expect(check([])).toBeNull();
  });

  it("are just Hide all once that is among them", () => {
    expect(check(["economy", HIDE_ALL])).toEqual([HIDE_ALL]);
  });

  it.each([["a name nobody knows", ["teleport"]], ["something that isn't a list", "economy"], ["a number", [3]]])("refuse %s", (_name, value) => {
    expect(() => check(value)).toThrow(InvalidSetting);
  });

  it("are named on the Activity page the way the card names them", () => {
    const change = (before, after) => describeChange(Setting.SUGGESTIONS_HIDDEN, before, after);
    expect(change(null, ["applications"])).toEqual(["*none* → Applications"]);
    expect(change(["applications"], ["applications", "economy"])).toEqual(["Applications → Applications, Economy"]);
    expect(change(["applications"], [HIDE_ALL])).toEqual(["Applications → all of them"]);
    expect(change([HIDE_ALL], null)).toEqual(["all of them → *none*"]);
    // Every suggestion has a name there, so none shows up as its ID.
    for (const { id, label } of SUGGESTIONS) {
      expect(label, id).toMatch(/^[A-Z][a-z]/);
      expect(change(null, [id])).toEqual([`*none* → ${label}`]);
    }
  });

  it("go into a backup and come back from it like any other setting", () => {
    expect(SETTING_RULES[Setting.SUGGESTIONS_HIDDEN].label).toBe("Hidden feature suggestions");
    const backup = buildBackup({ guildId: GUILD, guildName: "A server", settings: { [Setting.SUGGESTIONS_HIDDEN]: ["economy"] } });
    expect(backup.settings).toEqual({ [Setting.SUGGESTIONS_HIDDEN]: ["economy"] });
    const plan = planRestore(backup, { guildId: OTHER_GUILD, channels: [], roles: [], current: {} });
    expect(plan.apply).toEqual({ [Setting.SUGGESTIONS_HIDDEN]: ["economy"] });
  });
});

describe("a server's own suggestions", () => {
  let db;
  let guildSettings;
  let stores;
  let suggestions;

  const role = (id, name, permissions = 0n, managed = false) => ({ id, name, permissions: String(permissions), managed, position: 1 });
  const guildOf = (changes = {}) => ({ id: GUILD, roles: [role(GUILD, "@everyone")], features: [], approximate_member_count: 200, ...changes });

  beforeEach(() => {
    db = openDatabase();
    guildSettings = new GuildSettings(db);
    stores = { applications: new ApplicationStore(db), economy: new EconomyStore(db), levels: new LevelStore(db), cases: new CaseStore(db), audits: new AuditHistory(db) };
    suggestions = createSuggestions({ guildSettings, ...stores, logger: fakeLogger() });
  });
  afterEach(() => closeDatabase(db));

  const suggested = (guild = guildOf()) => suggestions.suggestionsFor(GUILD, guild).map(({ id }) => id);

  it("starts a server that has set nothing up on a template, and nothing else", () => {
    expect(suggestions.suggestionsFor(GUILD, guildOf())).toEqual([{ id: "templates", why: "setup", values: { done: 0, total: 8 } }]);
  });

  it("follows what the server sets up", async () => {
    await guildSettings.set(GUILD, Setting.MOD_ROLES, [MOD_ROLE]);
    await guildSettings.set(GUILD, Setting.LEVELING, { enabled: true });
    await guildSettings.set(GUILD, Setting.WELCOME_CHANNEL, CHANNEL);
    for (let index = 0; index < SOME_BANS; index += 1) {
      stores.cases.createCase({ guildId: GUILD, action: CaseAction.BAN, userId: `30000000000000010${index}`, moderatorId: USER, reason: "spam" });
    }
    const roles = [role(GUILD, "@everyone"), role(MOD_ROLE, "Mods", PermissionFlagsBits.BanMembers), role("700000000000000099", "A bot", 0n, true)];
    for (let index = 0; index < ROLES_WORTH_AUDIT; index += 1) {
      roles.push(role(`70000000000000002${index}`, `Game ${index}`));
    }
    const guild = guildOf({ roles });
    // Two setup steps are done (the mod role and the welcome channel), so a template still fits.
    expect(suggested(guild)).toEqual(SUGGESTION_IDS);
    // Mods and the bot's own role aren't roles members could pick.
    expect(suggestions.factsFor(GUILD, guild)).toMatchObject({ pickableRoles: ROLES_WORTH_AUDIT, roles: ROLES_WORTH_AUDIT + 1, bans: SOME_BANS, setupDone: 2 });

    stores.applications.saveForm(GUILD, null, { name: "Mod application", description: "", questions: [{ label: "Why?", long: true, required: true }], reviewChannelId: CHANNEL, reviewerRoleIds: [], acceptRoleId: null, open: true, cooldownDays: 14 });
    stores.economy.setConfig(GUILD, { ...DEFAULT_ECONOMY, enabled: true });
    stores.audits.markRun(GUILD);
    await guildSettings.set(GUILD, Setting.APPEALS, { enabled: true });
    await guildSettings.set(GUILD, Setting.BIRTHDAYS, { channelId: CHANNEL });
    await guildSettings.set(GUILD, Setting.ROLE_PANELS, [{ id: 1, roles: [] }]);
    for (let index = 0; index < 30; index += 1) {
      stores.levels.addXp({ guildId: GUILD, userId: `3000000000000003${String(index).padStart(2, "0")}`, amount: 50 });
    }
    expect(suggested(guild)).toEqual(["templates"]);
    await guildSettings.set(GUILD, Setting.LOGS_CHANNEL, CHANNEL);
    expect(suggested(guild)).toEqual([]);
  });

  it("keeps each server's suggestions apart", async () => {
    await guildSettings.set(OTHER_GUILD, Setting.MOD_ROLES, [MOD_ROLE]);
    expect(suggested()).toEqual(["templates"]);
    expect(suggestions.suggestionsFor(OTHER_GUILD, { ...guildOf(), id: OTHER_GUILD }).map(({ id }) => id)).toEqual(["templates", "applications"]);
  });

  it("suggests less, never fails, when a store is missing or can't be read", () => {
    const logger = fakeLogger();
    const broken = createSuggestions({
      guildSettings,
      applications: { forms: () => { throw new Error("no such table"); } },
      logger,
    });
    expect(broken.suggestionsFor(GUILD, guildOf())).toEqual([{ id: "templates", why: "setup", values: { done: 0, total: 8 } }]);
    expect(logger.warn).toHaveBeenCalledWith("Couldn't read a fact for the feature suggestions", expect.objectContaining({ guildId: GUILD, what: "applications" }));
    // Even with nothing to go by at all.
    expect(createSuggestions({ guildSettings: null, logger }).suggestionsFor(GUILD, guildOf())).toEqual([]);
  });
});

describe("the suggestion counts", () => {
  let db;
  let clock;
  let counts;

  beforeEach(() => {
    db = openDatabase();
    clock = 400 * DAY;
    counts = new SuggestionCounts(db, { now: () => clock });
  });
  afterEach(() => closeDatabase(db));

  it("add up per suggestion, in the list's order", () => {
    counts.count("economy", SuggestionStep.SHOWN);
    counts.count("economy", SuggestionStep.SHOWN);
    counts.count("economy", SuggestionStep.OPENED);
    counts.count("templates", SuggestionStep.HIDDEN);
    counts.count(HIDE_ALL, SuggestionStep.HIDDEN);
    const report = counts.report({ days: 30 });
    expect(report.days).toBe(30);
    expect(report.suggestions.map(({ id }) => id)).toEqual(SUGGESTION_IDS);
    expect(report.suggestions.find(({ id }) => id === "economy")).toEqual({ id: "economy", shown: 2, opened: 1, hidden: 0 });
    expect(report.suggestions.find(({ id }) => id === "templates")).toEqual({ id: "templates", shown: 0, opened: 0, hidden: 1 });
    expect(report.hiddenAll).toBe(1);
  });

  it("count nothing they don't know", () => {
    expect(counts.count("teleport", SuggestionStep.SHOWN)).toBe(false);
    expect(counts.count("economy", "clicked")).toBe(false);
    // "Hide all" can only be hidden.
    expect(counts.count(HIDE_ALL, SuggestionStep.SHOWN)).toBe(false);
    expect(counts.report().suggestions.every((entry) => entry.shown + entry.opened + entry.hidden === 0)).toBe(true);
  });

  it("keep no user and no server", () => {
    counts.count("economy", SuggestionStep.SHOWN);
    const columns = db.prepare("PRAGMA table_info(suggestion_counts)").all().map((column) => column.name);
    expect(columns.sort()).toEqual(["day", "step", "suggestion", "total"]);
  });

  it("report only the days asked for, and forget old ones", () => {
    counts.count("economy", SuggestionStep.SHOWN);
    clock += 30 * DAY;
    counts.count("economy", SuggestionStep.SHOWN);
    expect(counts.report({ days: 30 }).suggestions.find(({ id }) => id === "economy").shown).toBe(1);
    expect(counts.report({ days: 31 }).suggestions.find(({ id }) => id === "economy").shown).toBe(2);
    clock += (SUGGESTION_COUNTS_KEPT_DAYS - 29) * DAY;
    expect(counts.prune()).toBe(1);
    expect(counts.report({ days: 1000 }).suggestions.find(({ id }) => id === "economy").shown).toBe(1);
  });

  it("have a stand-in that counts nothing", () => {
    expect(noSuggestionCounts.count("economy", SuggestionStep.SHOWN)).toBe(false);
    expect(noSuggestionCounts.report()).toEqual({ days: 30, suggestions: [], hiddenAll: 0 });
  });
});

describe("suggestions on the dashboard", () => {
  const URL_ORIGIN = "https://dash.example.com";
  const VIEWED = "900000000000000003";
  const config = {
    token: ["a".repeat(24), "b".repeat(6), "c".repeat(27)].join("."),
    clientId: "100000000000000001",
    clientSecret: "client-secret",
    url: URL_ORIGIN,
    port: 3080,
    sessionSecret: "x".repeat(40),
  };
  let db;
  let app;
  let discord;
  let guildSettings;

  const fakeDiscord = () => ({
    clientId: config.clientId,
    authorizeUrl: (state) => `https://discord.com/oauth2/authorize?state=${state}`,
    exchangeCode: vi.fn(async () => ({ accessToken: "token", expiresInSeconds: 604800 })),
    revokeToken: vi.fn(async () => {}),
    fetchUser: vi.fn(async () => ({ id: USER, username: "moe", global_name: "Moe", avatar: null })),
    fetchUserGuilds: vi.fn(async () => [{ id: GUILD, name: "Managed", icon: null, owner: false, permissions: String(1 << 5) }]),
    botGuildIds: vi.fn(async () => new Set([GUILD, VIEWED])),
    botGuildList: vi.fn(async () => [{ id: GUILD, name: "Managed", icon: null, memberCount: 200, onlineCount: 3, features: [] }]),
    botReach: vi.fn(async () => ({ servers: 2, members: 400 })),
    application: vi.fn(async () => ({ owner: { id: "300000000000000050" } })),
    guild: vi.fn(async (id) => ({ id, name: "A server", icon: null, owner_id: "300000000000000050", approximate_member_count: 200, roles: [{ id, name: "@everyone", permissions: "0", color: 0, position: 0, managed: false }, { id: MOD_ROLE, name: "Mods", permissions: "0", color: 0, position: 2, managed: false }] })),
    channels: vi.fn(async () => [{ id: CHANNEL, name: "general", type: ChannelType.GuildText, position: 0 }]),
    settleGuild: vi.fn(async () => {}),
    member: vi.fn(async () => null),
    botMember: vi.fn(async () => ({ roles: [] })),
    user: vi.fn(async () => null),
    postMessage: vi.fn(async () => ({})),
  });

  async function start(developerIds = []) {
    db = openDatabase();
    discord = fakeDiscord();
    guildSettings = new GuildSettings(db);
    app = await buildDashboard({ config: { ...config, developerIds }, db, discord, guildSettings, store: new CaseStore(db), logger: fakeLogger() });
  }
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
  const get = (cookies, url) => app.inject({ method: "GET", url, cookies });
  const send = (cookies, method, url, payload = {}) => app.inject({ method, url, cookies, payload, headers: { origin: URL_ORIGIN } });
  const stats = async (cookies, guildId = GUILD) => (await get(cookies, `/api/guilds/${guildId}/stats`)).json();
  const hide = (cookies, hidden) => send(cookies, "PUT", `/api/guilds/${GUILD}/settings`, { suggestionsHidden: hidden });
  const count = (cookies, body, guildId = GUILD) => send(cookies, "POST", `/api/guilds/${guildId}/suggestions/count`, body);
  const counted = () => new SuggestionCounts(db).report({ days: 1 });
  const row = (id) => counted().suggestions.find((entry) => entry.id === id);

  it("come with the Overview's numbers, with the reason for each", async () => {
    await start();
    await guildSettings.set(GUILD, Setting.MOD_ROLES, [MOD_ROLE]);
    const cookies = await login();
    expect((await stats(cookies)).suggestions).toEqual([
      { id: "templates", why: "setup", values: { done: 1, total: 8 } },
      { id: "applications", why: "team", values: {} },
    ]);
    // The server's own page doesn't carry them: only the Overview shows them.
    expect((await get(cookies, `/api/guilds/${GUILD}`)).json()).not.toHaveProperty("suggestions");
  });

  it("are hidden for the whole server, on the Activity page like any change, without counting as set up", async () => {
    await start();
    await guildSettings.set(GUILD, Setting.MOD_ROLES, [MOD_ROLE]);
    const growth = new ServerGrowthStore(db);
    growth.joined(GUILD);
    const cookies = await login();

    const saved = await hide(cookies, ["applications"]);
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings.suggestionsHidden).toEqual(["applications"]);
    // Still sent, so "Show hidden suggestions" can bring it back without a reload.
    expect((await stats(cookies)).suggestions.map(({ id }) => id)).toEqual(["templates", "applications"]);

    const { entries } = (await get(cookies, `/api/guilds/${GUILD}/activity`)).json();
    expect(entries).toHaveLength(1);
    expect(entries[0].lines.join("\n")).toContain("Hidden feature suggestions");
    expect(entries[0].lines.join("\n")).toContain("Applications");
    // Turning a suggestion down isn't setting the server up: the next real change is the first.
    expect(growth.setUp(GUILD)).toBe(true);

    expect(row("applications")).toMatchObject({ hidden: 1 });
    // Saving the same again hides nothing new.
    await hide(cookies, ["applications"]);
    expect(row("applications")).toMatchObject({ hidden: 1 });
    await hide(cookies, [HIDE_ALL]);
    expect(counted().hiddenAll).toBe(1);
    expect((await hide(cookies, [])).json().settings.suggestionsHidden).toBeUndefined();
    expect((await hide(cookies, ["teleport"])).statusCode).toBe(400);
  });

  it("still count a real change made with it as setting the server up", async () => {
    await start();
    const growth = new ServerGrowthStore(db);
    growth.joined(GUILD);
    const cookies = await login();
    await send(cookies, "PUT", `/api/guilds/${GUILD}/settings`, { suggestionsHidden: ["templates"], logsChannelId: CHANNEL });
    expect(growth.setUp(GUILD)).toBe(false);
  });

  it("count what was shown and opened, only for what this server is really suggested", async () => {
    await start();
    await guildSettings.set(GUILD, Setting.MOD_ROLES, [MOD_ROLE]);
    const cookies = await login();

    expect((await count(cookies, { step: "shown", ids: ["templates", "applications", "economy"] })).json()).toEqual({ ok: true });
    expect((await count(cookies, { step: "opened", ids: ["applications", "applications"] })).statusCode).toBe(200);
    expect(row("templates")).toEqual({ id: "templates", shown: 1, opened: 0, hidden: 0 });
    expect(row("applications")).toEqual({ id: "applications", shown: 1, opened: 1, hidden: 0 });
    // Economy doesn't fit this server (leveling is off), so it can't be counted from here.
    expect(row("economy")).toEqual({ id: "economy", shown: 0, opened: 0, hidden: 0 });
    // A count doesn't need Discord's latest word on the server.
    expect(discord.settleGuild).not.toHaveBeenCalled();

    for (const body of [{}, { step: "shown" }, { step: "shown", ids: [] }, { step: "shown", ids: ["teleport"] }, { step: "hidden", ids: ["templates"] }, { step: "shown", ids: ["templates", "applications", "economy", "appeals"] }, { step: "shown", ids: "templates" }]) {
      expect((await count(cookies, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect((await count({}, { step: "shown", ids: ["templates"] })).statusCode).toBe(401);
    expect((await count(cookies, { step: "shown", ids: ["templates"] }, VIEWED)).statusCode).toBe(403);
  });

  it("show a developer what a server is suggested, and let them change and count nothing", async () => {
    await start([USER]);
    const cookies = await login();
    expect((await stats(cookies, VIEWED)).suggestions).toEqual([{ id: "templates", why: "setup", values: { done: 0, total: 8 } }]);
    expect((await count(cookies, { step: "shown", ids: ["templates"] }, VIEWED)).statusCode).toBe(403);
    expect((await send(cookies, "PUT", `/api/guilds/${VIEWED}/settings`, { suggestionsHidden: ["templates"] })).statusCode).toBe(403);
    expect(row("templates")).toEqual({ id: "templates", shown: 0, opened: 0, hidden: 0 });
  });

  it("are on the Developer page as counts", async () => {
    await start([USER]);
    const cookies = await login();
    await count(cookies, { step: "shown", ids: ["templates"] });
    await hide(cookies, [HIDE_ALL]);
    const { suggestions } = (await get(cookies, "/api/dev/overview")).json();
    expect(suggestions.days).toBe(30);
    expect(suggestions.hiddenAll).toBe(1);
    expect(suggestions.suggestions.map(({ id }) => id)).toEqual(SUGGESTION_IDS);
    expect(suggestions.suggestions[0]).toEqual({ id: "templates", shown: 1, opened: 0, hidden: 0 });
  });
});

describe("the card on the Overview", () => {
  const page = dashboardSource();

  it("is only for people who manage the server, and waits for the welcome to be over", () => {
    expect(page).toContain("const suggested = manage && !justAdded ? featureSuggestions(data, stats.suggestions) : NO_SUGGESTIONS;");
    // A place in each person's own layout, next to the checkup.
    expect(page).toContain('{ id: "suggestions", element: suggested.card, span: 12, label: t("suggestTitle") },');
  });

  it("counts on the page only, and nothing for a developer's look", () => {
    const start = page.indexOf("function featureSuggestions(data, fitting)");
    const body = page.slice(start, page.indexOf("\n// Every feature with an on/off state", start));
    expect(body).toContain("const canAct = !data.devView;");
    expect(body).toContain("if (!canAct) {\n      return;\n    }");
    // Nothing about suggestions is kept in the browser.
    expect(body).not.toMatch(/\b(remember|recall|localStorage|sessionStorage|cookie)\b/);
  });

  it("reads each Not for us button out with the feature it is about", () => {
    // The button's own words first, so asking for it by what it shows works.
    expect(page).toContain('id: `${nameId}-hide`, "aria-labelledby": `${nameId}-hide ${nameId}`');
    expect(page).toContain('h("strong", { id: nameId }, name)');
  });

  it("says in every language that it is for managers and posts nothing in Discord", () => {
    expect(ENGLISH.suggestHelp).toContain("Only people who manage the server see this");
    expect(ENGLISH.suggestHelp).toContain("nothing is posted in Discord");
    for (const file of readdirSync(localeFolder)) {
      expect(locale(file.replace(".json", "")).suggestHelp, file).toContain("Discord");
    }
  });
});
