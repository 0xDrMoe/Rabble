// The ticket log: everything that happens to a ticket (opened, closed,
// reopened, people added or removed, renamed, thread deleted) is saved in the
// ticket's history, which the dashboard's Ticket history page shows, and posted in the
// ticket log channel (/tickets log, or the dashboard's Logging page). Without
// one, entries go to the mod-log channel like before. Each kind of entry can
// also have a channel of its own (the Logging page, "Where each log goes"),
// and be switched off (/tickets log-event); switched-off events are still saved.
//
// Log entries are in English, like every other log.

import { buildLog, LogColor, LogSource } from "../logs/logEntry.js";
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown } from "discord.js";
import { LogRoute, ticketRoute } from "../logs/logRoutes.js";
import { Setting } from "../settings/guildSettings.js";
import { transcriptPath } from "../transcripts/linkPreview.js";
import { ticketTranscriptPage } from "../transcripts/ticketPage.js";

// The values are saved in the database and the settings, so never rename one.
export const TicketEvent = Object.freeze({
  OPENED: "opened",
  CLOSED: "closed",
  REOPENED: "reopened",
  MEMBER_ADDED: "memberAdded",
  MEMBER_REMOVED: "memberRemoved",
  RENAMED: "renamed",
  DELETED: "deleted",
  CLAIMED: "claimed",
  UNCLAIMED: "unclaimed",
  TRANSFERRED: "transferred",
  SUB_REP_ADDED: "subRepAdded",
  SUB_REP_REMOVED: "subRepRemoved",
  RATED: "rated",
  // The AI assistant (ai/ticketAssistant.js): its triage of a new ticket, and
  // each time staff used Summarize or Suggest reply.
  AI_TRIAGED: "aiTriaged",
  AI_USED: "aiUsed",
});
export const TICKET_EVENTS = Object.values(TicketEvent);

// The ticket log channel, else the mod-log channel, else the logs channel.
export const TICKET_LOG_SETTINGS = [Setting.TICKET_LOG_CHANNEL, Setting.MOD_LOG_CHANNEL, Setting.LOGS_CHANNEL];

const STYLE = {
  [TicketEvent.OPENED]: { title: "opened", color: LogColor.positive },
  [TicketEvent.CLOSED]: { title: "closed", color: LogColor.action },
  [TicketEvent.REOPENED]: { title: "reopened", color: LogColor.warning },
  [TicketEvent.MEMBER_ADDED]: { title: "people added", color: LogColor.added },
  [TicketEvent.MEMBER_REMOVED]: { title: "people removed", color: LogColor.caution },
  [TicketEvent.RENAMED]: { title: "renamed", color: LogColor.neutral },
  [TicketEvent.DELETED]: { title: "thread deleted", color: LogColor.negative },
  [TicketEvent.CLAIMED]: { title: "claimed", color: LogColor.brand },
  [TicketEvent.UNCLAIMED]: { title: "unclaimed", color: LogColor.neutral },
  [TicketEvent.TRANSFERRED]: { title: "transferred", color: LogColor.brand },
  [TicketEvent.SUB_REP_ADDED]: { title: "sub representative added", color: LogColor.added },
  [TicketEvent.SUB_REP_REMOVED]: { title: "sub representative removed", color: LogColor.caution },
  [TicketEvent.RATED]: { title: "rated", color: LogColor.warning },
  [TicketEvent.AI_TRIAGED]: { title: "triaged by AI", color: LogColor.assistant },
  [TicketEvent.AI_USED]: { title: "AI helper used", color: LogColor.assistant },
};

const PRIORITY_LABEL = { low: "🟢 Low", normal: "🔵 Normal", high: "🟠 High", urgent: "🔴 Urgent" };
export const priorityLabel = (priority) => PRIORITY_LABEL[priority] ?? PRIORITY_LABEL.normal;

const UNKNOWN = "Unknown or automatic";
const MAX_PEOPLE_SHOWN = 20;

export const transcriptFileName = (ticket, extension = "html") => `ticket-${String(ticket.number).padStart(4, "0")}.${extension}`;

