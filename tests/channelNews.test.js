// Rabble news in servers' staff channels (src/news/channelNews.js).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PermissionFlagsBits } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGuildScope } from "../src/guilds/guildScope.js";
import { SUPPORTED_LANGUAGES } from "../src/i18n/i18n.js";
import { AccountPrefStore } from "../src/members/accountPrefs.js";
import { createChannelNews } from "../src/news/channelNews.js";
import { channelNewsMessage } from "../src/news/newsMessages.js";
import { createNewsSender } from "../src/news/newsSender.js";
import { NEWS_GAP_MS, NewsStatus, NewsStore } from "../src/news/newsStore.js";
import { turnUpdatesOff } from "../src/news/updatesChoice.js";
import { automaticGuildIds, UPDATES_REPORT } from "../src/news/updatesServers.js";
import { setPermissionReportSink } from "../src/permissions/botAccess.js";
import { featureNeeds } from "../src/permissions/featureNeeds.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { BotHealthStore } from "../src/stats/botHealth.js";
import { closeDatabase, openDatabase, SCHEMA_VERSION } from "../src/storage/database.js";
import { channel, communityApi, communityGuild, GENERAL, hidden, letIn, staffChannel, UPDATES } from "./helpers/communityServer.js";
import { fakeLogger } from "./helpers/fakes.js";
import { dashboardSource } from "./helpers/pageSource.js";
import { G1, G2, OTHER, proDashboard, USER } from "./helpers/proDashboard.js";

const G3 = "900000000000000003";
const STAFF = "800000000000000001";
const OTHER_CHANNEL = "800000000000000002";
const DASHBOARD = "https://rabble.example";
const POST_BITS = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.EmbedLinks;

