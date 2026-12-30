// Server templates: what they contain, what one would add to a server
// (serverTemplates/plan.js), what gets ticked (public/templateSelection.js)
// and making it (serverTemplates/apply.js). The routes are in
// serverTemplateRoutes.test.js.
import { readFileSync } from "node:fs";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { countItems, FEATURE_PAGE, outOfRoom, planItems, selectItems, suggestedItems, toggleItem } from "../src/dashboard/public/templateSelection.js";
import { ICONS } from "../src/dashboard/public/ui.js";
import { membersCanSee } from "../src/permissions/apiPermissions.js";
import { isModeratorRole } from "../src/permissions/moderatorPermissions.js";
import { isAbove } from "../src/permissions/roleRank.js";
import { limitFor, Plan } from "../src/dashboard/public/planLimits.js";
import { applyTemplate } from "../src/serverTemplates/apply.js";
import { channelOverwrites, settableBits } from "../src/serverTemplates/overwrites.js";
import { FEATURE_CHANNEL, FEATURE_PERMISSIONS, Note, plainName, planTemplate } from "../src/serverTemplates/plan.js";
import { Failure, MAX_FAILURES_IN_A_ROW } from "../src/serverTemplates/steps.js";
import { channelsOf, ChannelAccess, ChannelKind, Feature, MODERATOR_ROLE_PERMISSIONS, rulesText, SERVER_TEMPLATES, templateById } from "../src/serverTemplates/templates.js";
import { Setting } from "../src/settings/guildSettings.js";
import { checkCategories } from "../src/tickets/categories.js";
import { fakeLogger } from "./helpers/fakes.js";
import { pageSource } from "./helpers/pageSource.js";
import { BOT, BOT_ROLE, templateServer } from "./helpers/templateServer.js";

const each = SERVER_TEMPLATES.map((template) => [template.id, template]);
const ENGLISH = JSON.parse(readFileSync(new URL("../src/dashboard/public/locales/en.json", import.meta.url), "utf8"));
const bits = (...names) => names.reduce((all, name) => all | PermissionFlagsBits[name], 0n);

const planOf = (place, id, { settings = {}, remembered = {}, personBits } = {}) => planTemplate({ ...place.server(personBits), template: templateById(id), settings, remembered });
const feature = (plan, key) => plan.features.find((item) => item.key === key);
const channelItem = (plan, key) => plan.categories.flatMap((category) => category.channels).find((item) => item.key === key);
const roleItem = (plan, key) => plan.roles.find((item) => item.key === key);

// Applies a template and remembers what it made, the way the route does.
async function apply(place, id, { ticked, settings = {}, remembered = { channels: {}, roles: {} }, setUp, personBits, ...rest } = {}) {
  const template = templateById(id);
  const server = place.server(personBits);
  const plan = planTemplate({ ...server, template, settings, remembered });
  const chosen = ticked ? selectItems(plan, ticked(plan)) : suggestedItems(plan);
  const done = [];
  const contexts = {};
  const result = await applyTemplate({
    template,
    plan,
    chosen,
    server,
    discord: place.discord,
    setUp: Object.fromEntries(
      Object.values(Feature).map((key) => [
        key,
        async (context) => {
          contexts[key] = context;
          await setUp?.[key]?.(context);
          done.push(key);
        },
      ]),
    ),
    remember: async (kind, key, madeId) => {
      remembered[kind][key] = madeId;
    },
    reason: "a test",
    logger: fakeLogger(),
    ...rest,
  });
  return { result, plan, chosen, done, contexts, remembered };
}

