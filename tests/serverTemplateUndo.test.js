// Undoing a server template (serverTemplates/undo.js, usage.js and remove.js)
// through the dashboard's routes, against the pretend Discord server of
// helpers/templateServer.js. What matters most: nothing anybody uses goes.
import { readFileSync } from "node:fs";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityStore } from "../src/dashboard/activityStore.js";
import { countItems, FEATURE_PAGE, planItems, suggestedItems } from "../src/dashboard/public/templateSelection.js";
import { SentMessageStore } from "../src/messages/sentMessageStore.js";
import { templateState } from "../src/serverTemplates/state.js";
import { Feature, FEATURE_NAMES, SERVER_TEMPLATES } from "../src/serverTemplates/templates.js";
import { FEATURE_SETTINGS, FEW_POSTS, Stay, UndoNote } from "../src/serverTemplates/undo.js";
import { upgradeTemplateStates } from "../src/serverTemplates/upgrade.js";
import { MESSAGES_READ, settingsUse, TABLES, Use } from "../src/serverTemplates/usage.js";
import { Setting } from "../src/settings/guildSettings.js";
import { openDatabase } from "../src/storage/database.js";
import { TicketStore } from "../src/tickets/ticketStore.js";
import { VoiceTimeStore } from "../src/voice/voiceTimeStore.js";
import { pageSource } from "./helpers/pageSource.js";
import { G1, G2, OTHER, USER } from "./helpers/proDashboard.js";
import { addingPlan, addTemplate, openTemplates, templatesUrl, undoPlan, undoTemplate } from "./helpers/templatePage.js";
import { BOT, templateServer } from "./helpers/templateServer.js";

const ENGLISH = JSON.parse(readFileSync(new URL("../src/dashboard/public/locales/en.json", import.meta.url), "utf8"));
const MEMBER = "300000000000000050";
const bits = (...names) => names.reduce((all, name) => all | PermissionFlagsBits[name], 0n);
const everything = (plan) => planItems(plan).map((item) => item.id);

let dash;
const open = async (place, options) => (dash = await openTemplates(place, options));
afterEach(async () => {
  vi.restoreAllMocks();
  await dash?.app.close();
  dash = undefined;
});

const itemOf = (plan, id) => planItems(plan).find((item) => item.id === id);
const stays = (why, more = {}) => ({ status: "stays", suggested: false, reason: { why, ...more } });

// What a server looks like, without what changes by itself.
const lookOf = (place) =>
  structuredClone({
    channels: place.state.channels.map(({ last_message_id, ...channel }) => channel),
    roles: place.state.guild.roles.map(({ position, ...role }) => role),
  });

// A server with the gaming template in it, and its undo page's plan.
async function withTemplate(id = "gaming", { server = {}, page: options = {}, pick = everything } = {}) {
  const place = templateServer(server);
  const page = await open(place, options);
  const run = await addTemplate(page, id, pick);
  expect(run.failed).toEqual([]);
  return { place, page };
}

describe("undoing a template", () => {
  it.each(SERVER_TEMPLATES.flatMap(({ id }) => [[id, []], [id, ["COMMUNITY"]]]))("leaves the server as it was before %s (features: %s)", async (id, features) => {
    const place = templateServer({ features });
    const page = await open(place);
    const before = { look: lookOf(place), settings: page.guildSettings.all(G1) };
    const added = await addTemplate(page, id, everything);

    const plan = await undoPlan(page, id);
    expect(plan.missing).toEqual([]);
    const all = planItems(plan);
    expect(all.filter((item) => item.status !== "goes" || !item.suggested || item.note || item.reason)).toEqual([]);
    expect([...suggestedItems(plan)].sort()).toEqual(all.map((item) => item.id).sort());
    expect(countItems(plan, suggestedItems(plan))).toMatchObject(added.made);

    const run = await undoTemplate(page, id);
    expect(run).toMatchObject({ undo: true, template: id, state: "done", failed: [], partly: false, stopped: false, current: null, removed: added.made });
    expect(run.done).toBe(run.total);
    expect(lookOf(place)).toEqual(before.look);
    const { [Setting.SERVER_TEMPLATE]: state, ...settings } = page.guildSettings.all(G1);
    expect(settings).toEqual(before.settings);
    // Only that it was done is remembered.
    expect(state).toEqual({ channels: {}, roles: {}, by: {}, on: {}, rulesMessage: null, last: { template: id, at: run.startedAt, finished: true, undo: true } });
    expect(new SentMessageStore(page.db).list(G1)).toEqual([]);
    const list = (await page.send("GET")).json();
    expect(list.templates.some((template) => template.added)).toBe(false);
    expect(list.last).toMatchObject({ template: id, undo: true });
  });

  it("is on the Activity page as one entry, in words anyone can read", async () => {
    const { place, page } = await withTemplate();
    expect((await page.send("GET")).json().templates.filter((template) => template.added).map((template) => template.id)).toEqual(["gaming"]);
    place.say("memes");
    // From a preview that was open before someone wrote there.
    await undoTemplate(page, "gaming", () => ["channel:memes", "channel:squad1", "feature:welcome", "channel:welcome", "role:regular"]);
    const [entry] = await page.activity();
    expect(entry).toMatchObject({ summary: "**Server template undone:** Gaming", userId: USER, canUndo: false });
    expect(entry.lines).toEqual(["Deleted 2 channels.", "Switched off: Welcome & leave.", "Still there: Regular, memes."]);
    // Discord's audit log says who it was too.
    expect(place.discord.deleteChannel.mock.calls[0][2]).toBe("Gaming template, undone by moe on the dashboard");
  });

  it("can be followed by adding it again", async () => {
    const { page } = await withTemplate("community", { pick: suggestedItems });
    const first = page.guildSettings.all(G1);
    await undoTemplate(page, "community");
    const again = await addTemplate(page, "community");
    expect(again.failed).toEqual([]);
    expect(Object.keys(page.guildSettings.all(G1)).sort()).toEqual(Object.keys(first).sort());
    const plan = await undoPlan(page, "community");
    expect(planItems(plan).every((item) => item.status === "goes")).toBe(true);
  });

  it("only takes back what was ticked", async () => {
    const { place, page } = await withTemplate();
    const run = await undoTemplate(page, "gaming", () => ["channel:memes", "channel:group", "channel:gameChat", "channel:events"]);
    expect(run).toMatchObject({ removed: { channels: 4, categories: 1, roles: 0 }, features: [], failed: [], partly: true });
    expect(place.channel("GAMES")).toBeUndefined();
    expect(place.channel("INFORMATION")).toBeDefined();
    expect(place.role("Moderator")).toBeDefined();
    expect(page.saved(Setting.WELCOME_CHANNEL)).toBe(place.channel("welcome").id);
    // The rest can still go later.
    expect((await undoTemplate(page, "gaming")).removed).toEqual({ channels: 13, categories: 2, roles: 6 });
  });

  it("takes back a feature that was only half switched on", async () => {
    const place = templateServer();
    const postMessage = place.discord.postMessage.getMockImplementation();
    const page = await open(place, {
      discordExtra: {
        postMessage: vi.fn(async (channelId, body) => {
          const message = await postMessage(channelId, body);
          if (channelId === place.channel("open-a-ticket").id) {
            // The panel is there, but its log channel can't be saved any more.
            place.state.channels = place.state.channels.filter((channel) => channel.name !== "ticket-log");
          }
          return message;
        }),
      },
    });
    const added = await addTemplate(page, "support", everything);
    expect(added.failed.map((item) => item.id)).toEqual(["feature:tickets"]);
    expect(place.posted("open-a-ticket")).toHaveLength(1);
    const run = await undoTemplate(page, "support");
    expect(run.failed).toEqual([]);
    expect(run.features).toContain("tickets");
    expect(page.saved(Setting.TICKETS)).toBeNull();
    expect(place.channel("open-a-ticket")).toBeUndefined();
  });

  it("leaves another template's things alone", async () => {
    const { place, page } = await withTemplate("support", { pick: suggestedItems });
    const support = { look: lookOf(place), settings: page.guildSettings.all(G1) };
    await addTemplate(page, "creator");
    const marked = async () => (await page.send("GET")).json().templates.filter((template) => template.added).map((template) => template.id);
    expect(await marked()).toEqual(["creator", "support"]);
    await undoTemplate(page, "creator");
    expect(lookOf(place)).toEqual(support.look);
    expect({ ...page.guildSettings.all(G1), [Setting.SERVER_TEMPLATE]: null }).toEqual({ ...support.settings, [Setting.SERVER_TEMPLATE]: null });
    expect(await marked()).toEqual(["support"]);
  });
});

