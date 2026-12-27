import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MessageFlags } from "discord.js";
import { SUPPORTED_LANGUAGES, translate } from "../src/i18n/i18n.js";
import { Status } from "../src/logs/actionLog.js";
import { createReplier, formatReply, MAX_REPLY_LENGTH, replyKind, ReplyKind, replyText, sendReply } from "../src/messages/replies.js";

describe("the reply template", () => {
  it("marks a reply by how the command ended", () => {
    expect(replyKind(Status.SUCCESS, "nickReset")).toBe(ReplyKind.DONE);
    expect(replyKind(Status.FAILED, "roleBotMissingPermission")).toBe(ReplyKind.FAILED);
    expect(replyKind(Status.ERROR, "unexpected")).toBe(ReplyKind.FAILED);
    expect(replyKind(Status.REFUSED, "birthdayBadDate")).toBe(ReplyKind.ATTENTION);
    expect(replyKind(undefined, "anything")).toBe(ReplyKind.INFO);
  });

  it("tells a refusal about who you are from one about what you typed", () => {
    for (const key of ["modNoPermission", "settingsNoPermission", "ticketStaffOnly", "antinukeOwnerOnly", "tagNotForYou", "staffOnly"]) {
      expect(replyKind(Status.REFUSED, key), key).toBe(ReplyKind.DENIED);
    }
    for (const key of ["guildOnly", "invalidCountry", "remindNotFound", "slowDown"]) {
      expect(replyKind(Status.REFUSED, key), key).toBe(ReplyKind.ATTENTION);
    }
  });

  it("leaves lists, statuses and questions unmarked", () => {
    for (const key of ["feedList", "feedListEmpty", "antinukeStatus", "roleConfirmMenu", "massbanConfirm", "quoteNone", "musicNowPlayingTitle"]) {
      expect(replyKind(Status.SUCCESS, key), key).toBe(ReplyKind.INFO);
    }
    expect(formatReply(ReplyKind.INFO, "**Feeds (1/5)**")).toBe("**Feeds (1/5)**");
  });

  it("puts the mark first, once, and never breaks formatting", () => {
    expect(formatReply(ReplyKind.DONE, "Saved.")).toBe("✅ Saved.");
    expect(formatReply(ReplyKind.ATTENTION, " Pick a channel. ")).toBe("⚠️ Pick a channel.");
    expect(formatReply(ReplyKind.DENIED, "Only staff can do that.")).toBe("🔒 Only staff can do that.");
    expect(formatReply(ReplyKind.FAILED, "I couldn't.")).toBe("❌ I couldn't.");
    // A sentence with its own emoji keeps it.
    expect(formatReply(ReplyKind.DONE, "🔒 Lockdown on.")).toBe("🔒 Lockdown on.");
    expect(formatReply(ReplyKind.DONE, "✅ Saved.")).toBe("✅ Saved.");
    // Headings, small print, quotes and lists must start the line.
    for (const text of ["# Title", "-# small", "> quote", "- item", "1. step", "```js\ncode```"]) {
      expect(formatReply(ReplyKind.DONE, text)).toBe(text);
    }
    expect(formatReply(ReplyKind.DONE, "")).toBe("");
    expect(formatReply(ReplyKind.DONE, "x".repeat(3000))).toHaveLength(MAX_REPLY_LENGTH);
  });

  it("gives every language the same mark", () => {
    for (const language of SUPPORTED_LANGUAGES) {
      expect(replyText(Status.REFUSED, "settingsNoPermission", translate(language, "settingsNoPermission")).startsWith("🔒 "), language).toBe(true);
      expect(replyText(Status.SUCCESS, "nickReset", translate(language, "nickReset", { user: "<@1>" })).startsWith("✅ "), language).toBe(true);
    }
  });

  it("answers privately, without pings, and edits a reply that was started", async () => {
    const fresh = { reply: vi.fn(), editReply: vi.fn() };
    const { answer } = createReplier(fresh, "en");
    expect(await answer(Status.REFUSED, "guildOnly")).toEqual({ status: Status.REFUSED, key: "guildOnly", values: {} });
    expect(fresh.reply).toHaveBeenCalledWith({ content: `⚠️ ${translate("en", "guildOnly")}`, allowedMentions: { parse: [] }, flags: MessageFlags.Ephemeral });

    const deferred = { deferred: true, reply: vi.fn(), editReply: vi.fn() };
    await createReplier(deferred, "en").answer(Status.SUCCESS, "nickReset", { user: "<@1>" }, { components: [] });
    expect(deferred.reply).not.toHaveBeenCalled();
    expect(deferred.editReply).toHaveBeenCalledWith({ content: "✅ <@1>'s nickname has been reset.", allowedMentions: { parse: [] }, components: [] });

    const open = { reply: vi.fn(), editReply: vi.fn() };
    await sendReply(open, { content: "hi" }, { publicly: true });
    expect(open.reply).toHaveBeenCalledWith({ content: "hi", allowedMentions: { parse: [] } });
  });
});

describe("every command answers through the template", () => {
  // A helper that sends the text of a key must mark it. New commands copy
  // these helpers, so one that skips the template fails here.
  it("no reply helper sends a keyed sentence unmarked", () => {
    const root = join(import.meta.dirname, "..", "src");
    const unmarked = [];
    for (const folder of ["commands", "tickets", "quotes", "appeals", "giveaways"]) {
      for (const file of readdirSync(join(root, folder)).filter((name) => name.endsWith(".js"))) {
        const lines = readFileSync(join(root, folder, file), "utf8").split("\n");
        lines.forEach((line, index) => {
          if (!/\bcontent: (text|translate)\((language, |languageOf\(interaction\), |lang, )?key, values\)/.test(line)) {
            return;
          }
          // Public posts (/8ball, dice) and "are you sure?" prompts aren't outcomes.
          const context = lines.slice(Math.max(0, index - 8), index + 8).join("\n");
          if (/const post = |Asking isn't worth a log entry/.test(context)) {
            return;
          }
          unmarked.push(`${folder}/${file}:${index + 1}`);
        });
      }
    }
    expect(unmarked).toEqual([]);
  });

  it("the handler marks its own replies too", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "src", "interactionHandler.js"), "utf8");
    expect(source).toContain('replyText(Status.ERROR, "unexpected"');
    expect(source).toContain('replyText(Status.REFUSED, "slowDown"');
    expect(source).toContain("replyText(Status.REFUSED, verdict.refusal");
  });
});
