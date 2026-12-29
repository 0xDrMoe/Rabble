// Which parts of a server template get added, or taken away again. Shared by
// the dashboard's Templates page and the server that does it
// (serverTemplates/), so what was ticked in the preview is exactly what happens.
//
// A `plan` comes from serverTemplates/plan.js (adding) or undo.js. Its items
// link to each other:
//   feature    on a channel or role: it's ticked together with that feature
//   needs      items that have to be ticked too, or be there already
//   needsAny   on a feature: items it needs at least one of
//
// No page code and no imports, so tests and the server can use it as it is.

// The dashboard page with each feature's settings (Feature in
// serverTemplates/templates.js). Join-to-create voice has none: /voice sets it.
export const FEATURE_PAGE = Object.freeze({
  logs: "logging",
  moderators: "moderation",
  automod: "automod",
  welcome: "welcome",
  rules: "embeds",
  tickets: "tickets",
  rolePanel: "roles",
  leveling: "levels",
  starboard: "starboard",
  birthdays: "birthdays",
});

// What Discord allows only so many of in a server.
const LIMITED = ["channels", "categories", "roles"];

// Everything in a plan that can be ticked.
export const planItems = (plan) => [...plan.features, ...plan.roles, ...plan.categories.flatMap((category) => category.channels)];

const byId = (plan) => new Map(planItems(plan).map((item) => [item.id, item]));
// What can be ticked: something new to add, or something that can go.
export const canTick = (item) => item?.status === "new" || item?.status === "goes";

// The ticked items (a list or Set of IDs) that can really be done: only what
// can be ticked, nothing without what it needs, and nothing left over from a
// feature that isn't ticked. Unknown IDs are ignored.
export function selectItems(plan, ticked) {
  const items = byId(plan);
  const chosen = new Set([...ticked].filter((id) => canTick(items.get(id))));
  const there = (id) => chosen.has(id) || items.get(id)?.status === "kept";
  // One of these may be a role that was here before, which is never handed out.
  const usable = (id) => chosen.has(id) || items.get(id)?.ours === true;
  const fits = (item) => (!item.feature || chosen.has(item.feature)) && (item.needs ?? []).every(there) && (!item.needsAny || item.needsAny.some(usable));
  // Dropping one item can leave another without what it needs, so this goes
  // round until nothing changes.
  for (let size = -1; size !== chosen.size; ) {
    size = chosen.size;
    for (const id of [...chosen]) {
      if (!fits(items.get(id))) {
        chosen.delete(id);
      }
    }
  }
  return chosen;
}

// What the preview starts with: everything that can be ticked, except what
// Rabble doesn't suggest for this server and what goes with it.
export const suggestedItems = (plan) => selectItems(plan, planItems(plan).filter((item) => item.suggested !== false).map((item) => item.id));

// The ticked items after one is ticked or unticked. Ticking something brings
// what it needs; ticking a feature also brings everything made for it.
export function toggleItem(plan, ticked, id, on) {
  const items = byId(plan);
  const next = new Set(ticked);
  if (!on) {
    next.delete(id);
    return selectItems(plan, next);
  }
  const add = (itemId) => {
    const item = items.get(itemId);
    if (!canTick(item) || next.has(itemId)) {
      return;
    }
    next.add(itemId);
    (item.needs ?? []).forEach(add);
    if (item.feature) {
      add(item.feature);
    }
  };
  add(id);
  for (const item of items.values()) {
    if (item.feature === id) {
      add(item.id);
    }
  }
  return selectItems(plan, next);
}

// The new categories the chosen channels need. An empty category is never made.
export const newCategories = (plan, chosen) =>
  plan.categories.filter((category) => category.status === "new" && category.channels.some((channel) => chosen.has(channel.id)));

// The categories that go because the chosen channels were the last in them.
export const emptiedCategories = (plan, chosen) =>
  plan.categories.filter((category) => category.status === "goes" && category.channels.every((channel) => chosen.has(channel.id)));

// How much of each is ticked: { channels, categories, roles, features }.
export const countItems = (plan, chosen) => ({
  channels: plan.categories.flatMap((category) => category.channels).filter((channel) => chosen.has(channel.id)).length,
  categories: newCategories(plan, chosen).length + emptiedCategories(plan, chosen).length,
  roles: plan.roles.filter((role) => chosen.has(role.id)).length,
  features: plan.features.filter((feature) => chosen.has(feature.id)).length,
});

// What the server has no room left for ("channels", "categories" or "roles"),
// or null. Discord counts categories as channels too.
export function outOfRoom(plan, chosen) {
  const count = countItems(plan, chosen);
  const wanted = { ...count, channels: count.channels + count.categories };
  return LIMITED.find((key) => wanted[key] > plan.room[key]) ?? null;
}
