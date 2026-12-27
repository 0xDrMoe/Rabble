import { Collection, PermissionFlagsBits, StickerFormatType } from "discord.js";
import { describe, expect, it, vi } from "vitest";
import { buildPreview, createLinkPreviews, findMessageLinks, mayPreview } from "../src/community/linkPreviews.js";
import { buildMentionHelp, createMentionHelp, isBareMention } from "../src/community/mentionHelp.js";
import { addableFrom, cleanEmojiName, createEmojiCommands, decodeItem, emojiNameFromUrl, encodeItem, findCustomEmoji, MAX_EMOJI_BYTES } from "../src/commands/emoji.js";
import { ImageFetchError } from "../src/utils/fetchImage.js";
import { Status } from "../src/logs/actionLog.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { fakeLogger } from "./helpers/fakes.js";

const GUILD = "100000000000000001";
const PUBLIC = "200000000000000001";
const PRIVATE = "200000000000000002";
const NSFW = "200000000000000003";
const HERE = "200000000000000004";
const BOT = "300000000000000001";
const link = (channel, message, guild = GUILD) => `https://discord.com/channels/${guild}/${channel}/${message}`;

describe("findMessageLinks", () => {
  it("finds links to this server's messages, once each, at most two, skipping <hidden> ones", () => {
    const text = [
      link(PUBLIC, "400000000000000001"),
      link(PUBLIC, "400000000000000001"),
      `<${link(PUBLIC, "400000000000000002")}>`,
      link(PUBLIC, "400000000000000003", "100000000000000009"),
      `https://ptb.discord.com/channels/${GUILD}/${PRIVATE}/400000000000000004`,
      link(PUBLIC, "400000000000000005"),
    ].join(" ");
    expect(findMessageLinks(text, GUILD)).toEqual([
      { channelId: PUBLIC, messageId: "400000000000000001" },
      { channelId: PRIVATE, messageId: "400000000000000004" },
    ]);
  });
});

// Channels: who can read them, as a set of IDs per channel.
function fakeGuild({ readers = {} } = {}) {
  const everyone = { id: GUILD };
  const me = { id: BOT };
  const channel = (id, { nsfw = false, messages = new Map() } = {}) => ({
    id,
    name: `ch-${id.slice(-1)}`,
    nsfw,
    isThread: () => false,
    permissionsFor: (who) => ({
      has: () => (readers[id] ?? [GUILD, BOT, "member"]).includes(who.id),
    }),
    messages: { fetch: vi.fn(async (messageId) => messages.get(messageId) ?? null) },
    send: vi.fn(async () => {}),
  });
  const guild = {
    id: GUILD,
    preferredLocale: "en-US",
    roles: { everyone },
    members: { me, fetch: vi.fn(async () => null) },
    channels: { cache: new Map(), fetch: vi.fn(async () => null) },
  };
  return { guild, channel };
}

describe("mayPreview", () => {
  const { guild, channel } = fakeGuild({ readers: { [PRIVATE]: [BOT, "member"] } });
  const member = { id: "member" };
  const target = channel(HERE);

  it("shows public messages, and private ones only in their own channel", () => {
    expect(mayPreview({ source: channel(PUBLIC), target, member, guild })).toBe(true);
    expect(mayPreview({ source: channel(PRIVATE), target, member, guild })).toBe(false);
    expect(mayPreview({ source: channel(PRIVATE), target: channel(PRIVATE), member, guild })).toBe(true);
  });

  it("needs the poster and the bot to read it, and keeps age-restricted messages in age-restricted channels", () => {
    expect(mayPreview({ source: channel(PUBLIC), target, member: { id: "stranger" }, guild })).toBe(false);
    expect(mayPreview({ source: channel(NSFW, { nsfw: true }), target, member, guild })).toBe(false);
    expect(mayPreview({ source: channel(NSFW, { nsfw: true }), target: channel(HERE, { nsfw: true }), member, guild })).toBe(true);
  });
});

