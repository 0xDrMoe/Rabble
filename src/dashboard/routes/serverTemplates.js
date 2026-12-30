// The dashboard's Templates page: ready-made server setups (serverTemplates/),
// a preview of what one would add to this server, and adding it.
//
//   GET  /api/guilds/:id/templates            the templates, the run going on (or just done) and the last one
//   GET  /api/guilds/:id/templates/:template  what it would add here (serverTemplates/plan.js)
//   POST /api/guilds/:id/templates/:template  add the ticked { items }; answers at once, works on in the background
//   GET  /api/guilds/:id/template-run         how far it is
//
// A template only adds. It never renames, moves, changes or deletes a channel,
// role or setting the server already has. Undoing one is in
// serverTemplateUndo.js.
//
// Registered by buildDashboard (../app.js).

import { isDeepStrictEqual } from "node:util";
import { PermissionFlagsBits } from "discord.js";
import { normalizeAutomod } from "../../automod/config.js";
import { DEFAULT_TIMEZONE } from "../../birthdays/birthdays.js";
import { brandingOf } from "../../branding/branding.js";
import { PanelLayout, PanelMode } from "../../community/rolePanels.js";
import { DEFAULT_EMOJI, DEFAULT_THRESHOLD } from "../../community/starboard.js";
import { DEFAULT_LEVELING } from "../../leveling/config.js";
import { MessageColor, messageEmbed } from "../../messages/embeds.js";
import { messageSummary } from "../../messages/embedMessage.js";
import { apiPermissionReader } from "../../permissions/apiPermissions.js";
import { applyTemplate } from "../../serverTemplates/apply.js";
import { moderatorsOf, planTemplate } from "../../serverTemplates/plan.js";
import { rememberFeature, rememberMade, rememberRules, rememberRun, templateState } from "../../serverTemplates/state.js";
import { channelsOf, Feature, PING_PANEL, RULES_TITLE, rulesText, SERVER_TEMPLATES, templateById } from "../../serverTemplates/templates.js";
import { FEATURE_SETTINGS, leftSomething } from "../../serverTemplates/undo.js";
import { Setting } from "../../settings/guildSettings.js";
import { DEFAULT_NAME_TEMPLATE } from "../../voice/tempVoice.js";
import { apiMessage } from "../apiMessages.js";
import { applyPreset, RECOMMENDED_PRESET } from "../public/automodPresets.js";
import { outOfRoom, selectItems } from "../public/templateSelection.js";
import { createTemplateRuns, itemsOf } from "../templateRuns.js";
import { registerServerTemplateUndoRoutes } from "./serverTemplateUndo.js";

const EVERY_PERMISSION = Object.values(PermissionFlagsBits).reduce((bits, bit) => bits | bit, 0n);
// Someone's permissions, as apiPermissionReader gives them: the owner's, and
// those of someone Discord doesn't know in the server.
const OWNER = Object.freeze({ server: () => EVERY_PERMISSION, channel: () => EVERY_PERMISSION, topRole: Object.freeze({ id: "0", position: Infinity }) });
const NOBODY = Object.freeze({ server: () => 0n, channel: () => 0n, topRole: null });
const STEP_PAUSE_MS = 300;