describe("the templates", () => {
  it("cover gaming, creator, community and support", () => {
    expect(SERVER_TEMPLATES.map((template) => template.id)).toEqual(["gaming", "creator", "community", "support"]);
    expect(templateById("nope")).toBeUndefined();
  });

  it.each(each)("%s has names Discord takes as they are", (_id, template) => {
    const channels = channelsOf(template);
    expect(channels.length).toBeGreaterThan(8);
    for (const channel of channels) {
      expect(Object.values(ChannelKind)).toContain(channel.kind);
      expect(Object.values(ChannelAccess)).toContain(channel.access);
      expect(channel.name.length).toBeLessThanOrEqual(100);
      if (channel.kind !== ChannelKind.VOICE) {
        expect(channel.name).toMatch(/^[a-z]+(?:-[a-z]+)*$/);
        // People read what a channel is for at its top.
        expect(channel.topic, channel.key).toBeTruthy();
        expect(channel.topic.length).toBeLessThanOrEqual(1024);
      }
      expect((channel.tags ?? []).every((tag) => tag.name.length <= 20 && tag.emoji_name)).toBe(true);
    }
    for (const role of template.roles) {
      expect(role.color === null || /^#[0-9a-f]{6}$/.test(role.color), role.key).toBe(true);
    }
  });

  it.each(each)("%s never means two things by one name", (_id, template) => {
    const unique = (names) => expect(new Set(names).size, names.join()).toBe(names.length);
    unique(channelsOf(template).map((channel) => channel.key));
    unique(template.roles.map((role) => role.key));
    unique(template.categories.map((category) => category.key));
    // An existing channel or role can then only ever stand for one of them.
    const namesOf = (specs) => specs.flatMap((spec) => [...new Set([spec.name, ...(spec.aliases ?? [])].map(plainName))]);
    unique(namesOf(channelsOf(template).filter((channel) => channel.kind === ChannelKind.VOICE)));
    unique(namesOf(channelsOf(template).filter((channel) => channel.kind !== ChannelKind.VOICE)));
    unique(namesOf(template.categories));
    unique(namesOf(template.roles));
  });

  it.each(each)("%s has everything its features need", (_id, template) => {
    const channels = new Map(channelsOf(template).map((channel) => [channel.key, channel]));
    for (const key of template.features) {
      expect(Object.values(Feature)).toContain(key);
      expect(FEATURE_PERMISSIONS[key], key).toBeDefined();
      if (FEATURE_CHANNEL[key]) {
        const channel = channels.get(FEATURE_CHANNEL[key]);
        expect(channel, key).toBeDefined();
        // The rules channel is worth having without the starter rules.
        expect(channel.feature ?? null).toBe(key === Feature.RULES ? null : key);
      }
    }
    for (const spec of [...channels.values(), ...template.roles]) {
      expect(!spec.feature || template.features.includes(spec.feature), spec.key).toBe(true);
    }
    expect(template.roles.filter((role) => role.moderator)).toHaveLength(1);
    expect(template.roles.filter((role) => role.feature === Feature.ROLE_PANEL).every((role) => role.emoji)).toBe(true);
    // The team has a place of its own, with the logs in it.
    const staff = template.categories.find((category) => category.access === ChannelAccess.STAFF);
    expect(staff.channels.every((channel) => [ChannelAccess.STAFF, ChannelAccess.LOG].includes(channel.access))).toBe(true);
    expect(staff.channels.map((channel) => channel.key)).toContain("logs");
  });

  it.each(each)("%s stays inside the free plan", (_id, template) => {
    const types = checkCategories(template.tickets, { isRole: () => true });
    expect(types).toHaveLength(template.tickets.length);
    expect(types.length).toBeLessThanOrEqual(limitFor(Plan.FREE, "ticketCategories"));
    expect(template.roles.filter((role) => role.level).length).toBeLessThanOrEqual(limitFor(Plan.FREE, "levelRewards"));
  });

  it.each(each)("%s has starter rules that fit one embed", (_id, template) => {
    const text = rulesText(template);
    expect(text).toMatch(/^1\. \*\*/);
    expect(text.length).toBeLessThan(4096);
    expect(text).not.toMatch(/—|undefined/);
  });

  it("have words and looks on the page", () => {
    const tones = ["blue", "pink", "red", "amber", "green", "purple", "cyan", "gray"];
    for (const template of SERVER_TEMPLATES) {
      expect(ENGLISH[`templateName_${template.id}`]).toBe(template.name);
      expect(ENGLISH[`templateAbout_${template.id}`]).toBeTruthy();
      expect(ICONS[template.icon], template.icon).toBeTruthy();
      expect(tones).toContain(template.tone);
    }
    for (const key of Object.values(Feature)) {
      expect(ENGLISH[`templateFeatureAbout_${key}`], key).toBeTruthy();
      expect(ENGLISH[`templateFeature_${key}`] ?? ENGLISH[`page_${FEATURE_PAGE[key]}`], key).toBeTruthy();
    }
    for (const reason of Object.values(Failure)) {
      expect(ENGLISH[`templateFail_${reason}`], reason).toBeTruthy();
    }
    for (const kind of Object.values(ChannelKind)) {
      expect(ENGLISH[`templateKind_${kind}`], kind).toBeTruthy();
    }
    for (const limited of ["channels", "categories", "roles"]) {
      expect(ENGLISH[`templateFull_${limited}`], limited).toBeTruthy();
    }
  });

  it("have a page in the menu, for people who manage the server", () => {
    const source = pageSource();
    expect(source).toMatch(/\{ id: "templates", [^}]*manage: true/);
    expect(source).toMatch(/templates: showTemplates/);
    // Why something starts unticked is always said.
    const notes = source.slice(source.indexOf("const featureNote = "), source.indexOf("const featureRow = "));
    for (const note of Object.values(Note)) {
      expect(notes, note).toMatch(new RegExp(`\\b${note}: `));
    }
    // The page ticks with the same rules the server makes things by.
    expect(source).toMatch(/import \{[^}]*toggleItem[^}]*\} from "\.\/templateSelection\.js"/);
  });
});

