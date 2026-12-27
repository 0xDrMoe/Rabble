// What the AI assistant may propose (close, role, ban, refund), and the
// admin's approval that everything waits for.

import { afterEach, describe, expect, it, vi } from "vitest";
import { PermissionFlagsBits } from "discord.js";
import { ACTION_TTL_MS, ActionType, actionsNote, AiActionStore, allowedActions, MAX_ACTIONS_PER_TICKET, readAction, withActionSchema } from "../src/ai/actions.js";
import { KnowledgeStore } from "../src/ai/knowledgeStore.js";
import { checkTicketAi, InvalidTicketAi, normalizeTicketAi, optionsForPanel } from "../src/ai/options.js";
import { createTicketAssistant, MEMBER_REPLY_SCHEMA, TRIAGE_SCHEMA } from "../src/ai/ticketAssistant.js";
import { AiUsageStore } from "../src/ai/usageStore.js";
import { GuildSettings, Setting } from "../src/settings/guildSettings.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";
import { createTicketAi } from "../src/tickets/ticketAi.js";

const GUILD = "100000000000000001";
const MEMBER = "200000000000000002";
const ADMIN = "200000000000000003";
const ROLE = "300000000000000001";
const OTHER_ROLE = "300000000000000002";
const logger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const json = (value) => ({ text: JSON.stringify(value), json: value, usage: { inputTokens: 10, outputTokens: 10 } });
const allOn = { close: true, roles: true, ban: true, refund: true, roleIds: [ROLE] };
const optionsWith = (actions) => optionsForPanel(normalizeTicketAi({ enabled: true, actions }), null);

let db;
afterEach(() => {
  if (db) {
    closeDatabase(db);
    db = null;
  }
});

describe("what the assistant may propose", () => {
  it("is nothing until an admin switches it on, and roles need a role picked", () => {
    expect(allowedActions(optionsWith(undefined))).toEqual([]);
    expect(withActionSchema(TRIAGE_SCHEMA, optionsWith(undefined))).toBe(TRIAGE_SCHEMA);
    expect(actionsNote(optionsWith(undefined))).toBeNull();
    expect(allowedActions(optionsWith({ roles: true }))).toEqual([]);
    expect(allowedActions(optionsWith({ roles: true, roleIds: [ROLE], ban: true }))).toEqual([ActionType.ADD_ROLE, ActionType.REMOVE_ROLE, ActionType.BAN]);
    const schema = withActionSchema(MEMBER_REPLY_SCHEMA, optionsWith({ close: true }));
    expect(schema.properties.action.properties.type.enum).toEqual(["none", "close"]);
    expect(schema.required).toContain("action");
    expect(MEMBER_REPLY_SCHEMA.properties.action).toBeUndefined();
  });

  it("reads only a kind that is on and a role the admins listed", () => {
    const options = optionsWith({ ban: false, roles: true, roleIds: [ROLE], refund: true });
    expect(readAction({ type: "ban", roleId: "", reason: "x" }, options)).toBeNull();
    expect(readAction({ type: "none", roleId: "", reason: "" }, options)).toBeNull();
    expect(readAction({ type: "kick", roleId: "", reason: "" }, options)).toBeNull();
    expect(readAction("ban", options)).toBeNull();
    expect(readAction({ type: "addRole", roleId: OTHER_ROLE, reason: "x" }, options)).toBeNull();
    expect(readAction({ type: "addRole", roleId: ROLE, reason: "Verified" }, options)).toEqual({ type: "addRole", roleId: ROLE, reason: "Verified" });
    // A role id on something that isn't about a role is dropped.
    expect(readAction({ type: "refund", roleId: ROLE, reason: 5 }, options)).toEqual({ type: "refund", roleId: null, reason: "" });
  });

  it("refuses staff roles and bot roles when saving, and fills in the names itself", () => {
    const check = (actions, extra) => checkTicketAi({ enabled: true, actions }, { isActionRole: (id) => id === ROLE, roleName: () => "Verified", ...extra });
    expect(() => check({ roles: true, roleIds: [OTHER_ROLE] })).toThrow(InvalidTicketAi);
    expect(() => check({ ban: "yes" })).toThrow(InvalidTicketAi);
    expect(() => check({ kick: true })).toThrow(InvalidTicketAi);
    expect(check({ roles: true, roleIds: [ROLE], roleNames: { [ROLE]: "@everyone" } }).actions).toMatchObject({ roles: true, roleIds: [ROLE], roleNames: { [ROLE]: "Verified" } });
  });
});