describe("what stays when a template is undone", () => {
  it("is everything the server had before", async () => {
    const server = {
      channels: [
        { id: "700000000000000001", name: "Welcome", topic: "Ours" },
        { id: "700000000000000002", name: "memes" },
        { id: "700000000000000003", name: "rules" },
        { id: "700000000000000004", name: "tickets" },
        { id: "700000000000000005", name: "roles" },
      ],
      roles: [
        { id: "710000000000000001", name: "Regular", permissions: "1024" },
        { id: "710000000000000002", name: "Moderator", permissions: "8192" },
      ],
    };
    const place = templateServer(server);
    const before = lookOf(place);
    const page = await open(place);
    await addTemplate(page, "gaming", everything);
    // The panels are posted in channels that were there already.
    expect([place.posted("tickets"), place.posted("roles")].map((posts) => posts.length)).toEqual([1, 1]);
    const plan = await undoPlan(page, "gaming");
    const listed = planItems(plan).map((item) => item.existingId).filter(Boolean);
    expect(listed.filter((id) => before.channels.some((channel) => channel.id === id) || before.roles.some((role) => role.id === id))).toEqual([]);
    expect(itemOf(plan, "feature:tickets")).toMatchObject({ status: "goes", suggested: true, channel: "tickets" });
    const run = await undoTemplate(page, "gaming");
    expect(run.failed).toEqual([]);
    expect(lookOf(place)).toEqual(before);
    expect([...place.posted("tickets"), ...place.posted("roles")]).toEqual([]);
  });

  it("is starter rules someone rewrote, or added to", async () => {
    const { place, page } = await withTemplate("support");
    const [post] = place.posted("rules");
    post.edited_timestamp = "2026-12-29T12:00:00Z";
    expect(itemOf(await undoPlan(page, "support"), "channel:rules")).toMatchObject(stays("rules"));
    post.edited_timestamp = null;
    expect(itemOf(await undoPlan(page, "support"), "channel:rules")).toMatchObject({ status: "goes", posts: 1 });
    // More rules, written on the Embed builder page.
    const more = place.say("rules", { author: { id: BOT } });
    new SentMessageStore(page.db).add({ guildId: G1, channelId: place.channel("rules").id, messageId: more.id, summary: "More rules", sentBy: USER });
    expect(itemOf(await undoPlan(page, "support"), "channel:rules")).toMatchObject(stays("content"));
    await undoTemplate(page, "support");
    expect(place.posted("rules")).toHaveLength(2);
    expect(templateState(page.guildSettings, G1).rulesMessage).toBe(post.id);
    expect(new SentMessageStore(page.db).list(G1)).toHaveLength(2);
  });

  it.each([
    ["a message", (place) => place.say("memes"), "content"],
    ["a message from another bot", (place) => place.say("memes", { author: { id: OTHER, bot: true } }), "content"],
    ["an answer Rabble gave to someone's command", (place) => place.say("welcome", { author: { id: BOT }, interaction_metadata: { user: { id: MEMBER } } }), "content", "welcome"],
    ["a post by Rabble in a channel it doesn't keep up by itself", (place) => place.say("memes", { author: { id: BOT } }), "content"],
    ["an open thread", (place) => place.state.threads.push({ id: "1", parent_id: place.channel("memes").id, type: ChannelType.PrivateThread }), "content"],
    ["an invite link", (place) => place.state.invites.push({ code: "x", channel: { id: place.channel("memes").id }, inviter: { id: MEMBER } }), "invite"],
    ["a webhook", (place) => place.state.webhooks.push({ id: "1", channel_id: place.channel("memes").id, application_id: null, user: { id: MEMBER } }), "webhook"],
    ["a planned event", (place) => place.state.events.push({ id: "1", channel_id: place.channel("Squad 1").id }), "event", "squad1"],
    ["the server's settings", (place) => (place.state.guild.system_channel_id = place.channel("memes").id), "discord"],
  ])("is a channel with %s", async (_what, use, why, key = "memes") => {
    const { place, page } = await withTemplate();
    const name = place.state.channels.find((channel) => channel.id === templateState(page.guildSettings, G1).channels[key]).name;
    use(place);
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, `channel:${key}`)).toMatchObject(stays(why));
    // Even when the page asks for it.
    const run = await undoTemplate(page, "gaming", everything);
    expect(run.failed.map((item) => item.id)).toContain(`channel:${key}`);
    expect(run.failed.every((item) => item.reason === "inUse")).toBe(true);
    expect(place.channel(name)).toBeDefined();
    // The next undo still knows it.
    expect(templateState(page.guildSettings, G1).channels[key]).toBe(place.channel(name).id);
  });

  it("isn't a channel where only Rabble's own logs, webhook and invite are", async () => {
    const { place, page } = await withTemplate();
    const logs = place.channel("rabble-logs").id;
    place.say("rabble-logs", { author: { id: "1" }, webhook_id: "1", application_id: BOT });
    place.state.webhooks.push({ id: "1", channel_id: logs, application_id: BOT, user: { id: BOT } });
    place.state.invites.push({ code: "x", channel: { id: logs }, inviter: { id: BOT } });
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, "channel:logs")).toMatchObject({ status: "goes", suggested: true, posts: 2 });
  });

  it("is what Onboarding uses, once that is on", async () => {
    const { place, page } = await withTemplate("gaming", { server: { features: ["COMMUNITY"] } });
    place.state.onboarding = { enabled: false, default_channel_ids: [place.channel("memes").id], prompts: [{ options: [{ channel_ids: [], role_ids: [place.role("Event pings").id] }] }] };
    const items = async () => {
      const plan = await undoPlan(page, "gaming");
      return [itemOf(plan, "channel:memes"), itemOf(plan, "role:eventPings")];
    };
    expect((await items()).map((item) => item.status)).toEqual(["goes", "goes"]);
    place.state.onboarding.enabled = true;
    for (const item of await items()) {
      expect(item).toMatchObject(stays("discord"));
    }
  });

  it("is a forum with a post in it, open or closed", async () => {
    const { place, page } = await withTemplate("support", { server: { features: ["COMMUNITY"] } });
    const forum = place.channel("ask-the-community");
    const post = { id: "650000000000000001", parent_id: forum.id, type: ChannelType.PublicThread, archived: false };
    place.state.threads.push(post);
    forum.last_message_id = post.id;
    expect(itemOf(await undoPlan(page, "support"), "channel:questions")).toMatchObject(stays("content"));
    post.archived = true;
    expect(itemOf(await undoPlan(page, "support"), "channel:questions")).toMatchObject(stays("content"));
    // Without a sign of it in the list of channels, it's found before anything is deleted.
    forum.last_message_id = null;
    expect(itemOf(await undoPlan(page, "support"), "channel:questions")).toMatchObject({ status: "goes" });
    const run = await undoTemplate(page, "support");
    expect(run.failed).toEqual([{ id: "channel:questions", name: "ask-the-community", reason: "inUse" }]);
    expect(place.channel("ask-the-community")).toBeDefined();
    // And so does its category.
    expect(place.channel("HELP")).toBeDefined();
  });

  it("is a closed private thread, which leaves no trace in its channel", async () => {
    const { place, page } = await withTemplate();
    place.state.threads.push({ id: "1", parent_id: place.channel("memes").id, type: ChannelType.PrivateThread, archived: true });
    const run = await undoTemplate(page, "gaming");
    expect(run.failed).toEqual([{ id: "channel:memes", name: "memes", reason: "inUse" }]);
    expect(place.channel("memes")).toBeDefined();
  });

  it("is a voice channel someone is in right now", async () => {
    const { place, page } = await withTemplate();
    const voiceTimes = new VoiceTimeStore(page.db);
    place.state.voice.set(MEMBER, place.channel("Squad 1").id);
    voiceTimes.add({ guildId: G1, userId: MEMBER, ms: 60_000 });
    // These two left: one a moment ago, one this morning.
    voiceTimes.add({ guildId: G1, userId: OTHER, ms: 60_000 });
    voiceTimes.add({ guildId: G1, userId: USER, ms: 60_000, now: Date.now() - 3 * 60 * 60 * 1000 });
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, "channel:squad1")).toMatchObject(stays("voice"));
    expect(itemOf(plan, "channel:squad2")).toMatchObject({ status: "goes" });
    expect(place.discord.voiceState.mock.calls).toEqual(expect.arrayContaining([[G1, MEMBER], [G1, OTHER]]));
    expect(place.discord.voiceState).toHaveBeenCalledTimes(2);
  });

  it("is a role someone has, or that opens another channel", async () => {
    const { place, page } = await withTemplate();
    place.state.members.set(MEMBER, [place.role("Veteran").id]);
    place.state.channels.push({ id: "700000000000000050", name: "regulars-only", type: ChannelType.GuildText, position: 90, parent_id: null, permission_overwrites: [{ id: place.role("Regular").id, type: 0, allow: "1024", deny: "0" }] });
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, "role:veteran")).toMatchObject(stays("members", { count: 1 }));
    expect(itemOf(plan, "role:regular")).toMatchObject(stays("access", { name: "regulars-only" }));
    // Leveling would lose its rewards, so it starts unticked too.
    expect(itemOf(plan, "feature:leveling")).toMatchObject({ status: "goes", suggested: false, note: "kept" });
    const run = await undoTemplate(page, "gaming");
    expect(run.failed).toEqual([]);
    expect([place.role("Veteran"), place.role("Regular")].every(Boolean)).toBe(true);
    expect(page.saved(Setting.LEVELING)).toMatchObject({ enabled: true });
    expect(place.state.members.get(MEMBER)).toEqual([place.role("Veteran").id]);
  });

  it("starts with a role that opens a channel that stays, for the person to decide", async () => {
    const { place, page } = await withTemplate();
    place.say("staff-chat");
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, "channel:staffChat")).toMatchObject(stays("content"));
    expect(itemOf(plan, "role:moderator")).toMatchObject({ status: "goes", suggested: false, note: "opens", channel: "staff-chat" });
    expect(itemOf(plan, "feature:moderators")).toMatchObject({ status: "goes", suggested: false, note: "kept" });
    expect(itemOf(plan, "role:regular")).toMatchObject({ status: "goes", suggested: true });
    const run = await undoTemplate(page, "gaming", everything);
    expect(run.failed).toEqual([{ id: "channel:staffChat", name: "staff-chat", reason: "inUse" }]);
    expect(place.role("Moderator")).toBeUndefined();
    expect(place.channel("staff-chat").permission_overwrites.map((entry) => entry.id)).toContain(G1);
  });

  it("is a feature someone changed, with its channel and roles", async () => {
    const { place, page } = await withTemplate();
    await page.guildSettings.set(G1, Setting.STARBOARD, { ...page.saved(Setting.STARBOARD), threshold: 5 });
    await page.guildSettings.set(G1, Setting.ROLE_PANELS, [{ ...page.saved(Setting.ROLE_PANELS)[0], title: "Our pings" }]);
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, "feature:starboard")).toMatchObject(stays("changed"));
    expect(itemOf(plan, "channel:highlights")).toMatchObject(stays("rabble", { page: "starboard" }));
    expect(itemOf(plan, "feature:rolePanel")).toMatchObject(stays("changed"));
    expect(itemOf(plan, "channel:roles")).toMatchObject(stays("rabble", { page: "roles" }));
    expect(itemOf(plan, "role:eventPings")).toMatchObject(stays("rabble", { page: "roles" }));
    const run = await undoTemplate(page, "gaming");
    expect(run.failed).toEqual([]);
    expect(page.saved(Setting.STARBOARD)).toMatchObject({ threshold: 5 });
    expect(page.saved(Setting.ROLE_PANELS)).toHaveLength(1);
    expect(place.posted("roles")).toHaveLength(1);
    expect(place.channel("highlights")).toBeDefined();
  });

  it("is a role panel someone else made", async () => {
    const { place, page } = await withTemplate();
    const theirs = { ...page.saved(Setting.ROLE_PANELS)[0], id: 2, channelId: place.channel("general").id, messageId: "600000000000009999", title: "Colours", roles: [{ roleId: "710000000000000077", label: "Red", emoji: null }] };
    await page.guildSettings.set(G1, Setting.ROLE_PANELS, [...page.saved(Setting.ROLE_PANELS), theirs]);
    const run = await undoTemplate(page, "gaming");
    expect(run.failed).toEqual([]);
    expect(page.saved(Setting.ROLE_PANELS)).toEqual([theirs]);
  });

  it("is what another part of Rabble uses", async () => {
    const { place, page } = await withTemplate();
    const [announcements, regular] = [place.channel("announcements").id, place.role("Regular").id];
    page.db.prepare("INSERT INTO stickies (guild_id, channel_id, content, created_by, updated_at) VALUES (?, ?, ?, ?, ?)").run(G1, announcements, "Hi", USER, 1);
    await page.guildSettings.set(G1, Setting.AUTOROLES, [regular]);
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, "channel:announcements")).toMatchObject(stays("rabble", { page: "sticky" }));
    expect(itemOf(plan, "role:regular")).toMatchObject(stays("rabble", { page: "roles" }));
  });

  it("is the ticket panel while a ticket is open", async () => {
    const { place, page } = await withTemplate();
    const tickets = new TicketStore(page.db);
    const ticket = tickets.open({ guildId: G1, userId: MEMBER, subject: "Help" });
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, "feature:tickets")).toMatchObject(stays("tickets"));
    expect(itemOf(plan, "channel:tickets")).toMatchObject(stays("rabble", { page: "tickets" }));
    expect(itemOf(plan, "role:moderator")).toMatchObject(stays("rabble", { page: "tickets" }));
    tickets.close?.(ticket.id, { closedBy: USER });
  });

  it("starts unticked when it was renamed or Rabble has been busy there, and can be ticked", async () => {
    const { place, page } = await withTemplate();
    place.channel("memes").name = "funny-stuff";
    for (let index = 0; index <= FEW_POSTS; index += 1) {
      place.say("welcome", { author: { id: BOT } });
    }
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, "channel:memes")).toMatchObject({ status: "goes", suggested: false, note: "renamed", name: "funny-stuff" });
    expect(itemOf(plan, "channel:welcome")).toMatchObject({ status: "goes", suggested: false, note: "posts", posts: FEW_POSTS + 1 });
    expect(itemOf(plan, "feature:welcome")).toMatchObject({ status: "goes", suggested: false, note: "kept" });
    const run = await undoTemplate(page, "gaming", everything);
    expect(run.failed).toEqual([]);
    expect(place.channel("funny-stuff")).toBeUndefined();
    expect(place.channel("welcome")).toBeUndefined();
  });

  it("is a channel with more in it than Discord shows at once", async () => {
    const { place, page } = await withTemplate();
    for (let index = 0; index < MESSAGES_READ; index += 1) {
      place.say("welcome", { author: { id: BOT } });
    }
    expect(itemOf(await undoPlan(page, "gaming"), "channel:welcome")).toMatchObject(stays("content"));
  });

  it("warns when people have the role that lets them moderate", async () => {
    const { place, page } = await withTemplate();
    place.state.members.set(MEMBER, [place.role("Moderator").id]);
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, "role:moderator")).toMatchObject(stays("members", { count: 1 }));
    expect(itemOf(plan, "feature:moderators")).toMatchObject({ status: "goes", suggested: false, note: "moderators", role: "Moderator" });
    // Tickets were set up with that role too, but aren't about it.
    expect(itemOf(plan, "feature:tickets")).toMatchObject({ status: "goes", suggested: true });
    await undoTemplate(page, "gaming");
    expect(page.saved(Setting.MOD_ROLES)).toEqual([place.role("Moderator").id]);
    expect(page.saved(Setting.TICKETS)).toBeNull();
  });

  it("is a category someone renamed", async () => {
    const { place, page } = await withTemplate();
    place.channel("GAMES").name = "OUR GAMES";
    const run = await undoTemplate(page, "gaming");
    expect(run).toMatchObject({ failed: [], removed: { channels: 17, categories: 2, roles: 6 } });
    expect(place.channel("OUR GAMES")).toBeDefined();
    // Nothing else is left, so there's nothing to undo any more.
    expect((await page.send("GET")).json().templates.some((template) => template.added)).toBe(false);
  });

  it("is a category with a channel in it that isn't the template's", async () => {
    const { place, page } = await withTemplate();
    place.channel("general").parent_id = place.channel("GAMES").id;
    const plan = await undoPlan(page, "gaming");
    expect(plan.categories.find((category) => category.name === "GAMES").status).toBe("stays");
    const run = await undoTemplate(page, "gaming");
    expect(run.removed.categories).toBe(2);
    expect(place.channel("general").parent_id).toBe(place.channel("GAMES").id);
  });
});

