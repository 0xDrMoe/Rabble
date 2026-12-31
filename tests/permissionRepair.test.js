import { ButtonStyle, MessageFlags, PermissionFlagsBits, PermissionsBitField } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCheckupEmbed, checkupButtons, createCheckupCommand } from "../src/commands/checkup.js";
import { useGuildScope } from "../src/guilds/guildScope.js";
import { INVITE_PERMISSIONS } from "../src/guilds/invite.js";
import {
  addedWithoutPermissions,
  createPermissionRepair,
  FEW_MISSING,
  missingInvitePermissions,
  REPAIR_NOTE_EVERY_MS,
  repairButton,
  repairLink,
  repairNote,
} from "../src/guilds/permissionRepair.js";
import { translate } from "../src/i18n/i18n.js";
import { createInteractionHandler } from "../src/interactionHandler.js";
import { GuildSettings } from "../src/settings/guildSettings.js";

const GUILD_ID = "100000000000000010";
const BOT_ID = "100000000000000020";
const SITE = "https://rabble.example.com";

const bits = (...names) => names.reduce((all, name) => all | PermissionFlagsBits[name], 0n);
// The bot's member, as discord.js gives it, with every invite permission but these.
const botWithout = (...names) => ({ id: BOT_ID, permissions: new PermissionsBitField(BigInt(INVITE_PERMISSIONS) & ~bits(...names)), roles: { highest: { position: 1 } } });
// What @everyone gives a bot that was added with no permissions of its own.
const bareBot = () => ({ id: BOT_ID, permissions: new PermissionsBitField(bits("ViewChannel", "SendMessages", "EmbedLinks", "AttachFiles", "ReadMessageHistory")), roles: { highest: { position: 0 } } });

afterEach(() => useGuildScope(null));

describe("telling a bot that was added without its permissions from one that had a few left out", () => {
  it("names what is missing, and nothing for an administrator", () => {
    expect(missingInvitePermissions(botWithout())).toEqual([]);
    expect(missingInvitePermissions(botWithout("ManageRoles", "BanMembers"))).toEqual(["Ban Members", "Manage Roles"]);
    expect(missingInvitePermissions({ permissions: new PermissionsBitField(PermissionFlagsBits.Administrator) })).toEqual([]);
    // Discord hasn't said who the bot is here yet.
    expect(missingInvitePermissions(null)).toEqual([]);
  });

  it("takes a few as someone's choice, and many as added without them", () => {
    expect(addedWithoutPermissions([])).toBe(false);
    expect(addedWithoutPermissions(Array.from({ length: FEW_MISSING }, () => "x"))).toBe(false);
    expect(addedWithoutPermissions(Array.from({ length: FEW_MISSING + 1 }, () => "x"))).toBe(true);
    expect(addedWithoutPermissions(missingInvitePermissions(bareBot()))).toBe(true);
    expect(addedWithoutPermissions(undefined)).toBe(false);
  });
});

describe("where the repair button leads", () => {
  it("goes through the site with the server already picked", () => {
    expect(repairLink({ dashboardUrl: SITE, guildId: GUILD_ID, clientId: BOT_ID })).toBe(`${SITE}/invite?ref=repair&guild=${GUILD_ID}`);
    expect(repairLink({ dashboardUrl: `${SITE}/`, guildId: GUILD_ID })).toBe(`${SITE}/invite?ref=repair&guild=${GUILD_ID}`);
  });

  it("goes straight to Discord, under the bot's own ID, for a bot with no site or a server's own bot", () => {
    const direct = repairLink({ guildId: GUILD_ID, clientId: BOT_ID });
    expect(direct).toBe(`https://discord.com/oauth2/authorize?client_id=${BOT_ID}&scope=bot+applications.commands&permissions=${INVITE_PERMISSIONS}&guild_id=${GUILD_ID}`);
    // The site would add Rabble itself, not the server's own bot.
    useGuildScope(() => true, { custom: true });
    expect(repairLink({ dashboardUrl: SITE, guildId: GUILD_ID, clientId: BOT_ID })).toBe(direct);
  });

  it("is nothing when no link can be built", () => {
    expect(repairLink({ dashboardUrl: SITE, clientId: BOT_ID })).toBeNull();
    expect(repairLink({ guildId: GUILD_ID })).toBeNull();
  });

  it("is a link button, which Discord opens without asking the bot", () => {
    const button = repairButton("en", `${SITE}/invite?ref=repair&guild=${GUILD_ID}`).toJSON();
    expect(button).toMatchObject({ style: ButtonStyle.Link, label: "Fix permissions", url: `${SITE}/invite?ref=repair&guild=${GUILD_ID}` });
    expect(button.custom_id).toBeUndefined();
  });
});

