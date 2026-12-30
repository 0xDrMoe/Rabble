// Rabble news on the dashboard (news/newsStore.js, members/accountPrefs.js).
//
//   GET    /api/me/news          { on }: whether the person logged in asked for news by DM
//   PUT    /api/me/news          { on: true|false } sets it; answers like GET
//   GET    /api/public/news      the posts on the site, newest first (no login)
//   GET    /api/dev/news         how many people asked, how many servers it can be posted
//                                in, the latest posts, the limits
//   POST   /api/dev/news         { title, body, link?, site?, dm?, channels?, automatic?,
//                                test? } saves a post. `site` shows it on the site for
//                                everyone, `dm` sends it by DM (both default to on),
//                                `channels` posts it in servers' staff channels and
//                                `automatic` also in the ones that haven't chosen a
//                                channel (each only when true); `test` sends it to the
//                                developer alone.
//   PATCH  /api/dev/news/:id     { site: true|false } puts a post on the site or takes it off
//   DELETE /api/dev/news/:id     stops a post that is waiting or part-way sent
//
// A DM only ever goes to people who turned news on themselves, and a staff
// channel post never to a server that turned updates off
// (news/updatesServers.js). Each goes out at most once per NEWS_GAP_MS. The bot
// sends them (news/newsSender.js and news/channelNews.js), usually within a
// minute of being queued here.
//
// The /api/dev routes are for the bot's developers only; everyone else gets
// the same 404 as the rest of the Developer section.
//
// Registered by buildDashboard (../app.js).

import { MAX_NEWS_BODY, MAX_NEWS_LINK, MAX_NEWS_TITLE, NEWS_GAP_MS, NEWS_HISTORY, NEWS_ON_SITE, newsLink, publicPost } from "../../news/newsStore.js";
import { updatesAudience } from "../../news/updatesServers.js";
import { apiMessage } from "../apiMessages.js";
import { DevAction } from "../developer.js";

const limit = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };
const refuse = (reply, error, name, values) => reply.code(400).send({ error, ...apiMessage(name, values) });
// The public list is read at most this often, however many pages ask.
const PUBLIC_MS = 15_000;

