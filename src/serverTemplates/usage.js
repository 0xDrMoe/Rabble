// Whether something a template made is in use by now, so that undoing the
// template (undo.js) never takes away what someone relies on:
//
//   discordUse()       Discord: the server's own settings, Onboarding, planned
//                      events, invite links, webhooks and threads
//   voiceUse()         who is in a voice channel right now
//   rabbleUse()        Rabble's tables: feeds, forms, giveaways and so on
//   settingsUse()      Rabble's settings
//
// Each gives a Map of ID → { why, page? }. channelContents() looks inside one
// channel. Someone writing in a channel is always a reason to keep it; what
// Rabble posts there by itself isn't.

import { ChannelType } from "discord.js";
import { Setting } from "../settings/guildSettings.js";
import { VOICE_TIME_TICK_MS } from "../voice/voiceTime.js";
import { FEATURE_CHANNEL } from "./plan.js";
import { Feature } from "./templates.js";

// Why something stays, for the page's own words (templateStays_<why>).
export const Use = Object.freeze({
  CONTENT: "content", // there are messages, threads or posts in it
  RULES: "rules", // someone rewrote the starter rules
  DISCORD: "discord", // the server's settings in Discord use it
  EVENT: "event", // an event is planned in it
  INVITE: "invite", // an invite link leads to it
  WEBHOOK: "webhook", // another app posts in it
  VOICE: "voice", // someone is in it right now
  RABBLE: "rabble", // another part of Rabble uses it ({ page }, when it has one)
  MEMBERS: "members", // members have the role ({ count })
  ACCESS: "access", // the role is used in the permissions of a channel ({ name })
  UNKNOWN: "unknown", // Discord didn't say what's in it
});

const isId = (value) => typeof value === "string" && /^\d{17,20}$/.test(value);
// A feature that's switched off can still have its settings.
export const isOff = (value) => (value ?? null) === null || value.enabled === false;
// Every ID anywhere in a saved value, also inside texts ("Read <#123> first").
export const idsIn = (value) => new Set(JSON.stringify(value ?? null).match(/\d{17,20}/g) ?? []);

// Whether a role is in a channel's or category's permissions.
export const opensWith = (channel, roleId) => (channel.permission_overwrites ?? []).some((entry) => entry.id === roleId);

// --- Discord -----------------------------------------------------------------

// The channels a server's own settings can name. Discord doesn't let go of the
// first two while Community is on.
const SERVER_CHANNELS = ["rules_channel_id", "public_updates_channel_id", "safety_alerts_channel_id", "system_channel_id", "afk_channel_id", "widget_channel_id"];

// What Rabble may not look at doesn't stop an undo. Anything else that goes
// wrong does: it's better to try again than to guess.
async function ifAllowed(request, otherwise) {
  try {
    return await request;
  } catch (error) {
    if (error?.status === 403 || error?.status === 404) {
      return otherwise;
    }
    throw error;
  }
}

// Options: discord (dashboard/discordApi.js), guildId, guild, and botIds: the
// user IDs Rabble has or had here (a server's own bot has another one).
export async function discordUse({ discord, guildId, guild, botIds }) {
  const [threads, events, invites, webhooks, onboarding] = await Promise.all([
    discord.activeThreads(guildId),
    ifAllowed(discord.scheduledEvents(guildId), []),
    ifAllowed(discord.invites(guildId), []),
    ifAllowed(discord.webhooks(guildId), []),
    (guild.features ?? []).includes("COMMUNITY") ? ifAllowed(discord.onboarding(guildId), null) : null,
  ]);
  const uses = new Map();
  // The first reason found is the one shown.
  const add = (ids, why) => ids.filter((id) => isId(id) && !uses.has(id)).forEach((id) => uses.set(id, { why }));
  add(SERVER_CHANNELS.map((field) => guild[field]), Use.DISCORD);
  if (onboarding?.enabled) {
    const options = (onboarding.prompts ?? []).flatMap((prompt) => prompt.options ?? []);
    add([...(onboarding.default_channel_ids ?? []), ...options.flatMap((option) => [...(option.channel_ids ?? []), ...(option.role_ids ?? [])])], Use.DISCORD);
  }
  add(events.map((event) => event.channel_id), Use.EVENT);
  add(invites.filter((invite) => !botIds.has(invite.inviter?.id)).map((invite) => invite.channel?.id), Use.INVITE);
  add(webhooks.filter((webhook) => !botIds.has(webhook.application_id) && !botIds.has(webhook.user?.id)).map((webhook) => webhook.channel_id), Use.WEBHOOK);
  add(threads.map((thread) => thread.parent_id), Use.CONTENT);
  return uses;
}

// --- Voice -----------------------------------------------------------------------

// More people than this in voice at once aren't all looked up.
const VOICE_LOOKUPS = 50;