describe("what a template would add", () => {
  it.each(each)("%s suggests everything on a new server, next to what Discord made", (id, template) => {
    const plan = planOf(templateServer(), id);
    expect(plan.missing).toEqual([]);
    expect(plan.features.map((item) => [item.key, item.status, item.suggested])).toEqual(template.features.map((key) => [key, "new", true]));
    // The #general Discord makes is the template's own.
    expect(channelItem(plan, "general")).toMatchObject({ name: "general", status: "kept" });
    const chosen = suggestedItems(plan);
    expect(planItems(plan).filter((item) => item.status === "new").every((item) => chosen.has(item.id))).toBe(true);
    expect(countItems(plan, chosen).channels).toBe(channelsOf(template).length - planItems(plan).filter((item) => item.id.startsWith("channel:") && item.status === "kept").length);
    expect(outOfRoom(plan, chosen)).toBeNull();
  });

  it("knows a channel by another spelling, and by Discord's name for it in other languages", () => {
    expect(plainName("💬・General-Chat")).toBe("generalchat");
    expect(plainName("𝗴𝗲𝗻𝗲𝗿𝗮𝗹 𝗰𝗵𝗮𝘁")).toBe("generalchat");
    expect(plainName(null)).toBe("");
    const place = templateServer({ bare: true, channels: [{ id: "700000000000000001", name: "💬・allgemein" }, { id: "700000000000000002", name: "Textkanäle", type: ChannelType.GuildCategory }] });
    const plan = planOf(place, "community");
    expect(channelItem(plan, "general")).toMatchObject({ existingId: "700000000000000001", status: "kept" });
    expect(plan.categories.find((category) => category.key === "community")).toMatchObject({ existingId: "700000000000000002", status: "kept", name: "Textkanäle" });
  });

  it("makes no second channel when one does two jobs, and lists it once", () => {
    const secret = [{ id: "900000000000000001", type: 0, allow: "0", deny: String(bits("ViewChannel")) }, { id: BOT, type: 1, allow: String(bits("ViewChannel")), deny: "0" }];
    const place = templateServer({
      bare: true,
      features: ["COMMUNITY"],
      channels: [
        { id: "700000000000000001", name: "general" },
        { id: "700000000000000002", name: "read-first" },
        { id: "700000000000000003", name: "staff-chat", permission_overwrites: secret },
        { id: "700000000000000004", name: "party" },
      ],
    });
    place.state.guild.rules_channel_id = "700000000000000002";
    const settings = {
      [Setting.WELCOME_CHANNEL]: "700000000000000001",
      [Setting.LOGS_CHANNEL]: "700000000000000003",
      // Two jobs, and a name that says neither.
      [Setting.STARBOARD]: { channelId: "700000000000000004" },
      [Setting.BIRTHDAYS]: { channelId: "700000000000000004" },
    };
    const plan = planOf(place, "community", { settings });
    const kept = plan.categories.flatMap((category) => category.channels).filter((channel) => channel.status === "kept");
    expect(kept.map((channel) => [channel.key, channel.name])).toEqual([
      ["rules", "read-first"],
      ["general", "general"],
      ["highlights", "party"],
      ["staffChat", "staff-chat"],
    ]);
    // Nor is anything made in their place.
    const made = planItems(plan).filter((item) => item.status === "new").map((item) => item.id);
    expect(["channel:welcome", "channel:general", "channel:birthdays", "channel:logs", "channel:staffChat"].filter((id) => made.includes(id))).toEqual([]);
  });

  it("only makes announcement channels and forums on a Community server", () => {
    const plain = planOf(templateServer(), "support");
    expect(channelItem(plain, "announcements")).toMatchObject({ kind: "text", wants: "announcement" });
    expect(channelItem(plain, "requests")).toMatchObject({ kind: "text", wants: "forum" });
    expect(channelItem(plain, "faq").wants).toBeNull();
    const community = planOf(templateServer({ features: ["COMMUNITY"] }), "support");
    expect(channelItem(community, "announcements")).toMatchObject({ kind: "announcement", wants: null });
    expect(channelItem(community, "requests")).toMatchObject({ kind: "forum", wants: null });
  });

  it("leaves picking roles to Discord's Onboarding on a Community server", () => {
    const plan = planOf(templateServer({ features: ["COMMUNITY"] }), "gaming");
    expect(feature(plan, "rolePanel")).toMatchObject({ status: "new", suggested: false, note: "onboarding" });
    const chosen = suggestedItems(plan);
    // What only exists for the panel stays out with it.
    expect(["channel:roles", "role:newsPings", "feature:rolePanel"].some((id) => chosen.has(id))).toBe(false);
    expect(chosen.has("feature:leveling")).toBe(true);
  });

  it("offers a feature in a channel that was there before, without ticking it", () => {
    const place = templateServer({ channels: [{ id: "700000000000000001", name: "welcome" }] });
    const plan = planOf(place, "gaming");
    expect(feature(plan, "welcome")).toMatchObject({ status: "new", suggested: false, note: "existingChannel", channel: "welcome" });
    expect(suggestedItems(plan).has("feature:welcome")).toBe(false);
    // Unless a template made it: then nothing else posts there.
    const again = planOf(place, "gaming", { remembered: { channels: { welcome: "700000000000000001" }, roles: {} } });
    expect(feature(again, "welcome")).toMatchObject({ suggested: true, note: null });
  });

  it("leaves a feature that is set up alone, on or off, and makes nothing for it", () => {
    const place = templateServer();
    const settings = {
      [Setting.LEVELING]: { enabled: false },
      [Setting.STARBOARD]: { channelId: "700000000000000001", threshold: 5, emoji: "🔥" },
      [Setting.TICKET_CATEGORIES]: [{ id: "help", label: "Help" }],
      [Setting.PERMISSION_PRESET]: "admins",
    };
    const plan = planOf(place, "gaming", { settings });
    for (const key of ["leveling", "starboard", "tickets", "moderators"]) {
      expect(feature(plan, key).status, key).toBe("kept");
    }
    expect(["veteran", "regular", "moderator"].map((key) => roleItem(plan, key))).toEqual([undefined, undefined, undefined]);
    expect(["highlights", "tickets"].map((key) => channelItem(plan, key))).toEqual([undefined, undefined]);
    expect(feature(plan, "logs").status).toBe("new");
  });

  it("only takes over a log channel or a staff category members can't see", () => {
    const secret = [{ id: "900000000000000001", type: 0, allow: "0", deny: String(bits("ViewChannel")) }];
    const channels = (overwrites) => [
      { id: "700000000000000001", name: "Staff", type: ChannelType.GuildCategory, permission_overwrites: overwrites },
      { id: "700000000000000002", name: "mod-logs", parent_id: "700000000000000001", permission_overwrites: overwrites },
    ];
    const open = planOf(templateServer({ channels: channels([]) }), "gaming");
    expect(open.categories.find((category) => category.key === "staff").status).toBe("new");
    expect(channelItem(open, "logs")).toMatchObject({ status: "new", name: "rabble-logs" });
    // Hidden from members, but Rabble can see it.
    const bot = { id: BOT, type: 1, allow: String(bits("ViewChannel")), deny: "0" };
    const closed = planOf(templateServer({ channels: channels([...secret, bot]) }), "gaming");
    expect(closed.categories.find((category) => category.key === "staff")).toMatchObject({ status: "kept", existingId: "700000000000000001" });
    expect(channelItem(closed, "logs")).toMatchObject({ status: "kept", existingId: "700000000000000002" });
    // A category Rabble can't see is one it can't put anything in.
    const blind = planOf(templateServer({ channels: channels(secret) }), "gaming");
    expect(blind.categories.find((category) => category.key === "staff").status).toBe("new");
  });

  it("knows a role that sees a hidden channel is a member unless it moderates", () => {
    const guildId = "1";
    const channel = { permission_overwrites: [{ id: guildId, type: 0, allow: "0", deny: "1024" }, { id: "2", type: 0, allow: "1024", deny: "0" }] };
    const everyone = { id: guildId, permissions: "1024" };
    expect(membersCanSee({}, { guildId, roles: [everyone] })).toBe(true);
    expect(membersCanSee(channel, { guildId, roles: [everyone, { id: "2", permissions: "0" }] })).toBe(true);
    expect(membersCanSee(channel, { guildId, roles: [everyone, { id: "2", permissions: String(bits("BanMembers")) }] })).toBe(false);
    expect(membersCanSee(channel, { guildId, roles: [everyone, { id: "2", permissions: "0" }], staffRoleIds: ["2"] })).toBe(false);
  });

  it("never hands out, or puts in charge, a role that only shares a name", () => {
    const place = templateServer({
      roles: [
        { id: "710000000000000001", name: "Regular" },
        { id: "710000000000000002", name: "News" },
        { id: "710000000000000003", name: "Mods" },
      ],
    });
    const plan = planOf(place, "gaming");
    expect(roleItem(plan, "regular")).toMatchObject({ status: "kept", ours: false });
    expect(feature(plan, "leveling").detail.map((entry) => entry.role)).toEqual(["Veteran"]);
    expect(feature(plan, "rolePanel").detail.map((entry) => entry.role)).toEqual(["Event pings", "LFG pings"]);
    // "Mods" can't ban anyone today, so that takes a tick; one that can doesn't.
    expect(feature(plan, "moderators")).toMatchObject({ suggested: false, note: "existingRole", detail: "Mods" });
    place.role("Mods").permissions = String(bits("BanMembers"));
    expect(feature(planOf(place, "gaming"), "moderators")).toMatchObject({ suggested: true, note: null });
  });

  it("counts the server's own moderators as the Moderator role", () => {
    const place = templateServer({ roles: [{ id: "710000000000000001", name: "The Watch" }] });
    const plan = planOf(place, "community", { settings: { [Setting.MOD_ROLES]: ["710000000000000001"] } });
    expect(roleItem(plan, "moderator")).toMatchObject({ status: "kept", name: "The Watch" });
    expect(feature(plan, "moderators").status).toBe("kept");
  });

  it("gives the Moderator role nothing Rabble or the person adding it lacks", () => {
    const invited = planOf(templateServer(), "gaming");
    expect(roleItem(invited, "moderator").permissions).toEqual([...MODERATOR_ROLE_PERMISSIONS]);
    const person = planOf(templateServer(), "gaming", { personBits: bits("ManageGuild", "KickMembers", "ManageMessages") });
    expect(roleItem(person, "moderator").permissions).toEqual(["KickMembers", "ManageMessages"]);
    // Nobody Discord knows in the server gets nothing.
    expect(roleItem(planOf(templateServer(), "gaming", { personBits: 0n }), "moderator").permissions).toEqual([]);
    const weakBot = planOf(templateServer({ botPermissions: String(bits("ViewChannel", "ManageChannels", "ManageRoles", "SendMessages", "EmbedLinks", "BanMembers")) }), "gaming");
    expect(roleItem(weakBot, "moderator").permissions).toEqual(["BanMembers"]);
  });

  it("says which permissions Rabble lacks, for all of it or one feature", () => {
    const none = planOf(templateServer({ botPermissions: String(bits("ViewChannel", "SendMessages")) }), "gaming");
    expect(none.missing).toEqual(["ManageChannels", "ManageRoles"]);
    const noThreads = planOf(templateServer({ botPermissions: String(bits("ViewChannel", "ManageChannels", "ManageRoles", "SendMessages", "EmbedLinks", "AttachFiles", "ReadMessageHistory")) }), "gaming");
    expect(noThreads.missing).toEqual([]);
    expect(feature(noThreads, "automod")).toMatchObject({ status: "blocked", suggested: false, reason: { missing: ["ManageMessages", "ModerateMembers"], channel: null } });
    expect(feature(noThreads, "tickets").status).toBe("blocked");
    // Its channel goes with it.
    expect(channelItem(noThreads, "tickets")).toBeUndefined();
  });

  it("says which channel Rabble can't work in", () => {
    const place = templateServer({ channels: [{ id: "700000000000000001", name: "highlights", permission_overwrites: [{ id: "900000000000000001", type: 0, allow: "0", deny: String(bits("SendMessages")) }] }] });
    expect(feature(planOf(place, "gaming"), "starboard")).toMatchObject({ status: "blocked", reason: { missing: ["SendMessages"], channel: "highlights" } });
  });

  it("writes rules only where a template made the channel and nobody posted", () => {
    const place = templateServer({ channels: [{ id: "700000000000000001", name: "rules", last_message_id: null }] });
    expect(feature(planOf(place, "gaming"), "rules").status).toBe("kept");
    const remembered = { channels: { rules: "700000000000000001" }, roles: {} };
    expect(feature(planOf(place, "gaming", { remembered }), "rules")).toMatchObject({ status: "new", suggested: true });
    place.channel("rules").last_message_id = "800000000000000001";
    expect(feature(planOf(place, "gaming", { remembered }), "rules").status).toBe("kept");
  });

  it("notices when a server has no room", () => {
    const full = templateServer({ channels: Array.from({ length: 480 }, (_, index) => ({ id: String(720000000000000000n + BigInt(index)), name: `room-${index}` })) });
    const plan = planOf(full, "gaming");
    const chosen = suggestedItems(plan);
    expect(plan.room.channels).toBe(16);
    expect(outOfRoom(plan, chosen)).toBe("channels");
    expect(outOfRoom(plan, new Set(["channel:memes"]))).toBeNull();
    const roles = templateServer({ roles: Array.from({ length: 245 }, (_, index) => ({ id: String(730000000000000000n + BigInt(index)), name: `role ${index}` })) });
    expect(outOfRoom(planOf(roles, "gaming"), suggestedItems(planOf(roles, "gaming")))).toBe("roles");
  });
});

