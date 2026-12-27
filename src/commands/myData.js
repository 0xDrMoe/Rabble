// /mydata: tells a person how to ask for a copy of their data, or to have it
// deleted. It never shows or deletes anything itself: that is done by email
// only, by the bot's developers (members/privacyRequests.js), so nobody who
// gets into an account can read or wipe what is kept about it.
// Anyone can use it; only they see the answer.

import { ActionRowBuilder, MessageFlags, SlashCommandBuilder } from "discord.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { result, Status } from "../logs/actionLog.js";
import { noAccountPrefs } from "../members/accountPrefs.js";
import { HOLD_DAYS } from "../members/privacyRequests.js";
import { createNewsButtons, newsButton } from "../news/newsButtons.js";
import { withDescription } from "./moderation.js";
import { worksAnywhere } from "./anywhere.js";

const COMMAND_NAME = "mydata";

export function buildMyDataCommandData() {
  return withDescription(worksAnywhere(new SlashCommandBuilder().setName(COMMAND_NAME)), "myDataCommandDescription").toJSON();
}

// Options: contact (LEGAL_CONTACT: where requests go), forcedLanguage, privacyUrl,
// accountPrefs (members/accountPrefs.js): adds the Rabble news on/off button.
export function createMyDataCommand({ contact, forcedLanguage, privacyUrl, accountPrefs = null }) {
  const prefs = accountPrefs ?? noAccountPrefs;

  async function execute(interaction) {
    const language = pickLanguage(interaction.locale, forcedLanguage);
    const userId = interaction.user.id;
    const lines = [
      `**${translate(language, "myDataTitle")}**`,
      translate(language, contact ? "myDataHow" : "myDataHowNoContact", { contact, id: userId }),
      "",
      translate(language, "myDataWhen", { days: HOLD_DAYS }),
      ...(privacyUrl ? ["", translate(language, "myDataPrivacy", { url: privacyUrl })] : []),
    ];
    // Rabble news by DM: the button offers the opposite of their choice.
    const components = accountPrefs ? [new ActionRowBuilder().addComponents(newsButton(!prefs.newsOn(userId), language))] : [];
    await interaction.reply({ content: lines.join("\n").slice(0, 2000), components, allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral });
    return result(Status.SUCCESS, "myDataTitle");
  }

  return {
    name: COMMAND_NAME,
    data: buildMyDataCommandData(),
    execute,
    // The Rabble news buttons ride along (news/newsButtons.js).
    componentPrefixes: accountPrefs ? createNewsButtons({ prefs, forcedLanguage }).componentPrefixes : {},
  };
}
