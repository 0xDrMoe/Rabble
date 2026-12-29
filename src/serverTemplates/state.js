// What templates made in a server, saved in its settings
// (Setting.SERVER_TEMPLATE):
//
//   { channels: { key: id }, roles: { key: id }, last: { template, at, finished } }
//
// The IDs let a later run find a channel or role by what it is, whatever it's
// called by then, so nothing is made twice. `last` is the run the Templates
// page mentions; `finished` stays false if the dashboard stopped halfway. Who
// did it is on the Activity page.

import { Setting } from "../settings/guildSettings.js";

const isId = (value) => typeof value === "string" && /^\d{17,20}$/.test(value);
const idMap = (value) => Object.fromEntries(Object.entries(value && typeof value === "object" && !Array.isArray(value) ? value : {}).filter(([, id]) => isId(id)));

// The saved state with anything odd left out. Never throws.
export function templateState(guildSettings, guildId) {
  const saved = guildSettings.get(guildId, Setting.SERVER_TEMPLATE);
  const last = saved?.last;
  return {
    channels: idMap(saved?.channels),
    roles: idMap(saved?.roles),
    last: last && typeof last.template === "string" && Number.isFinite(last.at) ? { template: last.template, at: last.at, finished: last.finished === true } : null,
  };
}

// Remembers one channel, category or role ("channels" or "roles").
export async function rememberMade(guildSettings, guildId, kind, key, id) {
  const state = templateState(guildSettings, guildId);
  await guildSettings.set(guildId, Setting.SERVER_TEMPLATE, { ...state, [kind]: { ...state[kind], [key]: id } });
}

export async function rememberRun(guildSettings, guildId, last) {
  await guildSettings.set(guildId, Setting.SERVER_TEMPLATE, { ...templateState(guildSettings, guildId), last });
}