describe("what gets ticked", () => {
  const plan = planOf(templateServer(), "gaming");
  const all = suggestedItems(plan);

  it("ignores items that don't exist or are there already", () => {
    expect([...selectItems(plan, ["channel:general", "channel:nope", "role:toString", "channel:memes"])]).toEqual(["channel:memes"]);
    expect(selectItems(plan, []).size).toBe(0);
  });

  it("drops a feature with its channel, and what was only there for it", () => {
    const chosen = toggleItem(plan, all, "channel:roles", false);
    expect(["feature:rolePanel", "role:newsPings", "role:eventPings", "role:groupPings"].some((id) => chosen.has(id))).toBe(false);
    expect(chosen.has("feature:tickets")).toBe(true);
    // The rules channel is worth having without the rules, but not the other way round.
    expect(toggleItem(plan, all, "feature:rules", false).has("channel:rules")).toBe(true);
    expect(toggleItem(plan, all, "channel:rules", false).has("feature:rules")).toBe(false);
  });

  it("keeps a feature that only lost one of its roles", () => {
    const one = toggleItem(plan, all, "role:newsPings", false);
    expect(one.has("feature:rolePanel")).toBe(true);
    const none = ["role:eventPings", "role:groupPings"].reduce((chosen, id) => toggleItem(plan, chosen, id, false), one);
    expect(none.has("feature:rolePanel")).toBe(false);
    expect(none.has("channel:roles")).toBe(false);
    // Levels work without a reward too.
    expect(["role:regular", "role:veteran"].reduce((chosen, id) => toggleItem(plan, chosen, id, false), all).has("feature:leveling")).toBe(true);
  });

  it("brings along what a ticked feature or channel needs", () => {
    expect([...toggleItem(plan, new Set(), "feature:rolePanel", true)].sort()).toEqual(["channel:roles", "feature:rolePanel", "role:eventPings", "role:groupPings", "role:newsPings"]);
    expect([...toggleItem(plan, new Set(), "channel:highlights", true)].sort()).toEqual(["channel:highlights", "feature:starboard"]);
    expect([...toggleItem(plan, new Set(), "role:moderator", true)].sort()).toEqual(["feature:moderators", "role:moderator"]);
  });

  it("counts new categories only when something goes in them", () => {
    expect(countItems(plan, all)).toMatchObject({ categories: 3, roles: 6, features: 10 });
    expect(countItems(plan, new Set(["channel:staffChat"]))).toEqual({ channels: 1, categories: 1, roles: 0, features: 0 });
    // Discord counts a category as a channel.
    expect(outOfRoom({ ...plan, room: { channels: 1, categories: 5, roles: 5 } }, new Set(["channel:staffChat"]))).toBe("channels");
  });
});

