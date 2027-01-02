// The bot's status under its name in Discord: a message that changes every
// minute, mixing live numbers (servers, members, commands run, uptime) with
// butterfly lines and a few for the time of year. Which messages there are is
// up to the bot's developers (stats/statusMessages.js, /dev/status).
//
// Only totals for the whole bot are shown, rounded down, the same ones the
// site's landing page shows. Nothing about one server or one person.
//
// BOT_STATUS=off in .env turns it off (the bot then shows no status). A custom
// bot never rotates: it isn't Rabble and these aren't its numbers.

import { fillStatus, MAX_STATUS_LENGTH, showsOn, statusDay } from "../dashboard/public/statusText.js";

// Discord allows 5 status changes in 20 seconds; one a minute is far below it.
export const ROTATE_EVERY_MS = 60_000;

const DAY_MS = 24 * 60 * 60 * 1000;

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1, roundingMode: "floor" });

// 950 → "950", 12 480 → "12.4K": rounded down, so a status never claims more.
export function shortNumber(value) {
  return compact.format(Math.floor(value));
}

// Whether the status rotates (BOT_STATUS in .env; on unless it says off).
export function statusRotationOn(env = process.env) {
  return !["off", "false", "0", "no"].includes((env.BOT_STATUS ?? "").trim().toLowerCase());
}

// A total worth showing: a real one, and at least `least`.
const total = (value, least) => (Number.isFinite(value) && value >= least ? shortNumber(value) : null);

// What each live number in a message says right now ({servers} and so on, see
// public/statusText.js), or null while it is missing or nothing to boast
// about: messages with it are skipped then. `stats` has servers, members,
// commandsRun, cases, tickets, uptimePercent, ping, musicPlayers, upSince,
// version and site; any of them may be missing.
export function statusValues(stats = {}, now = Date.now()) {
  const { uptimePercent, ping, upSince, version, site } = stats;
  const daysUp = Number.isFinite(upSince) ? Math.floor((now - upSince) / DAY_MS) : 0;
  return {
    servers: total(stats.servers, 2),
    members: total(stats.members, 2),
    commands: total(stats.commandsRun, 10),
    cases: total(stats.cases, 2),
    tickets: total(stats.tickets, 2),
    uptime: Number.isFinite(uptimePercent) && uptimePercent >= 99 ? String(uptimePercent) : null,
    ping: Number.isFinite(ping) && ping >= 1 && ping <= 150 ? String(Math.round(ping)) : null,
    music: total(stats.musicPlayers, 2),
    days: daysUp >= 2 ? String(daysUp) : null,
    version: version || null,
    site: site || null,
  };
}

// The messages that can be shown with these numbers today, filled in: [{ id, text }].
export function statusChoices(messages, values, now = Date.now()) {
  const day = statusDay(now);
  return messages
    .filter((message) => message.on && showsOn(message.days, day))
    .map(({ id, text }) => ({ id, ...fillStatus(text, values) }))
    .filter(({ text, missing }) => missing.length === 0 && text.length > 0 && text.length <= MAX_STATUS_LENGTH)
    .map(({ id, text }) => ({ id, text }));
}

// Shows one message at a time, each once before any comes back, in a new order
// every round, with fresh numbers each time. The messages are read on every
// turn too, so a developer's change is out within a minute.
//
//   messages()     the messages (StatusMessageStore.list)
//   read()         the bot's numbers right now (see statusValues)
//   show(text)     puts the text up as the bot's status, or takes it down (null)
//   report(state)  { text, values }, for the Developer page: what is up now
//                  (null: nothing) and what the numbers say. Optional.
//
// Options: everyMs, random and now (tests).
export function createStatusRotation({ messages, read, show, report = () => {}, logger, everyMs = ROTATE_EVERY_MS, random = Math.random, now = Date.now }) {
  let timer = null;
  // The messages already shown this round, by id: their text changes with the numbers.
  let seen = new Set();
  // The one showing now: { id, text }, or null.
  let current = null;

  // The next message: one not shown this round, and never the same twice in a row.
  function pick(choices) {
    let fresh = choices.filter(({ id }) => !seen.has(id));
    if (fresh.length === 0) {
      seen = new Set();
      fresh = choices.length > 1 ? choices.filter(({ id }) => id !== current?.id) : choices;
    }
    return fresh[Math.floor(random() * fresh.length)] ?? null;
  }

  // Shows the next message. Returns its text, or null when there is none to show.
  function next() {
    try {
      const at = now();
      const values = statusValues(read(), at);
      const choice = pick(statusChoices(messages(), values, at));
      if (choice) {
        show(choice.text);
        seen.add(choice.id);
      } else if (current) {
        // The last message was switched off or deleted.
        show(null);
      }
      current = choice;
      report({ text: choice?.text ?? null, values });
      return choice?.text ?? null;
    } catch (error) {
      // Not connected for a moment, or a number couldn't be read: the next turn tries again.
      logger?.warn("Couldn't change the bot's status", { error });
      return null;
    }
  }

  return {
    next,

    get current() {
      return current?.text ?? null;
    },

    // Shows a message now and a new one every `everyMs`. Starting twice restarts it.
    start() {
      this.stop();
      next();
      timer = setInterval(next, everyMs);
      timer.unref?.();
    },

    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}
