// What templates made in a server, saved in its settings
// (Setting.SERVER_TEMPLATE):
//
//   { channels: { key: id }, roles: { key: id }, by: { id: template },
//     on: { feature: { by, after: { setting: value } } }, rulesMessage,
//     last: { template, at, finished, undo } }
//
// The IDs let a later run find a channel or role by what it is, whatever it's
// called by then, so nothing is made twice. Categories are channels too, under
// "category:<key>".
//
// What undo.js needs to take a template back: `by` says which template made
// something, `on` which features it switched on and how it left their
// settings, and `rulesMessage` is the message with the starter rules, which is
// always in a rules channel a template made.
//
// `last` is the run the Templates page mentions, adding or undoing; `finished`
// stays false if the dashboard stopped halfway. Who did it is on the Activity
// page.

import { Setting } from "../settings/guildSettings.js";

const isId = (value) => typeof value === "string" && /^\d{17,20}$/.test(value);
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const only = (value, test) => Object.fromEntries(Object.entries(isObject(value) ? value : {}).filter(([key, entry]) => test(entry, key)));

// The saved state with anything odd left out. Never throws.
export function templateState(guildSettings, guildId) {
  const saved = guildSettings.get(guildId, Setting.SERVER_TEMPLATE);
  const last = saved?.last;
  const channels = only(saved?.channels, isId);
  const roles = only(saved?.roles, isId);
  const made = new Set([...Object.values(channels), ...Object.values(roles)]);
  return {
    channels,
    roles,
    by: only(saved?.by, (template, id) => typeof template === "string" && made.has(id)),
    on: only(saved?.on, (entry) => typeof entry?.by === "string" && isObject(entry.after)),
    rulesMessage: isId(saved?.rulesMessage) ? saved.rulesMessage : null,
    last: last && typeof last.template === "string" && Number.isFinite(last.at) ? { template: last.template, at: last.at, finished: last.finished === true, undo: last.undo === true } : null,
  };
}

async function change(guildSettings, guildId, changes) {
  await guildSettings.set(guildId, Setting.SERVER_TEMPLATE, { ...templateState(guildSettings, guildId), ...changes });
}

// Remembers one channel, category or role ("channels" or "roles") a template made.
export async function rememberMade(guildSettings, guildId, kind, key, id, template) {
  const state = templateState(guildSettings, guildId);
  await change(guildSettings, guildId, { [kind]: { ...state[kind], [key]: id }, by: { ...state.by, [id]: template } });
}

// Remembers a feature a template switched on: `after` is each setting that
// changed for it, with its new value.
export async function rememberFeature(guildSettings, guildId, feature, { by, after }) {
  await change(guildSettings, guildId, { on: { ...templateState(guildSettings, guildId).on, [feature]: { by, after } } });
}

export async function rememberRules(guildSettings, guildId, messageId) {
  await change(guildSettings, guildId, { rulesMessage: messageId });
}

export async function rememberRun(guildSettings, guildId, last) {
  await change(guildSettings, guildId, { last });
}

// Forgets channels, categories and roles (by ID) and features that are gone
// again. The starter rules go with their channel.
export async function forgetMade(guildSettings, guildId, { ids = [], features = [] }) {
  const state = templateState(guildSettings, guildId);
  const kept = (id) => !ids.includes(id);
  await change(guildSettings, guildId, {
    channels: only(state.channels, kept),
    roles: only(state.roles, kept),
    by: only(state.by, (_template, id) => kept(id)),
    on: only(state.on, (_entry, feature) => !features.includes(feature)),
    rulesMessage: kept(state.channels.rules) ? state.rulesMessage : null,
  });
}
