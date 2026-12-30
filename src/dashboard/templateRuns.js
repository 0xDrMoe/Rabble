// The server templates being added or undone right now, over the whole
// dashboard: one at a time per server. A run goes on in the background after
// the request that started it was answered, and the page asks how far it is.

import { apiMessage } from "./apiMessages.js";

// How long a finished run can still be read, for whoever has the page open.
const KEEP_RUN_MS = 30 * 60 * 1000;
// Runs at the same time: they share one allowance of Discord requests with
// every page that is open.
export const MAX_RUNS = 4;
const MAX_ITEMS = 200;
// How long looking at a server may take before a run starts. Discord can keep
// the dashboard waiting for minutes (a rate limit, a slow answer). The page
// would hang on that and then be told it failed, with the run starting behind
// it a moment later. So past this the person is told to try again, and
// whatever the look finds out afterwards starts nothing.
export const START_WAIT_MS = 20_000;
const LATE = Symbol("late");

// The ticked items of a request to start one, or null if it has none.
export function itemsOf(request) {
  const items = request.body?.items;
  return Array.isArray(items) && items.length <= MAX_ITEMS && items.every((id) => typeof id === "string") ? items : null;
}

export function createTemplateRuns(app, { logger, startWaitMs = START_WAIT_MS }) {
  const runs = new Map(); // guildId → the last run there, as the page gets it (see start)
  const starting = new Set(); // servers whose run is being checked
  const jobs = new Set();
  let closing = false;
  // A restart lets the step at hand finish and writes down what was done. Runs
  // are told to stop as soon as closing starts: onClose only comes once every
  // open request is answered.
  app.addHook("preClose", async () => {
    closing = true;
  });
  app.addHook("onClose", async () => {
    await Promise.allSettled([...jobs]);
  });

  return {
    isClosing: () => closing,

    // The run going on in a server, or the one that finished a moment ago.
    of(guildId) {
      const run = runs.get(guildId);
      if (run?.finishedAt && Date.now() - run.finishedAt > KEEP_RUN_MS) {
        runs.delete(guildId);
        return null;
      }
      return run ?? null;
    },

    // Answers a request to start a run. `prepare` checks it and resolves to
    // what to do about it, as a function: answer why not, or call start() and
    // answer with the run. That is only called if the check was done in time
    // (START_WAIT_MS). No other run can begin in this server meanwhile.
    async claim(guildId, reply, prepare) {
      if (runs.get(guildId)?.state === "running" || starting.has(guildId)) {
        return reply.code(409).send({ error: "running", ...apiMessage("templateRunning") });
      }
      if (jobs.size + starting.size >= MAX_RUNS || closing) {
        return reply.code(503).send({ error: "busy", ...apiMessage("templateBusy") });
      }
      starting.add(guildId);
      let timer;
      const late = new Promise((resolve) => {
        timer = setTimeout(resolve, startWaitMs, LATE);
      });
      try {
        const checking = prepare();
        const answer = await Promise.race([checking, late]);
        if (answer === LATE) {
          // What it finds out later, or fails on, is of no use to anyone now.
          checking.catch(() => {});
          logger.warn("Looking at a server before a template run took too long", { guildId, waitedMs: startWaitMs });
          return reply.code(503).send({ error: "discord-unavailable", ...apiMessage("templateNoAnswer") });
        }
        return answer();
      } finally {
        clearTimeout(timer);
        starting.delete(guildId);
      }
    },

    // Runs `work(run)` in the background and returns the run. `work` keeps it up
    // to date: `result` is what it has before anything is done.
    start(guildId, { undo = false, template, total, result }, work) {
      const run = { undo, template: template.id, state: "running", startedAt: Date.now(), finishedAt: null, done: 0, total, current: null, ...result, features: [], failed: [], stopped: false };
      runs.set(guildId, run);
      const job = work(run)
        .catch((error) => {
          logger.error(undo ? "Undoing a server template crashed" : "Adding a server template crashed", { guildId, template: template.id, error });
          Object.assign(run, { state: "failed", finishedAt: Date.now(), current: null });
        })
        .finally(() => jobs.delete(job));
      jobs.add(job);
      return run;
    },

    // For steps.js: shows how far a run is.
    progressOf: (run) => ({ done, total, id, name }) => Object.assign(run, { done, total, current: id ? { id, name } : null }),
  };
}
