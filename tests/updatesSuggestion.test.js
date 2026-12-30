// The channel for Rabble updates in a server that hasn't picked one: where
// Discord already posts for a Community server's moderators
// (src/news/updatesSuggestion.js).
import { ChannelType } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CustomBotStore } from "../src/customBots/customBotStore.js";
import { useGuildScope } from "../src/guilds/guildScope.js";
import { turnUpdatesOff } from "../src/news/updatesChoice.js";
import { automaticUpdatesChannel, suggestedUpdatesChannel, suggestUpdatesChannel, updatesTarget } from "../src/news/updatesSuggestion.js";
import { apiPermissionReader } from "../src/permissions/apiPermissions.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { closeDatabase } from "../src/storage/database.js";
import { ALL, bits, BOT, channel, community, communityApi, communityGuild, GENERAL, HELPERS, hidden, letIn, lets, RABBLE, SAFETY, staffChannel, UPDATES } from "./helpers/communityServer.js";
import { dashboardSource } from "./helpers/pageSource.js";
import { G1, G2, proDashboard, USER } from "./helpers/proDashboard.js";

describe("the suggested channel for Rabble updates", () => {
  const me = { roles: [RABBLE], user: { id: BOT } };
  const suggest = (channels, { guild = community(), guildSettings = new GuildSettings(), member = me } = {}) =>
    suggestUpdatesChannel({ guildSettings, guildId: G1, guild, channels, reader: apiPermissionReader({ guildId: G1, guild, channels, me: member }) });

  it("is the community updates channel, or else the one for safety notifications", () => {
    const both = [staffChannel(SAFETY, letIn), staffChannel(UPDATES, letIn)];
    expect(suggest(both)).toEqual({ channelId: UPDATES, missing: [] });
    expect(suggest(both, { guild: community({ public_updates_channel_id: null }) })).toEqual({ channelId: SAFETY, missing: [] });
    // Servers often use one channel for both.
    expect(suggest(both, { guild: community({ safety_alerts_channel_id: UPDATES }) })).toEqual({ channelId: UPDATES, missing: [] });
    expect(suggest(both, { guild: community({ public_updates_channel_id: null, safety_alerts_channel_id: null }) })).toBeNull();
  });

  it("is only for Community servers", () => {
    expect(suggest([staffChannel(UPDATES, letIn)], { guild: community({ features: ["NEWS"] }) })).toBeNull();
    expect(suggest([staffChannel(UPDATES, letIn)], { guild: community({ features: undefined }) })).toBeNull();
  });

  it("is never one that regular members can see", async () => {
    expect(suggest([channel(UPDATES), channel(SAFETY)])).toBeNull();
    expect(suggest([channel(UPDATES), staffChannel(SAFETY, letIn)])).toEqual({ channelId: SAFETY, missing: [] });
    // A role without moderator permissions counts as members, unless the server says it's staff.
    const withHelpers = [staffChannel(UPDATES, letIn, lets(HELPERS, "ViewChannel")), channel(SAFETY)];
    expect(suggest(withHelpers)).toBeNull();
    for (const [setting, value] of [
      [Setting.STAFF_ROLES, [HELPERS]],
      [Setting.MOD_ROLES, [HELPERS]],
      [Setting.DASHBOARD_ROLES, [HELPERS]],
    ]) {
      const guildSettings = new GuildSettings();
      await guildSettings.set(G1, setting, value);
      expect(suggest(withHelpers, { guildSettings }), setting).toEqual({ channelId: UPDATES, missing: [] });
    }
  });

  it("says what Rabble needs there, and prefers a channel it can already post in", () => {
    // Discord leaves channels Rabble can't see out of the list.
    expect(suggest([channel(GENERAL)])).toEqual({ channelId: UPDATES, missing: ALL });
    expect(suggest([staffChannel(SAFETY, letIn)])).toEqual({ channelId: SAFETY, missing: [] });
    const quiet = { ...letIn, deny: bits("SendMessages") };
    expect(suggest([staffChannel(UPDATES, quiet)], { guild: community({ safety_alerts_channel_id: null }) })).toEqual({ channelId: UPDATES, missing: ["SendMessages"] });
    // Neither is ready: the first one is still the first.
    expect(suggest([staffChannel(UPDATES, quiet), staffChannel(SAFETY, quiet)])).toEqual({ channelId: UPDATES, missing: ["SendMessages"] });
    // Discord didn't say what Rabble may do: it's in the list, so Rabble can see it at least.
    expect(suggest([staffChannel(UPDATES, letIn)], { member: null })).toEqual({ channelId: UPDATES, missing: [] });
  });

  it("is a channel the picker offers", () => {
    expect(suggest([{ ...staffChannel(UPDATES, letIn), type: ChannelType.GuildVoice }], { guild: community({ safety_alerts_channel_id: null }) })).toBeNull();
    expect(suggest([{ ...staffChannel(UPDATES, letIn), type: ChannelType.GuildAnnouncement }])).toEqual({ channelId: UPDATES, missing: [] });
  });
});