function fakeMessage(overrides = {}) {
  return {
    id: "400000000000000001",
    content: "The tournament starts at 8",
    url: link(PUBLIC, "400000000000000001"),
    createdTimestamp: 1_700_000_000_000,
    author: { id: "500000000000000001", username: "alex", displayAvatarURL: () => "https://cdn.test/a.png" },
    member: { displayName: "Alex" },
    channel: { name: "news" },
    attachments: new Collection([["1", { name: "map.png", url: "https://cdn.test/map.png", contentType: "image/png" }]]),
    embeds: [],
    ...overrides,
  };
}

describe("buildPreview", () => {
  it("shows the author, all the text, the picture and a jump button", () => {
    const { embeds, components } = buildPreview(fakeMessage());
    const embed = embeds[0].toJSON();
    expect(embed.author.name).toBe("Alex");
    expect(embed.description).toBe("The tournament starts at 8");
    expect(embed.image.url).toBe("https://cdn.test/map.png");
    expect(embed.footer.text).toBe("#news");
    expect(components[0].toJSON().components[0].url).toBe(link(PUBLIC, "400000000000000001"));
  });

  it("falls back to the embed or file names when there's no text", () => {
    expect(buildPreview(fakeMessage({ content: "", embeds: [{ title: "Patch notes", description: "v2" }] })).embeds[0].toJSON().description).toBe("Patch notes\nv2");
    expect(buildPreview(fakeMessage({ content: "" })).embeds[0].toJSON().description).toBe("📎 map.png");
  });
});

describe("link previews", () => {
  function setup({ on = true } = {}) {
    const settings = new GuildSettings();
    if (on) {
      settings.set(GUILD, Setting.LINK_PREVIEWS, true);
    }
    const { guild, channel } = fakeGuild();
    const linked = fakeMessage();
    const source = channel(PUBLIC, { messages: new Map([[linked.id, linked]]) });
    guild.channels.cache.set(PUBLIC, source);
    const target = channel(HERE);
    const previews = createLinkPreviews({ guildSettings: settings, logger: fakeLogger(), now: () => 0 });
    const post = (content) =>
      previews.messageCreated({ id: "1", guild, channel: target, content, author: { id: "member", bot: false }, member: { id: "member" } });
    return { post, target };
  }

  it("replies with the preview without pinging anyone", async () => {
    const { post, target } = setup();
    await post(`look ${link(PUBLIC, "400000000000000001")}`);
    expect(target.send).toHaveBeenCalledTimes(1);
    expect(target.send.mock.calls[0][0]).toMatchObject({ allowedMentions: { parse: [], repliedUser: false }, reply: { messageReference: "1" } });
  });

  it("does nothing while off, and limits previews per channel", async () => {
    const off = setup({ on: false });
    await off.post(link(PUBLIC, "400000000000000001"));
    expect(off.target.send).not.toHaveBeenCalled();

    const on = setup();
    for (let index = 0; index < 6; index += 1) {
      await on.post(link(PUBLIC, "400000000000000001"));
    }
    expect(on.target.send).toHaveBeenCalledTimes(4);
  });
});

describe("mention help", () => {
  it("only answers a mention on its own", () => {
    expect(isBareMention(`<@${BOT}>`, BOT)).toBe(true);
    expect(isBareMention(` <@!${BOT}> ?`, BOT)).toBe(true);
    expect(isBareMention(`<@${BOT}> play music`, BOT)).toBe(false);
    expect(isBareMention("hello", BOT)).toBe(false);
  });

  it("links the guide and the server's dashboard page", () => {
    const help = buildMentionHelp({ dashboardUrl: "https://rabble.test", guildId: GUILD });
    const urls = help.components[0].toJSON().components.map((button) => button.url);
    expect(urls).toEqual(["https://rabble.test/guide", `https://rabble.test/g/${GUILD}`]);
    expect(buildMentionHelp({}).components).toEqual([]);
  });

  it("answers at most once a minute per channel", async () => {
    let time = 0;
    const help = createMentionHelp({ guildSettings: new GuildSettings(), logger: fakeLogger(), now: () => time });
    const { guild, channel } = fakeGuild();
    const message = { guild, channel: channel(HERE), client: { user: { id: BOT } }, author: { bot: false }, content: `<@${BOT}>`, reply: vi.fn(async () => {}) };
    await help.messageCreated(message);
    await help.messageCreated(message);
    time = 61_000;
    await help.messageCreated(message);
    expect(message.reply).toHaveBeenCalledTimes(2);
  });
});

