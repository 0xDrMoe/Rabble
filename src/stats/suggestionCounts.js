// How the Overview's feature suggestions do: how often each one was shown,
// opened and hidden, for the Developer page. It says which suggestion gets a
// feature looked at, and which one people turn down.
//
// Counts only, per suggestion and day. Nothing here says who or where: no
// user, no server.

import { HIDE_ALL, HIDEABLE, SUGGESTION_IDS, SuggestionStep } from "../dashboard/public/featureSuggestions.js";
import { openDatabase } from "../storage/database.js";

const STEPS = Object.values(SuggestionStep);
const DAY_MS = 24 * 60 * 60 * 1000;
// Counts older than this are deleted.
export const SUGGESTION_COUNTS_KEPT_DAYS = 400;
const dayOf = (time) => Math.floor(time / DAY_MS);

export class SuggestionCounts {
  #statements;
  #now;

  constructor(database = ":memory:", { now = Date.now } = {}) {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#now = now;
    this.#statements = {
      count: db.prepare("INSERT INTO suggestion_counts (day, suggestion, step, total) VALUES (?, ?, ?, 1) ON CONFLICT (day, suggestion, step) DO UPDATE SET total = total + 1"),
      totals: db.prepare("SELECT suggestion, step, SUM(total) AS total FROM suggestion_counts WHERE day >= ? GROUP BY suggestion, step"),
      prune: db.prepare("DELETE FROM suggestion_counts WHERE day < ?"),
    };
  }

  // One more time `suggestion` was shown, opened or hidden. "Hide all" can
  // only be hidden. Anything unknown counts nothing. Never throws: a count
  // isn't worth failing a page for.
  count(suggestion, step) {
    const known = step === SuggestionStep.HIDDEN ? HIDEABLE.includes(suggestion) : SUGGESTION_IDS.includes(suggestion);
    if (!known || !STEPS.includes(step)) {
      return false;
    }
    try {
      this.#statements.count.run(dayOf(this.#now()), suggestion, step);
      return true;
    } catch {
      return false;
    }
  }

  // The last `days` days: { days, suggestions: [{ id, shown, opened, hidden }],
  // hiddenAll }, in the order the suggestions are shown. `hiddenAll` is how
  // often "Hide all" was pressed.
  report({ days = 30 } = {}) {
    const since = dayOf(this.#now()) - days + 1;
    const rows = new Map(SUGGESTION_IDS.map((id) => [id, { id, shown: 0, opened: 0, hidden: 0 }]));
    let hiddenAll = 0;
    for (const row of this.#statements.totals.all(since)) {
      if (row.suggestion === HIDE_ALL) {
        hiddenAll += Number(row.total);
      } else if (rows.has(row.suggestion) && STEPS.includes(row.step)) {
        rows.get(row.suggestion)[row.step] += Number(row.total);
      }
    }
    return { days, suggestions: [...rows.values()], hiddenAll };
  }

  prune() {
    return Number(this.#statements.prune.run(dayOf(this.#now()) - SUGGESTION_COUNTS_KEPT_DAYS).changes);
  }
}

// Counts nothing (tests and code built without one).
export const noSuggestionCounts = Object.freeze({ count: () => false, report: ({ days = 30 } = {}) => ({ days, suggestions: [], hiddenAll: 0 }), prune: () => 0 });
