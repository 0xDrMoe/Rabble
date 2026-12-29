// The Templates page's routes (dashboard/routes/serverTemplates.js) on a real
// dashboard server, against the pretend Discord server of helpers/templateServer.js.
import { PermissionFlagsBits } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBackup } from "../src/dashboard/backup.js";
import { serverCheckup } from "../src/dashboard/checkup.js";
import { MAX_RUNS } from "../src/dashboard/routes/serverTemplates.js";
import { planItems, suggestedItems } from "../src/dashboard/public/templateSelection.js";
import { SentMessageStore } from "../src/messages/sentMessageStore.js";
import { templateState } from "../src/serverTemplates/state.js";
import { channelsOf, SERVER_TEMPLATES, templateById } from "../src/serverTemplates/templates.js";
import { Setting } from "../src/settings/guildSettings.js";
import { G1, G2, OTHER, proDashboard, USER } from "./helpers/proDashboard.js";
import { BOT, templateServer } from "./helpers/templateServer.js";

const bits = (...names) => names.reduce((all, name) => all | PermissionFlagsBits[name], 0n);
const url = (path = "", guildId = G1) => `/api/guilds/${guildId}/templates${path}`;

let dash;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await dash?.app.close();
  dash = undefined;
});

// A dashboard on `place`, and someone signed in: its owner, unless
// `permissions` says what someone else may do there.
async function open(place, { permissions = null, ...options } = {}) {
  const guilds = [
    { id: G1, name: "One", icon: null, owner: permissions === null, permissions: String(permissions ?? PermissionFlagsBits.Administrator) },
    { id: G2, name: "Two", icon: null, owner: false, permissions: "0" },
  ];
  dash = await proDashboard({ ...options, discordExtra: { ...place.discord, fetchUserGuilds: vi.fn(async () => guilds), ...options.discordExtra }, dashboardExtra: { templatePauseMs: 0 } });
  const cookies = await dash.login();
  const send = (method, path, body, guildId) => dash.send(cookies, method, url(path, guildId), body);
  return {
    ...dash,
    cookies,
    send,
    activity: async () => (await dash.send(cookies, "GET", `/api/guilds/${G1}/activity`)).json().entries,
    run: async () => (await dash.send(cookies, "GET", `/api/guilds/${G1}/template-run`)).json().run,
    saved: (setting) => dash.guildSettings.get(G1, setting) ?? null,
  };
}

// Adds a template and waits until everything about it is written down.
async function add(page, id, pick = suggestedItems) {
  const { plan } = (await page.send("GET", `/${id}`)).json();
  const before = (await page.activity()).length;
  const answer = await page.send("POST", `/${id}`, { items: [...pick(plan)] });
  expect(answer.statusCode, answer.body).toBe(202);
  expect(answer.json().run).toMatchObject({ template: id, state: "running" });
  await vi.waitFor(async () => expect((await page.activity()).length).toBe(before + 1), { timeout: 5000 });
  return page.run();
}

