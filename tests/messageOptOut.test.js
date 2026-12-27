import { describe, expect, it, vi } from "vitest";
import { createMyDataCommand } from "../src/commands/myData.js";
import { AccountPrefStore } from "../src/members/accountPrefs.js";
import { createMessageCopyButtons, createMessageOptOut, MESSAGE_COPY_PREFIX, noMessageOptOut } from "../src/members/messageOptOut.js";
import { QuoteStore } from "../src/quotes/quoteStore.js";
import { openDatabase } from "../src/storage/database.js";

function setup() {
  const db = openDatabase(":memory:");
  const prefs = new AccountPrefStore(db);
  const quoteStore = new QuoteStore(db);
  return { db, prefs, quoteStore, optOut: createMessageOptOut({ prefs, quoteStore, now: () => 5 }) };
}

const press = (customId, userId = "42") => ({ customId, user: { id: userId }, locale: "en-US", reply: vi.fn() });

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
  });

  it("the buttons turn it on and off for the person who pressed", async () => {
    const { optOut } = setup();
    const { handle } = createMessageCopyButtons({ optOut }).componentPrefixes[MESSAGE_COPY_PREFIX];
    const off = press(`${MESSAGE_COPY_PREFIX}off`);
    await handle(off);
    expect(optOut.isOn("42")).toBe(true);
    expect(off.reply.mock.calls[0][0].content).toContain("keeps no copy");
    expect(off.reply.mock.calls[0][0].flags).toBeTruthy();
    await handle(press(`${MESSAGE_COPY_PREFIX}on`));
    expect(optOut.isOn("42")).toBe(false);
  });

  it("/mydata shows the choice and offers the opposite", async () => {
    const { optOut, prefs } = setup();
    const command = createMyDataCommand({ contact: "a@b.c", accountPrefs: prefs, messageOptOut: optOut });
    const ask = async () => {
      const interaction = { user: { id: "42" }, locale: "en-US", reply: vi.fn() };
      await command.execute(interaction);
      const sent = interaction.reply.mock.calls[0][0];
      return { content: sent.content, ids: sent.components[0].toJSON().components.map((button) => button.custom_id) };
    };
    let shown = await ask();
    expect(shown.ids).toEqual([`${MESSAGE_COPY_PREFIX}off`, "news:on"]);
    expect(shown.content).toContain("keeps a copy");
    optOut.set("42", true);
    shown = await ask();
    expect(shown.ids[0]).toBe(`${MESSAGE_COPY_PREFIX}on`);
    expect(shown.content).toContain("not to keep copies");
    expect(shown.content.length).toBeLessThan(2000);
    expect(Object.keys(command.componentPrefixes)).toEqual(["news:", MESSAGE_COPY_PREFIX]);
  });

  it("/mydata has no such button without the opt-out", async () => {
    const command = createMyDataCommand({ contact: "a@b.c" });
    const interaction = { user: { id: "42" }, locale: "en-US", reply: vi.fn() };
    await command.execute(interaction);
    expect(interaction.reply.mock.calls[0][0].components).toEqual([]);
    expect(noMessageOptOut.isOn("42")).toBe(false);
  });
});
