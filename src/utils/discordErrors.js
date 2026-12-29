// Helpers for recognizing Discord API errors by their error code.

import { RESTJSONErrorCodes } from "discord.js";

export function getDiscordErrorCode(error) {
  return typeof error?.code === "number" ? error.code : undefined;
}

// The bot lacks a permission, or the role is above the bot's role.
export function isPermissionError(error) {
  const code = getDiscordErrorCode(error);
  return code === RESTJSONErrorCodes.MissingPermissions || code === RESTJSONErrorCodes.MissingAccess;
}

// The server already has Discord's maximum number of roles.
export function isRoleLimitError(error) {
  return getDiscordErrorCode(error) === RESTJSONErrorCodes.MaximumNumberOfGuildRolesReached;
}

// The server lacks a Discord feature the request needs, such as gradient role
// colours or role icons (both come with boosts). Discord says "Missing guild
// feature" with a code its documentation doesn't list.
const MISSING_GUILD_FEATURE = 670006;
export function isMissingFeatureError(error) {
  const code = getDiscordErrorCode(error);
  return code === MISSING_GUILD_FEATURE || code === RESTJSONErrorCodes.ServerNeedsMoreBoostsToPerformThisAction;
}

// The bot isn't in the server any more: Discord doesn't know the server, or
// refuses to show what any bot in it may read without a permission (the server
// itself, its channels, its roles, one member).
const OPEN_TO_ANY_BOT = /\/guilds\/\d+(?:\/(?:channels|roles|members\/\d+))?(?:\?|$)/;
export function isBotGoneError(error) {
  const code = getDiscordErrorCode(error);
  return (
    code === RESTJSONErrorCodes.UnknownGuild ||
    (code === RESTJSONErrorCodes.MissingAccess && error.method === "GET" && OPEN_TO_ANY_BOT.test(error.url ?? ""))
  );
}

// The interaction expired or was already answered, so replying can't work.
export function isExpiredInteractionError(error) {
  const code = getDiscordErrorCode(error);
  return (
    code === RESTJSONErrorCodes.UnknownInteraction ||
    code === RESTJSONErrorCodes.InteractionHasAlreadyBeenAcknowledged
  );
}
