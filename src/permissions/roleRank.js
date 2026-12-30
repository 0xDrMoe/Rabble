// Which of two roles is higher in a server's role list, for roles as Discord's
// API gives them ({ id, position }).
//
// A position alone doesn't say: roles can share one. Every role made through
// the API starts at 1 and stays there until someone drags it, so a server set
// up by a bot or a template has all its roles at 1. Discord then puts the
// older role, the one with the smaller ID, on top. discord.js does the same in
// Role#position, so the bot never saw this; the dashboard reads the API itself.

// Above 0 when `a` is higher than `b`, below 0 when lower, 0 for the same role.
export function compareRank(a, b) {
  const byPosition = (a.position ?? 0) - (b.position ?? 0);
  if (byPosition !== 0) {
    return byPosition;
  }
  const [mine, theirs] = [BigInt(a.id), BigInt(b.id)];
  return mine < theirs ? 1 : mine > theirs ? -1 : 0;
}

export const isAbove = (a, b) => compareRank(a, b) > 0;

// The highest of `roles`, or null when there are none.
export const highestRole = (roles) => roles.reduce((top, role) => (top && !isAbove(role, top) ? top : role), null);

// Someone's highest role: `roleIds` are theirs, `roles` the server's. @everyone
// (`guildId`) doesn't count, so null means they have no role of their own and
// are above nothing.
export const topRoleOf = (roles, roleIds, guildId) => highestRole((roles ?? []).filter((role) => role.id !== guildId && roleIds?.includes(role.id)));

// Whether someone whose highest role is `top` (from topRoleOf) is above `role`.
export const outranks = (top, role) => Boolean(top) && isAbove(top, role);
