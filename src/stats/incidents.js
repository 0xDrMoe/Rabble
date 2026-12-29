// Incidents: every time the bot (or part of the service) is down, what
// happened and where it stands, for the public /status page and the banner
// across the site (data/bot.db, tables incidents and incident_updates).
//
// An incident is a title, the cause (why it happened), the fix (what was done
// about it), both in plain words, and a timeline of updates. Each update moves
// the incident to a stage:
//
//   investigating → identified → fixing → monitoring → resolved
//
// Two ways one starts:
//   - by itself: watch() opens one when the bot has missed its heartbeats,
//     moves it to monitoring when the heartbeats come back, and resolves it
//     once the bot has stayed up for STABLE_MS. Those updates carry no words,
//     only `auto` (which automatic step it was) and `facts`; the page writes
//     the sentences in the reader's language (public/incidentText.js).
//   - by hand: a developer reports one on the Developer page, and writes the
//     updates, the cause and the fix (dashboard/routes/incidents.js).
//
// `facts` is what the system saw for itself, so an incident can say what was
// done before anyone has written it. Only what was really seen goes in, and
// only what is known (the page never guesses a fix):
//   detected, down-again  { lastSeen, version, installed }: the last heartbeat, the
//                         version that ran then, and the one on the server when
//                         the silence was noticed (a broken update is in by then)
//   installed             { installed }: another version was put in while the bot is down
//   back                  { restarted, server, installed }: whether the bot was
//                         started again, whether the whole server was, and the
//                         version it came back on when that is another one
//
// Nothing here is about one server or one person.

import { inTransaction } from "../storage/database.js";

export const IncidentStatus = Object.freeze({
  INVESTIGATING: "investigating",
  IDENTIFIED: "identified",
  FIXING: "fixing",
  MONITORING: "monitoring",
  RESOLVED: "resolved",
});
// In the order an incident moves through them.
export const INCIDENT_STATUSES = Object.freeze(Object.values(IncidentStatus));

// What an automatic update says (the page has a sentence for each).
export const AutoUpdate = Object.freeze({
  // The bot stopped answering.
  DETECTED: "detected",
  // It stopped again before the incident was over.
  DOWN_AGAIN: "down-again",
  // Another version was put in, and it still isn't answering.
  INSTALLED: "installed",
  // It is answering again.
  BACK: "back",
  // It has stayed up since.
  STABLE: "stable",
});
export const AUTO_UPDATES = Object.freeze(Object.values(AutoUpdate));

// How long the bot must stay up after an outage before the incident resolves by itself.
export const STABLE_MS = 30 * 60 * 1000;
// An update restarts the dashboard and the bot together. The bot gets this
// long to come back before the incident says the new version didn't bring it
// back (under a minute: the dashboard's second check counts).
export const INSTALL_GRACE_MS = 45 * 1000;
// The public page shows resolved incidents this far back.
export const INCIDENT_HISTORY_DAYS = 90;
export const MAX_INCIDENT_TITLE = 120;
export const MAX_INCIDENT_TEXT = 1000;
export const MAX_INCIDENT_UPDATES = 50;

const DAY_MS = 24 * 60 * 60 * 1000;
const stage = (status) => INCIDENT_STATUSES.indexOf(status);

// Facts as saved: only the known ones, or null when there are none.
function writeFacts(facts) {
  const known = Object.entries(facts ?? {}).filter(([, value]) => value !== undefined && value !== null);
  return known.length > 0 ? JSON.stringify(Object.fromEntries(known)) : null;
}

