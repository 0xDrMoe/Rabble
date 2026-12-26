import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DeployError,
  SETTLE_MS,
  appsToRestart,
  finish,
  installReason,
  parseAppList,
  parseArgs,
  pull,
  unhealthyApps,
} from "../tools/deployRun.js";

const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

const app = (name, status = "online", restarts = 0) => ({ name, pm2_env: { status, restart_time: restarts } });
const ok = (stdout = "") => ({ status: 0, stdout });

// A pretend VPS: answers git, npm and pm2 and records what was run.
function fakeServer({
  head = NEW,
  pulled = head,
  state = "",
  modules = true,
  lockChanged = false,
  diffStatus = lockChanged ? 1 : 0,
  apps = [app("rabble-bot"), app("rabble-dashboard")],
  fail = {},
  crashAfterRestart = [],
  missing = [],
} = {}) {
  const server = { calls: [], logs: [], state, slept: 0, head, apps: structuredClone(apps) };
  const io = {
    log: (line) => server.logs.push(line),
    sleep: async (ms) => {
      server.slept += ms;
      for (const name of crashAfterRestart) {
        const found = server.apps.find((entry) => entry.name === name);
        found.pm2_env.restart_time += 3;
      }
    },
    exists: () => modules,
    readState: () => server.state,
    writeState: (commit) => {
      server.state = commit;
    },
    run: (command, args) => {
      const line = `${command} ${args.join(" ")}`;
      server.calls.push(line);
      if (missing.includes(command)) return { status: null, error: Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" }) };
      const key = `${command} ${args[0]}`;
      if (key in fail) return { status: fail[key], stdout: "" };
      if (key === "git rev-parse") return ok(`${server.head}\n`);
      if (key === "git pull") {
        server.head = pulled;
        return ok();
      }
      if (key === "git diff") return { status: diffStatus, stdout: "" };
      if (key === "npm ci") return ok();
      if (key === "pm2 jlist") return ok(JSON.stringify(server.apps));
      if (key === "pm2 restart") {
        for (const entry of server.apps) if (args.includes(entry.name)) entry.pm2_env.restart_time += 1;
        return ok();
      }
      throw new Error(`unexpected command: ${line}`);
    },
  };
  return { io, server };
}

const ran = (server, start) => server.calls.filter((line) => line.startsWith(start));

describe("deploy: options", () => {
  it("reads the options and refuses ones it doesn't know", () => {
    expect(parseArgs([])).toEqual({ install: false, finish: false, from: "" });
    expect(parseArgs(["--finish", `--from=${OLD}`, "--install"])).toEqual({ install: true, finish: true, from: OLD });
    expect(() => parseArgs(["--force"])).toThrow(DeployError);
  });
});

describe("deploy: pm2 app list", () => {
  it("reads the list even when pm2 prints notices first", () => {
    const output = `[PM2] Spawning PM2 daemon\n>>>> In-memory PM2 is out-of-date\n${JSON.stringify([app("rabble-bot", "online", 4)])}\n`;
    expect(parseAppList(output)).toEqual([{ name: "rabble-bot", status: "online", restarts: 4 }]);
  });

  it("fails when there is no list", () => {
    expect(() => parseAppList("[PM2] something went wrong")).toThrow(DeployError);
    expect(() => parseAppList("")).toThrow(DeployError);
  });

  it("restarts the custom bot runner only when it is running", () => {
    const list = (custom) => parseAppList(JSON.stringify([app("rabble-bot"), app("rabble-dashboard"), ...custom]));
    expect(appsToRestart(list([]))).toEqual(["rabble-bot", "rabble-dashboard"]);
    expect(appsToRestart(list([app("rabble-custom", "stopped")]))).toEqual(["rabble-bot", "rabble-dashboard"]);
    expect(appsToRestart(list([app("rabble-custom")]))).toEqual(["rabble-bot", "rabble-dashboard", "rabble-custom"]);
  });

  it("restarts a stopped bot or dashboard, and fails when pm2 doesn't know one", () => {
    expect(appsToRestart(parseAppList(JSON.stringify([app("rabble-bot", "stopped"), app("rabble-dashboard", "errored")])))).toHaveLength(2);
    expect(() => appsToRestart(parseAppList(JSON.stringify([app("rabble-bot")])))).toThrow(/rabble-dashboard/);
  });

  it("spots apps that stopped or keep restarting", () => {
    const before = parseAppList(JSON.stringify([app("rabble-bot", "online", 5), app("rabble-dashboard", "online", 2)]));
    const names = ["rabble-bot", "rabble-dashboard"];
    expect(unhealthyApps(names, before, before)).toEqual([]);
    expect(unhealthyApps(names, before, parseAppList(JSON.stringify([app("rabble-bot", "online", 6), app("rabble-dashboard", "online", 2)])))).toEqual(["rabble-bot"]);
    expect(unhealthyApps(names, before, parseAppList(JSON.stringify([app("rabble-bot", "online", 5), app("rabble-dashboard", "errored", 2)])))).toEqual(["rabble-dashboard"]);
    expect(unhealthyApps(names, before, parseAppList(JSON.stringify([app("rabble-bot", "online", 5)])))).toEqual(["rabble-dashboard"]);
  });
});

describe("deploy: pulling", () => {
  it("fast-forwards only and reports the commit before and after", () => {
    const { io, server } = fakeServer({ head: OLD, pulled: NEW });
    expect(pull(io)).toEqual({ from: OLD, to: NEW });
    expect(ran(server, "git pull")).toEqual(["git pull --ff-only"]);
  });

  it("stops when the pull fails", () => {
    const { io, server } = fakeServer({ head: OLD, fail: { "git pull": 1 } });
    expect(() => pull(io)).toThrow(/git pull failed/);
    expect(ran(server, "npm")).toEqual([]);
    expect(ran(server, "pm2")).toEqual([]);
  });
});

describe("deploy: when packages are reinstalled", () => {
  const reason = (options, args = {}) => installReason(fakeServer(options).io, { from: OLD, to: NEW, force: false, ...args });

  it("skips the install when the package files are the same", () => {
    expect(reason({ state: OLD })).toBe("");
    expect(reason({ state: NEW })).toBe("");
  });

  it("installs when the package files changed, were not comparable, or on request", () => {
    expect(reason({ state: OLD, lockChanged: true })).toMatch(/changed/);
    expect(reason({ state: OLD, diffStatus: 128 })).toMatch(/could not be compared/);
    expect(reason({ state: NEW }, { force: true })).toMatch(/--install/);
    expect(reason({ state: NEW, modules: false })).toMatch(/node_modules/);
  });

  it("compares with the last installed commit, not just this pull", () => {
    // An earlier deploy pulled the new packages and then failed to install them:
    // this pull brings nothing, but the install is still owed.
    const { io, server } = fakeServer({ state: OLD, lockChanged: true });
    expect(installReason(io, { from: NEW, to: NEW, force: false })).toMatch(/changed/);
    expect(ran(server, "git diff")).toEqual([`git diff --quiet ${OLD} ${NEW} -- package-lock.json package.json`]);
  });

  it("installs once on the very first run, when nothing is known yet", () => {
    expect(installReason(fakeServer().io, { from: NEW, to: NEW, force: false })).toMatch(/first run/);
    expect(installReason(fakeServer().io, { from: OLD, to: NEW, force: false })).toBe("");
  });
});

describe("deploy: finishing", () => {
  it("skips npm ci, restarts both apps and waits to see them stay up", async () => {
    const { io, server } = fakeServer({ state: OLD });
    const result = await finish(io, { from: OLD });
    expect(result).toEqual({ installed: false, restarted: ["rabble-bot", "rabble-dashboard"], to: NEW });
    expect(ran(server, "npm")).toEqual([]);
    expect(ran(server, "pm2 restart")).toEqual(["pm2 restart rabble-bot rabble-dashboard"]);
    expect(server.slept).toBe(SETTLE_MS);
    expect(server.state).toBe(NEW);
  });

  it("installs before restarting when the lock file changed", async () => {
    const { io, server } = fakeServer({ state: OLD, lockChanged: true, apps: [app("rabble-bot"), app("rabble-dashboard"), app("rabble-custom")] });
    const result = await finish(io, { from: OLD });
    expect(result.installed).toBe(true);
    expect(server.calls.indexOf("npm ci")).toBeGreaterThan(-1);
    expect(server.calls.indexOf("npm ci")).toBeLessThan(server.calls.indexOf("pm2 restart rabble-bot rabble-dashboard rabble-custom"));
  });

  it("does not restart, and still owes the install, when npm ci fails", async () => {
    const { io, server } = fakeServer({ state: OLD, lockChanged: true, fail: { "npm ci": 1 } });
    await expect(finish(io, { from: OLD })).rejects.toThrow(/npm ci failed/);
    expect(ran(server, "pm2")).toEqual([]);
    expect(server.state).toBe(OLD);
  });

  it("fails when the restart fails or an app keeps crashing", async () => {
    const failed = fakeServer({ state: OLD, fail: { "pm2 restart": 1 } });
    await expect(finish(failed.io, { from: OLD })).rejects.toThrow(/pm2 restart failed/);

    const crashing = fakeServer({ state: OLD, crashAfterRestart: ["rabble-bot"] });
    const error = await finish(crashing.io, { from: OLD }).catch((caught) => caught);
    expect(error).toBeInstanceOf(DeployError);
    expect(error.message).toMatch(/rabble-bot did not stay up/);
    expect(error.hint).toMatch(/pm2 logs rabble-bot/);
  });

  it("says how to get pm2 when it isn't on the path", async () => {
    const { io } = fakeServer({ state: OLD, missing: ["pm2"] });
    const error = await finish(io, { from: OLD }).catch((caught) => caught);
    expect(error).toBeInstanceOf(DeployError);
    expect(error.hint).toMatch(/nvm/);
  });
});

describe("deploy: wiring", () => {
  it("is an npm script, and the README explains it", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    expect(pkg.scripts.deploy).toBe("node tools/deploy.js");
    expect(readFileSync(new URL("../README.md", import.meta.url), "utf8")).toContain("npm run deploy");
  });
});
