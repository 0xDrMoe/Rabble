// An in-memory Discord server for the server template tests. It answers the
// dashboard's calls (src/dashboard/discordApi.js) for reading a server, making
// roles and channels and posting, and refuses what Discord refuses: more
// permissions than the bot has, forums without Community, a full server,
// posting where the bot may not. Permissions for a role that doesn't exist are
// refused too: whatever Discord makes of those, they should never be sent.
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { vi } from "vitest";
import { INVITE_PERMISSIONS } from "../../src/guilds/invite.js";
import { apiPermissionReader } from "../../src/permissions/apiPermissions.js";

export const BOT = "100000000000000001"; // the bot's ID in helpers/proDashboard.js
export const BOT_ROLE = "500000000000000001";
// What @everyone may do on a brand new server.
export const EVERYONE_PERMISSIONS = "2248473465835073";

const { GuildText, GuildVoice, GuildCategory, GuildAnnouncement, GuildForum } = ChannelType;
const LIMITS = { channels: 500, categories: 50, perCategory: 50, roles: 250 };
const ALL = Object.values(PermissionFlagsBits).reduce((bits, bit) => bits | bit, 0n);
const has = (bits, ...names) => names.every((name) => (bits & PermissionFlagsBits[name]) === PermissionFlagsBits[name]);

const refuse = (status, code, message) => Object.assign(new Error(message), { name: "DiscordAPIError", status, code });
const noPermission = () => refuse(403, 50013, "Missing Permissions");
const invalid = (what) => refuse(400, 50035, `Invalid Form Body: ${what}`);

