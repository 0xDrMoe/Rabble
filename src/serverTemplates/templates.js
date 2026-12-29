// Ready-made server setups for the dashboard's Templates page: the channels,
// categories and roles a kind of server starts with, and the Rabble features
// that go with them.
//
// Plain data, no Discord calls. plan.js compares a template with a server and
// works out what's missing; apply.js makes it. A template only ever adds:
// nothing in a server is renamed, moved, changed or deleted.
//
// A template: { id, name, icon, tone, roles, categories, features, tickets, rules }
//   name        for the logs; the page has its own words (templateName_<id>)
//   roles       highest first: { key, name, aliases?, color, hoist?, mentionable?,
//               moderator?, staff?, tickets?, feature?, level?, emoji? }
//               `staff` roles get into the team's channels; a `tickets` role
//               answers the tickets, instead of every staff role
//   categories  { key, name, aliases?, access?, channels: [{ key, name, aliases?,
//               kind, access, topic?, feature?, tags?, reaction? }] }
//   features    the Feature names it sets up, in the order they're switched on
//   tickets     the ticket types on its panel (tickets/categories.js)
//   rules       the starter rules posted in the rules channel
//
// `key` is how a server remembers what a template made (Setting.SERVER_TEMPLATE),
// so a key must keep its meaning once released; names can change freely.
// `aliases` are other names the same thing goes by: a server that already has
// one keeps it and gets no second one.
// `feature` on a channel or role means it only exists for that feature: it's
// left out when the feature isn't being set up.
//
// Names and starter texts are English; what Rabble itself says (the welcome
// message, the ticket panel) follows the server's language.

export const ChannelKind = Object.freeze({ TEXT: "text", ANNOUNCEMENT: "announcement", FORUM: "forum", VOICE: "voice" });

// Who can use a channel.
export const ChannelAccess = Object.freeze({
  OPEN: "open", // everyone, like the rest of its category
  READ: "read", // everyone reads, the team writes
  STAFF: "staff", // the team only
  LOG: "log", // the team reads, only Rabble writes
});

export const Feature = Object.freeze({
  LOGS: "logs",
  MODERATORS: "moderators",
  AUTOMOD: "automod",
  WELCOME: "welcome",
  RULES: "rules",
  TICKETS: "tickets",
  ROLE_PANEL: "rolePanel",
  LEVELING: "leveling",
  STARBOARD: "starboard",
  BIRTHDAYS: "birthdays",
  TEMP_VOICE: "tempVoice",
});

// For the logs; the page has its own words.
export const FEATURE_NAMES = Object.freeze({
  [Feature.LOGS]: "Logging",
  [Feature.MODERATORS]: "Moderators",
  [Feature.AUTOMOD]: "Automod",
  [Feature.WELCOME]: "Welcome & leave",
  [Feature.RULES]: "Starter rules",
  [Feature.TICKETS]: "Tickets",
  [Feature.ROLE_PANEL]: "Ping roles",
  [Feature.LEVELING]: "Leveling",
  [Feature.STARBOARD]: "Starboard",
  [Feature.BIRTHDAYS]: "Birthdays",
  [Feature.TEMP_VOICE]: "Voice rooms",
});

// What the Moderator role a template makes can do. Rabble can only give what it
// has itself, so anything it lacks is left out.
export const MODERATOR_ROLE_PERMISSIONS = Object.freeze([
  "KickMembers",
  "BanMembers",
  "ModerateMembers",
  "ManageMessages",
  "ManageNicknames",
  "ManageThreads",
  "MoveMembers",
  "ViewAuditLog",
]);

const { TEXT, ANNOUNCEMENT, FORUM, VOICE } = ChannelKind;
const { OPEN, READ, STAFF, LOG } = ChannelAccess;

// What Discord calls the channels every new server starts with, in the
// languages Rabble speaks, so those count as the template's own.
const GENERAL = ["general", "general chat", "chat", "main chat", "allgemein", "général", "geral", "generale", "عام"];
const TEXT_CHANNELS = ["text channels", "textkanäle", "canales de texto", "salons textuels", "canais de texto", "canali testuali", "القنوات النصية"];
const VOICE_CHANNELS = ["voice channels", "sprachkanäle", "canales de voz", "salons vocaux", "canais de voz", "canali vocali", "القنوات الصوتية"];

const text = (key, name, topic, more = {}) => ({ key, name, kind: TEXT, access: OPEN, topic, ...more });
const voice = (key, name, more = {}) => ({ key, name, kind: VOICE, access: OPEN, ...more });

// --- Channels more than one template has -----------------------------------