describe("the suggested channel in the bot", () => {
  const suggested = (guild) => suggestedUpdatesChannel(guild, new GuildSettings())?.id;

  it("is picked the same way", () => {
    expect(suggested(communityGuild([staffChannel(UPDATES, letIn), staffChannel(SAFETY, letIn)]))).toBe(UPDATES);
    expect(suggested(communityGuild([channel(UPDATES), staffChannel(SAFETY, letIn)]))).toBe(SAFETY);
    expect(suggested(communityGuild([channel(UPDATES), channel(SAFETY)]))).toBeUndefined();
    expect(suggested(communityGuild([staffChannel(UPDATES, letIn)], { features: [] }))).toBeUndefined();
    expect(suggested(communityGuild([], { public_updates_channel_id: null, safety_alerts_channel_id: null }))).toBeUndefined();
  });

  it("can be one that's hidden from Rabble, when there's none it can post in", () => {
    expect(suggested(communityGuild([hidden(UPDATES), hidden(SAFETY)]))).toBe(UPDATES);
    expect(suggested(communityGuild([hidden(UPDATES), staffChannel(SAFETY, letIn)]))).toBe(SAFETY);
  });
});

describe("updates that start by themselves", () => {
  afterEach(() => useGuildScope(null));
  const automatic = (guild, guildSettings = new GuildSettings()) => automaticUpdatesChannel(guild, guildSettings)?.id;
  const open = [staffChannel(UPDATES, letIn), channel(GENERAL)];

  it("go where Discord posts for the moderators, when Rabble can already post there", () => {
    expect(automatic(communityGuild(open))).toBe(UPDATES);
    expect(updatesTarget(communityGuild(open), new GuildSettings())).toEqual({ channelId: UPDATES, automatic: true });
    // An administrator sees every channel.
    const admin = community().roles.map((role) => (role.id === RABBLE ? { ...role, permissions: bits("Administrator") } : role));
    expect(automatic(communityGuild([staffChannel(UPDATES)], { roles: admin }))).toBe(UPDATES);
  });

  it.each([
    ["a channel Rabble can't see", [hidden(UPDATES), hidden(SAFETY)]],
    ["one it can see but not post in", [staffChannel(UPDATES, { ...letIn, deny: bits("SendMessages") })]],
    ["one members can see", [channel(UPDATES), channel(SAFETY)]],
    ["any other channel", [channel(GENERAL)]],
  ])("never go to %s", (name, channels) => {
    const guild = communityGuild(channels);
    expect(automatic(guild)).toBeUndefined();
    expect(updatesTarget(guild, new GuildSettings())).toBeNull();
  });

  it("don't start without knowing what Rabble may do there", () => {
    const guild = communityGuild(open);
    guild.members.cache.delete(BOT);
    expect(automatic(guild)).toBeUndefined();
  });

  it("don't start in a server without Community", () => {
    expect(automatic(communityGuild(open, { features: [] }))).toBeUndefined();
  });

  it("stop as soon as the server chooses", async () => {
    const guild = communityGuild(open);
    const guildSettings = new GuildSettings();
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, GENERAL);
    expect(automatic(guild, guildSettings)).toBeUndefined();
    expect(updatesTarget(guild, guildSettings)).toEqual({ channelId: GENERAL, automatic: false });
    await turnUpdatesOff(guildSettings, G1);
    expect(automatic(guild, guildSettings)).toBeUndefined();
    expect(updatesTarget(guild, guildSettings)).toBeNull();
  });

  it("never start in a server's own bot, which posts where it's told to", async () => {
    const guild = communityGuild(open);
    const guildSettings = new GuildSettings();
    useGuildScope((guildId) => guildId === G1, { custom: true });
    expect(updatesTarget(guild, guildSettings)).toBeNull();
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, UPDATES);
    expect(updatesTarget(guild, guildSettings)).toEqual({ channelId: UPDATES, automatic: false });
    // Rabble itself, for every server without a bot of its own.
    await guildSettings.clear(G1, Setting.UPDATES_CHANNEL);
    useGuildScope(() => true);
    expect(updatesTarget(guild, guildSettings)).toEqual({ channelId: UPDATES, automatic: true });
  });
});