describe("news posts for staff channels", () => {
  it("are finished when saved, wait per server, and never go anywhere as a test", () => {
    const store = new NewsStore();
    const post = store.queue({ title: "T", body: "B", createdBy: USER, dm: false, guildIds: [G1, G2, G1] });
    expect(post).toMatchObject({ site: false, dm: false, channels: true, status: NewsStatus.SENT, audience: 0, channelAudience: 2, channelSent: 0, channelFailed: 0, channelWaiting: 2 });
    // No DMs to send, and the DMs' own day isn't used up.
    expect(store.next()).toBeNull();
    expect(store.nextAllowedAt()).toBe(0);
    expect(store.waitingGuilds(post.id)).toEqual([G1, G2]);
    const test = store.queue({ title: "T", body: "B", onlyUser: USER, createdBy: USER, audience: 1, guildIds: [G1] });
    expect(test).toMatchObject({ channels: false, channelAudience: 0, channelWaiting: 0 });
    const plain = store.queue({ title: "T", body: "B", createdBy: USER, dm: false, site: true });
    expect(plain).toMatchObject({ channels: false, channelAudience: 0 });
  });

  it("go out at most once a day, on their own clock", () => {
    let time = Date.UTC(2026, 11, 30);
    const store = new NewsStore(":memory:", { now: () => time });
    expect(store.channelsNextAllowedAt()).toBe(0);
    // Stopped before any server got it: the day is still free.
    const stopped = store.queue({ title: "T", body: "B", createdBy: USER, dm: false, guildIds: [G1] });
    expect(store.channelsNextAllowedAt()).toBe(time + NEWS_GAP_MS);
    expect(store.cancel(stopped.id)).toBe(true);
    expect(store.get(stopped.id)).toMatchObject({ status: NewsStatus.CANCELLED, channelWaiting: 0 });
    expect(store.channelsNextAllowedAt()).toBe(0);
    // Stopped after one server got it: it counts.
    const partly = store.queue({ title: "T", body: "B", createdBy: USER, dm: false, guildIds: [G1, G2] });
    expect(store.takeGuild(partly.id, G1)).toBe(true);
    store.channelDone(partly.id, true);
    expect(store.cancel(partly.id)).toBe(true);
    expect(store.takeGuild(partly.id, G2)).toBe(false);
    expect(store.cancel(partly.id)).toBe(false);
    expect(store.channelsNextAllowedAt()).toBe(time + NEWS_GAP_MS);
    // A post by DM doesn't wait for it, and the other way round.
    expect(store.nextAllowedAt()).toBe(0);
    time += NEWS_GAP_MS;
    expect(store.channelsNextAllowedAt()).toBe(0);
  });

  it("give up on servers nobody could reach for a day", () => {
    let time = Date.UTC(2026, 11, 30);
    const store = new NewsStore(":memory:", { now: () => time });
    const post = store.queue({ title: "T", body: "B", createdBy: USER, dm: false, guildIds: [G1, G2] });
    store.takeGuild(post.id, G1);
    store.channelDone(post.id, true);
    time += NEWS_GAP_MS - 1;
    expect(store.waitingPosts().map((entry) => entry.id)).toEqual([post.id]);
    time += 1;
    expect(store.waitingPosts()).toEqual([]);
    expect(store.get(post.id)).toMatchObject({ status: NewsStatus.SENT, channelSent: 1, channelFailed: 1, channelWaiting: 0 });
  });

  it("keep the posts from before staff channels as they were", async () => {
    const folder = await mkdtemp(join(tmpdir(), "rabble-news-"));
    const file = join(folder, "bot.db");
    closeDatabase(openDatabase(file));
    const old = new DatabaseSync(file);
    old.exec("DROP TABLE news_channel_queue");
    for (const column of ["channels", "channel_audience", "channel_sent", "channel_failed"]) {
      old.exec(`ALTER TABLE news_posts DROP COLUMN ${column}`);
    }
    old.exec(`
      INSERT INTO news_posts (title, body, created_by, created_at, status, audience, sent, site, dm) VALUES ('Old', 'B', '${USER}', 1, 'sent', 5, 5, 1, 1);
      PRAGMA user_version = 108;
    `);
    old.close();
    const db = openDatabase(file);
    expect(db.prepare("PRAGMA user_version").get().user_version).toBe(SCHEMA_VERSION);
    expect(new NewsStore(db).list()).toMatchObject([{ title: "Old", site: true, dm: true, sent: 5, channels: false, channelAudience: 0, channelWaiting: 0 }]);
    closeDatabase(db);
    await rm(folder, { recursive: true, force: true });
  });
});

describe("the message in a staff channel", () => {
  const buttonsOf = (message) => message.components.flatMap((row) => row.toJSON().components).map((button) => button.url ?? button.custom_id);

  it("says what it is, why it's there and where to turn it off, and pings nobody", () => {
    const message = channelNewsMessage({ title: "Hello", body: "**New** things.", link: "https://rabble.bot/changelog" }, { dashboardUrl: DASHBOARD, guildId: G1 });
    const embed = message.embeds[0].toJSON();
    expect(embed).toMatchObject({ title: "Hello", description: "**New** things.", author: { name: "Rabble updates" } });
    expect(embed.footer.text).toContain("this server chose this channel");
    expect(embed.footer.text).toContain("Turn them off on the dashboard or with /settings clear.");
    expect(buttonsOf(message)).toEqual(["https://rabble.bot/changelog", `${DASHBOARD}/g/${G1}/logging`]);
    expect(message.allowedMentions).toEqual({ parse: [] });
    expect(message.content).toBeUndefined();
  });

  it("says so when the server never chose the channel", () => {
    const message = channelNewsMessage({ title: "T", body: "B", link: null }, { dashboardUrl: DASHBOARD, guildId: G1, automatic: true });
    const { text } = message.embeds[0].toJSON().footer;
    expect(text).toContain("hasn't chosen a channel");
    expect(text).toContain("Discord posts for its moderators");
    expect(text).toContain("Turn them off on the dashboard or with /settings clear.");
    expect(buttonsOf(message)).toEqual([`${DASHBOARD}/g/${G1}/logging`]);
  });

  it("has no row of buttons without a link or a dashboard", () => {
    expect(channelNewsMessage({ title: "T", body: "B", link: null }).components).toEqual([]);
  });

  it.each(SUPPORTED_LANGUAGES)("names both places to turn it off in %s", (language) => {
    for (const automatic of [false, true]) {
      const { text } = channelNewsMessage({ title: "T", body: "B", link: null }, { language, automatic }).embeds[0].toJSON().footer;
      expect(text).toMatch(/dashboard|panel|tableau de bord|painel|لوحة التحكم/i);
      expect(text).toContain("/settings clear");
    }
  });
});

