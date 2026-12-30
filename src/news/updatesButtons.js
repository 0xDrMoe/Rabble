// The button under every Rabble update in a staff channel (newsMessages.js) that
// turns updates off for the server, for people with Manage Server. Many servers
// never picked that channel themselves (updatesSuggestion.js), so stopping it
// has to be one press, without looking for a command or a page. The message
// Rabble posts when it's added has it too (guilds/guildJoin.js).
//
// It isn't a command of its own: it rides along with /settings, which turns
// updates off the same way and on again (commands/settings.js).

import { ButtonBuilder, ButtonStyle, PermissionFlagsBits } from "discord.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { Status } from "../logs/actionLog.js";
import { createReplier } from "../messages/replies.js";
import { turnUpdatesOff } from "./updatesChoice.js";

export const UPDATES_OFF_BUTTON = "updates:off";

// `label`: the name of the text on it. Under an update, "Turn off" is enough.
export const updatesOffButton = (language, label = "updatesTurnOff") =>
  new ButtonBuilder().setCustomId(UPDATES_OFF_BUTTON).setStyle(ButtonStyle.Secondary).setLabel(translate(language, label)).setEmoji("🔕");

// Options: guildSettings, forcedLanguage. Returns { components } to add to a
// command (see commands/index.js).
export function createUpdatesButtons({ guildSettings, forcedLanguage }) {
  async function turnOff(interaction) {
    const { answer } = createReplier(interaction, pickLanguage(interaction.locale, forcedLanguage));
    if (!interaction.inGuild()) {
      return answer(Status.REFUSED, "guildOnly");
    }
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return answer(Status.REFUSED, "settingsNoPermission");
    }
    await turnUpdatesOff(guildSettings, interaction.guildId);
    return answer(Status.SUCCESS, "settingsUpdatesChannelCleared");
  }
  return { components: { [UPDATES_OFF_BUTTON]: { label: "Rabble updates button", handle: turnOff } } };
}
