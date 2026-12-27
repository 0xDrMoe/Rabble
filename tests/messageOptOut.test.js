import { describe, expect, it } from "vitest";
import { AccountPrefStore } from "../src/members/accountPrefs.js";
import { createMessageOptOut, noMessageOptOut } from "../src/members/messageOptOut.js";
import { QuoteStore } from "../src/quotes/quoteStore.js";
import { openDatabase } from "../src/storage/database.js";

function setup() {
  const db = openDatabase(":memory:");
  const prefs = new AccountPrefStore(db);
  const quoteStore = new QuoteStore(db);
  return { db, prefs, quoteStore, optOut: createMessageOptOut({ prefs, quoteStore, now: () => 5 }) };
}

describe("Don't keep my messages", () => {
  it("is off until the person turns it on, and remembers the choice", () => {
    const { optOut, prefs } = setup();
    expect(optOut.isOn("42")).toBe(false);
    expect(optOut.set("42", true)).toBe(true);
    expect(optOut.isOn("42")).toBe(true);
    expect(optOut.isOn("43")).toBe(false);
    expect(optOut.isOn(null)).toBe(false);
    optOut.set("42", false);
    expect(optOut.isOn("42")).toBe(false);
    // The news choice is its own.
    expect(prefs.newsOn("42")).toBe(false);
  });

  it("keeps the news choice when the message choice changes, and the other way round", () => {
    const { optOut, prefs } = setup();
    prefs.setNews("42", true);
    optOut.set("42", true);
    expect(prefs.newsOn("42")).toBe(true);
    prefs.setNews("42", false);
    expect(optOut.isOn("42")).toBe(true);
  });

  it("also blocks quotes, and leaves them blocked when turned back off", () => {
    const { optOut, quoteStore } = setup();
    optOut.set("42", true);
    expect(quoteStore.isOptedOut("42")).toBe(true);
    optOut.set("42", false);
    expect(quoteStore.isOptedOut("42")).toBe(true);
  });

  it("deletes nothing that is already kept", () => {
    const { db, optOut } = setup();
    db.prepare("INSERT INTO recent_messages (id, guild_id, channel_id, author_id, content, created_at) VALUES ('1', 'g', 'c', '42', 'hello', 1)").run();
    optOut.set("42", true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM recent_messages").get().n).toBe(1);
    expect(noMessageOptOut.isOn("42")).toBe(false);
  });
});
