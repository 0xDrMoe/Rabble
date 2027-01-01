import { ButtonStyle, ChannelType, ComponentType, MessageFlags, PermissionFlagsBits, SnowflakeUtil } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildHoneypotCommandData, createHoneypotCommand, SERVER_COUNT_FOR_MS } from "../src/commands/honeypot.js";
import { AddSource } from "../src/dashboard/public/addSources.js";
import {
  checkHoneypot,
  DEFAULT_TIMEOUT_MINUTES,
  DELETE_MESSAGE_SECONDS,
  describeHoneypot,
  HONEYPOT_ACTIONS,
  HoneypotAction,
  InvalidHoneypot,
  normalizeHoneypot,
  reservedChannels,
} from "../src/honeypot/config.js";
import { CATCH_COOLDOWN_MS, CATCH_WINDOW_MS, createHoneypot, MAX_CATCHES, WARNING_LOOP_MS, WARNING_RETRY_MS, WARNING_VERSION, warningMessage } from "../src/honeypot/honeypot.js";
import { addRabbleLink, caughtHere, honeypotPicture, honeypotServers, RECENT_MS, STATS_BUTTON_ID, statsMessage } from "../src/honeypot/stats.js";
import { SUPPORTED_LANGUAGES, translate } from "../src/i18n/i18n.js";
import { cardSize, MAX_CARD_PARTS, MAX_CARD_TEXT } from "../src/messages/cards.js";
import { CaseAction, CaseStore } from "../src/moderation/caseStore.js";
import { createModerationService } from "../src/moderation/moderationService.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { BotStatsStore } from "../src/stats/botStats.js";
import { discordError, fakeLogger } from "./helpers/fakes.js";
import { BOT_ID, GUILD_ID, STAFF_ROLE_ID, TARGET_ID, fakeGuild, fakeMember } from "./helpers/moderationFakes.js";
import { attention, done } from "./helpers/replies.js";

const TRAP_ID = "800000000000000001";
const OTHER_ID = "800000000000000002";
const RULES_ID = "800000000000000003";
const MOD_LOG_ID = "800000000000000004";
const NOW = 1_800_000_000_000;

const SITE = "https://rabble.example";
const LOOK = String(WARNING_VERSION);
const DAY = 24 * 60 * 60 * 1000;

// Every text in a message, wherever it sits, top to bottom.
function cardText(message) {
  const texts = [];
  const visit = (component) => {
    if (component.type === ComponentType.TextDisplay) {
      texts.push(component.content);
    }
    (component.components ?? []).forEach(visit);
  };
  message.components.forEach(visit);
  return texts.join("\n");
}

// The address of every picture beside a text.
const picturesOf = (message) =>
  message.components.flatMap((container) => container.components ?? []).filter((part) => part.accessory?.type === ComponentType.Thumbnail).map((part) => part.accessory.media.url);

// Every button in a message, wherever it sits.
function buttonsOf(message) {
  const found = [];
  const visit = (component) => {
    if (component.type === ComponentType.Button) {
      found.push(component);
    }
    (component.components ?? []).forEach(visit);
  };
  message.components.forEach(visit);
  return found;
}

describe("honeypot settings", () => {
  const isChannel = (id) => [TRAP_ID, RULES_ID].includes(id);

  it("fills in the defaults and drops what it can't read", () => {
    expect(normalizeHoneypot(undefined)).toEqual({ channelId: null, action: "softban", timeoutMinutes: DEFAULT_TIMEOUT_MINUTES, warning: true });
    expect(normalizeHoneypot({ channelId: "nope", action: "explode", timeoutMinutes: 0, warning: "no" })).toEqual(normalizeHoneypot(null));
    expect(normalizeHoneypot({ channelId: TRAP_ID, action: "ban", timeoutMinutes: 30, warning: false })).toEqual({ channelId: TRAP_ID, action: "ban", timeoutMinutes: 30, warning: false });
  });

  it("checks what the dashboard sends", () => {
    expect(checkHoneypot(null, { isChannel })).toBeNull();
    expect(checkHoneypot({ channelId: null, action: "ban" }, { isChannel })).toBeNull();
    expect(checkHoneypot({ channelId: TRAP_ID, action: "timeout", timeoutMinutes: 60, warning: false }, { isChannel })).toEqual({ channelId: TRAP_ID, action: "timeout", timeoutMinutes: 60, warning: false });
    // Options a page from before they existed doesn't send keep their defaults.
    expect(checkHoneypot({ channelId: TRAP_ID, action: "softban" }, { isChannel })).toEqual({ channelId: TRAP_ID, action: "softban", timeoutMinutes: DEFAULT_TIMEOUT_MINUTES, warning: true });
    for (const bad of [
      "trap",
      { channelId: OTHER_ID, action: "softban" },
      { channelId: TRAP_ID, action: "kick" },
      { channelId: TRAP_ID, action: "timeout", timeoutMinutes: 0 },
      { channelId: TRAP_ID, action: "timeout", timeoutMinutes: 1.5 },
      { channelId: TRAP_ID, action: "softban", warning: "yes" },
    ]) {
      expect(() => checkHoneypot(bad, { isChannel }), JSON.stringify(bad)).toThrow(InvalidHoneypot);
    }
  });

  it("never takes a channel the server already posts in", () => {
    const reserved = reservedChannels({ [Setting.MOD_LOG_CHANNEL]: MOD_LOG_ID, [Setting.WELCOME_CHANNEL]: OTHER_ID, [Setting.HONEYPOT]: { channelId: TRAP_ID } }, [RULES_ID, null, undefined]);
    expect([...reserved].sort()).toEqual([OTHER_ID, RULES_ID, MOD_LOG_ID].sort());
    const check = () => checkHoneypot({ channelId: RULES_ID, action: "softban" }, { isChannel, isReserved: (id) => reserved.has(id) });
    expect(check).toThrow(InvalidHoneypot);
    expect((() => { try { check(); } catch (error) { return error.reserved; } })()).toBe(true);
  });

  it("describes itself for the logs", () => {
    expect(describeHoneypot(null)).toBe("off");
    expect(describeHoneypot({ channelId: TRAP_ID, action: "softban" })).toBe(`<#${TRAP_ID}> · kick and delete recent messages · warning posted`);
    expect(describeHoneypot({ channelId: TRAP_ID, action: "timeout", timeoutMinutes: 90, warning: false })).toBe(`<#${TRAP_ID}> · time out for 90 min · no warning`);
  });
});

