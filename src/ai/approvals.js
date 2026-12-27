// What the AI assistant tried to use on members that no admin had approved
// yet: a site it wanted to link to, or a role it wanted to ping. The answer
// went out without it (ai/safety.js sanitizeOutput), and the request waits
// here for the server's admins, who approve or dismiss it on the dashboard's
// AI assistant page. Approving adds it to the server's `approved` settings
// (ai/options.js); dismissing keeps it from being asked again.
//
// Only the site's name or the role's id is kept, never the text of a ticket.

import { openDatabase } from "../storage/database.js";
import { domainOf } from "./options.js";

export const ApprovalKind = Object.freeze({ LINK: "link", ROLE: "role" });
const KINDS = new Set(Object.values(ApprovalKind));
// Open requests a server can have at once: more than this and new ones wait
// until some are answered.
export const MAX_OPEN_REQUESTS = 30;
// Answered and unanswered requests go after this long without being wanted again.
export const REQUEST_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const SNOWFLAKE = /^\d{17,20}$/;

const valueOf = (kind, value) => (kind === ApprovalKind.LINK ? domainOf(value) : typeof value === "string" && SNOWFLAKE.test(value) ? value : null);

const toRequest = (row) => ({ kind: row.kind, value: row.value, times: row.times, firstAt: row.first_at, lastAt: row.last_at });

export class AiApprovalStore {
  #statements;
  #now;

  constructor(database = ":memory:", { now = Date.now } = {}) {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#now = now;
    this.#statements = {
      get: db.prepare("SELECT * FROM ai_approval_requests WHERE guild_id = ? AND kind = ? AND value = ?"),
      open: db.prepare("SELECT COUNT(*) AS total FROM ai_approval_requests WHERE guild_id = ? AND dismissed_at IS NULL"),
      add: db.prepare("INSERT INTO ai_approval_requests (guild_id, kind, value, times, first_at, last_at) VALUES (?, ?, ?, 1, ?, ?)"),
      again: db.prepare("UPDATE ai_approval_requests SET times = times + 1, last_at = ? WHERE guild_id = ? AND kind = ? AND value = ?"),
      list: db.prepare("SELECT * FROM ai_approval_requests WHERE guild_id = ? AND dismissed_at IS NULL ORDER BY last_at DESC, value LIMIT ?"),
      dismiss: db.prepare("UPDATE ai_approval_requests SET dismissed_at = ? WHERE guild_id = ? AND kind = ? AND value = ? AND dismissed_at IS NULL"),
      remove: db.prepare("DELETE FROM ai_approval_requests WHERE guild_id = ? AND kind = ? AND value = ?"),
      prune: db.prepare("DELETE FROM ai_approval_requests WHERE last_at < ?"),
    };
  }

  // Notes that the assistant wanted to use `value`. Returns true when this
  // made a new request for the admins. A dismissed one stays dismissed.
  want(guildId, kind, value) {
    const clean = KINDS.has(kind) ? valueOf(kind, value) : null;
    if (!clean || !SNOWFLAKE.test(String(guildId))) {
      return false;
    }
    const at = this.#now();
    if (this.#statements.get.get(guildId, kind, clean)) {
      this.#statements.again.run(at, guildId, kind, clean);
      return false;
    }
    if (this.#statements.open.get(guildId).total >= MAX_OPEN_REQUESTS) {
      return false;
    }
    this.#statements.add.run(guildId, kind, clean, at, at);
    return true;
  }

  // The requests waiting for an admin, the latest first.
  list(guildId) {
    this.#statements.prune.run(this.#now() - REQUEST_RETENTION_MS);
    return this.#statements.list.all(guildId, MAX_OPEN_REQUESTS).map(toRequest);
  }

  // An admin said no: it isn't asked again. True when there was such a request.
  dismiss(guildId, kind, value) {
    const clean = KINDS.has(kind) ? valueOf(kind, value) : null;
    return clean ? this.#statements.dismiss.run(this.#now(), guildId, kind, clean).changes > 0 : false;
  }

  // The request is answered (approved, and now in the server's settings).
  // True when there was one.
  settle(guildId, kind, value) {
    const clean = KINDS.has(kind) ? valueOf(kind, value) : null;
    return clean ? this.#statements.remove.run(guildId, kind, clean).changes > 0 : false;
  }
}

// Stands in where nothing is recorded (tests, tools).
export const noApprovals = Object.freeze({ want: () => false, list: () => [], dismiss: () => false, settle: () => false });
