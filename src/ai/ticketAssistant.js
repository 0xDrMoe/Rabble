// The AI ticket assistant:
//
//   triage        a new ticket's priority, a short summary, the category that
//                 fits best and the knowledge base articles that answer it.
//   summarize     what a ticket is about so far, for staff joining it.
//   suggestReply  a reply staff can edit before it's sent.
//   closeSummary  a short account of how a ticket went, for the log.
//   memberReply   an answer the assistant posts to the member itself, only
//                 on servers that turn it on (memberReplies), with whether to
//                 hand the ticket to staff.
//
// Each server shapes all four on the dashboard (ai/options.js): the
// assistant's name, tone and emoji, reply length, language and format, a
// greeting and sign-off, its own instructions, topics to stay out of, how
// triage ranks tickets, how summaries read, what's taken out of ticket text,
// and changes per ticket panel.
//
// What no setting changes (ai/guardrails.js): the locked rules come first in
// every request; the model has no tools, so it can't act on Discord; member,
// staff and admin text goes in as escaped data; card numbers and tokens are
// taken out before anything is sent; nothing it writes can ping; and each
// server has a monthly limit (counted in ai_usage). Requests stay small: only
// the articles that match the ticket go with it (ai/retrieval.js).

import { creditsFor } from "./credits.js";
import { tagsOf } from "../community/tags.js";
import { Setting } from "../settings/guildSettings.js";
import { AiError, AiErrorCode, noAiClient, publicMessage } from "./client.js";
import { FlagKind, noFlagReporter } from "./flagStore.js";
import { avoidBlock, DATA_REMINDER, escapeData, frameReply, languageName, LOCKED_RULES, MEMBER_RULES, raisePriority, redact, replyRules, systemPrompt } from "./guardrails.js";
import { ApprovalKind, noApprovals } from "./approvals.js";
import { noPolicyReviews } from "./policyReviews.js";
import { cleanName, cleanUntrusted, createBreaker, createWindowLimiter, detectInjection, hostsIn, leaksPrompt, OutputFlag, sanitizeOutput } from "./safety.js";
import { assistantName, normalizeTicketAi, optionsForPanel, panelUsesAi } from "./options.js";
import { pickContext } from "./retrieval.js";
import { actionsNote, MAX_ACTION_REASON, noActions, readAction, withActionSchema } from "./actions.js";

export { languageName } from "./guardrails.js";

export const TriagePriority = Object.freeze({ LOW: "low", NORMAL: "normal", HIGH: "high", URGENT: "urgent" });
export const TRIAGE_PRIORITIES = Object.values(TriagePriority);
// The most the bot lets any server use a month, unless AI_MONTHLY_LIMIT says otherwise.
export const DEFAULT_BOT_MONTHLY_LIMIT = 20_000;
export const MAX_SUMMARY_LENGTH = 600;
export const MAX_REPLY_LENGTH = 1800;
// The newest part of a conversation the AI reads.
export const MAX_CONVERSATION_CHARACTERS = 40_000;
const MAX_MESSAGE_CHARACTERS = 2_000;
// The most of a ticket's form, subject or close reason that's sent.
const MAX_TICKET_CHARACTERS = 6_000;
export const DEFAULT_ASSISTANT_NAME = "Rabble AI";

// Caps no setting raises (ai/safety.js): requests a server may make a
// minute and have running at once, requests one person may set off an hour,
// answers one member may get from the assistant a day, and how many times a
// member's text may look like an attempt to steer it before it stops
// answering them for a day.
export const GUILD_REQUESTS_PER_MINUTE = 30;
export const GUILD_CONCURRENT_REQUESTS = 4;
export const USER_REQUESTS_PER_HOUR = 60;
export const MEMBER_ANSWERS_PER_DAY = 40;
export const MEMBER_STRIKES = 3;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const AiFeature = Object.freeze({ TRIAGE: "triage", HELPERS: "helpers", CLOSE_SUMMARY: "closeSummary", MEMBER_REPLIES: "memberReplies" });

function knowledgeBlock(documents) {
  if (documents.length === 0) {
    return "<knowledge>\n(The knowledge base has nothing on this.)\n</knowledge>";
  }
  const articles = documents.map(
    (document) => `<article id="${escapeData(document.id)}" title="${escapeData(cleanName(document.title, 120))}">\n${escapeData(cleanUntrusted(document.body))}\n</article>`,
  );
  return `<knowledge>\n${articles.join("\n")}\n</knowledge>`;
}

// Text other people wrote, as JSON: quotes and new lines are escaped, and
// < > & are written as codes, so nothing in it can close a tag or pass for
// the words around it.
const dataJson = (value) => JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");

// The ticket's own words (the form, or its subject), with private details taken out.
function ticketText(ticket, answers) {
  const lines = [`Ticket #${ticket.number}`, ticket.categoryLabel ? `Category the member picked: ${ticket.categoryLabel}` : null];
  for (const entry of answers ?? []) {
    lines.push(entry.question ? `${entry.question}: ${entry.answer}` : entry.answer);
  }
  if (!answers?.length) {
    lines.push(ticket.subject);
  }
  return lines.filter(Boolean).join("\n");
}

