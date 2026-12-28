import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApplicationStore, KEEP_DECIDED_DAYS } from "../src/applications/applicationStore.js";
import { ApplicationStatus, checkFormInput, decideId, denyFormId, formId, InvalidForm, openId, parseId, reviewMessage, voteId } from "../src/applications/applications.js";
import { createApplyCommand } from "../src/commands/apply.js";
import { buildDashboard } from "../src/dashboard/app.js";
import { translate } from "../src/i18n/i18n.js";
import { USER_TABLES } from "../src/members/privacyRequests.js";
import { CaseStore } from "../src/moderation/caseStore.js";
import { GuildSettings } from "../src/settings/guildSettings.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { fakeLogger } from "./helpers/fakes.js";

const GUILD = "900000000000000001";
const OTHER_GUILD = "900000000000000002";
const REVIEW = "500000000000000001";
const PUBLIC = "500000000000000002";
const VOICE = "500000000000000003";
const HELPER = "700000000000000001";
const MODS = "700000000000000002";
const REVIEWERS = "700000000000000003";
const BOT_ROLE = "700000000000000009";
const APPLICANT = "300000000000000001";
const STAFF = "300000000000000002";
const OWNER = "300000000000000003";
const DAY = 24 * 60 * 60 * 1000;

const text = (key, values) => translate("en", key, values);
const validForm = (changes = {}) => ({
  name: "Moderator application",
  description: "Tell us about you.",
  questions: [
    { label: "Why do you want to join?", long: true, required: true },
    { label: "Your time zone", long: false, required: false },
  ],
  reviewChannelId: REVIEW,
  reviewerRoleIds: [REVIEWERS],
  acceptRoleId: HELPER,
  open: true,
  cooldownDays: 14,
  ...changes,
});
const checks = { isChannel: (id) => id === REVIEW, isRole: (id) => [HELPER, MODS, REVIEWERS].includes(id), roleProblem: (id) => (id === MODS ? "@Mods has moderator permissions." : undefined) };

describe("application form rules", () => {
  it("cleans a valid form", () => {
    const form = checkFormInput(validForm({ name: "  Moderator   application ", reviewerRoleIds: [REVIEWERS, REVIEWERS] }), checks);
    expect(form).toMatchObject({ name: "Moderator application", reviewerRoleIds: [REVIEWERS], acceptRoleId: HELPER, open: true, cooldownDays: 14 });
    expect(form.questions).toEqual([
      { label: "Why do you want to join?", long: true, required: true },
      { label: "Your time zone", long: false, required: false },
    ]);
  });

  it.each([
    ["an unknown field", { extra: 1 }],
    ["no name", { name: " " }],
    ["a long name", { name: "x".repeat(46) }],
    ["no questions", { questions: [] }],
    ["six questions", { questions: Array.from({ length: 6 }, (_, index) => ({ label: `Question ${index}` })) }],
    ["a long question", { questions: [{ label: "x".repeat(46) }] }],
    ["the same question twice", { questions: [{ label: "Why?" }, { label: "why?" }] }],
    ["a channel it can't post in", { reviewChannelId: PUBLIC }],
    ["a role from elsewhere", { reviewerRoleIds: ["700000000000000077"] }],
    ["six reviewer roles", { reviewerRoleIds: Array.from({ length: 6 }, () => REVIEWERS).map((id, index) => `${id.slice(0, -1)}${index}`) }],
    ["a staff role to hand out", { acceptRoleId: MODS }],
    ["a negative wait", { cooldownDays: -1 }],
    ["a wait in half days", { cooldownDays: 1.5 }],
  ])("refuses %s", (_name, changes) => {
    expect(() => checkFormInput(validForm(changes), checks)).toThrow(InvalidForm);
  });

  it("reads its own button IDs and nothing else", () => {
    expect(parseId(openId(3))).toEqual({ action: "open", id: 3, extra: null });
    expect(parseId(formId(3))).toEqual({ action: "form", id: 3, extra: null });
    expect(parseId(voteId(12, "up"))).toEqual({ action: "v", id: 12, extra: "up" });
    expect(parseId(decideId(12, "deny"))).toEqual({ action: "d", id: 12, extra: "deny" });
    expect(parseId(denyFormId(12))).toEqual({ action: "deny", id: 12, extra: null });
    for (const bad of ["ap:v:12", "ap:open:3:up", "ap:d:12:maybe", "ap:open:abc", "tk:open:1", "ap:open:1; DROP"]) {
      expect(parseId(bad), bad).toBeUndefined();
    }
  });

  it("drops the buttons from the review message once decided", () => {
    const pending = { id: 1, formName: "Mod", userId: APPLICANT, userTag: "applicant", answers: [{ label: "Why?", value: "" }], status: "pending", votes: { [STAFF]: "up" }, createdAt: 1000 };
    const message = reviewMessage(pending, text);
    expect(message.components[0].toJSON().components.map((button) => button.custom_id)).toEqual([voteId(1, "up"), voteId(1, "down"), decideId(1, "accept"), decideId(1, "deny")]);
    expect(message.embeds[0].toJSON().fields[0].value).toBe("*No answer*");
    const decided = reviewMessage({ ...pending, status: "denied", decidedBy: STAFF, decidedAt: 2000, reason: "Not yet" }, text);
    expect(decided.components).toEqual([]);
    expect(JSON.stringify(decided.embeds[0].toJSON())).toContain("Not yet");
  });
});

