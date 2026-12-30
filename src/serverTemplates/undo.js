// What undoing a template (templates.js) would take away again. Pure, like
// plan.js: takes what Discord, the settings and usage.js say, returns plain
// data that the dashboard shows as the preview and remove.js works from.
//
// Undoing takes back what the template itself made or switched on, and only
// while it's as good as new:
//   - a channel someone wrote in, or that anything else uses, stays;
//   - a role someone has, or that anything else uses, stays;
//   - a feature someone changed since stays as it is;
//   - what the server had before the template is never on the list.
//
// Every item has an `id` ("channel:memes", "role:regular", "feature:logs") and
// a `status`: "goes" (can be taken away) or "stays" (`reason` says why). What
// goes but starts unticked has a `note`. A channel or role goes together with
// the features that work with it: those are in its `needs`.
// public/templateSelection.js works out what's ticked, as when adding.

import { ChannelType } from "discord.js";
import { missingNames } from "../permissions/featureNeeds.js";
import { compareRank, outranks as isHigher } from "../permissions/roleRank.js";
import { Setting } from "../settings/guildSettings.js";
import { kindOf } from "./plan.js";
import { channelsOf, Feature } from "./templates.js";
import { idsIn, isOff, opensWith, settingsUse, Use } from "./usage.js";

export const UndoStatus = Object.freeze({ GOES: "goes", STAYS: "stays" });
const { GOES, STAYS } = UndoStatus;

// More reasons to stay, next to the ones in usage.js.
export const Stay = Object.freeze({
  CHANGED: "changed", // a feature that was changed since
  TICKETS: "tickets", // there are open tickets
  NOT_RABBLE: "notRabble", // Rabble's role can't delete it, or look inside
  NOT_YOU: "notYou", // the person's own role in Discord can't delete it
});

// Why something starts unticked.
export const UndoNote = Object.freeze({
  RENAMED: "renamed", // someone gave it another name, so they may well want it
  POSTS: "posts", // Rabble posted there a lot, so it has been doing its job
  OPENS: "opens", // a role in the permissions of a channel of the template's that stays
  MODERATORS: "moderators", // people have the role that lets them moderate with Rabble
  KEPT: "kept", // a feature whose channel or role stays, or starts unticked
});

// The settings each feature of a template is made of.
export const FEATURE_SETTINGS = Object.freeze({
  [Feature.LOGS]: [Setting.LOGS_CHANNEL, Setting.SERVER_LOG_CHANNEL],
  [Feature.MODERATORS]: [Setting.MOD_ROLES],
  [Feature.AUTOMOD]: [Setting.AUTOMOD],
  [Feature.WELCOME]: [Setting.WELCOME_CHANNEL],
  // Only a message, which goes with its channel.
  [Feature.RULES]: [],
  [Feature.TICKETS]: [Setting.TICKETS, Setting.TICKET_PANEL, Setting.TICKET_CATEGORIES, Setting.TICKET_LOG_CHANNEL],
  [Feature.ROLE_PANEL]: [Setting.ROLE_PANELS],
  [Feature.LEVELING]: [Setting.LEVELING],
  [Feature.STARBOARD]: [Setting.STARBOARD],
  [Feature.BIRTHDAYS]: [Setting.BIRTHDAYS],
  [Feature.TEMP_VOICE]: [Setting.TEMP_VOICE],
});

// How many posts of Rabble's still count as "as good as new".
export const FEW_POSTS = 10;

// Without these server-wide, Rabble can't see what's in use or delete it.
export const UNDO_PERMISSIONS = Object.freeze(["ViewChannel", "ReadMessageHistory", "ManageChannels", "ManageRoles", "ManageThreads"]);

const { GuildCategory, GuildVoice, GuildStageVoice } = ChannelType;
const CATEGORY = "category:";
const big = (id) => BigInt(id ?? 0);
const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0) || (big(a.id) < big(b.id) ? -1 : 1);

// What a template made here and is still there, with what templates.js says
// about it: { channels, categories, roles }, each [{ key, spec, item }]. A
// category that got another name is someone's own by now.
export function stillThere(template, state, { guild, channels }) {
  const own = (made, list) => {
    const byId = new Map(list.map((item) => [item.id, item]));
    return Object.entries(made)
      .filter(([, id]) => state.by[id] === template.id && byId.has(id))
      .map(([key, id]) => ({ key, item: byId.get(id) }));
  };
  const specs = new Map(channelsOf(template).map((spec) => [spec.key, spec]));
  const categories = new Map(template.categories.map((spec) => [`${CATEGORY}${spec.key}`, spec]));
  const roles = new Map(template.roles.map((spec) => [spec.key, spec]));
  const made = own(state.channels, channels);
  return {
    channels: made.filter(({ item }) => item.type !== GuildCategory).map((entry) => ({ ...entry, spec: specs.get(entry.key) })),
    categories: made.map((entry) => ({ ...entry, spec: categories.get(entry.key) })).filter(({ item, spec }) => item.type === GuildCategory && item.name === spec?.name),
    roles: own(state.roles, guild.roles ?? []).map((entry) => ({ ...entry, spec: roles.get(entry.key) })),
  };
}

