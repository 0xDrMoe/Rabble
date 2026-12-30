// Makes what a plan (plan.js) says is missing: first the roles, then the
// categories and channels, then the features that use them. One thing at a
// time and in order, since Discord lists new roles and channels in the order
// they're made.
//
// Whatever is made is remembered straight away (`remember`), so a run that
// stops halfway (Discord refuses, the dashboard restarts) can simply be done
// again: it finds what it made and adds the rest. One thing failing doesn't
// stop the others, only what needs it.

import { ChannelType, PermissionFlagsBits } from "discord.js";
import { hexToInt } from "../colors/colors.js";
import { newCategories } from "../dashboard/public/templateSelection.js";
import { membersCanSee } from "../permissions/apiPermissions.js";
import { channelOverwrites } from "./overwrites.js";
import { ItemStatus } from "./plan.js";
import { createSteps, Failure, failureOf } from "./steps.js";
import { ChannelKind } from "./templates.js";

const TYPE_OF_KIND = {
  [ChannelKind.TEXT]: ChannelType.GuildText,
  [ChannelKind.ANNOUNCEMENT]: ChannelType.GuildAnnouncement,
  [ChannelKind.FORUM]: ChannelType.GuildForum,
  [ChannelKind.VOICE]: ChannelType.GuildVoice,
};

const bitsOf = (names) => names.reduce((bits, name) => bits | PermissionFlagsBits[name], 0n);