describe("posting in staff channels", () => {
  let db;
  let guildSettings;
  let store;
  let logger;
  let guilds;
  let news;

  // A server the bot is in, with a staff channel and another one.
  function addGuild(id, { allowed = POST_BITS, locale = "en-US", available = true } = {}) {
    const guild = { id, name: id, preferredLocale: locale, available, members: {}, channels: { cache: new Map() } };
    guild.members.me = { permissions: { has: () => false, bitfield: 0n } };
    for (const channelId of [STAFF, OTHER_CHANNEL]) {
      const has = (wanted) => [wanted].flat().every((bit) => (allowed & bit) === bit);
      guild.channels.cache.set(channelId, { id: channelId, guild, isTextBased: () => true, permissionsFor: () => ({ has, bitfield: allowed }), send: vi.fn(async () => {}) });
    }
    guilds.set(id, guild);
    return guild;
  }
  const sentIn = (guildId, channelId = STAFF) => guilds.get(guildId).channels.cache.get(channelId).send;
  const createNews = () => createChannelNews({ client: { guilds: { cache: guilds } }, guildSettings, store, logger, dashboardUrl: DASHBOARD, wait: async () => {} });
  const queue = (...guildIds) => store.queue({ title: "Hello", body: "Something new.", createdBy: USER, dm: false, guildIds });

  beforeEach(async () => {
    db = openDatabase();
    guildSettings = new GuildSettings(db);
    store = new NewsStore(db);
    logger = fakeLogger();
    guilds = new Map();
    news = createNews();
  });
  afterEach(() => {
    useGuildScope(null);
    setPermissionReportSink(null);
    closeDatabase(db);
  });

  it("posts once in each server that picked a channel, and nowhere else", async () => {
    addGuild(G1);
    addGuild(G2);
    addGuild(G3, { locale: "de" });
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    await guildSettings.set(G3, Setting.UPDATES_CHANNEL, OTHER_CHANNEL);
    // Even if a server that never picked a channel ended up on the list, it gets nothing.
    const post = queue(G1, G2, G3);
    expect(await news.sweep()).toBe(2);
    expect(sentIn(G1)).toHaveBeenCalledTimes(1);
    expect(sentIn(G3, OTHER_CHANNEL)).toHaveBeenCalledTimes(1);
    for (const [guildId, channelId] of [[G1, OTHER_CHANNEL], [G2, STAFF], [G2, OTHER_CHANNEL], [G3, STAFF]]) {
      expect(sentIn(guildId, channelId), `${guildId} ${channelId}`).not.toHaveBeenCalled();
    }
    // Around the text, each server's own language.
    expect(sentIn(G3, OTHER_CHANNEL).mock.calls[0][0].embeds[0].toJSON().author.name).toBe("Rabble-News");
    expect(store.get(post.id)).toMatchObject({ channelSent: 2, channelFailed: 0, channelWaiting: 0 });
    // Nothing is left to post, not even after a restart.
    expect(await createNews().sweep()).toBe(0);
    expect(sentIn(G1)).toHaveBeenCalledTimes(1);
  });

  it("follows a channel changed since the post was written, and posts nothing where it was turned off", async () => {
    addGuild(G1);
    addGuild(G2);
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    await guildSettings.set(G2, Setting.UPDATES_CHANNEL, STAFF);
    const post = queue(G1, G2);
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, OTHER_CHANNEL);
    await turnUpdatesOff(guildSettings, G2);
    expect(await news.sweep()).toBe(1);
    expect(sentIn(G1, OTHER_CHANNEL)).toHaveBeenCalledTimes(1);
    expect(sentIn(G1)).not.toHaveBeenCalled();
    expect(sentIn(G2)).not.toHaveBeenCalled();
    // The server that turned them off isn't one the post is for any more.
    expect(store.get(post.id)).toMatchObject({ channelAudience: 1, channelSent: 1, channelFailed: 0, channelWaiting: 0 });
  });

  it("counts a server it can't post in as not reached, tells its staff why, and carries on", async () => {
    const report = vi.fn();
    setPermissionReportSink(report);
    addGuild(G1, { allowed: PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages });
    addGuild(G2);
    addGuild(G3);
    for (const guildId of [G1, G2, G3]) {
      await guildSettings.set(guildId, Setting.UPDATES_CHANNEL, STAFF);
    }
    // The channel was deleted while the bot was away.
    guilds.get(G2).channels.cache.delete(STAFF);
    const post = queue(G1, G2, G3);
    expect(await news.sweep()).toBe(1);
    expect(sentIn(G1)).not.toHaveBeenCalled();
    expect(sentIn(G3)).toHaveBeenCalledTimes(1);
    expect(store.get(post.id)).toMatchObject({ channelSent: 1, channelFailed: 2, channelWaiting: 0 });
    expect(report).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(report.mock.calls[0][1])).toContain("Embed Links");
  });

  it("doesn't try again after Discord refused, so nobody gets it twice", async () => {
    addGuild(G1);
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    sentIn(G1).mockRejectedValueOnce(new Error("Discord is having a moment"));
    const post = queue(G1);
    expect(await news.sweep()).toBe(0);
    expect(await news.sweep()).toBe(0);
    expect(sentIn(G1)).toHaveBeenCalledTimes(1);
    expect(store.get(post.id)).toMatchObject({ channelSent: 0, channelFailed: 1 });
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("keeps the place of a server that is down and posts there once it's back", async () => {
    const guild = addGuild(G1, { available: false });
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    const post = queue(G1);
    expect(await news.sweep()).toBe(0);
    expect(store.get(post.id)).toMatchObject({ channelWaiting: 1, channelFailed: 0 });
    guild.available = true;
    expect(await news.sweep()).toBe(1);
    expect(store.get(post.id)).toMatchObject({ channelWaiting: 0, channelSent: 1 });
  });

  it("leaves a server with its own custom bot to that bot", async () => {
    addGuild(G1);
    addGuild(G2);
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    await guildSettings.set(G2, Setting.UPDATES_CHANNEL, STAFF);
    const post = queue(G1, G2);
    // Rabble itself: every server but G2.
    useGuildScope((guildId) => guildId !== G2);
    expect(await news.sweep()).toBe(1);
    expect(sentIn(G2)).not.toHaveBeenCalled();
    expect(store.get(post.id)).toMatchObject({ channelSent: 1, channelWaiting: 1 });
    // The custom bot's process: only G2.
    useGuildScope((guildId) => guildId === G2);
    expect(await createNews().sweep()).toBe(1);
    expect(sentIn(G1)).toHaveBeenCalledTimes(1);
    expect(sentIn(G2)).toHaveBeenCalledTimes(1);
  });

  it("stops part-way when the post is stopped", async () => {
    addGuild(G1);
    addGuild(G2);
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    await guildSettings.set(G2, Setting.UPDATES_CHANNEL, STAFF);
    const post = queue(G1, G2);
    sentIn(G1).mockImplementationOnce(async () => {
      store.cancel(post.id);
    });
    expect(await news.sweep()).toBe(1);
    expect(sentIn(G2)).not.toHaveBeenCalled();
    expect(store.get(post.id)).toMatchObject({ status: NewsStatus.CANCELLED, channelSent: 1, channelWaiting: 0 });
  });

  it("works next to the DMs of the same post", async () => {
    addGuild(G1);
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    const prefs = new AccountPrefStore(db);
    prefs.setNews(OTHER, true);
    const dm = vi.fn(async () => {});
    const sender = createNewsSender({ client: { users: { fetch: async (id) => ({ id }) } }, store, prefs, logger, send: dm, wait: async () => {} });
    const post = store.queue({ title: "Both", body: "B", createdBy: USER, audience: 1, guildIds: [G1] });
    expect(post).toMatchObject({ dm: true, channels: true, status: NewsStatus.QUEUED, channelWaiting: 1 });
    await sender.sweep();
    expect(store.get(post.id)).toMatchObject({ status: NewsStatus.SENT, sent: 1, channelWaiting: 1 });
    await news.sweep();
    expect(dm).toHaveBeenCalledTimes(1);
    expect(sentIn(G1)).toHaveBeenCalledTimes(1);
  });

  it("asks for the permissions it needs in that channel", () => {
    const needs = featureNeeds({ [Setting.UPDATES_CHANNEL]: STAFF });
    expect(needs).toContainEqual({ feature: "logging", permissions: ["ViewChannel", "SendMessages", "EmbedLinks"], channelId: STAFF, optional: false });
  });

  describe("in a server that hasn't chosen", () => {
    // A real discord.js server with a channel where Discord posts for its moderators.
    function addCommunity(channels = [staffChannel(UPDATES, letIn), channel(GENERAL)]) {
      const guild = communityGuild(channels);
      for (const entry of guild.channels.cache.values()) {
        entry.send = vi.fn(async () => {});
      }
      guilds.set(G1, guild);
      return guild;
    }
    const sent = (guild) => [...guild.channels.cache.values()].flatMap((entry) => entry.send.mock.calls.map(([message]) => ({ channelId: entry.id, message })));

    it("posts where Discord posts for the moderators, and says why", async () => {
      const guild = addCommunity();
      const post = queue(G1);
      expect(await news.sweep()).toBe(1);
      const posts = sent(guild);
      expect(posts.map(({ channelId }) => channelId)).toEqual([UPDATES]);
      expect(posts[0].message.embeds[0].toJSON().footer.text).toContain("hasn't chosen a channel");
      expect(posts[0].message.allowedMentions).toEqual({ parse: [] });
      expect(store.get(post.id)).toMatchObject({ channelAudience: 1, channelSent: 1, channelFailed: 0, channelWaiting: 0 });
      // Posting there isn't choosing it: the next post looks again.
      expect(guildSettings.all(G1)).toEqual({});
    });

    it("posts nothing once updates were turned off, not even a post already on its way", async () => {
      const guild = addCommunity();
      const post = queue(G1);
      await turnUpdatesOff(guildSettings, G1);
      expect(await news.sweep()).toBe(0);
      expect(sent(guild)).toEqual([]);
      expect(store.get(post.id)).toMatchObject({ channelAudience: 0, channelSent: 0, channelFailed: 0, channelWaiting: 0 });
    });

    it.each([
      ["Rabble can't see that channel", [hidden(UPDATES), channel(GENERAL)]],
      ["members can see it", [channel(UPDATES), channel(GENERAL)]],
    ])("posts nothing, and warns nobody, when %s", async (name, channels) => {
      const report = vi.fn();
      setPermissionReportSink(report);
      const guild = addCommunity(channels);
      const post = queue(G1);
      expect(await news.sweep()).toBe(0);
      expect(sent(guild)).toEqual([]);
      expect(report).not.toHaveBeenCalled();
      expect(store.get(post.id)).toMatchObject({ channelAudience: 0, channelFailed: 0, channelWaiting: 0 });
    });

    it("is known to the dashboard from the bot's report, without the servers that chose", async () => {
      const guild = addCommunity();
      addGuild(G2);
      expect(automaticGuildIds(guilds.values(), guildSettings)).toEqual([G1]);
      guild.available = false;
      expect(automaticGuildIds(guilds.values(), guildSettings)).toEqual([]);
      guild.available = true;
      // A server with its own bot is that bot's.
      useGuildScope((guildId) => guildId !== G1);
      expect(automaticGuildIds(guilds.values(), guildSettings)).toEqual([]);
      useGuildScope(null);
      await guildSettings.set(G1, Setting.UPDATES_CHANNEL, GENERAL);
      expect(automaticGuildIds(guilds.values(), guildSettings)).toEqual([]);
    });
  });
});

