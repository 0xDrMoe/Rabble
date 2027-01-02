// The messages that take turns as the bot's status in Discord, on the
// Developer page (/dev/status). Kept by stats/statusMessages.js and shown by
// the bot (stats/statusRotation.js), which reads them every minute.
//
//   GET    /api/dev/status       every message, what the live numbers say, what is up now
//   POST   /api/dev/status       { text, days? } adds a message
//   PATCH  /api/dev/status/:id   { text?, days?, on? } changes one, or { reset: true } gives
//                                one of Rabble's own its original words and days back
//   DELETE /api/dev/status/:id   deletes one a developer wrote (Rabble's own can only be off)
//
// `days` is { first, last } as "MM-DD", or null for the whole year. Everyone on
// Discord sees the status, so only the bot's developers get here (everyone else
// gets the same 404 as the rest of the Developer section), and each change is
// in the Developer log.
//
// Registered by buildDashboard (../app.js).

import { STATUS_REPORT } from "../../stats/botHealth.js";
import { OFFLINE_AFTER_MS } from "../../stats/botStats.js";
import { cleanStatus } from "../../stats/statusMessages.js";
import { fillStatus, isDayKey, MAX_OWN_STATUSES, MAX_STATUS_LENGTH, unknownNumbers } from "../public/statusText.js";
import { apiMessage } from "../apiMessages.js";
import { DevAction } from "../developer.js";

const limit = { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } };
const MESSAGE_ID = /^(?:[1-9]\d{0,11}|[a-z][a-z-]{1,30})$/;

// Options: messages (StatusMessageStore), botHealth (BotHealthStore),
// developers, devActions, and requireSession from buildDashboard.
export function registerStatusRoutes(app, { messages, botHealth, developers, devActions, requireSession, now = () => Date.now() }) {
  // The session of a developer, or undefined after replying 401 or 404.
  async function requireDeveloper(request, reply) {
    const session = requireSession(request, reply);
    if (!session) {
      return undefined;
    }
    if (!(await developers.isDeveloper(session.userId))) {
      reply.code(404).send({ error: "not-found" });
      return undefined;
    }
    reply.header("Cache-Control", "no-store");
    return session;
  }

  // What the bot last said about its status: `text` is what is up now (null:
  // nothing), `off` that BOT_STATUS turns it off, `fresh` that the bot said so
  // lately. `values` are the live numbers, {} before the bot ever reported.
  function live() {
    const saved = botHealth.readHealth(STATUS_REPORT);
    return {
      off: saved?.report.off === true,
      text: saved?.report.text ?? null,
      fresh: Boolean(saved) && (saved.report.off === true || now() - saved.updatedAt <= OFFLINE_AFTER_MS),
      values: saved?.report.values ?? {},
    };
  }

  // The words and days of a request, checked: { changes }, or { refusal } as
  // [error, message name, values].
  function read(body) {
    const changes = {};
    if (body.text !== undefined) {
      const text = cleanStatus(body.text);
      if (!text || text.length > MAX_STATUS_LENGTH || fillStatus(text, live().values).text.length > MAX_STATUS_LENGTH) {
        return { refusal: ["bad-text", "statusNeedsText", { max: MAX_STATUS_LENGTH }] };
      }
      const [token] = unknownNumbers(text);
      if (token) {
        return { refusal: ["bad-number", "statusUnknownNumber", { token }] };
      }
      changes.text = text;
    }
    if (body.days !== undefined) {
      if (body.days !== null && !(isDayKey(body.days?.first) && isDayKey(body.days?.last))) {
        return { refusal: ["bad-days", "statusBadDays"] };
      }
      changes.days = body.days && { first: body.days.first, last: body.days.last };
    }
    if (body.on !== undefined) {
      if (typeof body.on !== "boolean") {
        return { refusal: ["bad-choice", "statusBadChoice"] };
      }
      changes.on = body.on;
    }
    return { changes };
  }

  const refuse = (reply, [error, name, values]) => reply.code(400).send({ error, ...apiMessage(name, values) });
  const record = (session, what, message) => devActions.record({ userId: session.userId, userName: session.username, action: DevAction.STATUS, details: { what, id: message.id, text: message.text } });

  app.get("/api/dev/status", limit, async (request, reply) => {
    if (!(await requireDeveloper(request, reply))) {
      return reply;
    }
    return { messages: messages.list(), live: live(), max: { text: MAX_STATUS_LENGTH, own: MAX_OWN_STATUSES } };
  });

  app.post("/api/dev/status", limit, async (request, reply) => {
    const session = await requireDeveloper(request, reply);
    if (!session) {
      return reply;
    }
    const { text = "", days = null } = request.body ?? {};
    const { changes, refusal } = read({ text, days });
    if (refusal) {
      return refuse(reply, refusal);
    }
    const message = messages.add(changes);
    if (!message) {
      return refuse(reply, ["too-many", "statusTooMany", { max: MAX_OWN_STATUSES }]);
    }
    record(session, "add", message);
    return { message };
  });

  app.patch("/api/dev/status/:id", limit, async (request, reply) => {
    const session = await requireDeveloper(request, reply);
    if (!session) {
      return reply;
    }
    const { id } = request.params;
    const before = MESSAGE_ID.test(id) ? messages.get(id) : null;
    if (!before) {
      return reply.code(404).send({ error: "not-found" });
    }
    if (request.body?.reset === true) {
      const message = messages.reset(id);
      if (!message) {
        return reply.code(404).send({ error: "not-found" });
      }
      record(session, "reset", message);
      return { message };
    }
    const { changes, refusal } = read(request.body ?? {});
    if (refusal) {
      return refuse(reply, refusal);
    }
    if (Object.keys(changes).length === 0) {
      return refuse(reply, ["bad-choice", "statusBadChoice"]);
    }
    const message = messages.change(id, changes);
    record(session, changes.text === undefined && changes.days === undefined ? (message.on ? "on" : "off") : "edit", message);
    return { message };
  });

  app.delete("/api/dev/status/:id", limit, async (request, reply) => {
    const session = await requireDeveloper(request, reply);
    if (!session) {
      return reply;
    }
    const { id } = request.params;
    const message = MESSAGE_ID.test(id) ? messages.get(id) : null;
    if (!message?.own || !messages.remove(id)) {
      return reply.code(404).send({ error: "not-found" });
    }
    record(session, "delete", message);
    return { deleted: true };
  });
}
