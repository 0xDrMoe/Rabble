// What applying a template (templates.js) to a server would add. Pure: takes
// what Discord and the server's settings say, returns plain data the dashboard
// shows as the preview and apply.js then works from.
//
// The rules, in short:
//   - anything the server already has is kept as it is and never made twice;
//   - a feature that already has settings is left alone, on or off;
//   - posting in a channel the server made itself is offered, not ticked:
//     another bot may be doing that job there already;
//   - a role that only shares a template role's name is never handed out or
//     let into staff channels: its members may not be who the name suggests.
//
// Every item has an `id` ("channel:memes", "role:regular", "feature:logs") and
// a `status`: "new" (would be added), "kept" (already there) or "blocked"
// (can't be done, see `reason`). public/templateSelection.js turns a plan and
// the ticked items into what really gets made, for the page and the server.

import { ChannelType, PermissionFlagsBits } from "discord.js";
import { moderatorRoleIds } from "../moderation/checks.js";
import { apiPermissionReader } from "../permissions/apiPermissions.js";
import { missingNames, POST } from "../permissions/featureNeeds.js";
import { isModeratorRole } from "../permissions/moderatorPermissions.js";
import { Setting } from "../settings/guildSettings.js";
import { extraPanels } from "../tickets/panels.js";
import { ChannelAccess, ChannelKind, Feature, MODERATOR_ROLE_PERMISSIONS } from "./templates.js";

export const ItemStatus = Object.freeze({ NEW: "new", KEPT: "kept", BLOCKED: "blocked" });
const { NEW, KEPT, BLOCKED } = ItemStatus;

// Discord's limits for one server.
export const SERVER_ROOM = Object.freeze({ channels: 500, categories: 50, perCategory: 50, roles: 250 });

// Without these server-wide, nothing can be made.
export const NEEDED_PERMISSIONS = Object.freeze(["ViewChannel", "ManageChannels", "ManageRoles", "SendMessages", "EmbedLinks"]);

// Why a feature starts unticked (the page explains it).
export const Note = Object.freeze({
  ONBOARDING: "onboarding", // a Community server: Discord's own Onboarding does this better
  EXISTING_CHANNEL: "existingChannel", // it would post in a channel the server made itself
  EXISTING_ROLE: "existingRole", // it would give a role the server made itself more to do
});

// What Rabble needs for each feature: server-wide, and in the channel it uses.
const FILES = [...POST, "AttachFiles"];
export const FEATURE_PERMISSIONS = Object.freeze({
  [Feature.LOGS]: FILES,
  [Feature.MODERATORS]: [],
  [Feature.AUTOMOD]: ["ManageMessages", "ModerateMembers"],
  [Feature.WELCOME]: POST,
  [Feature.RULES]: POST,
  [Feature.TICKETS]: [...POST, "CreatePrivateThreads", "SendMessagesInThreads", "ManageThreads", "ManageMessages"],
  [Feature.ROLE_PANEL]: [...POST, "ManageRoles"],
  [Feature.LEVELING]: ["ManageRoles"],
  [Feature.STARBOARD]: [...FILES, "ReadMessageHistory"],
  [Feature.BIRTHDAYS]: POST,
  [Feature.TEMP_VOICE]: ["ViewChannel", "ManageChannels", "ManageRoles", "MoveMembers", "Connect"],
});

// The channel (by its key in templates.js) each feature works in.
export const FEATURE_CHANNEL = Object.freeze({
  [Feature.LOGS]: "logs",
  [Feature.WELCOME]: "welcome",
  [Feature.RULES]: "rules",
  [Feature.TICKETS]: "tickets",
  [Feature.ROLE_PANEL]: "roles",
  [Feature.STARBOARD]: "highlights",
  [Feature.BIRTHDAYS]: "birthdays",
  [Feature.TEMP_VOICE]: "createRoom",
});

// The channel a feature the server already set up uses, by template key.
const CHANNEL_IN_USE = {
  welcome: (settings) => settings[Setting.WELCOME_CHANNEL],
  rules: (_settings, guild) => guild.rules_channel_id,
  logs: (settings) => settings[Setting.LOGS_CHANNEL] ?? settings[Setting.SERVER_LOG_CHANNEL] ?? settings[Setting.MOD_LOG_CHANNEL],
  ticketLog: (settings) => settings[Setting.TICKET_LOG_CHANNEL],
  tickets: (settings) => settings[Setting.TICKETS]?.channelId,
  roles: (settings) => settings[Setting.ROLE_PANELS]?.[0]?.channelId,
  highlights: (settings) => settings[Setting.STARBOARD]?.channelId,
  birthdays: (settings) => settings[Setting.BIRTHDAYS]?.channelId,
  createRoom: (settings) => settings[Setting.TEMP_VOICE]?.hubChannelId,
};

