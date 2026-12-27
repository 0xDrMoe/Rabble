import { describe, expect, it, vi } from "vitest";
import { createPrivacyPurge, createPrivacyRequests, HOLD_DAYS, NOTE_KEEP_DAYS, Reason, RequestStatus, USER_TABLES } from "../src/members/privacyRequests.js";
import { PERSONAL_DATA } from "../src/members/personalData.js";
import { openDatabase } from "../src/storage/database.js";
import { fakeLogger } from "./helpers/fakes.js";

const GUILD = "900000000000000001";
const ME = "300000000000000020";
const OTHER = "300000000000000040";
const DAY = 24 * 60 * 60 * 1000;

function setup() {
  const db = openDatabase();
  let time = 1_000_000;
  const onErased = vi.fn();
  const requests = createPrivacyRequests({ database: db, now: () => time, onErased });
  for (const userId of [ME, OTHER]) {
    db.prepare("INSERT INTO reminders (guild_id, channel_id, user_id, text, created_at, due_at, delivered_at) VALUES (?, '1', ?, 'x', 0, 1, 2)").run(GUILD, userId);
    db.prepare("INSERT INTO highlights (guild_id, user_id, word) VALUES (?, ?, 'rabble')").run(GUILD, userId);
    db.prepare("INSERT INTO member_xp (guild_id, user_id, user_tag, xp, messages, last_xp_at) VALUES (?, ?, 'name', 50, 5, 0)").run(GUILD, userId);
    db.prepare("INSERT INTO member_events (guild_id, user_id, kind, at) VALUES (?, ?, 'join', 0)").run(GUILD, userId);
    db.prepare("INSERT INTO cases (guild_id, case_number, action, user_id, user_tag, moderator_id, moderator_tag, reason, created_at, updated_at) VALUES (?, ?, 'warn', ?, 'name', '1', 'mod', 'spam', 0, 0)").run(GUILD, userId === ME ? 1 : 2, userId);
  }
  const count = (table, column = "user_id", userId = ME) => Number(db.prepare(`SELECT COUNT(*) AS total FROM ${table} WHERE ${column} = ?`).get(userId).total);
  return { db, requests, onErased, count, advance: (ms) => (time += ms), at: () => time };
}

describe("the list of tables that hold a user ID", () => {
  it("names every table with a user ID column, so each new feature has to choose", () => {
    const db = openDatabase();
    const userColumn = /(^|_)(user|author|member|owner|moderator|inviter|host|buyer|reporter|actor|winner|referrer|referred)(_id)?$|_by$|^only_user$/;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => row.name);
    const missing = [];
    for (const table of tables) {
      if (table === "privacy_requests") {
        continue;
      }
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name).filter((name) => userColumn.test(name) && name !== "member_count");
      const listed = new Set(USER_TABLES[table]?.columns ?? []);
      missing.push(...columns.filter((column) => !listed.has(column)).map((column) => `${table}.${column}`));
    }
    expect(missing).toEqual([]);
  });

  it("only names tables and columns that exist, each either deleted or kept with a reason", () => {
    const db = openDatabase();
    for (const [table, entry] of Object.entries(USER_TABLES)) {
      const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
      expect(entry.columns.length, table).toBeGreaterThan(0);
      for (const column of [...entry.columns, ...(entry.omit ?? [])]) {
        expect(columns.has(column), `${table}.${column}`).toBe(true);
      }
      expect(Boolean(entry.erase) !== Boolean(entry.keep), table).toBe(true);
    }
    // Everything members/personalData.js deletes is marked so here.
    const personalTables = new Set(PERSONAL_DATA.flatMap((entry) => entry.remove.map((sql) => sql.match(/(?:FROM|UPDATE) (\w+)/)[1])));
    const marked = Object.entries(USER_TABLES).filter(([, entry]) => entry.erase === "personalData" || Array.isArray(entry.erase)).map(([table]) => table);
    for (const table of personalTables) {
      expect(marked, table).toContain(table);
    }
  });
});

