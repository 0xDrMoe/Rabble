// Upgrade nudges: the usage meters' numbers (dashboard/planUsage.js) and the
// count of where Pro upgrades come from (plans/proFunnel.js), with the routes
// that feed and show them.
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlanUsage } from "../src/dashboard/planUsage.js";
import { PLAN_LIMITS } from "../src/dashboard/public/planLimits.js";
import { cleanUpgradeSource, proLink, UPGRADE_SOURCES, UpgradeSource } from "../src/dashboard/public/upgradeSources.js";
import { FUNNEL_KEPT_DAYS, FunnelStep, ProFunnel } from "../src/plans/proFunnel.js";
import { paidProCheckout } from "../src/plans/stripe.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { G1, G2, proDashboard, USER } from "./helpers/proDashboard.js";

const DAY = 24 * 60 * 60 * 1000;
const STRIPE = { secretKey: "sk_test_1", webhookSecret: "whsec_test", priceId: "price_1" };
const tags = (count) => Array.from({ length: count }, (_, index) => ({ name: `tag${index}`, content: "Hello" }));

describe("links to the Pro page", () => {
  it("say where they were pressed, with a known place only", () => {
    expect(proLink(UpgradeSource.METER, { server: G1 })).toBe(`/pro?server=${G1}&from=meter`);
    expect(proLink("somewhere", { section: "compare", plan: null })).toBe("/pro?section=compare&from=direct");
    expect(cleanUpgradeSource("<script>")).toBe("direct");
    expect(cleanUpgradeSource(undefined)).toBe("direct");
    expect(UPGRADE_SOURCES).toContain("discord");
  });
});

describe("ProFunnel", () => {
  let db;
  let clock;
  let funnel;
  beforeEach(() => {
    db = openDatabase();
    clock = 1000 * DAY;
    funnel = new ProFunnel(db, { now: () => clock });
  });
  afterEach(() => closeDatabase(db));

  it("counts steps per place, and anything unknown as direct", () => {
    funnel.count("meter", FunnelStep.VIEW);
    funnel.count("meter", FunnelStep.VIEW);
    funnel.count("meter", FunnelStep.CHECKOUT);
    funnel.count("nonsense", FunnelStep.VIEW);
    expect(funnel.count("meter", "paid")).toBe(false);
    const report = funnel.report();
    expect(report.sources[0]).toEqual({ source: "meter", views: 2, checkouts: 1, paid: 0 });
    expect(report.sources.find((row) => row.source === "direct")).toMatchObject({ views: 1 });
    expect(report.total).toEqual({ views: 3, checkouts: 1, paid: 0 });
  });

  it("counts a paid Checkout once, however often Stripe says so", () => {
    expect(funnel.paid({ sessionId: "cs_1", source: "limit", tier: "pro", period: "year" })).toBe(true);
    expect(funnel.paid({ sessionId: "cs_1", source: "limit" })).toBe(false);
    expect(funnel.paid({ sessionId: "", source: "limit" })).toBe(false);
    expect(funnel.paid({ sessionId: "cs_2", source: null })).toBe(true);
    const report = funnel.report();
    expect(report.sources[0]).toMatchObject({ paid: 1 });
    expect(report.total.paid).toBe(2);
    // The Checkout's own ID isn't kept.
    expect(JSON.stringify(db.prepare("SELECT * FROM pro_upgrades").all())).not.toContain("cs_1");
  });

  it("reports only the days asked for and forgets old counts", () => {
    funnel.count("landing", FunnelStep.VIEW);
    clock += 40 * DAY;
    funnel.count("overview", FunnelStep.VIEW);
    expect(funnel.report({ days: 30 }).total.views).toBe(1);
    expect(funnel.report({ days: 60 }).total.views).toBe(2);
    clock += FUNNEL_KEPT_DAYS * DAY;
    expect(funnel.prune()).toBe(1);
  });
});

describe("a paid Pro Checkout in a Stripe event", () => {
  const event = (type, object) => ({ type, data: { object: { id: "cs_9", payment_status: "paid", metadata: { user_id: USER, tier: "pro", period: "year", source: "meter" }, ...object } } });

  it("is read from the Checkout's own notes", () => {
    expect(paidProCheckout(event("checkout.session.completed"))).toEqual({ sessionId: "cs_9", source: "meter", tier: "pro", period: "year" });
    expect(paidProCheckout(event("checkout.session.completed", { payment_status: "no_payment_required" }))).toMatchObject({ source: "meter" });
    expect(paidProCheckout(event("checkout.session.async_payment_succeeded", { metadata: { kind: "lifetime", user_id: USER, tier: "branding" } }))).toEqual({ sessionId: "cs_9", source: null, tier: "branding", period: "lifetime" });
  });

  it("is nothing for gifts, AI credits, unpaid Checkouts and other events", () => {
    expect(paidProCheckout(event("checkout.session.completed", { payment_status: "unpaid" }))).toBeNull();
    expect(paidProCheckout(event("checkout.session.completed", { metadata: { kind: "gift", user_id: USER } }))).toBeNull();
    expect(paidProCheckout(event("checkout.session.completed", { metadata: { kind: "ai_topup", user_id: USER } }))).toBeNull();
    expect(paidProCheckout(event("invoice.paid"))).toBeNull();
    expect(paidProCheckout(null)).toBeNull();
  });
});

