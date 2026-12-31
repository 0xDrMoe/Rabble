// One press to give Rabble the permissions it was added without.
//
// Discord's own Add App button and some bot lists add a bot with no
// permissions at all. Discord then makes no role for it, and most features
// can't work until someone gives a role the permissions by hand, one by one.
// The repair is to add Rabble again over itself: Discord shows the
// permissions Rabble asks for, the person confirms, and nothing else in the
// server changes. So wherever Rabble says it lacks its permissions, it offers
// a link button that does exactly that:
//
//   - the hello message (guilds/guildJoin.js),
//   - /checkup (commands/checkup.js),
//   - a private note after a command from someone who manages the server
//     (createPermissionRepair below), at most once every
//     REPAIR_NOTE_EVERY_MS per person,
//   - the dashboard's Server checkup card (dashboard/public/dashboard.js).
//
// A few missing permissions are someone's choice (they unticked boxes on
// Discord's page): those are named and left alone. Many missing means Rabble
// was added without them, which is what the note is for.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { isCustomBot } from "./guildScope.js";
import { AddSource, addLink } from "../dashboard/public/addSources.js";
import { INVITE_PERMISSIONS, inviteLink } from "./invite.js";

// Up to this many missing permissions are taken as left out on purpose.
export const FEW_MISSING = 3;
export const REPAIR_NOTE_EVERY_MS = 7 * 24 * 60 * 60 * 1000;

// "ManageRoles" -> "Manage Roles".
const permissionName = (name) => name.replace(/([a-z])([A-Z])/g, "$1 $2");

// The invite permissions the bot doesn't have in a server, as readable names.
// `me` is the bot's member there. Administrator has them all.
export function missingInvitePermissions(me) {
  if (!me?.permissions || me.permissions.has(PermissionFlagsBits.Administrator)) {
    return [];
  }
  return new PermissionsBitField(BigInt(INVITE_PERMISSIONS)).toArray().filter((name) => !me.permissions.has(PermissionFlagsBits[name])).map(permissionName);
}

// Whether that many missing permissions mean the bot was added without them.
export const addedWithoutPermissions = (missing) => (missing?.length ?? 0) > FEW_MISSING;

// Where the repair button leads, with the server already picked. Rabble's own
// site adds it again and ends on the server's dashboard. A server's own bot
// (or a bot with no site) goes straight to Discord's page under its own ID:
// the site would add Rabble itself. Null when neither can be built.
export function repairLink({ dashboardUrl, guildId, clientId }) {
  if (!guildId) {
    return null;
  }
  if (dashboardUrl && !isCustomBot()) {
    return addLink(`${dashboardUrl.replace(/\/+$/, "")}/invite`, AddSource.REPAIR, guildId);
  }
  return clientId ? `${inviteLink(clientId)}&guild_id=${guildId}` : null;
}

export function repairButton(language, url) {
  return new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(url).setLabel(translate(language, "repairButton")).setEmoji("🔧");
}

// Only someone who can add a bot to the server can repair it.
const canRepair = (interaction) => (BigInt(interaction.memberPermissions?.bitfield ?? 0n) & (PermissionFlagsBits.ManageGuild | PermissionFlagsBits.Administrator)) !== 0n;

// The private note: what is wrong, and the button. Its small print is the
// same line as under "Add Rabble to a server", as the two share their weekly limit.
export function repairNote({ language, url }) {
  return {
    content: [translate(language, "repairNote"), `-# ${translate(language, "installNudgeRare")}`].join("\n"),
    components: [new ActionRowBuilder().addComponents(repairButton(language, url))],
    allowedMentions: { parse: [] },
  };
}

// /checkup says it itself, button included.
const SAYS_IT_ALREADY = new Set(["checkup"]);

// Options: prefs (AccountPrefStore), dashboardUrl, forcedLanguage, logger.
// `prefs` remembers when a person last got a note about adding Rabble. This
// note shares that with "Add Rabble to a server" (guilds/installNudge.js), so
// nobody gets more than one of the two in a week.
export function createPermissionRepair({ prefs, dashboardUrl, forcedLanguage, logger }) {
  return {
    // After a command, like the other follow-ups: never throws, and never
    // answers in place of the command. True when the note was sent.
    async after(interaction) {
      try {
        if (!interaction.inCachedGuild?.() || !(interaction.replied || interaction.deferred) || !canRepair(interaction) || SAYS_IT_ALREADY.has(interaction.commandName)) {
          return false;
        }
        if (!addedWithoutPermissions(missingInvitePermissions(interaction.guild.members.me))) {
          return false;
        }
        const url = repairLink({ dashboardUrl, guildId: interaction.guildId, clientId: interaction.applicationId });
        if (!url || !prefs.takeNudge(interaction.user.id, REPAIR_NOTE_EVERY_MS)) {
          return false;
        }
        await interaction.followUp({ ...repairNote({ language: pickLanguage(interaction.locale, forcedLanguage), url }), flags: MessageFlags.Ephemeral });
        return true;
      } catch (error) {
        logger?.debug?.("Couldn't offer to repair the bot's permissions", { error });
        return false;
      }
    },
  };
}
