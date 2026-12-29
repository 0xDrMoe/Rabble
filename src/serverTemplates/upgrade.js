// Version 3.94 didn't write down which template made what, nor which features
// it switched on, so those templates couldn't be undone. This works it out
// once, when the dashboard starts, from what else was saved: the Activity
// page's entry of each run, and the panels in the channels it made for them.
// Can be deleted when no server has a state without `on` any more.

import { SENT_KEEP } from "../messages/sentMessageStore.js";
import { Setting } from "../settings/guildSettings.js";
import { normalizeCategories } from "../tickets/categories.js";
import { normalizeLook } from "../tickets/panel.js";
import { FEATURE_CHANNEL } from "./plan.js";
import { templateState } from "./state.js";
import { channelsOf, Feature, PING_PANEL, SERVER_TEMPLATES, templateById } from "./templates.js";
import { FEATURE_SETTINGS } from "./undo.js";

const SUMMARY = "**Server template added:** ";
const RUNS_READ = 50;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const channelKeys = (template) => [...channelsOf(template).map(({ key }) => key), ...template.categories.map(({ key }) => `category:${key}`)];
const roleKeys = (template) => template.roles.map(({ key }) => key);

// The runs of one server, oldest first: [{ template, undo }], `undo` being the
// settings each one changed ({ setting: { before, after } }).
function runsOf(guildId, { activity, last }) {
  const entries = activity.page(guildId, { text: SUMMARY, limit: RUNS_READ }).entries.reverse();
  const runs = entries
    .map((entry) => ({ template: SERVER_TEMPLATES.find(({ name }) => entry.summary === `${SUMMARY}${name}`), undo: activity.get(guildId, entry.id)?.undo ?? {} }))
    .filter(({ template }) => template);
  const template = templateById(last?.template);
  return runs.length === 0 && template ? [{ template, undo: {} }] : runs;
}

// The posted panels, when they're as the template made them. Someone else's
// changes are left out, which means they stay.
function panelsIn(settings, state, by) {
  const found = {};
  const add = (feature, after) => {
    found[feature] = { by: by[state.channels[FEATURE_CHANNEL[feature]]], after };
  };
  const { [Setting.TICKETS]: tickets, [Setting.TICKET_PANEL]: look, [Setting.TICKET_CATEGORIES]: types, [Setting.TEMP_VOICE]: tempVoice } = settings;
  if (tickets?.channelId && tickets.channelId === state.channels.tickets) {
    const template = templateById(by[tickets.channelId]);
    const labels = (list) => normalizeCategories(list).map(({ label }) => label);
    if (template && same(labels(types), labels(template.tickets)) && same(normalizeLook(look), normalizeLook(null))) {
      add(Feature.TICKETS, Object.fromEntries(FEATURE_SETTINGS[Feature.TICKETS].filter((setting) => settings[setting] && setting !== Setting.TICKET_LOG_CHANNEL).map((setting) => [setting, settings[setting]])));
    }
  }
  const ownRoles = new Set(Object.values(state.roles));
  const panels = Array.isArray(settings[Setting.ROLE_PANELS]) ? settings[Setting.ROLE_PANELS] : [];
  const panel = panels.find(({ channelId, title, roles }) => channelId === state.channels.roles && title === PING_PANEL.title && roles?.every(({ roleId }) => ownRoles.has(roleId)));
  if (panel?.channelId) {
    add(Feature.ROLE_PANEL, { [Setting.ROLE_PANELS]: [panel] });
  }
  if (tempVoice?.hubChannelId && tempVoice.hubChannelId === state.channels.createRoom) {
    add(Feature.TEMP_VOICE, { [Setting.TEMP_VOICE]: tempVoice });
  }
  return found;
}

// Options: guildSettings, activity (ActivityStore), sentMessages
// (SentMessageStore). Returns how many servers it upgraded.
export async function upgradeTemplateStates({ guildSettings, activity, sentMessages }) {
  // Everything saved since then has `on`, if only an empty one.
  const old = guildSettings.guildIds().filter((guildId) => {
    const saved = guildSettings.get(guildId, Setting.SERVER_TEMPLATE);
    return saved && !saved.on;
  });
  for (const guildId of old) {
    const state = templateState(guildSettings, guildId);
    const runs = runsOf(guildId, { activity, last: state.last });
    // The first template that has it is the one that made it.
    const makerOf = (keysOf, key) => runs.find(({ template }) => keysOf(template).includes(key))?.template.id;
    const by = {};
    for (const [made, keysOf] of [[state.channels, channelKeys], [state.roles, roleKeys]]) {
      for (const [key, id] of Object.entries(made)) {
        const maker = makerOf(keysOf, key);
        if (maker) {
          by[id] = maker;
        }
      }
    }
    const on = panelsIn(guildSettings.all(guildId), state, by);
    for (const { template, undo } of runs) {
      for (const [feature, settings] of Object.entries(FEATURE_SETTINGS)) {
        const after = Object.fromEntries(settings.filter((setting) => (undo[setting]?.after ?? null) !== null).map((setting) => [setting, undo[setting].after]));
        if (Object.keys(after).length > 0) {
          on[feature] = { by: on[feature]?.by ?? template.id, after: { ...on[feature]?.after, ...after } };
        }
      }
    }
    // The first thing posted in the rules channel from the dashboard.
    const rules = sentMessages.list(guildId, SENT_KEEP).filter(({ channelId }) => channelId === state.channels.rules).at(-1);
    await guildSettings.set(guildId, Setting.SERVER_TEMPLATE, { ...state, by, on, rulesMessage: rules?.messageId ?? null });
  }
  return old.length;
}
