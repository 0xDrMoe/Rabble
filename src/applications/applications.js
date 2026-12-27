// Staff applications: a member fills in a short form, the answers land in a
// review channel, reviewers vote, and one of them accepts or denies. An
// accepted member can be given a role. See commands/apply.js for the Discord
// side and dashboard/routes/applications.js for the forms' editor.
//
// This file is the shared rules: what a form may look like, who may review,
// and the review message.

import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { ceilingFor } from "../dashboard/public/planLimits.js";
import { messageEmbed, MessageColor } from "../messages/embeds.js";

// The most any plan allows; a server's own limit is limitOf(guildId, "applicationForms").
export const MAX_FORMS = ceilingFor("applicationForms");
// Discord shows at most 5 questions in one form.
export const MAX_QUESTIONS = 5;
export const MAX_NAME_LENGTH = 45;
export const MAX_DESCRIPTION_LENGTH = 500;
export const MAX_QUESTION_LENGTH = 45; // a form field's label
export const MAX_ANSWER_LENGTH = 1000; // an embed field's value is 1024
export const MAX_SHORT_ANSWER_LENGTH = 200;
export const MAX_REVIEWER_ROLES = 5;
export const MAX_COOLDOWN_DAYS = 365;
export const DEFAULT_COOLDOWN_DAYS = 14;
export const MAX_REASON_LENGTH = 500;

export const ApplicationStatus = Object.freeze({ PENDING: "pending", ACCEPTED: "accepted", DENIED: "denied" });
export const Vote = Object.freeze({ UP: "up", DOWN: "down" });

// Custom IDs. `ap:open:<form>` opens the form, `ap:form:<form>` is the filled
// form, `ap:v:<application>:<up|down>` a vote, `ap:d:<application>:<accept|deny>`
// a decision and `ap:deny:<application>` the deny reason form.
export const PREFIX = "ap:";
export const openId = (formId) => `${PREFIX}open:${formId}`;
export const formId = (id) => `${PREFIX}form:${id}`;
export const voteId = (applicationId, vote) => `${PREFIX}v:${applicationId}:${vote}`;
export const decideId = (applicationId, decision) => `${PREFIX}d:${applicationId}:${decision}`;
export const denyFormId = (applicationId) => `${PREFIX}deny:${applicationId}`;

// { action: "open" | "form" | "v" | "d" | "deny", id, extra } or undefined.
export function parseId(customId) {
  const match = /^ap:(open|form|v|d|deny):(\d{1,12})(?::(up|down|accept|deny))?$/.exec(String(customId));
  if (!match) {
    return undefined;
  }
  const needsExtra = match[1] === "v" || match[1] === "d";
  if (needsExtra !== Boolean(match[3])) {
    return undefined;
  }
  return { action: match[1], id: Number(match[2]), extra: match[3] ?? null };
}

const isId = (value) => typeof value === "string" && /^\d{17,20}$/.test(value);

export class InvalidForm extends Error {}

const FORM_FIELDS = ["name", "description", "questions", "reviewChannelId", "reviewerRoleIds", "acceptRoleId", "open", "cooldownDays"];

