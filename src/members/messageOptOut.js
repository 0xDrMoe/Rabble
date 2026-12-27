// "Don't keep my messages": a person's own switch, on the website's account
// page only (dashboard/routes/accountPrivacy.js), that keeps their message
// text out of what Rabble stores:
//
//   - the server log keeps no copy of their new messages (logs/serverLog.js),
//     on every server, and
//   - nobody can make a quote of them (the same as /quote opt-out).
//
// It changes what is kept from now on. Copies already kept go on their own
// within 7 days, and nothing is shown or deleted here: that stays by email
// only (members/privacyRequests.js). Turning it off again lets the server log
// keep copies; quotes stay blocked until the person uses /quote opt-in.
//
// On purpose there is no command or button for it in Discord (Moe's rule): it
// is for the person who looks for it, not something shown to a whole server.

import { noAccountPrefs } from "./accountPrefs.js";

// Options: prefs (AccountPrefStore), quoteStore (QuoteStore; optional), now
export function createMessageOptOut({ prefs = noAccountPrefs, quoteStore = null, now = Date.now } = {}) {
  return {
    // Whether this person asked that no copy of their messages is kept.
    isOn: (userId) => Boolean(userId) && prefs.noMessageCopy(String(userId)),
    set(userId, on) {
      prefs.setNoMessageCopy(String(userId), on);
      if (on) {
        quoteStore?.optOut(String(userId), now());
      }
      return Boolean(on);
    },
  };
}

// An opt-out nobody has turned on (tests and code built without one).
export const noMessageOptOut = Object.freeze({ isOn: () => false, set: (userId, on) => Boolean(on) });