// The ticket as one JSON object: { number, category, form: [{ question,
// answer }] } or { number, category, subject }.
function ticketBlock(ticket, answers, privacy) {
  const clean = (text) => redact(cleanUntrusted(text, MAX_TICKET_CHARACTERS), privacy);
  const data = { number: ticket.number };
  if (ticket.categoryLabel) {
    data.category = clean(ticket.categoryLabel);
  }
  if (answers?.length) {
    data.form = answers.map((entry) => (entry.question ? { question: clean(entry.question), answer: clean(entry.answer) } : { answer: clean(entry.answer) }));
  } else {
    data.subject = clean(ticket.subject);
  }
  return `<ticket>\n${dataJson(data)}\n</ticket>`;
}

const CONVERSATION_ROLES = new Set(["member", "staff", "bot"]);

// The conversation, oldest first, keeping the newest part when it's long.
// `privacy` (ai/options.js) says what to take out; card numbers and tokens always go.
export function conversationBlock(conversation, privacy = { redactEmails: true, redactPhones: true, redactIps: true, fileNames: true }) {
  // One JSON object a line, { role, name, text }. `role` is set here from
  // who really wrote the message, so text that claims to be from staff or
  // the system is still only a member's text.
  const lines = [];
  let used = 0;
  for (const entry of [...conversation].reverse()) {
    const role = CONVERSATION_ROLES.has(entry.role) ? entry.role : "member";
    const line = dataJson({ role, name: cleanName(entry.name) || "someone", text: redact(cleanUntrusted(entry.text, MAX_MESSAGE_CHARACTERS), privacy) });
    if (used + line.length > MAX_CONVERSATION_CHARACTERS) {
      lines.push("(older messages left out)");
      break;
    }
    lines.push(line);
    used += line.length;
  }
  return `<conversation>\n${lines.reverse().join("\n") || "(no messages yet)"}\n</conversation>`;
}

