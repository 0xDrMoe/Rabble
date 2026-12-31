// Asking for a staff channel for Rabble updates where a server gets none: the
// Overview's card with its one-press answer, the servers named next to the
// news on the site, and Quick setup's start.
import { readFileSync } from "node:fs";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { turnUpdatesOff } from "../src/news/updatesChoice.js";
import { automaticReported, UPDATES_REPORT, updatesMissing } from "../src/news/updatesServers.js";
import { Setting } from "../src/settings/guildSettings.js";
import { BotHealthStore } from "../src/stats/botHealth.js";
import { dashboardSource, shellSource } from "./helpers/pageSource.js";
import { G1, G2, ORIGIN, proDashboard } from "./helpers/proDashboard.js";

const STAFF = "800000000000000003";
const LANGUAGES = ["en", "es", "de", "fr", "pt", "it", "ar"];
const locale = (language) => JSON.parse(readFileSync(new URL(`../src/dashboard/public/locales/${language}.json`, import.meta.url), "utf8"));

describe("Which servers are asked", () => {
  let dashboard;
  afterEach(async () => {
    await dashboard?.app.close();
  });
  const listed = async (cookies) => Object.fromEntries((await dashboard.send(cookies, "GET", "/api/me")).json().guilds.map((guild) => [guild.id, guild.updatesMissing]));

  it("names a server that gets none and hasn't answered, to the people who manage it", async () => {
    dashboard = await proDashboard();
    const { login, guildSettings, db } = dashboard;
    const cookies = await login();
    // G2 isn't theirs to manage, so it isn't on their list at all.
    expect(await listed(cookies)).toEqual({ [G1]: true });

    // Updates that started by themselves, as the bot last reported.
    const health = new BotHealthStore(db);
    health.writeHealth({ guildIds: [G1] }, Date.now(), UPDATES_REPORT);
    expect(await listed(cookies)).toEqual({ [G1]: false });
    health.writeHealth({ guildIds: [] }, Date.now(), UPDATES_REPORT);
    expect(await listed(cookies)).toEqual({ [G1]: true });

    // A picked channel, and "No thanks": both are answers, and off stays off.
    await guildSettings.set(G1, Setting.UPDATES_CHANNEL, STAFF);
    expect(await listed(cookies)).toEqual({ [G1]: false });
    await turnUpdatesOff(guildSettings, G1);
    expect(await listed(cookies)).toEqual({ [G1]: false });
    health.writeHealth({ guildIds: [G1] }, Date.now(), UPDATES_REPORT);
    expect(updatesMissing(guildSettings, G1, automaticReported(health))).toBe(false);
  });

  it("leaves out a server the bot isn't in", async () => {
    dashboard = await proDashboard({ discordExtra: { botGuildIds: vi.fn(async () => new Set([G2])) } });
    const cookies = await dashboard.login();
    expect(await listed(cookies)).toEqual({ [G1]: false });
  });
});

describe("A private channel for Rabble updates", () => {
  let app;
  afterEach(async () => {
    await app?.close();
  });
  const post = (cookies, guildId = G1) => app.inject({ method: "POST", url: `/api/guilds/${guildId}/setup/updates-channel`, cookies, headers: { origin: ORIGIN }, payload: {} });
  const VIEW = String(PermissionFlagsBits.ViewChannel);
  const everyone = { id: G1, name: "@everyone", permissions: VIEW, position: 0 };
  const guild = vi.fn(async (id) => ({ id, name: "A server", icon: null, owner_id: "300000000000000001", roles: [everyone] }));

  it("is made once, and the same one comes back for a second press", async () => {
    const channels = [{ id: "800000000000000001", name: "general", type: ChannelType.GuildText, position: 0 }];
    const createPrivateChannel = vi.fn(async (guildId, name) => {
      const channel = { id: `80000000000000001${channels.length}`, name, type: ChannelType.GuildText, position: 1, permission_overwrites: [{ id: guildId, type: 0, allow: "0", deny: VIEW }] };
      channels.push(channel);
      return channel;
    });
    let login;
    let guildSettings;
    ({ app, login, guildSettings } = await proDashboard({ discordExtra: { createPrivateChannel, guild, channels: vi.fn(async () => channels) } }));
    const cookies = await login();
    const first = await post(cookies);
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual({ channel: { id: "800000000000000011", name: "rabble-updates" }, created: true });
    expect(createPrivateChannel).toHaveBeenCalledWith(G1, "rabble-updates", "Rabble updates, set up by moe");
    expect((await post(cookies)).json()).toEqual({ channel: { id: "800000000000000011", name: "rabble-updates" }, created: false });
    expect(createPrivateChannel).toHaveBeenCalledTimes(1);
    // Making it answers nothing yet: the page saves it like any other channel.
    expect(guildSettings.all(G1)).toEqual({});
    const saved = await app.inject({ method: "PUT", url: `/api/guilds/${G1}/settings`, cookies, headers: { origin: ORIGIN }, payload: { updatesChannelId: "800000000000000011" } });
    expect(saved.statusCode).toBe(200);
    expect(guildSettings.all(G1)).toEqual({ updatesChannelId: "800000000000000011" });
  });

  it("isn't a channel of that name that members can see", async () => {
    const open = { id: "800000000000000005", name: "rabble-updates", type: ChannelType.GuildText, position: 0, permission_overwrites: [] };
    const channels = [open];
    const createPrivateChannel = vi.fn(async (guildId, name) => ({ id: "800000000000000019", name, type: ChannelType.GuildText, position: 1 }));
    let login;
    ({ app, login } = await proDashboard({ discordExtra: { createPrivateChannel, guild, channels: vi.fn(async () => channels) } }));
    const made = await post(await login());
    expect(made.json()).toEqual({ channel: { id: "800000000000000019", name: "rabble-updates" }, created: true });
  });

  it("says so when the bot can't make channels, and is only for people who manage the server", async () => {
    const createPrivateChannel = vi.fn(async () => {
      throw Object.assign(new Error("Missing Permissions"), { status: 403 });
    });
    let login;
    ({ app, login } = await proDashboard({ discordExtra: { createPrivateChannel } }));
    const cookies = await login();
    const refused = await post(cookies);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ error: "no-permission", key: "api_setupNoChannel" });
    expect((await post(cookies, G2)).statusCode).toBe(403);
    expect(createPrivateChannel).toHaveBeenCalledTimes(1);
    expect((await post({})).statusCode).toBe(401);
  });

  it("has the name the picker shows, in every language", () => {
    const server = readFileSync(new URL("../src/dashboard/app.js", import.meta.url), "utf8");
    expect(server).toContain('const SETUP_UPDATES_CHANNEL = "rabble-updates";');
    for (const language of LANGUAGES) {
      expect(locale(language).updatesNewChannel, language).toContain("#rabble-updates");
    }
  });
});