// --- Features ------------------------------------------------------------------

const rolePanels = (settings) => (Array.isArray(settings[Setting.ROLE_PANELS]) ? settings[Setting.ROLE_PANELS] : []);

// The settings a template left for a feature (`after`, see state.js) that are
// still in use: [{ setting, was, now }]. The role panel is one of a list, so
// it's that one panel that counts.
function settingsLeft(after, settings) {
  return Object.entries(after)
    .map(([setting, was]) => {
      if (setting !== Setting.ROLE_PANELS) {
        return { setting, was, now: settings[setting] };
      }
      const [panel] = Array.isArray(was) ? was : [];
      return { setting, was: panel, now: rolePanels(settings).find((entry) => entry?.id === panel?.id) };
    })
    .filter(({ now }) => !isOff(now));
}

// Whether a feature is still on, and still the way the template left it.
// `isStill(setting, was, now)` compares two values of a setting.
export function featureState(after, settings, isStill) {
  const left = settingsLeft(after, settings);
  return { on: left.length > 0, changed: left.some(({ setting, was, now }) => !isStill(setting, was, now)) };
}

// The settings as they'd be with these features switched off again.
function settingsWithout(settings, features) {
  const rest = { ...settings };
  for (const { after } of features) {
    for (const [setting, was] of Object.entries(after)) {
      if (setting === Setting.ROLE_PANELS) {
        rest[setting] = rolePanels(rest).filter((panel) => panel?.id !== was?.[0]?.id);
      } else {
        delete rest[setting];
      }
    }
  }
  return rest;
}

// Whether a template left anything here that could be taken back.
export function leftSomething(template, state, server) {
  const { channels, categories, roles } = stillThere(template, state, server);
  return channels.length + categories.length + roles.length > 0 || Object.values(state.on).some(({ by, after }) => by === template.id && settingsLeft(after, server.settings).length > 0);
}

// --- The plan --------------------------------------------------------------------

