// A level formula of the server's own comes with Pro (ProFeature.LEVEL_CURVE).
// While a server doesn't have it, a saved formula is paused: levels are worked
// out on the standard curve, and on the formula again once the server has Pro.
// Members' XP is the same either way.

import { ProFeature } from "../dashboard/public/proFeatures.js";
import { hasFeature } from "../plans/plans.js";

// Whether the server saved a formula that it can't use right now.
export const formulaPaused = (guildId, config) => Boolean(config.levelFormula) && !hasFeature(guildId, ProFeature.LEVEL_CURVE);

// The leveling settings to work levels out with now. Never save what this
// returns: while the formula is paused, it isn't in there.
export const curveInUse = (guildId, config) => (formulaPaused(guildId, config) ? { ...config, levelFormula: null } : config);
