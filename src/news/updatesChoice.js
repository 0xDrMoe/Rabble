// What a server chose for Rabble updates (channelNews.js). There are three answers:
//
//   - a channel (Setting.UPDATES_CHANNEL): they are posted there. This one
//     counts when a server has saved both;
//   - off (Setting.UPDATES is false): they are never posted;
//   - none yet: they start by themselves where Discord posts for the server's
//     moderators, if Rabble can already post there (updatesSuggestion.js).
//
// So taking the channel away isn't enough to turn them off: that has to be
// saved too. Everything that turns them off goes through turnUpdatesOff() or
// withUpdatesChoice().

import { Setting } from "../settings/guildSettings.js";

// Before 2026-12-30 a server's "No thanks" was one of its skipped setup steps
// (Setting.SETUP_SKIPPED), under this name. A backup from then, or a page
// opened before the update, can still bring it.
export const OLD_UPDATES_OFF = "updates";

// Whether the server has yet to choose: no channel, and not turned off.
export const updatesUndecided = (guildSettings, guildId) =>
  !guildSettings.get(guildId, Setting.UPDATES_CHANNEL) && guildSettings.get(guildId, Setting.UPDATES) !== false;

// "Off" is saved before the channel goes: in between, the bot must not take the
// server for one that hasn't chosen.
export async function turnUpdatesOff(guildSettings, guildId) {
  await guildSettings.set(guildId, Setting.UPDATES, false);
  await guildSettings.clear(guildId, Setting.UPDATES_CHANNEL);
}

// `changes` ({ setting: value | null }, already checked) with both settings in
// step: picking a channel turns updates on, and taking it away or saying no
// turns them off. `settings`: what the server has saved now.
export function withUpdatesChoice(changes, settings) {
  const result = { ...changes };
  const steps = changes[Setting.SETUP_SKIPPED];
  const oldNo = Boolean(steps?.includes(OLD_UPDATES_OFF));
  if (oldNo) {
    const others = steps.filter((step) => step !== OLD_UPDATES_OFF);
    result[Setting.SETUP_SKIPPED] = others.length > 0 ? others : null;
  }
  const answer = changes[Setting.UPDATES];
  const channelId = changes[Setting.UPDATES_CHANNEL];
  const saved = settings[Setting.UPDATES_CHANNEL];
  const givenUp = (channelId === null && Boolean(saved)) || (oldNo && !channelId && !saved);
  if (answer === false || (answer === undefined && givenUp)) {
    // Saved in this order, as in turnUpdatesOff().
    return { [Setting.UPDATES]: false, ...result, [Setting.UPDATES_CHANNEL]: null };
  }
  if (channelId) {
    result[Setting.UPDATES] = null;
  }
  return result;
}