describe("the honeypot's warning", () => {
  it("is a card within Discord's limits in every language, for every action", () => {
    for (const language of SUPPORTED_LANGUAGES) {
      for (const action of HONEYPOT_ACTIONS) {
        const message = warningMessage(language, action);
        expect(message.components[0].type).toBe(ComponentType.Container);
        expect(cardSize(message).text).toBeLessThan(MAX_CARD_TEXT);
        expect(cardText(message)).toContain(translate(language, `honeypotWarning_${action}`));
        expect(message.allowedMentions).toEqual({ parse: [] });
        // One button, which says how many were caught here.
        expect(buttonsOf(message)).toEqual([expect.objectContaining({ custom_id: STATS_BUTTON_ID, style: ButtonStyle.Secondary, label: translate(language, "honeypotCountButton", { count: "0" }) })]);
      }
    }
  });

  it("has Rabble's picture beside it and this server's count on the button", () => {
    const message = warningMessage("en", "softban", { count: 1234, picture: honeypotPicture(SITE) });
    expect(picturesOf(message)).toEqual([`${SITE}/honeypot.png?v=1`]);
    expect(buttonsOf(message)[0].label).toBe("Caught here: 1,234");
    expect(picturesOf(warningMessage("en", "softban"))).toEqual([]);
  });
});

describe("the honeypot's numbers", () => {
  const here = { total: 34, recent: 5, lastAt: NOW };
  const everywhere = { caught: 1234567, servers: 1200 };

  it("shows the numbers on one card and what a honeypot is on the next, in every language", () => {
    for (const language of SUPPORTED_LANGUAGES) {
      const number = (value) => new Intl.NumberFormat(language).format(value);
      const does = translate(language, "honeypotDoes_softban");
      const message = statsMessage({ language, here, everywhere, does, clientId: BOT_ID, dashboardUrl: `${SITE}/` });
      expect(message.components.map((component) => component.type)).toEqual([ComponentType.Container, ComponentType.Container]);
      const size = cardSize(message);
      expect(size.text).toBeLessThan(MAX_CARD_TEXT);
      expect(size.parts).toBeLessThanOrEqual(MAX_CARD_PARTS);
      const shown = cardText(message);
      for (const line of [
        translate(language, "honeypotStatsCaught", { count: number(34) }),
        translate(language, "honeypotStatsWeek", { count: number(5) }),
        translate(language, "honeypotStatsLast", { time: `<t:${NOW / 1000}:R>` }),
        translate(language, "honeypotStatsCaught", { count: number(1234567) }),
        translate(language, "honeypotStatsServers", { count: number(1200) }),
        translate(language, "honeypotAboutText"),
        translate(language, "honeypotAboutAction", { action: does }),
        translate(language, "honeypotAboutHacked"),
        translate(language, "honeypotStatsPitch"),
      ]) {
        expect(shown, language).toContain(line);
      }
      expect(picturesOf(message)).toEqual([`${SITE}/honeypot.png?v=1`]);
      expect(buttonsOf(message)).toEqual([
        expect.objectContaining({ style: ButtonStyle.Link, url: `${SITE}/honeypot`, label: translate(language, "honeypotStatsLive") }),
        expect.objectContaining({ style: ButtonStyle.Link, url: `${SITE}/invite?ref=${AddSource.HONEYPOT}`, label: translate(language, "installNudgeAdd") }),
        expect.objectContaining({ style: ButtonStyle.Link, url: `${SITE}/guide?topic=honeypot`, label: translate(language, "honeypotStatsGuide") }),
      ]);
      expect(message.allowedMentions).toEqual({ parse: [] });
    }
  });

  it("leaves out what there is nothing to say about, and never shows a broken number", () => {
    const quiet = cardText(statsMessage({ language: "en", here: { total: 0, recent: 0, lastAt: null }, everywhere: { caught: -4, servers: undefined }, dashboardUrl: SITE }));
    expect(quiet).not.toContain("Last catch");
    expect(quiet).not.toContain("When someone posts there");
    expect(quiet).toContain(translate("en", "honeypotStatsServers", { count: "0" }));
    expect(quiet).not.toMatch(/NaN|undefined|null|-4/);
  });

  it("links straight to Discord when there is no site, and to nothing when it can't", () => {
    expect(addRabbleLink({ clientId: BOT_ID, dashboardUrl: SITE })).toBe(`${SITE}/invite?ref=honeypot`);
    const direct = addRabbleLink({ clientId: BOT_ID });
    expect(direct).toContain(`client_id=${BOT_ID}`);
    const noSite = statsMessage({ language: "en", here, everywhere, clientId: BOT_ID });
    expect(buttonsOf(noSite).map((button) => button.url)).toEqual([direct]);
    expect(picturesOf(noSite)).toEqual([]);

    const bare = statsMessage({ language: "en", here, everywhere });
    expect(addRabbleLink({})).toBeNull();
    expect(buttonsOf(bare)).toEqual([]);
    expect(cardText(bare)).not.toContain(translate("en", "honeypotStatsPitch"));
  });

  it("has no picture Discord couldn't fetch", () => {
    expect(honeypotPicture("http://localhost:3080")).toBeNull();
    expect(honeypotPicture(undefined)).toBeNull();
  });

  it("says nothing about Rabble or other servers for a server's own bot", () => {
    const own = statsMessage({ language: "en", here, everywhere: null, does: translate("en", "honeypotDoes_ban"), clientId: BOT_ID, dashboardUrl: SITE });
    expect(cardText(own)).toContain(translate("en", "honeypotStatsCaught", { count: "34" }));
    expect(cardText(own)).toContain(translate("en", "honeypotAboutText"));
    expect(cardText(own)).not.toContain("Rabble");
    expect(buttonsOf(own)).toEqual([]);
    expect(picturesOf(own)).toEqual([]);
  });

  it("counts a server's own catches, and nothing else, from its cases", () => {
    const cases = new CaseStore();
    const add = (guildId, reason, createdAt) => cases.createCase({ guildId, action: CaseAction.SOFTBAN, userId: TARGET_ID, moderatorId: BOT_ID, reason, createdAt });
    expect(caughtHere(cases, GUILD_ID, NOW)).toEqual({ total: 0, recent: 0, lastAt: null });
    add(GUILD_ID, 'Honeypot · posted in #do-not-post: "hi"', NOW - RECENT_MS - 1);
    add(GUILD_ID, "Honeypot · posted in #50%_off", NOW - DAY);
    add(GUILD_ID, "Automod · Spam", NOW);
    add(GUILD_ID, "They said Honeypot · posted in #x", NOW);
    add(GUILD_ID, undefined, NOW);
    add("100000000000000009", "Honeypot · posted in #trap", NOW);
    expect(caughtHere(cases, GUILD_ID, NOW)).toEqual({ total: 2, recent: 1, lastAt: NOW - DAY });
    expect(caughtHere(undefined, GUILD_ID)).toEqual({ total: 0, recent: 0, lastAt: null });
    cases.close();
  });

  it("counts the servers that have a honeypot switched on", async () => {
    const all = new GuildSettings();
    expect(honeypotServers(all)).toBe(0);
    await all.set("100000000000000001", Setting.HONEYPOT, { channelId: TRAP_ID, action: "ban" });
    await all.set("100000000000000002", Setting.HONEYPOT, { channelId: null });
    await all.set("100000000000000003", Setting.HONEYPOT_POST, { channelId: TRAP_ID, messageId: "910000000000000001" });
    await all.set("100000000000000004", Setting.HONEYPOT, { channelId: OTHER_ID, warning: false });
    expect(honeypotServers(all)).toBe(2);
    // A server the bot was removed from has no honeypot, whatever its settings say.
    expect(honeypotServers(all, { isIn: (guildId) => guildId !== "100000000000000004" })).toBe(1);
  });
});

