// The channel to suggest to a server that hasn't picked one for Rabble updates
// (channelNews.js): where Discord itself posts for the moderators of a
// Community server. That's its community updates channel ("moderator-only" when
// Discord made it), or else the one for safety notifications.
//
// A channel regular members can see is never suggested, and it stays a
// suggestion: nothing is posted there until someone on the staff picks it.
//
// These channels are often closed to Rabble too. Discord then leaves them out
// of the channel list, so all that's known is that they exist; staff have to
// let Rabble in before it can post there.

import { ChannelType } from "discord.js";
import { moderatorRoleIds, staffRoleIds } from "../moderation/checks.js";
import { membersCanSee } from "../permissions/apiPermissions.js";
import { botPermissionReader } from "../permissions/botAccess.js";
import { missingNames, POST } from "../permissions/featureNeeds.js";
import { Setting } from "../settings/guildSettings.js";

const POSTABLE = [ChannelType.GuildText, ChannelType.GuildAnnouncement];

// Roles that are staff here, whatever Discord permissions they have.
const teamRoleIds = (guildSettings, guildId) => [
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

// The same for a server in the bot's cache: the discord.js channel, or undefined.
// Channels Rabble can't see are in there, closed to @everyone and without a name.
export function suggestedUpdatesChannel(guild, guildSettings) {
  const channels = [guild.publicUpdatesChannelId, guild.safetyAlertsChannelId].map((id) => guild.channels.cache.get(id));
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
  return channels.find((channel) => channel && channel.id === suggestion?.channelId);
}
