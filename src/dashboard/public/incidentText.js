// What the site says about an incident on /status, in the strip under the top
// bar, on a day of the uptime bars and on /dev/incidents: why it happened, what
// was done about it, and the sentences of the automatic updates.
//
// Sentences are lines: [name of the string, its values], which app.js writes in
// the reader's language. Nothing here is guessed. Without a developer's words or
// something the system saw for itself (`facts` and `observed`, see
// stats/incidents.js), the page says that it isn't written yet.

const AUTO_LINES = { detected: "incidentAutoDetected", "down-again": "incidentAutoDownAgain", back: "incidentAutoBack", stable: "incidentAutoStable" };

// What the system saw being done, in the order it happened.
export function seenLines(seen) {
  if (!seen) {
    return [];
  }
  if (seen.restarted === undefined) {
    // Another version went in, but the bot is still down.
    return seen.installed ? [["incidentAutoInstalled", { version: seen.installed }]] : [];
  }
  return [
    seen.server ? ["incidentDoneServer"] : null,
    seen.installed ? ["incidentDoneInstalled", { version: seen.installed }] : null,
    [seen.restarted ? "incidentDoneRestarted" : "incidentDoneResumed"],
  ].filter(Boolean);
}

// An automatic update, which has no words of its own.
export function updateLines({ auto, facts }) {
  if (auto === "installed") {
    return seenLines(facts);
  }
  if (auto === "back" && facts) {
    return [...seenLines(facts), ["incidentAutoBackAfter"]];
  }
  return [[AUTO_LINES[auto] ?? AUTO_LINES.detected]];
}

// Why it happened: { text } when a developer wrote it, or else { missing }, the
// line that says where that stands.
export function whyItHappened(incident) {
  if (incident.cause) {
    return { text: incident.cause };
  }
  if (incident.status === "resolved") {
    return { missing: ["incidentCausePending"] };
  }
  // A developer moved it to Identified, so the cause is known by now.
  const found = incident.updates.some((update) => update.status === "identified" && !update.auto);
  return { missing: [found ? "incidentCauseFound" : "incidentCauseLooking"] };
}

// What was done: { text } when a developer wrote it, { lines } of what the
// system saw, or else { missing }.
export function whatWasDone(incident) {
  if (incident.fix) {
    return { text: incident.fix };
  }
  const lines = seenLines(incident.observed);
  if (lines.length > 0) {
    return { lines };
  }
  return { missing: [["monitoring", "resolved"].includes(incident.status) ? "incidentDonePending" : "incidentDoneNothing"] };
}
