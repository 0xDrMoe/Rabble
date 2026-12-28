// How close a server is to its plan's limits, for the usage meters on its
// Overview: what it has of each counted thing, what its plan allows and what
// Pro would allow. Only things Pro gives more of are listed, fullest first.

import { colorsOf } from "../colors/colors.js";
import { panelsOf } from "../community/rolePanels.js";
import { countFeeds } from "../feeds/feeds.js";
import { limitOf, limitPlanOf } from "../plans/plans.js";
import { Setting } from "../settings/guildSettings.js";
import { normalizeCounters } from "../stats/statsCounters.js";
import { extraPanels } from "../tickets/panels.js";
import { PLAN_LIMITS, proRaises } from "./public/planLimits.js";
import { settingCounts } from "./settingsRules.js";

// A meter turns up from this share of a limit: before that there's nothing to say.
export const NEAR_LIMIT = 0.8;

// Options: guildSettings and the stores that hold counted things (each may be
// left out; its things then aren't listed), logger.
export function createPlanUsage({ guildSettings, feeds = null, formFeeds = null, scheduledMessages = null, applications = null, economy = null, logger = null }) {
  // What isn't a saved setting: key -> how many the server has.
  const stored = {
    feeds: feeds && ((guildId) => countFeeds(feeds, guildId)),
    formFeeds: formFeeds && ((guildId) => formFeeds.count(guildId)),
    scheduledMessages: scheduledMessages && ((guildId) => scheduledMessages.count(guildId)),
    applicationForms: applications && ((guildId) => applications.forms(guildId).length),
    shopItems: economy && ((guildId) => economy.items(guildId).length),
    rolePanels: (guildId) => panelsOf(guildSettings, guildId).length,
    colorRoles: (guildId) => colorsOf(guildSettings, guildId).length,
    statCounters: (guildId) => normalizeCounters(guildSettings.get(guildId, Setting.STATS_COUNTERS)).length,
    // The main panel is always there; only added ones count as in use.
    ticketPanels: (guildId) => {
      const extras = extraPanels(guildSettings, guildId).length;
      return extras > 0 ? extras + 1 : 0;
    },
  };

  // [{ key, used, limit, pro }] for everything the server has at least one of
  // and Pro would raise, fullest first. Never throws: a count that can't be
  // read is left out.
  return function planUsage(guildId) {
    const plan = limitPlanOf(guildId);
    const counts = settingCounts((setting) => guildSettings.get(guildId, setting) ?? null);
    for (const [key, count] of Object.entries(stored)) {
      if (!count) {
        continue;
      }
      try {
        counts[key] = count(guildId);
      } catch (error) {
        logger?.warn?.("Couldn't count a plan limit's use", { guildId, key, error });
      }
    }
    return Object.entries(counts)
      .filter(([key, used]) => used > 0 && proRaises(plan, key))
      .map(([key, used]) => ({ key, used, limit: limitOf(guildId, key), pro: PLAN_LIMITS[key].pro }))
      .sort((a, b) => b.used / b.limit - a.used / a.limit || a.key.localeCompare(b.key));
  };
}
