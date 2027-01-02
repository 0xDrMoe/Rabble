// The roles a member gets when staff close their ticket: a verification ticket
// can end with @Verified, while a support ticket gives nothing. They're picked
// on the dashboard's Ticket setup page, for a whole panel and, where a ticket type
// needs its own, for that type:
//
//   panel.closeRoleIds     what this panel's tickets give; [] for nothing
//   category.closeRoleIds  a type's own, [] for nothing; a type without the
//                          list follows its panel
//
// Only staff closing a ticket gives them; commands/tickets.js decides that and
// says why when nobody from staff did (`notGiven`). The Close button asks them
// first (rolesToAskAbout), so a check that didn't work out doesn't end with
// the role by accident.
//
// Like every role the bot hands out by itself, they never belong to a bot or
// have moderator permissions: checked when they're picked, and again when
// they're given.

import { PermissionFlagsBits, RESTJSONErrorCodes } from "discord.js";
import { reportIfMissing } from "../permissions/botAccess.js";
import { isModeratorRole } from "../permissions/moderatorPermissions.js";
import { getDiscordErrorCode } from "../utils/discordErrors.js";
import { addRoles } from "../utils/memberRoles.js";
import { findCategory } from "./categories.js";

// Why a closed ticket gave its member none of its roles.
export const NotGiven = Object.freeze({
  MEMBER: "member",
  AUTOMATIC: "automatic",
  UNKNOWN: "unknown",
  DECLINED: "declined",
  LEFT: "left",
  QUARANTINED: "quarantined",
});

// In English, like the rest of the ticket log.
const WHY = {
  [NotGiven.MEMBER]: "the member closed the ticket themselves",
  [NotGiven.AUTOMATIC]: "the ticket closed by itself",
  [NotGiven.UNKNOWN]: "staff didn't close the ticket, or the bot can't tell who did",
  [NotGiven.DECLINED]: "whoever closed the ticket chose not to",
  [NotGiven.LEFT]: "the member left the server",
  [NotGiven.QUARANTINED]: "the member is in quarantine",
};

export const roleMentions = (roleIds) => roleIds.map((id) => `<@&${id}>`).join(", ");

// The roles `ticket` gives when staff close it. None when its panel or its
// type was removed since it opened: what it should have given isn't known.
export function closeRoleIds(panel, ticket) {
  if (!panel) {
    return [];
  }
  if (!ticket.categoryId) {
    return panel.closeRoleIds;
  }
  const category = findCategory(panel.categories, ticket.categoryId);
  return category ? (category.closeRoleIds ?? panel.closeRoleIds) : [];
}

// The roles to ask staff about before the Close button closes `ticket`: those
// of `roleIds` its member could still get. None when their answer would change
// nothing: the member has them all, the roles were deleted, or the member is in
// quarantine. Goes by what the bot knows already, so the question comes at
// once; a member it doesn't know of right now is asked about too.
export function rolesToAskAbout({ guild, ticket, roleIds, isQuarantined = () => false }) {
  if (roleIds.length === 0 || isQuarantined(guild.id, ticket.userId)) {
    return [];
  }
  const has = guild.members.cache.get(ticket.userId)?.roles.cache;
  return roleIds.filter((id) => guild.roles.cache.has(id) && !has?.has(id));
}

// The roles panel `after` gives somewhere (as a whole, or for one of its
// types) where panel `before` didn't. Whoever adds one must be allowed to give
// it; what someone else set up earlier doesn't stop them changing the rest.
export function addedCloseRoles(before, after) {
  const added = (now, then) => (now ?? []).filter((id) => !(then ?? []).includes(id));
  const typeBefore = (id) => findCategory(before?.categories ?? [], id);
  return [
    ...new Set([
      ...added(after.closeRoleIds, before?.closeRoleIds),
      ...after.categories.flatMap((category) => added(category.closeRoleIds, typeBefore(category.id)?.closeRoleIds)),
    ]),
  ];
}

// What stops the bot from giving `role` right now, or null.
function problemWith(guild, role) {
  if (!role) {
    return "it was deleted";
  }
  if (role.managed) {
    return "it belongs to a bot or an integration";
  }
  if (isModeratorRole(role)) {
    return "it has moderator permissions";
  }
  if (!guild.members.me?.permissions.has(PermissionFlagsBits.ManageRoles)) {
    return "the bot needs Manage Roles";
  }
  return role.editable ? null : "it isn't below the bot's highest role";
}

// Gives the member who opened `ticket` its roles. Returns null when the ticket
// has none, else what happened:
//
//   { roleIds, given, had, failed: [{ roleId, why }], notGiven }
//
// `had` are roles they already had. `notGiven` (NotGiven) says why none of
// them were given; pass it when that's known already. `reason` is for Discord's
// audit log. Never throws: the ticket closes whatever happens here.
export async function giveCloseRoles({ guild, ticket, roleIds, reason, notGiven = null, isQuarantined = () => false, logger }) {
  if (roleIds.length === 0) {
    return null;
  }
  const outcome = { roleIds, given: [], had: [], failed: [], notGiven };
  if (notGiven) {
    return outcome;
  }
  let member;
  try {
    // Staff took this member's roles away on purpose (/quarantine).
    if (isQuarantined(guild.id, ticket.userId)) {
      return { ...outcome, notGiven: NotGiven.QUARANTINED };
    }
    member = await guild.members.fetch(ticket.userId);
  } catch (error) {
    if (getDiscordErrorCode(error) === RESTJSONErrorCodes.UnknownMember) {
      return { ...outcome, notGiven: NotGiven.LEFT };
    }
    logger.warn("Couldn't look up a member to give them their closed ticket's role", { guildId: guild.id, ticket: ticket.number, error });
    return { ...outcome, failed: roleIds.map((roleId) => ({ roleId, why: "the bot couldn't look the member up" })) };
  }
  for (const roleId of roleIds) {
    if (member.roles.cache.has(roleId)) {
      outcome.had.push(roleId);
      continue;
    }
    try {
      const why = problemWith(guild, guild.roles.cache.get(roleId));
      if (why) {
        outcome.failed.push({ roleId, why });
      } else {
        await addRoles(member, [roleId], reason);
        outcome.given.push(roleId);
      }
    } catch (error) {
      logger.warn("Couldn't give a member their closed ticket's role", { guildId: guild.id, ticket: ticket.number, roleId, error });
      outcome.failed.push({ roleId, why: "Discord refused" });
    }
  }
  if (outcome.failed.length > 0) {
    reportIfMissing(guild, { feature: "tickets", permissions: [PermissionFlagsBits.ManageRoles], logger });
  }
  return outcome;
}

// What happened, for the ticket log and the ticket's history, or null when the
// ticket had no role to give.
export function closeRoleNote(outcome) {
  if (!outcome) {
    return null;
  }
  const refused = new Map();
  for (const { roleId, why } of outcome.notGiven ? outcome.roleIds.map((id) => ({ roleId: id, why: WHY[outcome.notGiven] })) : outcome.failed) {
    refused.set(why, [...(refused.get(why) ?? []), roleId]);
  }
  return [
    outcome.given.length > 0 ? `Gave ${roleMentions(outcome.given)}` : null,
    outcome.had.length > 0 ? `Already had ${roleMentions(outcome.had)}` : null,
    ...[...refused].map(([why, ids]) => `Didn't give ${roleMentions(ids)}: ${why}`),
  ]
    .filter(Boolean)
    .join("\n");
}