// Checks a form sent by the dashboard. Returns the cleaned form or throws
// InvalidForm with a message for the person. `isChannel(id)`: a channel the
// review can be posted in; `isRole(id)`: a role of the server; `roleProblem(id)`:
// why the accept role can't be given (text), or undefined.
export function checkFormInput(body, { isChannel, isRole, roleProblem }) {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((key) => !FORM_FIELDS.includes(key))) {
    throw new InvalidForm("That isn't an application form.");
  }
  const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
  if (!name || name.length > MAX_NAME_LENGTH) {
    throw new InvalidForm(`The name is 1 to ${MAX_NAME_LENGTH} characters.`);
  }
  const description = typeof body.description === "string" ? body.description.replace(/\r\n?/g, "\n").trim() : "";
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    throw new InvalidForm(`The description is at most ${MAX_DESCRIPTION_LENGTH} characters.`);
  }
  if (!Array.isArray(body.questions) || body.questions.length < 1 || body.questions.length > MAX_QUESTIONS) {
    throw new InvalidForm(`A form has 1 to ${MAX_QUESTIONS} questions.`);
  }
  const questions = body.questions.map((question) => {
    const label = typeof question?.label === "string" ? question.label.replace(/\s+/g, " ").trim() : "";
    if (!label || label.length > MAX_QUESTION_LENGTH) {
      throw new InvalidForm(`Each question is 1 to ${MAX_QUESTION_LENGTH} characters.`);
    }
    return { label, long: question.long !== false, required: question.required !== false };
  });
  if (new Set(questions.map((question) => question.label.toLowerCase())).size !== questions.length) {
    throw new InvalidForm("Two questions are the same.");
  }
  if (!isId(body.reviewChannelId) || !isChannel(body.reviewChannelId)) {
    throw new InvalidForm("Pick a text channel where applications are reviewed.");
  }
  const reviewerRoleIds = Array.isArray(body.reviewerRoleIds) ? [...new Set(body.reviewerRoleIds)] : [];
  if (reviewerRoleIds.length > MAX_REVIEWER_ROLES || !reviewerRoleIds.every((id) => isId(id) && isRole(id))) {
    throw new InvalidForm(`Pick up to ${MAX_REVIEWER_ROLES} reviewer roles from this server.`);
  }
  const acceptRoleId = body.acceptRoleId ?? null;
  if (acceptRoleId !== null) {
    if (!isId(acceptRoleId) || !isRole(acceptRoleId)) {
      throw new InvalidForm("The role given on approval no longer exists.");
    }
    const problem = roleProblem(acceptRoleId);
    if (problem) {
      throw new InvalidForm(problem);
    }
  }
  const cooldownDays = body.cooldownDays ?? DEFAULT_COOLDOWN_DAYS;
  if (!Number.isInteger(cooldownDays) || cooldownDays < 0 || cooldownDays > MAX_COOLDOWN_DAYS) {
    throw new InvalidForm(`The wait before applying again is 0 to ${MAX_COOLDOWN_DAYS} days.`);
  }
  return { name, description, questions, reviewChannelId: body.reviewChannelId, reviewerRoleIds, acceptRoleId, open: body.open !== false, cooldownDays };
}

// { up, down } from an application's votes ({ userId: "up" | "down" }).
export function voteCounts(votes) {
  const all = Object.values(votes ?? {});
  return { up: all.filter((vote) => vote === Vote.UP).length, down: all.filter((vote) => vote === Vote.DOWN).length };
}

const STATUS_COLOR = { pending: MessageColor.pending, accepted: MessageColor.success, denied: MessageColor.danger };

// The review message for an application. `text(key, values)` translates.
// Mentions in it never ping (the caller sends it with no allowed mentions).
export function reviewMessage(application, text) {
  const { up, down } = voteCounts(application.votes);
  const decided = application.status !== ApplicationStatus.PENDING;
  const fields = application.answers.map((answer) => ({ name: answer.label, value: answer.value ? answer.value.slice(0, MAX_ANSWER_LENGTH) : text("applyNoAnswer") }));
  if (decided) {
    fields.push({
      name: text(`applyStatus_${application.status}`),
      value: [text("applyDecidedBy", { user: `<@${application.decidedBy}>`, time: `<t:${Math.floor(application.decidedAt / 1000)}:f>` }), application.reason ? text("applyReasonLine", { reason: application.reason }) : null].filter(Boolean).join("\n"),
    });
  }
  const embed = messageEmbed({
    color: STATUS_COLOR[application.status],
    title: text("applyReviewTitle", { form: application.formName, number: application.id }),
    description: text("applyReviewFrom", { user: `<@${application.userId}>`, tag: application.userTag ?? application.userId }),
    fields,
    footer: [text("applyVotesFooter", { up, down })],
    timestamp: application.createdAt,
  });
  if (decided) {
    return { embeds: [embed], components: [] };
  }
  const button = (customId, label, style, emoji) => {
    const made = new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
    return emoji ? made.setEmoji(emoji) : made;
  };
  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(
        button(voteId(application.id, Vote.UP), String(up), ButtonStyle.Secondary, "👍"),
        button(voteId(application.id, Vote.DOWN), String(down), ButtonStyle.Secondary, "👎"),
        button(decideId(application.id, "accept"), text("applyAccept"), ButtonStyle.Success),
        button(decideId(application.id, "deny"), text("applyDeny"), ButtonStyle.Danger),
      ),
    ],
  };
}

// The message with the Apply button, posted in a channel from the dashboard.
export function panelMessage(form, text) {
  return {
    embeds: [messageEmbed({ color: MessageColor.info, title: form.name, description: form.description || text("applyPanelDefault") })],
    components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(openId(form.id)).setLabel(text("applyButton")).setStyle(ButtonStyle.Primary).setEmoji("📝"))],
  };
}
