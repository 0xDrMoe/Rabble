// Takes away what an undo plan (undo.js) says can go: first the features are
// switched off, then the channels go, the categories that leaves empty, and
// the roles. One thing at a time.
//
// The preview may be minutes old, so everything is looked at again right
// before it goes, and stays if someone started using it. Whatever is gone is
// forgotten straight away (`forget`), so a run that stops halfway can simply
// be done again. One thing failing doesn't stop the others, only what needs it.

import { RESTJSONErrorCodes } from "discord.js";
import { emptiedCategories, planItems } from "../dashboard/public/templateSelection.js";
import { getDiscordErrorCode } from "../utils/discordErrors.js";
import { createSteps, Failure, LeftAlone } from "./steps.js";
import { opensWith } from "./usage.js";

const GONE_CODES = new Set([RESTJSONErrorCodes.UnknownChannel, RESTJSONErrorCodes.UnknownRole]);

// Someone deleting it first is just as good.
async function unlessGone(work) {
  try {
    await work();
  } catch (error) {
    if (!GONE_CODES.has(getDiscordErrorCode(error))) {
      throw error;
    }
  }
}

// Options:
//   template, plan, chosen   what to take away (`chosen`: selectItems' Set of IDs)
//   guildId
//   discord      { channels, deleteChannel, deleteRole, roleMemberCounts } (dashboard/discordApi.js)
//   switchOff    async (key): puts a feature's settings back; throws LeftAlone if they changed
//   contents     async (item): what's in a channel now, { why } (usage.js channelContents)
//   forget       async ({ ids, features }): what's gone for good
//   reason       for the server's audit log
//   onStep, shouldStop, pauseMs   see steps.js
// Returns { removed: { channels, categories, roles }, features: [key], failed:
// [{ id, name, reason }], stopped }. Doesn't throw when something fails.
export async function removeTemplate({ template, plan, chosen, guildId, discord, switchOff, contents, forget, reason, onStep, shouldStop, pauseMs, logger }) {
  const items = planItems(plan).filter((item) => chosen.has(item.id));
  const isA = (kind) => (item) => item.id.startsWith(`${kind}:`);
  const categories = emptiedCategories(plan, chosen);
  const removed = { channels: 0, categories: 0, roles: 0 };
  const gone = new Set(); // the IDs of what was deleted
  const features = [];
  const warn = (message, item, error) => logger?.warn(message, { guildId, template: template.id, item: item.id, error });
  const steps = createSteps({
    total: items.length + categories.length,
    onStep,
    shouldStop,
    pauseMs,
    onError: (item, error) => warn("Couldn't undo part of a server template", item, error),
  });
  // Something still remembered only shows up on the next undo as gone already.
  const drop = async (item, what) => {
    try {
      await forget(what);
    } catch (error) {
      warn("Couldn't forget part of a server template", item, error);
    }
  };

  for (const item of items.filter(isA("feature"))) {
    if (await steps.run(item, "features", () => switchOff(item.key))) {
      features.push(item.key);
      await drop(item, { features: [item.key] });
    }
  }

  // Deletes one thing, unless a feature that works with it is still on.
  async function take(item, kind, work) {
    if ((item.needs ?? []).some(steps.hasFailed)) {
      steps.skip(item, Failure.NEEDS);
      return;
    }
    if (await steps.run(item, kind, () => unlessGone(work))) {
      removed[kind] += 1;
      gone.add(item.existingId);
      await drop(item, { ids: [item.existingId] });
    }
  }

  steps.startOver();
  for (const item of items.filter(isA("channel"))) {
    await take(item, "channels", async () => {
      if ((await contents(item)).why) {
        throw new LeftAlone(Failure.IN_USE);
      }
      await discord.deleteChannel(guildId, item.existingId, reason);
    });
  }
  for (const category of categories) {
    // Discord would leave its channels loose at the top of the server.
    const isEmpty = !category.channels.some((item) => steps.hasFailed(item.id));
    if (isEmpty) {
      await take(category, "categories", async () => {
        // Kept for a moment by the client, so it can still list what just went.
        const channels = await discord.channels(guildId);
        if (channels.some((channel) => channel.parent_id === category.existingId && !gone.has(channel.id))) {
          throw new LeftAlone(Failure.IN_USE);
        }
        await discord.deleteChannel(guildId, category.existingId, reason);
      });
    }
  }

  steps.startOver();
  // The preview said which channels would do without the role: those that
  // weren't going anyway. Any other one with it in its permissions needs it.
  const staying = new Set([...plan.categories.filter((category) => !categories.includes(category)), ...planItems(plan).filter((item) => !chosen.has(item.id))].map((item) => item.existingId));
  let members = null;
  for (const item of items.filter(isA("role"))) {
    await take(item, "roles", async () => {
      // Asked again: a member may have been given the role since the preview.
      members ??= await discord.roleMemberCounts(guildId, { fresh: true });
      if ((members[item.existingId] ?? 0) > 0) {
        throw new LeftAlone(Failure.IN_USE);
      }
      const channels = await discord.channels(guildId);
      if (channels.some((channel) => !gone.has(channel.id) && !staying.has(channel.id) && opensWith(channel, item.existingId))) {
        throw new LeftAlone(Failure.NEEDS);
      }
      await discord.deleteRole(guildId, item.existingId, reason);
    });
  }

  steps.finish();
  return { removed, features, failed: steps.failed, stopped: steps.stopped };
}