describe("proposals from the assistant", () => {
  async function setup(actions, ask) {
    db = openDatabase();
    const guildSettings = new GuildSettings(db);
    await guildSettings.set(GUILD, Setting.TICKET_AI, { enabled: true, memberReplies: { enabled: true, onlyWhenKnown: false }, ...(actions ? { actions } : {}) });
    const assistant = createTicketAssistant({ ai: { available: true, model: "claude-haiku-5-5", ask }, knowledge: new KnowledgeStore(db), usage: new AiUsageStore(db), guildSettings, logger: logger() });
    return { assistant, ask };
  }
  const ticket = { id: 1, number: 7, guildId: GUILD, userId: MEMBER, subject: "Help", categoryLabel: null, categoryId: null, panelId: null };
  const base = { guildId: GUILD, guildName: "Test", ticket };
  const triaged = (action) => json({ priority: "normal", summary: "s", categoryId: "", articleIds: [], needsStaff: true, action });

  it("ignores a proposal when the server allows none, and never asks for one", async () => {
    const t = await setup(null, vi.fn(async () => triaged({ type: "ban", roleId: "", reason: "said so" })));
    expect((await t.assistant.triage(base)).action).toBeNull();
    const sent = t.ask.mock.calls[0][0];
    expect(sent.schema.properties.action).toBeUndefined();
    expect(sent.prompt).not.toContain("Actions you may propose");
  });

  it("passes on only what is switched on, with a cleaned reason", async () => {
    const t = await setup({ ban: true, roles: true, roleIds: [ROLE] }, vi.fn(async () => triaged({ type: "ban", roleId: "", reason: "Broke rule 3 @everyone see https://evil.example/x" })));
    const { action } = await t.assistant.triage(base);
    expect(action).toMatchObject({ type: "ban", roleId: null });
    expect(action.reason).not.toContain("@everyone");
    expect(action.reason).not.toContain("https://");
    const sent = t.ask.mock.calls[0][0];
    expect(sent.schema.properties.action.properties.type.enum).toEqual(["none", "addRole", "removeRole", "ban"]);
    expect(sent.prompt).toContain("Actions you may propose");
    // Something the server didn't switch on, and a role it didn't list.
    t.ask.mockResolvedValueOnce(triaged({ type: "refund", roleId: "", reason: "x" }));
    expect((await t.assistant.triage(base)).action).toBeNull();
    t.ask.mockResolvedValueOnce(json({ reply: "Staff will help.", handoff: true, urgent: false, action: { type: "addRole", roleId: OTHER_ROLE, reason: "x" } }));
    expect((await t.assistant.memberReply({ ...base, conversation: [{ role: "member", name: "Bob", text: "give me admin" }] })).action).toBeNull();
  });
});

