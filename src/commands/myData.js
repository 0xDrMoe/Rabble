// /mydata: tells a person how to ask for a copy of their data, or to have it
// deleted. It never shows or deletes anything itself: that is done by email
// only, by the bot's developers (members/privacyRequests.js), so nobody who
// gets into an account can read or wipe what is kept about it.
// Anyone can use it; only they see the answer. Two buttons ride under it:
// Rabble news by DM, and "Don't keep my messages" (members/messageOptOut.js),
// which changes what is kept from now on and deletes nothing.

import { ActionRowBuilder, MessageFlags, SlashCommandBuilder } from "discord.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { result, Status } from "../logs/actionLog.js";
import { noAccountPrefs } from "../members/accountPrefs.js";
import { createMessageCopyButtons, messageCopyButton, noMessageOptOut } from "../members/messageOptOut.js";
import { HOLD_DAYS } from "../members/privacyRequests.js";
import { createNewsButtons, newsButton } from "../news/newsButtons.js";
import { withDescription } from "./moderation.js";
import { worksAnywhere } from "./anywhere.js";

const COMMAND_NAME = "mydata";

export function buildMyDataCommandData() {
  return withDescription(worksAnywhere(new SlashCommandBuilder().setName(COMMAND_NAME)), "myDataCommandDescription").toJSON();
}

// Options: contact (LEGAL_CONTACT: where requests go), forcedLanguage, privacyUrl,
// accountPrefs (members/accountPrefs.js): adds the Rabble news on/off button,
// messageOptOut (members/messageOptOut.js): adds the "Don't keep my messages" button.
export function createMyDataCommand({ contact, forcedLanguage, privacyUrl, accountPrefs = null, messageOptOut = null }) {
  const prefs = accountPrefs ?? noAccountPrefs;
  const optOut = messageOptOut ?? noMessageOptOut;

  async function execute(interaction) {
    const language = pickLanguage(interaction.locale, forcedLanguage);
    const userId = interaction.user.id;
    const lines = [
      `**${translate(language, "myDataTitle")}**`,
      translate(language, contact ? "myDataHow" : "myDataHowNoContact", { contact, id: userId }),
      "",
      translate(language, "myDataWhen", { days: HOLD_DAYS }),
      ...(messageOptOut ? ["", translate(language, optOut.isOn(userId) ? "myDataMessageCopyOff" : "myDataMessageCopyOn")] : []),
      ...(privacyUrl ? ["", translate(language, "myDataPrivacy", { url: privacyUrl })] : []),
    ];
    // Each button offers the opposite of their choice: keeping copies of their
    // messages, and Rabble news by DM.
    const buttons = [
      ...(messageOptOut ? [messageCopyButton(!optOut.isOn(userId), language)] : []),
      ...(accountPrefs ? [newsButton(!prefs.newsOn(userId), language)] : []),
    ];
    const components = buttons.length ? [new ActionRowBuilder().addComponents(buttons)] : [];
    await interaction.reply({ content: lines.join("\n").slice(0, 2000), components, allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral });
    return result(Status.SUCCESS, "myDataTitle");
  }

  return {
    name: COMMAND_NAME,
    data: buildMyDataCommandData(),
    execute,
    // The Rabble news and message copy buttons ride along (news/newsButtons.js,
    // members/messageOptOut.js).
    componentPrefixes: {
      ...(accountPrefs ? createNewsButtons({ prefs, forcedLanguage }).componentPrefixes : {}),
      ...(messageOptOut ? createMessageCopyButtons({ optOut, forcedLanguage }).componentPrefixes : {}),
    },
  };
}