describe("plan usage", () => {
  let db;
  let guildSettings;
  beforeEach(() => {
    db = openDatabase();
    guildSettings = new GuildSettings(db);
  });
  afterEach(() => closeDatabase(db));

  it("lists what a free server has of each limited thing, fullest first", async () => {
    const free = PLAN_LIMITS.tags.free;
    await guildSettings.set(G1, Setting.TAGS, tags(free - 1));
    const feeds = { list: () => [{ kind: "rss", url: "https://a.example/feed" }] };
    const usage = createPlanUsage({ guildSettings, feeds, formFeeds: { count: () => PLAN_LIMITS.formFeeds.free }, economy: { items: () => [] } })(G1);
    expect(usage[0]).toEqual({ key: "formFeeds", used: PLAN_LIMITS.formFeeds.free, limit: PLAN_LIMITS.formFeeds.free, pro: PLAN_LIMITS.formFeeds.pro });
    expect(usage[1]).toMatchObject({ key: "tags", used: free - 1, limit: free });
    expect(usage.find((entry) => entry.key === "feeds")).toMatchObject({ used: 1 });
    // Nothing of it, or a size the admin picks: not listed.
    expect(usage.map((entry) => entry.key)).not.toEqual(expect.arrayContaining(["shopItems", "ticketPanels", "musicQueue", "autoCloseHours"]));
  });

  it("leaves out a count that can't be read", () => {
    const logger = { warn: vi.fn() };
    const usage = createPlanUsage({
      guildSettings,
      formFeeds: {
        count: () => {
          throw new Error("locked");
        },
      },
      logger,
    })(G1);
    expect(usage).toEqual([]);
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});

describe("the routes behind the nudges", () => {
  let dashboard;
  afterEach(async () => {
    await dashboard?.app.close();
  });
  const fakeStripe = () => ({
    sells: () => true,
    checkout: vi.fn(async () => "https://checkout.stripe.com/c/1"),
    lifetimeCheckout: vi.fn(async () => "https://checkout.stripe.com/c/2"),
    portal: vi.fn(async () => "https://billing.stripe.com/p/1"),
  });
  const hook = (event) => {
    const body = JSON.stringify(event);
    const time = Math.floor(Date.now() / 1000);
    const signature = `t=${time},v1=${createHmac("sha256", "whsec_test").update(`${time}.${body}`).digest("hex")}`;
    return dashboard.app.inject({ method: "POST", url: "/hooks/stripe", payload: body, headers: { "content-type": "application/json", "stripe-signature": signature } });
  };

  it("count a visit, a Checkout and a payment by place, and show developers the totals", async () => {
    const stripe = fakeStripe();
    dashboard = await proDashboard({ config: { stripe: STRIPE }, stripe, developerIds: [USER] });
    // A visitor who isn't logged in is counted too.
    expect((await dashboard.send({}, "POST", "/api/pro/visit", { from: "meter" })).statusCode).toBe(200);
    expect((await dashboard.send({}, "POST", "/api/pro/visit", { from: "anything else" })).statusCode).toBe(200);
    const cookies = await dashboard.login();
    await dashboard.send(cookies, "POST", "/api/pro/checkout", { period: "month", from: "meter" });
    expect(stripe.checkout.mock.calls[0][0].source).toBe("meter");
    await dashboard.send(cookies, "POST", "/api/pro/checkout", { period: "lifetime" });
    expect(stripe.lifetimeCheckout.mock.calls[0][0].source).toBe("direct");

    const paid = { type: "checkout.session.completed", data: { object: { id: "cs_life_1", payment_status: "paid", payment_intent: "pi_1", metadata: { kind: "lifetime", user_id: USER, tier: "pro", source: "meter" } } } };
    expect((await hook(paid)).statusCode).toBe(200);
    expect((await hook(paid)).statusCode).toBe(200);

    const { upgrades } = (await dashboard.send(cookies, "GET", "/api/dev/overview")).json();
    expect(upgrades.days).toBe(30);
    expect(upgrades.sources[0]).toEqual({ source: "meter", views: 1, checkouts: 1, paid: 1 });
    expect(upgrades.sources.find((row) => row.source === "direct")).toEqual({ source: "direct", views: 1, checkouts: 1, paid: 0 });
    expect(upgrades.total).toEqual({ views: 2, checkouts: 2, paid: 1 });
  });

  it("give a server's managers its usage, and nobody else", async () => {
    dashboard = await proDashboard();
    await dashboard.guildSettings.set(G1, Setting.TAGS, tags(PLAN_LIMITS.tags.free));
    const cookies = await dashboard.login();
    const mine = (await dashboard.send(cookies, "GET", `/api/guilds/${G1}`)).json();
    expect(mine.usage).toContainEqual({ key: "tags", used: PLAN_LIMITS.tags.free, limit: PLAN_LIMITS.tags.free, pro: PLAN_LIMITS.tags.pro });
    const theirs = await dashboard.send(cookies, "GET", `/api/guilds/${G2}`);
    expect(theirs.json().usage ?? null).toBeNull();
  });
});
