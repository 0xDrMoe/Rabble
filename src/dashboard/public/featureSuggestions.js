// The Overview's "Suggested for this server" card: which features can be
// suggested, and which of them a server sees.
//
// Shared by the page, the dashboard API and the Developer page's counts, so
// all three use the same names. Whether a feature fits a server is decided on
// the server (dashboard/suggestions.js), from how that server is set up; this
// file only knows the list. No dependencies.
//
// A suggestion is never a message: it shows on the dashboard, to people who
// manage the server, and nowhere else.

// In the order they are shown: the newer features first. `page` is the
// dashboard page that sets the feature up; `guide` is a Guide topic, for
// something that is a command and has no page. `name` and `about` are the
// texts (public/locales) the suggestion is called by and says the feature
// does: the words its own page already uses, so both read the same. Why it
// fits a server is "suggestWhy_<id>_<why>". `label` is its name on the
// Activity page, which is in English like every other line there.
export const SUGGESTIONS = Object.freeze([
  Object.freeze({ id: "templates", label: "Server templates", page: "templates", name: "newFeature_templates", about: "templatesIntro" }),
  Object.freeze({ id: "applications", label: "Applications", page: "applications", name: "page_applications", about: "applicationsIntro" }),
  Object.freeze({ id: "economy", label: "Economy", page: "economy", name: "page_economy", about: "economyIntro" }),
  Object.freeze({ id: "levelImport", label: "Level import", page: "levels", name: "levelImportTitle", about: "levelImportHelp" }),
  Object.freeze({ id: "reactionMove", label: "Moving reaction roles", page: "roles", name: "reactionImportTitle", about: "suggestAbout_reactionMove" }),
  Object.freeze({ id: "appeals", label: "Ban appeals", page: "appeals", name: "page_appeals", about: "appealsIntro" }),
  Object.freeze({ id: "birthdays", label: "Birthdays", page: "birthdays", name: "page_birthdays", about: "birthdaysHelp" }),
  Object.freeze({ id: "serverAudit", label: "Server audit", guide: "serveraudit", name: "newFeature_serverAudit", about: "suggestAbout_serverAudit" }),
]);
export const SUGGESTION_IDS = Object.freeze(SUGGESTIONS.map((suggestion) => suggestion.id));
const BY_ID = new Map(SUGGESTIONS.map((suggestion) => [suggestion.id, suggestion]));
export const suggestionOf = (id) => BY_ID.get(id) ?? null;

// At most this many at once: a nudge, not a list of everything that's off.
export const MAX_SHOWN = 3;
// "Hide all", saved among the hidden ones: nothing is suggested until someone
// asks for the suggestions back, whatever starts to fit later.
export const HIDE_ALL = "all";
// What a server may save as hidden (Setting.SUGGESTIONS_HIDDEN).
export const HIDEABLE = Object.freeze([...SUGGESTION_IDS, HIDE_ALL]);

// What the Developer page counts for each suggestion (stats/suggestionCounts.js).
export const SuggestionStep = Object.freeze({ SHOWN: "shown", OPENED: "opened", HIDDEN: "hidden" });

const hiddenSet = (hidden) => new Set(Array.isArray(hidden) ? hidden : []);

// The suggestions a server sees now: the ones that fit (`fitting`, as the API
// sends them: [{ id, why, values }], best first) without the hidden ones.
export function shownSuggestions(fitting, hidden, max = MAX_SHOWN) {
  const off = hiddenSet(hidden);
  if (off.has(HIDE_ALL)) {
    return [];
  }
  return (fitting ?? []).filter((suggestion) => BY_ID.has(suggestion.id) && !off.has(suggestion.id)).slice(0, max);
}

// How many suggestions that fit are hidden: what "Show hidden suggestions"
// would bring back. A hidden one that no longer fits doesn't count.
export function hiddenSuggestions(fitting, hidden) {
  const off = hiddenSet(hidden);
  return (fitting ?? []).filter((suggestion) => BY_ID.has(suggestion.id) && (off.has(HIDE_ALL) || off.has(suggestion.id))).length;
}