describe("ApplicationStore", () => {
  let db;
  let store;
  beforeEach(() => {
    db = openDatabase();
    store = new ApplicationStore(db);
  });
  afterEach(() => closeDatabase(db));

  const add = (changes = {}) => store.add({ guildId: GUILD, formId: 1, formName: "Mod", userId: APPLICANT, userTag: "applicant", answers: [{ label: "Why?", value: "Because" }], ...changes });

  it("numbers forms per server and keeps them apart", () => {
    const first = store.saveForm(GUILD, null, validForm(), { createdBy: OWNER });
    const second = store.saveForm(GUILD, null, validForm({ name: "Helper" }));
    const elsewhere = store.saveForm(OTHER_GUILD, null, validForm());
    expect([first.id, second.id, elsewhere.id]).toEqual([1, 2, 1]);
    expect(store.saveForm(GUILD, 1, validForm({ name: "Changed", open: false }))).toMatchObject({ id: 1, name: "Changed", open: false });
    expect(store.forms(GUILD).map((form) => form.name)).toEqual(["Changed", "Helper"]);
    store.setPanel(GUILD, 1, PUBLIC, "600000000000000001");
    expect(store.form(GUILD, 1)).toMatchObject({ panelChannelId: PUBLIC, panelMessageId: "600000000000000001" });
    expect(store.deleteForm(OTHER_GUILD, 2)).toBeUndefined();
    expect(store.deleteForm(GUILD, 2).name).toBe("Helper");
  });

  it("toggles votes and lets only the first decision stand", () => {
    const application = add();
    expect(store.vote(application.id, STAFF, "up").votes).toEqual({ [STAFF]: "up" });
    expect(store.vote(application.id, STAFF, "down").votes).toEqual({ [STAFF]: "down" });
    expect(store.vote(application.id, STAFF, "down").votes).toEqual({});
    expect(store.decide(application.id, { status: "accepted", decidedBy: STAFF, now: 5000 })).toMatchObject({ status: "accepted", decidedBy: STAFF, decidedAt: 5000 });
    expect(store.decide(application.id, { status: "denied", decidedBy: OWNER })).toBeUndefined();
    expect(store.vote(application.id, OWNER, "up")).toBeUndefined();
    expect(store.counts(GUILD)).toEqual({ pending: 0, accepted: 1, denied: 0 });
  });

  it("lists by status, newest first, and only removes within the server", () => {
    const old = add({ createdAt: 1000 });
    const recent = add({ userId: STAFF, createdAt: 2000 });
    store.decide(old.id, { status: "denied", decidedBy: OWNER, now: 3000 });
    expect(store.list(GUILD).map((row) => row.id)).toEqual([recent.id, old.id]);
    expect(store.list(GUILD, { status: "denied" }).map((row) => row.id)).toEqual([old.id]);
    expect(store.latest(GUILD, 1, APPLICANT).status).toBe("denied");
    expect(store.remove(OTHER_GUILD, recent.id)).toBeUndefined();
    expect(store.get(recent.id)).toBeDefined();
  });

  it("deletes decided applications after the keep time, never waiting ones", () => {
    const now = 1_000 * DAY;
    const waiting = add({ createdAt: 0 });
    const oldDecided = add({ userId: STAFF, createdAt: 0 });
    const newDecided = add({ userId: OWNER, createdAt: 0 });
    store.decide(oldDecided.id, { status: "denied", decidedBy: OWNER, now: now - (KEEP_DECIDED_DAYS + 1) * DAY });
    store.decide(newDecided.id, { status: "accepted", decidedBy: STAFF, now: now - DAY });
    store.prune(now);
    expect(store.get(waiting.id)).toBeDefined();
    expect(store.get(oldDecided.id)).toBeUndefined();
    expect(store.get(newDecided.id)).toBeDefined();
  });
});