// Options: news (NewsStore), prefs (AccountPrefStore), guildSettings, botHealth
// (BotHealthStore), discord, developers, devActions, logger, and requireSession
// from buildDashboard.
export function registerNewsRoutes(app, { news, prefs, guildSettings, botHealth, discord, developers, devActions, requireSession, logger, now = () => Date.now() }) {
  let cached;
  const changed = () => {
    cached = undefined;
  };

  app.get("/api/public/news", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async () => {
    const at = now();
    if (!cached || cached.expiresAt <= at) {
      cached = { value: { posts: news.published(NEWS_ON_SITE).map(publicPost) }, expiresAt: at + PUBLIC_MS };
    }
    return cached.value;
  });

  app.get("/api/me/news", limit, async (request, reply) => {
    const session = requireSession(request, reply);
    if (!session) {
      return reply;
    }
    reply.header("Cache-Control", "no-store");
    return { on: prefs.newsOn(session.userId) };
  });

  app.put("/api/me/news", limit, async (request, reply) => {
    const session = requireSession(request, reply);
    if (!session) {
      return reply;
    }
    const on = request.body?.on;
    if (typeof on !== "boolean") {
      return reply.code(400).send({ error: "bad-choice" });
    }
    reply.header("Cache-Control", "no-store");
    return { on: prefs.setNews(session.userId, on) };
  });

  // The session of a developer, or undefined after replying 401 or 404.
  async function requireDeveloper(request, reply) {
    const session = requireSession(request, reply);
    if (!session) {
      return undefined;
    }
    if (!(await developers.isDeveloper(session.userId))) {
      reply.code(404).send({ error: "not-found" });
      return undefined;
    }
    return session;
  }

  const audience = () => updatesAudience({ guildSettings, health: botHealth, discord, logger });
  async function overview() {
    const { picked, automatic } = await audience();
    return {
      subscribers: prefs.newsCount(),
      // How many servers a staff channel post is for.
      servers: { picked: picked.length, automatic: automatic.length },
      posts: news.list(NEWS_HISTORY),
      // When real news may next go out by DM and in staff channels (ms), or 0 when it may now.
      nextAllowedAt: news.nextAllowedAt(),
      channelsNextAllowedAt: news.channelsNextAllowedAt(),
      gapHours: NEWS_GAP_MS / (60 * 60 * 1000),
      max: { title: MAX_NEWS_TITLE, body: MAX_NEWS_BODY, link: MAX_NEWS_LINK },
    };
  }

  app.get("/api/dev/news", limit, async (request, reply) => {
    if (!(await requireDeveloper(request, reply))) {
      return reply;
    }
    reply.header("Cache-Control", "no-store");
    return overview();
  });

  app.post("/api/dev/news", limit, async (request, reply) => {
    const session = await requireDeveloper(request, reply);
    if (!session) {
      return reply;
    }
    const body = request.body ?? {};
    const title = typeof body.title === "string" ? body.title.trim() : "";
    const text = typeof body.body === "string" ? body.body.trim() : "";
    if (!title || title.length > MAX_NEWS_TITLE || !text || text.length > MAX_NEWS_BODY) {
      return refuse(reply, "bad-news", "newsNeedsText", { title: MAX_NEWS_TITLE, body: MAX_NEWS_BODY });
    }
    const hasLink = typeof body.link === "string" && body.link.trim() !== "";
    const link = hasLink ? newsLink(body.link) : null;
    if (hasLink && !link) {
      return refuse(reply, "bad-link", "newsBadLink");
    }
    const test = body.test === true;
    // Where it goes. A test is a DM to the developer and nothing else.
    const site = !test && body.site !== false;
    const dm = test || body.dm !== false;
    const channels = !test && body.channels === true;
    const automatic = channels && body.automatic === true;
    if (!site && !dm && !channels) {
      return refuse(reply, "nowhere", "newsNowhere");
    }
    // Read before the checks: nothing waits between them and saving the post,
    // so two presses at once can't both get through.
    const servers = channels ? await audience() : { picked: [], automatic: [] };
    const guildIds = [...servers.picked, ...(automatic ? servers.automatic : [])];
    if (dm) {
      // One at a time: a second post would wait behind the first without saying so.
      if (news.next()) {
        return refuse(reply, "busy", "newsBusy");
      }
      if (!test) {
        const allowedAt = news.nextAllowedAt();
        if (allowedAt > now()) {
          return refuse(reply, "too-soon", "newsTooSoon", { hours: NEWS_GAP_MS / (60 * 60 * 1000) });
        }
        if (prefs.newsCount() === 0) {
          return refuse(reply, "nobody", "newsNobody");
        }
      }
    }
    if (channels) {
      if (news.channelsNextAllowedAt() > now()) {
        return refuse(reply, "too-soon", "newsTooSoonChannels", { hours: NEWS_GAP_MS / (60 * 60 * 1000) });
      }
      if (guildIds.length === 0) {
        return refuse(reply, "no-servers", "newsNoServers");
      }
    }
    const post = news.queue({
      title,
      body: text,
      link,
      onlyUser: test ? session.userId : null,
      createdBy: session.userId,
      createdByName: session.username,
      audience: test ? 1 : dm ? prefs.newsCount() : 0,
      site,
      dm,
      guildIds,
    });
    changed();
    const details = { what: test ? "test" : "send", id: post.id, title: post.title, audience: post.audience, site, dm, channels, servers: post.channelAudience };
    devActions.record({ userId: session.userId, userName: session.username, action: DevAction.NEWS, details });
    return { post, ...(await overview()) };
  });

  app.patch("/api/dev/news/:id", limit, async (request, reply) => {
    const session = await requireDeveloper(request, reply);
    if (!session) {
      return reply;
    }
    const id = /^\d{1,12}$/.test(request.params.id) ? Number(request.params.id) : 0;
    const site = request.body?.site;
    if (typeof site !== "boolean") {
      return reply.code(400).send({ error: "bad-choice" });
    }
    if (!id || !news.setSite(id, site)) {
      return reply.code(404).send({ error: "not-found" });
    }
    changed();
    const post = news.get(id);
    devActions.record({ userId: session.userId, userName: session.username, action: DevAction.NEWS, details: { what: site ? "site-on" : "site-off", id, title: post.title } });
    return { post, ...(await overview()) };
  });

  app.delete("/api/dev/news/:id", limit, async (request, reply) => {
    const session = await requireDeveloper(request, reply);
    if (!session) {
      return reply;
    }
    const id = /^\d{1,12}$/.test(request.params.id) ? Number(request.params.id) : 0;
    const post = id ? news.get(id) : null;
    if (!post) {
      return reply.code(404).send({ error: "not-found" });
    }
    if (!news.cancel(id)) {
      return refuse(reply, "finished", "newsFinished");
    }
    devActions.record({ userId: session.userId, userName: session.username, action: DevAction.NEWS, details: { what: "cancel", id, title: post.title } });
    return { post: news.get(id), ...(await overview()) };
  });
}
