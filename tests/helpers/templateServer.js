// An in-memory Discord server for the server template tests. It answers the
// dashboard's calls (src/dashboard/discordApi.js) for reading a server, making
// and deleting roles and channels and posting, and refuses what Discord
// refuses: more permissions than the bot has, forums without Community, a full
// server, posting where the bot may not, deleting a Community server's rules
// channel. Permissions for a role that doesn't exist are refused too: whatever
// Discord makes of those, they should never be sent.
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { vi } from "vitest";
import { ROLE_COUNTS_MS } from "../../src/dashboard/discordApi.js";
import { INVITE_PERMISSIONS } from "../../src/guilds/invite.js";
import { apiPermissionReader } from "../../src/permissions/apiPermissions.js";
import { outranks } from "../../src/permissions/roleRank.js";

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
const UNKNOWN_CODES = { Channel: 10003, Message: 10008, Role: 10011, "Voice State": 10065 };
const unknown = (what) => refuse(404, UNKNOWN_CODES[what], `Unknown ${what}`);
const invalid = (what) => refuse(400, 50035, `Invalid Form Body: ${what}`);

// Options:
//   ownerId          who owns the server
//   botPermissions   the bot's role's permissions (those it's invited with)
//   features         ["COMMUNITY"] for a Community server
//   channels, roles  more than a new server starts with; `bare` leaves out the
//                    four channels Discord makes
//   members          { userId: [roleIds] }, besides the bot
export function templateServer({ guildId = "900000000000000001", ownerId = "300000000000000001", botPermissions = INVITE_PERMISSIONS, features = [], channels = [], roles = [], members = {}, bare = false } = {}) {
  // Newer than anything a test starts the server with, as on Discord: with
  // roles sharing a position, the older one is on top.
  let lastId = 800000000000000000n;
  let keptCounts = null; // { counts, readAt }: see roleMemberCounts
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
    messages: new Map(), // channel ID → its messages, oldest first
    members: new Map(Object.entries(members)),
    threads: [], // { id, parent_id, type, archived }
    invites: [],
    webhooks: [],
    events: [],
    onboarding: { enabled: false, default_channel_ids: [], prompts: [] },
    voice: new Map(), // user ID → the voice channel they're in
  };
  const me = { user: { id: BOT }, roles: [BOT_ROLE] };
  const copy = (value) => structuredClone(value);
  const reader = (member = me) => apiPermissionReader({ guildId, guild: state.guild, channels: state.channels, me: member, botId: member.user.id });
  const botBits = () => reader().server();
  const channelById = (id) => state.channels.find((channel) => channel.id === id);
  const canIn = (channelId, ...names) => has(reader().channel(channelId) ?? 0n, ...names);
  // Puts a message in a channel, by Rabble unless `message` says otherwise.
  const write = (channelId, message) => {
    const written = { id: newId(), type: 0, author: { id: BOT }, edited_timestamp: null, embeds: [], ...copy(message) };
    channelById(channelId).last_message_id = written.id;
    state.messages.set(channelId, [...(state.messages.get(channelId) ?? []), written]);
    return written;
  };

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
      // New roles go to the bottom, right above @everyone, and nothing moves
      // for them: they share position 1 with whatever is there, older ones on top.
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
      return copy(write(channelId, body));
    }),
    deleteMessage: vi.fn(async (channelId, messageId) => {
      const messages = state.messages.get(channelId) ?? [];
      if (!messages.some((message) => message.id === messageId)) {
        throw unknown("Message");
      }
      // Discord keeps last_message_id as it is.
      state.messages.set(channelId, messages.filter((message) => message.id !== messageId));
    }),

    deleteChannel: vi.fn(async (_guildId, channelId) => {
      const channel = channelById(channelId);
      if (!channel) {
        throw unknown("Channel");
      }
      if (!canIn(channelId, "ViewChannel", "ManageChannels")) {
        throw noPermission();
      }
      if (state.guild.features.includes("COMMUNITY") && [state.guild.rules_channel_id, state.guild.public_updates_channel_id].includes(channelId)) {
        throw refuse(400, 50074, "Cannot delete a channel required for Community guilds");
      }
      state.channels = state.channels.filter((entry) => entry !== channel);
      state.channels.filter((entry) => entry.parent_id === channelId).forEach((entry) => (entry.parent_id = null));
      state.messages.delete(channelId);
    }),
    deleteRole: vi.fn(async (_guildId, roleId) => {
      const role = state.guild.roles.find((entry) => entry.id === roleId);
      if (!role) {
        throw unknown("Role");
      }
      if (!has(botBits(), "ManageRoles") || !outranks(reader().topRole, role) || role.managed || roleId === guildId) {
        throw noPermission();
      }
      state.guild.roles = state.guild.roles.filter((entry) => entry !== role);
      state.channels.forEach((channel) => (channel.permission_overwrites = channel.permission_overwrites.filter((entry) => entry.id !== roleId)));
      state.members.forEach((roleIds, userId) => state.members.set(userId, roleIds.filter((id) => id !== roleId)));
    }),

    channelMessages: vi.fn(async (_guildId, channelId, limit) => {
      const channel = channelById(channelId);
      if (!channel) {
        throw unknown("Channel");
      }
      if (channel.type === GuildForum || !canIn(channelId, "ViewChannel", ...(channel.type === GuildVoice ? ["Connect"] : []))) {
        throw noPermission();
      }
      return canIn(channelId, "ReadMessageHistory") ? copy((state.messages.get(channelId) ?? []).slice(-limit).reverse()) : [];
    }),
    activeThreads: vi.fn(async () => copy(state.threads.filter((thread) => !thread.archived && canIn(thread.parent_id, "ViewChannel")))),
    archivedThreads: vi.fn(async (_guildId, channelId, kind) => {
      if (!canIn(channelId, "ViewChannel", "ReadMessageHistory", ...(kind === "private" ? ["ManageThreads"] : []))) {
        throw noPermission();
      }
      const isPrivate = (thread) => thread.type === ChannelType.PrivateThread;
      return copy(state.threads.filter((thread) => thread.archived && thread.parent_id === channelId && isPrivate(thread) === (kind === "private")));
    }),
    // Discord leaves out the roles nobody has. It tells this too seldom to be
    // asked every time, so like the dashboard's own client (discordApi.js) this
    // keeps an answer for two minutes, unless a fresh one is asked for.
    roleMemberCounts: vi.fn(async (_guildId, { fresh = false } = {}) => {
      if (!fresh && keptCounts && Date.now() - keptCounts.readAt < ROLE_COUNTS_MS) {
        return keptCounts.counts;
      }
      const counts = {};
      [...state.members.values()].flat().forEach((roleId) => (counts[roleId] = (counts[roleId] ?? 0) + 1));
      keptCounts = { counts, readAt: Date.now() };
      return counts;
    }),
    invites: vi.fn(async () => {
      if (!has(botBits(), "ManageGuild") && !has(botBits(), "ViewAuditLog")) {
        throw noPermission();
      }
      return copy(state.invites);
    }),
    webhooks: vi.fn(async () => {
      if (!has(botBits(), "ManageWebhooks")) {
        throw noPermission();
      }
      return copy(state.webhooks);
    }),
    scheduledEvents: vi.fn(async () => copy(state.events)),
    onboarding: vi.fn(async () => copy(state.onboarding)),
    voiceState: vi.fn(async (_guildId, userId) => {
      const channelId = state.voice.get(userId);
      if (!channelId) {
        throw unknown("Voice State");
      }
      if (!canIn(channelId, "ViewChannel", "Connect")) {
        throw noPermission();
      }
      return { guild_id: guildId, user_id: userId, channel_id: channelId };
    }),
  };

  return {
    guildId,
    state,
    discord,
    // Someone writes in a channel: say("general", { author: { id: "3…" }, content: "hi" }).
    say: (channelName, message = {}) => write(state.channels.find((channel) => channel.name === channelName).id, { author: { id: "300000000000000098" }, content: "Hello", ...message }),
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
