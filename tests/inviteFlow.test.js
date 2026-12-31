import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createDiscordApi } from "../src/dashboard/discordApi.js";
import { accountInstallLink, canInstallToAccount, INVITE_PERMISSIONS } from "../src/guilds/invite.js";
import { BotHealthStore } from "../src/stats/botHealth.js";
import { ServerGrowthStore } from "../src/stats/serverGrowth.js";
import { closeDatabase } from "../src/storage/database.js";
import { G1, G2, ORIGIN, proDashboard, USER } from "./helpers/proDashboard.js";

const inviteUrl = (state, permissions, guildId) => `https://discord.com/oauth2/authorize?state=${state}&permissions=${permissions}${guildId ? `&guild_id=${guildId}` : ""}`;
const cookieOf = (response, name) => response.cookies.find((entry) => entry.name === name)?.value;

async function start(dash, url = "/invite", headers = {}) {
  const begin = await dash.app.inject({ method: "GET", url, headers });
  const state = new URL(begin.headers.location).searchParams.get("state");
  return { begin, state, cookies: { rabble_oauth_state: cookieOf(begin, "rabble_oauth_state"), rabble_invite: cookieOf(begin, "rabble_invite") } };
}

describe("Add to Discord through the site", () => {
  it("builds an address that adds the bot and logs the person in", () => {
    const discord = createDiscordApi({ config: { token: "a.b.c", clientId: "100000000000000001", clientSecret: "s", url: ORIGIN } });
    const url = new URL(discord.inviteUrl("state123", INVITE_PERMISSIONS, G1));
    expect(url.origin + url.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "100000000000000001",
      response_type: "code",
      redirect_uri: `${ORIGIN}/auth/callback`,
      scope: "bot applications.commands identify guilds",
      permissions: INVITE_PERMISSIONS,
      state: "state123",
      guild_id: G1,
    });
    expect(new URL(discord.inviteUrl("s", INVITE_PERMISSIONS)).searchParams.has("guild_id")).toBe(false);
  });

  it("lands on the new server's dashboard, logged in", async () => {
    const forgetBotGuilds = vi.fn();
    const forgetGuild = vi.fn();
    const dash = await proDashboard({ discordExtra: { inviteUrl, forgetBotGuilds, forgetGuild } });
    const { begin, state, cookies } = await start(dash, `/invite?guild=${G1}`);
    expect(begin.statusCode).toBe(302);
    expect(begin.headers.location).toBe(inviteUrl(state, INVITE_PERMISSIONS, G1));
    const callback = await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${state}&guild_id=${G1}&permissions=8`, cookies });
    expect(callback.headers.location).toBe(`/g/${G1}?added=1`);
    expect(cookieOf(callback, "rabble_session")).toBeDefined();
    expect(forgetBotGuilds).toHaveBeenCalledOnce();
    // Added again to give the bot its permissions: the page it lands on reads the server's roles afresh.
    expect(forgetGuild).toHaveBeenCalledExactlyOnceWith(G1);
    // The site's buttons point at /invite.
    const me = (await dash.send({ rabble_session: cookieOf(callback, "rabble_session") }, "GET", "/api/me")).json();
    expect(me.inviteUrl).toBe(`${ORIGIN}/invite`);
    await dash.app.close();
    closeDatabase(dash.db);
  });

  it("ignores a server ID on a plain login, a bad one, and a cancelled invite", async () => {
    const dash = await proDashboard({ discordExtra: { inviteUrl } });
    // A plain login with guild_id tacked on goes to the server list as usual.
    const login = await dash.app.inject({ method: "GET", url: "/auth/login" });
    const loginState = new URL(login.headers.location).searchParams.get("state");
    const plain = await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${loginState}&guild_id=${G1}`, cookies: { rabble_oauth_state: cookieOf(login, "rabble_oauth_state") } });
    expect(plain.headers.location).toBe("/servers");
    // Not a server ID.
    const bad = await start(dash);
    const odd = await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${bad.state}&guild_id=..%2Fdev`, cookies: bad.cookies });
    expect(odd.headers.location).toBe("/servers");
    // Cancel on Discord's page: back home, without the failed-login notice.
    const cancelled = await start(dash);
    const back = await dash.app.inject({ method: "GET", url: `/auth/callback?error=access_denied&state=${cancelled.state}`, cookies: cancelled.cookies });
    expect(back.headers.location).toBe("/");
    // Cancelling is quiet even when the browser lost the cookies from /invite.
    const lost = await dash.app.inject({ method: "GET", url: "/auth/callback?error=access_denied&state=x" });
    expect(lost.headers.location).toBe("/");
    // A wrong state without a server is still a failed login.
    const forged = await start(dash);
    const refused = await dash.app.inject({ method: "GET", url: "/auth/callback?code=abc&state=nope", cookies: forged.cookies });
    expect(refused.headers.location).toBe("/?login=failed");
    // ?guild= must be a server ID to be passed on.
    const { begin } = await start(dash, "/invite?guild=abc");
    expect(begin.headers.location).not.toContain("guild_id");
    await dash.app.close();
    closeDatabase(dash.db);
  });

  it("still reaches the new server's dashboard when the trip back can't be trusted", async () => {
    const forgetBotGuilds = vi.fn();
    const forgetGuild = vi.fn();
    const exchangeCode = vi.fn(async () => ({ accessToken: "token", expiresInSeconds: 3600 }));
    const dash = await proDashboard({ discordExtra: { inviteUrl, forgetBotGuilds, forgetGuild, exchangeCode } });
    // The browser came back without the cookies from /invite (another browser,
    // or they ran out): the code isn't used, and a fresh login is started that
    // ends on the server's page.
    const stray = await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=whatever&guild_id=${G1}&permissions=8` });
    expect(exchangeCode).not.toHaveBeenCalled();
    const again = new URL(stray.headers.location);
    expect(again.origin + again.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(cookieOf(stray, "rabble_session")).toBeUndefined();
    const cookies = { rabble_oauth_state: cookieOf(stray, "rabble_oauth_state"), rabble_next: cookieOf(stray, "rabble_next") };
    const callback = await dash.app.inject({ method: "GET", url: `/auth/callback?code=def&state=${again.searchParams.get("state")}`, cookies });
    expect(callback.headers.location).toBe(`/g/${G1}?added=1`);
    const session = cookieOf(callback, "rabble_session");
    expect(session).toBeDefined();
    expect(forgetBotGuilds).toHaveBeenCalledTimes(2);
    // Once when Discord said where the bot went, once when the fresh login ended there.
    expect(forgetGuild.mock.calls).toEqual([[G1], [G1]]);

    // The same trip arriving a second time, now logged in: straight to the
    // server's page, and the login is kept.
    const twice = await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=whatever&guild_id=${G1}`, cookies: { rabble_session: session } });
    expect(twice.headers.location).toBe(`/g/${G1}?added=1`);
    expect(cookieOf(twice, "rabble_session")).toBeUndefined();
    expect((await dash.send({ rabble_session: session }, "GET", "/api/me")).statusCode).toBe(200);
    // A repeated plain login while logged in shows no error either.
    const repeat = await dash.app.inject({ method: "GET", url: "/auth/callback?code=abc&state=whatever", cookies: { rabble_session: session } });
    expect(repeat.headers.location).toBe("/servers");

    // Discord refused the code (it was already used): same way out.
    exchangeCode.mockRejectedValueOnce(new Error("invalid_grant"));
    const begun = await start(dash);
    const used = await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${begun.state}&guild_id=${G1}`, cookies: begun.cookies });
    expect(new URL(used.headers.location).pathname).toBe("/oauth2/authorize");

    // A server ID that isn't one never becomes an address.
    const odd = await dash.app.inject({ method: "GET", url: "/auth/callback?code=abc&state=x&guild_id=..%2Fdev" });
    expect(odd.headers.location).toBe("/?login=failed");
    // Adding the bot gets an hour, not a login's ten minutes.
    expect(begun.begin.cookies.find((entry) => entry.name === "rabble_oauth_state").maxAge).toBe(3600);
    await dash.app.close();
    closeDatabase(dash.db);
  });

  it("falls back to Discord's plain invite page when it can't bring people back", async () => {
    const dash = await proDashboard();
    const begin = await dash.app.inject({ method: "GET", url: "/invite" });
    expect(begin.headers.location).toBe(`https://discord.com/oauth2/authorize?client_id=100000000000000001&scope=bot+applications.commands&permissions=${INVITE_PERMISSIONS}`);
    await dash.app.close();
    closeDatabase(dash.db);
  });
});

