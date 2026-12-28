// Staff applications in Discord.
//
//   /apply [form]     opens an application form (also the Apply button on a
//                     panel posted from the dashboard)
//
// The filled form is posted in the form's review channel, where reviewers
// vote 👍 or 👎 and accept or deny. The applicant is told the outcome by DM,
// and an accepted one gets the form's role. Forms are made on the dashboard's
// Applications page. See applications/applications.js.

import { InteractionContextType, LabelBuilder, MessageFlags, ModalBuilder, PermissionFlagsBits, RESTJSONErrorCodes, SlashCommandBuilder, TextInputBuilder, TextInputStyle } from "discord.js";
import {
  ApplicationStatus,
  denyFormId,
  formId as filledFormId,
  MAX_ANSWER_LENGTH,
  MAX_REASON_LENGTH,
  MAX_SHORT_ANSWER_LENGTH,
  parseId,
  PREFIX,
  reviewMessage,
} from "../applications/applications.js";
import { pickLanguage, translate } from "../i18n/i18n.js";
import { result, Status } from "../logs/actionLog.js";
import { messageEmbed, MessageColor } from "../messages/embeds.js";
import { replyText } from "../messages/replies.js";
import { isModeratorRole } from "../permissions/moderatorPermissions.js";
import { sendDm } from "../utils/dms.js";
import { addRoles } from "../utils/memberRoles.js";
import { withDescription } from "./moderation.js";

const COMMAND_NAME = "apply";
const DAY_MS = 24 * 60 * 60 * 1000;
// An application saved but not yet posted for review is given this long (the
// post is under way) before it counts as lost.
const UNPOSTED_GRACE_MS = 5 * 60 * 1000;
const REASON_INPUT = "reason";
const answerInput = (index) => `q${index}`;

export function buildApplyCommandData() {
  const command = new SlashCommandBuilder().setName(COMMAND_NAME).setContexts(InteractionContextType.Guild);
  return withDescription(command, "applyCommandDescription")
    .addIntegerOption((option) => withDescription(option.setName("form"), "applyFormOptionDescription").setAutocomplete(true))
    .toJSON();
}

// The form a member fills in.
export function buildApplicationForm(form) {
  const modal = new ModalBuilder().setCustomId(filledFormId(form.id)).setTitle(form.name.slice(0, 45));
  form.questions.forEach((question, index) => {
    const input = new TextInputBuilder()
      .setCustomId(answerInput(index))
      .setStyle(question.long ? TextInputStyle.Paragraph : TextInputStyle.Short)
      .setRequired(question.required)
      .setMaxLength(question.long ? MAX_ANSWER_LENGTH : MAX_SHORT_ANSWER_LENGTH);
    modal.addLabelComponents(new LabelBuilder().setLabel(question.label.slice(0, 45)).setTextInputComponent(input));
  });
  return modal;
}