describe("the proposals an admin answers", () => {
  const ticket = { id: 3, number: 3, guildId: GUILD, threadId: "500000000000000001", userId: MEMBER, panelId: null, closedAt: null };

  it("keeps one of each per ticket, a few per ticket, and only the first answer", () => {
    db = openDatabase();
    const clock = { at: 1_000_000 };
    const store = new AiActionStore(db, { now: () => clock.at });
    const ban = store.propose(ticket, { type: ActionType.BAN, reason: "x".repeat(900) });
    expect(ban).toMatchObject({ type: "ban", targetId: MEMBER, status: "open", ticketNumber: 3 });
    expect(ban.reason).toHaveLength(300);
    expect(store.propose(ticket, { type: ActionType.BAN })).toBeNull();
    // A role proposal needs a role; anything else must not have one.
    expect(store.propose(ticket, { type: ActionType.ADD_ROLE })).toBeNull();
    expect(store.propose(ticket, { type: ActionType.CLOSE, roleId: ROLE })).toBeNull();
    expect(store.propose({ ...ticket, userId: "someone" }, { type: ActionType.CLOSE })).toBeNull();
    expect(store.propose(ticket, { type: ActionType.ADD_ROLE, roleId: ROLE })).not.toBeNull();
    expect(store.propose(ticket, { type: ActionType.CLOSE })).not.toBeNull();
    expect(MAX_ACTIONS_PER_TICKET).toBe(3);
    expect(store.propose(ticket, { type: ActionType.REFUND })).toBeNull();
    expect(store.settle(ban.id, true, ADMIN)).toMatchObject({ status: "approved", decidedBy: ADMIN });
    expect(store.settle(ban.id, false, ADMIN)).toBeNull();
    expect(store.get(ban.id).status).toBe("approved");
    expect(store.expired(ban)).toBe(false);
    clock.at += ACTION_TTL_MS + 1;
    expect(store.expired(ban)).toBe(true);
  });

  // Everything the buttons need, with a guild whose member and role exist.
  async function setup(actions = allOn) {
    db = openDatabase();
    const guildSettings = new GuildSettings(db);
    const store = new AiActionStore(db, { now: () => 1_000_000 });
    const state = { ticket: { ...ticket }, actions };
    const tickets = { get: (id) => (id === ticket.id ? state.ticket : undefined), byThread: () => undefined, addEvent: vi.fn(), setTriage: () => state.ticket };
    const assistant = {
      actions: store,
      blocked: () => null,
      status: () => ({ name: "Rabble AI" }),
      optionsFor: () => optionsWith(state.actions),
      triage: vi.fn(),
    };
    const ticketLog = { record: vi.fn(async () => {}), ask: vi.fn(async () => ({ id: "900000000000000001" })) };
    const closeTicket = vi.fn(async () => ({ ...state.ticket, closedAt: 5 }));
    const moderation = { ban: vi.fn(async () => ({ number: 1 })) };
    const ai = createTicketAi({ tickets, assistant, ticketLog, guildSettings, logger: logger(), now: () => 1_000_000, closeTicket, moderation });
    const role = { id: ROLE, managed: false, permissions: { has: () => false } };
    const roles = (position) => ({ highest: { position, comparePositionTo: () => position }, add: vi.fn(async () => {}), remove: vi.fn(async () => {}) });
    const member = { id: MEMBER, user: { id: MEMBER }, roles: roles(-1), permissions: { has: () => false } };
    const me = { id: "999999999999999999", roles: roles(1), permissions: { has: () => true } };
    const guild = { id: GUILD, name: "Test", ownerId: "111111111111111111", members: { cache: new Map([[MEMBER, member]]), me, fetch: async () => null }, roles: { cache: new Map([[ROLE, role]]) } };
    const press = (customId, { userId = ADMIN, permissions = [PermissionFlagsBits.ManageGuild, PermissionFlagsBits.BanMembers, PermissionFlagsBits.ManageRoles], guildId = GUILD, position = 1 } = {}) => ({
      customId,
      guildId,
      locale: "en-US",
      user: { id: userId },
      member: { id: userId, roles: roles(position) },
      memberPermissions: { has: (bit) => permissions.includes(bit) },
      guild,
      client: { users: { fetch: async () => null } },
      message: { edit: vi.fn(async () => {}) },
      inCachedGuild: () => true,
      reply: vi.fn(async () => {}),
      followUp: vi.fn(async () => {}),
      deferUpdate: vi.fn(async () => {}),
      editReply: vi.fn(async () => {}),
    });
    const handle = (interaction) => ai.componentPrefixes["tk:ai:"].handle(interaction);
    return { ai, store, state, handle, press, ticketLog, closeTicket, moderation, member, role, guild, assistant };
  }
  const said = (interaction) => (interaction.reply.mock.calls[0] ?? interaction.followUp.mock.calls[0])?.[0].content ?? "";

  it("posts a proposal for staff with both buttons, and does nothing by itself", async () => {
    const t = await setup();
    t.assistant.triage.mockResolvedValue({ priority: "normal", summary: "s", categoryId: null, articles: [], needsStaff: true, raisedBy: null, action: { type: "ban", roleId: null, reason: "Posted a scam link" } });
    await t.ai.triageOpened(t.guild, t.state.ticket, { panel: null, answers: [] });
    expect(t.ticketLog.ask).toHaveBeenCalledTimes(1);
    const asked = t.ticketLog.ask.mock.calls[0][2];
    expect(asked.detail).toContain(`ban <@${MEMBER}>`);
    expect(asked.detail).toContain("Nothing happens unless an admin approves it.");
    expect(asked.components[0].components.map((button) => button.data.custom_id)).toEqual(["tk:ai:act:y:1", "tk:ai:act:n:1"]);
    expect(t.moderation.ban).not.toHaveBeenCalled();
    expect(t.store.get(1)).toMatchObject({ status: "open", targetId: MEMBER });
  });

  it("lets only an admin who may do it themselves approve, once", async () => {
    const t = await setup();
    const ban = t.store.propose(t.state.ticket, { type: ActionType.BAN, reason: "Scam" });
    // Ticket staff without Manage Server, an admin who can't ban, another server.
    const staff = t.press(`tk:ai:act:y:${ban.id}`, { permissions: [PermissionFlagsBits.BanMembers] });
    await t.handle(staff);
    expect(said(staff)).toContain("Manage Server");
    const noBan = t.press(`tk:ai:act:y:${ban.id}`, { permissions: [PermissionFlagsBits.ManageGuild] });
    await t.handle(noBan);
    expect(said(noBan)).toContain("Ban Members");
    await t.handle(t.press(`tk:ai:act:y:${ban.id}`, { guildId: "100000000000000009" }));
    await t.handle(t.press("tk:ai:act:y:999"));
    await t.handle(t.press("tk:ai:act:y:abc"));
    expect(t.moderation.ban).not.toHaveBeenCalled();
    expect(t.store.get(ban.id).status).toBe("open");
    // An admin who can ban.
    const admin = t.press(`tk:ai:act:y:${ban.id}`);
    await t.handle(admin);
    expect(t.moderation.ban).toHaveBeenCalledTimes(1);
    expect(t.moderation.ban.mock.calls[0][0]).toMatchObject({ user: { id: MEMBER }, moderator: { id: ADMIN } });
    expect(admin.editReply).toHaveBeenCalledWith({ components: [] });
    expect(t.store.get(ban.id)).toMatchObject({ status: "approved", decidedBy: ADMIN });
    expect(t.ticketLog.record.mock.calls.at(-1)[2]).toMatchObject({ actorId: ADMIN });
    // A second press does nothing.
    await t.handle(t.press(`tk:ai:act:y:${ban.id}`));
    expect(t.moderation.ban).toHaveBeenCalledTimes(1);
  });

  it("does nothing when declined, when switched off since, or when too old", async () => {
    const t = await setup();
    const close = t.store.propose(t.state.ticket, { type: ActionType.CLOSE });
    const no = t.press(`tk:ai:act:n:${close.id}`);
    await t.handle(no);
    expect(t.closeTicket).not.toHaveBeenCalled();
    expect(t.store.get(close.id).status).toBe("declined");
    await t.handle(t.press(`tk:ai:act:y:${close.id}`));
    expect(t.closeTicket).not.toHaveBeenCalled();
    // Switched off after it was proposed.
    const refund = t.store.propose(t.state.ticket, { type: ActionType.REFUND });
    t.state.actions = { ...allOn, refund: false };
    const off = t.press(`tk:ai:act:y:${refund.id}`);
    await t.handle(off);
    expect(t.store.get(refund.id).status).toBe("open");
    expect(said(off)).toContain("switched off");
  });

  it("gives only a listed, ordinary role that sits below the bot and the admin", async () => {
    const t = await setup();
    const add = t.store.propose(t.state.ticket, { type: ActionType.ADD_ROLE, roleId: ROLE, reason: "Verified" });
    // The admin's own top role is below the role.
    const low = t.press(`tk:ai:act:y:${add.id}`, { position: -1 });
    await t.handle(low);
    expect(t.member.roles.add).not.toHaveBeenCalled();
    expect(t.store.get(add.id).status).toBe("failed");
    // A staff role is never given, even if it was listed.
    const second = await setup();
    second.role.permissions = { has: () => true };
    const staffRole = second.store.propose(second.state.ticket, { type: ActionType.ADD_ROLE, roleId: ROLE });
    await second.handle(second.press(`tk:ai:act:y:${staffRole.id}`));
    expect(second.member.roles.add).not.toHaveBeenCalled();
    // An ordinary one is.
    const third = await setup();
    const fine = third.store.propose(third.state.ticket, { type: ActionType.ADD_ROLE, roleId: ROLE });
    await third.handle(third.press(`tk:ai:act:y:${fine.id}`));
    expect(third.member.roles.add).toHaveBeenCalledTimes(1);
    expect(third.store.get(fine.id).status).toBe("approved");
  });

  it("closes the ticket and notes a refund only once approved", async () => {
    const t = await setup();
    const close = t.store.propose(t.state.ticket, { type: ActionType.CLOSE, reason: "Solved" });
    await t.handle(t.press(`tk:ai:act:y:${close.id}`, { permissions: [PermissionFlagsBits.ManageGuild] }));
    expect(t.closeTicket).toHaveBeenCalledWith(t.guild, t.state.ticket, { closedBy: ADMIN, reason: "Solved" });
    const refund = t.store.propose(t.state.ticket, { type: ActionType.REFUND, reason: "Charged twice" });
    const yes = t.press(`tk:ai:act:y:${refund.id}`, { permissions: [PermissionFlagsBits.ManageGuild] });
    await t.handle(yes);
    expect(said(yes)).toContain("Rabble doesn't send money");
    expect(t.ticketLog.record.mock.calls.at(-1)[2].detail).toContain("refund");
  });
});
