// Privacy requests, for the bot's developers. People ask by email (the
// contact on the Privacy Policy); this is how the answer is made. Run it on
// the server, in the bot's folder:
//
//   npm run privacy -- export <user ID>          a copy of what is held, as a file
//   npm run privacy -- erase <user ID> [note]    delete after the 14-day hold
//   npm run privacy -- erase <user ID> --account-deleted [note]
//   npm run privacy -- cancel <user ID>          call off a waiting deletion
//   npm run privacy -- list                      waiting and recent requests
//
// `erase` deletes nothing itself: the running bot does it once the hold has
// ended (it looks every hour), so its caches stay right. Check that the
// request really comes from the account's owner before running any of these.
// See members/privacyRequests.js for what is deleted and what is kept.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPrivacyRequests, Reason } from "../src/members/privacyRequests.js";
import { closeDatabase, openDatabase } from "../src/storage/database.js";

const DATABASE_FILE = fileURLToPath(new URL("../data/bot.db", import.meta.url));
const EXPORT_DIR = fileURLToPath(new URL("../data/privacy-exports", import.meta.url));

const day = (time) => new Date(time).toISOString().slice(0, 16).replace("T", " ") + " UTC";

function usage() {
  console.log("Usage: npm run privacy -- <export|erase|cancel> <user ID> [--account-deleted] [note]\n       npm run privacy -- list");
}

function run(argv) {
  const [action, userId, ...rest] = argv;
  if (!["export", "erase", "cancel", "list"].includes(action) || (action !== "list" && !userId)) {
    usage();
    return 1;
  }
  const db = openDatabase(DATABASE_FILE);
  try {
    const requests = createPrivacyRequests({ database: db });
    if (action === "list") {
      const all = requests.list();
      if (all.length === 0) {
        console.log("No privacy requests.");
      }
      for (const entry of all) {
        const when = entry.status === "pending" ? `deletes ${day(entry.purgeAt)}` : `${entry.status} ${day(entry.finishedAt)}${entry.rowsDeleted === null ? "" : `, ${entry.rowsDeleted} record(s)`}`;
        console.log(`#${entry.id}  ${entry.userId}  ${entry.reason}  asked ${day(entry.requestedAt)}  ${when}${entry.note ? `  (${entry.note})` : ""}`);
      }
      return 0;
    }
    if (action === "export") {
      const copy = requests.exportFor(userId);
      mkdirSync(EXPORT_DIR, { recursive: true, mode: 0o700 });
      const file = join(EXPORT_DIR, `${userId}-${copy.madeAt.slice(0, 10)}.json`);
      writeFileSync(file, `${JSON.stringify(copy, null, 2)}\n`, { mode: 0o600 });
      const counts = Object.entries(copy.tables).map(([table, rows]) => `${table} ${rows.length}`);
      console.log(counts.length > 0 ? `Found: ${counts.join(", ")}.` : "Nothing is held about this person.");
      if (copy.cut.length > 0) {
        console.log(`Only 5,000 rows were written for: ${copy.cut.join(", ")}.`);
      }
      if (copy.tables.tickets) {
        console.log("Ticket transcripts aren't in the file (they hold other people's messages). Read them on the dashboard and add the person's own messages by hand.");
      }
      console.log(`Written to ${file}\nSend it to the person, then delete the file.`);
      return 0;
    }
    if (action === "erase") {
      const accountDeleted = rest.includes("--account-deleted");
      const note = rest.filter((word) => word !== "--account-deleted").join(" ");
      const { request, created } = requests.request(userId, { reason: accountDeleted ? Reason.ACCOUNT_DELETED : Reason.EMAIL, note });
      console.log(`${created ? "Noted" : "Already waiting"}: request #${request.id}. The data is held until ${day(request.purgeAt)}, then deleted for good.`);
      const kept = Object.entries(requests.exportFor(userId).kept);
      if (kept.length > 0) {
        console.log("These records stay, tell the person why:");
        kept.forEach(([table, why]) => console.log(`  ${table}: ${why}`));
      }
      console.log(`To call it off before then: npm run privacy -- cancel ${userId}`);
      return 0;
    }
    console.log(requests.cancel(userId) ? "Cancelled. Nothing was deleted." : "No deletion is waiting for this person.");
    return 0;
  } catch (error) {
    console.error(error instanceof TypeError ? error.message : error);
    return 1;
  } finally {
    closeDatabase(db);
  }
}

process.exitCode = run(process.argv.slice(2));
