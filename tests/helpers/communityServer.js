// A Community server with Discord's own channels for its moderators, as
// Discord's API and gateway send it, for the tests of Rabble updates.
import { ChannelFlags, ChannelType, Client, PermissionFlagsBits } from "discord.js";
import { vi } from "vitest";
import { G1, USER } from "./proDashboard.js";

export const UPDATES = "800000000000000001"; // community updates, "moderator-only"
export const SAFETY = "800000000000000002"; // safety notifications
export const GENERAL = "800000000000000003";
export const BOT = "100000000000000001";
export const RABBLE = "700000000000000001";
export const MODS = "700000000000000002";
export const HELPERS = "700000000000000003";
// What Rabble needs in a channel to post there.
export const ALL = ["ViewChannel", "SendMessages", "EmbedLinks"];

export const bits = (...names) => String(names.reduce((sum, name) => sum | PermissionFlagsBits[name], 0n));
const role = (id, name, permissions, extra = {}) => ({ id, name, permissions, position: 1, managed: false, colors: {}, flags: 0, ...extra });
const roles = [
  role(G1, "@everyone", bits(...ALL), { position: 0 }),
  role(RABBLE, "Rabble", bits(...ALL), { managed: true }),
  role(MODS, "Mods", bits("KickMembers")),
  role(HELPERS, "Helpers", "0"),
];

const closed = { id: G1, type: 0, allow: "0", deny: bits("ViewChannel") };
export const lets = (id, ...names) => ({ id, type: 0, allow: bits(...names), deny: "0" });
export const letIn = lets(RABBLE, "ViewChannel");
export const channel = (id, ...overwrites) => ({ id, name: `channel-${id.at(-1)}`, type: ChannelType.GuildText, position: 0, permission_overwrites: overwrites });
// Closed to members, open to the moderators, and to Rabble when it was let in.
export const staffChannel = (id, ...overwrites) => channel(id, closed, lets(MODS, "ViewChannel"), ...overwrites);
// A channel Rabble can't see, as the gateway sends it.
export const hidden = (id) => ({ ...channel(id, closed), name: "___hidden___", flags: ChannelFlags.ChannelObfuscated });

export const community = (extra = {}) => ({ features: ["COMMUNITY"], public_updates_channel_id: UPDATES, safety_alerts_channel_id: SAFETY, roles, ...extra });

// The server in the bot: a real discord.js one, from what the gateway sends.
export function communityGuild(channels, extra = {}) {
  const client = new Client({ intents: [] });
  client.user = { id: BOT };
  const me = { user: { id: BOT, username: "Rabble", discriminator: "0" }, roles: [RABBLE], flags: 0 };
  return client.guilds._add({ id: G1, name: "Server", preferred_locale: "en-US", ...community(extra), channels, members: [me] });
}

// The same server on the dashboard, for proDashboard()'s `discordExtra`.
export const communityApi = (channels, extra = {}) => ({
  guild: vi.fn(async (id) => ({ id, name: "Server", icon: null, owner_id: USER, ...community(extra) })),
  channels: vi.fn(async () => channels),
  botMember: vi.fn(async () => ({ roles: [RABBLE], user: { id: BOT } })),
});