describe("Add emoji", () => {
  const EMOJI = "600000000000000001";

  it("finds custom emoji and server stickers, but not Discord's own or Lottie stickers", () => {
    const message = {
      content: `gg <:gg:${EMOJI}> <a:party:600000000000000002> <:gg:${EMOJI}> 😀`,
      stickers: new Collection([
        ["1", { id: "700000000000000001", name: "wave", guildId: "x", format: StickerFormatType.PNG }],
        ["2", { id: "700000000000000002", name: "standard", guildId: null, format: StickerFormatType.PNG }],
        ["3", { id: "700000000000000003", name: "lottie", guildId: "x", format: StickerFormatType.Lottie }],
      ]),
    };
    expect(addableFrom(message)).toEqual([
      { kind: "emoji", id: EMOJI, name: "gg", animated: false },
      { kind: "emoji", id: "600000000000000002", name: "party", animated: true },
      { kind: "sticker", id: "700000000000000001", name: "wave" },
    ]);
  });

  it("round-trips menu values and cleans names", () => {
    for (const item of findCustomEmoji(`<a:party:${EMOJI}>`)) {
      expect(decodeItem(encodeItem(item))).toEqual(item);
    }
    expect(decodeItem("e:bad")).toBeNull();
    expect(cleanEmojiName("good game!")).toBe("good_game_");
    expect(cleanEmojiName("x")).toBe("emoji");
  });

  function interaction({ permissions = [PermissionFlagsBits.CreateGuildExpressions], botPermissions = [PermissionFlagsBits.CreateGuildExpressions], emojis, created = [], subcommand = "add", link, name = null } = {}) {
    const has = (list) => ({ has: (bit) => list.includes(bit) });
    const guild = {
      id: GUILD,
      members: { me: { permissions: has(botPermissions) } },
      emojis: {
        create: vi.fn(async ({ name }) => {
          const error = created.shift();
          if (error) {
            throw error;
          }
          return { toString: () => `<:${name}:1>` };
        }),
      },
    };
    const self = {
      locale: "en-US",
      guild,
      user: { id: "1", tag: "mod" },
      inCachedGuild: () => true,
      memberPermissions: has(permissions),
      options: {
        getSubcommand: () => subcommand,
        getString: (option) => ({ emojis, link, name })[option] ?? null,
      },
      reply: vi.fn(async () => {}),
      deferReply: vi.fn(async () => {
        self.deferred = true;
      }),
      editReply: vi.fn(async () => {}),
    };
    return self;
  }

  const [command] = createEmojiCommands({ logger: fakeLogger() });

  describe("/emoji url", () => {
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const fromLink = (fetchImageImpl) => createEmojiCommands({ logger: fakeLogger(), fetchImageImpl })[0];
    const said = (asked) => asked.editReply.mock.calls.at(-1)[0].content;

    it("names an emoji after the link's file", () => {
      expect(emojiNameFromUrl("https://example.com/img/Party-Cat.png?size=128")).toBe("Party_Cat");
      expect(emojiNameFromUrl("https://example.com/a.gif")).toBe("emoji");
      expect(emojiNameFromUrl("https://example.com/")).toBe("emoji");
      expect(emojiNameFromUrl("https://example.com/%E0%A4%A.png")).toBe("emoji");
      expect(emojiNameFromUrl("not a link")).toBe("emoji");
    });

    it("downloads the picture itself and uploads it with its real type", async () => {
      const fetchImageImpl = vi.fn(async () => ({ data: PNG, mime: "image/png", extension: "png", animated: false }));
      const asked = interaction({ subcommand: "url", link: "<https://example.com/party-cat.png>" });
      expect(await fromLink(fetchImageImpl).execute(asked)).toMatchObject({ status: Status.SUCCESS, key: "emojiAdded" });
      expect(fetchImageImpl).toHaveBeenCalledWith("https://example.com/party-cat.png", { maxBytes: MAX_EMOJI_BYTES });
      const sent = asked.guild.emojis.create.mock.calls[0][0];
      expect(sent.name).toBe("party_cat");
      // Never a URL: discord.js would fetch that with no checks.
      expect(sent.attachment).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
      expect(said(asked)).toContain("<:party_cat:1>");
    });

    it("uses the name that was given", async () => {
      const asked = interaction({ subcommand: "url", link: "https://example.com/x.png", name: "good game" });
      await fromLink(async () => ({ data: PNG, mime: "image/png" })).execute(asked);
      expect(asked.guild.emojis.create.mock.calls[0][0].name).toBe("good_game");
    });

    it.each([
      ["bad-link", "emojiUrlBadLink"],
      ["blocked", "emojiUrlBlocked"],
      ["unreachable", "emojiUrlUnreachable"],
      ["not-image", "emojiUrlNotImage"],
      ["too-big", "emojiUrlTooBig"],
    ])("explains a link that fails as %s", async (reason, key) => {
      const asked = interaction({ subcommand: "url", link: "https://example.com/x.png" });
      const failing = async () => {
        throw new ImageFetchError(reason, "no");
      };
      expect(await fromLink(failing).execute(asked)).toMatchObject({ status: Status.FAILED, key });
      expect(asked.guild.emojis.create).not.toHaveBeenCalled();
    });

    it("says when the server is full or Discord refuses the file", async () => {
      const ok = async () => ({ data: PNG, mime: "image/png" });
      const full = interaction({ subcommand: "url", link: "https://example.com/x.png", created: [Object.assign(new Error("full"), { code: 30008 })] });
      expect(await fromLink(ok).execute(full)).toMatchObject({ key: "emojiFull" });
      const refused = interaction({ subcommand: "url", link: "https://example.com/x.png", created: [Object.assign(new Error("bad"), { code: 50035 })] });
      expect(await fromLink(ok).execute(refused)).toMatchObject({ key: "emojiUrlRefused" });
    });

    it("needs the permission before anything is downloaded", async () => {
      const fetchImageImpl = vi.fn();
      const command = fromLink(fetchImageImpl);
      expect(await command.execute(interaction({ subcommand: "url", link: "https://example.com/x.png", permissions: [] }))).toMatchObject({ key: "emojiNoPermission" });
      expect(await command.execute(interaction({ subcommand: "url", link: "https://example.com/x.png", botPermissions: [] }))).toMatchObject({ key: "emojiBotNoPermission" });
      expect(fetchImageImpl).not.toHaveBeenCalled();
    });
  });

  it("adds pasted emoji and says which failed or that slots are full", async () => {
    const full = Object.assign(new Error("full"), { code: 30008 });
    const asked = interaction({ emojis: `<:a1:${EMOJI}> <:b2:600000000000000002> <:c3:600000000000000003>`, created: [null, full] });
    expect(await command.execute(asked)).toMatchObject({ status: Status.SUCCESS });
    expect(asked.guild.emojis.create).toHaveBeenCalledTimes(2);
    const reply = asked.editReply.mock.calls[0][0].content;
    expect(reply).toContain("<:a1:1>");
    expect(reply).toContain("no free emoji");
  });

  it("refuses without the permission, for the member or the bot", async () => {
    expect(await command.execute(interaction({ permissions: [], emojis: `<:a1:${EMOJI}>` }))).toMatchObject({ key: "emojiNoPermission" });
    expect(await command.execute(interaction({ botPermissions: [], emojis: `<:a1:${EMOJI}>` }))).toMatchObject({ key: "emojiBotNoPermission" });
    expect(await command.execute(interaction({ emojis: "😀" }))).toMatchObject({ key: "emojiNoneFound" });
  });
});
