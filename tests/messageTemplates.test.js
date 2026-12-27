import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { card, cardSize, heading, smallPrint } from "../src/messages/cards.js";
import { EmbedLimit, MessageColor, messageEmbed } from "../src/messages/embeds.js";
import { MAX_NOTICE_TEXT, notice, noticeMentions, postNotice } from "../src/messages/notices.js";

const SRC = fileURLToPath(new URL("../src", import.meta.url));

function sourceFiles(folder = SRC) {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) {
      return name === "public" ? [] : sourceFiles(path);
    }
    return name.endsWith(".js") ? [path] : [];
  });
}

const FILES = sourceFiles().map((path) => ({ name: relative(SRC, path).replaceAll("\\", "/"), source: readFileSync(path, "utf8") }));

describe("the embed template", () => {
  it("builds an embed from parts and leaves out what is blank", () => {
    const embed = messageEmbed({
      color: MessageColor.success,
      title: "Done",
      description: "All set.",
      fields: [{ name: "Kept", value: "yes" }, { name: "Blank", value: "  " }, null],
      footer: ["Page 1 of 2", null, "ID 5"],
    }).toJSON();
    expect(embed).toMatchObject({ color: MessageColor.success, title: "Done", description: "All set.", footer: { text: "Page 1 of 2 · ID 5" } });
    expect(embed.fields).toEqual([{ name: "Kept", value: "yes" }]);
  });

  it("cuts text to Discord's limits instead of failing", () => {
    const long = "x".repeat(7000);
    const embed = messageEmbed().setTitle(long).setDescription(long).setFooter({ text: long }).addFields({ name: long, value: long }).toJSON();
    expect(embed.title).toHaveLength(EmbedLimit.title);
    expect(embed.description).toHaveLength(EmbedLimit.description);
    expect(embed.footer.text).toHaveLength(EmbedLimit.footer);
    expect(embed.fields[0].name).toHaveLength(EmbedLimit.fieldName);
    expect(embed.fields[0].value).toHaveLength(EmbedLimit.fieldValue);
  });

  it("never keeps more fields than Discord takes", () => {
    const fields = Array.from({ length: 40 }, (_, index) => ({ name: `Field ${index}`, value: "value" }));
    expect(messageEmbed({ fields }).toJSON().fields).toHaveLength(EmbedLimit.fields);
  });

  it("uses the usual colour when none is given, and every colour is a real one", () => {
    expect(messageEmbed().toJSON().color).toBe(MessageColor.info);
    for (const [name, color] of Object.entries(MessageColor)) {
      expect(Number.isInteger(color) && color >= 0 && color <= 0xffffff, name).toBe(true);
    }
  });

  it("is the only place outside the logs that makes an embed", () => {
    const allowed = (name) => name.startsWith("logs/") || name === "messages/embeds.js";
    const offenders = FILES.filter(({ name, source }) => !allowed(name) && source.includes("new EmbedBuilder(")).map(({ name }) => name);
    expect(offenders).toEqual([]);
  });

  it("keeps colours in the palette, not written in place", () => {
    // Files that are palettes themselves, or work with colours as their data.
    const allowed = (name) =>
      ["messages/embeds.js", "logs/logTemplate.js", "commands/guide.js"].includes(name) ||
      ["colors/", "images/", "quotes/", "dashboard/", "branding/", "leveling/rankCard", "audit/"].some((prefix) => name.startsWith(prefix));
    const offenders = FILES.filter(({ name }) => !allowed(name)).flatMap(({ name, source }) =>
      source
        .split("\n")
        .map((line, index) => ({ line, at: `${name}:${index + 1}` }))
        .filter(({ line }) => /\b(color|setColor|setAccentColor)\b[^\n]*\b0x[0-9a-f]{6}\b/i.test(line) && !/0xffffff|0x000000/i.test(line))
        .map(({ at }) => at),
    );
    expect(offenders).toEqual([]);
  });
});

describe("the card template", () => {
  it("joins small print with a dot and leaves gaps out", () => {
    expect(smallPrint("Page 1 of 3", null, ["ID 42", ""])).toBe("-# Page 1 of 3 · ID 42");
    expect(smallPrint(null, " ")).toBeNull();
    expect(heading("Server")).toBe("## Server");
  });

  it("builds a card whose empty small print takes no room", () => {
    const message = card({ color: MessageColor.brand, parts: [heading("Title"), "Body", smallPrint()] });
    expect(cardSize(message).parts).toBe(3);
    expect(message.components[0].accent_color).toBe(MessageColor.brand);
    expect(message.allowedMentions).toEqual({ parse: [] });
  });
});

describe("the notice template", () => {
  it("pings nobody unless someone is named", () => {
    expect(notice("Hello @everyone")).toEqual({ content: "Hello @everyone", allowedMentions: { parse: [] } });
    expect(noticeMentions({ users: ["1", "1", "", null], roles: "9" })).toEqual({ users: ["1"], roles: ["9"] });
  });

  it("cuts long text and passes extras along, without letting them change who is pinged", () => {
    const message = notice("x".repeat(5000), { users: ["1"], components: ["row"], allowedMentions: { parse: ["everyone"] } });
    expect(message.content).toHaveLength(MAX_NOTICE_TEXT);
    expect(message.components).toEqual(["row"]);
    expect(message.allowedMentions).toEqual({ users: ["1"] });
  });

  it("posts without ever throwing", async () => {
    const sent = { id: "m1" };
    const channel = { send: vi.fn().mockResolvedValue(sent) };
    await expect(postNotice(channel, "Unlocked")).resolves.toBe(sent);
    expect(channel.send).toHaveBeenCalledWith({ content: "Unlocked", allowedMentions: { parse: [] } });

    const onError = vi.fn();
    const broken = { send: vi.fn().mockRejectedValue(new Error("Missing Access")) };
    await expect(postNotice(broken, "Unlocked", { onError })).resolves.toBeNull();
    expect(onError).toHaveBeenCalledOnce();
    await expect(postNotice(null, "Unlocked")).resolves.toBeNull();
  });

  it("is what plain channel notices and DMs are built with", () => {
    const pattern = /(\.send\??\.?\(|sendDm\([^,]+, )\{ content: [^}]*allowedMentions: \{ (parse: \[\]|users: \[)/;
    const allowed = (name) => name === "commands/embed.js" || name === "community/welcome.js" || name === "scheduled/scheduler.js";
    const offenders = FILES.filter(({ name, source }) => !allowed(name) && pattern.test(source)).map(({ name }) => name);
    expect(offenders).toEqual([]);
  });
});