describe("a deletion request", () => {
  it("holds the data for 14 days, then deletes it for good and keeps safety records", () => {
    const { requests, onErased, count, advance } = setup();
    const { request, created } = requests.request(ME, { note: "ticket 12" });
    expect(created).toBe(true);
    expect(request).toMatchObject({ userId: ME, status: RequestStatus.PENDING, reason: Reason.EMAIL, note: "ticket 12" });
    expect(request.purgeAt - request.requestedAt).toBe(HOLD_DAYS * DAY);
    expect(HOLD_DAYS).toBe(14);
    // Asking again doesn't restart the clock.
    advance(DAY);
    expect(requests.request(ME)).toMatchObject({ created: false, request: { id: request.id, purgeAt: request.purgeAt } });

    advance(12 * DAY);
    expect(requests.runDue()).toEqual([]);
    expect(count("member_xp")).toBe(1);

    advance(DAY);
    expect(requests.runDue()).toEqual([{ id: request.id, userId: ME, rows: 4 }]);
    for (const table of ["reminders", "highlights", "member_xp", "member_events"]) {
      expect(count(table), table).toBe(0);
      expect(count(table, "user_id", OTHER), table).toBe(1);
    }
    expect(count("cases")).toBe(1);
    expect(onErased).toHaveBeenCalledWith({ userId: ME, highlightGuildIds: [GUILD] });
    expect(requests.pendingFor(ME)).toBeNull();
    expect(requests.list()[0]).toMatchObject({ status: RequestStatus.DONE, rowsDeleted: 4 });
    expect(requests.runDue()).toEqual([]);

    // The note of the request goes too, later.
    advance(NOTE_KEEP_DAYS * DAY);
    requests.runDue();
    expect(requests.list()).toEqual([]);
  });

  it("can be called off during the hold", () => {
    const { requests, count, advance } = setup();
    requests.request(ME, { reason: Reason.ACCOUNT_DELETED });
    advance(13 * DAY);
    expect(requests.cancel(ME)).toBe(true);
    expect(requests.cancel(ME)).toBe(false);
    advance(30 * DAY);
    expect(requests.runDue()).toEqual([]);
    expect(count("member_xp")).toBe(1);
    expect(requests.list()[0].status).toBe(RequestStatus.CANCELLED);
  });

  it("refuses anything that isn't a user ID or a known reason", () => {
    const { requests } = setup();
    for (const bad of ["", "abc", "1 OR 1=1", 300000000000000020, undefined]) {
      expect(() => requests.request(bad)).toThrow(TypeError);
      expect(() => requests.exportFor(bad)).toThrow(TypeError);
      expect(() => requests.cancel(bad)).toThrow(TypeError);
    }
    expect(() => requests.request(ME, { reason: "because" })).toThrow(TypeError);
  });
});

describe("a copy of a person's data", () => {
  it("holds their rows only, says what would be kept, and leaves secrets out", () => {
    const { db, requests } = setup();
    db.prepare("INSERT INTO dashboard_sessions (id_hash, user_id, username, access_token, guilds, created_at, expires_at) VALUES ('hash', ?, 'me', 'secret-token', '[]', 0, 1)").run(ME);
    const copy = requests.exportFor(ME);
    expect(copy.userId).toBe(ME);
    expect(Object.keys(copy.tables).sort()).toEqual(["cases", "dashboard_sessions", "highlights", "member_events", "member_xp", "reminders"]);
    expect(copy.tables.member_xp).toEqual([expect.objectContaining({ user_id: ME, xp: 50 })]);
    expect(copy.tables.cases).toHaveLength(1);
    expect(Object.keys(copy.kept)).toEqual(["cases"]);
    expect(JSON.stringify(copy)).not.toContain("secret-token");
    expect(JSON.stringify(copy)).not.toContain(OTHER);
    expect(copy.tables.dashboard_sessions[0]).not.toHaveProperty("id_hash");
  });
});

describe("the hourly purge", () => {
  it("logs without the user ID, and survives a failure", () => {
    const { requests, advance } = setup();
    const logger = fakeLogger();
    const purge = createPrivacyPurge({ requests, logger });
    requests.request(ME);
    advance(15 * DAY);
    purge.run();
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(logger.info.mock.calls)).not.toContain(ME);
    createPrivacyPurge({ requests: { runDue: () => { throw new Error("locked"); } }, logger }).run();
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
