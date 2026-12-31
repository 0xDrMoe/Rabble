import { ChannelType } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COUNTRY_COMMANDS, createGuildJoinHandler, pickIntroChannel, RECENT_JOIN_MS } from "../src/guilds/guildJoin.js";
import { useGuildScope } from "../src/guilds/guildScope.js";
import { translate } from "../src/i18n/i18n.js";
import { turnUpdatesOff } from "../src/news/updatesChoice.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { communityGuild, hidden, letIn, staffChannel, UPDATES } from "./helpers/communityServer.js";

const GUILD_ID = "100000000000000010";
const NOW = 1_800_000_000_000;
const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };

function fakeChannel(id, { canSend = true, position = 0, type = ChannelType.GuildText } = {}) {
  return { id, type, rawPosition: position, permissionsFor: () => ({ has: () => canSend }), send: vi.fn(async () => ({})) };
}

function fakeGuild({ systemChannel = null, channels = [], joinedTimestamp = NOW - 1000 } = {}) {
  return {
    id: GUILD_ID,
    preferredLocale: "en-US",
    memberCount: 42,
    joinedTimestamp,
    systemChannel,
    members: { me: { id: "bot" } },
    channels: { cache: new Map(channels.map((channel) => [channel.id, channel])) },
  };
}

function handler(guildSettings = new GuildSettings()) {
  return {
    guildSettings,
    join: createGuildJoinHandler({ guildSettings, logger, dashboardUrl: "https://rabble.example.com", now: () => NOW }),
  };
}

describe("pickIntroChannel", () => {
  it("prefers the system channel", () => {
    const system = fakeChannel("1", { position: 5 });
    expect(pickIntroChannel(fakeGuild({ systemChannel: system, channels: [fakeChannel("2"), system] }))).toBe(system);
  });

  it("falls back to the highest text channel the bot can post in", () => {
    const blocked = fakeChannel("1", { canSend: false });
    const voice = fakeChannel("2", { type: ChannelType.GuildVoice });
    const lower = fakeChannel("3", { position: 4 });
    const higher = fakeChannel("4", { position: 1 });
    expect(pickIntroChannel(fakeGuild({ systemChannel: blocked, channels: [blocked, voice, lower, higher] }))).toBe(higher);
  });

  it("returns null when there's nowhere to post", () => {
    expect(pickIntroChannel(fakeGuild({ channels: [fakeChannel("1", { canSend: false })] }))).toBeNull();
  });
});

describe("guildJoined", () => {
  it("switches country commands off in a new server and posts the setup message", async () => {
    const { guildSettings, join } = handler();
    const channel = fakeChannel("1");
    await join.guildJoined(fakeGuild({ systemChannel: channel }));

    const rules = guildSettings.get(GUILD_ID, Setting.COMMAND_RULES);
    expect(Object.keys(rules)).toEqual(COUNTRY_COMMANDS);
    expect(Object.values(rules).every((rule) => rule.disabled)).toBe(true);

    const { embeds, allowedMentions } = channel.send.mock.calls[0][0];
    const text = embeds[0].data.description;
    expect(embeds[0].data.title).toBe("Thanks for adding Rabble!");
    expect(text).toContain(`https://rabble.example.com/g/${GUILD_ID}`);
    expect(text).toContain("/country");
    expect(allowedMentions).toEqual({ parse: [] });
  });

  it("keeps the settings of a server that had the bot before", async () => {
    const { guildSettings, join } = handler();
    await guildSettings.set(GUILD_ID, Setting.LOGS_CHANNEL, "200000000000000001");
    const channel = fakeChannel("1");
    await join.guildJoined(fakeGuild({ systemChannel: channel }));

    expect(guildSettings.get(GUILD_ID, Setting.COMMAND_RULES)).toBeUndefined();
    expect(channel.send.mock.calls[0][0].embeds[0].data.description).not.toContain("/country");
  });

  it("does nothing when a server it joined long ago comes back online", async () => {
    const { guildSettings, join } = handler();
    const channel = fakeChannel("1");
    await join.guildJoined(fakeGuild({ systemChannel: channel, joinedTimestamp: NOW - RECENT_JOIN_MS - 1 }));

    expect(channel.send).not.toHaveBeenCalled();
    expect(guildSettings.all(GUILD_ID)).toEqual({});
  });
});

describe("Rabble updates in the setup message", () => {
  afterEach(() => useGuildScope(null));
  const line = translate("en", "joinUpdatesOn").replaceAll("`", "");
  const open = [staffChannel(UPDATES, letIn)];

  // What a server that just added Rabble reads about them.
  async function intro(channels, { guildSettings = new GuildSettings(), ...server } = {}) {
    const guild = communityGuild(channels, server);
    const system = fakeChannel("1");
    vi.spyOn(guild, "systemChannel", "get").mockReturnValue(system);
    guild.joinedTimestamp = NOW - 1000;
    await handler(guildSettings).join.guildJoined(guild);
    const text = system.send.mock.calls[0][0].embeds[0].data.description.replaceAll("`", "");
    return { text, said: text.includes(line) };
  }

  it("says that they start by themselves and where to turn them off", async () => {
    const { text, said } = await intro(open);
    expect(said).toBe(true);
    expect(text).toContain("Turn them off on the dashboard's **Logging** page or with /settings clear.");
    // It can be a channel everyone reads, so it doesn't name the moderators' one.
    expect(text).not.toContain(UPDATES);
  });

  it("says so too where they can only start later", async () => {
    // Rabble isn't let into the moderators' channel yet.
    expect((await intro([hidden(UPDATES)])).said).toBe(true);
    // Not a Community server yet.
    expect((await intro([], { features: [], public_updates_channel_id: null, safety_alerts_channel_id: null })).said).toBe(true);
  });

  it("says nothing to a server that chose before", async () => {
    const guildSettings = new GuildSettings();
    const { id } = communityGuild(open);
    await turnUpdatesOff(guildSettings, id);
    expect((await intro(open, { guildSettings })).said).toBe(false);
    await guildSettings.set(id, Setting.UPDATES_CHANNEL, UPDATES);
    expect((await intro(open, { guildSettings })).said).toBe(false);
  });

  it("isn't in the message of a server's own bot, which never starts them", async () => {
    useGuildScope(() => true, { custom: true });
    expect((await intro(open)).said).toBe(false);
  });
});

describe("setup message buttons", () => {
  it("lead to the server's dashboard page and the guide", async () => {
    const { join } = handler();
    const channel = fakeChannel("1");
    await join.guildJoined(fakeGuild({ systemChannel: channel }));
    const [row] = channel.send.mock.calls[0][0].components.map((component) => component.toJSON());
    expect(row.components.map((button) => button.url)).toEqual([`https://rabble.example.com/g/${GUILD_ID}?added=1`, "https://rabble.example.com/guide"]);
  });

  it("are left out without a dashboard", async () => {
    const join = createGuildJoinHandler({ guildSettings: new GuildSettings(), logger, now: () => NOW });
    const channel = fakeChannel("1");
    await join.guildJoined(fakeGuild({ systemChannel: channel }));
    expect(channel.send.mock.calls[0][0].components).toEqual([]);
  });
});