describe("where a server added through the site came from", () => {
  const G3 = "900000000000000003";
  // Adds the bot to `guildId` through `url`, the bot reporting the server just before the person lands back.
  async function add(dash, growth, guildId, url, headers) {
    const { state, cookies } = await start(dash, url, headers);
    growth.joined(guildId);
    const callback = await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${state}&guild_id=${guildId}`, cookies });
    expect(callback.headers.location).toBe(`/g/${guildId}?added=1`);
    return { state, session: { rabble_session: cookieOf(callback, "rabble_session") } };
  }

  it("keeps the name on the link, and shows it on the Developer page", async () => {
    const dash = await proDashboard({ discordExtra: { inviteUrl }, developerIds: [USER] });
    const growth = new ServerGrowthStore(dash.db);
    const { state, session } = await add(dash, growth, G1, "/invite?ref=topgg");
    // The source rides to Discord and back in the state.
    expect(state).toMatch(/^[\w-]{22}\.topgg$/);
    await add(dash, growth, G2, `/invite?utm_source=discordbotlist&guild=${G2}`);
    // A link straight to Discord's page: the dashboard never hears of it.
    growth.joined(G3);
    growth.setUp(G1);

    const { newServers } = (await dash.send(session, "GET", "/api/dev/overview")).json();
    expect(newServers).toEqual({
      days: 30,
      setupDays: 7,
      sources: [
        { source: "topgg", added: 1, setUp: 1, removed: 0 },
        { source: "dbl", added: 1, setUp: 0, removed: 0 },
        { source: "none", added: 1, setUp: 0, removed: 0 },
      ],
      total: { added: 3, setUp: 1, removed: 0 },
      before: 0,
    });
    // The list of servers names each one's link; a server from before arrivals were kept has none.
    const OLD = "900000000000000009";
    new BotHealthStore(dash.db).syncGuilds([G1, G2, G3, OLD].map((id) => ({ id, name: `Server ${id}`, icon: null, ownerId: USER, memberCount: 5, joinedAt: Date.now(), shardId: 0 })));
    const { guilds } = (await dash.send(session, "GET", "/api/dev/guilds")).json();
    expect(Object.fromEntries(guilds.map((guild) => [guild.id, guild.source]))).toEqual({ [G1]: "topgg", [G2]: "dbl", [G3]: "none", [OLD]: null });
    await dash.app.close();
    closeDatabase(dash.db);
  });

  it("falls back on the site the person came from", async () => {
    const dash = await proDashboard({ discordExtra: { inviteUrl } });
    const growth = new ServerGrowthStore(dash.db);
    await add(dash, growth, G1, "/invite", { referer: "https://top.gg/bot/100000000000000001" });
    await add(dash, growth, G2, "/invite", { referer: `${ORIGIN}/features/tickets` });
    await add(dash, growth, G3, "/invite");
    expect(growth.sourceOfEach()).toEqual(new Map([[G1, "topgg"], [G2, "site"], [G3, "direct"]]));
    // A name that isn't one is dropped, not kept as it came.
    const { state } = await start(dash, "/invite?ref=%3Cscript%3E");
    expect(state).toMatch(/^[\w-]{22}\.direct$/);
    await dash.app.close();
    closeDatabase(dash.db);
  });

  it("still knows the link when the browser came back without its cookies", async () => {
    const dash = await proDashboard({ discordExtra: { inviteUrl } });
    const growth = new ServerGrowthStore(dash.db);
    const { state } = await start(dash, "/invite?ref=discord");
    // The dashboard hears first this time; the bot reports the server after.
    const stray = await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${state}&guild_id=${G1}` });
    expect(new URL(stray.headers.location).pathname).toBe("/oauth2/authorize");
    growth.joined(G1);
    expect(growth.sourceOfEach().get(G1)).toBe("discord");
    await dash.app.close();
    closeDatabase(dash.db);
  });

  it("never counts Fix permissions or a plain login as where a server came from", async () => {
    const dash = await proDashboard({ discordExtra: { inviteUrl } });
    const growth = new ServerGrowthStore(dash.db);
    // Added from Discord's own page a minute ago, then repaired from the hello message.
    growth.joined(G1, Date.now() - 60_000);
    const repair = await start(dash, `/invite?ref=repair&guild=${G1}`);
    await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${repair.state}&guild_id=${G1}`, cookies: repair.cookies });
    expect(growth.sourceOfEach().get(G1)).toBe("none");
    // A plain login with a server and a source tacked on.
    growth.joined(G2);
    const login = await dash.app.inject({ method: "GET", url: "/auth/login" });
    const loginState = new URL(login.headers.location).searchParams.get("state");
    expect(loginState).not.toContain(".");
    await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${loginState}&guild_id=${G2}`, cookies: { rabble_oauth_state: cookieOf(login, "rabble_oauth_state") } });
    expect(growth.sourceOfEach().get(G2)).toBe("none");
    expect(dash.db.prepare("SELECT COUNT(*) AS count FROM arrival_sources").get().count).toBe(0);
    await dash.app.close();
    closeDatabase(dash.db);
  });
});

