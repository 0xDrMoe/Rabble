import { ChannelType, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { COUNTRY_COMMANDS, createGuildJoinHandler, introEmbed, pickIntroChannel, RECENT_JOIN_MS } from "../src/guilds/guildJoin.js";
import { useGuildScope } from "../src/guilds/guildScope.js";
import { INVITE_PERMISSIONS } from "../src/guilds/invite.js";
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

const BOT_ID = "100000000000000020";
const bits = (...names) => names.reduce((all, name) => all | PermissionFlagsBits[name], 0n);
// Added from the site: every permission Rabble asks for.
const ALL = BigInt(INVITE_PERMISSIONS);
// Added with none of its own: what @everyone has in a server nobody changed.
const BARE = bits("ViewChannel", "SendMessages", "EmbedLinks", "AttachFiles", "ReadMessageHistory");

function fakeGuild({ systemChannel = null, channels = [], joinedTimestamp = NOW - 1000, permissions = ALL } = {}) {
  return {
    id: GUILD_ID,
    preferredLocale: "en-US",
    memberCount: 42,
    joinedTimestamp,
    systemChannel,
    client: { user: { id: BOT_ID } },
    members: { me: { id: BOT_ID, permissions: new PermissionsBitField(permissions) } },
    channels: { cache: new Map(channels.map((channel) => [channel.id, channel])) },
  };
}

const SITE = "https://rabble.example.com";

function handler(guildSettings = new GuildSettings(), dashboardUrl = SITE) {
  return {
    guildSettings,
    join: createGuildJoinHandler({ guildSettings, logger, dashboardUrl, now: () => NOW }),
  };
}

// The hello message a server gets, as Discord would show it.
async function hello({ dashboardUrl = SITE, ...server } = {}) {
  const channel = fakeChannel("1");
  await handler(new GuildSettings(), dashboardUrl).join.guildJoined(fakeGuild({ systemChannel: channel, ...server }));
  const sent = channel.send.mock.calls[0][0];
  return { text: sent.embeds[0].data.description, urls: sent.components.flatMap((row) => row.toJSON().components.map((button) => button.url)), labels: sent.components.flatMap((row) => row.toJSON().components.map((button) => button.label)) };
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
    expect(embeds[0].data.title).toBe("Thanks for adding Rabble!");
    expect(embeds[0].data.description).toContain("press **Open dashboard** below");
    expect(allowedMentions).toEqual({ parse: [] });
  });

  it("keeps the settings of a server that had the bot before", async () => {
    // With no dashboard, where the message itself says that the country commands are off.
    const { guildSettings, join } = handler(new GuildSettings(), null);
    await guildSettings.set(GUILD_ID, Setting.LOGS_CHANNEL, "200000000000000001");
    const channel = fakeChannel("1");
    await join.guildJoined(fakeGuild({ systemChannel: channel }));

    expect(guildSettings.get(GUILD_ID, Setting.COMMAND_RULES)).toBeUndefined();
    expect(channel.send.mock.calls[0][0].embeds[0].data.description).not.toContain("/country");
  });

  it("notes how many permissions the bot arrived without", async () => {
    logger.info.mockClear();
    await hello({ permissions: BARE });
    expect(logger.info).toHaveBeenCalledWith("Added to a server", expect.objectContaining({ guild: GUILD_ID, missingPermissions: new PermissionsBitField(ALL & ~BARE).toArray().length }));
    logger.info.mockClear();
    await hello();
    expect(logger.info).toHaveBeenCalledWith("Added to a server", expect.objectContaining({ missingPermissions: 0 }));
  });

  it("does nothing when a server it joined long ago comes back online", async () => {
    const { guildSettings, join } = handler();
    const channel = fakeChannel("1");
    await join.guildJoined(fakeGuild({ systemChannel: channel, joinedTimestamp: NOW - RECENT_JOIN_MS - 1 }));

    expect(channel.send).not.toHaveBeenCalled();
    expect(guildSettings.all(GUILD_ID)).toEqual({});
  });
});

