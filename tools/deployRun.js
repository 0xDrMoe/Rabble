// The steps behind `npm run deploy` (see tools/deploy.js for how to run it).
// Everything here takes its commands, files and clock from `io`, so the tests
// can run a whole deploy without git, npm or pm2.

/** The apps every install has: a deploy fails if pm2 doesn't know one of them. */
export const REQUIRED_APPS = ["rabble-bot", "rabble-dashboard"];
/** Apps restarted only when they are running (the custom bot runner is optional). */
export const OPTIONAL_APPS = ["rabble-custom"];
/** A change to either of these means the installed packages may be out of date. */
export const PACKAGE_FILES = ["package-lock.json", "package.json"];
/** How long the restarted apps must stay up before the deploy counts as done. */
export const SETTLE_MS = 5000;

/** A step failed: the message says which one and what to do. Nothing after it runs. */
export class DeployError extends Error {
  constructor(message, { hint = "" } = {}) {
    super(message);
    this.name = "DeployError";
    this.hint = hint;
  }
}

export function parseArgs(argv) {
  const options = { install: false, finish: false, from: "" };
  for (const arg of argv) {
    if (arg === "--install") options.install = true;
    else if (arg === "--finish") options.finish = true;
    else if (arg.startsWith("--from=")) options.from = arg.slice("--from=".length);
    else throw new DeployError(`Unknown option ${arg}.`, { hint: "Options: --install (always reinstall the packages)." });
  }
  return options;
}

/**
 * pm2 can print notices before the JSON of `pm2 jlist` (a daemon start, a
 * version mismatch), so this reads the last line that is a JSON list.
 */
export function parseAppList(output) {
  const lines = String(output ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines.reverse()) {
    if (!line.startsWith("[")) continue;
    try {
      const list = JSON.parse(line);
      if (!Array.isArray(list)) continue;
      return list.map((app) => ({
        name: String(app?.name ?? ""),
        status: String(app?.pm2_env?.status ?? "unknown"),
        restarts: Number(app?.pm2_env?.restart_time ?? 0),
      }));
    } catch {
      // Not the list: keep looking.
    }
  }
  throw new DeployError("pm2 didn't return its list of apps.", { hint: "Run `pm2 ls` to see what pm2 says." });
}

/** Which apps to restart: the required ones, plus optional ones that are running. */
export function appsToRestart(apps) {
  const byName = new Map(apps.map((app) => [app.name, app]));
  const missing = REQUIRED_APPS.filter((name) => !byName.has(name));
  if (missing.length) {
    throw new DeployError(`pm2 has no app called ${missing.join(" or ")}.`, {
      hint: "Run `pm2 ls` to see the names. The README's hosting section has the `pm2 start` lines.",
    });
  }
  return [...REQUIRED_APPS, ...OPTIONAL_APPS.filter((name) => byName.get(name)?.status === "online")];
}

/** The apps that are not up, or that pm2 had to start again, since `before`. */
export function unhealthyApps(names, before, after) {
  const was = new Map(before.map((app) => [app.name, app]));
  const now = new Map(after.map((app) => [app.name, app]));
  return names.filter((name) => {
    const app = now.get(name);
    return !app || app.status !== "online" || app.restarts > (was.get(name)?.restarts ?? 0);
  });
}

function must(io, command, args, what, hint = "") {
  const result = io.run(command, args);
  if (result.error) {
    throw new DeployError(`${what} could not start: ${result.error.message}`, {
      hint: result.error.code === "ENOENT" ? `\`${command}\` was not found. On the VPS it comes with nvm's Node: run \`nvm use 24\` first.` : hint,
    });
  }
  if (result.status !== 0) {
    throw new DeployError(`${what} failed (exit code ${result.status ?? result.signal ?? "unknown"}).`, { hint });
  }
  return String(result.stdout ?? "").trim();
}

const head = (io) => must(io, "git", ["rev-parse", "HEAD"], "Reading the current version");

/**
 * Step one: fetch the new code. The caller then runs step two in a NEW process,
 * so the rest of the deploy always uses the script that was just pulled.
 * @returns {{ from: string, to: string }} the commit before and after the pull
 */
export function pull(io) {
  const from = head(io);
  io.log("\n> git pull --ff-only");
  must(io, "git", ["pull", "--ff-only"], "git pull", "Nothing was installed or restarted. Run `git status` to see what is in the way.");
  return { from, to: head(io) };
}

/** True when the packages must be reinstalled, with the reason for the log. */
export function installReason(io, { from, to, force }) {
  if (force) return "--install was given";
  if (!io.exists("node_modules")) return "node_modules is missing";
  // The last commit whose packages are known to be installed. It outlives a
  // failed deploy, so the next run still installs what that one could not.
  const installed = io.readState() || "";
  const base = installed || from;
  if (!installed && base === to) return "this is the first run of the deploy command";
  if (base === to) return "";
  const diff = io.run("git", ["diff", "--quiet", base, to, "--", ...PACKAGE_FILES]);
  if (diff.status === 0) return "";
  if (diff.status === 1) return "the package list changed";
  // git could not compare (the old commit is gone, for example): install to be safe.
  return "the package list could not be compared";
}

/**
 * Step two: install packages if needed, restart the apps, check they stayed up.
 * @returns {Promise<{ installed: boolean, restarted: string[], to: string }>}
 */
export async function finish(io, { from = "", force = false } = {}) {
  const to = head(io);
  const reason = installReason(io, { from: from || to, to, force });
  if (reason) {
    io.log(`\n> npm ci   (${reason})`);
    must(io, "npm", ["ci"], "npm ci", "Nothing was restarted, so the apps still run the old code. Fix the error above and run `npm run deploy` again.");
  } else {
    io.log("\nPackages are unchanged: skipping npm ci.");
  }
  io.writeState(to);

  const names = appsToRestart(parseAppList(must(io, "pm2", ["jlist"], "pm2 jlist")));
  io.log(`\n> pm2 restart ${names.join(" ")}`);
  must(io, "pm2", ["restart", ...names], "pm2 restart", "Run `pm2 ls` and `pm2 logs` to see what happened.");

  const before = parseAppList(must(io, "pm2", ["jlist"], "pm2 jlist"));
  await io.sleep(SETTLE_MS);
  const down = unhealthyApps(names, before, parseAppList(must(io, "pm2", ["jlist"], "pm2 jlist")));
  if (down.length) {
    throw new DeployError(`${down.join(" and ")} did not stay up after the restart.`, {
      hint: `See why with \`pm2 logs ${down[0]} --lines 50\`.`,
    });
  }
  return { installed: Boolean(reason), restarted: names, to };
}
