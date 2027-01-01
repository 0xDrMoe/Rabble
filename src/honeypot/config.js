// The honeypot's settings: a trap channel nobody has a reason to post in.
// Spam bots and hacked accounts post in every channel they can see, so
// whoever posts in this one is removed on the spot (honeypot.js). The whole
// configuration is one setting (Setting.HONEYPOT), saved as a JSON object:
//
//   { channelId, action, timeoutMinutes, warning }
//
// No channel means the honeypot is off. normalizeHoneypot() reads a saved
// value and never throws; checkHoneypot() is strict, for the dashboard.
//
// Nothing here needs discord.js, so the dashboard and the permission checks
// can read it too.

import { Setting } from "../settings/guildSettings.js";

// What happens to whoever posts in the trap channel. The names are saved in
// the settings, so never rename one.
export const HoneypotAction = Object.freeze({
  SOFTBAN: "softban", // kick them and delete their last hour of messages; they can join again
  BAN: "ban", // ban them and delete their last hour of messages
  TIMEOUT: "timeout", // delete the message and time them out, for staff to look at
});
export const HONEYPOT_ACTIONS = Object.values(HoneypotAction);
export const DEFAULT_HONEYPOT_ACTION = HoneypotAction.SOFTBAN;

// How long "time out" lasts, in minutes (Discord's longest is 28 days).
export const MIN_TIMEOUT_MINUTES = 1;
export const MAX_TIMEOUT_MINUTES = 40320;
export const DEFAULT_TIMEOUT_MINUTES = 1440;

// How far back a kick or ban deletes the account's messages, everywhere in
// the server: a hacked account posts its spam in every channel within seconds.
export const DELETE_MESSAGE_SECONDS = 60 * 60;

// How the reason of every case the honeypot makes starts. Cases are counted by
// it, and so did migration 113 (storage/database.js): never change it.
export const CASE_REASON_START = "Honeypot · posted in ";

// The Discord permission each action needs, server-wide.
export const ACTION_PERMISSION = Object.freeze({
  [HoneypotAction.SOFTBAN]: "BanMembers",
  [HoneypotAction.BAN]: "BanMembers",
  [HoneypotAction.TIMEOUT]: "ModerateMembers",
});
// What the bot needs in the trap channel itself: to read what's posted, to
// post its warning and to delete what it catches.
export const CHANNEL_PERMISSIONS = Object.freeze(["ViewChannel", "SendMessages", "ManageMessages"]);

// Settings that name a channel the server already posts in. Those, and the
// channels Discord itself posts in (rules, welcome messages, updates), can't
// be the trap: people have a reason to be there.
export const RESERVED_CHANNEL_SETTINGS = Object.freeze([
  Setting.LOGS_CHANNEL,
  Setting.MOD_LOG_CHANNEL,
  Setting.SERVER_LOG_CHANNEL,
  Setting.TICKET_LOG_CHANNEL,
  Setting.WELCOME_CHANNEL,
  Setting.LEAVE_CHANNEL,
  Setting.COUNTRY_CHANNEL,
]);

const SNOWFLAKE = /^\d{17,20}$/;
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isMinutes = (value) => Number.isInteger(value) && value >= MIN_TIMEOUT_MINUTES && value <= MAX_TIMEOUT_MINUTES;

export class InvalidHoneypot extends Error {
  name = "InvalidHoneypot";
}

// The honeypot switched off.
export const defaultHoneypot = () => ({ channelId: null, action: DEFAULT_HONEYPOT_ACTION, timeoutMinutes: DEFAULT_TIMEOUT_MINUTES, warning: true });

// The saved value with defaults filled in. Never throws.
export function normalizeHoneypot(saved) {
  const config = defaultHoneypot();
  if (!isObject(saved)) {
    return config;
  }
  if (typeof saved.channelId === "string" && SNOWFLAKE.test(saved.channelId)) {
    config.channelId = saved.channelId;
  }
  if (HONEYPOT_ACTIONS.includes(saved.action)) {
    config.action = saved.action;
  }
  if (isMinutes(saved.timeoutMinutes)) {
    config.timeoutMinutes = saved.timeoutMinutes;
  }
  config.warning = saved.warning !== false;
  return config;
}

export const honeypotOn = (config) => Boolean(config?.channelId);

// The channels Discord itself posts in, from a server as Discord's API sends
// it (snake_case) or as discord.js holds it (camelCase). Gaps allowed.
export const discordOwnChannels = (guild) => [
  guild?.rules_channel_id ?? guild?.rulesChannelId,
  guild?.system_channel_id ?? guild?.systemChannelId,
  guild?.public_updates_channel_id ?? guild?.publicUpdatesChannelId,
  guild?.safety_alerts_channel_id ?? guild?.safetyAlertsChannelId,
];

// The channels that can't be the trap. `settings` is the server's saved
// settings ({ [Setting]: value }); `discordChannelIds` the ones Discord uses
// (discordOwnChannels), gaps allowed.
export function reservedChannels(settings = {}, discordChannelIds = []) {
  const ids = [...discordChannelIds, ...RESERVED_CHANNEL_SETTINGS.map((setting) => settings?.[setting])];
  return new Set(ids.filter((id) => typeof id === "string" && SNOWFLAKE.test(id)));
}

// Checks dashboard input. Returns what to save, or null when no channel is
// picked (off). `isChannel(id)` says whether an ID is a text channel of this
// server, `isReserved(id)` whether it is one that can't be the trap
// (reservedChannels). Throws InvalidHoneypot; `reserved` is set on the error
// when that was why.
export function checkHoneypot(value, { isChannel, isReserved = () => false }) {
  if (value === null) {
    return null;
  }
  if (!isObject(value)) {
    throw new InvalidHoneypot("The honeypot is { channelId, action, timeoutMinutes, warning }.");
  }
  if (value.channelId === null || value.channelId === undefined || value.channelId === "") {
    return null;
  }
  if (!isChannel(value.channelId)) {
    throw new InvalidHoneypot("Pick a text channel from this server for the honeypot.");
  }
  if (isReserved(value.channelId)) {
    throw Object.assign(new InvalidHoneypot("That channel is already used for rules, welcome messages, updates or logs. Pick an empty channel nobody has a reason to post in."), { reserved: true });
  }
  if (!HONEYPOT_ACTIONS.includes(value.action)) {
    throw new InvalidHoneypot(`The honeypot's action is one of: ${HONEYPOT_ACTIONS.join(", ")}.`);
  }
  // Optional, so a page or backup from before an option existed still saves.
  if (value.timeoutMinutes !== undefined && !isMinutes(value.timeoutMinutes)) {
    throw new InvalidHoneypot(`The honeypot's timeout must be a whole number from ${MIN_TIMEOUT_MINUTES} to ${MAX_TIMEOUT_MINUTES} minutes.`);
  }
  if (value.warning !== undefined && typeof value.warning !== "boolean") {
    throw new InvalidHoneypot("Say whether the honeypot posts its warning.");
  }
  return normalizeHoneypot(value);
}

const ACTION_WORDS = Object.freeze({
  [HoneypotAction.SOFTBAN]: "kick and delete recent messages",
  [HoneypotAction.BAN]: "ban and delete recent messages",
});

// For the logs: "<#123> · kick and delete recent messages · warning posted".
export function describeHoneypot(value) {
  const config = normalizeHoneypot(value);
  if (!config.channelId) {
    return "off";
  }
  const action = ACTION_WORDS[config.action] ?? `time out for ${config.timeoutMinutes} min`;
  return `<#${config.channelId}> · ${action} · ${config.warning ? "warning posted" : "no warning"}`;
}
