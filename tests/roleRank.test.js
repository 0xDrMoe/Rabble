import { describe, expect, it } from "vitest";
import { compareRank, highestRole, isAbove, outranks, topRoleOf } from "../src/permissions/roleRank.js";

const GUILD = "900000000000000001";
const role = (id, position) => ({ id, position });
const [OLD, RABBLE, NEW] = ["700000000000000001", "700000000000000002", "700000000000000003"];

describe("which role is higher", () => {
  it("goes by position first", () => {
    expect(isAbove(role(NEW, 2), role(OLD, 1))).toBe(true);
    expect(isAbove(role(OLD, 1), role(NEW, 2))).toBe(false);
    expect(compareRank(role(NEW, 5), role(OLD, 2))).toBeGreaterThan(0);
  });

  it("puts the older role on top when two share a position", () => {
    // Roles made through Discord's API all start at 1 and stay there until someone drags one.
    expect(isAbove(role(OLD, 1), role(NEW, 1))).toBe(true);
    expect(isAbove(role(NEW, 1), role(OLD, 1))).toBe(false);
    expect(compareRank(role(OLD, 1), role(NEW, 1))).toBeGreaterThan(0);
    expect(compareRank(role(NEW, 1), role(OLD, 1))).toBeLessThan(0);
  });

  it("never puts a role above itself", () => {
    expect(compareRank(role(OLD, 1), role(OLD, 1))).toBe(0);
    expect(isAbove(role(OLD, 1), role(OLD, 1))).toBe(false);
  });

  it("reads IDs as numbers, not as text", () => {
    // Older IDs are shorter: as text "9…" would sort after "10…".
    expect(isAbove(role("99999999999999999", 1), role("100000000000000000", 1))).toBe(true);
  });

  it("finds the highest of several", () => {
    expect(highestRole([])).toBeNull();
    expect(highestRole([role(NEW, 1), role(OLD, 1), role(RABBLE, 1)]).id).toBe(OLD);
    expect(highestRole([role(OLD, 1), role(NEW, 3), role(RABBLE, 2)]).id).toBe(NEW);
  });
});

describe("someone's highest role", () => {
  const roles = [role(GUILD, 0), role(OLD, 1), role(RABBLE, 1), role(NEW, 1)];

  it("is the highest of theirs, without @everyone", () => {
    expect(topRoleOf(roles, [NEW, RABBLE], GUILD).id).toBe(RABBLE);
    expect(topRoleOf(roles, [GUILD], GUILD)).toBeNull();
    expect(topRoleOf(roles, [], GUILD)).toBeNull();
    expect(topRoleOf(roles, undefined, GUILD)).toBeNull();
    expect(topRoleOf(undefined, [OLD], GUILD)).toBeNull();
    // A role that was deleted since doesn't count.
    expect(topRoleOf(roles, ["700000000000000099"], GUILD)).toBeNull();
  });

  it("is above what's below it, and above nothing when there is none", () => {
    const top = topRoleOf(roles, [RABBLE], GUILD);
    expect(outranks(top, role(NEW, 1))).toBe(true);
    expect(outranks(top, role(OLD, 1))).toBe(false);
    // Its own role: Discord doesn't let a bot give or delete that either.
    expect(outranks(top, role(RABBLE, 1))).toBe(false);
    expect(outranks(null, role(NEW, 1))).toBe(false);
  });
});