describe("The Overview's card while a server gets no updates", () => {
  const page = dashboardSource();
  const offer = page.slice(page.indexOf("function updatesOffer("), page.indexOf("function setupCard("));

  it("starts on a staff channel, or else on a private one Rabble makes", () => {
    expect(offer).toContain('channel.options[0].after(h("option", { value: NEW_UPDATES_CHANNEL }, t("updatesNewChannel")));');
    expect(offer).toMatch(/if \(!forStaff\) \{\s+channel\.value = NEW_UPDATES_CHANNEL;/);
    // The button says that a channel will be made.
    expect(offer).toContain('channel.value === NEW_UPDATES_CHANNEL ? "updatesInviteOnNew"');
    expect(offer).toContain("`/api/guilds/${guild.id}/setup/updates-channel`");
    // Where updates already go by themselves there is nothing to make.
    expect(offer).toMatch(/if \(!automatic\) \{\s+channel\.options\[0\]\.after\(/);
  });

  it("is lit, says that they're not on, and shows the newest post", () => {
    expect(offer).toContain('updates-offer tone-pink${automatic ? "" : " updates-ask"}');
    expect(offer).toContain('automatic ? null : h("span", { class: "badge badge-pink" }, t("updatesNotOn"))');
    expect(offer).toContain('latest.textContent = t("updatesLatest", { title: post.title });');
    const styles = readFileSync(new URL("../src/dashboard/public/style.css", import.meta.url), "utf8");
    expect(styles).toMatch(/\.updates-ask \{[^}]*border-color/);
  });

  it("still saves one answer for the whole server", () => {
    expect(offer.match(/method: "PUT"/g)).toHaveLength(1);
    expect(offer.match(/updatesChannelId: id/g)).toHaveLength(1);
  });
});

describe("Next to the news on the site", () => {
  const shell = shellSource();
  const ask = shell.slice(shell.indexOf("function updatesAsk("), shell.indexOf("// The text of a post"));

  it("names the reader's servers that get none, each a link to its Overview", () => {
    expect(ask).toContain("guilds.filter((guild) => guild.updatesMissing)");
    expect(ask).toContain("href: `/g/${guild.id}/overview`");
    // A server's name is set as text, and a long list is cut short.
    expect(ask).toContain('h("span", {}, guild.name)');
    expect(ask).toContain('t("newsServersMore", { count: formatNumber(asking.length - ASK_SERVERS_SHOWN) })');
  });

  it("is on the server list's news card and above the posts on the news page", () => {
    expect(dashboardSource()).toContain('post.body.split(/\\n\\s*\\n/)[0].trim()), updatesAsk(ready)),');
    const news = shell.slice(shell.indexOf("async function showNews("), shell.indexOf("// --- Incidents"));
    expect(news.indexOf("updates-ask")).toBeGreaterThan(-1);
    expect(news.indexOf("updates-ask")).toBeLessThan(news.indexOf("newsPost(post"));
    // Whoever is asked there doesn't read the same thing again under the posts.
    expect(news).toContain('...(ask ? [] : [h("p", { class: "muted news-dm-hint" }, icon("hash", "icon small"), t("newsChannelHint"))])');
  });
});

describe("Quick setup's question about Rabble updates", () => {
  const page = dashboardSource();
  const dialog = page.slice(page.indexOf("function openQuickSetup("), page.indexOf("// --- Cases ---"));

  it("starts on the logs channel for a server that gets none and hasn't answered", () => {
    expect(dialog).toContain('let logsFirst = updatesStart === "" && updatesUndecided(data);');
    expect(dialog).toMatch(/\} else if \(logsFirst && !withLogs\.disabled\) \{\s+updates\.value = LOGS_CHANNEL;/);
    // Until someone picks there: their choice isn't put back.
    expect(dialog).toContain('updates.addEventListener("change", () => (logsFirst = false));');
  });
});
