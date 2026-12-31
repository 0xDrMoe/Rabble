// The names of the links that bring new servers (dashboard/public/addSources.js).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ADD_SOURCES, addLink, AddSource, cleanAddSource, givenSource, inviteSource, sourceOfHost, sourceOfState, stateWithSource, visitorSource } from "../src/dashboard/public/addSources.js";

const SITE = "rabble.example";

describe("the source of a new server", () => {
  it("is a short lowercase name, with the known listings spelled one way", () => {
    expect(cleanAddSource("topgg")).toBe("topgg");
    expect(cleanAddSource(" Top.GG ")).toBe("topgg");
    expect(cleanAddSource("discordbotlist.com")).toBe("dbl");
    expect(cleanAddSource("discordbotlist")).toBe("dbl");
    // Any name someone gives a link of their own.
    expect(cleanAddSource("youtube")).toBe("youtube");
    expect(cleanAddSource("streamer-kit")).toBe("streamer-kit");
    expect(cleanAddSource("a".repeat(40))).toBe("a".repeat(40));
    for (const bad of ["", " ", "a".repeat(41), "two words", "<b>", "a/b", "-x", "x-", "a_b", "é", null, undefined, 5, ["topgg"]]) {
      expect(cleanAddSource(bad), String(bad)).toBeNull();
    }
    // What the dashboard works out for itself can't come from a link.
    expect(cleanAddSource("none")).toBeNull();
    expect(cleanAddSource("before")).toBeNull();
  });

  it("reads the name a link carries", () => {
    expect(givenSource(new URLSearchParams("ref=topgg"))).toBe("topgg");
    expect(givenSource({ ref: "DBL" })).toBe("dbl");
    // Some listings add their own.
    expect(givenSource({ utm_source: "top.gg" })).toBe("topgg");
    // ?ref= wins, unless it isn't a name.
    expect(givenSource({ ref: "discord", utm_source: "topgg" })).toBe("discord");
    expect(givenSource({ ref: "not a name", utm_source: "topgg" })).toBe("topgg");
    expect(givenSource({ ref: ["a", "b"] })).toBeNull();
    expect(givenSource({})).toBeNull();
    expect(givenSource(undefined)).toBeNull();
  });

  it("names the site someone came from", () => {
    expect(sourceOfHost("top.gg")).toBe("topgg");
    expect(sourceOfHost("www.discordbotlist.com")).toBe("dbl");
    expect(sourceOfHost("www.google.de")).toBe("google");
    expect(sourceOfHost("google.co.uk")).toBe("google");
    expect(sourceOfHost("duckduckgo.com")).toBe("duckduckgo");
    expect(sourceOfHost("Blog.Example.org:8080")).toBe("blog.example.org");
    // Discord's sites say nothing: every login passes through them.
    for (const host of ["discord.com", "ptb.discord.com", "canary.discord.com", "discordapp.com"]) {
      expect(sourceOfHost(host), host).toBeNull();
    }
    // Nor does the site itself.
    expect(sourceOfHost(SITE, SITE)).toBeNull();
    expect(sourceOfHost(`www.${SITE}`, SITE)).toBeNull();
    expect(sourceOfHost("")).toBeNull();
    expect(sourceOfHost(undefined)).toBeNull();
  });

  it("knows where a visitor to the site came from", () => {
    expect(visitorSource({ search: "?ref=topgg", referrer: "https://www.google.com/", host: SITE })).toBe("topgg");
    expect(visitorSource({ search: "", referrer: "https://top.gg/bot/1", host: SITE })).toBe("topgg");
    expect(visitorSource({ search: "?login=failed", referrer: "https://www.google.com/search?q=x", host: SITE })).toBe("google");
    // Another page of the site, back from a login, or nothing at all.
    expect(visitorSource({ search: "", referrer: `https://${SITE}/features`, host: SITE })).toBeNull();
    expect(visitorSource({ search: "", referrer: "https://discord.com/", host: SITE })).toBeNull();
    expect(visitorSource({ search: "", referrer: "", host: SITE })).toBeNull();
    expect(visitorSource({ search: "", referrer: "not an address", host: SITE })).toBeNull();
    expect(visitorSource()).toBeNull();
  });

  it("decides what /invite keeps", () => {
    expect(inviteSource({ query: { ref: "topgg" }, referrer: `https://${SITE}/`, host: SITE })).toBe("topgg");
    expect(inviteSource({ query: {}, referrer: "https://top.gg/", host: SITE })).toBe("topgg");
    expect(inviteSource({ query: {}, referrer: "https://some.blog/post", host: SITE })).toBe("some.blog");
    // A page of the site that didn't say which.
    expect(inviteSource({ query: {}, referrer: `https://${SITE}/features/tickets`, host: SITE })).toBe(AddSource.SITE);
    // Nothing to go by: typed, a bookmark, a link in an app.
    expect(inviteSource({ query: {}, referrer: undefined, host: SITE })).toBe(AddSource.DIRECT);
    expect(inviteSource({ query: {}, referrer: "https://discord.com/channels/1/2", host: SITE })).toBe(AddSource.DIRECT);
    expect(inviteSource({ query: { ref: "none" }, referrer: "", host: SITE })).toBe(AddSource.DIRECT);
    expect(inviteSource()).toBe(AddSource.DIRECT);
  });

  it("builds the site's Add to Discord address", () => {
    expect(addLink("/invite", AddSource.HOME)).toBe("/invite?ref=home");
    expect(addLink(`https://${SITE}/invite`, AddSource.SERVERS, "100000000000000001")).toBe(`https://${SITE}/invite?ref=servers&guild=100000000000000001`);
    expect(addLink("/invite", null, "100000000000000001")).toBe("/invite?guild=100000000000000001");
    expect(addLink("/invite", "not a name")).toBe("/invite");
    expect(addLink(undefined, AddSource.BOT)).toBe("/invite?ref=bot");
    // Discord's own page (no site to come back to) only takes the server.
    const discord = "https://discord.com/oauth2/authorize?client_id=1&scope=bot";
    expect(addLink(discord, AddSource.HOME)).toBe(discord);
    expect(addLink(discord, AddSource.SERVERS, "100000000000000001")).toBe(`${discord}&guild_id=100000000000000001`);
  });

  it("carries the source through Discord inside the login's state", () => {
    expect(stateWithSource("abc_-123", "topgg")).toBe("abc_-123.topgg");
    expect(stateWithSource("abc", "blog.example.org")).toBe("abc.blog.example.org");
    expect(stateWithSource("abc", "not a name")).toBe("abc");
    expect(sourceOfState("abc_-123.topgg")).toBe("topgg");
    expect(sourceOfState("abc.blog.example.org")).toBe("blog.example.org");
    // A plain login's state, or anything else.
    expect(sourceOfState("abc")).toBeNull();
    expect(sourceOfState("abc.")).toBeNull();
    expect(sourceOfState("abc.<script>")).toBeNull();
    expect(sourceOfState("abc.none")).toBeNull();
    expect(sourceOfState(undefined)).toBeNull();
    expect(sourceOfState(["a.topgg"])).toBeNull();
  });

  it("has a name on the Developer page for every source it can show", () => {
    const english = JSON.parse(readFileSync(new URL("../src/dashboard/public/locales/en.json", import.meta.url), "utf8"));
    // Fix permissions is never kept, and servers from before are only counted.
    const shown = ADD_SOURCES.filter((source) => source !== AddSource.REPAIR && source !== AddSource.BEFORE);
    for (const source of shown) {
      expect(english, source).toHaveProperty(`newSource_${source}`);
    }
    expect(Object.keys(english).filter((key) => key.startsWith("newSource_")).sort()).toEqual(shown.map((source) => `newSource_${source}`).sort());
  });
});
