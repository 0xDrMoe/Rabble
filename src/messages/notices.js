// The notice template: every plain message the bot posts by itself in a
// channel or sends by DM (a channel was unlocked, a ticket closed for being
// quiet, a media-only reminder, a level-up DM) is built here, so they all
// follow the same rules:
//
//   - nobody is pinged unless the caller names them (`users`, `roles`);
//     @everyone and @here never ping from a notice
//   - the text is cut to Discord's 2,000 characters instead of failing
//   - posting one never throws: a channel the bot can't write in is not a
//     reason for the feature behind the notice to stop
//
//   notice(text)                                  -> { content, allowedMentions }
//   notice(text, { users: [id], components })     -> pings that one person
//   await postNotice(channel, text, options)      -> the message, or null
//
// Replies to someone's command use src/messages/replies.js, embeds
// src/messages/embeds.js and card layouts src/messages/cards.js.

export const MAX_NOTICE_TEXT = 2000;

const cut = (text) => {
  const value = String(text ?? "");
  return value.length <= MAX_NOTICE_TEXT ? value : `${value.slice(0, MAX_NOTICE_TEXT - 1)}…`;
};

const ids = (list) => [...new Set([list].flat().filter((id) => typeof id === "string" && id.length > 0))];

// Who a notice may ping. Nobody, unless people or roles are named.
export function noticeMentions({ users, roles } = {}) {
  const people = ids(users);
  const groups = ids(roles);
  if (people.length === 0 && groups.length === 0) {
    return { parse: [] };
  }
  return { ...(people.length > 0 ? { users: people } : {}), ...(groups.length > 0 ? { roles: groups } : {}) };
}

// The message for a notice. Anything else given (components, embeds, files)
// is sent along as it is.
export function notice(text, { users, roles, ...extra } = {}) {
  return { content: cut(text), ...extra, allowedMentions: noticeMentions({ users, roles }) };
}

// Posts a notice in a channel. Gives the message back, or null when the
// channel is gone, isn't a text channel or the bot may not write there.
// Options are those of notice(), plus `onError` (called with the error).
export async function postNotice(channel, text, { onError, ...options } = {}) {
  if (typeof channel?.send !== "function") {
    return null;
  }
  try {
    return (await channel.send(notice(text, options))) ?? null;
  } catch (error) {
    onError?.(error);
    return null;
  }
}