describe("the permissions of new channels", () => {
  const guildId = "900000000000000001";
  const base = { guildId, botId: BOT, botBits: bits("ViewChannel", "SendMessages", "ReadMessageHistory", "ManageChannels", "ManageRoles", "CreatePublicThreads", "CreatePrivateThreads"), staffRoleIds: ["5"] };
  const find = (list, id) => list.find((entry) => entry.id === id);

  it("leaves an open channel to its category", () => {
    expect(channelOverwrites({ ...base, access: ChannelAccess.OPEN })).toBeUndefined();
  });

  it("lets everyone read and only the team write", () => {
    const list = channelOverwrites({ ...base, access: ChannelAccess.READ });
    expect(find(list, guildId)).toEqual({ id: guildId, type: 0, allow: "0", deny: String(bits("SendMessages", "CreatePublicThreads", "CreatePrivateThreads")) });
    expect(find(list, "5")).toEqual({ id: "5", type: 0, allow: String(bits("SendMessages")), deny: "0" });
    expect(BigInt(find(list, BOT).allow) & bits("ViewChannel", "SendMessages")).toBe(bits("ViewChannel", "SendMessages"));
  });

  it("hides the team's channels, and keeps the team from writing in the logs", () => {
    const staff = channelOverwrites({ ...base, access: ChannelAccess.STAFF });
    expect(find(staff, guildId).deny).toBe(String(bits("ViewChannel")));
    expect(find(staff, "5").allow).toBe(String(bits("ViewChannel", "SendMessages", "ReadMessageHistory")));
    const log = channelOverwrites({ ...base, access: ChannelAccess.LOG });
    expect(find(log, guildId).deny).toBe(String(bits("ViewChannel", "SendMessages")));
    expect(find(log, "5").allow).toBe(String(bits("ViewChannel", "ReadMessageHistory")));
  });

  it("keeps what the category hides hidden, without letting its roles write", () => {
    const parent = { permission_overwrites: [{ id: guildId, type: 0, allow: "0", deny: String(bits("ViewChannel")) }, { id: "7", type: 0, allow: String(bits("ViewChannel", "SendMessages")), deny: "0" }] };
    const list = channelOverwrites({ ...base, access: ChannelAccess.READ, parent });
    expect(BigInt(find(list, guildId).deny) & bits("ViewChannel")).toBe(bits("ViewChannel"));
    expect(find(list, "7").allow).toBe(String(bits("ViewChannel")));
    // The members of an open category don't come along into the team's channels.
    expect(find(channelOverwrites({ ...base, access: ChannelAccess.STAFF, parent }), "7")).toBeUndefined();
    expect(find(channelOverwrites({ ...base, access: ChannelAccess.STAFF, parent, parentIsPrivate: true }), "7")).toBeDefined();
  });

  it("never touches a permission the bot may not set", () => {
    expect(settableBits(bits("ViewChannel", "ManageRoles"))).toBe(bits("ViewChannel"));
    expect(settableBits(bits("Administrator")) & bits("ManageRoles")).toBe(bits("ManageRoles"));
    const parent = { permission_overwrites: [{ id: "7", type: 0, allow: String(bits("ManageRoles", "ManageWebhooks", "ViewChannel")), deny: "0" }] };
    const list = channelOverwrites({ ...base, access: ChannelAccess.READ, parent });
    expect(list.every((entry) => ((BigInt(entry.allow) | BigInt(entry.deny)) & ~settableBits(base.botBits)) === 0n)).toBe(true);
  });
});