describe("undoing a template, when things change on the way", () => {
  // Does something right before the first channel is deleted.
  const beforeDeleting = (place, act) => {
    const deleteChannel = place.discord.deleteChannel.getMockImplementation();
    let done = false;
    return {
      discordExtra: {
        deleteChannel: vi.fn(async (...args) => {
          if (!done) {
            done = true;
            await act();
          }
          return deleteChannel(...args);
        }),
      },
    };
  };

  it("looks into every channel again right before it goes", async () => {
    const place = templateServer();
    const page = await open(place, beforeDeleting(place, () => {
      place.say("events", { author: { id: MEMBER } });
      place.state.members.set(MEMBER, [place.role("Veteran").id]);
    }));
    await addTemplate(page, "gaming", everything);
    const run = await undoTemplate(page, "gaming");
    expect(run.failed).toEqual([
      { id: "channel:events", name: "events", reason: "inUse" },
      // Moderators may write in there, so that channel needs the role.
      { id: "role:moderator", name: "Moderator", reason: "needs" },
      { id: "role:veteran", name: "Veteran", reason: "inUse" },
    ]);
    expect(place.posted("events")).toHaveLength(1);
    expect(place.channel("GAMES")).toBeDefined();
    expect(run.removed).toEqual({ channels: 16, categories: 2, roles: 4 });
  });

  it("asks Discord who has the roles again once, however many roles go and however often the page was opened", async () => {
    // Discord tells that too seldom to ask for every look or every role: a
    // run that asked more often sat waiting on Discord for over a minute.
    const { place, page } = await withTemplate();
    place.discord.roleMemberCounts.mockClear();
    await undoPlan(page, "gaming");
    await undoPlan(page, "gaming");
    const run = await undoTemplate(page, "gaming", everything);
    expect(run.removed.roles).toBeGreaterThan(1);
    const fresh = place.discord.roleMemberCounts.mock.calls.filter(([, options]) => options?.fresh);
    expect(fresh).toHaveLength(1);
  });

  it("keeps a role that opens a channel someone just wrote in", async () => {
    const place = templateServer();
    const page = await open(place, beforeDeleting(place, () => place.say("staff-chat")));
    await addTemplate(page, "gaming", everything);
    const run = await undoTemplate(page, "gaming");
    expect(run.failed).toEqual([
      { id: "channel:staffChat", name: "staff-chat", reason: "inUse" },
      { id: "role:moderator", name: "Moderator", reason: "needs" },
    ]);
    expect(place.role("Moderator")).toBeDefined();
  });

  it("keeps a voice channel someone just joined", async () => {
    const place = templateServer();
    const page = await open(place, beforeDeleting(place, () => {
      place.state.voice.set(MEMBER, place.channel("Squad 2").id);
      new VoiceTimeStore(page.db).add({ guildId: G1, userId: MEMBER, ms: 1000 });
    }));
    await addTemplate(page, "gaming", everything);
    const run = await undoTemplate(page, "gaming");
    expect(run.failed).toEqual([{ id: "channel:squad2", name: "Squad 2", reason: "inUse" }]);
    expect(place.channel("Squad 2")).toBeDefined();
  });

  it("keeps the channel of a ticket opened while the panel was being taken down", async () => {
    const place = templateServer();
    const deleteMessage = place.discord.deleteMessage.getMockImplementation();
    const page = await open(place, {
      discordExtra: {
        deleteMessage: vi.fn(async (channelId, messageId) => {
          place.state.threads.push({ id: "1", parent_id: channelId, type: ChannelType.PrivateThread, archived: false });
          return deleteMessage(channelId, messageId);
        }),
      },
    });
    await addTemplate(page, "support", everything);
    const run = await undoTemplate(page, "support");
    expect(run.failed[0]).toEqual({ id: "channel:tickets", name: "open-a-ticket", reason: "inUse" });
    expect(place.channel("open-a-ticket")).toBeDefined();
  });

  it("doesn't mind something being deleted by hand first", async () => {
    const place = templateServer();
    // Discord's list of channels can be a moment old.
    let old = null;
    const page = await open(place, {
      ...beforeDeleting(place, async () => {
        old = structuredClone(place.state.channels);
        place.state.channels = place.state.channels.filter((channel) => channel.name !== "events");
        place.state.guild.roles = place.state.guild.roles.filter((role) => role.name !== "Veteran");
      }),
    });
    page.discord.channels.mockImplementation(async () => structuredClone(old ?? place.state.channels));
    await addTemplate(page, "gaming", everything);
    const run = await undoTemplate(page, "gaming");
    expect(run).toMatchObject({ failed: [], removed: { channels: 17, categories: 3, roles: 6 } });
    expect(place.channel("GAMES")).toBeUndefined();
  });

  it("forgets what was deleted or switched off by hand", async () => {
    const { place, page } = await withTemplate();
    const gone = place.channel("memes").id;
    place.state.channels = place.state.channels.filter((channel) => channel.id !== gone);
    await page.guildSettings.clear(G1, Setting.WELCOME_CHANNEL);
    const plan = await undoPlan(page, "gaming");
    expect([itemOf(plan, "channel:memes"), itemOf(plan, "feature:welcome")]).toEqual([undefined, undefined]);
    await undoTemplate(page, "gaming", () => ["channel:squad1"]);
    const state = templateState(page.guildSettings, G1);
    expect([state.channels.memes, state.by[gone], state.on.welcome]).toEqual([undefined, undefined, undefined]);
  });

  it("leaves a feature someone changes meanwhile, and what works with it", async () => {
    const place = templateServer();
    const page = await open(place);
    await addTemplate(page, "gaming", everything);
    const clear = page.guildSettings.clear.bind(page.guildSettings);
    vi.spyOn(page.guildSettings, "clear").mockImplementation(async (guildId, setting) => {
      if (setting === Setting.LOGS_CHANNEL) {
        await page.guildSettings.set(G1, Setting.STARBOARD, { ...page.saved(Setting.STARBOARD), emoji: "🔥" });
      }
      return clear(guildId, setting);
    });
    const run = await undoTemplate(page, "gaming");
    expect(run.failed).toEqual([
      { id: "feature:starboard", name: null, reason: "inUse" },
      { id: "channel:highlights", name: "highlights", reason: "needs" },
      // Its permissions name that role.
      { id: "role:moderator", name: "Moderator", reason: "needs" },
    ]);
    expect(page.saved(Setting.STARBOARD)).toMatchObject({ emoji: "🔥", channelId: place.channel("highlights").id });
  });

  it("stops after three problems in a row, and can go on later", async () => {
    const { place, page } = await withTemplate();
    const problem = Object.assign(new Error("Internal Server Error"), { status: 500 });
    const deleteChannel = place.discord.deleteChannel.getMockImplementation();
    page.discord.deleteChannel.mockRejectedValue(problem);
    const run = await undoTemplate(page, "gaming");
    expect(run).toMatchObject({ state: "done", stopped: true, removed: { channels: 0, categories: 0, roles: 5 } });
    expect(page.discord.deleteChannel).toHaveBeenCalledTimes(3);
    expect(new Set(run.failed.map((item) => item.reason))).toEqual(new Set(["unknown", "stopped", "needs"]));
    page.discord.deleteChannel.mockImplementation(deleteChannel);
    const rest = await undoTemplate(page, "gaming");
    expect(rest).toMatchObject({ failed: [], removed: { channels: 17, categories: 3, roles: 1 } });
    expect(place.channel("rabble-logs")).toBeUndefined();
  });

  it("stops tidily when the dashboard closes, and can go on after", async () => {
    const place = templateServer();
    const deleteChannel = place.discord.deleteChannel.getMockImplementation();
    let deleted = 0;
    let closed;
    const page = await open(place, {
      discordExtra: {
        deleteChannel: vi.fn(async (...args) => {
          if ((deleted += 1) === 4) {
            closed = dash.app.close();
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          return deleteChannel(...args);
        }),
      },
    });
    await addTemplate(page, "gaming", everything);
    const plan = await undoPlan(page, "gaming");
    await page.send("POST", "/gaming/undo", { items: everything(plan) });
    await vi.waitFor(() => expect(closed).toBeDefined());
    await closed;
    expect(deleted).toBe(4);
    const state = templateState(dash.guildSettings, G1);
    expect(state.last).toMatchObject({ template: "gaming", finished: false, undo: true });
    expect(Object.keys(state.channels)).toHaveLength(16);
    expect(state.on).toEqual({});
  });

  it("does one thing at a time in a server", async () => {
    const place = templateServer();
    const deleteChannel = place.discord.deleteChannel.getMockImplementation();
    let go;
    const gate = new Promise((resolve) => (go = resolve));
    const page = await open(place, { discordExtra: { deleteChannel: vi.fn(async (...args) => gate.then(() => deleteChannel(...args))) } });
    await addTemplate(page, "gaming");
    const items = ["channel:memes"];
    expect((await page.send("POST", "/gaming/undo", { items })).statusCode).toBe(202);
    for (const path of ["/gaming/undo", "/support"]) {
      const second = await page.send("POST", path, { items: ["channel:squad1", "role:moderator"] });
      expect([second.statusCode, second.json().error], path).toEqual([409, "running"]);
    }
    expect((await page.send("GET")).json().run).toMatchObject({ undo: true, template: "gaming", state: "running", total: 1 });
    go();
    await vi.waitFor(async () => expect((await page.run()).state).toBe("done"));
  });

  it("gives up when Discord keeps it waiting, and deletes nothing behind the page's back", async () => {
    const place = templateServer();
    const roleMemberCounts = place.discord.roleMemberCounts.getMockImplementation();
    let answerNow;
    let slow = false;
    const waiting = new Promise((resolve) => (answerNow = resolve));
    const answerLate = async (...args) => {
      if (slow) {
        await waiting;
      }
      return roleMemberCounts(...args);
    };
    const page = await open(place, { dashboardExtra: { templateStartWaitMs: 40 }, discordExtra: { roleMemberCounts: vi.fn(answerLate) } });
    await addTemplate(page, "gaming");
    const added = await page.run();
    slow = true;
    const answer = await page.send("POST", "/gaming/undo", { items: ["channel:memes"] });
    expect([answer.statusCode, answer.json().key]).toEqual([503, "api_templateNoAnswer"]);
    // Discord answers after all. The person was told it didn't work, so nothing goes.
    slow = false;
    answerNow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await page.run()).toEqual(added);
    expect(place.discord.deleteChannel).not.toHaveBeenCalled();
    expect(place.channel("memes")).toBeDefined();
    // Trying again works.
    const run = await undoTemplate(page, "gaming", () => ["channel:memes"]);
    expect(run.removed).toMatchObject({ channels: 1 });
    expect(place.channel("memes")).toBeUndefined();
  });
});

