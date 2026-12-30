// Undoing a server template (serverTemplates/undo.js), next to adding one in
// serverTemplates.js, which registers these:
//
//   GET  /api/guilds/:id/templates/:template/undo  what can be taken back, and what stays and why
//   POST /api/guilds/:id/templates/:template/undo  take back the ticked { items }; answers at once, works on in the background
//
// Only what the template itself made or switched on is ever touched, and only
// while nobody uses it.

import { removeTemplate } from "../../serverTemplates/remove.js";
import { forgetMade, rememberRun, templateState } from "../../serverTemplates/state.js";
import { Failure, LeftAlone } from "../../serverTemplates/steps.js";
import { ChannelKind, Feature, FEATURE_NAMES, templateById } from "../../serverTemplates/templates.js";
import { featureState, planUndo, UndoStatus } from "../../serverTemplates/undo.js";
import { channelContents, discordUse, rabbleUse, Use, voiceUse } from "../../serverTemplates/usage.js";
import { Setting } from "../../settings/guildSettings.js";
import { MAIN_PANEL } from "../../tickets/panels.js";
import { apiMessage } from "../apiMessages.js";
import { emptiedCategories, planItems, selectItems } from "../public/templateSelection.js";
import { itemsOf } from "../templateRuns.js";

// Options: as for registerServerTemplateRoutes, and from there
//   runs (templateRuns.js), readServer (access), noTemplate (reply), noAnswer (reply)
export function registerServerTemplateUndoRoutes(app, { db, discord, guildSettings, sentMessages, tickets, voiceTimes, requireGuild, logAction, isStill, takeDownTicketPanel, removeRolePanel, logger, pauseMs, runs, readServer, noTemplate, noAnswer }) {
  // What undoing a template would do right now, and how to look into one of its
  // channels again later. Null while Discord has a problem of its own.
  async function look(access, template) {
    try {
      const server = await readServer(access);
      return server ? await lookInto(server, template) : null;
    } catch (error) {
      if (error?.status >= 500) {
        return null;
      }
      throw error;
    }
  }

  async function lookInto(server, template) {
    const { guildId, guild, channels, botId } = server;
    const state = templateState(guildSettings, guildId);
    // A server's own bot, and Rabble from before it had one.
    const botIds = new Set([botId, discord.clientId, discord.clientIdFor?.(guildId)].filter(Boolean));
    // How many members have each role can be two minutes old: Discord tells it
    // that seldom (discordApi.js). Before a role goes, it's asked again (remove.js).
    const [use, voice, members] = await Promise.all([discordUse({ discord, guildId, guild, botIds }), voiceUse({ discord, guildId, voiceTimes }), discord.roleMemberCounts(guildId)]);
    const facts = {
      ...server,
      template,
      state,
      uses: new Map([...rabbleUse(db, guildId), ...voice, ...use]),
      members,
      openTickets: tickets.listOpen(guildId).filter((ticket) => !ticket.panelId || ticket.panelId === MAIN_PANEL).length,
      isStill,
    };
    const posted = new Set([state.rulesMessage, state.on[Feature.TICKETS]?.after[Setting.TICKETS]?.messageId, state.on[Feature.ROLE_PANEL]?.after[Setting.ROLE_PANELS]?.[0]?.messageId]);
    const contents = (item, { thorough = false } = {}) =>
      channelContents({
        discord,
        guildId,
        botIds,
        channel: channels.find((channel) => channel.id === item.existingId),
        key: item.key,
        posted,
        rulesMessage: state.rulesMessage,
        isWritten: (messageId) => Boolean(sentMessages.get(guildId, messageId)),
        thorough,
      });
    // Only the channels nothing else speaks for are worth looking into.
    const unused = planUndo(facts).categories.flatMap((category) => category.channels).filter((item) => item.status === UndoStatus.GOES);
    const looked = await Promise.all(unused.map(async (item) => [item.existingId, await contents(item).catch(() => ({ why: Use.UNKNOWN }))]));
    return { plan: planUndo({ ...facts, contents: new Map(looked) }), server, state, contents };
  }

  app.get("/api/guilds/:id/templates/:template/undo", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const template = templateById(request.params.template);
    if (!template) {
      return noTemplate(reply);
    }
    const found = await look(access, template);
    return found ? { plan: found.plan } : noAnswer(reply);
  });

  app.post("/api/guilds/:id/templates/:template/undo", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const { guildId } = access;
    const template = templateById(request.params.template);
    if (!template) {
      return noTemplate(reply);
    }
    const items = itemsOf(request);
    if (!items) {
      return reply.code(400).send({ error: "bad-items", ...apiMessage("templateUndoNothing") });
    }
    return runs.claim(guildId, reply, async () => {
      // Looked at again: someone may have started using something since the
      // preview. Only what was ticked goes, so nothing goes that wasn't shown.
      const found = await look(access, template);
      if (!found) {
        return () => noAnswer(reply);
      }
      const { plan } = found;
      if (plan.missing.length > 0) {
        return () => reply.code(409).send({ error: "missing-permissions", missing: plan.missing, ...apiMessage("templateNeeds") });
      }
      const chosen = selectItems(plan, items);
      const total = chosen.size + emptiedCategories(plan, chosen).length;
      if (total === 0) {
        return () => reply.code(409).send({ error: "nothing-to-undo", ...apiMessage("templateUndoNothing") });
      }
      const late = planItems(plan)
        .filter((item) => items.includes(item.id) && !chosen.has(item.id))
        .map(({ id, name }) => ({ id, name: name ?? null, reason: Failure.IN_USE }));
      // Whether part of it is left on purpose, in use or unticked.
      const partly = chosen.size < planItems(plan).length;
      return () => {
        const run = runs.start(guildId, { undo: true, template, total, result: { removed: null, partly } }, (started) => undoTemplate(started, { ...found, access, template, chosen, late }));
        return reply.code(202).send({ run });
      };
    });
  });

  // Puts the settings of a feature back to how they were before the template:
  // not there. The posted panels go with them.
  async function switchOff(guildId, key, after) {
    guildSettings.reloadIfChanged();
    if (featureState(after, guildSettings.all(guildId), isStill).changed) {
      throw new LeftAlone(Failure.IN_USE);
    }
    if (key === Feature.ROLE_PANEL) {
      await removeRolePanel(guildId, after[Setting.ROLE_PANELS][0].id);
      return;
    }
    if (key === Feature.TICKETS) {
      await takeDownTicketPanel(guildId, MAIN_PANEL);
    }
    for (const setting of Object.keys(after)) {
      await guildSettings.clear(guildId, setting);
    }
  }

  // Looks into channels right before each is deleted. Threads are listed for
  // the whole server at once: read again here for a ticket opened while the
  // panel was being taken down, and for each forum, where a new post leaves no
  // message in the channel.
  function lookAgain(guildId, contents) {
    let threads = null;
    return async (item) => {
      const talking = item.kind === ChannelKind.VOICE ? (await voiceUse({ discord, guildId, voiceTimes })).get(item.existingId) : null;
      if (talking) {
        return talking;
      }
      if (!threads || item.kind === ChannelKind.FORUM) {
        threads = await discord.activeThreads(guildId);
      }
      return threads.some((thread) => thread.parent_id === item.existingId) ? { why: Use.CONTENT } : contents(item, { thorough: true });
    };
  }

  // Takes back what was chosen, keeping `run` up to date for the page, and
  // writes down what happened: one entry on the Activity page and in the logs.
  async function undoTemplate(run, { access, template, plan, chosen, late, server, state, contents }) {
    const { guildId, session } = access;
    const forget = async (what) => {
      await forgetMade(guildSettings, guildId, what);
      if (what.ids?.includes(state.channels.rules) && state.rulesMessage) {
        // Nothing left to edit on the Embeds page.
        sentMessages.delete(guildId, state.rulesMessage);
      }
    };
    logger.info("Undoing a server template started", { guildId, userId: session.userId, template: template.id, items: chosen.size });
    await rememberRun(guildSettings, guildId, { template: template.id, at: run.startedAt, finished: false, undo: true });
    // What was deleted or switched off by hand is gone too.
    const here = new Set([...server.channels, ...server.guild.roles].map(({ id }) => id));
    await forget({
      ids: Object.entries(state.by).filter(([id, by]) => by === template.id && !here.has(id)).map(([id]) => id),
      features: Object.entries(state.on).filter(([, { by, after }]) => by === template.id && !featureState(after, server.settings, isStill).on).map(([key]) => key),
    });

    const result = await removeTemplate({
      template,
      plan,
      chosen,
      guildId,
      discord,
      switchOff: (key) => switchOff(guildId, key, state.on[key].after),
      contents: lookAgain(guildId, contents),
      forget,
      reason: `${template.name} template, undone by ${session.username} on the dashboard`,
      onStep: runs.progressOf(run),
      shouldStop: runs.isClosing,
      pauseMs,
      logger,
    });
    result.failed.unshift(...late);
    Object.assign(run, result, { state: "done", finishedAt: Date.now(), current: null });
    // Cut short by a restart, it stays unfinished: the page then says so.
    if (!(runs.isClosing() && result.stopped)) {
      await rememberRun(guildSettings, guildId, { template: template.id, at: run.startedAt, finished: true, undo: true });
    }

    const { channels, categories, roles } = result.removed;
    const counted = [
      [channels, "channel", "channels"],
      [categories, "category", "categories"],
      [roles, "role", "roles"],
    ].filter(([count]) => count > 0);
    const nameOf = ({ id, name }) => FEATURE_NAMES[id.startsWith("feature:") ? id.slice("feature:".length) : ""] ?? name;
    const lines = [
      counted.length > 0 ? `Deleted ${counted.map(([count, one, many]) => `${count} ${count === 1 ? one : many}`).join(", ")}.` : null,
      result.features.length > 0 ? `Switched off: ${result.features.map((key) => FEATURE_NAMES[key]).join(", ")}.` : null,
      result.failed.length > 0 ? `Still there: ${result.failed.map(nameOf).join(", ")}.` : null,
    ].filter(Boolean);
    logger.info("Undoing a server template finished", { guildId, userId: session.userId, template: template.id, ...result.removed, features: result.features, failed: result.failed.length });
    await logAction(guildId, session, `**Server template undone:** ${template.name}`, lines);
  }
}