const welcome = text("welcome", "welcome", "New members are greeted here.", { access: READ, feature: Feature.WELCOME, aliases: ["welcomes", "arrivals", "joins", "new members"] });
const rules = text("rules", "rules", "How we treat each other. Please read these first.", { access: READ, aliases: ["server rules", "rules and info", "guidelines"] });
const announcements = text("announcements", "announcements", "News from the team.", { kind: ANNOUNCEMENT, access: READ, aliases: ["announcement", "news", "server news", "updates"] });
const roles = text("roles", "roles", "Pick what you want to be pinged about.", { access: READ, feature: Feature.ROLE_PANEL, aliases: ["get roles", "self roles", "pick roles", "role select", "reaction roles"] });
const tickets = text("tickets", "open-a-ticket", "Talk to the team in private.", { access: READ, feature: Feature.TICKETS, aliases: ["ticket", "tickets", "create a ticket", "contact staff", "contact us", "support"] });
const general = text("general", "general", "Say hi and talk about anything.", { aliases: GENERAL });
const offTopic = text("offTopic", "off-topic", "Everything that doesn't fit anywhere else.", { aliases: ["offtopic", "random"] });
const commands = text("commands", "bot-commands", "Use bot commands here, like /rank and /leaderboard.", { aliases: ["commands", "bots", "bot spam", "bot"] });
const highlights = (name) => text("highlights", name, "Messages that got 3 ⭐ or more end up here.", { access: READ, feature: Feature.STARBOARD, aliases: ["highlights", "starboard", "hall of fame", "best of"] });
const createRoom = voice("createRoom", "➕ Create a room", { feature: Feature.TEMP_VOICE, aliases: ["create a room", "create a channel", "join to create", "create voice"] });
const staffChat = text("staffChat", "staff-chat", "For the team only.", { access: STAFF, aliases: ["staff", "mod chat", "moderators", "moderator only", "team chat", "admin chat"] });
const logs = text("logs", "rabble-logs", "What happens on the server, written down by Rabble.", { access: LOG, feature: Feature.LOGS, aliases: ["logs", "log", "server logs", "bot logs", "mod logs", "audit log"] });

const information = (...channels) => ({ key: "information", name: "INFORMATION", aliases: ["info", "server info", "important", "start here", "welcome"], channels });
const community = (...channels) => ({ key: "community", name: "COMMUNITY", aliases: ["general", "chat", "chats", "chatting", "main", ...TEXT_CHANNELS], channels });
const voiceRooms = (...channels) => ({ key: "voice", name: "VOICE", aliases: ["voice chat", "voice chats", ...VOICE_CHANNELS], channels });
const staff = (...channels) => ({ key: "staff", name: "STAFF", access: STAFF, aliases: ["staff only", "team", "moderation", "mods", "admin"], channels });

// --- Roles more than one template has --------------------------------------

const moderator = { key: "moderator", name: "Moderator", color: "#5865f2", hoist: true, moderator: true, staff: true, aliases: ["mod", "mods", "moderators"] };
const regular = { key: "regular", name: "Regular", color: "#1abc9c", feature: Feature.LEVELING, level: 5, aliases: ["regulars"] };
const veteran = (name) => ({ key: "veteran", name, color: "#f1c40f", feature: Feature.LEVELING, level: 20, aliases: ["veteran", "veterans"] });
// Members give themselves these on the role panel.
const ping = (key, name, emoji, more = {}) => ({ key, name, emoji, color: null, feature: Feature.ROLE_PANEL, ...more });
const newsPings = ping("newsPings", "News pings", "📰", { aliases: ["news", "announcement pings", "announcements"] });
const eventPings = ping("eventPings", "Event pings", "📅", { aliases: ["events", "event ping"] });

// --- Tickets and rules -----------------------------------------------------

const question = (label, style, placeholder) => ({ label, style, placeholder, required: true });
const askTeam = {
  id: "ask",
  label: "Ask the team",
  emoji: "💬",
  description: "Questions about the server, or anything you'd rather say in private.",
  style: "primary",
  questions: [question("What can we help with?", "paragraph", "The more you tell us, the faster we can help.")],
};
const report = (label) => ({
  id: "report",
  label,
  emoji: "🚨",
  description: "Someone broke the rules or made you uncomfortable.",
  style: "danger",
  questions: [question("Who is it about?", "short", "Their username"), question("What happened?", "paragraph", "What they did, where and when. You can add screenshots after.")],
});

const HOUSE_RULES = [
  "**Be kind.** No harassment, hate speech or personal attacks.",
  "**Keep it safe for everyone.** No adult, violent or illegal content.",
  "**No spam.** That includes ads, invites to other servers and unwanted DMs.",
  "**Use the right channel.** Each one says what it's for at the top.",
  "**Protect privacy.** Don't share anyone's personal details, your own included.",
];
const LISTEN = "**Listen to the moderators.** If you disagree with one, talk to them in private.";
const houseRules = (...extra) => [...HOUSE_RULES, ...extra, LISTEN];