describe("/apply", () => {
  let db;
  let store;
  let command;
  let posted;
  let dms;
  let member;
  let role;
  let guild;
  let clock;

  beforeEach(() => {
    db = openDatabase();
    store = new ApplicationStore(db);
    store.saveForm(GUILD, null, validForm());
    posted = [];
    dms = [];
    clock = 10 * DAY;
    member = { roles: { cache: new Map(), add: vi.fn(async () => {}) } };
    role = { id: HELPER, editable: true, managed: false, permissions: { has: () => false } };
    const channel = { id: REVIEW, isTextBased: () => true, permissionsFor: () => ({ has: () => true }), send: vi.fn(async (payload) => (posted.push(payload), { id: "600000000000000001" })) };
    guild = {
      id: GUILD,
      name: "Test server",
      preferredLocale: "en-US",
      channels: { cache: new Map([[REVIEW, channel]]) },
      members: { me: {}, fetch: vi.fn(async () => member) },
      roles: { cache: new Map([[HELPER, role]]) },
    };
    command = createApplyCommand({ store, forcedLanguage: "en", logger: fakeLogger(), dm: async (user, payload) => dms.push({ user: user.id, payload }), now: () => clock });
  });
  afterEach(() => closeDatabase(db));

  function interaction({ user = APPLICANT, customId, fields = {}, form = null, manage = false, roles = [] } = {}) {
    const sent = { replies: [], followUps: [], modal: null, updated: null, edited: null };
    const made = {
      sent,
      locale: "en-US",
      guildId: GUILD,
      guild,
      customId,
      deferred: false,
      replied: false,
      user: { id: user, username: `user-${user.slice(-1)}` },
      client: { users: { fetch: async (id) => ({ id }) } },
      inCachedGuild: () => true,
      options: { getInteger: () => form, getFocused: () => "mod" },
      fields: { getTextInputValue: (id) => fields[id] ?? "" },
      memberPermissions: { has: () => manage },
      member: { roles: { cache: new Map(roles.map((id) => [id, {}])) } },
      reply: async (payload) => sent.replies.push(payload),
      followUp: async (payload) => sent.followUps.push(payload),
      showModal: async (modal) => (sent.modal = modal.toJSON()),
      update: async (payload) => (sent.updated = payload),
      editReply: async (payload) => (sent.edited = payload),
      respond: async (choices) => (sent.choices = choices),
      deferReply: async () => {
        made.deferred = true;
      },
    };
    return made;
  }
  const press = (options) => {
    const made = interaction(options);
    return command.componentPrefixes["ap:"].handle(made).then((outcome) => ({ outcome, sent: made.sent }));
  };
  const apply = () => press({ customId: formId(1), fields: { q0: "I like helping @everyone", q1: "" } });

  it("opens the only open form, and offers open forms by name", async () => {
    const made = interaction();
    await command.execute(made);
    expect(made.sent.modal.custom_id).toBe(formId(1));
    expect(made.sent.modal.title).toBe("Moderator application");
    expect(made.sent.modal.components).toHaveLength(2);
    await command.autocomplete(made);
    expect(made.sent.choices).toEqual([{ name: "Moderator application", value: 1 }]);
  });

  it("asks which form when there are several, and says so when none is open", async () => {
    store.saveForm(GUILD, null, validForm({ name: "Helper" }));
    const several = interaction();
    expect((await command.execute(several)).key).toBe("applyPickForm");
    store.saveForm(GUILD, 1, validForm({ open: false }));
    store.saveForm(GUILD, 2, validForm({ name: "Helper", open: false }));
    expect((await command.execute(interaction())).key).toBe("applyNoneOpen");
    expect((await command.execute(interaction({ form: 1 }))).key).toBe("applyClosed");
    expect((await command.execute(interaction({ form: 99 }))).key).toBe("applyNoForm");
  });

  it("posts a filled form for review without pinging anyone", async () => {
    const { outcome, sent } = await apply();
    expect(outcome.key).toBe("applySent");
    expect(sent.edited.content).toContain("Moderator application");
    expect(posted).toHaveLength(1);
    expect(posted[0].allowedMentions).toEqual({ parse: [] });
    expect(posted[0].embeds[0].toJSON().fields.map((field) => field.value)).toEqual(["I like helping @everyone", "*No answer*"]);
    expect(store.latest(GUILD, 1, APPLICANT)).toMatchObject({ status: "pending", reviewChannelId: REVIEW, reviewMessageId: "600000000000000001" });
    // One at a time.
    expect((await apply()).outcome.key).toBe("applyPending");
    expect((await press({ customId: openId(1) })).outcome.key).toBe("applyPending");
  });

  it("lets a member apply again once their waiting application can't be reviewed any more", async () => {
    await apply();
    const channel = guild.channels.cache.get(REVIEW);
    // Still there, or Discord didn't say: they keep waiting.
    channel.messages = { fetch: vi.fn(async () => ({ id: "600000000000000001" })) };
    expect((await apply()).outcome.key).toBe("applyPending");
    channel.messages.fetch = vi.fn(async () => {
      throw Object.assign(new Error("Service unavailable"), { status: 503 });
    });
    expect((await apply()).outcome.key).toBe("applyPending");
    // The review message was deleted.
    channel.messages.fetch = vi.fn(async () => {
      throw Object.assign(new Error("Unknown Message"), { code: 10008 });
    });
    const again = await press({ customId: openId(1) });
    expect(again.sent.modal.custom_id).toBe(formId(1));
    expect(store.counts(GUILD).pending).toBe(0);
    // The review channel itself was deleted.
    channel.messages.fetch = vi.fn(async () => ({}));
    await apply();
    expect(store.counts(GUILD).pending).toBe(1);
    guild.channels.cache.delete(REVIEW);
    await press({ customId: openId(1) });
    expect(store.counts(GUILD).pending).toBe(0);
  });

  it("keeps nothing when the review channel can't be posted in", async () => {
    guild.channels.cache.get(REVIEW).send = vi.fn(async () => {
      throw new Error("Missing Access");
    });
    expect((await apply()).outcome.key).toBe("applyNoReviewChannel");
    expect(store.list(GUILD)).toEqual([]);
    guild.channels.cache.delete(REVIEW);
    expect((await apply()).outcome.key).toBe("applyNoReviewChannel");
  });

  it("lets only reviewers vote, and never on their own application", async () => {
    await apply();
    const { id } = store.latest(GUILD, 1, APPLICANT);
    expect((await press({ user: STAFF, customId: voteId(id, "up") })).outcome.key).toBe("applyNotReviewer");
    expect((await press({ user: APPLICANT, customId: voteId(id, "up"), roles: [REVIEWERS] })).outcome.key).toBe("applyOwn");
    expect((await press({ user: APPLICANT, customId: decideId(id, "accept"), manage: true })).outcome.key).toBe("applyOwn");
    const voted = await press({ user: STAFF, customId: voteId(id, "up"), roles: [REVIEWERS] });
    expect(voted.sent.updated.embeds[0].toJSON().footer.text).toContain("1 for, 0 against");
    expect(store.get(id).votes).toEqual({ [STAFF]: "up" });
    expect((await press({ user: STAFF, customId: voteId(999, "up"), manage: true })).outcome.key).toBe("applyGone");
  });

  it("accepts: gives the role, tells the applicant, and can't be decided twice", async () => {
    await apply();
    const { id } = store.latest(GUILD, 1, APPLICANT);
    const { outcome, sent } = await press({ user: STAFF, customId: decideId(id, "accept"), roles: [REVIEWERS] });
    expect(outcome.key).toBe("applyAcceptedDone");
    expect(sent.updated.components).toEqual([]);
    expect(member.roles.add).toHaveBeenCalledWith(HELPER, expect.stringContaining(`Application #${id}`));
    expect(sent.followUps[0].content).toContain(`<@&${HELPER}>`);
    expect(dms).toHaveLength(1);
    expect(dms[0].user).toBe(APPLICANT);
    expect(dms[0].payload.embeds[0].toJSON().description).toContain("Test server");
    expect((await press({ user: OWNER, customId: decideId(id, "deny"), manage: true })).outcome.key).toBe("applyAlreadyDecided");
    expect((await apply()).outcome.key).toBe("applyAlreadyAccepted");
  });

  it("never hands out a role that has gained staff permissions", async () => {
    role.permissions = { has: () => true };
    await apply();
    const { id } = store.latest(GUILD, 1, APPLICANT);
    const { sent } = await press({ user: STAFF, customId: decideId(id, "accept"), manage: true });
    expect(member.roles.add).not.toHaveBeenCalled();
    expect(sent.followUps[0].content).toContain("couldn't give");
    expect(store.get(id).status).toBe(ApplicationStatus.ACCEPTED);
  });

  it("denies with a note, and makes the applicant wait before applying again", async () => {
    await apply();
    const { id } = store.latest(GUILD, 1, APPLICANT);
    const asked = await press({ user: STAFF, customId: decideId(id, "deny"), manage: true });
    expect(asked.sent.modal.custom_id).toBe(denyFormId(id));
    expect(store.get(id).status).toBe("pending");
    const { outcome } = await press({ user: STAFF, customId: denyFormId(id), fields: { reason: " Come back with more activity. " }, manage: true });
    expect(outcome.key).toBe("applyDeniedDone");
    expect(store.get(id)).toMatchObject({ status: "denied", reason: "Come back with more activity.", decidedBy: STAFF });
    expect(member.roles.add).not.toHaveBeenCalled();
    const description = dms[0].payload.embeds[0].toJSON().description;
    expect(description).toContain("Come back with more activity.");
    expect(description).toContain("14 days");
    expect((await apply()).outcome.key).toBe("applyWait");
    clock += 15 * DAY;
    expect((await apply()).outcome.key).toBe("applySent");
  });

  it("says so when the applicant's DMs are closed", async () => {
    command = createApplyCommand({
      store,
      forcedLanguage: "en",
      logger: fakeLogger(),
      dm: async () => {
        throw new Error("Cannot send messages to this user");
      },
      now: () => clock,
    });
    await apply();
    const { id } = store.latest(GUILD, 1, APPLICANT);
    const { sent } = await press({ user: STAFF, customId: decideId(id, "accept"), manage: true });
    expect(sent.followUps[0].content).toContain("couldn't DM");
  });

  it("removes a person's applications, votes and decisions on an erase request", () => {
    const mine = store.add({ guildId: GUILD, formId: 1, formName: "Mod", userId: APPLICANT, answers: [] });
    const theirs = store.add({ guildId: GUILD, formId: 1, formName: "Mod", userId: STAFF, answers: [] });
    store.vote(theirs.id, APPLICANT, "up");
    store.vote(theirs.id, OWNER, "down");
    const decidedByMe = store.add({ guildId: GUILD, formId: 1, formName: "Mod", userId: OWNER, answers: [] });
    store.decide(decidedByMe.id, { status: "denied", decidedBy: APPLICANT });
    for (const sql of USER_TABLES.applications.erase) {
      db.prepare(sql).run(APPLICANT);
    }
    expect(store.get(mine.id)).toBeUndefined();
    expect(store.get(theirs.id).votes).toEqual({ [OWNER]: "down" });
    expect(store.get(decidedByMe.id)).toMatchObject({ status: "denied", decidedBy: null });
  });
});