// Options:
//   ownerId          who owns the server
//   botPermissions   the bot's role's permissions (those it's invited with)
//   features         ["COMMUNITY"] for a Community server
//   channels, roles  more than a new server starts with; `bare` leaves out the
//                    four channels Discord makes
//   members          { userId: [roleIds] }, besides the bot
export function templateServer({ guildId = "900000000000000001", ownerId = "300000000000000001", botPermissions = INVITE_PERMISSIONS, features = [], channels = [], roles = [], members = {}, bare = false } = {}) {
  let lastId = 600000000000000000n;
  const newId = () => String((lastId += 1n));
  const category = (name) => ({ id: newId(), name, type: GuildCategory, position: 0, parent_id: null, permission_overwrites: [] });
  const [texts, voices] = [category("Text Channels"), { ...category("Voice Channels"), position: 1 }];
  const state = {
    guild: {
      id: guildId,
      name: "Test server",
      icon: null,
      owner_id: ownerId,
      preferred_locale: "en-US",
      features,
      rules_channel_id: null,
      roles: [
        { id: guildId, name: "@everyone", permissions: EVERYONE_PERMISSIONS, position: 0, color: 0, managed: false },
        ...roles.map((role, index) => ({ color: 0, managed: false, permissions: "0", position: index + 1, ...role })),
        { id: BOT_ROLE, name: "Rabble", permissions: botPermissions, position: roles.length + 1, color: 0, managed: true },
      ],
    },
    channels: [
      ...(bare
        ? []
        : [
            texts,
            voices,
            { id: newId(), name: "general", type: GuildText, position: 0, parent_id: texts.id, permission_overwrites: [] },
            { id: newId(), name: "General", type: GuildVoice, position: 0, parent_id: voices.id, permission_overwrites: [] },
          ]),
      ...channels.map((channel, index) => ({ type: GuildText, position: 10 + index, parent_id: null, permission_overwrites: [], ...channel })),
    ],
    messages: new Map(), // channel ID → what was posted there
    members: new Map(Object.entries(members)),
  };
  const me = { user: { id: BOT }, roles: [BOT_ROLE] };
  const copy = (value) => structuredClone(value);
  const reader = (member = me) => apiPermissionReader({ guildId, guild: state.guild, channels: state.channels, me: member, botId: member.user.id });
  const botBits = () => reader().server();
  const channelById = (id) => state.channels.find((channel) => channel.id === id);

  const discord = {
    guild: vi.fn(async () => copy(state.guild)),
    channels: vi.fn(async () => copy(state.channels)),
    botMember: vi.fn(async () => copy(me)),
    member: vi.fn(async (_guildId, userId) => (state.members.has(userId) || userId === ownerId ? { user: { id: userId }, roles: state.members.get(userId) ?? [] } : null)),

    createRole: vi.fn(async (_guildId, body) => {
      if (!has(botBits(), "ManageRoles") || (BigInt(body.permissions ?? EVERYONE_PERMISSIONS) & ~botBits()) !== 0n) {
        throw noPermission();
      }
      if (state.guild.roles.length >= LIMITS.roles) {
        throw refuse(400, 30005, "Maximum number of server roles reached (250)");
      }
      if (!body.name || body.name.length > 100) {
        throw invalid("name");
      }
      // New roles go to the bottom, right above @everyone.
      state.guild.roles.filter((role) => role.position > 0).forEach((role) => (role.position += 1));
      const role = { id: newId(), managed: false, position: 1, color: body.colors?.primary_color ?? 0, permissions: EVERYONE_PERMISSIONS, ...body };
      state.guild.roles.push(role);
      return copy(role);
    }),

    createChannel: vi.fn(async (_guildId, body) => {
      const parent = body.parent_id ? channelById(body.parent_id) : null;
      const siblings = state.channels.filter((channel) => channel.parent_id === parent?.id);
      if (!has(parent ? reader().channel(parent.id) : botBits(), "ViewChannel", "ManageChannels")) {
        throw noPermission();
      }
      if (state.channels.length >= LIMITS.channels) {
        throw refuse(400, 30013, "Maximum number of server channels reached (500)");
      }
      if (body.type === GuildCategory && state.channels.filter((channel) => channel.type === GuildCategory).length >= LIMITS.categories) {
        throw refuse(400, 30030, "Maximum number of channel categories reached (50)");
      }
      if (!body.name || body.name.length > 100) {
        throw invalid("name");
      }
      if (body.parent_id && (parent?.type !== GuildCategory || siblings.length >= LIMITS.perCategory)) {
        throw invalid("parent_id");
      }
      if ([GuildAnnouncement, GuildForum].includes(body.type) && !state.guild.features.includes("COMMUNITY")) {
        throw invalid("type");
      }
      if (body.topic && body.topic.length > (body.type === GuildForum ? 4096 : 1024)) {
        throw invalid("topic");
      }
      if ((body.available_tags ?? []).length > 20 || (body.available_tags ?? []).some((tag) => !tag.name || tag.name.length > 20)) {
        throw invalid("available_tags");
      }
      if ((body.permission_overwrites ?? []).some((entry) => Number(entry.type) === 0 && !state.guild.roles.some((role) => role.id === entry.id))) {
        throw invalid("permission_overwrites");
      }
      // A bot may only allow and deny what it has itself, and Manage
      // Permissions only as an administrator.
      const settable = has(botBits(), "Administrator") ? ALL : botBits() & ~PermissionFlagsBits.ManageRoles;
      if ((body.permission_overwrites ?? []).some((entry) => ((BigInt(entry.allow) | BigInt(entry.deny)) & ~settable) !== 0n)) {
        throw noPermission();
      }
      const isText = body.type !== GuildVoice && body.type !== GuildCategory;
      const channel = {
        id: newId(),
        position: Math.max(-1, ...state.channels.map((entry) => entry.position)) + 1,
        parent_id: null,
        last_message_id: null,
        ...copy(body),
        name: isText ? body.name.toLowerCase().replaceAll(" ", "-") : body.name,
        permission_overwrites: copy(body.permission_overwrites ?? parent?.permission_overwrites ?? []),
      };
      state.channels.push(channel);
      return copy(channel);
    }),

    postMessage: vi.fn(async (channelId, body) => {
      const bits = reader().channel(channelId);
      if (!bits || !has(bits, "ViewChannel", "SendMessages") || (body.embeds?.length > 0 && !has(bits, "EmbedLinks"))) {
        throw noPermission();
      }
      const message = { id: newId() };
      channelById(channelId).last_message_id = message.id;
      state.messages.set(channelId, [...(state.messages.get(channelId) ?? []), copy(body)]);
      return message;
    }),
  };

  return {
    guildId,
    state,
    discord,
    channel: (name, type) => state.channels.find((channel) => channel.name === name && (type === undefined || channel.type === type)),
    role: (name) => state.guild.roles.find((role) => role.name === name),
    posted: (name) => state.messages.get(state.channels.find((channel) => channel.name === name)?.id) ?? [],
    // What someone with these roles may do in a channel: can(["roleId"], "rules", "SendMessages").
    can: (roleIds, channelName, permission) => {
      const target = state.channels.find((channel) => channel.name === channelName);
      const member = { user: { id: "300000000000000099" }, roles: roleIds };
      return has(reader(member).channel(target.id) ?? 0n, permission);
    },
    botCan: (channelName, permission) => has(reader().channel(state.channels.find((channel) => channel.name === channelName).id) ?? 0n, permission),
    // The server as serverTemplates/ takes it.
    server: (personBits = ALL) => ({ guildId, guild: copy(state.guild), channels: copy(state.channels), me: copy(me), botId: BOT, botBits: botBits(), personBits }),
  };
}