// A text channel that remembers what was sent, edited and deleted in it.
function fakeChannel(id, { name = "do-not-post", canPost = true, botPermissions = true, lastMessageId = null } = {}) {
  const channel = {
    id,
    name,
    type: ChannelType.GuildText,
    lastMessageId,
    sent: [],
    edited: [],
    deleted: [],
    permissionsFor: (member) => ({
      has: (bits) => {
        if (member?.id === BOT_ID) {
          return botPermissions;
        }
        return [bits].flat().every((bit) => member?.channelPermissions?.includes(bit));
      },
    }),
    send: vi.fn(async (payload) => {
      if (!canPost) {
        throw discordError(50013);
      }
      const message = { id: `91000000000000${String(channel.sent.length).padStart(4, "0")}${id.slice(-1)}`, payload };
      channel.sent.push(message);
      return message;
    }),
    messages: {
      edit: vi.fn(async (messageId, payload) => {
        if (!channel.sent.some((message) => message.id === messageId) || channel.deleted.includes(messageId)) {
          throw discordError(10008);
        }
        channel.edited.push({ id: messageId, payload });
      }),
      delete: vi.fn(async (messageId) => {
        channel.deleted.push(messageId);
      }),
    },
  };
  return channel;
}

let messageCount = 0;
function fakeMessage(guild, member, { channelId = TRAP_ID, content = "free nitro https://scam.example", parentId = null, bot = false, webhookId = null, system = false } = {}) {
  messageCount += 1;
  const channel = guild.channels.cache.get(parentId ?? channelId);
  return {
    id: `8200000000000${String(messageCount).padStart(5, "0")}`,
    inGuild: () => true,
    guild,
    guildId: guild.id,
    client: guild.client,
    channelId,
    channel: parentId ? { id: channelId, parentId, name: "a thread", permissionsFor: channel.permissionsFor } : channel,
    content,
    author: { id: member?.id ?? TARGET_ID, bot },
    member,
    webhookId,
    system,
    delete: vi.fn(async () => {}),
  };
}

