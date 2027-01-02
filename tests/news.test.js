import { readFileSync } from "node:fs";
import { MessageFlags } from "discord.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMyDataCommand } from "../src/commands/myData.js";
import { pageBody } from "../src/dashboard/prerender.js";
import { pageMeta } from "../src/dashboard/public/pageMeta.js";
import { SUPPORTED_LANGUAGES, translate } from "../src/i18n/i18n.js";
import { AccountPrefStore } from "../src/members/accountPrefs.js";
import { createPersonalData } from "../src/members/personalData.js";
import { createNewsButtons } from "../src/news/newsButtons.js";
import { newsMessage } from "../src/news/newsMessages.js";
import { createNewsSender } from "../src/news/newsSender.js";
import { MAX_NEWS_BODY, NEWS_GAP_MS, newsLink, NewsStatus, NewsStore, publicPost } from "../src/news/newsStore.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { discordError, fakeLogger } from "./helpers/fakes.js";
import { OTHER, proDashboard, USER } from "./helpers/proDashboard.js";

const A = "300000000000000011";
const B = "300000000000000012";
const C = "300000000000000013";

describe("account choices", () => {
  let db;
  beforeEach(() => {
    db = openDatabase();
  });
  afterEach(() => closeDatabase(db));

  it("keeps Rabble news off until the person turns it on", () => {
    const prefs = new AccountPrefStore(db);
    expect(prefs.newsOn(A)).toBe(false);
    expect(prefs.newsCount()).toBe(0);
    prefs.setNews(A, true);
    prefs.setNews(B, true);
    prefs.setNews(B, false);
    expect(prefs.newsOn(A)).toBe(true);
    expect(prefs.newsOn(B)).toBe(false);
    expect(prefs.newsCount()).toBe(1);
    expect(prefs.newsPage("", 10)).toEqual([A]);
  });

  it("being shown the add-to-a-server note doesn't sign anyone up for news", () => {
    const prefs = new AccountPrefStore(db);
    expect(prefs.takeNudge(A, 1000)).toBe(true);
    expect(prefs.newsOn(A)).toBe(false);
    prefs.setNews(A, true);
    // And turning news on doesn't bring the note back early.
    expect(prefs.takeNudge(A, 1000)).toBe(false);
  });

  it("a privacy deletion forgets the news choice with everything else", () => {
    const prefs = new AccountPrefStore(db);
    const data = createPersonalData({ database: db });
    prefs.setNews(A, true);
    expect(data.summary(A).find((row) => row.key === "news").count).toBe(1);
    data.deleteAll(A);
    expect(prefs.newsOn(A)).toBe(false);
    expect(data.summary(A).find((row) => row.key === "news").count).toBe(0);
  });
});