// Where a ticket's transcript page is on the dashboard. With the dashboard's
// session secret the link carries a key, so its link preview can say what the
// ticket was about (transcripts/linkPreview.js).
export const transcriptUrl = (dashboardUrl, ticket, secret = null) =>
  dashboardUrl ? `${dashboardUrl.replace(/\/+$/, "")}${transcriptPath(ticket.guildId, ticket.number, secret)}` : null;

function peopleList(userIds) {
  const shown = userIds.slice(0, MAX_PEOPLE_SHOWN).map((id) => `<@${id}>`);
  const more = userIds.length - shown.length;
  return `${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

// The "View transcript" link button under a closed ticket's log entry.
export function transcriptButtonRow(transcriptLink) {
  return new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("View transcript").setEmoji("📄").setURL(transcriptLink));
}

// One log entry. `messageCount` is for a closed ticket's transcript; its
// dashboard page is a button under the entry (transcriptButtonRow).
// `roleNote` is what a closed ticket did with the role it gives (closeRoleNote
// in tickets/closeRoles.js), `aiSummary` its AI summary; `triage` a new
// ticket's AI triage.
export function buildTicketEventEmbed({ ticket, event, actorId = null, userIds = [], detail = null, roleNote = null, messageCount, aiSummary = null, triage = null, at = Date.now() }) {
  const style = STYLE[event] ?? STYLE[TicketEvent.CLOSED];
  const fields = [
    { name: "Member", value: `<@${ticket.userId}>`, inline: true },
    { name: "By", value: actorId ? `<@${actorId}>` : UNKNOWN, inline: true },
  ];
  const field = (name, value, inline = false) => value && fields.push({ name, value: String(value), inline });

  switch (event) {
    case TicketEvent.OPENED:
      field("Category", ticket.categoryLabel, true);
      field("Subject", ticket.subject);
      break;
    case TicketEvent.CLOSED:
      if (messageCount !== undefined) {
        field("Messages", messageCount ?? "—", true);
      }
      field("Category", ticket.categoryLabel, true);
      field("Subject", ticket.subject);
      field("Reason", detail);
      field("Role", roleNote);
      field("AI summary", aiSummary);
      break;
    case TicketEvent.AI_TRIAGED:
      if (triage) {
        field("Priority", triage.raisedBy ? `${priorityLabel(triage.priority)} (raised by the word "${triage.raisedBy}")` : priorityLabel(triage.priority), true);
        field("Needs staff", triage.needsStaff === false ? "Maybe not: the knowledge base may answer it" : "Yes", true);
        field("Summary", triage.summary);
        field("Better category", triage.categoryLabel);
        field("Articles that may answer it", triage.articles?.length ? triage.articles.map((article) => `• ${article.title}`).join("\n") : null);
      } else {
        field("Note", detail);
      }
      break;
    case TicketEvent.MEMBER_ADDED:
    case TicketEvent.MEMBER_REMOVED:
    case TicketEvent.SUB_REP_ADDED:
    case TicketEvent.SUB_REP_REMOVED:
      field("People", userIds.length > 0 ? peopleList(userIds) : null);
      field("Note", detail);
      break;
    case TicketEvent.TRANSFERRED:
      field("To", userIds.length > 0 ? peopleList(userIds) : null, true);
      field("Note", detail);
      break;
    case TicketEvent.RENAMED:
      field("Name", detail ? escapeMarkdown(detail) : null);
      break;
    default:
      field("Note", detail);
  }
  return buildLog({
    source: LogSource.TICKETS,
    color: style.color,
    title: `Ticket #${ticket.number} ${style.title}`,
    summary: ticket.threadId && event !== TicketEvent.DELETED ? `<#${ticket.threadId}>` : null,
    fields,
    ids: [`User ID ${ticket.userId}`, actorId ? `By ID ${actorId}` : null],
    timestamp: at,
  });
}