describe("Add to your own account through the site", () => {
  const read = (path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

  it("leads to Discord's page for an account, asking for commands only", async () => {
    const dash = await proDashboard();
    const response = await dash.app.inject({ method: "GET", url: "/invite/account" });
    expect(response.statusCode).toBe(302);
    const url = new URL(response.headers.location);
    expect(url.origin + url.pathname).toBe("https://discord.com/oauth2/authorize");
    // No bot, no permissions, no login and no way back: Discord shows its own "added" page.
    expect(Object.fromEntries(url.searchParams)).toEqual({ client_id: "100000000000000001", integration_type: "1", scope: "applications.commands" });
    expect(response.headers.location).toBe(accountInstallLink("100000000000000001"));
    expect(response.cookies).toEqual([]);
    expect(response.headers["cache-control"]).toBe("no-store");
    await dash.app.close();
    closeDatabase(dash.db);
  });

  it("knows from Discord's own record whether an account can add the bot", () => {
    expect(canInstallToAccount({ integration_types_config: { 0: {}, 1: {} } })).toBe(true);
    expect(canInstallToAccount({ integration_types_config: { 0: {} } })).toBe(false);
    expect(canInstallToAccount({})).toBe(false);
    expect(canInstallToAccount(null)).toBe(false);
  });

  it("is offered on the home page only while Discord says the bot can be added to an account", async () => {
    const offered = async (application) => {
      const dash = await proDashboard({ discordExtra: { application, botReach: vi.fn(async () => ({ servers: 1, members: 10 })) } });
      const { accountInstall } = (await dash.app.inject({ method: "GET", url: "/api/public/stats" })).json();
      await dash.app.close();
      closeDatabase(dash.db);
      return accountInstall;
    };
    expect(await offered(vi.fn(async () => ({ integration_types_config: { 0: {}, 1: {} } })))).toBe(true);
    expect(await offered(vi.fn(async () => ({ integration_types_config: { 0: {} } })))).toBe(false);
    // Discord can't be asked: no link, and the page's numbers still arrive.
    expect(await offered(vi.fn(async () => Promise.reject(new Error("down"))))).toBe(false);
    expect(await offered(undefined)).toBe(false);
  });

  it("stays hidden on the page until that answer arrives", () => {
    const page = read("../src/dashboard/public/app.js");
    const landing = page.slice(page.indexOf("function showLanding("), page.indexOf("// --- Pro ---"));
    expect(landing).toMatch(/\{ class: "landing-account", hidden: true \}/);
    expect(landing).toContain('h("a", { href: "/invite/account", target: "_blank", rel: "noopener" }, t("landingAccountLink"))');
    expect(landing).toContain("accountInstall.hidden = !data.accountInstall;");
  });
});
