import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDashboard } from "../src/dashboard/app.js";
import { CaseStore } from "../src/moderation/caseStore.js";
import { GuildSettings } from "../src/settings/guildSettings.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { fakeLogger } from "./helpers/fakes.js";
import { draftFromMessage } from "../src/community/reactionRoleImport.js";
import { parseMessageLink } from "../src/messages/embedMessage.js";

const GUILD = "900000000000000001";
const CHANNEL = "500000000000000001";
const MESSAGE = "600000000000000001";
const RED = "700000000000000001";
const BLUE = "700000000000000002";
const MODS = "700000000000000003";
const RED_TEAM = "700000000000000004";
const roles = [
  { id: GUILD, name: "@everyone" },
  { id: RED, name: "Red" },
  { id: BLUE, name: "Blue" },
  { id: MODS, name: "Mods" },
  { id: RED_TEAM, name: "Red team" },
];

describe("moving reaction roles from another bot", () => {
  it("reads message links, and nothing else", () => {
    expect(parseMessageLink(` https://discord.com/channels/${GUILD}/${CHANNEL}/${MESSAGE} `)).toEqual({ guildId: GUILD, channelId: CHANNEL, messageId: MESSAGE });
    expect(parseMessageLink(`https://ptb.discord.com/channels/${GUILD}/${CHANNEL}/${MESSAGE}`)).toBeDefined();
    expect(parseMessageLink(`https://discordapp.com/channels/${GUILD}/${CHANNEL}/${MESSAGE}/`)).toBeDefined();
    expect(parseMessageLink(`https://discord.com.evil.example/channels/${GUILD}/${CHANNEL}/${MESSAGE}`)).toBeNull();
    expect(parseMessageLink(`https://discord.com/channels/@me/${CHANNEL}/${MESSAGE}`)).toBeNull();
    expect(parseMessageLink(`http://discord.com/channels/${GUILD}/${CHANNEL}/${MESSAGE}`)).toBeNull();
    expect(parseMessageLink(null)).toBeNull();
  });

  it("pairs each emoji with the role on its line, from an embed", () => {
    const draft = draftFromMessage(
      {
        content: "",
        embeds: [{ title: "Pick a colour", description: `React to get a role!\n\n🔴 : <@&${RED}>\n<:blu:123456789012345678> - <@&${BLUE}>\n🛡️ <@&${MODS}>` }],
        reactions: [{ emoji: { id: null, name: "🔴" } }, { emoji: { id: "123456789012345678", name: "renamed" } }, { emoji: { id: null, name: "🛡️" } }, { emoji: { id: null, name: "🎉" } }],
      },
      { roles, canGive: (role) => role.id !== MODS },
    );
    expect(draft).toEqual({
      title: "Pick a colour",
      description: "React to get a role!",
      roles: [
        { roleId: RED, emoji: "🔴", label: null },
        { roleId: BLUE, emoji: "<:blu:123456789012345678>", label: null },
      ],
      unmatched: ["🎉"],
      refused: [MODS],
      found: 3,
    });
  });

  it("reads role names when the other bot wrote names, several pairs on a line and embed fields", () => {
    const draft = draftFromMessage(
      { content: `**Teams**\n🟥 @Red team 🟦 <@&${BLUE}>\n🔴 Red\n🔴 Red again`, embeds: [{ fields: [{ name: "🇨🇦", value: `<@&${MODS}>` }] }], reactions: [] },
      { roles },
    );
    expect(draft.title).toBe("**Teams**");
    expect(draft.roles).toEqual([
      { roleId: RED_TEAM, emoji: "🟥", label: null },
      { roleId: BLUE, emoji: "🟦", label: null },
      { roleId: RED, emoji: "🔴", label: null },
      { roleId: MODS, emoji: "🇨🇦", label: null },
    ]);
  });

  it("finds nothing in a message that isn't a reaction-role message", () => {
    const draft = draftFromMessage({ content: `hello <@&${RED}> and welcome`, embeds: [], reactions: [{ emoji: { id: null, name: "👍" } }] }, { roles });
    expect(draft.roles).toEqual([]);
    expect(draft.unmatched).toEqual(["👍"]);
    expect(draftFromMessage({}, { roles }).roles).toEqual([]);
  });
});

