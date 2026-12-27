// A server's own Terms of Service and Privacy Policy, as its admins sent
// them in for Rabble's developers to read. Until a developer has approved
// them, the AI assistant keeps personal details out of everything it's
// sent (emails, phone numbers and IP addresses are always taken out,
// whatever the server's switches say) and never pings a person or
// everyone (ai/ticketAssistant.js). Changing either link starts the review
// again.
//
// Only the two links and who sent and reviewed them are kept.

import { openDatabase } from "../storage/database.js";
import { domainOf } from "./options.js";

export const PolicyStatus = Object.freeze({ NONE: "none", PENDING: "pending", APPROVED: "approved", DECLINED: "declined" });
export const MAX_POLICY_URL = 300;
export const MAX_REVIEW_NOTE = 300;
const SNOWFLAKE = /^\d{17,20}$/;

// A link to a policy: https, an ordinary site, nothing odd in it. Null when it isn't.
export function policyUrl(value) {
  if (typeof value !== "string") {
    return null;
  }
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_POLICY_URL || /[\s<>"'`\\]/.test(text)) {
    return null;
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || domainOf(url.hostname) === null) {
    return null;
  }
  return url.href;
}

const toReview = (row) =>
  row
    ? {
        guildId: row.guild_id,
        termsUrl: row.terms_url,
        privacyUrl: row.privacy_url,
        status: row.status,
        submittedBy: row.submitted_by,
        submittedAt: row.submitted_at,
        reviewedBy: row.reviewed_by,
        reviewedAt: row.reviewed_at,
        note: row.note,
      }
    : null;

export class AiPolicyReviews {
  #statements;
  #now;

  constructor(database = ":memory:", { now = Date.now } = {}) {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#now = now;
    this.#statements = {
      get: db.prepare("SELECT * FROM ai_policy_reviews WHERE guild_id = ?"),
      save: db.prepare(`
        INSERT INTO ai_policy_reviews (guild_id, terms_url, privacy_url, status, submitted_by, submitted_at, reviewed_by, reviewed_at, note)
        VALUES (?, ?, ?, 'pending', ?, ?, NULL, NULL, '')
        ON CONFLICT (guild_id) DO UPDATE SET terms_url = excluded.terms_url, privacy_url = excluded.privacy_url, status = 'pending',
          submitted_by = excluded.submitted_by, submitted_at = excluded.submitted_at, reviewed_by = NULL, reviewed_at = NULL, note = ''
      `),
      review: db.prepare("UPDATE ai_policy_reviews SET status = ?, reviewed_by = ?, reviewed_at = ?, note = ? WHERE guild_id = ?"),
      remove: db.prepare("DELETE FROM ai_policy_reviews WHERE guild_id = ?"),
      list: db.prepare("SELECT * FROM ai_policy_reviews WHERE (:status = '' OR status = :status) ORDER BY submitted_at DESC LIMIT 200"),
      pending: db.prepare("SELECT COUNT(*) AS total FROM ai_policy_reviews WHERE status = 'pending'"),
    };
  }

  // What the server sent in, or null.
  get(guildId) {
    return toReview(this.#statements.get.get(guildId));
  }

  status(guildId) {
    return this.get(guildId)?.status ?? PolicyStatus.NONE;
  }

  // Whether a developer has read and approved this server's policies.
  approved(guildId) {
    return this.status(guildId) === PolicyStatus.APPROVED;
  }

  // Sends both links in for review. Returns the review, or null when a
  // link isn't one. The same two links, already approved, stay approved.
  submit(guildId, { termsUrl, privacyUrl }, by = null) {
    const terms = policyUrl(termsUrl);
    const privacy = policyUrl(privacyUrl);
    if (!terms || !privacy || !SNOWFLAKE.test(String(guildId))) {
      return null;
    }
    const current = this.get(guildId);
    if (current && current.termsUrl === terms && current.privacyUrl === privacy && current.status !== PolicyStatus.DECLINED) {
      return current;
    }
    this.#statements.save.run(guildId, terms, privacy, by, this.#now());
    return this.get(guildId);
  }

  // The server takes its policies back: personal details are kept out again.
  withdraw(guildId) {
    return this.#statements.remove.run(guildId).changes > 0;
  }

  // A developer's answer. Returns the review, or null when there's nothing to answer.
  review(guildId, approve, by, note = "") {
    if (!this.get(guildId)) {
      return null;
    }
    const clean = String(note ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_REVIEW_NOTE);
    this.#statements.review.run(approve ? PolicyStatus.APPROVED : PolicyStatus.DECLINED, by, this.#now(), clean, guildId);
    return this.get(guildId);
  }

  // For the developers: every review, the newest first, or only one status.
  list({ status = "" } = {}) {
    return this.#statements.list.all({ status: Object.values(PolicyStatus).includes(status) ? status : "" }).map(toReview);
  }

  pending() {
    return this.#statements.pending.get().total;
  }
}

// Stands in where there are no reviews (tests, tools): nothing is approved.
export const noPolicyReviews = Object.freeze({ get: () => null, status: () => PolicyStatus.NONE, approved: () => false, pending: () => 0, list: () => [] });