describe("the dashboard's Applications routes", () => {
  const URL_ORIGIN = "https://rabble.example";
  const config = { token: ["a".repeat(24), "b".repeat(6), "c".repeat(27)].join("."), clientId: "100000000000000001", clientSecret: "client-secret", url: URL_ORIGIN, port: 3080, sessionSecret: "x".repeat(40) };
  let db;
  let app;
  let discord;

  beforeEach(async () => {
    db = openDatabase();
    const guildRoles = [
      { id: GUILD, name: "@everyone", position: 0, managed: false, permissions: "0" },
      { id: BOT_ROLE, name: "Rabble", position: 9, managed: true, permissions: "0" },
      { id: HELPER, name: "Helper", position: 1, managed: false, permissions: "0" },
      { id: REVIEWERS, name: "Reviewers", position: 2, managed: false, permissions: "0" },
      { id: MODS, name: "Mods", position: 3, managed: false, permissions: String(1 << 2) },
    ];
    let nextMessage = 1;
    discord = {
      clientId: config.clientId,
      authorizeUrl: (state) => `https://discord.com/oauth2/authorize?state=${state}`,
      exchangeCode: vi.fn(async () => ({ accessToken: "user-access-token", expiresInSeconds: 604800 })),
      revokeToken: vi.fn(async () => {}),
      fetchUser: vi.fn(async () => ({ id: OWNER, username: "moe", global_name: "Moe", avatar: null })),
      fetchUserGuilds: vi.fn(async () => [{ id: GUILD, name: "Test", icon: null, owner: true, permissions: String(1 << 5) }]),
      botGuildIds: vi.fn(async () => new Set([GUILD])),
      botReach: vi.fn(async () => ({ servers: 1, members: 10 })),
      guild: vi.fn(async (id) => ({ id, name: "Test", icon: null, features: [], owner_id: OWNER, preferred_locale: "en-US", roles: guildRoles.map((role) => ({ ...role })), emojis: [] })),
      channels: vi.fn(async () => [
        { id: REVIEW, name: "staff-review", type: 0, parent_id: null, position: 0 },
        { id: PUBLIC, name: "apply-here", type: 0, parent_id: null, position: 1 },
        { id: VOICE, name: "Voice", type: 2, parent_id: null, position: 2 },
      ]),
      member: vi.fn(async () => null),
      botMember: vi.fn(async () => ({ nick: null, avatar: null, banner: null, roles: [BOT_ROLE] })),
      postMessage: vi.fn(async () => ({ id: `60000000000000000${nextMessage++}` })),
      deleteMessage: vi.fn(async () => {}),
    };
    app = await buildDashboard({ config, db, discord, guildSettings: new GuildSettings(db), store: new CaseStore(db), logger: fakeLogger() });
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
  const base = `/api/guilds/${GUILD}/applications`;
  const send = (cookies, method, url, payload) => app.inject({ method, url, cookies, payload, headers: { origin: URL_ORIGIN } });

  it("needs a login", async () => {
    expect((await app.inject({ method: "GET", url: base })).statusCode).toBe(401);
  });

  it("saves, changes, posts and removes a form, within the plan's limit", async () => {
    const cookies = await login();
    expect((await send(cookies, "GET", base)).json()).toMatchObject({ forms: [], applications: [], counts: { pending: 0 }, limits: { forms: 1, questions: 5 } });

    expect((await send(cookies, "POST", `${base}/forms`, validForm({ acceptRoleId: MODS }))).json().message).toContain("moderator permissions");
    expect((await send(cookies, "POST", `${base}/forms`, validForm({ reviewChannelId: VOICE }))).statusCode).toBe(400);
    expect((await send(cookies, "POST", `${base}/forms`, validForm({ reviewerRoleIds: [GUILD] }))).statusCode).toBe(400);

    const added = await send(cookies, "POST", `${base}/forms`, validForm());
    expect(added.statusCode).toBe(200);
    expect(added.json().form).toMatchObject({ id: 1, name: "Moderator application", panelMessageId: null });
    expect(added.json().form.guildId).toBeUndefined();
    // The free plan has one form.
    expect((await send(cookies, "POST", `${base}/forms`, validForm({ name: "Helper" }))).json().error).toBe("forms-full");

    expect((await send(cookies, "PUT", `${base}/forms/1`, validForm({ open: false }))).json().form.open).toBe(false);
    expect((await send(cookies, "PUT", `${base}/forms/7`, validForm())).statusCode).toBe(404);

    expect((await send(cookies, "POST", `${base}/forms/1/panel`, { channelId: VOICE })).statusCode).toBe(400);
    const panel = await send(cookies, "POST", `${base}/forms/1/panel`, { channelId: PUBLIC });
    expect(panel.json().form).toMatchObject({ panelChannelId: PUBLIC, panelMessageId: "600000000000000001" });
    const [channelId, message] = discord.postMessage.mock.calls[0];
    expect(channelId).toBe(PUBLIC);
    expect(message.components[0].components[0]).toMatchObject({ custom_id: openId(1), label: "Apply" });
    // Posting again replaces the old button.
    await send(cookies, "POST", `${base}/forms/1/panel`, { channelId: REVIEW });
    expect(discord.deleteMessage).toHaveBeenCalledWith(PUBLIC, "600000000000000001");

    expect((await send(cookies, "DELETE", `${base}/forms/1`)).json()).toEqual({ ok: true });
    expect(discord.deleteMessage).toHaveBeenCalledWith(REVIEW, "600000000000000002");
    expect((await send(cookies, "DELETE", `${base}/forms/1`)).statusCode).toBe(404);
  });

  it("lists what came in, by status, without the voters' names", async () => {
    const cookies = await login();
    const store = new ApplicationStore(db);
    const first = store.add({ guildId: GUILD, formId: 1, formName: "Mod", userId: APPLICANT, userTag: "applicant", answers: [{ label: "Why?", value: "Because" }], createdAt: 1000 });
    store.vote(first.id, STAFF, "up");
    const second = store.add({ guildId: GUILD, formId: 1, formName: "Mod", userId: STAFF, answers: [], createdAt: 2000 });
    store.decide(second.id, { status: "denied", decidedBy: OWNER, reason: "No" });
    store.add({ guildId: OTHER_GUILD, formId: 1, formName: "Mod", userId: APPLICANT, answers: [] });

    const all = (await send(cookies, "GET", base)).json();
    expect(all.applications.map((row) => row.id)).toEqual([second.id, first.id]);
    expect(all.applications[1]).toMatchObject({ userTag: "applicant", votes: { up: 1, down: 0 }, answers: [{ label: "Why?", value: "Because" }] });
    expect(all.counts).toEqual({ pending: 1, accepted: 0, denied: 1 });
    expect(all.more).toBe(false);
    const denied = (await send(cookies, "GET", `${base}?status=denied`)).json();
    expect(denied.applications.map((row) => row.id)).toEqual([second.id]);
    expect(denied.applications[0].reason).toBe("No");
  });
});