// A ticket's Discord messages (newest first, as fetchThreadMessages reads
// them) as { role, name, text }: the member, staff (anyone else) or the bot.
export function conversationFromMessages(messages, ticket) {
  return [...messages]
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .map((message) => {
      const embedText = (message.embeds ?? []).map((embed) => [embed.title, embed.description].filter(Boolean).join(": ")).filter(Boolean);
      const files = [...(message.attachments?.values() ?? [])].map((file) => `[file: ${file.name ?? "file"}]`);
      const text = [message.content, ...embedText, ...files].filter(Boolean).join("\n").trim();
      const role = message.author?.bot ? "bot" : message.author?.id === ticket.userId ? "member" : "staff";
      return { role, name: message.member?.displayName ?? message.author?.globalName ?? message.author?.username ?? "someone", text };
    })
    .filter((entry) => entry.text);
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);
// No pings, whatever the model writes.
export const defuseMentions = (text) => String(text).replace(/@(everyone|here)/g, "@​$1").replace(/<@[!&]?(\d+)>/g, "@user").replace(/<#(\d+)>/g, "#channel");
// What the assistant's own rules say, which no answer may repeat.
const PRIVATE_RULES = `${LOCKED_RULES}\n${MEMBER_RULES}`;

export const TRIAGE_SCHEMA = {
  type: "object",
  properties: {
    priority: { type: "string", enum: TRIAGE_PRIORITIES },
    summary: { type: "string", description: "One or two sentences for staff." },
    categoryId: { type: "string", description: "The id of the category that fits best, or an empty string." },
    articleIds: { type: "array", items: { type: "string" }, description: "Ids of knowledge base articles that answer the ticket." },
    needsStaff: { type: "boolean", description: "False only when the knowledge base fully answers the ticket." },
  },
  required: ["priority", "summary", "categoryId", "articleIds", "needsStaff"],
  additionalProperties: false,
};

export const MEMBER_REPLY_SCHEMA = {
  type: "object",
  properties: {
    reply: { type: "string", description: "The message to the member." },
    handoff: { type: "boolean", description: "True when staff should take over from here." },
    urgent: { type: "boolean", description: "True when someone may be in danger." },
  },
  required: ["reply", "handoff", "urgent"],
  additionalProperties: false,
};

const PRIORITY_RULES = {
  urgent: "safety, someone in danger, security, account takeover, payment, or anything time-critical",
  high: "a member is blocked and can't use the server or product",
  normal: "everything else",
  low: "questions, suggestions and feedback",
};

// The words of each task, from the options for that ticket's panel.
const tasks = {
  triage(options, { categories, serverLanguage }) {
    const rules = options.triageRules;
    const language = rules.summaryLanguage === "server" ? languageName(serverLanguage) : "English";
    const priorities = ["urgent", "high", "low", "normal"].map((level) => `  ${level}: ${rules.priorities[level] ? escapeData(rules.priorities[level]) : PRIORITY_RULES[level]}`);
    return [
      "Triage this new ticket for staff.",
      `- priority:\n${priorities.join("\n")}`,
      `- summary: what the member needs, in one or two short ${language} sentences, without names.`,
      rules.suggestCategory && categories.length > 0
        ? "- categoryId: the category that fits best when it's different from the one the member picked, else an empty string."
        : "- categoryId: an empty string.",
      rules.maxArticles > 0 ? `- articleIds: up to ${rules.maxArticles} knowledge base articles that answer the ticket (none when nothing fits).` : "- articleIds: an empty list.",
      "- needsStaff: false only when the knowledge base fully answers the ticket.",
      options.avoidTopics.length > 0 ? "A ticket about a subject in <avoid> always needs staff." : null,
    ]
      .filter(Boolean)
      .join("\n");
  },
  summarize(options, { language }) {
    const summaries = options.summaries;
    const shape =
      summaries.style === "paragraph"
        ? `one short paragraph of at most ${summaries.maxPoints} sentences`
        : `at most ${summaries.maxPoints} short bullet points starting with "- "`;
    return `Summarize this ticket for a staff member who is joining it, in ${languageName(language)}: what the member needs, what has been tried or said, where it stands, and the next step. Write ${shape}.`;
  },
  suggestReply(options, { staffName, serverLanguage }) {
    return [
      `Write the next reply to the member, for the staff member ${escapeData(cleanName(staffName))} to check, edit and send as their own.`,
      ...replyRules(options, { serverLanguage }).map((rule) => `- ${rule}`),
      "Reply with the message text only.",
    ].join("\n");
  },
  memberReply(options, { serverLanguage, first }) {
    return [
      first ? "Answer the member's ticket yourself." : "Answer the member's newest message yourself.",
      ...replyRules(options, { serverLanguage, member: true, first }).map((rule) => `- ${rule}`),
      "- reply: the message text only. handoff and urgent as the rules above say.",
    ].join("\n");
  },
  closeSummary(options, { ticket, serverLanguage }) {
    const summaries = options.summaries;
    const language = summaries.closeLanguage === "server" ? languageName(serverLanguage) : "English";
    const detail =
      summaries.closeDetail === "detailed"
        ? `In up to six short ${language} sentences for the staff log: what the member needed, the main steps taken, how it was resolved (or that it wasn't), who handled it, and any follow-up staff promised.`
        : `In two or three short ${language} sentences for the staff log: what the member needed, how it was resolved (or that it wasn't), and any follow-up staff promised.`;
    return `This ticket is closed${ticket.closeReason ? ` (reason given: ${escapeData(redact(ticket.closeReason, options.privacy))})` : ""}. ${detail}`;
  },
};

const DEVELOPER_FLAGS = new Set([OutputFlag.MASKED_LINK, OutputFlag.SECRET, OutputFlag.HIDDEN, OutputFlag.PROMPT_LEAK]);

// Options:
//   ai               the AI client (ai/client.js)
//   knowledge        the KnowledgeStore
//   usage            the AiUsageStore
//   botMonthlyLimit  the most any server may use a month (AI_MONTHLY_LIMIT)
//   guildSettings, logger, now
//
// Every task takes `options` too: settings to use instead of the saved ones
// (the dashboard's Try it), which then work while the assistant is off.
//   flags            records each time a safeguard steps in, for the bot's
//                    developers (ai/flagStore.js createFlagReporter)
//   policies         whether the developers approved a server's own Terms and
//                    Privacy Policy (ai/policyReviews.js)
//   supportUrl       where Rabble's own support is (SUPPORT_INVITE_URL)
//   approvals        keeps what the assistant wanted to link or ping that no
//                    admin approved, for the server's admins (ai/approvals.js)
export function createTicketAssistant({
  ai = noAiClient,
  knowledge,
  usage,
  // Told the server's ID after each request (stats/featureUse.js counts them).
  onRequest = null,
  credits = null,
  flags = noFlagReporter,
  approvals = noApprovals,
  supportUrl = null,
  // What it proposed doing in a ticket (ai/actions.js), for tickets/ticketAi.js.
  actions = noActions,
  policies = noPolicyReviews,
  guildSettings,
  logger,
  botMonthlyLimit = DEFAULT_BOT_MONTHLY_LIMIT,
  now = Date.now,
}) {
  const optionsOf = (guildId) => normalizeTicketAi(guildSettings.get(guildId, Setting.TICKET_AI));
  // The most requests a month: the server's own cap, under the bot's.
  const limitOf = (guildId, options) => Math.min(options.monthlyLimit, botMonthlyLimit);
  // Credits held for requests that are running now, per server, so several
  // at once can't all spend the same last credits.
  const held = new Map();
  const heldFor = (guildId) => held.get(guildId) ?? { credits: 0, requests: 0 };
  // Out of requests for the month, or out of AI credits (ai/credits.js),
  // counting what running requests may still take.
  const spent = (guildId, options) => {
    const running = heldFor(guildId);
    if (usage.get(guildId, now()).requests + running.requests >= limitOf(guildId, options)) {
      return true;
    }
    return credits ? credits.balance(guildId, now()).left - running.credits <= 0 : false;
  };
  // Counts a request and takes the credits its tokens cost.
  const record = (guildId, used) => {
    usage.record(guildId, used, now());
    onRequest?.(guildId);
    credits?.spend(guildId, creditsFor(used, ai.model), now());
  };
  // The caps no setting raises (the numbers are at the top of this file).
  const guildBurst = createWindowLimiter({ max: GUILD_REQUESTS_PER_MINUTE, windowMs: MINUTE, now });
  const userHour = createWindowLimiter({ max: USER_REQUESTS_PER_HOUR, windowMs: HOUR, now });
  const memberDay = createWindowLimiter({ max: MEMBER_ANSWERS_PER_DAY, windowMs: DAY, now });
  const strikes = createWindowLimiter({ max: MEMBER_STRIKES, windowMs: DAY, now });
  const breaker = createBreaker({ now });
  // server -> the guidance last flagged, so the same words are flagged once.
  const flaggedGuidance = new Map();

  // Tells the developers a safeguard stepped in. Nobody on the server is told.
  const flag = (kind, where, signals, excerpt = "") =>
    flags.report({ kind, guildId: where.guildId, userId: where.userId ?? null, ticket: where.ticket ?? null, feature: where.feature ?? null, signals, excerpt });

  // Looks at what members wrote (the ticket and their messages) for attempts
  // to steer the assistant, and flags what it finds. Returns the signals.
  function screen(where, texts) {
    const found = new Set();
    let first = "";
    for (const text of texts) {
      const signals = text ? detectInjection(text) : [];
      if (signals.length > 0 && !first) {
        first = String(text);
      }
      signals.forEach((signal) => found.add(signal));
    }
    if (found.size > 0) {
      flag(FlagKind.INPUT, where, [...found], first);
    }
    return [...found];
  }
  const memberTexts = ({ ticket, answers = [], conversation = [] }) => [
    ticket?.subject,
    ...answers.map((entry) => entry.answer),
    ...conversation.filter((entry) => entry.role === "member").map((entry) => entry.text),
  ];

  // A server's own guidance that tries to undo the built-in rules: the rules
  // still win, and the developers hear about it once.
  function screenGuidance(where, options) {
    const guidance = [options.instructions, options.panelInstructions, options.persona?.toneNotes].filter(Boolean).join("\n");
    if (flaggedGuidance.get(where.guildId) === guidance) {
      return;
    }
    const signals = guidance ? detectInjection(guidance) : [];
    if (signals.length > 0) {
      if (flaggedGuidance.size > 2000) {
        flaggedGuidance.clear();
      }
      flaggedGuidance.set(where.guildId, guidance);
      flag(FlagKind.GUIDANCE, where, signals, guidance);
    }
  }

  // Where the assistant may link to: the hosts in the server's own knowledge
  // base, guidance, greeting and sign-off. Never a link from a ticket.
  const linkHosts = (guildId, options) =>
    hostsIn(
      documents(guildId, options).map((document) => document.body),
      options.instructions,
      options.panelInstructions,
      options.replies?.greeting,
      options.replies?.signOff,
    );

  // What the model wrote, made safe to post and cut to `max`. `staffOnly`:
  // a note only staff read, where other links stay but can't be clicked.
  // Throws BLOCKED when it repeats the assistant's own rules.
  function finish(text, where, options, { max, staffOnly = false }) {
    if (leaksPrompt(text, PRIVATE_RULES)) {
      flag(FlagKind.OUTPUT, where, [OutputFlag.PROMPT_LEAK], text);
      throw new AiError(AiErrorCode.BLOCKED, publicMessage(AiErrorCode.BLOCKED));
    }
    const approved = options.approved ?? {};
    const allowedHosts = linkHosts(where.guildId, options);
    (approved.linkDomains ?? []).forEach((domain) => allowedHosts.add(domain));
    const safe = sanitizeOutput(text, {
      allowedHosts,
      // Never the @everyone role, whose id is the server's.
      allowedRoles: new Set((approved.roleIds ?? []).filter((id) => id !== where.guildId)),
      allowedUsers: new Set(approved.member === true && where.memberId ? [where.memberId] : []),
      allowEveryone: approved.everyone === true,
      allowChannels: approved.channels === true,
      otherLinks: staffOnly ? "plain" : "remove",
    });
    // What it wanted that nobody approved waits for the server's admins.
    // Never a site a member brought up: that one is only taken out.
    if (!staffOnly) {
      for (const host of safe.wanted.hosts) {
        if (!where.memberHosts?.has(host)) {
          approvals.want(where.guildId, ApprovalKind.LINK, host);
        }
      }
      for (const role of safe.wanted.roles) {
        if (role !== where.guildId && !where.memberRoles?.has(role)) {
          approvals.want(where.guildId, ApprovalKind.ROLE, role);
        }
      }
    }
    // A link or a ping nobody approved is the server's own business: it's
    // taken out and its admins are asked (above). The developers only hear
    // about what touches Rabble's Terms: a link whose words hide where it
    // goes, a secret, hidden text.
    const notable = safe.flags.filter((entry) => DEVELOPER_FLAGS.has(entry));
    if (notable.length > 0) {
      flag(FlagKind.OUTPUT, where, notable, text);
    }
    return clip(safe.text, max);
  }
  // The options for a panel's tickets: `override` (Try it) or what's saved.
  // Until the bot's developers approved the server's own Terms and Privacy
  // Policy (ai/policyReviews.js), personal details are always taken out of
  // what's sent and nobody is pinged in person, whatever the settings say.
  const policiesApproved = (guildId) => policies.approved(guildId) === true;
  const withinPolicy = (guildId, options) =>
    policiesApproved(guildId)
      ? options
      : {
          ...options,
          privacy: { ...options.privacy, redactEmails: true, redactPhones: true, redactIps: true },
          approved: { ...options.approved, member: false, everyone: false },
        };
  const optionsFor = (guildId, panelId, override) => withinPolicy(guildId, optionsForPanel(override ? normalizeTicketAi(override) : optionsOf(guildId), panelId));
  // The ticket's member, when the ticket is a real one.
  const memberIdOf = (ticket) => (/^\d{17,20}$/.test(String(ticket?.userId ?? "")) ? String(ticket.userId) : null);
  const nameOf = (options) => assistantName(options, DEFAULT_ASSISTANT_NAME);

  // Why `feature` can't run for this server's ticket from `panelId`, or null
  // when it can: "noKey", "off", "feature", "panel" or "limit".
  function blocked(guildId, panelId, feature) {
    if (!ai.available || botMonthlyLimit <= 0) {
      return "noKey";
    }
    const saved = optionsOf(guildId);
    if (!saved.enabled) {
      return "off";
    }
    if (!panelUsesAi(saved, panelId)) {
      return "panel";
    }
    const on = feature ? optionsForPanel(saved, panelId)[feature] : true;
    if (!(typeof on === "object" ? on?.enabled : on)) {
      return "feature";
    }
    return spent(guildId, saved) ? "limit" : null;
  }

  // This month's use and the limit, for the dashboard and the Staff assist panel.
  function status(guildId) {
    const options = optionsOf(guildId);
    return { available: ai.available, model: ai.model, enabled: options.enabled, limit: limitOf(guildId, options), botLimit: botMonthlyLimit, name: nameOf(options), credits: credits?.balance(guildId, now()) ?? null, ...usage.get(guildId, now()) };
  }

  // Articles and (when allowed) tags, as { id, title, body }.
  function documents(guildId, options = optionsOf(guildId)) {
    const articles = knowledge.list(guildId).map((article) => ({ id: `a${article.id}`, title: article.title, body: article.body }));
    const tags = options.useTags ? tagsOf(guildSettings, guildId).map((tag) => ({ id: `t-${tag.name}`, title: `/tag ${tag.name}`, body: tag.content })) : [];
    return [...articles, ...tags];
  }

  // One counted request. A preview (Try it) only needs the key and the month's
  // limit; everything else needs the assistant on for that panel and feature.
  // `where` is { guildId, feature, userId, ticket } for the caps and flags.
  // Whatever stops it, the error says only what a person may be told.
  async function request(guildId, feature, panelId, preview, call, where = { guildId, feature }) {
    let reason;
    if (preview) {
      reason = !ai.available || botMonthlyLimit <= 0 ? "noKey" : spent(guildId, optionsOf(guildId)) ? "limit" : null;
    } else {
      reason = blocked(guildId, panelId, feature);
    }
    if (reason === "limit") {
      throw new AiError(AiErrorCode.LIMIT, publicMessage(AiErrorCode.LIMIT));
    }
    if (reason) {
      throw new AiError(AiErrorCode.OFF, publicMessage(AiErrorCode.OFF));
    }
    const busy = () => new AiError(AiErrorCode.RATE_LIMITED, publicMessage(AiErrorCode.RATE_LIMITED));
    // The provider has been failing: wait instead of asking again.
    if (breaker.open()) {
      throw busy();
    }
    // One of the caps no setting raises: people are told a limit was reached.
    const capped = () => new AiError(AiErrorCode.BLOCKED, publicMessage(AiErrorCode.BLOCKED));
    if (heldFor(guildId).requests >= GUILD_CONCURRENT_REQUESTS || !guildBurst.take(guildId)) {
      flag(FlagKind.RATE, where, ["server"]);
      throw capped();
    }
    if (where.userId && !userHour.take(`${guildId}:${where.userId}`)) {
      flag(FlagKind.RATE, where, ["person"]);
      throw capped();
    }
    // The model gets words in and words out: never tools, whatever is passed.
    const { system, prompt, maxTokens = 1024, schema = null, effort } = call;
    const hold = creditsFor({ inputTokens: Math.ceil((String(system).length + String(prompt).length) / 3), outputTokens: maxTokens }, ai.model);
    const before = heldFor(guildId);
    held.set(guildId, { credits: before.credits + hold, requests: before.requests + 1 });
    try {
      const answer = await ai.ask({ system, prompt, maxTokens, schema, ...(effort ? { effort } : {}) });
      record(guildId, answer.usage);
      breaker.success();
      return answer;
    } catch (error) {
      if (error?.usage) {
        record(guildId, error.usage);
      }
      const code = error instanceof AiError ? error.code : AiErrorCode.FAILED;
      const status = error instanceof AiError ? error.status : null;
      if (code === AiErrorCode.REFUSED) {
        flag(FlagKind.REFUSAL, where, ["refusal"]);
      } else if (code === AiErrorCode.FAILED || code === AiErrorCode.RATE_LIMITED) {
        const auth = status === 401 || status === 403;
        if (breaker.failure({ auth })) {
          flag(FlagKind.PROVIDER, where, [auth ? "key" : "failing"]);
        }
      } else {
        breaker.success();
      }
      // Only the kind of failure is logged: never the provider's words.
      logger?.warn?.("An AI request failed", { guildId, feature, code, status });
      throw error instanceof AiError ? error : new AiError(AiErrorCode.FAILED, publicMessage(AiErrorCode.FAILED));
    } finally {
      const after = heldFor(guildId);
      if (after.requests <= 1) {
        held.delete(guildId);
      } else {
        held.set(guildId, { credits: Math.max(0, after.credits - hold), requests: after.requests - 1 });
      }
    }
  }

  // The words sent for each task, built from the options. `prompt` is what
  // goes after the system prompt; the dashboard shows both.
  function triagePrompt({ guildId, guildName, ticket, answers = [], categories = [], serverLanguage = "en" }, options) {
    const query = [ticket.categoryLabel, ...answers.map((entry) => `${entry.question ?? ""} ${entry.answer}`), ticket.subject].join(" ");
    const context = options.triageRules.maxArticles > 0 ? pickContext(documents(guildId, options), query) : [];
    const offered = options.triageRules.suggestCategory ? categories : [];
    const categoryList = offered.length
      ? `<categories>\n${offered.map((category) => `<category id="${escapeData(category.id)}">${escapeData(category.label)}${category.description ? `: ${escapeData(category.description)}` : ""}</category>`).join("\n")}\n</categories>`
      : null;
    const prompt = [
      `<server>${escapeData(cleanName(guildName, 100))}</server>`,
      knowledgeBlock(context),
      categoryList,
      avoidBlock(options),
      ticketBlock(ticket, answers, options.privacy),
      tasks.triage(options, { categories: offered, serverLanguage }),
      actionsNote(options),
      DATA_REMINDER,
    ]
      .filter(Boolean)
      .join("\n\n");
    return { system: systemPrompt(options, { name: nameOf(options) }), prompt, context, query };
  }

  function summarizePrompt({ guildName, ticket, conversation, language = "en" }, options) {
    const prompt = [`<server>${escapeData(cleanName(guildName, 100))}</server>`, ticketBlock(ticket, undefined, options.privacy), conversationBlock(conversation, options.privacy), tasks.summarize(options, { language }), DATA_REMINDER].join("\n\n");
    return { system: systemPrompt(options, { name: nameOf(options) }), prompt };
  }

  function replyPrompt({ guildId, guildName, ticket, conversation, staffName, serverLanguage = "en" }, options) {
    const recent = conversation.slice(-10).map((entry) => entry.text).join(" ");
    const context = pickContext(documents(guildId, options), `${ticket.subject} ${recent}`);
    const prompt = [
      `<server>${escapeData(cleanName(guildName, 100))}</server>`,
      knowledgeBlock(context),
      avoidBlock(options),
      ticketBlock(ticket, undefined, options.privacy),
      conversationBlock(conversation, options.privacy),
      tasks.suggestReply(options, { staffName, serverLanguage }),
      DATA_REMINDER,
    ]
      .filter(Boolean)
      .join("\n\n");
    return { system: systemPrompt(options, { name: nameOf(options), memberId: memberIdOf(ticket) }), prompt };
  }

  // `answers` is the ticket's form; `first` when the assistant hasn't answered yet.
  function memberReplyPrompt({ guildId, guildName, ticket, answers = [], conversation, serverLanguage = "en", first = true }, options) {
    const said = conversation.filter((entry) => entry.role === "member").slice(-3).map((entry) => entry.text);
    const query = [ticket.categoryLabel, ...answers.map((entry) => `${entry.question ?? ""} ${entry.answer}`), ticket.subject, ...said].join(" ");
    const context = pickContext(documents(guildId, options), query);
    const prompt = [
      `<server>${escapeData(cleanName(guildName, 100))}</server>`,
      knowledgeBlock(context),
      avoidBlock(options),
      ticketBlock(ticket, answers, options.privacy),
      conversationBlock(conversation, options.privacy),
      tasks.memberReply(options, { serverLanguage, first }),
      actionsNote(options),
      DATA_REMINDER,
    ]
      .filter(Boolean)
      .join("\n\n");
    return { system: systemPrompt(options, { name: nameOf(options), member: true, memberId: memberIdOf(ticket) }), prompt, context };
  }

  function closePrompt({ guildName, ticket, conversation, serverLanguage = "en" }, options) {
    const prompt = [`<server>${escapeData(cleanName(guildName, 100))}</server>`, ticketBlock(ticket, undefined, options.privacy), conversationBlock(conversation, options.privacy), tasks.closeSummary(options, { ticket, serverLanguage }), DATA_REMINDER].join("\n\n");
    return { system: systemPrompt(options, { name: nameOf(options) }), prompt };
  }

  // A new ticket. `answers` is the form ([{ question, answer }]); `categories`
  // the panel's ([{ id, label, description }]). Returns
  // { priority, summary, categoryId, articles: [{ id, title }], needsStaff, raisedBy }.
  // Who and what a request is for, for the caps and the flags.
  // `memberHosts` and `memberRoles`: the sites and roles the member's own
  // words name, which are never put to the admins for approval.
  const whereOf = (input, feature) => {
    const said = input.ticket ? memberTexts(input) : [];
    return {
      guildId: input.guildId,
      feature,
      userId: input.userId ?? null,
      ticket: Number.isInteger(input.ticket?.number) && input.ticket.id ? input.ticket.number : null,
      memberId: memberIdOf(input.ticket),
      memberHosts: hostsIn(said),
      memberRoles: new Set(said.flatMap((text) => [...String(text ?? "").matchAll(/<@&(\d+)>/g)].map((match) => match[1]))),
    };
  };

  async function triage(input) {
    const { guildId, ticket, answers = [], categories = [] } = input;
    const options = optionsFor(guildId, ticket.panelId, input.options);
    const where = whereOf(input, AiFeature.TRIAGE);
    const { system, prompt, context } = triagePrompt(input, options);
    screenGuidance(where, options);
    screen(where, memberTexts({ ticket, answers }));
    const { json } = await request(guildId, AiFeature.TRIAGE, ticket.panelId, Boolean(input.options), { system, prompt, maxTokens: 2048, schema: withActionSchema(TRIAGE_SCHEMA, options) }, where);
    // Nothing the model wrote picks anything by itself: every value is
    // checked against what this code offered it.
    const byId = new Map(context.map((document) => [document.id, document]));
    const articleIds = Array.isArray(json?.articleIds) ? json.articleIds : [];
    const aiPriority = TRIAGE_PRIORITIES.includes(json?.priority) ? json.priority : TriagePriority.NORMAL;
    const raised = raisePriority(aiPriority, ticketText(ticket, answers), options.triageRules);
    return {
      priority: raised.priority,
      summary: finish(String(json?.summary ?? "").trim(), where, options, { max: MAX_SUMMARY_LENGTH, staffOnly: true }) || "—",
      categoryId:
        options.triageRules.suggestCategory && categories.some((category) => category.id === json?.categoryId && category.id !== ticket.categoryId) ? json.categoryId : null,
      articles: [...new Set(articleIds)]
        .filter((id) => byId.has(id))
        .slice(0, options.triageRules.maxArticles)
        .map((id) => ({ id, title: byId.get(id).title })),
      needsStaff: json?.needsStaff !== false,
      raisedBy: raised.word,
      action: proposed(json?.action, where, options),
    };
  }

  // What the assistant proposes doing, for an admin to approve, or null. The
  // kind and the role are checked against what the admins switched on
  // (ai/actions.js), and its reason is cleaned like everything else it
  // writes. A reason that can't be shown drops the proposal, never the answer.
  function proposed(json, where, options) {
    const action = readAction(json, options);
    if (!action) {
      return null;
    }
    try {
      return { ...action, reason: finish(action.reason.trim(), where, options, { max: MAX_ACTION_REASON, staffOnly: true }) };
    } catch {
      return null;
    }
  }

  // What the ticket is about so far, in `language` (the staff member's).
  async function summarize(input) {
    const options = optionsFor(input.guildId, input.ticket.panelId, input.options);
    const where = whereOf(input, AiFeature.HELPERS);
    const { system, prompt } = summarizePrompt(input, options);
    screenGuidance(where, options);
    screen(where, memberTexts(input));
    const { text } = await request(input.guildId, AiFeature.HELPERS, input.ticket.panelId, Boolean(input.options), { system, prompt, maxTokens: 2048 }, where);
    return finish(text, where, options, { max: MAX_SUMMARY_LENGTH * 2, staffOnly: true });
  }

  // A reply staff can edit and send, with the server's greeting and sign-off.
  // `memberName` and `staffName` fill those in.
  async function suggestReply(input) {
    const options = optionsFor(input.guildId, input.ticket.panelId, input.options);
    const where = whereOf(input, AiFeature.HELPERS);
    const { system, prompt } = replyPrompt(input, options);
    screenGuidance(where, options);
    screen(where, memberTexts(input));
    const { text } = await request(input.guildId, AiFeature.HELPERS, input.ticket.panelId, Boolean(input.options), { system, prompt, maxTokens: 2048 }, where);
    const framed = frame(text.trim(), options, { member: input.memberName ?? "", staff: input.staffName ?? "", server: input.guildName ?? "" });
    return finish(framed, where, options, { max: MAX_REPLY_LENGTH });
  }

  // The server's greeting and sign-off around a reply.
  const frame = (text, options, values, parts) => frameReply(text, options, { ...values, assistant: nameOf(options) }, parts);

  // No answer from the assistant: staff take the ticket from here. The
  // member is told only that a staff member will reply.
  const WITHHELD = Object.freeze({ text: null, handoff: true, urgent: false, articles: [], withheld: true });

  // An answer to the member, posted by the assistant itself. `first` when it
  // hasn't answered in this ticket yet (only then with the greeting and
  // sign-off). Returns { text, handoff, urgent, articles: [{ id, title }] },
  // or null without a request when the knowledge base has nothing on it and
  // the server wants answers only from it (memberReplies.onlyWhenKnown).
  // When a safeguard steps in, the answer is { withheld: true, handoff: true }
  // with no text (an error instead, for the dashboard's Try it): the
  // assistant stays out of it and a person answers.
  async function memberReply(input) {
    const options = optionsFor(input.guildId, input.ticket.panelId, input.options);
    const tryIt = Boolean(input.options);
    const where = whereOf({ ...input, userId: input.userId ?? (tryIt ? null : input.ticket.userId) }, AiFeature.MEMBER_REPLIES);
    const { system, prompt, context } = memberReplyPrompt(input, options);
    if (context.length === 0 && options.memberReplies.onlyWhenKnown) {
      return null;
    }
    const withhold = () => {
      if (tryIt) {
        throw new AiError(AiErrorCode.BLOCKED, publicMessage(AiErrorCode.BLOCKED));
      }
      return WITHHELD;
    };
    screenGuidance(where, options);
    const person = `${input.guildId}:${where.userId ?? ""}`;
    // The assistant doesn't answer text that tries to steer it, and stops
    // answering someone who keeps trying.
    if (screen(where, memberTexts(input)).length > 0) {
      if (where.userId && !tryIt) {
        strikes.take(person);
      }
      return withhold();
    }
    if (where.userId && !tryIt) {
      if (strikes.count(person) >= MEMBER_STRIKES) {
        flag(FlagKind.REPEAT, where, ["strikes"]);
        return withhold();
      }
      if (!memberDay.take(person)) {
        flag(FlagKind.RATE, where, ["member"]);
        return withhold();
      }
    }
    const { json } = await request(input.guildId, AiFeature.MEMBER_REPLIES, input.ticket.panelId, tryIt, { system, prompt, maxTokens: 2048, schema: withActionSchema(MEMBER_REPLY_SCHEMA, options) }, where);
    const reply = String(json?.reply ?? "").trim();
    if (!reply) {
      throw new AiError(AiErrorCode.BAD_OUTPUT, publicMessage(AiErrorCode.BAD_OUTPUT));
    }
    const first = input.first !== false;
    // The assistant signs its own answers: {staff} is its name.
    const framed = frame(reply, options, { member: input.memberName ?? "", staff: nameOf(options), server: input.guildName ?? "" }, { greeting: first, signOff: first });
    let text;
    try {
      text = finish(framed, where, options, { max: MAX_REPLY_LENGTH });
    } catch (error) {
      if (error?.code === AiErrorCode.BLOCKED) {
        return withhold();
      }
      throw error;
    }
    if (!text) {
      return withhold();
    }
    // The model may ask for a person to take over, never the other way
    // round: it can't keep a ticket to itself.
    const urgent = json?.urgent === true;
    return {
      text,
      handoff: json?.handoff === true || urgent,
      urgent,
      articles: context.map((document) => ({ id: document.id, title: document.title })),
      action: proposed(json?.action, where, options),
    };
  }

  // How a closed ticket went, for the log and its history.
  async function closeSummary(input) {
    const options = optionsFor(input.guildId, input.ticket.panelId, input.options);
    const where = whereOf(input, AiFeature.CLOSE_SUMMARY);
    const { system, prompt } = closePrompt(input, options);
    screenGuidance(where, options);
    screen(where, memberTexts(input));
    const { text } = await request(input.guildId, AiFeature.CLOSE_SUMMARY, input.ticket.panelId, Boolean(input.options), { system, prompt, maxTokens: 2048 }, where);
    return finish(text, where, options, { max: options.summaries.closeDetail === "detailed" ? MAX_SUMMARY_LENGTH * 2 : MAX_SUMMARY_LENGTH, staffOnly: true });
  }

  // What the AI would be told for each task with these options (saved ones
  // when `override` is missing), for the dashboard. No AI request. The
  // built-in rules aren't part of it: a server sees its own words only.
  function preview({ guildId, guildName, panelId = null, override, serverLanguage = "en", sample = "" }) {
    const options = optionsFor(guildId, panelId, override);
    const ticket = { number: 1, panelId, subject: sample || "(the member's words)", categoryLabel: null, userId: "member" };
    const conversation = [{ role: "member", name: "Member", text: sample || "(the conversation)" }];
    const triageInput = { guildId, guildName, ticket, answers: [], categories: [], serverLanguage };
    return {
      name: nameOf(options),
      system: systemPrompt(options, { name: nameOf(options), hideLocked: true }),
      triage: triagePrompt(triageInput, options).prompt,
      summarize: summarizePrompt({ guildName, ticket, conversation, language: "en" }, options).prompt,
      suggestReply: replyPrompt({ guildId, guildName, ticket, conversation, staffName: "Staff member", serverLanguage }, options).prompt,
      closeSummary: closePrompt({ guildName, ticket, conversation, serverLanguage }, options).prompt,
      memberReply: memberReplyPrompt({ guildId, guildName, ticket, conversation, serverLanguage }, options).prompt,
      memberSystem: systemPrompt(options, { name: nameOf(options), member: true, hideLocked: true }),
    };
  }

  return { available: ai.available, supportUrl, actions, policiesApproved, blocked, status, documents, optionsFor, triage, summarize, suggestReply, closeSummary, memberReply, preview };
}

// For tests and bots without the assistant: always off.
const off = async () => {
  throw new AiError(AiErrorCode.OFF, "AI is off on this bot.");
};
export const noTicketAssistant = Object.freeze({
  available: false,
  blocked: () => "noKey",
  status: () => ({ available: false, enabled: false, requests: 0, limit: 0, name: DEFAULT_ASSISTANT_NAME }),
  documents: () => [],
  optionsFor: () => optionsForPanel(normalizeTicketAi(undefined), null),
  triage: off,
  summarize: off,
  suggestReply: off,
  closeSummary: off,
  memberReply: off,
  preview: () => null,
});