// Options:
//   template, plan, chosen   what to add (`chosen`: selectItems' Set of IDs)
//   server         { guildId, guild, channels, botId, botBits }, what the plan was made from
//   staffRoleIds   the server's own moderator roles, when it has any
//   discord        { createRole, createChannel } (dashboard/discordApi.js)
//   setUp          { [Feature]: async (made) => {} }, each switching a feature on (see below)
//   remember       async (kind, key, id): saves the ID of what was made ("channels" or "roles")
//   reason         for the server's audit log
//   onStep, shouldStop, pauseMs   see steps.js
// Returns { made: { channels, categories, roles }, added: [{ id, name }] (the
// channels and roles among them), features: [key], failed: [{ id, name, reason }],
// stopped }. Doesn't throw when something fails.
export async function applyTemplate({
  template,
  plan,
  chosen,
  server,
  staffRoleIds = [],
  discord,
  setUp,
  remember,
  reason,
  onStep,
  shouldStop,
  pauseMs,
  logger,
}) {
  const { guildId, botId, botBits } = server;
  const planned = plan.categories.flatMap((category) => category.channels);
  const idsOf = (items) => new Map(items.filter((item) => item.status === ItemStatus.KEPT).map((item) => [item.key, item.existingId]));
  const roleIds = idsOf(plan.roles);
  const channelIds = idsOf(planned);
  // What a template made, now or in an earlier run, rather than the server itself.
  const own = new Set([...plan.roles, ...planned].filter((item) => item.ours).map((item) => item.id));

  const made = { channels: 0, categories: 0, roles: 0 };
  const added = [];
  const features = [];

  const roles = template.roles.map((spec) => ({ spec, item: plan.roles.find((item) => item.key === spec.key) })).filter(({ item }) => item && chosen.has(item.id));
  const wanted = plan.features.filter((feature) => chosen.has(feature.id));
  const total = roles.length + newCategories(plan, chosen).length + planned.filter((item) => chosen.has(item.id)).length + wanted.length;
  const steps = createSteps({
    total,
    onStep,
    shouldStop,
    pauseMs,
    onError: (item, error) => logger?.warn("Couldn't add part of a server template", { guildId, template: template.id, item: item.id, error }),
  });

  // Forgetting something only means a later run goes by its name instead.
  const keep = async (kind, key, id) => {
    try {
      await remember(kind, key, id);
    } catch (error) {
      logger?.warn("Couldn't save what a server template made", { guildId, template: template.id, key, error });
    }
  };

  // --- Roles, highest first --------------------------------------------------
  for (const { spec, item } of roles) {
    const role = await steps.run(item, "roles", () =>
      discord.createRole(
        guildId,
        {
          name: spec.name,
          // Left out, Discord would give the role @everyone's permissions.
          permissions: String(bitsOf(item.permissions)),
          colors: { primary_color: spec.color ? hexToInt(spec.color) : 0 },
          hoist: spec.hoist === true,
          mentionable: spec.mentionable === true,
        },
        reason,
      ),
    );
    if (role) {
      made.roles += 1;
      added.push({ id: item.id, name: item.name });
      roleIds.set(spec.key, role.id);
      own.add(item.id);
      await keep("roles", spec.key, role.id);
    }
  }

  // Who gets into the team's channels: the server's own moderators, else the
  // Moderator role if moderators are being set up now, and the template's
  // other team roles, unless they only share a name with one of its.
  const team = new Set(staffRoleIds);
  for (const spec of template.roles.filter((entry) => entry.staff)) {
    const belongs = spec.moderator ? chosen.has("feature:moderators") : own.has(`role:${spec.key}`);
    if (belongs && roleIds.has(spec.key)) {
      team.add(roleIds.get(spec.key));
    }
  }

  // --- Categories and their channels -----------------------------------------
  const overwritesFor = (access, parent) =>
    channelOverwrites({
      access,
      guildId,
      botId,
      botBits,
      staffRoleIds: [...team],
      parent,
      parentIsPrivate: Boolean(parent) && !membersCanSee(parent, { guildId, roles: server.guild.roles ?? [], staffRoleIds: [...team] }),
    });

  async function createChannel(spec, kind, { parentId, overwrites }) {
    const create = (type) =>
      discord.createChannel(
        guildId,
        {
          name: spec.name,
          type,
          parent_id: parentId,
          ...(overwrites ? { permission_overwrites: overwrites } : {}),
          ...(spec.topic ? { topic: spec.topic } : {}),
          ...(type === ChannelType.GuildForum && spec.tags ? { available_tags: spec.tags } : {}),
          ...(type === ChannelType.GuildForum && spec.reaction ? { default_reaction_emoji: { emoji_id: null, emoji_name: spec.reaction } } : {}),
        },
        reason,
      );
    try {
      return await create(TYPE_OF_KIND[kind]);
    } catch (error) {
      // Announcement channels and forums need a Community server. If Discord
      // doesn't take one after all, a text channel does the same job.
      if ((kind === ChannelKind.ANNOUNCEMENT || kind === ChannelKind.FORUM) && failureOf(error) === Failure.REFUSED) {
        return create(ChannelType.GuildText);
      }
      throw error;
    }
  }

  for (const category of plan.categories) {
    const spec = template.categories.find((entry) => entry.key === category.key);
    const items = category.channels.filter((item) => chosen.has(item.id));
    if (items.length === 0) {
      continue;
    }
    const existing = server.channels.find((channel) => channel.id === category.existingId) ?? null;
    let parentId = existing?.id;
    if (!parentId) {
      const overwrites = overwritesFor(category.access, null);
      const created = await steps.run(category, "categories", () =>
        discord.createChannel(guildId, { name: spec.name, type: ChannelType.GuildCategory, ...(overwrites ? { permission_overwrites: overwrites } : {}) }, reason),
      );
      if (created) {
        made.categories += 1;
        parentId = created.id;
        await keep("channels", category.id, created.id);
      }
    }
    for (const item of items) {
      if (!parentId) {
        // Loose channels at the top of the server would be worse than none.
        steps.skip(item, Failure.NEEDS);
        continue;
      }
      const channelSpec = spec.channels.find((entry) => entry.key === item.key);
      const channel = await steps.run(item, "channels", () => createChannel(channelSpec, item.kind, { parentId, overwrites: overwritesFor(channelSpec.access, existing) }));
      if (channel) {
        made.channels += 1;
        added.push({ id: item.id, name: item.name });
        channelIds.set(item.key, channel.id);
        own.add(item.id);
        await keep("channels", item.key, channel.id);
      }
    }
  }

  // --- Features ----------------------------------------------------------------
  // Trouble with the channels is no reason to skip the features that don't
  // need them.
  steps.startOver();
  const context = {
    // The channel a feature works in: the template's, or the server's own
    // that takes its place. Null when there is none.
    channelId: (key) => channelIds.get(key) ?? null,
    roleId: (key) => roleIds.get(key) ?? null,
    // The same, but only one a template made: what may be handed out or
    // written to without having been asked about.
    ownChannelId: (key) => (own.has(`channel:${key}`) ? channelIds.get(key) : null),
    ownRoleId: (key) => (own.has(`role:${key}`) ? roleIds.get(key) : null),
    staffRoleIds: [...team],
  };
  for (const feature of wanted) {
    const ready = feature.needs.every((id) => !steps.hasFailed(id)) && (!feature.needsAny || feature.needsAny.some((id) => roleIds.has(id.slice("role:".length))));
    if (!ready) {
      steps.skip(feature, Failure.NEEDS);
      continue;
    }
    if (await steps.run(feature, "features", () => setUp[feature.key](context))) {
      features.push(feature.key);
    }
  }
  steps.finish();
  return { made, added, features, failed: steps.failed, stopped: steps.stopped };
}