describe("the Templates page's routes", () => {
  it("list the templates and show what one would add", async () => {
    const page = await open(templateServer());
    const list = await page.send("GET");
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ run: null, last: null });
    expect(list.json().templates.map((template) => template.id)).toEqual(SERVER_TEMPLATES.map((template) => template.id));
    expect(list.json().templates[0]).toEqual({ id: "gaming", icon: "gamepad", tone: "purple", channels: channelsOf(templateById("gaming")).length, roles: 6, features: templateById("gaming").features });

    const preview = await page.send("GET", "/creator");
    expect(preview.statusCode).toBe(200);
    expect(preview.json().plan).toMatchObject({ template: "creator", missing: [], community: false });
    const gone = await page.send("GET", "/nope");
    expect(gone.statusCode).toBe(404);
    expect(gone.json()).toMatchObject({ key: "api_templateGone" });
    // Looking changes nothing.
    expect(page.discord.createChannel).not.toHaveBeenCalled();
    expect(page.saved(Setting.SERVER_TEMPLATE)).toBeNull();
  });

  it("make what was ticked and switch the features on, as one change", async () => {
    const place = templateServer();
    const page = await open(place);
    const run = await add(page, "gaming");
    expect(run).toMatchObject({ template: "gaming", state: "done", failed: [], stopped: false, current: null, made: { channels: 17, categories: 3, roles: 6 } });
    expect(run.done).toBe(run.total);
    expect(run.features).toEqual(templateById("gaming").features);

    const channelId = (name) => place.channel(name).id;
    const roleId = (name) => place.role(name).id;
    expect(page.saved(Setting.LOGS_CHANNEL)).toBe(channelId("rabble-logs"));
    expect(page.saved(Setting.SERVER_LOG_CHANNEL)).toBe(channelId("rabble-logs"));
    expect(page.saved(Setting.MOD_ROLES)).toEqual([roleId("Moderator")]);
    expect(page.saved(Setting.AUTOMOD)).toMatchObject({ enabled: true, rules: { spam: { enabled: true } } });
    expect(page.saved(Setting.WELCOME_CHANNEL)).toBe(channelId("welcome"));
    expect(page.saved(Setting.LEVELING)).toMatchObject({
      enabled: true,
      rewards: expect.arrayContaining([
        { level: 5, roleId: roleId("Regular") },
        { level: 20, roleId: roleId("Veteran") },
      ]),
    });
    expect(page.saved(Setting.STARBOARD)).toMatchObject({ channelId: channelId("highlights"), threshold: 3, emoji: "⭐" });
    expect(page.saved(Setting.TEMP_VOICE)).toMatchObject({ hubChannelId: channelId("➕ Create a room"), categoryId: null });
    expect(page.saved(Setting.TICKETS)).toMatchObject({ channelId: channelId("open-a-ticket"), staffRoleIds: [roleId("Moderator")] });
    expect(page.saved(Setting.TICKET_CATEGORIES).map((type) => type.label)).toEqual(["Report a player", "Ask the team"]);
    const [panel] = page.saved(Setting.ROLE_PANELS);
    expect(panel).toMatchObject({ id: 1, channelId: channelId("roles"), title: "Pick your pings" });
    expect(panel.roles.map((role) => role.roleId)).toEqual([roleId("News pings"), roleId("Event pings"), roleId("LFG pings")]);

    // One message each: the rules, the ticket panel, the role panel. None of
    // them is posted anywhere else.
    expect(place.posted("rules")).toHaveLength(1);
    expect(place.posted("rules")[0].embeds[0].description).toContain("Play fair");
    expect(place.posted("open-a-ticket")).toHaveLength(1);
    expect(place.posted("roles")).toHaveLength(1);
    expect(place.posted("general")).toHaveLength(0);
    // The rules can be edited on the Embed builder page.
    const sent = new SentMessageStore(page.db).list(G1);
    expect(sent).toMatchObject([{ channelId: channelId("rules"), sentBy: USER }]);

    // One line on the Activity page, and one post in the new log channel.
    const [entry, ...others] = await page.activity();
    expect(others).toEqual([]);
    expect(entry.summary).toBe("**Server template added:** Gaming");
    expect(entry.lines[0]).toBe("Made 17 channels, 3 categories, 6 roles.");
    expect(entry.userId).toBe(USER);
    expect(place.posted("rabble-logs")).toHaveLength(1);
    expect(templateState(page.guildSettings, G1).last).toMatchObject({ template: "gaming", finished: true });
    expect((await page.send("GET")).json().last).toMatchObject({ template: "gaming", finished: true });
  });

  it.each(SERVER_TEMPLATES.flatMap(({ id }) => [[id, []], [id, ["COMMUNITY"]]]))("leave the server checkup nothing to say after %s (features: %s)", async (id, features) => {
    const place = templateServer({ features });
    const page = await open(place);
    const run = await add(page, id, (plan) => planItems(plan).map((item) => item.id));
    expect(run.failed).toEqual([]);
    const checkup = serverCheckup({ ...place.server(), settings: page.guildSettings.all(G1), botId: BOT });
    expect(checkup).toEqual({ checked: true, missingPermissions: [], rolesTooHigh: [], missingChannels: [], features: [] });
    // Nothing is left to add.
    const { plan } = (await page.send("GET", `/${id}`)).json();
    expect(planItems(plan).filter((item) => item.status !== "kept")).toEqual([]);
  });

  it("answer support tickets with the Support Team, and log them", async () => {
    const place = templateServer();
    const page = await open(place);
    await add(page, "support");
    expect(page.saved(Setting.TICKETS).staffRoleIds).toEqual([place.role("Support Team").id]);
    expect(page.saved(Setting.TICKET_LOG_CHANNEL)).toBe(place.channel("ticket-log").id);
    expect(page.saved(Setting.LEVELING)).toBeNull();
  });

  it("only add: what the server had is as it was", async () => {
    const place = templateServer({
      channels: [
        { id: "700000000000000001", name: "Welcome", topic: "Ours" },
        { id: "700000000000000002", name: "memes" },
      ],
      roles: [{ id: "710000000000000001", name: "Regular", permissions: "1024" }],
    });
    const had = structuredClone({ channels: place.state.channels, roles: place.state.guild.roles.map(({ position, ...role }) => role) });
    const page = await open(place);
    await add(page, "gaming", (plan) => planItems(plan).map((item) => item.id));
    const ids = new Set(had.channels.map((channel) => channel.id));
    const now = place.state.channels.filter((channel) => ids.has(channel.id));
    // Only what was posted in them counts as a change.
    const still = (channels) => channels.map(({ last_message_id, ...channel }) => channel);
    expect(still(now)).toEqual(still(had.channels));
    const roleIds = new Set(had.roles.map((role) => role.id));
    expect(place.state.guild.roles.filter((role) => roleIds.has(role.id)).map(({ position, ...role }) => role)).toEqual(had.roles);
    // The old Regular isn't given out for chatting.
    expect(page.saved(Setting.LEVELING).rewards.map((reward) => reward.roleId)).toEqual([place.role("Veteran").id]);
  });

  it("keep a setting someone made while it was running", async () => {
    const place = templateServer();
    const mine = { channelId: "700000000000000009", threshold: 7, emoji: "🔥" };
    const types = [{ id: "ours", label: "Our own type" }];
    const createRole = place.discord.createRole.getMockImplementation();
    const page = await open(place, {
      discordExtra: {
        createRole: vi.fn(async (guildId, body) => {
          await dash.guildSettings.set(G1, Setting.STARBOARD, mine);
          await dash.guildSettings.set(G1, Setting.TICKET_CATEGORIES, types);
          return createRole(guildId, body);
        }),
      },
    });
    const run = await add(page, "gaming");
    expect(page.saved(Setting.STARBOARD)).toEqual(mine);
    expect(page.saved(Setting.TICKET_CATEGORIES)).toEqual(types);
    expect(place.posted("open-a-ticket")).toEqual([]);
    expect(run.failed.map((item) => item.id)).toEqual(["feature:tickets"]);
  });

  it("can be undone where they changed settings, and what they made stays", async () => {
    const place = templateServer();
    const page = await open(place);
    await add(page, "community");
    const [entry] = await page.activity();
    expect(entry.canUndo).toBe(true);
    const channels = place.state.channels.length;
    const undone = await dash.send(page.cookies, "POST", `/api/guilds/${G1}/activity/${entry.id}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);
    expect(undone.json().skipped).toEqual([]);
    for (const setting of [Setting.WELCOME_CHANNEL, Setting.LOGS_CHANNEL, Setting.MOD_ROLES, Setting.STARBOARD, Setting.BIRTHDAYS]) {
      expect(page.saved(setting), setting).toBeNull();
    }
    for (const setting of [Setting.AUTOMOD, Setting.LEVELING]) {
      expect(page.saved(setting)?.enabled ?? false, setting).toBe(false);
    }
    expect(place.state.channels).toHaveLength(channels);
    // The channels are still known, so the template can switch it all on again.
    const { plan } = (await page.send("GET", "/community")).json();
    expect(plan.features.find((feature) => feature.key === "welcome")).toMatchObject({ status: "new", suggested: true });
    expect(plan.categories.flatMap((category) => category.channels).every((channel) => channel.status === "kept")).toBe(true);
  });

  it("replace a moderator role and ticket log that were deleted", async () => {
    const place = templateServer();
    const page = await open(place);
    await page.guildSettings.set(G1, Setting.MOD_ROLES, ["710000000000000009"]);
    await page.guildSettings.set(G1, Setting.TICKET_LOG_CHANNEL, "700000000000000009");
    const run = await add(page, "support");
    expect(run.failed).toEqual([]);
    const moderator = place.role("Moderator").id;
    expect(page.saved(Setting.MOD_ROLES)).toEqual([moderator]);
    expect(page.saved(Setting.TICKET_LOG_CHANNEL)).toBe(place.channel("ticket-log").id);
    expect(place.can([moderator], "staff-chat", "SendMessages")).toBe(true);

    // Undoing the rest still works, and doesn't bring the deleted ones back.
    const [entry] = await page.activity();
    const undone = await dash.send(page.cookies, "POST", `/api/guilds/${G1}/activity/${entry.id}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);
    expect(page.saved(Setting.WELCOME_CHANNEL)).toBeNull();
    expect(page.saved(Setting.MOD_ROLES)).toEqual([moderator]);
  });

  it("give the Moderator role no more than the person adding it has", async () => {
    const manager = "710000000000000001";
    const place = templateServer({
      ownerId: OTHER,
      roles: [{ id: manager, name: "Manager", permissions: String(bits("ManageGuild", "KickMembers")) }],
      members: { [USER]: [manager] },
    });
    const page = await open(place, { permissions: bits("ManageGuild", "KickMembers") });
    const { plan } = (await page.send("GET", "/gaming")).json();
    expect(plan.roles.find((role) => role.key === "moderator").permissions).toEqual(["KickMembers"]);
    const run = await add(page, "gaming");
    expect(run.failed).toEqual([]);
    expect(BigInt(place.role("Moderator").permissions)).toBe(bits("KickMembers"));
  });

  it("refuse what can't be done, before anything is made", async () => {
    const place = templateServer();
    const page = await open(place);
    const post = async (id, body) => {
      const answer = await page.send("POST", `/${id}`, body);
      return [answer.statusCode, answer.json().error, answer.json().key];
    };
    expect(await post("nope", { items: [] })).toEqual([404, "not-found", "api_templateGone"]);
    expect(await post("gaming", {})).toEqual([400, "bad-items", "api_templateNothing"]);
    expect(await post("gaming", { items: "all" })).toEqual([400, "bad-items", "api_templateNothing"]);
    expect(await post("gaming", { items: [1] })).toEqual([400, "bad-items", "api_templateNothing"]);
    expect(await post("gaming", { items: ["channel:general", "channel:nope"] })).toEqual([409, "nothing-to-add", "api_templateNothing"]);
    expect(place.discord.createChannel).not.toHaveBeenCalled();
    expect(place.discord.createRole).not.toHaveBeenCalled();
  });

  it("say which permissions Rabble needs first", async () => {
    const page = await open(templateServer({ botPermissions: String(bits("ViewChannel", "SendMessages", "EmbedLinks")) }));
    const answer = await page.send("POST", "/gaming", { items: ["channel:memes"] });
    expect(answer.statusCode).toBe(409);
    expect(answer.json()).toMatchObject({ error: "missing-permissions", missing: ["ManageChannels", "ManageRoles"], key: "api_templateNeeds" });
  });

  it("say when the server is full, or Discord doesn't answer", async () => {
    const channels = Array.from({ length: 495 }, (_, index) => ({ id: String(720000000000000000n + BigInt(index)), name: `room-${index}` }));
    const page = await open(templateServer({ channels }));
    const { plan } = (await page.send("GET", "/gaming")).json();
    const full = await page.send("POST", "/gaming", { items: [...suggestedItems(plan)] });
    expect([full.statusCode, full.json().error]).toEqual([409, "no-room"]);
    page.discord.botMember.mockRejectedValueOnce(new Error("down"));
    const silent = await page.send("GET", "/gaming");
    expect([silent.statusCode, silent.json().key]).toEqual([503, "api_templateNoAnswer"]);
  });

  it("add one template at a time", async () => {
    const place = templateServer();
    const createRole = place.discord.createRole.getMockImplementation();
    let go;
    const gate = new Promise((resolve) => (go = resolve));
    const page = await open(place, { discordExtra: { createRole: vi.fn(async (guildId, body) => gate.then(() => createRole(guildId, body))) } });
    const items = ["role:moderator", "feature:moderators"];
    expect((await page.send("POST", "/gaming", { items })).statusCode).toBe(202);
    const second = await page.send("POST", "/support", { items });
    expect([second.statusCode, second.json().error]).toEqual([409, "running"]);
    // The page shows it to whoever opens it now.
    await vi.waitFor(async () => expect((await page.send("GET")).json().run).toMatchObject({ template: "gaming", state: "running", done: 0, total: 2, current: { id: "role:moderator", name: "Moderator" } }));
    go();
    await vi.waitFor(async () => expect((await page.run()).state).toBe("done"));
    expect(place.role("Moderator")).toBeDefined();
    expect(MAX_RUNS).toBeGreaterThan(1);
  });

  it("are for people who manage the server", async () => {
    const page = await open(templateServer());
    for (const [method, path] of [["GET", ""], ["GET", "/gaming"], ["POST", "/gaming"]]) {
      expect((await page.send(method, path, method === "POST" ? { items: [] } : undefined, G2)).statusCode, `${method} ${path}`).toBe(403);
      expect((await dash.send({}, method, url(path), method === "POST" ? { items: [] } : undefined)).statusCode).toBe(401);
    }
    expect((await dash.send(page.cookies, "GET", `/api/guilds/${G2}/template-run`)).statusCode).toBe(403);
  });

  it("let a developer look, not add", async () => {
    const place = templateServer({ ownerId: OTHER });
    const page = await open(place, { permissions: 0n, developerIds: [USER] });
    expect((await page.send("GET", "/gaming")).statusCode).toBe(200);
    const refused = await page.send("POST", "/gaming", { items: ["channel:memes"] });
    expect(refused.statusCode).toBe(403);
    expect(place.discord.createChannel).not.toHaveBeenCalled();
  });

  it("stop tidily when the dashboard closes, and pick up where they were", async () => {
    const place = templateServer();
    const createChannel = place.discord.createChannel.getMockImplementation();
    let made = 0;
    let closed;
    const page = await open(place, {
      discordExtra: {
        createChannel: vi.fn(async (guildId, body) => {
          if ((made += 1) === 5) {
            closed = dash.app.close();
            // Discord's answer comes after the dashboard started closing.
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          return createChannel(guildId, body);
        }),
      },
    });
    const { plan } = (await page.send("GET", "/community")).json();
    await page.send("POST", "/community", { items: [...suggestedItems(plan)] });
    await vi.waitFor(() => expect(closed).toBeDefined());
    await closed;
    // The step at hand was finished and remembered.
    const state = templateState(dash.guildSettings, G1);
    expect(state.last).toMatchObject({ template: "community", finished: false });
    expect(Object.keys(state.channels)).toHaveLength(5);
    expect(made).toBe(5);
    expect(page.saved(Setting.WELCOME_CHANNEL)).toBeNull();
  });

  it("forget a finished run after a while, but not that it was added", async () => {
    const page = await open(templateServer());
    await add(page, "support");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 31 * 60_000);
    const later = (await page.send("GET")).json();
    expect(later.run).toBeNull();
    expect(later.last).toMatchObject({ template: "support", finished: true });
  });

  it("say so when it crashes", async () => {
    const place = templateServer();
    const page = await open(place);
    const set = page.guildSettings.set.bind(page.guildSettings);
    vi.spyOn(page.guildSettings, "set").mockImplementation(async (guildId, setting, value) => {
      if (setting === Setting.SERVER_TEMPLATE) {
        throw new Error("disk full");
      }
      return set(guildId, setting, value);
    });
    await page.send("POST", "/gaming", { items: ["channel:memes"] });
    await vi.waitFor(async () => expect(await page.run()).toMatchObject({ state: "failed", made: null, features: [], failed: [] }));
    expect(place.channel("memes")).toBeUndefined();
  });

  it("stay out of backups, which go to other servers", async () => {
    const page = await open(templateServer());
    await add(page, "support");
    const backup = buildBackup({ guildId: G1, guildName: "One", settings: page.guildSettings.all(G1) });
    expect(Object.keys(backup.settings)).toContain(Setting.WELCOME_CHANNEL);
    expect(Object.keys(backup.settings)).not.toContain(Setting.SERVER_TEMPLATE);
  });
});
