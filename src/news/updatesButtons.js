// The "Turn off" button that Rabble updates in staff channels and the setup
// message had for a while on 2026-12-30. New messages say where to turn updates off
// instead: on the dashboard or with /settings clear. The buttons already posted
// have to keep working, for people with Manage Server.
//
// It isn't a command of its own: it rides along with /settings, which turns
// updates off the same way and on again (commands/settings.js).

import { PermissionFlagsBits } from "discord.js";
import { pickLanguage } from "../i18n/i18n.js";
import { Status } from "../logs/actionLog.js";
import { createReplier } from "../messages/replies.js";
import { turnUpdatesOff } from "./updatesChoice.js";

export const UPDATES_OFF_BUTTON = "updates:off";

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
