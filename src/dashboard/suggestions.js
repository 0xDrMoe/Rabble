// Which features fit a server, for the "Suggested for this server" card on
// its Overview (public/featureSuggestions.js has the list).
//
// A feature is suggested only where it isn't in use yet AND something about
// the server says it would be: staff roles for applications, leveling for the
// economy, logged bans for appeals. The page says that reason next to each
// suggestion. Everything is read from what the server already saved; nothing
// is asked of Discord beyond the server the page loads anyway.

import { normalizeAppeals } from "../appeals/config.js";
import { AuditHistory } from "../audit/history.js";
import { panelsOf } from "../community/rolePanels.js";
import { normalizeLeveling } from "../leveling/config.js";
import { isModeratorRole } from "../permissions/moderatorPermissions.js";
import { templateState } from "../serverTemplates/state.js";
import { Setting } from "../settings/guildSettings.js";
import { extraPanels, mainPanel } from "../tickets/panels.js";
import { SUGGESTION_IDS } from "./public/featureSuggestions.js";
import { setupSteps } from "./public/setupSteps.js";

// A template is suggested while at most this many Setup steps are done.
export const FEW_STEPS = 2;
// Level import: leveling is on, the server isn't tiny, and fewer than one
// member in this many has any XP (so levels here have only just started).
export const IMPORT_MIN_MEMBERS = 20;
export const IMPORT_RANKED_SHARE = 10;
// Reaction role move: this many roles members could pick, and no role panel.
export const MANY_PICKABLE_ROLES = 6;
// Ban appeals: from this many logged bans.
export const SOME_BANS = 3;
// Server audit: from this many roles there is something to audit.
export const ROLES_WORTH_AUDIT = 8;

// One rule per suggestion: the reason it fits ({ why, values }), or null.
// `why` names the reason's text on the page (suggestWhy_<id>_<why>). A fact
// that couldn't be read is null, and then its suggestion isn't made.
const RULES = {
  templates: (facts) => (facts.templateUsed === false && facts.setupDone <= FEW_STEPS ? { why: "setup", values: { done: facts.setupDone, total: facts.setupTotal } } : null),
  applications: (facts) => {
    if (facts.applicationForms !== 0) {
      return null;
    }
    return facts.teamRoles ? { why: "team" } : facts.tickets ? { why: "tickets" } : null;
  },
  economy: (facts) => (facts.economy === false && facts.leveling ? { why: "leveling" } : null),
  levelImport: (facts) =>
    facts.leveling && facts.rankedMembers !== null && facts.memberCount !== null && facts.memberCount >= IMPORT_MIN_MEMBERS && facts.rankedMembers * IMPORT_RANKED_SHARE < facts.memberCount
      ? { why: "fresh" }
      : null,
  // Community servers have Discord's Onboarding, which the Roles page recommends instead.
  reactionMove: (facts) => (facts.rolePanels === 0 && !facts.community && facts.pickableRoles >= MANY_PICKABLE_ROLES ? { why: "roles", values: { count: facts.pickableRoles } } : null),
  appeals: (facts) => (!facts.appeals && facts.bans !== null && facts.bans >= SOME_BANS ? { why: "bans", values: { count: facts.bans } } : null),
  birthdays: (facts) => (!facts.birthdays && facts.welcome ? { why: "welcome" } : null),
  serverAudit: (facts) => (facts.auditRun === false && facts.roles >= ROLES_WORTH_AUDIT ? { why: "roles", values: { count: facts.roles } } : null),
};

// [{ id, why, values }] for every suggestion that fits, in the order of
// SUGGESTIONS. Pure: `facts` is everything it goes by.
export function fittingSuggestions(facts) {
  return SUGGESTION_IDS.flatMap((id) => {
    const fit = RULES[id](facts);
    return fit ? [{ id, why: fit.why, values: fit.values ?? {} }] : [];
  });
}

// Options: guildSettings, and the stores that say whether a feature is in use
// (each may be left out; its suggestion then isn't made): applications
// (ApplicationStore), economy (EconomyStore), levels (LevelStore), cases
// (CaseStore), audits (AuditHistory, or a database to open one on), logger.
export function createSuggestions({ guildSettings, applications = null, economy = null, levels = null, cases = null, audits = null, logger = null }) {
  const auditHistory = audits && typeof audits.lastRun !== "function" ? new AuditHistory(audits) : audits;
  // A count that can't be read is null: unknown, so nothing is suggested from it.
  const read = (guildId, what, count) => {
    try {
      return count();
    } catch (error) {
      logger?.warn?.("Couldn't read a fact for the feature suggestions", { guildId, what, error });
      return null;
    }
  };

  // What the rules go by. `guild` is Discord's server object (roles, features,
  // approximate_member_count).
  function factsFor(guildId, guild) {
    const get = (setting) => guildSettings.get(guildId, setting) ?? null;
    const steps = setupSteps(guildSettings.all(guildId));
    const roles = (guild?.roles ?? []).filter((role) => role.id !== guildId && !role.managed);
    return {
      setupDone: steps.filter((step) => step.done).length,
      setupTotal: steps.length,
      templateUsed: read(guildId, "templates", () => templateState(guildSettings, guildId).last !== null),
      teamRoles: [Setting.MOD_ROLES, Setting.STAFF_ROLES].some((setting) => (get(setting) ?? []).length > 0),
      tickets: Boolean(mainPanel(guildSettings, guildId).channelId) || extraPanels(guildSettings, guildId).some((panel) => panel.channelId),
      applicationForms: applications ? read(guildId, "applications", () => applications.forms(guildId).length) : null,
      leveling: normalizeLeveling(get(Setting.LEVELING)).enabled,
      economy: economy ? read(guildId, "economy", () => economy.config(guildId).enabled === true) : null,
      rankedMembers: levels ? read(guildId, "levels", () => levels.count(guildId)) : null,
      memberCount: Number.isFinite(guild?.approximate_member_count) ? guild.approximate_member_count : null,
      rolePanels: panelsOf(guildSettings, guildId).length,
      community: Array.isArray(guild?.features) && guild.features.includes("COMMUNITY"),
      pickableRoles: roles.filter((role) => !isModeratorRole(role)).length,
      roles: roles.length,
      appeals: normalizeAppeals(get(Setting.APPEALS)).enabled,
      bans: cases ? read(guildId, "cases", () => Number(cases.countGuildCases(guildId).ban ?? 0)) : null,
      welcome: [Setting.WELCOME_CHANNEL, Setting.WELCOME_DM, Setting.WELCOME_DM_EMBED].some((setting) => Boolean(get(setting))),
      birthdays: Boolean(get(Setting.BIRTHDAYS)),
      auditRun: auditHistory ? read(guildId, "audits", () => auditHistory.lastRun(guildId) > 0) : null,
    };
  }

  // The suggestions that fit this server, hidden ones included (the page
  // leaves those out, and can bring them back). Never throws: the server's
  // page isn't worth failing for a suggestion.
  function suggestionsFor(guildId, guild) {
    try {
      return fittingSuggestions(factsFor(guildId, guild));
    } catch (error) {
      logger?.warn?.("Couldn't work out the feature suggestions", { guildId, error });
      return [];
    }
  }

  return { factsFor, suggestionsFor };
}