describe("what the setup message asks for", () => {
  afterEach(() => useGuildScope(null));
  const words = (text) => text.split(/\s+/).filter(Boolean).length;

  it("is one thing: open the dashboard", async () => {
    const { text, urls, labels } = await hello();
    expect(text).toContain("**Start here:** press **Open dashboard** below and answer five quick questions.");
    // The button it names is really there, under that name.
    expect(labels).toEqual(["Open dashboard", "Read the guide"]);
    expect(urls).toEqual([`${SITE}/g/${GUILD_ID}?added=1`, `${SITE}/guide`]);
    // No list of commands to work through, and nothing about what is off.
    expect(text).not.toContain("1. ");
    expect(text).not.toContain("/country");
    expect(text).not.toContain("permissions");
  });

  it("stays short", async () => {
    const { text } = await hello();
    // It was 206 words. Half of what is left is the paragraph about Rabble updates.
    expect(words(text)).toBeLessThan(110);
    expect(words(text.replace(translate("en", "joinUpdatesOn"), ""))).toBeLessThan(50);
  });

  it("lists the commands to start with where there is no dashboard", async () => {
    const { text, urls } = await hello({ dashboardUrl: null });
    expect(text).toContain("**Quick setup**\n1. Pick where moderation cases go:");
    expect(text).toContain("/country");
    expect(text).not.toContain("Open dashboard");
    expect(urls).toEqual([]);
  });

  it("opens with the repair when the bot was added without its permissions", async () => {
    const { text, urls, labels } = await hello({ permissions: BARE });
    expect(text.startsWith(translate("en", "joinNoPermissions"))).toBe(true);
    expect(labels).toEqual(["Fix permissions", "Open dashboard", "Read the guide"]);
    expect(urls[0]).toBe(`${SITE}/invite?ref=repair&guild=${GUILD_ID}`);
    // One press, not twelve permissions to give by hand to a role that doesn't exist.
    expect(text).not.toContain("Manage Roles");
    expect(text).not.toContain("My role");
    expect(words(text)).toBeLessThan(140);
  });

  it("names a few permissions that were left out, with the same button", async () => {
    const { text, urls } = await hello({ permissions: ALL & ~bits("ManageRoles", "BanMembers") });
    expect(text).toContain("My role is missing permissions I asked for:** Ban Members, Manage Roles.");
    expect(text).not.toContain(translate("en", "joinNoPermissions"));
    expect(urls).toEqual([`${SITE}/invite?ref=repair&guild=${GUILD_ID}`, `${SITE}/g/${GUILD_ID}?added=1`, `${SITE}/guide`]);
  });

  it("sends a server's own bot to Discord under its own ID, not to the site that adds Rabble", async () => {
    useGuildScope(() => true, { custom: true });
    const { urls } = await hello({ permissions: BARE });
    expect(urls[0]).toBe(`https://discord.com/oauth2/authorize?client_id=${BOT_ID}&scope=bot+applications.commands&permissions=${INVITE_PERMISSIONS}&guild_id=${GUILD_ID}`);
  });

  it("names every missing permission when there is no button to press", () => {
    const missing = ["Kick Members", "Ban Members", "Manage Roles", "Manage Channels"];
    const text = introEmbed({ language: "en", dashboardUrl: SITE, missing }).data.description;
    expect(text).toContain("Kick Members, Ban Members, Manage Roles, Manage Channels");
    expect(text).not.toContain("Fix permissions");
  });

  it("says the same in every language, naming that language's own buttons", () => {
    for (const language of ["en", "es", "de", "fr", "pt", "it", "ar"]) {
      const text = introEmbed({ language, dashboardUrl: SITE, missing: Array.from({ length: 12 }, () => "x"), canRepair: true }).data.description;
      expect(text, language).toContain(`**${translate(language, "dashboardOpen")}**`);
      expect(text, language).toContain(`**${translate(language, "repairButton")}**`);
    }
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
