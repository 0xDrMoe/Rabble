// The bot's sign of life, for the dashboard (another process): every minute,
// and when it connects to Discord, it writes its health report (botHealth.js),
// then its heartbeat (botStats.js), and then moves the incident of an outage on
// (incidents.js).
//
// The order matters. A fresh heartbeat tells the dashboard that the bot is
// back, and the health report how it came back, so the report goes first. And
// an outage is marked as over only after the heartbeat: the other way round,
// the dashboard could look in between and take the bot for down again.

import { healthReport } from "./botHealth.js";
import { OFFLINE_AFTER_MS } from "./botStats.js";

// `startedAt` is when this process started and `problems` its problem counter.
// `safely(what, work)` runs a step and logs a failure instead of throwing: a
// busy database must never take the bot down.
export function createHeartbeat({ botStats, botHealth, incidents, problems, startedAt, safely }) {
  // Returns the report, or null when it couldn't be made.
  const writeHealth = (client) => {
    let report = null;
    safely("health report", () => {
      report = healthReport({ client, problems, startedAt });
      botHealth.writeHealth(report);
    });
    return report;
  };

  return {
    // Every HEARTBEAT_MS. `client` is undefined until the bot has one.
    beat(client) {
      const bot = writeHealth(client);
      safely("heartbeat", () => botStats.heartbeat(Date.now(), client?.ws.ping));
      // Back online, then resolved once it has stayed up.
      safely("incidents", () => client?.isReady?.() && incidents.watch({ online: true, bot }));
    },

    // The bot has connected to Discord. Starting after a long silence was an
    // outage: it gets an incident even if the dashboard was down too and
    // nothing noticed at the time. That needs the last run's heartbeat and
    // health report, so it comes before this run writes its own.
    connected(client) {
      safely("incidents", () => {
        const last = botStats.lastHeartbeat();
        if (last !== undefined && Date.now() - last > OFFLINE_AFTER_MS) {
          incidents.watch({ online: false, lastHeartbeat: last, bot: botHealth.readHealth()?.report });
        }
      });
      const bot = writeHealth(client);
      safely("start time", () => botStats.started());
      safely("incidents", () => incidents.watch({ online: true, bot }));
    },
  };
}
