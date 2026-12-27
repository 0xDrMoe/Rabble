// How a dashboard change looks in the server's logs channel:
//
//   [avatar] Moe · on the dashboard
//   Settings changed                       (links to the Activity page)
//   ┌ Log channels per log type ┐  ┌ Automod ┐
//   │ Bans: none → #bans        │  │ Spam › Action: delete → timeout │
//   Changed on the dashboard · User ID 123 · today at 21:43
//
// Only what changed is shown, a few lines per setting (settingsRules.js
// describeChange), so even a big change stays short.

import { clip, LogColor, LogLimit, LogSource, logEmbedData } from "../logs/logTemplate.js";

// Settings shown as fields; any more are counted on the last one.
const MAX_SECTIONS = 12;

export const DASHBOARD_LOG_COLOR = LogColor.brand;

function avatarUrl(session) {
  if (session.avatar) {
    return `https://cdn.discordapp.com/avatars/${session.userId}/${session.avatar}.png?size=64`;
  }
  try {
    return `https://cdn.discordapp.com/embed/avatars/${Number((BigInt(session.userId) >> 22n) % 6n)}.png`;
  } catch {
    return undefined;
  }
}

// Options:
//   session       who did it ({ userId, username, avatar })
//   summary       "**What happened** and where"
//   lines         detail lines (the description, when there are no sections)
//   sections      [{ label, lines }], one field per setting
//   notes         lines shown above the fields
//   activityUrl   the server's Activity page, linked from the title
export function buildDashboardLogEmbed({ session, summary, lines = [], sections, notes = [], activityUrl, now = new Date() }) {
  let fields = [];
  if (sections?.length > 0) {
    const shown = sections.slice(0, Math.min(MAX_SECTIONS, LogLimit.fields - 1));
    const hidden = sections.length - shown.length;
    fields = shown.map((section) => ({ name: section.label, value: section.lines.join("\n") || "updated" }));
    if (hidden > 0) {
      fields.push({ name: "More", value: `${hidden} more setting${hidden === 1 ? "" : "s"} changed. See the Activity page.` });
    }
  }
  return logEmbedData({
    source: LogSource.DASHBOARD,
    color: DASHBOARD_LOG_COLOR,
    heading: summary,
    title: "Dashboard change",
    lines: sections ? notes : lines,
    fields,
    author: { name: clip(`${session.username} · on the dashboard`, LogLimit.author), iconURL: avatarUrl(session) },
    url: activityUrl,
    ids: [`User ID ${session.userId}`],
    timestamp: now,
  });
}