// Options: store (applications/applicationStore.js), forcedLanguage, logger,
//   dm (sends a DM; utils/dms.js sendDm), now
export function createApplyCommand({ store, forcedLanguage, logger, dm = sendDm, now = Date.now }) {
  const helpers = (interaction) => {
    const language = pickLanguage(interaction.locale, forcedLanguage);
    const text = (key, values) => translate(language, key, values);
    const answer = async (status, key, values = {}) => {
      const payload = { content: replyText(status, key, text(key, values)), allowedMentions: { parse: [] } };
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ ...payload, flags: MessageFlags.Ephemeral });
      } else {
        await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
      }
      return result(status, key, values);
    };
    return { language, text, answer };
  };
  // What the server reads: its own language, not the reviewer's.
  const serverText = (guild) => {
    const language = pickLanguage(guild?.preferredLocale, forcedLanguage);
    return (key, values) => translate(language, key, values);
  };

  // Whether a waiting application can no longer be decided: its review message
  // (or that message's channel) was deleted, or it was never posted. Anything
  // unclear, like Discord not answering, counts as still there.
  async function reviewLost(guild, application) {
    if (!application.reviewMessageId) {
      return now() - application.createdAt > UNPOSTED_GRACE_MS;
    }
    const channel = guild?.channels?.cache?.get(application.reviewChannelId);
    if (!channel) {
      return true;
    }
    if (typeof channel.messages?.fetch !== "function") {
      return false;
    }
    try {
      await channel.messages.fetch(application.reviewMessageId);
      return false;
    } catch (error) {
      return error?.code === RESTJSONErrorCodes.UnknownMessage;
    }
  }

  // Why this member can't apply to the form right now ({ key, values }), or undefined.
  async function refusal(form, userId, guild) {
    if (!form.open) {
      return { key: "applyClosed", values: { form: form.name } };
    }
    let last = store.latest(form.guildId, form.id, userId);
    // Nobody can press its buttons any more, so it would block them for good.
    if (last?.status === ApplicationStatus.PENDING && (await reviewLost(guild, last))) {
      store.remove(form.guildId, last.id);
      logger?.info?.("Removed a waiting application whose review message is gone", { guildId: form.guildId, application: last.id });
      last = store.latest(form.guildId, form.id, userId);
    }
    if (last?.status === ApplicationStatus.PENDING) {
      return { key: "applyPending", values: { form: form.name } };
    }
    if (last?.status === ApplicationStatus.ACCEPTED) {
      return { key: "applyAlreadyAccepted", values: { form: form.name } };
    }
    if (last?.status === ApplicationStatus.DENIED && form.cooldownDays > 0) {
      const until = (last.decidedAt ?? last.createdAt) + form.cooldownDays * DAY_MS;
      if (until > now()) {
        return { key: "applyWait", values: { time: `<t:${Math.floor(until / 1000)}:R>` } };
      }
    }
    return undefined;
  }

  async function openForm(interaction, form) {
    const { answer } = helpers(interaction);
    if (!form) {
      return answer(Status.REFUSED, "applyNoForm");
    }
    const refused = await refusal(form, interaction.user.id, interaction.guild);
    if (refused) {
      return answer(Status.REFUSED, refused.key, refused.values);
    }
    await interaction.showModal(buildApplicationForm(form));
    return undefined;
  }

  async function execute(interaction) {
    const { answer } = helpers(interaction);
    if (!interaction.inCachedGuild()) {
      return answer(Status.REFUSED, "guildOnly");
    }
    const open = store.forms(interaction.guildId).filter((form) => form.open);
    const picked = interaction.options.getInteger("form");
    if (picked === null && open.length !== 1) {
      return answer(Status.REFUSED, open.length === 0 ? "applyNoneOpen" : "applyPickForm");
    }
    return openForm(interaction, picked === null ? open[0] : store.form(interaction.guildId, picked));
  }

  async function autocomplete(interaction) {
    const typed = String(interaction.options.getFocused() ?? "").toLowerCase();
    const choices = store
      .forms(interaction.guildId)
      .filter((form) => form.open && (!typed || form.name.toLowerCase().includes(typed)))
      .slice(0, 25)
      .map((form) => ({ name: form.name.slice(0, 100), value: form.id }));
    await interaction.respond(choices);
  }

  // The filled form: save it and post it for review.
  async function submitted(interaction, id) {
    const { answer } = helpers(interaction);
    const form = store.form(interaction.guildId, id);
    if (!form) {
      return answer(Status.REFUSED, "applyNoForm");
    }
    // Checked again: the form may have closed, or they applied in another window.
    const refused = await refusal(form, interaction.user.id, interaction.guild);
    if (refused) {
      return answer(Status.REFUSED, refused.key, refused.values);
    }
    const channel = form.reviewChannelId ? interaction.guild.channels.cache.get(form.reviewChannelId) : null;
    const me = interaction.guild.members.me;
    if (!channel?.isTextBased?.() || !me || !channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
      logger?.warn?.("An application form has no review channel the bot can post in", { guildId: interaction.guildId, form: form.id });
      return answer(Status.FAILED, "applyNoReviewChannel");
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const answers = form.questions.map((question, index) => ({
      label: question.label,
      value: String(interaction.fields.getTextInputValue(answerInput(index)) ?? "").trim().slice(0, MAX_ANSWER_LENGTH),
    }));
    const application = store.add({ guildId: interaction.guildId, formId: form.id, formName: form.name, userId: interaction.user.id, userTag: interaction.user.username, answers, createdAt: now() });
    try {
      const posted = await channel.send({ ...reviewMessage(application, serverText(interaction.guild)), allowedMentions: { parse: [] } });
      store.posted(application.id, channel.id, posted.id);
    } catch (error) {
      // Nobody could review it: better gone than stuck as "pending" for good.
      store.remove(interaction.guildId, application.id);
      logger?.warn?.("Couldn't post an application for review", { guildId: interaction.guildId, form: form.id, error });
      return answer(Status.FAILED, "applyNoReviewChannel");
    }
    await interaction.editReply({ content: replyText(Status.SUCCESS, "applySent", translate(pickLanguage(interaction.locale, forcedLanguage), "applySent", { form: form.name })), allowedMentions: { parse: [] } });
    return result(Status.SUCCESS, "applySent", { form: form.name });
  }

  // Reviewers: Manage Server, or one of the form's reviewer roles. A form that
  // was deleted leaves its applications to Manage Server.
  function canReview(interaction, application) {
    if (interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      return true;
    }
    const form = store.form(application.guildId, application.formId);
    return Boolean(form) && form.reviewerRoleIds.some((roleId) => interaction.member?.roles?.cache?.has(roleId));
  }

  // The application a button belongs to when this person may review it
  // ({ application }), or the refusal they were given ({ refused }).
  async function reviewable(interaction, id) {
    const { answer } = helpers(interaction);
    const application = store.get(id);
    if (!interaction.inCachedGuild() || !application || application.guildId !== interaction.guildId) {
      return { refused: await answer(Status.REFUSED, "applyGone") };
    }
    if (!canReview(interaction, application)) {
      return { refused: await answer(Status.REFUSED, "applyNotReviewer") };
    }
    // Nobody reviews their own application.
    if (application.userId === interaction.user.id) {
      return { refused: await answer(Status.REFUSED, "applyOwn") };
    }
    return { application };
  }

  async function voted(interaction, id, vote) {
    const { answer } = helpers(interaction);
    const { application, refused } = await reviewable(interaction, id);
    if (refused) {
      return refused;
    }
    const updated = store.vote(id, interaction.user.id, vote);
    if (!updated) {
      return answer(Status.REFUSED, "applyAlreadyDecided");
    }
    await interaction.update({ ...reviewMessage(updated, serverText(interaction.guild)), allowedMentions: { parse: [] } });
    return undefined;
  }

  // Tells the applicant by DM. Closed DMs are nobody's fault: the review message says so.
  async function tellApplicant(interaction, application, form) {
    const accepted = application.status === ApplicationStatus.ACCEPTED;
    const user = await interaction.client.users.fetch(application.userId).catch(() => null);
    if (!user) {
      return false;
    }
    const text = (key, values) => translate(pickLanguage(interaction.guild.preferredLocale, forcedLanguage), key, values);
    const embed = messageEmbed({
      color: accepted ? MessageColor.success : MessageColor.danger,
      title: text(accepted ? "applyDmAcceptedTitle" : "applyDmDeniedTitle"),
      description: [
        text(accepted ? "applyDmAccepted" : "applyDmDenied", { form: application.formName, server: interaction.guild.name }),
        application.reason ? text("applyReasonLine", { reason: application.reason }) : null,
        !accepted && form?.open && form.cooldownDays > 0 ? text("applyDmAgain", { days: form.cooldownDays }) : null,
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
    try {
      await dm(user, { embeds: [embed] });
      return true;
    } catch {
      return false;
    }
  }

  // The form's role for an accepted member. Returns "given", "none" (no role
  // set), "left" (they left the server) or "failed".
  async function giveRole(interaction, application, form) {
    if (!form?.acceptRoleId) {
      return "none";
    }
    const member = await interaction.guild.members.fetch(application.userId).catch(() => null);
    if (!member) {
      return "left";
    }
    const role = interaction.guild.roles.cache.get(form.acceptRoleId);
    // A role that has since been given staff permissions is never handed out by a button.
    if (!role?.editable || role.managed || isModeratorRole(role)) {
      return "failed";
    }
    try {
      await addRoles(member, [role.id], `Application #${application.id} accepted by ${interaction.user.username}`);
      return "given";
    } catch (error) {
      logger?.warn?.("Couldn't give an accepted applicant their role", { guildId: interaction.guildId, application: application.id, error });
      return "failed";
    }
  }

  async function decide(interaction, application, status, reason) {
    const { answer, text } = helpers(interaction);
    const decided = store.decide(application.id, { status, decidedBy: interaction.user.id, reason, now: now() });
    if (!decided) {
      return answer(Status.REFUSED, "applyAlreadyDecided");
    }
    await interaction.update({ ...reviewMessage(decided, serverText(interaction.guild)), allowedMentions: { parse: [] } });
    const form = store.form(decided.guildId, decided.formId);
    const role = status === ApplicationStatus.ACCEPTED ? await giveRole(interaction, decided, form) : "none";
    const told = await tellApplicant(interaction, decided, form);
    const lines = [
      text(status === ApplicationStatus.ACCEPTED ? "applyAcceptedDone" : "applyDeniedDone", { user: `<@${decided.userId}>` }),
      role === "given" ? text("applyRoleGiven", { role: `<@&${form.acceptRoleId}>` }) : null,
      role === "failed" ? text("applyRoleFailed", { role: `<@&${form.acceptRoleId}>` }) : null,
      role === "left" ? text("applyRoleLeft") : null,
      told ? null : text("applyDmClosed"),
    ].filter(Boolean);
    const key = status === ApplicationStatus.ACCEPTED ? "applyAcceptedDone" : "applyDeniedDone";
    await interaction.followUp({ content: replyText(Status.SUCCESS, key, lines.join("\n")), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    return result(Status.SUCCESS, key, { user: decided.userId, application: decided.id });
  }

  async function pressedDecision(interaction, id, decision) {
    const { answer, text } = helpers(interaction);
    const { application, refused } = await reviewable(interaction, id);
    if (refused) {
      return refused;
    }
    if (application.status !== ApplicationStatus.PENDING) {
      return answer(Status.REFUSED, "applyAlreadyDecided");
    }
    if (decision === "accept") {
      return decide(interaction, application, ApplicationStatus.ACCEPTED, null);
    }
    const input = new TextInputBuilder().setCustomId(REASON_INPUT).setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(MAX_REASON_LENGTH);
    await interaction.showModal(
      new ModalBuilder()
        .setCustomId(denyFormId(id))
        .setTitle(text("applyDenyFormTitle").slice(0, 45))
        .addLabelComponents(new LabelBuilder().setLabel(text("applyDenyFormLabel").slice(0, 45)).setTextInputComponent(input)),
    );
    return undefined;
  }

  async function denied(interaction, id) {
    const { application, refused } = await reviewable(interaction, id);
    if (refused) {
      return refused;
    }
    const reason = String(interaction.fields.getTextInputValue(REASON_INPUT) ?? "").trim().slice(0, MAX_REASON_LENGTH) || null;
    return decide(interaction, application, ApplicationStatus.DENIED, reason);
  }

  async function handle(interaction) {
    const parsed = parseId(interaction.customId);
    const { answer } = helpers(interaction);
    if (!parsed || !interaction.inCachedGuild()) {
      return answer(Status.REFUSED, "unexpected");
    }
    switch (parsed.action) {
      case "open":
        return openForm(interaction, store.form(interaction.guildId, parsed.id));
      case "form":
        return submitted(interaction, parsed.id);
      case "v":
        return voted(interaction, parsed.id, parsed.extra);
      case "d":
        return pressedDecision(interaction, parsed.id, parsed.extra);
      default:
        return denied(interaction, parsed.id);
    }
  }

  return {
    name: COMMAND_NAME,
    data: buildApplyCommandData(),
    execute,
    autocomplete,
    componentPrefixes: { [PREFIX]: { label: "Application button or form", handle } },
  };
}