describe("adding a template", () => {
  it.each(each)("%s goes on a new server with the permissions Rabble is invited with", async (id, template) => {
    for (const features of [[], ["COMMUNITY"]]) {
      const place = templateServer({ features });
      const { result, plan, chosen, done } = await apply(place, id, { ticked: (all) => planItems(all).map((item) => item.id) });
      expect(result.failed).toEqual([]);
      expect(result.stopped).toBe(false);
      expect(done).toEqual(template.features);
      expect(result.features).toEqual(template.features);
      const counts = countItems(plan, chosen);
      expect(result.made).toEqual({ channels: counts.channels, categories: counts.categories, roles: counts.roles });
      expect(result.added).toHaveLength(counts.channels + counts.roles);
      expect(place.channel("announcements").type).toBe(features.length > 0 ? ChannelType.GuildAnnouncement : ChannelType.GuildText);

      // Members read the rules, the team's channels stay out of sight, and
      // Rabble can post in every channel it made.
      expect(place.can([], "rules", "ViewChannel")).toBe(true);
      expect(place.can([], "rules", "SendMessages")).toBe(false);
      expect(place.can([], "general", "SendMessages")).toBe(true);
      expect(place.can([], "staff-chat", "ViewChannel")).toBe(false);
      expect(place.can([], "rabble-logs", "ViewChannel")).toBe(false);
      const moderator = place.role("Moderator").id;
      expect(place.can([moderator], "rules", "SendMessages")).toBe(true);
      expect(place.can([moderator], "staff-chat", "SendMessages")).toBe(true);
      expect(place.can([moderator], "rabble-logs", "ViewChannel")).toBe(true);
      expect(place.can([moderator], "rabble-logs", "SendMessages")).toBe(false);
      for (const channel of channelsOf(template).filter((spec) => spec.kind !== ChannelKind.VOICE)) {
        expect(place.botCan(channel.name, "SendMessages"), channel.name).toBe(true);
      }
    }
  });

  it.each(each)("%s finds everything it made the second time", async (id) => {
    const place = templateServer();
    const { remembered } = await apply(place, id);
    const channels = place.state.channels.length;
    const roles = place.state.guild.roles.length;
    // Even under other names.
    place.channel("rules").name = "read-me-first";
    place.role("Moderator").name = "Guardian";
    const plan = planOf(place, id, { remembered });
    expect(planItems(plan).filter((item) => !item.id.startsWith("feature:") && item.status === "new")).toEqual([]);
    expect(channelItem(plan, "rules")).toMatchObject({ name: "read-me-first", ours: true });
    expect(roleItem(plan, "moderator")).toMatchObject({ name: "Guardian", ours: true });
    const again = await apply(place, id, { remembered });
    expect(again.result.made).toEqual({ channels: 0, categories: 0, roles: 0 });
    expect([place.state.channels.length, place.state.guild.roles.length]).toEqual([channels, roles]);
  });

  it("lists roles and channels in the template's order", async () => {
    const place = templateServer({ bare: true, roles: [{ id: "710000000000000001", name: "Boss" }] });
    await apply(place, "gaming");
    const order = [...place.state.guild.roles].sort((a, b) => b.position - a.position).map((role) => role.name);
    expect(order).toEqual(["Rabble", "Boss", "Moderator", "Veteran", "Regular", "News pings", "Event pings", "LFG pings", "@everyone"]);
    const categories = place.state.channels.filter((channel) => channel.type === ChannelType.GuildCategory).map((channel) => channel.name);
    expect(categories).toEqual(["INFORMATION", "COMMUNITY", "GAMES", "VOICE", "STAFF"]);
  });

  it("gives members' roles no permissions, and the Moderator role only its own", async () => {
    const place = templateServer();
    await apply(place, "gaming");
    for (const name of ["Veteran", "Regular", "News pings", "Event pings", "LFG pings"]) {
      expect(place.role(name).permissions, name).toBe("0");
      expect(isModeratorRole(place.role(name)), name).toBe(false);
    }
    expect(BigInt(place.role("Moderator").permissions)).toBe(bits(...MODERATOR_ROLE_PERMISSIONS));
    expect(place.role("LFG pings").mentionable).toBe(true);
    expect(place.role("News pings").mentionable).toBe(false);
  });

  it("only makes what was ticked", async () => {
    const place = templateServer();
    const { result, done } = await apply(place, "gaming", { ticked: () => ["channel:memes", "channel:staffChat", "feature:automod", "channel:tickets"] });
    // The ticket channel is only there for tickets, which weren't ticked.
    expect(result.made).toEqual({ channels: 2, categories: 1, roles: 0 });
    expect(done).toEqual(["automod"]);
    expect(place.channel("open-a-ticket")).toBeUndefined();
    // No moderators yet, so only administrators see the team's channel.
    expect(place.can([], "staff-chat", "ViewChannel")).toBe(false);
  });

  it("tells features which channels and roles are theirs", async () => {
    const place = templateServer({ roles: [{ id: "710000000000000001", name: "Regular" }], channels: [{ id: "700000000000000001", name: "highlights" }] });
    const { contexts } = await apply(place, "gaming", { ticked: (plan) => planItems(plan).map((item) => item.id) });
    const { channelId, ownChannelId, roleId, ownRoleId, staffRoleIds } = contexts.leveling;
    expect(channelId("highlights")).toBe("700000000000000001");
    expect(ownChannelId("highlights")).toBeNull();
    expect(roleId("regular")).toBe("710000000000000001");
    expect(ownRoleId("regular")).toBeNull();
    expect(ownRoleId("veteran")).toBe(place.role("Veteran").id);
    expect(channelId("nope")).toBeNull();
    expect(staffRoleIds).toEqual([place.role("Moderator").id]);
  });

  it("lets the server's own moderators into the team's channels", async () => {
    const watch = "710000000000000001";
    const place = templateServer({ roles: [{ id: watch, name: "The Watch" }, { id: "710000000000000002", name: "Support Team" }] });
    const { result } = await apply(place, "support", { settings: { [Setting.MOD_ROLES]: [watch] }, staffRoleIds: [watch] });
    expect(result.failed).toEqual([]);
    expect(place.role("Moderator")).toBeUndefined();
    expect(place.can([watch], "staff-chat", "SendMessages")).toBe(true);
    // A role that was called Support Team before doesn't get in by its name.
    expect(place.can(["710000000000000002"], "staff-chat", "ViewChannel")).toBe(false);
  });

  it("goes on when one thing fails, and says what came with it", async () => {
    const place = templateServer();
    const create = place.discord.createChannel.getMockImplementation();
    place.discord.createChannel.mockImplementation(async (guildId, body) => {
      if (body.name === "roles") {
        throw Object.assign(new Error("nope"), { status: 400, code: 50035 });
      }
      return create(guildId, body);
    });
    const { result } = await apply(place, "gaming");
    expect(result.failed).toEqual([
      { id: "channel:roles", name: "roles", reason: Failure.REFUSED },
      { id: "feature:rolePanel", name: null, reason: Failure.NEEDS },
    ]);
    expect(result.features).toContain("tickets");
    expect(place.channel("memes")).toBeDefined();
  });

  it("makes no loose channels when their category fails", async () => {
    const place = templateServer();
    const create = place.discord.createChannel.getMockImplementation();
    place.discord.createChannel.mockImplementation(async (guildId, body) => {
      if (body.name === "INFORMATION") {
        throw Object.assign(new Error("full"), { status: 400, code: 30030 });
      }
      return create(guildId, body);
    });
    const { result } = await apply(place, "gaming");
    // Discord said no more categories fit, so it isn't asked for the others.
    expect(result.failed.filter((item) => item.reason === Failure.FULL).map((item) => item.name)).toEqual(["INFORMATION", "GAMES", "STAFF"]);
    expect(place.state.channels.every((channel) => channel.parent_id || channel.type === ChannelType.GuildCategory)).toBe(true);
    expect(place.channel("memes")).toBeDefined();
    // Features without a channel still go on.
    expect(result.features).toEqual(expect.arrayContaining(["moderators", "automod", "leveling", "starboard", "tempVoice"]));
    expect(result.features).not.toContain("welcome");
  });

  it("gives up after a few failures in a row, but still tries the features that need no channel", async () => {
    const place = templateServer();
    place.discord.createChannel.mockImplementation(async () => {
      throw Object.assign(new Error("no"), { status: 403, code: 50013 });
    });
    const { result } = await apply(place, "gaming");
    expect(place.discord.createChannel).toHaveBeenCalledTimes(MAX_FAILURES_IN_A_ROW);
    expect(result.stopped).toBe(true);
    expect(result.failed.filter((item) => item.reason === Failure.STOPPED).length).toBeGreaterThan(5);
    expect(result.features).toEqual(["moderators", "automod", "leveling"]);
  });

  it("falls back to a text channel when Discord takes no forum after all", async () => {
    const place = templateServer({ features: ["COMMUNITY"] });
    const create = place.discord.createChannel.getMockImplementation();
    place.discord.createChannel.mockImplementation(async (guildId, body) => {
      if (body.type === ChannelType.GuildForum) {
        throw Object.assign(new Error("type"), { status: 400, code: 50024 });
      }
      return create(guildId, body);
    });
    const { result } = await apply(place, "support");
    expect(result.failed).toEqual([]);
    expect(place.channel("feature-requests")).toMatchObject({ type: ChannelType.GuildText });
    expect(place.channel("feature-requests").available_tags).toBeUndefined();
  });

  it("stops when the dashboard closes, and finishes the next time", async () => {
    const place = templateServer();
    let steps = 0;
    const first = await apply(place, "community", { shouldStop: () => (steps += 1) > 12 });
    expect(first.result.stopped).toBe(true);
    expect(first.result.failed.every((item) => item.reason === Failure.STOPPED)).toBe(true);
    const second = await apply(place, "community", { remembered: first.remembered });
    expect(second.result.failed).toEqual([]);
    for (const channel of channelsOf(templateById("community"))) {
      const same = place.state.channels.filter((entry) => entry.name === channel.name);
      expect(same.length, channel.name).toBeLessThanOrEqual(1);
    }
    expect(place.state.guild.roles.map((role) => role.name).filter((name) => name === "Moderator")).toHaveLength(1);
  });

  it("reports each step and survives a save that fails", async () => {
    const place = templateServer();
    const seen = [];
    const logger = fakeLogger();
    const { result } = await apply(place, "support", { onStep: (step) => seen.push(step), remember: vi.fn(async () => Promise.reject(new Error("disk"))), logger });
    expect(result.failed).toEqual([]);
    expect(seen[0]).toMatchObject({ done: 0, id: "role:moderator", name: "Moderator" });
    expect(seen.map((step) => step.done)).toEqual(seen.map((_step, index) => index));
    expect(seen.at(-1)).toMatchObject({ done: seen.at(-1).total, id: null });
    expect(logger.warn).toHaveBeenCalled();
  });
});

describe("Rabble's role", () => {
  it("stays above everything a template makes", async () => {
    const place = templateServer();
    await apply(place, "gaming");
    const rabble = place.state.guild.roles.find((role) => role.id === BOT_ROLE);
    // New roles share Rabble's position on a new server: the older role is on top.
    expect(place.state.guild.roles.filter((role) => role.id !== BOT_ROLE).every((role) => isAbove(rabble, role))).toBe(true);
  });
});
