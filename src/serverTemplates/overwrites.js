// The permissions a template's channels are made with, as Discord's API takes
// them (permission_overwrites).
//
// Discord only lets a bot allow or deny what it may do itself, and only an
// administrator bot may touch Manage Permissions, so every entry is cut down
// to that. Rabble always gets an entry of its own: "nobody can write here"
// would otherwise include Rabble.

import { PermissionFlagsBits } from "discord.js";
import { ChannelAccess } from "./templates.js";

const bitsOf = (...names) => names.reduce((bits, name) => bits | PermissionFlagsBits[name], 0n);
const EVERY_BIT = Object.values(PermissionFlagsBits).reduce((bits, bit) => bits | bit, 0n);
const big = (value) => BigInt(value ?? 0);

const ROLE = 0;
const MEMBER = 1;
const VIEW = bitsOf("ViewChannel");
const WRITE = bitsOf("SendMessages");
// Writing, and starting a thread to write in instead. Talking in threads that
// are there stays allowed: a ticket is a private thread in a read-only channel.
const READ_ONLY = bitsOf("SendMessages", "CreatePublicThreads", "CreatePrivateThreads");
const RABBLE = bitsOf(
  "ViewChannel",
  "SendMessages",
  "EmbedLinks",
  "AttachFiles",
  "ReadMessageHistory",
  "CreatePublicThreads",
  "CreatePrivateThreads",
  "SendMessagesInThreads",
  "ManageThreads",
  "ManageMessages",
  "ManageWebhooks",
);
const TEAM = {
  [ChannelAccess.READ]: WRITE,
  [ChannelAccess.STAFF]: bitsOf("ViewChannel", "SendMessages", "ReadMessageHistory"),
  [ChannelAccess.LOG]: bitsOf("ViewChannel", "ReadMessageHistory"),
};

// What the bot may allow or deny, given its server-wide permissions.
export const settableBits = (botBits) => ((botBits & PermissionFlagsBits.Administrator) === PermissionFlagsBits.Administrator ? EVERY_BIT : botBits & ~PermissionFlagsBits.ManageRoles);

// Options:
//   access            a ChannelAccess
//   guildId, botId    @everyone's role ID (the server's), and the bot's user ID
//   botBits           the bot's server-wide permissions
//   staffRoleIds      the roles that count as the team
//   parent            the existing category it goes in, if there is one
//   parentIsPrivate   whether that category is already hidden from members
// Returns the list, or undefined for a channel that follows its category
// (Discord copies the category's permissions when none are given).
export function channelOverwrites({ access, guildId, botId, botBits, staffRoleIds = [], parent = null, parentIsPrivate = false }) {
  if (access === ChannelAccess.OPEN) {
    return undefined;
  }
  const entries = new Map();
  const change = (id, type, { allow = 0n, deny = 0n }) => {
    const entry = entries.get(id) ?? { id, type, allow: 0n, deny: 0n };
    entries.set(id, { ...entry, allow: (entry.allow & ~deny) | allow, deny: (entry.deny & ~allow) | deny });
  };
  // Giving any permissions means the category's no longer apply, so they are
  // carried over: a server that hides everything until members are verified
  // keeps this channel hidden too. For the team's channels only when the
  // category is the team's already, or its members would come along.
  if (parent && (access === ChannelAccess.READ || parentIsPrivate)) {
    for (const { id, type, allow, deny } of parent.permission_overwrites ?? []) {
      change(id, Number(type), { allow: big(allow), deny: big(deny) });
    }
  }
  if (access !== ChannelAccess.STAFF) {
    // A role the category lets write doesn't get to write here.
    for (const [id, entry] of entries) {
      entries.set(id, { ...entry, allow: entry.allow & ~READ_ONLY });
    }
  }
  change(guildId, ROLE, { deny: { [ChannelAccess.READ]: READ_ONLY, [ChannelAccess.STAFF]: VIEW, [ChannelAccess.LOG]: VIEW | WRITE }[access] });
  for (const roleId of staffRoleIds) {
    change(roleId, ROLE, { allow: TEAM[access] });
  }
  change(botId, MEMBER, { allow: RABBLE });

  const settable = settableBits(botBits);
  return [...entries.values()]
    .map(({ id, type, allow, deny }) => ({ id, type, allow: String(allow & settable), deny: String(deny & settable) }))
    .filter(({ allow, deny }) => allow !== "0" || deny !== "0");
}
