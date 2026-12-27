// Staff application forms and the applications sent in (data/bot.db, tables
// application_forms and applications). See applications.js.

import { inTransaction, openDatabase } from "../storage/database.js";
import { ApplicationStatus } from "./applications.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// Decided applications are deleted after this long; pending ones stay.
export const KEEP_DECIDED_DAYS = 180;

const json = (text, fallback) => {
  try {
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
};

const toForm = (row) =>
  row
    ? {
        guildId: row.guild_id,
        id: Number(row.id),
        name: row.name,
        description: row.description,
        questions: json(row.questions, []),
        reviewChannelId: row.review_channel_id ?? null,
        reviewerRoleIds: json(row.reviewer_role_ids, []),
        acceptRoleId: row.accept_role_id ?? null,
        open: Number(row.open) === 1,
        cooldownDays: Number(row.cooldown_days),
        panelChannelId: row.panel_channel_id ?? null,
        panelMessageId: row.panel_message_id ?? null,
        updatedAt: Number(row.updated_at),
      }
    : undefined;

const toApplication = (row) =>
  row
    ? {
        id: Number(row.id),
        guildId: row.guild_id,
        formId: Number(row.form_id),
        formName: row.form_name,
        userId: row.user_id,
        userTag: row.user_tag ?? null,
        answers: json(row.answers, []),
        status: row.status,
        votes: json(row.votes, {}),
        decidedBy: row.decided_by ?? null,
        decidedAt: row.decided_at === null ? null : Number(row.decided_at),
        reason: row.reason ?? null,
        reviewChannelId: row.review_channel_id ?? null,
        reviewMessageId: row.review_message_id ?? null,
        createdAt: Number(row.created_at),
      }
    : undefined;

export class ApplicationStore {
  #db;
  #statements;

  constructor(database = ":memory:") {
    const db = typeof database === "string" ? openDatabase(database) : database;
    this.#db = db;
    this.#statements = {
      forms: db.prepare("SELECT * FROM application_forms WHERE guild_id = ? ORDER BY id"),
      form: db.prepare("SELECT * FROM application_forms WHERE guild_id = ? AND id = ?"),
      nextFormId: db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS next FROM application_forms WHERE guild_id = ?"),
      saveForm: db.prepare(`
        INSERT INTO application_forms (guild_id, id, name, description, questions, review_channel_id, reviewer_role_ids, accept_role_id, open, cooldown_days, created_by, updated_at)
        VALUES (:guildId, :id, :name, :description, :questions, :reviewChannelId, :reviewerRoleIds, :acceptRoleId, :open, :cooldownDays, :createdBy, :updatedAt)
        ON CONFLICT (guild_id, id) DO UPDATE SET
          name = excluded.name, description = excluded.description, questions = excluded.questions, review_channel_id = excluded.review_channel_id,
          reviewer_role_ids = excluded.reviewer_role_ids, accept_role_id = excluded.accept_role_id, open = excluded.open,
          cooldown_days = excluded.cooldown_days, updated_at = excluded.updated_at`),
      setPanel: db.prepare("UPDATE application_forms SET panel_channel_id = ?, panel_message_id = ? WHERE guild_id = ? AND id = ?"),
      deleteForm: db.prepare("DELETE FROM application_forms WHERE guild_id = ? AND id = ? RETURNING *"),
      add: db.prepare(`
        INSERT INTO applications (guild_id, form_id, form_name, user_id, user_tag, answers, created_at)
        VALUES (:guildId, :formId, :formName, :userId, :userTag, :answers, :createdAt) RETURNING *`),
      get: db.prepare("SELECT * FROM applications WHERE id = ?"),
      latest: db.prepare("SELECT * FROM applications WHERE guild_id = ? AND form_id = ? AND user_id = ? ORDER BY created_at DESC, id DESC LIMIT 1"),
      posted: db.prepare("UPDATE applications SET review_channel_id = ?, review_message_id = ? WHERE id = ?"),
      setVotes: db.prepare("UPDATE applications SET votes = ? WHERE id = ? AND status = 'pending'"),
      decide: db.prepare("UPDATE applications SET status = ?, decided_by = ?, decided_at = ?, reason = ? WHERE id = ? AND status = 'pending' RETURNING *"),
      remove: db.prepare("DELETE FROM applications WHERE id = ? AND guild_id = ? RETURNING *"),
      list: db.prepare("SELECT * FROM applications WHERE guild_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"),
      listStatus: db.prepare("SELECT * FROM applications WHERE guild_id = ? AND status = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?"),
      counts: db.prepare("SELECT status, COUNT(*) AS total FROM applications WHERE guild_id = ? GROUP BY status"),
      prune: db.prepare("DELETE FROM applications WHERE status != 'pending' AND decided_at < ?"),
    };
  }

  forms(guildId) {
    return this.#statements.forms.all(guildId).map(toForm);
  }

  form(guildId, id) {
    return toForm(this.#statements.form.get(guildId, id));
  }

  // Saves a checked form (applications.js checkFormInput). `id` null makes a new one.
  saveForm(guildId, id, form, { createdBy = null, now = Date.now() } = {}) {
    return inTransaction(this.#db, () => {
      const formId = id ?? Number(this.#statements.nextFormId.get(guildId).next);
      this.#statements.saveForm.run({
        guildId,
        id: formId,
        name: form.name,
        description: form.description,
        questions: JSON.stringify(form.questions),
        reviewChannelId: form.reviewChannelId,
        reviewerRoleIds: JSON.stringify(form.reviewerRoleIds),
        acceptRoleId: form.acceptRoleId,
        open: form.open ? 1 : 0,
        cooldownDays: form.cooldownDays,
        createdBy,
        updatedAt: now,
      });
      return this.form(guildId, formId);
    });
  }

  setPanel(guildId, id, channelId, messageId) {
    this.#statements.setPanel.run(channelId, messageId, guildId, id);
  }

  // The deleted form, or undefined. Applications already sent in stay.
  deleteForm(guildId, id) {
    return toForm(this.#statements.deleteForm.get(guildId, id));
  }

  add({ guildId, formId, formName, userId, userTag = null, answers, createdAt = Date.now() }) {
    return toApplication(this.#statements.add.get({ guildId, formId, formName, userId, userTag, answers: JSON.stringify(answers), createdAt }));
  }

  get(id) {
    return toApplication(this.#statements.get.get(id));
  }

  // The member's newest application to a form, or undefined.
  latest(guildId, formId, userId) {
    return toApplication(this.#statements.latest.get(guildId, formId, userId));
  }

  posted(id, channelId, messageId) {
    this.#statements.posted.run(channelId, messageId, id);
  }

  // A reviewer's vote: the same vote again takes it back. Returns the
  // application, or undefined when it is gone or already decided.
  vote(id, userId, vote) {
    return inTransaction(this.#db, () => {
      const application = this.get(id);
      if (!application || application.status !== ApplicationStatus.PENDING) {
        return undefined;
      }
      const votes = { ...application.votes };
      if (votes[userId] === vote) {
        delete votes[userId];
      } else {
        votes[userId] = vote;
      }
      this.#statements.setVotes.run(JSON.stringify(votes), id);
      return { ...application, votes };
    });
  }

  // Accepts or denies. Only the first decision counts: undefined when it was
  // already decided (two reviewers pressing at once).
  decide(id, { status, decidedBy, reason = null, now = Date.now() }) {
    return toApplication(this.#statements.decide.get(status, decidedBy, now, reason, id));
  }

  remove(guildId, id) {
    return toApplication(this.#statements.remove.get(id, guildId));
  }

  list(guildId, { status = null, limit = 25, offset = 0 } = {}) {
    const rows = status ? this.#statements.listStatus.all(guildId, status, limit, offset) : this.#statements.list.all(guildId, limit, offset);
    return rows.map(toApplication);
  }

  // { pending, accepted, denied }
  counts(guildId) {
    const totals = { pending: 0, accepted: 0, denied: 0 };
    for (const row of this.#statements.counts.all(guildId)) {
      totals[row.status] = Number(row.total);
    }
    return totals;
  }

  // Deletes decided applications older than KEEP_DECIDED_DAYS.
  prune(now = Date.now()) {
    return Number(this.#statements.prune.run(now - KEEP_DECIDED_DAYS * DAY_MS).changes);
  }
}
