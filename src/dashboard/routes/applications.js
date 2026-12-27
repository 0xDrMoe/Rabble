// The dashboard's Applications routes: the forms members fill in with /apply
// (applications/), where their Apply button is posted, and the list of what
// came in. Accepting and denying happens in Discord, on the review message.
//
// Registered by buildDashboard (../app.js).

import { ApplicationStatus, checkFormInput, DEFAULT_COOLDOWN_DAYS, InvalidForm, MAX_COOLDOWN_DAYS, MAX_DESCRIPTION_LENGTH, MAX_NAME_LENGTH, MAX_QUESTION_LENGTH, MAX_QUESTIONS, MAX_REVIEWER_ROLES, panelMessage, voteCounts } from "../../applications/applications.js";
import { apiRoleProblem } from "../../community/rolePanels.js";
import { pickLanguage, translate } from "../../i18n/i18n.js";
import { limitOf, limitPlanOf } from "../../plans/plans.js";
import { apiMessage, planLimitMessage } from "../apiMessages.js";

const PAGE_SIZE = 25;
const STATUSES = Object.values(ApplicationStatus);

// Options: discord, applications (ApplicationStore), config, and from
// buildDashboard requireGuild, logAction, POSTABLE and discordRefused.
export function registerApplicationRoutes(app, { discord, applications, config, requireGuild, logAction, POSTABLE, discordRefused }) {
  const formJson = ({ guildId, ...form }) => form;
  const applicationJson = (application) => ({
    id: application.id,
    formId: application.formId,
    formName: application.formName,
    userId: application.userId,
    userTag: application.userTag,
    answers: application.answers,
    status: application.status,
    votes: voteCounts(application.votes),
    decidedBy: application.decidedBy,
    decidedAt: application.decidedAt,
    reason: application.reason,
    createdAt: application.createdAt,
  });

  // What a form is checked against: the server's channels and roles, and how
  // high the bot and the person saving stand.
  async function context(guildId, session) {
    const [guild, channels, botMember, member] = await Promise.all([
      discord.guild(guildId),
      discord.channels(guildId),
      discord.botMember(guildId).catch(() => null),
      discord.member(guildId, session.userId).catch(() => null),
    ]);
    const highest = (roleIds) => Math.max(0, ...guild.roles.filter((role) => roleIds?.includes(role.id)).map((role) => role.position));
    return {
      guild,
      guildId,
      channelIds: new Set(channels.filter((channel) => POSTABLE.has(channel.type)).map((channel) => channel.id)),
      botTop: highest(botMember?.roles),
      adminTop: highest(member?.roles),
      isOwner: guild.owner_id === session.userId,
    };
  }

  const formIdOf = (request) => (/^\d{1,9}$/.test(request.params.formId) ? Number(request.params.formId) : null);

  app.get("/api/guilds/:id/applications", async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const { guildId } = access;
    const status = STATUSES.includes(request.query?.status) ? request.query.status : null;
    const page = Math.min(1000, Math.max(1, Number.parseInt(request.query?.page, 10) || 1));
    // One more than a page, to know whether there's a next one.
    const rows = applications.list(guildId, { status, limit: PAGE_SIZE + 1, offset: (page - 1) * PAGE_SIZE });
    return {
      forms: applications.forms(guildId).map(formJson),
      applications: rows.slice(0, PAGE_SIZE).map(applicationJson),
      more: rows.length > PAGE_SIZE,
      page,
      counts: applications.counts(guildId),
      limits: {
        forms: limitOf(guildId, "applicationForms"),
        questions: MAX_QUESTIONS,
        name: MAX_NAME_LENGTH,
        description: MAX_DESCRIPTION_LENGTH,
        question: MAX_QUESTION_LENGTH,
        reviewerRoles: MAX_REVIEWER_ROLES,
        cooldownDays: MAX_COOLDOWN_DAYS,
        defaultCooldownDays: DEFAULT_COOLDOWN_DAYS,
      },
    };
  });

  async function saveForm(request, reply, formId) {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const { guildId, session } = access;
    const current = formId === null ? undefined : applications.form(guildId, formId);
    if (formId !== null && !current) {
      return reply.code(404).send({ error: "not-found", ...apiMessage("applicationFormGone") });
    }
    if (!current && applications.forms(guildId).length >= limitOf(guildId, "applicationForms")) {
      return reply.code(409).send({ error: "forms-full", ...planLimitMessage(limitPlanOf(guildId), "applicationForms") });
    }
    const checks = await context(guildId, session);
    const role = (id) => checks.guild.roles.find((entry) => entry.id === id);
    let form;
    try {
      form = checkFormInput(request.body, {
        isChannel: (id) => checks.channelIds.has(id),
        isRole: (id) => id !== guildId && Boolean(role(id)),
        roleProblem: (id) => apiRoleProblem(role(id), checks)?.replace("so members can't give it to themselves", "so it can't be given by a form"),
      });
    } catch (error) {
      if (error instanceof InvalidForm) {
        return reply.code(400).send({ error: "bad-form", message: error.message });
      }
      throw error;
    }
    const saved = applications.saveForm(guildId, current?.id ?? null, form, { createdBy: session.userId });
    await logAction(guildId, session, `**Application form ${current ? "changed" : "added"}:** ${saved.name}`, [`Reviewed in <#${saved.reviewChannelId}>`]);
    return { form: formJson(saved) };
  }

  app.post("/api/guilds/:id/applications/forms", (request, reply) => saveForm(request, reply, null));

  app.put("/api/guilds/:id/applications/forms/:formId", (request, reply) => {
    const formId = formIdOf(request);
    return formId === null ? reply.code(404).send({ error: "not-found", ...apiMessage("applicationFormGone") }) : saveForm(request, reply, formId);
  });

  app.delete("/api/guilds/:id/applications/forms/:formId", async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const formId = formIdOf(request);
    const removed = formId === null ? undefined : applications.deleteForm(access.guildId, formId);
    if (!removed) {
      return reply.code(404).send({ error: "not-found", ...apiMessage("applicationFormGone") });
    }
    if (removed.panelMessageId) {
      await discord.deleteMessage(removed.panelChannelId, removed.panelMessageId).catch(() => {});
    }
    await logAction(access.guildId, access.session, `**Application form removed:** ${removed.name}`, []);
    return { ok: true };
  });

  // { channelId }: posts the form's Apply button there, replacing the one posted before.
  app.post("/api/guilds/:id/applications/forms/:formId/panel", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const { guildId, session } = access;
    const formId = formIdOf(request);
    const form = formId === null ? undefined : applications.form(guildId, formId);
    if (!form) {
      return reply.code(404).send({ error: "not-found", ...apiMessage("applicationFormGone") });
    }
    const channelId = request.body?.channelId;
    const [guild, channels] = await Promise.all([discord.guild(guildId), discord.channels(guildId)]);
    if (typeof channelId !== "string" || !channels.some((channel) => channel.id === channelId && POSTABLE.has(channel.type))) {
      return reply.code(400).send({ error: "bad-channel", ...apiMessage("pickTextChannel") });
    }
    const language = pickLanguage(guild.preferred_locale, config.forcedLanguage);
    const message = panelMessage(form, (key, values) => translate(language, key, values));
    let posted;
    try {
      posted = await discord.postMessage(channelId, { embeds: message.embeds.map((embed) => embed.toJSON()), components: message.components.map((row) => row.toJSON()) });
    } catch (error) {
      return discordRefused(reply, error);
    }
    if (form.panelMessageId) {
      await discord.deleteMessage(form.panelChannelId, form.panelMessageId).catch(() => {});
    }
    applications.setPanel(guildId, form.id, channelId, posted.id);
    await logAction(guildId, session, `**Apply button posted** for ${form.name} in <#${channelId}>`, []);
    return { form: formJson(applications.form(guildId, form.id)) };
  });
}