const isSaved = (value) => value !== undefined && value !== null;
// Whether the server has its own setup for a feature, switched on or not.
const HAS_SETTINGS = {
  [Feature.LOGS]: (settings) => [Setting.LOGS_CHANNEL, Setting.SERVER_LOG_CHANNEL, Setting.MOD_LOG_CHANNEL].some((setting) => isSaved(settings[setting])),
  // A premade permission setup decides who moderates, even when it's "admins only".
  [Feature.MODERATORS]: (settings, { moderators }) => moderators.length > 0 || isSaved(settings[Setting.PERMISSION_PRESET]),
  [Feature.AUTOMOD]: (settings) => isSaved(settings[Setting.AUTOMOD]),
  [Feature.WELCOME]: (settings) => isSaved(settings[Setting.WELCOME_CHANNEL]),
  [Feature.TICKETS]: (settings, { extraTicketPanels }) =>
    extraTicketPanels > 0 || [Setting.TICKETS, Setting.TICKET_PANEL, Setting.TICKET_CATEGORIES].some((setting) => isSaved(settings[setting])),
  [Feature.ROLE_PANEL]: (settings) => Array.isArray(settings[Setting.ROLE_PANELS]) && settings[Setting.ROLE_PANELS].length > 0,
  [Feature.LEVELING]: (settings) => isSaved(settings[Setting.LEVELING]),
  [Feature.STARBOARD]: (settings) => isSaved(settings[Setting.STARBOARD]),
  [Feature.BIRTHDAYS]: (settings) => isSaved(settings[Setting.BIRTHDAYS]),
  [Feature.TEMP_VOICE]: (settings) => isSaved(settings[Setting.TEMP_VOICE]),
};

const { GuildText, GuildAnnouncement, GuildForum, GuildMedia, GuildVoice, GuildStageVoice, GuildCategory } = ChannelType;
const POSTING = [GuildText, GuildAnnouncement];

// The types an existing channel may have to count as a template's channel.
// One Rabble works in has to be one it can work in.
function typesFor(spec) {
  if (spec.kind === ChannelKind.VOICE) {
    return spec.feature ? [GuildVoice] : [GuildVoice, GuildStageVoice];
  }
  if (spec.feature === Feature.TICKETS && spec.access !== ChannelAccess.LOG) {
    // Private ticket threads can only be made in text channels.
    return [GuildText];
  }
  return spec.feature ? POSTING : [...POSTING, GuildForum, GuildMedia];
}

// "💬・General-Chat", "general chat" and "𝗴𝗲𝗻𝗲𝗿𝗮𝗹 𝗰𝗵𝗮𝘁" are the same name.
export const plainName = (name) =>
  String(name ?? "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
const namesOf = (spec) => [...new Set([spec.name, ...(spec.aliases ?? [])].map(plainName).filter(Boolean))];

const has = (bits, name) => (bits & PermissionFlagsBits[name]) === PermissionFlagsBits[name];
const big = (value) => {
  try {
    return BigInt(value ?? 0);
  } catch {
    return 0n;
  }
};
const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0) || (big(a.id) < big(b.id) ? -1 : 1);

// Whether anyone but the team can see a channel: some role without moderator
// permissions, or @everyone. Logs only go where the answer is no.
export function membersCanSee(channel, { guildId, roles, staffRoleIds = [] }) {
  const everyone = roles.find((role) => role.id === guildId);
  const overwrites = Array.isArray(channel.permission_overwrites) ? channel.permission_overwrites : [];
  const forRole = (id) => overwrites.find((entry) => Number(entry.type) === 0 && entry.id === id);
  const apply = (bits, entry) => (entry ? (bits & ~big(entry.deny)) | big(entry.allow) : bits);
  const members = roles.filter((role) => role.id === guildId || (!role.managed && !isModeratorRole(role) && !staffRoleIds.includes(role.id)));
  return members.some((role) => {
    const base = apply(big(everyone?.permissions) | big(role.permissions), forRole(guildId));
    return has(role.id === guildId ? base : apply(base, forRole(role.id)), "ViewChannel");
  });
}

