// The dashboard's "Import levels" route: brings members' levels over from
// another bot (leveling/levelImport.js). A dry run answers with what would
// change; the real run saves it.
//
// Registered by buildDashboard (../app.js).

import { normalizeLeveling } from "../../leveling/config.js";
import { fetchMee6, IMPORT_LIMITS, IMPORT_MODES, IMPORT_SOURCES, ImportFailed, ImportMode, ImportProblem, ImportSource, planImport, planRewards, readImportFile } from "../../leveling/levelImport.js";
import { curveInUse } from "../../leveling/ownCurve.js";
import { isModeratorRole } from "../../permissions/moderatorPermissions.js";
import { limitOf } from "../../plans/plans.js";
import { CountedFeature } from "../../stats/featureUse.js";
import { Setting } from "../../settings/guildSettings.js";
import { apiMessage } from "../apiMessages.js";

// Room for the file's text once it's escaped into the JSON body.
const BODY_LIMIT = IMPORT_LIMITS.fileBytes * 2 + 4096;
// What MEE6 answered for a preview is kept this long, so pressing Import saves
// exactly what was previewed and MEE6 is only asked once.
const FETCHED_KEPT_MS = 10 * 60 * 1000;

const PROBLEM_MESSAGES = {
  [ImportProblem.NOT_PUBLIC]: "levelImportNotPublic",
  [ImportProblem.NOT_FOUND]: "levelImportNotFound",
  [ImportProblem.BUSY]: "levelImportBusy",
  [ImportProblem.UNREACHABLE]: "levelImportUnreachable",
  [ImportProblem.TOO_BIG]: "levelImportTooBig",
  [ImportProblem.BAD_FILE]: "levelImportBadFile",
  [ImportProblem.NO_MEMBERS]: "levelImportNoMembers",
};

// Options: discord, levels (LevelStore), guildSettings, and from
// buildDashboard requireGuild, logAction and saveSettings. `readMee6` is
// replaceable for tests.
export function registerLevelImportRoutes(app, { discord, levels, guildSettings, requireGuild, logAction, saveSettings, featureUse = null, readMee6 = fetchMee6, now = Date.now }) {
  const fetched = new Map(); // guildId -> { at, data }
  const running = new Set(); // servers with an import under way

  async function mee6Data(guildId) {
    const kept = fetched.get(guildId);
    if (kept && now() - kept.at < FETCHED_KEPT_MS) {
      return kept.data;
    }
    const data = await readMee6(guildId);
    for (const [id, entry] of fetched) {
      if (now() - entry.at >= FETCHED_KEPT_MS) {
        fetched.delete(id);
      }
    }
    fetched.set(guildId, { at: now(), data });
    return data;
  }

  // { source: "mee6" | "file", file, fileName, mode: "keep" | "replace",
  //   rewards: boolean, dryRun: boolean }
  app.post("/api/guilds/:id/levels/import", { bodyLimit: BODY_LIMIT, config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
    const access = await requireGuild(request, reply, { manage: true });
    if (!access) {
      return reply;
    }
    const { guildId, session } = access;
    const body = request.body && typeof request.body === "object" && !Array.isArray(request.body) ? request.body : {};
    const mode = body.mode ?? ImportMode.KEEP_HIGHER;
    if (!IMPORT_SOURCES.includes(body.source) || !IMPORT_MODES.includes(mode) || (body.dryRun !== undefined && typeof body.dryRun !== "boolean")) {
      return reply.code(400).send({ error: "bad-import", ...apiMessage("levelImportBadFile") });
    }
    const dryRun = body.dryRun !== false;
    if (running.has(guildId)) {
      return reply.code(409).send({ error: "import-running", ...apiMessage("levelImportRunning") });
    }
    running.add(guildId);
    try {
      let data;
      try {
        data = body.source === ImportSource.MEE6 ? await mee6Data(guildId) : readImportFile(body.file, typeof body.fileName === "string" ? body.fileName : "");
      } catch (error) {
        if (error instanceof ImportFailed) {
          return reply.code(error.problem === ImportProblem.BUSY || error.problem === ImportProblem.UNREACHABLE ? 502 : 400).send({ error: error.problem, ...apiMessage(PROBLEM_MESSAGES[error.problem]) });
        }
        throw error;
      }
      const config = normalizeLeveling(guildSettings.get(guildId, Setting.LEVELING));
      const current = levels.allXp(guildId);
      const plan = planImport(data.members, { config: curveInUse(guildId, config), mode, currentXp: (userId) => current.get(userId) ?? 0 });

      const guild = await discord.guild(guildId);
      const roleOf = (id) => guild.roles.find((role) => role.id === id);
      const rewardPlan = planRewards(body.rewards === false ? [] : data.rewards, {
        existing: config.rewards,
        isRewardRole: (id) => {
          const role = roleOf(id);
          return Boolean(role) && id !== guildId && !role.managed && !isModeratorRole(role);
        },
        limit: limitOf(guildId, "levelRewards"),
      });
      const named = (reward) => ({ ...reward, name: roleOf(reward.roleId)?.name ?? reward.name ?? null });
      const answer = {
        dryRun,
        source: body.source,
        mode,
        enabled: config.enabled,
        counts: { ...plan.counts, skipped: data.skipped },
        problems: data.problems,
        top: plan.top,
        rewards: { add: rewardPlan.add.map(named), skipped: rewardPlan.skipped.map(named) },
      };
      if (dryRun) {
        return answer;
      }

      levels.importXp(guildId, plan.rows);
      featureUse?.count(guildId, CountedFeature.LEVEL_IMPORT);
      fetched.delete(guildId);
      if (rewardPlan.add.length > 0) {
        await saveSettings(guildId, guild, { [Setting.LEVELING]: { ...config, rewards: [...config.rewards, ...rewardPlan.add].sort((a, b) => a.level - b.level) } });
      }
      const from = body.source === ImportSource.MEE6 ? "MEE6" : "a file";
      await logAction(guildId, session, `**Levels imported** from ${from}`, [
        `${plan.rows.length} of ${plan.counts.members} members changed (${plan.counts.added} new, ${plan.counts.raised} raised, ${plan.counts.lowered} lowered)`,
        mode === ImportMode.REPLACE ? "Members in the import got exactly the imported level" : "Nobody was lowered",
        ...(rewardPlan.add.length > 0 ? [`${rewardPlan.add.length} level rewards added`] : []),
      ]);
      return answer;
    } finally {
      running.delete(guildId);
    }
  });
}
