// Which channel Rabble updates (channelNews.js) go to in a server that hasn't
// picked one: where Discord itself posts for the moderators of a Community
// server. That's its community updates channel ("moderator-only" when Discord
// made it), or else the one for safety notifications. Never a channel regular
// members can see.
//
// Where Rabble can already post there, updates start by themselves, unless the
// server turned them off (updatesChoice.js). Everywhere else it's a suggestion.
// These channels are often closed to Rabble: Discord then leaves them out of
// the channel list, so all that's known is that they exist, and staff have to
// let Rabble in first.

import { ChannelType } from "discord.js";
import { isCustomBot } from "../guilds/guildScope.js";
import { moderatorRoleIds, staffRoleIds } from "../moderation/checks.js";
import { membersCanSee } from "../permissions/apiPermissions.js";
import { botPermissionReader } from "../permissions/botAccess.js";
import { missingNames, POST } from "../permissions/featureNeeds.js";
import { Setting } from "../settings/guildSettings.js";
import { updatesUndecided } from "./updatesChoice.js";

const POSTABLE = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

// Roles that are staff here, whatever Discord permissions they have.
export const teamRoleIds = (guildSettings, guildId) => [
  ...moderatorRoleIds(guildSettings, guildId),
  ...staffRoleIds(guildSettings, guildId),
  ...guildSettings.getList(guildId, Setting.DASHBOARD_ROLES),
];

// Where Discord posts for a Community server's moderators, best first.
export const moderatorNoticeChannelIds = (guild) =>
  (guild.features ?? []).includes("COMMUNITY") ? [...new Set([guild.public_updates_channel_id, guild.safety_alerts_channel_id])].filter(Boolean) : [];

// { channelId, missing }, or null with nothing to suggest. `missing` names the
// permissions Rabble still needs there to post; a channel it can post in
// already comes before one it can't.
//
// `guild` and `channels` as Discord's API gives them; `reader` reads Rabble's
// permissions (permissions/apiPermissions.js), or is null when Discord didn't say.
export function suggestUpdatesChannel({ guildSettings, guildId, guild, channels, reader }) {
  const who = { guildId, roles: guild.roles ?? [], staffRoleIds: teamRoleIds(guildSettings, guildId) };
  const suggestions = moderatorNoticeChannelIds(guild).flatMap((channelId) => {
    const channel = channels.find((entry) => entry.id === channelId);
    if (!channel) {
      // Rabble has everything @everyone has, so members can't see it either.
      return [{ channelId, missing: POST }];
    }
    if (!POSTABLE.includes(channel.type) || membersCanSee(channel, who)) {
      return [];
    }
    return [{ channelId, missing: reader ? missingNames(reader.channel(channelId) ?? 0n, POST) : [] }];
  });
  return suggestions.find(({ missing }) => missing.length === 0) ?? suggestions[0] ?? null;
}

// The same for a server in the bot's cache: { channel, missing } with the
// discord.js channel, or null. Channels Rabble can't see are in there, closed to
// @everyone and without a name.
function suggestionFor(guild, guildSettings) {
  const channels = [guild.publicUpdatesChannelId, guild.safetyAlertsChannelId].map((id) => id && guild.channels.cache.get(id));
  if (!channels.some(Boolean)) {
    return null;
  }
  const suggestion = suggestUpdatesChannel({
    guildSettings,
    guildId: guild.id,
    guild: {
      features: guild.features,
      public_updates_channel_id: channels[0]?.id,
      safety_alerts_channel_id: channels[1]?.id,
      roles: guild.roles.cache.map(({ id, managed, permissions }) => ({ id, managed, permissions: permissions.bitfield })),
    },
    channels: channels.filter(Boolean).map(({ id, type, permissionOverwrites }) => ({
      id,
      type,
      permission_overwrites: permissionOverwrites.cache.map((entry) => ({ id: entry.id, type: entry.type, allow: entry.allow.bitfield, deny: entry.deny.bitfield })),
    })),
    reader: botPermissionReader(guild),
  });
  return suggestion && { channel: channels.find((channel) => channel?.id === suggestion.channelId), missing: suggestion.missing };
}

// The channel to suggest, whether Rabble can post there yet or not.
export const suggestedUpdatesChannel = (guild, guildSettings) => suggestionFor(guild, guildSettings)?.channel;

// Whether updates start by themselves in this server, now or once Rabble can
// post for its moderators: only while it hasn't chosen. A server's own bot
// (customBots/) never starts posting about Rabble by itself.
export const updatesStartByThemselves = (guildSettings, guildId) => !isCustomBot() && updatesUndecided(guildSettings, guildId);

// Where they started: only where Rabble is known to be able to post.
export function automaticUpdatesChannel(guild, guildSettings) {
  if (!updatesStartByThemselves(guildSettings, guild.id) || !botPermissionReader(guild)) {
    return undefined;
  }
  const suggestion = suggestionFor(guild, guildSettings);
  return suggestion?.missing.length === 0 ? suggestion.channel : undefined;
}

// Where a server's updates go now, picked or not: { channelId, automatic }, or
// null when they aren't posted there.
export function updatesTarget(guild, guildSettings) {
  const picked = guildSettings.get(guild.id, Setting.UPDATES_CHANNEL);
  if (picked) {
    return { channelId: picked, automatic: false };
  }
  const channel = automaticUpdatesChannel(guild, guildSettings);
  return channel ? { channelId: channel.id, automatic: true } : null;
}
