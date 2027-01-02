// "What was missing?": the reasons someone can pick after Rabble was removed
// from a server they manage. Shared by the page that asks (dashboard.js
// showRemoved), the route that saves the answer (routes/removed.js) and the
// Developer page's card. Each has a text in every language (goneReason_<id>).
// No dependencies: the server uses this file too.

export const RemovalReason = Object.freeze({
  TRYING: "trying", // only having a look
  MISSING: "missing", // a feature they wanted isn't there
  HARD: "hard", // too much work to set up
  BROKEN: "broken", // something didn't work
  OTHER_BOT: "otherBot", // staying with another bot
  PRICE: "price", // what they wanted needs Pro
  OTHER: "other",
});
// In the order the page shows them.
export const REMOVAL_REASONS = Object.freeze(Object.values(RemovalReason));

// The longest optional text that goes with a reason.
export const MAX_REMOVAL_NOTE = 500;
