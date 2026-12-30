// The dashboard on a pretend Discord server (templateServer.js) with someone
// signed in, for the tests of the Templates page's routes.
import { PermissionFlagsBits } from "discord.js";
import { expect, vi } from "vitest";
import { suggestedItems } from "../../src/dashboard/public/templateSelection.js";
import { G1, G2, proDashboard } from "./proDashboard.js";

export const templatesUrl = (path = "", guildId = G1) => `/api/guilds/${guildId}/templates${path}`;

// Signs in as the owner of `place`, unless `permissions` says what someone
// else may do there. The other options are proDashboard's.
export async function openTemplates(place, { permissions = null, ...options } = {}) {
  const guilds = [
    { id: G1, name: "One", icon: null, owner: permissions === null, permissions: String(permissions ?? PermissionFlagsBits.Administrator) },
    { id: G2, name: "Two", icon: null, owner: false, permissions: "0" },
  ];
  const dash = await proDashboard({ ...options, discordExtra: { ...place.discord, fetchUserGuilds: vi.fn(async () => guilds), ...options.discordExtra }, dashboardExtra: { templatePauseMs: 0, ...options.dashboardExtra } });
  const cookies = await dash.login();
  return {
    ...dash,
    cookies,
    sendAs: dash.send,
    send: (method, path, body, guildId) => dash.send(cookies, method, templatesUrl(path, guildId), body),
    activity: async () => (await dash.send(cookies, "GET", `/api/guilds/${G1}/activity`)).json().entries,
    run: async () => (await dash.send(cookies, "GET", `/api/guilds/${G1}/template-run`)).json().run,
    saved: (setting) => dash.guildSettings.get(G1, setting) ?? null,
  };
}

// Starts a run and waits until everything about it is written down.
async function finishRun(page, path, items, expected) {
  const before = (await page.activity()).length;
  const answer = await page.send("POST", path, { items });
  expect(answer.statusCode, answer.body).toBe(202);
  expect(answer.json().run).toMatchObject({ ...expected, state: "running" });
  await vi.waitFor(async () => expect((await page.activity()).length).toBe(before + 1), { timeout: 5000 });
  return page.run();
}

const planOf = async (page, path) => {
  const answer = await page.send("GET", path);
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json().plan;
};
export const addingPlan = (page, id) => planOf(page, `/${id}`);
export const undoPlan = (page, id) => planOf(page, `/${id}/undo`);

// `pick` takes the plan and returns the IDs to tick: what's suggested, if left out.
export const addTemplate = async (page, id, pick = suggestedItems) => finishRun(page, `/${id}`, [...pick(await addingPlan(page, id))], { template: id, undo: false });
export const undoTemplate = async (page, id, pick = suggestedItems) => finishRun(page, `/${id}/undo`, [...pick(await undoPlan(page, id))], { template: id, undo: true });
