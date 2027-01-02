import { afterEach, describe, expect, it } from "vitest";
import { MAX_OWN_STATUSES, MAX_STATUS_LENGTH } from "../src/dashboard/public/statusText.js";
import { BotHealthStore, STATUS_REPORT } from "../src/stats/botHealth.js";
import { OFFLINE_AFTER_MS } from "../src/stats/botStats.js";
import { ORIGINAL_STATUSES, StatusMessageStore } from "../src/stats/statusMessages.js";
import { closeDatabase } from "../src/storage/database.js";
import { proDashboard, USER } from "./helpers/proDashboard.js";

const PATH = "/api/dev/status";

describe("status messages on the Developer page", () => {
  let dashboard;
  afterEach(async () => {
    await dashboard?.app.close();
    closeDatabase(dashboard.db);
  });
  const developer = async () => {
    dashboard = await proDashboard({ developerIds: [USER] });
    const cookies = await dashboard.login();
    return { ...dashboard, call: async (method, url, payload) => dashboard.send(cookies, method, url, payload) };
  };

  it("are for developers only", async () => {
    dashboard = await proDashboard();
    const { send, login, db } = dashboard;
    const cookies = await login();
    for (const [method, url, body] of [
      ["GET", PATH],
      ["POST", PATH, { text: "Hi" }],
      ["PATCH", `${PATH}/servers`, { on: false }],
      ["DELETE", `${PATH}/1`],
    ]) {
      expect((await send({}, method, url, body)).statusCode, `${method} signed out`).toBe(401);
      expect((await send(cookies, method, url, body)).statusCode, `${method} as anyone else`).toBe(404);
    }
    expect(new StatusMessageStore(db).list().every((message) => message.on && !message.own)).toBe(true);
    // The page itself is the site's shell, like the other Developer pages.
    expect((await send({}, "GET", "/dev/status")).statusCode).toBe(200);
  });

  it("lists every message with what the bot shows now", async () => {
    const { call, db } = await developer();
    const before = (await call("GET", PATH)).json();
    expect(before.messages.map(({ id }) => id)).toEqual(ORIGINAL_STATUSES.map(({ id }) => id));
    expect(before.live).toEqual({ off: false, text: null, fresh: false, values: {} });
    expect(before.max).toEqual({ text: MAX_STATUS_LENGTH, own: MAX_OWN_STATUSES });

    const health = new BotHealthStore(db);
    const values = { servers: "45", ping: null };
    health.writeHealth({ text: "🦋 Hi", values }, Date.now(), STATUS_REPORT);
    expect((await call("GET", PATH)).json().live).toEqual({ off: false, text: "🦋 Hi", fresh: true, values });
    // The bot went quiet.
    health.writeHealth({ text: "🦋 Hi", values }, Date.now() - OFFLINE_AFTER_MS - 1000, STATUS_REPORT);
    expect((await call("GET", PATH)).json().live.fresh).toBe(false);
    // BOT_STATUS=off is only said once, when the bot starts.
    health.writeHealth({ off: true }, Date.now() - OFFLINE_AFTER_MS - 1000, STATUS_REPORT);
    expect((await call("GET", PATH)).json().live).toEqual({ off: true, text: null, fresh: true, values: {} });
  });

  it("adds, changes and deletes messages, and logs who did", async () => {
    const { call } = await developer();
    const added = (await call("POST", PATH, { text: "  Hi\nfrom\u202E {servers}  servers ", days: { first: "12-20", last: "01-05" } })).json().message;
    expect(added).toEqual({ id: expect.any(String), own: true, text: "Hi from {servers} servers", days: { first: "12-20", last: "01-05" }, on: true, edited: false });
    expect((await call("PATCH", `${PATH}/${added.id}`, { text: "Hello", days: null })).json().message).toMatchObject({ text: "Hello", days: null });
    expect((await call("PATCH", `${PATH}/${added.id}`, { on: false })).json().message.on).toBe(false);
    expect((await call("DELETE", `${PATH}/${added.id}`)).json()).toEqual({ deleted: true });
    expect((await call("DELETE", `${PATH}/${added.id}`)).statusCode).toBe(404);

    expect((await call("PATCH", `${PATH}/ping`, { text: "{ping} ms" })).json().message).toMatchObject({ text: "{ping} ms", edited: true });
    expect((await call("PATCH", `${PATH}/ping`, { reset: true })).json().message).toMatchObject({ edited: false });

    const { actions } = (await call("GET", "/api/dev/actions")).json();
    expect(actions.map(({ action, details }) => [action, details.what])).toEqual(["reset", "edit", "delete", "off", "edit", "add"].map((what) => ["status", what]));
    expect(actions.at(-1)).toMatchObject({ userId: USER, details: { text: "Hi from {servers} servers" } });
  });

  it("refuses what Discord couldn't show, and says why", async () => {
    const { call, db } = await developer();
    new BotHealthStore(db).writeHealth({ text: null, values: { site: "a-very-long-site-name.example.com" } }, Date.now(), STATUS_REPORT);
    const refused = async (body, error) => {
      const answer = await call("POST", PATH, body);
      expect([answer.statusCode, answer.json().error], JSON.stringify(body)).toEqual([400, error]);
      expect(answer.json().message).toEqual(expect.any(String));
    };
    await refused({}, "bad-text");
    await refused({ text: " \n " }, "bad-text");
    await refused({ text: 5 }, "bad-text");
    await refused({ text: "x".repeat(MAX_STATUS_LENGTH + 1) }, "bad-text");
    // Short enough as typed, too long once the site's address is in it.
    await refused({ text: `${"x".repeat(MAX_STATUS_LENGTH - 6)}{site}` }, "bad-text");
    await refused({ text: "{server} servers" }, "bad-number");
    for (const days of [{}, { first: "02-30", last: "03-01" }, { first: "01-01" }, "01-01"]) {
      await refused({ text: "Hi", days }, "bad-days");
    }
    expect((await call("PATCH", `${PATH}/servers`, { on: "yes" })).json().error).toBe("bad-choice");
    expect((await call("PATCH", `${PATH}/servers`, {})).json().error).toBe("bad-choice");
    for (const id of ["nope", "999", "0", "..%2Fnews"]) {
      expect((await call("PATCH", `${PATH}/${id}`, { on: false })).statusCode, id).toBe(404);
    }
    // Rabble's own can only be switched off, and only they have original words.
    expect((await call("DELETE", `${PATH}/servers`)).statusCode).toBe(404);
    const store = new StatusMessageStore(db);
    const mine = store.add({ text: "Mine" });
    expect((await call("PATCH", `${PATH}/${mine.id}`, { reset: true })).statusCode).toBe(404);
    while (store.add({ text: "More" })) {
      // Up to the limit.
    }
    expect(store.list().filter((message) => message.own)).toHaveLength(MAX_OWN_STATUSES);
    await refused({ text: "One too many" }, "too-many");
  });
});