describe("who can undo a template, and what Rabble needs for it", () => {
  it("is for people who manage the server", async () => {
    const page = await open(templateServer());
    for (const [method, body] of [["GET"], ["POST", { items: [] }]]) {
      expect((await page.send(method, "/gaming/undo", body, G2)).statusCode, method).toBe(403);
      expect((await page.sendAs({}, method, templatesUrl("/gaming/undo"), body)).statusCode, method).toBe(401);
      expect((await page.send(method, "/nope/undo", body)).statusCode, method).toBe(404);
    }
  });

  it("lets a developer look, not act", async () => {
    const place = templateServer({ ownerId: OTHER });
    const page = await open(place, { permissions: 0n, developerIds: [USER] });
    expect((await page.send("GET", "/gaming/undo")).statusCode).toBe(200);
    expect((await page.send("POST", "/gaming/undo", { items: ["channel:memes"] })).statusCode).toBe(403);
    expect(place.discord.deleteChannel).not.toHaveBeenCalled();
  });

  it("only takes away what the person could delete in Discord too", async () => {
    // Manage Server opens the dashboard, but doesn't delete channels.
    const place = templateServer({ ownerId: OTHER, roles: [{ id: "710000000000000001", name: "Helper", permissions: String(bits("ManageGuild", "ManageRoles")) }], members: { [USER]: ["710000000000000001"] } });
    const page = await open(place, { permissions: bits("ManageGuild") });
    await addTemplate(page, "gaming", everything);
    const plan = await undoPlan(page, "gaming");
    expect(plan.missing).toEqual([]);
    expect(itemOf(plan, "channel:memes")).toMatchObject(stays("notYou"));
    // New roles go at the bottom, so below theirs.
    expect(itemOf(plan, "role:regular")).toMatchObject({ status: "goes" });
    place.role("Regular").position = 50;
    place.role("Rabble").position = 60;
    expect(itemOf(await undoPlan(page, "gaming"), "role:regular")).toMatchObject(stays("notYou"));
  });

  it("says what Rabble may not touch", async () => {
    const { place, page } = await withTemplate();
    place.channel("memes").permission_overwrites = [{ id: "500000000000000001", type: 0, allow: "0", deny: String(bits("ViewChannel")) }];
    place.role("Regular").position = 80;
    const plan = await undoPlan(page, "gaming");
    expect(itemOf(plan, "channel:memes")).toMatchObject(stays("notRabble"));
    expect(itemOf(plan, "role:regular")).toMatchObject(stays("notRabble"));
  });

  it("needs its permissions first", async () => {
    const { place, page } = await withTemplate();
    place.role("Rabble").permissions = String(BigInt(place.role("Rabble").permissions) & ~bits("ManageRoles", "ManageChannels"));
    const plan = await undoPlan(page, "gaming");
    expect(plan.missing).toEqual(["ManageChannels", "ManageRoles"]);
    const refused = await page.send("POST", "/gaming/undo", { items: ["channel:memes"] });
    expect([refused.statusCode, refused.json().error, refused.json().missing]).toEqual([409, "missing-permissions", plan.missing]);
    expect(place.discord.deleteChannel).not.toHaveBeenCalled();
    // Nothing to undo needs no permissions.
    expect((await undoPlan(page, "creator")).missing).toEqual([]);
  });

  it("refuses when there's nothing to do, or no answer from Discord", async () => {
    const { place, page } = await withTemplate();
    const refused = async (items) => {
      const answer = await page.send("POST", "/gaming/undo", { items });
      return [answer.statusCode, answer.json().error];
    };
    expect(await refused("everything")).toEqual([400, "bad-items"]);
    expect(await refused(["channel:nope"])).toEqual([409, "nothing-to-undo"]);
    page.discord.activeThreads.mockRejectedValue(Object.assign(new Error("Bad Gateway"), { status: 502 }));
    expect(await refused(["channel:memes"])).toEqual([503, "discord-unavailable"]);
    expect((await page.send("GET", "/gaming/undo")).statusCode).toBe(503);
    expect(place.discord.deleteChannel).not.toHaveBeenCalled();
  });

  it("keeps a channel Discord doesn't open", async () => {
    const { place, page } = await withTemplate();
    const channelMessages = place.discord.channelMessages.getMockImplementation();
    const rules = place.channel("rules").id;
    page.discord.channelMessages.mockImplementation(async (guildId, channelId, limit) => {
      if (channelId === rules) {
        throw Object.assign(new Error("Bad Gateway"), { status: 502 });
      }
      return channelMessages(guildId, channelId, limit);
    });
    expect(itemOf(await undoPlan(page, "gaming"), "channel:rules")).toMatchObject(stays("unknown"));
  });
});