describe("the private note after a command", () => {
  const prefs = (due = true) => ({ takeNudge: vi.fn(() => due) });
  const interaction = ({ me = bareBot(), permissions = PermissionFlagsBits.ManageGuild, commandName = "warn", ...rest } = {}) => ({
    inCachedGuild: () => true,
    replied: true,
    deferred: false,
    commandName,
    guildId: GUILD_ID,
    applicationId: BOT_ID,
    locale: "en-US",
    user: { id: "1" },
    memberPermissions: { bitfield: permissions },
    guild: { id: GUILD_ID, members: { me } },
    followUp: vi.fn(async () => ({})),
    ...rest,
  });
  const repair = (store = prefs(), logger = { debug: vi.fn() }) => ({ store, logger, note: createPermissionRepair({ prefs: store, dashboardUrl: SITE, logger }) });

  it("tells someone who manages the server, privately, with the button", async () => {
    const { store, note } = repair();
    const command = interaction();
    expect(await note.after(command)).toBe(true);
    expect(store.takeNudge).toHaveBeenCalledWith("1", REPAIR_NOTE_EVERY_MS);
    const sent = command.followUp.mock.calls[0][0];
    expect(sent.flags).toBe(MessageFlags.Ephemeral);
    expect(sent.allowedMentions).toEqual({ parse: [] });
    expect(sent.content).toContain("without its permissions");
    expect(sent.content).toContain(`-# ${translate("en", "installNudgeRare")}`);
    expect(sent.components[0].toJSON().components.map((button) => button.url)).toEqual([`${SITE}/invite?ref=repair&guild=${GUILD_ID}`]);
  });

  it("is in the person's own language", async () => {
    const { note } = repair();
    const command = interaction({ locale: "de" });
    await note.after(command);
    expect(command.followUp.mock.calls[0][0].content).toContain(translate("de", "repairNote"));
  });

  it("stays quiet when there is nothing to repair, or nobody who could", async () => {
    const quiet = async (overrides) => {
      const { store, note } = repair();
      const command = interaction(overrides);
      expect(await note.after(command)).toBe(false);
      expect(command.followUp).not.toHaveBeenCalled();
      // Nothing is used up either: the note is still due for a server that needs it.
      expect(store.takeNudge).not.toHaveBeenCalled();
    };
    await quiet({ me: botWithout() });
    // A few left out is someone's choice.
    await quiet({ me: botWithout("ManageRoles", "BanMembers") });
    // A member can't add a bot to the server.
    await quiet({ permissions: PermissionFlagsBits.ManageMessages });
    await quiet({ inCachedGuild: () => false });
    // The command didn't answer, so there is nothing to follow up on.
    await quiet({ replied: false });
    // /checkup says it itself.
    await quiet({ commandName: "checkup" });
  });

  it("counts an administrator as someone who manages the server", async () => {
    const { note } = repair();
    expect(await note.after(interaction({ permissions: PermissionFlagsBits.Administrator }))).toBe(true);
  });

  it("is shown once in a while, not after every command", async () => {
    const { note } = repair(prefs(false));
    const command = interaction();
    expect(await note.after(command)).toBe(false);
    expect(command.followUp).not.toHaveBeenCalled();
  });

  it("never breaks the command it follows", async () => {
    const { logger, note } = repair();
    const command = interaction({ followUp: vi.fn(async () => Promise.reject(new Error("Unknown interaction"))) });
    await expect(note.after(command)).resolves.toBe(false);
    expect(logger.debug).toHaveBeenCalledOnce();
  });

  it("runs after a command's own answer", async () => {
    const after = vi.fn(async () => true);
    const command = { name: "ping", data: {}, execute: vi.fn(async (run) => Object.assign(run, { replied: true })) };
    const handle = createInteractionHandler({ commands: new Map([["ping", command]]), logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }, permissionRepair: { after } });
    const run = { ...interaction({ commandName: "ping" }), isAutocomplete: () => false, isChatInputCommand: () => true, member: { roles: { cache: new Map() } }, options: { getSubcommand: () => null, getSubcommandGroup: () => null } };
    await handle(run);
    expect(command.execute).toHaveBeenCalledOnce();
    expect(after).toHaveBeenCalledWith(run);
  });
});

