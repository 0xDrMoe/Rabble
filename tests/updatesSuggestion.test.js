// The channel suggested for Rabble updates: where Discord already posts for a
// Community server's moderators (src/news/updatesSuggestion.js).
import { ChannelFlags, ChannelType, Client, PermissionFlagsBits } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { suggestedUpdatesChannel, suggestUpdatesChannel } from "../src/news/updatesSuggestion.js";
import { apiPermissionReader } from "../src/permissions/apiPermissions.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { closeDatabase } from "../src/storage/database.js";
import { dashboardSource } from "./helpers/pageSource.js";
import { G1, G2, proDashboard, USER } from "./helpers/proDashboard.js";

const UPDATES = "800000000000000001";
const SAFETY = "800000000000000002";
const GENERAL = "800000000000000003";
const BOT = "100000000000000001";
const RABBLE = "700000000000000001";
const MODS = "700000000000000002";
const HELPERS = "700000000000000003";
const ALL = ["ViewChannel", "SendMessages", "EmbedLinks"];

const bits = (...names) => String(names.reduce((sum, name) => sum | PermissionFlagsBits[name], 0n));
const role = (id, name, permissions, extra = {}) => ({ id, name, permissions, position: 1, managed: false, colors: {}, flags: 0, ...extra });
const roles = [
  role(G1, "@everyone", bits(...ALL), { position: 0 }),
  role(RABBLE, "Rabble", bits(...ALL), { managed: true }),
  role(MODS, "Mods", bits("KickMembers")),
  role(HELPERS, "Helpers", "0"),
];
const lets = (id, ...names) => ({ id, type: 0, allow: bits(...names), deny: "0" });
const channel = (id, ...overwrites) => ({ id, name: `channel-${id.at(-1)}`, type: ChannelType.GuildText, position: 0, permission_overwrites: overwrites });
const closed = { id: G1, type: 0, allow: "0", deny: bits("ViewChannel") };
// Closed to members, open to the moderators, and to Rabble when it was let in.
const staffChannel = (id, ...overwrites) => channel(id, closed, lets(MODS, "ViewChannel"), ...overwrites);
const letIn = lets(RABBLE, "ViewChannel");
const community = (extra = {}) => ({ features: ["COMMUNITY"], public_updates_channel_id: UPDATES, safety_alerts_channel_id: SAFETY, roles, ...extra });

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
  // A real discord.js server, from what Discord's gateway sends.
  function server(channels, extra = {}) {
    const client = new Client({ intents: [] });
    client.user = { id: BOT };
    return client.guilds._add({ id: G1, name: "Server", ...community(extra), channels, members: [{ user: { id: BOT, username: "Rabble", discriminator: "0" }, roles: [RABBLE], flags: 0 }] });
  }
  const hidden = (id) => ({ ...channel(id, closed), name: "___hidden___", flags: ChannelFlags.ChannelObfuscated });
  const suggested = (guild) => suggestedUpdatesChannel(guild, new GuildSettings())?.id;

  it("is picked the same way", () => {
    expect(suggested(server([staffChannel(UPDATES, letIn), staffChannel(SAFETY, letIn)]))).toBe(UPDATES);
    expect(suggested(server([channel(UPDATES), staffChannel(SAFETY, letIn)]))).toBe(SAFETY);
    expect(suggested(server([channel(UPDATES), channel(SAFETY)]))).toBeUndefined();
    expect(suggested(server([staffChannel(UPDATES, letIn)], { features: [] }))).toBeUndefined();
    expect(suggested(server([], { public_updates_channel_id: null, safety_alerts_channel_id: null }))).toBeUndefined();
  });

  it("can be one that's hidden from Rabble, when there's none it can post in", () => {
    expect(suggested(server([hidden(UPDATES), hidden(SAFETY)]))).toBe(UPDATES);
    expect(suggested(server([hidden(UPDATES), staffChannel(SAFETY, letIn)]))).toBe(SAFETY);
  });
});

describe("the suggested channel on the dashboard", () => {
  let dashboard;
  afterEach(async () => {
    await dashboard?.app.close();
    closeDatabase(dashboard?.db);
  });

  async function open(channels, { guild = {}, ...discordExtra } = {}) {
    dashboard = await proDashboard({
      discordExtra: {
        guild: vi.fn(async (id) => ({ id, name: "Server", icon: null, owner_id: USER, ...community(guild) })),
        channels: vi.fn(async () => channels),
        botMember: vi.fn(async () => ({ roles: [RABBLE], user: { id: BOT } })),
        ...discordExtra,
      },
    });
    const cookies = await dashboard.login();
    return (path = "", guildId = G1) => dashboard.send(cookies, "GET", `/api/guilds/${guildId}${path}`);
  }

  it("comes with the server until a channel is picked", async () => {
    const get = await open([staffChannel(UPDATES, letIn)]);
    expect((await get()).json().updatesSuggestion).toEqual({ channelId: UPDATES, missing: [] });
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
    expect((await get()).json()).toMatchObject({ updatesSuggestion: { channelId: UPDATES, missing: ALL }, channels: [{ id: GENERAL }] });
  });

  it("can be checked again right after Rabble was let in", async () => {
    const channels = [channel(GENERAL)];
    // The kept member would be out of date here, like the kept channels.
    const settleGuild = vi.fn(async () => channels.push(staffChannel(UPDATES, letIn)));
    const get = await open(channels, { settleGuild, botMemberKept: vi.fn(async () => ({ roles: [] })) });
    expect((await get()).json().updatesSuggestion).toEqual({ channelId: UPDATES, missing: ALL });
    const again = (await get("/updates-suggestion")).json();
    expect(settleGuild).toHaveBeenCalledWith(G1);
    expect(dashboard.discord.botMember).toHaveBeenCalledWith(G1);
    expect(again.suggestion).toEqual({ channelId: UPDATES, missing: [] });
    expect(again.channels.map(({ id }) => id).sort()).toEqual([UPDATES, GENERAL]);
    // Only for people who can change it.
    expect((await get("/updates-suggestion", G2)).statusCode).toBe(403);
    expect((await dashboard.app.inject({ method: "GET", url: `/api/guilds/${G1}/updates-suggestion` })).statusCode).toBe(401);
  });

  it("is where the pickers start only when Rabble can post there, and one click away on the Logging page", () => {
    const page = dashboardSource();
    expect(page).toContain("const suggestedUpdates = (data) => (data.updatesSuggestion?.missing.length === 0 ? data.updatesSuggestion.channelId : null);");
    expect(page).toContain("const forStaff = [suggestedUpdates(data), settings.weeklyReportChannelId,");
    expect(page).toContain("settings.updatesChannelId ?? (declinedUpdates(data) ? null : suggestedUpdates(data))");
    // The Logging page's picker shows what's saved.
    expect(page).toContain('const updatesPicker = channelPicker("updatesChannelId", t("updatesOff"));');
    expect(page).toContain("updatesSuggestionNote(data, updatesPicker)");
  });
});