function readFacts(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

// How the bot came back: `stop` is the facts of its last stop, `bot` the
// process that answers now ({ version, startedAt, bootedAt }, from its health
// report). Null without both: then nothing can be said for sure.
function returnFacts(stop, bot) {
  if (!stop || !Number.isFinite(bot?.startedAt)) {
    return null;
  }
  const restarted = bot.startedAt > stop.lastSeen;
  // Compared with what was on the server once it was down, not with what ran
  // before: the update that broke it isn't what brought it back.
  const before = stop.installed ?? stop.version;
  return {
    restarted,
    server: (restarted && bot.bootedAt > stop.lastSeen) || null,
    installed: restarted && before && bot.version !== before ? bot.version : null,
  };
}

// What was seen being done since the bot last stopped: the facts of its
// return, or of a version put in while it is still down. Null when nothing was.
function observed(updates) {
  const latest = updates.findLast((update) => update.facts)?.facts;
  return latest && latest.lastSeen === undefined ? latest : null;
}

export class IncidentStore {
  #db;
  #statements;

  constructor(db) {
    this.#db = db;
    this.#statements = {
      insert: db.prepare(
        "INSERT INTO incidents (title, cause, fix, status, auto, started_at, back_at, resolved_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)",
      ),
      get: db.prepare("SELECT * FROM incidents WHERE id = ?"),
      open: db.prepare("SELECT * FROM incidents WHERE resolved_at IS NULL ORDER BY started_at DESC, id DESC"),
      past: db.prepare("SELECT * FROM incidents WHERE resolved_at IS NOT NULL AND resolved_at >= ? ORDER BY started_at DESC, id DESC LIMIT ?"),
      all: db.prepare("SELECT * FROM incidents ORDER BY (resolved_at IS NULL) DESC, started_at DESC, id DESC LIMIT ?"),
      coveredSince: db.prepare("SELECT 1 FROM incidents WHERE auto = 1 AND started_at >= ? LIMIT 1"),
      edit: db.prepare("UPDATE incidents SET title = ?, cause = ?, fix = ?, started_at = ?, updated_at = ? WHERE id = ?"),
      setState: db.prepare("UPDATE incidents SET status = ?, resolved_at = ?, updated_at = ? WHERE id = ?"),
      setBack: db.prepare("UPDATE incidents SET back_at = ? WHERE id = ?"),
      remove: db.prepare("DELETE FROM incidents WHERE id = ?"),
      removeUpdates: db.prepare("DELETE FROM incident_updates WHERE incident_id = ?"),
      addUpdate: db.prepare("INSERT INTO incident_updates (incident_id, status, note, auto, facts, at) VALUES (?, ?, ?, ?, ?, ?)"),
      updates: db.prepare("SELECT * FROM incident_updates WHERE incident_id = ? ORDER BY at, id"),
      getUpdate: db.prepare("SELECT * FROM incident_updates WHERE id = ? AND incident_id = ?"),
      editUpdate: db.prepare("UPDATE incident_updates SET note = ?, auto = ?, at = ? WHERE id = ?"),
      removeUpdate: db.prepare("DELETE FROM incident_updates WHERE id = ?"),
    };
  }

  // Oldest first.
  #updates(id) {
    return this.#statements.updates.all(id).map((update) => ({
      id: update.id,
      status: update.status,
      note: update.note,
      auto: update.auto,
      facts: readFacts(update.facts),
      at: update.at,
    }));
  }

  #incident(row) {
    const updates = this.#updates(row.id);
    return {
      id: row.id,
      title: row.title,
      cause: row.cause,
      fix: row.fix,
      status: row.status,
      auto: row.auto === 1,
      startedAt: row.started_at,
      backAt: row.back_at,
      resolvedAt: row.resolved_at,
      updatedAt: row.updated_at,
      observed: observed(updates),
      updates,
    };
  }

  // The incident's stage is its latest update's; it is over from the moment
  // of an update that resolved it.
  #refresh(id, now) {
    const latest = this.#statements.updates.all(id).at(-1);
    if (!latest) {
      return;
    }
    this.#statements.setState.run(latest.status, latest.status === IncidentStatus.RESOLVED ? latest.at : null, now, id);
  }

  get(id) {
    const row = this.#statements.get.get(id);
    return row ? this.#incident(row) : null;
  }

  // Not resolved yet, newest first.
  active() {
    return this.#statements.open.all().map((row) => this.#incident(row));
  }

  // Resolved in the last INCIDENT_HISTORY_DAYS days, newest first.
  past({ now = Date.now(), limit = 30 } = {}) {
    return this.#statements.past.all(now - INCIDENT_HISTORY_DAYS * DAY_MS, limit).map((row) => this.#incident(row));
  }

  // For the Developer page: open ones first, then newest first.
  list({ limit = 100 } = {}) {
    return this.#statements.all.all(limit).map((row) => this.#incident(row));
  }

  // A developer reports an incident, with its first update.
  create({ title, cause = null, fix = null, status = IncidentStatus.INVESTIGATING, note, startedAt, now = Date.now() }) {
    return inTransaction(this.#db, () => {
      const started = startedAt ?? now;
      const { lastInsertRowid } = this.#statements.insert.run(title, cause, fix, status, 0, started, null, now, now);
      const id = Number(lastInsertRowid);
      this.#statements.addUpdate.run(id, status, note, null, null, now);
      this.#refresh(id, now);
      return this.get(id);
    });
  }

  // Changes the title, the cause, the fix or when it began (only what is given).
  edit(id, { title, cause, fix, startedAt }, now = Date.now()) {
    const row = this.#statements.get.get(id);
    if (!row) {
      return null;
    }
    this.#statements.edit.run(
      title === undefined ? row.title : title,
      cause === undefined ? row.cause : cause,
      fix === undefined ? row.fix : fix,
      startedAt === undefined ? row.started_at : startedAt,
      now,
      id,
    );
    return this.get(id);
  }

  // A developer's update: the stage the incident is at now, and what's happening.
  addUpdate(id, { status, note, at, now = Date.now() }) {
    return inTransaction(this.#db, () => {
      if (!this.#statements.get.get(id)) {
        return null;
      }
      this.#statements.addUpdate.run(id, status, note, null, null, at ?? now);
      this.#refresh(id, now);
      return this.get(id);
    });
  }

  // Rewords an update or moves its time. Words given to an automatic update
  // make it a written one.
  editUpdate(id, updateId, { note, at }, now = Date.now()) {
    return inTransaction(this.#db, () => {
      const update = this.#statements.getUpdate.get(updateId, id);
      if (!update) {
        return null;
      }
      const words = note === undefined ? update.note : note;
      this.#statements.editUpdate.run(words, words ? null : update.auto, at === undefined ? update.at : at, updateId);
      this.#refresh(id, now);
      return this.get(id);
    });
  }

  // Takes an update away; the first one left can't be (false when refused or unknown).
  removeUpdate(id, updateId, now = Date.now()) {
    return inTransaction(this.#db, () => {
      if (!this.#statements.getUpdate.get(updateId, id) || this.#statements.updates.all(id).length < 2) {
        return false;
      }
      this.#statements.removeUpdate.run(updateId);
      this.#refresh(id, now);
      return true;
    });
  }

  remove(id) {
    return inTransaction(this.#db, () => {
      this.#statements.removeUpdates.run(id);
      return this.#statements.remove.run(id).changes > 0;
    });
  }

  // An update the system makes: no words, only which step it was and what was seen.
  #addAuto(id, status, auto, facts, now) {
    this.#statements.addUpdate.run(id, status, "", auto, writeFacts(facts), now);
    this.#refresh(id, now);
  }

  // Whether another version was put in since the bot went down. `installed` is
  // the one on the server and when it got there.
  #wasUpdated(id, installed, now) {
    if (!installed || now - installed.since < INSTALL_GRACE_MS) {
      return false;
    }
    const known = this.#updates(id).findLast((update) => update.facts?.installed)?.facts.installed;
    return known !== undefined && known !== installed.version;
  }

  // The automatic part. `online` is whether the bot's heartbeats are arriving
  // and `lastHeartbeat` when the last one did (undefined if it never ran).
  // `bot` is the bot's latest health report ({ version, startedAt, bootedAt })
  // and `installed` the version on the server ({ version, since }); either may
  // be left out when it isn't known, and then the incident says less.
  // Called by the bot with each heartbeat and by the dashboard every minute;
  // calling it twice changes nothing the second time. Returns what it did:
  // "opened", "down-again", "installed", "back", "resolved", or null.
  watch({ online, lastHeartbeat, bot = null, installed = null, now = Date.now() }) {
    return inTransaction(this.#db, () => {
      const open = this.#statements.open.all();
      const outages = open.filter((row) => row.auto === 1);
      if (!online) {
        if (lastHeartbeat === undefined || lastHeartbeat === null) {
          return null;
        }
        const stop = { lastSeen: lastHeartbeat, version: bot?.version, installed: installed?.version };
        const returned = outages.find((row) => row.back_at !== null);
        if (returned) {
          // It came back and stopped again: the same incident goes on. A
          // stage a developer set (the cause is known, a fix is on the way) is kept.
          const kept = [IncidentStatus.IDENTIFIED, IncidentStatus.FIXING].includes(returned.status) ? returned.status : IncidentStatus.INVESTIGATING;
          this.#statements.setBack.run(null, returned.id);
          this.#addAuto(returned.id, kept, AutoUpdate.DOWN_AGAIN, stop, now);
          return "down-again";
        }
        const [down] = outages;
        if (down && this.#wasUpdated(down.id, installed, now)) {
          this.#addAuto(down.id, IncidentStatus.FIXING, AutoUpdate.INSTALLED, { installed: installed.version }, now);
          return "installed";
        }
        // One incident per outage: not while any is open (a developer may have
        // reported it first), and not again for an outage that already has one.
        if (open.length > 0 || this.#statements.coveredSince.get(lastHeartbeat)) {
          return null;
        }
        const { lastInsertRowid } = this.#statements.insert.run(null, null, null, IncidentStatus.INVESTIGATING, 1, lastHeartbeat, null, now, now);
        this.#addAuto(Number(lastInsertRowid), IncidentStatus.INVESTIGATING, AutoUpdate.DETECTED, stop, now);
        return "opened";
      }

      let did = null;
      for (const row of outages) {
        if (row.back_at === null) {
          const stop = this.#updates(row.id).findLast((update) => update.facts?.lastSeen !== undefined)?.facts;
          this.#statements.setBack.run(now, row.id);
          this.#addAuto(row.id, IncidentStatus.MONITORING, AutoUpdate.BACK, returnFacts(stop, bot), now);
          did = "back";
        } else if (row.status === IncidentStatus.MONITORING) {
          const latest = this.#statements.updates.all(row.id).at(-1);
          if (now - Math.max(row.back_at, latest?.at ?? 0) >= STABLE_MS) {
            this.#addAuto(row.id, IncidentStatus.RESOLVED, AutoUpdate.STABLE, null, now);
            did ??= "resolved";
          }
        }
      }
      return did;
    });
  }
}

