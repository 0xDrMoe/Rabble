// The Overview's Setup steps: what a server has set up and what it hasn't.
//
// Shared by the Setup card and by the welcome a server gets the first time
// someone opens its dashboard, so both agree on what "not started" means.
// The step IDs are the ones a server can skip (SETUP_STEPS in
// dashboard/settingsRules.js; tests/setupSteps.test.js keeps the two lists
// the same). No dependencies.

// [{ id, key, done, page }], in the order the card shows them. `key` names the
// step's text, `page` the dashboard page that sets it up.
export function setupSteps(settings = {}) {
  return [
    { id: "logs", key: "setupLogs", done: Boolean(settings.logsChannelId), page: "logging" },
    { id: "serverLog", key: "setupServerLog", done: Boolean(settings.serverLogChannelId), page: "logging" },
    { id: "modLog", key: "setupModLog", done: Boolean(settings.modLogChannelId || settings.logsChannelId), page: "moderation" },
    { id: "modRole", key: "setupModRole", done: (settings.modRoleIds ?? []).length > 0, page: "moderation" },
    { id: "country", key: "setupCountry", done: Boolean(settings.countryChannelId), page: "country" },
    { id: "dashboard", key: "setupDashboard", done: (settings.dashboardRoleIds ?? []).length > 0, page: "access" },
    { id: "automod", key: "setupAutomod", done: Boolean(settings.automod?.enabled), page: "automod" },
    { id: "welcome", key: "setupWelcome", done: Boolean(settings.welcomeChannelId), page: "welcome" },
  ];
}

// Whether anyone has begun setting the server up: a step is done, or someone
// said they don't want one. A server that hasn't is greeted with the quick
// setup; one that has is left alone.
export function setupStarted(settings = {}) {
  const steps = setupSteps(settings);
  const ids = new Set(steps.map((step) => step.id));
  return steps.some((step) => step.done) || (settings.setupSkipped ?? []).some((id) => ids.has(id));
}

// What someone can try once the quick setup is saved, at most MAX_TRIES, so the
// bot does something they can see in Discord before they close the page:
//   - "welcome" or "logs": a sample in the channel they just picked
//   - "tickets": a ticket button for their members, unless one is posted
//   - "audit": /serveraudit, which needs nothing set up
export const MAX_TRIES = 2;
export function thingsToTry(settings = {}) {
  const sample = settings.welcomeChannelId ? "welcome" : settings.logsChannelId ? "logs" : null;
  const ticketButton = Boolean(settings.tickets?.channelId) || (settings.ticketPanels ?? []).some((panel) => panel.channelId);
  return [sample, ticketButton ? null : "tickets", "audit"].filter(Boolean).slice(0, MAX_TRIES);
}
