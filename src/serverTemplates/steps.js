// Works through a list of things to do in a server, one at a time: what
// apply.js makes and what remove.js takes away. One thing going wrong doesn't
// stop the others, until too many in a row do.

import { RESTJSONErrorCodes } from "discord.js";
import { getDiscordErrorCode, isPermissionError } from "../utils/discordErrors.js";

// Something is wrong for good when this many in a row fail.
export const MAX_FAILURES_IN_A_ROW = 3;

// Why something wasn't done, for the page's own words (templateFail_<reason>).
export const Failure = Object.freeze({
  FULL: "full", // the server has as many as Discord allows
  PERMISSION: "permission", // Rabble isn't allowed to
  REFUSED: "refused", // Discord didn't accept it
  NEEDS: "needs", // something it needs wasn't done, or gone
  IN_USE: "inUse", // someone started using or changed it since the preview
  STOPPED: "stopped", // too much went wrong before it, or the dashboard was closing
  UNKNOWN: "unknown",
});

// Thrown by a step that turns out not to be wanted any more (`reason` is one of
// Failure). Noted like a failure, but it's no sign of trouble.
export class LeftAlone extends Error {
  name = "LeftAlone";

  constructor(reason) {
    super(`Left alone: ${reason}`);
    this.reason = reason;
  }
}

const FULL_CODES = new Set([
  RESTJSONErrorCodes.MaximumNumberOfGuildRolesReached,
  RESTJSONErrorCodes.MaximumNumberOfGuildChannelsReached,
  RESTJSONErrorCodes.MaximumNumberOfServerCategoriesReached,
]);

export function failureOf(error) {
  if (error instanceof LeftAlone) {
    return error.reason;
  }
  if (FULL_CODES.has(getDiscordErrorCode(error))) {
    return Failure.FULL;
  }
  if (isPermissionError(error) || error?.status === 403) {
    return Failure.PERMISSION;
  }
  return error?.status === 400 ? Failure.REFUSED : Failure.UNKNOWN;
}

// Options:
//   total        how many steps there are, for the progress bar
//   onStep       ({ done, total, id, name }), called before each step and at the end
//   shouldStop   () => true once the dashboard is closing
//   pauseMs      a breather between steps, so one server doesn't use up the
//                requests every other server's dashboard needs
//   onError      (item, error), for the log
export function createSteps({ total, onStep = () => {}, shouldStop = () => false, pauseMs = 0, onError = () => {} }) {
  const failed = [];
  const failedIds = new Set();
  // Kinds Discord said the server is full of: not worth asking again.
  const full = new Set();
  let done = 0;
  let failuresInARow = 0;
  let stopped = false;
  let gaveUp = false;

  // Marks the next step as started, for the progress bar.
  const begin = (item) => {
    onStep({ done, total, id: item.id, name: item.name ?? null });
    done += 1;
  };
  const fail = (item, reason) => {
    failed.push({ id: item.id, name: item.name ?? null, reason });
    failedIds.add(item.id);
  };

  return {
    // What wasn't done, [{ id, name, reason }].
    failed,
    hasFailed: (id) => failedIds.has(id),
    // Whether it stopped early at any point.
    get stopped() {
      return gaveUp || stopped;
    },

    // Notes a step that can't be done, without trying.
    skip(item, reason) {
      begin(item);
      fail(item, stopped ? Failure.STOPPED : reason);
    },

    // Runs one step ({ id, name } and its kind, such as "channels") and returns
    // what `work` did, or undefined once it's noted why it didn't happen.
    async run(item, kind, work) {
      if (pauseMs > 0 && done > 0 && !stopped && !full.has(kind)) {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
      }
      // Asked after the breather, so nothing more happens once the dashboard is closing.
      stopped ||= shouldStop() || failuresInARow >= MAX_FAILURES_IN_A_ROW;
      if (stopped || full.has(kind)) {
        this.skip(item, Failure.FULL);
        return undefined;
      }
      begin(item);
      try {
        const result = await work();
        failuresInARow = 0;
        return result ?? true;
      } catch (error) {
        const reason = failureOf(error);
        fail(item, reason);
        if (error instanceof LeftAlone) {
          return undefined;
        }
        onError(item, error);
        if (reason === Failure.FULL) {
          full.add(kind);
        } else {
          failuresInARow += 1;
        }
        return undefined;
      }
    },

    // Trouble so far is no reason to skip a part that doesn't need it.
    startOver() {
      gaveUp ||= stopped;
      stopped = shouldStop();
      failuresInARow = 0;
    },

    finish: () => onStep({ done: total, total, id: null, name: null }),
  };
}
