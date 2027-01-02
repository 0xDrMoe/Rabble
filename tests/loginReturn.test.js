// A link to a server's dashboard, opened by someone who isn't logged in:
// they log in and land on that page (public/loginReturn.js, /auth/login).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SAFE_NEXT } from "../src/dashboard/app.js";
import { loginHref, returnPath } from "../src/dashboard/public/loginReturn.js";
import { closeDatabase } from "../src/storage/database.js";
import { shellSource } from "./helpers/pageSource.js";
import { G1, proDashboard } from "./helpers/proDashboard.js";

const LANGUAGES = ["en", "es", "de", "fr", "pt", "it", "ar"];
const strings = (language) => JSON.parse(readFileSync(new URL(`../src/dashboard/public/locales/${language}.json`, import.meta.url), "utf8"));

// What Rabble posts in Discord, and what the site's own flow uses.
const SERVER_LINKS = [`/g/${G1}`, `/g/${G1}?added=1`, `/g/${G1}/activity`, `/g/${G1}/ai`, `/g/${G1}/cases?case=128`, `/g/${G1}/appeals?appeal=4`, `/g/${G1}/tickets?ticket=17`, `/g/${G1}/tickethistory?ticket=17`];

// Addresses that must never ride along with a login.
const UNSAFE = [
  `//evil.example.com/g/${G1}`,
  `https://evil.example.com/g/${G1}`,
  `/g/${G1}@evil.example.com`,
  `/g/${G1}/../dev`,
  `/g/${G1}/cases/extra`,
  `/g/${G1}?added=2`,
  `/g/${G1}?added=1&next=//evil.example.com`,
  `/g/${G1}/cases?case=1&to=//evil.example.com`,
  `/g/${G1}/cases?q=//evil.example.com`,
  `/g/${G1}?added=1#//evil.example.com`,
  `/g/${G1}\\evil.example.com`,
  "/g/123",
  "/g/not-a-server",
  "/dev",
  "/servers",
];

describe("the page to come back to", () => {
  it("is the server page that was opened", () => {
    for (const link of SERVER_LINKS) {
      const [pathname, query] = link.split("?");
      expect(returnPath(pathname, query ? `?${query}` : ""), link).toBe(link);
    }
    // A trailing slash is the same page.
    expect(returnPath(`/g/${G1}/`)).toBe(`/g/${G1}`);
    expect(returnPath(`/g/${G1}/automod/`, "")).toBe(`/g/${G1}/automod`);
  });

  it("leaves out a query it doesn't know, and keeps the page", () => {
    expect(returnPath(`/g/${G1}/cases`, "?q=spam&action=ban")).toBe(`/g/${G1}/cases`);
    expect(returnPath(`/g/${G1}`, "?added=2")).toBe(`/g/${G1}`);
    expect(returnPath(`/g/${G1}`, "?login=failed")).toBe(`/g/${G1}`);
  });

  it("is nothing for any other page", () => {
    for (const pathname of ["/", "/servers", "/pro", "/dev", "/guide", "/g/123", `/appeal/${G1}`, `/g/${G1}/cases/extra`, `//evil.example.com/g/${G1}`, undefined, null]) {
      expect(returnPath(pathname, ""), String(pathname)).toBeNull();
    }
    expect(loginHref("/pro", "")).toBe("/auth/login");
  });

  it("rides along with the login link, encoded", () => {
    expect(loginHref(`/g/${G1}`, "?added=1")).toBe(`/auth/login?next=${encodeURIComponent(`/g/${G1}?added=1`)}`);
    expect(loginHref(`/g/${G1}/tickets`, "?ticket=17")).toBe(`/auth/login?next=%2Fg%2F${G1}%2Ftickets%3Fticket%3D17`);
  });
});

describe("the dashboard's check of that page", () => {
  it("accepts every server link, and nothing that leads elsewhere", () => {
    for (const link of SERVER_LINKS) {
      expect(SAFE_NEXT.test(link), link).toBe(true);
    }
    for (const link of UNSAFE) {
      expect(SAFE_NEXT.test(link), link).toBe(false);
    }
  });

  it("still accepts the pages it did before", () => {
    for (const link of [`/transcripts/${G1}/12`, `/transcripts/${G1}/12?k=${"a".repeat(22)}`, "/pro", "/pro?section=compare", `/pro?back=${G1}`, "/account", `/account?back=${G1}`]) {
      expect(SAFE_NEXT.test(link), link).toBe(true);
    }
  });

  it("ends a login on the server page that was asked for", async () => {
    const dash = await proDashboard();
    const finish = async (next) => {
      const begin = await dash.app.inject({ method: "GET", url: `/auth/login?next=${encodeURIComponent(next)}` });
      const cookie = (name) => begin.cookies.find((entry) => entry.name === name)?.value;
      const state = new URL(begin.headers.location).searchParams.get("state");
      const cookies = { rabble_oauth_state: cookie("rabble_oauth_state") };
      if (cookie("rabble_next")) {
        cookies.rabble_next = cookie("rabble_next");
      }
      const callback = await dash.app.inject({ method: "GET", url: `/auth/callback?code=abc&state=${state}`, cookies });
      return { location: callback.headers.location, kept: Boolean(cookie("rabble_next")) };
    };
    for (const link of SERVER_LINKS) {
      expect(await finish(link), link).toEqual({ location: link, kept: true });
    }
    // Anything else is dropped before Discord is even asked: the server list, as ever.
    for (const link of UNSAFE.slice(0, 6)) {
      expect(await finish(link), link).toEqual({ location: "/servers", kept: false });
    }
    await dash.app.close();
    closeDatabase(dash.db);
  });
});

describe("a server link opened while logged out", () => {
  const shell = shellSource();
  const login = shell.slice(shell.indexOf("function showLogin()"), shell.indexOf("// --- Landing page"));

  it("shows the login card, not the home page", () => {
    expect(login).toContain("const serverPage = returnPath(location.pathname, location.search) !== null;");
    expect(login).toMatch(/if \(!appealing && !serverPage\) \{\s+showLanding\(failedLogin\);/);
    expect(login).toContain('t(appealing ? "appealLoginIntro" : "serverLoginIntro")');
  });

  it("logs in with the page to come back to", () => {
    expect(login).toContain("href: loginHref(location.pathname, location.search)");
    expect(login).not.toContain('href: "/auth/login"');
  });

  it("says so in every language", () => {
    for (const language of LANGUAGES) {
      const text = strings(language);
      expect(text.serverLoginIntro, language).toEqual(expect.any(String));
      expect(text.serverLoginIntro.length, language).toBeGreaterThan(20);
      // The sentence it replaced was never shown; nothing should bring it back unused.
      expect(text, language).not.toHaveProperty("loginIntro");
    }
  });
});
