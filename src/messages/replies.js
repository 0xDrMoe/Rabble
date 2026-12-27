// The one template every plain reply follows, in every command category:
//
//   ✅ Done: it did what was asked.
//   ⚠️ Check and try again: wrong input, nothing to do, or not possible here.
//   🔒 Not allowed: the person lacks a permission or a role.
//   ❌ Couldn't: the bot was stopped (usually its own permissions) or it broke.
//      (no mark) Information: lists, statuses, previews and questions.
//
// The mark comes first, then the translated sentence. Which mark a reply gets
// is decided here from how the command ended (Status) and what the reply
// says, never by the command, so two commands can't answer the same situation
// in two ways. A sentence that already opens with an emoji of its own
// ("🔒 Lockdown on") keeps it.
//
// Commands answer through createReplier() (or replyText() where they build the
// message themselves). Security rule: a reply names what the person can do
// next, not how a safeguard works. Safeguard refusals use the same ordinary
// sentences as any other refusal.

import { MessageFlags } from "discord.js";
import { getTranslations, translate } from "../i18n/i18n.js";
import { result, Status } from "../logs/actionLog.js";

export const ReplyKind = Object.freeze({
  DONE: "done",
  INFO: "info",
  ATTENTION: "attention",
  DENIED: "denied",
  FAILED: "failed",
});

export const REPLY_MARK = Object.freeze({
  [ReplyKind.DONE]: "✅",
  [ReplyKind.INFO]: "",
  [ReplyKind.ATTENTION]: "⚠️",
  [ReplyKind.DENIED]: "🔒",
  [ReplyKind.FAILED]: "❌",
});

// Discord's limit for a message's text.
export const MAX_REPLY_LENGTH = 2000;

// A successful reply that shows something rather than confirms a change, by
// the name of its text: lists, empty lists, statuses, titles and questions.
const INFO_KEY =
  /(List|Empty|None|NoneOfType|Nobody|Nothing|Status|Title|History|Show|ShowOff|Shown|Info|Link|Confirm|Menu|Help|Preview|Found|Member|AlreadyHave|NotSaved)(Empty|Full|Title)?$/;

// A refusal about who the person is rather than what they typed, by how its
// English sentence starts. English is checked whatever language is sent, so
// every language gets the same mark.
const DENIED_TEXT =
  /^(Only (the|members|people|staff|ticket staff|moderators|event managers|color managers|quote managers|whoever|some roles|\{)|You need (the )?\*\*|You need the |You don't have a role that |You can't open tickets)/;

const STARTS_WITH_EMOJI = /^(\p{Extended_Pictographic}|\p{Regional_Indicator})/u;
// A mark in front would break these: headings, small print, quotes, lists and code blocks.
const STARTS_WITH_BLOCK = /^(#{1,3} |-# |> |[-*] |\d+\. |```)/;

const englishOf = (key) => {
  const english = key ? getTranslations("en")?.[key] : undefined;
  return typeof english === "string" ? english : "";
};

// Which kind of reply `status` and `key` make.
export function replyKind(status, key) {
  switch (status) {
    case Status.FAILED:
    case Status.ERROR:
      return ReplyKind.FAILED;
    case Status.REFUSED:
      return DENIED_TEXT.test(englishOf(key)) ? ReplyKind.DENIED : ReplyKind.ATTENTION;
    case Status.SUCCESS: {
      return (key && INFO_KEY.test(key)) || englishOf(key).includes("\n") ? ReplyKind.INFO : ReplyKind.DONE;
    }
    default:
      return ReplyKind.INFO;
  }
}

// `text` with its kind's mark in front, within Discord's limit.
export function formatReply(kind, text) {
  const body = String(text ?? "").trim();
  const mark = REPLY_MARK[kind] ?? "";
  if (!mark || !body || STARTS_WITH_EMOJI.test(body) || STARTS_WITH_BLOCK.test(body)) {
    return body.slice(0, MAX_REPLY_LENGTH);
  }
  return `${mark} ${body}`.slice(0, MAX_REPLY_LENGTH);
}

// The reply for a command that ended with `status` and said `key`.
// `kind` overrides what the template would pick.
export function replyText(status, key, text, { kind } = {}) {
  return formatReply(kind ?? replyKind(status, key), text);
}

// Sends `payload` as the answer: edits the reply when one was started, else
// replies, privately unless `publicly`. Mentions never ping unless the payload
// says otherwise.
export async function sendReply(interaction, payload, { publicly = false } = {}) {
  const message = { allowedMentions: { parse: [] }, ...payload };
  if (interaction.deferred || interaction.replied) {
    return interaction.editReply(message);
  }
  return interaction.reply(publicly ? message : { ...message, flags: MessageFlags.Ephemeral });
}

// What a command answers with:
//   const { text, answer } = createReplier(interaction, language);
//   return answer(Status.REFUSED, "guildOnly");
// `answer(status, key, values, options)` sends the templated reply and returns
// the outcome for the action log. Options: `publicly`, `kind`, `content` (the
// sentence, when it isn't just the text of `key`), and anything else is added
// to the message (components, files, embeds).
export function createReplier(interaction, language, defaults = {}) {
  const text = (key, values) => translate(language, key, values);
  const answer = async (status, key, values = {}, { publicly = defaults.publicly ?? false, kind, content, ...extra } = {}) => {
    await sendReply(interaction, { content: replyText(status, key, content ?? text(key, values), { kind }), ...extra }, { publicly });
    return result(status, key, values);
  };
  return { language, text, answer };
}