describe("the honeypot", () => {
  let time;
  let guild;
  let trap;
  let settings;
  let store;
  let moderation;
  let modLog;
  let botDeletions;
  let honeypot;
  let logger;
  let botStats;

  const setup = async (config = { channelId: TRAP_ID, action: "softban" }) => {
    await settings.set(GUILD_ID, Setting.HONEYPOT, config);
  };
  const member = (id = TARGET_ID, options = {}) => Object.assign(fakeMember(id, options), { bannable: true, moderatable: true, channelPermissions: options.channelPermissions ?? [] });

  beforeEach(() => {
    time = NOW;
    const bot = fakeMember(BOT_ID, { position: 50, permissions: [PermissionFlagsBits.BanMembers, PermissionFlagsBits.ModerateMembers, PermissionFlagsBits.ManageChannels] });
    guild = fakeGuild({ bot });
    guild.client = { user: bot.user };
    guild.members.fetch = vi.fn(async () => {
      throw discordError(10007);
    });
    trap = fakeChannel(TRAP_ID);
    guild.channels.cache.set(TRAP_ID, trap);
    guild.channels.cache.set(OTHER_ID, fakeChannel(OTHER_ID, { name: "general" }));
    settings = new GuildSettings();
    store = new CaseStore();
    logger = fakeLogger();
    moderation = createModerationService({ store, logger, now: () => time });
    vi.spyOn(moderation, "softban");
    vi.spyOn(moderation, "ban");
    vi.spyOn(moderation, "timeout");
    modLog = { post: vi.fn(async (_guild, build) => build()), postCase: vi.fn(async () => {}) };
    botDeletions = { add: vi.fn() };
    botStats = new BotStatsStore();
    honeypot = createHoneypot({ guildSettings: settings, moderation, modLog, logger, botDeletions, botStats, dashboardUrl: SITE, now: () => time });
  });

  afterEach(() => store.close());

  it("kicks whoever posts in the trap, deletes their last hour of messages and tells them why", async () => {
    await setup();
    const spammer = member();
    const message = fakeMessage(guild, spammer);
    expect(await honeypot.messageCreated(message)).toBe(true);

    expect(guild.members.ban).toHaveBeenCalledWith(TARGET_ID, expect.objectContaining({ deleteMessageSeconds: DELETE_MESSAGE_SECONDS }));
    expect(DELETE_MESSAGE_SECONDS).toBe(3600);
    expect(guild.members.unban).toHaveBeenCalledWith(TARGET_ID, expect.any(String));
    expect(botDeletions.add).toHaveBeenCalledWith(message.id);
    const [saved] = store.searchCases(GUILD_ID);
    expect(saved).toMatchObject({ action: CaseAction.SOFTBAN, userId: TARGET_ID, moderatorId: BOT_ID, reason: 'Honeypot · posted in #do-not-post: "free nitro https://scam.example"' });
    const dm = spammer.user.send.mock.calls[0][0].content;
    expect(dm).toContain("You can join again with a new invite.");
    expect(dm).toContain(translate("en", "honeypotDmNote"));
    expect(honeypot.state(GUILD_ID)).toEqual({ recent: 1, paused: false });
  });

  it("bans or times out instead when the server chose that", async () => {
    await setup({ channelId: TRAP_ID, action: "ban" });
    await honeypot.messageCreated(fakeMessage(guild, member()));
    expect(moderation.ban).toHaveBeenCalledWith(expect.objectContaining({ deleteMessageSeconds: DELETE_MESSAGE_SECONDS, dmNote: translate("en", "honeypotDmNote") }));
    expect(guild.members.unban).not.toHaveBeenCalled();

    await setup({ channelId: TRAP_ID, action: "timeout", timeoutMinutes: 30 });
    const other = member("300000000000000021");
    const message = fakeMessage(guild, other);
    expect(await honeypot.messageCreated(message)).toBe(true);
    expect(message.delete).toHaveBeenCalled();
    expect(other.timeout).toHaveBeenCalledWith(30 * 60_000, expect.stringContaining("Honeypot"));
    expect(store.searchCases(GUILD_ID).map((entry) => entry.action)).toEqual([CaseAction.TIMEOUT, CaseAction.BAN]);
  });

  it("counts a thread under the trap channel as the trap", async () => {
    await setup();
    expect(await honeypot.messageCreated(fakeMessage(guild, member(), { channelId: "800000000000000009", parentId: TRAP_ID }))).toBe(true);
    expect(moderation.softban).toHaveBeenCalledTimes(1);
    expect(store.searchCases(GUILD_ID)[0].reason).toContain("#do-not-post");
  });

  it("leaves other channels, bots, webhooks, system messages and staff alone", async () => {
    await setup();
    await settings.set(GUILD_ID, Setting.MOD_ROLES, [STAFF_ROLE_ID]);
    for (const message of [
      fakeMessage(guild, member(), { channelId: OTHER_ID }),
      fakeMessage(guild, member(), { bot: true }),
      fakeMessage(guild, member(), { webhookId: "1" }),
      fakeMessage(guild, member(), { system: true }),
      fakeMessage(guild, member(TARGET_ID, { channelPermissions: [PermissionFlagsBits.ManageMessages] })),
      fakeMessage(guild, member(TARGET_ID, { channelPermissions: [PermissionFlagsBits.Administrator] })),
      fakeMessage(guild, member(TARGET_ID, { roleIds: [STAFF_ROLE_ID] })),
    ]) {
      expect(await honeypot.messageCreated(message)).toBe(false);
      expect(message.delete).not.toHaveBeenCalled();
    }
    expect(moderation.softban).not.toHaveBeenCalled();
    // Off: nothing is a trap.
    await settings.clear(GUILD_ID, Setting.HONEYPOT);
    expect(await honeypot.messageCreated(fakeMessage(guild, member()))).toBe(false);
  });

  it("makes one case of a burst of messages", async () => {
    await setup({ channelId: TRAP_ID, action: "timeout" });
    const spammer = member();
    const second = fakeMessage(guild, spammer);
    await honeypot.messageCreated(fakeMessage(guild, spammer));
    expect(await honeypot.messageCreated(second)).toBe(true);
    expect(second.delete).toHaveBeenCalled();
    expect(moderation.timeout).toHaveBeenCalledTimes(1);
    time += CATCH_COOLDOWN_MS;
    await honeypot.messageCreated(fakeMessage(guild, spammer));
    expect(moderation.timeout).toHaveBeenCalledTimes(2);
  });

  it("only deletes the message of someone who already left", async () => {
    await setup();
    const message = fakeMessage(guild, null);
    expect(await honeypot.messageCreated(message)).toBe(true);
    expect(guild.members.fetch).toHaveBeenCalledWith(TARGET_ID);
    expect(message.delete).toHaveBeenCalled();
    expect(moderation.softban).not.toHaveBeenCalled();
  });

  it("deletes and tells the moderators when it can't act on someone", async () => {
    await setup();
    const above = Object.assign(member(), { bannable: false });
    const message = fakeMessage(guild, above);
    expect(await honeypot.messageCreated(message)).toBe(true);
    expect(message.delete).toHaveBeenCalled();
    expect(moderation.softban).not.toHaveBeenCalled();
    const entry = modLog.post.mock.results[0].value;
    const embed = (await entry).embed.toJSON();
    expect(embed.title).toBe("Honeypot: couldn't act");
    expect(embed.description).toContain("Their top role is above mine");
    expect(embed.footer.text.startsWith("Honeypot")).toBe(true);
    expect(honeypot.state(GUILD_ID).recent).toBe(0);

    // Without the permission itself, it says which one.
    guild.members.me.permissions = { has: () => false };
    time += CATCH_COOLDOWN_MS;
    await honeypot.messageCreated(fakeMessage(guild, member("300000000000000022")));
    expect((await modLog.post.mock.results[1].value).embed.toJSON().description).toContain("**Ban Members**");
    expect(moderation.softban).not.toHaveBeenCalled();
  });

  it("deletes the message when Discord refuses the action", async () => {
    await setup();
    guild.members.ban.mockRejectedValueOnce(discordError(50013));
    const message = fakeMessage(guild, member());
    expect(await honeypot.messageCreated(message)).toBe(true);
    expect(message.delete).toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
    expect(store.searchCases(GUILD_ID)).toEqual([]);
    expect(honeypot.state(GUILD_ID).recent).toBe(0);
  });

  it("pauses itself instead of emptying a server, and starts again on its own", async () => {
    await setup();
    for (let index = 0; index < MAX_CATCHES; index += 1) {
      await honeypot.messageCreated(fakeMessage(guild, member(`3000000000000001${String(index).padStart(2, "0")}`)));
    }
    expect(moderation.softban).toHaveBeenCalledTimes(MAX_CATCHES);
    expect(honeypot.state(GUILD_ID)).toEqual({ recent: MAX_CATCHES, paused: true });

    const spared = [fakeMessage(guild, member("300000000000000201")), fakeMessage(guild, member("300000000000000202"))];
    for (const message of spared) {
      expect(await honeypot.messageCreated(message)).toBe(true);
      expect(message.delete).toHaveBeenCalled();
    }
    expect(moderation.softban).toHaveBeenCalledTimes(MAX_CATCHES);
    // The moderators are told once.
    expect(modLog.post).toHaveBeenCalledTimes(1);
    expect((await modLog.post.mock.results[0].value).embed.toJSON().title).toBe("Honeypot paused");

    time += CATCH_WINDOW_MS;
    await honeypot.messageCreated(fakeMessage(guild, member("300000000000000203")));
    expect(moderation.softban).toHaveBeenCalledTimes(MAX_CATCHES + 1);
    expect(honeypot.state(GUILD_ID).paused).toBe(false);
    // Only the people it removed are counted, never the ones it spared.
    expect(botStats.honeypotCaught()).toBe(MAX_CATCHES + 1);
  });

  it("counts each catch for the statistics, and only a catch", async () => {
    await setup();
    expect(botStats.honeypotCaught()).toBe(0);
    await honeypot.messageCreated(fakeMessage(guild, member()));
    // The same burst again, staff, another channel, someone it can't act on, a refused action.
    await honeypot.messageCreated(fakeMessage(guild, member()));
    await honeypot.messageCreated(fakeMessage(guild, member("300000000000000041", { roles: [STAFF_ROLE_ID], channelPermissions: [PermissionFlagsBits.ManageMessages] })));
    await honeypot.messageCreated(fakeMessage(guild, member("300000000000000042"), { channelId: OTHER_ID }));
    await honeypot.messageCreated(fakeMessage(guild, Object.assign(member("300000000000000043"), { bannable: false })));
    guild.members.ban.mockRejectedValueOnce(discordError(50013));
    await honeypot.messageCreated(fakeMessage(guild, member("300000000000000044")));
    expect(botStats.honeypotCaught()).toBe(1);

    await setup({ channelId: TRAP_ID, action: "timeout", timeoutMinutes: 10 });
    await honeypot.messageCreated(fakeMessage(guild, member("300000000000000045")));
    expect(botStats.honeypotCaught()).toBe(2);
  });

  it("still removes someone when the count can't be kept", async () => {
    const broken = { countHoneypotCatch: vi.fn(() => { throw new Error("database is locked"); }) };
    const other = createHoneypot({ guildSettings: settings, moderation, modLog, logger, botDeletions, botStats: broken, now: () => time });
    await setup();
    expect(await other.messageCreated(fakeMessage(guild, member()))).toBe(true);
    expect(broken.countHoneypotCatch).toHaveBeenCalledTimes(1);
    expect(moderation.softban).toHaveBeenCalledTimes(1);
    expect(store.searchCases(GUILD_ID)).toHaveLength(1);
  });

  describe("keeps its warning in the channel", () => {
    const post = () => settings.get(GUILD_ID, Setting.HONEYPOT_POST);

    it("posts it, and only again when something changed", async () => {
      await setup();
      await honeypot.sweep([guild]);
      expect(trap.sent).toHaveLength(1);
      expect(cardText(trap.sent[0].payload)).toContain(translate("en", "honeypotWarning_softban"));
      expect(post()).toEqual({ channelId: TRAP_ID, action: "softban", language: "en", look: LOOK, count: 0, messageId: trap.sent[0].id });
      expect(buttonsOf(trap.sent[0].payload).map((button) => button.custom_id)).toEqual([STATS_BUTTON_ID]);
      await honeypot.sweep([guild]);
      await honeypot.syncWarning(guild);
      expect(trap.sent).toHaveLength(1);
      expect(trap.messages.edit).not.toHaveBeenCalled();
    });

    it("rewords it when the action or the server's language changes", async () => {
      await setup();
      await honeypot.syncWarning(guild);
      await setup({ channelId: TRAP_ID, action: "ban" });
      await honeypot.sweep([guild]);
      expect(trap.sent).toHaveLength(1);
      expect(cardText(trap.edited[0].payload)).toContain(translate("en", "honeypotWarning_ban"));
      guild.preferredLocale = "de";
      await honeypot.sweep([guild]);
      expect(cardText(trap.edited[1].payload)).toContain(translate("de", "honeypotWarning_ban"));
      expect(post()).toMatchObject({ action: "ban", language: "de", messageId: trap.sent[0].id });
    });

    it("brings a warning with an older look up to date, without posting again", async () => {
      await setup();
      await honeypot.syncWarning(guild);
      const { look: _look, count: _count, ...before } = post();
      await settings.set(GUILD_ID, Setting.HONEYPOT_POST, before);

      await honeypot.sweep([guild]);
      expect(trap.sent).toHaveLength(1);
      expect(trap.edited).toHaveLength(1);
      expect(trap.edited[0].id).toBe(trap.sent[0].id);
      expect(buttonsOf(trap.edited[0].payload).map((button) => button.custom_id)).toEqual([STATS_BUTTON_ID]);
      expect(post()).toEqual({ ...before, look: LOOK, count: 0 });
      // Once is enough.
      await honeypot.sweep([guild]);
      expect(trap.edited).toHaveLength(1);
    });

    it("replaces a warning that another bot posted, since it can't edit that one", async () => {
      await setup();
      const theirs = "910000000000000999";
      await settings.set(GUILD_ID, Setting.HONEYPOT_POST, { channelId: TRAP_ID, action: "softban", language: "en", messageId: theirs });
      trap.messages.edit.mockRejectedValueOnce(discordError(50005));

      await honeypot.sweep([guild]);
      expect(trap.deleted).toEqual([theirs]);
      expect(trap.sent).toHaveLength(1);
      expect(post()).toEqual({ channelId: TRAP_ID, action: "softban", language: "en", look: LOOK, count: 0, messageId: trap.sent[0].id });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("leaves Rabble's picture off for a server's own bot, and keeps the button", async () => {
      await setup();
      await honeypot.syncWarning(guild);
      expect(picturesOf(trap.sent[0].payload)).toHaveLength(1);
      const own = createHoneypot({ guildSettings: settings, moderation, modLog, logger, botDeletions, dashboardUrl: SITE, ownBot: true, now: () => time });
      await own.sweep([guild]);
      expect(trap.sent).toHaveLength(1);
      expect(picturesOf(trap.edited[0].payload)).toEqual([]);
      expect(buttonsOf(trap.edited[0].payload).map((button) => button.custom_id)).toEqual([STATS_BUTTON_ID]);
      expect(post().look).toBe(`${LOOK}-plain`);
      await own.sweep([guild]);
      expect(trap.edited).toHaveLength(1);
    });

    it("keeps the count on the button up to date, with one edit for a wave of catches", async () => {
      await setup();
      await honeypot.sweep([guild]);
      for (const id of ["300000000000000061", "300000000000000062", "300000000000000063"]) {
        await honeypot.messageCreated(fakeMessage(guild, member(id)));
      }
      // Catching someone never waits for the warning.
      expect(trap.edited).toHaveLength(0);
      const counted = vi.spyOn(store, "casesStartingWith");
      await honeypot.sweep([guild]);
      expect(trap.edited).toHaveLength(1);
      expect(buttonsOf(trap.edited[0].payload)[0].label).toBe(translate("en", "honeypotCountButton", { count: "3" }));
      expect(post().count).toBe(3);
      // A quiet sweep asks the database nothing.
      await honeypot.sweep([guild]);
      expect(trap.edited).toHaveLength(1);
      expect(counted).toHaveBeenCalledTimes(1);

      // A restarted bot reads the same number from the cases.
      const again = createHoneypot({ guildSettings: settings, moderation, modLog, logger, botDeletions, dashboardUrl: SITE, now: () => time });
      await again.sweep([guild]);
      expect(trap.edited).toHaveLength(1);
    });

    it("moves with the channel and comes down when the honeypot or the warning is switched off", async () => {
      await setup();
      await honeypot.syncWarning(guild);
      const first = trap.sent[0].id;
      const second = fakeChannel(OTHER_ID, { name: "trap-2" });
      guild.channels.cache.set(OTHER_ID, second);
      await setup({ channelId: OTHER_ID, action: "softban" });
      await honeypot.sweep([guild]);
      expect(trap.deleted).toEqual([first]);
      expect(second.sent).toHaveLength(1);
      expect(post().channelId).toBe(OTHER_ID);

      await setup({ channelId: OTHER_ID, action: "softban", warning: false });
      await honeypot.sweep([guild]);
      expect(second.deleted).toEqual([second.sent[0].id]);
      expect(post()).toBeUndefined();

      await setup({ channelId: OTHER_ID, action: "softban" });
      await honeypot.syncWarning(guild);
      expect(second.sent).toHaveLength(2);
      await settings.clear(GUILD_ID, Setting.HONEYPOT);
      await honeypot.sweep([guild]);
      expect(second.deleted).toContain(second.sent[1].id);
      expect(post()).toBeUndefined();
    });

    it("posts it again when someone deletes it, but doesn't fight something that clears the channel", async () => {
      await setup();
      await honeypot.syncWarning(guild);
      // Another message being deleted changes nothing.
      await honeypot.messageDeleted({ id: "1", guild });
      expect(trap.sent).toHaveLength(1);

      time += WARNING_LOOP_MS;
      await honeypot.messageDeleted({ id: trap.sent[0].id, guild });
      expect(trap.sent).toHaveLength(2);
      expect(post().messageId).toBe(trap.sent[1].id);

      // Deleted again right away: wait before trying once more.
      await honeypot.messageDeleted({ id: trap.sent[1].id, guild });
      await honeypot.sweep([guild]);
      expect(trap.sent).toHaveLength(2);
      expect(post()).toBeUndefined();
      time += WARNING_RETRY_MS;
      await honeypot.sweep([guild]);
      expect(trap.sent).toHaveLength(3);
    });

    it("posts a new one when the old one is gone by the time it is reworded", async () => {
      await setup();
      await honeypot.syncWarning(guild);
      trap.deleted.push(trap.sent[0].id);
      await setup({ channelId: TRAP_ID, action: "timeout" });
      await honeypot.syncWarning(guild);
      expect(trap.sent).toHaveLength(2);
      expect(post()).toMatchObject({ action: "timeout", messageId: trap.sent[1].id });
    });

    it("waits an hour after it couldn't post, instead of trying every sweep", async () => {
      const closed = fakeChannel(TRAP_ID, { canPost: false });
      guild.channels.cache.set(TRAP_ID, closed);
      await setup();
      await honeypot.sweep([guild]);
      await honeypot.sweep([guild]);
      expect(closed.send).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      time += WARNING_RETRY_MS;
      await honeypot.sweep([guild]);
      expect(closed.send).toHaveBeenCalledTimes(2);
    });

    it("switches the honeypot off when its channel is deleted", async () => {
      await setup();
      await honeypot.syncWarning(guild);
      await honeypot.channelDeleted({ id: OTHER_ID, guildId: GUILD_ID });
      expect(settings.get(GUILD_ID, Setting.HONEYPOT)).toBeDefined();
      await honeypot.channelDeleted({ id: TRAP_ID, guildId: GUILD_ID });
      expect(settings.get(GUILD_ID, Setting.HONEYPOT)).toBeUndefined();
      expect(post()).toBeUndefined();
    });
  });

  describe("/honeypot", () => {
    let command;
    const interaction = (subcommand, options = {}, { canManage = true } = {}) => ({
      locale: "en-US",
      guild,
      guildId: GUILD_ID,
      client: guild.client,
      user: { id: "300000000000000010", tag: "admin" },
      memberPermissions: { has: () => canManage },
      inCachedGuild: () => true,
      options: {
        getSubcommand: () => subcommand,
        getChannel: () => options.channel ?? null,
        getString: () => options.action ?? null,
        getInteger: () => options.minutes ?? null,
        getBoolean: () => options.warning ?? null,
      },
      deferred: false,
      replied: false,
      deferReply: vi.fn(async function defer() {
        this.deferred = true;
      }),
      reply: vi.fn(async () => {}),
      editReply: vi.fn(async () => {}),
    });
    const replyOf = (sent) => (sent.reply.mock.calls[0] ?? sent.editReply.mock.calls[0])[0].content;

    beforeEach(() => {
      command = createHoneypotCommand({ guildSettings: settings, honeypot, moderation, botStats, dashboardUrl: SITE, logger, now: () => time });
      guild.channels.create = vi.fn(async ({ name }) => {
        const made = fakeChannel("800000000000000077", { name });
        guild.channels.cache.set(made.id, made);
        return made;
      });
    });

    it("builds the command", () => {
      const data = buildHoneypotCommandData();
      expect(data.options.map((option) => option.name)).toEqual(["set", "off", "show"]);
      expect(data.options[0].options.map((option) => option.name)).toEqual(["channel", "action", "minutes", "warning"]);
      expect(data.options[0].options[1].choices.map((choice) => choice.value)).toEqual(HONEYPOT_ACTIONS);
      expect(BigInt(data.default_member_permissions)).toBe(PermissionFlagsBits.ManageGuild);
    });

    it("is for people who manage the server", async () => {
      expect(await command.execute(interaction("set", {}, { canManage: false }))).toMatchObject({ key: "modNoPermission" });
      expect(settings.get(GUILD_ID, Setting.HONEYPOT)).toBeUndefined();
    });

    it("makes a channel at the top, switches the honeypot on and posts the warning", async () => {
      const sent = interaction("set");
      expect(await command.execute(sent)).toMatchObject({ status: "success", key: "honeypotSetMade" });
      expect(guild.channels.create).toHaveBeenCalledWith(expect.objectContaining({ name: "do-not-post", type: ChannelType.GuildText, position: 0 }));
      expect(settings.get(GUILD_ID, Setting.HONEYPOT)).toEqual({ channelId: "800000000000000077", action: "softban", timeoutMinutes: DEFAULT_TIMEOUT_MINUTES, warning: true });
      expect(guild.channels.cache.get("800000000000000077").sent).toHaveLength(1);
      expect(sent.deferReply).toHaveBeenCalled();
      expect(replyOf(sent)).toBe(done(translate("en", "honeypotSetMade", { channel: "<#800000000000000077>", action: translate("en", "honeypotDoes_softban") })));
    });

    it("takes a picked channel, keeps it on later changes, and warns when people post there", async () => {
      const busy = fakeChannel(OTHER_ID, { name: "general", lastMessageId: SnowflakeUtil.generate({ timestamp: time - 60_000 }).toString() });
      guild.channels.cache.set(OTHER_ID, busy);
      const sent = interaction("set", { channel: busy, action: "ban" });
      expect(await command.execute(sent)).toMatchObject({ key: "honeypotSet" });
      expect(replyOf(sent)).toContain(attention(translate("en", "honeypotBusy", { channel: `<#${OTHER_ID}>` })));
      expect(settings.get(GUILD_ID, Setting.HONEYPOT)).toMatchObject({ channelId: OTHER_ID, action: "ban" });

      // Changing only what happens keeps the channel, and says nothing about posts.
      const changed = interaction("set", { action: "timeout", minutes: 45, warning: false });
      expect(await command.execute(changed)).toMatchObject({ key: "honeypotSet" });
      expect(guild.channels.create).not.toHaveBeenCalled();
      expect(settings.get(GUILD_ID, Setting.HONEYPOT)).toEqual({ channelId: OTHER_ID, action: "timeout", timeoutMinutes: 45, warning: false });
      expect(replyOf(changed)).toBe(done(translate("en", "honeypotSet", { channel: `<#${OTHER_ID}>`, action: translate("en", "honeypotDoes_timeout", { duration: "45m" }) })));
      // The warning came down with `warning: false`.
      expect(busy.deleted).toEqual([busy.sent[0].id]);
    });

    it("refuses channels the server already posts in, and what the bot can't do", async () => {
      guild.rulesChannelId = RULES_ID;
      guild.channels.cache.set(RULES_ID, fakeChannel(RULES_ID, { name: "rules" }));
      expect(await command.execute(interaction("set", { channel: guild.channels.cache.get(RULES_ID) }))).toMatchObject({ status: "refused", key: "honeypotSpecialChannel" });
      await settings.set(GUILD_ID, Setting.MOD_LOG_CHANNEL, TRAP_ID);
      expect(await command.execute(interaction("set", { channel: trap }))).toMatchObject({ key: "honeypotSpecialChannel" });
      await settings.clear(GUILD_ID, Setting.MOD_LOG_CHANNEL);

      guild.channels.cache.set(OTHER_ID, fakeChannel(OTHER_ID, { botPermissions: false }));
      expect(await command.execute(interaction("set", { channel: guild.channels.cache.get(OTHER_ID) }))).toMatchObject({ key: "honeypotNeedsChannelAccess" });

      guild.members.me.permissions = { has: (bit) => bit !== PermissionFlagsBits.BanMembers && bit !== PermissionFlagsBits.ManageChannels };
      expect(await command.execute(interaction("set", { channel: trap }))).toMatchObject({ key: "honeypotNeedsPermission", values: { permission: "Ban Members" } });
      // A timeout needs another permission, and no channel to pick means making one.
      expect(await command.execute(interaction("set", { action: "timeout" }))).toMatchObject({ key: "honeypotNeedsManageChannels" });
      expect(settings.get(GUILD_ID, Setting.HONEYPOT)).toBeUndefined();

      guild.members.me.permissions = { has: () => true };
      guild.channels.create.mockRejectedValueOnce(discordError(50013));
      expect(await command.execute(interaction("set"))).toMatchObject({ status: "failed", key: "honeypotCreateFailed" });
    });

    it("shows what it does and how many it caught, and switches off", async () => {
      expect(await command.execute(interaction("show"))).toMatchObject({ key: "honeypotShowOff" });
      expect(await command.execute(interaction("off"))).toMatchObject({ status: "refused", key: "honeypotOffAlready" });
      await command.execute(interaction("set", { channel: trap }));
      await honeypot.messageCreated(fakeMessage(guild, member()));
      await moderation.warn({ guild, member: member("300000000000000030"), moderator: guild.client.user, reason: "Automod · Spam" });

      const shown = interaction("show");
      expect(await command.execute(shown)).toMatchObject({ key: "honeypotShow", values: { count: 1 } });
      expect(replyOf(shown)).toBe(
        translate("en", "honeypotShow", { channel: `<#${TRAP_ID}>`, action: translate("en", "honeypotDoes_softban"), warning: "yes", count: 1 }),
      );

      expect(await command.execute(interaction("off"))).toMatchObject({ status: "success", key: "honeypotOff" });
      expect(settings.get(GUILD_ID, Setting.HONEYPOT)).toBeUndefined();
      expect(trap.deleted).toEqual([trap.sent[0].id]);
    });

    describe("the statistics button", () => {
      const press = (locale = "en-US") => ({ locale, guild, guildId: GUILD_ID, applicationId: BOT_ID, user: { id: "300000000000000050" }, reply: vi.fn(async () => {}) });
      const answer = (pressed) => pressed.reply.mock.calls[0][0];

      it("answers only the person who pressed it, with this server's numbers and everyone's", async () => {
        await setup();
        await settings.set("100000000000000009", Setting.HONEYPOT, { channelId: OTHER_ID, action: "ban" });
        await honeypot.messageCreated(fakeMessage(guild, member()));
        await honeypot.messageCreated(fakeMessage(guild, member("300000000000000051")));
        // Caught in another server.
        botStats.countHoneypotCatch();

        const button = command.components[STATS_BUTTON_ID];
        const pressed = press();
        // Nothing to log: anyone may look at the numbers.
        expect(await button.handle(pressed)).toBeUndefined();
        const sent = answer(pressed);
        expect(sent.flags & MessageFlags.Ephemeral).toBe(MessageFlags.Ephemeral);
        expect(sent.flags & MessageFlags.IsComponentsV2).toBe(MessageFlags.IsComponentsV2);
        const shown = cardText(sent);
        expect(shown).toContain(translate("en", "honeypotStatsCaught", { count: "2" }));
        expect(shown).toContain(translate("en", "honeypotStatsWeek", { count: "2" }));
        expect(shown).toContain(translate("en", "honeypotStatsCaught", { count: "3" }));
        expect(shown).toContain(translate("en", "honeypotStatsServers", { count: "2" }));
        expect(shown).toContain(translate("en", "honeypotAboutAction", { action: translate("en", "honeypotDoes_softban") }));
        expect(buttonsOf(sent).map((link) => link.url)).toEqual([`${SITE}/honeypot`, `${SITE}/invite?ref=honeypot`, `${SITE}/guide?topic=honeypot`]);
        // Nobody is named, and no server either.
        expect(JSON.stringify(sent)).not.toContain(TARGET_ID);
        expect(JSON.stringify(sent)).not.toContain(GUILD_ID);
      });

      it("keeps to this server on a server's own bot", async () => {
        await setup();
        const own = createHoneypotCommand({ guildSettings: settings, honeypot, moderation, botStats, dashboardUrl: SITE, ownBot: true, logger, now: () => time });
        const pressed = press();
        await own.components[STATS_BUTTON_ID].handle(pressed);
        expect(cardText(answer(pressed))).not.toContain(translate("en", "honeypotStatsEverywhere"));
        expect(buttonsOf(answer(pressed))).toEqual([]);
      });

      it("answers in the language of whoever pressed it", async () => {
        const pressed = press("de");
        await command.components[STATS_BUTTON_ID].handle(pressed);
        expect(cardText(answer(pressed))).toContain(translate("de", "honeypotAboutText"));
      });

      it("counts the servers once a minute at most", async () => {
        await setup();
        const button = command.components[STATS_BUTTON_ID];
        const first = press();
        await button.handle(first);
        expect(cardText(answer(first))).toContain(translate("en", "honeypotStatsServers", { count: "1" }));

        await settings.set("100000000000000009", Setting.HONEYPOT, { channelId: OTHER_ID });
        const soon = press();
        await button.handle(soon);
        expect(cardText(answer(soon))).toContain(translate("en", "honeypotStatsServers", { count: "1" }));

        time += SERVER_COUNT_FOR_MS;
        const later = press();
        await button.handle(later);
        expect(cardText(answer(later))).toContain(translate("en", "honeypotStatsServers", { count: "2" }));
      });

      it("leaves out servers the bot is no longer in", async () => {
        await setup();
        await settings.set("100000000000000009", Setting.HONEYPOT, { channelId: OTHER_ID });
        const pressed = { ...press(), client: { guilds: { cache: new Map([[GUILD_ID, guild]]) } } };
        await command.components[STATS_BUTTON_ID].handle(pressed);
        expect(cardText(answer(pressed))).toContain(translate("en", "honeypotStatsServers", { count: "1" }));
      });

      it("shows zero instead of failing when there is nothing to count with", async () => {
        const bare = createHoneypotCommand({ guildSettings: settings, honeypot, moderation, logger, now: () => time });
        const pressed = press();
        await bare.components[STATS_BUTTON_ID].handle(pressed);
        expect(cardText(answer(pressed))).toContain(translate("en", "honeypotStatsCaught", { count: "0" }));
        expect(buttonsOf(answer(pressed)).map((link) => link.url)).toEqual([expect.stringContaining(`client_id=${BOT_ID}`)]);
      });
    });
  });
});