// Options: db, discord, guildSettings, sentMessages (SentMessageStore), tickets
// (TicketStore), voiceTimes (VoiceTimeStore), logger, and from buildDashboard
//   requireGuild, logAction
//   applySettings (guildId, changes)            checks and saves settings, returns what saveSettings does
//   isStill (setting, was, now)                 whether two values of a setting mean the same
//   addTicketPanel (guildId, input)             posts the main ticket panel and saves it
//   takeDownTicketPanel (guildId, panelId)      deletes a ticket panel's message and forgets it
//   addRolePanel (guildId, session, input)      posts a role panel and saves it
//   removeRolePanel (guildId, panelId)          deletes a role panel and forgets it
export function registerServerTemplateRoutes(app, options) {
  const { discord, guildSettings, sentMessages, requireGuild, logAction, applySettings, addTicketPanel, addRolePanel, logger, pauseMs = STEP_PAUSE_MS, startWaitMs } = options;
  const runs = createTemplateRuns(app, { logger, startWaitMs });

  const cardOf = (template) => ({
    id: template.id,
    icon: template.icon,
    tone: template.tone,
    channels: channelsOf(template).length,
    roles: template.roles.length,
    features: template.features,
  });

  // The server as Discord has it now, its settings, and what Rabble and this
  // person may do there. Null when Discord didn't say who Rabble is in it.
  async function readServer({ guildId, session, devView }) {
    await discord.settleGuild?.(guildId).catch(() => {});
    const [guild, channels, me, person] = await Promise.all([
      discord.guild(guildId),
      discord.channels(guildId),
      discord.botMember(guildId).catch(() => null),
      discord.member(guildId, session.userId).catch(() => null),
    ]);
    if (!me) {
      return null;
    }
    // A server's own custom bot has its own ID.
    const botId = me.user?.id ?? discord.clientId;
    const rabble = apiPermissionReader({ guildId, guild, channels, me, botId });
    const isOwner = guild.owner_id === session.userId || devView === true;
    const asker = isOwner ? OWNER : (apiPermissionReader({ guildId, guild, channels, me: person }) ?? NOBODY);
    return { guildId, guild, channels, me, botId, botBits: rabble.server(), personBits: asker.server(), rabble, person: asker, settings: guildSettings.all(guildId) };
  }

  const planFor = (server, template) => planTemplate({ ...server, template, remembered: templateState(guildSettings, server.guildId) });

  const noTemplate = (reply) => reply.code(404).send({ error: "not-found", ...apiMessage("templateGone") });
  const noAnswer = (reply) => reply.code(503).send({ error: "discord-unavailable", ...apiMessage("templateNoAnswer") });

  registerServerTemplateUndoRoutes(app, { ...options, pauseMs, runs, readServer, noTemplate, noAnswer });

  app.get("/api/guilds/:id/templates", async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const { guildId } = access;
    const [guild, channels] = await Promise.all([discord.guild(guildId), discord.channels(guildId)]);
    const state = templateState(guildSettings, guildId);
    // `added`: something of it is still here, so it can be undone.
    const added = (template) => leftSomething(template, state, { guild, channels, settings: guildSettings.all(guildId) });
    return { templates: SERVER_TEMPLATES.map((template) => ({ ...cardOf(template), added: added(template) })), run: runs.of(guildId), last: state.last };
  });

  app.get("/api/guilds/:id/template-run", async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    return access ? { run: runs.of(access.guildId) } : reply;
  });

  app.get("/api/guilds/:id/templates/:template", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const template = templateById(request.params.template);
    if (!template) {
      return noTemplate(reply);
    }
    const server = await readServer(access);
    return server ? { plan: planFor(server, template) } : noAnswer(reply);
  });

  app.post("/api/guilds/:id/templates/:template", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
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
      return reply.code(400).send({ error: "bad-items", ...apiMessage("templateNothing") });
    }
    return runs.claim(guildId, reply, async () => {
      const server = await readServer(access);
      if (!server) {
        return () => noAnswer(reply);
      }
      // Worked out again: the server may have changed since the preview. Only
      // what was ticked is made, so nothing comes that wasn't shown.
      const plan = planFor(server, template);
      if (plan.missing.length > 0) {
        return () => reply.code(409).send({ error: "missing-permissions", missing: plan.missing, ...apiMessage("templateNeeds") });
      }
      const chosen = selectItems(plan, items);
      if (chosen.size === 0) {
        return () => reply.code(409).send({ error: "nothing-to-add", ...apiMessage("templateNothing") });
      }
      if (outOfRoom(plan, chosen)) {
        return () => reply.code(409).send({ error: "no-room", ...apiMessage("templateNoRoom") });
      }
      return () => {
        const run = runs.start(guildId, { template, total: chosen.size, result: { made: null, added: [] } }, (started) => addTemplate(started, { access, template, plan, chosen, server }));
        return reply.code(202).send({ run });
      };
    });
  });

  // Adds what was chosen, keeping `run` up to date for the page, and writes
  // down what happened: one entry on the Activity page and in the logs.
  async function addTemplate(run, { access, template, plan, chosen, server }) {
    const { guildId, session } = access;
    const log = { sections: [], lines: [], notes: [], undo: {} };
    logger.info("Server template started", { guildId, userId: session.userId, template: template.id, items: chosen.size });
    await rememberRun(guildSettings, guildId, { template: template.id, at: run.startedAt, finished: false });
    const setUp = featureSetups({ guildId, session, template, before: server.settings, log });
    const result = await applyTemplate({
      template,
      plan,
      chosen,
      server,
      staffRoleIds: moderatorsOf(guildSettings, server),
      discord,
      setUp: Object.fromEntries(Object.entries(setUp).map(([key, switchOn]) => [key, (made) => noteChanges(guildId, template, key, () => switchOn(made))])),
      remember: (kind, key, id) => rememberMade(guildSettings, guildId, kind, key, id, template.id),
      reason: `${template.name} template, added by ${session.username} on the dashboard`,
      onStep: runs.progressOf(run),
      shouldStop: runs.isClosing,
      pauseMs,
      logger,
    });
    Object.assign(run, result, { state: "done", finishedAt: Date.now(), current: null });
    // Cut short by a restart, it stays unfinished: the page then offers to add the rest.
    if (!(runs.isClosing() && result.stopped)) {
      await rememberRun(guildSettings, guildId, { template: template.id, at: run.startedAt, finished: true });
    }

    const { channels, categories, roles } = result.made;
    const counted = [
      [channels, "channel", "channels"],
      [categories, "category", "categories"],
      [roles, "role", "roles"],
    ].filter(([count]) => count > 0);
    const notes = [
      counted.length > 0 ? `Made ${counted.map(([count, one, many]) => `${count} ${count === 1 ? one : many}`).join(", ")}.` : null,
      result.failed.length > 0 ? `Couldn't add ${result.failed.length} of them: ${result.failed.map(({ id, name }) => name ?? id.split(":")[1]).join(", ")}.` : null,
      ...log.notes,
    ].filter(Boolean);
    logger.info("Server template finished", { guildId, userId: session.userId, template: template.id, ...result.made, features: result.features, failed: result.failed.length });
    await logAction(guildId, session, `**Server template added:** ${template.name}`, [...notes, ...log.lines], log.undo, { sections: log.sections, notes });
  }

  // Switches a feature on and writes down how that left its settings, so it
  // can be undone. Also when it only half worked: a panel may be posted already.
  async function noteChanges(guildId, template, feature, switchOn) {
    const values = () => FEATURE_SETTINGS[feature].map((setting) => [setting, guildSettings.get(guildId, setting)]);
    const before = Object.fromEntries(values());
    try {
      await switchOn();
    } finally {
      const after = Object.fromEntries(values().filter(([setting, value]) => value !== undefined && !isDeepStrictEqual(value, before[setting])));
      if (Object.keys(after).length > 0) {
        await rememberFeature(guildSettings, guildId, feature, { by: template.id, after });
      }
    }
  }

  // How each feature of a template is switched on, for applyTemplate. `before`
  // is the settings the plan was made from. What changed goes in `log`, for the
  // one entry about the whole run.
  function featureSetups({ guildId, session, template, before, log }) {
    // Someone may have set a feature up since the run started: theirs stays.
    const isUntouched = (setting) => {
      guildSettings.reloadIfChanged();
      return isDeepStrictEqual(guildSettings.get(guildId, setting) ?? null, before[setting] ?? null);
    };
    const settings = async (changes) => {
      const untouched = Object.fromEntries(Object.entries(changes).filter(([setting]) => isUntouched(setting)));
      if (Object.keys(untouched).length === 0) {
        return;
      }
      const saved = await applySettings(guildId, untouched);
      log.sections.push(...saved.sections);
      log.lines.push(...saved.lines);
      // The plan only offers what isn't set up, so a value that was there
      // points at a role or channel deleted since. Nothing to go back to, and
      // trying would stop the rest from being undone.
      Object.assign(log.undo, Object.fromEntries(Object.entries(saved.undo).filter(([setting]) => (before[setting] ?? null) === null)));
    };
    const posted = (label, line) => {
      log.sections.push({ label, lines: [line] });
      log.lines.push(`**${label}:** ${line}`);
    };
    const rolesFor = (feature) => template.roles.filter((role) => role.feature === feature);

    return {
      [Feature.LOGS]: ({ channelId }) => settings({ [Setting.LOGS_CHANNEL]: channelId("logs"), [Setting.SERVER_LOG_CHANNEL]: channelId("logs") }),
      [Feature.MODERATORS]: ({ roleId }) => settings({ [Setting.MOD_ROLES]: [roleId("moderator")] }),
      [Feature.AUTOMOD]: () => settings({ [Setting.AUTOMOD]: { ...applyPreset(normalizeAutomod(null), RECOMMENDED_PRESET), enabled: true } }),
      [Feature.WELCOME]: ({ channelId }) => settings({ [Setting.WELCOME_CHANNEL]: channelId("welcome") }),

      [Feature.RULES]: async ({ channelId }) => {
        const embed = messageEmbed({ color: brandingOf(guildSettings, guildId).color ?? MessageColor.brand, title: RULES_TITLE, description: rulesText(template) });
        const body = { embeds: [embed.toJSON()] };
        const message = await discord.postMessage(channelId("rules"), body);
        // Kept with the messages of the Embeds page, where it can be edited.
        sentMessages.add({ guildId, channelId: channelId("rules"), messageId: message.id, summary: messageSummary(body), sentBy: session.userId });
        await rememberRules(guildSettings, guildId, message.id);
        posted("Starter rules", `posted in <#${channelId("rules")}>`);
      },

      [Feature.TICKETS]: async ({ channelId, ownChannelId, ownRoleId, staffRoleIds }) => {
        const desk = template.roles.filter((role) => role.tickets).map((role) => ownRoleId(role.key)).filter(Boolean);
        await addTicketPanel(guildId, { channelId: channelId("tickets"), staffRoleIds: desk.length > 0 ? desk : staffRoleIds, categories: template.tickets });
        posted("Ticket panel", `posted in <#${channelId("tickets")}>`);
        if (ownChannelId("ticketLog")) {
          await settings({ [Setting.TICKET_LOG_CHANNEL]: ownChannelId("ticketLog") });
        }
      },

      [Feature.ROLE_PANEL]: async ({ channelId, ownRoleId }) => {
        const roles = rolesFor(Feature.ROLE_PANEL)
          .map((role) => ({ roleId: ownRoleId(role.key), emoji: role.emoji, label: role.name }))
          .filter((role) => role.roleId);
        await addRolePanel(guildId, session, { channelId: channelId("roles"), ...PING_PANEL, mode: PanelMode.TOGGLE, layout: PanelLayout.BUTTONS, roles });
        posted("Role panel", `posted in <#${channelId("roles")}>`);
      },

      [Feature.LEVELING]: ({ ownRoleId }) => {
        const rewards = rolesFor(Feature.LEVELING)
          .map((role) => ({ level: role.level, roleId: ownRoleId(role.key) }))
          .filter((reward) => reward.roleId);
        return settings({ [Setting.LEVELING]: { ...DEFAULT_LEVELING, enabled: true, rewards } });
      },

      [Feature.STARBOARD]: ({ channelId }) => settings({ [Setting.STARBOARD]: { channelId: channelId("highlights"), threshold: DEFAULT_THRESHOLD, emoji: DEFAULT_EMOJI } }),
      [Feature.BIRTHDAYS]: ({ channelId }) => settings({ [Setting.BIRTHDAYS]: { channelId: channelId("birthdays"), roleId: null, message: null, timezone: DEFAULT_TIMEZONE } }),

      // Has no form on the dashboard (/voice setup sets it), so it's saved as the command does.
      [Feature.TEMP_VOICE]: async ({ channelId }) => {
        if (!isUntouched(Setting.TEMP_VOICE)) {
          return;
        }
        await guildSettings.set(guildId, Setting.TEMP_VOICE, { hubChannelId: channelId("createRoom"), categoryId: null, nameTemplate: DEFAULT_NAME_TEMPLATE, userLimit: 0 });
        posted("Voice rooms", `joining <#${channelId("createRoom")}> makes one`);
      },
    };
  }
}