describe("the Undo button on the Activity page", () => {
  it("and undoing the template go together, in either order", async () => {
    const { place, page } = await withTemplate("community");
    const [entry] = await page.activity();
    const undone = await page.sendAs(page.cookies, "POST", `/api/guilds/${G1}/activity/${entry.id}/undo`);
    expect(undone.statusCode, undone.body).toBe(200);
    // The settings are back already, so only the rest is left: nothing counts as changed.
    const plan = await undoPlan(page, "community");
    expect(planItems(plan).filter((item) => item.status !== "goes")).toEqual([]);
    const run = await undoTemplate(page, "community");
    expect(run.failed).toEqual([]);
    expect(place.channel("welcome")).toBeUndefined();
  });
});

describe("templates added before undoing was possible", () => {
  // What version 3.94 saved.
  const asBefore = async (page) => {
    const { channels, roles, last } = page.saved(Setting.SERVER_TEMPLATE);
    const { undo, ...rest } = last;
    await page.guildSettings.set(G1, Setting.SERVER_TEMPLATE, { channels, roles, last: rest });
  };
  const upgrade = (page) => upgradeTemplateStates({ guildSettings: page.guildSettings, activity: new ActivityStore(page.db), sentMessages: new SentMessageStore(page.db) });

  it.each(SERVER_TEMPLATES.map(({ id }) => id))("can be undone too: %s", async (id) => {
    const { page } = await withTemplate(id);
    const state = templateState(page.guildSettings, G1);
    await asBefore(page);
    expect(await upgrade(page)).toBe(1);
    expect(templateState(page.guildSettings, G1)).toEqual(state);
    // Only once.
    expect(await upgrade(page)).toBe(0);
    const plan = await undoPlan(page, id);
    expect(planItems(plan).every((item) => item.status === "goes" && item.suggested)).toBe(true);
    expect((await undoTemplate(page, id)).failed).toEqual([]);
  });

  it("are told apart when there are several", async () => {
    const { page } = await withTemplate("support");
    await addTemplate(page, "gaming", everything);
    const state = templateState(page.guildSettings, G1);
    await asBefore(page);
    await upgrade(page);
    expect(templateState(page.guildSettings, G1)).toEqual(state);
  });

  it("keep what someone made their own since", async () => {
    const { place, page } = await withTemplate();
    await page.guildSettings.set(G1, Setting.TICKET_PANEL, { ...page.saved(Setting.TICKET_PANEL), title: "Talk to us" });
    await page.guildSettings.set(G1, Setting.ROLE_PANELS, [{ ...page.saved(Setting.ROLE_PANELS)[0], roles: [{ roleId: "710000000000000077", label: "Red", emoji: null }] }]);
    await page.guildSettings.set(G1, Setting.WELCOME_CHANNEL, place.channel("general").id);
    await asBefore(page);
    await upgrade(page);
    const plan = await undoPlan(page, "gaming");
    expect([itemOf(plan, "feature:tickets"), itemOf(plan, "feature:rolePanel")]).toEqual([undefined, undefined]);
    expect(itemOf(plan, "feature:welcome")).toMatchObject(stays("changed"));
    expect(itemOf(plan, "channel:tickets")).toMatchObject(stays("rabble", { page: "tickets" }));
    expect(itemOf(plan, "channel:roles")).toMatchObject(stays("rabble", { page: "roles" }));
    expect(itemOf(plan, "feature:logs")).toMatchObject({ status: "goes", suggested: true });
  });

  it("are upgraded when the dashboard starts, and nothing else is touched", async () => {
    const { page } = await withTemplate("creator");
    // Added, but its entry is gone from the Activity page: the last run still says which it was.
    page.db.prepare("DELETE FROM dashboard_activity").run();
    const settings = page.guildSettings.all(G1);
    await asBefore(page);
    await upgrade(page);
    expect(templateState(page.guildSettings, G1).by).toEqual(settings[Setting.SERVER_TEMPLATE].by);
    expect({ ...page.guildSettings.all(G1), [Setting.SERVER_TEMPLATE]: null }).toEqual({ ...settings, [Setting.SERVER_TEMPLATE]: null });
  });
});

