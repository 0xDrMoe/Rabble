// Moving reaction roles from another bot (Carl-bot, MEE6 and the like) onto a
// role panel. The admin pastes a link to the other bot's reaction-role
// message; draftFromMessage() reads which emoji goes with which role from its
// text and returns a panel draft for the editor. Nothing is saved or posted
// here: the admin checks every pair first, and the panel then goes through
// the same checks as any other (rolePanels.js checkPanelInput).
//
// Discord doesn't say which role a reaction gives (only the other bot knows),
// so pairs come from the message itself: a line with an emoji and a role.
// Reactions that no line explains are handed back as `unmatched`.

import { cleanEmoji, MAX_DESCRIPTION_LENGTH, MAX_PANEL_ROLES, MAX_TITLE_LENGTH } from "./rolePanels.js";

const ROLE_MENTION = /<@&(\d{17,20})>/g;
const CUSTOM_EMOJI = /<a?:\w{2,32}:\d{17,20}>/g;
// One emoji as people type it: flags, keycaps, and pictographs with their
// skin tones and joiners.
const UNICODE_EMOJI = /(?:\p{Regional_Indicator}{2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*)/gu;

// The emojis in a line, in order: [{ at, emoji }] as Discord accepts them.
function emojisIn(line) {
  const found = [];
  for (const match of line.matchAll(CUSTOM_EMOJI)) {
    found.push({ at: match.index, emoji: match[0] });
  }
  const withoutCustom = line.replace(CUSTOM_EMOJI, (whole) => " ".repeat(whole.length));
  for (const match of withoutCustom.matchAll(UNICODE_EMOJI)) {
    const emoji = cleanEmoji(match[0]);
    if (emoji) {
      found.push({ at: match.index, emoji });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

// The roles a line names, in order: [{ at, roleId }]. Mentions, and "@Role
// name" or a bare role name where the other bot wrote names instead. Longest
// names first, so "@Red team" isn't read as "@Red".
function rolesIn(line, namedRoles) {
  const found = [...line.matchAll(ROLE_MENTION)].map((match) => ({ at: match.index, roleId: match[1] }));
  // Blank out what's already read, so a name inside a mention or a longer name isn't found twice.
  let rest = line.replace(ROLE_MENTION, (whole) => " ".repeat(whole.length)).toLowerCase();
  for (const role of namedRoles) {
    const match = new RegExp(`(^|[^\\p{L}\\p{N}])${role.pattern}($|[^\\p{L}\\p{N}])`, "u").exec(rest);
    if (match) {
      const at = match.index + match[1].length;
      found.push({ at, roleId: role.id });
      rest = rest.slice(0, at) + " ".repeat(role.lower.length) + rest.slice(at + role.lower.length);
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A reaction's emoji ({ id, name, animated }) as text.
const reactionEmoji = (emoji) => (emoji?.id ? `<${emoji.animated ? "a" : ""}:${emoji.name}:${emoji.id}>` : cleanEmoji(emoji?.name));
// Custom emojis are the same emoji whatever their name says.
const emojiKey = (emoji) => /:(\d{17,20})>$/.exec(emoji)?.[1] ?? emoji.replace(/\uFE0F/g, "");

// Reads a reaction-role message (as Discord's API gives it) into a panel
// draft. `roles` are the server's roles; `canGive(role)` says whether a role
// may go on a panel. Returns { title, description, roles: [{ roleId, emoji,
// label }], unmatched: [emoji], refused: [roleId], found } where `found` is
// how many emoji and role pairs the message had.
export function draftFromMessage(message, { roles, canGive = () => true }) {
  const embeds = Array.isArray(message?.embeds) ? message.embeds : [];
  const texts = [message?.content, ...embeds.flatMap((embed) => [embed?.description, ...(Array.isArray(embed?.fields) ? embed.fields.flatMap((field) => [`${field?.name ?? ""} ${field?.value ?? ""}`]) : [])])];
  const lines = texts.filter((text) => typeof text === "string").flatMap((text) => text.split(/\r\n|\n|\r/));
  const byId = new Map(roles.map((role) => [role.id, role]));
  const namedRoles = roles
    .filter((role) => role.name && role.name !== "@everyone" && role.name.trim().length >= 2)
    .map((role) => ({ id: role.id, lower: role.name.toLowerCase(), pattern: escapeRegex(role.name.toLowerCase()) }))
    .sort((a, b) => b.lower.length - a.lower.length);

  const pairs = [];
  const seenRoles = new Set();
  const explained = new Set();
  const plainLines = [];
  for (const line of lines) {
    const emojis = emojisIn(line);
    const named = emojis.length > 0 ? rolesIn(line, namedRoles).filter((entry) => byId.has(entry.roleId)) : [];
    if (named.length === 0) {
      if (line.trim()) {
        plainLines.push(line.trim());
      }
      continue;
    }
    // "🔴 @Red" is one pair; "🔴 @Red 🔵 @Blue" pairs each emoji with the role after it.
    emojis.forEach(({ at, emoji }, index) => {
      const until = emojis[index + 1]?.at ?? Infinity;
      const role = named.find((entry) => entry.at > at && entry.at < until) ?? (emojis.length === 1 ? named[0] : undefined);
      if (!role) {
        return;
      }
      explained.add(emojiKey(emoji));
      if (!seenRoles.has(role.roleId)) {
        seenRoles.add(role.roleId);
        pairs.push({ roleId: role.roleId, emoji });
      }
    });
  }

  const reactions = (Array.isArray(message?.reactions) ? message.reactions : []).map((reaction) => reactionEmoji(reaction?.emoji)).filter(Boolean);
  const unmatched = [...new Map(reactions.filter((emoji) => !explained.has(emojiKey(emoji))).map((emoji) => [emojiKey(emoji), emoji])).values()];
  const allowed = pairs.filter((pair) => canGive(byId.get(pair.roleId)));
  const refused = pairs.filter((pair) => !allowed.includes(pair)).map((pair) => pair.roleId);
  const title = embeds.map((embed) => embed?.title).find((text) => typeof text === "string" && text.trim()) ?? plainLines[0] ?? "";
  const description = plainLines.filter((line) => line !== title).join("\n");
  return {
    title: title.trim().slice(0, MAX_TITLE_LENGTH),
    description: description.slice(0, MAX_DESCRIPTION_LENGTH),
    roles: allowed.slice(0, MAX_PANEL_ROLES).map((pair) => ({ roleId: pair.roleId, emoji: pair.emoji, label: null })),
    unmatched,
    refused,
    found: pairs.length,
  };
}
