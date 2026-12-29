// What a logged error may leave behind on the Developer page (utils/problemDetail.js).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { problemDetail } from "../src/utils/problemDetail.js";

const GUILD_ID = "900000000000000001";
const reason = (error) => problemDetail({ error }).reason;
const thrown = (work) => {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error("It should have thrown");
};
const discordError = (code, message, method, path) =>
  Object.assign(new Error(message), { name: `DiscordAPIError[${code}]`, code, status: 403, method, url: `https://discord.com/api/v10${path}` });

describe("the detail kept of a logged error", () => {
  it("says what was running, why it failed, the lines of our code and the reference code", () => {
    const error = discordError(670006, "Missing guild feature", "POST", `/guilds/${GUILD_ID}/roles`);
    error.stack = `DiscordAPIError[670006]: Missing guild feature
    at handleErrors (/home/moe/Rabble/node_modules/@discordjs/rest/dist/index.js:791:13)
    at async RoleManager.create (/home/moe/Rabble/node_modules/discord.js/src/managers/RoleManager.js:233:18)
    at async attempt (file:///home/moe/Rabble/src/commands/roleManage.js:268:23)
    at async Object.clone (file:///home/moe/Rabble/src/commands/roleManage.js:633:38)
    at async handleCommand (file:///home/moe/Rabble/src/interactionHandler.js:155:17)`;
    expect(problemDetail({ ref: "E-6D1A86", place: "/role clone", guildId: GUILD_ID, userId: "300000000000000001", error })).toEqual({
      place: "/role clone",
      reason: "DiscordAPIError[670006]: Missing guild feature (POST /guilds/#/roles)",
      lines: "src/commands/roleManage.js:268, src/commands/roleManage.js:633",
      ref: "E-6D1A86",
    });
  });

  it("keeps no ID, token or invite code of a Discord address", () => {
    expect(reason(discordError(10062, "Unknown interaction", "POST", "/interactions/1234567890123456789/aW50ZXJhY3Rpb246MTIz.abc/callback"))).toBe(
      "DiscordAPIError[10062]: Unknown interaction (POST /interactions/#/#/callback)",
    );
    expect(reason(discordError(10015, "Unknown Webhook", "PATCH", "/webhooks/1234567890123456789/abcDEF_ghi/messages/@original"))).toBe(
      "DiscordAPIError[10015]: Unknown Webhook (PATCH /webhooks/#/#/messages/@original)",
    );
    expect(reason(discordError(10006, "Unknown Invite", "GET", "/invites/butterflies"))).toBe("DiscordAPIError[10006]: Unknown Invite (GET /invites/#)");
  });

  it("keeps nothing a person typed", () => {
    expect(reason(new Error('Value "sam "the great" smith" is not snowflake.\nValue \'sam\'s cat\' is not a topic'))).toBe(
      'Error: Value "…" is not snowflake. Value \'…\' is not a topic',
    );
    expect(reason(thrown(() => JSON.parse('Sam\nSmith "lives" here')))).toBe('SyntaxError: Unexpected token \'S\', "…"... is not valid JSON');
    expect(reason(new Error("Received type string ('sam')"))).toBe("Error: Received type string ('…')");
    expect(reason(new Error("Couldn't mail sam@example.com about https://example.com/u/sam?x=1 from 10.0.0.12"))).toBe("Error: Couldn't mail (email) about (link) from #");
    expect(reason(new Error(`No member 300000000000000001 in [${GUILD_ID}], key 550e8400-e29b-41d4-a716-446655440000`))).toBe("Error: No member # in [#], key #");
    expect(reason(thrown(() => readFileSync("/home/someone/private notes.txt")))).toBe("Error: ENOENT: no such file or directory, open '…'");
  });

  it("keeps the words that point at the mistake", () => {
    expect(reason(thrown(() => undefined.roles))).toBe("TypeError: Cannot read properties of undefined (reading 'roles')");
    expect(reason(thrown(() => JSON.parse("<html>")))).toBe('SyntaxError: Unexpected token \'<\', "…" is not valid JSON');
    expect(reason(thrown(() => readFileSync("data/backups/none.db")))).toBe("Error: ENOENT: no such file or directory, open 'data/backups/none.db'");
    expect(reason(new Error("ffmpeg exited with code 139"))).toBe("Error: ffmpeg exited with code 139");
    expect(reason(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }))).toBe("TypeError: fetch failed (ECONNRESET)");
  });

  it("blanks a registered secret before anything else", () => {
    const redact = (text) => text.replaceAll("hunter2-hunter", "[REDACTED]");
    expect(problemDetail({ error: new Error("bad key hunter2-hunter") }, redact).reason).toBe("Error: bad key [REDACTED]");
  });

  it("has nothing to say, and never throws, without an error", () => {
    const nothing = { place: "", reason: "", lines: "", ref: "" };
    expect(problemDetail(undefined)).toEqual(nothing);
    expect(problemDetail({ error: null, place: 5, ref: "not a code" })).toEqual(nothing);
    expect(
      problemDetail({
        get error() {
          throw new Error("no");
        },
      }),
    ).toEqual(nothing);
    expect(problemDetail({ error: "ffmpeg died" })).toEqual({ ...nothing, reason: "ffmpeg died" });
  });
});