describe("the page's words for undoing", () => {
  const PAGES = [...pageSource().matchAll(/\{ id: "(\w+)", icon: "/g)].map(([, id]) => id);

  it("say why something stays, or starts unticked", () => {
    for (const why of [...Object.values(Use), ...Object.values(Stay)]) {
      expect(ENGLISH[`templateStays_${why}`], why).toBeTruthy();
    }
    for (const note of Object.values(UndoNote)) {
      expect(ENGLISH[`templateUndoNote_${note}`], note).toBeTruthy();
    }
  });

  it("lead to the page that uses a channel or role", () => {
    const everySetting = Object.fromEntries(Object.values(Setting).map((setting, index) => [setting, `7${String(index).padStart(17, "0")}`]));
    const pages = [...settingsUse(everySetting).values(), ...TABLES].map(({ page }) => page).filter(Boolean);
    expect(pages.length).toBeGreaterThan(50);
    expect([...new Set(pages)].filter((page) => !PAGES.includes(page) || !ENGLISH[`page_${page}`])).toEqual([]);
  });

  it("name features in the logs as the page does", () => {
    for (const [key, name] of Object.entries(FEATURE_NAMES)) {
      expect(ENGLISH[`templateFeature_${key}`] ?? ENGLISH[`page_${FEATURE_PAGE[key]}`], key).toBe(name);
    }
    expect(Object.keys(FEATURE_NAMES).sort()).toEqual(Object.values(Feature).sort());
    expect(Object.keys(FEATURE_SETTINGS).sort()).toEqual(Object.values(Feature).sort());
  });
});

// A new table that points at channels or roles has to be looked at before a
// template is undone, or deliberately not.
it("every table with channels or roles in it is looked at, or left out for a reason", () => {
  const LEFT_OUT = {
    // Looked at another way.
    sent_messages: "messages written on the Embeds page keep their channel",
    temp_roles: "who has a role now is asked from Discord",
    temp_voice_channels: "they're channels in the category, which keeps it",
    counting_state: "the game's channel is a setting",
    calendar_posts: "the posts themselves keep their channel",
    // What happened, not what's in use.
    ai_action_requests: "", applications: "", ban_appeals: "", bot_problems: "", cases: "", message_reports: "", quotes: "", recent_messages: "", starboard_posts: "",
    // Comes back by itself, or falls away.
    saved_roles: "for members who left", channel_timers: "undoes a slowmode or lock",
  };
  const db = openDatabase();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name);
  const pointing = tables.filter((table) => db.prepare(`PRAGMA table_info(${table})`).all().some((column) => /(channel|role)_ids?$/.test(column.name)));
  expect(pointing.sort()).toEqual([...TABLES.map(({ table }) => table), ...Object.keys(LEFT_OUT)].sort());
  for (const { table, columns } of TABLES) {
    const there = db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
    const wanted = there.filter((column) => /(channel|role)_ids?$/.test(column));
    expect([...columns].sort(), table).toEqual(wanted.sort());
  }
  db.close();
});