describe("the Rabble news buttons", () => {
  const press = (customId, userId = A) => ({ customId, locale: "en-US", user: { id: userId }, reply: vi.fn(async () => {}) });

  it("turn news on and off for the person who presses, privately", async () => {
    const prefs = new AccountPrefStore();
    const { handle } = createNewsButtons({ prefs }).componentPrefixes["news:"];
    const on = press("news:on");
    await handle(on);
    expect(prefs.newsOn(A)).toBe(true);
    expect(on.reply).toHaveBeenCalledWith({ content: translate("en", "newsNowOn"), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    // Nothing posts these any more. The ones posted before 2026-12-31 still answer.
    await handle(press("news:off"));
    expect(prefs.newsOn(A)).toBe(false);
    expect(prefs.newsOn(B)).toBe(false);
  });

  it("aren't under /mydata any more, which still answers the ones already posted", async () => {
    const prefs = new AccountPrefStore();
    const command = createMyDataCommand({ accountPrefs: prefs });
    for (const on of [false, true]) {
      prefs.setNews(A, on);
      const interaction = { locale: "en-US", user: { id: A }, reply: vi.fn(async () => {}) };
      await command.execute(interaction);
      const [reply] = interaction.reply.mock.calls[0];
      expect(reply.components).toEqual([]);
      expect(reply.content).not.toMatch(/news/i);
    }
    expect(Object.keys(command.componentPrefixes)).toEqual(["news:"]);
    expect(createMyDataCommand({}).componentPrefixes).toEqual({});
  });
});

describe("news posts", () => {
  it("accepts only https links", () => {
    expect(newsLink("https://rabble.bot/changelog")).toBe("https://rabble.bot/changelog");
    expect(newsLink("http://rabble.bot")).toBeNull();
    expect(newsLink("javascript:alert(1)")).toBeNull();
    expect(newsLink("")).toBeNull();
  });

  it("spaces real news out, but not tests", () => {
    let time = Date.UTC(2026, 11, 24);
    const store = new NewsStore(":memory:", { now: () => time });
    expect(store.nextAllowedAt()).toBe(0);
    const test = store.queue({ title: "T", body: "B", onlyUser: A, createdBy: A });
    store.cancel(test.id);
    expect(store.nextAllowedAt()).toBe(0);
    store.queue({ title: "T", body: "B", createdBy: A, audience: 2 });
    expect(store.nextAllowedAt()).toBe(time + NEWS_GAP_MS);
    time += NEWS_GAP_MS;
    expect(store.nextAllowedAt()).toBe(0);
  });

  it("a post stopped before it reached anyone doesn't use up the day", () => {
    const store = new NewsStore();
    const post = store.queue({ title: "T", body: "B", createdBy: A, audience: 2 });
    expect(store.cancel(post.id)).toBe(true);
    expect(store.cancel(post.id)).toBe(false);
    expect(store.nextAllowedAt()).toBe(0);
    expect(store.next()).toBeNull();
  });
});

describe("news on the site", () => {
  it("shows a site post at once, without a DM, and never a test", () => {
    const store = new NewsStore();
    const siteOnly = store.queue({ title: "Site", body: "B", createdBy: A, site: true, dm: false });
    expect(siteOnly).toMatchObject({ site: true, dm: false, status: NewsStatus.SENT, audience: 0 });
    // Nothing for the bot to send, and it doesn't use up the day's DM.
    expect(store.next()).toBeNull();
    expect(store.nextAllowedAt()).toBe(0);
    const test = store.queue({ title: "Test", body: "B", onlyUser: A, createdBy: A, site: true });
    expect(test.site).toBe(false);
    const both = store.queue({ title: "Both", body: "B", link: "https://rabble.bot/news", createdBy: A, audience: 3, site: true });
    expect(both).toMatchObject({ site: true, dm: true, status: NewsStatus.QUEUED });
    expect(store.published().map((post) => post.title)).toEqual(["Both", "Site"]);
    expect(publicPost(both)).toEqual({ id: both.id, title: "Both", body: "B", link: "https://rabble.bot/news", at: both.createdAt });
  });

  it("takes a post off the site and puts it back, but never a test", () => {
    const store = new NewsStore();
    const post = store.queue({ title: "T", body: "B", createdBy: A, dm: false, site: true });
    const test = store.queue({ title: "T", body: "B", onlyUser: A, createdBy: A });
    expect(store.setSite(post.id, false)).toBe(true);
    expect(store.published()).toEqual([]);
    expect(store.setSite(post.id, true)).toBe(true);
    expect(store.published()).toHaveLength(1);
    expect(store.setSite(test.id, true)).toBe(false);
    expect(store.setSite(999, true)).toBe(false);
    // Stopping the DM of a post leaves it on the site.
    const both = store.queue({ title: "Both", body: "B", createdBy: A, audience: 1, site: true });
    store.cancel(both.id);
    expect(store.published().map((entry) => entry.id)).toContain(both.id);
  });
});

describe("the news sender", () => {
  let db;
  let prefs;
  let store;
  let send;
  let sender;
  const client = { users: { fetch: vi.fn(async (id) => ({ id })) } };

  beforeEach(() => {
    db = openDatabase();
    prefs = new AccountPrefStore(db);
    store = new NewsStore(db);
    send = vi.fn(async () => {});
    sender = createNewsSender({ client, store, prefs, logger: fakeLogger(), send, wait: async () => {} });
  });
  afterEach(() => closeDatabase(db));

  it("DMs a post once, only to people who asked, and says where to turn it off", async () => {
    prefs.setNews(A, true);
    prefs.setNews(B, true);
    prefs.setNews(C, true);
    prefs.setNews(C, false);
    const post = store.queue({ title: "Hello", body: "Something new.", link: "https://rabble.bot/changelog", createdBy: A, audience: 2 });
    expect(await sender.sweep()).toBe(1);
    expect(send.mock.calls.map(([user]) => user.id)).toEqual([A, B]);
    const [, payload] = send.mock.calls[0];
    expect(payload.embeds[0].toJSON()).toMatchObject({ title: "Hello", description: "Something new.", footer: { text: translate("en", "newsFooter") } });
    expect(payload.components[0].toJSON().components.map((button) => button.url ?? button.custom_id)).toEqual(["https://rabble.bot/changelog"]);
    expect(store.get(post.id)).toMatchObject({ status: NewsStatus.SENT, sent: 2, failed: 0 });
    // Nothing is left to send, and nobody gets it twice.
    expect(await sender.sweep()).toBe(0);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("counts closed DMs as not reached and carries on", async () => {
    prefs.setNews(A, true);
    prefs.setNews(B, true);
    send.mockRejectedValueOnce(discordError(50007));
    const post = store.queue({ title: "T", body: "B", createdBy: A, audience: 2 });
    await sender.sweep();
    expect(store.get(post.id)).toMatchObject({ status: NewsStatus.SENT, sent: 1, failed: 1 });
  });

  it("carries on after a restart from the last person reached", async () => {
    prefs.setNews(A, true);
    prefs.setNews(B, true);
    const post = store.queue({ title: "T", body: "B", createdBy: A, audience: 2 });
    store.start(post.id);
    store.progress(post.id, { cursor: A, sent: 1 });
    await sender.sweep();
    expect(send.mock.calls.map(([user]) => user.id)).toEqual([B]);
    expect(store.get(post.id)).toMatchObject({ status: NewsStatus.SENT, sent: 2 });
  });

  it("stops part-way when the post is cancelled", async () => {
    prefs.setNews(A, true);
    prefs.setNews(B, true);
    const post = store.queue({ title: "T", body: "B", createdBy: A, audience: 2 });
    send.mockImplementationOnce(async () => {
      store.cancel(post.id);
    });
    await sender.sweep();
    expect(send).toHaveBeenCalledTimes(1);
    expect(store.get(post.id).status).toBe(NewsStatus.CANCELLED);
  });

  it("sends a test to the developer alone, whatever their own choice", async () => {
    prefs.setNews(B, true);
    const post = store.queue({ title: "T", body: "B", onlyUser: A, createdBy: A, audience: 1 });
    await sender.sweep();
    expect(send.mock.calls.map(([user]) => user.id)).toEqual([A]);
    expect(store.get(post.id)).toMatchObject({ status: NewsStatus.SENT, sent: 1 });
  });

  it("builds a DM without buttons when the post has no link", () => {
    expect(newsMessage({ title: "T", body: "B", link: null }).components).toEqual([]);
  });

  // News is turned on and off on the dashboard only, so nothing sends people to /mydata for it.
  it.each(SUPPORTED_LANGUAGES)("says where to change it in %s", (language) => {
    for (const key of ["newsFooter", "newsNowOn"]) {
      expect(translate(language, key)).toMatch(/dashboard|panel|tableau de bord|painel|لوحة التحكم/i);
      expect(translate(language, key)).not.toContain("/mydata");
    }
  });
});

describe("news on the dashboard", () => {
  let dashboard;
  afterEach(async () => {
    await dashboard?.app.close();
    closeDatabase(dashboard.db);
  });
  const post = { title: "Hello", body: "Something new.", link: "https://rabble.bot/changelog" };

  it("lets each person switch their own news on and off, and shows it on /api/me", async () => {
    dashboard = await proDashboard();
    const { send, login, db } = dashboard;
    expect((await send({}, "GET", "/api/me/news")).statusCode).toBe(401);
    expect((await send({}, "PUT", "/api/me/news", { on: true })).statusCode).toBe(401);
    const cookies = await login();
    expect((await send(cookies, "GET", "/api/me/news")).json()).toEqual({ on: false });
    expect((await send(cookies, "GET", "/api/me")).json().news).toBe(false);
    expect((await send(cookies, "PUT", "/api/me/news", { on: "yes" })).statusCode).toBe(400);
    expect((await send(cookies, "PUT", "/api/me/news", { on: true })).json()).toEqual({ on: true });
    expect(new AccountPrefStore(db).newsOn(USER)).toBe(true);
    expect((await send(cookies, "GET", "/api/me")).json().news).toBe(true);
    expect((await send(cookies, "PUT", "/api/me/news", { on: false })).json()).toEqual({ on: false });
  });

  // It's the only place that turns news off, so it can't depend on managing a server.
  it("lets someone who manages no server, and shares none with Rabble, switch their news too", async () => {
    dashboard = await proDashboard({ discordExtra: { fetchUserGuilds: vi.fn(async () => []) } });
    const { send, login, db } = dashboard;
    const cookies = await login();
    expect((await send(cookies, "GET", "/api/me")).json()).toMatchObject({ guilds: [], news: false });
    expect((await send(cookies, "PUT", "/api/me/news", { on: true })).json()).toEqual({ on: true });
    expect((await send(cookies, "GET", "/api/me")).json().news).toBe(true);
    expect((await send(cookies, "PUT", "/api/me/news", { on: false })).json()).toEqual({ on: false });
    expect(new AccountPrefStore(db).newsOn(USER)).toBe(false);
  });

  it("lets each person turn Don't keep my messages on and off, on the website only", async () => {
    dashboard = await proDashboard();
    const { send, login, db } = dashboard;
    expect((await send({}, "GET", "/api/me/message-copy")).statusCode).toBe(401);
    expect((await send({}, "PUT", "/api/me/message-copy", { off: true })).statusCode).toBe(401);
    const cookies = await login();
    expect((await send(cookies, "GET", "/api/me/message-copy")).json()).toEqual({ off: false });
    expect((await send(cookies, "PUT", "/api/me/message-copy", { off: "yes" })).statusCode).toBe(400);
    expect((await send(cookies, "PUT", "/api/me/message-copy", { off: true })).json()).toEqual({ off: true });
    expect(new AccountPrefStore(db).noMessageCopy(USER)).toBe(true);
    // Quotes of them are blocked too, and the news choice is untouched.
    expect(db.prepare("SELECT 1 AS found FROM quote_optouts WHERE user_id = ?").get(USER)?.found).toBe(1);
    expect(new AccountPrefStore(db).newsOn(USER)).toBe(false);
    expect((await send(cookies, "PUT", "/api/me/message-copy", { off: false })).json()).toEqual({ off: false });
    expect((await send(cookies, "GET", "/api/me/message-copy")).json()).toEqual({ off: false });
  });

  it("hides the developers' news page from everyone else", async () => {
    dashboard = await proDashboard();
    const { send, login, db, app } = dashboard;
    const routes = [
      ["GET", "/api/dev/news"],
      ["POST", "/api/dev/news"],
      ["PATCH", "/api/dev/news/1"],
      ["DELETE", "/api/dev/news/1"],
    ];
    for (const [method, url] of routes) {
      expect((await send({}, method, url, post)).statusCode, url).toBe(401);
    }
    const cookies = await login();
    for (const [method, url] of routes) {
      expect((await send(cookies, method, url, post)).statusCode, url).toBe(404);
    }
    expect(new NewsStore(db).list()).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/dev/news" })).statusCode).toBe(200);
  });

  it("lets a developer test, send once a day to people who asked, and stop a post", async () => {
    dashboard = await proDashboard({ developerIds: [USER] });
    const { send, login, db } = dashboard;
    const cookies = await login();
    const prefs = new AccountPrefStore(db);
    const store = new NewsStore(db);
    expect((await send(cookies, "GET", "/api/dev/news")).json()).toMatchObject({ subscribers: 0, posts: [], nextAllowedAt: 0 });
    expect((await send(cookies, "POST", "/api/dev/news", { ...post, title: " " })).json().error).toBe("bad-news");
    expect((await send(cookies, "POST", "/api/dev/news", { ...post, body: "x".repeat(MAX_NEWS_BODY + 1) })).json().error).toBe("bad-news");
    expect((await send(cookies, "POST", "/api/dev/news", { ...post, link: "http://rabble.bot" })).json().error).toBe("bad-link");
    // Nobody asked yet: real news has nowhere to go, a test still works.
    expect((await send(cookies, "POST", "/api/dev/news", post)).json().error).toBe("nobody");
    const test = (await send(cookies, "POST", "/api/dev/news", { ...post, test: true })).json();
    expect(test.post).toMatchObject({ onlyUser: USER, status: "queued", audience: 1 });
    // One at a time.
    prefs.setNews(OTHER, true);
    expect((await send(cookies, "POST", "/api/dev/news", post)).json().error).toBe("busy");
    const stopped = (await send(cookies, "DELETE", `/api/dev/news/${test.post.id}`)).json();
    expect(stopped.post.status).toBe("cancelled");
    expect((await send(cookies, "DELETE", `/api/dev/news/${test.post.id}`)).json().error).toBe("finished");
    expect((await send(cookies, "DELETE", "/api/dev/news/999")).statusCode).toBe(404);

    const real = (await send(cookies, "POST", "/api/dev/news", post)).json();
    expect(real.post).toMatchObject({ onlyUser: null, audience: 1, link: post.link, createdBy: USER });
    expect(real.subscribers).toBe(1);
    store.start(real.post.id);
    store.finish(real.post.id);
    // Sent: the next real post waits a day, a test doesn't.
    expect((await send(cookies, "POST", "/api/dev/news", post)).json().error).toBe("too-soon");
    expect((await send(cookies, "POST", "/api/dev/news", { ...post, test: true })).statusCode).toBe(200);
    const actions = (await send(cookies, "GET", "/api/dev/actions")).json().actions.filter((action) => action.action === "news");
    expect(actions.map((action) => action.details.what).sort()).toEqual(["cancel", "send", "test", "test"]);
  });

  it("puts news on the site for everyone, with or without a DM", async () => {
    dashboard = await proDashboard({ developerIds: [USER] });
    const { send, login, db } = dashboard;
    const cookies = await login();
    // The public list needs no login and starts empty.
    expect((await send({}, "GET", "/api/public/news")).json()).toEqual({ posts: [] });
    expect((await send(cookies, "POST", "/api/dev/news", { ...post, site: false, dm: false })).json().error).toBe("nowhere");
    // Site only: nobody needs to have asked for DMs, and it doesn't wait behind a DM.
    const first = (await send(cookies, "POST", "/api/dev/news", { ...post, dm: false })).json();
    expect(first.post).toMatchObject({ site: true, dm: false, status: "sent", audience: 0 });
    const second = (await send(cookies, "POST", "/api/dev/news", { ...post, title: "Second", dm: false })).json();
    expect(second.post.site).toBe(true);
    const shown = (await send({}, "GET", "/api/public/news")).json().posts;
    expect(shown.map((entry) => entry.title)).toEqual(["Second", "Hello"]);
    // Only what the public may read.
    expect(Object.keys(shown[0]).sort()).toEqual(["at", "body", "id", "link", "title"]);
    expect(JSON.stringify(shown)).not.toContain(USER);
    // A test never reaches the site.
    await send(cookies, "POST", "/api/dev/news", { ...post, title: "Only me", test: true, site: true });
    expect((await send({}, "GET", "/api/public/news")).json().posts).toHaveLength(2);

    expect((await send(cookies, "PATCH", `/api/dev/news/${first.post.id}`, { site: "no" })).statusCode).toBe(400);
    expect((await send(cookies, "PATCH", "/api/dev/news/999", { site: false })).statusCode).toBe(404);
    const hidden = (await send(cookies, "PATCH", `/api/dev/news/${first.post.id}`, { site: false })).json();
    expect(hidden.post.site).toBe(false);
    expect((await send({}, "GET", "/api/public/news")).json().posts.map((entry) => entry.title)).toEqual(["Second"]);
    expect(new NewsStore(db).published()).toHaveLength(1);
    // The master dashboard counts it.
    expect((await send(cookies, "GET", "/api/dev/overview")).json().news).toMatchObject({ onSite: 1, subscribers: 0, sending: true });
  });
});

// The home page names the newest post over its headline (landingNews in
// public/app.js), and its top bar links to the news page.
describe("news on the home page", () => {
  const shell = readFileSync(new URL("../src/dashboard/public/app.js", import.meta.url), "utf8");
  const between = (from, to) => shell.slice(shell.indexOf(from), shell.indexOf(to, shell.indexOf(from)));

  it("names the newest post and leads to the news page, and shows nothing while there is no news", () => {
    const link = between("function landingNews(", "// A made-up Discord message");
    expect(link).toMatch(/const \[newest\] = posts;\s+if \(!newest\) \{\s+return null;/);
    expect(link).toContain('href: "/news"');
    // A post's title is a developer's words: set as text, in the direction it's written.
    expect(link).toContain('dir: "auto" }, newest.title');
    expect(link).not.toContain("innerHTML");
  });

  it("has News in the home page's top bar and in the text for readers without scripts", () => {
    const landing = between("function showLanding(", "// --- Pro ---");
    expect(landing).toContain('href: "/news" }, t("navNews")');
    expect(pageBody(pageMeta("/"))).toContain('<a href="/news">News</a>');
  });

  it("reads the news before the page is drawn, so nothing moves once it's there", () => {
    const home = between("async function showHome(", "async function route(");
    expect(home).toMatch(/const \[posts\] = await Promise\.all\(\[loadNews\(\), loadMeQuietly\(\)\]\);/);
    expect(home).toContain("showLanding(failedLogin, posts)");
    // News that can't be read is an empty list, never an error that stops the page.
    expect(between("async function loadNews(", "// The newest post this browser")).toMatch(/catch \{\s+return \[\];/);
  });
});