// Talking leaves nothing to find in a channel, and Discord only tells where one
// person is. So it's asked about everyone whose time in voice was counted a
// moment ago (voice/voiceTime.js does that once a minute).
// `voiceTimes` is a VoiceTimeStore.
export async function voiceUse({ discord, guildId, voiceTimes, now = Date.now() }) {
  const people = voiceTimes.countedSince(guildId, now - 2 * VOICE_TIME_TICK_MS, VOICE_LOOKUPS);
  const found = await Promise.all(people.map((userId) => ifAllowed(discord.voiceState(guildId, userId), null)));
  return new Map(found.filter((state) => isId(state?.channel_id)).map((state) => [state.channel_id, { why: Use.VOICE }]));
}

// --- Rabble --------------------------------------------------------------------

// The tables that point at a channel or role, and the dashboard page they
// belong to (null: only a command). `open` leaves out what's over: a finished
// giveaway doesn't need its channel any more.
export const TABLES = Object.freeze([
  { table: "feeds", columns: ["channel_id", "role_id", "role_ids"], page: "feeds" },
  { table: "form_feeds", columns: ["channel_id", "role_id", "role_ids"], page: "forms" },
  { table: "scheduled_messages", columns: ["channel_id"], page: "scheduled" },
  { table: "stickies", columns: ["channel_id"], page: "sticky" },
  { table: "application_forms", columns: ["review_channel_id", "panel_channel_id", "reviewer_role_ids", "accept_role_id"], page: "applications" },
  { table: "economy_items", columns: ["role_id"], page: "economy" },
  { table: "calendar_events", columns: ["ping_role_ids"], page: "events" },
  { table: "giveaways", columns: ["channel_id", "required_role_id", "bonus_role_id"], open: "ended_at IS NULL", page: null },
  { table: "polls", columns: ["channel_id", "required_role_id"], open: "ended_at IS NULL", page: null },
  { table: "reminders", columns: ["channel_id"], open: "delivered_at IS NULL", page: null },
  { table: "bump_reminders", columns: ["channel_id"], page: "automation" },
]);

export function rabbleUse(db, guildId) {
  const uses = new Map();
  for (const { table, columns, open, page } of TABLES) {
    const rows = db.prepare(`SELECT ${columns.join(", ")} FROM ${table} WHERE guild_id = ?${open ? ` AND ${open}` : ""}`).all(guildId);
    for (const id of idsIn(rows)) {
      if (!uses.has(id)) {
        uses.set(id, { why: Use.RABBLE, page });
      }
    }
  }
  return uses;
}

// The dashboard page of each setting that can name a channel or role.
const PAGE_OF = Object.freeze({
  [Setting.COUNTRY_CHANNEL]: "country",
  [Setting.COUNTRY_ROLES]: "country",
  [Setting.COUNTRY_GUIDE]: "country",
  [Setting.COUNTRY_GUIDE_POST]: "country",
  [Setting.STAFF_ROLES]: "moderation",
  [Setting.MOD_ROLES]: "moderation",
  [Setting.QUARANTINE_ROLE]: "moderation",
  [Setting.LOGS_CHANNEL]: "logging",
  [Setting.MOD_LOG_CHANNEL]: "logging",
  [Setting.SERVER_LOG_CHANNEL]: "logging",
  [Setting.LOG_ROUTES]: "logging",
  [Setting.LOG_IGNORED_CHANNELS]: "logging",
  [Setting.LOG_IGNORED_ROLES]: "logging",
  [Setting.WEEKLY_REPORT_CHANNEL]: "logging",
  [Setting.UPDATES_CHANNEL]: "logging",
  [Setting.DASHBOARD_ROLES]: "access",
  [Setting.COMMAND_RULES]: "access",
  [Setting.AUTOMOD]: "automod",
  [Setting.MEDIA_ONLY]: "automod",
  [Setting.HONEYPOT]: "honeypot",
  [Setting.HONEYPOT_POST]: "honeypot",
  [Setting.WELCOME_CHANNEL]: "welcome",
  [Setting.WELCOME_MESSAGE]: "welcome",
  [Setting.WELCOME_EMBED]: "welcome",
  [Setting.WELCOME_DM]: "welcome",
  [Setting.WELCOME_DM_EMBED]: "welcome",
  [Setting.LEAVE_CHANNEL]: "welcome",
  [Setting.LEAVE_MESSAGE]: "welcome",
  [Setting.LEAVE_EMBED]: "welcome",
  [Setting.MILESTONES]: "welcome",
  [Setting.BOOST_THANKS]: "welcome",
  [Setting.AUTOROLES]: "roles",
  [Setting.BOT_AUTOROLES]: "roles",
  [Setting.ROLE_PANELS]: "roles",
  [Setting.ROLE_PERSIST]: "roles",
  [Setting.TAGS]: "tags",
  [Setting.STARBOARD]: "starboard",
  [Setting.LEVELING]: "levels",
  [Setting.WEEKLY_BOARD_CHANNEL]: "levels",
  [Setting.WEEKLY_BOARD_ROLE]: "levels",
  [Setting.TICKETS]: "tickets",
  [Setting.TICKET_PANEL]: "tickets",
  [Setting.TICKET_CATEGORIES]: "tickets",
  [Setting.TICKET_PANELS]: "tickets",
  [Setting.TICKET_LOG_CHANNEL]: "tickets",
  [Setting.TICKET_AI]: "ai",
  [Setting.JOIN_GATE]: "raid",
  [Setting.LOCKDOWN]: "raid",
  [Setting.ANTI_NUKE]: "antinuke",
  [Setting.BIRTHDAYS]: "birthdays",
  [Setting.AUTO_RESPONDERS]: "responders",
  [Setting.APPEALS]: "appeals",
  [Setting.STATS_COUNTERS]: "counters",
  [Setting.CHANNEL_AUTOMATION]: "automation",
  [Setting.COLORS]: "colors",
  [Setting.COLOR_OPTIONS]: "colors",
  [Setting.COLOR_PANELS]: "colors",
  [Setting.MUSIC]: "music",
  [Setting.QUOTES]: "quotes",
  [Setting.CALENDARS]: "events",
});

