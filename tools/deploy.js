// Updates the bot on the VPS in one command. Run it from the bot's folder:
//
//   npm run deploy                 (pull, install if needed, restart)
//   npm run deploy -- --install    (same, but always reinstall the packages)
//
// What it does, stopping at the first step that fails:
//   1. git pull --ff-only
//   2. npm ci, only when package-lock.json or package.json changed
//   3. pm2 restart rabble-bot rabble-dashboard (and rabble-custom if it's running)
//   4. waits a few seconds and checks the apps stayed up
//
// Step 1 runs in this process; steps 2-4 run in a new one (--finish), so a pull
// that brings a newer version of this script is finished by that newer version.
// npm and pm2 are looked up next to the Node that runs this script, so they are
// found under nvm even in a shell where nvm isn't loaded.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DeployError, finish, parseArgs, pull } from "./deployRun.js";

const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script), "..");
const nodeDir = path.dirname(process.execPath);
const env = { ...process.env, PATH: `${nodeDir}${path.delimiter}${process.env.PATH ?? ""}` };
// Inside .git, so it is never committed, pulled over or shown by `git status`.
const stateFile = path.join(root, ".git", "rabble-deploy", "installed");

// Commands whose answer the script reads; everything else prints straight to the terminal.
const QUIET = new Set(["rev-parse", "jlist", "diff"]);

const io = {
  log: (line) => console.log(line),
  sleep,
  exists: (file) => existsSync(path.join(root, file)),
  readState: () => {
    try {
      return readFileSync(stateFile, "utf8").trim();
    } catch {
      return "";
    }
  },
  writeState: (commit) => {
    mkdirSync(path.dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, `${commit}\n`);
  },
  run: (command, args) =>
    spawnSync(command, args, {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: QUIET.has(args[0]) ? ["ignore", "pipe", "inherit"] : "inherit",
      // npm and pm2 are .cmd files on Windows, which only a shell can start.
      shell: process.platform === "win32",
    }),
};

try {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(path.join(root, ".git"))) {
    throw new DeployError("This folder is not a git checkout.", { hint: "Run this on the VPS, in the bot's folder (~/Rabble)." });
  }
  if (options.finish) {
    const result = await finish(io, { from: options.from, force: options.install });
    console.log(`\nDeployed ${result.to.slice(0, 7)}: ${result.restarted.join(", ")} restarted and running.`);
  } else {
    const { from, to } = pull(io);
    console.log(from === to ? "\nAlready on the newest code." : `\nUpdated ${from.slice(0, 7)} to ${to.slice(0, 7)}.`);
    const args = [script, "--finish", `--from=${from}`, ...(options.install ? ["--install"] : [])];
    const next = spawnSync(process.execPath, args, { cwd: root, env, stdio: "inherit" });
    if (next.error) throw new DeployError(`The second half of the deploy could not start: ${next.error.message}`);
    process.exitCode = next.status ?? 1;
  }
} catch (error) {
  if (!(error instanceof DeployError)) throw error;
  console.error(`\nDEPLOY FAILED: ${error.message}`);
  if (error.hint) console.error(error.hint);
  process.exitCode = 1;
}