// Options:
//   tickets        the TicketStore (where the history is saved)
//   poster         posts in log channels (logs/logChannel.js)
//   dashboardUrl   links closed tickets to their transcript page, when set
//   transcriptSecret  DASHBOARD_SESSION_SECRET, to key those links (optional)
//   guildSettings, logger, now
export function createTicketLog({ tickets, poster, guildSettings, logger, dashboardUrl = null, transcriptSecret = null, now = Date.now }) {
  const isPosted = (guildId, event) => !guildSettings.getList(guildId, Setting.DISABLED_TICKET_LOG_EVENTS).includes(event);

  return {
    // Saves the event in the ticket's history and posts it, unless that kind
    // is switched off. A closed ticket's entry gets a View transcript button
    // (the dashboard page) and the transcript as a web page file (from
    // `transcriptData`, else the `transcript` text) when the channel allows
    // files and the server hasn't switched the file off
    // (Setting.TICKET_TRANSCRIPT_FILE). Never throws: the ticket carries on
    // whatever the log does.
    async record(guild, ticket, { event, actorId = null, userIds = [], detail = null, roleNote = null, transcript, transcriptData, messageCount, aiSummary = null, triage = null }) {
      const at = now();
      try {
        tickets.addEvent(ticket, { event, actorId, userIds, detail: [detail, roleNote].filter(Boolean).join("\n") || null, createdAt: at });
      } catch (error) {
        logger.warn("Couldn't save a ticket event", { guildId: ticket.guildId, ticket: ticket.number, event, error });
      }
      if (!poster || !isPosted(guild.id, event)) {
        return undefined;
      }
      // A channel picked for this kind of event (the Logging page) wins; then
      // the ticket log channel, which wins over one picked for all "mod actions".
      const route = guildSettings.get(guild.id, Setting.TICKET_LOG_CHANNEL)
        ? ticketRoute(event)
        : [ticketRoute(event), LogRoute.MOD_ACTIONS];
      const hasTranscript = Boolean(transcript || transcriptData);
      const link = hasTranscript ? transcriptUrl(dashboardUrl, ticket, transcriptSecret) : null;
      // Without a dashboard link the file is the only way to read it, so it's always attached then.
      const attachFile = hasTranscript && (!link || guildSettings.get(guild.id, Setting.TICKET_TRANSCRIPT_FILE) !== false);
      try {
        return await poster.post(
          guild,
          TICKET_LOG_SETTINGS,
          ({ canAttach }) => ({
            embed: buildTicketEventEmbed({ ticket, event, actorId, userIds, detail, roleNote, messageCount, aiSummary, triage, at }),
            components: link ? [transcriptButtonRow(link)] : [],
            files:
              attachFile && canAttach
                ? [
                    new AttachmentBuilder(Buffer.from(ticketTranscriptPage({ ticket, data: transcriptData, text: transcript }), "utf8"), {
                      name: transcriptFileName(ticket),
                    }),
                  ]
                : [],
          }),
          { route },
        );
      } catch (error) {
        logger.warn("Couldn't post a ticket event", { guildId: guild.id, ticket: ticket.number, event, error });
        return undefined;
      }
    },

    // Puts a question from the AI assistant in front of the staff: saved in
    // the ticket's history and always posted, as a message of its own with
    // `components` (its buttons) under it, whatever kinds of entry the
    // server switched off. Returns the posted message, or undefined when
    // there's no log channel. Never throws.
    async ask(guild, ticket, { detail, userIds = [], components = [] }) {
      const at = now();
      const event = TicketEvent.AI_USED;
      try {
        tickets.addEvent(ticket, { event, actorId: null, userIds, detail, createdAt: at });
      } catch (error) {
        logger.warn("Couldn't save a ticket event", { guildId: ticket.guildId, ticket: ticket.number, event, error });
      }
      if (!poster) {
        return undefined;
      }
      const route = guildSettings.get(guild.id, Setting.TICKET_LOG_CHANNEL) ? ticketRoute(event) : [ticketRoute(event), LogRoute.MOD_ACTIONS];
      try {
        return await poster.post(guild, TICKET_LOG_SETTINGS, () => ({ embed: buildTicketEventEmbed({ ticket, event, userIds, detail, at }), components }), { route, alone: true });
      } catch (error) {
        logger.warn("Couldn't post a ticket event", { guildId: guild.id, ticket: ticket.number, event, error });
        return undefined;
      }
    },
  };
}

export const noTicketLog = Object.freeze({ record: async () => undefined, ask: async () => undefined });