// The roles that moderate in a server, without those deleted since. `saved` is
// the settings store.
export const moderatorsOf = (saved, { guildId, guild }) => moderatorRoleIds(saved, guildId).filter((id) => (guild.roles ?? []).some((role) => role.id === id));

// The permissions the Moderator role gets: never more than Rabble has, nor
// more than the person setting the server up has. Anyone who may hand out
// roles could otherwise get permissions they were never given.
export const moderatorPermissions = (botBits, personBits) =>
  MODERATOR_ROLE_PERMISSIONS.filter((name) => missingNames(botBits, [name]).length === 0 && missingNames(personBits, [name]).length === 0);

// Options:
//   template    one of SERVER_TEMPLATES
//   guildId, guild, channels, me   the server as Discord's API gives it, and
//               the bot's member in it
//   botId       the bot's user ID
//   settings    the server's saved settings
//   remembered  { channels: { key: id }, roles: { key: id } } from earlier runs
//   personBits  the permissions of whoever is looking (all of them for the owner)
export function planTemplate({ template, guildId, guild, channels, me, botId, settings = {}, remembered = {}, personBits = 0n }) {
  const reader = apiPermissionReader({ guildId, guild, channels, me, botId });
  const botBits = reader?.server() ?? 0n;
  const roles = guild.roles ?? [];
  const isCommunity = (guild.features ?? []).includes("COMMUNITY");
  const saved = { get: (_guildId, setting) => settings[setting] };
  const moderators = moderatorsOf(saved, { guildId, guild });
  const context = { moderators, extraTicketPanels: extraPanels(saved, guildId).length };
  const hasSettings = (feature) => Boolean(HAS_SETTINGS[feature]?.(settings, context));

  // --- Roles ---------------------------------------------------------------
  const claimedRoles = new Set();
  const roleItems = [];
  for (const spec of template.roles) {
    const names = namesOf(spec);
    const inUse = spec.moderator && moderators.length > 0 ? roles.find((role) => role.id === moderators[0]) : undefined;
    const ours = roles.find((role) => role.id === remembered.roles?.[spec.key] && !claimedRoles.has(role.id));
    const named = roles
      .filter((role) => role.id !== guildId && !role.managed && !claimedRoles.has(role.id) && names.includes(plainName(role.name)))
      .sort((a, b) => names.indexOf(plainName(a.name)) - names.indexOf(plainName(b.name)) || byPosition(b, a))[0];
    const existing = inUse ?? ours ?? named;
    const owner = spec.moderator ? Feature.MODERATORS : (spec.feature ?? null);
    // Not made when its feature isn't being set up.
    if (!existing && owner && hasSettings(owner)) {
      continue;
    }
    if (existing) {
      claimedRoles.add(existing.id);
    }
    roleItems.push({
      id: `role:${spec.key}`,
      key: spec.key,
      name: existing?.name ?? spec.name,
      color: spec.color ?? null,
      emoji: spec.emoji ?? null,
      level: spec.level ?? null,
      mentionable: spec.mentionable === true,
      moderator: spec.moderator === true,
      tickets: spec.tickets === true,
      permissions: spec.moderator && !existing ? moderatorPermissions(botBits, personBits) : [],
      status: existing ? KEPT : NEW,
      existingId: existing?.id ?? null,
      // Made by a template, so it may be handed out; a role that was here before may not.
      ours: Boolean(existing && existing.id === ours?.id),
      feature: owner ? `feature:${owner}` : null,
    });
  }
  const roleItem = (key) => roleItems.find((item) => item.key === key);
  const canGive = (item) => item.status === NEW || item.ours;

  // --- Channels ------------------------------------------------------------
  const ordered = [...channels].sort(byPosition);
  const byId = new Map(channels.map((channel) => [channel.id, channel]));
  const specs = template.categories.flatMap((category) => category.channels);
  const found = new Map(); // spec key → { channel, ours }
  // The channel a feature already works in is that feature's channel. It can
  // be another one as well: #general stays the general channel when welcome
  // messages go there.
  for (const spec of specs) {
    const channel = byId.get(CHANNEL_IN_USE[spec.key]?.(settings, guild));
    if (channel) {
      found.set(spec.key, { channel, ours: remembered.channels?.[spec.key] === channel.id });
    }
  }
  const standsFor = new Map(); // channel ID → the spec key it's listed under
  const claim = (spec, channel, ours) => {
    if (channel && !standsFor.has(channel.id) && !found.has(spec.key)) {
      standsFor.set(channel.id, spec.key);
      found.set(spec.key, { channel, ours });
    }
  };
  // What a template made comes before what only has the name.
  for (const spec of specs) {
    claim(spec, byId.get(remembered.channels?.[spec.key]), true);
  }
  const staffRoleIds = [...moderators, ...template.roles.filter((spec) => spec.staff).map((spec) => remembered.roles?.[spec.key]).filter(Boolean)];
  for (const spec of specs) {
    const names = namesOf(spec);
    const types = typesFor(spec);
    const match = ordered
      .filter((channel) => !standsFor.has(channel.id) && types.includes(channel.type) && names.includes(plainName(channel.name)))
      .filter((channel) => spec.access !== ChannelAccess.LOG || !membersCanSee(channel, { guildId, roles, staffRoleIds }))
      .sort((a, b) => names.indexOf(plainName(a.name)) - names.indexOf(plainName(b.name)) || byPosition(a, b))[0];
    claim(spec, match, false);
  }
  // A channel with another name than any of the template's is listed for the
  // first job it does.
  for (const [key, { channel }] of found) {
    if (!standsFor.has(channel.id)) {
      standsFor.set(channel.id, key);
    }
  }

  // A category new channels can go in: Rabble can see it, make channels and
  // set permissions there, and it has room for them all.
  const usable = (category, spec) => {
    const bits = reader?.channel(category.id) ?? 0n;
    const children = channels.filter((channel) => channel.parent_id === category.id).length;
    return missingNames(bits, ["ViewChannel", "ManageChannels", "ManageRoles"]).length === 0 && children + spec.channels.length <= SERVER_ROOM.perCategory;
  };
  const claimedCategories = new Set();
  const categoryFor = (spec) => {
    const names = namesOf(spec);
    const candidates = ordered.filter((channel) => channel.type === GuildCategory && !claimedCategories.has(channel.id) && usable(channel, spec));
    const match =
      candidates.find((category) => category.id === remembered.channels?.[`category:${spec.key}`]) ??
      candidates
        .filter((category) => names.includes(plainName(category.name)))
        // The team's channels only go in a category that is already the team's.
        .filter((category) => spec.access !== ChannelAccess.STAFF || !membersCanSee(category, { guildId, roles, staffRoleIds }))
        .sort((a, b) => names.indexOf(plainName(a.name)) - names.indexOf(plainName(b.name)) || byPosition(a, b))[0];
    if (match) {
      claimedCategories.add(match.id);
    }
    return match;
  };

  const categories = template.categories.map((spec) => {
    const existing = categoryFor(spec);
    const items = spec.channels.flatMap((channel) => {
      const match = found.get(channel.key);
      if (!match && channel.feature && hasSettings(channel.feature)) {
        return [];
      }
      // Announcement channels and forums need a Community server.
      const kind = !isCommunity && channel.kind !== ChannelKind.VOICE ? ChannelKind.TEXT : channel.kind;
      return [
        {
          id: `channel:${channel.key}`,
          key: channel.key,
          name: match?.channel.name ?? channel.name,
          kind: match ? kindOf(match.channel) : kind,
          // What it would be on a Community server, when that's something else.
          wants: match || kind === channel.kind ? null : channel.kind,
          access: channel.access,
          topic: match ? null : (channel.topic ?? null),
          status: match ? KEPT : NEW,
          existingId: match?.channel.id ?? null,
          ours: match?.ours ?? false,
          feature: channel.feature ? `feature:${channel.feature}` : null,
        },
      ];
    });
    return {
      id: `category:${spec.key}`,
      key: spec.key,
      name: existing?.name ?? spec.name,
      access: spec.access ?? ChannelAccess.OPEN,
      status: existing ? KEPT : NEW,
      existingId: existing?.id ?? null,
      channels: items,
    };
  });
  const channelItem = (key) => categories.flatMap((category) => category.channels).find((item) => item.key === key);

  // --- Features ------------------------------------------------------------
  const features = template.features.map((key) => {
    const channel = FEATURE_CHANNEL[key] ? channelItem(FEATURE_CHANNEL[key]) : undefined;
    const item = {
      id: `feature:${key}`,
      key,
      status: NEW,
      reason: null,
      // Items it can't do without, and items it needs at least one of.
      needs: FEATURE_CHANNEL[key] ? [`channel:${FEATURE_CHANNEL[key]}`] : [],
      needsAny: null,
      suggested: true,
      note: null,
      // What the page says about it.
      channel: channel ? channel.name : null,
      detail: null,
    };
    if (key === Feature.MODERATORS) {
      item.needs = ["role:moderator"];
      item.detail = roleItem("moderator")?.name ?? null;
    }
    if (key === Feature.LEVELING) {
      item.detail = roleItems.filter((role) => role.level && canGive(role)).map((role) => ({ id: role.id, role: role.name, level: role.level }));
    }
    if (key === Feature.ROLE_PANEL) {
      const pings = roleItems.filter((role) => role.feature === item.id && canGive(role));
      item.needsAny = pings.map((role) => role.id);
      item.detail = pings.map((role) => ({ id: role.id, role: role.name }));
    }
    if (key === Feature.TICKETS) {
      item.detail = template.tickets.map((type) => type.label);
    }

    // The rules are only written into a channel a template made and nobody has
    // posted in yet.
    const existingRules = key === Feature.RULES && channel?.status === KEPT ? byId.get(channel.existingId) : undefined;
    const rulesTaken = existingRules && !(channel.ours && !existingRules.last_message_id);
    // Every ping role is already the server's own: nothing to put on a panel.
    const nothingToPick = item.needsAny?.length === 0;
    if (hasSettings(key) || rulesTaken || nothingToPick) {
      return { ...item, status: KEPT };
    }

    const wanted = FEATURE_PERMISSIONS[key];
    const missing = missingNames(botBits, wanted);
    if (missing.length > 0) {
      return { ...item, status: BLOCKED, suggested: false, reason: { missing, channel: null } };
    }
    // Where it works, when that's there already: its channel, or for voice
    // rooms (which Rabble makes next to the first one) the category.
    const category = key === Feature.TEMP_VOICE ? categories.find((entry) => entry.channels.includes(channel)) : undefined;
    for (const place of [channel, category]) {
      const missingThere = place?.status === KEPT ? missingNames(reader?.channel(place.existingId) ?? 0n, wanted) : [];
      if (missingThere.length > 0) {
        return { ...item, status: BLOCKED, suggested: false, reason: { missing: missingThere, channel: place.name } };
      }
    }
    if (key === Feature.ROLE_PANEL && isCommunity) {
      return { ...item, suggested: false, note: Note.ONBOARDING };
    }
    if (channel?.status === KEPT && !channel.ours) {
      return { ...item, suggested: false, note: Note.EXISTING_CHANNEL };
    }
    const moderator = key === Feature.MODERATORS ? roleItem("moderator") : undefined;
    if (moderator?.status === KEPT && !moderator.ours) {
      // Someone who can ban already may as well do it with Rabble. Anyone else
      // would get more than they have now, so that takes a tick.
      const role = roles.find((entry) => entry.id === moderator.existingId);
      const canBan = missingNames(big(role?.permissions), ["BanMembers"]).length === 0;
      return canBan ? item : { ...item, suggested: false, note: Note.EXISTING_ROLE };
    }
    return item;
  });

  // Things made only for a feature go when the feature can't be set up.
  const settable = new Set(features.filter((feature) => feature.status === NEW).map((feature) => feature.id));
  const wantedItem = (item) => item.status === KEPT || !item.feature || settable.has(item.feature);
  // A channel that does two jobs is listed once.
  const listedOnce = (item) => item.status !== KEPT || standsFor.get(item.existingId) === item.key || features.some((feature) => feature.status === NEW && feature.needs.includes(item.id));
  return {
    template: template.id,
    community: isCommunity,
    // Names of the permissions without which nothing can be made.
    missing: missingNames(botBits, NEEDED_PERMISSIONS),
    room: {
      channels: Math.max(0, SERVER_ROOM.channels - channels.length),
      categories: Math.max(0, SERVER_ROOM.categories - channels.filter((channel) => channel.type === GuildCategory).length),
      roles: Math.max(0, SERVER_ROOM.roles - roles.length),
    },
    categories: categories.map((category) => ({ ...category, channels: category.channels.filter((item) => wantedItem(item) && listedOnce(item)) })).filter((category) => category.channels.length > 0),
    roles: roleItems.filter(wantedItem),
    features,
  };
}

export function kindOf(channel) {
  switch (channel.type) {
    case GuildVoice:
    case GuildStageVoice:
      return ChannelKind.VOICE;
    case GuildAnnouncement:
      return ChannelKind.ANNOUNCEMENT;
    case GuildForum:
    case GuildMedia:
      return ChannelKind.FORUM;
    default:
      return ChannelKind.TEXT;
  }
}

export { BLOCKED, KEPT, NEW };