describe("staff channels on the dashboard", () => {
  let dashboard;
  afterEach(async () => {
    await dashboard?.app.close();
    closeDatabase(dashboard.db);
  });
  const post = { title: "Hello", body: "Something new.", site: false, dm: false, channels: true };

  it("lets a server pick its channel, test it and turn updates off", async () => {
    dashboard = await proDashboard();
    const { send, login, discord } = dashboard;
    const cookies = await login();
    const save = async (body) => {
      const { settings } = (await send(cookies, "PUT", `/api/guilds/${G1}/settings`, body)).json();
      return { channel: settings.updatesChannelId, on: settings.rabbleUpdates, skipped: settings.setupSkipped };
    };
    const test = () => send(cookies, "POST", `/api/guilds/${G1}/test`, { kind: "updates" });
    expect((await test()).json()).toMatchObject({ error: "test-unavailable", reason: "noChannel" });
    expect((await send(cookies, "PUT", `/api/guilds/${G1}/settings`, { updatesChannelId: "800000000000000099" })).statusCode).toBe(400);
    expect(await save({ updatesChannelId: STAFF })).toEqual({ channel: STAFF });
    expect((await test()).json()).toMatchObject({ sent: [{ channelId: STAFF }], failures: [] });
    const [channelId, payload] = discord.postMessage.mock.calls.at(-1);
    expect(channelId).toBe(STAFF);
    expect(payload.embeds[0].author.name).toBe("Rabble updates");
    expect(payload.embeds[0].footer.text).toContain("this server chose this channel");
    // Taking the channel away means off, not "hasn't chosen": they don't start somewhere else.
    expect(await save({ updatesChannelId: null })).toEqual({ on: false });
    // Picking one turns them on again, and saying no takes the channel away.
    expect(await save({ updatesChannelId: STAFF })).toEqual({ channel: STAFF });
    expect(await save({ rabbleUpdates: false })).toEqual({ on: false });
    // Back to not having chosen.
    expect(await save({ rabbleUpdates: true })).toEqual({});
    // Nothing was turned off here, so nothing was chosen either.
    expect(await save({ updatesChannelId: null })).toEqual({});
    // "No thanks" from a page opened before 2026-12-30.
    expect(await save({ setupSkipped: ["updates", "logs"] })).toEqual({ on: false, skipped: ["logs"] });
    // Someone who can't manage the server can't pick it.
    expect((await send(cookies, "PUT", `/api/guilds/${G2}/settings`, { updatesChannelId: STAFF })).statusCode).toBe(403);
  });

  it("tests them where they start by themselves", async () => {
    dashboard = await proDashboard({ discordExtra: communityApi([staffChannel(UPDATES, letIn), channel(GENERAL)]) });
    const { send, login, discord, guildSettings } = dashboard;
    const cookies = await login();
    const test = async () => (await send(cookies, "POST", `/api/guilds/${G1}/test`, { kind: "updates" })).json();
    expect(await test()).toMatchObject({ sent: [{ channelId: UPDATES }], failures: [] });
    expect(discord.postMessage.mock.calls.at(-1)[1].embeds[0].footer.text).toContain("hasn't chosen a channel");
    await turnUpdatesOff(guildSettings, G1);
    expect(await test()).toMatchObject({ error: "test-unavailable", reason: "noChannel" });
  });

  it("puts back exactly what was there when a change is undone", async () => {
    dashboard = await proDashboard();
    const { send, login, guildSettings } = dashboard;
    const cookies = await login();
    const undoLast = async () => {
      const [entry] = (await send(cookies, "GET", `/api/guilds/${G1}/activity`)).json().entries;
      expect((await send(cookies, "POST", `/api/guilds/${G1}/activity/${entry.id}/undo`, {})).statusCode).toBe(200);
      return guildSettings.all(G1);
    };
    const save = (body) => send(cookies, "PUT", `/api/guilds/${G1}/settings`, body);
    await save({ updatesChannelId: STAFF });
    await save({ rabbleUpdates: false });
    expect(guildSettings.all(G1)).toEqual({ rabbleUpdates: false });
    expect(await undoLast()).toEqual({ updatesChannelId: STAFF });
    // From never having chosen: undoing the pick isn't saying no.
    await guildSettings.clear(G1, Setting.UPDATES_CHANNEL);
    await save({ updatesChannelId: STAFF });
    expect(await undoLast()).toEqual({});
  });

  it("shows where they go on the Overview until someone answers, and never again after", () => {
    const page = dashboardSource();
    const offer = page.slice(page.indexOf("function updatesOffer("), page.indexOf("function setupCard("));
    expect(offer).toContain("if (data.devView || !updatesUndecided(data) || channels.length === 0)");
    // Where they already start by themselves, it says so instead of offering them.
    expect(offer).toContain('automatic ? t("updatesOnTitle", { channel: warnChannelName(data, automatic) }) : t("updatesInviteTitle")');
    // "Turn off" and "No thanks" are the same answer.
    expect(offer.match(/rabbleUpdates: false/g)).toHaveLength(1);
    expect(page).toContain("manage && !justAdded ? updatesOffer(data) : null");
  });

  it("posts in servers that picked a channel and still have the bot", async () => {
    dashboard = await proDashboard({ developerIds: [USER] });
    const { send, login, db, guildSettings } = dashboard;
    const cookies = await login();
    const store = new NewsStore(db);
    expect((await send(cookies, "GET", "/api/dev/news")).json()).toMatchObject({ servers: { picked: 0, automatic: 0 }, channelsNextAllowedAt: 0 });
    expect((await send(cookies, "POST", "/api/dev/news", post)).json()).toMatchObject({ error: "no-servers", key: "api_newsNoServers" });
    expect(store.list()).toEqual([]);

    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    // This one removed the bot; its settings are kept for a while.
    await guildSettings.set(G3, Setting.UPDATES_CHANNEL, STAFF);
    expect((await send(cookies, "GET", "/api/dev/news")).json().servers).toEqual({ picked: 1, automatic: 0 });

    // Only when asked for: a request that doesn't say so never reaches a server.
    const siteOnly = (await send(cookies, "POST", "/api/dev/news", { title: "Site", body: "B", dm: false })).json();
    expect(siteOnly.post).toMatchObject({ site: true, channels: false, channelWaiting: 0 });
    // Nor does a test.
    const test = (await send(cookies, "POST", "/api/dev/news", { ...post, test: true })).json();
    expect(test.post).toMatchObject({ onlyUser: USER, channels: false, channelWaiting: 0 });
    store.cancel(test.post.id);

    const sent = (await send(cookies, "POST", "/api/dev/news", post)).json();
    expect(sent.post).toMatchObject({ site: false, dm: false, channels: true, channelAudience: 1, channelWaiting: 1 });
    expect(store.waitingGuilds(sent.post.id)).toEqual([G1]);
    expect(sent.channelsNextAllowedAt).toBeGreaterThan(Date.now());
    expect((await send(cookies, "GET", "/api/dev/overview")).json().news).toMatchObject({ servers: 1, sending: true, latest: [{ title: "Hello", channels: true, channelWaiting: 1 }, { title: "Site" }] });
    // Once a day, and it can be stopped while a server still waits.
    expect((await send(cookies, "POST", "/api/dev/news", post)).json()).toMatchObject({ error: "too-soon", key: "api_newsTooSoonChannels" });
    const stopped = (await send(cookies, "DELETE", `/api/dev/news/${sent.post.id}`)).json();
    expect(stopped.post).toMatchObject({ status: "cancelled", channelWaiting: 0 });
    expect(stopped.channelsNextAllowedAt).toBe(0);
    const actions = (await send(cookies, "GET", "/api/dev/actions")).json().actions.filter((action) => action.action === "news");
    expect(actions.find((action) => action.details.id === sent.post.id && action.details.what === "send").details).toMatchObject({ channels: true, servers: 1 });
  });

  it("saves nothing when one of the ways can't be used now", async () => {
    dashboard = await proDashboard({ developerIds: [USER] });
    const { send, login, db, guildSettings } = dashboard;
    const cookies = await login();
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    // Nobody asked for DMs, so a post for both doesn't go to the channels alone.
    expect((await send(cookies, "POST", "/api/dev/news", { ...post, dm: true })).json().error).toBe("nobody");
    expect(new NewsStore(db).list()).toEqual([]);
  });

  it("two presses at once save one post", async () => {
    dashboard = await proDashboard({ developerIds: [USER] });
    const { send, login, db, guildSettings } = dashboard;
    const cookies = await login();
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    new AccountPrefStore(db).setNews(OTHER, true);
    const answers = await Promise.all([1, 2].map(() => send(cookies, "POST", "/api/dev/news", { ...post, dm: true })));
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([200, 400]);
    expect(new NewsStore(db).list()).toHaveLength(1);
  });

  it("still knows the servers when Discord can't list them", async () => {
    dashboard = await proDashboard({ developerIds: [USER] });
    const { send, login, discord, guildSettings } = dashboard;
    const cookies = await login();
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    discord.botGuildIds.mockRejectedValue(new Error("Discord is down"));
    expect((await send(cookies, "GET", "/api/dev/news")).json().servers).toEqual({ picked: 1, automatic: 0 });
  });

  describe("and the servers that haven't chosen", () => {
    const G4 = "900000000000000004";
    let cookies;
    let store;
    const send = (method, url, body) => dashboard.send(cookies, method, url, body);
    const servers = async () => (await send("GET", "/api/dev/news")).json().servers;

    beforeEach(async () => {
      dashboard = await proDashboard({ developerIds: [USER] });
      cookies = await dashboard.login();
      store = new NewsStore(dashboard.db);
      await dashboard.guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
      // What the bot reported: G2 is one of them, G4 removed the bot since.
      new BotHealthStore(dashboard.db).writeHealth({ guildIds: [G2, G4] }, Date.now(), UPDATES_REPORT);
    });

    it("are counted apart", async () => {
      expect(await servers()).toEqual({ picked: 1, automatic: 1 });
      expect((await send("GET", "/api/dev/overview")).json().news.servers).toBe(2);
    });

    it("get a post only when the developer asks for it", async () => {
      const without = (await send("POST", "/api/dev/news", post)).json();
      expect(store.waitingGuilds(without.post.id)).toEqual([G1]);
      store.cancel(without.post.id);
      const withThem = (await send("POST", "/api/dev/news", { ...post, automatic: true })).json();
      expect(store.waitingGuilds(withThem.post.id)).toEqual([G1, G2]);
      store.cancel(withThem.post.id);
      // On its own it's no place for a post.
      expect((await send("POST", "/api/dev/news", { ...post, channels: false, automatic: true })).json().error).toBe("nowhere");
    });

    it("are left out as soon as they choose", async () => {
      await turnUpdatesOff(dashboard.guildSettings, G2);
      expect(await servers()).toEqual({ picked: 1, automatic: 0 });
      // One that picks a channel is counted once.
      await dashboard.guildSettings.clear(G2, Setting.UPDATES);
      await dashboard.guildSettings.set(G2, Setting.UPDATES_CHANNEL, STAFF);
      expect(await servers()).toEqual({ picked: 2, automatic: 0 });
    });

    it("are ticked on the page, with their number in the question before it goes out", () => {
      const page = dashboardSource();
      expect(page).toContain("automatic.checked = servers.automatic > 0;");
      expect(page).toContain("channels: channels.checked, automatic: automatic.checked }");
      expect(page).toContain('t("devNewsConfirmAutomatic", { count: formatNumber(servers.automatic) })');
    });
  });
});