describe("the suggested channel on the dashboard", () => {
  let dashboard;
  afterEach(async () => {
    await dashboard?.app.close();
    closeDatabase(dashboard?.db);
  });

  async function open(channels, { guild = {}, ...discordExtra } = {}) {
    dashboard = await proDashboard({ discordExtra: { ...communityApi(channels, guild), ...discordExtra } });
    const cookies = await dashboard.login();
    return (path = "", guildId = G1) => dashboard.send(cookies, "GET", `/api/guilds/${guildId}${path}`);
  }

  it("comes with the server until a channel is picked", async () => {
    const get = await open([staffChannel(UPDATES, letIn)]);
    // `automatic`: until the server chooses, updates go there by themselves.
    expect((await get()).json().updatesSuggestion).toEqual({ channelId: UPDATES, missing: [], automatic: true });
    // Someone who only sees the cases isn't told.
    expect((await get("", G2)).json().updatesSuggestion ?? null).toBeNull();
    await dashboard.guildSettings.set(G1, Setting.UPDATES_CHANNEL, GENERAL);
    expect((await get()).json().updatesSuggestion).toBeNull();
    expect((await get("/updates-suggestion")).json().suggestion).toBeNull();
  });

  it("asks Discord nothing extra for a server without one", async () => {
    const get = await open([channel(GENERAL)], { guild: { features: [] } });
    expect((await get()).json().updatesSuggestion).toBeNull();
    expect(dashboard.discord.botMember).not.toHaveBeenCalled();
  });

  it("still opens the server when Discord doesn't say what Rabble may do", async () => {
    const botMember = vi.fn(async () => {
      throw new Error("Discord is having a moment");
    });
    const get = await open([channel(GENERAL)], { botMember });
    expect((await get()).json()).toMatchObject({ updatesSuggestion: { channelId: UPDATES, missing: ALL, automatic: false }, channels: [{ id: GENERAL }] });
  });

  it("doesn't say updates start by themselves where the server's own bot is running", async () => {
    const get = await open([staffChannel(UPDATES, letIn)]);
    const customBots = new CustomBotStore(dashboard.db, { key: Buffer.alloc(32, 7) });
    customBots.save(G1, { ownerId: USER, appId: "200000000000000001", botUserId: "200000000000000001", name: "Butterfly", token: "token" });
    customBots.heartbeat(G1, { inGuild: true });
    expect((await get()).json().updatesSuggestion).toEqual({ channelId: UPDATES, missing: [], automatic: false });
    customBots.stopped(G1);
    expect((await get()).json().updatesSuggestion.automatic).toBe(true);
  });

  it("can be checked again right after Rabble was let in", async () => {
    const channels = [channel(GENERAL)];
    // The kept member would be out of date here, like the kept channels.
    const settleGuild = vi.fn(async () => channels.push(staffChannel(UPDATES, letIn)));
    const get = await open(channels, { settleGuild, botMemberKept: vi.fn(async () => ({ roles: [] })) });
    expect((await get()).json().updatesSuggestion).toEqual({ channelId: UPDATES, missing: ALL, automatic: true });
    const again = (await get("/updates-suggestion")).json();
    expect(settleGuild).toHaveBeenCalledWith(G1);
    expect(dashboard.discord.botMember).toHaveBeenCalledWith(G1);
    expect(again.suggestion).toEqual({ channelId: UPDATES, missing: [], automatic: true });
    expect(again.channels.map(({ id }) => id).sort()).toEqual([UPDATES, GENERAL]);
    // Only for people who can change it.
    expect((await get("/updates-suggestion", G2)).statusCode).toBe(403);
    expect((await dashboard.app.inject({ method: "GET", url: `/api/guilds/${G1}/updates-suggestion` })).statusCode).toBe(401);
  });

  it("is where the pickers start when Rabble can post there, and one click away on the Logging page after a no", () => {
    const page = dashboardSource();
    expect(page).toContain("const suggestedUpdates = (data) => (data.updatesSuggestion?.missing.length === 0 ? data.updatesSuggestion.channelId : null);");
    expect(page).toContain("const forStaff = [suggestedUpdates(data), settings.weeklyReportChannelId,");
    expect(page).toContain("updatesUndecided(data) ? suggestedUpdates(data) : (settings.updatesChannelId ?? NO_UPDATES)");
    expect(page).toContain("updatesSuggestionNote(data, updates.select, { onChecked: updates.label })");
  });

  it("is named as where updates go only while they really go there", () => {
    const page = dashboardSource();
    expect(page).toContain("const updatesUndecided = ({ settings }) => !settings.updatesChannelId && settings.rabbleUpdates !== false;");
    expect(page).toContain("const automaticUpdates = (data) => (data.updatesSuggestion?.automatic ? suggestedUpdates(data) : null);");
    expect(page).toContain('select.value === "" ? Boolean(automaticUpdates(data)) : updatesUndecided(data) && select.value === automaticUpdates(data)');
    // The Logging page says so in the picker itself, and saves a choice only once someone makes one.
    expect(page).toContain('automatic ? t("updatesAutomatic", { channel: warnChannelName(data, automatic) }) : t("updatesUndecided")');
    expect(page).toContain('rabbleUpdates: () => ({ "": true, [NO_UPDATES]: false })[updates.select.value] ?? null');
  });
});
