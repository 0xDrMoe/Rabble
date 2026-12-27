// "Don't keep my messages": a person's own switch, under /mydata, that keeps
// their message text out of what Rabble stores:
//
//   - the server log keeps no copy of their new messages (logs/serverLog.js),
//     on every server, and
//   - nobody can make a quote of them (the same as /quote opt-out).
//
// It changes what is kept from now on. Copies already kept go on their own
// within 7 days, and nothing is shown or deleted here: that stays by email
// only (members/privacyRequests.js). Turning it off again lets the server log
// keep copies; quotes stay blocked until the person uses /quote opt-in.
//
// The buttons aren't a command of their own: they ride along with /mydata.

import { ButtonBuilder, ButtonStyle, MessageFlags } from "discord.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { result, Status } from "../logs/actionLog.js";
import { noAccountPrefs } from "./accountPrefs.js";

// msgcopy:<off|on>: stop keeping copies, or keep them again.
export const MESSAGE_COPY_PREFIX = "msgcopy:";

// Options: prefs (AccountPrefStore), quoteStore (QuoteStore; optional), now
export function createMessageOptOut({ prefs = noAccountPrefs, quoteStore = null, now = Date.now } = {}) {
  return {
    // Whether this person asked that no copy of their messages is kept.
    isOn: (userId) => Boolean(userId) && prefs.noMessageCopy(String(userId)),
    set(userId, on) {
      prefs.setNoMessageCopy(String(userId), on);
      if (on) {
        quoteStore?.optOut(String(userId), now());
      }
      return Boolean(on);
    },
  };
}

// An opt-out nobody has turned on (tests and commands built without one).
export const noMessageOptOut = Object.freeze({ isOn: () => false, set: (userId, on) => Boolean(on) });

// The button that turns the opt-out on (`on` true) or off.
export function messageCopyButton(on, language) {
  return new ButtonBuilder()
    .setCustomId(`${MESSAGE_COPY_PREFIX}${on ? "off" : "on"}`)
    .setStyle(ButtonStyle.Secondary)
    .setLabel(translate(language, on ? "messageCopyTurnOff" : "messageCopyTurnOn"))
    .setEmoji(on ? "🙈" : "👁️");
}

// Options: optOut (createMessageOptOut), forcedLanguage
export function createMessageCopyButtons({ optOut, forcedLanguage }) {
  async function pressed(interaction) {
    const on = interaction.customId === `${MESSAGE_COPY_PREFIX}off`;
    optOut.set(interaction.user.id, on);
    const key = on ? "messageCopyNowOff" : "messageCopyNowOn";
    await interaction.reply({ content: translate(pickLanguage(interaction.locale, forcedLanguage), key), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    return result(Status.SUCCESS, key);
  }
  return { componentPrefixes: { [MESSAGE_COPY_PREFIX]: { label: "Message copy buttons", handle: pressed } } };
}