// What the public page gets: how far each incident got through the stages, and
// no bookkeeping (`backAt`, `updatedAt`, what was noted when the bot stopped).
export function publicIncident(incident) {
  return {
    id: incident.id,
    title: incident.title,
    cause: incident.cause,
    fix: incident.fix,
    status: incident.status,
    auto: incident.auto,
    startedAt: incident.startedAt,
    resolvedAt: incident.resolvedAt,
    observed: incident.observed,
    updates: incident.updates.map((update) => ({ ...update, facts: update.facts?.lastSeen === undefined ? update.facts : null })),
  };
}

// Whether an incident at this stage lacks what was done. From Monitoring on
// the problem is gone, so it has to say: a developer wrote it, or the system
// saw how the bot came back.
export const lacksFix = (status, incident) =>
  [IncidentStatus.MONITORING, IncidentStatus.RESOLVED].includes(status) && !incident.fix && incident.observed?.restarted === undefined;

// What an incident still has to say before it can be at a stage: "cause"
// (only for Resolved), "fix", or null when it may be there.
export function missingFor(status, incident) {
  if (status === IncidentStatus.RESOLVED && !incident.cause) {
    return "cause";
  }
  return lacksFix(status, incident) ? "fix" : null;
}

// Over without saying why it happened or what was done (the system resolves
// an outage by itself): the Developer page asks for the rest.
export const needsWriteUp = (incident) => incident.status === IncidentStatus.RESOLVED && missingFor(incident.status, incident) !== null;

export const isLaterStage = (from, to) => stage(to) > stage(from);