// `settings`: a server's saved settings, without what's about to be switched off.
export function settingsUse(settings) {
  const uses = new Map();
  for (const [setting, value] of Object.entries(settings)) {
    if (setting === Setting.SERVER_TEMPLATE || isOff(value)) {
      continue;
    }
    for (const id of idsIn(value)) {
      if (!uses.has(id)) {
        uses.set(id, { why: Use.RABBLE, page: PAGE_OF[setting] ?? null });
      }
    }
  }
  return uses;
}

// --- Inside a channel ------------------------------------------------------------

const { GuildText, GuildAnnouncement, GuildForum, GuildMedia } = ChannelType;
const FORUMS = [GuildForum, GuildMedia];
const HAVE_THREADS = [GuildText, GuildAnnouncement, ...FORUMS];
// The most Discord shows at once. With this many or more, nobody can say
// everything in it is Rabble's.
export const MESSAGES_READ = 100;
// The template's channels, by their key in templates.js, where Rabble keeps
// posting by itself: greetings, logs, starred messages.
const KEEPS_POSTING = new Set([Feature.WELCOME, Feature.LOGS, Feature.STARBOARD, Feature.BIRTHDAYS].map((feature) => FEATURE_CHANNEL[feature]).concat("ticketLog"));

// What's in a channel a template made: { why, posts }. `why` is null while
// there's nothing but the `posts` Rabble put there by itself.
// Options:
//   discord, guildId, botIds   as for discordUse
//   channel        the channel as Discord's API gives it
//   key            which of the template's channels it is
//   posted         Set of the message IDs the template posted: its rules and panels
//   rulesMessage   which of those has the starter rules
//   isWritten      (messageId) => whether someone had Rabble post it from the dashboard
//   thorough       look for old threads too, for right before it's deleted
export async function channelContents({ discord, guildId, botIds, channel, key, posted, rulesMessage = null, isWritten, thorough = false }) {
  const used = (why) => ({ why, posts: 0 });
  const isForum = FORUMS.includes(channel.type);
  // Unset when nothing was ever posted. A deleted message still counts, so it
  // only says "nothing" when that's true.
  const hadMessages = Boolean(channel.last_message_id);
  const threadKinds = [
    ...(HAVE_THREADS.includes(channel.type) && (isForum ? thorough || hadMessages : thorough && hadMessages) ? ["public"] : []),
    // Starting a private thread leaves no message in the channel.
    ...(thorough && channel.type === GuildText ? ["private"] : []),
  ];
  const [messages, ...threads] = await Promise.all([
    !isForum && (thorough || hadMessages) ? discord.channelMessages(guildId, channel.id, MESSAGES_READ) : [],
    ...threadKinds.map((kind) => discord.archivedThreads(guildId, channel.id, kind)),
  ]);
  if (threads.some((list) => list.length > 0) || messages.length >= MESSAGES_READ) {
    return used(Use.CONTENT);
  }
  const isRabble = (message) => botIds.has(message.author?.id) || (Boolean(message.webhook_id) && botIds.has(message.application_id));
  // Not an answer to someone's command: that's there because they used the channel.
  const isByItself = (message) => isRabble(message) && !message.interaction_metadata && !message.interaction && !isWritten(message.id);
  for (const message of messages) {
    if (message.id === rulesMessage && message.edited_timestamp) {
      return used(Use.RULES);
    }
    if (!posted.has(message.id) && !(KEEPS_POSTING.has(key) && isByItself(message))) {
      return used(Use.CONTENT);
    }
  }
  return { why: null, posts: messages.length };
}