const COMMUNITY_FEATURES = [
  Feature.LOGS,
  Feature.MODERATORS,
  Feature.AUTOMOD,
  Feature.WELCOME,
  Feature.RULES,
  Feature.TICKETS,
  Feature.ROLE_PANEL,
  Feature.LEVELING,
  Feature.STARBOARD,
];

// --- The templates ---------------------------------------------------------

export const SERVER_TEMPLATES = Object.freeze([
  {
    id: "gaming",
    name: "Gaming",
    icon: "gamepad",
    tone: "purple",
    roles: [
      moderator,
      veteran("Veteran"),
      regular,
      newsPings,
      eventPings,
      // Members ping each other with this one, so anyone may.
      ping("groupPings", "LFG pings", "🎮", { mentionable: true, aliases: ["lfg", "looking for group"] }),
    ],
    categories: [
      information(welcome, rules, announcements, roles, tickets),
      community(
        general,
        text("clips", "clips-and-screenshots", "Your best plays, funniest fails and prettiest views.", { aliases: ["clips", "screenshots", "media", "highlights and clips"] }),
        highlights("highlights"),
        text("memes", "memes", "Memes, about games or not.", { aliases: ["meme"] }),
        commands,
      ),
      {
        key: "games",
        name: "GAMES",
        aliases: ["gaming", "game", "games chat"],
        channels: [
          text("group", "looking-for-group", "Say what you're playing, on which platform and when.", { aliases: ["lfg", "find a group", "team up"] }),
          text("gameChat", "game-chat", "Tips, builds, patch notes and questions.", { aliases: ["gaming", "games", "gaming chat"] }),
          text("events", "events", "Game nights and tournaments, posted by the team.", { access: READ, aliases: ["event", "tournaments", "game nights"] }),
        ],
      },
      voiceRooms(createRoom, voice("lounge", "Lobby", { aliases: ["lounge", "hangout", ...GENERAL] }), voice("squad1", "Squad 1"), voice("squad2", "Squad 2")),
      staff(staffChat, logs),
    ],
    features: [...COMMUNITY_FEATURES, Feature.TEMP_VOICE],
    tickets: [report("Report a player"), askTeam],
    rules: houseRules("**Play fair.** No cheats, hacks, boosting or account trading."),
  },
  {
    id: "creator",
    name: "Creator",
    icon: "tv",
    tone: "pink",
    roles: [
      moderator,
      veteran("Superfan"),
      regular,
      newsPings,
      // Rabble's feeds can only ping a role anyone may ping.
      ping("videoPings", "New video pings", "🎬", { mentionable: true, aliases: ["video pings", "upload pings", "uploads"] }),
      ping("livePings", "Live pings", "🔴", { mentionable: true, aliases: ["stream pings", "live", "stream alerts"] }),
    ],
    categories: [
      information(
        welcome,
        rules,
        announcements,
        text("uploads", "new-uploads", "New videos and streams, the moment they're out.", { access: READ, aliases: ["uploads", "videos", "new videos", "youtube", "streams", "stream alerts"] }),
        roles,
        tickets,
      ),
      community(
        general,
        text("fanWork", "fan-creations", "Fan art, edits and covers. Say who made it.", { aliases: ["fan art", "fanart", "art", "creations"] }),
        text("clips", "clips", "Favourite moments from the videos and streams.", { aliases: ["clip", "media"] }),
        text("ideas", "video-ideas", "What should come next? React to the ideas you like.", { aliases: ["ideas", "suggestions", "video suggestions"] }),
        highlights("fan-favorites"),
        commands,
      ),
      voiceRooms(voice("lounge", "Hangout", { aliases: ["lounge", "lobby", ...GENERAL] }), voice("watchParty", "Watch party", { aliases: ["watch together", "movie night"] })),
      staff(staffChat, text("planning", "content-planning", "Ideas, scripts and schedules before they're public.", { access: STAFF, aliases: ["planning", "content"] }), logs),
    ],
    features: COMMUNITY_FEATURES,
    tickets: [
      askTeam,
      {
        id: "business",
        label: "Business enquiry",
        emoji: "💼",
        description: "Sponsorships, collaborations and press.",
        style: "secondary",
        questions: [question("Who are you?", "short", "Your name and company"), question("What do you have in mind?", "paragraph", "What it's about, and any dates we should know.")],
      },
      report("Report a member"),
    ],
    rules: houseRules("**Give credit.** Only post work you made, or say who did."),
  },
  {
    id: "community",
    name: "Community",
    icon: "users",
    tone: "green",
    roles: [moderator, veteran("Veteran"), regular, newsPings, eventPings],
    categories: [
      information(welcome, rules, announcements, roles, tickets),
      community(
        text("introductions", "introductions", "Tell us who you are and what brought you here.", { aliases: ["introduction", "introduce yourself", "intros"] }),
        general,
        text("photos", "photos", "Pets, food, places and everything in between.", { aliases: ["photo", "media", "pictures", "pets"] }),
        offTopic,
        highlights("highlights"),
        text("birthdays", "birthdays", "Happy birthday! Add yours with /birthday set.", { access: READ, feature: Feature.BIRTHDAYS, aliases: ["birthday"] }),
        commands,
      ),
      voiceRooms(createRoom, voice("lounge", "Lounge", { aliases: ["lobby", "hangout", ...GENERAL] }), voice("music", "Music", { aliases: ["music room"] })),
      staff(staffChat, logs),
    ],
    features: [...COMMUNITY_FEATURES, Feature.BIRTHDAYS, Feature.TEMP_VOICE],
    tickets: [askTeam, report("Report a member")],
    rules: houseRules(),
  },
  {
    id: "support",
    name: "Support",
    icon: "ticket",
    tone: "blue",
    roles: [moderator, { key: "supportTeam", name: "Support Team", color: "#3498db", hoist: true, staff: true, tickets: true, aliases: ["support staff", "ticket support"] }],
    categories: [
      information(
        welcome,
        rules,
        announcements,
        text("status", "status-updates", "Outages and maintenance, as they happen.", { access: READ, aliases: ["status", "service status", "outages"] }),
        text("faq", "faq", "Answers to what people ask most.", { access: READ, aliases: ["faqs", "help articles", "frequently asked questions"] }),
      ),
      {
        key: "help",
        name: "HELP",
        aliases: ["support", "help desk", "help center"],
        channels: [
          tickets,
          text("questions", "ask-the-community", "Search first: someone may have asked already. One question per post, please.", {
            kind: FORUM,
            aliases: ["help", "questions", "community help", "help forum"],
            tags: [
              { name: "Question", emoji_name: "❓" },
              { name: "How-to", emoji_name: "📖" },
              { name: "Answered", emoji_name: "✅", moderated: true },
            ],
          }),
          text("knownIssues", "known-issues", "What we know about and are working on.", { access: READ, aliases: ["issues", "known bugs"] }),
        ],
      },
      {
        key: "feedback",
        name: "FEEDBACK",
        aliases: ["suggestions", "ideas"],
        channels: [
          text("requests", "feature-requests", "One idea per post. React with 👍 to the ones you want.", {
            kind: FORUM,
            aliases: ["suggestions", "feedback", "ideas", "requests"],
            reaction: "👍",
            tags: [
              { name: "Planned", emoji_name: "🗓️", moderated: true },
              { name: "In progress", emoji_name: "🛠️", moderated: true },
              { name: "Done", emoji_name: "✅", moderated: true },
              { name: "Not planned", emoji_name: "🚫", moderated: true },
            ],
          }),
        ],
      },
      community(general, offTopic),
      staff(
        staffChat,
        text("ticketLog", "ticket-log", "Every ticket opened and closed, with its transcript.", { access: LOG, feature: Feature.TICKETS, aliases: ["ticket logs", "tickets log", "transcripts", "ticket transcripts"] }),
        logs,
      ),
    ],
    features: [Feature.LOGS, Feature.MODERATORS, Feature.AUTOMOD, Feature.WELCOME, Feature.RULES, Feature.TICKETS],
    tickets: [
      {
        id: "help",
        label: "Get help",
        emoji: "🛟",
        description: "Something isn't working, or you're not sure how it should.",
        style: "primary",
        questions: [question("What do you need help with?", "paragraph", "What you're trying to do, and what you've tried so far.")],
      },
      {
        id: "bug",
        label: "Report a bug",
        emoji: "🐞",
        description: "Something is broken.",
        style: "danger",
        questions: [question("What went wrong?", "paragraph", "What you expected, and what happened instead."), question("How can we make it happen too?", "paragraph", "The steps, and the device or browser you use.")],
      },
      {
        id: "billing",
        label: "Account or billing",
        emoji: "💳",
        description: "Payments, refunds and your account.",
        style: "secondary",
        questions: [question("What is it about?", "paragraph", "Never send passwords or card numbers here.")],
      },
    ],
    rules: houseRules("**Never share passwords, payment details or keys.** The team will never ask for them."),
  },
]);

export const templateById = (id) => SERVER_TEMPLATES.find((template) => template.id === id);

export const channelsOf = (template) => template.categories.flatMap((category) => category.channels);

// The role panel the ping roles go on.
export const PING_PANEL = Object.freeze({
  title: "Pick your pings",
  description: "Choose what you want to be told about. Press a button again to take the role off.",
});

// The starter rules, as the description of one embed.
export const RULES_TITLE = "Server rules";
export const rulesText = (template) =>
  `${template.rules.map((rule, index) => `${index + 1}. ${rule}`).join("\n")}\n\nDiscord's [Community Guidelines](https://discord.com/guidelines) apply here too.`;