describe("/checkup in a server that got the bot without its permissions", () => {
  const nothingOn = { checked: true, features: [], rolesTooHigh: [] };
  const guild = { id: GUILD_ID };

  it("says so first, where it used to say all is well", () => {
    const missing = missingInvitePermissions(bareBot());
    const embed = buildCheckupEmbed("en", guild, nothingOn, { missing }).data;
    expect(embed.description).toContain(`without its permissions: ${missing.length} are missing`);
    expect(embed.description).not.toContain(translate("en", "checkupAllGood"));
    // The footer is about the problems listed feature by feature, and there are none.
    expect(embed.footer).toBeUndefined();
    expect(buildCheckupEmbed("en", guild, nothingOn).data.description).toBe(translate("en", "checkupAllGood"));
  });

  it("keeps the features' own problems under it", () => {
    const problems = { checked: true, features: [{ feature: "automod", channelId: null, missing: ["ModerateMembers"], optional: false }], rolesTooHigh: [] };
    const embed = buildCheckupEmbed("en", guild, problems, { missing: missingInvitePermissions(bareBot()) }).data;
    expect(embed.description.indexOf("without its permissions")).toBeLessThan(embed.description.indexOf("Automod"));
    expect(embed.footer.text).toBe(translate("en", "checkupFooter"));
  });

  it("leaves a few missing permissions to the features that need them", () => {
    const embed = buildCheckupEmbed("en", guild, nothingOn, { missing: ["Manage Roles"] }).data;
    expect(embed.description).toBe(translate("en", "checkupAllGood"));
  });

  it("offers the repair button whenever a permission is missing, before the dashboard", () => {
    const urls = (options) => checkupButtons({ language: "en", guildId: GUILD_ID, clientId: BOT_ID, ...options }).flatMap((row) => row.toJSON().components.map((button) => button.url));
    expect(urls({ dashboardUrl: SITE, missing: ["Manage Roles"] })).toEqual([`${SITE}/invite?ref=repair&guild=${GUILD_ID}`, `${SITE}/g/${GUILD_ID}`]);
    expect(urls({ dashboardUrl: SITE })).toEqual([`${SITE}/g/${GUILD_ID}`]);
    expect(urls({ missing: ["Manage Roles"] })).toEqual([expect.stringContaining(`client_id=${BOT_ID}`)]);
    expect(checkupButtons({ language: "en", guildId: GUILD_ID })).toEqual([]);
  });

  it("answers privately with both", async () => {
    const command = createCheckupCommand({ guildSettings: new GuildSettings(), dashboardUrl: SITE });
    const reply = vi.fn(async () => ({}));
    await command.execute({
      inCachedGuild: () => true,
      locale: "en-US",
      guildId: GUILD_ID,
      applicationId: BOT_ID,
      guild: { id: GUILD_ID, members: { me: bareBot() }, roles: { cache: new Map() }, channels: { cache: new Map() } },
      reply,
    });
    const sent = reply.mock.calls[0][0];
    expect(sent.flags).toBe(MessageFlags.Ephemeral);
    expect(sent.embeds[0].data.description).toContain("without its permissions");
    expect(sent.components[0].toJSON().components.map((button) => button.url)).toEqual([`${SITE}/invite?ref=repair&guild=${GUILD_ID}`, `${SITE}/g/${GUILD_ID}`]);
  });
});
