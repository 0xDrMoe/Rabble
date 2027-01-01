import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildDashboardLogEmbed } from "../src/dashboard/logEmbed.js";
import { buildCommandLog, result, Status } from "../src/logs/actionLog.js";
import { buildLog, buildLogEntry } from "../src/logs/logEntry.js";
import { clip, LogColor, LogLimit, LogSource, logEmbedData, splitSummary } from "../src/logs/logTemplate.js";
import { CaseAction } from "../src/moderation/caseStore.js";
import { buildActionLogEmbed, buildCaseEmbed } from "../src/moderation/modLog.js";
import { buildTicketEventEmbed, TicketEvent } from "../src/tickets/ticketLog.js";

const user = { id: "300000000000000001", tag: "member", displayAvatarURL: () => "https://cdn.example/a.png" };
const SOURCES = Object.values(LogSource);

describe("the log template", () => {
  it("lays every entry out the same way: who, what, where, details, source and IDs", () => {
    const embed = logEmbedData({
      source: LogSource.MODERATION,
      color: LogColor.action,
      heading: "**Channel locked** in <#1>",
      lines: ["**Reason:** spam"],
      details: ["Until tomorrow"],
      fields: [{ name: "Member", value: "<@2>", inline: true }, { name: "Empty", value: "" }],
      author: { name: "mod", iconURL: "https://cdn.example/m.png" },
      ids: ["Moderator ID 3"],
      timestamp: 0,
    });
    expect(embed).toEqual({
      color: LogColor.action,
      title: "Channel locked",
      description: "In <#1>\n**Reason:** spam\nUntil tomorrow",
      author: { name: "mod", icon_url: "https://cdn.example/m.png" },
      footer: { text: "Moderation · Moderator ID 3" },
      timestamp: "1970-01-01T00:00:00.000Z",
      fields: [{ name: "Member", value: "<@2>", inline: true }],
    });
  });

  it("follows the server's log options", () => {
    const entry = { source: LogSource.SERVER, title: "Member joined", lines: ["a"], details: ["b"], author: { name: "x" }, thumbnail: "https://cdn.example/t.png", ids: ["User ID 1"] };
    const compact = logEmbedData(entry, { compact: true, showIds: false });
    expect(compact.description).toBe("a");
    expect(compact.author).toBeUndefined();
    expect(compact.thumbnail).toBeUndefined();
    expect(compact.footer.text).toBe("Server log");
  });

  it("never goes over Discord's limits", () => {
    const long = "x".repeat(5000);
    const embed = logEmbedData({
      source: LogSource.DASHBOARD,
      title: long,
      lines: [long],
      fields: Array.from({ length: 40 }, (_, index) => ({ name: `${index}${long}`, value: long })),
      author: { name: long },
      ids: [long],
    });
    expect(embed.title).toHaveLength(LogLimit.title);
    expect(embed.description).toHaveLength(LogLimit.description);
    expect(embed.author.name).toHaveLength(LogLimit.author);
    expect(embed.footer.text).toHaveLength(LogLimit.footer);
    expect(embed.fields.length).toBeLessThanOrEqual(LogLimit.fields);
    expect(embed.fields.every((field) => field.name.length <= LogLimit.fieldName && field.value.length <= LogLimit.fieldValue)).toBe(true);
    expect(clip("abc", 3)).toBe("abc");
    expect(clip("abcd", 3)).toBe("ab…");
  });

  it("only links titles to web pages and falls back to now for a bad time", () => {
    expect(logEmbedData({ title: "a", url: "javascript:alert(1)" }).url).toBeUndefined();
    expect(logEmbedData({ title: "a", url: "https://example.com/x" }).url).toBe("https://example.com/x");
    expect(Number.isNaN(Date.parse(logEmbedData({ title: "a", timestamp: "nope" }).timestamp))).toBe(false);
    expect(logEmbedData({}).title).toBe("Log entry");
  });

  it("splits a summary into a plain title and the rest", () => {
    expect(splitSummary("**Case #5 deleted** (ban of <@1>)")).toEqual({ title: "Case #5 deleted", rest: "(ban of <@1>)" });
    expect(splitSummary("**Member joined** · <@1>")).toEqual({ title: "Member joined", rest: "<@1>" });
    expect(splitSummary("**Mass ban: 2 accounts banned**, 1 not")).toEqual({ title: "Mass ban: 2 accounts banned", rest: "1 not" });
    expect(splitSummary("no bold")).toEqual({ title: "Dashboard change", rest: "no bold" });
  });
});

describe("every log uses the template", () => {
  const interaction = { commandName: "ban", channelId: "1", user, options: { data: [] } };
  const ticket = { number: 1, userId: user.id, guildId: "9", threadId: "5" };
  const moderationCase = { number: 1, action: CaseAction.BAN, userId: user.id, userTag: "member", moderatorId: "2", moderatorTag: "mod", reason: "spam", createdAt: 0 };
  const entries = {
    "server log": buildLogEntry({ color: LogColor.joined, title: "**Member joined** · <@1>", user, ids: ["User ID 1"] }).toJSON(),
    commands: buildCommandLog(interaction, result(Status.SUCCESS, "guildOnly")).embed.toJSON(),
    cases: buildCaseEmbed(moderationCase).toJSON(),
    "moderation actions": buildActionLogEmbed({ moderator: user, summary: "**Channel locked** in <#1>" }).toJSON(),
    tickets: buildTicketEventEmbed({ ticket, event: TicketEvent.OPENED, actorId: user.id }).toJSON(),
    dashboard: buildDashboardLogEmbed({ session: { userId: user.id, username: "Moe" }, summary: "**Settings changed**" }),
    custom: buildLog({ source: LogSource.NOTICE, title: "Missing permissions" }).toJSON(),
  };

  it.each(Object.entries(entries))("%s: a plain title, a source in the footer and a time", (_name, embed) => {
    expect(embed.title).toBeTruthy();
    expect(embed.title).not.toMatch(/[*`<>]/);
    expect(SOURCES).toContain(embed.footer.text.split(" · ")[0]);
    expect(embed.timestamp).toBeTruthy();
    expect(typeof embed.color).toBe("number");
  });

  // A log entry built by hand would drift from the template. These files post
  // log entries, so none of them may build an embed of its own.
  it("no log builds its own embed", () => {
    const files = [
      "src/logs/actionLog.js",
      "src/logs/serverLog.js",
      "src/logs/serverChanges.js",
      "src/moderation/modLog.js",
      "src/moderation/quarantine.js",
      "src/moderation/channelTimers.js",
      "src/tickets/ticketLog.js",
      "src/dashboard/logEmbed.js",
      "src/automod/automod.js",
      "src/raid/raid.js",
      "src/raid/antiNuke.js",
      "src/honeypot/honeypot.js",
      "src/permissions/botAccess.js",
      "src/tempRoles/tempRoleScheduler.js",
      "src/commands/purge.js",
      "src/commands/cleanupTools.js",
      "src/commands/memberTools.js",
      "src/commands/channelTools.js",
      "src/commands/massRole.js",
      "src/commands/tempRole.js",
    ];
    for (const file of files) {
      const source = readFileSync(join(import.meta.dirname, "..", file), "utf8");
      expect(source, file).not.toMatch(/new EmbedBuilder\(/);
      // Colours come from LogColor, so one meaning has one colour.
      expect(source, file).not.toMatch(/color: 0x[0-9a-f]{6}/i);
    }
    expect(readdirSync(join(import.meta.dirname, "..", "src/logs")).includes("logTemplate.js")).toBe(true);
  });
});
