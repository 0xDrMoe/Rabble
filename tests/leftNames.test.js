import { describe, expect, it } from "vitest";
import { LEFT_NAME_KEEP_MS, LeftNameStore } from "../src/members/leftNameStore.js";

const USER_ID = "300000000000000001";
const OTHER_ID = "300000000000000002";

describe("names of people who left", () => {
  it("keeps a user from discord.js and one from Discord's API alike", () => {
    const store = new LeftNameStore();
    store.save({ id: USER_ID, username: "moe", globalName: "Moe", avatar: "a1", bot: false });
    expect(store.get(USER_ID)).toEqual({ username: "moe", displayName: "Moe", avatar: "a1", bot: false });
    // The newest name counts. Without a display name it's the username.
    store.save({ id: USER_ID, username: "helper", global_name: null, avatar: null, bot: true });
    expect(store.get(USER_ID)).toEqual({ username: "helper", displayName: "helper", avatar: null, bot: true });
  });

  it("saves nothing for someone without a name", () => {
    const store = new LeftNameStore();
    for (const user of [null, undefined, { id: USER_ID }, { id: USER_ID, username: null }]) {
      store.save(user);
    }
    expect(store.get(USER_ID)).toBeNull();
  });

  it("forgets a name after a week", () => {
    const store = new LeftNameStore();
    store.save({ id: USER_ID, username: "moe" }, 1000);
    store.save({ id: OTHER_ID, username: "later" }, 2000);
    expect(store.get(USER_ID, 999 + LEFT_NAME_KEEP_MS)).not.toBeNull();
    expect(store.get(USER_ID, 1000 + LEFT_NAME_KEEP_MS)).toBeNull();
    expect(store.prune(999 + LEFT_NAME_KEEP_MS)).toBe(0);
    expect(store.prune(1000 + LEFT_NAME_KEEP_MS)).toBe(1);
    expect(store.get(USER_ID, 1000)).toBeNull();
    expect(store.get(OTHER_ID, 1000)).not.toBeNull();
  });
});