// Options:
//   template    one of SERVER_TEMPLATES
//   guild, channels, settings   the server as Discord's API gives it, and its saved settings
//   state       what templates made and switched on (state.js)
//   rabble, person   what each may do: { server(), channel(id), topRole }
//               (permissions/apiPermissions.js)
//   uses        Map of ID → { why, page? } from Discord and Rabble's tables (usage.js)
//   members     { roleId: how many have it }
//   openTickets how many tickets are open
//   contents    Map of channel ID → { why, posts }, for the channels looked into
//   isStill     (setting, was, now) => whether a setting is still the same
export function planUndo({ template, guild, channels, settings, state, rabble, person, uses, members, openTickets = 0, contents = new Map(), isStill }) {
  const there = stillThere(template, state, { guild, channels });
  const byId = new Map(channels.map((channel) => [channel.id, channel]));
  const holders = (roleId) => members[roleId] ?? 0;
  const stays = (why, more = {}) => ({ status: STAYS, suggested: false, note: null, reason: { why, ...more } });
  const goes = (note = null) => ({ status: GOES, suggested: note === null, note, reason: null });

  // --- Features: which can be switched off -----------------------------------
  const order = (key) => (template.features.includes(key) ? template.features.indexOf(key) : template.features.length);
  const switched = Object.entries(state.on)
    .filter(([, { by }]) => by === template.id)
    .sort(([a], [b]) => order(a) - order(b))
    .map(([key, { after }]) => ({ key, id: `feature:${key}`, after, ids: idsIn(after), ...featureState(after, settings, isStill) }))
    .filter(({ on }) => on);
  const whyOn = ({ key, changed }) => {
    if (changed) {
      return stays(Stay.CHANGED);
    }
    // Nobody could look after them any more.
    return key === Feature.TICKETS && openTickets > 0 ? stays(Stay.TICKETS) : null;
  };
  const removable = switched.filter((feature) => !whyOn(feature));
  // What Rabble's settings would still use with all of those switched off.
  const elsewhere = settingsUse(settingsWithout(settings, removable));
  const usedBy = (id) => uses.get(id) ?? elsewhere.get(id) ?? null;
  // What a channel or role was made for comes first: that's the feature it's
  // ticked with. The Moderator role also answers tickets, for example.
  const linksOf = (id) => ({
    feature: switched.find((feature) => feature.ids.has(id))?.id ?? null,
    needs: removable.filter((feature) => feature.ids.has(id)).map((feature) => feature.id),
  });

  // --- Channels and roles ------------------------------------------------------
  // Why Rabble or the person isn't allowed to delete a channel, or null.
  const refusal = (channel) => {
    const isVoice = [GuildVoice, GuildStageVoice].includes(channel.type);
    const lookInside = channel.type === GuildCategory ? [] : ["ReadMessageHistory", isVoice ? "Connect" : "ManageThreads"];
    if (missingNames(rabble.channel(channel.id) ?? 0n, ["ViewChannel", "ManageChannels", ...lookInside]).length > 0) {
      return Stay.NOT_RABBLE;
    }
    return missingNames(person.channel(channel.id) ?? 0n, ["ViewChannel", "ManageChannels"]).length > 0 ? Stay.NOT_YOU : null;
  };
  const whyChannel = (channel) => {
    const use = usedBy(channel.id);
    const why = use?.why ?? refusal(channel) ?? contents.get(channel.id)?.why;
    return why ? stays(why, use ?? {}) : null;
  };
  const channelItems = there.channels.sort((a, b) => byPosition(a.item, b.item)).map(({ key, spec, item: channel }) => {
    const posts = contents.get(channel.id)?.posts ?? 0;
    const note = spec && channel.name !== spec.name ? UndoNote.RENAMED : posts > FEW_POSTS ? UndoNote.POSTS : null;
    return {
      id: `channel:${key}`,
      key,
      name: channel.name,
      kind: kindOf(channel),
      existingId: channel.id,
      parentId: channel.parent_id ?? null,
      posts,
      ...linksOf(channel.id),
      ...(whyChannel(channel) ?? goes(note)),
    };
  });

  // A category the template made goes once nothing is left in it, unless it
  // has someone else's channel in it.
  const madeCategories = new Map(there.categories.map((entry) => [entry.item.id, entry]));
  const listed = new Set(channelItems.map((item) => item.existingId));
  const within = (categoryId) => channelItems.filter((item) => item.parentId === categoryId);
  const isShared = (categoryId) => channels.some((channel) => channel.parent_id === categoryId && !listed.has(channel.id));
  const categoryGoes = (id) => madeCategories.has(id) && !isShared(id) && !usedBy(id) && !refusal(byId.get(id));

  const canGo = (item) => item.status === GOES;
  const going = new Set([...channelItems.filter(canGo).map((item) => item.existingId), ...[...madeCategories.keys()].filter((id) => categoryGoes(id) && within(id).every(canGo))]);
  // A channel that has a role in its permissions and doesn't go: one of the
  // template's, or not. Letting it into any other channel is someone's work.
  const opened = (role, { ours }) => {
    const found = channels.filter((channel) => !going.has(channel.id) && (listed.has(channel.id) || madeCategories.has(channel.id)) === ours && opensWith(channel, role.id));
    return found.find((channel) => channel.type !== GuildCategory) ?? found[0];
  };
  const outranks = (who, role) => missingNames(who.server(), ["ManageRoles"]).length === 0 && isHigher(who.topRole, role);
  const whyRole = (role) => {
    if (holders(role.id) > 0) {
      return stays(Use.MEMBERS, { count: holders(role.id) });
    }
    const use = usedBy(role.id);
    if (use) {
      return stays(use.why, use);
    }
    const channel = opened(role, { ours: false });
    if (channel) {
      return stays(Use.ACCESS, { name: channel.name });
    }
    if (!outranks(rabble, role)) {
      return stays(Stay.NOT_RABBLE);
    }
    return outranks(person, role) ? null : stays(Stay.NOT_YOU);
  };
  const roleItems = there.roles.sort((a, b) => compareRank(b.item, a.item)).map(({ key, spec, item: role }) => {
    const channel = opened(role, { ours: true })?.name ?? null;
    const note = spec && role.name !== spec.name ? UndoNote.RENAMED : channel ? UndoNote.OPENS : null;
    return { id: `role:${key}`, key, name: role.name, color: role.color ?? 0, existingId: role.id, channel, ...linksOf(role.id), ...(whyRole(role) ?? goes(note)) };
  });

  // --- What's shown together ---------------------------------------------------
  // A feature starts ticked only when what was made for it goes too: nobody
  // expects a channel to stay and fall silent.
  const items = [...channelItems, ...roleItems];
  const features = switched.map((feature) => {
    const place = [...feature.ids].find((id) => byId.has(id));
    const role = feature.key === Feature.MODERATORS ? (guild.roles ?? []).find((entry) => feature.ids.has(entry.id)) : undefined;
    const note = role && holders(role.id) > 0 ? UndoNote.MODERATORS : items.some((item) => item.feature === feature.id && !item.suggested) ? UndoNote.KEPT : null;
    return { id: feature.id, key: feature.key, channel: place ? byId.get(place).name : null, role: role?.name ?? null, ...(whyOn(feature) ?? goes(note)) };
  });

  // The channels under the category they're in now, if any.
  const places = [null, ...channels.filter((channel) => channel.type === GuildCategory).sort(byPosition).map((channel) => channel.id)];
  const categories = places
    .map((id) => ({
      id: `${CATEGORY}${madeCategories.get(id)?.spec.key ?? id ?? "none"}`,
      name: byId.get(id)?.name ?? null,
      existingId: id,
      status: categoryGoes(id) ? GOES : STAYS,
      channels: within(id),
    }))
    .filter((category) => category.channels.length > 0 || category.status === GOES);

  const nothing = categories.length + roleItems.length + features.length === 0;
  return {
    template: template.id,
    // Names of the permissions without which nothing can be undone.
    missing: nothing ? [] : missingNames(rabble.server(), UNDO_PERMISSIONS),
    categories,
    roles: roleItems,
    features,
  };
}
