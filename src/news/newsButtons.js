// The buttons that turned Rabble news by DM on and off for the person who
// pressed them (members/accountPrefs.js). They sat under /mydata, on the "Add
// Rabble to a server" note and under every news DM.
//
// Since 2026-12-31 nothing posts them: news is turned on and off in the
// dashboard's account menu only (dashboard/routes/news.js), so that off is as
// easy to reach as on. Don't bring back a button for on without one for off.
// The ones already posted keep answering, which is all that is left here.
//
// They aren't a command of their own: they ride along with /mydata
// (commands/index.js).

import { MessageFlags } from "discord.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { result, Status } from "../logs/actionLog.js";

// news:<on|off>
export const NEWS_PREFIX = "news:";

// Options: prefs (AccountPrefStore), forcedLanguage
export function createNewsButtons({ prefs, forcedLanguage }) {
  async function pressed(interaction) {
    const on = interaction.customId === `${NEWS_PREFIX}on`;
    prefs.setNews(interaction.user.id, on);
    const key = on ? "newsNowOn" : "newsNowOff";
    await interaction.reply({ content: translate(pickLanguage(interaction.locale, forcedLanguage), key), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    return result(Status.SUCCESS, key);
  }
  return { componentPrefixes: { [NEWS_PREFIX]: { label: "Rabble news buttons", handle: pressed } } };
}
