// Where Pro upgrades come from: how often the Pro page was opened from each
// place on the site or in Discord (a server's Overview, a usage meter, a full
// list's note...), how many of those went on to Stripe Checkout, and how many
// paid. Developers see it on the master dashboard, to know which nudge works.
//
// Counts only. Nothing here says who: no user, no server. A paid Checkout is
// remembered by a hash of its Stripe ID, only so that Stripe sending the same
// event twice counts once.

import { createHash } from "node:crypto";
import { openDatabase } from "../storage/database.js";
import { cleanUpgradeSource, UPGRADE_SOURCES } from "../dashboard/public/upgradeSources.js";

export const FunnelStep = Object.freeze({ VIEW: "view", CHECKOUT: "checkout" });
const STEPS = Object.values(FunnelStep);
const DAY_MS = 24 * 60 * 60 * 1000;
// Counts older than this are deleted.
export const FUNNEL_KEPT_DAYS = 400;
const dayOf = (time) => Math.floor(time / DAY_MS);
const word = (value, fallback) => (typeof value === "string" && /^[a-z]{1,20}$/.test(value) ? value : fallback);

export class ProFunnel {
  #statements;
  #now;

  constructor(database = ":memory:", { now = Date.now } = {}) {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#now = now;
    this.#statements = {
      count: db.prepare("INSERT INTO pro_funnel (day, source, step, total) VALUES (?, ?, ?, 1) ON CONFLICT (day, source, step) DO UPDATE SET total = total + 1"),
      paid: db.prepare("INSERT INTO pro_upgrades (session_hash, source, tier, period, day) VALUES (?, ?, ?, ?, ?) ON CONFLICT (session_hash) DO NOTHING"),
      steps: db.prepare("SELECT source, step, SUM(total) AS total FROM pro_funnel WHERE day >= ? GROUP BY source, step"),
      upgrades: db.prepare("SELECT source, COUNT(*) AS total FROM pro_upgrades WHERE day >= ? GROUP BY source"),
      pruneFunnel: db.prepare("DELETE FROM pro_funnel WHERE day < ?"),
      pruneUpgrades: db.prepare("DELETE FROM pro_upgrades WHERE day < ?"),
    };
  }

  // One more person at `step` who came from `source`. Anything that isn't a
  // known place counts as "direct"; an unknown step counts nothing.
  count(source, step) {
    if (!STEPS.includes(step)) {
      return false;
    }
    this.#statements.count.run(dayOf(this.#now()), cleanUpgradeSource(source), step);
    return true;
  }

  // A Checkout that was paid (or started its card trial). Returns false when
  // this Checkout was already counted.
  paid({ sessionId, source, tier = "pro", period = "month" }) {
    if (typeof sessionId !== "string" || !sessionId) {
      return false;
    }
    const hash = createHash("sha256").update(sessionId).digest("hex");
    return this.#statements.paid.run(hash, cleanUpgradeSource(source), word(tier, "pro"), word(period, "month"), dayOf(this.#now())).changes > 0;
  }

  // The last `days` days: [{ source, views, checkouts, paid }] for every
  // place, busiest first, and the same summed as `total`.
  report({ days = 30 } = {}) {
    const since = dayOf(this.#now()) - days + 1;
    const rows = new Map(UPGRADE_SOURCES.map((source) => [source, { source, views: 0, checkouts: 0, paid: 0 }]));
    const rowOf = (source) => rows.get(cleanUpgradeSource(source));
    for (const row of this.#statements.steps.all(since)) {
      rowOf(row.source)[row.step === FunnelStep.VIEW ? "views" : "checkouts"] += Number(row.total);
    }
    for (const row of this.#statements.upgrades.all(since)) {
      rowOf(row.source).paid += Number(row.total);
    }
    const sources = [...rows.values()].sort((a, b) => b.paid - a.paid || b.checkouts - a.checkouts || b.views - a.views || a.source.localeCompare(b.source));
    const total = sources.reduce((sum, row) => ({ views: sum.views + row.views, checkouts: sum.checkouts + row.checkouts, paid: sum.paid + row.paid }), { views: 0, checkouts: 0, paid: 0 });
    return { days, sources, total };
  }

  prune() {
    const before = dayOf(this.#now()) - FUNNEL_KEPT_DAYS;
    return Number(this.#statements.pruneFunnel.run(before).changes) + Number(this.#statements.pruneUpgrades.run(before).changes);
  }
}

// A funnel that counts nothing (tests and code built without one).
export const noProFunnel = Object.freeze({ count: () => false, paid: () => false, report: ({ days = 30 } = {}) => ({ days, sources: [], total: { views: 0, checkouts: 0, paid: 0 } }), prune: () => 0 });