describe("dashboard reaction-role import", () => {
  const URL_ORIGIN = "https://dash.example.com";
  const USER_ID = "300000000000000009";
  const BOT_ROLE = "700000000000000009";
  const config = { token: ["a".repeat(24), "b".repeat(6), "c".repeat(27)].join("."), clientId: "100000000000000001", clientSecret: "client-secret", url: URL_ORIGIN, port: 3080, sessionSecret: "x".repeat(40) };
  let db;
  let app;
  let discord;

  beforeEach(async () => {
    db = openDatabase();
    const guildRoles = [
      { id: GUILD, name: "@everyone", position: 0, managed: false, permissions: "0" },
      { id: BOT_ROLE, name: "Rabble", position: 9, managed: true, permissions: "0" },
      { id: RED, name: "Red", position: 1, managed: false, permissions: "0" },
      { id: MODS, name: "Mods", position: 2, managed: false, permissions: String(1 << 2) },
    ];
    discord = {
      clientId: config.clientId,
      authorizeUrl: (state) => `https://discord.com/oauth2/authorize?state=${state}`,
      exchangeCode: vi.fn(async () => ({ accessToken: "user-access-token", expiresInSeconds: 604800 })),
      revokeToken: vi.fn(async () => {}),
      fetchUser: vi.fn(async () => ({ id: USER_ID, username: "moe", global_name: "Moe", avatar: null })),
      fetchUserGuilds: vi.fn(async () => [{ id: GUILD, name: "Test", icon: null, owner: true, permissions: String(1 << 5) }]),
      botGuildIds: vi.fn(async () => new Set([GUILD])),
      botReach: vi.fn(async () => ({ servers: 1, members: 10 })),
      guild: vi.fn(async (id) => ({ id, name: "Test", icon: null, features: [], owner_id: USER_ID, roles: guildRoles.map((role) => ({ ...role })), emojis: [] })),
      channels: vi.fn(async () => [{ id: CHANNEL, name: "roles", type: 0, parent_id: null, position: 0 }]),
      member: vi.fn(async () => null),
      botMember: vi.fn(async () => ({ nick: null, avatar: null, banner: null, roles: [BOT_ROLE] })),
      postMessage: vi.fn(async () => ({})),
      message: vi.fn(async () => ({ content: `Roles\n🔴 <@&${RED}>\n🛡️ <@&${MODS}>`, embeds: [], reactions: [] })),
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
  const url = `/api/guilds/${GUILD}/role-panels/import`;
  const send = (cookies, link) => app.inject({ method: "POST", url, cookies, payload: { link }, headers: { origin: URL_ORIGIN } });

  it("returns a draft for a message in this server, and only reads this server's channels", async () => {
    expect((await app.inject({ method: "POST", url, payload: {}, headers: { origin: URL_ORIGIN } })).statusCode).toBe(401);
    const cookies = await login();
    expect((await send(cookies, "https://example.com/x")).json().error).toBe("bad-link");
    expect((await send(cookies, `https://discord.com/channels/900000000000000002/${CHANNEL}/${MESSAGE}`)).json().error).toBe("other-server");
    expect((await send(cookies, `https://discord.com/channels/${GUILD}/500000000000000099/${MESSAGE}`)).json().error).toBe("other-server");
    expect(discord.message).not.toHaveBeenCalled();

    const read = await send(cookies, `https://discord.com/channels/${GUILD}/${CHANNEL}/${MESSAGE}`);
    expect(read.statusCode).toBe(200);
    expect(read.json().draft).toMatchObject({ channelId: CHANNEL, title: "Roles", roles: [{ roleId: RED, emoji: "🔴" }], refused: [MODS] });
    expect(discord.message).toHaveBeenCalledWith(CHANNEL, MESSAGE);
    // Counted once, for the message that could be read.
    const counted = () => db.prepare("SELECT guild_id, feature, uses FROM feature_use").all().map((row) => ({ ...row }));
    expect(counted()).toEqual([{ guild_id: GUILD, feature: "reactionMove", uses: 1 }]);

    discord.message.mockResolvedValueOnce(null);
    expect((await send(cookies, `https://discord.com/channels/${GUILD}/${CHANNEL}/${MESSAGE}`)).statusCode).toBe(404);
    expect(counted()[0].uses).toBe(1);
  });
});
